"""P2: one trace id per request, carried to every gateway, and a record per hop."""

import asyncio
import json
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from agentic_platform.core.observability import request_trace
from agentic_platform.core.observability.request_trace import (
    LocalDirPayloadStore,
    find_traces,
    parse_traceparent,
    sha256_json,
)

VALID = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"


@pytest.fixture
def hops():
    records: list[dict] = []
    request_trace.configure(sink=records.append)
    yield records
    request_trace.configure()


class TestTraceparent:
    def test_valid_header_is_parsed(self):
        assert parse_traceparent(VALID) == ("4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7")

    @pytest.mark.parametrize("bad", [
        None, "", "garbage",
        "00-00000000000000000000000000000000-00f067aa0ba902b7-01",  # all-zero trace id
        "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",  # all-zero span id
        "ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",  # reserved version
        "00-4bf92f3577b34da6a3ce929d0e0e473-00f067aa0ba902b7-01",   # short trace id
    ])
    def test_invalid_header_is_rejected(self, bad):
        assert parse_traceparent(bad) is None

    def test_invalid_header_starts_a_new_trace(self):
        t = request_trace.start_request("garbage")
        assert len(t.trace_id) == 32 and t.parent_span_id is None

    def test_valid_header_continues_the_callers_trace(self):
        t = request_trace.start_request(VALID)
        assert t.trace_id == "4bf92f3577b34da6a3ce929d0e0e4736"
        assert t.parent_span_id == "00f067aa0ba902b7"

    def test_outbound_headers_keep_trace_id_and_use_a_new_span_each_call(self):
        t = request_trace.start_request(VALID)
        a, b = request_trace.outbound_headers(), request_trace.outbound_headers()
        assert parse_traceparent(a["traceparent"])[0] == t.trace_id
        assert parse_traceparent(a["traceparent"])[1] != parse_traceparent(b["traceparent"])[1]
        assert a["X-Request-Id"] == t.request_id

    def test_unsafe_request_id_from_the_client_is_replaced(self):
        t = request_trace.start_request(None, "bad id\nwith newline")
        assert "\n" not in t.request_id and " " not in t.request_id


class TestHopRecords:
    def test_payload_is_hashed_in_the_log_and_stored_only_in_the_store(self, tmp_path, hops, caplog):
        request_trace.configure(payload_store=LocalDirPayloadStore(tmp_path), sink=hops.append)
        t = request_trace.start_request(None)
        secret = {"messages": [{"role": "user", "content": "my card is 4111 1111 1111 1111"}]}
        with caplog.at_level("INFO", logger=request_trace.TRACE_LOGGER_NAME):
            rec = request_trace.record_hop("llm.request", payload=secret, model="m")
        assert "4111" not in caplog.text  # the log never carries the payload
        assert rec["payload_sha256"] == sha256_json(secret)
        assert LocalDirPayloadStore(tmp_path).get(rec["payload_key"]) == secret
        assert rec["payload_key"].startswith(t.trace_id + "/")

    def test_without_a_store_only_the_hash_is_kept(self, hops):
        request_trace.start_request(None)
        rec = request_trace.record_hop("llm.request", payload={"x": 1})
        assert "payload_key" not in rec and rec["payload_sha256"] == sha256_json({"x": 1})

    def test_no_record_outside_a_request(self, hops):
        import contextvars
        assert contextvars.Context().run(request_trace.record_hop, "x") is None

    def test_payload_store_refuses_path_tricks(self, tmp_path):
        with pytest.raises(ValueError):
            LocalDirPayloadStore(tmp_path).put("../../etc/passwd", {})


def _fake_response(body, status=200):
    return SimpleNamespace(status_code=status, json=lambda: body, text=json.dumps(body), raise_for_status=lambda: None)


class TestGatewayPropagation:
    def test_memory_gateway_call_carries_trace_and_is_recorded(self, hops):
        from agentic_platform.core.client.memory_gateway.memory_gateway_client import MemoryGatewayClient
        from agentic_platform.core.models.memory_models import GetSessionContextRequest

        t = request_trace.start_request(None)
        sent = {}

        def fake_post(url, headers=None, **kwargs):
            sent.update(headers=headers, url=url)
            return _fake_response({"results": []})

        with patch("agentic_platform.core.observability.request_trace.requests.post", side_effect=fake_post):
            MemoryGatewayClient.get_session_context(GetSessionContextRequest(session_id="s1"))

        assert parse_traceparent(sent["headers"]["traceparent"])[0] == t.trace_id
        hop = hops[-1]
        assert hop["kind"] == "memory_gateway.call" and hop["status"] == 200
        assert hop["path"].endswith("/get-session-context")
        # The bearer token is never part of the record.
        assert "Authorization" not in json.dumps(hop)


def _app_with_middleware():
    from agentic_platform.core.middleware.configure_middleware import configuration_server_middleware

    app = FastAPI()
    configuration_server_middleware(app, path_prefix="/api/test")
    seen = {}

    @app.post("/work")
    async def work():
        seen["trace"] = request_trace.current()
        await asyncio.sleep(0)  # yield, so concurrent requests interleave
        request_trace.record_hop("step", value=1)
        return {"trace_id": request_trace.current().trace_id}

    return app, seen


class TestMiddleware:
    def test_response_carries_trace_headers_and_user_is_bound(self, hops):
        app, _ = _app_with_middleware()
        res = TestClient(app).post("/work")
        trace_id = res.json()["trace_id"]
        assert parse_traceparent(res.headers["traceparent"])[0] == trace_id
        assert res.headers["X-Request-Id"]
        kinds = [h["kind"] for h in hops if h["trace_id"] == trace_id]
        assert kinds == ["step", "http.request"]
        # ENVIRONMENT=local (tests/conftest.py): AuthMiddleware injects test-user-123.
        assert {h["user_id"] for h in hops} == {"test-user-123"}

    def test_callers_trace_is_continued(self, hops):
        app, _ = _app_with_middleware()
        res = TestClient(app).post("/work", headers={"traceparent": VALID})
        assert res.json()["trace_id"] == "4bf92f3577b34da6a3ce929d0e0e4736"

    def test_two_requests_never_share_a_trace(self, hops):
        app, _ = _app_with_middleware()
        client = TestClient(app)
        ids = {client.post("/work").json()["trace_id"] for _ in range(5)}
        assert len(ids) == 5

    def test_find_traces_answers_user_x_at_3_10_pm(self, hops):
        app, _ = _app_with_middleware()
        trace_id = TestClient(app).post("/work").json()["trace_id"]
        now = datetime.now(timezone.utc)
        found = find_traces(hops, "test-user-123", now.replace(year=now.year - 1), now.replace(year=now.year + 1))
        assert trace_id in found
        assert find_traces(hops, "someone-else", now.replace(year=now.year - 1), now) == []
