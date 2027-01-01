"""All-role desensitized plugin catalog status, URL manifest preflight, and manager start endpoints."""

from __future__ import annotations

from collections.abc import Mapping
import logging
from typing import Any, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StrictInt, StrictStr
from sqlalchemy.ext.asyncio import AsyncSession
from yoao.contracts.inference.plugin import PluginInstallation

from app.api.v1.admin_plugin_installations import (
    activate_direct_inference_installation,
)
from app.api.v1.workbench_plugins import _require_plugin_installer
from app.core.ratelimit import limiter
from app.db.enums import UserRole
from app.deps import get_current_user, get_db, require_roles
from app.modules.labeling.format_adapter_contract import (
    BUILTIN_FORMAT_GROUPS,
    BUILTIN_FORMAT_IDS,
    BuiltinFormatVariant,
)
from app.modules.labeling.format_adapter_store_postgres import (
    FormatAdapterStoreError,
    FormatAdapterStorePostgresData,
)
from app.modules.notifications.channel_contract import validate_channel_id
from app.modules.notifications.channel_store_postgres import (
    NotificationChannelStorePostgresData,
)
from app.services.audit import AuditAction, AuditService
from app.services.custom_plugin_catalog import (
    CustomPluginCatalogEntryOut,
    CustomPluginCatalogStorePostgresData,
)
from app.services.identity_contracts import IdentityActorFacts
from app.services.inference_topology_data import InferenceTopologyData
from app.services.mask_formats.catalog import registry as format_registry
from app.services.mask_formats.dynamic_registry import (
    get_builtin_record,
    list_builtin_format_records,
    transition_builtin_family,
)
from app.services.plugin_catalog_sync import (
    PluginCatalogCacheStore,
    PluginCatalogSyncError,
    RemotePluginCatalogResponse,
    RemotePluginCatalogSyncResponse,
    plugin_catalog_cache_directory,
    sync_official_plugin_catalog,
)
from app.services.plugin_icon_store import (
    PLUGIN_ICON_CACHE_CONTROL,
    PLUGIN_ICON_CSP,
    PLUGIN_ICON_NOSNIFF,
    PluginIconStore,
)
from app.services.plugin_egress_settings import (
    get_inference_security_profile,
    get_trusted_internal_networks,
)
from app.services.plugin_url_inspector import (
    PluginUrlInspectResponse,
    inspect_plugin_url,
)
from app.services.trainer_plugins_data import (
    TrainerPluginsPostgresData,
    TrainerPluginStoreError,
)
from app.services.workbench_plugin_url import (
    WorkbenchDownloadError,
    download_workbench_bundle,
)

router = APIRouter()
log = logging.getLogger(__name__)

ExtensionPoint = Literal[
    "inference", "trainer", "format_adapter", "notification_channel", "workbench"
]


class PublicPluginCatalogStatusItem(BaseModel):
    """Desensitized platform plugin availability item safe for all authenticated roles."""

    extension_point: ExtensionPoint
    plugin_id: str
    version: str
    display_name: str
    description: str | None = None
    homepage: str | None = None
    icon_url: str | None = None
    source_tier: Literal["builtin", "official", "third_party"] = "third_party"
    status: Literal[
        "prepared",
        "registered",
        "qualified",
        "active",
        "enabled",
        "disabled",
        "needs_reauth",
        "retired",
    ]
    capabilities: list[str] = Field(default_factory=list)
    media_types: list[str] = Field(default_factory=list)
    variants: list[BuiltinFormatVariant] = Field(default_factory=list)
    required_by: list[str] = Field(default_factory=list)
    can_disable: bool = True
    disable_blocker_reason: str | None = None


class ManageablePluginInstanceOut(BaseModel):
    """Desensitized runtime instance projection for project_admin and super_admin."""

    extension_point: ExtensionPoint
    instance_id: str
    plugin_id: str
    version: str
    display_name: str
    description: str | None = None
    homepage: str | None = None
    icon_url: str | None = None
    source_tier: Literal["builtin", "official", "third_party"] = "third_party"
    execution_mode: Literal[
        "direct", "container", "uv_venv", "local_process", "builtin", "stdio"
    ]
    status: Literal[
        "prepared",
        "registered",
        "qualified",
        "active",
        "enabled",
        "disabled",
        "needs_reauth",
    ]
    revision: int
    capabilities: list[str] = Field(default_factory=list)
    can_start: bool
    start_blocker_reason: str | None = None
    requires_host_runner: bool = False
    runner_available: bool = False
    required_by: list[str] = Field(default_factory=list)
    can_disable: bool = True
    disable_blocker_reason: str | None = None


class PluginInstanceStartRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_revision: StrictInt = Field(ge=1, le=2_147_483_647)


class PluginInstanceStartResponse(BaseModel):
    extension_point: ExtensionPoint
    instance_id: str
    status: Literal["active", "enabled", "queued"]
    revision: int
    job_id: str | None = None
    message: str


class PluginUrlInspectRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source_url: StrictStr = Field(min_length=1, max_length=1024)


class WorkbenchBundleUrlRequest(PluginUrlInspectRequest):
    expected_manifest_sha256: StrictStr | None = Field(
        default=None, pattern=r"^[a-f0-9]{64}$"
    )


class PluginCatalogSyncRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    ref: StrictStr | None = Field(default=None, min_length=1, max_length=64)


