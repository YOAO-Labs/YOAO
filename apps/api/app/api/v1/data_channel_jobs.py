"""Bind a registered consumer to one runner, one automatic ephemeral-port tunnel job, and one live SSH session."""

from __future__ import annotations

from collections.abc import Mapping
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
from app.services.training_node_registry import (
    TrainingNodeRegistry,
    channel_slots_sha256,
)
from app.services.training_remote_channel import (
    TrainingRemoteChannelStore,
    get_training_channel_store,
)

ChannelStore = InferenceDataChannelStore | TrainingRemoteChannelStore
DEFAULT_AUTO_CHANNEL_TTL_SECONDS = 14400


class RunnerChannelState(BaseModel):
    model_config = ConfigDict(extra="forbid")

    job_id: uuid.UUID
    deployment: StrictStr
    runner_id: StrictStr
    registry_id: uuid.UUID | None = None
    node_id: StrictStr | None = None
    channel_epoch: StrictInt = Field(ge=1)
    state: Literal["connected", "disconnected"]
    remote_bind_port: StrictInt | None = Field(default=None, ge=1024, le=65535)
    forwarder_pid: StrictInt | None = Field(default=None, ge=1)
    consumer_probe_ok: StrictBool = False
    consumer_probe_namespace: Literal["host", "container"] | None = None
    consumer_access_host: Literal["127.0.0.1"] | None = None
    control_path_verified: StrictBool = False
    direct_presigned_verified: StrictBool = False
    direct_presigned_origin: StrictStr | None = Field(default=None, max_length=255)
    reason: StrictStr | None = Field(default=None, max_length=255)


def open_auto_channel(
    queue: PluginDeployJobStore,
    store: ChannelStore,
    key: str,
    actor: IdentityActorFacts,
    *,
    remote_node: Mapping[str, Any],
    installation_id: str | None = None,
    deployment: str | None = None,
    ttl_seconds: int = DEFAULT_AUTO_CHANNEL_TTL_SECONDS,
) -> dict[str, Any]:
    if str(remote_node.get("status") or "") != "paired":
        raise HTTPException(
            409,
            "远端节点未处于已配对状态，请先完成配对或重新确认主机指纹。",
        )
    remote_node_id = str(remote_node["id"])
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
            "remote_node_id": remote_node_id,
            "ssh_host": str(remote_node["ssh_host"]),
            "ssh_port": int(remote_node["ssh_port"]),
            "ssh_username": str(remote_node["ssh_username"]),
            "expected_host_key_fingerprint": str(remote_node["host_key_fingerprint"]),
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
        ssh = {
            "remote_node_id": remote_node_id,
            "ssh_host": str(remote_node["ssh_host"]),
            "ssh_port": int(remote_node["ssh_port"]),
            "ssh_username": str(remote_node["ssh_username"]),
            "expected_host_key_fingerprint": str(remote_node["host_key_fingerprint"]),
        }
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
        raise HTTPException(409, "未找到唯一在线且支持受限反向通道的部署节点。")
    runner = nodes[0]
    deployment = runner["deployment"]
    job = doc = None
    published = False
    try:
        job = queue.reserve(
            action=action,
            payload=dict(
                payload,
                **ssh,
                remote_bind_port=0,
                ttl_seconds=ttl_seconds,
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
            remote_bind_port=0,
            ttl_seconds=ttl_seconds,
            owner_runner_id=runner["runner_id"],
            owner_deployment=deployment,
            job_id=job["id"],
        )
        queue.publish(job["id"], channel=doc)
        published = True
        return doc
    except (DeployerConflict, DeployerUnavailable, DeployerTargetChanged):
        raise HTTPException(409, "部署节点忙碌或已变化，请稍后重试。") from None
    except DeployerValidationError as exc:
        raise HTTPException(422, str(exc)) from None
    finally:
        if not published:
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


def issue_channel_probe_for_job(
    queue: PluginDeployJobStore,
    *,
    job_id: uuid.UUID,
    action: str,
    deployment: str,
    runner_id: str,
) -> dict[str, str]:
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
    ):
        raise HTTPException(409, "没有此 Runner 已领取的匹配通道作业。")
    if "node_id" in payload:
        store: ChannelStore = get_training_channel_store()
        key = payload["node_id"]
    else:
        store = InferenceDataChannelStore()
        key = payload["registry_id"]
    _current(store, key, str(job_id), payload["channel_epoch"], deployment, runner_id)
    now = time.monotonic()
    for old in [k for k, probe in _probes.items() if probe.expires <= now]:
        del _probes[old]
    challenge = _probes[str(job_id)] = _Probe()
    return {
        "probe_token": challenge.token,
        "probe_sha256": hashlib.sha256(challenge.content).hexdigest(),
    }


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
    store: ChannelStore = (
        get_training_channel_store() if report.node_id else InferenceDataChannelStore()
    )
    if (
        not report.node_id
        and report.direct_presigned_verified
        and isinstance(store, InferenceDataChannelStore)
    ):
        store.record_direct_presigned_probe(
            key,
            verified=True,
            verified_origin=report.direct_presigned_origin,
            namespace=report.consumer_probe_namespace,
            detail="消费端直连预签名读取探测通过，无需建立反向通道。",
        )
        store.disconnect_channel(key, reason="direct_presigned_verified")
        _probes.pop(job_id, None)
        return {
            "ok": True,
            "state": "disconnected",
            "direct_presigned_verified": True,
            "channel_epoch": report.channel_epoch,
        }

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
                raise HTTPException(409, "训练槽位已更换，请重新同步。")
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
        remote_bind_port=report.remote_bind_port,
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
        "remote_bind_port": updated.get("remote_bind_port"),
    }
