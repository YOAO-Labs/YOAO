"""Scoped training node registry, slot lifecycle projection, and token verification."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
from typing import Any, Literal

from yoao.contracts.inference.os_primitives import (
    atomic_write_text,
    ensure_private_state_dir,
)
from yoao.contracts.inference.paths import (
    DEFAULT_TRAINING_SLOT_ENV_DIR,
    DEFAULT_TRAINING_STATE_ROOT,
)

TrainingNodePurpose = Literal["training", "preview"]
TrainingNodeInstallMode = Literal["local", "ssh", "manual"]
TrainingNodeLifecycleState = Literal[
    "registered", "installed", "online", "claimable", "revoked"
]

PREVIEW_SLOT_ID = "preview-cpu"

_NODE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_SLOT_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_GPU_UUID_RE = re.compile(
    r"^GPU-[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$"
)
_CONTROL_CHAR_RE = re.compile(r"[\r\n\x00]")
_SCOPED_TOKEN_PREFIX = "yoao_tn_"
_PARENTS = Path(__file__).resolve().parents

TRAINING_PROGRAM_ROOT = _PARENTS[4] if len(_PARENTS) > 4 else Path("/opt/yoao")
_SYSTEMD_TEMPLATE_PATH = (
    TRAINING_PROGRAM_ROOT / "infra" / "systemd" / "yoao-training-executor@.service.in"
)


class TrainingNodeError(ValueError):
    pass


class TrainingNodeDrainingError(TrainingNodeError):
    def __init__(
        self,
        node_id: str,
        *,
        draining_resources: Sequence[str],
        inflight_by_resource: Mapping[str, Sequence[str]],
    ) -> None:
        self.node_id = node_id
        self.draining_resources = sorted(set(draining_resources))
        self.inflight_by_resource = {
            key: list(vals) for key, vals in inflight_by_resource.items() if vals
        }
        resources_str = ", ".join(self.draining_resources)
        super().__init__(
            f"训练节点 {node_id} 存在在途作业（{resources_str}），已切换为排空状态；请等待在途训练与预览排空后再重新配对"
        )


def _utc_now_iso() -> str:
    return datetime.now(UTC).isoformat()


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _generate_scoped_token() -> str:
    return f"{_SCOPED_TOKEN_PREFIX}{secrets.token_urlsafe(32)}"


def is_scoped_executor_token(token: str) -> bool:
    return bool(token) and token.startswith(_SCOPED_TOKEN_PREFIX)


def normalize_api_base_url(api_base_url: str) -> str:
    cleaned = api_base_url.strip().rstrip("/")
    if _CONTROL_CHAR_RE.search(cleaned) or " " in cleaned:
        raise TrainingNodeError("平台访问地址包含非法空白或控制字符")
    if not (cleaned.startswith("http://") or cleaned.startswith("https://")):
        raise TrainingNodeError("平台访问地址须为合法的 http:// 或 https:// URL")
    for suffix in ("/api/v1/internal/training", "/api/v1"):
        if cleaned.endswith(suffix):
            cleaned = cleaned[: -len(suffix)].rstrip("/")
            break
    if not (cleaned.startswith("http://") or cleaned.startswith("https://")):
        raise TrainingNodeError("平台访问地址须为合法的 http:// 或 https:// URL")
    return cleaned


def resolve_executor_api_url(
    api_base_url: str, *, control_channel_port: int | None = None
) -> str:
    if control_channel_port is not None:
        if not isinstance(control_channel_port, int) or not (
            1024 <= control_channel_port <= 65535
        ):
            raise TrainingNodeError(f"受限控制通道端口非法：{control_channel_port!r}")
        api_base_url = f"http://127.0.0.1:{control_channel_port}"
    return f"{normalize_api_base_url(api_base_url)}/api/v1/internal/training"


def training_gpu_resource_id(node_id: str, physical_gpu_uuid: str) -> str:
    return f"{node_id}/{physical_gpu_uuid}"


def training_mps_resource_id(node_id: str, mps_slot: int = 0) -> str:
    return f"{node_id}/mps-{int(mps_slot)}"


def training_cpu_resource_id(node_id: str, cpu_slot: int = 0) -> str:
    return f"{node_id}/cpu-{int(cpu_slot)}"


def preview_cpu_resource_id(node_id: str) -> str:
    return f"{node_id}/augmentation-preview/cpu-0"


def gpu_slot_id(physical_gpu_uuid: str) -> str:
    return physical_gpu_uuid.strip().lower()


def mps_slot_id(mps_slot: int = 0) -> str:
    return f"mps-{int(mps_slot)}"


def cpu_slot_id(cpu_slot: int = 0) -> str:
    return f"cpu-{int(cpu_slot)}"


def unit_instance_name(node_id: str, slot_id: str) -> str:
    return f"{node_id}-{slot_id}"


def systemd_unit_name(node_id: str, slot_id: str) -> str:
    return f"yoao-training-executor@{unit_instance_name(node_id, slot_id)}.service"


@dataclass(frozen=True)
class ScopedExecutorIdentity:
    node_id: str | None
    slot_id: str | None
    purpose: TrainingNodePurpose
    resource_id: str | None
    scoped: bool
    draining: bool = False
    token_id: str | None = None
    generation: int = 1

    def allows_resource(self, requested_resource_id: str | None) -> bool:
        if not self.scoped:
            return True
        if not self.resource_id or not requested_resource_id:
            return False
        cleaned = requested_resource_id.strip()
        if self.node_id and not cleaned.startswith(f"{self.node_id}/"):
            return False
        return self.resource_id == cleaned


def training_nodes_registry_path(base_dir: Path | None = None) -> Path:
    if base_dir is None:
        from app.services.plugin_deploy_operations import (
            plugin_deploy_operations_directory,
        )

        base_dir = plugin_deploy_operations_directory()
    return base_dir / "training-nodes" / "registry.json"


def _normalize_device_kind(
    raw: Any, *, physical_gpu_uuid: str | None
) -> Literal["gpu", "mps", "cpu"]:
    val = str(raw or "").strip().lower()
    if val == "mps":
        if physical_gpu_uuid:
            raise TrainingNodeError("MPS 训练槽禁止绑定 CUDA 物理 GPU UUID")
        return "mps"
    if physical_gpu_uuid:
        return "gpu"
    if val in {"gpu", "cuda"}:
        return "gpu"
    return "cpu"


def _derive_slot_lifecycle_state(
    *,
    revoked: bool,
    installed: bool,
    online: bool,
    claimable: bool,
) -> TrainingNodeLifecycleState:
    if revoked:
        return "revoked"
    if claimable:
        return "claimable"
    if online:
        return "online"
    if installed:
        return "installed"
    return "registered"


def _derive_node_lifecycle_state(
    *,
    node_revoked: bool,
    slots: Sequence[Mapping[str, Any]],
) -> TrainingNodeLifecycleState:
    active = [s for s in slots if not s.get("revoked", False)]
    if node_revoked or not active:
        return "revoked"
    states = {str(s.get("lifecycle_state") or "registered") for s in active}
    if "claimable" in states:
        return "claimable"
    if "online" in states:
        return "online"
    if all(s.get("installed", False) for s in active):
        return "installed"
    return "registered"


def build_slot_supervisor_env_lines(
    *,
    node_id: str,
    api_base_url: str,
    slot: Mapping[str, Any],
    token_file_path: str,
    control_channel_port: int | None = None,
) -> list[str]:
    executor_api_url = resolve_executor_api_url(
        api_base_url, control_channel_port=control_channel_port
    )
    purpose = str(slot["purpose"]).strip()
    if purpose not in {"training", "preview"}:
        raise TrainingNodeError(f"未知的槽位用途：{purpose!r}")
    gpu_uuid = (
        str(slot["physical_gpu_uuid"]).strip()
        if slot.get("physical_gpu_uuid")
        else None
    )
    device_kind = (
        "cpu"
        if purpose == "preview"
        else _normalize_device_kind(slot.get("device_kind"), physical_gpu_uuid=gpu_uuid)
    )
    state_dir = str(slot["state_dir"]).strip()
    for field_name, field_val in (
        ("node_id", node_id),
        ("state_dir", state_dir),
        ("token_file_path", token_file_path),
    ):
        if not field_val or _CONTROL_CHAR_RE.search(field_val):
            raise TrainingNodeError(f"槽位参数 {field_name} 包含非法字符")

    lines = [
        f"TRAINING_API_URL={executor_api_url}",
        f"TRAINING_NODE_ID={node_id}",
        f"TRAINING_EXECUTOR_ROLE={purpose}",
        f"TRAINING_DEVICE_KIND={device_kind}",
    ]
    if purpose == "training":
        if device_kind == "gpu":
            if not gpu_uuid or not _GPU_UUID_RE.fullmatch(gpu_uuid):
                raise TrainingNodeError(f"GPU 训练槽缺少合法物理卡 UUID：{gpu_uuid!r}")
            lines.append(f"TRAINING_GPU_UUID={gpu_uuid}")
        elif device_kind == "mps":
            if gpu_uuid:
                raise TrainingNodeError("MPS 训练槽禁止绑定 CUDA 物理卡 UUID")
        else:
            raw_cpu_slot = slot.get("cpu_slot")
            if raw_cpu_slot is None:
                slot_id_str = str(slot.get("slot_id") or "cpu-0")
                raw_cpu_slot = (
                    int(slot_id_str.split("-", 1)[1])
                    if slot_id_str.startswith("cpu-") and slot_id_str[4:].isdigit()
                    else 0
                )
            lines.append(f"TRAINING_CPU_SLOT={int(raw_cpu_slot)}")
    lines.extend(
        [
            "TRAINING_ENABLE_EMBEDDED_PREVIEW=0",
            f"TRAINING_STATE_DIR={state_dir}",
            f"TRAINING_EXECUTOR_TOKEN_FILE={token_file_path}",
        ]
    )
    return lines


def resolve_training_systemd_template() -> Path:
    program_dir = os.environ.get("YOAO_PROGRAM_DIR", "").strip()
    if program_dir:
        candidate = (
            Path(program_dir).expanduser().resolve()
            / "infra"
            / "systemd"
            / "yoao-training-executor@.service.in"
        )
        if candidate.is_file():
            return candidate
    return _SYSTEMD_TEMPLATE_PATH


def render_training_executor_systemd_unit(
    *,
    repo_root: str = "/opt/yoao",
    state_root: str = DEFAULT_TRAINING_STATE_ROOT,
    slot_env_dir: str = DEFAULT_TRAINING_SLOT_ENV_DIR,
    executor_python: str = "/opt/yoao/apps/training-executor/.venv/bin/python",
) -> str:
    template = resolve_training_systemd_template().read_text(encoding="utf-8")
    return (
        template.replace("@REPO_ROOT@", repo_root.rstrip("/"))
        .replace("@STATE_ROOT@", state_root.rstrip("/"))
        .replace("@SLOT_ENV_DIR@", slot_env_dir.rstrip("/"))
        .replace("@TRAINING_EXECUTOR_PYTHON@", executor_python)
    )


def render_manual_node_setup_command(
    *,
    node_id: str,
    api_base_url: str,
    issued_slots: Sequence[Mapping[str, Any]],
    state_root: str = DEFAULT_TRAINING_STATE_ROOT,
    slot_env_dir: str = DEFAULT_TRAINING_SLOT_ENV_DIR,
    repo_root: str = "/opt/yoao",
    executor_python: str = "/opt/yoao/apps/training-executor/.venv/bin/python",
) -> str:
    cleaned_slot_env_dir = slot_env_dir.rstrip("/") or DEFAULT_TRAINING_SLOT_ENV_DIR
    if not issued_slots:
        return (
            f"# 训练节点 {node_id} 已配置，复用现有槽位监督器与唯一 CPU 预览服务。\n"
            f"systemctl list-units {shlex.quote(f'yoao-training-executor@{node_id}-*.service')}"
        )

    preview_count = sum(1 for s in issued_slots if s.get("purpose") == "preview")
    if preview_count > 1:
        raise TrainingNodeError("单节点最多只能配置一个 CPU 预览服务")

    unit_body = render_training_executor_systemd_unit(
        repo_root=repo_root,
        state_root=state_root,
        slot_env_dir=cleaned_slot_env_dir,
        executor_python=executor_python,
    ).rstrip("\n")

    lines = [
        "set -euo pipefail",
        "umask 077",
        f"SLOT_ENV_DIR={shlex.quote(cleaned_slot_env_dir)}",
        'sudo install -d -m 0700 "$SLOT_ENV_DIR"',
        "sudo install -m 0644 /dev/stdin /etc/systemd/system/yoao-training-executor@.service <<'YOAO_UNIT_EOF'",
        unit_body,
        "YOAO_UNIT_EOF",
        "sudo systemctl daemon-reload",
    ]
    for slot in issued_slots:
        slot_id = str(slot["slot_id"])
        if not _SLOT_ID_RE.fullmatch(slot_id):
            raise TrainingNodeError(f"无效的训练槽位标识：{slot_id!r}")
        state_dir = str(slot["state_dir"])
        token = str(slot["token"])
        if _CONTROL_CHAR_RE.search(token) or not token:
            raise TrainingNodeError("槽位凭据无效")
        instance = unit_instance_name(node_id, slot_id)
        token_file = f"{cleaned_slot_env_dir}/{instance}.token"
        env_file = f"{cleaned_slot_env_dir}/{instance}.env"
        unit_name = systemd_unit_name(node_id, slot_id)
        env_lines = build_slot_supervisor_env_lines(
            node_id=node_id,
            api_base_url=api_base_url,
            slot=slot,
            token_file_path=token_file,
        )
        lines.extend(
            [
                f"sudo install -d -m 0700 {shlex.quote(state_dir)}",
                f"sudo install -m 0600 /dev/stdin {shlex.quote(token_file)} <<'YOAO_TOKEN_EOF'",
                token,
                "YOAO_TOKEN_EOF",
                f"sudo install -m 0600 /dev/stdin {shlex.quote(env_file)} <<'YOAO_ENV_EOF'",
                "\n".join(env_lines),
                "YOAO_ENV_EOF",
                f"sudo systemctl enable {shlex.quote(unit_name)}",
                f"sudo systemctl restart {shlex.quote(unit_name)}",
            ]
        )
    return "\n".join(lines)


def render_redacted_status_command(node_id: str, *, user_systemd: bool = True) -> str:
    scope_flag = "--user " if user_systemd else ""
    pattern = shlex.quote(f"yoao-training-executor@{node_id}-*.service")
    return f"systemctl {scope_flag}list-units {pattern}"


def _channel_slots(node: Mapping[str, Any]) -> list[dict[str, Any]]:
    if node.get("revoked"):
        return []
    return [
        {
            "slot_id": slot["slot_id"],
            "token_sha256": slot["token_sha256"],
            "purpose": slot["purpose"],
        }
        for slot in node.get("slots", ())
        if slot.get("installed") and not slot.get("revoked")
    ]


def channel_slots_sha256(slots: list[dict[str, Any]]) -> str:
    canonical = sorted(
        (slot["slot_id"], slot["purpose"], slot["token_sha256"]) for slot in slots
    )
    return hashlib.sha256(
        json.dumps(canonical, separators=(",", ":")).encode()
    ).hexdigest()


def _verified_control_channel_port(node: Mapping[str, Any]) -> int | None:
    target = node.get("ssh_target")
    if node["install_mode"] != "ssh" or node.get("revoked") or not target:
        return None
    from app.services.training_remote_channel import (
        get_training_channel_store,
        training_channel_is_active_and_usable,
    )

    channel = get_training_channel_store().get_channel(node["node_id"])
    if not channel or not training_channel_is_active_and_usable(channel)[0]:
        return None
    if (
        channel.get("node_id") != node["node_id"]
        or channel.get("ssh_host") != node["host"]
        or channel.get("ssh_port") != target["port"]
        or channel.get("ssh_username") != target["username"]
        or channel.get("expected_host_key_fingerprint")
        != target["host_key_fingerprint"]
    ):
        return None
    slots = _channel_slots(node)
    if (
        not slots
        or any(not s["installed"] and not s["revoked"] for s in node["slots"])
        or channel.get("slots_sha256") != channel_slots_sha256(slots)
    ):
        return None
    return channel["remote_bind_port"]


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
        ensure_private_state_dir(self.path.parent)
        atomic_write_text(self.path, json.dumps(data, indent=2, ensure_ascii=False))

    @staticmethod
    def _sanitize_node(
        node: Mapping[str, Any],
        *,
        training_leases_by_resource: Mapping[str, Any] | None = None,
        preview_leases_by_resource: Mapping[str, Any] | None = None,
        now_dt: datetime | None = None,
        preview_runtime_qualifier: Any | None = None,
    ) -> dict[str, Any]:
        ref_now = now_dt if now_dt is not None else datetime.now(UTC)
        cutoff = ref_now - timedelta(seconds=30)
        t_leases = training_leases_by_resource or {}
        p_leases = preview_leases_by_resource or {}

        slots: list[dict[str, Any]] = []
        for s in node.get("slots") or []:
            purpose: TrainingNodePurpose = (
                "preview" if s.get("purpose") == "preview" else "training"
            )
            res_id = str(s["resource_id"])
            gpu_uuid = s.get("physical_gpu_uuid")
            device_kind = (
                "cpu"
                if purpose == "preview"
                else _normalize_device_kind(
                    s.get("device_kind"), physical_gpu_uuid=gpu_uuid
                )
            )
            revoked = bool(s.get("revoked", False)) or bool(node.get("revoked", False))
            draining = bool(s.get("draining", False)) and not revoked
            installed = bool(s.get("installed", False))

            online = False
            busy = False
            runtime_qualified = True
            last_seen_at_iso: str | None = None
            active_subject_id: str | None = None
            execution_modes: list[str] = []
            discovered_local_plugins: list[dict[str, Any]] = []
            configured_device = (
                "cuda"
                if device_kind == "gpu"
                else ("mps" if device_kind == "mps" else "cpu")
            )
            effective_device: str | None = None
            available_devices: list[str] = []
            unified_memory_mb: int | None = None

            if purpose == "training":
                lease = t_leases.get(res_id)
                if lease is not None:
                    seen = getattr(lease, "last_seen_at", None)
                    if seen is not None:
                        last_seen_at_iso = seen.isoformat()
                        online = bool(seen > cutoff)
                    attempt_id = getattr(lease, "attempt_id", None)
                    busy = attempt_id is not None
                    if attempt_id is not None:
                        active_subject_id = str(attempt_id)
                    if online:
                        rt = getattr(lease, "runtime", {}) or {}
                        if isinstance(rt, dict):
                            execution_modes = [
                                str(m)
                                for m in (rt.get("execution_modes") or [])
                                if isinstance(m, str)
                            ]
                            discovered_local_plugins = [
                                dict(item)
                                for item in (rt.get("discovered_local_plugins") or [])
                                if isinstance(item, dict)
                            ]
                            if isinstance(rt.get("configured_device"), str):
                                configured_device = rt["configured_device"]
                            if isinstance(rt.get("effective_device"), str):
                                effective_device = rt["effective_device"]
                            if isinstance(rt.get("available_devices"), list):
                                available_devices = [
                                    str(d)
                                    for d in rt["available_devices"]
                                    if isinstance(d, str) and d.strip()
                                ]
                            if type(rt.get("unified_memory_mb")) is int:
                                unified_memory_mb = rt["unified_memory_mb"]
            else:
                lease = p_leases.get(res_id)
                if lease is not None:
                    seen = getattr(lease, "last_seen_at", None)
                    if seen is not None:
                        last_seen_at_iso = seen.isoformat()
                        online = bool(seen > cutoff)
                    preview_id = getattr(lease, "preview_id", None)
                    busy = preview_id is not None
                    if preview_id is not None:
                        active_subject_id = str(preview_id)
                    rt = getattr(lease, "runtime", {}) or {}
                    if callable(preview_runtime_qualifier):
                        runtime_qualified = bool(preview_runtime_qualifier(rt))
                    if online and isinstance(rt, dict):
                        execution_modes = [
                            str(m)
                            for m in (rt.get("execution_modes") or [])
                            if isinstance(m, str)
                        ]
                        discovered_local_plugins = [
                            dict(item)
                            for item in (rt.get("discovered_local_plugins") or [])
                            if isinstance(item, dict)
                        ]

            if online or last_seen_at_iso is not None:
                installed = True

            claimable = bool(
                not revoked
                and not draining
                and online
                and not busy
                and runtime_qualified
            )
            lifecycle_state = _derive_slot_lifecycle_state(
                revoked=revoked,
                installed=installed,
                online=online,
                claimable=claimable,
            )

            slots.append(
                {
                    "slot_id": str(s["slot_id"]),
                    "purpose": purpose,
                    "resource_id": res_id,
                    "device_kind": device_kind,
                    "configured_device": configured_device,
                    "effective_device": effective_device,
                    "available_devices": available_devices,
                    "unified_memory_mb": unified_memory_mb,
                    "physical_gpu_uuid": gpu_uuid,
                    "cpu_slot": s.get("cpu_slot"),
                    "state_dir": str(s["state_dir"]),
                    "token_id": str(s["token_id"]),
                    "generation": int(s.get("generation") or 1),
                    "installed": installed,
                    "installed_unit": s.get("installed_unit"),
                    "online": online,
                    "busy": busy,
                    "claimable": claimable,
                    "draining": draining,
                    "lifecycle_state": lifecycle_state,
                    "active_subject_id": active_subject_id,
                    "last_seen_at": last_seen_at_iso,
                    "execution_modes": execution_modes,
                    "discovered_local_plugins": discovered_local_plugins,
                    "revoked": revoked,
                    "created_at": str(s["created_at"]),
                    "installed_at": s.get("installed_at"),
                    "revoked_at": s.get("revoked_at"),
                }
            )

        node_revoked = bool(node.get("revoked", False))
        node_state = _derive_node_lifecycle_state(
            node_revoked=node_revoked, slots=slots
        )
        draining_any = any(s["draining"] for s in slots if not s["revoked"])
        api_base = normalize_api_base_url(str(node["api_base_url"]))
        port = _verified_control_channel_port(node)
        return {
            "node_id": str(node["node_id"]),
            "host": str(node["host"]),
            "install_mode": node["install_mode"],
            "api_base_url": api_base,
            "executor_api_url": resolve_executor_api_url(
                api_base, control_channel_port=port
            ),
            "control_channel_port": port,
            "preview_slot_id": str(node.get("preview_slot_id") or PREVIEW_SLOT_ID),
            "lifecycle_state": node_state,
            "draining": draining_any,
            "last_install_error": node.get("last_install_error"),
            "ssh_target": node.get("ssh_target"),
            "revoked": node_revoked,
            "created_at": str(node["created_at"]),
            "updated_at": str(node["updated_at"]),
            "slots": slots,
        }

    def list_nodes(
        self,
        *,
        training_leases_by_resource: Mapping[str, Any] | None = None,
        preview_leases_by_resource: Mapping[str, Any] | None = None,
        now_dt: datetime | None = None,
        preview_runtime_qualifier: Any | None = None,
    ) -> list[dict[str, Any]]:
        data = self._read_raw()
        nodes = [
            self._sanitize_node(
                v,
                training_leases_by_resource=training_leases_by_resource,
                preview_leases_by_resource=preview_leases_by_resource,
                now_dt=now_dt,
                preview_runtime_qualifier=preview_runtime_qualifier,
            )
            for v in data["nodes"].values()
            if isinstance(v, Mapping)
        ]
        return sorted(nodes, key=lambda n: n["node_id"])

    def get_node(
        self,
        node_id: str,
        *,
        training_leases_by_resource: Mapping[str, Any] | None = None,
        preview_leases_by_resource: Mapping[str, Any] | None = None,
        now_dt: datetime | None = None,
        preview_runtime_qualifier: Any | None = None,
    ) -> dict[str, Any] | None:
        data = self._read_raw()
        node = data["nodes"].get(node_id)
        if not isinstance(node, Mapping):
            return None
        return self._sanitize_node(
            node,
            training_leases_by_resource=training_leases_by_resource,
            preview_leases_by_resource=preview_leases_by_resource,
            now_dt=now_dt,
            preview_runtime_qualifier=preview_runtime_qualifier,
        )

    def channel_slots(self, node_id: str) -> list[dict[str, Any]]:
        """Keep draining supervisors authenticated until their lease ends."""
        node = self._read_raw()["nodes"].get(node_id)
        return _channel_slots(node) if node else []

    def active_training_slots(
        self, *, include_draining: bool = False
    ) -> list[dict[str, Any]]:
        data = self._read_raw()
        result: list[dict[str, Any]] = []
        seen_resources: set[str] = set()
        for node in data["nodes"].values():
            if not isinstance(node, Mapping) or node.get("revoked", False):
                continue
            for slot in node.get("slots") or []:
                if slot.get("revoked", False) or slot.get("purpose") != "training":
                    continue
                is_draining = bool(slot.get("draining", False))
                if is_draining and not include_draining:
                    continue
                res_id = str(slot.get("resource_id") or "").strip()
                if not res_id or res_id in seen_resources:
                    continue
                seen_resources.add(res_id)
                gpu_uuid = slot.get("physical_gpu_uuid")
                device_kind = _normalize_device_kind(
                    slot.get("device_kind"), physical_gpu_uuid=gpu_uuid
                )
                result.append(
                    {
                        "resource_id": res_id,
                        "device_kind": device_kind,
                        "gpu_uuid": gpu_uuid if device_kind == "gpu" else None,
                        "draining": is_draining,
                        "node_id": str(node["node_id"]),
                        "slot_id": str(slot["slot_id"]),
                    }
                )
        return result

    def active_preview_resource_ids(
        self, *, include_draining: bool = False
    ) -> list[str]:
        data = self._read_raw()
        result: list[str] = []
        seen: set[str] = set()
        for node in data["nodes"].values():
            if not isinstance(node, Mapping) or node.get("revoked", False):
                continue
            for slot in node.get("slots") or []:
                if slot.get("revoked", False) or slot.get("purpose") != "preview":
                    continue
                if slot.get("draining", False) and not include_draining:
                    continue
                res_id = str(slot.get("resource_id") or "").strip()
                if res_id and res_id not in seen:
                    seen.add(res_id)
                    result.append(res_id)
        return result

    def has_active_training_slots(self, *, include_draining: bool = False) -> bool:
        return bool(self.active_training_slots(include_draining=include_draining))

    def has_active_preview_slots(self, *, include_draining: bool = False) -> bool:
        return bool(self.active_preview_resource_ids(include_draining=include_draining))

    def is_resource_draining(self, resource_id: str) -> bool:
        data = self._read_raw()
        cleaned = resource_id.strip()
        for node in data["nodes"].values():
            if not isinstance(node, Mapping) or node.get("revoked", False):
                continue
            for slot in node.get("slots") or []:
                if slot.get("revoked", False):
                    continue
                if str(slot.get("resource_id") or "") == cleaned:
                    return bool(slot.get("draining", False))
        return False

    @staticmethod
    def _build_desired_slot_specs(
        *,
        node_id: str,
        state_root: str,
        gpus: Sequence[Mapping[str, Any]],
        cpu_slots: int = 1,
        mps_slots: int = 0,
    ) -> list[dict[str, Any]]:
        specs: list[dict[str, Any]] = []
        if gpus and mps_slots > 0:
            raise TrainingNodeError(
                "同一节点不能同时配置 CUDA GPU 与 Apple Silicon MPS 训练槽"
            )
        if gpus:
            seen_uuids: set[str] = set()
            for gpu in gpus:
                uuid_val = str(gpu.get("physical_gpu_uuid") or "").strip()
                if not _GPU_UUID_RE.fullmatch(uuid_val):
                    raise TrainingNodeError(f"无效的 GPU UUID：{uuid_val!r}")
                if uuid_val in seen_uuids:
                    continue
                seen_uuids.add(uuid_val)
                s_id = gpu_slot_id(uuid_val)
                specs.append(
                    {
                        "slot_id": s_id,
                        "purpose": "training",
                        "resource_id": training_gpu_resource_id(node_id, uuid_val),
                        "device_kind": "gpu",
                        "physical_gpu_uuid": uuid_val,
                        "cpu_slot": None,
                        "state_dir": f"{state_root}/{node_id}/{uuid_val}",
                    }
                )
        elif mps_slots > 0:
            s_id = mps_slot_id(0)
            specs.append(
                {
                    "slot_id": s_id,
                    "purpose": "training",
                    "resource_id": training_mps_resource_id(node_id, 0),
                    "device_kind": "mps",
                    "physical_gpu_uuid": None,
                    "cpu_slot": None,
                    "state_dir": f"{state_root}/{node_id}/{s_id}",
                }
            )
        else:
            count = max(1, min(32, int(cpu_slots)))
            for idx in range(count):
                s_id = cpu_slot_id(idx)
                specs.append(
                    {
                        "slot_id": s_id,
                        "purpose": "training",
                        "resource_id": training_cpu_resource_id(node_id, idx),
                        "device_kind": "cpu",
                        "physical_gpu_uuid": None,
                        "cpu_slot": idx,
                        "state_dir": f"{state_root}/{node_id}/{s_id}",
                    }
                )

        specs.append(
            {
                "slot_id": PREVIEW_SLOT_ID,
                "purpose": "preview",
                "resource_id": preview_cpu_resource_id(node_id),
                "device_kind": "cpu",
                "physical_gpu_uuid": None,
                "cpu_slot": None,
                "state_dir": f"{state_root}/{node_id}/augmentation-preview-cpu-0",
            }
        )
        return specs

    def provision_node(
        self,
        *,
        node_id: str,
        host: str,
        install_mode: TrainingNodeInstallMode,
        api_base_url: str,
        gpus: Sequence[Mapping[str, Any]] = (),
        cpu_slots: int = 1,
        mps_slots: int = 0,
        state_root: str = DEFAULT_TRAINING_STATE_ROOT,
        re_pair: bool = False,
        inflight_by_resource: Mapping[str, Sequence[str]] | None = None,
        ssh_target: Mapping[str, Any] | None = None,
        include_raw_tokens: bool = False,
    ) -> dict[str, Any]:
        cleaned_node_id = node_id.strip().lower()
        if not _NODE_ID_RE.fullmatch(cleaned_node_id):
            raise TrainingNodeError(
                "节点标识须为小写字母、数字、连字符或下划线（1..64字符）"
            )
        cleaned_host = host.strip()
        if not cleaned_host or _CONTROL_CHAR_RE.search(cleaned_host):
            raise TrainingNodeError("节点主机地址不能为空或包含非法字符")
        cleaned_api = normalize_api_base_url(api_base_url)
        if install_mode not in {"local", "ssh", "manual"}:
            raise TrainingNodeError(f"不支持的节点安装方式：{install_mode!r}")

        cleaned_state_root = state_root.strip() or DEFAULT_TRAINING_STATE_ROOT
        local_drive = (
            os.name == "nt"
            and install_mode == "local"
            and re.match(r"^[a-zA-Z]:[\\/]", cleaned_state_root) is not None
        )
        if local_drive:
            cleaned_state_root = cleaned_state_root.replace("\\", "/")
        cleaned_state_root = (
            cleaned_state_root.rstrip("/") or DEFAULT_TRAINING_STATE_ROOT
        )
        if (
            not (local_drive or cleaned_state_root.startswith("/"))
            or ".." in cleaned_state_root.split("/")
            or _CONTROL_CHAR_RE.search(cleaned_state_root)
        ):
            raise TrainingNodeError("状态根目录必须为合法绝对路径")

        desired_specs = self._build_desired_slot_specs(
            node_id=cleaned_node_id,
            state_root=cleaned_state_root,
            gpus=gpus,
            cpu_slots=cpu_slots,
            mps_slots=mps_slots,
        )
        desired_by_slot_id = {spec["slot_id"]: spec for spec in desired_specs}

        now = _utc_now_iso()
        data = self._read_raw()
        existing = data["nodes"].get(cleaned_node_id)
        inflight_map = {
            str(k): list(v) for k, v in (inflight_by_resource or {}).items() if v
        }

        reused_existing = False
        re_paired = False
        issued_tokens: list[dict[str, Any]] = []

        if isinstance(existing, dict) and not existing.get("revoked", False):
            existing_slots: list[dict[str, Any]] = list(existing.get("slots") or [])
            retired_creds: list[dict[str, Any]] = list(
                existing.get("retired_credentials") or []
            )
            active_existing = {
                str(s["slot_id"]): s
                for s in existing_slots
                if not s.get("revoked", False)
            }
            existing_api = normalize_api_base_url(str(existing["api_base_url"]))
            node_identity_changed = (
                str(existing["host"]).strip() != cleaned_host
                or existing_api != cleaned_api
                or existing.get("install_mode") != install_mode
                or (install_mode == "ssh" and existing.get("ssh_target") != ssh_target)
            )
            removed_slot_ids = set(active_existing.keys()) - set(
                desired_by_slot_id.keys()
            )
            any_currently_draining = any(
                bool(s.get("draining", False)) for s in active_existing.values()
            )
            requires_repair_check = bool(
                re_pair
                or node_identity_changed
                or removed_slot_ids
                or any_currently_draining
            )

            if requires_repair_check:
                affected_slot_ids = (
                    set(active_existing.keys())
                    if (re_pair or node_identity_changed or any_currently_draining)
                    else set(removed_slot_ids)
                )
                affected_resources = [
                    str(active_existing[sid]["resource_id"])
                    for sid in sorted(affected_slot_ids)
                    if sid in active_existing
                ]
                blocking = {
                    res_id: inflight_map[res_id]
                    for res_id in affected_resources
                    if res_id in inflight_map
                }
                if blocking:
                    for sid in affected_slot_ids:
                        if sid in active_existing:
                            active_existing[sid]["draining"] = True
                    existing["updated_at"] = now
                    data["nodes"][cleaned_node_id] = existing
                    self._write_raw(data)
                    raise TrainingNodeDrainingError(
                        cleaned_node_id,
                        draining_resources=list(blocking.keys()),
                        inflight_by_resource=blocking,
                    )

                re_paired = True
                max_prev_gen_by_slot: dict[str, int] = {}
                for sid in affected_slot_ids:
                    old_slot = active_existing.pop(sid, None)
                    if old_slot is not None:
                        old_gen = int(old_slot.get("generation") or 1)
                        max_prev_gen_by_slot[sid] = old_gen
                        retired_creds.append(
                            {
                                "slot_id": old_slot["slot_id"],
                                "resource_id": old_slot["resource_id"],
                                "token_id": old_slot["token_id"],
                                "token_sha256": old_slot.get("token_sha256"),
                                "generation": old_gen,
                                "revoked": True,
                                "revoked_at": now,
                            }
                        )
                existing_slots = [
                    s
                    for s in existing_slots
                    if s.get("revoked", False) or str(s["slot_id"]) in active_existing
                ]
                for spec in desired_specs:
                    sid = spec["slot_id"]
                    if sid in active_existing:
                        reused_existing = True
                        continue
                    token = _generate_scoped_token()
                    next_gen = max_prev_gen_by_slot.get(sid, 0) + 1
                    slot_rec = {
                        **spec,
                        "token_id": f"{cleaned_node_id}-{sid}-g{next_gen}-{secrets.token_hex(4)}",
                        "token_sha256": _hash_token(token),
                        "generation": next_gen,
                        "installed": False,
                        "installed_unit": None,
                        "draining": False,
                        "revoked": False,
                        "created_at": now,
                        "installed_at": None,
                        "revoked_at": None,
                    }
                    existing_slots.append(slot_rec)
                    issued_tokens.append(
                        {
                            **spec,
                            "token": token,
                            "generation": next_gen,
                            "rotate_credentials": next_gen > 1,
                        }
                    )
            else:
                reused_existing = True
                for spec in desired_specs:
                    sid = spec["slot_id"]
                    curr = active_existing.get(sid)
                    if curr is not None:
                        needs_install_resume = (
                            install_mode in {"local", "ssh"}
                            and not bool(curr.get("installed", False))
                            and str(curr["resource_id"]) not in inflight_map
                        )
                        if not needs_install_resume:
                            continue
                        old_gen = int(curr.get("generation") or 1)
                        retired_creds.append(
                            {
                                "slot_id": curr["slot_id"],
                                "resource_id": curr["resource_id"],
                                "token_id": curr["token_id"],
                                "token_sha256": curr.get("token_sha256"),
                                "generation": old_gen,
                                "revoked": True,
                                "revoked_at": now,
                            }
                        )
                        next_gen = old_gen + 1
                        token = _generate_scoped_token()
                        curr["token_id"] = (
                            f"{cleaned_node_id}-{sid}-g{next_gen}-{secrets.token_hex(4)}"
                        )
                        curr["token_sha256"] = _hash_token(token)
                        curr["generation"] = next_gen
                        curr["state_dir"] = spec["state_dir"]
                        curr["resource_id"] = spec["resource_id"]
                        curr["device_kind"] = spec["device_kind"]
                        curr["draining"] = False
                        issued_tokens.append(
                            {
                                **spec,
                                "token": token,
                                "generation": next_gen,
                                "rotate_credentials": True,
                            }
                        )
                        continue

                    token = _generate_scoped_token()
                    slot_rec = {
                        **spec,
                        "token_id": f"{cleaned_node_id}-{sid}-g1-{secrets.token_hex(4)}",
                        "token_sha256": _hash_token(token),
                        "generation": 1,
                        "installed": False,
                        "installed_unit": None,
                        "draining": False,
                        "revoked": False,
                        "created_at": now,
                        "installed_at": None,
                        "revoked_at": None,
                    }
                    existing_slots.append(slot_rec)
                    issued_tokens.append(
                        {
                            **spec,
                            "token": token,
                            "generation": 1,
                            "rotate_credentials": False,
                        }
                    )

            existing["slots"] = existing_slots
            existing["retired_credentials"] = retired_creds
            existing["host"] = cleaned_host
            existing["install_mode"] = install_mode
            existing["api_base_url"] = cleaned_api
            existing["state_root"] = cleaned_state_root
            if ssh_target is not None:
                existing["ssh_target"] = dict(ssh_target)
            existing["updated_at"] = now
            data["nodes"][cleaned_node_id] = existing
            self._write_raw(data)
            node_out = self._sanitize_node(existing)
        else:
            prev_max_gen: dict[str, int] = {}
            retired_creds = []
            if isinstance(existing, dict):
                retired_creds = list(existing.get("retired_credentials") or [])
                for old_s in existing.get("slots") or []:
                    sid = str(old_s.get("slot_id") or "")
                    old_gen = int(old_s.get("generation") or 1)
                    prev_max_gen[sid] = max(prev_max_gen.get(sid, 0), old_gen)
                    retired_creds.append(
                        {
                            "slot_id": sid,
                            "resource_id": old_s.get("resource_id"),
                            "token_id": old_s.get("token_id"),
                            "token_sha256": old_s.get("token_sha256"),
                            "generation": old_gen,
                            "revoked": True,
                            "revoked_at": now,
                        }
                    )

            slots: list[dict[str, Any]] = []
            for spec in desired_specs:
                sid = spec["slot_id"]
                next_gen = prev_max_gen.get(sid, 0) + 1
                token = _generate_scoped_token()
                slot_rec = {
                    **spec,
                    "token_id": f"{cleaned_node_id}-{sid}-g{next_gen}-{secrets.token_hex(4)}",
                    "token_sha256": _hash_token(token),
                    "generation": next_gen,
                    "installed": False,
                    "installed_unit": None,
                    "draining": False,
                    "revoked": False,
                    "created_at": now,
                    "installed_at": None,
                    "revoked_at": None,
                }
                slots.append(slot_rec)
                issued_tokens.append(
                    {
                        **spec,
                        "token": token,
                        "generation": next_gen,
                        "rotate_credentials": next_gen > 1,
                    }
                )

            node_rec = {
                "node_id": cleaned_node_id,
                "host": cleaned_host,
                "install_mode": install_mode,
                "api_base_url": cleaned_api,
                "state_root": cleaned_state_root,
                "preview_slot_id": PREVIEW_SLOT_ID,
                "ssh_target": dict(ssh_target) if ssh_target is not None else None,
                "last_install_error": None,
                "revoked": False,
                "created_at": now,
                "updated_at": now,
                "slots": slots,
                "retired_credentials": retired_creds,
            }
            data["nodes"][cleaned_node_id] = node_rec
            self._write_raw(data)
            node_out = self._sanitize_node(node_rec)

        setup_command = (
            render_manual_node_setup_command(
                node_id=cleaned_node_id,
                api_base_url=cleaned_api,
                issued_slots=issued_tokens,
                state_root=cleaned_state_root,
            )
            if install_mode == "manual"
            else render_redacted_status_command(cleaned_node_id, user_systemd=True)
        )
        result: dict[str, Any] = {
            "node": node_out,
            "reused_existing": reused_existing,
            "re_paired": re_paired,
            "newly_issued_slots": len(issued_tokens),
            "configured_units": [],
            "skipped_existing": [],
            "manual_setup_command": setup_command,
            "contains_lease_signing_key": False,
        }
        if include_raw_tokens:
            result["_issued_slots"] = issued_tokens
        return result

    def mark_slots_installed(
        self,
        node_id: str,
        installed_units_by_slot_id: Mapping[str, str],
        *,
        error_message: str | None = None,
    ) -> dict[str, Any]:
        data = self._read_raw()
        node = data["nodes"].get(node_id)
        if not isinstance(node, dict):
            raise TrainingNodeError(f"未找到训练节点：{node_id}")
        now = _utc_now_iso()
        for slot in node.get("slots") or []:
            if slot.get("revoked", False):
                continue
            sid = str(slot["slot_id"])
            if sid in installed_units_by_slot_id:
                slot["installed"] = True
                slot["installed_unit"] = installed_units_by_slot_id[sid]
                slot["installed_at"] = slot.get("installed_at") or now
                slot["draining"] = False
        node["last_install_error"] = error_message
        node["updated_at"] = now
        data["nodes"][node_id] = node
        self._write_raw(data)
        return self._sanitize_node(node)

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
                s["draining"] = False
                s["revoked_at"] = now
        else:
            matched = False
            for s in node.get("slots") or []:
                if s["slot_id"] == slot_id:
                    s["revoked"] = True
                    s["draining"] = False
                    s["revoked_at"] = now
                    matched = True
            if not matched:
                raise TrainingNodeError(f"节点 {node_id} 不存在槽位 {slot_id}")
            if all(s.get("revoked", False) for s in (node.get("slots") or [])):
                node["revoked"] = True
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
        if not is_scoped_executor_token(token):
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
                        draining=bool(slot.get("draining", False)),
                        token_id=str(slot.get("token_id") or ""),
                        generation=int(slot.get("generation") or 1),
                    )
        return None
