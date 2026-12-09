"""P2: replay a recorded model call safely.

Given the hop records of one trace (request_trace.py) and the stored payloads:

  1. Load the EXACT request body that was sent to the model (llm.request hop),
     and check it against the sha256 the log recorded, so a replay never runs
     on a payload that is not the one from that request.
  2. Send it again, non-streaming, to the client you pass (a sandbox gateway
     key, never the user's token), N times, because model output is not
     deterministic.
  3. Do NOT execute tools. The replay only observes which tool calls the model
     asks for and what text it returns, and compares them with what was
     recorded. Nothing is written anywhere and no tool or gateway is called.
  4. Optionally change ONE input (``override``), e.g. drop the leaked history
     messages or pin temperature 0, to see which input caused the answer.
"""

from __future__ import annotations

import copy
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable, Optional

from agentic_platform.core.observability.request_trace import PayloadStore, sha256_json


class ReplayError(Exception):
    pass


def load_run(records: Iterable[dict], trace_id: str) -> list[dict]:
    """The hop records of one trace, in the order they happened."""
    return sorted((r for r in records if r.get("trace_id") == trace_id), key=lambda r: r["seq"])


def model_calls(run: list[dict]) -> list[tuple[dict, Optional[dict]]]:
    """Pairs of (llm.request, the llm.response that followed it or None)."""
    pairs: list[tuple[dict, Optional[dict]]] = []
    pending: Optional[dict] = None
    for hop in run:
        if hop["kind"] == "llm.request":
            if pending is not None:
                pairs.append((pending, None))
            pending = hop
        elif hop["kind"] == "llm.response" and pending is not None:
            pairs.append((pending, hop))
            pending = None
    if pending is not None:
        pairs.append((pending, None))
    return pairs


def _load_verified(store: PayloadStore, hop: dict) -> Any:
    key = hop.get("payload_key")
    if not key:
        raise ReplayError(f"hop {hop['seq']} has no stored payload (capture was off)")
    payload = store.get(key)
    if sha256_json(payload) != hop.get("payload_sha256"):
        raise ReplayError(f"payload {key} does not match the hash recorded in the log")
    return payload


@dataclass
class ReplayAttempt:
    text: str
    tool_calls: list[str]
    finish_reason: Optional[str]


@dataclass
class ReplayResult:
    trace_id: str
    model: str
    attempts: list[ReplayAttempt] = field(default_factory=list)
    recorded_text: Optional[str] = None
    recorded_tool_calls: Optional[list[str]] = None

    @property
    def same_tool_calls(self) -> list[bool]:
        return [a.tool_calls == self.recorded_tool_calls for a in self.attempts]

    @property
    def same_text(self) -> list[bool]:
        return [a.text == self.recorded_text for a in self.attempts]


async def replay_model_call(
    request_hop: dict,
    response_hop: Optional[dict],
    store: PayloadStore,
    client: Any,
    *,
    samples: int = 1,
    override: Optional[Callable[[dict], None]] = None,
) -> ReplayResult:
    """Re-send one recorded model request. See the module docstring for the safety rules."""
    body = copy.deepcopy(_load_verified(store, request_hop))
    body["stream"] = False
    body.pop("stream_options", None)
    if override is not None:
        override(body)
    result = ReplayResult(trace_id=request_hop["trace_id"], model=body.get("model", ""))
    if response_hop is not None and response_hop.get("payload_key"):
        recorded = _load_verified(store, response_hop)
        result.recorded_text = recorded.get("text")
        result.recorded_tool_calls = recorded.get("tool_calls")
    for _ in range(samples):
        response = await client.chat.completions.create(
            **body, extra_headers={"X-Replay-Of": request_hop["trace_id"]}
        )
        choice = response.choices[0]
        result.attempts.append(
            ReplayAttempt(
                text=choice.message.content or "",
                # Names only. The calls are never executed.
                tool_calls=[tc.function.name for tc in (choice.message.tool_calls or [])],
                finish_reason=choice.finish_reason,
            )
        )
    return result
