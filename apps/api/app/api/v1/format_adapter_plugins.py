"""Super-admin REST endpoints for external format adapter plugins."""

from __future__ import annotations

import uuid
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field, StrictInt, StrictStr, ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.labeling.format_adapter_contract import (
    FormatAdapterManifestV1,
    FormatAdapterPluginRecord,
    FormatAdapterSetupResponseV2,
    builtin_format_disable_blocker_reason,
    merge_option_schemas,
    validate_description,
    validate_display_name,
    validate_format_id,
    validate_homepage_url,
    validate_manifest_matches_setup,
)
from app.modules.labeling.format_adapter_security import (
    FormatAdapterCryptoError,
    FormatAdapterHostDenied,
    FormatAdapterHttpError,
    FormatAdapterKeyNotConfigured,
    adapter_token_sha256,
    decrypt_adapter_token,
    encrypt_adapter_token,
    evaluate_adapter_endpoint,
    normalize_adapter_address,
    validate_adapter_token_plaintext,
)
from app.modules.labeling.format_adapter_store_postgres import (
    FormatAdapterStoreError,
    FormatAdapterStorePostgresData,
)

from app.db.enums import UserRole
from app.deps import get_db, require_roles
from app.services.audit import AuditService
from app.services.identity_contracts import IdentityActorFacts
from app.services.mask_formats.catalog import registry as format_registry
from app.services.mask_formats.contracts import FormatDescriptor, canonical_digest
from app.services.mask_formats.dynamic_registry import (
    build_format_adapter_http_client,
    format_adapter_encryption_key,
    get_builtin_record,
    list_builtin_format_records,
    transition_builtin_family,
)
from app.services.plugin_egress_settings import get_format_adapter_egress_policy

router = APIRouter()


def _encrypt_or_503(plaintext: str) -> tuple[str, str]:
    try:
        validated = validate_adapter_token_plaintext(plaintext)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    try:
        key = format_adapter_encryption_key()
        return encrypt_adapter_token(validated, key), adapter_token_sha256(validated)
    except (FormatAdapterKeyNotConfigured, ValueError) as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from None


def _decrypt_or_503(ciphertext: str | None) -> str:
    try:
        return decrypt_adapter_token(ciphertext or "", format_adapter_encryption_key())
    except (FormatAdapterKeyNotConfigured, FormatAdapterCryptoError) as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from None


class InspectFormatAdapterRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    address: StrictStr = Field(min_length=1, max_length=512)
    auth_token: StrictStr | None = Field(default=None, max_length=4096)


class InspectFormatAdapterResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: Literal[
        "ready",
        "auth_required",
        "auth_failed",
        "unreachable",
        "invalid_setup",
    ]
    normalized_url: str
    effective_security_profile: Literal["strict", "lan"]
    lan_unauthenticated_allowed: bool
    healthy: bool
    auth_required: bool = False
    error_code: str | None = None
    message: str | None = None
    format_id: str | None = None
    display_name: str | None = None
    description: str | None = None
    homepage: str | None = None
    protocol_version: str | None = None
    adapter_version: str | None = None
    manifest_version: str | None = None
    media_types: list[str] = Field(default_factory=list)
    capabilities: list[str] = Field(default_factory=list)
    group: str | None = None
    group_label: str | None = None
    group_description: str | None = None
    existing_installation_id: uuid.UUID | None = None
    existing_revision: int | None = None
    existing_status: Literal["prepared", "active", "disabled", "retired"] | None = None
    existing_mode: Literal["direct", "managed"] | None = None
    existing_endpoint_url: str | None = None


class RegisterFormatAdapterRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    endpoint_url: StrictStr = Field(min_length=1, max_length=512)
    auth_token: StrictStr | None = Field(default=None, max_length=4096)
    mode: Literal["direct", "managed"] = "direct"
    source_tier: Literal["official", "third_party"] = "third_party"
    activate: bool = True
    manifest: dict[str, Any] | None = None
    display_name: StrictStr | None = None
    description: StrictStr | None = None
    homepage: StrictStr | None = None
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