def _get_runner_owned_installations() -> tuple[bool, frozenset[str]]:
    """Return (runner_online, owned_installation_ids) from the host plugin deployer queue."""
    try:
        from app.services.plugin_deploy_operations import (
            PluginDeployJobStore,
            plugin_deploy_operations_directory,
        )
    except ImportError:
        return False, frozenset()
    nodes = PluginDeployJobStore(plugin_deploy_operations_directory()).online_nodes()
    if not nodes:
        return False, frozenset()
    owned = {
        str(item)
        for node in nodes
        for item in (node.get("owned_installations") or [])
        if isinstance(item, str)
    }
    return True, frozenset(owned)


async def _enqueue_inference_container_start(
    *,
    db: AsyncSession,
    actor: IdentityActorFacts,
    request: Request,
    installation: PluginInstallation,
) -> PluginInstanceStartResponse:
    """Queue a controlled container restart/start job on the host plugin deployer runner."""
    try:
        from app.services.plugin_deploy_operations import (
            DeployerConflict,
            DeployerTargetChanged,
            DeployerUnavailable,
            DeployerValidationError,
            PluginDeployJobStore,
            launch_identity_snapshot,
            plugin_deploy_operations_directory,
            verified_runner_binding,
        )
    except ImportError:
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "host_runner_unavailable",
                "message": "宿主机插件部署器尚未接入，请联系超级管理员在宿主机启动或部署该推理容器。",
            },
        ) from None

    store = PluginDeployJobStore(plugin_deploy_operations_directory())
    nodes = store.online_nodes()
    if not nodes:
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "host_runner_unavailable",
                "message": "宿主机插件部署器未在线或心跳已过期，请联系超级管理员检查宿主机状态。",
            },
        )
    installation_id = installation.installation_id
    expected_revision = installation.revision
    heartbeat = store.node_for_installation(
        str(installation_id), owner_node_id=installation.owner_node_id
    )
    if not heartbeat:
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "host_runner_unavailable",
                "message": "当前在线部署节点未纳管该推理容器收据，请联系超级管理员处理。",
            },
        )

    topology = InferenceTopologyData(db)
    evidence = await topology.get_plugin_installation_evidence(installation_id)
    try:
        job = store.reserve(
            action="start_inference_container",
            payload={
                "installation_id": str(installation_id),
                "expected_revision": expected_revision,
                "expected_launch_identity": launch_identity_snapshot(
                    installation.execution_mode, evidence
                ),
            },
            requested_by_id=str(actor.id),
            requested_by_role=actor.role,
            expected_deployment=heartbeat["deployment"],
            expected_runner_id=heartbeat["runner_id"],
            expected_node_id=installation.owner_node_id,
            expected_binding=await verified_runner_binding(topology, heartbeat),
        )
    except (DeployerUnavailable, DeployerTargetChanged, DeployerValidationError):
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "host_runner_unavailable",
                "message": "宿主机插件部署器当前不可用，请稍后重试或联系超级管理员。",
            },
        ) from None
    except DeployerConflict as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_deploy_conflict",
                "message": "已有插件部署或启停任务正在执行，或存在待核查的中断任务。",
                "job_id": exc.job_id,
            },
        ) from None

    try:
        try:
            await topology.set_plugin_run_intent(installation, "running")
        except ValueError:
            raise HTTPException(
                status_code=409, detail={"error_code": "plugin_installation_conflict"}
            ) from None
        await AuditService.log(
            db,
            actor=actor,
            action=AuditAction.PLUGIN_INSTANCE_STARTED,
            target_type="ml_backend",
            target_id=str(installation_id),
            request=request,
            status_code=202,
            detail={
                "extension_point": "inference",
                "instance_id": str(installation_id),
                "execution_mode": installation.execution_mode,
                "actor_role": actor.role,
                "from_status": "disabled",
                "to_status": "queued",
                "expected_revision": expected_revision,
                "job_id": job["id"],
            },
        )
        await db.commit()
    except BaseException:
        store.abort_reservation(job["id"])
        raise

    published = store.publish(job["id"])
    return PluginInstanceStartResponse(
        extension_point="inference",
        instance_id=str(installation_id),
        status="queued",
        revision=expected_revision,
        job_id=published["id"],
        message="已提交宿主机推理容器启动任务，请等待容器健康检查并激活。",
    )


async def _is_inference_asset_approved(
    topology: InferenceTopologyData,
    installation_id: UUID,
    asset_manifest_sha256: str | None,
) -> bool:
    if not asset_manifest_sha256:
        return True
    approval = await topology.get_plugin_asset_approval(installation_id)
    if not isinstance(approval, Mapping):
        return False
    decision = approval.get("decision")
    if not isinstance(decision, Mapping):
        return False
    descriptor = decision.get("descriptor")
    return (
        isinstance(descriptor, Mapping)
        and descriptor.get("asset_manifest_sha256") == asset_manifest_sha256
        and bool(decision.get("approved"))
    )


def _map_notification_transition_error(reply: Mapping[str, Any]) -> None:
    if reply.get("ok") is True:
        return
    code = reply.get("error")
    if code == "not_found":
        raise HTTPException(status_code=404, detail="Notification channel not found")
    if code == "revision_conflict":
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "revision_conflict",
                "current_revision": reply.get("current_revision"),
                "message": "通知渠道状态版本已变更，请刷新后重试。",
            },
        )
    if code == "invalid_transition":
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "invalid_transition",
                "message": "当前通知渠道状态不允许启动。",
            },
        )
    raise HTTPException(
        status_code=400, detail=f"Invalid channel transition: {code or 'unknown'}"
    )


