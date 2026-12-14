from datetime import datetime
from typing import Literal
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.core.ratelimit import limiter
from app.db.enums import UserRole
from app.deps import get_db, require_roles
from app.services.recovery_service import get_registration_default
from app.schemas.me import (
    SmtpStatus,
    SystemSettingsOut,
    SystemSettingsReset,
    SystemSettingsUpdate,
)
from app.services.audit import AuditAction, AuditService
from app.services.email import SmtpConfigError, send_test_email
from app.services.plugin_egress_settings import (
    PLUGIN_ALLOWLIST_SPECS,
    normalize_plugin_allowlist,
    read_plugin_runtime_readiness,
)
from app.services.system_settings_service import (
    PLUGIN_ALLOWLIST_KEYS,
    SettingsVersionConflict,
    SystemSettingsService,
)
from app.services.identity_contracts import IdentityActorFacts

router = APIRouter()


async def _build_response(
    db: AsyncSession, actor_id: uuid.UUID, registration_default: bool | None
) -> SystemSettingsOut:
    """Build management readback from committed DB state, bypassing TTL cache."""

    snapshot = await SystemSettingsService.snapshot(
        db,
        actor_id,
        registration_default=registration_default,
    )
    cur = snapshot.values
    smtp_password_set = bool(cur.get("smtp_password"))
    smtp_configured = bool(
        cur.get("smtp_host") and cur.get("smtp_port") and cur.get("smtp_from")
    )
    return SystemSettingsOut(
        environment=settings.environment,
        invitation_ttl_days=cur["invitation_ttl_days"],
        frontend_base_url=cur["frontend_base_url"],
        smtp=SmtpStatus(
            host=cur.get("smtp_host"),
            port=cur.get("smtp_port"),
            user=cur.get("smtp_user"),
            from_address=cur.get("smtp_from"),
            password_set=smtp_password_set,
            configured=smtp_configured,
        ),
        allow_open_registration=cur["allow_open_registration"],
        max_invitations_per_day=cur["max_invitations_per_day"],
        offline_threshold_minutes=cur["offline_threshold_minutes"],
        dataset_import_max_files=cur["dataset_import_max_files"],
        dataset_import_max_total_bytes=cur["dataset_import_max_total_bytes"],
        task_create_sync_threshold=cur["task_create_sync_threshold"],
        video_chunk_warmup_lookahead=cur["video_chunk_warmup_lookahead"],
        version=snapshot.version,
        metadata=SystemSettingsService.metadata(snapshot),
    )


async def _version_conflict_response(
    db: AsyncSession,
    exc: SettingsVersionConflict,
    actor_id: uuid.UUID,
    registration_default: bool | None,
) -> HTTPException:
    await db.rollback()
    latest = await _build_response(db, actor_id, registration_default)
    return HTTPException(
        status_code=status.HTTP_409_CONFLICT,
        detail={
            "message": "系统设置已被其他管理员更新，请读取最新值后重试。",
            "expected_version": exc.expected,
            "version": latest.version,
            "settings": latest.model_dump(mode="json"),
        },
    )


@router.get("/system", response_model=SystemSettingsOut)
async def get_system_settings(
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    registration_default: bool = Depends(get_registration_default),
):
    return await _build_response(db, actor.id, registration_default)


