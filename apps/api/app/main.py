from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, Request
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from yoao_mask_store.contract import MaskContentFailure
from app.modules.workspace.configuration_policy import ConfigurationPolicyError
from app.config import settings
from app.api.v1.router import api_router
from app.assembly.builders import mount_root_routers
from app.api.v1.ws import close_redis_pool as _close_ws_redis_pool
from app.api.v1.bug_reports import close_bug_reopen_redis_pool
from app.core.logging import setup_logging
from slowapi import _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded
from slowapi.middleware import SlowAPIASGIMiddleware

from app.core.local_origin_guard import LocalOriginHostMiddleware
from app.core.ratelimit import limiter
from app.middleware.audit import AuditMiddleware
from app.middleware.request_id import RequestIDMiddleware
from app.middleware.security_headers import SecurityHeadersMiddleware
from app.middleware.upload_body_limits import UploadBodyLimitMiddleware
from app.services.storage import storage_service
from app.services.ml_routing.contracts import RoutingError
from app.services.labeling_prediction_contract import ApplyPredictionResultError
from app.services.identity_contracts import IdentityBriefsUnavailable
from app.deps import get_db
from sqlalchemy.ext.asyncio import AsyncSession

import logging

if settings.environment == "production" and (
    "cors_allow_origins" not in settings.model_fields_set
    or not any(origin.strip() for origin in settings.cors_allow_origins)
):
    raise RuntimeError(
        "production 环境必须显式设置 CORS_ALLOW_ORIGINS（非空 JSON 列表或逗号分隔）"
    )

logger = logging.getLogger(__name__)

setup_logging(level="DEBUG" if settings.debug else "INFO")


if settings.sentry_dsn:
    import sentry_sdk
    from sentry_sdk.integrations.fastapi import FastApiIntegration
    from sentry_sdk.integrations.sqlalchemy import SqlalchemyIntegration

    def _sentry_before_send(event, hint):
        req = (event or {}).get("request") or {}
        headers = req.get("headers") or {}
        if isinstance(headers, dict):
            for k in list(headers.keys()):
                if k.lower() == "authorization":
                    headers[k] = "[REDACTED]"
        return event

    sentry_sdk.init(
        dsn=settings.sentry_dsn,
        environment=settings.sentry_environment,
        traces_sample_rate=settings.sentry_traces_sample_rate,
        integrations=[FastApiIntegration(), SqlalchemyIntegration()],
        before_send=_sentry_before_send,
        send_default_pii=False,
    )


@asynccontextmanager
async def lifespan(app: FastAPI):
    from yoao.contracts.inference.backend_control_client import (
        backend_control_transport_pool,
    )
    from yoao_media_runtime.additional_original import (
        load_additional_original_config,
    )

    load_additional_original_config()
    if (
        settings.environment == "production"
        and settings.secret_key == "dev-secret-change-in-production"
    ):
        raise RuntimeError(
            "PRODUCTION ENVIRONMENT DETECTED WITH DEFAULT SECRET KEY. "
            "Set SECRET_KEY to a strong random value in your .env file."
        )
    if settings.environment == "production" and not settings.sentry_dsn:
        logger.warning(
            "Production environment has no SENTRY_DSN configured; "
            "error tracking is disabled. Set SENTRY_DSN in .env to enable."
        )
    from app.core.master_key import verify_or_initialize_master_key_in_db
    from app.db.base import AsyncSessionLocal
    from app.services.plugin_control_access import initialize_control_capabilities
    from app.services.plugin_rpc_proxy import rpc_audits, warm_plugin_rpc_pool

    async with AsyncSessionLocal() as master_key_session:
        fingerprint = await verify_or_initialize_master_key_in_db(master_key_session)
    if settings.yoao_edition == "personal":
        from app.services.personal_local_session import ensure_personal_local_user

        async with AsyncSessionLocal() as personal_session:
            await ensure_personal_local_user(personal_session)
            await personal_session.commit()
    initialize_control_capabilities(fingerprint=fingerprint)
    async with backend_control_transport_pool():
        await warm_plugin_rpc_pool(AsyncSessionLocal)
        storage_service.ensure_all_buckets()
        from app.services.original_playback_registry import PlaybackRegistry
        from app.services.ondemand_worker_wake import (
            OnDemandQueueReconciler,
            reset_publisher_wake_dispatcher,
        )

        playback_registry = PlaybackRegistry()
        app.state.original_playback_registry = playback_registry
        playback_registry.start_reaper()
        ondemand_reconciler = OnDemandQueueReconciler.from_env(
            broker_url=settings.effective_celery_broker,
        )
        if ondemand_reconciler is not None:
            ondemand_reconciler.start()
        app.state.ondemand_reconciler = ondemand_reconciler
        try:
            yield
        finally:
            if ondemand_reconciler is not None:
                ondemand_reconciler.stop()
            reset_publisher_wake_dispatcher()
            try:
                await rpc_audits.drain()
                await playback_registry.shutdown()
                remaining = playback_registry.diagnostics()
                if remaining["stages"]:
                    raise RuntimeError(f"Original playback did not drain: {remaining}")
            finally:
                try:
                    await _close_ws_redis_pool()
                    await close_bug_reopen_redis_pool()
                except Exception:
                    pass


app = FastAPI(title=settings.app_name, version=settings.app_version, lifespan=lifespan)
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)


