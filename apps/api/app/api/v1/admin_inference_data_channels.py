"""FastAPI router for remote inference data-channel status, split reachability, grants, and restricted reads."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
from typing import Any, Literal
import uuid

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field, StrictInt, StrictStr
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1 import data_channel_jobs as channels
from app.db.enums import UserRole
from app.deps import get_db, require_plugin_deployer_auth, require_roles
from app.services.identity_contracts import IdentityActorFacts
from app.services.inference_data_channel import (
    BatchChannelRoute,
    BatchInputGrantRequest,
    ChannelConnectionState,
    DataChannelAccessError,
    InferenceDataChannelStore,
    TransportMode,
    backend_has_ssh_target,
    batch_channel_route,
    channel_installation_id,
    evaluate_backend_reachability,
    issue_batch_input_grant,
    probe_platform_to_model,
    probe_tcp_host_port,
    read_granted_object_stream,
    resolve_effective_storage_host,
)
from app.services.inference_topology_data import InferenceTopologyData
from app.services.plugin_control_access import require_channel_capability
from app.services.plugin_deploy_operations import (
    PluginDeployJobStore,
    plugin_deploy_operations_directory,
)
from yoao_inference.input_locators import endpoint_is_colocated

router = APIRouter(
    prefix="/admin/inference-data-channels",
    tags=["admin-inference-data-channels"],
)


def get_data_channel_store() -> InferenceDataChannelStore:
    return InferenceDataChannelStore()


def get_deploy_job_store() -> PluginDeployJobStore:
    return PluginDeployJobStore(plugin_deploy_operations_directory())


class ReachabilitySplitOut(BaseModel):
    platform_to_model_ok: bool
    platform_to_model_detail: str
    model_to_input_ok: bool
    model_to_input_mode: TransportMode
    model_to_input_detail: str
    target_storage_host: str | None = None
    actionable_guidance: str | None = None


class InferenceDataChannelStatusOut(BaseModel):
    registry_id: str
    name: str
    endpoint_url: str
    is_remote: bool
    has_ssh_target: bool
    installation_id: str | None = None
    connection_state: ChannelConnectionState
    channel_state: (
        Literal[
            "authorized",
            "connecting",
            "connected",
            "disconnected",
            "expired",
            "revoked",
        ]
        | None
    ) = None
    channel_epoch: int
    remote_bind_port: int | None = None
    target_storage_host: str | None = None
    authorized_at: str | None = None
    grant_expires_at: str | None = None
    disconnected_at: str | None = None
    disconnect_reason: str | None = None
    active_input_grants: int = 0
    reachability: ReachabilitySplitOut


class InferenceDataChannelListOut(BaseModel):
    items: list[InferenceDataChannelStatusOut]


class AuthorizeDataChannelIn(channels.ChannelAuthorization):
    remote_bind_port: StrictInt = Field(default=18940, ge=1024, le=65535)


class ConfigureStorageHostIn(BaseModel):
    target_storage_host: StrictStr | None = Field(default=None, max_length=255)


def _is_retired_plugin_registry(backend: Any) -> bool:
    extra = getattr(backend, "extra_params", None)
    if not isinstance(extra, Mapping):
        return False
    plugin = extra.get("plugin")
    return isinstance(plugin, Mapping) and plugin.get("status") == "retired"


def _build_status_item(
    backend,
    *,
    store: InferenceDataChannelStore,
    deploy_store: PluginDeployJobStore,
    live_probe: tuple[bool, str] | None = None,
    return_probe_ok: bool | None = None,
) -> InferenceDataChannelStatusOut:
    extra = backend.extra_params if isinstance(backend.extra_params, Mapping) else None
    inst_id = channel_installation_id(extra)
    has_ssh = backend_has_ssh_target(extra, deploy_store=deploy_store)
    channel_doc = store.get_channel(backend.id)
    last_probe = (channel_doc or {}).get("last_probe") or {}
    if live_probe is not None:
        p2m_ok, p2m_detail = live_probe
    elif isinstance(last_probe, Mapping) and "platform_to_model_ok" in last_probe:
        p2m_ok = bool(last_probe["platform_to_model_ok"])
        p2m_detail = str(last_probe.get("platform_to_model_detail") or "")
    else:
        p2m_ok = backend.state in {"connected", "predicting"}
        p2m_detail = (
            f"最近登记状态：{backend.state}"
            if backend.state
            else "尚未执行实时连通性探测"
        )

    conn_state, report = evaluate_backend_reachability(
        endpoint_url=backend.url,
        platform_to_model_ok=p2m_ok,
        platform_to_model_detail=p2m_detail,
        channel_doc=channel_doc,
        extra_params=extra,
        has_ssh_target=has_ssh,
        remote_return_probe_ok=return_probe_ok,
    )
    active_grants = len(store.active_grants_for_registry(backend.id))
    return InferenceDataChannelStatusOut(
        registry_id=str(backend.id),
        name=backend.name,
        endpoint_url=backend.url,
        is_remote=not endpoint_is_colocated(backend.url),
        has_ssh_target=has_ssh,
        installation_id=inst_id or (channel_doc or {}).get("installation_id"),
        connection_state=conn_state,
        channel_state=(
            channel_doc["state"]
            if channel_doc and channel_doc.get("authorized_at")
            else None
        ),
        channel_epoch=int((channel_doc or {}).get("channel_epoch") or 1),
        remote_bind_port=(channel_doc or {}).get("remote_bind_port"),
        target_storage_host=report.target_storage_host
        or (channel_doc or {}).get("target_storage_host"),
        authorized_at=(channel_doc or {}).get("authorized_at"),
        grant_expires_at=(channel_doc or {}).get("expires_at"),
        disconnected_at=(channel_doc or {}).get("disconnected_at"),
        disconnect_reason=(channel_doc or {}).get("disconnect_reason"),
        active_input_grants=active_grants,
        reachability=ReachabilitySplitOut(**report.to_dict()),
    )


@router.get("", response_model=InferenceDataChannelListOut)
async def list_inference_data_channels(
    remote_only: bool = False,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    store: InferenceDataChannelStore = Depends(get_data_channel_store),
    deploy_store: PluginDeployJobStore = Depends(get_deploy_job_store),
) -> InferenceDataChannelListOut:
    """List inference instances with their split reachability, channel state, and grant expiry."""
    catalog = await InferenceTopologyData(db).registry_catalog()
    items = [
        _build_status_item(row, store=store, deploy_store=deploy_store)
        for row in catalog
        if not _is_retired_plugin_registry(row)
        and (not remote_only or not endpoint_is_colocated(row.url))
    ]
    return InferenceDataChannelListOut(items=items)


@router.get("/{registry_id}", response_model=InferenceDataChannelStatusOut)
async def get_inference_data_channel(
    registry_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    _actor: IdentityActorFacts = Depends(require_plugin_deployer_auth),
    store: InferenceDataChannelStore = Depends(get_data_channel_store),
    deploy_store: PluginDeployJobStore = Depends(get_deploy_job_store),
) -> InferenceDataChannelStatusOut:
    backend = await InferenceTopologyData(db).registry_facts(registry_id)
    if backend is None or _is_retired_plugin_registry(backend):
        raise HTTPException(status_code=404, detail="推理服务实例不存在")
    return _build_status_item(backend, store=store, deploy_store=deploy_store)


@router.post("/{registry_id}/probe", response_model=InferenceDataChannelStatusOut)
async def probe_inference_data_channel(
    registry_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    _actor: IdentityActorFacts = Depends(require_plugin_deployer_auth),
    store: InferenceDataChannelStore = Depends(get_data_channel_store),
    deploy_store: PluginDeployJobStore = Depends(get_deploy_job_store),
) -> InferenceDataChannelStatusOut:
    """Separately probe platform -> model and model -> input reachability."""
    backend = await InferenceTopologyData(db).registry_facts(registry_id)
    if backend is None or _is_retired_plugin_registry(backend):
        raise HTTPException(status_code=404, detail="推理服务实例不存在")
    p2m_ok, p2m_detail = await probe_platform_to_model(backend.url)
    channel_doc = store.get_channel(registry_id)
    extra = backend.extra_params if isinstance(backend.extra_params, Mapping) else None
    has_ssh = backend_has_ssh_target(extra, deploy_store=deploy_store)
    return_ok: bool | None = None
    storage_candidate = resolve_effective_storage_host(channel_doc, extra)
    if storage_candidate:
        return_ok, _detail = await asyncio.to_thread(
            probe_tcp_host_port, storage_candidate
        )
    _state, report = evaluate_backend_reachability(
        endpoint_url=backend.url,
        platform_to_model_ok=p2m_ok,
        platform_to_model_detail=p2m_detail,
        channel_doc=channel_doc,
        extra_params=extra,
        has_ssh_target=has_ssh,
        remote_return_probe_ok=return_ok,
    )
    store.record_probe(registry_id, report)
    return _build_status_item(
        backend,
        store=store,
        deploy_store=deploy_store,
        live_probe=(p2m_ok, p2m_detail),
        return_probe_ok=return_ok,
    )


@router.put("/{registry_id}/storage-host", response_model=InferenceDataChannelStatusOut)
async def configure_inference_storage_host(
    registry_id: uuid.UUID,
    data: ConfigureStorageHostIn,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    store: InferenceDataChannelStore = Depends(get_data_channel_store),
    deploy_store: PluginDeployJobStore = Depends(get_deploy_job_store),
) -> InferenceDataChannelStatusOut:
    """Configure or clear the target-reachable object storage host:port for direct short-lived signing."""
    backend = await InferenceTopologyData(db).registry_facts(registry_id)
    if backend is None or _is_retired_plugin_registry(backend):
        raise HTTPException(status_code=404, detail="推理服务实例不存在")
    try:
        store.configure_direct_storage_host(
            registry_id, target_storage_host=data.target_storage_host
        )
    except DataChannelAccessError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"error_code": exc.code, "message": exc.message},
        ) from None
    return _build_status_item(backend, store=store, deploy_store=deploy_store)


@router.post("/{registry_id}/authorize", response_model=InferenceDataChannelStatusOut)
async def authorize_inference_data_channel(
    registry_id: uuid.UUID,
    data: AuthorizeDataChannelIn,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    store: InferenceDataChannelStore = Depends(get_data_channel_store),
    deploy_store: PluginDeployJobStore = Depends(get_deploy_job_store),
) -> InferenceDataChannelStatusOut:
    """Authorize an isolated time-bounded restricted data forward for a remote inference backend."""
    backend = await InferenceTopologyData(db).registry_facts(registry_id)
    if backend is None or _is_retired_plugin_registry(backend):
        raise HTTPException(status_code=404, detail="推理服务实例不存在")
    extra = backend.extra_params if isinstance(backend.extra_params, Mapping) else None
    inst_id = channel_installation_id(extra)
    try:
        channels.open_channel(
            deploy_store, store, str(registry_id), data, actor, installation_id=inst_id
        )
    except DataChannelAccessError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"error_code": exc.code, "message": exc.message},
        ) from None
    return _build_status_item(backend, store=store, deploy_store=deploy_store)


@router.post("/{registry_id}/disconnect", response_model=InferenceDataChannelStatusOut)
async def disconnect_inference_data_channel(
    registry_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    _actor: IdentityActorFacts = Depends(require_plugin_deployer_auth),
    store: InferenceDataChannelStore = Depends(get_data_channel_store),
    deploy_store: PluginDeployJobStore = Depends(get_deploy_job_store),
) -> InferenceDataChannelStatusOut:
    """Immediately disconnect the data channel and revoke all outstanding input grants."""
    backend = await InferenceTopologyData(db).registry_facts(registry_id)
    if backend is None:
        raise HTTPException(status_code=404, detail="推理服务实例不存在")
    channels.close_channel(deploy_store, store, str(registry_id), _actor)
    return _build_status_item(backend, store=store, deploy_store=deploy_store)


@router.post(
    "/{registry_id}/batch-route",
    dependencies=[Depends(require_channel_capability)],
    include_in_schema=False,
)
async def get_batch_input_route(
    registry_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    store: InferenceDataChannelStore = Depends(get_data_channel_store),
) -> BatchChannelRoute:
    backend = await InferenceTopologyData(db).registry_facts(registry_id)
    if backend is None or _is_retired_plugin_registry(backend):
        raise HTTPException(status_code=404, detail="推理服务实例不存在")
    try:
        return batch_channel_route(backend, store.get_channel(registry_id))
    except DataChannelAccessError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.code) from None


@router.post(
    "/{registry_id}/batch-grant",
    dependencies=[Depends(require_channel_capability)],
    include_in_schema=False,
)
async def grant_batch_input(
    registry_id: uuid.UUID,
    data: BatchInputGrantRequest,
    db: AsyncSession = Depends(get_db),
    store: InferenceDataChannelStore = Depends(get_data_channel_store),
) -> dict[str, str]:
    backend = await InferenceTopologyData(db).registry_facts(registry_id)
    if backend is None or _is_retired_plugin_registry(backend):
        raise HTTPException(status_code=404, detail="推理服务实例不存在")
    try:
        return {"url": await issue_batch_input_grant(db, backend, store, data)}
    except DataChannelAccessError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.code) from None


@router.get("/inputs/{grant_token}")
async def read_granted_inference_input(
    grant_token: str,
    request: Request,
    x_yoao_channel_registry: str | None = Header(default=None),
    _actor: IdentityActorFacts = Depends(require_plugin_deployer_auth),
    store: InferenceDataChannelStore = Depends(get_data_channel_store),
) -> Response:
    """Restricted internal endpoint consumed ONLY by the SSH data forwarder.

    Requires ``plugin_deployer`` / super-admin authentication AND a live, unrevoked,
    unexpired per-input grant token whose object version and SHA-256 match the stored bytes.
    """
    if grant_token.startswith("probe_"):
        try:
            registry_id = str(uuid.UUID(x_yoao_channel_registry or ""))
        except ValueError:
            raise HTTPException(403, "缺少有效的通道目标") from None
        return channels.probe_response(store, registry_id, grant_token)
    try:
        grant = store.authorize_token_read(
            grant_token, expected_registry_id=x_yoao_channel_registry
        )
        byte_len, content_type, chunks = read_granted_object_stream(grant)
        payload = b"".join(chunks)
        store.record_grant_bytes_served(grant_token, byte_len)
    except DataChannelAccessError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"error_code": exc.code, "message": exc.message},
        ) from None
    return Response(
        content=payload,
        media_type=content_type,
        headers={
            "Content-Length": str(byte_len),
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )
