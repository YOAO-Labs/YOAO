"""Super-admin REST endpoints for stdio format adapter plugins and built-in format governance."""

from __future__ import annotations

import uuid
from typing import Any, Literal

from fastapi import APIRouter, Depends, File, HTTPException, Query, Request, UploadFile
from pydantic import BaseModel, ConfigDict, Field, StrictInt, StrictStr
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.enums import UserRole
from app.deps import get_db, require_roles
from app.modules.labeling.format_adapter_contract import (
    FORMAT_ADAPTER_PROTOCOL_STDIO_V1,
    FormatAdapterManifestV1,
    FormatAdapterPluginRecord,
    merge_option_schemas,
)
from app.modules.labeling.format_adapter_store_postgres import (
    FormatAdapterStoreError,
    FormatAdapterStorePostgresData,
)
from app.services.audit import AuditService
from app.services.format_adapter_artifacts import (
    FormatAdapterArtifactError,
    acquire_official_format_adapter_source,
    commit_immutable_artifact,
    compute_directory_source_digest,
    load_and_validate_package_manifest,
    remove_installed_artifact,
)
from app.services.format_adapter_bundle_staging import (
    FormatAdapterBundleError,
    MAX_BUNDLE_ARCHIVE_BYTES,
    StagedFormatAdapterBundleOut,
    delete_staged_format_adapter_bundle,
    load_staged_format_adapter_bundle,
    stage_uploaded_format_adapter_bundle,
    stage_url_format_adapter_bundle,
)
from app.services.identity_contracts import IdentityActorFacts
from app.services.mask_formats.catalog import registry as format_registry
from app.services.mask_formats.contracts import FormatDescriptor, canonical_digest
from app.services.mask_formats.dynamic_registry import (
    get_builtin_record,
    list_builtin_format_records,
    transition_builtin_family,
)
from app.services.mask_formats.stdio_runner import (
    IsolationBackendKind,
    probe_isolation_environment,
)
from app.services.plugin_egress_settings import (
    get_inference_security_profile,
    get_trusted_internal_networks,
)
from app.services.plugin_icon_store import (
    PluginIconError,
    publish_verified_package_icon,
)

router = APIRouter()


class FormatAdapterEnvironmentOut(BaseModel):
    model_config = ConfigDict(extra="forbid")

    protocol_version: Literal["yoao-format-adapter/stdio-v1"] = (
        FORMAT_ADAPTER_PROTOCOL_STDIO_V1
    )
    official_backend: IsolationBackendKind
    official_network_isolated: bool
    third_party_backend: IsolationBackendKind
    third_party_available: bool
    third_party_unavailable_reason: str | None = None
    runner_id: str | None = None


class StageFormatAdapterUrlRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    url: StrictStr = Field(min_length=1, max_length=2048)


class InstallStagedFormatAdapterRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    bundle_id: StrictStr = Field(min_length=1, max_length=64)
    confirmation_digest: StrictStr = Field(min_length=64, max_length=64)
    activate: bool = True
    idempotency_key: StrictStr | None = Field(
        default=None, min_length=1, max_length=128
    )
    replace_existing: bool = False
    expected_installation_id: uuid.UUID | None = None
    expected_revision: StrictInt | None = Field(default=None, ge=1, le=2_147_483_647)


class TransitionFormatAdapterRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_revision: StrictInt = Field(ge=1, le=2_147_483_647)
    expected_installation_id: uuid.UUID | None = None


def _get_builtin_descriptor(format_id: str) -> FormatDescriptor | None:
    try:
        return format_registry.get(format_id).descriptor
    except ValueError:
        return None


