"""Super-admin platform custom plugin catalog management endpoints."""

from __future__ import annotations

import base64

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StrictStr
from sqlalchemy.ext.asyncio import AsyncSession
from yoao.contracts.inference.plugin import validate_plugin_icon_path

from app.core.ratelimit import limiter
from app.db.enums import UserRole
from app.deps import get_db, require_plugin_deployer_auth, require_roles
from app.services.audit import AuditAction, AuditService
from app.services.custom_plugin_catalog import (
    CustomPluginCatalogEntryOut,
    CustomPluginCatalogError,
    CustomPluginCatalogMutationResponse,
    CustomPluginCatalogStorePostgresData,
    CustomPluginCatalogUpsertRequest,
    build_custom_catalog_upsert_payload,
)
from app.services.identity_contracts import IdentityActorFacts
from app.services.plugin_icon_store import (
    PluginIconError,
    PublishedPluginIconOut,
    sanitize_and_publish_icon,
)

router = APIRouter()


class PublishPluginIconRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    path_hint: StrictStr = Field(min_length=1, max_length=128)
    content_base64: StrictStr = Field(min_length=1, max_length=92_000)


@router.post(
    "/icons",
    response_model=PublishedPluginIconOut,
)
@limiter.limit("60/minute")
async def publish_plugin_icon(
    request: Request,
    payload: PublishPluginIconRequest,
    db: AsyncSession = Depends(get_db),
    _actor: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> PublishedPluginIconOut:
    """Sanitize and publish bounded plugin icon bytes into the content-addressed store."""
    _ = request
    try:
        canonical_path = validate_plugin_icon_path(payload.path_hint)
        assert canonical_path is not None
    except ValueError as exc:
        raise HTTPException(
            status_code=422,
            detail={"error_code": "invalid_icon_path", "message": str(exc)},
        ) from None
    try:
        raw_bytes = base64.b64decode(
            payload.content_base64.encode("ascii"), validate=True
        )
    except Exception:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "invalid_icon_base64",
                "message": "图标 Base64 编码格式无效。",
            },
        ) from None
    try:
        published = await sanitize_and_publish_icon(db, raw_bytes, canonical_path)
    except PluginIconError as exc:
        raise HTTPException(
            status_code=422,
            detail={"error_code": exc.code, "message": exc.message},
        ) from None
    await db.commit()
    return published


@router.post(
    "/custom-catalog",
    response_model=CustomPluginCatalogMutationResponse,
)
@limiter.limit("30/minute")
async def upsert_custom_plugin_catalog_entry(
    request: Request,
    response: Response,
    payload: CustomPluginCatalogUpsertRequest,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> CustomPluginCatalogMutationResponse:
    """Create or revision-checked update a platform-shared third-party catalog entry."""
    try:
        validated = await build_custom_catalog_upsert_payload(
            db,
            payload,
            actor_id=actor.id,
        )
        result = await CustomPluginCatalogStorePostgresData(db).upsert_entry(validated)
    except CustomPluginCatalogError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail=exc.to_http_detail(),
        ) from None

    status_code = 201 if result.outcome == "created" else 200
    response.status_code = status_code
    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.PLUGIN_CUSTOM_CATALOG_UPSERTED,
        target_type="custom_plugin_catalog",
        target_id=result.entry.catalog_id,
        request=request,
        status_code=status_code,
        detail={
            "catalog_id": result.entry.catalog_id,
            "extension_point": result.entry.extension_point,
            "source_type": result.entry.source_type,
            "source_tier": result.entry.source_tier,
            "outcome": result.outcome,
            "revision": result.entry.revision,
            "content_hash": result.entry.content_hash,
            "has_valid_manifest": result.entry.has_valid_manifest,
            "install_eligible": result.entry.install_eligible,
        },
    )
    await db.commit()
    return result


@router.delete(
    "/custom-catalog/{catalog_id}",
    response_model=CustomPluginCatalogEntryOut,
)
@limiter.limit("30/minute")
async def delete_custom_plugin_catalog_entry(
    catalog_id: str,
    request: Request,
    expected_revision: int = Query(..., ge=1, le=2_147_483_647),
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> CustomPluginCatalogEntryOut:
    """Delete a platform-shared custom catalog entry without uninstalling runtime instances."""
    try:
        deleted = await CustomPluginCatalogStorePostgresData(db).delete_entry(
            catalog_id,
            expected_revision,
        )
    except CustomPluginCatalogError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail=exc.to_http_detail(),
        ) from None

    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.PLUGIN_CUSTOM_CATALOG_DELETED,
        target_type="custom_plugin_catalog",
        target_id=deleted.catalog_id,
        request=request,
        status_code=200,
        detail={
            "catalog_id": deleted.catalog_id,
            "extension_point": deleted.extension_point,
            "source_type": deleted.source_type,
            "deleted_revision": deleted.revision,
        },
    )
    await db.commit()
    return deleted