@router.get(
    "/catalog-status",
    response_model=list[PublicPluginCatalogStatusItem],
)
async def get_plugin_catalog_status(
    db: AsyncSession = Depends(get_db),
    _user: IdentityActorFacts = Depends(get_current_user),
) -> list[PublicPluginCatalogStatusItem]:
    """Return desensitized enabled/registered status for platform plugins across all 4 domains."""
    items: list[PublicPluginCatalogStatusItem] = []

    try:
        installations = await InferenceTopologyData(db).list_plugin_installations()
        for inst_resp in installations:
            inst = inst_resp.installation
            if inst.status == "retired":
                continue
            manifest = inst.manifest
            items.append(
                PublicPluginCatalogStatusItem(
                    extension_point="inference",
                    plugin_id=manifest.plugin_id,
                    version=manifest.version,
                    display_name=manifest.display_name or manifest.plugin_id,
                    description=manifest.description,
                    homepage=manifest.homepage,
                    icon_url=getattr(inst, "icon_url", None),
                    source_tier=inst.source_tier or "third_party",
                    status=inst.status,
                    capabilities=list(manifest.capabilities),
                )
            )
    except Exception:
        log.warning("Failed to read inference plugin catalog status", exc_info=True)

    try:
        trainers = await TrainerPluginsPostgresData(db).list_plugins(
            include_retired=False
        )
        for trainer in trainers:
            items.append(
                PublicPluginCatalogStatusItem(
                    extension_point="trainer",
                    plugin_id=trainer.plugin_id,
                    version=trainer.version,
                    display_name=trainer.display_name,
                    description=trainer.description,
                    homepage=trainer.homepage,
                    icon_url=getattr(trainer, "icon_url", None),
                    source_tier=trainer.source_tier,
                    status=trainer.status,
                    capabilities=list(trainer.capabilities),
                )
            )
    except Exception:
        log.warning("Failed to read trainer plugin catalog status", exc_info=True)

    try:
        fmt_store = FormatAdapterStorePostgresData(db)
        for record in await list_builtin_format_records(db, store=fmt_store):
            items.append(
                PublicPluginCatalogStatusItem(
                    extension_point="format_adapter",
                    plugin_id=record.format_id,
                    version=record.adapter_version,
                    display_name=record.display_name,
                    description=record.description,
                    homepage=record.homepage,
                    source_tier=record.source_tier,
                    status=record.status,
                    capabilities=list(record.capabilities),
                    media_types=list(record.media_types),
                    variants=record.variants,
                    required_by=list(record.required_by),
                    can_disable=record.can_disable,
                    disable_blocker_reason=record.disable_blocker_reason,
                )
            )
        adapters = await fmt_store.list_plugins(include_retired=False)
        for adapter in adapters:
            items.append(
                PublicPluginCatalogStatusItem(
                    extension_point="format_adapter",
                    plugin_id=adapter.format_id,
                    version=adapter.adapter_version,
                    display_name=adapter.display_name,
                    description=adapter.description,
                    homepage=adapter.homepage,
                    icon_url=getattr(adapter, "icon_url", None),
                    source_tier=adapter.source_tier,
                    status=adapter.status,
                    capabilities=list(adapter.capabilities),
                    media_types=list(getattr(adapter, "media_types", [])),
                    required_by=list(getattr(adapter, "required_by", [])),
                    can_disable=bool(getattr(adapter, "can_disable", True)),
                    disable_blocker_reason=getattr(
                        adapter, "disable_blocker_reason", None
                    ),
                )
            )
    except Exception:
        log.warning("Failed to read format adapter catalog status", exc_info=True)

    try:
        channels = await NotificationChannelStorePostgresData(db).list_channels(
            include_retired=False
        )
        for ch in channels:
            ch_id = str(ch.get("channel_id") or "")
            if not ch_id:
                continue
            items.append(
                PublicPluginCatalogStatusItem(
                    extension_point="notification_channel",
                    plugin_id=ch_id,
                    version=str(ch.get("version") or "1.0.0"),
                    display_name=str(ch.get("display_name") or ch_id),
                    description=ch.get("description"),
                    homepage=ch.get("homepage"),
                    source_tier=(
                        "official"
                        if ch.get("source_tier") == "official"
                        else "third_party"
                    ),
                    status=ch.get("status") or "disabled",
                    capabilities=list(ch.get("capabilities") or []),
                )
            )
    except Exception:
        log.warning("Failed to read notification channel catalog status", exc_info=True)

    return items


