"""FastAPI router for one-time paired remote compute nodes (SSH keypair + instant unpair)."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, Literal
import uuid

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StrictInt, StrictStr, model_validator
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1 import data_channel_jobs as channels
from app.db.enums import UserRole
from app.deps import get_db, require_roles
from app.services.identity_contracts import IdentityActorFacts
from app.services.inference_data_channel import InferenceDataChannelStore
from app.services.plugin_deploy_operations import (
    PluginDeployJobStore,
    plugin_deploy_operations_directory,
)
from app.services.remote_compute_nodes import (
    RemoteNodeError,
    build_pairing_cleanup_command,
    build_pairing_install_command,
    build_restricted_authorized_keys_line,
    confirm_manual_pair_remote_node,
    get_remote_compute_node,
    list_remote_compute_nodes,
    pair_remote_compute_node,
    probe_remote_host_fingerprint_checked,
    revoke_remote_compute_node_row,
    unpair_remote_compute_node,
)
from app.services.training_node_registry import TrainingNodeRegistry
from app.services.training_remote_channel import get_training_channel_store

router = APIRouter(
    prefix="/admin/remote-nodes",
    tags=["admin-remote-nodes"],
)


class RemoteNodeFingerprintProbeIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    ssh_host: StrictStr = Field(min_length=1, max_length=255)
    ssh_port: StrictInt = Field(default=22, ge=1, le=65535)


class RemoteNodeFingerprintProbeOut(BaseModel):
    host: str
    port: int
    key_type: str
    fingerprint: str


class RemoteComputeNodeOut(BaseModel):
    id: str
    name: str
    ssh_host: str
    ssh_port: int
    ssh_username: str
    host_key_fingerprint: str
    host_key_type: str
    last_observed_fingerprint: str | None = None
    ssh_public_key: str
    ssh_key_fingerprint: str
    ssh_key_comment: str
    key_generation: int
    status: Literal[
        "pending_pair",
        "paired",
        "fingerprint_mismatch",
        "revoked_local",
        "cleanup_pending",
        "unpaired",
    ]
    remote_cleanup_status: Literal["none", "pending", "verified", "failed"]
    remote_cleanup_error: str | None = None
    remote_cleanup_verified_at: str | None = None
    paired_at: str | None = None
    revoked_at: str | None = None
    last_verified_at: str | None = None
    created_by_user_id: str | None = None
    created_at: str
    updated_at: str
    has_private_key: bool
    pairing_command: str | None = None


class RemoteComputeNodeListOut(BaseModel):
    items: list[RemoteComputeNodeOut]


class PairRemoteComputeNodeIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: StrictStr = Field(default="", max_length=120)
    ssh_host: StrictStr = Field(min_length=1, max_length=255)
    ssh_port: StrictInt = Field(default=22, ge=1, le=65535)
    ssh_username: StrictStr = Field(min_length=1, max_length=64)
    expected_host_key_fingerprint: StrictStr = Field(min_length=16, max_length=128)
    host_key_type: StrictStr = Field(default="", max_length=64)
    bootstrap_auth_method: Literal["password", "private_key", "manual_command"] = (
        "password"
    )
    bootstrap_password: StrictStr | None = Field(
        default=None, min_length=1, max_length=512, repr=False
    )
    bootstrap_private_key: StrictStr | None = Field(
        default=None, min_length=1, max_length=16384, repr=False
    )
    bootstrap_passphrase: StrictStr | None = Field(
        default=None, max_length=512, repr=False
    )

    @model_validator(mode="after")
    def validate_bootstrap(self):
        if self.bootstrap_auth_method == "password":
            if (
                not self.bootstrap_password
                or self.bootstrap_private_key
                or self.bootstrap_passphrase
            ):
                raise ValueError("一次性密码引导仅允许填写引导密码")
        elif self.bootstrap_auth_method == "private_key":
            if (
                not (self.bootstrap_private_key or "").strip()
                or self.bootstrap_password
            ):
                raise ValueError("一次性私钥引导仅允许填写引导私钥")
        else:
            if (
                self.bootstrap_password
                or self.bootstrap_private_key
                or self.bootstrap_passphrase
            ):
                raise ValueError("命令行配对模式无需提交密码或私钥")
        return self


class PairRemoteComputeNodeOut(BaseModel):
    node: RemoteComputeNodeOut
    pairing_command: str | None = None


class UnpairRemoteComputeNodeOut(BaseModel):
    node: RemoteComputeNodeOut
    cleanup_command: str
    disconnected_inference_channels: list[str]
    disconnected_training_nodes: list[str]


def _raise_remote_error(exc: RemoteNodeError) -> None:
    raise HTTPException(
        status_code=exc.status_code,
        detail={"error_code": exc.code, "message": exc.message},
    ) from None


def _node_matches_endpoint(
    ssh_host: str, ssh_port: int, ssh_username: str, doc: Mapping[str, Any]
) -> bool:
    return (
        str(doc.get("ssh_host") or "").strip().lower() == ssh_host.strip().lower()
        and int(doc.get("ssh_port") or 22) == int(ssh_port)
        and str(doc.get("ssh_username") or "").strip() == ssh_username.strip()
    )


@router.post("/fingerprint", response_model=RemoteNodeFingerprintProbeOut)
async def probe_remote_node_fingerprint(
    body: RemoteNodeFingerprintProbeIn,
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> RemoteNodeFingerprintProbeOut:
    try:
        probed = await probe_remote_host_fingerprint_checked(
            body.ssh_host, int(body.ssh_port)
        )
    except RemoteNodeError as exc:
        _raise_remote_error(exc)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail={
                "error_code": "ssh_fingerprint_probe_failed",
                "message": f"无法探测远端主机指纹：{str(exc)[:200]}",
            },
        ) from None
    return RemoteNodeFingerprintProbeOut(**probed)


@router.get("", response_model=RemoteComputeNodeListOut)
async def list_paired_remote_nodes(
    include_unpaired: bool = False,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> RemoteComputeNodeListOut:
    rows = await list_remote_compute_nodes(db, include_unpaired=include_unpaired)
    return RemoteComputeNodeListOut(items=[RemoteComputeNodeOut(**row) for row in rows])


@router.get("/{node_id}", response_model=RemoteComputeNodeOut)
async def get_paired_remote_node(
    node_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> RemoteComputeNodeOut:
    row = await get_remote_compute_node(db, node_id)
    if row is None:
        raise HTTPException(status_code=404, detail="远端配对节点不存在")
    pairing_command: str | None = None
    if (
        row.get("status") == "pending_pair"
        and row.get("has_private_key")
        and isinstance(row.get("ssh_public_key"), str)
        and row["ssh_public_key"].strip()
        and isinstance(row.get("ssh_key_comment"), str)
        and row["ssh_key_comment"].strip()
    ):
        restricted_line = build_restricted_authorized_keys_line(
            row["ssh_public_key"], row["ssh_key_comment"]
        )
        pairing_command = build_pairing_install_command(
            restricted_line, row["ssh_key_comment"]
        )
    return RemoteComputeNodeOut(**row, pairing_command=pairing_command)


@router.post("/pair", response_model=PairRemoteComputeNodeOut)
async def pair_remote_node(
    body: PairRemoteComputeNodeIn,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PairRemoteComputeNodeOut:
    try:
        node, cmd = await pair_remote_compute_node(
            db,
            name=body.name,
            ssh_host=body.ssh_host,
            ssh_port=int(body.ssh_port),
            ssh_username=body.ssh_username,
            expected_host_key_fingerprint=body.expected_host_key_fingerprint,
            host_key_type=body.host_key_type,
            bootstrap_auth_method=body.bootstrap_auth_method,
            bootstrap_password=body.bootstrap_password,
            bootstrap_private_key=body.bootstrap_private_key,
            bootstrap_passphrase=body.bootstrap_passphrase,
            created_by_user_id=actor.id,
        )
    except RemoteNodeError as exc:
        _raise_remote_error(exc)
    return PairRemoteComputeNodeOut(
        node=RemoteComputeNodeOut(**node), pairing_command=cmd
    )


@router.post("/{node_id}/re-pair", response_model=PairRemoteComputeNodeOut)
async def repair_remote_node(
    node_id: uuid.UUID,
    body: PairRemoteComputeNodeIn,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PairRemoteComputeNodeOut:
    existing = await get_remote_compute_node(db, node_id)
    if existing is None:
        raise HTTPException(status_code=404, detail="远端配对节点不存在")
    try:
        node, cmd = await pair_remote_compute_node(
            db,
            name=body.name or str(existing["name"]),
            ssh_host=body.ssh_host,
            ssh_port=int(body.ssh_port),
            ssh_username=body.ssh_username,
            expected_host_key_fingerprint=body.expected_host_key_fingerprint,
            host_key_type=body.host_key_type,
            bootstrap_auth_method=body.bootstrap_auth_method,
            bootstrap_password=body.bootstrap_password,
            bootstrap_private_key=body.bootstrap_private_key,
            bootstrap_passphrase=body.bootstrap_passphrase,
            existing_node_id=node_id,
            created_by_user_id=actor.id,
        )
    except RemoteNodeError as exc:
        _raise_remote_error(exc)
    return PairRemoteComputeNodeOut(
        node=RemoteComputeNodeOut(**node), pairing_command=cmd
    )


@router.post("/{node_id}/confirm-pair", response_model=RemoteComputeNodeOut)
async def confirm_remote_node_pair(
    node_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> RemoteComputeNodeOut:
    try:
        node = await confirm_manual_pair_remote_node(db, node_id)
    except RemoteNodeError as exc:
        _raise_remote_error(exc)
    return RemoteComputeNodeOut(**node)


@router.post("/{node_id}/unpair", response_model=UnpairRemoteComputeNodeOut)
async def unpair_remote_node(
    node_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> UnpairRemoteComputeNodeOut:
    disconnected_inference: list[str] = []
    disconnected_training: list[str] = []

    def _revoke_local_consumers(secret_row: Mapping[str, Any]) -> None:
        queue = PluginDeployJobStore(plugin_deploy_operations_directory())
        inf_store = InferenceDataChannelStore()
        for ch in inf_store.list_channels().values():
            if str(ch.get("remote_node_id") or "") == str(
                node_id
            ) or _node_matches_endpoint(
                str(secret_row["ssh_host"]),
                int(secret_row["ssh_port"]),
                str(secret_row["ssh_username"]),
                ch,
            ):
                reg_id = str(ch.get("registry_id") or "")
                if reg_id:
                    channels.close_channel(
                        queue,
                        inf_store,
                        reg_id,
                        actor,
                        reason="remote_node_unpaired",
                    )
                    disconnected_inference.append(reg_id)

        tr_store = get_training_channel_store()
        tr_reg = TrainingNodeRegistry()
        for tr_node in tr_reg.list_nodes():
            ssh_t = tr_node.get("ssh_target") or {}
            matches = str(tr_node.get("remote_node_id") or "") == str(node_id) or (
                isinstance(ssh_t, Mapping)
                and str(tr_node.get("host") or "").strip().lower()
                == str(secret_row["ssh_host"]).strip().lower()
                and int(ssh_t.get("port") or 22) == int(secret_row["ssh_port"])
                and str(ssh_t.get("username") or "").strip()
                == str(secret_row["ssh_username"]).strip()
            )
            if matches:
                tr_id = str(tr_node["node_id"])
                channels.close_channel(
                    queue,
                    tr_store,
                    tr_id,
                    actor,
                    reason="remote_node_unpaired",
                )
                tr_reg.revoke_node(tr_id)
                disconnected_training.append(tr_id)

    try:
        node, cleanup_cmd = await unpair_remote_compute_node(
            db,
            node_id,
            revoke_local_consumers_callback=_revoke_local_consumers,
        )
    except RemoteNodeError as exc:
        _raise_remote_error(exc)

    return UnpairRemoteComputeNodeOut(
        node=RemoteComputeNodeOut(**node),
        cleanup_command=cleanup_cmd,
        disconnected_inference_channels=disconnected_inference,
        disconnected_training_nodes=disconnected_training,
    )


@router.post("/{node_id}/mark-cleaned", response_model=RemoteComputeNodeOut)
async def mark_remote_node_cleaned(
    node_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> RemoteComputeNodeOut:
    existing = await get_remote_compute_node(db, node_id)
    if existing is None:
        raise HTTPException(status_code=404, detail="远端配对节点不存在")
    if existing["status"] not in {"revoked_local", "cleanup_pending", "unpaired"}:
        raise HTTPException(
            status_code=409,
            detail="请先解除配对后再确认远端清理状态",
        )
    updated = await revoke_remote_compute_node_row(
        db,
        node_id,
        status="unpaired",
        cleanup_status="verified",
        cleanup_error=None,
    )
    if updated is None:
        raise HTTPException(status_code=404, detail="远端配对节点不存在")
    return RemoteComputeNodeOut(**updated)


@router.get("/{node_id}/cleanup-command")
async def get_remote_node_cleanup_command(
    node_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> dict[str, Any]:
    existing = await get_remote_compute_node(db, node_id)
    if existing is None:
        raise HTTPException(status_code=404, detail="远端配对节点不存在")
    return {
        "node_id": str(node_id),
        "key_comment": existing["ssh_key_comment"],
        "cleanup_command": build_pairing_cleanup_command(
            str(existing["ssh_key_comment"])
        ),
    }
