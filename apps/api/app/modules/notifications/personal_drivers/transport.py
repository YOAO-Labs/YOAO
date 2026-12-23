"""Public-HTTPS-only, IP-pinned HTTP transport for builtin personal notification drivers."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

from ..channel_host_guard import (
    ChannelHostDenied,
    DnsResolver,
    build_pinned_network_backend,
    resolve_pinned_channel_ips,
)

MAX_PERSONAL_RESPONSE_BYTES = 4096


class PersonalTransportError(RuntimeError):
    def __init__(self, reason: str, *, retryable: bool) -> None:
        super().__init__(reason)
        self.reason = reason
        self.retryable = retryable


@dataclass(frozen=True)
class PersonalHttpResponse:
    status_code: int
    body: bytes
    retry_after_header: str | None


class PersonalPublicHttpsTransport:
    """Hardened outbound HTTPS client that strictly forbids private/loopback/HTTP targets."""

    def __init__(
        self,
        *,
        connect_timeout: float = 3.0,
        read_timeout: float = 10.0,
        resolver: DnsResolver | None = None,
        transport: Any = None,
    ) -> None:
        self._connect_timeout = float(connect_timeout)
        self._read_timeout = float(read_timeout)
        self._resolver = resolver
        self._custom_transport = transport

    def _assert_public_https(self, url: str) -> None:
        parsed = urlsplit(url)
        if parsed.scheme != "https" or not parsed.hostname:
            raise ChannelHostDenied("personal channels require public HTTPS URLs")
        if parsed.username is not None or parsed.password is not None:
            raise ChannelHostDenied("credentials in URL are forbidden")
        if parsed.port is not None and parsed.port != 443:
            raise ChannelHostDenied("personal channels require HTTPS port 443")
        resolve_pinned_channel_ips(
            parsed.hostname,
            allow_insecure_http_hosts=(),
            host_allowlist=(),
            resolver=self._resolver,
        )

    def _make_client(self):
        import httpx

        timeout = httpx.Timeout(self._read_timeout, connect=self._connect_timeout)
        if self._custom_transport is not None:
            return httpx.AsyncClient(
                timeout=timeout,
                follow_redirects=False,
                trust_env=False,
                transport=self._custom_transport,
            )

        import httpcore

        backend = build_pinned_network_backend(
            host_allowlist=(),
            resolver=self._resolver,
        )
        pool = httpcore.AsyncConnectionPool(
            network_backend=backend,
            retries=0,
        )

        class _PinnedResponseStream(httpx.AsyncByteStream):
            def __init__(self, inner: Any) -> None:
                self._inner = inner

            async def __aiter__(self):
                async for part in self._inner:
                    yield part

            async def aclose(self) -> None:
                await self._inner.aclose()

        class _PinnedTransport(httpx.AsyncBaseTransport):
            async def handle_async_request(
                self, request: httpx.Request
            ) -> httpx.Response:
                hc_req = httpcore.Request(
                    method=request.method.encode("ascii"),
                    url=httpcore.URL(
                        scheme=request.url.scheme.encode("ascii"),
                        host=request.url.host.encode("ascii"),
                        port=request.url.port,
                        target=request.url.raw_path,
                    ),
                    headers=request.headers.raw,
                    content=request.content,
                    extensions=request.extensions,
                )
                hc_resp = await pool.handle_async_request(hc_req)
                return httpx.Response(
                    status_code=hc_resp.status,
                    headers=hc_resp.headers,
                    stream=_PinnedResponseStream(hc_resp.stream),
                    extensions=hc_resp.extensions,
                )

            async def aclose(self) -> None:
                await pool.aclose()

        return httpx.AsyncClient(
            timeout=timeout,
            follow_redirects=False,
            trust_env=False,
            transport=_PinnedTransport(),
        )

    async def _request_json(
        self,
        method: str,
        url: str,
        payload: dict[str, Any] | bytes | None = None,
        *,
        headers: dict[str, str] | None = None,
    ) -> PersonalHttpResponse:
        import httpx
        import json as _json

        try:
            self._assert_public_https(url)
        except ChannelHostDenied as exc:
            raise PersonalTransportError(
                f"host_denied:{str(exc)[:80]}", retryable=False
            ) from exc

        req_headers = {
            "Accept": "application/json",
            "User-Agent": "YOAO-Notifications/1.0",
        }
        body_bytes: bytes | None = None
        if payload is not None:
            req_headers["Content-Type"] = "application/json; charset=utf-8"
            body_bytes = (
                bytes(payload)
                if isinstance(payload, (bytes, bytearray))
                else _json.dumps(
                    payload, separators=(",", ":"), ensure_ascii=False
                ).encode("utf-8")
            )
        if headers:
            req_headers.update(headers)

        try:
            async with self._make_client() as client:
                stream_kwargs: dict[str, Any] = {"headers": req_headers}
                if body_bytes is not None:
                    stream_kwargs["content"] = body_bytes
                async with client.stream(method, url, **stream_kwargs) as response:
                    if 300 <= response.status_code < 400:
                        raise PersonalTransportError(
                            "redirect_forbidden", retryable=False
                        )
                    buf = bytearray()
                    async for chunk in response.aiter_bytes(
                        chunk_size=MAX_PERSONAL_RESPONSE_BYTES + 1
                    ):
                        if len(buf) + len(chunk) > MAX_PERSONAL_RESPONSE_BYTES:
                            buf.extend(chunk[: MAX_PERSONAL_RESPONSE_BYTES - len(buf)])
                            break
                        buf.extend(chunk)
                    return PersonalHttpResponse(
                        status_code=response.status_code,
                        body=bytes(buf),
                        retry_after_header=response.headers.get("retry-after"),
                    )
        except PersonalTransportError:
            raise
        except ChannelHostDenied as exc:
            raise PersonalTransportError(
                f"host_denied:{str(exc)[:80]}", retryable=False
            ) from exc
        except (httpx.TimeoutException, asyncio.TimeoutError) as exc:
            raise PersonalTransportError("timeout", retryable=True) from exc
        except httpx.HTTPError as exc:
            raise PersonalTransportError("network_error", retryable=True) from exc

    async def get_json(
        self,
        url: str,
        *,
        headers: dict[str, str] | None = None,
    ) -> PersonalHttpResponse:
        return await self._request_json("GET", url, None, headers=headers)

    async def post_json(
        self,
        url: str,
        payload: dict[str, Any] | bytes,
        *,
        headers: dict[str, str] | None = None,
    ) -> PersonalHttpResponse:
        return await self._request_json("POST", url, payload, headers=headers)
