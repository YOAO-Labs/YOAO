"""Bind a registered consumer to one runner, one opening job and one live SSH session."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import UTC, datetime
import hashlib
import secrets
import time
from typing import Any, Literal
import uuid

from fastapi import HTTPException, Response
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    StrictStr,
    model_validator,
)

from app.services.identity_contracts import IdentityActorFacts
from app.services.inference_data_channel import InferenceDataChannelStore
from app.services.plugin_deploy_operations import (
    DeployerConflict,
    DeployerTargetChanged,
    DeployerUnavailable,
    DeployerValidationError,
    PluginDeployJobStore,
)
from app.services.ssh_ephemeral_credentials import (
    EphemeralSshCredential,
    ssh_ephemeral_vault,
)
from app.services.training_node_registry import (
    TrainingNodeRegistry,
    channel_slots_sha256,
)
from app.services.training_remote_channel import (
    TrainingRemoteChannelStore,
    get_training_channel_store,
)

ChannelStore = InferenceDataChannelStore | TrainingRemoteChannelStore


class ChannelAuthorization(BaseModel):
    model_config = ConfigDict(extra="forbid")

    remote_bind_port: StrictInt = Field(ge=1024, le=65535)
    ttl_seconds: StrictInt = Field(default=3600, ge=60, le=86400)
    deployment: StrictStr | None = Field(default=None, min_length=1, max_length=64)
    auth_method: Literal["password", "private_key"]
    ssh_password: StrictStr | None = Field(
        default=None, min_length=1, max_length=512, repr=False
    )
    ssh_private_key: StrictStr | None = Field(
        default=None, min_length=1, max_length=16384, repr=False
    )
    ssh_passphrase: StrictStr | None = Field(default=None, max_length=512, repr=False)

    @model_validator(mode="after")
    def validate_auth(self):
        if self.auth_method == "password":
            if not self.ssh_password or self.ssh_private_key or self.ssh_passphrase:
                raise ValueError("密码认证只能提交临时 SSH 密码")
        elif not (self.ssh_private_key or "").strip() or self.ssh_password:
            raise ValueError("密钥认证需要临时 SSH 私钥，不能提交密码")
        return self


class RunnerChannelState(BaseModel):
    model_config = ConfigDict(extra="forbid")

    job_id: uuid.UUID
    deployment: StrictStr
    runner_id: StrictStr
    registry_id: uuid.UUID | None = None
    node_id: StrictStr | None = None
    channel_epoch: StrictInt = Field(ge=1)
    state: Literal["connected", "disconnected"]
    forwarder_pid: StrictInt | None = Field(default=None, ge=1)
    consumer_probe_ok: StrictBool = False
    consumer_probe_namespace: Literal["host", "container"] | None = None
    consumer_access_host: Literal["127.0.0.1"] | None = None
    control_path_verified: StrictBool = False
    reason: StrictStr | None = Field(default=None, max_length=255)


def open_channel(
    queue: PluginDeployJobStore,
    store: ChannelStore,
    key: str,
    body: ChannelAuthorization,
    actor: IdentityActorFacts,
    *,
    installation_id: str | None = None,
) -> dict[str, Any]:
    deployment = body.deployment
    if isinstance(store, InferenceDataChannelStore):
        target = (
            queue.ssh_target_for_installation(installation_id)
            if installation_id
            else None
        )
        if not target or (deployment and deployment != target["deployment"]):
            raise HTTPException(
                409, "未找到此实例的在线 SSH 部署节点，请刷新节点心跳。"
            )
        deployment = target["deployment"]
        action = "open_inference_data_channel"
        ssh = {
            k: target[k]
            for k in (
                "ssh_host",
                "ssh_port",
                "ssh_username",
                "expected_host_key_fingerprint",
            )
        }
        binding = {
            "installation_id": installation_id,
            "execution_mode": target["runtime_mode"],
        }
        payload = {"registry_id": key, **binding}
    else:
        registry = TrainingNodeRegistry()
        node = registry.get_node(key)
        target = node and node.get("ssh_target")
        if not target or node["revoked"] or node["install_mode"] != "ssh":
            raise HTTPException(409, "训练节点尚未通过 SSH 安装或已撤权。")
        slots = registry.channel_slots(key)
        if not slots:
            raise HTTPException(409, "没有已安装且有效的训练或预览槽位。")
        action = "open_training_data_channel"
        ssh = dict(
            ssh_host=node["host"],
            ssh_port=target["port"],
            ssh_username=target["username"],
            expected_host_key_fingerprint=target["host_key_fingerprint"],
        )
        binding = {"slots_sha256": channel_slots_sha256(slots)}
        payload = {"node_id": key, "training_slots": slots}
    nodes = [
        n
        for n in queue.status()["nodes"]
        if n["online"]
        and n["supports_data_channels"]
        and not n["requires_inspection"]
        and (not deployment or deployment == n["deployment"])
    ]
    if len(nodes) != 1:
        raise HTTPException(409, "请选择一个在线且支持受限 SSH 通道的部署节点。")
    runner = nodes[0]
    deployment = runner["deployment"]
    credential_id = ssh_ephemeral_vault.put(
        EphemeralSshCredential(
            body.auth_method,
            body.ssh_password,
            body.ssh_private_key,
            body.ssh_passphrase,
        ),
        deployment=deployment,
        action=action,
    )
    job = doc = None
    published = False
    try:
        job = queue.reserve(
            action=action,
            payload=dict(
                payload,
                **ssh,
                auth_method=body.auth_method,
                remote_bind_port=body.remote_bind_port,
                ttl_seconds=body.ttl_seconds,
                ephemeral_credential_id=credential_id,
            ),
            requested_by_id=str(actor.id),
            requested_by_role=actor.role,
            expected_deployment=deployment,
            expected_runner_id=runner["runner_id"],
        )
        doc = store.authorize_channel(
            key,
            **ssh,
            **binding,
            remote_bind_port=body.remote_bind_port,
            ttl_seconds=body.ttl_seconds,
            owner_runner_id=runner["runner_id"],
            owner_deployment=deployment,
            job_id=job["id"],
        )
        queue.publish(job["id"], channel=doc)
        published = True
        return doc
    except (DeployerConflict, DeployerUnavailable, DeployerTargetChanged):
        raise HTTPException(409, "部署节点忙碌或已变化，请刷新后重新授权。") from None
    except DeployerValidationError as exc:
        raise HTTPException(422, str(exc)) from None
    finally:
        if not published:
            ssh_ephemeral_vault.revoke(credential_id)
            if doc:
                store.update_forwarder_state(
                    key,
                    channel_epoch=doc["channel_epoch"],
                    owner_runner_id=runner["runner_id"],
                    state="disconnected",
                    reason="submission_failed",
                )
            if job:
                queue.abort_reservation(job["id"])


def close_channel(
    queue: PluginDeployJobStore,
    store: ChannelStore,
    key: str,
    actor: IdentityActorFacts,
    reason: str = "operator_disconnected",
) -> dict[str, Any]:
    previous = store.get_channel(key)
    doc = store.disconnect_channel(key, reason=reason)
    if (
        not previous
        or not previous.get("job_id")
        or previous["state"] not in {"authorized", "connecting", "connected"}
    ):
        return doc
    _probes.pop(previous["job_id"], None)
    training = isinstance(store, TrainingRemoteChannelStore)
    try:
        job = queue.reserve(
            action="close_training_data_channel"
            if training
            else "close_inference_data_channel",
            payload={
                "node_id" if training else "registry_id": key,
                "channel_epoch": previous["channel_epoch"],
            },
            requested_by_id=str(actor.id),
            requested_by_role=actor.role,
            expected_deployment=previous["owner_deployment"],
            expected_runner_id=previous["owner_runner_id"],
        )
    except (DeployerConflict, DeployerUnavailable, DeployerTargetChanged):
        return doc
    try:
        queue.publish(job["id"])
    except OSError:
        queue.abort_reservation(job["id"])
        raise
    return doc


@dataclass(slots=True)
class _Probe:
    token: str = field(
        default_factory=lambda: "probe_" + secrets.token_urlsafe(32), repr=False
    )
    content: bytes = field(default_factory=lambda: secrets.token_bytes(64), repr=False)
    expires: float = field(default_factory=lambda: time.monotonic() + 120)
    slot_id: str | None = None
    read: bool = False
    control: bool = False


_probes: dict[str, _Probe] = {}


def _current(
    store: ChannelStore,
    key: str,
    job_id: str,
    epoch: int,
    deployment: str,
    runner_id: str,
) -> dict[str, Any]:
    doc = store.get_channel(key)
    if (
        not doc
        or doc.get("job_id") != job_id
        or doc["channel_epoch"] != epoch
        or doc.get("owner_runner_id") != runner_id
        or doc.get("owner_deployment") != deployment
        or doc["state"] not in {"authorized", "connecting", "connected"}
        or datetime.fromisoformat(doc["expires_at"]) <= datetime.now(UTC)
    ):
        raise HTTPException(409, "数据通道授权已失效，请关闭此会话。")
    return doc


def consume_opening(
    queue: PluginDeployJobStore,
    credential_id: str,
    *,
    action: str,
    deployment: str,
    runner_id: str | None,
    job_id: uuid.UUID | None,
) -> dict[str, Any]:
    if not job_id or not runner_id:
        raise HTTPException(422, "开通作业需要 Runner 与作业标识。")
    try:
        job = queue.read(f"{job_id}.json")
    except FileNotFoundError:
        raise HTTPException(404, "通道作业不存在") from None
    payload = job["payload"]
    if (
        job["action"] != action
        or job["status"] != "running"
        or not job["submitted"]
        or job["deployment"] != deployment
        or job["runner_id"] != runner_id
        or payload["ephemeral_credential_id"] != credential_id
    ):
        raise HTTPException(409, "没有此 Runner 已领取的匹配作业。")
    if "node_id" in payload:
        store, key = get_training_channel_store(), payload["node_id"]
    else:
        store, key = InferenceDataChannelStore(), payload["registry_id"]
    _current(store, key, str(job_id), payload["channel_epoch"], deployment, runner_id)
    cred = ssh_ephemeral_vault.consume(
        credential_id, deployment=deployment, action=action
    )
    if cred is None:
        raise HTTPException(404, "临时 SSH 凭据已失效，请重新授权。")
    now = time.monotonic()
    for old in [k for k, probe in _probes.items() if probe.expires <= now]:
        del _probes[old]
    challenge = _probes[str(job_id)] = _Probe()
    return dict(
        auth_method=cred.auth_method,
        password=cred.password,
        private_key=cred.private_key,
        passphrase=cred.passphrase,
        probe_token=challenge.token,
        probe_sha256=hashlib.sha256(challenge.content).hexdigest(),
    )


def probe_response(
    store: ChannelStore,
    key: str | None,
    token: str,
    *,
    slot_id: str | None = None,
    control: bool = False,
) -> Response:
    training = isinstance(store, TrainingRemoteChannelStore)
    doc = store.get_channel(key) if key and (not training or slot_id) else None
    probe = _probes.get(doc.get("job_id")) if doc else None
    if (
        not probe
        or doc["state"] not in {"authorized", "connecting"}
        or datetime.fromisoformat(doc["expires_at"]) <= datetime.now(UTC)
        or time.monotonic() >= probe.expires
        or not secrets.compare_digest(probe.token.encode(), token.encode())
        or (probe.slot_id and slot_id != probe.slot_id)
        or (probe.control if control else probe.read)
    ):
        raise HTTPException(403, "通道探测授权无效")
    probe.slot_id = slot_id
    if control:
        probe.control = True
    else:
        probe.read = True
    return Response(
        content=probe.content,
        media_type="application/octet-stream",
        headers={"Cache-Control": "no-store"},
    )


def report_channel(
    queue: PluginDeployJobStore, report: RunnerChannelState
) -> dict[str, Any]:
    if bool(report.node_id) == bool(report.registry_id):
        raise HTTPException(422, "请指定唯一的通道目标。")
    job_id = str(report.job_id)
    key = report.node_id or str(report.registry_id)
    store = (
        get_training_channel_store() if report.node_id else InferenceDataChannelStore()
    )
    doc = _current(
        store, key, job_id, report.channel_epoch, report.deployment, report.runner_id
    )
    if report.state == "connected":
        heartbeat = queue.heartbeat(report.deployment)
        if (
            not heartbeat
            or heartbeat["runner_id"] != report.runner_id
            or not heartbeat["supports_data_channels"]
        ):
            raise HTTPException(409, "部署节点已离线或已更换。")
        if report.node_id:
            slots = TrainingNodeRegistry().channel_slots(key)
            if not slots or channel_slots_sha256(slots) != doc.get("slots_sha256"):
                raise HTTPException(409, "训练槽位已更换，请重新授权。")
        if doc["state"] != "connected":
            probe = _probes.get(job_id)
            if (
                not probe
                or probe.expires <= time.monotonic()
                or not probe.read
                or (report.node_id and not probe.control)
            ):
                raise HTTPException(409, "本次通道尚未完成消费端探测。")
    evidence = (
        dict(control_path_verified=report.control_path_verified)
        if report.node_id
        else dict(
            consumer_probe_namespace=report.consumer_probe_namespace,
            consumer_access_host=report.consumer_access_host,
        )
    )
    updated = store.update_forwarder_state(
        key,
        channel_epoch=report.channel_epoch,
        owner_runner_id=report.runner_id,
        state=report.state,
        forwarder_pid=report.forwarder_pid,
        consumer_probe_ok=report.consumer_probe_ok,
        reason=report.reason,
        **evidence,
    )
    if not updated:
        raise HTTPException(409, "通道已失效或探测结果不完整。")
    _probes.pop(job_id, None)
    return {
        "ok": True,
        "state": updated["state"],
        "channel_epoch": updated["channel_epoch"],
    }
