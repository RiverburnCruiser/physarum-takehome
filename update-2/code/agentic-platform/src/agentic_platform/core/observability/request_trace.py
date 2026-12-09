"""P2 (take-home): follow one request across services.

One trace id per incoming request, carried on every outbound call as a W3C
``traceparent`` header, and one structured log line ("hop") per step that
matters for answering "why did the agent say X at 3:10 pm yesterday":

    http.request     -> who asked (user_id, session_id), which agent and version
    memory_gateway.* -> what history came back (status, size, hash)
    llm.request      -> the exact messages, model and params sent (hash + stored payload)
    llm.response     -> stop reason, tool calls asked for, tokens, latency
    tool.call        -> tool name, input hash, result status, latency

Why hashes in the log and payloads elsewhere: prompts and answers contain user
data. The log line (searchable, long-lived) carries ids, sizes and sha256
hashes; the full payload goes to a PayloadStore (in production an S3 bucket
with short retention and restricted access) only when one is configured.
The hash in the log proves which stored payload belongs to which hop.

Everything here is plain Python and contextvars, so it works with or without
OpenTelemetry. The trace id is the W3C one, so the same id can be used as the
OTel trace id once auto-instrumentation is turned on.
"""

from __future__ import annotations

import contextvars
import hashlib
import json
import logging
import os
import re
import secrets
import itertools
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional, Protocol
from urllib.parse import urlsplit

import requests

TRACE_LOGGER_NAME = "agentic_platform.trace"
trace_logger = logging.getLogger(TRACE_LOGGER_NAME)

# W3C Trace Context: version-traceid-parentid-flags, lower-case hex.
_TRACEPARENT_RE = re.compile(r"^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$")


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def sha256_json(value: Any) -> str:
    """Stable hash of a JSON-able value (keys sorted), so equal payloads hash equal."""
    data = json.dumps(value, sort_keys=True, separators=(",", ":"), default=str).encode()
    return hashlib.sha256(data).hexdigest()


def parse_traceparent(header: Optional[str]) -> Optional[tuple[str, str]]:
    """Return (trace_id, parent_span_id) from a valid ``traceparent``, else None.

    Rejects the all-zero ids the spec forbids and the reserved version ff, so a
    malformed header from a client starts a new trace instead of polluting one.
    """
    if not header:
        return None
    m = _TRACEPARENT_RE.match(header.strip().lower())
    if not m:
        return None
    version, trace_id, span_id, _ = m.groups()
    if version == "ff" or trace_id == "0" * 32 or span_id == "0" * 16:
        return None
    return trace_id, span_id


def new_trace_id() -> str:
    return secrets.token_hex(16)


def new_span_id() -> str:
    return secrets.token_hex(8)


class PayloadStore(Protocol):
    """Where full payloads go. Production: S3, key ``<trace_id>/<seq>-<kind>.json``."""

    def put(self, key: str, payload: Any) -> None: ...

    def get(self, key: str) -> Any: ...


class LocalDirPayloadStore:
    """A PayloadStore on local disk, for local runs and tests."""

    def __init__(self, root: str | Path):
        self.root = Path(root)

    def _path(self, key: str) -> Path:
        # Keys are built here from hex ids and fixed names; refuse anything else.
        if not re.fullmatch(r"[0-9a-f]{32}/\d{4}-[a-z_.]+", key):
            raise ValueError(f"invalid payload key: {key!r}")
        return self.root / f"{key}.json"

    def put(self, key: str, payload: Any) -> None:
        path = self._path(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload, sort_keys=True, default=str))

    def get(self, key: str) -> Any:
        return json.loads(self._path(key).read_text())


@dataclass
class RequestTrace:
    """State of one incoming request. Lives in a contextvar for the request's duration."""

    trace_id: str
    request_id: str
    span_id: str
    parent_span_id: Optional[str] = None
    user_id: Optional[str] = None
    session_id: Optional[str] = None
    agent: Optional[str] = None
    agent_version: Optional[str] = None
    # itertools.count: next() is atomic under the GIL, so hops recorded from
    # tool threads and the event loop never share a sequence number.
    _seq: itertools.count = field(default_factory=lambda: itertools.count(1), repr=False)

    def next_seq(self) -> int:
        return next(self._seq)


_current: contextvars.ContextVar[Optional[RequestTrace]] = contextvars.ContextVar("request_trace", default=None)
_payload_store: Optional[PayloadStore] = None
_sink: Optional[Callable[[dict], None]] = None


def configure(payload_store: Optional[PayloadStore] = None, sink: Optional[Callable[[dict], None]] = None) -> None:
    """Set where payloads go and (for tests) an extra receiver of every hop record."""
    global _payload_store, _sink
    _payload_store = payload_store
    _sink = sink