class FormatAdapterProbeResponse(BaseModel):
    format_id: str
    healthy: bool
    setup_ok: bool
    protocol_version: str | None = None
    adapter_version: str | None = None
    manifest_version: str | None = None
    media_types: list[str] = Field(default_factory=list)
    capabilities: list[str] = Field(default_factory=list)
    detail: str | None = None
    error_code: str | None = None


def _get_builtin_descriptor(format_id: str) -> FormatDescriptor | None:
    try:
        return format_registry.get(format_id).descriptor
    except ValueError:
        return None


def _raise_upstream_auth_or_http(exc: FormatAdapterHttpError) -> None:
    if exc.error_code in {"plugin_auth_required", "plugin_auth_failed"}:
        raise HTTPException(
            status_code=exc.upstream_status or 401,
            detail={
                "error_code": exc.error_code,
                "upstream_status_code": exc.upstream_status or 401,
                "message": str(exc),
            },
        ) from None
    raise HTTPException(status_code=exc.status_code, detail=str(exc)) from None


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
    remote_records = await FormatAdapterStorePostgresData(db).list_plugins(
        include_retired=include_retired
    )
    return [*builtin_records, *remote_records]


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
    "/admin/format-adapters/connect/inspect",
    response_model=InspectFormatAdapterResponse,
)
async def inspect_format_adapter_address(
    body: InspectFormatAdapterRequest,
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> InspectFormatAdapterResponse:
    try:
        normalized_url = normalize_adapter_address(body.address)
    except FormatAdapterHostDenied as exc:
        raise HTTPException(
            status_code=422,
            detail={"error_code": "format_adapter_host_denied", "message": str(exc)},
        ) from None

    (
        host_allowlist,
        loopback_allowlist,
        insecure_hosts,
        security_profile,
    ) = await get_format_adapter_egress_policy(db)
    effective_profile: Literal["strict", "lan"] = (
        "lan" if security_profile == "lan" else "strict"
    )
    try:
        _, _, _, _, _, lan_exempt = evaluate_adapter_endpoint(
            normalized_url,
            host_allowlist=host_allowlist,
            loopback_host_allowlist=loopback_allowlist,
            allow_insecure_http_hosts=insecure_hosts,
            security_profile=effective_profile,
        )
    except FormatAdapterHostDenied as exc:
        raise HTTPException(
            status_code=422,
            detail={"error_code": "format_adapter_host_denied", "message": str(exc)},
        ) from None

    token = (
        body.auth_token.strip()
        if body.auth_token is not None and body.auth_token.strip()
        else None
    )
    if token is not None:
        try:
            validate_adapter_token_plaintext(token)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from None

    client = build_format_adapter_http_client(
        host_allowlist=host_allowlist,
        loopback_host_allowlist=loopback_allowlist,
        allow_insecure_http_hosts=insecure_hosts,
        security_profile=effective_profile,
    )
    try:
        healthy = await client.check_health(normalized_url)
    except FormatAdapterHostDenied as exc:
        raise HTTPException(
            status_code=422,
            detail={"error_code": "format_adapter_host_denied", "message": str(exc)},
        ) from None

    if token is None and not lan_exempt:
        return InspectFormatAdapterResponse(
            status="auth_required",
            normalized_url=normalized_url,
            effective_security_profile=effective_profile,
            lan_unauthenticated_allowed=False,
            healthy=healthy,
            auth_required=True,
            error_code="strict_mode_requires_auth",
            message=(
                "当前处于严格安全模式或目标为公网地址，必须填写访问令牌（Bearer Token）才能接入。"
            ),
        )

    try:
        setup = await client.fetch_setup(normalized_url, token)
    except FormatAdapterHostDenied as exc:
        raise HTTPException(
            status_code=422,
            detail={"error_code": "format_adapter_host_denied", "message": str(exc)},
        ) from None
    except FormatAdapterHttpError as exc:
        if exc.error_code == "plugin_auth_required":
            return InspectFormatAdapterResponse(
                status="auth_required",
                normalized_url=normalized_url,
                effective_security_profile=effective_profile,
                lan_unauthenticated_allowed=lan_exempt,
                healthy=healthy,
                auth_required=True,
                error_code="plugin_auth_required",
                message=str(exc),
            )
        if exc.error_code == "plugin_auth_failed":
            return InspectFormatAdapterResponse(
                status="auth_failed",
                normalized_url=normalized_url,
                effective_security_profile=effective_profile,
                lan_unauthenticated_allowed=lan_exempt,
                healthy=healthy,
                auth_required=True,
                error_code="plugin_auth_failed",
                message=str(exc),
            )
        if exc.status_code == 422:
            return InspectFormatAdapterResponse(
                status="invalid_setup",
                normalized_url=normalized_url,
                effective_security_profile=effective_profile,
                lan_unauthenticated_allowed=lan_exempt,
                healthy=healthy,
                message=str(exc),
            )
        return InspectFormatAdapterResponse(
            status="unreachable",
            normalized_url=normalized_url,
            effective_security_profile=effective_profile,
            lan_unauthenticated_allowed=lan_exempt,
            healthy=healthy,
            message=str(exc),
        )

    existing = await FormatAdapterStorePostgresData(db).get_plugin(setup.format_id)
    group = setup.group if isinstance(setup, FormatAdapterSetupResponseV2) else None
    group_label = (
        setup.group_label if isinstance(setup, FormatAdapterSetupResponseV2) else None
    )
    group_description = (
        setup.group_description
        if isinstance(setup, FormatAdapterSetupResponseV2)
        else None
    )
    return InspectFormatAdapterResponse(
        status="ready",
        normalized_url=normalized_url,
        effective_security_profile=effective_profile,
        lan_unauthenticated_allowed=lan_exempt,
        healthy=healthy,
        auth_required=token is not None,
        format_id=setup.format_id,
        display_name=setup.display_name,
        description=setup.description,
        homepage=setup.homepage,
        protocol_version=setup.protocol_version,
        adapter_version=setup.adapter_version,
        manifest_version=setup.manifest_version,
        media_types=list(setup.media_types),
        capabilities=list(setup.capabilities),
        group=group,
        group_label=group_label,
        group_description=group_description,
        existing_installation_id=(
            existing.installation_id if existing is not None else None
        ),
        existing_revision=existing.revision if existing is not None else None,
        existing_status=existing.status if existing is not None else None,
        existing_mode=(
            existing.mode
            if existing is not None and existing.mode in {"direct", "managed"}
            else None
        ),
        existing_endpoint_url=existing.endpoint_url if existing is not None else None,
    )


@router.post(
    "/admin/format-adapters",
    response_model=FormatAdapterPluginRecord,
    status_code=201,
)
async def register_format_adapter_plugin(
    body: RegisterFormatAdapterRequest,
    request: Request,
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> FormatAdapterPluginRecord:
    parsed_manifest: FormatAdapterManifestV1 | None = None
    if body.mode == "managed":
        if body.manifest is None:
            raise HTTPException(
                status_code=422, detail="managed mode requires manifest"
            )
        try:
            parsed_manifest = FormatAdapterManifestV1.model_validate(body.manifest)
        except ValidationError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from None
        if parsed_manifest.artifact is None:
            raise HTTPException(
                status_code=422,
                detail="managed manifest must bind an @sha256: artifact digest",
            )
    elif body.manifest is not None:
        try:
            parsed_manifest = FormatAdapterManifestV1.model_validate(body.manifest)
        except ValidationError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from None

    try:
        normalized_url = normalize_adapter_address(body.endpoint_url)
    except FormatAdapterHostDenied as exc:
        raise HTTPException(
            status_code=422,
            detail={"error_code": "format_adapter_host_denied", "message": str(exc)},
        ) from None

    (
        host_allowlist,
        loopback_allowlist,
        insecure_hosts,
        security_profile,
    ) = await get_format_adapter_egress_policy(db)
    try:
        _, _, _, _, _, lan_exempt = evaluate_adapter_endpoint(
            normalized_url,
            host_allowlist=host_allowlist,
            loopback_host_allowlist=loopback_allowlist,
            allow_insecure_http_hosts=insecure_hosts,
            security_profile=security_profile,
        )
    except FormatAdapterHostDenied as exc:
        raise HTTPException(
            status_code=422,
            detail={"error_code": "format_adapter_host_denied", "message": str(exc)},
        ) from None

    token = (
        body.auth_token.strip()
        if body.auth_token is not None and body.auth_token.strip()
        else None
    )
    if token is None:
        if not lan_exempt:
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "strict_mode_requires_auth",
                    "message": "当前处于严格安全模式或目标非局域网地址，必须提供访问令牌（Bearer Token）。",
                },
            )
        auth_method: Literal["none", "token"] = "none"
        ciphertext: str | None = None
        token_sha256: str | None = None
    else:
        auth_method = "token"
        ciphertext, token_sha256 = _encrypt_or_503(token)

    client = build_format_adapter_http_client(
        host_allowlist=host_allowlist,
        loopback_host_allowlist=loopback_allowlist,
        allow_insecure_http_hosts=insecure_hosts,
        security_profile=security_profile,
    )
    try:
        setup = await client.fetch_setup(normalized_url, token)
    except FormatAdapterHostDenied as exc:
        raise HTTPException(
            status_code=422,
            detail={"error_code": "format_adapter_host_denied", "message": str(exc)},
        ) from None
    except FormatAdapterHttpError as exc:
        _raise_upstream_auth_or_http(exc)

    if parsed_manifest is not None:
        try:
            validate_manifest_matches_setup(parsed_manifest, setup)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from None

    try:
        validate_format_id(setup.format_id)
        display_name = validate_display_name(
            body.display_name
            or (parsed_manifest.display_name if parsed_manifest else None)
            or setup.display_name
        )
        description = validate_description(
            body.description
            if body.description is not None
            else (
                parsed_manifest.description
                if parsed_manifest and parsed_manifest.description is not None
                else setup.description
            )
        )
        homepage = validate_homepage_url(
            body.homepage
            if body.homepage is not None
            else (
                parsed_manifest.homepage
                if parsed_manifest and parsed_manifest.homepage is not None
                else setup.homepage
            )
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None

    if isinstance(setup, FormatAdapterSetupResponseV2):
        import_spec = (
            setup.import_spec.model_dump(mode="json")
            if setup.import_spec is not None
            else (
                {"accept": [], "options": {}}
                if "import" in setup.capabilities
                else None
            )
        )
        export_spec = (
            setup.export_spec.model_dump(mode="json")
            if setup.export_spec is not None
            else (
                {"options": {}, "includes_media": False}
                if "export" in setup.capabilities
                else None
            )
        )
        option_schema = merge_option_schemas(
            (import_spec or {}).get("options"),
            (export_spec or {}).get("options"),
        )
        group = setup.group
        group_label = setup.group_label
        group_description = setup.group_description
    else:
        import_spec = None
        export_spec = None
        option_schema = setup.option_schema
        group = None
        group_label = None
        group_description = None

    idempotency_fingerprint: str | None = None
    if body.idempotency_key is not None:
        idempotency_fingerprint = canonical_digest(
            {
                "format_id": setup.format_id,
                "endpoint_url": normalized_url,
                "mode": body.mode,
                "source_tier": body.source_tier,
                "activate": body.activate,
                "auth_method": auth_method,
                "auth_token_sha256": token_sha256,
                "display_name": display_name,
                "description": description,
                "homepage": homepage,
                "replace_existing": body.replace_existing,
                "expected_installation_id": (
                    str(body.expected_installation_id)
                    if body.expected_installation_id is not None
                    else None
                ),
                "expected_revision": body.expected_revision,
                "manifest": (
                    parsed_manifest.model_dump(mode="json", by_alias=True)
                    if parsed_manifest is not None
                    else None
                ),
            }
        )

    store_payload: dict[str, Any] = {
        "format_id": setup.format_id,
        "display_name": display_name,
        "description": description,
        "homepage": homepage,
        "source_tier": body.source_tier,
        "mode": body.mode,
        "auth_method": auth_method,
        "status": "active" if body.activate else "prepared",
        "endpoint_url": normalized_url,
        "auth_token_ciphertext": ciphertext,
        "auth_token_sha256": token_sha256,
        "protocol_version": setup.protocol_version,
        "adapter_version": setup.adapter_version,
        "manifest_version": setup.manifest_version,
        "media_types": setup.media_types,
        "capabilities": setup.capabilities,
        "option_schema": option_schema,
        "group": group,
        "group_label": group_label,
        "group_description": group_description,
        "import_spec": import_spec,
        "export_spec": export_spec,
        "manifest": (
            parsed_manifest.model_dump(mode="json", by_alias=True)
            if parsed_manifest is not None
            else None
        ),
        "replace_existing": body.replace_existing,
        "expected_installation_id": (
            str(body.expected_installation_id)
            if body.expected_installation_id is not None
            else None
        ),
        "expected_revision": body.expected_revision,
    }
    if body.idempotency_key is not None:
        store_payload["idempotency_key"] = body.idempotency_key
        store_payload["idempotency_fingerprint"] = idempotency_fingerprint

    try:
        record = await FormatAdapterStorePostgresData(db).register_plugin(store_payload)
    except FormatAdapterStoreError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.reason) from None

    await AuditService.log(
        db,
        actor=admin,
        action="format_adapter.register",
        target_type="format_adapter_plugin",
        target_id=record.format_id,
        request=request,
        status_code=201,
        detail={
            "installation_id": str(record.installation_id)
            if record.installation_id is not None
            else None,
            "revision": record.revision,
            "mode": record.mode,
            "auth_method": record.auth_method,
            "source_tier": record.source_tier,
            "status": record.status,
            "adapter_version": record.adapter_version,
            "replaced": body.replace_existing,
        },
    )
    await db.commit()
    return record


