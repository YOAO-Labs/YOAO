"""API routes for pure-frontend workbench plugins (extension_point='workbench')."""

from __future__ import annotations

from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.deps import (
    get_current_user,
    get_db,
    require_project_owner,
    require_roles,
    require_scopes,
)
from app.config import settings
from app.db.enums import UserRole
from app.services.audit import AuditAction, AuditService
from app.services.identity_contracts import IdentityActorFacts
from app.services.plugin_bundle_verifier import MAX_WORKBENCH_BUNDLE_BYTES
from app.services.workbench_plugin_service import (
    WorkbenchPluginStore,
    compute_workbench_update_preflight,
    install_workbench_bundle,
    preflight_workbench_bundle,
    rollback_workbench_plugin,
    update_workbench_bundle,
)

_require_management_scope = require_scopes("*")
_require_plugin_manager = require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)
router = APIRouter(dependencies=[Depends(_require_management_scope)])


def _can_install(actor: IdentityActorFacts) -> bool:
    return actor.role == UserRole.SUPER_ADMIN or (
        settings.yoao_edition == "personal" and actor.role == UserRole.PROJECT_ADMIN
    )


def _require_plugin_installer(
    current_user: IdentityActorFacts = Depends(_require_management_scope),
) -> IdentityActorFacts:
    """Enforce team/personal edition approval authority (annotators/reviewers cannot approve)."""
    if _can_install(current_user):
        return current_user
    raise HTTPException(
        status_code=403,
        detail={
            "error_code": "plugin_install_forbidden",
            "message": "当前账号没有插件安装或审批权限。",
        },
    )


class WorkbenchPluginPreflightOut(BaseModel):
    model_config = ConfigDict(extra="ignore")

    bundle_sha256: str
    preflight_digest: str
    can_install: bool
    block_reason: str | None = None
    block_message: str | None = None
    remediation: str | None = None
    verification: dict[str, Any]
    compatibility: dict[str, Any]
    confirmation: dict[str, Any]
    manifest: dict[str, Any] | None = None
    ui_approval_diff: dict[str, Any] | None = None
    is_downgrade: bool = False


class WorkbenchPluginProjectBindingOut(BaseModel):
    project_id: str
    installation_id: str
    enabled: bool
    updated_at: str | None = None


class WorkbenchPluginInstallationOut(BaseModel):
    model_config = ConfigDict(extra="ignore")

    installation_id: str
    plugin_id: str
    version: str
    display_name: str | None = None
    publisher: str
    source_tier: str
    status: str
    revision: int
    manifest_json: dict[str, Any]
    manifest_sha256: str
    key_fingerprint: str
    publisher_verified: bool
    approved_by: str | None = None
    approved_at: str | None = None
    install_target: str
    install_source: str
    permissions_json: dict[str, Any] = Field(default_factory=dict)
    icon_url: str | None = None
    bundle_sha256: str
    rollback_available: bool = False
    project_bindings: list[WorkbenchPluginProjectBindingOut] = Field(
        default_factory=list
    )


class WorkbenchPluginListResponse(BaseModel):
    installations: list[WorkbenchPluginInstallationOut]


class WorkbenchProjectBindRequest(BaseModel):
    enabled: bool


def _to_installation_out(
    record: dict[str, Any],
    actor: IdentityActorFacts,
    bindings: list[dict[str, Any]] | None = None,
) -> WorkbenchPluginInstallationOut:
    return WorkbenchPluginInstallationOut(
        installation_id=str(record["installation_id"]),
        plugin_id=str(record["plugin_id"]),
        version=str(record["version"]),
        display_name=record.get("display_name"),
        publisher=str(record["publisher"]),
        source_tier=str(record["source_tier"]),
        status=str(record["status"]),
        revision=int(record["revision"]),
        manifest_json=dict(record.get("manifest_json") or {}),
        manifest_sha256=str(record["manifest_sha256"]),
        key_fingerprint=str(record["key_fingerprint"]),
        publisher_verified=bool(record.get("publisher_verified")),
        approved_by=record.get("approved_by") if _can_install(actor) else None,
        approved_at=record.get("approved_at") if _can_install(actor) else None,
        install_target=str(record["install_target"]),
        install_source=str(record["install_source"]),
        permissions_json=dict(record.get("permissions_json") or {}),
        icon_url=record.get("icon_url"),
        bundle_sha256=str(record["bundle_sha256"]),
        rollback_available=record.get("previous_snapshot_json") is not None,
        project_bindings=[
            WorkbenchPluginProjectBindingOut(
                project_id=str(b["project_id"]),
                installation_id=str(b["installation_id"]),
                enabled=bool(b["enabled"]),
                updated_at=str(b["updated_at"])
                if b.get("updated_at") is not None
                else None,
            )
            for b in (bindings or [])
        ],
    )


async def _installation_out_with_bindings(
    db: AsyncSession,
    actor: IdentityActorFacts,
    record: dict[str, Any],
) -> WorkbenchPluginInstallationOut:
    key = record["installation_id"]
    bindings = await WorkbenchPluginStore(db).list_project_bindings([UUID(key)], actor)
    return _to_installation_out(record, actor, bindings.get(key))


