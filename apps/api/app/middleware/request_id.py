from __future__ import annotations

import time
import uuid
from contextvars import ContextVar

from starlette.datastructures import Headers, MutableHeaders
from starlette.routing import Match
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.observability.metrics import (
    HTTP_REQUEST_DURATION_SECONDS,
    HTTP_REQUESTS_TOTAL,
)

request_id_var: ContextVar[str] = ContextVar("request_id", default="")

HEADER_NAME = "X-Request-ID"

_METRIC_PREFIX = "/api/"


def _metric_route_path_from_scope(scope: Scope) -> str:
    """Return a bounded route template, never a UUID-bearing request path."""
    route = scope.get("route")
    template = getattr(route, "path_format", None) or getattr(route, "path", None)
    if isinstance(template, str) and template.startswith(_METRIC_PREFIX):
        return template

    partial_template: str | None = None
    app = scope.get("app")
    routes = getattr(getattr(app, "router", None), "routes", ())
    for candidate in routes:
        match, _ = candidate.matches(scope)
        candidate_template = getattr(candidate, "path_format", None) or getattr(
            candidate, "path", None
        )
        if not isinstance(candidate_template, str) or not candidate_template.startswith(
            _METRIC_PREFIX
        ):
            continue
        if match is Match.FULL:
            return candidate_template
        if match is Match.PARTIAL and partial_template is None:
            partial_template = candidate_template
    if partial_template is not None:
        return partial_template
    return "/api/unmatched"


def _metric_route_path(request) -> str:
    """Compatibility wrapper accepting a Starlette Request."""
    return _metric_route_path_from_scope(request.scope)


class RequestIDMiddleware:
    """
    1. 生成/透传 X-Request-ID → ContextVar，审计日志用
    2. 记录 Prometheus HTTP 计数 + 延迟（仅 /api/ 路径）
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        rid = Headers(scope=scope).get(HEADER_NAME) or uuid.uuid4().hex
        token = request_id_var.set(rid)
        status_code = 500
        start = time.monotonic()

        async def send_with_request_id(message: Message) -> None:
            nonlocal status_code
            if message["type"] == "http.response.start":
                status_code = int(message.get("status", 500))
                headers = MutableHeaders(scope=message)
                headers[HEADER_NAME] = rid
            await send(message)

        try:
            await self.app(scope, receive, send_with_request_id)
        finally:
            elapsed = time.monotonic() - start
            path_raw = str(scope.get("path") or "")
            if path_raw.startswith(_METRIC_PREFIX):
                path = _metric_route_path_from_scope(scope)
                HTTP_REQUESTS_TOTAL.labels(
                    method=str(scope.get("method") or "GET"),
                    path=path,
                    status_code=str(status_code),
                ).inc()
                HTTP_REQUEST_DURATION_SECONDS.labels(
                    method=str(scope.get("method") or "GET"),
                    path=path,
                ).observe(elapsed)
            request_id_var.reset(token)
