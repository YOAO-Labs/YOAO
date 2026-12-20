"""超管 ML 集成总览。

聚合返回：
- storage：读取平台桶的持久成功快照（仅 super_admin 走该端点）
- projects：按项目列出已启用的全局后端（含 URL，不含 auth_token）

/probe 执行不写数据库的健康检查；/runtime-hints 提供前端表单提示。
"""

from __future__ import annotations

import asyncio
import hmac
import re
import time
from collections.abc import Mapping
from datetime import datetime
from typing import Any, Literal
from urllib.parse import urlsplit

import uuid
from uuid import UUID

import httpx
from yoao_inference.gpu.contracts import (
    GPUArbiterDispatchError,
    GPUArbiterErrorCode,
)
from yoao_inference.gpu.policy import GPUClaimConfigurationError
from yoao_inference_contract.topology import to_record
from yoao_inference_contract.backend_control import BackendRequestOnlyEndpoint
from yoao_protocol_v2.backend_auth import normalized_backend_url
from yoao_inference.gpu.policy import strict_gpu_loaded_evidence
from yoao_inference.host_guard import (
    InferenceAllowlistInvalid,
    InferenceHostDenied,
    is_direct_plugin_extra_params,
    normalize_inference_address,
    resolve_pinned_inference_ips,
)
from yoao_inference.plugin_credential_crypto import plugin_token_sha256
from yoao_inference_contract.plugin import (
    ManagedModelCompatibility,
    PluginSourceTier,
    RegisterDirectPluginRequest,
    has_reserved_plugin_metadata,
)
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import AnyHttpUrl, BaseModel, ConfigDict, Field, TypeAdapter
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from app.application.ml_registry_deletion import (
    delete_registry as delete_registry_command,
)
from app.config import settings
from app.services.system_settings_service import SystemSettingsService
from app.db.enums import UserRole
from app.db.models.project import Project
from app.deps import get_db, require_plugin_deployer_auth, require_roles, require_scopes
from app.schemas.ml_backend import (
    ComputeInfo,
    GPUBackendConfigStatus,
    GPUConfigDiagnostic,
    GPUConfigErrorResponse,
    HealthMeta,
    MLBackendHealthResponse,
    MLBackendOut,
    MLBackendUnloadResponse,
    MLBackendRegistryConflictResponse,
    MLBackendRegistryCreate,
    MLBackendRegistryUpdate,
    RequestValidationErrorResponse,
    ResidencyInfo,
)
from app.schemas.ml_routing import (
    PrimaryPoolProjectCountsResponse,
    RuntimeSnapshotResponse,
    TopologyResponse,
)
from app.schemas.storage import BucketsResponse
from app.services.storage_usage import read_usage, require_admin
from app.services.audit import AuditService
from app.services.identity_commands import IdentityCommandService
from app.services.identity_contracts import IdentityActorFacts
from app.services.inference_backend_control import (
    BackendControlOperationError,
    backend_control_service,
)
from app.services.inference_gpu import gpu_authority_client
from app.services.inference_gpu_data import bind_gpu_authority_data
from app.services.inference_topology_data import InferenceTopologyData
from app.services.managed_inference_auth import local_managed_headers
from app.services.ml_backend import (
    GPUBackendManagedMutationBlocked,
    MLBackendCapabilityRevalidationError,
    MLBackendDeleteBlocked,
    MLBackendPoolCapabilityUnavailable,
    MLBackendPoolMemberConflict,
    MLBackendService,
    MLBackendURLConflict,
)
from app.services.project_aggregates import count_visible_projects_by_primary_pool
from app.services.plugin_egress_settings import (
    get_effective_inference_security_profile,
    get_inference_plugin_allowlists,
)
from app.services.plugin_installation_observation import inspect_inference_address
from app.services.workspace_read_relations import project_rows


def _is_retired_plugin_registry(backend: Any) -> bool:
    extra = getattr(backend, "extra_params", None)
    if not isinstance(extra, Mapping):
        return False
    plugin = extra.get("plugin")
    return isinstance(plugin, Mapping) and plugin.get("status") == "retired"


router = APIRouter()


def _gpu_dispatch_http_error(error: GPUArbiterDispatchError) -> HTTPException:
    return HTTPException(
        status_code=error.status_code,
        detail=error.detail,
        headers=error.headers or None,
    )


def _control_http_error(error: BackendControlOperationError) -> HTTPException:
    failure = error.failure
    return HTTPException(
        status_code=failure.status_code or 502,
        detail=failure.detail or failure.code,
        headers=(
            {"Retry-After": failure.retry_after}
            if failure.retry_after is not None
            else None
        ),
    )


_GSAM2_IMAGE_KEY_RE = re.compile(r"^sam=(.+?)/dino=(.+)$")


def _parse_gsam2_image_key(key: str) -> dict | None:
    m = _GSAM2_IMAGE_KEY_RE.match(key)
    if not m:
        return None
    return {"sam_variant": m.group(1), "dino_variant": m.group(2)}


class ProjectMLBackendsGroup(BaseModel):
    project_id: str
    project_name: str
    backends: list[MLBackendOut]


class StorageOverview(BucketsResponse):
    pass


class MLIntegrationsOverview(BaseModel):
    storage: StorageOverview
    projects: list[ProjectMLBackendsGroup]
    total_backends: int
    connected_backends: int


@router.get("/overview", response_model=MLIntegrationsOverview)
async def get_overview(
    request: Request,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
):
    from app.deps import assert_request_scopes

    assert_request_scopes(request, "*")
    await require_admin(db, _admin.id)
    storage_overview = StorageOverview.model_validate(
        (await read_usage(db)).model_dump()
    )

    topology = InferenceTopologyData(db)
    project_alias = aliased(Project, project_rows(), adapt_on_names=True)
    projects_result = await db.execute(
        select(project_alias).order_by(project_alias.name)
    )
    projects = list(projects_result.scalars().all())
    project_ids = [project.id for project in projects]
    project_facts = []
    for offset in range(0, len(project_ids), 500):
        project_facts.extend(
            await topology.project_backend_facts(project_ids[offset : offset + 500])
        )
    backends_by_project: dict[uuid.UUID, list] = {}
    for fact in project_facts:
        association = fact.association
        if association is not None and association.enabled:
            backends_by_project.setdefault(fact.project_id, []).append(fact.registry)

    grouped = []
    for project in projects:
        project_backends = backends_by_project.get(project.id, [])
        if not project_backends and not project.ai_enabled:
            continue
        grouped.append(
            ProjectMLBackendsGroup(
                project_id=str(project.id),
                project_name=project.name,
                backends=[
                    MLBackendOut.model_validate(
                        {**to_record(backend), "project_id": project.id}
                    )
                    for backend in sorted(
                        project_backends,
                        key=lambda backend: backend.created_at,
                        reverse=True,
                    )
                ],
            )
        )

    registry_facts = [
        backend
        for backend in await topology.registry_catalog()
        if not _is_retired_plugin_registry(backend)
    ]
    return MLIntegrationsOverview(
        storage=storage_overview,
        projects=grouped,
        total_backends=len(registry_facts),
        connected_backends=sum(
            1 for backend in registry_facts if backend.state == "connected"
        ),
    )


_HTTP_BASE_URL = TypeAdapter(AnyHttpUrl)


def _validate_probe_base_url(value: str) -> None:
    """Validate URL syntax while allowing private, loopback, and internal hosts."""
    error = "URL must be HTTP(S) with a valid host and port, without credentials, query, fragment, or control characters"
    if (
        any(ord(char) < 0x20 or ord(char) == 0x7F or char.isspace() for char in value)
        or "?" in value
        or "#" in value
    ):
        raise HTTPException(status_code=422, detail=error)
    try:
        parsed = urlsplit(value)
        port = parsed.port
        _HTTP_BASE_URL.validate_python(value)
    except (TypeError, ValueError):
        raise HTTPException(status_code=422, detail=error) from None
    if (
        not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.netloc.endswith(":")
        or port == 0
    ):
        raise HTTPException(status_code=422, detail=error)


def _safe_probe_error(exc: Exception) -> str:
    """Return a stable failure category without echoing a request URL or secret."""
    if isinstance(exc, BackendControlOperationError):
        if exc.failure.status_code is not None:
            return f"HTTP {exc.failure.status_code}"
        return "网络请求失败"
    if isinstance(exc, httpx.TimeoutException):
        return "连接超时"
    if isinstance(exc, httpx.ConnectError):
        return "连接失败"
    if isinstance(exc, httpx.HTTPStatusError):
        return f"HTTP {exc.response.status_code}"
    if isinstance(exc, httpx.RequestError):
        return "网络请求失败"
    if isinstance(exc, ValueError):
        return "响应格式无效"
    return "探测失败"


class ProbeRequest(BaseModel):
    url: str = Field(..., min_length=1, max_length=500)
    auth_method: Literal["none", "token"] = "none"
    auth_token: str | None = Field(default=None, max_length=500)


class ProbeResponse(BaseModel):
    """无 DB 副作用的 health check.
    前端注册 modal 在保存前可调本端点验证连通性, 避免「先存再 health 失败 / DB 留无效行」摩擦.
    """

    ok: bool
    latency_ms: int
    status_code: int | None = None
    error: str | None = None
    gpu_info: dict | None = None
    cache: dict | None = None
    model_version: str | None = None


@router.post("/probe", response_model=ProbeResponse)
async def probe_backend(
    payload: ProbeRequest,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
):
    """探测一个 ML backend URL 的 /health 端点; 不写 DB."""
    effective_profile = get_effective_inference_security_profile()
    private_allowlist, loopback_allowlist = await get_inference_plugin_allowlists(db)
    try:
        normalized_url = normalize_inference_address(payload.url)
        resolve_pinned_inference_ips(
            normalized_url,
            private_host_allowlist=private_allowlist,
            loopback_host_allowlist=loopback_allowlist,
            enforce_private_and_loopback=(effective_profile == "strict"),
        )
    except (InferenceHostDenied, InferenceAllowlistInvalid) as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_installation_host_denied",
                "message": str(exc),
            },
        ) from None
    try:
        endpoint = BackendRequestOnlyEndpoint(
            url=normalized_url,
            auth_method=payload.auth_method,
            auth_token=payload.auth_token,
        )
    except (TypeError, ValueError):
        raise HTTPException(
            status_code=422,
            detail="Invalid request-only endpoint",
        ) from None
    try:
        health_timeout = await SystemSettingsService.get(db, "ml_health_timeout")
        fact = await backend_control_service(db).manual_probe(
            endpoint, timeout_seconds=health_timeout
        )
    except Exception as exc:
        return ProbeResponse(
            ok=False,
            latency_ms=0,
            error=_safe_probe_error(exc),
        )

    health = fact.health
    if not fact.ok or health is None:
        return ProbeResponse(
            ok=False,
            latency_ms=fact.latency_ms,
            status_code=fact.status_code,
            error=fact.error or ("响应非 JSON" if fact.status_code == 200 else None),
        )
    return ProbeResponse(
        ok=bool(health.get("ok", True)),
        latency_ms=fact.latency_ms,
        status_code=fact.status_code,
        gpu_info=health.get("gpu_info"),
        cache=health.get("cache"),
        model_version=health.get("model_version"),
    )


class InferenceConnectInspectRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    address: str = Field(..., min_length=1, max_length=512)
    auth_token: str | None = Field(default=None, max_length=512, repr=False)


class InferenceConnectInspectResponse(BaseModel):
    status: Literal[
        "ready",
        "auth_required",
        "auth_failed",
        "unreachable",
        "incompatible",
        "gpu_collision",
    ]
    normalized_url: str
    latency_ms: int
    status_code: int | None = None
    message: str | None = None
    registration_mode: Literal["external_backend", "direct_plugin"] | None = None
    requires_auth: bool = False
    strict_auth_required: bool = False
    effective_security_profile: Literal["strict", "lan"] = "strict"
    suggested_name: str | None = None
    plugin_id: str | None = None
    version: str | None = None
    device: str | None = None
    logical_device: str | None = None
    is_interactive: bool = False
    models: list[dict[str, Any]] = Field(default_factory=list)
    capabilities: dict[str, Any] | None = None
    managed_model_compatibility: list[dict[str, Any]] = Field(default_factory=list)
    managed_evaluation_supported: bool = False
    asset_manifest_sha256: str | None = None
    missing_capabilities: list[str] = Field(default_factory=list)
    existing_backend_id: str | None = None
    existing_backend_name: str | None = None
    existing_pool_id: str | None = None
    existing_pool_enabled: bool = False
    existing_resumable: bool = False


class InferenceConnectRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    address: str = Field(..., min_length=1, max_length=512)
    auth_token: str | None = Field(default=None, max_length=512, repr=False)
    name: str | None = Field(default=None, max_length=255)
    project_id: UUID | None = None
    resume_registry_id: UUID | None = None
    source_tier: PluginSourceTier = "third_party"
    display_name: str | None = Field(default=None, max_length=64)
    description: str | None = Field(default=None, max_length=280)
    homepage: str | None = Field(default=None, max_length=512)
    publisher: str | None = Field(default=None, max_length=120)
    license: str | None = Field(default=None, max_length=120)
    asset_manifest_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    approved_managed_model_compatibility: list[ManagedModelCompatibility] = Field(
        default_factory=list
    )
    approved_managed_evaluation: bool = False
    gpu_resource_id: str | None = None
    vram_budget_mb: int | None = Field(default=None, ge=1)
    eviction_priority: int = 0
    max_concurrency: int | None = Field(default=None, ge=1, le=32)


ConnectNextStep = Literal[
    "ready",
    "bind_project",
    "check_health_then_bind",
    "check_health",
]


class InferenceConnectResponse(BaseModel):
    registry_id: UUID
    pool_id: UUID | None = None
    installation_id: UUID | None = None
    registration_mode: Literal["external_backend", "direct_plugin"]
    name: str
    normalized_url: str
    state: str
    version: str | None = None
    device: str | None = None
    models: list[dict[str, Any]] = Field(default_factory=list)
    is_interactive: bool = False
    project_id: UUID | None = None
    project_enabled: bool = False
    reused_existing: bool = False
    next_step: ConnectNextStep = "ready"
    bind_error: str | None = None


class RegistryDisconnectResponse(BaseModel):
    registry_id: UUID
    pool_id: UUID | None = None
    disconnected: bool = True
    traffic_state: str | None = None
    pool_enabled: bool | None = None


