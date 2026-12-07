"""Authenticated bounded HTTP facade for the independent Labeling Mask worker."""

from __future__ import annotations

import asyncio
import hmac
from uuid import UUID, uuid4

from fastapi import FastAPI, Request
from fastapi.responses import Response
from pydantic import BaseModel

from app.services.mask_gc_core import contract as c
from app.services.mask_gc_core.coordinator import NativeMaskGcData, run_cycle

_HTTP_ERROR_CODES = frozenset((*c.ErrorCode.__args__, "permission_denied"))


def _status_for(code: str) -> int:
    return {
        "invalid_request": 422,
        "invalid_response": 502,
        "content_deleting": 409,
        "content_epoch_changed": 409,
        "lease_lost": 409,
        "cursor_conflict": 409,
        "idempotency_conflict": 409,
        "storage_unavailable": 503,
        "permission_denied": 401,
    }.get(code, 502)


def _reply(
    data: BaseModel | dict | None = None, *, error: str | None = None, status: int = 200
):
    if error is None:
        payload = {
            "schema": c.SCHEMA,
            "ok": True,
            "data": data.model_dump(mode="json", by_alias=True)
            if isinstance(data, BaseModel)
            else data,
        }
    else:
        safe_code = error if error in _HTTP_ERROR_CODES else "invalid_response"
        payload = {
            "schema": c.SCHEMA,
            "ok": False,
            "error": {"code": safe_code},
        }
    try:
        raw = c.json_bytes(payload)
    except (ValueError, TypeError, RecursionError):
        raw = c.json_bytes(
            {
                "schema": c.SCHEMA,
                "ok": False,
                "error": {"code": "invalid_response"},
            }
        )
        status = 502
    if len(raw) > c.MAX_RESPONSE_BYTES:
        raw = c.json_bytes(
            {
                "schema": c.SCHEMA,
                "ok": False,
                "error": {"code": "invalid_response"},
            }
        )
        status = 502
    return Response(raw, status_code=status, media_type="application/json")


def create_app(
    data: NativeMaskGcData,
    storage,
    token: str,
    *,
    worker_id: UUID | None = None,
    run_lock: asyncio.Lock | None = None,
) -> FastAPI:
    if (
        not isinstance(token, str)
        or len(token) < 32
        or not token.isascii()
        or any(character.isspace() for character in token)
    ):
        raise ValueError("Labeling Mask GC runtime requires a valid service token")
    process_worker_id = worker_id or uuid4()
    admission = run_lock or asyncio.Lock()
    app = FastAPI(
        title="AAP Labeling Mask GC",
        version="1",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )

    @app.get("/health/live", include_in_schema=False)
    async def live():
        return Response(b"ok", media_type="text/plain")

    @app.get("/health/ready", include_in_schema=False)
    async def ready():
        try:
            await data.call("read_mask_gc_progress", c.ReadMaskGcProgressRequest())
            await asyncio.to_thread(storage.check_ready)
        except Exception:
            return Response(b"unavailable", status_code=503, media_type="text/plain")
        return Response(b"ok", media_type="text/plain")

    @app.post("/v1/mask-gc/run")
    async def run(request: Request):
        if not _authorized(request, token):
            return _reply(error="permission_denied", status=401)
        if admission.locked():
            return _reply(error="storage_unavailable", status=503)
        if _json_content_type(request) is False:
            return _reply(error="invalid_request", status=415)
        async with admission:
            try:
                raw = await _read_bounded(request)
            except Exception:
                return _reply(error="invalid_request", status=400)
            if raw is None:
                return _reply(error="invalid_request", status=413)
            try:
                body = c.RunRequest.model_validate(c.parse_json(raw))
            except (ValueError, TypeError, RecursionError, UnicodeError):
                return _reply(error="invalid_request", status=422)
            try:
                result = await run_cycle(
                    data,
                    storage,
                    worker_id=process_worker_id,
                    scan_pages=body.scan_pages,
                    delete_limit=body.delete_limit,
                    dry_run=body.dry_run,
                    after_key=body.after_key,
                )
                c.validate_run_stats(body, result)
                return _reply(result)
            except c.MaskGcFailure as exc:
                return _reply(error=exc.code, status=_status_for(exc.code))
            except Exception:
                return _reply(error="storage_unavailable", status=503)

    @app.post("/v1/mask-gc/progress")
    async def progress(request: Request):
        if not _authorized(request, token):
            return _reply(error="permission_denied", status=401)
        if _json_content_type(request) is False:
            return _reply(error="invalid_request", status=415)
        try:
            raw = await _read_bounded(request)
        except Exception:
            return _reply(error="invalid_request", status=400)
        if raw is None:
            return _reply(error="invalid_request", status=413)
        try:
            c.ProgressRequest.model_validate(c.parse_json(raw))
            result = await data.call(
                "read_mask_gc_progress", c.ReadMaskGcProgressRequest()
            )
            if not isinstance(result, c.ReadMaskGcProgressResult):
                result = c.ReadMaskGcProgressResult.model_validate(result)
            return _reply(result)
        except c.MaskGcFailure as exc:
            return _reply(error=exc.code, status=_status_for(exc.code))
        except (ValueError, TypeError, RecursionError, UnicodeError):
            return _reply(error="invalid_request", status=422)
        except Exception:
            return _reply(error="storage_unavailable", status=503)

    return app


def _authorized(request: Request, token: str) -> bool:
    supplied = request.headers.get("authorization", "").encode("utf-8")
    expected = ("Bearer " + token).encode("ascii")
    return hmac.compare_digest(supplied, expected)


def _json_content_type(request: Request) -> bool:
    return (
        request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        == "application/json"
    )


async def _read_bounded(request: Request) -> bytes | None:
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > c.MAX_REQUEST_BYTES:
            return None
        raw.extend(chunk)
    return bytes(raw)
