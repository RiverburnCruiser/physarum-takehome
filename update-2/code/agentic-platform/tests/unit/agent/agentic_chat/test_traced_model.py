"""P2: the chat agent's model and tool calls are recorded under the request's trace,
and a recorded model call can be replayed without running any tool."""

import asyncio
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from strands import Agent, tool

from agentic_platform.agent.agentic_chat.agent.traced_model import ToolTraceHooks, TracedOpenAIModel
from agentic_platform.core.observability import request_trace
from agentic_platform.core.observability.replay import ReplayError, load_run, model_calls, replay_model_call
from agentic_platform.core.observability.request_trace import LocalDirPayloadStore, parse_traceparent


# ---- a fake OpenAI-compatible client (the LiteLLM gateway's shape) -------------------------

def _chunk(content=None, tool_calls=None, finish=None, usage=None):
    choices = [] if usage else [SimpleNamespace(delta=SimpleNamespace(content=content, tool_calls=tool_calls), finish_reason=finish)]
    return SimpleNamespace(choices=choices, usage=usage)


def _tool_delta(name, args, call_id="call_1"):
    return SimpleNamespace(index=0, id=call_id, type="function", function=SimpleNamespace(name=name, arguments=args))


class FakeGateway:
    """Answers each streamed call from a script; records every request it got."""

    def __init__(self, script):
        self.script = list(script)
        self.requests: list[dict] = []
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))

    async def _create(self, **request):
        self.requests.append(request)
        reply = self.script.pop(0)
        if not request.get("stream"):
            return reply

        async def gen():
            for c in reply:
                yield c
        return gen()


def text_reply(text):
    return [_chunk(content=text), _chunk(finish="stop"),
            _chunk(usage=SimpleNamespace(prompt_tokens=11, completion_tokens=3, total_tokens=14))]


def tool_reply(name, args):
    return [_chunk(tool_calls=[_tool_delta(name, args)]), _chunk(finish="tool_calls"),
            _chunk(usage=SimpleNamespace(prompt_tokens=9, completion_tokens=5, total_tokens=14))]


@tool
def add(a: int, b: int) -> int:
    """Add two integers."""
    return a + b


@pytest.fixture
def hops(tmp_path):
    records: list[dict] = []
    store = LocalDirPayloadStore(tmp_path)
    request_trace.configure(payload_store=store, sink=records.append)
    yield records, store
    request_trace.configure()


def _agent(gateway):
    return Agent(model=TracedOpenAIModel(client=gateway, model_id="sonnet"), tools=[add],
                 hooks=[ToolTraceHooks()], callback_handler=None)


async def _ask(agent, text):
    async for _ in agent.stream_async(text):
        pass


def test_model_and_tool_calls_share_the_request_trace(hops):
    records, store = hops
    gateway = FakeGateway([tool_reply("add", '{"a": 2, "b": 3}'), text_reply("The sum is 5.")])
    trace = request_trace.start_request(None)
    request_trace.bind(user_id="u-42", session_id="s-1")

    asyncio.run(_ask(_agent(gateway), "what is 2+3?"))

    kinds = [r["kind"] for r in records]
    assert kinds == ["llm.request", "llm.response", "tool.call", "llm.request", "llm.response"]
    assert {r["trace_id"] for r in records} == {trace.trace_id}
    assert {r["user_id"] for r in records} == {"u-42"}

    first_resp, tool_hop, second_resp = records[1], records[2], records[4]
    assert first_resp["tool_calls"] == ["add"] and first_resp["stop_reason"] == "tool_use"
    assert tool_hop["tool"] == "add" and tool_hop["status"] == "success"
    assert second_resp["input_tokens"] == 11 and second_resp["output_tokens"] == 3

    # What the gateway received: trace headers, the end user, the trace id in metadata.
    sent = gateway.requests[0]
    assert parse_traceparent(sent["extra_headers"]["traceparent"])[0] == trace.trace_id
    assert sent["user"] == "u-42"
    assert sent["extra_body"] == {"metadata": {"trace_id": trace.trace_id, "request_id": trace.request_id}}

    # The stored model input is the body WITHOUT those additions, and matches its logged hash.
    stored = store.get(records[0]["payload_key"])
    assert "extra_headers" not in stored and stored["model"] == "sonnet"