def _observed_model_ids(models: Any) -> list[str]:
    if not isinstance(models, list):
        return []
    return sorted(
        {
            str(item["id"]).strip()
            for item in models
            if isinstance(item, Mapping)
            and isinstance(item.get("id"), str)
            and str(item["id"]).strip()
        }
    )


def _extract_bind_error_message(exc: Exception) -> str:
    if isinstance(exc, HTTPException):
        if isinstance(exc.detail, Mapping) and isinstance(
            exc.detail.get("message"), str
        ):
            return exc.detail["message"]
        if isinstance(exc.detail, str) and exc.detail.strip():
            return exc.detail.strip()
    msg = str(exc).strip()
    return msg or "项目服务池启用失败，请稍后重试。"


async def _verify_project_bind_access(
    db: AsyncSession,
    admin: IdentityActorFacts,
    project_id: UUID,
) -> None:
    from app.deps import PLUGIN_DEPLOYER_ROLE
    from app.services.project_access import (
        get_workspace_project,
        resolve_project_access_by_id,
    )

    role_val = admin.role.value if hasattr(admin.role, "value") else admin.role
    if role_val == PLUGIN_DEPLOYER_ROLE:
        project = await get_workspace_project(db, actor_id=None, project_id=project_id)
        if project is None:
            raise HTTPException(status_code=404, detail="项目不存在")
        return
    _project, access = await resolve_project_access_by_id(
        db, actor_id=admin.id, project_id=project_id
    )
    if not access.is_manager:
        raise HTTPException(status_code=403, detail="仅项目负责人或超级管理员可执行")


def _static_target_identity_matches(
    *,
    existing: Any,
    inspected: Mapping[str, Any],
    token: str | None,
    require_name_match: bool,
    explicit_name: str | None = None,
    derived_name: str | None = None,
) -> tuple[bool, UUID | None]:
    if _is_retired_plugin_registry(existing):
        return False, None
    if (
        require_name_match
        and explicit_name is not None
        and getattr(existing, "name", None) != explicit_name
    ):
        return False, None
    if (
        require_name_match
        and explicit_name is None
        and derived_name is not None
        and getattr(existing, "name", None) != derived_name
    ):
        return False, None

    extra = getattr(existing, "extra_params", None)
    extra_map = extra if isinstance(extra, Mapping) else {}
    registration_mode = inspected.get("registration_mode") or "external_backend"

    if has_reserved_plugin_metadata(extra_map):
        if (
            registration_mode != "direct_plugin"
            or token is None
            or getattr(existing, "auth_method", None) != "token"
            or not is_direct_plugin_extra_params(extra_map)
        ):
            return False, None
        plugin_meta = extra_map.get("plugin")
        if not isinstance(plugin_meta, Mapping):
            return False, None
        stored_plugin_sha = extra_map.get(
            "plugin_auth_token_sha256"
        ) or plugin_meta.get("auth_token_sha256")
        if not (
            isinstance(stored_plugin_sha, str)
            and stored_plugin_sha
            and hmac.compare_digest(stored_plugin_sha, plugin_token_sha256(token))
        ):
            return False, None
        manifest = plugin_meta.get("manifest")
        if not isinstance(manifest, Mapping):
            return False, None
        if manifest.get("plugin_id") != inspected.get("plugin_id") or manifest.get(
            "version"
        ) != inspected.get("version"):
            return False, None
        recorded_asset_sha = manifest.get("asset_manifest_sha256")
        live_asset_sha = inspected.get("asset_manifest_sha256")
        if (recorded_asset_sha or live_asset_sha) and (
            recorded_asset_sha != live_asset_sha
        ):
            return False, None
        manifest_res = manifest.get("resource")
        recorded_device = (
            manifest_res.get("device") if isinstance(manifest_res, Mapping) else None
        )
        live_device = inspected.get("device")
        if (
            recorded_device
            and live_device
            and str(recorded_device).lower() != str(live_device).lower()
        ):
            return False, None
        recorded_models = _observed_model_ids(manifest.get("models"))
        live_models = _observed_model_ids(inspected.get("models"))
        if recorded_models and live_models and recorded_models != live_models:
            return False, None
        raw_inst_id = plugin_meta.get("installation_id")
        try:
            inst_id = UUID(str(raw_inst_id)) if raw_inst_id is not None else None
        except (TypeError, ValueError):
            return False, None
        return (inst_id is not None), inst_id

    if registration_mode != "external_backend":
        return False, None
    if getattr(existing, "source", None) != "manual":
        return False, None
    if extra_map.get("connection_mode") != "external_backend":
        return False, None
    expected_auth = "token" if token is not None else "none"
    if getattr(existing, "auth_method", None) != expected_auth:
        return False, None
    if token is not None:
        stored_sha = extra_map.get("auth_token_sha256")
        if not (
            isinstance(stored_sha, str)
            and stored_sha
            and hmac.compare_digest(stored_sha, plugin_token_sha256(token))
        ):
            return False, None
    health_meta = getattr(existing, "health_meta", None)
    caps = health_meta.get("capabilities") if isinstance(health_meta, Mapping) else None
    recorded_models = (
        _observed_model_ids(caps.get("models")) if isinstance(caps, Mapping) else []
    )
    live_models = _observed_model_ids(inspected.get("models"))
    if recorded_models and live_models and recorded_models != live_models:
        return False, None
    return True, None


async def _refresh_external_registry_health(
    db: AsyncSession,
    *,
    registry_id: UUID,
    normalized_url: str,
    token: str | None,
    gpu_resource_id: str | None,
    vram_budget_mb: int | None,
    extra_params: Mapping[str, Any],
    health_timeout: float,
    private_allowlist: list[str],
    loopback_allowlist: list[str],
) -> bool:
    if settings.inference_health_observation_url:
        healthy = await backend_control_service(db).check_health(registry_id)
        await db.commit()
        return bool(healthy)

    from types import SimpleNamespace
    from yoao_inference.backend_transport import BackendTransport
    from yoao_inference.health import BackendHealthCoordinator
    from app.services.inference_health_data import InferenceHealthData
    from app.services.inference_limits import capability_limits_from_settings

    opts = SimpleNamespace(
        ml_health_timeout=float(health_timeout or 10.0),
        ml_predict_timeout=float(settings.ml_predict_timeout),
        inference_plugin_private_host_allowlist=tuple(private_allowlist),
        inference_plugin_loopback_host_allowlist=tuple(loopback_allowlist),
        plugin_security_profile=settings.plugin_security_profile,
        plugin_lan_policy_enabled=settings.plugin_lan_policy_enabled,
    )

    def _direct_factory(_backend_fact):
        ep = SimpleNamespace(
            id=registry_id,
            url=normalized_url,
            auth_method="token" if token is not None else "none",
            auth_token=token,
            gpu_resource_id=gpu_resource_id,
            vram_budget_mb=vram_budget_mb,
            extra_params=dict(extra_params),
            health_meta=None,
        )
        return BackendTransport(ep, options=opts, dispatch_context=None, observe=None)

    healthy = await BackendHealthCoordinator(
        InferenceHealthData(db),
        client_factory=_direct_factory,
        capability_limits_factory=capability_limits_from_settings,
    ).check_health(registry_id)
    await db.commit()
    return bool(healthy)


@router.post("/connect/inspect", response_model=InferenceConnectInspectResponse)
async def inspect_inference_service(
    payload: InferenceConnectInspectRequest,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> InferenceConnectInspectResponse:
    """只填地址自动补全协议并探测 /health 与 /setup，识别名称、模型、设备与认证需求。"""
    effective_profile = get_effective_inference_security_profile()
    private_allowlist, loopback_allowlist = await get_inference_plugin_allowlists(db)
    health_timeout = await SystemSettingsService.get(db, "ml_health_timeout")
    token = (
        payload.auth_token.strip()
        if payload.auth_token and payload.auth_token.strip()
        else None
    )
    try:
        result = await inspect_inference_address(
            raw_address=payload.address,
            auth_token=token,
            private_host_allowlist=private_allowlist,
            loopback_host_allowlist=loopback_allowlist,
            effective_security_profile=effective_profile,
            timeout_seconds=float(health_timeout or 10.0),
        )
    except (InferenceHostDenied, InferenceAllowlistInvalid) as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_installation_host_denied",
                "message": str(exc),
            },
        ) from None
    existing = await MLBackendService(db).get_by_url(result["normalized_url"])
    if existing is not None:
        result["existing_backend_id"] = str(existing.id)
        result["existing_backend_name"] = existing.name
        if hasattr(db, "scalar"):
            existing_pool = await InferenceTopologyData(db).pool_for_registry(
                existing.id
            )
            if existing_pool is not None:
                result["existing_pool_id"] = str(existing_pool.id)
                result["existing_pool_enabled"] = bool(existing_pool.enabled)
        if result["status"] == "ready":
            matched, _ = _static_target_identity_matches(
                existing=existing,
                inspected=result,
                token=token,
                require_name_match=False,
            )
            result["existing_resumable"] = matched
    return InferenceConnectInspectResponse(**result)