@router.patch("/system", response_model=SystemSettingsOut)
async def update_system_settings(
    payload: SystemSettingsUpdate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    registration_default: bool = Depends(get_registration_default),
):
    keys = (
        "allow_open_registration",
        "invitation_ttl_days",
        "frontend_base_url",
        "smtp_host",
        "smtp_port",
        "smtp_user",
        "smtp_password",
        "smtp_from",
        "max_invitations_per_day",
        "offline_threshold_minutes",
        "dataset_import_max_files",
        "dataset_import_max_total_bytes",
        "task_create_sync_threshold",
        "video_chunk_warmup_lookahead",
    )
    updates = {
        key: getattr(payload, key)
        for key in keys
        if key in payload.model_fields_set and getattr(payload, key) is not None
    }
    if not updates:
        return await _build_response(db, actor.id, registration_default)

    try:
        changes = await SystemSettingsService.set_many(
            db,
            updates,
            actor.id,
            expected_version=payload.expected_version,
            registration_default=registration_default,
        )
    except SettingsVersionConflict as exc:
        raise await _version_conflict_response(db, exc, actor.id, registration_default)
    except ValueError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)
        ) from exc

    if changes:
        await AuditService.log(
            db,
            actor=actor,
            action=AuditAction.SYSTEM_SETTINGS_UPDATE,
            target_type="system",
            target_id="settings",
            request=request,
            status_code=200,
            detail=changes,
        )
    await db.commit()
    return await _build_response(db, actor.id, registration_default)


@router.post("/system/reset", response_model=SystemSettingsOut)
async def reset_system_settings(
    payload: SystemSettingsReset,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    registration_default: bool = Depends(get_registration_default),
):
    try:
        changes = await SystemSettingsService.reset_many(
            db,
            payload.keys,
            actor.id,
            expected_version=payload.expected_version,
            registration_default=registration_default,
        )
    except SettingsVersionConflict as exc:
        raise await _version_conflict_response(db, exc, actor.id, registration_default)
    except ValueError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)
        ) from exc

    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.SYSTEM_SETTINGS_UPDATE,
        target_type="system",
        target_id="settings",
        request=request,
        status_code=200,
        detail={
            "operation": "reset",
            "keys": payload.keys,
            "changes": changes,
        },
    )
    await db.commit()
    return await _build_response(db, actor.id, registration_default)


@router.post("/system/test-smtp", status_code=200)
@limiter.limit("3/minute")
async def test_smtp(
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
):
    """用当前 DB override 的 SMTP 配置发一封测试邮件到 actor.email。"""
    try:
        result = await send_test_email(db, actor.id)
    except SmtpConfigError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))
    return {"ok": True, **result}


PluginAllowlistKey = Literal[
    "inference_plugin_private_host_allowlist",
    "inference_plugin_loopback_host_allowlist",
    "format_adapter_host_allowlist",
    "format_adapter_allow_insecure_http_hosts",
    "notification_channel_host_allowlist",
    "notification_channel_allow_insecure_http_hosts",
    "plugin_catalog_source_host_allowlist",
]


class PluginAllowlistItemOut(BaseModel):
    key: PluginAllowlistKey
    group: Literal["inference", "format_adapter", "notification_channel", "catalog"]
    label: str
    env_var: str
    description: str
    entries: list[str]
    deployment_default: list[str]
    source: Literal["deployment", "database"]
    updated_at: datetime | None = None
    updated_by: str | None = None


class PluginRuntimeReadinessOut(BaseModel):
    format_adapter_encryption_key_configured: bool
    notification_channel_encryption_key_configured: bool
    training_enabled: bool
    training_heartbeat_timeout_seconds: int
    notification_channel_verify_rate_limit_per_minute: int
    notification_channel_sweep_interval_seconds: int


class PluginSettingsOut(BaseModel):
    version: str
    allowlists: list[PluginAllowlistItemOut]
    readiness: PluginRuntimeReadinessOut


class PluginAllowlistsUpdateIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_version: str | None = None
    allowlists: dict[PluginAllowlistKey, list[str]] = Field(min_length=1)


