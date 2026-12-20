"""Target-scoped reachability, restricted data grants, resumable transfers, and manifest sync for remote training."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import tempfile
from typing import Any, Literal
from urllib.parse import urlsplit
import uuid

from fastapi import HTTPException
from yoao_inference.input_locators import classify_host

from app.config import settings
from app.services import storage_access, storage_presigning
from app.services import training_dataset_bridge as dataset_bridge
from app.services import training_dataset_storage
from app.services import training_preview_data as preview_data
from app.services import training_preview_storage
from app.services import training_run_data as run_data
from app.services import training_run_storage
from app.services import training_storage_io as storage_io
from app.services.plugin_deploy_operations import plugin_deploy_operations_directory
from app.services.training_saved_io import TrainingSavedIO

TrainingTransportMode = Literal[
    "colocated", "direct_url", "ssh_data_channel", "blocked"
]
GrantDirection = Literal["read", "write"]
GrantPurpose = Literal["training", "preview"]
OwnerPurpose = Literal["training-dataset", "training-run", "training-preview"]

TRAINING_INPUT_CHANNEL_PREFIX = "/training-data/inputs/"
TRAINING_UPLOAD_CHANNEL_PREFIX = "/training-data/uploads/"

DEFAULT_CHANNEL_TTL_SECONDS = 3600
MAX_CHANNEL_TTL_SECONDS = 86400
DEFAULT_GRANT_TTL_SECONDS = 300
MAX_GRANT_TTL_SECONDS = 600
MAX_PREVIEW_UPLOAD_TTL_SECONDS = 60
STREAM_CHUNK_BYTES = 64 * 1024

_NODE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")
_CONTENT_RANGE_RE = re.compile(r"^bytes (\d+)-(\d+)/(\d+)$")


def _utc_now() -> datetime:
    return datetime.now(UTC)


def _iso(dt: datetime | None) -> str | None:
    return None if dt is None else dt.astimezone(UTC).isoformat()


def _parse_iso(raw: Any) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        parsed = datetime.fromisoformat(raw.strip())
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=UTC)


def _sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _training_channel_is_active_and_usable(
    channel: Mapping[str, Any] | None,
) -> tuple[bool, str]:
    """Require an active forwarder, verified consumer byte probe, and verified control return path."""
    if not isinstance(channel, Mapping):
        return False, "远端训练受限通道未建立。"
    state = str(channel.get("state") or "")
    if state == "revoked":
        return False, "远端训练受限通道已被撤销。"
    if state == "expired":
        return False, "远端训练受限通道授权已过期。"
    if state == "connecting":
        return False, "远端训练受限通道正在建立并等待控制与数据探测。"
    if state != "connected":
        return (
            False,
            "远端训练受限通道仅已授权或已断开，尚无活跃转发进程，不能视为可领取或可传输。",
        )
    pid = channel.get("forwarder_pid")
    if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 1:
        return (
            False,
            "远端训练受限通道缺少活跃转发进程（forwarder_pid），无法签发数据授权。",
        )
    if channel.get("control_path_verified") is not True:
        return (
            False,
            "仅有数据下载通道或尚未验证受限控制回程（TRAINING_API_URL），不能视为可训练。",
        )
    if channel.get("consumer_probe_ok") is not True:
        return (
            False,
            "远端训练通道尚未在执行器网络命名空间完成授权字节探测。",
        )
    return True, "ok"


def _validate_node_id(node_id: str) -> str:
    cleaned = str(node_id or "").strip().lower()
    if not _NODE_ID_RE.fullmatch(cleaned):
        raise TrainingChannelError(
            "invalid_training_node_id",
            "无效的训练节点标识。",
            status_code=422,
        )
    return cleaned


def extract_node_id(resource_id: str | None) -> str:
    raw = str(resource_id or "").strip()
    if "/" in raw:
        return raw.split("/", 1)[0].strip().lower()
    return raw.lower() or settings.training_node_id.strip().lower()


def training_channels_directory(base_dir: str | Path | None = None) -> Path:
    root = (
        Path(base_dir)
        if base_dir is not None
        else Path(plugin_deploy_operations_directory())
    )
    return root / "training-data-channels"


class TrainingChannelError(RuntimeError):
    def __init__(
        self,
        code: str,
        message: str,
        *,
        status_code: int = 403,
        guidance: str | None = None,
        headers: dict[str, str] | None = None,
    ) -> None:
        self.code = code
        self.message = message
        self.status_code = status_code
        self.guidance = guidance
        self.headers = dict(headers or {})
        super().__init__(message)

    def to_http_exception(self) -> HTTPException:
        detail: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.guidance:
            detail["guidance"] = self.guidance
        return HTTPException(
            status_code=self.status_code,
            detail=detail,
            headers=self.headers or None,
        )


@dataclass(frozen=True, slots=True)
class TrainingTransportResolution:
    node_id: str
    resource_id: str
    mode: TrainingTransportMode
    target_storage_host: str | None = None
    remote_bind_port: int | None = None
    channel_epoch: int | None = None
    detail: str = ""
    guidance: str | None = None


@dataclass(frozen=True, slots=True)
class TrainingDataGrant:
    grant_id: str
    token_sha256: str
    direction: GrantDirection
    purpose: GrantPurpose
    node_id: str
    resource_id: str
    channel_epoch: int
    project_id: str
    subject_id: str
    lease_fence_epoch: int
    owner_purpose: OwnerPurpose
    owner_id: str
    artifact_name: str
    bucket: str
    object_key: str
    content_sha256: str
    size_bytes: int
    metadata: dict[str, str]
    expires_at: datetime
    created_at: datetime
    revoked_at: datetime | None = None
    confirmed_at: datetime | None = None
    bytes_transferred: int = 0
    transfer_count: int = 0

    def to_record(self) -> dict[str, Any]:
        return {
            "grant_id": self.grant_id,
            "token_sha256": self.token_sha256,
            "direction": self.direction,
            "purpose": self.purpose,
            "node_id": self.node_id,
            "resource_id": self.resource_id,
            "channel_epoch": self.channel_epoch,
            "project_id": self.project_id,
            "subject_id": self.subject_id,
            "lease_fence_epoch": self.lease_fence_epoch,
            "owner_purpose": self.owner_purpose,
            "owner_id": self.owner_id,
            "artifact_name": self.artifact_name,
            "bucket": self.bucket,
            "object_key": self.object_key,
            "content_sha256": self.content_sha256,
            "size_bytes": self.size_bytes,
            "metadata": dict(self.metadata),
            "expires_at": _iso(self.expires_at),
            "created_at": _iso(self.created_at),
            "revoked_at": _iso(self.revoked_at),
            "confirmed_at": _iso(self.confirmed_at),
            "bytes_transferred": self.bytes_transferred,
            "transfer_count": self.transfer_count,
        }

    @classmethod
    def from_record(cls, raw: Mapping[str, Any]) -> TrainingDataGrant:
        expires_at = _parse_iso(raw.get("expires_at"))
        created_at = _parse_iso(raw.get("created_at"))
        if expires_at is None or created_at is None:
            raise ValueError("Invalid training data grant timestamps")
        raw_meta = raw.get("metadata")
        meta = (
            {str(k): str(v) for k, v in raw_meta.items()}
            if isinstance(raw_meta, Mapping)
            else {}
        )
        return cls(
            grant_id=str(raw["grant_id"]),
            token_sha256=str(raw["token_sha256"]),
            direction="write" if raw.get("direction") == "write" else "read",
            purpose="preview" if raw.get("purpose") == "preview" else "training",
            node_id=str(raw["node_id"]),
            resource_id=str(raw["resource_id"]),
            channel_epoch=int(raw.get("channel_epoch") or 1),
            project_id=str(raw["project_id"]),
            subject_id=str(raw["subject_id"]),
            lease_fence_epoch=int(raw.get("lease_fence_epoch") or 0),
            owner_purpose=raw["owner_purpose"],
            owner_id=str(raw["owner_id"]),
            artifact_name=str(raw.get("artifact_name") or ""),
            bucket=str(raw["bucket"]),
            object_key=str(raw["object_key"]),
            content_sha256=str(raw["content_sha256"]).lower(),
            size_bytes=int(raw["size_bytes"]),
            metadata=meta,
            expires_at=expires_at,
            created_at=created_at,
            revoked_at=_parse_iso(raw.get("revoked_at")),
            confirmed_at=_parse_iso(raw.get("confirmed_at")),
            bytes_transferred=int(raw.get("bytes_transferred") or 0),
            transfer_count=int(raw.get("transfer_count") or 0),
        )


class TrainingRemoteChannelStore:
    """Private file-backed state for remote training channels, grants, and resumable upload staging."""

    def __init__(self, directory: str | Path | None = None) -> None:
        self.root = (
            Path(directory) if directory is not None else training_channels_directory()
        )
        self.channels_dir = self.root / "channels"
        self.grants_dir = self.root / "grants"
        self.uploads_dir = self.root / "uploads"
        self.checkpoints_dir = self.root / "checkpoints"

    def _ensure_private_dir(self, target: Path) -> None:
        target.mkdir(parents=True, exist_ok=True, mode=0o700)
        if target.is_symlink():
            raise RuntimeError(
                f"Refusing symlinked training channel directory: {target}"
            )
        try:
            os.chmod(target, 0o700)
        except OSError:
            pass

    def prepare(self) -> None:
        self._ensure_private_dir(self.root)
        self._ensure_private_dir(self.channels_dir)
        self._ensure_private_dir(self.grants_dir)
        self._ensure_private_dir(self.uploads_dir)
        self._ensure_private_dir(self.checkpoints_dir)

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

    class _AsyncLockContext:
        def __init__(self, path: Path) -> None:
            self._path = path
            self._fd: int | None = None

        async def __aenter__(self):
            self._fd = os.open(
                self._path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600
            )
            while True:
                try:
                    fcntl.flock(self._fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    return self
                except OSError as exc:
                    if exc.errno not in {errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK}:
                        os.close(self._fd)
                        self._fd = None
                        raise
                    await asyncio.sleep(0.01)

        async def __aexit__(self, *_exc) -> None:
            if self._fd is not None:
                try:
                    fcntl.flock(self._fd, fcntl.LOCK_UN)
                finally:
                    os.close(self._fd)
                    self._fd = None

    def lock(self) -> _LockContext:
        self.prepare()
        return self._LockContext(self.root / "state.lock")

    def upload_lock(self, grant_id: str) -> _LockContext:
        self.prepare()
        cleaned = str(uuid.UUID(str(grant_id)))
        return self._LockContext(self.uploads_dir / f"{cleaned}.lock")

    def async_upload_lock(self, grant_id: str) -> _AsyncLockContext:
        self.prepare()
        cleaned = str(uuid.UUID(str(grant_id)))
        return self._AsyncLockContext(self.uploads_dir / f"{cleaned}.lock")

    def upload_part_path(self, grant_id: str) -> Path:
        self.prepare()
        cleaned = str(uuid.UUID(str(grant_id)))
        return self.uploads_dir / f"{cleaned}.part"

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

    def _channel_path(self, node_id: str) -> Path:
        cleaned = _validate_node_id(node_id)
        return self.channels_dir / f"{cleaned}.json"

    def _grant_path(self, token_sha256: str) -> Path:
        if len(token_sha256) != 64 or any(
            ch not in "0123456789abcdef" for ch in token_sha256
        ):
            raise TrainingChannelError(
                "grant_unauthorized", "无效的训练数据授权凭据。", status_code=403
            )
        return self.grants_dir / f"{token_sha256}.json"

    def get_channel(self, node_id: str) -> dict[str, Any] | None:
        return self._read_json(self._channel_path(node_id))

    def list_channels(self) -> dict[str, dict[str, Any]]:
        if not self.channels_dir.is_dir():
            return {}
        out: dict[str, dict[str, Any]] = {}
        for item in sorted(self.channels_dir.glob("*.json")):
            doc = self._read_json(item)
            if doc and isinstance(doc.get("node_id"), str):
                out[doc["node_id"]] = doc
        return out

    def configure_direct_storage_host(
        self,
        node_id: str,
        *,
        target_storage_host: str | None,
        remote_node: bool = True,
    ) -> dict[str, Any]:
        cleaned_node = _validate_node_id(node_id)
        cleaned = (target_storage_host or "").strip() or None
        if cleaned is not None:
            parsed = urlsplit(cleaned if "://" in cleaned else f"http://{cleaned}")
            if (
                not parsed.hostname
                or parsed.path not in {"", "/"}
                or parsed.query
                or parsed.fragment
                or classify_host(parsed.hostname) != "addressable"
            ):
                raise TrainingChannelError(
                    "invalid_target_storage_host",
                    "目标可达存储地址必须是非回环、非容器内部域名的 host:port。",
                    status_code=422,
                )
            cleaned = parsed.netloc
        with self.lock():
            current = self.get_channel(cleaned_node) or {
                "node_id": cleaned_node,
                "channel_epoch": 1,
                "state": "disconnected",
            }
            current["target_storage_host"] = cleaned
            current["remote_node"] = bool(remote_node)
            current["updated_at"] = _iso(_utc_now())
            self._write_atomic(self._channel_path(cleaned_node), current)
            return current

    def authorize_channel(
        self,
        node_id: str,
        *,
        remote_bind_port: int,
        ttl_seconds: int = DEFAULT_CHANNEL_TTL_SECONDS,
        ssh_host: str | None = None,
        ssh_port: int | None = None,
        ssh_username: str | None = None,
        expected_host_key_fingerprint: str | None = None,
        forwarder_pid: int | None = None,
        consumer_probe_ok: bool | None = None,
        control_path_verified: bool | None = None,
        owner_runner_id: str | None = None,
    ) -> dict[str, Any]:
        cleaned_node = _validate_node_id(node_id)
        if (
            isinstance(remote_bind_port, bool)
            or not isinstance(remote_bind_port, int)
            or not (1024 <= remote_bind_port <= 65535)
        ):
            raise TrainingChannelError(
                "invalid_remote_bind_port",
                "受限训练转发端口必须在 1024..65535 之间。",
                status_code=422,
            )
        bounded_ttl = max(60, min(int(ttl_seconds), MAX_CHANNEL_TTL_SECONDS))
        now = _utc_now()
        expires_at = now + timedelta(seconds=bounded_ttl)
        with self.lock():
            prev = self.get_channel(cleaned_node) or {}
            epoch = int(prev.get("channel_epoch") or 0) + 1
            has_live_forwarder = isinstance(forwarder_pid, int) and forwarder_pid > 1
            eff_probe_ok = (
                bool(consumer_probe_ok)
                if consumer_probe_ok is not None
                else bool(has_live_forwarder)
            )
            eff_control_ok = (
                bool(control_path_verified)
                if control_path_verified is not None
                else bool(has_live_forwarder)
            )
            initial_state = (
                "connected"
                if (has_live_forwarder and eff_probe_ok and eff_control_ok)
                else "authorized"
            )
            record: dict[str, Any] = {
                "node_id": cleaned_node,
                "remote_node": True,
                "channel_epoch": epoch,
                "state": initial_state,
                "remote_bind_host": "127.0.0.1",
                "remote_bind_port": remote_bind_port,
                "target_storage_host": prev.get("target_storage_host"),
                "ssh_host": ssh_host or prev.get("ssh_host"),
                "ssh_port": ssh_port or prev.get("ssh_port"),
                "ssh_username": ssh_username or prev.get("ssh_username"),
                "expected_host_key_fingerprint": (
                    expected_host_key_fingerprint
                    or prev.get("expected_host_key_fingerprint")
                ),
                "forwarder_pid": forwarder_pid if has_live_forwarder else None,
                "consumer_probe_ok": eff_probe_ok,
                "control_path_verified": eff_control_ok,
                "owner_runner_id": owner_runner_id or prev.get("owner_runner_id"),
                "authorized_at": _iso(now),
                "expires_at": _iso(expires_at),
                "disconnected_at": None,
                "disconnect_requested_at": None,
                "disconnect_reason": None,
                "updated_at": _iso(now),
                "last_heartbeat_at": _iso(now) if has_live_forwarder else None,
            }
            self._write_atomic(self._channel_path(cleaned_node), record)
            return record

    def update_forwarder_state(
        self,
        node_id: str,
        *,
        channel_epoch: int,
        state: Literal["connecting", "connected", "disconnected", "expired", "revoked"],
        forwarder_pid: int | None = None,
        reason: str | None = None,
        consumer_probe_ok: bool | None = None,
        control_path_verified: bool | None = None,
        owner_runner_id: str | None = None,
    ) -> dict[str, Any] | None:
        cleaned_node = _validate_node_id(node_id)
        now = _utc_now()
        with self.lock():
            current = self.get_channel(cleaned_node)
            if current is None or int(current.get("channel_epoch") or 0) != int(
                channel_epoch
            ):
                return current
            current["state"] = state
            current["updated_at"] = _iso(now)
            if owner_runner_id:
                current["owner_runner_id"] = owner_runner_id
            if state == "connected":
                current["forwarder_pid"] = forwarder_pid
                current["last_heartbeat_at"] = _iso(now)
                live_ok = isinstance(forwarder_pid, int) and forwarder_pid > 1
                current["consumer_probe_ok"] = (
                    bool(consumer_probe_ok)
                    if consumer_probe_ok is not None
                    else live_ok
                )
                current["control_path_verified"] = (
                    bool(control_path_verified)
                    if control_path_verified is not None
                    else live_ok
                )
            elif state == "connecting":
                current["forwarder_pid"] = forwarder_pid
                current["consumer_probe_ok"] = False
                current["control_path_verified"] = False
            else:
                current["forwarder_pid"] = None
                current["consumer_probe_ok"] = False
                current["control_path_verified"] = False
                current["disconnected_at"] = _iso(now)
                current["disconnect_reason"] = reason or "forwarder_closed"
            self._write_atomic(self._channel_path(cleaned_node), current)
            return current

    def disconnect_channel(
        self, node_id: str, *, reason: str = "operator_disconnected"
    ) -> dict[str, Any]:
        cleaned_node = _validate_node_id(node_id)
        now = _utc_now()
        with self.lock():
            current = self.get_channel(cleaned_node) or {
                "node_id": cleaned_node,
                "remote_node": True,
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
            current["control_path_verified"] = False
            current["disconnected_at"] = _iso(now)
            current["disconnect_requested_at"] = _iso(now)
            current["disconnect_reason"] = reason
            current["updated_at"] = _iso(now)
            self._write_atomic(self._channel_path(cleaned_node), current)
            revoked = 0
            if self.grants_dir.is_dir():
                for path in self.grants_dir.glob("*.json"):
                    raw = self._read_json(path)
                    if (
                        raw
                        and raw.get("node_id") == cleaned_node
                        and raw.get("revoked_at") is None
                    ):
                        raw["revoked_at"] = _iso(now)
                        self._write_atomic(path, raw)
                        revoked += 1
                        gid = raw.get("grant_id")
                        if isinstance(gid, str):
                            try:
                                self.upload_part_path(gid).unlink(missing_ok=True)
                            except (OSError, ValueError):
                                pass
        return {**current, "revoked_grants": revoked}

    def issue_grant(
        self,
        *,
        direction: GrantDirection,
        purpose: GrantPurpose,
        node_id: str,
        resource_id: str,
        project_id: str | uuid.UUID,
        subject_id: str | uuid.UUID,
        lease_fence_epoch: int,
        owner_purpose: OwnerPurpose,
        owner_id: str | uuid.UUID,
        artifact_name: str,
        bucket: str,
        object_key: str,
        content_sha256: str,
        size_bytes: int,
        metadata: Mapping[str, str] | None = None,
        ttl_seconds: int = DEFAULT_GRANT_TTL_SECONDS,
    ) -> tuple[str, TrainingDataGrant, int]:
        cleaned_node = _validate_node_id(node_id)
        proj_key = str(uuid.UUID(str(project_id)))
        subj_key = str(uuid.UUID(str(subject_id)))
        own_key = str(uuid.UUID(str(owner_id)))
        cleaned_sha = str(content_sha256 or "").strip().lower()
        if (
            not bucket
            or not object_key
            or len(cleaned_sha) != 64
            or any(ch not in "0123456789abcdef" for ch in cleaned_sha)
            or not isinstance(size_bytes, int)
            or size_bytes <= 0
        ):
            raise TrainingChannelError(
                "invalid_training_grant_binding",
                "远端训练数据授权缺少有效的对象路径、大小或 SHA-256 摘要绑定。",
                status_code=422,
            )
        now = _utc_now()
        with self.lock():
            channel = self.get_channel(cleaned_node)
            if channel is None:
                raise TrainingChannelError(
                    "training_channel_disconnected",
                    "远端训练受限数据通道未连接或已断开，无法签发数据授权。",
                    status_code=409,
                )
            channel_exp = _parse_iso(channel.get("expires_at"))
            if channel_exp is None or channel_exp <= now:
                channel["state"] = "expired"
                self._write_atomic(self._channel_path(cleaned_node), channel)
                raise TrainingChannelError(
                    "training_channel_expired",
                    "远端训练受限数据通道授权已过期，请重新建立受限通道。",
                    status_code=409,
                )
            usable, reason_msg = _training_channel_is_active_and_usable(channel)
            if not usable:
                raise TrainingChannelError(
                    "training_channel_not_connected"
                    if channel.get("state") in {"authorized", "connecting", "ready"}
                    else "training_channel_disconnected",
                    reason_msg,
                    status_code=409,
                )
            remote_port = int(channel["remote_bind_port"])
            max_ttl = (
                MAX_PREVIEW_UPLOAD_TTL_SECONDS
                if (direction == "write" and purpose == "preview")
                else MAX_GRANT_TTL_SECONDS
            )
            bounded_ttl = max(1, min(int(ttl_seconds), max_ttl))
            expires_at = min(channel_exp, now + timedelta(seconds=bounded_ttl))
            token = secrets.token_urlsafe(32)
            token_hash = _sha256_hex(token)
            grant = TrainingDataGrant(
                grant_id=str(uuid.uuid4()),
                token_sha256=token_hash,
                direction=direction,
                purpose=purpose,
                node_id=cleaned_node,
                resource_id=str(resource_id),
                channel_epoch=int(channel.get("channel_epoch") or 1),
                project_id=proj_key,
                subject_id=subj_key,
                lease_fence_epoch=int(lease_fence_epoch),
                owner_purpose=owner_purpose,
                owner_id=own_key,
                artifact_name=str(artifact_name),
                bucket=bucket,
                object_key=object_key,
                content_sha256=cleaned_sha,
                size_bytes=int(size_bytes),
                metadata={str(k): str(v) for k, v in (metadata or {}).items()},
                expires_at=expires_at,
                created_at=now,
            )
            self._write_atomic(self._grant_path(token_hash), grant.to_record())
            return token, grant, remote_port

    def authorize_grant_token(
        self,
        token: str,
        *,
        expected_direction: GrantDirection,
        identity: Any | None = None,
    ) -> TrainingDataGrant:
        if not isinstance(token, str) or not (16 <= len(token) <= 128):
            raise TrainingChannelError(
                "grant_unauthorized", "训练数据授权令牌无效。", status_code=403
            )
        token_hash = _sha256_hex(token)
        now = _utc_now()
        with self.lock():
            raw = self._read_json(self._grant_path(token_hash))
            if raw is None:
                raise TrainingChannelError(
                    "grant_unauthorized",
                    "训练数据授权令牌不存在或未授权。",
                    status_code=403,
                )
            grant = TrainingDataGrant.from_record(raw)
            if grant.direction != expected_direction:
                raise TrainingChannelError(
                    "grant_direction_mismatch",
                    "训练数据授权令牌用途方向不匹配。",
                    status_code=403,
                )
            if identity is not None and getattr(identity, "scoped", False):
                if getattr(identity, "purpose", None) != grant.purpose:
                    raise TrainingChannelError(
                        "grant_purpose_mismatch",
                        "槽位凭据用途与训练数据授权不匹配。",
                        status_code=403,
                    )
                if not identity.allows_resource(grant.resource_id):
                    raise TrainingChannelError(
                        "grant_slot_mismatch",
                        "槽位凭据禁止跨槽或跨节点访问训练数据授权。",
                        status_code=403,
                    )
            channel = self.get_channel(grant.node_id)
            usable, _reason_msg = (
                _training_channel_is_active_and_usable(channel)
                if channel is not None
                else (False, "")
            )
            if (
                channel is None
                or not usable
                or int(channel.get("channel_epoch") or 0) != grant.channel_epoch
            ):
                raise TrainingChannelError(
                    "training_channel_disconnected",
                    "远端训练受限数据通道已断开或无活跃转发进程，数据授权立即失效。",
                    status_code=403,
                )
            channel_exp = _parse_iso(channel.get("expires_at"))
            if channel_exp is None or channel_exp <= now:
                raise TrainingChannelError(
                    "training_channel_expired",
                    "远端训练受限数据通道授权已过期。",
                    status_code=403,
                )
            if grant.revoked_at is not None:
                raise TrainingChannelError(
                    "grant_revoked", "训练数据授权已被撤销。", status_code=403
                )
            if grant.expires_at <= now:
                raise TrainingChannelError(
                    "grant_expired", "训练数据授权已过期。", status_code=403
                )
            return grant

    def record_grant_transfer(
        self, token: str, byte_count: int, *, confirmed: bool = False
    ) -> None:
        token_hash = _sha256_hex(token)
        now = _utc_now()
        with self.lock():
            path = self._grant_path(token_hash)
            raw = self._read_json(path)
            if raw is None:
                return
            raw["bytes_transferred"] = int(raw.get("bytes_transferred") or 0) + int(
                byte_count
            )
            raw["transfer_count"] = int(raw.get("transfer_count") or 0) + 1
            if confirmed and raw.get("confirmed_at") is None:
                raw["confirmed_at"] = _iso(now)
            self._write_atomic(path, raw)

    def record_attempt_checkpoint(
        self, attempt_id: str | uuid.UUID, spec: Mapping[str, Any]
    ) -> None:
        key = str(uuid.UUID(str(attempt_id)))
        target = self.checkpoints_dir / f"{key}.json"
        with self.lock():
            doc = self._read_json(target) or {"attempt_id": key, "items": {}}
            items = dict(doc.get("items") or {})
            items[str(spec["name"])] = dict(spec)
            doc["items"] = items
            doc["updated_at"] = _iso(_utc_now())
            self._write_atomic(target, doc)

    def list_attempt_checkpoints(
        self, attempt_id: str | uuid.UUID
    ) -> list[dict[str, Any]]:
        key = str(uuid.UUID(str(attempt_id)))
        doc = self._read_json(self.checkpoints_dir / f"{key}.json")
        if not doc or not isinstance(doc.get("items"), Mapping):
            return []
        items = [dict(v) for v in doc["items"].values() if isinstance(v, Mapping)]
        items.sort(
            key=lambda item: (int(item.get("epoch") or 0), str(item.get("name") or "")),
            reverse=True,
        )
        return items


_default_store_override: TrainingRemoteChannelStore | None = None


def get_training_channel_store() -> TrainingRemoteChannelStore:
    if _default_store_override is not None:
        return _default_store_override
    return TrainingRemoteChannelStore()


def set_training_channel_store_override(
    store: TrainingRemoteChannelStore | None,
) -> None:
    global _default_store_override
    _default_store_override = store


def check_remote_training_locator(
    url: str,
    *,
    allow_channel: bool,
    channel_port: int | None = None,
) -> str:
    """Fail closed if a download/upload URL points to loopback, container DNS, or local paths."""
    try:
        parts = urlsplit(url)
        host = parts.hostname
        port = parts.port
    except ValueError:
        raise TrainingChannelError(
            "invalid_remote_locator",
            "禁止向远端执行器签发非法数据地址。",
            status_code=422,
        ) from None
    if parts.scheme not in {"http", "https"} or not host:
        raise TrainingChannelError(
            "local_locator_rejected",
            "禁止向远端执行器下发本地文件路径或非 HTTP(S) 地址。",
            status_code=422,
        )
    host_class = classify_host(host)
    if host_class == "addressable":
        return url
    if (
        allow_channel
        and host_class == "loopback"
        and parts.path.startswith(
            (TRAINING_INPUT_CHANNEL_PREFIX, TRAINING_UPLOAD_CHANNEL_PREFIX)
        )
        and not parts.query
        and (channel_port is None or port == channel_port)
    ):
        return url
    raise TrainingChannelError(
        f"remote_{host_class}_locator_rejected",
        f"禁止向远端训练执行器下发不可达的 {host_class} 存储地址（{parts.scheme}://{parts.netloc}）。",
        status_code=409,
    )


def resolve_effective_training_storage_host(
    channel_doc: Mapping[str, Any] | None,
    *,
    owner_endpoint_url: str | None = None,
) -> str | None:
    candidates = [
        (channel_doc or {}).get("target_storage_host"),
        settings.ml_backend_storage_host,
    ]
    for candidate in candidates:
        if not isinstance(candidate, str) or not candidate.strip():
            continue
        raw = candidate.strip()
        parsed = urlsplit(raw if "://" in raw else f"http://{raw}")
        if parsed.hostname and classify_host(parsed.hostname) == "addressable":
            return parsed.netloc
    if isinstance(owner_endpoint_url, str) and owner_endpoint_url.strip():
        parsed = urlsplit(owner_endpoint_url.strip())
        if parsed.hostname and classify_host(parsed.hostname) == "addressable":
            return parsed.netloc
    return None


def actionable_training_channel_guidance(node_id: str, *, has_ssh_target: bool) -> str:
    base = (
        f"远端训练节点 ({node_id}) 没有可用的样本读取与产物回传路径"
        "（平台拒绝把 127.0.0.1、容器域名或本地路径交给远端训练执行器）。"
    )
    if has_ssh_target:
        return (
            base
            + "请为该训练节点配置远端可达的对象存储地址（target_storage_host / ML_BACKEND_STORAGE_HOST），"
            "或通过仅出站 SSH 建立受限训练控制与数据转发通道。"
        )
    return (
        base
        + "请配置远端训练节点可达的对象存储地址（target_storage_host 或 ML_BACKEND_STORAGE_HOST），"
        "或登记节点 SSH 目标并开启受限训练控制与数据通道。"
    )


def resolve_resource_transport(
    resource_id: str | None,
    *,
    owner_endpoint_url: str | None = None,
    store: TrainingRemoteChannelStore | None = None,
    registry: Any | None = None,
) -> TrainingTransportResolution:
    from app.services.training_node_registry import TrainingNodeRegistry

    effective_resource = str(resource_id or "").strip()
    node_id = extract_node_id(effective_resource)
    active_store = store or get_training_channel_store()
    active_registry = registry or TrainingNodeRegistry()

    node = None
    try:
        node = active_registry.get_node(node_id)
    except Exception:
        node = None
    channel_doc = None
    try:
        channel_doc = active_store.get_channel(node_id)
    except TrainingChannelError:
        channel_doc = None

    is_remote = False
    has_ssh_target = False
    if node is not None:
        has_ssh_target = (
            bool(node.get("ssh_target")) or node.get("install_mode") == "ssh"
        )
        if node.get("install_mode") != "local" and classify_host(
            str(node.get("host") or "")
        ) not in {"loopback", "container"}:
            is_remote = True
    if channel_doc is not None and bool(channel_doc.get("remote_node")):
        is_remote = True
        if channel_doc.get("ssh_host"):
            has_ssh_target = True

    if not is_remote:
        return TrainingTransportResolution(
            node_id=node_id,
            resource_id=effective_resource,
            mode="colocated",
            detail="训练执行器与平台同机或同容器网络，使用内部存储传输。",
        )

    now = _utc_now()
    if channel_doc is not None:
        exp = _parse_iso(channel_doc.get("expires_at"))
        port = channel_doc.get("remote_bind_port")
        usable, _unusable_reason = _training_channel_is_active_and_usable(channel_doc)
        if usable and exp is not None and exp > now and port:
            return TrainingTransportResolution(
                node_id=node_id,
                resource_id=effective_resource,
                mode="ssh_data_channel",
                remote_bind_port=int(port),
                channel_epoch=int(channel_doc.get("channel_epoch") or 1),
                detail=f"使用仅出站 SSH 受限训练通道（远端 127.0.0.1:{int(port)}，控制与数据均已核验）。",
            )

    storage_host = resolve_effective_training_storage_host(
        channel_doc, owner_endpoint_url=owner_endpoint_url
    )
    if storage_host:
        return TrainingTransportResolution(
            node_id=node_id,
            resource_id=effective_resource,
            mode="direct_url",
            target_storage_host=storage_host,
            detail=f"双向可达：使用目标可达存储地址 {storage_host} 签发短期读写 URL。",
        )

    guidance = actionable_training_channel_guidance(
        node_id, has_ssh_target=has_ssh_target
    )
    return TrainingTransportResolution(
        node_id=node_id,
        resource_id=effective_resource,
        mode="blocked",
        detail="未配置远端可达存储地址，且受限 SSH 训练通道未连接或已过期。",
        guidance=guidance,
    )


def ensure_transport_reachable(resolution: TrainingTransportResolution) -> None:
    if resolution.mode == "blocked":
        raise TrainingChannelError(
            "remote_training_return_path_unavailable",
            resolution.detail,
            status_code=409,
            guidance=resolution.guidance,
        ).to_http_exception()


async def sign_executor_download_url(
    db,
    *,
    resolution: TrainingTransportResolution,
    purpose: GrantPurpose,
    project_id: uuid.UUID,
    subject_id: uuid.UUID,
    lease_fence_epoch: int,
    owner,
    owner_purpose: OwnerPurpose,
    owner_id: uuid.UUID,
    artifact_name: str,
    object_key: str,
    sha256: str,
    size_bytes: int | None,
    expires_in: int = 600,
    colocated_signer=None,
    store: TrainingRemoteChannelStore | None = None,
) -> str:
    if resolution.mode == "blocked":
        raise TrainingChannelError(
            "remote_training_return_path_unavailable",
            resolution.detail,
            status_code=409,
            guidance=resolution.guidance,
        ).to_http_exception()

    effective_expires_in = max(1, min(int(expires_in), MAX_GRANT_TTL_SECONDS))
    if resolution.mode == "ssh_data_channel":
        if size_bytes is None or int(size_bytes) <= 0:
            size_bytes = await storage_io.read(
                db,
                owner,
                "training_channel_head",
                lambda transport: int(
                    storage_io.head_object(transport, owner.bucket, object_key)[
                        "ContentLength"
                    ]
                ),
                object_key=object_key,
                sha256=sha256,
                size_bytes=None,
            )
        active_store = store or get_training_channel_store()
        try:
            token, _grant, remote_port = active_store.issue_grant(
                direction="read",
                purpose=purpose,
                node_id=resolution.node_id,
                resource_id=resolution.resource_id,
                project_id=project_id,
                subject_id=subject_id,
                lease_fence_epoch=lease_fence_epoch,
                owner_purpose=owner_purpose,
                owner_id=owner_id,
                artifact_name=artifact_name,
                bucket=owner.bucket,
                object_key=object_key,
                content_sha256=sha256,
                size_bytes=int(size_bytes),
                ttl_seconds=effective_expires_in,
            )
        except TrainingChannelError as exc:
            raise exc.to_http_exception() from None
        url = f"http://127.0.0.1:{remote_port}{TRAINING_INPUT_CHANNEL_PREFIX}{token}"
        return check_remote_training_locator(
            url, allow_channel=True, channel_port=remote_port
        )

    io_purpose = (
        "training_preview_assignment" if purpose == "preview" else "training_assignment"
    )
    if resolution.mode == "direct_url":
        target_host = resolution.target_storage_host

        def _sign_direct(transport) -> str:
            with storage_presigning.ml_storage_host_scope(target_host):
                return storage_io.sign_download(
                    transport,
                    object_key,
                    bucket=owner.bucket,
                    expires_in=effective_expires_in,
                    align=False,
                    audience="ml",
                )

        signed = await storage_io.read(
            db,
            owner,
            io_purpose,
            _sign_direct,
            object_key=object_key,
            sha256=sha256,
            size_bytes=size_bytes,
        )
        try:
            return check_remote_training_locator(signed, allow_channel=False)
        except TrainingChannelError as exc:
            raise exc.to_http_exception() from None

    if colocated_signer is not None:
        return await storage_io.read(
            db,
            owner,
            io_purpose,
            lambda transport: colocated_signer(transport),
            object_key=object_key,
            sha256=sha256,
            size_bytes=size_bytes,
        )
    return await storage_io.read(
        db,
        owner,
        io_purpose,
        lambda transport: storage_io.sign_download(
            transport,
            object_key,
            bucket=owner.bucket,
            expires_in=effective_expires_in,
            align=False,
            audience="internal",
        ),
        object_key=object_key,
        sha256=sha256,
        size_bytes=size_bytes,
    )


async def sign_executor_upload_urls(
    db,
    *,
    resolution: TrainingTransportResolution,
    purpose: GrantPurpose,
    project_id: uuid.UUID,
    subject_id: uuid.UUID,
    lease_fence_epoch: int,
    boot_id: uuid.UUID,
    owner,
    owner_purpose: OwnerPurpose,
    owner_id: uuid.UUID,
    entries: list[dict[str, Any]],
    expires_in: int = 600,
    store: TrainingRemoteChannelStore | None = None,
) -> dict[str, dict[str, Any]]:
    """Sign target-reachable PUT URLs or restricted resumable upload grants."""
    if resolution.mode == "blocked":
        raise TrainingChannelError(
            "remote_training_return_path_unavailable",
            resolution.detail,
            status_code=409,
            guidance=resolution.guidance,
        ).to_http_exception()

    upload_ttl_cap = (
        MAX_PREVIEW_UPLOAD_TTL_SECONDS
        if purpose == "preview"
        else MAX_GRANT_TTL_SECONDS
    )
    effective_expires_in = max(1, min(int(expires_in), upload_ttl_cap))
    if resolution.mode == "ssh_data_channel":
        active_store = store or get_training_channel_store()
        out: dict[str, dict[str, Any]] = {}
        for item in entries:
            try:
                token, _grant, remote_port = active_store.issue_grant(
                    direction="write",
                    purpose=purpose,
                    node_id=resolution.node_id,
                    resource_id=resolution.resource_id,
                    project_id=project_id,
                    subject_id=subject_id,
                    lease_fence_epoch=lease_fence_epoch,
                    owner_purpose=owner_purpose,
                    owner_id=owner_id,
                    artifact_name=item["name"],
                    bucket=owner.bucket,
                    object_key=item["key"],
                    content_sha256=item["sha256"],
                    size_bytes=int(item["size_bytes"]),
                    metadata=item["metadata"],
                    ttl_seconds=effective_expires_in,
                )
            except TrainingChannelError as exc:
                raise exc.to_http_exception() from None
            url = (
                f"http://127.0.0.1:{remote_port}{TRAINING_UPLOAD_CHANNEL_PREFIX}{token}"
            )
            check_remote_training_locator(
                url, allow_channel=True, channel_port=remote_port
            )
            out[item["name"]] = {
                "url": url,
                "headers": {
                    "x-amz-meta-" + k: str(v) for k, v in item["metadata"].items()
                },
                "resumable": True,
            }
        return out

    audience: storage_presigning.Audience = (
        "ml" if resolution.mode == "direct_url" else "internal"
    )
    target_host = resolution.target_storage_host

    def _sign_all(transport) -> dict[str, dict[str, Any]]:
        result: dict[str, dict[str, Any]] = {}
        with storage_presigning.ml_storage_host_scope(
            target_host if audience == "ml" else None
        ):
            for item in entries:
                signed = storage_io.sign_upload(
                    transport,
                    owner.bucket,
                    item["key"],
                    size=item["size_bytes"],
                    metadata=item["metadata"],
                    expires_in=effective_expires_in,
                    audience=audience,
                )
                if resolution.mode == "direct_url":
                    check_remote_training_locator(signed["url"], allow_channel=False)
                result[item["name"]] = signed
        return result

    io_purpose = (
        "training_preview_upload_urls"
        if purpose == "preview"
        else "training_upload_urls"
    )
    try:
        return await storage_io.run(
            db,
            owner,
            io_purpose,
            _sign_all,
            source_boot=boot_id,
        )
    except TrainingChannelError as exc:
        raise exc.to_http_exception() from None


async def build_dataset_sync_descriptor(
    db,
    *,
    run,
    attempt,
    dataset,
    owner,
    resolution: TrainingTransportResolution,
    lease_fence_epoch: int,
    colocated_signer=None,
    store: TrainingRemoteChannelStore | None = None,
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """Build dataset ownership metadata and per-member incremental sync manifest when available."""
    manifest = dataset.manifest if isinstance(dataset.manifest, dict) else {}
    snapshot = dataset.snapshot if isinstance(dataset.snapshot, dict) else {}
    ownership = {
        "tenant_id": "default",
        "project_id": str(run.project_id),
        "dataset_id": str(dataset.id),
        "snapshot_digest": str(dataset.snapshot_digest or ""),
        "manifest_digest": str(manifest.get("content_digest") or ""),
        "package_sha256": str(dataset.package_sha256 or ""),
    }
    samples = manifest.get("samples")
    snapshot_samples = snapshot.get("samples")
    if (
        not isinstance(samples, list)
        or not samples
        or not isinstance(snapshot_samples, list)
        or not snapshot_samples
    ):
        return ownership, None

    try:
        contract = dataset_bridge.contract_of(manifest)
    except Exception:
        return ownership, None

    is_rle = dataset_bridge.is_instance_rle(contract)
    classes = list(manifest.get("classes") or [])
    by_task = {
        str(item["task_id"]): item
        for item in snapshot_samples
        if isinstance(item, Mapping) and item.get("task_id") is not None
    }

    members: list[dict[str, Any]] = []
    for sample in samples:
        if not isinstance(sample, Mapping):
            return ownership, None
        task_id = str(sample.get("task_id") or "")
        split = str(sample.get("split") or "")
        image_path = str(sample.get("image_path") or "")
        label_path = str(sample.get("label_path") or "")
        sha256 = str(sample.get("sha256") or "")
        label_sha256 = str(sample.get("label_sha256") or "")
        size_bytes = sample.get("size_bytes")
        if (
            not task_id
            or split not in {"train", "val"}
            or not image_path
            or not label_path
            or len(sha256) != 64
            or len(label_sha256) != 64
            or type(size_bytes) is not int
            or size_bytes <= 0
        ):
            return ownership, None
        media_key = owner.key(f"media/{task_id}")
        entry: dict[str, Any] = {
            "task_id": task_id,
            "split": split,
            "image_path": image_path,
            "sha256": sha256,
            "size_bytes": size_bytes,
            "label_path": label_path,
            "label_sha256": label_sha256,
        }
        if is_rle:
            mask_key = owner.key(f"masks/{task_id}.json")
            entry["_mask_key"] = mask_key
        else:
            source = by_task.get(task_id)
            if source is None or not isinstance(source.get("annotations"), list):
                return ownership, None
            try:
                labels_text, _ = dataset_bridge.native_labels(
                    source["annotations"], classes, contract
                )
            except Exception:
                return ownership, None
            if _sha256_hex(labels_text) != label_sha256:
                return ownership, None
            entry["label_text"] = labels_text
        entry["_media_key"] = media_key
        members.append(entry)

    for entry in members:
        media_key = entry.pop("_media_key")
        entry["image_url"] = await sign_executor_download_url(
            db,
            resolution=resolution,
            purpose="training",
            project_id=run.project_id,
            subject_id=attempt.id,
            lease_fence_epoch=lease_fence_epoch,
            owner=owner,
            owner_purpose="training-dataset",
            owner_id=dataset.id,
            artifact_name=entry["image_path"],
            object_key=media_key,
            sha256=entry["sha256"],
            size_bytes=entry["size_bytes"],
            expires_in=MAX_GRANT_TTL_SECONDS,
            colocated_signer=(
                (lambda transport, k=media_key: colocated_signer(k, transport))
                if colocated_signer is not None
                else None
            ),
            store=store,
        )
        mask_key = entry.pop("_mask_key", None)
        if mask_key is not None:
            if resolution.mode == "ssh_data_channel":
                entry["label_url"] = await sign_executor_download_url(
                    db,
                    resolution=resolution,
                    purpose="training",
                    project_id=run.project_id,
                    subject_id=attempt.id,
                    lease_fence_epoch=lease_fence_epoch,
                    owner=owner,
                    owner_purpose="training-dataset",
                    owner_id=dataset.id,
                    artifact_name=entry["label_path"],
                    object_key=mask_key,
                    sha256=entry["label_sha256"],
                    size_bytes=None,
                    expires_in=MAX_GRANT_TTL_SECONDS,
                    colocated_signer=None,
                    store=store,
                )
            else:
                try:
                    entry["label_url"] = await sign_executor_download_url(
                        db,
                        resolution=resolution,
                        purpose="training",
                        project_id=run.project_id,
                        subject_id=attempt.id,
                        lease_fence_epoch=lease_fence_epoch,
                        owner=owner,
                        owner_purpose="training-dataset",
                        owner_id=dataset.id,
                        artifact_name=entry["label_path"],
                        object_key=mask_key,
                        sha256=entry["label_sha256"],
                        size_bytes=None,
                        expires_in=MAX_GRANT_TTL_SECONDS,
                        colocated_signer=(
                            (
                                lambda transport, k=mask_key: colocated_signer(
                                    k, transport
                                )
                            )
                            if colocated_signer is not None
                            else None
                        ),
                        store=store,
                    )
                except Exception:
                    mask_bytes = await storage_io.read(
                        db,
                        owner,
                        "training_dataset_mask",
                        lambda transport, k=mask_key: storage_io.download_bytes(
                            transport, owner.bucket, k
                        ),
                        object_key=mask_key,
                        sha256=entry["label_sha256"],
                        size_bytes=None,
                    )
                    if hashlib.sha256(mask_bytes).hexdigest() != entry["label_sha256"]:
                        return ownership, None
                    entry["label_text"] = mask_bytes.decode("utf-8")

    data_yaml = (
        "train: images/train\nval: images/val\nnames: "
        + json.dumps(dict(enumerate(classes)), ensure_ascii=False)
        + "\n"
    )
    classes_json = json.dumps(classes, ensure_ascii=False)
    return ownership, {
        "schema": 1,
        "ownership": ownership,
        "manifest": manifest,
        "data_yaml": data_yaml,
        "classes_json": classes_json,
        "members": members,
    }


def parse_http_byte_range(
    range_header: str | None, total_size: int
) -> tuple[int, int] | None:
    if range_header is None or not range_header.strip():
        return None
    if total_size <= 0:
        raise TrainingChannelError(
            "range_not_satisfiable",
            "空对象不支持字节范围请求。",
            status_code=416,
            headers={"Content-Range": f"bytes */{total_size}"},
        )
    match = _RANGE_RE.fullmatch(range_header.strip())
    if match is None:
        raise TrainingChannelError(
            "range_not_satisfiable",
            "无效的 HTTP Range 请求头。",
            status_code=416,
            headers={"Content-Range": f"bytes */{total_size}"},
        )
    raw_start, raw_end = match.group(1), match.group(2)
    if not raw_start and not raw_end:
        raise TrainingChannelError(
            "range_not_satisfiable",
            "空的 HTTP Range 范围。",
            status_code=416,
            headers={"Content-Range": f"bytes */{total_size}"},
        )
    if not raw_start:
        suffix = int(raw_end)
        if suffix <= 0:
            raise TrainingChannelError(
                "range_not_satisfiable",
                "无效的末尾字节范围。",
                status_code=416,
                headers={"Content-Range": f"bytes */{total_size}"},
            )
        start = max(0, total_size - suffix)
        end = total_size - 1
        return start, end
    start = int(raw_start)
    end = int(raw_end) if raw_end else total_size - 1
    if start >= total_size or start > end:
        raise TrainingChannelError(
            "range_not_satisfiable",
            "请求字节范围超出对象长度。",
            status_code=416,
            headers={"Content-Range": f"bytes */{total_size}"},
        )
    return start, min(end, total_size - 1)


def parse_http_content_range(
    content_range: str | None, expected_total: int
) -> tuple[int, int]:
    if content_range is None or not content_range.strip():
        return 0, expected_total - 1
    match = _CONTENT_RANGE_RE.fullmatch(content_range.strip())
    if match is None:
        raise TrainingChannelError(
            "invalid_content_range",
            "无效的 Content-Range 请求头格式。",
            status_code=422,
        )
    start = int(match.group(1))
    end = int(match.group(2))
    total = int(match.group(3))
    if total != expected_total or start > end or end >= expected_total:
        raise TrainingChannelError(
            "content_range_out_of_bounds",
            "分片上传字节范围与已授权产物大小不符。",
            status_code=416,
            headers={"Content-Range": f"bytes */{expected_total}"},
        )
    return start, end


async def _verify_active_grant_fence(db, grant: TrainingDataGrant):
    """Verify the owning training attempt or preview still holds its exact lease fence."""
    if grant.purpose == "training":
        attempt = await run_data.get_attempt(db, uuid.UUID(grant.subject_id))
        if attempt is None or not attempt.resource_id:
            raise TrainingChannelError(
                "stale_attempt",
                "执行尝试不存在或已释放，拒绝过期通道访问。",
                status_code=409,
            )
        lease = await run_data.get_lease(db, attempt.resource_id, lock=True)
        run = await run_data.executor_run(db, attempt.run_id, lock=True)
        if (
            run is None
            or run.current_attempt_id != attempt.id
            or lease.attempt_id != attempt.id
            or attempt.status in {"succeeded", "failed", "cancelled"}
            or (
                attempt.lease_fence_epoch is not None
                and int(lease.fence_epoch or 0) != int(attempt.lease_fence_epoch)
            )
            or int(lease.fence_epoch or 0) != grant.lease_fence_epoch
        ):
            raise TrainingChannelError(
                "stale_attempt",
                "执行尝试或租约已变化，拒绝迟到数据读写。",
                status_code=409,
            )
        return run, attempt
    preview = await preview_data.executor_preview(db, uuid.UUID(grant.subject_id))
    if preview is None or not preview.resource_id:
        raise TrainingChannelError(
            "stale_preview",
            "原生预览不存在或已释放，拒绝过期通道访问。",
            status_code=409,
        )
    lease = await preview_data.get_lease(db, preview.resource_id, lock=True)
    if (
        lease.preview_id != preview.id
        or preview.status in {"succeeded", "failed", "cancelled", "expired"}
        or (
            preview.lease_fence_epoch is not None
            and int(lease.fence_epoch or 0) != int(preview.lease_fence_epoch)
        )
        or int(lease.fence_epoch or 0) != grant.lease_fence_epoch
    ):
        raise TrainingChannelError(
            "stale_preview",
            "CPU 预览租约已变化，拒绝迟到数据读写。",
            status_code=409,
        )
    return None, preview


async def _resolve_grant_storage_owner(db, grant: TrainingDataGrant):
    from app.services import training_dataset_data as datasets

    project_id = uuid.UUID(grant.project_id)
    owner_id = uuid.UUID(grant.owner_id)
    if grant.owner_purpose == "training-dataset":
        version = await datasets.read_version_facts(db, owner_id, project_id=project_id)
        if version is None or version.project_id != project_id:
            raise TrainingChannelError(
                "grant_owner_missing", "冻结训练数据版本不存在。", status_code=404
            )
        owner = training_dataset_storage.resolve(version)
        owner.contains(grant.object_key)
        return owner
    if grant.owner_purpose == "training-run":
        run = await run_data.get_run(db, project_id, owner_id)
        if run is None:
            raise TrainingChannelError(
                "grant_owner_missing", "训练实验或执行尝试不存在。", status_code=404
            )
        if grant.direction == "read":
            owner = training_run_storage.storage_owner(run)
            try:
                owner.contains(grant.object_key)
            except dataset_bridge.TrainingDatasetError as exc:
                raise TrainingChannelError(
                    exc.code, str(exc), status_code=exc.status_code
                ) from None
            return owner
        attempt = await run_data.get_attempt(db, uuid.UUID(grant.subject_id))
        if attempt is None or attempt.run_id != run.id:
            raise TrainingChannelError(
                "grant_owner_missing", "训练实验或执行尝试不存在。", status_code=404
            )
        return training_run_storage.attempt_storage_owner(
            run, attempt, grant.object_key
        )
    preview = await preview_data.get_preview(db, project_id, owner_id)
    if preview is None:
        raise TrainingChannelError(
            "grant_owner_missing", "原生预览不存在。", status_code=404
        )
    owner = training_preview_storage.resolve(preview)
    owner.contains(grant.object_key)
    return owner


async def read_granted_training_input(
    db,
    *,
    grant_token: str,
    range_header: str | None = None,
    identity: Any | None = None,
    store: TrainingRemoteChannelStore | None = None,
) -> tuple[int, dict[str, str], bytes]:
    """Read verified bytes (full or HTTP Range slice) for a single input grant."""
    active_store = store or get_training_channel_store()
    grant = active_store.authorize_grant_token(
        grant_token, expected_direction="read", identity=identity
    )
    await _verify_active_grant_fence(db, grant)
    owner = await _resolve_grant_storage_owner(db, grant)
    await db.commit()

    def _fetch_verified_bytes(transport) -> bytes:
        resp = storage_io.get_object(transport, owner.bucket, grant.object_key)
        body = resp["Body"]
        try:
            chunks: list[bytes] = []
            hasher = hashlib.sha256()
            total = 0
            while True:
                chunk = body.read(STREAM_CHUNK_BYTES)
                if not chunk:
                    break
                total += len(chunk)
                if total > grant.size_bytes:
                    raise TrainingChannelError(
                        "grant_size_mismatch",
                        "训练输入对象实际长度超出冻结清单。",
                        status_code=409,
                    )
                hasher.update(chunk)
                chunks.append(chunk)
            if total != grant.size_bytes or hasher.hexdigest() != grant.content_sha256:
                raise TrainingChannelError(
                    "grant_digest_mismatch",
                    "训练输入对象摘要或大小与冻结清单不一致。",
                    status_code=409,
                )
            return b"".join(chunks)
        finally:
            storage_access.close_registered(body)

    full_bytes = await storage_io.read(
        db,
        owner,
        "training_channel_input_read",
        _fetch_verified_bytes,
        object_key=grant.object_key,
        sha256=grant.content_sha256,
        size_bytes=grant.size_bytes,
    )
    byte_range = parse_http_byte_range(range_header, len(full_bytes))
    base_headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-YOAO-Content-SHA256": grant.content_sha256,
    }
    if byte_range is None:
        active_store.record_grant_transfer(grant_token, len(full_bytes))
        return (
            200,
            {**base_headers, "Content-Length": str(len(full_bytes))},
            full_bytes,
        )
    start, end = byte_range
    sliced = full_bytes[start : end + 1]
    active_store.record_grant_transfer(grant_token, len(sliced))
    return (
        206,
        {
            **base_headers,
            "Content-Range": f"bytes {start}-{end}/{len(full_bytes)}",
            "Content-Length": str(len(sliced)),
        },
        sliced,
    )


async def query_granted_upload_offset(
    db,
    *,
    grant_token: str,
    identity: Any | None = None,
    store: TrainingRemoteChannelStore | None = None,
) -> dict[str, str]:
    active_store = store or get_training_channel_store()
    grant = active_store.authorize_grant_token(
        grant_token, expected_direction="write", identity=identity
    )
    await _verify_active_grant_fence(db, grant)
    if grant.confirmed_at is not None:
        return {
            "Upload-Offset": str(grant.size_bytes),
            "Upload-Length": str(grant.size_bytes),
            "X-YOAO-Upload-Confirmed": "true",
        }
    async with active_store.async_upload_lock(grant.grant_id):
        part = active_store.upload_part_path(grant.grant_id)
        offset = part.stat().st_size if part.is_file() else 0
    return {
        "Upload-Offset": str(offset),
        "Upload-Length": str(grant.size_bytes),
        "X-YOAO-Upload-Confirmed": "false",
    }


def _digest_file(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            hasher.update(chunk)
    return hasher.hexdigest()


async def receive_granted_upload_chunk(
    db,
    *,
    grant_token: str,
    payload: bytes,
    content_range: str | None = None,
    identity: Any | None = None,
    store: TrainingRemoteChannelStore | None = None,
) -> tuple[int, dict[str, str]]:
    """Accept a full or chunked upload, verify SHA-256 on completion, and commit under lease fence."""
    active_store = store or get_training_channel_store()
    grant = active_store.authorize_grant_token(
        grant_token, expected_direction="write", identity=identity
    )
    _run, subject = await _verify_active_grant_fence(db, grant)
    if grant.confirmed_at is not None:
        return 200, {
            "Upload-Offset": str(grant.size_bytes),
            "Upload-Length": str(grant.size_bytes),
            "X-YOAO-Upload-Confirmed": "true",
        }

    start, end = parse_http_content_range(content_range, grant.size_bytes)
    expected_chunk_len = end - start + 1
    if len(payload) != expected_chunk_len:
        raise TrainingChannelError(
            "upload_chunk_length_mismatch",
            "上传分片实际字节数与声明范围不一致。",
            status_code=422,
        )

    part_path = active_store.upload_part_path(grant.grant_id)
    ready_to_commit = False
    async with active_store.async_upload_lock(grant.grant_id):
        current_offset = part_path.stat().st_size if part_path.is_file() else 0
        if start == 0 and end == grant.size_bytes - 1:
            with part_path.open("wb") as handle:
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            new_offset = len(payload)
        else:
            if start != current_offset:
                raise TrainingChannelError(
                    "upload_offset_mismatch",
                    "续传偏移量与服务端已确认接收位置不一致。",
                    status_code=409,
                    headers={
                        "Upload-Offset": str(current_offset),
                        "Upload-Length": str(grant.size_bytes),
                    },
                )
            with part_path.open("ab") as handle:
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            new_offset = start + len(payload)
        os.chmod(part_path, 0o600)
        if new_offset == grant.size_bytes:
            actual_sha = _digest_file(part_path)
            if actual_sha != grant.content_sha256:
                part_path.unlink(missing_ok=True)
                raise TrainingChannelError(
                    "upload_digest_mismatch",
                    "上传产物完整摘要与已授权的 SHA-256 不匹配，已丢弃损坏临时文件。",
                    status_code=422,
                )
            ready_to_commit = True

    if not ready_to_commit:
        active_store.record_grant_transfer(grant_token, len(payload), confirmed=False)
        return 204, {
            "Upload-Offset": str(new_offset),
            "Upload-Length": str(grant.size_bytes),
            "X-YOAO-Upload-Confirmed": "false",
        }

    await _verify_active_grant_fence(db, grant)
    owner = await _resolve_grant_storage_owner(db, grant)
    boot_id = getattr(subject, "boot_id", None)
    await db.commit()

    def _commit_to_storage(transport) -> None:
        if isinstance(transport, TrainingSavedIO):
            with part_path.open("rb") as stream:
                transport.upload(
                    grant.object_key,
                    stream,
                    sha256=grant.content_sha256,
                    size_bytes=grant.size_bytes,
                    content_type="application/octet-stream",
                )
            return
        with part_path.open("rb") as stream:
            transport.client.put_object(
                Bucket=owner.bucket,
                Key=grant.object_key,
                Body=stream,
                ContentLength=grant.size_bytes,
                Metadata=dict(grant.metadata),
            )

    try:
        async with active_store.async_upload_lock(grant.grant_id):
            if not part_path.is_file():
                return 200, {
                    "Upload-Offset": str(grant.size_bytes),
                    "Upload-Length": str(grant.size_bytes),
                    "X-YOAO-Upload-Confirmed": "true",
                }
            await storage_io.run(
                db,
                owner,
                "training_channel_upload_commit",
                _commit_to_storage,
                source_boot=boot_id,
            )
            part_path.unlink(missing_ok=True)
    except TrainingChannelError:
        raise
    except Exception as exc:
        raise TrainingChannelError(
            "upload_storage_commit_failed",
            f"写入训练产物存储失败：{exc}",
            status_code=502,
        ) from exc

    active_store.record_grant_transfer(grant_token, len(payload), confirmed=True)
    return 200, {
        "Upload-Offset": str(grant.size_bytes),
        "Upload-Length": str(grant.size_bytes),
        "X-YOAO-Upload-Confirmed": "true",
    }