@router.post("/connect", response_model=InferenceConnectResponse, status_code=201)
async def connect_inference_service(
    payload: InferenceConnectRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> InferenceConnectResponse:
    """统一地址直连接入：有完整插件凭据走直连插件，无控制凭据走外部推理后端并自动就绪。"""
    effective_profile = get_effective_inference_security_profile()
    private_allowlist, loopback_allowlist = await get_inference_plugin_allowlists(db)
    health_timeout = float(
        (await SystemSettingsService.get(db, "ml_health_timeout")) or 10.0
    )
    token = (
        payload.auth_token.strip()
        if payload.auth_token and payload.auth_token.strip()
        else None
    )

    try:
        inspected = await inspect_inference_address(
            raw_address=payload.address,
            auth_token=token,
            private_host_allowlist=private_allowlist,
            loopback_host_allowlist=loopback_allowlist,
            effective_security_profile=effective_profile,
            timeout_seconds=health_timeout,
        )
    except (InferenceHostDenied, InferenceAllowlistInvalid) as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_installation_host_denied",
                "message": str(exc),
            },
        ) from None

    status = inspected["status"]
    if status == "auth_required":
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "inference_auth_required",
                "upstream_status_code": inspected["status_code"] or 401,
                "message": inspected["message"]
                or "该服务需要认证凭据，请提供 Bearer Token。",
            },
        )
    if status == "auth_failed":
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "inference_auth_failed",
                "upstream_status_code": inspected["status_code"] or 401,
                "message": inspected["message"] or "凭据认证失败，不会降级为匿名连接。",
            },
        )
    if status == "gpu_collision":
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_direct_gpu_local_collision",
                "message": inspected["message"] or "外部 GPU 服务与本机受管 GPU 冲突。",
            },
        )
    if status == "incompatible":
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "inference_protocol_incompatible",
                "message": inspected["message"] or "服务协议不兼容或缺少推理能力。",
                "missing_capabilities": inspected["missing_capabilities"],
            },
        )
    if status != "ready":
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "inference_endpoint_unreachable",
                "message": inspected["message"] or "无法连接到目标推理服务。",
            },
        )

    if effective_profile == "strict" and token is None:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "strict_mode_requires_auth",
                "message": "严格模式要求提供访问令牌，不允许匿名连接外部推理服务。",
            },
        )

    if payload.source_tier == "official":
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "unverified_official_source_tier",
                "message": "地址直连不包含已验证的官方目录制品，不接受自报 official 来源。",
            },
        )

    if payload.project_id is not None:
        await _verify_project_bind_access(db, admin, payload.project_id)

    normalized_url = inspected["normalized_url"]
    explicit_name = (
        payload.name.strip()[:120] if payload.name and payload.name.strip() else None
    )
    derived_name = (explicit_name or (inspected["suggested_name"] or normalized_url))[
        :120
    ]
    registration_mode: Literal["external_backend", "direct_plugin"] = (
        inspected["registration_mode"] or "external_backend"
    )

    svc = MLBackendService(db)
    topology = InferenceTopologyData(db)
    existing = await svc.get_by_url(normalized_url)

    if payload.resume_registry_id is not None and (
        existing is None or existing.id != payload.resume_registry_id
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "ml_backend_url_conflict",
                "message": "续办实例身份与当前目标地址不一致，请重新检测后重试。",
                "existing_registry_id": str(existing.id)
                if existing is not None
                else None,
                "existing_pool_id": None,
                "existing_backend_name": existing.name
                if existing is not None
                else None,
                "resumable": False,
                "next_step": None,
            },
        )

    reused_existing = False
    installation_id: UUID | None = None
    pool_id: UUID | None = None
    state = "connected"
    next_step: ConnectNextStep = "ready"
    bind_error: str | None = None

    if existing is not None:
        existing_pool = (
            await topology.pool_for_registry(existing.id)
            if hasattr(db, "scalar")
            else None
        )
        static_same_target, static_inst_id = _static_target_identity_matches(
            existing=existing,
            inspected=inspected,
            token=token,
            require_name_match=False,
        )
        matched, matched_inst_id = _static_target_identity_matches(
            existing=existing,
            inspected=inspected,
            token=token,
            require_name_match=(payload.resume_registry_id != existing.id),
            explicit_name=explicit_name,
            derived_name=derived_name,
        )
        probe_failed = False
        probe_inst_id = matched_inst_id or static_inst_id
        if static_same_target and probe_inst_id is not None and hasattr(db, "scalar"):
            from app.services.plugin_installation_observation import (
                probe_plugin_installation,
            )

            existing_inst = await topology.get_plugin_installation(probe_inst_id)
            if existing_inst is None:
                matched = False
                probe_failed = True
            else:
                probed = await probe_plugin_installation(db, existing_inst)
                if not (probed.healthy and probed.matches_manifest):
                    matched = False
                    probe_failed = True

        if not matched:
            resumable = bool(static_same_target and not probe_failed)
            if probe_failed:
                conflict_reason = "probe_mismatch"
                conflict_message = f"该地址对应的既有服务 ({existing.name}) 实时探活未通过或清单已变更，拒绝续绑。"
            elif resumable:
                conflict_reason = "name_conflict"
                conflict_message = f"该地址已连接为同名/异名推理服务 ({existing.name})，经核验为同一实例，确认后可续绑到项目。"
            else:
                conflict_reason = "identity_mismatch"
                conflict_message = f"该地址已连接为其他推理服务 ({existing.name})，目标身份、凭据或模型清单不一致，禁止覆盖或续绑。"
            conflict_next_step: ConnectNextStep | None = None
            if resumable:
                conflict_next_step = (
                    "bind_project"
                    if (existing_pool is not None and existing_pool.enabled)
                    else "check_health_then_bind"
                )
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "ml_backend_url_conflict",
                    "conflict_reason": conflict_reason,
                    "message": conflict_message,
                    "existing_registry_id": str(existing.id),
                    "existing_pool_id": (
                        str(existing_pool.id) if existing_pool is not None else None
                    ),
                    "existing_backend_name": existing.name,
                    "resumable": resumable,
                    "next_step": conflict_next_step,
                },
            )

        reused_existing = True
        registry_id = existing.id
        installation_id = matched_inst_id
        derived_name = existing.name
        state = getattr(existing, "state", "connected") or "connected"
        pool_id = existing_pool.id if existing_pool is not None else None

        if registration_mode == "external_backend":
            existing_extra = (
                dict(existing.extra_params)
                if isinstance(getattr(existing, "extra_params", None), Mapping)
                else {}
            )
            try:
                if existing_pool is not None:
                    members = await topology.pool_members(existing_pool.id)
                    member = next(
                        (m for m in members if m.registry_id == registry_id), None
                    )
                    if member is not None and member.traffic_state != "active":
                        await topology.resume_member(existing_pool.id, registry_id)
                        await db.commit()
                healthy = await _refresh_external_registry_health(
                    db,
                    registry_id=registry_id,
                    normalized_url=normalized_url,
                    token=token,
                    gpu_resource_id=getattr(existing, "gpu_resource_id", None),
                    vram_budget_mb=getattr(existing, "vram_budget_mb", None),
                    extra_params=existing_extra,
                    health_timeout=health_timeout,
                    private_allowlist=private_allowlist,
                    loopback_allowlist=loopback_allowlist,
                )
                pool = await topology.pool_for_registry(registry_id)
                if (
                    healthy
                    and pool is not None
                    and pool.capability_fingerprint is not None
                    and not pool.enabled
                ):
                    await topology.patch_pool(pool.id, {"enabled": True})
                    await db.commit()
                    pool = await topology.pool_for_registry(registry_id)
                pool_id = pool.id if pool is not None else pool_id
                fresh = await svc.get_registry(registry_id)
                state = fresh.state if fresh is not None else state
                if not healthy or pool is None or not pool.enabled:
                    next_step = (
                        "check_health_then_bind"
                        if payload.project_id is not None
                        else "check_health"
                    )
                    bind_error = "服务已登记，但服务池尚未就绪，请重试健康检测与启用。"
            except Exception as exc:
                await db.rollback()
                next_step = (
                    "check_health_then_bind"
                    if payload.project_id is not None
                    else "check_health"
                )
                bind_error = _extract_bind_error_message(exc)
        else:
            from app.api.v1.admin_plugin_installations import (
                _enable_singleton_pool_for_active_plugin,
            )

            try:
                await _enable_singleton_pool_for_active_plugin(
                    db, topology, registry_id
                )
                await db.commit()
                pool = await topology.pool_for_registry(registry_id)
                pool_id = pool.id if pool is not None else pool_id
                if pool is None or not pool.enabled:
                    next_step = (
                        "check_health_then_bind"
                        if payload.project_id is not None
                        else "check_health"
                    )
                    bind_error = "直连插件已登记，但服务池尚未启用，请重试。"
            except Exception as exc:
                await db.rollback()
                next_step = (
                    "check_health_then_bind"
                    if payload.project_id is not None
                    else "check_health"
                )
                bind_error = _extract_bind_error_message(exc)
    elif registration_mode == "direct_plugin" and token is not None:
        from app.api.v1.admin_plugin_installations import register_direct

        direct_req = RegisterDirectPluginRequest(
            name=derived_name,
            url=normalized_url,
            auth_token=token,
            source_tier="third_party",
            display_name=payload.display_name or derived_name[:64],
            description=payload.description,
            homepage=payload.homepage,
            publisher=payload.publisher,
            license=payload.license,
            asset_manifest_sha256=payload.asset_manifest_sha256,
            approved_managed_model_compatibility=payload.approved_managed_model_compatibility,
            approved_managed_evaluation=payload.approved_managed_evaluation,
        )
        installed = await register_direct(direct_req, request, db=db, admin=admin)
        registry_id = installed.registry_id
        installation_id = installed.installation.installation_id
        pool = await topology.pool_for_registry(registry_id)
        pool_id = pool.id if pool is not None else None
        state = "connected"
        if pool is None or not pool.enabled:
            next_step = (
                "check_health_then_bind"
                if payload.project_id is not None
                else "check_health"
            )
            bind_error = "直连插件已登记，但服务池尚未启用，请重试。"
    else:
        extra_params: dict[str, Any] = {"connection_mode": "external_backend"}
        if token is not None:
            extra_params["auth_token_sha256"] = plugin_token_sha256(token)
        if payload.max_concurrency is not None:
            extra_params["max_concurrency"] = payload.max_concurrency
        try:
            backend = await svc.create_registry(
                name=derived_name,
                url=normalized_url,
                source="manual",
                is_interactive=bool(inspected["is_interactive"]),
                auth_method="token" if token is not None else "none",
                auth_token=token,
                extra_params=extra_params,
                gpu_resource_id=payload.gpu_resource_id,
                vram_budget_mb=payload.vram_budget_mb,
                eviction_priority=payload.eviction_priority,
            )
        except MLBackendURLConflict as exc:
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "ml_backend_url_conflict",
                    "message": f"该地址已连接为推理服务 ({exc.backend_name})",
                },
            ) from exc
        except GPUClaimConfigurationError as exc:
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "gpu_config_invalid",
                    "message": str(exc),
                    "diagnostics": [
                        to_record(diagnostic) for diagnostic in exc.diagnostics
                    ],
                },
            ) from exc
        registry_id = backend.id
        await AuditService.log(
            db,
            actor=admin,
            action="ml_registry.connected",
            target_type="ml_backend",
            target_id=str(registry_id),
            request=request,
            status_code=201,
            detail={
                "name": derived_name,
                "url": normalized_url,
                "registration_mode": "external_backend",
                "auth_method": "token" if token is not None else "none",
            },
        )
        await db.commit()
        try:
            healthy = await _refresh_external_registry_health(
                db,
                registry_id=registry_id,
                normalized_url=normalized_url,
                token=token,
                gpu_resource_id=payload.gpu_resource_id,
                vram_budget_mb=payload.vram_budget_mb,
                extra_params=extra_params,
                health_timeout=health_timeout,
                private_allowlist=private_allowlist,
                loopback_allowlist=loopback_allowlist,
            )
            pool = await topology.pool_for_registry(registry_id)
            if (
                healthy
                and pool is not None
                and pool.capability_fingerprint is not None
                and not pool.enabled
            ):
                await topology.patch_pool(pool.id, {"enabled": True})
                await db.commit()
                pool = await topology.pool_for_registry(registry_id)
            pool_id = pool.id if pool is not None else None
            fresh = await svc.get_registry(registry_id)
            state = fresh.state if fresh is not None else "connected"
            if not healthy or pool is None or not pool.enabled:
                next_step = (
                    "check_health_then_bind"
                    if payload.project_id is not None
                    else "check_health"
                )
                bind_error = "服务已登记，但服务池尚未完成健康初始化，请重试启用。"
        except Exception as exc:
            await db.rollback()
            pool = await topology.pool_for_registry(registry_id)
            pool_id = pool.id if pool is not None else None
            fresh = await svc.get_registry(registry_id)
            state = fresh.state if fresh is not None else "disconnected"
            next_step = (
                "check_health_then_bind"
                if payload.project_id is not None
                else "check_health"
            )
            bind_error = _extract_bind_error_message(exc)

    project_enabled = False
    if payload.project_id is not None:
        if next_step == "ready" and pool_id is not None:
            try:
                async with db.begin_nested():
                    await svc.set_pool_enabled(
                        payload.project_id, pool_id, enabled=True
                    )
                    await AuditService.log(
                        db,
                        actor=admin,
                        action="project.ml_backend_pool_enabled",
                        target_type="project",
                        target_id=str(payload.project_id),
                        request=request,
                        status_code=200,
                        detail={
                            "pool_id": str(pool_id),
                            "registry_id": str(registry_id),
                        },
                    )
                await db.commit()
                project_enabled = True
            except Exception as exc:
                next_step = "bind_project"
                bind_error = _extract_bind_error_message(exc)
        elif next_step == "ready":
            next_step = "check_health_then_bind"
            bind_error = bind_error or "服务已登记，但服务池尚未就绪，请重试绑定项目。"

    return InferenceConnectResponse(
        registry_id=registry_id,
        pool_id=pool_id,
        installation_id=installation_id,
        registration_mode=registration_mode,
        name=derived_name,
        normalized_url=normalized_url,
        state=state,
        version=inspected["version"],
        device=inspected["device"],
        models=inspected["models"],
        is_interactive=bool(inspected["is_interactive"]),
        project_id=payload.project_id,
        project_enabled=project_enabled,
        reused_existing=reused_existing,
        next_step=next_step,
        bind_error=bind_error,
    )


@router.post(
    "/registry/{registry_id}/disconnect",
    response_model=RegistryDisconnectResponse,
)
async def disconnect_registry(
    registry_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> RegistryDisconnectResponse:
    """解除外部推理服务连接：仅停止平台新派发，保留在途任务、历史依赖与外部进程。"""
    topology = InferenceTopologyData(db)
    registry = await topology.registry_facts(registry_id)
    if registry is None:
        raise HTTPException(status_code=404, detail="模型服务不存在")
    if has_reserved_plugin_metadata(registry.extra_params):
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_installation_owner_required",
                "message": "受管或直连插件实例请使用插件停用与退役流程解除连接。",
            },
        )
    pool = await topology.pool_for_registry(registry_id)
    pool_id: UUID | None = None
    traffic_state: str | None = None
    pool_enabled: bool | None = None
    if pool is not None:
        pool_id = pool.id
        members = await topology.pool_members(pool.id)
        member = next((m for m in members if m.registry_id == registry_id), None)
        if member is not None and member.traffic_state != "draining":
            await topology.drain_member(pool.id, registry_id)
        traffic_state = "draining"
        if pool.legacy_instance_id == registry_id and pool.enabled:
            await topology.patch_pool(pool.id, {"enabled": False})
            pool_enabled = False
        else:
            pool_enabled = pool.enabled
    await AuditService.log(
        db,
        actor=admin,
        action="ml_registry.disconnected",
        target_type="ml_backend",
        target_id=str(registry_id),
        request=request,
        status_code=200,
        detail={"pool_id": str(pool_id) if pool_id else None},
    )
    await db.commit()
    return RegistryDisconnectResponse(
        registry_id=registry_id,
        pool_id=pool_id,
        disconnected=True,
        traffic_state=traffic_state,
        pool_enabled=pool_enabled,
    )


class RuntimeHints(BaseModel):
    """前端 modal 启动时一次性查; 提供注册 form 的 placeholder hint."""

    ml_backend_default_url: str | None = None
    managed_backend_urls: dict[str, str] = Field(default_factory=dict)


@router.get("/runtime-hints", response_model=RuntimeHints)
async def runtime_hints(
    _admin: IdentityActorFacts = Depends(
        require_roles(UserRole.PROJECT_ADMIN, UserRole.SUPER_ADMIN)
    ),
):
    return RuntimeHints(
        ml_backend_default_url=settings.ml_backend_default_url or None,
        managed_backend_urls=settings.ml_managed_backend_urls,
    )


ManagedProvider = Literal["gsam2", "sam3", "yolo", "onnxtools", "rapidocr"]


class ManagedAuthRegistry(BaseModel):
    id: UUID
    name: str
    auth_method: str
    state: str


class ManagedAuthItem(BaseModel):
    provider: ManagedProvider
    service_name: str
    url: str
    credential_state: Literal["missing", "ready", "invalid"]
    registries: list[ManagedAuthRegistry] = Field(default_factory=list)
    outcome: (
        Literal["synced", "initialized", "unavailable", "manual_preserved", "error"]
        | None
    ) = None
    message: str | None = None


class ManagedAuthStatus(BaseModel):
    items: list[ManagedAuthItem]


class ManagedAuthInitialize(BaseModel):
    model_config = {"extra": "forbid"}
    providers: list[ManagedProvider] | None = Field(
        default=None, min_length=1, max_length=5
    )


async def _managed_auth_status(db: AsyncSession) -> ManagedAuthStatus:
    from yoao_protocol_v2.backend_auth import BACKEND_SERVICES
    from yoao_protocol_v2.managed_credential import CredentialFileError, read_credential
    from app.services.managed_inference_auth import (
        configured_backends,
        credential_directory,
        provider_for_url,
    )

    catalog = await InferenceTopologyData(db).registry_catalog()
    items = []
    for provider, url in configured_backends().items():
        directory = credential_directory(provider)
        try:
            if not (directory / "token").exists():
                state = "missing"
            else:
                read_credential(directory)
                state = "ready"
        except (OSError, CredentialFileError):
            state = "invalid"
        items.append(
            ManagedAuthItem(
                provider=provider,
                service_name=BACKEND_SERVICES[provider],
                url=url,
                credential_state=state,
                registries=[
                    ManagedAuthRegistry(
                        id=row.id,
                        name=row.name,
                        auth_method=row.auth_method,
                        state=row.state,
                    )
                    for row in catalog
                    if provider_for_url(row.url) == provider
                ],
            )
        )
    return ManagedAuthStatus(items=items)


@router.get("/managed-auth", response_model=ManagedAuthStatus)
async def managed_auth_status(
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
):
    """Inspect private local defaults without revealing or sending credentials."""
    return await _managed_auth_status(db)