@router.get(
    "/instances",
    response_model=list[ManageablePluginInstanceOut],
)
async def list_manageable_plugin_instances(
    db: AsyncSession = Depends(get_db),
    _actor: IdentityActorFacts = Depends(
        require_roles(UserRole.PROJECT_ADMIN, UserRole.SUPER_ADMIN)
    ),
) -> list[ManageablePluginInstanceOut]:
    """Return desensitized platform plugin instances for managers (project_admin / super_admin)."""
    items: list[ManageablePluginInstanceOut] = []
    runner_online, owned_installations = _get_runner_owned_installations()

    try:
        topology = InferenceTopologyData(db)
        installations = await topology.list_plugin_installations()
        for inst_resp in installations:
            inst = inst_resp.installation
            if inst.status == "retired":
                continue
            manifest = inst.manifest
            inst_id = str(inst.installation_id)
            exec_mode: Literal["direct", "container", "uv_venv"] = (
                "direct"
                if inst.execution_mode == "direct"
                else ("uv_venv" if inst.execution_mode == "uv_venv" else "container")
            )
            requires_runner = exec_mode in {"container", "uv_venv"}
            runner_owns = runner_online and inst_id in owned_installations
            can_start = False
            blocker: str | None = None

            if inst.status == "active":
                can_start = False
                blocker = None
            elif inst.status == "needs_reauth":
                can_start = False
                blocker = "访问凭据缺失或已失效（需重新授权），请更新服务凭据并实测连通后再启用"
            elif exec_mode == "direct":
                if inst.status == "disabled":
                    can_start = True
                else:
                    blocker = "等待超级管理员完成首次探活与激活"
            else:
                if inst.status != "disabled":
                    blocker = "等待超级管理员完成容器首次部署与核验"
                else:
                    asset_approved = await _is_inference_asset_approved(
                        topology,
                        inst.installation_id,
                        manifest.asset_manifest_sha256,
                    )
                    if not asset_approved:
                        blocker = "等待超级管理员审批模型权重资产清单"
                    elif not runner_owns:
                        blocker = (
                            "宿主机插件部署器未在线或未纳管该推理容器，请联系超级管理员"
                        )
                    else:
                        can_start = True

            items.append(
                ManageablePluginInstanceOut(
                    extension_point="inference",
                    instance_id=inst_id,
                    plugin_id=manifest.plugin_id,
                    version=manifest.version,
                    display_name=manifest.display_name or manifest.plugin_id,
                    description=manifest.description,
                    homepage=manifest.homepage,
                    icon_url=getattr(inst, "icon_url", None),
                    source_tier=inst.source_tier or "third_party",
                    execution_mode=exec_mode,
                    status=inst.status,
                    revision=inst.revision,
                    capabilities=list(manifest.capabilities),
                    can_start=can_start,
                    start_blocker_reason=blocker,
                    requires_host_runner=requires_runner,
                    runner_available=runner_owns if requires_runner else False,
                )
            )
    except Exception:
        log.warning("Failed to list manageable inference plugins", exc_info=True)

    try:
        from app.services.trainer_plugins import verify_record_qualification_evidence

        strict_profile = get_inference_security_profile() == "strict"
        trainers = await TrainerPluginsPostgresData(db).list_plugins(
            include_retired=False
        )
        for trainer in trainers:
            if trainer.status == "retired":
                continue
            can_start = False
            blocker: str | None = None
            if trainer.status == "registered":
                blocker = "等待执行器完成试训资格核验（qualify）"
            elif trainer.status in ("qualified", "disabled"):
                has_valid_evidence = True
                if hasattr(trainer, "qualification_report"):
                    try:
                        verify_record_qualification_evidence(trainer)
                    except ValueError:
                        has_valid_evidence = False
                if not has_valid_evidence:
                    blocker = "缺少与当前版本、能力及制品匹配的有效试训证据，请先重新发起试训（qualify）"
                elif (
                    strict_profile
                    and _actor.role != UserRole.SUPER_ADMIN
                    and getattr(trainer, "source_tier", "third_party") != "official"
                    and getattr(trainer, "enabled_at", None) is None
                ):
                    blocker = "严格安全档（strict）需超级管理员审批启用"
                else:
                    can_start = True
            items.append(
                ManageablePluginInstanceOut(
                    extension_point="trainer",
                    instance_id=trainer.plugin_id,
                    plugin_id=trainer.plugin_id,
                    version=trainer.version,
                    display_name=trainer.display_name,
                    description=trainer.description,
                    homepage=trainer.homepage,
                    icon_url=getattr(trainer, "icon_url", None),
                    source_tier=trainer.source_tier,
                    execution_mode=trainer.execution_mode,
                    status=trainer.status,
                    revision=trainer.revision,
                    capabilities=list(trainer.capabilities),
                    can_start=can_start,
                    start_blocker_reason=blocker,
                    requires_host_runner=False,
                    runner_available=False,
                )
            )
    except Exception:
        log.warning("Failed to list manageable trainer plugins", exc_info=True)

    try:
        fmt_store = FormatAdapterStorePostgresData(db)
        is_super_admin = _actor.role == UserRole.SUPER_ADMIN
        for record in await list_builtin_format_records(db, store=fmt_store):
            items.append(
                ManageablePluginInstanceOut(
                    extension_point="format_adapter",
                    instance_id=record.format_id,
                    plugin_id=record.format_id,
                    version=record.adapter_version,
                    display_name=record.display_name,
                    description=record.description,
                    homepage=None,
                    source_tier="builtin",
                    execution_mode="builtin",
                    status=record.status,
                    revision=record.revision,
                    capabilities=list(record.capabilities),
                    can_start=is_super_admin and record.status == "disabled",
                    start_blocker_reason=(
                        "内置格式仅限超级管理员在系统设置中恢复启用"
                        if (not is_super_admin and record.status == "disabled")
                        else None
                    ),
                    requires_host_runner=False,
                    runner_available=False,
                    required_by=list(record.required_by),
                    can_disable=record.can_disable,
                    disable_blocker_reason=record.disable_blocker_reason,
                )
            )
        adapters = await fmt_store.list_plugins(include_retired=False)
        for adapter in adapters:
            if adapter.status == "retired":
                continue
            can_start = adapter.status in ("prepared", "disabled")
            items.append(
                ManageablePluginInstanceOut(
                    extension_point="format_adapter",
                    instance_id=adapter.format_id,
                    plugin_id=adapter.format_id,
                    version=adapter.adapter_version,
                    display_name=adapter.display_name,
                    description=adapter.description,
                    homepage=adapter.homepage,
                    icon_url=getattr(adapter, "icon_url", None),
                    source_tier=adapter.source_tier,
                    execution_mode="stdio",
                    status=adapter.status,
                    revision=adapter.revision,
                    capabilities=list(adapter.capabilities),
                    can_start=can_start,
                    start_blocker_reason=None,
                    requires_host_runner=False,
                    runner_available=False,
                    required_by=list(getattr(adapter, "required_by", [])),
                    can_disable=bool(getattr(adapter, "can_disable", True)),
                    disable_blocker_reason=getattr(
                        adapter, "disable_blocker_reason", None
                    ),
                )
            )
    except Exception:
        log.warning("Failed to list manageable format adapters", exc_info=True)

    try:
        channels = await NotificationChannelStorePostgresData(db).list_channels(
            include_retired=False
        )
        for ch in channels:
            ch_id = str(ch.get("channel_id") or "")
            status = ch.get("status") or "disabled"
            if not ch_id or status == "retired" or ch.get("mode") != "builtin_org":
                continue
            has_config = bool(ch.get("has_config"))
            can_start = status == "disabled" and has_config
            items.append(
                ManageablePluginInstanceOut(
                    extension_point="notification_channel",
                    instance_id=ch_id,
                    plugin_id=ch_id,
                    version=str(ch.get("version") or "1.0.0"),
                    display_name=str(ch.get("display_name") or ch_id),
                    description=ch.get("description"),
                    homepage=ch.get("homepage"),
                    source_tier="official",
                    execution_mode="builtin",
                    status=status,
                    revision=int(ch.get("revision") or 1),
                    capabilities=list(ch.get("capabilities") or []),
                    can_start=can_start,
                    start_blocker_reason=(
                        None
                        if has_config
                        else "请先由超级管理员配置组织应用凭据后再启用。"
                    ),
                    requires_host_runner=False,
                    runner_available=False,
                )
            )
    except Exception:
        log.warning("Failed to list manageable notification channels", exc_info=True)

    return items


@router.post(
    "/instances/{extension_point}/{instance_id}/start",
    response_model=PluginInstanceStartResponse,
)
async def start_manageable_plugin_instance(
    extension_point: ExtensionPoint,
    instance_id: str,
    body: PluginInstanceStartRequest,
    request: Request,
    response: Response,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(
        require_roles(UserRole.PROJECT_ADMIN, UserRole.SUPER_ADMIN)
    ),
) -> PluginInstanceStartResponse:
    """Start an already-deployed and vetted plugin instance (project_admin or super_admin)."""
    if extension_point == "trainer":
        from app.schemas.trainer_plugin import TrainerPluginRecord
        from app.services.trainer_plugins import ensure_trainer_can_enable

        store = TrainerPluginsPostgresData(db)
        existing = await store.get_plugin(instance_id)
        candidate = None
        if (
            existing is not None
            and getattr(existing, "status", None) == "enabled"
            and hasattr(store, "get_plugin_candidate")
        ):
            cand = await store.get_plugin_candidate(instance_id)
            if isinstance(cand, TrainerPluginRecord):
                candidate = cand
        await ensure_trainer_can_enable(
            db,
            existing,
            actor=actor,
            candidate=candidate,
            store=store,
        )
        assert existing is not None
        try:
            record = await store.transition_plugin(
                {
                    "plugin_id": instance_id,
                    "expected_revision": body.expected_revision,
                    "target_status": "enabled",
                }
            )
        except TrainerPluginStoreError as exc:
            raise HTTPException(
                status_code=exc.status_code, detail=exc.reason
            ) from None

        await AuditService.log(
            db,
            actor=actor,
            action=AuditAction.PLUGIN_INSTANCE_STARTED,
            target_type="trainer_plugin",
            target_id=record.plugin_id,
            request=request,
            status_code=200,
            detail={
                "extension_point": "trainer",
                "instance_id": record.plugin_id,
                "actor_role": actor.role,
                "from_status": existing.status,
                "to_status": record.status,
                "revision": record.revision,
            },
        )
        await db.commit()
        return PluginInstanceStartResponse(
            extension_point="trainer",
            instance_id=record.plugin_id,
            status="enabled",
            revision=record.revision,
            message="训练器插件已启动。",
        )

    if extension_point == "inference":
        try:
            inst_uuid = UUID(instance_id)
        except ValueError:
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "invalid_instance_id",
                    "message": "推理实例 ID 格式无效。",
                },
            ) from None
        topology = InferenceTopologyData(db)
        existing_inst = await topology.get_plugin_installation(inst_uuid)
        if existing_inst is None:
            raise HTTPException(
                status_code=404,
                detail={"error_code": "plugin_installation_not_found"},
            )
        inst = existing_inst.installation
        if inst.status == "retired":
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "plugin_instance_retired",
                    "message": "已退役的推理插件不可启动。",
                },
            )
        if inst.status == "active":
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "plugin_instance_already_active",
                    "message": "推理插件已处于运行状态。",
                },
            )
        if inst.execution_mode == "direct":
            if inst.status != "disabled":
                raise HTTPException(
                    status_code=422,
                    detail={
                        "error_code": "inference_plugin_not_vetted",
                        "message": "该直连推理插件尚未完成首次探活核验，请由超级管理员处理。",
                    },
                )
            activated = await activate_direct_inference_installation(
                db=db,
                actor=actor,
                request=request,
                installation_id=inst_uuid,
                expected_revision=body.expected_revision,
                existing=existing_inst,
            )
            return PluginInstanceStartResponse(
                extension_point="inference",
                instance_id=str(inst_uuid),
                status="active",
                revision=activated.installation.revision,
                message="直连推理插件已重新探活并启动。",
            )

        if inst.status != "disabled":
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "inference_container_not_vetted",
                    "message": "该推理容器尚未完成首次部署与核验，请由超级管理员处理。",
                },
            )
        if inst.revision != body.expected_revision:
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "plugin_installation_conflict",
                    "message": "推理实例版本已变更，请刷新后重试。",
                },
            )
        asset_approved = await _is_inference_asset_approved(
            topology,
            inst_uuid,
            inst.manifest.asset_manifest_sha256,
        )
        if not asset_approved:
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "inference_assets_not_approved",
                    "message": "该推理容器的模型权重资产尚未通过超级管理员审批，无法启动。",
                },
            )
        queued = await _enqueue_inference_container_start(
            db=db,
            actor=actor,
            request=request,
            installation=inst,
        )
        response.status_code = 202
        return queued

    if extension_point == "format_adapter":
        store = FormatAdapterStorePostgresData(db)
        try:
            builtin_adapter = format_registry.get(instance_id)
        except ValueError:
            builtin_adapter = None
        is_builtin_target = (
            builtin_adapter is not None
            or instance_id in BUILTIN_FORMAT_IDS
            or instance_id in BUILTIN_FORMAT_GROUPS
        )
        if is_builtin_target and actor.role != UserRole.SUPER_ADMIN:
            raise HTTPException(
                status_code=403,
                detail={
                    "error_code": "builtin_format_super_admin_only",
                    "message": "内置格式仅限超级管理员在系统设置中启用或停用。",
                },
            )
        if builtin_adapter is not None:
            record = await get_builtin_record(store, builtin_adapter.descriptor)
            current_status = record.status
            if current_status == "active":
                raise HTTPException(
                    status_code=409,
                    detail={
                        "error_code": "plugin_instance_already_active",
                        "message": "内置格式已处于启用状态。",
                    },
                )
            try:
                state = await transition_builtin_family(
                    store, builtin_adapter.descriptor, body.expected_revision, "active"
                )
            except FormatAdapterStoreError as exc:
                raise HTTPException(
                    status_code=exc.status_code, detail=exc.reason
                ) from None

            await AuditService.log(
                db,
                actor=actor,
                action=AuditAction.PLUGIN_INSTANCE_STARTED,
                target_type="format_adapter_plugin",
                target_id=instance_id,
                request=request,
                status_code=200,
                detail={
                    "extension_point": "format_adapter",
                    "instance_id": instance_id,
                    "source_tier": "builtin",
                    "actor_role": actor.role,
                    "from_status": current_status,
                    "to_status": state.status,
                    "revision": state.revision,
                },
            )
            await db.commit()
            return PluginInstanceStartResponse(
                extension_point="format_adapter",
                instance_id=instance_id,
                status="active",
                revision=state.revision,
                message="内置格式已重新启用。",
            )

        existing_fmt = await store.get_plugin(instance_id)
        if existing_fmt is None:
            raise HTTPException(
                status_code=404, detail="format adapter plugin not found"
            )
        if existing_fmt.status == "retired":
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "plugin_instance_retired",
                    "message": "已退役的格式适配器不可启动。",
                },
            )
        if existing_fmt.status == "active":
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "plugin_instance_already_active",
                    "message": "格式适配器已处于运行状态。",
                },
            )
        try:
            record = await store.transition_plugin(
                {
                    "format_id": instance_id,
                    "expected_revision": body.expected_revision,
                    "target_status": "active",
                }
            )
        except FormatAdapterStoreError as exc:
            raise HTTPException(
                status_code=exc.status_code, detail=exc.reason
            ) from None

        await AuditService.log(
            db,
            actor=actor,
            action=AuditAction.PLUGIN_INSTANCE_STARTED,
            target_type="format_adapter_plugin",
            target_id=record.format_id,
            request=request,
            status_code=200,
            detail={
                "extension_point": "format_adapter",
                "instance_id": record.format_id,
                "actor_role": actor.role,
                "from_status": existing_fmt.status,
                "to_status": record.status,
                "revision": record.revision,
            },
        )
        await db.commit()
        return PluginInstanceStartResponse(
            extension_point="format_adapter",
            instance_id=record.format_id,
            status="active",
            revision=record.revision,
            message="格式适配器已启动。",
        )

    try:
        validated_channel_id = validate_channel_id(instance_id)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    ch_store = NotificationChannelStorePostgresData(db)
    existing_ch = await ch_store.get_channel(validated_channel_id)
    if existing_ch is None:
        raise HTTPException(status_code=404, detail="Notification channel not found")
    from_status = str(existing_ch.get("status") or "")
    if from_status == "retired":
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_instance_retired",
                "message": "已退役的通知渠道不可启动。",
            },
        )
    if existing_ch.get("mode") == "builtin_personal":
        raise HTTPException(
            status_code=403,
            detail={
                "error_code": "builtin_personal_channel_super_admin_only",
                "message": "内置个人免部署通知渠道仅限超级管理员在插件市场开启或停用。",
            },
        )
    if existing_ch.get("mode") == "builtin_org" and not existing_ch.get("has_config"):
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "notification_channel_config_required",
                "message": "请先由超级管理员配置组织应用凭据后再启用该通知渠道。",
            },
        )
    if from_status == "active":
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_instance_already_active",
                "message": "通知渠道已处于运行状态。",
            },
        )
    reply = await ch_store.transition_channel(
        {
            "channel_id": validated_channel_id,
            "action": "activate",
            "expected_revision": body.expected_revision,
        }
    )
    _map_notification_transition_error(reply)
    channel = reply["channel"]
    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.PLUGIN_INSTANCE_STARTED,
        target_type="notification_channel",
        target_id=str(channel["id"]),
        request=request,
        status_code=200,
        detail={
            "extension_point": "notification_channel",
            "instance_id": validated_channel_id,
            "actor_role": actor.role,
            "from_status": from_status,
            "to_status": channel["status"],
            "revision": channel["revision"],
        },
    )
    await db.commit()
    return PluginInstanceStartResponse(
        extension_point="notification_channel",
        instance_id=validated_channel_id,
        status="active",
        revision=int(channel["revision"]),
        message="通知渠道已启动。",
    )