def _build_register_payload(
    *,
    parsed: FormatAdapterManifestV1,
    manifest_obj: dict[str, Any],
    source_tier: Literal["official", "third_party"],
    installation_id: uuid.UUID,
    artifact_sha256: str,
    artifact_path: str,
    source_origin: dict[str, Any],
    icon_url: str | None = None,
    activate: bool = True,
    idempotency_key: str | None = None,
    idempotency_fingerprint: str | None = None,
    replace_existing: bool = False,
    expected_installation_id: uuid.UUID | None = None,
    expected_revision: int | None = None,
) -> dict[str, Any]:
    ext = parsed.extension
    import_spec_dict = (
        ext.import_spec.model_dump(mode="json") if ext.import_spec is not None else None
    )
    export_spec_dict = (
        ext.export_spec.model_dump(mode="json") if ext.export_spec is not None else None
    )
    merged_options = merge_option_schemas(
        import_spec_dict.get("options") if import_spec_dict else None,
        export_spec_dict.get("options") if export_spec_dict else None,
    )
    payload: dict[str, Any] = {
        "installation_id": str(installation_id),
        "plugin_id": parsed.plugin_id,
        "format_id": ext.format_id,
        "display_name": parsed.display_name or ext.format_id,
        "description": parsed.description,
        "homepage": parsed.homepage,
        "icon_url": icon_url,
        "source_tier": source_tier,
        "status": "active" if activate else "prepared",
        "protocol_version": FORMAT_ADAPTER_PROTOCOL_STDIO_V1,
        "adapter_version": ext.adapter_version,
        "manifest_version": ext.manifest_version,
        "media_types": list(ext.media_types),
        "capabilities": list(parsed.capabilities),
        "option_schema": merged_options,
        "group": ext.group,
        "group_label": ext.group_label,
        "group_description": ext.group_description,
        "import_spec": import_spec_dict,
        "export_spec": export_spec_dict,
        "entrypoint": list(parsed.entrypoint),
        "artifact_sha256": artifact_sha256,
        "artifact_path": artifact_path,
        "source_origin": source_origin,
        "manifest": manifest_obj,
        "replace_existing": replace_existing,
    }
    if idempotency_key:
        payload["idempotency_key"] = idempotency_key
        payload["idempotency_fingerprint"] = idempotency_fingerprint
    if expected_installation_id is not None:
        payload["expected_installation_id"] = str(expected_installation_id)
    if expected_revision is not None:
        payload["expected_revision"] = expected_revision
    return payload