@router.post("/managed-auth/initialize", response_model=ManagedAuthStatus)
async def initialize_managed_backends(
    payload: ManagedAuthInitialize,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
):
    from yoao_protocol_v2.backend_auth import managed_provider
    from yoao_protocol_v2.managed_credential import (
        CredentialFileError,
        ensure_credential,
    )
    from app.services.managed_inference_auth import (
        configured_backends,
        credential_directory,
    )

    status = await _managed_auth_status(db)
    selected = set(
        payload.providers if payload.providers is not None else configured_backends()
    )
    if selected - configured_backends().keys():
        raise HTTPException(422, "当前部署未为所选服务配置系统托管的可信地址。")
    for item in status.items:
        if item.provider not in selected:
            continue
        try:
            ensure_credential(credential_directory(item.provider))
            item.credential_state = "ready"
        except (OSError, CredentialFileError):
            item.outcome = "error"
            item.message = "本地凭据目录不可用，请检查归属、私有权限和文件完整性。"
            continue
        if not item.registries:
            item.outcome = "initialized"
            item.message = "默认凭据已初始化；尚未注册此服务，没有实例需要同步。"
            continue
        synced = 0
        preserved = 0
        failures: list[str] = []
        for registry in item.registries:
            if (
                registry.auth_method != "none"
                and managed_provider(registry.auth_method) is None
            ):
                preserved += 1
                continue
            try:
                async with db.begin_nested():
                    updated = await MLBackendService(db).update(
                        registry.id,
                        preserve_manual_auth=True,
                        auth_method=f"managed:{item.provider}",
                    )
                    if updated is None:
                        raise HTTPException(409, "实例已删除，请刷新后重试。")
                    await AuditService.log(
                        db,
                        actor=admin,
                        action="ml_registry.managed_auth_synced",
                        target_type="ml_backend",
                        target_id=str(registry.id),
                        request=request,
                        status_code=200,
                        detail={"provider": item.provider},
                    )
                    registry.auth_method = updated.auth_method
                    registry.state = updated.state
                await db.commit()
                synced += 1
            except HTTPException as exc:
                manual = (
                    isinstance(exc.detail, dict)
                    and exc.detail.get("error_code") == "manual_auth_preserved"
                )
                if manual:
                    preserved += 1
                else:
                    failures.append(str(exc.detail))
        if failures:
            item.outcome = "unavailable"
            item.message = (
                f"已同步 {synced} 个实例，保留 {preserved} 个手动认证实例；"
                f"{len(failures)} 个实例未完成同步：{failures[0]}"
            )
        elif preserved:
            item.outcome = "manual_preserved"
            item.message = (
                f"已同步 {synced} 个实例，保留 {preserved} 个手动认证实例；"
                "如需改用系统托管，请在实例编辑中明确切换。"
            )
        else:
            item.outcome = "synced"
            item.message = (
                f"已验证并同步 {synced} 个实例的认证；"
                "请执行实例健康检查以更新服务状态。"
            )
    await AuditService.log(
        db,
        actor=admin,
        action="ml_registry.managed_auth_initialized",
        target_type="ml_backend",
        target_id="managed",
        request=request,
        status_code=200,
        detail={"providers": sorted(selected)},
    )
    await db.commit()
    return status


class GlobalBackendItem(BaseModel):
    """CreateProjectWizard step 4 dropdown 用的 backend 概要项."""

    id: str
    name: str
    url: str
    state: str
    is_interactive: bool
    auth_method: str
    extra_params: dict = Field(default_factory=dict)
    gpu_resource_id: str | None = None
    vram_budget_mb: int | None = None
    eviction_priority: int | None = None
    gpu_config: GPUBackendConfigStatus | None = None
    health_meta: HealthMeta | dict | None = None
    source_project_id: str
    source_project_name: str
    last_checked_at: str | None = None


class GlobalBackendListResponse(BaseModel):
    items: list[GlobalBackendItem]


@router.get("/all", response_model=GlobalBackendListResponse)
async def list_all_backends(
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(
        require_roles(UserRole.PROJECT_ADMIN, UserRole.SUPER_ADMIN)
    ),
) -> GlobalBackendListResponse:
    """ADR-0044 · 列全局注册表所有 backend。

    用于 CreateProjectWizard step 4 让用户选「为新项目启用一个已注册 backend」;
    复用时 create_project 端点为新项目建启用关联 (复用同一全局 registry id)。
    source_project_* 字段保留兼容: 现以 source ('manual'/'env') 作来源标签。
    """
    topology = InferenceTopologyData(db)
    backends = [
        backend
        for backend in await topology.registry_catalog()
        if not _is_retired_plugin_registry(backend)
    ]
    backends.sort(
        key=lambda backend: (
            backend.last_checked_at is not None,
            backend.last_checked_at,
        ),
        reverse=True,
    )
    role_value = admin.role.value if hasattr(admin.role, "value") else admin.role
    can_view_gpu_topology = role_value == UserRole.SUPER_ADMIN.value
    gpu_config_by_backend: dict[uuid.UUID, GPUBackendConfigStatus] = {}
    if can_view_gpu_topology:
        await db.rollback()
        try:
            diagnostics = await gpu_authority_client().get_diagnostics()
        except GPUArbiterDispatchError as exc:
            raise _gpu_dispatch_http_error(exc) from exc
        gpu_config_by_backend = {
            uuid.UUID(item["backend_id"]): GPUBackendConfigStatus.model_validate(
                item["gpu_config"]
            )
            for item in diagnostics.result.get("backends", [])
            if isinstance(item, dict)
            and isinstance(item.get("backend_id"), str)
            and isinstance(item.get("gpu_config"), dict)
        }

    items: list[GlobalBackendItem] = []
    for backend in backends:
        health_meta = to_record(backend.health_meta) if backend.health_meta else None
        items.append(
            GlobalBackendItem(
                id=str(backend.id),
                name=backend.name,
                url=backend.url,
                state=backend.state,
                is_interactive=backend.is_interactive,
                auth_method=backend.auth_method,
                extra_params=to_record(backend.extra_params) or {},
                gpu_resource_id=backend.gpu_resource_id
                if can_view_gpu_topology
                else None,
                vram_budget_mb=backend.vram_budget_mb
                if can_view_gpu_topology
                else None,
                eviction_priority=backend.eviction_priority
                if can_view_gpu_topology
                else None,
                gpu_config=gpu_config_by_backend.get(backend.id),
                health_meta=(
                    health_meta
                    if can_view_gpu_topology
                    else {"capabilities": health_meta.get("capabilities")}
                    if isinstance(health_meta, dict)
                    else {"capabilities": None}
                ),
                source_project_id="",
                source_project_name=backend.source,
                last_checked_at=(
                    backend.last_checked_at.isoformat()
                    if backend.last_checked_at
                    else None
                ),
            )
        )
    return GlobalBackendListResponse(items=items)


class GPUArbiterRuntimeObservationItem(BaseModel):
    status: Literal[
        "disabled",
        "missing",
        "prepared",
        "ready",
        "not_ready",
        "corrupt",
        "unavailable",
    ]
    reason: str
    ready: bool
    ledger_revision: int | None = None
    ledger_incarnation: str | None = None
    reconcile_deadline_ms: int | None = None
    committed_mb: int | None = None
    backend_count: int
    active_backend_count: int
    membership_state_counts: dict[str, int]
    allocation_state_counts: dict[str, int]
    lease_count: int | None
    card_queue_count: int | None
    backend_queue_count: int | None
    transition_present: bool | None
    durable_domain_matches: bool | None = None


class GPUArbiterRolloutItem(BaseModel):
    enabled: bool
    state: Literal[
        "disabled",
        "uninitialized",
        "off",
        "promoting",
        "enforcing",
        "demoting",
        "blocked",
    ]
    effective_mode: Literal["off", "observe", "enforce"]
    target_mode: Literal["off", "observe", "enforce"] | None = None
    dispatch_blocked: bool
    blocked_reason: str | None = None
    transition_id: uuid.UUID | None = None
    last_transition_id: uuid.UUID | None = None
    revision: int | None = None


class GPUArbiterResourceItem(BaseModel):
    gpu_resource_id: str
    node_id: str
    physical_device_token: str
    allocatable_mb: int
    configured_mode: Literal["off", "observe", "enforce"] | None = None
    desired_mode: Literal["off", "observe", "enforce"]
    effective_mode: Literal["off", "observe", "enforce"]
    claimed_budget_mb: int
    claimed_backend_count: int
    status: Literal["ok", "info", "warning", "critical", "blocker"]
    diagnostics: list[GPUConfigDiagnostic] = Field(default_factory=list)
    rollout: GPUArbiterRolloutItem
    runtime: GPUArbiterRuntimeObservationItem


class GPUArbiterResourcesResponse(BaseModel):
    global_desired_mode: Literal["off", "observe", "enforce"]
    rollout_enabled: bool
    runtime_ready: bool
    observe_runtime_ready: bool
    enforce_runtime_ready: bool
    resources: list[GPUArbiterResourceItem]
    diagnostics: list[GPUConfigDiagnostic]


@router.get("/gpu-resources", response_model=GPUArbiterResourcesResponse)
async def list_gpu_resources(
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> GPUArbiterResourcesResponse:
    """Return typed physical resources and static claim diagnostics; no side effects."""

    await db.rollback()
    try:
        authority = gpu_authority_client()
        summary = await authority.get_diagnostics()
    except GPUArbiterDispatchError as exc:
        raise _gpu_dispatch_http_error(exc) from exc
    result = summary.result
    resources = result.get("resources", [])
    rollouts = result.get("rollouts", [])
    rollout_by_resource = {
        item["resource_id"]: item for item in rollouts if isinstance(item, dict)
    }
    static_diagnostics = [
        GPUConfigDiagnostic.model_validate(item)
        for item in result.get("diagnostics", [])
    ]
    observation_semaphore = asyncio.Semaphore(4)

    async def observe_one(resource: dict):
        try:
            async with observation_semaphore:
                async with asyncio.timeout(3):
                    observation = await authority.observe_resource(
                        resource["gpu_resource_id"],
                        allocatable_mb=resource["allocatable_mb"],
                    )
            return observation, None
        except TimeoutError:
            return None, "gpu_arbiter_observation_timeout"
        except GPUArbiterDispatchError as exc:
            if exc.error_code != GPUArbiterErrorCode.UNAVAILABLE.value:
                raise _gpu_dispatch_http_error(exc) from exc
            return None, exc.error_code

    observed = await asyncio.gather(*(observe_one(resource) for resource in resources))
    observations = [item[0] for item in observed]
    unavailable = [
        (index, resource, observed[index][1])
        for index, resource in enumerate(resources)
        if observed[index][0] is None
    ]
    if unavailable:
        try:
            gpu_data = await bind_gpu_authority_data(db)
            for index, resource, reason in unavailable:
                resource_id = resource["gpu_resource_id"]
                state_counts = {
                    state: len(
                        await gpu_data.membership_candidates(
                            resource_id, states=(state,)
                        )
                    )
                    for state in ("pending", "active", "retiring")
                }
                observations[index] = GPUArbiterRuntimeObservationItem(
                    status="unavailable",
                    reason=reason,
                    ready=False,
                    backend_count=sum(state_counts.values()),
                    active_backend_count=state_counts["active"],
                    membership_state_counts=state_counts,
                    allocation_state_counts={},
                    lease_count=None,
                    card_queue_count=None,
                    backend_queue_count=None,
                    transition_present=None,
                    durable_domain_matches=None,
                )
        except Exception as exc:
            raise HTTPException(
                status_code=503,
                detail="GPU authority observation unavailable",
            ) from exc
        await db.rollback()
    response_resources: list[GPUArbiterResourceItem] = []
    runtime_diagnostics: list[GPUConfigDiagnostic] = []
    resource_ready: dict[str, bool] = {}
    for resource, observation in zip(resources, observations, strict=True):
        resource_id = resource["gpu_resource_id"]
        rollout = rollout_by_resource[resource_id]
        runtime = GPUArbiterRuntimeObservationItem.model_validate(
            observation.model_dump(mode="json", exclude={"protocol"})
        )
        item_diagnostics = [
            GPUConfigDiagnostic.model_validate(item)
            for item in resource.get("diagnostics", [])
        ]
        if resource["effective_mode"] == "enforce" and not runtime.ready:
            runtime_diagnostic = GPUConfigDiagnostic(
                code="gpu_arbiter_runtime_not_ready",
                level="blocker",
                message=(
                    "持久 rollout 已 enforcing，但 Redis 账本尚未 ready："
                    f"{runtime.reason or runtime.status}"
                ),
                resource_id=resource_id,
            )
            item_diagnostics.append(runtime_diagnostic)
            runtime_diagnostics.append(runtime_diagnostic)
        if (
            resource["effective_mode"] == "enforce"
            and runtime.durable_domain_matches is not True
        ):
            domain_diagnostic = GPUConfigDiagnostic(
                code="gpu_arbiter_domain_mismatch",
                level="blocker",
                message="Redis 账本与持久成员域不匹配，无法证明运行时就绪",
                resource_id=resource_id,
            )
            item_diagnostics.append(domain_diagnostic)
            runtime_diagnostics.append(domain_diagnostic)
        resource_ready[resource_id] = bool(
            resource["desired_mode"] == "enforce"
            and resource["effective_mode"] == "enforce"
            and rollout["effective_mode"] == "enforce"
            and not rollout["dispatch_blocked"]
            and settings.gpu_arbiter_rollout_enabled
            and runtime.durable_domain_matches is True
            and not any(
                d.code == "gpu_rollout_active_while_disabled" for d in item_diagnostics
            )
            and runtime.ready
        )
        status = max(
            (diagnostic.level for diagnostic in item_diagnostics),
            key={
                "ok": 0,
                "info": 1,
                "warning": 2,
                "critical": 3,
                "blocker": 4,
            }.__getitem__,
            default="ok",
        )
        response_resources.append(
            GPUArbiterResourceItem(
                **{
                    **resource,
                    "diagnostics": item_diagnostics,
                    "status": status,
                    "rollout": {
                        "enabled": settings.gpu_arbiter_rollout_enabled,
                        "state": rollout["state"],
                        "effective_mode": rollout["effective_mode"],
                        "target_mode": rollout["target_mode"],
                        "dispatch_blocked": rollout["dispatch_blocked"],
                        "blocked_reason": (
                            rollout.get("blocked_reason")
                            or rollout.get("blocker_reason")
                        ),
                        "transition_id": rollout["transition_id"],
                        "last_transition_id": rollout["last_transition_id"],
                        "revision": rollout["revision"],
                    },
                    "runtime": runtime,
                }
            )
        )

    configured_ids = {item["gpu_resource_id"] for item in resources}
    desired_enforce_ids = {
        item["gpu_resource_id"]
        for item in resources
        if item["desired_mode"] == "enforce"
    }
    enforce_runtime_ready = (
        bool(desired_enforce_ids)
        and not settings.gpu_arbiter_config_errors
        and all(
            rollout["resource_id"] in configured_ids or rollout["state"] == "off"
            for rollout in rollouts
        )
        and all(resource_ready[resource_id] for resource_id in desired_enforce_ids)
    )
    runtime_ready = (
        not settings.gpu_arbiter_config_errors
        and all(
            rollout["resource_id"] in configured_ids or rollout["state"] == "off"
            for rollout in rollouts
        )
        and all(
            (
                resource_ready[resource["gpu_resource_id"]]
                if resource["desired_mode"] == "enforce"
                else (
                    not rollout_by_resource[resource["gpu_resource_id"]][
                        "dispatch_blocked"
                    ]
                    and not any(
                        diagnostic.code == "gpu_rollout_active_while_disabled"
                        for diagnostic in static_diagnostics
                        if diagnostic.resource_id == resource["gpu_resource_id"]
                    )
                )
            )
            for resource in resources
        )
    )
    return GPUArbiterResourcesResponse(
        global_desired_mode=settings.gpu_arbiter_mode.value,
        rollout_enabled=settings.gpu_arbiter_rollout_enabled,
        runtime_ready=runtime_ready,
        observe_runtime_ready=True,
        enforce_runtime_ready=enforce_runtime_ready,
        resources=response_resources,
        diagnostics=[*static_diagnostics, *runtime_diagnostics],
    )


_REGISTRY_VALIDATION_RESPONSE = {
    "model": GPUConfigErrorResponse | RequestValidationErrorResponse,
    "description": "Unprocessable Content",
}


@router.post(
    "/registry",
    response_model=MLBackendOut,
    status_code=201,
    responses={
        409: {"model": MLBackendRegistryConflictResponse},
        422: _REGISTRY_VALIDATION_RESPONSE,
    },
)
async def create_registry(
    data: MLBackendRegistryCreate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> MLBackendOut:
    """注册一个全局 backend (source=manual)。同 url 已存在则 409。"""
    svc = MLBackendService(db)
    existing = await svc.get_by_url(data.url)
    if existing is not None:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "ml_backend_url_conflict",
                "message": f"该 URL 已注册为全局模型服务 ({existing.name})",
            },
        )
    try:
        backend = await svc.create_registry(
            name=data.name,
            url=data.url,
            source="manual",
            is_interactive=data.is_interactive,
            **(
                {"auth_method": data.auth_method}
                if "auth_method" in data.model_fields_set
                else {}
            ),
            auth_token=data.auth_token,
            extra_params=data.extra_params,
            gpu_resource_id=data.gpu_resource_id,
            vram_budget_mb=data.vram_budget_mb,
            eviction_priority=data.eviction_priority,
        )
    except GPUClaimConfigurationError as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "gpu_config_invalid",
                "message": str(exc),
                "diagnostics": [
                    to_record(diagnostic) for diagnostic in exc.diagnostics
                ],
            },
        ) from exc
    except GPUBackendManagedMutationBlocked as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_installation_owner_required",
                "message": str(exc),
            },
        ) from exc
    await AuditService.log(
        db,
        actor=admin,
        action="ml_registry.created",
        target_type="ml_backend",
        target_id=str(backend.id),
        request=request,
        status_code=201,
        detail={"name": data.name, "url": data.url},
    )
    await db.commit()
    fresh = await svc.get_registry(backend.id)
    if fresh is None:
        raise HTTPException(status_code=404, detail="模型服务不存在")
    return MLBackendOut.model_validate(to_record(fresh))


