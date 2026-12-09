"""P2: give every request a trace id and record who asked what, when.

Placed INSIDE AuthMiddleware (see configure_middleware.py), so the verified
user is known here. The trace id comes from the caller's ``traceparent`` when
it is valid, else a new one is made; it is returned to the caller in the
``traceparent`` and ``X-Request-Id`` response headers, so a user's bug report
("the answer at 3:10 pm") can carry it.
"""

import time
from typing import Awaitable, Callable

from fastapi import Request, Response
from starlette.middleware.base import BaseHTTPMiddleware

from agentic_platform.core.observability import request_trace


class TraceContextMiddleware(BaseHTTPMiddleware):
    def __init__(self, app, excluded_paths: list[str] | None = None):
        super().__init__(app)
        self.excluded_paths = excluded_paths or ["/health", "/ping"]

    async def dispatch(self, request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        if request.url.path in self.excluded_paths:
            return await call_next(request)

        trace = request_trace.start_request(
            request.headers.get("traceparent"), request.headers.get("X-Request-Id")
        )
        auth = getattr(request.state, "auth", None)
        user = getattr(auth, "user", None) if auth is not None else None
        service = getattr(auth, "service", None) if auth is not None else None
        request_trace.bind(
            user_id=getattr(user, "user_id", None) or getattr(service, "service_id", None),
        )

        started = time.monotonic()
        status = 500
        try:
            response = await call_next(request)
            status = response.status_code
        finally:
            # One line per request, written when the response starts. For /stream
            # the body is still flowing; the llm.response hop marks its end.
            request_trace.record_hop(
                "http.request",
                method=request.method,
                path=request.url.path,
                status=status,
                latency_ms=round((time.monotonic() - started) * 1000),
                parent_span_id=trace.parent_span_id,
            )
        response.headers["traceparent"] = request_trace.traceparent_header(trace)
        response.headers["X-Request-Id"] = trace.request_id
        return response