@router.post("/preflight", response_model=WorkbenchPluginPreflightOut)
async def post_workbench_plugin_preflight(
    bundle: UploadFile = File(...),
    install_source: str = Form("offline_bundle"),
    _actor: IdentityActorFacts = Depends(_require_plugin_installer),
) -> WorkbenchPluginPreflightOut:
    """Inspect a pure-frontend workbench plugin bundle without executing author code."""
    raw = await bundle.read(MAX_WORKBENCH_BUNDLE_BYTES + 1)
    verified = preflight_workbench_bundle(
        raw, bundle.filename or "plugin.zip", install_source=install_source
    )
    return WorkbenchPluginPreflightOut(
        bundle_sha256=verified.bundle_sha256,
        preflight_digest=verified.preflight_digest,
        can_install=verified.can_install,
        block_reason=verified.block_reason,
        block_message=verified.block_message,
        remediation=verified.remediation,
        verification=verified.verification.to_dict(),
        compatibility=verified.compatibility,
        confirmation=verified.confirmation,
        manifest=verified.manifest_dict,
    )


@router.post("/install", response_model=WorkbenchPluginInstallationOut, status_code=201)
async def post_workbench_plugin_install(
    request: Request,
    bundle: UploadFile = File(...),
    expected_preflight_digest: str = Form(...),
    install_source: str = Form("offline_bundle"),
    actor: IdentityActorFacts = Depends(_require_plugin_installer),
    db: AsyncSession = Depends(get_db),
) -> WorkbenchPluginInstallationOut:
    """Complete single-confirmation installation of a verified pure-frontend workbench plugin."""
    raw = await bundle.read(MAX_WORKBENCH_BUNDLE_BYTES + 1)
    record = await install_workbench_bundle(
        db,
        actor=actor,
        raw_bytes=raw,
        filename=bundle.filename or "plugin.zip",
        expected_preflight_digest=expected_preflight_digest,
        install_source=install_source,
        request=request,
    )
    out = _to_installation_out(record, actor)
    await db.commit()
    return out


@router.get("/installations", response_model=WorkbenchPluginListResponse)
async def get_workbench_plugin_installations(
    actor: IdentityActorFacts = Depends(_require_plugin_manager),
    db: AsyncSession = Depends(get_db),
) -> WorkbenchPluginListResponse:
    """List installed pure-frontend workbench plugins and their project bindings."""
    store = WorkbenchPluginStore(db)
    rows = await store.list_installations()
    bindings = await store.list_project_bindings(
        [UUID(row["installation_id"]) for row in rows], actor
    )
    return WorkbenchPluginListResponse(
        installations=[
            _to_installation_out(row, actor, bindings.get(row["installation_id"]))
            for row in rows
        ]
    )


@router.get(
    "/installations/{installation_id}",
    response_model=WorkbenchPluginInstallationOut,
)
async def get_workbench_plugin_installation(
    installation_id: UUID,
    actor: IdentityActorFacts = Depends(_require_plugin_manager),
    db: AsyncSession = Depends(get_db),
) -> WorkbenchPluginInstallationOut:
    store = WorkbenchPluginStore(db)
    row = await store.get_installation(installation_id)
    if row is None:
        raise HTTPException(
            status_code=404, detail="Workbench plugin installation not found"
        )
    return await _installation_out_with_bindings(db, actor, row)


@router.post(
    "/installations/{installation_id}/update-preflight",
    response_model=WorkbenchPluginPreflightOut,
)
async def post_workbench_plugin_update_preflight(
    installation_id: UUID,
    bundle: UploadFile = File(...),
    install_source: str = Form("offline_bundle"),
    _actor: IdentityActorFacts = Depends(_require_plugin_installer),
    db: AsyncSession = Depends(get_db),
) -> WorkbenchPluginPreflightOut:
    raw = await bundle.read(MAX_WORKBENCH_BUNDLE_BYTES + 1)
    verified, diff, is_downgrade = await compute_workbench_update_preflight(
        db,
        installation_id=installation_id,
        raw_bytes=raw,
        filename=bundle.filename or "plugin.zip",
        install_source=install_source,
    )
    return WorkbenchPluginPreflightOut(
        bundle_sha256=verified.bundle_sha256,
        preflight_digest=verified.preflight_digest,
        can_install=verified.can_install,
        block_reason=verified.block_reason,
        block_message=verified.block_message,
        remediation=verified.remediation,
        verification=verified.verification.to_dict(),
        compatibility=verified.compatibility,
        confirmation=verified.confirmation,
        manifest=verified.manifest_dict,
        ui_approval_diff=diff,
        is_downgrade=is_downgrade,
    )


@router.post(
    "/installations/{installation_id}/update",
    response_model=WorkbenchPluginInstallationOut,
)
async def post_workbench_plugin_update(
    installation_id: UUID,
    request: Request,
    bundle: UploadFile = File(...),
    expected_preflight_digest: str = Form(...),
    confirm_changes: bool = Form(False),
    install_source: str = Form("offline_bundle"),
    actor: IdentityActorFacts = Depends(_require_plugin_installer),
    db: AsyncSession = Depends(get_db),
) -> WorkbenchPluginInstallationOut:
    raw = await bundle.read(MAX_WORKBENCH_BUNDLE_BYTES + 1)
    updated = await update_workbench_bundle(
        db,
        actor=actor,
        installation_id=installation_id,
        raw_bytes=raw,
        filename=bundle.filename or "plugin.zip",
        expected_preflight_digest=expected_preflight_digest,
        confirm_changes=confirm_changes,
        install_source=install_source,
        request=request,
    )
    out = await _installation_out_with_bindings(db, actor, updated)
    await db.commit()
    return out


@router.post(
    "/installations/{installation_id}/rollback",
    response_model=WorkbenchPluginInstallationOut,
)
async def post_workbench_plugin_rollback(
    installation_id: UUID,
    request: Request,
    actor: IdentityActorFacts = Depends(_require_plugin_installer),
    db: AsyncSession = Depends(get_db),
) -> WorkbenchPluginInstallationOut:
    restored = await rollback_workbench_plugin(
        db, actor=actor, installation_id=installation_id, request=request
    )
    out = await _installation_out_with_bindings(db, actor, restored)
    await db.commit()
    return out


@router.post(
    "/installations/{installation_id}/disable",
    response_model=WorkbenchPluginInstallationOut,
)
async def post_workbench_plugin_disable(
    installation_id: UUID,
    request: Request,
    actor: IdentityActorFacts = Depends(_require_plugin_installer),
    db: AsyncSession = Depends(get_db),
) -> WorkbenchPluginInstallationOut:
    store = WorkbenchPluginStore(db)
    updated = await store.set_status(installation_id, "disabled")
    if updated is None:
        raise HTTPException(
            status_code=404, detail="Workbench plugin installation not found"
        )
    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.PLUGIN_WORKBENCH_STATUS,
        target_type="workbench_plugin_installation",
        target_id=str(installation_id),
        detail={"status": "disabled", "revision": updated["revision"]},
        request=request,
    )
    out = await _installation_out_with_bindings(db, actor, updated)
    await db.commit()
    return out


@router.post(
    "/installations/{installation_id}/enable",
    response_model=WorkbenchPluginInstallationOut,
)
async def post_workbench_plugin_enable(
    installation_id: UUID,
    request: Request,
    actor: IdentityActorFacts = Depends(_require_plugin_installer),
    db: AsyncSession = Depends(get_db),
) -> WorkbenchPluginInstallationOut:
    store = WorkbenchPluginStore(db)
    updated = await store.set_status(installation_id, "active")
    if updated is None:
        raise HTTPException(
            status_code=404, detail="Workbench plugin installation not found"
        )
    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.PLUGIN_WORKBENCH_STATUS,
        target_type="workbench_plugin_installation",
        target_id=str(installation_id),
        detail={"status": "active", "revision": updated["revision"]},
        request=request,
    )
    out = await _installation_out_with_bindings(db, actor, updated)
    await db.commit()
    return out


@router.delete("/installations/{installation_id}", status_code=204)
async def delete_workbench_plugin_installation(
    installation_id: UUID,
    request: Request,
    actor: IdentityActorFacts = Depends(_require_plugin_installer),
    db: AsyncSession = Depends(get_db),
) -> None:
    store = WorkbenchPluginStore(db)
    deleted = await store.delete_installation(installation_id)
    if not deleted:
        raise HTTPException(
            status_code=404, detail="Workbench plugin installation not found"
        )
    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.PLUGIN_WORKBENCH_UNINSTALL,
        target_type="workbench_plugin_installation",
        target_id=str(installation_id),
        detail={"installation_id": str(installation_id)},
        request=request,
    )
    await db.commit()


@router.put(
    "/installations/{installation_id}/projects/{project_id}",
    response_model=WorkbenchPluginProjectBindingOut,
)
async def put_workbench_plugin_project_binding(
    installation_id: UUID,
    project_id: UUID,
    body: WorkbenchProjectBindRequest,
    request: Request,
    _project=Depends(require_project_owner),
    actor: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> WorkbenchPluginProjectBindingOut:
    store = WorkbenchPluginStore(db)
    res = await store.set_project_binding(
        project_id=project_id,
        installation_id=installation_id,
        enabled=body.enabled,
        updated_by=actor.id,
    )
    if res is None:
        raise HTTPException(
            status_code=404, detail="Workbench plugin installation not found"
        )
    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.PLUGIN_WORKBENCH_PROJECT_BIND,
        target_type="workbench_plugin_installation",
        target_id=str(installation_id),
        detail={"project_id": str(project_id), "enabled": body.enabled},
        request=request,
    )
    out = WorkbenchPluginProjectBindingOut.model_validate(res)
    await db.commit()
    return out