def configure_from_env() -> None:
    """TRACE_PAYLOAD_DIR enables payload capture on local disk. Unset = hashes only."""
    global _payload_store
    directory = os.getenv("TRACE_PAYLOAD_DIR")
    _payload_store = LocalDirPayloadStore(directory) if directory else None


def start_request(traceparent: Optional[str], request_id: Optional[str] = None) -> RequestTrace:
    """Begin a request: continue the caller's trace if its header is valid, else start one."""
    parsed = parse_traceparent(traceparent)
    trace = RequestTrace(
        trace_id=parsed[0] if parsed else new_trace_id(),
        parent_span_id=parsed[1] if parsed else None,
        span_id=new_span_id(),
        request_id=request_id if request_id and re.fullmatch(r"[A-Za-z0-9._-]{1,64}", request_id) else secrets.token_hex(8),
        agent=os.getenv("AGENT_NAME"),
        # The image digest / git sha the pod runs; set by the deployment.
        agent_version=os.getenv("AGENT_VERSION"),
    )
    _current.set(trace)
    return trace


def current() -> Optional[RequestTrace]:
    return _current.get()


def bind(**fields: Optional[str]) -> None:
    """Attach request facts learned later (user_id after auth, session_id from the body)."""
    trace = _current.get()
    if trace is None:
        return
    for name in ("user_id", "session_id", "agent", "agent_version"):
        if fields.get(name):
            setattr(trace, name, fields[name])


def traceparent_header(trace: RequestTrace, span_id: Optional[str] = None) -> str:
    return f"00-{trace.trace_id}-{span_id or trace.span_id}-01"


def outbound_headers() -> dict[str, str]:
    """Headers for a call to another service: same trace id, a new span id per call."""
    trace = _current.get()
    if trace is None:
        return {}
    return {"traceparent": traceparent_header(trace, new_span_id()), "X-Request-Id": trace.request_id}


def record_hop(kind: str, payload: Any = None, **fields: Any) -> Optional[dict]:
    """Emit one hop record for the current request.

    ``payload`` (the full input or output of the hop) is never logged: the log
    gets its sha256 and size, and the PayloadStore, if configured, gets the
    payload itself under ``<trace_id>/<seq>-<kind>``.
    """
    trace = _current.get()
    if trace is None:
        return None
    seq = trace.next_seq()
    record: dict[str, Any] = {
        "ts": _now_iso(),
        "kind": kind,
        "seq": seq,
        "trace_id": trace.trace_id,
        "request_id": trace.request_id,
        "user_id": trace.user_id,
        "session_id": trace.session_id,
        "agent": trace.agent,
        "agent_version": trace.agent_version,
        **fields,
    }
    if payload is not None:
        record["payload_sha256"] = sha256_json(payload)
        record["payload_bytes"] = len(json.dumps(payload, default=str))
        if _payload_store is not None:
            key = f"{trace.trace_id}/{seq:04d}-{kind}"
            try:
                _payload_store.put(key, payload)
                record["payload_key"] = key
            except Exception as e:  # capture must never break the request
                record["payload_error"] = type(e).__name__
    trace_logger.info(json.dumps(record, default=str))
    if _sink is not None:
        _sink(record)
    return record


def traced_post(service: str, url: str, **kwargs: Any) -> requests.Response:
    """``requests.post`` that carries the trace headers and records one hop.

    Records the endpoint path (not the host or query), status, latency and the
    hash and size of the response body. Request headers are never recorded:
    they carry the user's bearer token.
    """
    headers = {**kwargs.pop("headers", {}), **outbound_headers()}
    started = time.monotonic()
    path = urlsplit(url).path or "/"
    try:
        response = requests.post(url, headers=headers, **kwargs)
    except Exception as e:
        record_hop(f"{service}.call", path=path, error=type(e).__name__,
                   latency_ms=round((time.monotonic() - started) * 1000))
        raise
    body: Any
    try:
        body = response.json()
    except ValueError:
        body = response.text
    record_hop(f"{service}.call", payload=body, path=path, status=response.status_code,
               latency_ms=round((time.monotonic() - started) * 1000))
    return response


def find_traces(records: list[dict], user_id: str, start: datetime, end: datetime) -> list[str]:
    """Trace ids of a user's requests in a time window, oldest first.

    The same question as this CloudWatch Logs Insights query over the trace log:

        fields @timestamp, trace_id
        | filter kind = "http.request" and user_id = "<user>"
        | filter @timestamp >= <start> and @timestamp <= <end>
        | sort @timestamp asc
    """
    out: list[tuple[str, str]] = []
    for r in records:
        if r.get("kind") != "http.request" or r.get("user_id") != user_id:
            continue
        ts = datetime.fromisoformat(r["ts"].replace("Z", "+00:00"))
        if start <= ts <= end:
            out.append((r["ts"], r["trace_id"]))
    return [t for _, t in sorted(out)]
