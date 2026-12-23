"""Lease and probe rules shared by the inference and training SSH channel stores."""

from __future__ import annotations

from collections.abc import Mapping
from datetime import UTC, datetime, timedelta
from typing import Any, Literal
from urllib.parse import urlsplit

from yoao_inference.input_locators import classify_host

ChannelKind = Literal["inference", "training"]
ForwarderState = Literal[
    "connecting", "connected", "disconnected", "expired", "revoked"
]
ChannelState = Literal["authorized", ForwarderState]
MAX_HEARTBEAT_AGE = timedelta(seconds=40)


def parse_iso(raw: Any) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        parsed = datetime.fromisoformat(raw.strip())
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=UTC)


def direct_storage_host(value: str | None) -> str | None:
    raw = (value or "").strip()
    if not raw or any(c.isspace() for c in raw):
        return None
    try:
        parts = urlsplit(raw if "://" in raw else f"http://{raw}")
        if (
            parts.scheme not in {"http", "https"}
            or parts.username is not None
            or parts.netloc.endswith(":")
            or parts.port == 0
            or parts.path not in {"", "/"}
            or parts.query
            or parts.fragment
            or classify_host(parts.hostname) != "addressable"
        ):
            return None
    except ValueError:
        return None
    return parts.netloc


def ssh_selected(channel: Mapping[str, Any] | None) -> bool:
    """An SSH authorization supersedes LAN settings until an explicit switch back."""
    return bool(
        channel
        and channel.get("preferred_transport") != "direct_url"
        and (
            channel.get("state") not in {None, "disconnected"}
            or "remote_bind_port" in channel
            or "authorized_at" in channel
            or channel.get("disconnect_requested_at")
        )
    )


def channel_status(
    channel: Mapping[str, Any], *, kind: ChannelKind, now: datetime
) -> tuple[ChannelState, str]:
    state = channel.get("state")
    if state == "revoked":
        return "revoked", "受限 SSH 通道已撤销。"
    if state == "disconnected":
        return "disconnected", channel.get(
            "disconnect_reason"
        ) or "受限 SSH 通道已断开。"
    expires_at = parse_iso(channel.get("expires_at"))
    if state == "expired" or expires_at is None or expires_at <= now:
        return "expired", "受限 SSH 通道授权已过期。"
    if channel.get("disconnect_requested_at") or channel.get("disconnected_at"):
        return "disconnected", "受限 SSH 通道已断开。"
    epoch = channel.get("channel_epoch")
    runner = channel.get("owner_runner_id")
    port = channel.get("remote_bind_port")
    port_valid = type(port) is int and (
        1024 <= port <= 65535 or (state == "authorized" and port == 0)
    )
    if (
        not isinstance(runner, str)
        or not runner.strip()
        or type(epoch) is not int
        or epoch < 1
        or channel.get("remote_bind_host") != "127.0.0.1"
        or not port_valid
    ):
        return "disconnected", "受限 SSH 通道缺少有效的 Runner、代次或转发端口。"
    if state == "authorized":
        return "authorized", "受限 SSH 通道已授权，等待 Runner 建立连接。"
    heartbeat = parse_iso(channel.get("last_heartbeat_at"))
    if heartbeat is None or not timedelta(0) <= now - heartbeat <= MAX_HEARTBEAT_AGE:
        return "disconnected", "受限 SSH 通道心跳失效，请重新授权。"
    if state == "connecting":
        return "connecting", "受限 SSH 通道正在建立，等待消费端探测。"
    pid = channel.get("forwarder_pid")
    if state != "connected" or type(pid) is not int or pid <= 1:
        return "disconnected", "受限 SSH 通道没有活跃的转发进程。"
    if channel.get("consumer_probe_ok") is not True:
        return "disconnected", "消费端尚未通过授权字节读取探测。"
    if kind == "training":
        if channel.get("control_path_verified") is not True:
            return "disconnected", "训练槽位尚未通过控制回程认证。"
    else:
        namespace = (
            "container" if channel.get("execution_mode") == "container" else "host"
        )
        if (
            channel.get("consumer_probe_namespace") != namespace
            or channel.get("consumer_access_host") != "127.0.0.1"
        ):
            return "disconnected", "推理通道未在实际消费端的网络命名空间验证受限地址。"
    return "connected", "ok"


def current_channel(
    record: dict[str, Any] | None, *, kind: ChannelKind, now: datetime
) -> dict[str, Any] | None:
    """Project the live state onto a freshly deserialized record, without writing on read."""
    if record is not None:
        state, detail = channel_status(record, kind=kind, now=now)
        if state != record.get("state"):
            record.update(
                state=state,
                disconnect_reason=detail,
                forwarder_pid=None,
                consumer_probe_ok=False,
            )
            if kind == "training":
                record["control_path_verified"] = False
    return record


def apply_forwarder_report(
    current: dict[str, Any] | None,
    *,
    kind: ChannelKind,
    now: datetime,
    channel_epoch: int,
    owner_runner_id: str | None,
    state: ForwarderState,
    forwarder_pid: int | None,
    reason: str | None,
    consumer_probe_ok: bool | None,
    control_path_verified: bool | None = None,
    consumer_access_host: str | None = None,
    consumer_probe_namespace: str | None = None,
    consumer_probe_detail: str | None = None,
    remote_bind_port: int | None = None,
) -> dict[str, Any] | None:
    """Apply a report to the current lease under the store lock. Only authorization starts a new lease."""
    if (
        current is None
        or current["state"] not in {"authorized", "connecting", "connected"}
        or type(channel_epoch) is not int
        or current["channel_epoch"] != channel_epoch
        or not owner_runner_id
        or current["owner_runner_id"] != owner_runner_id
        or (current["state"] == "connected" and state == "connecting")
    ):
        return None
    was_connected = current["state"] == "connected"
    timestamp = now.isoformat()
    current.update(state=state, updated_at=timestamp)
    if state in {"connecting", "connected"}:
        if (
            remote_bind_port is not None
            and type(remote_bind_port) is int
            and 1024 <= remote_bind_port <= 65535
        ):
            current["remote_bind_port"] = remote_bind_port
        current.update(
            forwarder_pid=forwarder_pid,
            last_heartbeat_at=timestamp,
            consumer_probe_ok=state == "connected" and consumer_probe_ok is True,
        )
        if kind == "training":
            current["control_path_verified"] = (
                state == "connected" and control_path_verified is True
            )
        else:
            current["consumer_probe_namespace"] = consumer_probe_namespace
            current["consumer_probe_detail"] = consumer_probe_detail
            if consumer_access_host is not None:
                current["consumer_access_host"] = consumer_access_host
        effective, detail = channel_status(current, kind=kind, now=now)
        if effective == state:
            return current
        if not was_connected:
            return None
        state, reason = effective, detail
    current.update(
        state=state,
        forwarder_pid=None,
        consumer_probe_ok=False,
        disconnected_at=timestamp,
        disconnect_reason=reason or "forwarder_closed",
    )
    if kind == "training":
        current["control_path_verified"] = False
    return current
