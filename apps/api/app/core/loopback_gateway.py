from __future__ import annotations

import os
from pathlib import Path
from urllib.parse import unquote, urlsplit

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, StreamingResponse

from app.config import settings

_ALLOWED_PROXY_METHODS = ("GET", "HEAD", "PUT", "DELETE", "OPTIONS")
_FORWARD_REQUEST_HEADERS = frozenset(
    {
        "range",
        "if-none-match",
        "if-modified-since",
        "if-match",
        "if-unmodified-since",
        "content-type",
        "content-length",
        "content-md5",
        "accept",
    }
)
_FORWARD_RESPONSE_HEADERS = frozenset(
    {
        "content-type",
        "content-length",
        "content-range",
        "accept-ranges",
        "etag",
        "last-modified",
        "cache-control",
        "content-disposition",
        "x-amz-version-id",
        "x-amz-request-id",
    }
)
_RESERVED_PREFIXES = ("/api", "/ws", "/health", "/metrics")


def resolve_s3_proxy_config() -> tuple[str, str, str] | None:
    if settings.yoao_runtime not in {"host", "desktop"}:
        return None
    explicit_prefix = os.environ.get("YOAO_S3_PROXY_PREFIX", "").strip()
    public_url = settings.s3_public_url.strip().rstrip("/")
    prefix = ""
    signed_host = ""

    if public_url.startswith("/"):
        prefix = public_url
        signed_host = settings.s3_endpoint.strip()
    elif public_url.startswith(("http://", "https://")):
        parsed = urlsplit(public_url)
        if parsed.path and parsed.path != "/":
            prefix = parsed.path.rstrip("/")
            signed_host = parsed.netloc
    if explicit_prefix:
        prefix = "/" + explicit_prefix.strip("/")
        if not signed_host:
            signed_host = settings.s3_endpoint.strip()

    if not prefix or not settings.s3_endpoint.strip():
        return None
    scheme = "https" if settings.s3_use_ssl else "http"
    upstream_base = f"{scheme}://{settings.s3_endpoint.strip()}"
    return prefix, upstream_base, signed_host


def resolve_spa_dist_dir() -> Path | None:
    if settings.yoao_runtime not in {"host", "desktop"}:
        return None
    raw = os.environ.get("YOAO_SPA_DIST_DIR", "").strip()
    if not raw:
        return None
    dist = Path(raw).expanduser().resolve()
    if dist.is_dir() and (dist / "index.html").is_file():
        return dist
    return None


def _strip_raw_prefix(raw_path: bytes, prefix: str) -> str:
    prefix_bytes = prefix.encode("ascii")
    if raw_path == prefix_bytes:
        return "/"
    if raw_path.startswith(prefix_bytes + b"/"):
        stripped = raw_path[len(prefix_bytes) :]
        return stripped.decode("latin-1")
    return ""


def _has_traversal_segment(path: str) -> bool:
    for candidate in (path, unquote(path), unquote(unquote(path))):
        normalized = candidate.replace("\\", "/")
        for part in normalized.split("/"):
            if part == "..":
                return True
    return False


def mount_loopback_gateway(
    app: FastAPI,
    *,
    s3_proxy_config: tuple[str, str, str] | None = None,
    spa_dist_dir: Path | None = None,
) -> dict[str, object]:
    proxy_cfg = (
        s3_proxy_config if s3_proxy_config is not None else resolve_s3_proxy_config()
    )
    dist_dir = spa_dist_dir if spa_dist_dir is not None else resolve_spa_dist_dir()
    mounted: dict[str, object] = {"s3_proxy": None, "spa_dir": None}

    if proxy_cfg is not None:
        prefix, upstream_base, signed_host = proxy_cfg

        async def _s3_proxy(request: Request, _rest: str = ""):
            raw_path: bytes = request.scope.get("raw_path") or request.url.path.encode(
                "latin-1"
            )
            target_path = _strip_raw_prefix(raw_path, prefix)
            if not target_path or _has_traversal_segment(target_path):
                raise HTTPException(status_code=400, detail="Invalid media proxy path")
            raw_query: bytes = request.scope.get("query_string") or b""
            query_part = f"?{raw_query.decode('latin-1')}" if raw_query else ""
            upstream_url = f"{upstream_base}{target_path}{query_part}"

            upstream_headers: dict[str, str] = {"host": signed_host}
            for key, value in request.headers.items():
                lower = key.lower()
                if lower in _FORWARD_REQUEST_HEADERS or lower.startswith("x-amz-"):
                    upstream_headers[key] = value

            body = (
                await request.body()
                if request.method in {"PUT", "POST", "DELETE"}
                else None
            )
            client = httpx.AsyncClient(follow_redirects=False, timeout=60.0)
            req = client.build_request(
                method=request.method,
                url=upstream_url,
                headers=upstream_headers,
                content=body,
            )
            try:
                upstream_resp = await client.send(req, stream=True)
            except httpx.HTTPError:
                await client.aclose()
                raise HTTPException(
                    status_code=502, detail="Object storage upstream unavailable"
                ) from None

            resp_headers = {
                k: v
                for k, v in upstream_resp.headers.items()
                if k.lower() in _FORWARD_RESPONSE_HEADERS
            }

            async def _stream():
                try:
                    async for chunk in upstream_resp.aiter_bytes():
                        yield chunk
                finally:
                    await upstream_resp.aclose()
                    await client.aclose()

            return StreamingResponse(
                _stream(),
                status_code=upstream_resp.status_code,
                headers=resp_headers,
            )

        app.add_api_route(
            f"{prefix}/{{_rest:path}}",
            _s3_proxy,
            methods=list(_ALLOWED_PROXY_METHODS),
            include_in_schema=False,
        )
        mounted["s3_proxy"] = {
            "prefix": prefix,
            "upstream_base": upstream_base,
            "signed_host": signed_host,
        }

    if dist_dir is not None:
        dist_root = dist_dir.resolve()
        index_html = dist_root / "index.html"
        s3_prefix = proxy_cfg[0] if proxy_cfg is not None else None

        @app.get("/{full_path:path}", include_in_schema=False)
        async def _serve_spa(full_path: str):
            req_path = "/" + full_path.lstrip("/")
            if any(
                req_path == reserved or req_path.startswith(reserved + "/")
                for reserved in _RESERVED_PREFIXES
            ):
                raise HTTPException(status_code=404, detail="Not Found")
            if s3_prefix and (
                req_path == s3_prefix or req_path.startswith(s3_prefix + "/")
            ):
                raise HTTPException(status_code=404, detail="Not Found")
            if full_path and not _has_traversal_segment(full_path):
                candidate = (dist_root / full_path).resolve()
                if candidate.is_relative_to(dist_root) and candidate.is_file():
                    return FileResponse(candidate)
            return FileResponse(index_html)

        mounted["spa_dir"] = str(dist_root)

    return mounted
