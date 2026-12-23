"""Reachability state, input grants, and target-scoped input preparation for remote inference.

Separately tracks:
1. ``platform -> model`` reachability (platform HTTP probe to the inference endpoint).
2. ``model -> input`` reachability (target-reachable storage host vs restricted SSH data forward).

Input grants bind ``(project_id, job_id, object_version, sha256, expires_at)`` plus exact
internal bucket/key and target registry. Grants can be individually revoked or cut off immediately
by disconnecting the target's data channel. Nothing outside the granted object bytes can be read.
"""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
import fcntl
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import socket
import tempfile
from typing import Any, Literal
from urllib.parse import parse_qs, unquote, urlsplit
import uuid

import httpx
from pydantic import BaseModel, Field, StrictInt, StrictStr, model_validator
from yoao_inference.input_locators import (
    CHANNEL_PATH_PREFIX,
    LocatorRejected,
    check_remote_locator,
    classify_host,
    endpoint_is_colocated,
    map_locators,
)
from yoao_inference_contract.execution import (
    DispatchBoundary,
    ExecutionFailure,
    FrozenModelOperation,
    ModelExecutionDispatch,
    ModelExecutionError,
    ModelExecutionPort,
    ModelOperationResult,
    thaw_json,
)

from app.config import settings
from app.services import plugin_control_access, storage_presigning
from app.services.data_channel_state import (
    ForwarderState,
    apply_forwarder_report,
    channel_status,
    current_channel,
    direct_storage_host,
    parse_iso as _parse_iso,
    ssh_selected,
)
from app.services.plugin_deploy_operations import plugin_deploy_operations_directory

ChannelConnectionState = Literal[
    "colocated",
    "bidirectional",
    "channel_authorized",
    "channel_connecting",
    "channel_ready",
    "channel_connected",
    "channel_disconnected",
    "channel_expired",
    "channel_revoked",
    "return_unreachable",
]
TransportMode = Literal["colocated", "direct_url", "ssh_data_channel", "blocked"]
_BLOCKED_CHANNEL_STATES: dict[str, ChannelConnectionState] = {
    "authorized": "channel_authorized",
    "connecting": "channel_connecting",
    "disconnected": "channel_disconnected",
    "revoked": "channel_revoked",
    "expired": "channel_expired",
}

DEFAULT_GRANT_TTL_SECONDS = 300
MAX_GRANT_TTL_SECONDS = 600
DEFAULT_CHANNEL_TTL_SECONDS = 3600
MAX_CHANNEL_TTL_SECONDS = 86400
STREAM_CHUNK_BYTES = 64 * 1024


def _utc_now() -> datetime:
    return datetime.now(UTC)


def _iso(dt: datetime | None) -> str | None:
    return None if dt is None else dt.astimezone(UTC).isoformat()


def _sha256_hex(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def data_channels_directory(base_dir: str | Path | None = None) -> Path:
    root = (
        Path(base_dir)
        if base_dir is not None
        else Path(plugin_deploy_operations_directory())
    )
    return root / "inference-data-channels"


@dataclass(frozen=True, slots=True)
class ReachabilitySplitReport:
    platform_to_model_ok: bool
    platform_to_model_detail: str
    model_to_input_ok: bool
    model_to_input_mode: TransportMode
    model_to_input_detail: str
    target_storage_host: str | None = None
    actionable_guidance: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "platform_to_model_ok": self.platform_to_model_ok,
            "platform_to_model_detail": self.platform_to_model_detail,
            "model_to_input_ok": self.model_to_input_ok,
            "model_to_input_mode": self.model_to_input_mode,
            "model_to_input_detail": self.model_to_input_detail,
            "target_storage_host": self.target_storage_host,
            "actionable_guidance": self.actionable_guidance,
        }


@dataclass(frozen=True, slots=True)
class InputGrant:
    grant_id: str
    token_sha256: str
    registry_id: str
    channel_epoch: int
    owner_runner_id: str
    project_id: str
    job_id: str
    task_id: str
    bucket: str
    object_key: str
    object_version: str
    content_sha256: str
    byte_size: int | None
    expires_at: datetime
    created_at: datetime
    revoked_at: datetime | None = None
    bytes_served: int = 0
    read_count: int = 0

    def to_record(self) -> dict[str, Any]:
        return {
            "grant_id": self.grant_id,
            "token_sha256": self.token_sha256,
            "registry_id": self.registry_id,
            "channel_epoch": self.channel_epoch,
            "owner_runner_id": self.owner_runner_id,
            "project_id": self.project_id,
            "job_id": self.job_id,
            "task_id": self.task_id,
            "bucket": self.bucket,
            "object_key": self.object_key,
            "object_version": self.object_version,
            "content_sha256": self.content_sha256,
            "byte_size": self.byte_size,
            "expires_at": _iso(self.expires_at),
            "created_at": _iso(self.created_at),
            "revoked_at": _iso(self.revoked_at),
            "bytes_served": self.bytes_served,
            "read_count": self.read_count,
        }

    @classmethod
    def from_record(cls, raw: Mapping[str, Any]) -> InputGrant:
        expires_at = _parse_iso(raw.get("expires_at"))
        created_at = _parse_iso(raw.get("created_at"))
        if expires_at is None or created_at is None:
            raise ValueError("Invalid input grant timestamps")
        if type(raw.get("channel_epoch")) is not int:
            raise ValueError("Invalid input grant generation")
        return cls(
            grant_id=str(raw["grant_id"]),
            token_sha256=str(raw["token_sha256"]),
            registry_id=str(raw["registry_id"]),
            channel_epoch=raw["channel_epoch"],
            owner_runner_id=raw["owner_runner_id"],
            project_id=str(raw["project_id"]),
            job_id=str(raw["job_id"]),
            task_id=str(raw.get("task_id") or ""),
            bucket=str(raw["bucket"]),
            object_key=str(raw["object_key"]),
            object_version=str(raw["object_version"]),
            content_sha256=str(raw["content_sha256"]),
            byte_size=(
                int(raw["byte_size"]) if raw.get("byte_size") is not None else None
            ),
            expires_at=expires_at,
            created_at=created_at,
            revoked_at=_parse_iso(raw.get("revoked_at")),
            bytes_served=int(raw.get("bytes_served") or 0),
            read_count=int(raw.get("read_count") or 0),
        )


class DataChannelAccessError(RuntimeError):
    def __init__(
        self,
        code: str,
        message: str,
        *,
        status_code: int = 403,
        guidance: str | None = None,
    ) -> None:
        self.code = code
        self.message = message
        self.status_code = status_code
        self.guidance = guidance
        super().__init__(message)