@router.put(
    "/registry/{registry_id}",
    response_model=MLBackendOut,
    responses={
        409: {"model": MLBackendRegistryConflictResponse},
        422: _REGISTRY_VALIDATION_RESPONSE,
    },
)
async def update_registry(
    registry_id: uuid.UUID,
    data: MLBackendRegistryUpdate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> MLBackendOut:
    """编辑全局 backend 的端点固有属性 (name/url/auth/extra_params/is_interactive)。"""
    svc = MLBackendService(db)
    updates = data.model_dump(exclude_unset=True)
    current = await svc.get_registry(registry_id)
    if current is not None:
        current_extra = (
            dict(current.extra_params)
            if isinstance(getattr(current, "extra_params", None), Mapping)
            else {}
        )
        if current_extra.get("connection_mode") == "external_backend":
            effective_profile = get_effective_inference_security_profile()
            if "url" in updates and updates["url"] is not None:
                (
                    private_allowlist,
                    loopback_allowlist,
                ) = await get_inference_plugin_allowlists(db)
                try:
                    normalized_target = normalize_inference_address(updates["url"])
                    resolve_pinned_inference_ips(
                        normalized_target,
                        private_host_allowlist=private_allowlist,
                        loopback_host_allowlist=loopback_allowlist,
                        enforce_private_and_loopback=(effective_profile == "strict"),
                    )
                except (InferenceHostDenied, InferenceAllowlistInvalid) as exc:
                    raise HTTPException(
                        status_code=422,
                        detail={
                            "error_code": "plugin_installation_host_denied",
                            "message": str(exc),
                        },
                    ) from None
                updates["url"] = normalized_target
            next_auth_method = updates.get("auth_method", current.auth_method)
            if effective_profile == "strict" and next_auth_method == "none":
                raise HTTPException(
                    status_code=422,
                    detail={
                        "error_code": "strict_mode_requires_auth",
                        "message": "严格模式要求提供访问令牌，不允许将外部推理服务降级为匿名连接。",
                    },
                )
            if "auth_token" in updates:
                raw_next_token = updates["auth_token"]
                cleaned_token = (
                    raw_next_token.strip()
                    if isinstance(raw_next_token, str) and raw_next_token.strip()
                    else None
                )
                if next_auth_method == "token" and cleaned_token is None:
                    raise HTTPException(
                        status_code=422,
                        detail={
                            "error_code": "inference_auth_failed",
                            "message": "访问令牌不能为空，不会降级为匿名连接。",
                        },
                    )
                updates["auth_token"] = cleaned_token
            merged_extra = dict(updates.get("extra_params") or current_extra)
            merged_extra["connection_mode"] = "external_backend"
            if next_auth_method == "none":
                merged_extra.pop("auth_token_sha256", None)
            elif "auth_token" in updates and updates["auth_token"] is not None:
                merged_extra["auth_token_sha256"] = plugin_token_sha256(
                    updates["auth_token"]
                )
            elif "auth_token_sha256" in current_extra:
                merged_extra["auth_token_sha256"] = current_extra["auth_token_sha256"]
            updates["extra_params"] = merged_extra
    try:
        backend = await svc.update(registry_id, **updates)
    except GPUClaimConfigurationError as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "gpu_config_invalid",
                "message": str(exc),
                "diagnostics": [
                    to_record(diagnostic) for diagnostic in exc.diagnostics
                ],
            },
        ) from exc
    except MLBackendURLConflict as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "ml_backend_url_conflict",
                "message": f"该 URL 已注册为全局模型服务 ({exc.backend_name})",
            },
        ) from exc
    except GPUBackendManagedMutationBlocked as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "gpu_backend_retirement_required",
                "message": str(exc),
            },
        ) from exc
    if backend is None:
        raise HTTPException(status_code=404, detail="模型服务不存在")
    await AuditService.log(
        db,
        actor=admin,
        action="ml_registry.updated",
        target_type="ml_backend",
        target_id=str(registry_id),
        request=request,
        status_code=200,
        detail={"fields": list(updates.keys())},
    )
    await db.commit()
    fresh = await svc.get_registry(registry_id)
    if fresh is None:
        raise HTTPException(status_code=404, detail="模型服务不存在")
    return MLBackendOut.model_validate(to_record(fresh))


@router.delete("/registry/{registry_id}", status_code=204)
async def delete_registry(
    registry_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> None:
    """删除全局 backend。running prediction job 仍在跑则 409; 否则级联解绑
    projects.ml_backend_pool_id / project_ml_backend_pool (CASCADE) / 历史 prediction (SET NULL)。
    ADR-0050 · 删除前须先 drain + inflight=0 + GPU retirement + 成员移除
    (legacy_instance_id FK RESTRICT + member FK RESTRICT)。"""
    from app.services.ml_routing.contracts import MLBackendQuiescenceError

    admin = await IdentityCommandService(db).lock_platform_super_admin(
        admin.id, nowait=False
    )

    try:
        ok = await delete_registry_command(db, registry_id)
    except MLBackendQuiescenceError as exc:
        raise HTTPException(
            status_code=503 if exc.unavailable else 409, detail=exc.as_detail()
        ) from exc
    except MLBackendDeleteBlocked as exc:
        raise HTTPException(
            status_code=409,
            detail=f"该模型服务上仍有 {exc.running_jobs} 个运行中的预标任务, 无法删除",
        ) from exc
    except GPUBackendManagedMutationBlocked as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "gpu_backend_retirement_required",
                "message": str(exc),
            },
        ) from exc
    if not ok:
        raise HTTPException(status_code=404, detail="模型服务不存在")
    await AuditService.log(
        db,
        actor=admin,
        action="ml_registry.deleted",
        target_type="ml_backend",
        target_id=str(registry_id),
        request=request,
        status_code=204,
        detail={},
    )
    await db.commit()