async def _build_plugin_settings_response(
    db: AsyncSession, actor_id: uuid.UUID, registration_default: bool | None
) -> PluginSettingsOut:
    snapshot = await SystemSettingsService.snapshot(
        db, actor_id, registration_default=registration_default
    )
    items: list[PluginAllowlistItemOut] = []
    for spec in PLUGIN_ALLOWLIST_SPECS:
        row = snapshot.rows.get(spec.key)
        raw_env = getattr(settings, spec.key, [])
        deployment_default = (
            [str(entry) for entry in raw_env] if isinstance(raw_env, list) else []
        )
        raw_val = snapshot.values.get(spec.key)
        effective = (
            [str(entry) for entry in raw_val] if isinstance(raw_val, list) else []
        )
        source: Literal["deployment", "database"] = (
            "database" if row is not None and row.is_override else "deployment"
        )
        items.append(
            PluginAllowlistItemOut(
                key=spec.key,  # type: ignore[arg-type]
                group=spec.group,  # type: ignore[arg-type]
                label=spec.label,
                env_var=spec.env_var,
                description=spec.description,
                entries=effective,
                deployment_default=deployment_default,
                source=source,
                updated_at=row.updated_at if row is not None else None,
                updated_by=row.updated_by if row is not None else None,
            )
        )
    return PluginSettingsOut(
        version=snapshot.version,
        allowlists=items,
        readiness=PluginRuntimeReadinessOut(**read_plugin_runtime_readiness()),
    )


async def _plugin_settings_conflict(
    db: AsyncSession,
    exc: SettingsVersionConflict,
    actor_id: uuid.UUID,
    registration_default: bool | None,
) -> HTTPException:
    await db.rollback()
    latest = await _build_plugin_settings_response(db, actor_id, registration_default)
    return HTTPException(
        status_code=status.HTTP_409_CONFLICT,
        detail={
            "message": "插件出网设置已被其他管理员更新，请读取最新值后重试。",
            "expected_version": exc.expected,
            "version": latest.version,
            "settings": latest.model_dump(mode="json"),
        },
    )


@router.get("/plugins", response_model=PluginSettingsOut)
async def get_plugin_settings(
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    registration_default: bool = Depends(get_registration_default),
) -> PluginSettingsOut:
    return await _build_plugin_settings_response(db, actor.id, registration_default)


@router.put("/plugins/allowlists", response_model=PluginSettingsOut)
async def update_plugin_allowlists(
    payload: PluginAllowlistsUpdateIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    registration_default: bool = Depends(get_registration_default),
) -> PluginSettingsOut:
    updates: dict[str, list[str]] = {}
    for key, raw_entries in payload.allowlists.items():
        try:
            updates[key] = normalize_plugin_allowlist(key, raw_entries)
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"{key}: {exc}",
            ) from None

    try:
        changes = await SystemSettingsService.set_many(
            db,
            updates,
            actor.id,
            expected_version=payload.expected_version,
            registration_default=registration_default,
        )
    except SettingsVersionConflict as exc:
        raise await _plugin_settings_conflict(db, exc, actor.id, registration_default)
    except ValueError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)
        ) from exc

    if changes:
        await AuditService.log(
            db,
            actor=actor,
            action=AuditAction.PLUGIN_ALLOWLIST_UPDATE,
            target_type="system",
            target_id="plugin_allowlists",
            request=request,
            status_code=200,
            detail=changes,
        )
    await db.commit()
    return await _build_plugin_settings_response(db, actor.id, registration_default)


@router.delete("/plugins/allowlists/{key}", response_model=PluginSettingsOut)
async def reset_plugin_allowlist(
    key: PluginAllowlistKey,
    request: Request,
    expected_version: str | None = None,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    registration_default: bool = Depends(get_registration_default),
) -> PluginSettingsOut:
    if key not in PLUGIN_ALLOWLIST_KEYS:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="未知的插件白名单键"
        )
    try:
        changes = await SystemSettingsService.reset_many(
            db,
            [key],
            actor.id,
            expected_version=expected_version,
            registration_default=registration_default,
        )
    except SettingsVersionConflict as exc:
        raise await _plugin_settings_conflict(db, exc, actor.id, registration_default)
    except ValueError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)
        ) from exc

    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.PLUGIN_ALLOWLIST_UPDATE,
        target_type="system",
        target_id=key,
        request=request,
        status_code=200,
        detail={"operation": "reset", "key": key, "changes": changes},
    )
    await db.commit()
    return await _build_plugin_settings_response(db, actor.id, registration_default)