async def _routing_error_handler(_request: Request, exc: RoutingError):
    """Expose router rejections with their stable HTTP/error-code contract."""

    headers = (
        {"Retry-After": str(exc.retry_after)} if exc.retry_after is not None else None
    )
    return JSONResponse(
        status_code=exc.http_status,
        content={"detail": exc.as_detail()},
        headers=headers,
    )


app.add_exception_handler(RoutingError, _routing_error_handler)


async def _mask_content_error_handler(_request: Request, _exc: MaskContentFailure):
    return JSONResponse(
        status_code=503,
        content={"detail": {"reason": "mask_storage_unavailable", "retryable": True}},
    )


app.add_exception_handler(MaskContentFailure, _mask_content_error_handler)


async def _identity_briefs_error_handler(
    _request: Request, _exc: IdentityBriefsUnavailable
):
    return JSONResponse(status_code=503, content={"detail": "身份资料服务暂不可用"})


app.add_exception_handler(IdentityBriefsUnavailable, _identity_briefs_error_handler)


async def _configuration_policy_error_handler(
    _request: Request, exc: ConfigurationPolicyError
):
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": exc.detail},
        headers=exc.headers,
    )


app.add_exception_handler(ConfigurationPolicyError, _configuration_policy_error_handler)


async def _apply_prediction_result_error_handler(
    _request: Request, exc: ApplyPredictionResultError
):
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": exc.detail},
        headers=exc.headers,
    )


app.add_exception_handler(
    ApplyPredictionResultError, _apply_prediction_result_error_handler
)


async def _request_validation_error_handler(
    request: Request, exc: RequestValidationError
):
    """Keep specialized 422 envelopes stable and omit credential input/context."""

    path = request.url.path
    if path in {
        "/api/v1/auth/me/password",
        "/api/v1/auth/reset-password",
        "/api/v1/auth/verify-email",
        "/api/v1/auth/register-open",
        "/api/v1/auth/local-session/exchange",
    } or path.startswith("/api/v1/admin/ml-integrations/plugins/"):
        return JSONResponse(
            status_code=422,
            content={
                "detail": [
                    {"type": error["type"], "loc": error["loc"], "msg": error["msg"]}
                    for error in exc.errors()
                ]
            },
        )
    is_registry_write = request.method in {"POST", "PUT"} and path.startswith(
        "/api/v1/admin/ml-integrations/registry"
    )
    errors = exc.errors()
    gpu_errors = []
    if is_registry_write:
        for error in errors:
            location = tuple(str(part) for part in error.get("loc", ()))
            message = str(error.get("msg", "GPU 资源配置无效"))
            gpu_fields = (
                "gpu_resource_id",
                "vram_budget_mb",
                "eviction_priority",
            )
            if any(field in location for field in gpu_fields) or any(
                field in message for field in gpu_fields
            ):
                gpu_errors.append((location, message))
    if not gpu_errors:
        return await request_validation_exception_handler(request, exc)

    diagnostics = []
    for location, message in gpu_errors:
        field = next(
            (
                candidate
                for candidate in (
                    "gpu_resource_id",
                    "vram_budget_mb",
                    "eviction_priority",
                )
                if candidate in location or candidate in message
            ),
            "gpu_resource_id",
        )
        diagnostics.append(
            {
                "code": "gpu_config_invalid",
                "level": "blocker",
                "message": message.removeprefix("Value error, "),
                "field": field,
                "resource_id": None,
                "backend_id": None,
            }
        )
    return JSONResponse(
        status_code=422,
        content={
            "detail": {
                "error_code": "gpu_config_invalid",
                "message": diagnostics[0]["message"],
                "diagnostics": diagnostics,
            }
        },
    )


app.add_exception_handler(RequestValidationError, _request_validation_error_handler)

if any(
    limiter.get_app_config(key)
    for key in (
        "RATELIMIT_DEFAULT",
        "RATELIMIT_APPLICATION",
        "RATELIMIT_IN_MEMORY_FALLBACK",
    )
):
    app.add_middleware(SlowAPIASGIMiddleware)
app.add_middleware(AuditMiddleware)
app.add_middleware(RequestIDMiddleware)
if settings.environment == "production":
    app.add_middleware(SecurityHeadersMiddleware)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_allow_origins,
    allow_origin_regex=settings.effective_cors_origin_regex,
    allow_credentials=True,
    allow_methods=["*"]
    if settings.environment != "production"
    else settings.cors_allow_methods,
    allow_headers=["*"]
    if settings.environment != "production"
    else settings.cors_allow_headers,
    expose_headers=[
        "Idempotency-Key",
        "X-Request-ID",
        "X-Original-Content-Id",
        "X-Original-Owner-Kind",
        "X-Content-SHA256",
    ],
)

app.add_middleware(UploadBodyLimitMiddleware)
app.add_middleware(LocalOriginHostMiddleware)

app.include_router(api_router, prefix="/api/v1")
mount_root_routers(app, settings)

from prometheus_client import (  # noqa: E402
    make_asgi_app as _prom_app,
    CONTENT_TYPE_LATEST,
)
from starlette.responses import Response as StarletteResponse  # noqa: E402

_prom_asgi = _prom_app()


@app.get("/metrics", include_in_schema=False)
async def metrics(db: AsyncSession = Depends(get_db)):
    from prometheus_client import generate_latest
    from app.observability.mask_ai import refresh_mask_ai_inventory_safely

    await refresh_mask_ai_inventory_safely(db)
    return StarletteResponse(content=generate_latest(), media_type=CONTENT_TYPE_LATEST)


from app.core.loopback_gateway import mount_loopback_gateway  # noqa: E402

mount_loopback_gateway(app)