@router.get(
    "/admin/format-adapters/environment",
    response_model=FormatAdapterEnvironmentOut,
)
async def get_format_adapter_environment(
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> FormatAdapterEnvironmentOut:
    info = probe_isolation_environment()
    return FormatAdapterEnvironmentOut(
        official_backend=info.official_backend,
        official_network_isolated=info.official_network_isolated,
        third_party_backend=info.third_party_backend,
        third_party_available=info.third_party_available,
        third_party_unavailable_reason=info.third_party_unavailable_reason,
        runner_id=info.runner_id,
    )


@router.get(
    "/admin/format-adapters",
    response_model=list[FormatAdapterPluginRecord],
)
async def list_format_adapter_plugins(
    include_retired: bool = Query(default=False),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> list[FormatAdapterPluginRecord]:
    builtin_records = await list_builtin_format_records(db)
    external_records = await FormatAdapterStorePostgresData(db).list_plugins(
        include_retired=include_retired
    )
    return [*builtin_records, *external_records]


@router.get(
    "/admin/format-adapters/{format_id}",
    response_model=FormatAdapterPluginRecord,
)
async def get_format_adapter_plugin(
    format_id: str,
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> FormatAdapterPluginRecord:
    descriptor = _get_builtin_descriptor(format_id)
    if descriptor is not None:
        return await get_builtin_record(FormatAdapterStorePostgresData(db), descriptor)
    record = await FormatAdapterStorePostgresData(db).get_plugin(format_id)
    if record is None:
        raise HTTPException(status_code=404, detail="format adapter plugin not found")
    return record


@router.post(
    "/admin/format-adapters/official/{plugin_id}/enable",
    response_model=FormatAdapterPluginRecord,
)
async def enable_official_format_adapter(
    plugin_id: str,
    request: Request,
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> FormatAdapterPluginRecord:
    try:
        async with acquire_official_format_adapter_source(plugin_id) as (
            source_dir,
            source_origin,
        ):
            parsed, manifest_obj, _ = load_and_validate_package_manifest(source_dir)
            source_digest = compute_directory_source_digest(source_dir)

            store = FormatAdapterStorePostgresData(db)
            existing = await store.get_plugin(parsed.extension.format_id)

            if (
                existing is not None
                and existing.source_tier == "official"
                and existing.protocol_version == FORMAT_ADAPTER_PROTOCOL_STDIO_V1
                and existing.artifact_sha256 == source_digest
            ):
                if existing.status == "active":
                    return existing
                if existing.status in {"prepared", "disabled"}:
                    record = await store.transition_plugin(
                        {
                            "format_id": existing.format_id,
                            "expected_revision": existing.revision,
                            "expected_installation_id": str(existing.installation_id)
                            if existing.installation_id
                            else None,
                            "target_status": "active",
                        }
                    )
                    await AuditService.log(
                        db,
                        actor=admin,
                        action="format_adapter_plugin.activate",
                        target_type="format_adapter_plugin",
                        target_id=record.format_id,
                        request=request,
                        detail={
                            "format_id": record.format_id,
                            "installation_id": str(record.installation_id),
                            "revision": record.revision,
                            "source_tier": "official",
                        },
                    )
                    await db.commit()
                    return record

            installation_id = uuid.uuid4()
            artifact_rel_path, artifact_dir = commit_immutable_artifact(
                source_dir,
                installation_id=str(installation_id),
                expected_digest=source_digest,
            )
    except FormatAdapterArtifactError as exc:
        raise HTTPException(
            status_code=exc.status_code, detail=exc.to_http_detail()
        ) from None

    icon_url: str | None = None
    if parsed.icon is not None:
        try:
            published_icon = await publish_verified_package_icon(
                db, artifact_dir, parsed.icon
            )
            icon_url = published_icon.icon_url if published_icon is not None else None
        except PluginIconError as exc:
            remove_installed_artifact(artifact_rel_path)
            raise HTTPException(
                status_code=422,
                detail={"error_code": exc.code, "message": exc.message},
            ) from None

    replace_existing = existing is not None and not (
        existing.status == "retired"
        and existing.protocol_version != FORMAT_ADAPTER_PROTOCOL_STDIO_V1
    )
    payload = _build_register_payload(
        parsed=parsed,
        manifest_obj=manifest_obj,
        source_tier="official",
        installation_id=installation_id,
        artifact_sha256=source_digest,
        artifact_path=artifact_rel_path,
        source_origin={**source_origin, "plugin_id": parsed.plugin_id},
        icon_url=icon_url,
        activate=True,
        replace_existing=replace_existing,
        expected_installation_id=existing.installation_id
        if replace_existing and existing
        else None,
        expected_revision=existing.revision if replace_existing and existing else None,
    )
    try:
        record = await store.register_plugin(payload)
    except FormatAdapterStoreError as exc:
        remove_installed_artifact(artifact_rel_path)
        raise HTTPException(status_code=exc.status_code, detail=exc.reason) from None
    except BaseException:
        remove_installed_artifact(artifact_rel_path)
        raise

    await AuditService.log(
        db,
        actor=admin,
        action="format_adapter_plugin.install_official",
        target_type="format_adapter_plugin",
        target_id=record.format_id,
        request=request,
        detail={
            "plugin_id": parsed.plugin_id,
            "format_id": record.format_id,
            "installation_id": str(record.installation_id),
            "revision": record.revision,
            "artifact_sha256": source_digest,
            "source_tier": "official",
        },
    )
    await db.commit()
    return record


@router.post(
    "/admin/format-adapters/bundles/upload",
    response_model=StagedFormatAdapterBundleOut,
)
async def upload_format_adapter_bundle(
    file: UploadFile = File(...),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> StagedFormatAdapterBundleOut:
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await file.read(65536)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_BUNDLE_ARCHIVE_BYTES:
            raise HTTPException(
                status_code=413,
                detail={
                    "error_code": "bundle_archive_too_large",
                    "message": f"上传的插件包超过 {MAX_BUNDLE_ARCHIVE_BYTES // (1024 * 1024)} MiB 上限。",
                },
            )
        chunks.append(chunk)
    try:
        preview = stage_uploaded_format_adapter_bundle(
            filename=file.filename or "bundle.zip",
            archive_bytes=b"".join(chunks),
            uploaded_by_id=str(admin.id),
        )
    except FormatAdapterBundleError as exc:
        raise HTTPException(
            status_code=exc.status_code, detail=exc.to_http_detail()
        ) from None
    if preview.icon_url is not None:
        _, staged_source_dir = load_staged_format_adapter_bundle(preview.bundle_id)
        parsed_staged, _, _ = load_and_validate_package_manifest(staged_source_dir)
        published_icon = await publish_verified_package_icon(
            db, staged_source_dir, parsed_staged.icon
        )
        if published_icon is not None:
            await db.commit()
            preview = preview.model_copy(update={"icon_url": published_icon.icon_url})
    return preview


@router.post(
    "/admin/format-adapters/bundles/stage-url",
    response_model=StagedFormatAdapterBundleOut,
)
async def stage_format_adapter_bundle_from_url(
    body: StageFormatAdapterUrlRequest,
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> StagedFormatAdapterBundleOut:
    try:
        preview = await stage_url_format_adapter_bundle(
            url=body.url,
            uploaded_by_id=str(admin.id),
            allow_internal=True,
            security_profile=get_inference_security_profile(),
            trusted_internal_networks=get_trusted_internal_networks(),
        )
    except FormatAdapterBundleError as exc:
        raise HTTPException(
            status_code=exc.status_code, detail=exc.to_http_detail()
        ) from None
    if preview.icon_url is not None:
        _, staged_source_dir = load_staged_format_adapter_bundle(preview.bundle_id)
        parsed_staged, _, _ = load_and_validate_package_manifest(staged_source_dir)
        published_icon = await publish_verified_package_icon(
            db, staged_source_dir, parsed_staged.icon
        )
        if published_icon is not None:
            await db.commit()
            preview = preview.model_copy(update={"icon_url": published_icon.icon_url})
    return preview


@router.post(
    "/admin/format-adapters/bundles/install",
    response_model=FormatAdapterPluginRecord,
    status_code=201,
)
async def install_staged_format_adapter_bundle(
    body: InstallStagedFormatAdapterRequest,
    request: Request,
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> FormatAdapterPluginRecord:
    try:
        staged, source_dir = load_staged_format_adapter_bundle(body.bundle_id)
    except FormatAdapterBundleError as exc:
        raise HTTPException(
            status_code=exc.status_code, detail=exc.to_http_detail()
        ) from None

    if staged.confirmation_digest != body.confirmation_digest:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "bundle_confirmation_mismatch",
                "message": "确认摘要不匹配，请重新核对预览权限后再确认安装。",
            },
        )

    env_info = probe_isolation_environment()
    current_perms = env_info.permissions_for_tier(
        source_tier="third_party", capabilities=staged.capabilities
    )
    if sorted(current_perms) != sorted(staged.permissions):
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "bundle_permissions_drifted",
                "message": "宿主执行隔离环境或权限清单自预览以来已发生变化，请重新预览并确认。",
            },
        )

    try:
        parsed, manifest_obj, _ = load_and_validate_package_manifest(source_dir)
    except FormatAdapterArtifactError as exc:
        raise HTTPException(
            status_code=exc.status_code, detail=exc.to_http_detail()
        ) from None

    installation_id = uuid.uuid4()
    try:
        artifact_rel_path, artifact_dir = commit_immutable_artifact(
            source_dir,
            installation_id=str(installation_id),
            expected_digest=staged.source_digest,
        )
    except FormatAdapterArtifactError as exc:
        raise HTTPException(
            status_code=exc.status_code, detail=exc.to_http_detail()
        ) from None

    icon_url: str | None = None
    if parsed.icon is not None:
        try:
            published_icon = await publish_verified_package_icon(
                db, artifact_dir, parsed.icon
            )
            icon_url = published_icon.icon_url if published_icon is not None else None
        except PluginIconError as exc:
            remove_installed_artifact(artifact_rel_path)
            raise HTTPException(
                status_code=422,
                detail={"error_code": exc.code, "message": exc.message},
            ) from None

    idempotency_fingerprint = (
        canonical_digest(
            {
                "bundle_id": body.bundle_id,
                "confirmation_digest": body.confirmation_digest,
                "source_digest": staged.source_digest,
                "format_id": parsed.extension.format_id,
                "activate": body.activate,
                "replace_existing": body.replace_existing,
                "expected_installation_id": str(body.expected_installation_id)
                if body.expected_installation_id
                else None,
                "expected_revision": body.expected_revision,
            }
        )
        if body.idempotency_key
        else None
    )
    payload = _build_register_payload(
        parsed=parsed,
        manifest_obj=manifest_obj,
        source_tier="third_party",
        installation_id=installation_id,
        artifact_sha256=staged.source_digest,
        artifact_path=artifact_rel_path,
        source_origin={
            "kind": staged.source_kind,
            "filename": staged.filename,
            "source_url": staged.source_url,
            "archive_sha256": staged.archive_sha256,
        },
        icon_url=icon_url,
        activate=body.activate,
        idempotency_key=body.idempotency_key,
        idempotency_fingerprint=idempotency_fingerprint,
        replace_existing=body.replace_existing,
        expected_installation_id=body.expected_installation_id,
        expected_revision=body.expected_revision,
    )

    store = FormatAdapterStorePostgresData(db)
    try:
        record = await store.register_plugin(payload)
    except FormatAdapterStoreError as exc:
        remove_installed_artifact(artifact_rel_path)
        raise HTTPException(status_code=exc.status_code, detail=exc.reason) from None
    except BaseException:
        remove_installed_artifact(artifact_rel_path)
        raise

    delete_staged_format_adapter_bundle(body.bundle_id)

    await AuditService.log(
        db,
        actor=admin,
        action="format_adapter_plugin.install_third_party",
        target_type="format_adapter_plugin",
        target_id=record.format_id,
        request=request,
        detail={
            "plugin_id": parsed.plugin_id,
            "format_id": record.format_id,
            "installation_id": str(record.installation_id),
            "revision": record.revision,
            "artifact_sha256": staged.source_digest,
            "source_kind": staged.source_kind,
            "source_tier": "third_party",
        },
    )
    await db.commit()
    return record


async def _transition(
    db: AsyncSession,
    *,
    format_id: str,
    target_status: Literal["active", "disabled", "retired"],
    body: TransitionFormatAdapterRequest,
    admin: IdentityActorFacts,
    request: Request,
) -> FormatAdapterPluginRecord:
    store = FormatAdapterStorePostgresData(db)
    builtin_descriptor = _get_builtin_descriptor(format_id)
    if builtin_descriptor is not None:
        if target_status == "retired":
            raise HTTPException(
                status_code=409,
                detail="built-in format adapters cannot be retired",
            )
        try:
            record = await transition_builtin_family(
                store, builtin_descriptor, body.expected_revision, target_status
            )
        except FormatAdapterStoreError as exc:
            if exc.reason == "builtin_format_required":
                current = await get_builtin_record(store, builtin_descriptor)
                raise HTTPException(
                    status_code=409,
                    detail={
                        "error_code": "builtin_format_required",
                        "required_by": list(current.required_by),
                        "message": current.disable_blocker_reason
                        or "平台能力依赖此格式，不可停用",
                    },
                ) from None
            raise HTTPException(
                status_code=exc.status_code, detail=exc.reason
            ) from None
        await AuditService.log(
            db,
            actor=admin,
            action=f"format_adapter_plugin.{target_status}",
            target_type="format_adapter_plugin",
            target_id=record.format_id,
            request=request,
            detail={
                "format_id": record.format_id,
                "status": record.status,
                "revision": record.revision,
                "source_tier": "builtin",
            },
        )
        await db.commit()
        return record

    existing = await store.get_plugin(format_id)
    if existing is None:
        raise HTTPException(status_code=404, detail="format adapter plugin not found")

    try:
        record = await store.transition_plugin(
            {
                "format_id": format_id,
                "expected_revision": body.expected_revision,
                "expected_installation_id": str(body.expected_installation_id)
                if body.expected_installation_id
                else None,
                "target_status": target_status,
            }
        )
    except FormatAdapterStoreError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.reason) from None

    await AuditService.log(
        db,
        actor=admin,
        action=f"format_adapter_plugin.{target_status}",
        target_type="format_adapter_plugin",
        target_id=record.format_id,
        request=request,
        detail={
            "format_id": record.format_id,
            "installation_id": str(record.installation_id)
            if record.installation_id
            else None,
            "status": record.status,
            "revision": record.revision,
            "source_tier": record.source_tier,
        },
    )
    await db.commit()
    return record


@router.post(
    "/admin/format-adapters/{format_id}/activate",
    response_model=FormatAdapterPluginRecord,
)
async def activate_format_adapter_plugin(
    format_id: str,
    body: TransitionFormatAdapterRequest,
    request: Request,
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> FormatAdapterPluginRecord:
    return await _transition(
        db,
        format_id=format_id,
        target_status="active",
        body=body,
        admin=admin,
        request=request,
    )


@router.post(
    "/admin/format-adapters/{format_id}/disable",
    response_model=FormatAdapterPluginRecord,
)
async def disable_format_adapter_plugin(
    format_id: str,
    body: TransitionFormatAdapterRequest,
    request: Request,
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> FormatAdapterPluginRecord:
    return await _transition(
        db,
        format_id=format_id,
        target_status="disabled",
        body=body,
        admin=admin,
        request=request,
    )


@router.post(
    "/admin/format-adapters/{format_id}/retire",
    response_model=FormatAdapterPluginRecord,
)
async def retire_format_adapter_plugin(
    format_id: str,
    body: TransitionFormatAdapterRequest,
    request: Request,
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> FormatAdapterPluginRecord:
    return await _transition(
        db,
        format_id=format_id,
        target_status="retired",
        body=body,
        admin=admin,
        request=request,
    )