@router.post("/registry/{registry_id}/health", response_model=MLBackendHealthResponse)
async def check_registry_health(
    registry_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> MLBackendHealthResponse:
    """对全局 backend 探活 + 落能力快照 (与项目作用域 health 同逻辑, 无项目启用前置)。"""
    svc = MLBackendService(db)
    backend = await svc.get_registry(registry_id)
    if backend is None:
        raise HTTPException(status_code=404, detail="模型服务不存在")
    healthy = await backend_control_service(db).check_health(registry_id)
    await db.commit()
    backend = await svc.get_registry(registry_id)
    if backend is None:
        raise HTTPException(status_code=404, detail="模型服务不存在")
    return MLBackendHealthResponse(
        status="ok" if healthy else "error",
        backend_id=backend.id,
        backend_name=backend.name,
    )


@router.post(
    "/registry/{registry_id}/unload",
    response_model=MLBackendUnloadResponse,
)
async def unload_registry_backend(
    registry_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> MLBackendUnloadResponse:
    """全局卸载 backend，不要求它已被任一项目启用。"""

    from app.services.ml_routing.contracts import MLBackendQuiescenceError
    from app.services.ml_routing.safety import require_registry_quiescent

    control = backend_control_service(db)
    try:
        topology = await require_registry_quiescent(db, registry_id)
        result = await control.unload(registry_id, expected_topology=topology)
    except MLBackendQuiescenceError as exc:
        raise HTTPException(
            status_code=503 if exc.unavailable else 409, detail=exc.as_detail()
        ) from exc
    except GPUArbiterDispatchError as exc:
        raise _gpu_dispatch_http_error(exc) from exc
    except BackendControlOperationError as exc:
        raise _control_http_error(exc) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"模型服务卸载失败: {exc}") from exc
    if result is None:
        raise HTTPException(status_code=404, detail="模型服务不存在")
    await AuditService.log(
        db,
        actor=admin,
        action="ml_backend.unloaded",
        target_type="ml_backend",
        target_id=str(registry_id),
        request=request,
        status_code=200,
        detail={"project_id": None, "result": result},
    )
    await db.commit()
    return MLBackendUnloadResponse.model_validate(result)


def _observe_urls() -> list[str]:
    """配置的观测 URL; 留空时回退 [ml_backend_default_url] (若非空)。去重保序。"""
    urls = list(settings.ml_backend_observe_urls or [])
    if not urls and settings.ml_backend_default_url:
        urls = [settings.ml_backend_default_url]
    seen: set[str] = set()
    out: list[str] = []
    for u in urls:
        key = u.rstrip("/")
        if key and key not in seen:
            seen.add(key)
            out.append(key)
    return out


class VariantCatalog(BaseModel):
    sam_variant: list[str] = []
    dino_variant: list[str] = []


class ObserveTarget(BaseModel):
    url: str
    ok: bool
    latency_ms: int
    status_code: int | None = None
    error: str | None = None
    gpu_info: dict | None = None
    model_version: str | None = None
    pool: dict | None = None
    video_pool: dict | None = None
    cache: dict | None = None
    compute: ComputeInfo | None = None
    residency: ResidencyInfo | dict | None = None
    variant_catalog: VariantCatalog | None = None
    supported_variants: list[dict] = []
    supported_trackers: list[str] = []
    supports_variants: bool = False
    registered: bool = False
    registered_label: str | None = None


class ObserveResponse(BaseModel):
    targets: list[ObserveTarget]
    configured_count: int


def _extract_variant_catalog(setup: dict | None) -> VariantCatalog | None:
    """从 /setup.params 的 enum 字段抽变体目录 (sam_variant / dino_variant)。"""
    if not setup:
        return None
    props = ((setup.get("params") or {}).get("properties")) or {}
    sam = props.get("sam_variant", {}).get("enum") or []
    dino = props.get("dino_variant", {}).get("enum") or []
    if not sam and not dino:
        return None
    return VariantCatalog(sam_variant=list(sam), dino_variant=list(dino))


def _extract_supported_variants(setup: dict | None) -> list[dict]:
    """Extract v2 generic variant axes from /setup without changing their shape.

    优先顶层 supported_variants (gsam2 等把变体挂在顶层); 顶层为空时回落到各 model 的
    supported_variants (rapidocr 等 v2 backend 把变体挂在 models[].supported_variants 上),
    按 axis key 去重合并。否则 supports_variants 会误判为 False, 运行时观测面板对这类
    容器错显「该容器不暴露变体目录」。
    """
    if not setup:
        return []
    groups = setup.get("supported_variants") or []
    if isinstance(groups, list) and groups:
        return list(groups)
    merged: dict[str, dict] = {}
    for model in setup.get("models") or []:
        if not isinstance(model, dict):
            continue
        for group in model.get("supported_variants") or []:
            key = group.get("key") if isinstance(group, dict) else None
            if key and key not in merged:
                merged[key] = group
    return list(merged.values())


def _observation_registry(url: str, registry_facts):
    origin = normalized_backend_url(url)
    matches = [
        row
        for row in registry_facts
        if (
            origin
            and normalized_backend_url(row.url) == origin
            or not origin
            and row.url.rstrip("/") == url.rstrip("/")
        )
    ]
    if len(matches) > 1:
        raise HTTPException(409, detail="模型服务注册信息存在歧义")
    return matches[0] if matches else None


def _unregistered_observation_endpoint(url: str) -> BackendRequestOnlyEndpoint:
    authorization = local_managed_headers(url).get("Authorization")
    return BackendRequestOnlyEndpoint(
        url=url,
        auth_method="token" if authorization else "none",
        auth_token=authorization.removeprefix("Bearer ") if authorization else None,
    )


def _probe_one(fact) -> ObserveTarget:
    """Project one fixed, typed environment observation into the public response."""
    health = fact.health
    if not fact.ok or not isinstance(health, dict):
        return ObserveTarget(
            url=fact.url,
            ok=False,
            latency_ms=fact.latency_ms,
            status_code=fact.status_code,
            error=fact.error
            or (
                f"HTTP {fact.status_code}"
                if fact.status_code is not None and fact.status_code != 200
                else "响应 JSON 格式无效"
            ),
        )

    setup = fact.setup
    catalog = _extract_variant_catalog(setup)
    supported_variants = _extract_supported_variants(setup)
    return ObserveTarget(
        url=fact.url,
        ok=bool(health.get("ok", True)),
        latency_ms=fact.latency_ms,
        status_code=fact.status_code or 200,
        gpu_info=health.get("gpu_info"),
        model_version=health.get("model_version"),
        pool=health.get("pool"),
        video_pool=health.get("video_pool"),
        cache=health.get("cache"),
        compute=health.get("compute"),
        residency=health.get("residency"),
        variant_catalog=catalog,
        supported_variants=supported_variants,
        supports_variants=catalog is not None or bool(supported_variants),
        supported_trackers=list((setup or {}).get("supported_trackers") or []),
    )


@router.get("/observe", response_model=ObserveResponse)
async def observe_backends(
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> ObserveResponse:
    """直连观测 env 配的后端容器: 并发探测各 URL 的 /health + /setup, 标注是否已被注册。"""
    urls = _observe_urls()
    if not urls:
        return ObserveResponse(targets=[], configured_count=0)

    registry_facts = await InferenceTopologyData(db).registry_catalog()
    registrations = [_observation_registry(url, registry_facts) for url in urls]
    endpoints = tuple(
        BackendRequestOnlyEndpoint(url=url)
        if registered is not None
        else _unregistered_observation_endpoint(url)
        for url, registered in zip(urls, registrations, strict=True)
    )
    control = backend_control_service(db)
    health_timeout = await SystemSettingsService.get(db, "ml_health_timeout")
    reply = await control.environment_observation(
        endpoints, timeout_seconds=health_timeout
    )
    targets = []
    for fact, registered in zip(reply.results, registrations, strict=True):
        if registered is not None and registered.auth_method != "none" and fact.ok:
            setup = await control.setup(registered.id)
            if setup.error is not None and setup.error.status_code == 503:
                raise HTTPException(503, detail="推理服务控制不可用")
            if setup.setup is not None:
                fact = fact.model_copy(update={"setup": setup.setup})
        target = _probe_one(fact)
        if registered is not None:
            target.registered = True
            target.registered_label = f"已注册 ({registered.source})"
        targets.append(target)

    return ObserveResponse(targets=targets, configured_count=len(urls))


class SmokeTestRequest(BaseModel):
    url: str = Field(..., min_length=1, max_length=500)
    sam_variant: str | None = None
    dino_variant: str | None = None
    variant: dict | None = None


class SmokeTestResponse(BaseModel):
    ok: bool
    skipped: bool = False
    reloaded: bool | None = None
    auto_unloaded: bool = False
    load_latency_ms: int | None = None
    loaded_variant: dict | None = None
    message: str
    error: str | None = None


def _smoke_loaded_state(
    health: dict,
) -> tuple[bool, dict | None, str]:
    raw_pool = health.get("pool")
    pool_valid = raw_pool is None or isinstance(raw_pool, dict)
    pool = raw_pool if isinstance(raw_pool, dict) else {}
    raw_loaded_keys = pool.get("loaded_keys")
    raw_loaded_variants = pool.get("loaded_variants")
    loaded_keys_valid = raw_loaded_keys is None or isinstance(raw_loaded_keys, list)
    loaded_variants_valid = raw_loaded_variants is None or isinstance(
        raw_loaded_variants, list
    )
    loaded_keys = raw_loaded_keys if isinstance(raw_loaded_keys, list) else []
    loaded_variants = (
        raw_loaded_variants if isinstance(raw_loaded_variants, list) else []
    )
    current_size = pool.get("current_size")
    if current_size is None:
        current_size = len(loaded_keys) or len(loaded_variants)
        current_size_valid = True
    else:
        current_size_valid = (
            isinstance(current_size, int)
            and not isinstance(current_size, bool)
            and current_size >= 0
        )
        if not current_size_valid:
            current_size = 0

    raw_video_pool = health.get("video_pool")
    video_pool_valid = raw_video_pool is None or isinstance(raw_video_pool, dict)
    video_pool = raw_video_pool if isinstance(raw_video_pool, dict) else {}
    raw_video_loaded_keys = video_pool.get("loaded_keys")
    raw_video_loaded_variants = video_pool.get("loaded_variants")
    video_loaded_keys_valid = raw_video_loaded_keys is None or isinstance(
        raw_video_loaded_keys, list
    )
    video_loaded_variants_valid = raw_video_loaded_variants is None or isinstance(
        raw_video_loaded_variants, list
    )
    video_loaded_keys = (
        raw_video_loaded_keys if isinstance(raw_video_loaded_keys, list) else []
    )
    video_loaded_variants = (
        raw_video_loaded_variants if isinstance(raw_video_loaded_variants, list) else []
    )
    video_current_size = video_pool.get("current_size")
    if video_current_size is None:
        video_current_size = len(video_loaded_keys) or len(video_loaded_variants)
        video_current_size_valid = True
    else:
        video_current_size_valid = (
            isinstance(video_current_size, int)
            and not isinstance(video_current_size, bool)
            and video_current_size >= 0
        )
        if not video_current_size_valid:
            video_current_size = 0
    active_sessions = video_pool.get("active_sessions")
    active_sessions_valid = active_sessions is None or (
        isinstance(active_sessions, int)
        and not isinstance(active_sessions, bool)
        and active_sessions >= 0
    )
    active_sessions = active_sessions if active_sessions_valid else 0
    active_sessions = active_sessions or 0
    loaded_flag = health.get("loaded")
    loaded_flag_valid = loaded_flag is None or isinstance(loaded_flag, bool)
    legacy_evidence_valid = all(
        (
            pool_valid,
            loaded_keys_valid,
            loaded_variants_valid,
            current_size_valid,
            video_pool_valid,
            video_loaded_keys_valid,
            video_loaded_variants_valid,
            video_current_size_valid,
            active_sessions_valid,
            loaded_flag_valid,
        )
    ) and (
        isinstance(loaded_flag, bool)
        or raw_pool is not None
        or raw_video_pool is not None
    )

    residency_present = "residency" in health
    residency_loaded = strict_gpu_loaded_evidence(health)
    if residency_present:
        was_loaded = residency_loaded is not False
    else:
        was_loaded = (
            not legacy_evidence_valid
            or loaded_flag is True
            or current_size > 0
            or video_current_size > 0
            or active_sessions > 0
        )
    if not was_loaded:
        return False, None, ""

    first_display: dict | None = None
    if loaded_keys:
        first_key = loaded_keys[0]
        raw_key = (
            first_key.get("key") or ""
            if isinstance(first_key, dict)
            else str(first_key or "")
        )
        parsed = _parse_gsam2_image_key(raw_key) if raw_key else None
        first_display = parsed or ({"key": raw_key} if raw_key else None)
    elif loaded_variants:
        first_variant = loaded_variants[0]
        first_display = (
            first_variant
            if isinstance(first_variant, dict)
            else {"key": str(first_variant)}
        )
    display_payload = first_display if first_display else loaded_variants
    if residency_present:
        occupancy = (
            "residency 报告 GPU 仍驻留"
            if residency_loaded is True
            else "residency 无法严格证明 GPU 已空"
        )
    elif video_current_size > 0 or active_sessions > 0:
        occupancy = "视频模型或会话仍驻留"
    elif not legacy_evidence_valid:
        occupancy = "旧协议驻留字段格式不可识别，无法证明 GPU 已空"
    else:
        occupancy = f"容器已有变体常驻（{display_payload}）"
    return True, first_display, occupancy


@router.post("/observe/smoke-test", response_model=SmokeTestResponse)
async def smoke_test_backend(
    payload: SmokeTestRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> SmokeTestResponse:
    """Try a registered or explicitly unregistered backend without proxying arbitrary requests."""
    _validate_probe_base_url(payload.url)
    base = payload.url.rstrip("/")
    registry_facts = await InferenceTopologyData(db).registry_catalog()
    registered_backend = _observation_registry(base, registry_facts)
    await db.commit()
    variant = {"sam_variant": payload.sam_variant, "dino_variant": payload.dino_variant}
    generic_variant = payload.variant or None
    audit_detail: dict = {"url": base, **variant, "variant": generic_variant}
    endpoint = (
        BackendRequestOnlyEndpoint(url=base)
        if registered_backend is not None
        else _unregistered_observation_endpoint(base)
    )
    control = backend_control_service(db)

    async def _audit(result: SmokeTestResponse) -> None:
        await AuditService.log(
            db,
            actor=admin,
            action="ml_backend.smoke_tested",
            target_type="ml_backend",
            target_id=base,
            request=request,
            status_code=200,
            detail={
                **audit_detail,
                "ok": result.ok,
                "skipped": result.skipped,
                "auto_unloaded": result.auto_unloaded,
            },
        )
        await db.commit()

    if generic_variant:
        result = SmokeTestResponse(
            ok=True,
            skipped=True,
            message="该容器未声明通用 warm 接口",
            loaded_variant=generic_variant,
        )
        await _audit(result)
        return result

    try:
        if registered_backend is not None:
            healthy, health = await control.health_meta(registered_backend.id)
            if not healthy:
                raise RuntimeError("已注册模型服务的 /health 不可达")
            health = health or {}
        else:
            health_timeout = await SystemSettingsService.get(db, "ml_health_timeout")
            fact = await control.manual_probe(endpoint, timeout_seconds=health_timeout)
            if fact.status_code != 200 or fact.error is not None:
                result = SmokeTestResponse(
                    ok=False,
                    message="试启动失败：/health 不可达",
                    error=fact.error
                    or (
                        f"HTTP {fact.status_code}"
                        if fact.status_code is not None
                        else "连接失败"
                    ),
                )
                await _audit(result)
                return result
            if fact.health is None:
                result = SmokeTestResponse(
                    ok=True,
                    skipped=True,
                    message="容器 /health 格式不可识别，无法证明 GPU 已空；未执行试启动。",
                )
                await _audit(result)
                return result
            health = fact.health
    except GPUArbiterDispatchError as exc:
        raise _gpu_dispatch_http_error(exc) from exc
    except BackendControlOperationError as exc:
        raise _control_http_error(exc) from exc
    except Exception as exc:
        result = SmokeTestResponse(
            ok=False,
            message="试启动失败：/health 不可达",
            error=_safe_probe_error(exc),
        )
        await _audit(result)
        return result

    if not isinstance(health, dict):
        result = SmokeTestResponse(
            ok=True,
            skipped=True,
            message="容器 /health 格式不可识别，无法证明 GPU 已空；未执行试启动。",
        )
        await _audit(result)
        return result

    was_loaded, first_display, occupancy = _smoke_loaded_state(health)
    if was_loaded:
        result = SmokeTestResponse(
            ok=True,
            skipped=True,
            loaded_variant=first_display,
            message=f"{occupancy}；为避免驱逐在用模型，未执行试启动。",
        )
        await _audit(result)
        return result

    body = {key: value for key, value in variant.items() if value}
    load_started = time.monotonic()
    auto_unloaded = False
    try:
        if registered_backend is not None:
            reload_data = await control.reload(
                registered_backend.id,
                sam_variant=payload.sam_variant,
                dino_variant=payload.dino_variant,
            )
            if reload_data is None:
                raise ValueError("已注册模型服务不可用")
            load_latency_ms = int((time.monotonic() - load_started) * 1000)
        else:
            smoke_result = await control.smoke_unregistered(endpoint, body)
            reload_data = smoke_result.reload
            auto_unloaded = smoke_result.auto_unloaded
            load_latency_ms = smoke_result.load_latency_ms
    except GPUArbiterDispatchError as exc:
        raise _gpu_dispatch_http_error(exc) from exc
    except BackendControlOperationError as exc:
        raise _control_http_error(exc) from exc
    except Exception as exc:
        result = SmokeTestResponse(
            ok=False,
            message="试启动失败：模型未能加载",
            error=_safe_probe_error(exc),
        )
        await _audit(result)
        return result

    if registered_backend is not None:
        try:
            auto_unloaded = (await control.unload(registered_backend.id)) is not None
        except Exception:
            auto_unloaded = False

    loaded_variant = {
        "sam_variant": reload_data.get("sam_variant"),
        "dino_variant": reload_data.get("dino_variant"),
    }
    result = SmokeTestResponse(
        ok=True,
        reloaded=reload_data.get("reloaded"),
        auto_unloaded=auto_unloaded,
        load_latency_ms=load_latency_ms,
        loaded_variant=loaded_variant,
        message=(
            f"试启动成功（加载 {load_latency_ms}ms）"
            + (
                "，已发送自动卸载请求；请以 residency 确认显存释放。"
                if auto_unloaded
                else "，但自动卸载未确认；请检查 residency 或 idle 卸载。"
            )
        ),
    )
    await _audit(result)
    return result


class ServicePoolCreateRequest(BaseModel):
    name: str
    legacy_instance_id: UUID | None = None


class ServicePoolPatchRequest(BaseModel):
    name: str | None = None
    enabled: bool | None = None


class ServicePoolMemberPutRequest(BaseModel):
    weight: int = Field(default=1, ge=1, le=100)


class CapabilityDriftAcceptRequest(BaseModel):
    expected_candidate_fingerprint: str = Field(
        min_length=64,
        max_length=64,
        pattern=r"^[0-9a-f]{64}$",
    )
    enable_pool: bool = True


class CapabilityDriftPreviewResponse(BaseModel):
    pool_id: UUID
    registry_id: UUID
    member_state: str
    pool_enabled: bool
    pool_fingerprint: str | None = None
    candidate_fingerprint: str | None = None
    differing_fields: list[str] = Field(default_factory=list)
    has_drift: bool
    can_accept: bool
    blocking_members: list[UUID] = Field(default_factory=list)


class ServicePoolAdminItem(BaseModel):
    id: UUID
    name: str
    enabled: bool
    routing_policy: str
    legacy_instance_id: UUID | None = None
    routing_generation: int
    capability_fingerprint: str | None = None
    members: list["ServicePoolMemberItem"] = Field(default_factory=list)
    created_at: datetime
    updated_at: datetime


class ServicePoolMemberItem(BaseModel):
    registry_id: UUID
    registry_name: str
    traffic_state: str
    weight: int


ServicePoolAdminItem.model_rebuild()


async def _pool_to_admin_item(db: AsyncSession, pool) -> ServicePoolAdminItem:
    record = to_record(pool)
    members = await InferenceTopologyData(db).pool_members(pool.id)
    member_records = [to_record(member) for member in members]
    return ServicePoolAdminItem(
        id=record["id"],
        name=record["name"],
        enabled=record["enabled"],
        routing_policy=record["routing_policy"],
        legacy_instance_id=record["legacy_instance_id"],
        routing_generation=record["routing_generation"],
        capability_fingerprint=record["capability_fingerprint"],
        members=[
            ServicePoolMemberItem(
                registry_id=member["registry_id"],
                registry_name=member["registry"]["name"],
                traffic_state=member["traffic_state"],
                weight=member["weight"],
            )
            for member in member_records
        ],
        created_at=record["created_at"],
        updated_at=record["updated_at"],
    )


@router.get(
    "/service-pools",
    response_model=list[ServicePoolAdminItem],
)
async def list_service_pools(
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> list[ServicePoolAdminItem]:
    topology = InferenceTopologyData(db)
    pools = await MLBackendService(db).list_pools()
    items: list[ServicePoolAdminItem] = []
    for pool in pools:
        members = await topology.pool_members(pool.id)
        if members and all(
            _is_retired_plugin_registry(member.registry) for member in members
        ):
            continue
        items.append(await _pool_to_admin_item(db, pool))
    return items


@router.post("/service-pools", response_model=ServicePoolAdminItem, status_code=201)
async def create_service_pool(
    data: ServicePoolCreateRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> ServicePoolAdminItem:
    svc = MLBackendService(db)
    try:
        pool = await svc.create_pool(
            data.name, legacy_instance_id=data.legacy_instance_id
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    await AuditService.log(
        db,
        actor=admin,
        action="ml_service_pool.created",
        target_type="ml_service_pool",
        target_id=str(pool.id),
        request=request,
        status_code=201,
        detail={"name": data.name},
    )
    await db.commit()
    pool = await svc.get_pool(pool.id)
    if pool is None:
        raise HTTPException(status_code=404, detail="service pool not found")
    return await _pool_to_admin_item(db, pool)


@router.get("/service-pools/{pool_id}", response_model=ServicePoolAdminItem)
async def get_service_pool(
    pool_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> ServicePoolAdminItem:
    pool = await MLBackendService(db).get_pool(pool_id)
    if pool is None:
        raise HTTPException(status_code=404, detail="service pool not found")
    return await _pool_to_admin_item(db, pool)


@router.patch("/service-pools/{pool_id}", response_model=ServicePoolAdminItem)
async def patch_service_pool(
    pool_id: uuid.UUID,
    data: ServicePoolPatchRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> ServicePoolAdminItem:
    svc = MLBackendService(db)
    try:
        pool = await svc.update_pool(pool_id, name=data.name, enabled=data.enabled)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if pool is None:
        raise HTTPException(status_code=404, detail="service pool not found")
    await AuditService.log(
        db,
        actor=admin,
        action="ml_service_pool.updated",
        target_type="ml_service_pool",
        target_id=str(pool_id),
        request=request,
        status_code=200,
        detail={"name": data.name, "enabled": data.enabled},
    )
    await db.commit()
    pool = await svc.get_pool(pool_id)
    if pool is None:
        raise HTTPException(status_code=404, detail="service pool not found")
    return await _pool_to_admin_item(db, pool)


@router.delete("/service-pools/{pool_id}", status_code=204)
async def delete_service_pool(
    pool_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> None:
    svc = MLBackendService(db)
    try:
        ok = await svc.delete_pool(pool_id)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if not ok:
        raise HTTPException(status_code=404, detail="service pool not found")
    await AuditService.log(
        db,
        actor=admin,
        action="ml_service_pool.deleted",
        target_type="ml_service_pool",
        target_id=str(pool_id),
        request=request,
        status_code=204,
        detail={},
    )
    await db.commit()


@router.put(
    "/service-pools/{pool_id}/members/{registry_id}",
    response_model=ServicePoolAdminItem,
)
async def add_or_update_pool_member(
    pool_id: uuid.UUID,
    registry_id: uuid.UUID,
    data: ServicePoolMemberPutRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> ServicePoolAdminItem:
    from app.services.ml_routing.contracts import CapabilityMismatchError

    svc = MLBackendService(db)
    try:
        await svc.add_pool_member(pool_id, registry_id, weight=data.weight)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except CapabilityMismatchError as exc:
        raise HTTPException(status_code=409, detail=exc.as_detail()) from exc
    except MLBackendPoolMemberConflict as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "ml_backend_pool_member_conflict",
                "message": str(exc),
                "current_pool_id": str(exc.pool_id),
            },
        ) from exc
    except MLBackendPoolCapabilityUnavailable as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "ml_backend_pool_capability_unavailable",
                "message": str(exc),
            },
        ) from exc
    await AuditService.log(
        db,
        actor=admin,
        action="ml_service_pool.member_upserted",
        target_type="ml_service_pool",
        target_id=str(pool_id),
        request=request,
        status_code=200,
        detail={"registry_id": str(registry_id), "weight": data.weight},
    )
    await db.commit()
    pool = await svc.get_pool(pool_id)
    if pool is None:
        raise HTTPException(status_code=404, detail="service pool not found")
    return await _pool_to_admin_item(db, pool)


@router.delete(
    "/service-pools/{pool_id}/members/{registry_id}",
    response_model=ServicePoolAdminItem,
)
async def remove_pool_member(
    pool_id: uuid.UUID,
    registry_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> ServicePoolAdminItem:
    from app.services.ml_routing.contracts import MLBackendQuiescenceError
    from app.services.ml_routing.safety import require_registry_quiescent

    svc = MLBackendService(db)
    try:
        topology = await require_registry_quiescent(db, registry_id)
        ok = await svc.remove_pool_member(
            pool_id, registry_id, expected_topology=topology
        )
    except MLBackendQuiescenceError as exc:
        raise HTTPException(
            status_code=503 if exc.unavailable else 409, detail=exc.as_detail()
        ) from exc
    if not ok:
        raise HTTPException(status_code=404, detail="member not found")
    await AuditService.log(
        db,
        actor=admin,
        action="ml_service_pool.member_removed",
        target_type="ml_service_pool",
        target_id=str(pool_id),
        request=request,
        status_code=200,
        detail={"registry_id": str(registry_id)},
    )
    await db.commit()
    pool = await svc.get_pool(pool_id)
    if pool is None:
        raise HTTPException(status_code=404, detail="service pool not found")
    return await _pool_to_admin_item(db, pool)


@router.post(
    "/service-pools/{pool_id}/members/{registry_id}/drain",
    response_model=ServicePoolAdminItem,
)
async def drain_pool_member(
    pool_id: uuid.UUID,
    registry_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> ServicePoolAdminItem:
    svc = MLBackendService(db)
    member = await svc.drain_pool_member(pool_id, registry_id)
    if member is None:
        raise HTTPException(status_code=404, detail="member not found")
    await AuditService.log(
        db,
        actor=admin,
        action="ml_service_pool.member_drained",
        target_type="ml_service_pool",
        target_id=str(pool_id),
        request=request,
        status_code=200,
        detail={"registry_id": str(registry_id)},
    )
    await db.commit()
    pool = await svc.get_pool(pool_id)
    if pool is None:
        raise HTTPException(status_code=404, detail="service pool not found")
    return await _pool_to_admin_item(db, pool)


@router.post(
    "/service-pools/{pool_id}/members/{registry_id}/resume",
    response_model=ServicePoolAdminItem,
)
async def resume_pool_member(
    pool_id: uuid.UUID,
    registry_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> ServicePoolAdminItem:
    svc = MLBackendService(db)
    try:
        member = await svc.resume_pool_member(pool_id, registry_id)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if member is None:
        raise HTTPException(status_code=404, detail="member not found")
    await AuditService.log(
        db,
        actor=admin,
        action="ml_service_pool.member_resumed",
        target_type="ml_service_pool",
        target_id=str(pool_id),
        request=request,
        status_code=200,
        detail={"registry_id": str(registry_id)},
    )
    await db.commit()
    pool = await svc.get_pool(pool_id)
    if pool is None:
        raise HTTPException(status_code=404, detail="service pool not found")
    return await _pool_to_admin_item(db, pool)


@router.get(
    "/service-pools/{pool_id}/members/{registry_id}/capability-drift",
    response_model=CapabilityDriftPreviewResponse,
)
async def preview_pool_member_capability_drift(
    pool_id: uuid.UUID,
    registry_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> CapabilityDriftPreviewResponse:
    preview = await MLBackendService(db).preview_capability_drift(pool_id, registry_id)
    if preview is None:
        raise HTTPException(status_code=404, detail="service pool member not found")
    record = to_record(preview)
    return CapabilityDriftPreviewResponse(
        pool_id=record["pool_id"],
        registry_id=record["registry_id"],
        member_state=record["member_state"],
        pool_enabled=record["pool_enabled"],
        pool_fingerprint=record["pool_fingerprint"],
        candidate_fingerprint=record["candidate_fingerprint"],
        differing_fields=record["differing_fields"],
        has_drift=record["has_drift"],
        can_accept=record["can_accept"],
        blocking_members=record["blocking_member_ids"],
    )


@router.post(
    "/service-pools/{pool_id}/members/{registry_id}/capability-drift/accept",
    response_model=ServicePoolAdminItem,
)
async def accept_pool_member_capability_drift(
    pool_id: uuid.UUID,
    registry_id: uuid.UUID,
    data: CapabilityDriftAcceptRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> ServicePoolAdminItem:
    svc = MLBackendService(db)
    if await svc.preview_capability_drift(pool_id, registry_id) is None:
        raise HTTPException(status_code=404, detail="service pool member not found")
    healthy = await backend_control_service(db).check_health(registry_id)
    if not healthy:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "ml_backend_capability_revalidation_failed",
                "message": "模型服务健康状态和能力刷新失败",
            },
        )
    try:
        accepted = await svc.accept_capability_drift(
            pool_id,
            registry_id,
            expected_candidate_fingerprint=data.expected_candidate_fingerprint,
            enable_pool=data.enable_pool,
        )
    except MLBackendCapabilityRevalidationError as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": exc.error_code,
                "message": str(exc),
                "blocking_members": [str(item) for item in exc.blocking_member_ids],
            },
        ) from exc
    if accepted is None:
        raise HTTPException(status_code=404, detail="service pool member not found")
    pool, acceptance = accepted
    await AuditService.log(
        db,
        actor=admin,
        action="ml_service_pool.capability_drift_accepted",
        target_type="ml_service_pool",
        target_id=str(pool_id),
        request=request,
        status_code=200,
        detail={
            "registry_id": str(registry_id),
            "old_fingerprint": acceptance.old_fingerprint,
            "new_fingerprint": acceptance.new_fingerprint,
            "differing_fields": list(acceptance.differing_fields),
            "pool_enabled": acceptance.pool_enabled,
        },
    )
    await db.commit()
    pool = await svc.get_pool(pool_id)
    if pool is None:
        raise HTTPException(status_code=404, detail="service pool not found")
    return await _pool_to_admin_item(db, pool)


@router.get("/topology", response_model=TopologyResponse)
async def get_topology(
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(
        require_roles(UserRole.PROJECT_ADMIN, UserRole.SUPER_ADMIN)
    ),
) -> TopologyResponse:
    """Pool/member topology, role-scoped (§12.3). Super Admin sees full member detail
    + health + GPU; Project Admin sees a trimmed summary (routing_policy/weight/state
    projected to ``unknown``/``None`` server-side per plan Appendix A.6)."""
    from app.services.ml_routing.diagnostics import build_topology

    role_val = admin.role.value if hasattr(admin.role, "value") else admin.role
    return await build_topology(
        db, super_admin=(role_val == UserRole.SUPER_ADMIN.value)
    )


@router.get(
    "/primary-pool-project-counts",
    response_model=PrimaryPoolProjectCountsResponse,
    dependencies=[Depends(require_scopes("*"))],
    responses={
        401: {"description": "Authentication required"},
        403: {
            "description": "Project or super administrator with full-access credentials required"
        },
        503: {"description": "Project bindings unavailable"},
    },
)
async def get_primary_pool_project_counts(
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(
        require_roles(UserRole.PROJECT_ADMIN, UserRole.SUPER_ADMIN)
    ),
) -> PrimaryPoolProjectCountsResponse:
    """Count visible projects by their Workspace primary pool binding."""
    try:
        counts = await count_visible_projects_by_primary_pool(db, admin)
    except SQLAlchemyError as exc:
        raise HTTPException(
            status_code=503, detail="主服务池项目绑定统计暂不可用"
        ) from exc
    return PrimaryPoolProjectCountsResponse(counts=counts)


@router.get("/runtime-snapshot", response_model=RuntimeSnapshotResponse)
async def get_runtime_snapshot(
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> RuntimeSnapshotResponse:
    """Super Admin runtime observations with per-source freshness.

    Execution counts come from the durable routing owner in every mode; failed
    owner reads remain unknown. Redis circuit hints are independently best effort.
    """
    from app.services.ml_routing.diagnostics import build_runtime_snapshot

    ledger = None
    if settings.ml_backend_router_mode != "off":
        try:
            from app.services.ml_routing.router import make_ledger_from_settings

            ledger = make_ledger_from_settings()
        except Exception:  # noqa: BLE001 — snapshot must not fail on Redis issues
            ledger = None
    try:
        return await build_runtime_snapshot(db, ledger)
    finally:
        if ledger is not None:
            try:
                await ledger.aclose()
            except Exception:
                pass


class InferenceReadinessCheckItem(BaseModel):
    key: Literal[
        "container_health",
        "asset_approval",
        "gpu_admission",
        "service_pool",
        "storage_inputs",
    ]
    label: str
    status: Literal["ok", "warn", "action_required"]
    message: str
    remediation: str | None = None
    action: Literal["approve_assets", "reset_gpu_ledger", "open_pool"] | None = None


class InferenceBackendReadinessOut(BaseModel):
    registry_id: str
    name: str
    plugin_id: str | None = None
    gpu_resource_id: str | None = None
    ready: bool
    summary: str
    lifecycle_gate: str | None = None
    gpu_arbiter_mode: str | None = None
    gpu_arbiter_ready: bool | None = None
    can_reset_gpu_ledger: bool = False
    checks: list[InferenceReadinessCheckItem]


class InferenceReadinessResponse(BaseModel):
    gpu_arbiter_global_mode: str
    gpu_arbiter_rollout_enabled: bool
    items: list[InferenceBackendReadinessOut]


class GPUArbiterLedgerResetRequest(BaseModel):
    gpu_resource_id: str = Field(..., min_length=1, max_length=256)


class GPUArbiterLedgerResetResponse(BaseModel):
    gpu_resource_id: str
    deleted_keys: int
    repair_dispatched: bool
    message: str


def _check_import_bucket_versioning() -> InferenceReadinessCheckItem:
    from app.services.storage import StorageService

    bucket = settings.minio_import_bucket
    try:
        storage = StorageService()
        result = storage.client.get_bucket_versioning(Bucket=bucket)
        status_val = result.get("Status") if isinstance(result, dict) else None
        if status_val == "Enabled":
            return InferenceReadinessCheckItem(
                key="storage_inputs",
                label="临时推理存储就绪",
                status="ok",
                message=f"存储桶 {bucket} 已开启版本控制，可正常暂存单帧推理图像。",
            )
        return InferenceReadinessCheckItem(
            key="storage_inputs",
            label="临时推理存储就绪",
            status="action_required",
            message=f"存储桶 {bucket} 尚未开启版本控制（当前状态：{status_val or '未启用'}），视频单帧推理暂存会失败。",
            remediation=f"在对象存储中为 {bucket} 桶开启版本控制（mc version enable local/{bucket}）。",
        )
    except Exception as exc:  # noqa: BLE001
        err_code = str(getattr(exc, "response", {}).get("Error", {}).get("Code") or "")
        if err_code == "AccessDenied":
            return InferenceReadinessCheckItem(
                key="storage_inputs",
                label="临时推理存储就绪",
                status="action_required",
                message=f"存储账号缺少 {bucket} 桶的 GetBucketVersioning 权限，单帧推理会报 500 AccessDenied。",
                remediation=f"为存储策略补充 {bucket} 桶的 s3:GetBucketVersioning、s3:ListBucketVersions、s3:GetObjectVersion 与 s3:DeleteObjectVersion 权限。",
            )
        return InferenceReadinessCheckItem(
            key="storage_inputs",
            label="临时推理存储就绪",
            status="warn",
            message=f"无法校验存储桶 {bucket} 版本控制状态（{type(exc).__name__}）。",
            remediation="请检查 MinIO/S3 服务连通性与存储凭据。",
        )


@router.get("/inference-readiness", response_model=InferenceReadinessResponse)
async def get_inference_readiness(
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> InferenceReadinessResponse:
    """Return 5-item plain-Chinese readiness checklists for all active inference backends."""
    import asyncio
    from yoao_inference_contract.execution import thaw_json
    from yoao_inference_contract.plugin_assets import (
        PluginAssetApprovalState,
        plugin_asset_reason,
        plugin_requires_asset_approval,
    )

    storage_check = await asyncio.to_thread(_check_import_bucket_versioning)

    topology = InferenceTopologyData(db)
    active_backends = [
        b
        for b in await topology.registry_catalog()
        if not _is_retired_plugin_registry(b)
    ]

    asset_approval_reason_by_registry: dict[str, str | None] = {}
    pool_status_by_registry: dict[str, tuple[bool, bool]] = {}
    for backend in active_backends:
        reg_id = str(backend.id)
        if plugin_requires_asset_approval(backend.extra_params):
            approval_state = await topology.get_plugin_asset_approval(backend.id)
            try:
                decision = PluginAssetApprovalState.model_validate(
                    thaw_json(approval_state)
                ).decision
            except Exception:  # noqa: BLE001
                decision = None
            if decision is None or not decision.approved:
                asset_approval_reason_by_registry[reg_id] = "plugin_asset_unapproved"
            else:
                reasons = [
                    plugin_asset_reason(
                        backend.extra_params,
                        approval_state,
                        item.model_id,
                        item.variants,
                    )
                    for item in decision.approved
                ]
                asset_approval_reason_by_registry[reg_id] = (
                    None
                    if any(r is None for r in reasons)
                    else (reasons[0] or "plugin_asset_unavailable")
                )
        else:
            asset_approval_reason_by_registry[reg_id] = None

        pool = await topology.pool_for_registry(backend.id)
        if pool is not None:
            members = await topology.pool_members(pool.id)
            member = next((m for m in members if m.registry.id == backend.id), None)
            if member is not None:
                pool_status_by_registry[reg_id] = (
                    bool(pool.enabled),
                    member.traffic_state != "active",
                )

    gpu_overview = await list_gpu_resources(db=db, _admin=admin)
    gpu_by_id = {r.gpu_resource_id: r for r in gpu_overview.resources}

    items: list[InferenceBackendReadinessOut] = []
    for backend in active_backends:
        reg_id = str(backend.id)
        extra_params = to_record(backend.extra_params) or {}
        plugin_meta = extra_params.get("plugin") or {}
        manifest = plugin_meta.get("manifest") if isinstance(plugin_meta, dict) else {}
        plugin_id = manifest.get("plugin_id") if isinstance(manifest, dict) else None
        is_managed_plugin = bool(plugin_id)
        health_meta = to_record(backend.health_meta) or {}
        residency = (
            health_meta.get("residency") if isinstance(health_meta, dict) else {}
        )
        lifecycle_gate = (
            str(residency.get("lifecycle_gate"))
            if isinstance(residency, dict) and residency.get("lifecycle_gate")
            else None
        )

        checks: list[InferenceReadinessCheckItem] = []

        if backend.state == "connected":
            checks.append(
                InferenceReadinessCheckItem(
                    key="container_health",
                    label="容器与端点连通性",
                    status="ok",
                    message="健康探测正常，模型服务在线。",
                )
            )
        else:
            checks.append(
                InferenceReadinessCheckItem(
                    key="container_health",
                    label="容器与端点连通性",
                    status="action_required",
                    message=f"实例当前状态为「{backend.state}」{f'（{backend.error_message}）' if backend.error_message else ''}。",
                    remediation="请确认推理容器已启动，或点击「健康探测」重新检查。",
                )
            )

        asset_reason = asset_approval_reason_by_registry.get(reg_id)
        if not is_managed_plugin or asset_reason is None:
            checks.append(
                InferenceReadinessCheckItem(
                    key="asset_approval",
                    label="模型权重资产审批",
                    status="ok",
                    message="模型权重资产已通过平台审批。"
                    if is_managed_plugin
                    else "直连外部服务无需权重资产审批。",
                )
            )
        else:
            checks.append(
                InferenceReadinessCheckItem(
                    key="asset_approval",
                    label="模型权重资产审批",
                    status="action_required",
                    message=f"尚未审批该插件的权重资产（{asset_reason}），调用推理会返回 503。",
                    remediation="点击「审批权重资产」勾选并批准所需模型变体。",
                    action="approve_assets",
                )
            )

        gpu_id = backend.gpu_resource_id
        gpu_item = gpu_by_id.get(gpu_id) if gpu_id else None
        gpu_mode = (
            gpu_item.desired_mode if gpu_item else settings.gpu_arbiter_mode.value
        )
        gpu_ready = (
            bool(gpu_item.runtime.ready) if gpu_item and gpu_item.runtime else None
        )
        gpu_reason = (
            (gpu_item.runtime.reason if gpu_item and gpu_item.runtime else None)
            or (gpu_item.rollout.blocked_reason if gpu_item else None)
            or ""
        )
        can_reset_ledger = bool(
            gpu_item
            and (
                gpu_item.runtime.status == "corrupt"
                or (
                    gpu_item.runtime.status == "not_ready"
                    and "stored_backend_domain_exceeds_closed_domain"
                    in (gpu_item.runtime.reason, gpu_item.rollout.blocked_reason)
                )
            )
        )

        if not gpu_id:
            checks.append(
                InferenceReadinessCheckItem(
                    key="gpu_admission",
                    label="显存自动调度与准入",
                    status="ok",
                    message="该实例未绑定受管 GPU 资源（CPU 或直连模式）。",
                )
            )
        elif can_reset_ledger:
            checks.append(
                InferenceReadinessCheckItem(
                    key="gpu_admission",
                    label="显存自动调度与准入",
                    status="action_required",
                    message="显卡调度账本已损坏或仍含已删除实例的记录，自动调度无法恢复。",
                    remediation="点击「重置并同步显卡账本」清理旧账本并自动重新收敛。",
                    action="reset_gpu_ledger",
                )
            )
        elif (
            gpu_mode != "enforce"
            or not settings.gpu_arbiter_rollout_enabled
            or (lifecycle_gate == "legacy" and is_managed_plugin)
        ):
            checks.append(
                InferenceReadinessCheckItem(
                    key="gpu_admission",
                    label="显存自动调度与准入",
                    status="action_required",
                    message=(
                        "当前显卡处于「仅监控」模式或容器尚未接入自动调度；"
                        "受管 GPU 插件会拒绝无凭证请求并报 403 gpu_admission_denied。"
                    ),
                    remediation=(
                        "将平台配置中 GPU_ARBITER_MODE=enforce、GPU_ARBITER_ROLLOUT_ENABLED=true "
                        "及该显卡 mode 设为 enforce 并重启推理服务；若已切换请等待约 1 分钟自动收敛。"
                    ),
                )
            )
        elif gpu_ready:
            checks.append(
                InferenceReadinessCheckItem(
                    key="gpu_admission",
                    label="显存自动调度与准入",
                    status="ok",
                    message="已接入显存自动调度，平台正常签发运行凭证。",
                )
            )
        else:
            checks.append(
                InferenceReadinessCheckItem(
                    key="gpu_admission",
                    label="显存自动调度与准入",
                    status="warn",
                    message=f"显存自动调度正在收敛中{f'（{gpu_reason}）' if gpu_reason else ''}。",
                    remediation="通常在 1 分钟内自动完成，可稍后点击刷新查看。",
                )
            )

        pool_info = pool_status_by_registry.get(reg_id)
        if pool_info is None:
            checks.append(
                InferenceReadinessCheckItem(
                    key="service_pool",
                    label="服务池路由状态",
                    status="action_required",
                    message="实例尚未加入任何服务池，项目无法路由到该实例。",
                    remediation="请重新启用插件或在实例治理中恢复服务池成员。",
                    action="open_pool",
                )
            )
        elif not pool_info[0]:
            checks.append(
                InferenceReadinessCheckItem(
                    key="service_pool",
                    label="服务池路由状态",
                    status="action_required",
                    message="所属服务池当前已停用。",
                    remediation="请启用该实例或恢复所属服务池。",
                    action="open_pool",
                )
            )
        elif pool_info[1]:
            checks.append(
                InferenceReadinessCheckItem(
                    key="service_pool",
                    label="服务池路由状态",
                    status="warn",
                    message="实例正处于停流状态（不接收新请求）。",
                    remediation="点击「恢复流量」即可恢复接收推理请求。",
                    action="open_pool",
                )
            )
        else:
            checks.append(
                InferenceReadinessCheckItem(
                    key="service_pool",
                    label="服务池路由状态",
                    status="ok",
                    message="所属服务池已启用且正常接收流量。",
                )
            )

        checks.append(storage_check)

        blockers = [c for c in checks if c.status == "action_required"]
        warns = [c for c in checks if c.status == "warn"]
        ready = not blockers and not warns
        if blockers:
            summary = f"存在 {len(blockers)} 项阻塞：{blockers[0].label}"
        elif warns:
            summary = f"存在 {len(warns)} 项提示：{warns[0].label}"
        else:
            summary = "全部检查通过，可正常推理"

        items.append(
            InferenceBackendReadinessOut(
                registry_id=reg_id,
                name=backend.name,
                plugin_id=plugin_id,
                gpu_resource_id=gpu_id,
                ready=ready,
                summary=summary,
                lifecycle_gate=lifecycle_gate,
                gpu_arbiter_mode=gpu_mode,
                gpu_arbiter_ready=gpu_ready,
                can_reset_gpu_ledger=can_reset_ledger,
                checks=checks,
            )
        )

    return InferenceReadinessResponse(
        gpu_arbiter_global_mode=settings.gpu_arbiter_mode.value,
        gpu_arbiter_rollout_enabled=settings.gpu_arbiter_rollout_enabled,
        items=items,
    )


@router.post(
    "/gpu-arbiter/resources/reset-ledger",
    response_model=GPUArbiterLedgerResetResponse,
)
async def reset_gpu_arbiter_resource_ledger(
    body: GPUArbiterLedgerResetRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> GPUArbiterLedgerResetResponse:
    """Clear stale Redis GPU Arbiter ledger keys for a configured GPU and re-trigger repair."""
    resource_id = body.gpu_resource_id.strip()
    if resource_id not in settings.gpu_arbiter_resources:
        raise HTTPException(
            status_code=404,
            detail=f"未找到已配置的 GPU 资源：{resource_id}",
        )

    try:
        reset = await gpu_authority_client().reset_resource_ledger(resource_id)
    except GPUArbiterDispatchError as exc:
        raise _gpu_dispatch_http_error(exc) from exc
    deleted = reset.deleted_keys

    repair_dispatched = False
    try:
        from app.workers.ml_health import repair_gpu_arbiter_resources

        repair_gpu_arbiter_resources.delay()
        repair_dispatched = True
    except Exception:  # noqa: BLE001
        repair_dispatched = False

    await AuditService.log(
        db,
        actor=admin,
        action="gpu_arbiter.ledger_reset",
        target_type="gpu_arbiter_resource",
        target_id=resource_id,
        request=request,
        status_code=200,
        detail={
            "operation": "reset_gpu_arbiter_ledger",
            "deleted_keys": deleted,
            "repair_dispatched": repair_dispatched,
        },
    )
    await db.commit()
    return GPUArbiterLedgerResetResponse(
        gpu_resource_id=resource_id,
        deleted_keys=deleted,
        repair_dispatched=repair_dispatched,
        message=(
            f"已清理 {deleted} 条旧账本键并触发自动调度收敛，约 1 分钟内完成同步。"
            if repair_dispatched
            else f"已清理 {deleted} 条旧账本键，等待下一次定时巡检自动同步。"
        ),
    )
