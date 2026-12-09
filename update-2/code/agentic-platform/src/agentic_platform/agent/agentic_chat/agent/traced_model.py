"""P2: record the model call and the tool calls of the chat agent.

TracedOpenAIModel is Strands' OpenAIModel with two additions:
  1. format_request: records an ``llm.request`` hop whose payload is the EXACT
     request body (model, params, full message list, tool specs). That body is
     what the model saw, including any history the agent object kept in memory
     (agentic_chat_agent.py holds one Agent per process, see U2), so a replay
     does not depend on rebuilding hidden state. It then adds, for the LLM
     gateway: the trace headers, ``user`` (LiteLLM's per-end-user spend field)
     and ``metadata.trace_id`` in the body.
  2. stream: records an ``llm.response`` hop when the stream ends: stop reason,
     tool calls the model asked for, token usage, latency, and the text as payload.

ToolTraceHooks records one ``tool.call`` hop per tool run (name, input, status,
latency), using Strands' Before/AfterToolCallEvent hooks.

Payloads are hashed in the log and stored only if a PayloadStore is configured
(core/observability/request_trace.py).
"""

from __future__ import annotations

import time
from typing import Any, AsyncGenerator

from strands.hooks import AfterToolCallEvent, BeforeToolCallEvent, HookProvider, HookRegistry
from strands.models.openai import OpenAIModel

from agentic_platform.core.observability import request_trace

# Request keys that are content, not parameters, in the hop's summary fields.
_CONTENT_KEYS = {"messages", "tools", "model", "stream", "stream_options"}


class TracedOpenAIModel(OpenAIModel):
    def format_request(self, messages, tool_specs=None, system_prompt=None, tool_choice=None, **kwargs) -> dict[str, Any]:
        request = super().format_request(messages, tool_specs, system_prompt, tool_choice, **kwargs)
        request_trace.record_hop(
            "llm.request",
            payload=request,
            model=request.get("model"),
            message_count=len(request.get("messages", [])),
            tools=sorted(t.get("function", {}).get("name", "") for t in request.get("tools", []) or []),
            params={k: v for k, v in request.items() if k not in _CONTENT_KEYS},
        )
        trace = request_trace.current()
        if trace is not None:
            # Added AFTER recording, so the stored body is the model input only.
            request["extra_headers"] = request_trace.outbound_headers()
            if trace.user_id:
                request["user"] = trace.user_id
            request["extra_body"] = {"metadata": {"trace_id": trace.trace_id, "request_id": trace.request_id}}
        return request

    async def stream(self, messages, tool_specs=None, system_prompt=None, *, tool_choice=None, **kwargs) -> AsyncGenerator[Any, None]:
        started = time.monotonic()
        text: list[str] = []
        tool_calls: list[str] = []
        stop_reason = None
        usage: dict[str, Any] = {}
        error = None
        try:
            async for event in super().stream(messages, tool_specs, system_prompt, tool_choice=tool_choice, **kwargs):
                if "contentBlockDelta" in event:
                    delta = event["contentBlockDelta"].get("delta", {})
                    if "text" in delta:
                        text.append(delta["text"])
                elif "contentBlockStart" in event:
                    tool = event["contentBlockStart"].get("start", {}).get("toolUse")
                    if tool:
                        tool_calls.append(tool.get("name", ""))
                elif "messageStop" in event:
                    stop_reason = event["messageStop"].get("stopReason")
                elif "metadata" in event:
                    usage = event["metadata"].get("usage", {})
                yield event
        except Exception as e:
            error = type(e).__name__
            raise
        finally:
            request_trace.record_hop(
                "llm.response",
                payload={"text": "".join(text), "tool_calls": tool_calls},
                stop_reason=stop_reason,
                tool_calls=tool_calls,
                input_tokens=usage.get("inputTokens"),
                output_tokens=usage.get("outputTokens"),
                latency_ms=round((time.monotonic() - started) * 1000),
                error=error,
            )


class ToolTraceHooks(HookProvider):
    """One ``tool.call`` hop per tool run."""

    def __init__(self) -> None:
        self._started: dict[str, float] = {}

    def register_hooks(self, registry: HookRegistry, **kwargs: Any) -> None:
        registry.add_callback(BeforeToolCallEvent, self._before)
        registry.add_callback(AfterToolCallEvent, self._after)

    def _before(self, event: BeforeToolCallEvent) -> None:
        self._started[event.tool_use["toolUseId"]] = time.monotonic()

    def _after(self, event: AfterToolCallEvent) -> None:
        started = self._started.pop(event.tool_use["toolUseId"], None)
        request_trace.record_hop(
            "tool.call",
            payload={"input": event.tool_use.get("input"), "result": event.result},
            tool=event.tool_use.get("name"),
            status=(event.result or {}).get("status"),
            error=type(event.exception).__name__ if event.exception else None,
            latency_ms=round((time.monotonic() - started) * 1000) if started is not None else None,
        )
