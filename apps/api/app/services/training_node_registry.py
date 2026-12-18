"""Scoped training node registry, idempotent slot provisioning, and token verification."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import tempfile
from typing import Any, Literal

TrainingNodePurpose = Literal["training", "preview"]
TrainingNodeInstallMode = Literal["local", "ssh", "manual"]

_NODE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_SLOT_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_GPU_UUID_RE = re.compile(
    r"^GPU-[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$"
)
_SCOPED_TOKEN_PREFIX = "yoao_tn_"


class TrainingNodeError(ValueError):
    pass


def _utc_now_iso() -> str:
    return datetime.now(UTC).isoformat()


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _generate_scoped_token() -> str:
    return f"{_SCOPED_TOKEN_PREFIX}{secrets.token_urlsafe(32)}"


@dataclass(frozen=True)
class ScopedExecutorIdentity:
    node_id: str | None
    slot_id: str | None
    purpose: TrainingNodePurpose
    resource_id: str | None
    scoped: bool

    def allows_resource(self, requested_resource_id: str | None) -> bool:
        if not self.scoped:
            return True
        if not self.resource_id or not requested_resource_id:
            return False
        return self.resource_id == requested_resource_id.strip()


def training_nodes_registry_path(base_dir: Path | None = None) -> Path:
    if base_dir is None:
        from app.services.plugin_deploy_operations import (
            plugin_deploy_operations_directory,
        )

        base_dir = plugin_deploy_operations_directory()
    return base_dir / "training-nodes" / "registry.json"


class TrainingNodeRegistry:
    def __init__(self, base_dir: Path | None = None) -> None:
        self.path = training_nodes_registry_path(base_dir)

    def _read_raw(self) -> dict[str, Any]:
        if not self.path.is_file():
            return {"nodes": {}}
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {"nodes": {}}
        if not isinstance(data, dict) or not isinstance(data.get("nodes"), dict):
            return {"nodes": {}}
        return data

    def _write_raw(self, data: Mapping[str, Any]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self.path.parent, prefix=".tn-reg-")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(data, handle, indent=2, ensure_ascii=False)
                handle.flush()
                os.fsync(handle.fileno())
            os.chmod(tmp, 0o600)
            os.replace(tmp, self.path)
        finally:
            Path(tmp).unlink(missing_ok=True)

    @staticmethod
    def _sanitize_node(node: Mapping[str, Any]) -> dict[str, Any]:
        slots = [
            {
                "slot_id": s["slot_id"],
                "purpose": s["purpose"],
                "resource_id": s["resource_id"],
                "device_kind": s["device_kind"],
                "physical_gpu_uuid": s.get("physical_gpu_uuid"),
                "state_dir": s["state_dir"],
                "token_id": s["token_id"],
                "revoked": bool(s.get("revoked", False)),
                "created_at": s["created_at"],
                "revoked_at": s.get("revoked_at"),
            }
            for s in (node.get("slots") or [])
        ]
        return {
            "node_id": node["node_id"],
            "host": node["host"],
            "install_mode": node["install_mode"],
            "api_base_url": node["api_base_url"],
            "preview_slot_id": node["preview_slot_id"],
            "revoked": bool(node.get("revoked", False)),
            "created_at": node["created_at"],
            "updated_at": node["updated_at"],
            "slots": slots,
        }

    def list_nodes(self) -> list[dict[str, Any]]:
        data = self._read_raw()
        nodes = [self._sanitize_node(v) for v in data["nodes"].values()]
        return sorted(nodes, key=lambda n: n["node_id"])

    def get_node(self, node_id: str) -> dict[str, Any] | None:
        data = self._read_raw()
        node = data["nodes"].get(node_id)
        return self._sanitize_node(node) if isinstance(node, Mapping) else None

    def provision_node(
        self,
        *,
        node_id: str,
        host: str,
        install_mode: TrainingNodeInstallMode,
        api_base_url: str,
        gpus: Sequence[Mapping[str, Any]] = (),
        state_root: str = "/var/lib/yoao-training-executor",
    ) -> dict[str, Any]:
        cleaned_node_id = node_id.strip().lower()
        if not _NODE_ID_RE.fullmatch(cleaned_node_id):
            raise TrainingNodeError(
                "节点标识须为小写字母、数字、连字符或下划线（1..64字符）"
            )
        cleaned_host = host.strip()
        if not cleaned_host:
            raise TrainingNodeError("节点主机地址不能为空")
        cleaned_api = api_base_url.strip().rstrip("/")
        if not (
            cleaned_api.startswith("http://") or cleaned_api.startswith("https://")
        ):
            raise TrainingNodeError("平台访问地址须为合法的 http:// 或 https:// URL")
        if install_mode not in {"local", "ssh", "manual"}:
            raise TrainingNodeError(f"不支持的节点安装方式：{install_mode!r}")

        cleaned_state_root = (
            state_root.strip().rstrip("/") or "/var/lib/yoao-training-executor"
        )
        if not cleaned_state_root.startswith("/") or ".." in cleaned_state_root.split(
            "/"
        ):
            raise TrainingNodeError("状态根目录必须为合法绝对路径")

        now = _utc_now_iso()
        data = self._read_raw()
        existing = data["nodes"].get(cleaned_node_id)
        reused_existing = False
        issued_tokens: list[dict[str, Any]] = []

        if isinstance(existing, dict) and not existing.get("revoked", False):
            reused_existing = True
            existing_slots: list[dict[str, Any]] = list(existing.get("slots") or [])
            active_by_slot_id = {
                s["slot_id"]: s for s in existing_slots if not s.get("revoked", False)
            }
            active_gpu_uuids = {
                s.get("physical_gpu_uuid")
                for s in existing_slots
                if not s.get("revoked", False) and s.get("physical_gpu_uuid")
            }
            next_gpu_idx = sum(
                1 for s in existing_slots if s.get("device_kind") == "cuda"
            )
            for gpu in gpus:
                uuid_val = str(gpu.get("physical_gpu_uuid") or "").strip()
                if not _GPU_UUID_RE.fullmatch(uuid_val):
                    raise TrainingNodeError(f"无效的 GPU UUID：{uuid_val!r}")
                if uuid_val in active_gpu_uuids:
                    continue
                slot_id = f"gpu-{next_gpu_idx}"
                while slot_id in active_by_slot_id:
                    next_gpu_idx += 1
                    slot_id = f"gpu-{next_gpu_idx}"
                token = _generate_scoped_token()
                resource_id = f"{cleaned_node_id}:gpu:{next_gpu_idx}"
                slot_rec = {
                    "slot_id": slot_id,
                    "purpose": "training",
                    "resource_id": resource_id,
                    "device_kind": "cuda",
                    "physical_gpu_uuid": uuid_val,
                    "state_dir": f"{cleaned_state_root}/{cleaned_node_id}/{slot_id}",
                    "token_id": f"{cleaned_node_id}-{slot_id}-{secrets.token_hex(4)}",
                    "token_sha256": _hash_token(token),
                    "revoked": False,
                    "created_at": now,
                    "revoked_at": None,
                }
                existing_slots.append(slot_rec)
                active_by_slot_id[slot_id] = slot_rec
                active_gpu_uuids.add(uuid_val)
                issued_tokens.append(
                    {
                        "slot_id": slot_id,
                        "purpose": "training",
                        "resource_id": resource_id,
                        "state_dir": slot_rec["state_dir"],
                        "physical_gpu_uuid": uuid_val,
                        "token": token,
                    }
                )
                next_gpu_idx += 1

            existing["slots"] = existing_slots
            existing["host"] = cleaned_host
            existing["api_base_url"] = cleaned_api
            existing["updated_at"] = now
            data["nodes"][cleaned_node_id] = existing
            self._write_raw(data)
            node_out = self._sanitize_node(existing)
        else:
            slots: list[dict[str, Any]] = []
            if gpus:
                seen_uuids: set[str] = set()
                for idx, gpu in enumerate(gpus):
                    uuid_val = str(gpu.get("physical_gpu_uuid") or "").strip()
                    if not _GPU_UUID_RE.fullmatch(uuid_val):
                        raise TrainingNodeError(f"无效的 GPU UUID：{uuid_val!r}")
                    if uuid_val in seen_uuids:
                        continue
                    seen_uuids.add(uuid_val)
                    slot_id = f"gpu-{idx}"
                    token = _generate_scoped_token()
                    resource_id = f"{cleaned_node_id}:gpu:{idx}"
                    slot_rec = {
                        "slot_id": slot_id,
                        "purpose": "training",
                        "resource_id": resource_id,
                        "device_kind": "cuda",
                        "physical_gpu_uuid": uuid_val,
                        "state_dir": f"{cleaned_state_root}/{cleaned_node_id}/{slot_id}",
                        "token_id": f"{cleaned_node_id}-{slot_id}-{secrets.token_hex(4)}",
                        "token_sha256": _hash_token(token),
                        "revoked": False,
                        "created_at": now,
                        "revoked_at": None,
                    }
                    slots.append(slot_rec)
                    issued_tokens.append(
                        {
                            "slot_id": slot_id,
                            "purpose": "training",
                            "resource_id": resource_id,
                            "state_dir": slot_rec["state_dir"],
                            "physical_gpu_uuid": uuid_val,
                            "token": token,
                        }
                    )
            else:
                slot_id = "cpu-0"
                token = _generate_scoped_token()
                resource_id = f"{cleaned_node_id}:cpu:0"
                slot_rec = {
                    "slot_id": slot_id,
                    "purpose": "training",
                    "resource_id": resource_id,
                    "device_kind": "cpu",
                    "physical_gpu_uuid": None,
                    "state_dir": f"{cleaned_state_root}/{cleaned_node_id}/{slot_id}",
                    "token_id": f"{cleaned_node_id}-{slot_id}-{secrets.token_hex(4)}",
                    "token_sha256": _hash_token(token),
                    "revoked": False,
                    "created_at": now,
                    "revoked_at": None,
                }
                slots.append(slot_rec)
                issued_tokens.append(
                    {
                        "slot_id": slot_id,
                        "purpose": "training",
                        "resource_id": resource_id,
                        "state_dir": slot_rec["state_dir"],
                        "physical_gpu_uuid": None,
                        "token": token,
                    }
                )

            preview_slot_id = "preview-cpu"
            preview_token = _generate_scoped_token()
            preview_resource_id = f"{cleaned_node_id}:preview:cpu"
            preview_slot = {
                "slot_id": preview_slot_id,
                "purpose": "preview",
                "resource_id": preview_resource_id,
                "device_kind": "cpu",
                "physical_gpu_uuid": None,
                "state_dir": f"{cleaned_state_root}/{cleaned_node_id}/{preview_slot_id}",
                "token_id": f"{cleaned_node_id}-{preview_slot_id}-{secrets.token_hex(4)}",
                "token_sha256": _hash_token(preview_token),
                "revoked": False,
                "created_at": now,
                "revoked_at": None,
            }
            slots.append(preview_slot)
            issued_tokens.append(
                {
                    "slot_id": preview_slot_id,
                    "purpose": "preview",
                    "resource_id": preview_resource_id,
                    "state_dir": preview_slot["state_dir"],
                    "physical_gpu_uuid": None,
                    "token": preview_token,
                }
            )

            node_rec = {
                "node_id": cleaned_node_id,
                "host": cleaned_host,
                "install_mode": install_mode,
                "api_base_url": cleaned_api,
                "preview_slot_id": preview_slot_id,
                "revoked": False,
                "created_at": now,
                "updated_at": now,
                "slots": slots,
            }
            data["nodes"][cleaned_node_id] = node_rec
            self._write_raw(data)
            node_out = self._sanitize_node(node_rec)

        setup_command = render_manual_node_setup_command(
            node_id=cleaned_node_id,
            api_base_url=cleaned_api,
            issued_slots=issued_tokens,
        )
        return {
            "node": node_out,
            "reused_existing": reused_existing,
            "newly_issued_slots": len(issued_tokens),
            "manual_setup_command": setup_command,
            "contains_lease_signing_key": False,
        }

    def revoke_node(
        self, node_id: str, *, slot_id: str | None = None
    ) -> dict[str, Any]:
        data = self._read_raw()
        node = data["nodes"].get(node_id)
        if not isinstance(node, dict):
            raise TrainingNodeError(f"未找到训练节点：{node_id}")
        now = _utc_now_iso()
        if slot_id is None:
            node["revoked"] = True
            for s in node.get("slots") or []:
                s["revoked"] = True
                s["revoked_at"] = now
        else:
            matched = False
            for s in node.get("slots") or []:
                if s["slot_id"] == slot_id:
                    s["revoked"] = True
                    s["revoked_at"] = now
                    matched = True
            if not matched:
                raise TrainingNodeError(f"节点 {node_id} 不存在槽位 {slot_id}")
        node["updated_at"] = now
        data["nodes"][node_id] = node
        self._write_raw(data)
        return self._sanitize_node(node)

    def verify_scoped_token(
        self,
        token: str,
        *,
        expected_purpose: TrainingNodePurpose,
    ) -> ScopedExecutorIdentity | None:
        if not token or not token.startswith(_SCOPED_TOKEN_PREFIX):
            return None
        digest = _hash_token(token)
        data = self._read_raw()
        for node in data["nodes"].values():
            if not isinstance(node, Mapping) or node.get("revoked", False):
                continue
            for slot in node.get("slots") or []:
                if slot.get("revoked", False):
                    continue
                stored = str(slot.get("token_sha256") or "")
                if stored and secrets.compare_digest(stored, digest):
                    if slot.get("purpose") != expected_purpose:
                        return None
                    return ScopedExecutorIdentity(
                        node_id=str(node["node_id"]),
                        slot_id=str(slot["slot_id"]),
                        purpose=expected_purpose,
                        resource_id=str(slot["resource_id"]),
                        scoped=True,
                    )
        return None


def render_manual_node_setup_command(
    *,
    node_id: str,
    api_base_url: str,
    issued_slots: Sequence[Mapping[str, Any]],
) -> str:
    if not issued_slots:
        return (
            f"# 训练节点 {node_id} 已配置完成，可直接复用现有槽位监督器与唯一 CPU 预览服务。\n"
            f"systemctl list-units 'yoao-training-executor@{node_id}-*.service'"
        )
    lines = [
        "set -euo pipefail",
        f"ENV_DIR=/etc/yoao/training-slots/{shlex.quote(node_id)}",
        'sudo mkdir -p -m 0700 "$ENV_DIR"',
    ]
    for slot in issued_slots:
        slot_id = str(slot["slot_id"])
        purpose = str(slot["purpose"])
        resource_id = str(slot["resource_id"])
        state_dir = str(slot["state_dir"])
        gpu_uuid = slot.get("physical_gpu_uuid")
        token = str(slot["token"])
        unit_name = f"yoao-training-executor@{node_id}-{slot_id}.service"
        lines.append(f"sudo mkdir -p -m 0700 {shlex.quote(state_dir)}")
        env_lines = [
            f"TRAINING_API_BASE_URL={api_base_url}",
            f"TRAINING_EXECUTOR_NODE_ID={node_id}",
            f"TRAINING_EXECUTOR_SLOT_ID={slot_id}",
            f"TRAINING_EXECUTOR_RESOURCE_ID={resource_id}",
            f"TRAINING_EXECUTOR_ROLE={purpose}",
            "TRAINING_ENABLE_EMBEDDED_PREVIEW=0",
            f"TRAINING_STATE_DIR={state_dir}",
            f"TRAINING_EXECUTOR_TOKEN={token}",
        ]
        if gpu_uuid:
            env_lines.append(f"TRAINING_GPU_UUID={gpu_uuid}")
        env_body = "\n".join(env_lines)
        lines.append(
            f"cat <<'EOF' | sudo tee \"$ENV_DIR/{slot_id}.env\" >/dev/null\n{env_body}\nEOF"
        )
        lines.append(f'sudo chmod 0600 "$ENV_DIR/{slot_id}.env"')
        lines.append(f"sudo systemctl enable --now {shlex.quote(unit_name)}")
    return "\n".join(lines)
