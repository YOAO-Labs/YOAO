"""Strict Origin and Host validation for personal edition and desktop runtime.

Team Host and Compose deployments are untouched unless YOAO_EDITION=personal
or YOAO_RUNTIME=desktop is active. Loopback addresses NEVER bypass
authentication; this guard only rejects cross-origin browser requests and
DNS-rebinding Host headers targeting the local port.
"""

from __future__ import annotations

from urllib.parse import urlsplit

from fastapi import HTTPException, Request, WebSocket, status
from fastapi.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from app.config import settings

_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


def is_local_origin_host_guard_enabled() -> bool:
    return bool(settings.local_origin_host_guard_enabled)


def _extract_hostname(host_header: str) -> str | None:
    raw = host_header.strip()
    if not raw or "," in raw or any(ch.isspace() for ch in raw):
        return None
    try:
        parsed = urlsplit(f"http://{raw}")
    except ValueError:
        return None
    if (
        parsed.path
        or parsed.query
        or parsed.fragment
        or parsed.username
        or parsed.password
    ):
        return None
    if not parsed.hostname:
        return None
    try:
        _ = parsed.port
    except ValueError:
        return None
    return parsed.hostname.lower()


def _normalize_origin(origin: str) -> str | None:
    raw = origin.strip()
    if not raw or raw.lower() == "null":
        return None
    try:
        parsed = urlsplit(raw)
    except ValueError:
        return None
    scheme = parsed.scheme.lower()
    if scheme not in {"http", "https"}:
        return None
    if (
        not parsed.hostname
        or parsed.path not in {"", "/"}
        or parsed.query
        or parsed.fragment
    ):
        return None
    if parsed.username or parsed.password:
        return None
    try:
        port = parsed.port
    except ValueError:
        return None
    host = parsed.hostname.lower()
    if ":" in host:
        host = f"[{host}]"
    default_port = 80 if scheme == "http" else 443
    if port is None or port == default_port:
        return f"{scheme}://{host}"
    return f"{scheme}://{host}:{port}"


def is_allowed_local_host(host_header: str | None) -> bool:
    if not host_header:
        return False
    raw = host_header.strip().lower()
    hostname = _extract_hostname(raw)
    if hostname is None:
        return False
    configured = [
        entry.strip().lower()
        for entry in (settings.local_session_allowed_hosts or [])
        if entry.strip()
    ]
    if configured:
        return raw in configured or hostname in configured
    if hostname in _LOOPBACK_HOSTS:
        return True
    frontend_host = _extract_hostname(urlsplit(settings.frontend_base_url).netloc)
    return bool(
        frontend_host and frontend_host in _LOOPBACK_HOSTS and hostname == frontend_host
    )


def _allowed_local_origins(host_header: str | None, scheme: str) -> set[str]:
    configured = [
        normalized
        for entry in (settings.local_session_allowed_origins or [])
        if (normalized := _normalize_origin(entry)) is not None
    ]
    if configured:
        return set(configured)

    allowed: set[str] = set()
    for candidate in settings.cors_allow_origins or []:
        normalized = _normalize_origin(candidate)
        if normalized is not None:
            allowed.add(normalized)
    frontend_origin = _normalize_origin(settings.frontend_base_url)
    if frontend_origin is not None:
        allowed.add(frontend_origin)
    if host_header and is_allowed_local_host(host_header):
        http_scheme = "https" if scheme in {"https", "wss"} else "http"
        same_origin = _normalize_origin(f"{http_scheme}://{host_header.strip()}")
        if same_origin is not None:
            allowed.add(same_origin)
    return allowed


def _validate_headers(
    *,
    host: str | None,
    origin: str | None,
    sec_fetch_site: str | None,
    scheme: str,
) -> tuple[str, str] | None:
    """Return ``(error_code, message)`` when rejected, or ``None`` when allowed."""
    if not is_allowed_local_host(host):
        return ("local_host_denied", "拒绝不受信任的 Host 访问本地服务")
    if sec_fetch_site is not None and sec_fetch_site.strip().lower() == "cross-site":
        return ("local_origin_denied", "拒绝跨站请求访问本地服务")
    if origin is not None:
        normalized = _normalize_origin(origin)
        if normalized is None or normalized not in _allowed_local_origins(host, scheme):
            return ("local_origin_denied", "拒绝跨来源访问本地服务")
    return None


def assert_local_request_origin_and_host(request: Request) -> None:
    """Enforce Host and Origin checks for HTTP requests in personal/desktop mode."""
    if not is_local_origin_host_guard_enabled():
        return
    rejection = _validate_headers(
        host=request.headers.get("host"),
        origin=request.headers.get("origin"),
        sec_fetch_site=request.headers.get("sec-fetch-site"),
        scheme=request.url.scheme,
    )
    if rejection is not None:
        code, message = rejection
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": code, "message": message},
        )


async def reject_if_disallowed_local_ws(websocket: WebSocket) -> bool:
    """Reject disallowed Host/Origin WebSocket handshakes with 1008."""
    if not is_local_origin_host_guard_enabled():
        return False
    rejection = _validate_headers(
        host=websocket.headers.get("host"),
        origin=websocket.headers.get("origin"),
        sec_fetch_site=websocket.headers.get("sec-fetch-site"),
        scheme=websocket.url.scheme,
    )
    if rejection is not None:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return True
    return False


def _header_value(scope: Scope, target: bytes) -> str | None:
    values = [
        value.decode("latin-1")
        for key, value in scope.get("headers", ())
        if key.lower() == target
    ]
    if not values:
        return None
    if len(values) > 1:
        return ",".join(values)
    return values[0]


class LocalOriginHostMiddleware:
    """Outermost ASGI middleware guarding HTTP and WebSocket in personal/desktop mode."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        scope_type = scope.get("type")
        if (
            scope_type not in {"http", "websocket"}
            or not is_local_origin_host_guard_enabled()
        ):
            await self.app(scope, receive, send)
            return

        host = _header_value(scope, b"host")
        origin = _header_value(scope, b"origin")
        sec_fetch_site = _header_value(scope, b"sec-fetch-site")
        scheme = str(
            scope.get("scheme") or ("ws" if scope_type == "websocket" else "http")
        )

        rejection = _validate_headers(
            host=host,
            origin=origin,
            sec_fetch_site=sec_fetch_site,
            scheme=scheme,
        )
        if rejection is None:
            await self.app(scope, receive, send)
            return

        code, message = rejection
        if scope_type == "websocket":
            await send(
                {"type": "websocket.close", "code": status.WS_1008_POLICY_VIOLATION}
            )
            return

        response = JSONResponse(
            status_code=status.HTTP_403_FORBIDDEN,
            content={"detail": {"code": code, "message": message}},
        )
        await response(scope, receive, send)