def test_recorded_input_shows_history_the_agent_kept_from_another_user(hops):
    """U2: agentic_chat keeps one Agent per process. The recording makes the leak visible:
    the second user's model input holds the first user's message."""
    records, store = hops
    agent = _agent(FakeGateway([text_reply("hi A"), text_reply("hi B")]))

    request_trace.start_request(None); request_trace.bind(user_id="user-A")
    asyncio.run(_ask(agent, "my order id is 777"))
    request_trace.start_request(None); request_trace.bind(user_id="user-B")
    asyncio.run(_ask(agent, "summarise what we discussed"))

    b_request = [r for r in records if r["kind"] == "llm.request" and r["user_id"] == "user-B"][0]
    sent_to_model = store.get(b_request["payload_key"])
    assert "my order id is 777" in str(sent_to_model["messages"])
    assert b_request["message_count"] == 3


def test_replay_sends_the_exact_recorded_input_and_runs_no_tool(hops):
    records, store = hops
    calls_to_tool = []

    @tool
    def refund(order_id: str) -> str:
        """Issue a refund (a write)."""
        calls_to_tool.append(order_id)
        return "refunded"

    gateway = FakeGateway([tool_reply("refund", '{"order_id": "777"}'), text_reply("Refunded.")])
    trace = request_trace.start_request(None)
    agent = Agent(model=TracedOpenAIModel(client=gateway, model_id="sonnet"), tools=[refund],
                  hooks=[ToolTraceHooks()], callback_handler=None)
    asyncio.run(_ask(agent, "refund order 777"))
    assert calls_to_tool == ["777"]  # the live run did call it

    run = load_run(records, trace.trace_id)
    first_request, first_response = model_calls(run)[0]
    recorded_body = store.get(first_request["payload_key"])

    replay_reply = SimpleNamespace(choices=[SimpleNamespace(
        message=SimpleNamespace(content="", tool_calls=[SimpleNamespace(function=SimpleNamespace(name="refund", arguments="{}"))]),
        finish_reason="tool_calls")])
    sandbox = FakeGateway([replay_reply, replay_reply])
    result = asyncio.run(replay_model_call(first_request, first_response, store, sandbox, samples=2))

    assert calls_to_tool == ["777"]  # replay did NOT call the tool again
    assert len(sandbox.requests) == 2
    sent = dict(sandbox.requests[0]); sent.pop("extra_headers")
    assert sent["messages"] == recorded_body["messages"] and sent["stream"] is False
    assert sandbox.requests[0]["extra_headers"] == {"X-Replay-Of": trace.trace_id}
    assert result.recorded_tool_calls == ["refund"] and result.same_tool_calls == [True, True]


def test_replay_with_one_input_changed(hops):
    records, store = hops
    trace = request_trace.start_request(None)
    asyncio.run(_ask(_agent(FakeGateway([text_reply("A")])), "hello"))
    req, resp = model_calls(load_run(records, trace.trace_id))[0]
    sandbox = FakeGateway([SimpleNamespace(choices=[SimpleNamespace(
        message=SimpleNamespace(content="B", tool_calls=None), finish_reason="stop")])])

    result = asyncio.run(replay_model_call(req, resp, store, sandbox, override=lambda b: b.update(temperature=0)))
    assert sandbox.requests[0]["temperature"] == 0
    assert result.same_text == [False]


def test_replay_refuses_a_payload_that_does_not_match_the_log(hops, tmp_path):
    records, store = hops
    trace = request_trace.start_request(None)
    asyncio.run(_ask(_agent(FakeGateway([text_reply("A")])), "hello"))
    req, resp = model_calls(load_run(records, trace.trace_id))[0]
    tampered = store.get(req["payload_key"]); tampered["messages"].append({"role": "user", "content": "x"})
    store.put(req["payload_key"], tampered)
    with pytest.raises(ReplayError):
        asyncio.run(replay_model_call(req, resp, store, FakeGateway([])))


def test_concurrent_requests_keep_their_own_trace(hops):
    """contextvars isolation under real concurrency through the middleware stack."""
    from agentic_platform.core.middleware.configure_middleware import configuration_server_middleware
    records, _ = hops
    app = FastAPI()
    configuration_server_middleware(app, path_prefix="/x")

    @app.post("/work")
    async def work():
        mine = request_trace.current().trace_id
        for _ in range(5):
            await asyncio.sleep(0)
            request_trace.record_hop("step")
        return {"trace_id": mine}

    async def run():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            return await asyncio.gather(*[c.post("/work") for _ in range(10)])

    responses = asyncio.run(run())
    ids = [r.json()["trace_id"] for r in responses]
    assert len(set(ids)) == 10
    for tid in ids:
        # each trace has its own 5 steps, numbered 1..5, plus its http.request record
        steps = [r["seq"] for r in records if r["trace_id"] == tid and r["kind"] == "step"]
        assert steps == [1, 2, 3, 4, 5]