@router.get(
    "/icons/{sha256}.{ext}",
    response_class=Response,
    responses={
        200: {
            "description": "Published sanitized plugin icon bytes (PNG, WebP, or sanitized SVG).",
            "content": {
                "image/png": {"schema": {"type": "string", "format": "binary"}},
                "image/webp": {"schema": {"type": "string", "format": "binary"}},
                "image/svg+xml": {"schema": {"type": "string", "format": "binary"}},
            },
        },
        304: {"description": "If-None-Match matched immutable icon digest."},
        404: {"description": "Icon not found."},
    },
)
async def get_plugin_icon(
    sha256: str,
    ext: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Serve immutable sanitized plugin icons by content SHA-256."""
    stored = await PluginIconStore.get(db, sha256, ext)
    if stored is None:
        raise HTTPException(status_code=404, detail="Plugin icon not found")
    etag = f'"{stored.sha256}"'
    headers = {
        "Cache-Control": PLUGIN_ICON_CACHE_CONTROL,
        "X-Content-Type-Options": PLUGIN_ICON_NOSNIFF,
        "Content-Security-Policy": PLUGIN_ICON_CSP,
        "ETag": etag,
    }
    if request.headers.get("if-none-match") in {etag, f"W/{etag}"}:
        return Response(status_code=304, headers=headers)
    return Response(
        content=stored.content,
        media_type=stored.media_type,
        headers=headers,
    )


@router.post(
    "/inspect-url",
    response_model=PluginUrlInspectResponse,
)
@limiter.limit("20/minute")
async def inspect_third_party_plugin_url(
    request: Request,
    payload: PluginUrlInspectRequest,
    db: AsyncSession = Depends(get_db),
    _user: IdentityActorFacts = Depends(get_current_user),
) -> PluginUrlInspectResponse:
    """Offline-safe preflight inspection of a third-party plugin repository or manifest URL."""
    _ = request
    result = await inspect_plugin_url(
        payload.source_url,
        allow_internal=_user.role == UserRole.SUPER_ADMIN,
        security_profile=get_inference_security_profile(),
        trusted_internal_networks=get_trusted_internal_networks(),
        db=db if hasattr(db, "execute") else None,
    )
    if result.icon_url is not None and hasattr(db, "commit"):
        await db.commit()
    return result


@router.post(
    "/workbench-bundle",
    response_class=Response,
    responses={
        200: {
            "content": {
                "application/octet-stream": {
                    "schema": {"type": "string", "format": "binary"}
                }
            }
        }
    },
)
@limiter.limit("20/minute")
async def fetch_workbench_plugin_bundle(
    request: Request,
    payload: WorkbenchBundleUrlRequest,
    actor: IdentityActorFacts = Depends(_require_plugin_installer),
) -> Response:
    """Download a checked workbench bundle for multipart preflight, without installing it."""
    try:
        bundle = await download_workbench_bundle(
            payload.source_url,
            expected_manifest_sha256=payload.expected_manifest_sha256,
            allow_internal=actor.role == UserRole.SUPER_ADMIN,
            security_profile=get_inference_security_profile(),
            trusted_internal_networks=get_trusted_internal_networks(),
        )
    except WorkbenchDownloadError as exc:
        raise HTTPException(status_code=exc.status, detail=str(exc)) from exc
    return Response(
        content=bundle,
        media_type="application/octet-stream",
        headers={
            "Content-Disposition": "attachment",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get(
    "/catalog",
    response_model=RemotePluginCatalogResponse,
)
async def get_official_plugin_catalog(
    db: AsyncSession = Depends(get_db),
    _user: IdentityActorFacts = Depends(get_current_user),
) -> RemotePluginCatalogResponse:
    """Return cached official remote plugin catalog snapshot."""
    return await PluginCatalogCacheStore(
        plugin_catalog_cache_directory()
    ).read_with_icon_migration(db)


@router.get(
    "/custom-catalog",
    response_model=list[CustomPluginCatalogEntryOut],
)
async def list_custom_plugin_catalog(
    db: AsyncSession = Depends(get_db),
    _user: IdentityActorFacts = Depends(get_current_user),
) -> list[CustomPluginCatalogEntryOut]:
    """Return platform-shared third-party custom plugin catalog entries."""
    return await CustomPluginCatalogStorePostgresData(db).list_entries()


@router.post(
    "/catalog/sync",
    response_model=RemotePluginCatalogSyncResponse,
)
@limiter.limit("10/minute")
async def sync_official_plugin_catalog_endpoint(
    request: Request,
    payload: PluginCatalogSyncRequest | None = None,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(
        require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)
    ),
) -> RemotePluginCatalogSyncResponse:
    """Synchronize official remote plugin catalog and persist atomic local snapshot."""
    try:
        import inspect

        sync_kwargs: dict[str, Any] = {
            "ref": payload.ref if payload is not None else None,
        }
        if hasattr(db, "execute"):
            sig = inspect.signature(sync_official_plugin_catalog)
            if "db" in sig.parameters or any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
            ):
                sync_kwargs["db"] = db
        result = await sync_official_plugin_catalog(**sync_kwargs)
    except PluginCatalogSyncError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"error_code": exc.error_code, "message": exc.message},
        ) from None

    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.PLUGIN_CATALOG_SYNCED,
        target_type="plugin_catalog",
        target_id=result.source_repo,
        request=request,
        status_code=200,
        detail={
            "source_repo": result.source_repo,
            "ref": result.ref,
            "commit_sha": result.commit_sha,
            "item_count": len(result.items),
            "warning_count": len(result.warnings),
            "added_ids": result.added_ids,
            "updated_ids": result.updated_ids,
            "removed_ids": result.removed_ids,
            "unchanged_count": result.unchanged_count,
            "actor_role": actor.role,
        },
    )
    await db.commit()
    return result


class ManageablePluginProjectItem(BaseModel):
    id: UUID
    name: str
    data_type: str
    compatible: bool = True
    incompatible_reason: str | None = None
    already_enabled: bool = False
    explicitly_disabled: bool = False


class ManageablePluginProjectsResponse(BaseModel):
    edition: Literal["team", "personal"] = "team"
    items: list[ManageablePluginProjectItem] = Field(default_factory=list)


@router.get(
    "/manageable-projects",
    response_model=ManageablePluginProjectsResponse,
)
async def list_manageable_plugin_projects(
    registry_id: UUID | None = None,
    pool_id: UUID | None = None,
    plugin_id: str | None = None,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(
        require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)
    ),
) -> ManageablePluginProjectsResponse:
    from app.services.inference_project_availability import (
        active_removal_installation_ids,
        current_edition,
        is_registry_available_for_project,
        service_compatible_with_project,
    )
    from app.services.inference_topology_data import InferenceTopologyData
    from app.services.workspace_project_query import execute_project_query

    visible_projects = await execute_project_query(
        db,
        operation="list_projects",
        actor=actor,
        filters={},
    )
    projects = []
    for proj in visible_projects:
        owner_val = (
            proj.get("owner_id")
            if isinstance(proj, Mapping)
            else getattr(proj, "owner_id", None)
        )
        if actor.role == UserRole.SUPER_ADMIN or str(owner_val) == str(actor.id):
            projects.append(proj)

    topology = InferenceTopologyData(db)
    target_registry = None
    target_pool = None
    target_member = None
    target_pool_id = pool_id
    if registry_id is not None:
        target_registry = await topology.registry_facts(registry_id)
        if target_registry is not None:
            target_pool = await topology.pool_for_registry(registry_id)
            if target_pool_id is None and target_pool is not None:
                target_pool_id = target_pool.id
    elif target_pool_id is not None:
        target_pool = await topology.pool_reference(target_pool_id)
        members = await topology.pool_members(target_pool_id)
        if members:
            target_member = members[0]
            target_registry = await topology.registry_facts(members[0].registry_id)
    elif plugin_id:
        installations = await topology.list_plugin_installations()
        active_match = next(
            (
                inst
                for inst in installations
                if inst.installation.manifest.plugin_id == plugin_id
                and inst.installation.status == "active"
            ),
            None,
        )
        if active_match is not None:
            target_registry = await topology.registry_facts(active_match.registry_id)
            target_pool = await topology.pool_for_registry(active_match.registry_id)
            target_pool_id = target_pool.id if target_pool is not None else None

    if (
        target_registry is not None
        and target_pool is not None
        and target_member is None
    ):
        members = await topology.pool_members(target_pool.id)
        target_member = next(
            (m for m in members if m.registry_id == target_registry.id),
            None,
        )
    removing_ids = (
        await active_removal_installation_ids(topology)
        if target_registry is not None
        else set()
    )

    edition = current_edition()
    items: list[ManageablePluginProjectItem] = []
    for proj in projects:
        proj_id = UUID(str(proj["id"])) if isinstance(proj, Mapping) else proj.id
        proj_name = str(proj["name"]) if isinstance(proj, Mapping) else str(proj.name)
        raw_dt = (
            proj.get("data_type")
            if isinstance(proj, Mapping)
            else getattr(proj, "data_type", None)
        )
        data_type = str(raw_dt or "image")
        compatible, reason = service_compatible_with_project(
            data_type,
            health_meta=target_registry.health_meta if target_registry else None,
            extra_params=target_registry.extra_params if target_registry else None,
        )
        already_enabled = False
        explicitly_disabled = False
        if target_registry is not None:
            assoc = await topology.project_assoc_for_registry(
                proj_id, target_registry.id
            )
            explicitly_disabled = assoc is not None and assoc.enabled is False
            already_enabled = is_registry_available_for_project(
                edition=edition,
                association_enabled=assoc.enabled if assoc is not None else None,
                pool_enabled=target_pool.enabled if target_pool is not None else True,
                traffic_state=(
                    target_member.traffic_state if target_member is not None else None
                ),
                project_data_type=data_type,
                health_meta=target_registry.health_meta,
                extra_params=target_registry.extra_params,
                error_message=target_registry.error_message,
                has_active_removal=target_registry.id in removing_ids,
            )
        items.append(
            ManageablePluginProjectItem(
                id=proj_id,
                name=proj_name,
                data_type=data_type,
                compatible=compatible,
                incompatible_reason=reason,
                already_enabled=already_enabled,
                explicitly_disabled=explicitly_disabled,
            )
        )
    return ManageablePluginProjectsResponse(edition=edition, items=items)