@router.post(
    "/admin/format-adapters/{format_id}/probe",
    response_model=FormatAdapterProbeResponse,
)
async def probe_format_adapter_plugin(
    format_id: str,
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> FormatAdapterProbeResponse:
    if _get_builtin_descriptor(format_id) is not None:
        raise HTTPException(
            status_code=409,
            detail="builtin format adapter runs in-process and cannot be probed",
        )
    secret = await FormatAdapterStorePostgresData(db).open_secret(format_id)
    if secret is None:
        raise HTTPException(status_code=404, detail="format adapter plugin not found")
    if secret.status == "retired":
        raise HTTPException(
            status_code=409, detail="retired format adapter plugin cannot be probed"
        )
    (
        host_allowlist,
        loopback_allowlist,
        insecure_hosts,
        security_profile,
    ) = await get_format_adapter_egress_policy(db)
    try:
        _, _, _, _, _, lan_exempt = evaluate_adapter_endpoint(
            secret.endpoint_url,
            host_allowlist=host_allowlist,
            loopback_host_allowlist=loopback_allowlist,
            allow_insecure_http_hosts=insecure_hosts,
            security_profile=security_profile,
        )
    except FormatAdapterHostDenied as exc:
        return FormatAdapterProbeResponse(
            format_id=format_id,
            healthy=False,
            setup_ok=False,
            detail=str(exc),
            error_code="format_adapter_host_denied",
        )

    if secret.auth_method == "none":
        if not lan_exempt:
            return FormatAdapterProbeResponse(
                format_id=format_id,
                healthy=False,
                setup_ok=False,
                detail="当前处于严格安全模式或目标非局域网地址，原免令牌实例已阻止调用，请重新配置访问令牌。",
                error_code="strict_mode_requires_auth",
            )
        auth_token: str | None = None
    else:
        auth_token = _decrypt_or_503(secret.auth_token_ciphertext)

    client = build_format_adapter_http_client(
        host_allowlist=host_allowlist,
        loopback_host_allowlist=loopback_allowlist,
        allow_insecure_http_hosts=insecure_hosts,
        security_profile=security_profile,
    )
    healthy = False
    try:
        healthy = await client.check_health(secret.endpoint_url)
        setup = await client.fetch_setup(secret.endpoint_url, auth_token)
        return FormatAdapterProbeResponse(
            format_id=format_id,
            healthy=healthy,
            setup_ok=True,
            protocol_version=setup.protocol_version,
            adapter_version=setup.adapter_version,
            manifest_version=setup.manifest_version,
            media_types=setup.media_types,
            capabilities=setup.capabilities,
        )
    except (FormatAdapterHostDenied, FormatAdapterHttpError) as exc:
        return FormatAdapterProbeResponse(
            format_id=format_id,
            healthy=healthy,
            setup_ok=False,
            detail=str(exc),
            error_code=getattr(exc, "error_code", None),
        )


async def _transition(
    *,
    db: AsyncSession,
    admin: IdentityActorFacts,
    request: Request,
    format_id: str,
    expected_revision: int,
    expected_installation_id: uuid.UUID | None,
    target_status: Literal["active", "disabled", "retired"],
    action: str,
) -> FormatAdapterPluginRecord:
    descriptor = _get_builtin_descriptor(format_id)
    if descriptor is not None:
        if target_status == "retired":
            raise HTTPException(
                status_code=409,
                detail="builtin format adapter cannot be retired",
            )
        store = FormatAdapterStorePostgresData(db)
        record = await get_builtin_record(store, descriptor)
        if target_status == "disabled" and record.required_by:
            required_by = record.required_by
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "builtin_format_required",
                    "required_by": required_by,
                    "message": builtin_format_disable_blocker_reason(required_by),
                },
            )
        try:
            state = await transition_builtin_family(
                store, descriptor, expected_revision, target_status
            )
        except FormatAdapterStoreError as exc:
            raise HTTPException(
                status_code=exc.status_code, detail=exc.reason
            ) from None
        await AuditService.log(
            db,
            actor=admin,
            action=action,
            target_type="format_adapter_plugin",
            target_id=format_id,
            request=request,
            status_code=200,
            detail={
                "source_tier": "builtin",
                "status": state.status,
                "revision": state.revision,
            },
        )
        await db.commit()
        return state

    store = FormatAdapterStorePostgresData(db)
    if target_status == "active":
        secret = await store.open_secret(format_id)
        if secret is not None and secret.status != "retired":
            (
                host_allowlist,
                loopback_allowlist,
                insecure_hosts,
                security_profile,
            ) = await get_format_adapter_egress_policy(db)
            try:
                _, _, _, _, _, lan_exempt = evaluate_adapter_endpoint(
                    secret.endpoint_url,
                    host_allowlist=host_allowlist,
                    loopback_host_allowlist=loopback_allowlist,
                    allow_insecure_http_hosts=insecure_hosts,
                    security_profile=security_profile,
                )
            except FormatAdapterHostDenied as exc:
                raise HTTPException(
                    status_code=422,
                    detail={
                        "error_code": "format_adapter_host_denied",
                        "message": str(exc),
                    },
                ) from None
            if secret.auth_method == "none" and not lan_exempt:
                raise HTTPException(
                    status_code=409,
                    detail={
                        "error_code": "strict_mode_requires_auth",
                        "message": "当前处于严格安全模式，不能启用免令牌格式适配器；请重新连接并配置访问令牌。",
                    },
                )

    payload: dict[str, Any] = {
        "format_id": format_id,
        "expected_revision": expected_revision,
        "target_status": target_status,
    }
    if expected_installation_id is not None:
        payload["expected_installation_id"] = str(expected_installation_id)

    try:
        record = await store.transition_plugin(payload)
    except FormatAdapterStoreError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.reason) from None
    await AuditService.log(
        db,
        actor=admin,
        action=action,
        target_type="format_adapter_plugin",
        target_id=record.format_id,
        request=request,
        status_code=200,
        detail={
            "installation_id": str(record.installation_id)
            if record.installation_id is not None
            else None,
            "status": record.status,
            "revision": record.revision,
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
        db=db,
        admin=admin,
        request=request,
        format_id=format_id,
        expected_revision=body.expected_revision,
        expected_installation_id=body.expected_installation_id,
        target_status="active",
        action="format_adapter.activate",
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
        db=db,
        admin=admin,
        request=request,
        format_id=format_id,
        expected_revision=body.expected_revision,
        expected_installation_id=body.expected_installation_id,
        target_status="disabled",
        action="format_adapter.disable",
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
        db=db,
        admin=admin,
        request=request,
        format_id=format_id,
        expected_revision=body.expected_revision,
        expected_installation_id=body.expected_installation_id,
        target_status="retired",
        action="format_adapter.retire",
    )