class InferenceDataChannelStore:
    """Private file-backed state for remote input reachability, channels, and per-input grants."""

    def __init__(self, directory: str | Path | None = None) -> None:
        self.root = (
            Path(directory) if directory is not None else data_channels_directory()
        )
        self.channels_dir = self.root / "channels"
        self.grants_dir = self.root / "grants"

    def _ensure_private_dir(self, target: Path) -> None:
        target.mkdir(parents=True, exist_ok=True, mode=0o700)
        if target.is_symlink():
            raise RuntimeError(f"Refusing symlinked data-channel directory: {target}")
        try:
            os.chmod(target, 0o700)
        except OSError:
            pass

    def prepare(self) -> None:
        self._ensure_private_dir(self.root)
        self._ensure_private_dir(self.channels_dir)
        self._ensure_private_dir(self.grants_dir)

    class _LockContext:
        def __init__(self, path: Path) -> None:
            self._path = path
            self._fd: int | None = None

        def __enter__(self):
            self._fd = os.open(
                self._path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600
            )
            fcntl.flock(self._fd, fcntl.LOCK_EX)
            return self

        def __exit__(self, *_exc) -> None:
            if self._fd is not None:
                try:
                    fcntl.flock(self._fd, fcntl.LOCK_UN)
                finally:
                    os.close(self._fd)
                    self._fd = None

    def lock(self) -> _LockContext:
        self.prepare()
        return self._LockContext(self.root / "state.lock")

    def _write_atomic(self, target: Path, payload: Mapping[str, Any]) -> None:
        self._ensure_private_dir(target.parent)
        fd, tmp = tempfile.mkstemp(dir=target.parent, prefix=".tmp-")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(payload, handle, indent=2, ensure_ascii=False)
                handle.flush()
                os.fsync(handle.fileno())
            os.chmod(tmp, 0o600)
            os.replace(tmp, target)
        finally:
            Path(tmp).unlink(missing_ok=True)

    def _read_json(self, target: Path) -> dict[str, Any] | None:
        if not target.is_file() or target.is_symlink():
            return None
        try:
            data = json.loads(target.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        return data if isinstance(data, dict) else None

    def _channel_path(self, registry_id: str | uuid.UUID) -> Path:
        normalized = str(uuid.UUID(str(registry_id)))
        return self.channels_dir / f"{normalized}.json"

    def _grant_path(self, token_sha256: str) -> Path:
        if len(token_sha256) != 64 or any(
            ch not in "0123456789abcdef" for ch in token_sha256
        ):
            raise DataChannelAccessError(
                "grant_unauthorized", "无效的输入授权凭据。", status_code=403
            )
        return self.grants_dir / f"{token_sha256}.json"

    def get_channel(self, registry_id: str | uuid.UUID) -> dict[str, Any] | None:
        path = self._channel_path(registry_id)
        record = self._read_json(path)
        if record is not None and record.get("registry_id") != path.stem:
            raise DataChannelAccessError(
                "data_channel_target_mismatch", "受限通道不属于当前推理实例。"
            )
        return current_channel(record, kind="inference", now=_utc_now())

    def list_channels(self) -> dict[str, dict[str, Any]]:
        if not self.channels_dir.is_dir():
            return {}
        out: dict[str, dict[str, Any]] = {}
        for item in sorted(self.channels_dir.glob("*.json")):
            doc = self.get_channel(item.stem)
            if doc and isinstance(doc.get("registry_id"), str):
                out[doc["registry_id"]] = doc
        return out

    def configure_direct_storage_host(
        self,
        registry_id: str | uuid.UUID,
        *,
        target_storage_host: str | None,
        probe_report: ReachabilitySplitReport | None = None,
    ) -> dict[str, Any]:
        reg_key = str(uuid.UUID(str(registry_id)))
        cleaned = direct_storage_host(target_storage_host)
        if (target_storage_host or "").strip() and cleaned is None:
            raise DataChannelAccessError(
                "invalid_target_storage_host",
                "目标可达存储地址必须是非回环、非容器内部域名的 host:port。",
                status_code=422,
            )
        with self.lock():
            current = self.get_channel(reg_key) or {
                "registry_id": reg_key,
                "channel_epoch": 1,
                "state": "disconnected",
            }
            current["target_storage_host"] = cleaned
            current["preferred_transport"] = "direct_url" if cleaned else None
            current["updated_at"] = _iso(_utc_now())
            if probe_report is not None:
                current["last_probe"] = probe_report.to_dict()
            self._write_atomic(self._channel_path(reg_key), current)
            return current

    def authorize_channel(
        self,
        registry_id: str | uuid.UUID,
        *,
        remote_bind_port: int = 0,
        ttl_seconds: int = DEFAULT_CHANNEL_TTL_SECONDS,
        installation_id: str | None = None,
        remote_node_id: str | None = None,
        ssh_host: str | None = None,
        ssh_port: int | None = None,
        ssh_username: str | None = None,
        expected_host_key_fingerprint: str | None = None,
        execution_mode: str | None = None,
        consumer_access_host: str | None = None,
        owner_runner_id: str,
        owner_deployment: str | None = None,
        job_id: str | None = None,
        probe_report: ReachabilitySplitReport | None = None,
    ) -> dict[str, Any]:
        if not owner_runner_id or not owner_runner_id.strip():
            raise DataChannelAccessError(
                "invalid_channel_owner",
                "受限推理通道必须绑定 Runner。",
                status_code=422,
            )
        if execution_mode not in {None, "uv_venv", "container"}:
            raise DataChannelAccessError(
                "invalid_execution_mode",
                "受限通道缺少有效的推理执行模式。",
                status_code=422,
            )
        if consumer_access_host not in {None, "127.0.0.1"}:
            raise DataChannelAccessError(
                "invalid_consumer_access_host",
                "仅允许使用消费端受限回环入口。",
                status_code=422,
            )
        if (
            isinstance(remote_bind_port, bool)
            or not isinstance(remote_bind_port, int)
            or not (remote_bind_port == 0 or 1024 <= remote_bind_port <= 65535)
        ):
            raise DataChannelAccessError(
                "invalid_remote_bind_port",
                "受限数据转发端口必须为 0（自动分配）或 1024..65535 之间。",
                status_code=422,
            )
        bounded_ttl = max(60, min(int(ttl_seconds), MAX_CHANNEL_TTL_SECONDS))
        reg_key = str(uuid.UUID(str(registry_id)))
        with self.lock():
            prev = self.get_channel(reg_key) or {}
            now = _utc_now()
            expires_at = now + timedelta(seconds=bounded_ttl)
            record: dict[str, Any] = {
                "registry_id": reg_key,
                "installation_id": installation_id,
                "remote_node_id": remote_node_id or prev.get("remote_node_id"),
                "channel_epoch": int(prev.get("channel_epoch") or 0) + 1,
                "state": "authorized",
                "preferred_transport": "ssh_data_channel",
                "execution_mode": execution_mode or "uv_venv",
                "remote_bind_host": "127.0.0.1",
                "remote_bind_port": remote_bind_port,
                "consumer_access_host": "127.0.0.1",
                "consumer_probe_ok": False,
                "consumer_probe_namespace": None,
                "consumer_probe_detail": None,
                "direct_presigned_verified": False,
                "direct_presigned_origin": prev.get("direct_presigned_origin"),
                "owner_runner_id": owner_runner_id,
                "owner_deployment": owner_deployment,
                "job_id": job_id,
                "target_storage_host": prev.get("target_storage_host"),
                "ssh_host": ssh_host,
                "ssh_port": ssh_port,
                "ssh_username": ssh_username,
                "expected_host_key_fingerprint": expected_host_key_fingerprint,
                "forwarder_pid": None,
                "authorized_at": _iso(now),
                "expires_at": _iso(expires_at),
                "disconnected_at": None,
                "disconnect_requested_at": None,
                "disconnect_reason": None,
                "updated_at": _iso(now),
                "last_heartbeat_at": None,
            }
            if probe_report is not None:
                record["last_probe"] = probe_report.to_dict()
            elif prev.get("last_probe") is not None:
                record["last_probe"] = prev["last_probe"]
            self._write_atomic(self._channel_path(reg_key), record)
            return record

    def record_direct_presigned_probe(
        self,
        registry_id: str | uuid.UUID,
        *,
        verified: bool,
        verified_origin: str | None = None,
        namespace: str | None = None,
        detail: str | None = None,
    ) -> dict[str, Any]:
        reg_key = str(uuid.UUID(str(registry_id)))
        with self.lock():
            now = _utc_now()
            current = self.get_channel(reg_key) or {
                "registry_id": reg_key,
                "channel_epoch": 1,
                "state": "disconnected",
            }
            current["direct_presigned_verified"] = bool(verified)
            current["direct_presigned_origin"] = verified_origin if verified else None
            current["direct_presigned_namespace"] = namespace
            current["direct_presigned_detail"] = detail
            current["direct_presigned_checked_at"] = _iso(now)
            if verified and verified_origin:
                current["target_storage_host"] = verified_origin
                current["preferred_transport"] = "direct_url"
            current["updated_at"] = _iso(now)
            self._write_atomic(self._channel_path(reg_key), current)
            return current

    def update_forwarder_state(
        self,
        registry_id: str | uuid.UUID,
        *,
        channel_epoch: int,
        state: ForwarderState,
        forwarder_pid: int | None = None,
        reason: str | None = None,
        consumer_probe_ok: bool | None = None,
        consumer_probe_detail: str | None = None,
        consumer_probe_namespace: str | None = None,
        consumer_access_host: str | None = None,
        owner_runner_id: str | None = None,
        remote_bind_port: int | None = None,
    ) -> dict[str, Any] | None:
        reg_key = str(uuid.UUID(str(registry_id)))
        with self.lock():
            current = apply_forwarder_report(
                self.get_channel(reg_key),
                kind="inference",
                now=_utc_now(),
                channel_epoch=channel_epoch,
                state=state,
                forwarder_pid=forwarder_pid,
                reason=reason,
                remote_bind_port=remote_bind_port,
                consumer_probe_ok=consumer_probe_ok,
                consumer_probe_detail=consumer_probe_detail,
                consumer_probe_namespace=consumer_probe_namespace,
                consumer_access_host=consumer_access_host,
                owner_runner_id=owner_runner_id,
            )
            if current is None:
                return None
            self._write_atomic(self._channel_path(reg_key), current)
            return current if current["state"] == state else None

    def disconnect_channel(
        self, registry_id: str | uuid.UUID, *, reason: str = "operator_disconnected"
    ) -> dict[str, Any]:
        """Disconnect or revoke the channel and invalidate all active grants for this target."""
        reg_key = str(uuid.UUID(str(registry_id)))
        now = _utc_now()
        with self.lock():
            current = self.get_channel(reg_key) or {
                "registry_id": reg_key,
                "channel_epoch": 1,
            }
            current["channel_epoch"] = int(current.get("channel_epoch") or 0) + 1
            current["state"] = (
                "revoked"
                if reason in {"revoked", "operator_revoked"}
                else "disconnected"
            )
            current["forwarder_pid"] = None
            current["consumer_probe_ok"] = False
            current["disconnected_at"] = _iso(now)
            current["disconnect_requested_at"] = _iso(now)
            current["disconnect_reason"] = reason
            current["updated_at"] = _iso(now)
            self._write_atomic(self._channel_path(reg_key), current)
            revoked = 0
            if self.grants_dir.is_dir():
                for path in self.grants_dir.glob("*.json"):
                    raw = self._read_json(path)
                    if (
                        raw
                        and raw.get("registry_id") == reg_key
                        and raw.get("revoked_at") is None
                    ):
                        raw["revoked_at"] = _iso(now)
                        self._write_atomic(path, raw)
                        revoked += 1
        return {**current, "revoked_grants": revoked}

    def record_probe(
        self, registry_id: str | uuid.UUID, report: ReachabilitySplitReport
    ) -> dict[str, Any]:
        reg_key = str(uuid.UUID(str(registry_id)))
        with self.lock():
            current = self.get_channel(reg_key) or {
                "registry_id": reg_key,
                "channel_epoch": 1,
                "state": "disconnected",
            }
            current["last_probe"] = report.to_dict()
            current["updated_at"] = _iso(_utc_now())
            self._write_atomic(self._channel_path(reg_key), current)
            return current

    def issue_grant(
        self,
        *,
        registry_id: str | uuid.UUID,
        project_id: str | uuid.UUID,
        job_id: str | uuid.UUID,
        task_id: str,
        bucket: str,
        object_key: str,
        object_version: str,
        content_sha256: str,
        byte_size: int | None = None,
        ttl_seconds: int = DEFAULT_GRANT_TTL_SECONDS,
        expected_channel_epoch: int | None = None,
    ) -> tuple[str, InputGrant, int]:
        """Issue a time-bounded single-input grant bound to project, job, version and digest."""
        reg_key = str(uuid.UUID(str(registry_id)))
        proj_key = str(uuid.UUID(str(project_id)))
        job_key = str(uuid.UUID(str(job_id)))
        if (
            not bucket
            or not object_key
            or not object_version
            or len(content_sha256) != 64
            or any(ch not in "0123456789abcdef" for ch in content_sha256.lower())
        ):
            raise DataChannelAccessError(
                "invalid_input_grant_binding",
                "远端输入授权缺少对象版本或 SHA-256 摘要绑定，拒绝签发。",
                status_code=422,
            )
        with self.lock():
            now = _utc_now()
            channel = self.get_channel(reg_key)
            if channel is None:
                raise DataChannelAccessError(
                    "data_channel_disconnected",
                    "远端受限数据通道未连接或已断开，无法签发输入读取授权。",
                    status_code=409,
                )
            if (
                expected_channel_epoch is not None
                and channel.get("channel_epoch") != expected_channel_epoch
            ):
                raise DataChannelAccessError(
                    "data_channel_changed", "远端数据通道授权已变更。", status_code=409
                )
            channel_exp = _parse_iso(channel.get("expires_at"))
            if channel.get("state") == "expired":
                raise DataChannelAccessError(
                    "data_channel_expired",
                    "远端受限数据通道授权已过期，请重新授权数据通道。",
                    status_code=409,
                )
            if channel.get("state") != "connected" or channel_exp is None:
                err_code = (
                    "data_channel_revoked"
                    if channel.get("state") == "revoked"
                    else (
                        "data_channel_not_connected"
                        if channel.get("state") in {"authorized", "connecting", "ready"}
                        else "data_channel_disconnected"
                    )
                )
                raise DataChannelAccessError(
                    err_code,
                    channel.get("disconnect_reason") or "受限推理通道尚未连接。",
                    status_code=409,
                )
            remote_port = int(channel["remote_bind_port"])
            bounded_ttl = max(30, min(int(ttl_seconds), MAX_GRANT_TTL_SECONDS))
            expires_at = min(channel_exp, now + timedelta(seconds=bounded_ttl))
            token = secrets.token_urlsafe(32)
            token_hash = _sha256_hex(token)
            grant = InputGrant(
                grant_id=str(uuid.uuid4()),
                token_sha256=token_hash,
                registry_id=reg_key,
                channel_epoch=channel["channel_epoch"],
                owner_runner_id=channel["owner_runner_id"],
                project_id=proj_key,
                job_id=job_key,
                task_id=str(task_id),
                bucket=bucket,
                object_key=object_key,
                object_version=object_version,
                content_sha256=content_sha256.lower(),
                byte_size=byte_size,
                expires_at=expires_at,
                created_at=now,
            )
            self._write_atomic(self._grant_path(token_hash), grant.to_record())
            return token, grant, remote_port

    def revoke_grant(self, grant_id: str) -> bool:
        now = _utc_now()
        with self.lock():
            if not self.grants_dir.is_dir():
                return False
            for path in self.grants_dir.glob("*.json"):
                raw = self._read_json(path)
                if raw and raw.get("grant_id") == grant_id:
                    if raw.get("revoked_at") is None:
                        raw["revoked_at"] = _iso(now)
                        self._write_atomic(path, raw)
                    return True
        return False

    def revoke_job_grants(self, job_id: str | uuid.UUID) -> int:
        job_key = str(uuid.UUID(str(job_id)))
        now = _utc_now()
        revoked = 0
        with self.lock():
            if not self.grants_dir.is_dir():
                return 0
            for path in self.grants_dir.glob("*.json"):
                raw = self._read_json(path)
                if (
                    raw
                    and raw.get("job_id") == job_key
                    and raw.get("revoked_at") is None
                ):
                    raw["revoked_at"] = _iso(now)
                    self._write_atomic(path, raw)
                    revoked += 1
        return revoked

    def active_grants_for_registry(
        self, registry_id: str | uuid.UUID
    ) -> list[InputGrant]:
        reg_key = str(uuid.UUID(str(registry_id)))
        now = _utc_now()
        channel = self.get_channel(reg_key)
        items: list[InputGrant] = []
        if (
            not channel
            or channel["state"] != "connected"
            or not self.grants_dir.is_dir()
        ):
            return items
        for path in sorted(self.grants_dir.glob("*.json")):
            raw = self._read_json(path)
            if not raw or raw.get("registry_id") != reg_key:
                continue
            try:
                grant = InputGrant.from_record(raw)
            except (KeyError, ValueError):
                continue
            if (
                grant.revoked_at is None
                and grant.expires_at > now
                and grant.channel_epoch == channel["channel_epoch"]
                and grant.owner_runner_id == channel["owner_runner_id"]
            ):
                items.append(grant)
        return items

    def authorize_token_read(
        self,
        token: str,
        *,
        expected_registry_id: str | uuid.UUID | None = None,
    ) -> InputGrant:
        """Validate a bearer/path grant token before streaming a single byte."""
        if not isinstance(token, str) or not (16 <= len(token) <= 128):
            raise DataChannelAccessError(
                "grant_unauthorized", "输入读取令牌无效。", status_code=403
            )
        token_hash = _sha256_hex(token)
        with self.lock():
            now = _utc_now()
            raw = self._read_json(self._grant_path(token_hash))
            if raw is None:
                raise DataChannelAccessError(
                    "grant_unauthorized",
                    "输入读取令牌不存在或未授权。",
                    status_code=403,
                )
            try:
                grant = InputGrant.from_record(raw)
            except (KeyError, ValueError):
                raise DataChannelAccessError(
                    "grant_unauthorized", "输入读取授权无效。"
                ) from None
            if expected_registry_id is not None and grant.registry_id != str(
                uuid.UUID(str(expected_registry_id))
            ):
                raise DataChannelAccessError(
                    "grant_scope_mismatch",
                    "输入读取令牌不属于当前远端推理实例。",
                    status_code=403,
                )
            channel = self.get_channel(grant.registry_id)
            if channel is not None and channel["state"] == "expired":
                raise DataChannelAccessError(
                    "data_channel_expired", "远端受限数据通道已过期。"
                )
            if (
                channel is None
                or channel["state"] != "connected"
                or channel["channel_epoch"] != grant.channel_epoch
                or channel["owner_runner_id"] != grant.owner_runner_id
            ):
                raise DataChannelAccessError(
                    "data_channel_disconnected",
                    "远端受限数据通道已断开或无活跃转发进程，输入授权立即失效。",
                    status_code=403,
                )
            if grant.revoked_at is not None:
                raise DataChannelAccessError(
                    "grant_revoked", "输入读取授权已被撤销。", status_code=403
                )
            if grant.expires_at <= now:
                raise DataChannelAccessError(
                    "grant_expired", "输入读取授权已过期。", status_code=403
                )
            return grant

    def record_grant_bytes_served(self, token: str, byte_count: int) -> None:
        token_hash = _sha256_hex(token)
        with self.lock():
            path = self._grant_path(token_hash)
            raw = self._read_json(path)
            if raw is None:
                return
            raw["bytes_served"] = int(raw.get("bytes_served") or 0) + int(byte_count)
            raw["read_count"] = int(raw.get("read_count") or 0) + 1
            self._write_atomic(path, raw)


def resolve_effective_storage_host(
    channel_doc: Mapping[str, Any] | None,
    extra_params: Mapping[str, Any] | None = None,
) -> str | None:
    """Choose a remote-reachable storage host (per-target first, then global setting)."""
    if ssh_selected(channel_doc):
        return None
    for candidate in (
        (channel_doc or {}).get("target_storage_host"),
        (extra_params or {}).get("ml_storage_host"),
        settings.ml_backend_storage_host,
    ):
        if isinstance(candidate, str) and candidate.strip():
            return direct_storage_host(candidate)
    return None


def actionable_no_return_path_guidance(
    endpoint_url: str, *, has_ssh_target: bool
) -> str:
    base = (
        f"远端推理服务 ({endpoint_url}) 没有可用的输入回程路径"
        "（不能将 127.0.0.1、容器内部域名或本地文件路径交给远端模型）。"
    )
    if has_ssh_target:
        return (
            base
            + "请在插件市场「远端推理数据通道」中配置远端可达的对象存储地址（host:port），"
            "或重新通过一次性 SSH 授权按需开启受限输入转发通道。"
        )
    return (
        base + "该实例仅登记了服务地址且无回程路径：请配置远端可达的对象存储地址"
        "（目标专属存储地址或全局 ML_BACKEND_STORAGE_HOST），或在目标主机可达的网络下提供只读受限数据通道。"
    )


def evaluate_backend_reachability(
    *,
    endpoint_url: str,
    platform_to_model_ok: bool,
    platform_to_model_detail: str,
    channel_doc: Mapping[str, Any] | None,
    extra_params: Mapping[str, Any] | None = None,
    has_ssh_target: bool = False,
    remote_return_probe_ok: bool | None = None,
) -> tuple[ChannelConnectionState, ReachabilitySplitReport]:
    """Compute split reachability state without conflating platform->model and model->input."""
    now = _utc_now()
    if endpoint_is_colocated(endpoint_url):
        return "colocated", ReachabilitySplitReport(
            platform_to_model_ok=platform_to_model_ok,
            platform_to_model_detail=platform_to_model_detail,
            model_to_input_ok=True,
            model_to_input_mode="colocated",
            model_to_input_detail="推理实例与平台同机或同容器网络，可直接读取内部对象存储。",
        )

    if (
        channel_doc is not None
        and channel_doc.get("direct_presigned_verified") is True
        and channel_doc.get("direct_presigned_origin")
    ):
        origin = str(channel_doc["direct_presigned_origin"])
        return "bidirectional", ReachabilitySplitReport(
            platform_to_model_ok=platform_to_model_ok,
            platform_to_model_detail=platform_to_model_detail,
            model_to_input_ok=True,
            model_to_input_mode="direct_url",
            model_to_input_detail=f"消费端实测可直连预签名存储（{origin}），直接签发单对象短期只读 URL，不建立反向通道。",
            target_storage_host=origin,
        )

    if channel_doc is not None and ssh_selected(channel_doc):
        state, detail = channel_status(channel_doc, kind="inference", now=now)
        if state == "connected":
            port = channel_doc["remote_bind_port"]
            return "channel_connected", ReachabilitySplitReport(
                platform_to_model_ok=platform_to_model_ok,
                platform_to_model_detail=platform_to_model_detail,
                model_to_input_ok=True,
                model_to_input_mode="ssh_data_channel",
                model_to_input_detail=f"受限 SSH 数据通道已通过消费端字节探测（127.0.0.1:{port}）。",
            )
        return _BLOCKED_CHANNEL_STATES[state], ReachabilitySplitReport(
            platform_to_model_ok=platform_to_model_ok,
            platform_to_model_detail=platform_to_model_detail,
            model_to_input_ok=False,
            model_to_input_mode="blocked",
            model_to_input_detail=detail,
            actionable_guidance=actionable_no_return_path_guidance(
                endpoint_url, has_ssh_target=has_ssh_target
            ),
        )

    storage_host = resolve_effective_storage_host(channel_doc, extra_params)
    effective_return_probe_ok = remote_return_probe_ok
    if effective_return_probe_ok is None and storage_host and channel_doc is not None:
        last_probe = channel_doc.get("last_probe")
        if (
            isinstance(last_probe, Mapping)
            and last_probe.get("target_storage_host") == storage_host
            and last_probe.get("model_to_input_ok") is False
        ):
            effective_return_probe_ok = False

    if storage_host and effective_return_probe_ok is not False:
        return "bidirectional", ReachabilitySplitReport(
            platform_to_model_ok=platform_to_model_ok,
            platform_to_model_detail=platform_to_model_detail,
            model_to_input_ok=True,
            model_to_input_mode="direct_url",
            model_to_input_detail=f"使用 {storage_host} 签发短期读取地址，请确认远端模型能访问该存储。",
            target_storage_host=storage_host,
        )

    guidance = actionable_no_return_path_guidance(
        endpoint_url, has_ssh_target=has_ssh_target
    )
    return "return_unreachable", ReachabilitySplitReport(
        platform_to_model_ok=platform_to_model_ok,
        platform_to_model_detail=platform_to_model_detail,
        model_to_input_ok=False,
        model_to_input_mode="blocked",
        model_to_input_detail=(
            f"平台探测存储入口 {storage_host} 失败，已暂停签发读取地址。"
            if storage_host and effective_return_probe_ok is False
            else "未配置远端可达的输入读取地址，也未建立受限数据通道。"
        ),
        target_storage_host=storage_host,
        actionable_guidance=guidance,
    )


def _should_bypass_ambient_proxy(url_or_host: str) -> bool:
    parsed = urlsplit(url_or_host if "://" in url_or_host else f"http://{url_or_host}")
    host = (parsed.hostname or "").strip("[]").rstrip(".").lower()
    if not host:
        return False
    if classify_host(host) != "addressable":
        return True
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return False
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped:
        addr = addr.ipv4_mapped
    return addr.is_private or addr.is_loopback


async def probe_platform_to_model(
    endpoint_url: str, *, timeout_seconds: float = 4.0
) -> tuple[bool, str]:
    """Probe platform -> model reachability over HTTP (/health or TCP fallback)."""
    parsed = urlsplit(endpoint_url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return False, f"无效的推理服务地址：{endpoint_url}"
    health_url = endpoint_url.rstrip("/") + "/health"
    trust_env = not _should_bypass_ambient_proxy(endpoint_url)
    try:
        async with httpx.AsyncClient(
            timeout=timeout_seconds,
            follow_redirects=False,
            trust_env=trust_env,
        ) as client:
            resp = await client.get(health_url)
        if resp.status_code < 500:
            return True, f"平台可访问推理服务 {health_url} (HTTP {resp.status_code})。"
        return False, f"推理服务 {health_url} 返回异常状态 HTTP {resp.status_code}。"
    except Exception as exc:
        return False, f"平台无法连接推理服务 {health_url}：{exc}"


def probe_tcp_host_port(
    host_port: str, *, timeout_seconds: float = 3.0
) -> tuple[bool, str]:
    parsed = urlsplit(host_port if "://" in host_port else f"http://{host_port}")
    host = parsed.hostname
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    if not host:
        return False, "存储地址缺少主机名"
    try:
        with socket.create_connection((host, port), timeout=timeout_seconds):
            return True, f"平台侧验证存储入口 {host}:{port} TCP 可连接。"
    except OSError as exc:
        return False, f"存储入口 {host}:{port} TCP 不可达：{exc}"


def _extract_s3_bucket_key_version(
    locator: str,
    *,
    allowed_buckets: frozenset[str],
) -> tuple[str, str, str | None] | None:
    """Parse a path-style presigned S3 GET URL into (bucket, key, version_id)."""
    parts = urlsplit(locator)
    if parts.scheme not in {"http", "https"} or not parts.path.startswith("/"):
        return None
    raw_path = parts.path.lstrip("/")
    bucket, sep, raw_key = raw_path.partition("/")
    if not sep or not bucket or not raw_key:
        return None
    bucket = unquote(bucket)
    key = unquote(raw_key)
    if bucket not in allowed_buckets:
        return None
    query = parse_qs(parts.query, keep_blank_values=True)
    version_vals = query.get("versionId") or query.get("VersionId")
    version_id = version_vals[0] if version_vals and version_vals[0] else None
    return bucket, key, version_id


def _allowed_inference_buckets() -> frozenset[str]:
    return frozenset(
        filter(
            None,
            (
                settings.minio_inputs_bucket,
                settings.minio_datasets_bucket,
                settings.minio_bucket,
                settings.minio_import_bucket,
                settings.minio_media_cache_bucket,
            ),
        )
    )


def read_granted_object_stream(
    grant: InputGrant,
    *,
    s3_client=None,
) -> tuple[int, str, Any]:
    """Read and verify the exact authorized object version and SHA-256 before/while streaming.

    Never trusts a filename or current bucket head when an explicit object version was bound;
    verifies SHA-256 against ``grant.content_sha256`` so drifted or substituted content cannot
    be delivered under an existing grant.
    """
    if grant.bucket not in _allowed_inference_buckets():
        raise DataChannelAccessError(
            "grant_bucket_denied",
            "禁止通过推理数据通道读取非输入存储桶。",
            status_code=403,
        )
    if s3_client is None:
        from app.services.storage import storage_service

        s3_client = storage_service.client

    params: dict[str, Any] = {"Bucket": grant.bucket, "Key": grant.object_key}
    if not grant.object_version.startswith("etag:"):
        params["VersionId"] = grant.object_version

    try:
        response = s3_client.get_object(**params)
    except Exception as exc:
        raise DataChannelAccessError(
            "granted_object_unavailable",
            f"无法读取授权输入对象：{exc}",
            status_code=404,
        ) from None

    actual_version = response.get("VersionId")
    actual_etag = str(response.get("ETag") or "").strip('"')
    if grant.object_version.startswith("etag:"):
        expected_etag = grant.object_version.removeprefix("etag:")
        if not expected_etag or actual_etag != expected_etag:
            response["Body"].close()
            raise DataChannelAccessError(
                "grant_version_mismatch",
                "输入对象版本已变更，拒绝按旧授权读取。",
                status_code=409,
            )
    elif str(actual_version or "") != grant.object_version:
        response["Body"].close()
        raise DataChannelAccessError(
            "grant_version_mismatch",
            "输入对象版本与授权绑定不一致，拒绝读取。",
            status_code=409,
        )

    body = response["Body"]
    content_type = str(response.get("ContentType") or "application/octet-stream")
    hasher = hashlib.sha256()
    chunks: list[bytes] = []
    total = 0
    try:
        while True:
            piece = body.read(STREAM_CHUNK_BYTES)
            if not piece:
                break
            total += len(piece)
            if grant.byte_size is not None and total > grant.byte_size:
                raise DataChannelAccessError(
                    "grant_size_exceeded",
                    "读取字节数超出授权记录的对象大小，已中止。",
                    status_code=409,
                )
            hasher.update(piece)
            chunks.append(piece)
    finally:
        body.close()

    if grant.byte_size is not None and total != grant.byte_size:
        raise DataChannelAccessError(
            "grant_size_mismatch",
            "输入对象实际大小与授权绑定不一致。",
            status_code=409,
        )
    if hasher.hexdigest() != grant.content_sha256:
        raise DataChannelAccessError(
            "grant_digest_mismatch",
            "输入对象内容摘要与授权 SHA-256 不一致，拒绝返回字节。",
            status_code=409,
        )
    return total, content_type, chunks


def _inspect_s3_object_identity(
    bucket: str,
    key: str,
    version_id: str | None,
    provenance: Mapping[str, Any] | None,
    *,
    s3_client=None,
) -> tuple[str, str, int | None]:
    """Resolve ``(object_version, sha256, byte_size)`` from provenance or verified object read."""
    prov_sha: str | None = None
    prov_size: int | None = None
    if isinstance(provenance, Mapping):
        accepted = provenance.get("accepted_input")
        if isinstance(accepted, Mapping):
            raw_sha = accepted.get("sha256")
            if isinstance(raw_sha, str) and len(raw_sha) == 64:
                prov_sha = raw_sha.lower()
            if isinstance(accepted.get("byte_size"), int):
                prov_size = int(accepted["byte_size"])

    if s3_client is None:
        from app.services.storage import storage_service

        s3_client = storage_service.client

    params: dict[str, Any] = {"Bucket": bucket, "Key": key}
    if version_id is not None:
        params["VersionId"] = version_id

    if prov_sha is not None and version_id is not None:
        return version_id, prov_sha, prov_size

    response = s3_client.get_object(**params)
    body = response["Body"]
    hasher = hashlib.sha256()
    size = 0
    try:
        while True:
            chunk = body.read(STREAM_CHUNK_BYTES)
            if not chunk:
                break
            size += len(chunk)
            hasher.update(chunk)
    finally:
        body.close()
    digest = hasher.hexdigest()
    if prov_sha is not None and digest != prov_sha:
        raise DataChannelAccessError(
            "input_digest_mismatch",
            "待派发输入对象摘要与已冻结的输入记录不一致。",
            status_code=409,
        )
    cleaned_etag = str(response.get("ETag") or "").strip('"')
    resolved_version = (
        str(version_id or response.get("VersionId") or "").strip()
        or f"etag:{cleaned_etag or digest[:32]}"
    )
    return resolved_version, digest, size


class BatchChannelRoute(BaseModel, extra="forbid"):
    mode: Literal["direct_url", "ssh_data_channel", "blocked"]
    channel_epoch: StrictInt | None = Field(ge=1)
    target_storage_host: StrictStr | None

    @model_validator(mode="after")
    def check_mode(self):
        if (self.mode == "ssh_data_channel") != (self.channel_epoch is not None):
            raise ValueError("Channel route requires a generation")
        if (self.mode == "direct_url") != (self.target_storage_host is not None):
            raise ValueError("Direct route requires a target storage host")
        return self


class BatchInputGrantRequest(BaseModel, extra="forbid"):
    scope_id: uuid.UUID
    scope_capability: StrictStr = Field(min_length=1, max_length=16384, repr=False)
    channel_epoch: StrictInt = Field(ge=1)
    task_id: uuid.UUID
    bucket: StrictStr = Field(min_length=1, max_length=255)
    object_key: StrictStr = Field(min_length=1, max_length=2048)
    version_id: StrictStr | None = Field(min_length=1, max_length=255)
    frame_ordinal: StrictInt | None = Field(default=None, ge=1)
    plan_digest: StrictStr | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")

    def input_id(self) -> uuid.UUID:
        try:
            return uuid.UUID(self.object_key.split("/", 2)[1])
        except (IndexError, ValueError):
            raise _scope_denied() from None


def _scope_denied() -> DataChannelAccessError:
    return DataChannelAccessError(
        "grant_scope_mismatch", "输入对象不属于当前推理作业、任务或目标。"
    )


def channel_installation_id(extra_params: Mapping[str, Any] | None) -> str | None:
    plugin = extra_params.get("plugin") if extra_params else None
    if not isinstance(plugin, Mapping):
        return None
    installation = plugin.get("installation_id")
    return str(installation) if installation else None


def batch_channel_route(
    backend, channel: Mapping[str, Any] | None
) -> BatchChannelRoute:
    if endpoint_is_colocated(backend.url):
        raise _scope_denied()
    extra = backend.extra_params if isinstance(backend.extra_params, Mapping) else {}
    if channel and channel.get("installation_id"):
        if channel_installation_id(extra) != channel["installation_id"]:
            raise _scope_denied()
    _, report = evaluate_backend_reachability(
        endpoint_url=backend.url,
        platform_to_model_ok=True,
        platform_to_model_detail="selected_for_execution",
        channel_doc=channel,
        extra_params=extra,
    )
    return BatchChannelRoute(
        mode=report.model_to_input_mode,
        channel_epoch=(
            channel["channel_epoch"]
            if channel and report.model_to_input_mode == "ssh_data_channel"
            else None
        ),
        target_storage_host=report.target_storage_host,
    )


async def _batch_grant_scope(db, registry_id: uuid.UUID, data: BatchInputGrantRequest):
    from yoao_inference_contract.routing import RoutingUnavailable

    from app.services import jobs_lifecycle_data
    from app.services.inference_topology_data import InferenceTopologyData
    from app.services.ml_routing.authority import RoutingAuthority, RoutingRejected
    from app.services.prediction_execution import load_snapshot
    from app.services.project_access import resolve_project_access_by_id

    try:
        status = await RoutingAuthority().execute(
            "scope_status",
            {"scope_id": str(data.scope_id), "capability": data.scope_capability},
        )
    except RoutingRejected:
        raise _scope_denied() from None
    except RoutingUnavailable:
        raise DataChannelAccessError(
            "routing_unavailable", "无法核验推理路由授权。", status_code=503
        ) from None
    scope = status.scope
    if (
        scope.id != data.scope_id
        or scope.registry_id != registry_id
        or scope.project_id is None
        or scope.closed
        or scope.state != "reserved"
        or scope.heartbeat_deadline_ms <= _utc_now().timestamp() * 1000
    ):
        raise _scope_denied()
    if scope.operation == "frame_predict":
        owner = re.fullmatch(rf"frame:([^:]+):{data.task_id}", scope.owner)
    elif scope.operation in {"batch_predict", "image_batch_predict"}:
        owner = re.fullmatch(r"batch:([^:]+):stage:([0-9]+)", scope.owner)
    else:
        raise _scope_denied()
    if owner is None:
        raise _scope_denied()
    stage_number = None if scope.operation == "frame_predict" else int(owner[2])
    try:
        job_id = uuid.UUID(owner[1])
    except ValueError:
        raise _scope_denied() from None
    job = await jobs_lifecycle_data.get_job(db, job_id, populate_existing=True)
    if (
        job is None
        or job.kind != "batch_predict"
        or job.project_id != scope.project_id
        or job.user_id is None
        or job.status != "running"
        or job.cancel_requested_at is not None
        or not job.payload
        or job.payload.get("cancel_requested")
    ):
        raise _scope_denied()
    payload = job.payload
    _, access = await resolve_project_access_by_id(
        db, actor_id=job.user_id, project_id=job.project_id
    )
    if not (
        access.has("annotation.write")
        if payload.get("execution_scope") == "workbench"
        else access.is_manager
    ):
        raise _scope_denied()
    stage = payload
    if job.execution_snapshot_id is not None:
        try:
            snapshot, _ = await load_snapshot(
                db, job.execution_snapshot_id, job.project_id
            )
        except ValueError:
            raise _scope_denied() from None
        stages = snapshot["stages"]
        if stage_number is None:
            if len(stages) != 1 or stages[0].get("parent_stage") is not None:
                raise _scope_denied()
            stage = stages[0]
        else:
            stage = next((s for s in stages if s["stage"] == stage_number), None)
    elif stage_number != 0:
        raise _scope_denied()
    if not stage or not stage.get("ml_backend_id"):
        raise _scope_denied()
    source = uuid.UUID(stage["ml_backend_id"])
    if scope.pool_id is not None:
        pool = await InferenceTopologyData(db).pool_for_registry(source)
        if (
            pool is None
            or pool.id != scope.pool_id
            or pool.routing_generation != scope.generation
        ):
            raise _scope_denied()
    if (
        scope.pool_id is None or stage.get("frozen_model_ref")
    ) and source != registry_id:
        raise _scope_denied()
    return job, stage, scope


async def _batch_input_identity(
    db, data: BatchInputGrantRequest, job, stage, operation
):
    from yoao_media_inputs import contract as images
    from yoao_media_video_inputs import execution as video

    from app.services import prediction_input_data, prediction_inputs
    from app.services.accepted_inputs import input_gateway
    from app.services.accepted_video_inputs import video_input_gateway
    from app.services.labeling_core_read_relations import get_core_row, task_row
    from app.services.reference_bindings import task_binding
    from app.services.storage import resolve_task_url, storage_service

    bucket, key, version = data.bucket, data.object_key, data.version_id
    if bucket not in _allowed_inference_buckets() or any(
        part in {"", ".", ".."} for part in key.split("/")
    ):
        raise _scope_denied()
    task = await get_core_row(db, task_row, data.task_id)
    if task is None or task.project_id != job.project_id:
        raise _scope_denied()
    prefix, _, path = key.partition("/")
    if operation == "frame_predict":
        if (
            prefix != "accepted-video-inputs"
            or data.frame_ordinal is None
            or data.plan_digest is None
            or job.payload.get("accepted_video_manifest_id") != str(job.id)
        ):
            raise _scope_denied()
        try:
            async with video_input_gateway() as gateway:
                frame = await gateway.frame(
                    video.VideoFrameRequest(
                        actor_id=job.user_id,
                        job_id=job.id,
                        task_id=task.id,
                        input_id=data.input_id(),
                        plan_digest=data.plan_digest,
                        ordinal=data.frame_ordinal,
                    )
                )
        except video.VideoInputFailure:
            raise _scope_denied() from None
        blob = frame.blob
        if (
            frame.status != "ready"
            or frame.plan.input.task.project_id != job.project_id
            or blob is None
            or (bucket, key, version)
            != (settings.minio_inputs_bucket, blob.key, blob.version_id)
        ):
            raise _scope_denied()
        return blob.version_id, blob.sha256, blob.byte_size

    payload = job.payload
    proof = payload.get("prediction_authority") or payload.get(
        "video_prediction_authority"
    )
    if proof:
        frozen = next(
            (row for row in proof["tasks"] if row["task_id"] == str(task.id)), None
        )
        if (
            not frozen
            or proof["snapshot_id"] != str(job.execution_snapshot_id)
            or any(frozen.get(k) != v for k, v in task_binding(task).items())
        ):
            raise _scope_denied()
    elif str(task.id) not in (payload.get("task_ids") or []):
        raise _scope_denied()
    if prefix == "accepted-inputs":
        input_id = data.input_id()
        if (payload.get("accepted_input_ids") or {}).get(str(task.id)) != str(
            input_id
        ) and payload.get("accepted_input_manifest_id") != str(job.id):
            raise _scope_denied()
        try:
            async with input_gateway() as gateway:
                ref = await gateway.reference(
                    images.InputRequest(
                        input_id=input_id, job_id=job.id, task_id=task.id
                    )
                )
        except images.InputFailure:
            raise _scope_denied() from None
        if (
            ref.input.actor_id != job.user_id
            or ref.input.project_id != job.project_id
            or ref.input.job_id != job.id
            or ref.input.task_id != task.id
            or ref.input.input_id != input_id
            or bucket != settings.minio_inputs_bucket
            or _extract_s3_bucket_key_version(
                ref.url, allowed_buckets=_allowed_inference_buckets()
            )
            != (bucket, key, version)
        ):
            raise _scope_denied()
        return ref.version_id, ref.input.sha256, ref.input.byte_size

    if prefix == "prediction-inputs":
        input_id = data.input_id()
        relative = path.partition("/")[2]
        lease = await prediction_input_data.lease_facts(db, input_id)
        if (
            lease is None
            or not proof
            or lease.owner_id != job.id
            or lease.owner_kind not in {"batch_predict", "video_batch_predict"}
            or lease.task_id != task.id
            or lease.state != "active"
            or lease.expires_at <= _utc_now()
            or lease.bucket != bucket
            or lease.storage_identity
            != prediction_inputs.storage_identity(storage_service)
            or key != prediction_inputs.input_prefix(lease.id) + relative
        ):
            raise _scope_denied()
        entry = await prediction_input_data.read_object(db, input_id, relative)
        if (
            not entry
            or entry["state"] != "verified"
            or not version
            or entry["version_id"] != version
        ):
            raise _scope_denied()
        return version, entry["sha256"], entry["size_bytes"]

    if prefix == "roi-crops":
        if (
            stage.get("parent_stage") is None
            or bucket != settings.minio_import_bucket
            or version is not None
            or not re.fullmatch(rf"{job.id}/{task.id}/[0-9]+\.jpg", path)
        ):
            raise _scope_denied()
    elif (
        proof
        or payload.get("accepted_input_ids")
        or payload.get("accepted_input_manifest_id")
        or _extract_s3_bucket_key_version(
            await resolve_task_url(db, task),
            allowed_buckets=_allowed_inference_buckets(),
        )
        != (bucket, key, version)
    ):
        raise _scope_denied()
    return await asyncio.to_thread(
        _inspect_s3_object_identity, bucket, key, version, None
    )


def _grant_url(channel: Mapping[str, Any], port: int, token: str) -> str:
    host = str(channel.get("consumer_access_host") or "127.0.0.1").strip()
    return check_remote_locator(
        f"http://{host}:{port}{CHANNEL_PATH_PREFIX}{token}", allow_channel=True
    )


async def issue_batch_input_grant(
    db, backend, store: InferenceDataChannelStore, data: BatchInputGrantRequest
) -> str:
    channel = store.get_channel(backend.id)
    route = batch_channel_route(backend, channel)
    if route.channel_epoch != data.channel_epoch:
        raise DataChannelAccessError(
            "data_channel_changed", "远端数据通道授权已变更。", status_code=409
        )
    job, stage, scope = await _batch_grant_scope(db, backend.id, data)
    version, digest, size = await _batch_input_identity(
        db, data, job, stage, scope.operation
    )
    if scope.heartbeat_deadline_ms <= _utc_now().timestamp() * 1000:
        raise _scope_denied()
    token, _, port = store.issue_grant(
        registry_id=backend.id,
        expected_channel_epoch=data.channel_epoch,
        project_id=job.project_id,
        job_id=job.id,
        task_id=str(data.task_id),
        bucket=data.bucket,
        object_key=data.object_key,
        object_version=version,
        content_sha256=digest,
        byte_size=size,
    )
    return _grant_url(channel, port, token)


def _use_channel_api() -> bool:
    return bool(os.environ.get("PLUGIN_CONTROL_API_URL", "").strip())


def _batch_channel_request(
    registry_id: uuid.UUID,
    action: Literal["batch-route", "batch-grant"],
    payload: dict[str, Any] | None = None,
) -> dict[str, Any]:
    try:
        return plugin_control_access.control_request(
            "channel",
            f"/api/v1/admin/inference-data-channels/{registry_id}/{action}",
            payload,
        )
    except httpx.HTTPStatusError as exc:
        raise DataChannelAccessError(
            "batch_channel_denied",
            "远端推理数据通道拒绝了当前输入请求。",
            status_code=exc.response.status_code if exc.response.is_error else 502,
        ) from None
    except (httpx.RequestError, RuntimeError, ValueError):
        raise DataChannelAccessError(
            "batch_channel_unavailable", "无法核验远端推理数据通道。", status_code=503
        ) from None


def _request_batch_input_url(
    request: FrozenModelOperation,
    registry_id: uuid.UUID,
    route: BatchChannelRoute,
    task_id: str,
    locator: tuple[str, str, str | None],
) -> str:
    binding = request.route_binding
    if binding is None or registry_id != request.endpoint_registry_id:
        raise _scope_denied()
    correlation = request.correlation or {}
    bucket, key, version_id = locator
    payload = {
        "scope_id": str(binding.scope_id),
        "scope_capability": binding.capability,
        "channel_epoch": route.channel_epoch,
        "task_id": correlation.get("task_id", task_id),
        "bucket": bucket,
        "object_key": key,
        "version_id": version_id,
    }
    if request.route_operation == "frame_predict":
        payload.update(
            task_id=task_id.partition(":")[0],
            frame_ordinal=correlation.get("frame_ordinal"),
            plan_digest=correlation.get("accepted_video_plan_digest"),
        )
    result = _batch_channel_request(registry_id, "batch-grant", payload)
    url = result.get("url")
    if not isinstance(url, str):
        raise _scope_denied()
    try:
        parsed = urlsplit(url)
        if (
            parsed.scheme != "http"
            or not parsed.path.startswith(CHANNEL_PATH_PREFIX)
            or not parsed.port
            or parsed.query
            or parsed.fragment
        ):
            raise _scope_denied()
        return check_remote_locator(url, allow_channel=True)
    except ValueError:
        raise _scope_denied() from None


def rewrite_operation_inputs_for_target(
    request: FrozenModelOperation,
    *,
    registry_id: uuid.UUID,
    endpoint_url: str,
    extra_params: Mapping[str, Any] | None,
    has_ssh_target: bool = False,
    store: InferenceDataChannelStore | None = None,
    s3_client=None,
) -> FrozenModelOperation:
    """Prepare ``request.task_inputs`` so a remote backend never receives local locators.

    - Colocated backend: unchanged.
    - Remote + bidirectional storage host: re-signs platform S3 inputs for that host.
    - Remote + active restricted data channel: issues per-input grants bound to
      ``(project_id, job_id, object_version, sha256, expiry)`` and rewrites to the
      remote loopback forward URL ``http://127.0.0.1:<port>/inference-inputs/<token>``.
    - Remote + address-only with no return path: fails closed with actionable guidance.
    """
    if endpoint_is_colocated(endpoint_url):
        return request

    channel_store = None
    channel_doc = None
    if _use_channel_api():
        try:
            route = BatchChannelRoute.model_validate(
                _batch_channel_request(registry_id, "batch-route")
            )
        except (DataChannelAccessError, ValueError) as exc:
            denied = isinstance(exc, DataChannelAccessError)
            raise ModelExecutionError(
                ExecutionFailure(
                    request_id=request.request_id,
                    kind="unavailable",
                    code=exc.code if denied else "batch_channel_unavailable",
                    status_code=exc.status_code if denied else 503,
                    detail={"message": "无法核验远端推理数据通道。"},
                )
            ) from None
        reachability = ReachabilitySplitReport(
            platform_to_model_ok=True,
            platform_to_model_detail="selected_for_execution",
            model_to_input_ok=route.mode != "blocked",
            model_to_input_mode=route.mode,
            model_to_input_detail=route.mode,
            target_storage_host=route.target_storage_host,
        )
    else:
        channel_store = store or InferenceDataChannelStore()
        channel_doc = channel_store.get_channel(registry_id)
        _state, reachability = evaluate_backend_reachability(
            endpoint_url=endpoint_url,
            platform_to_model_ok=True,
            platform_to_model_detail="selected_for_execution",
            channel_doc=channel_doc,
            extra_params=extra_params,
            has_ssh_target=has_ssh_target,
        )

    allowed_buckets = _allowed_inference_buckets()
    if s3_client is None and (
        channel_store is not None or reachability.model_to_input_mode == "direct_url"
    ):
        from app.services.storage import storage_service

        s3_client = storage_service.client

    correlation = thaw_json(request.correlation) if request.correlation else {}
    raw_job_id = correlation.get("job_id") if isinstance(correlation, Mapping) else None
    try:
        job_uuid = uuid.UUID(str(raw_job_id)) if raw_job_id else request.request_id
    except ValueError:
        job_uuid = request.request_id
    project_uuid = request.project_id
    provenance = (
        thaw_json(request.input_provenance) if request.input_provenance else None
    )

    def _fail_execution(code: str, message: str, *, status_code: int = 422) -> None:
        raise ModelExecutionError(
            ExecutionFailure(
                request_id=request.request_id,
                kind="invalid_request",
                code=code,
                status_code=status_code,
                detail={
                    "reason": code,
                    "message": message,
                    "endpoint_url": endpoint_url,
                    "reachability": reachability.to_dict(),
                },
            )
        )

    active_channel_port = (
        int(channel_doc["remote_bind_port"])
        if reachability.model_to_input_mode == "ssh_data_channel"
        and channel_doc is not None
        and channel_doc.get("remote_bind_port")
        else None
    )

    rewritten_tasks: list[dict[str, Any]] = []
    for raw_item in request.task_inputs:
        item = thaw_json(raw_item)
        task_id = str(item.get("id") or "")

        def _transform_locator(locator: str) -> str:
            if active_channel_port is not None:
                prefix = f"http://127.0.0.1:{active_channel_port}{CHANNEL_PATH_PREFIX}"
                if locator.startswith(prefix):
                    try:
                        existing = channel_store.authorize_token_read(
                            locator[len(prefix) :], expected_registry_id=registry_id
                        )
                    except DataChannelAccessError as exc:
                        _fail_execution(
                            exc.code, exc.message, status_code=exc.status_code
                        )
                    if (
                        existing.project_id != str(project_uuid)
                        or existing.job_id != str(job_uuid)
                        or existing.task_id != task_id
                    ):
                        _fail_execution(
                            "grant_scope_mismatch", "输入读取授权不属于当前任务。"
                        )
                    return locator
            parsed_s3 = _extract_s3_bucket_key_version(
                locator, allowed_buckets=allowed_buckets
            )
            try:
                already_remote_safe = check_remote_locator(locator, allow_channel=False)
            except LocatorRejected:
                already_remote_safe = None

            if parsed_s3 is None:
                if already_remote_safe is not None:
                    return already_remote_safe
                if not reachability.model_to_input_ok:
                    _fail_execution(
                        "remote_input_return_path_unavailable",
                        reachability.actionable_guidance
                        or actionable_no_return_path_guidance(
                            endpoint_url, has_ssh_target=has_ssh_target
                        ),
                    )
                _fail_execution(
                    "remote_input_locator_rejected",
                    "禁止向远端推理服务发送本机路径、127.0.0.1 或容器内部地址。",
                )

            bucket, key, version_id = parsed_s3
            if reachability.model_to_input_mode == "direct_url":
                target_host = reachability.target_storage_host
                assert target_host is not None
                params: dict[str, Any] = {"Bucket": bucket, "Key": key}
                if version_id is not None:
                    params["VersionId"] = version_id
                sign_client = getattr(s3_client, "presign_client", s3_client)
                with storage_presigning.ml_storage_host_scope(target_host):
                    resigned = storage_presigning.generate_url(
                        sign_client,
                        "get_object",
                        params=params,
                        expires_in=DEFAULT_GRANT_TTL_SECONDS,
                        audience="ml",
                    )
                return check_remote_locator(resigned, allow_channel=False)

            if reachability.model_to_input_mode == "ssh_data_channel":
                if project_uuid is None:
                    _fail_execution(
                        "remote_input_project_scope_required",
                        "远端受限数据通道要求输入绑定明确的项目作用域。",
                    )
                try:
                    if channel_store is None:
                        return _request_batch_input_url(
                            request, registry_id, route, task_id, parsed_s3
                        )
                    obj_version, sha256_hex, byte_size = _inspect_s3_object_identity(
                        bucket,
                        key,
                        version_id,
                        provenance if len(request.task_inputs) == 1 else None,
                        s3_client=s3_client,
                    )
                    token, _grant, remote_port = channel_store.issue_grant(
                        registry_id=registry_id,
                        expected_channel_epoch=channel_doc["channel_epoch"],
                        project_id=project_uuid,
                        job_id=job_uuid,
                        task_id=task_id,
                        bucket=bucket,
                        object_key=key,
                        object_version=obj_version,
                        content_sha256=sha256_hex,
                        byte_size=byte_size,
                    )
                except DataChannelAccessError as exc:
                    _fail_execution(exc.code, exc.message, status_code=exc.status_code)
                return _grant_url(channel_doc, remote_port, token)

            _fail_execution(
                "remote_input_return_path_unavailable",
                reachability.actionable_guidance
                or actionable_no_return_path_guidance(
                    endpoint_url, has_ssh_target=has_ssh_target
                ),
            )
            raise AssertionError("unreachable")

        rewritten_tasks.append(map_locators(item, _transform_locator))

    return replace(request, task_inputs=tuple(rewritten_tasks))


def backend_has_ssh_target(
    extra_params: Mapping[str, Any] | None,
    *,
    deploy_store=None,
) -> bool:
    inst_id = channel_installation_id(extra_params)
    if not inst_id or _use_channel_api():
        return False
    if deploy_store is None:
        from app.services.plugin_deploy_operations import PluginDeployJobStore

        deploy_store = PluginDeployJobStore(plugin_deploy_operations_directory())
    return deploy_store.ssh_target_for_installation(inst_id) is not None


def prepare_bound_operation_for_backend(
    request: FrozenModelOperation,
    *,
    backend,
    store: InferenceDataChannelStore | None = None,
    s3_client=None,
) -> FrozenModelOperation:
    """Prepare inputs once the exact physical ``backend`` registry row is selected.

    Covers single-image ``predict_test`` / ``interactive_predict``, multi-member pools,
    and retries without minting duplicate grants when already rewritten.
    """
    if backend is None:
        return request
    extra = backend.extra_params if isinstance(backend.extra_params, Mapping) else None
    return rewrite_operation_inputs_for_target(
        request,
        registry_id=backend.id,
        endpoint_url=backend.url,
        extra_params=extra,
        has_ssh_target=backend_has_ssh_target(extra),
        store=store,
        s3_client=s3_client,
    )


class TargetAwareModelExecutionPort(ModelExecutionPort):
    """Wrap a ``ModelExecutionPort`` to prepare per-target remote input URLs or grants.

    Resolves the target backend's network position before dispatch, rewrites platform
    inputs to either a verified target-reachable short-lived URL or a scoped data-channel
    grant, and preserves uncertain outcomes without blind inference replay.
    """

    def __init__(
        self,
        db,
        inner: ModelExecutionPort,
        *,
        store: InferenceDataChannelStore | None = None,
        s3_client=None,
    ) -> None:
        self._db = db
        self._inner = inner
        self._store = store
        self._s3_client = s3_client
        self._dispatched_attempt_keys: set[tuple[str, str]] = set()

    async def _resolve_candidate_backend(self, request: FrozenModelOperation):
        from app.services.inference_topology_data import InferenceTopologyData

        data = InferenceTopologyData(self._db)
        reg_id = request.endpoint_registry_id or request.required_instance_id
        if reg_id is None and request.requested_registry_id is not None:
            pool = await data.pool_for_registry(request.requested_registry_id)
            if pool is None:
                reg_id = request.requested_registry_id
            else:
                members = await data.pool_members(pool.id)
                active = [m for m in members if getattr(m, "enabled", True)]
                if len(active) == 1:
                    reg_id = active[0].registry_id
        elif reg_id is None and request.requested_pool_id is not None:
            members = await data.pool_members(request.requested_pool_id)
            active = [m for m in members if getattr(m, "enabled", True)]
            if len(active) == 1:
                reg_id = active[0].registry_id
        if reg_id is None:
            return None, False
        backend = await data.registry_facts(reg_id)
        if backend is None:
            return None, False
        extra = (
            backend.extra_params if isinstance(backend.extra_params, Mapping) else None
        )
        return backend, backend_has_ssh_target(extra)

    async def execute(
        self,
        request: FrozenModelOperation,
        *,
        before_dispatch: DispatchBoundary | None = None,
    ) -> ModelOperationResult:
        dispatch_key = (
            str(request.route_owner or ""),
            ",".join(str(item.get("id")) for item in request.task_inputs),
        )
        if dispatch_key[0] and dispatch_key in self._dispatched_attempt_keys:
            raise ModelExecutionError(
                ExecutionFailure(
                    request_id=request.request_id,
                    kind="uncertain",
                    code="duplicate_dispatch_prevented",
                    status_code=409,
                    detail={
                        "reason": "duplicate_dispatch_prevented",
                        "message": "同一派发作用域已执行或结果未知，拒绝盲目重放远端推理请求。",
                    },
                    uncertain=True,
                )
            )

        prepared = request
        if not _use_channel_api():
            backend, has_ssh = await self._resolve_candidate_backend(request)
            if backend is not None:
                prepared = rewrite_operation_inputs_for_target(
                    request,
                    registry_id=backend.id,
                    endpoint_url=backend.url,
                    extra_params=(
                        backend.extra_params
                        if isinstance(backend.extra_params, Mapping)
                        else None
                    ),
                    has_ssh_target=has_ssh,
                    store=self._store,
                    s3_client=self._s3_client,
                )

        async def _guarded_boundary(dispatch: ModelExecutionDispatch) -> None:
            if dispatch_key[0]:
                self._dispatched_attempt_keys.add(dispatch_key)
            if before_dispatch is not None:
                await before_dispatch(dispatch)

        return await self._inner.execute(prepared, before_dispatch=_guarded_boundary)
