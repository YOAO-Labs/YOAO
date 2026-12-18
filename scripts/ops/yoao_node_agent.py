from __future__ import annotations

from dataclasses import asdict, dataclass, field
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
from typing import Any, Literal, Mapping

_FORBIDDEN_CHILD_ENV_PREFIXES = (
    "SECRET_KEY",
    "DATABASE_URL",
    "TRAINING_EXECUTOR_TOKEN",
    "TRAINING_LEASE_SIGNING_KEY",
    "TRAINING_PREVIEW_LEASE_SIGNING_KEY",
    "YOAO_NODE_",
    "YOAO_API_KEY",
    "AWS_SECRET_",
    "MINIO_ROOT_",
)


def sanitize_child_subprocess_env(env: Mapping[str, str]) -> dict[str, str]:
    return {
        key: val
        for key, val in env.items()
        if not any(
            key.upper().startswith(prefix) for prefix in _FORBIDDEN_CHILD_ENV_PREFIXES
        )
    }


NODE_AGENT_VERSION = "1.0.0"
NODE_PREVIEW_RESOURCE_ID = "augmentation-preview/cpu-0"
_IMMUTABLE_IMAGE_RE = re.compile(r"^[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$")
_GPU_UUID_RE = re.compile(r"^(?:GPU|MIG)-[0-9a-fA-F-]+$")


class NodeAgentError(RuntimeError):
    pass


@dataclass(frozen=True)
class PhysicalGpuDevice:
    uuid: str
    name: str
    driver_version: str


@dataclass(frozen=True)
class SlotLayout:
    slot_id: str
    resource_id: str
    device_kind: Literal["gpu", "cpu"]
    gpu_uuid: str | None
    slot_dir: Path
    executor_json: Path
    assignment_json: Path
    lock_file: Path
    work_dir: Path


@dataclass(frozen=True)
class LaunchRuntimeEvidence:
    agent_version: str
    execution_runtime: str
    recovery_runtime: str | None
    slot_id: str
    resource_id: str
    artifact_digest: str
    physical_gpu_uuid: str | None
    spawn_intent_id: str
    container_image_id: str | None = None
    container_repo_digests: tuple[str, ...] = field(default_factory=tuple)

    def with_recovery_uploader(self, recovery_runtime: str) -> "LaunchRuntimeEvidence":
        return LaunchRuntimeEvidence(
            agent_version=self.agent_version,
            execution_runtime=self.execution_runtime,
            recovery_runtime=recovery_runtime,
            slot_id=self.slot_id,
            resource_id=self.resource_id,
            artifact_digest=self.artifact_digest,
            physical_gpu_uuid=self.physical_gpu_uuid,
            spawn_intent_id=self.spawn_intent_id,
            container_image_id=self.container_image_id,
            container_repo_digests=self.container_repo_digests,
        )


def discover_host_gpus(
    *,
    query_output: str | None = None,
) -> list[PhysicalGpuDevice]:
    if query_output is None:
        if shutil.which("nvidia-smi") is None:
            return []
        try:
            query_output = subprocess.check_output(
                [
                    "nvidia-smi",
                    "--query-gpu=uuid,name,driver_version",
                    "--format=csv,noheader",
                ],
                text=True,
                timeout=10,
            )
        except (OSError, subprocess.SubprocessError):
            return []

    devices: list[PhysicalGpuDevice] = []
    seen_uuids: set[str] = set()
    for line in query_output.strip().splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 3 or not parts[0]:
            continue
        uuid_val, name, driver = parts[0], parts[1], parts[2]
        if uuid_val in seen_uuids:
            raise NodeAgentError(f"Duplicate physical GPU UUID detected: {uuid_val}")
        seen_uuids.add(uuid_val)
        devices.append(
            PhysicalGpuDevice(uuid=uuid_val, name=name, driver_version=driver)
        )
    return devices


def build_slot_layouts(
    *,
    node_id: str,
    state_dir: Path,
    gpu_uuids: list[str],
    cpu_slots: int,
    available_gpus: list[PhysicalGpuDevice] | None = None,
) -> list[SlotLayout]:
    if len(set(gpu_uuids)) != len(gpu_uuids):
        raise NodeAgentError(
            "Duplicate GPU UUID configured across slots; each physical GPU may belong to at most one slot."
        )
    known_gpu_map = (
        {dev.uuid: dev for dev in available_gpus}
        if available_gpus is not None
        else None
    )
    layouts: list[SlotLayout] = []
    slots_root = state_dir / "slots"
    slots_root.mkdir(parents=True, mode=0o700, exist_ok=True)
    os.chmod(slots_root, 0o700)

    for gpu_uuid in gpu_uuids:
        if _GPU_UUID_RE.fullmatch(gpu_uuid) is None:
            raise NodeAgentError(f"Invalid GPU UUID: {gpu_uuid}")
        if known_gpu_map is not None and gpu_uuid not in known_gpu_map:
            raise NodeAgentError(f"Configured GPU UUID {gpu_uuid} not found on host")
        resource_id = f"{node_id}/{gpu_uuid}"
        safe_name = f"gpu-{hashlib.sha256(resource_id.encode()).hexdigest()[:16]}"
        slot_dir = slots_root / safe_name
        work_dir = slot_dir / "work"
        work_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        layouts.append(
            SlotLayout(
                slot_id=safe_name,
                resource_id=resource_id,
                device_kind="gpu",
                gpu_uuid=gpu_uuid,
                slot_dir=slot_dir,
                executor_json=slot_dir / "executor.json",
                assignment_json=slot_dir / "assignment.json",
                lock_file=slot_dir / "slot.lock",
                work_dir=work_dir,
            )
        )

    for idx in range(max(0, cpu_slots)):
        resource_id = f"{node_id}/cpu-{idx}"
        safe_name = f"cpu-{idx}"
        slot_dir = slots_root / safe_name
        work_dir = slot_dir / "work"
        work_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        layouts.append(
            SlotLayout(
                slot_id=safe_name,
                resource_id=resource_id,
                device_kind="cpu",
                gpu_uuid=None,
                slot_dir=slot_dir,
                executor_json=slot_dir / "executor.json",
                assignment_json=slot_dir / "assignment.json",
                lock_file=slot_dir / "slot.lock",
                work_dir=work_dir,
            )
        )
    return layouts


def check_container_daemon_security(
    *,
    container_enabled: bool,
    docker_host_env: str = "",
    docker_socket_path: Path | None = None,
    runtime_binary: str | None = None,
) -> dict[str, object]:
    if not container_enabled:
        return {
            "ok": True,
            "container_enabled": False,
            "bridge_containers": 0,
            "injected_docker_sockets": 0,
            "detail": "Container execution disabled; local_process mode does not require Docker.",
        }
    if docker_host_env and not docker_host_env.startswith("unix://"):
        raise NodeAgentError(
            f"Refusing remote Docker daemon ({docker_host_env}) to interpret host bind mounts."
        )
    sock = docker_socket_path or Path("/var/run/docker.sock")
    if sock.exists():
        mode = stat.S_IMODE(sock.stat().st_mode)
        if (mode & 0o006) == 0o006:
            raise NodeAgentError(
                f"Docker socket {sock} is world-writable ({oct(mode)}); chmod 666 is forbidden."
            )
    binary = runtime_binary if runtime_binary is not None else shutil.which("docker")
    if not binary:
        raise NodeAgentError(
            "Container execution enabled but local docker runtime is missing."
        )
    return {
        "ok": True,
        "container_enabled": True,
        "runtime_binary": binary,
        "bridge_containers": 0,
        "injected_docker_sockets": 0,
    }


def verify_container_artifact_and_build_command(
    *,
    image_ref: str,
    inspected_repo_digests: list[str],
    inspected_image_id: str,
    inspected_platform: str,
    expected_platform: str,
    input_dir: Path,
    models_dir: Path,
    output_dir: Path,
    slot: SlotLayout,
    attempt_id: str,
    cpu_limit: str = "4",
    memory_limit: str = "8g",
    pids_limit: int = 256,
    shm_size: str = "2g",
    run_uid_gid: str = "65532:65532",
) -> list[str]:
    if _IMMUTABLE_IMAGE_RE.fullmatch(image_ref) is None:
        raise NodeAgentError(
            "Container training requires an immutable repository@sha256 digest"
        )
    if image_ref not in inspected_repo_digests:
        raise NodeAgentError(
            f"Image RepoDigests do not contain frozen digest {image_ref}"
        )
    if not inspected_image_id.startswith("sha256:"):
        raise NodeAgentError("Missing concrete container ImageID")
    if inspected_platform != expected_platform:
        raise NodeAgentError(
            f"Image platform {inspected_platform} does not match host {expected_platform}"
        )
    for host_path, label in (
        (input_dir, "input_dir"),
        (models_dir, "models_dir"),
        (output_dir, "output_dir"),
    ):
        if not host_path.is_absolute():
            raise NodeAgentError(f"{label} must be an absolute host path")

    cmd = [
        "docker",
        "run",
        "--rm",
        "--network=none",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges:true",
        f"--user={run_uid_gid}",
        f"--cpus={cpu_limit}",
        f"--memory={memory_limit}",
        f"--pids-limit={pids_limit}",
        f"--shm-size={shm_size}",
        "--label",
        f"yoao.attempt_id={attempt_id}",
        "--label",
        f"yoao.slot_id={slot.slot_id}",
        "--label",
        "yoao.managed=true",
        "-v",
        f"{input_dir}:/work/input:ro",
        "-v",
        f"{models_dir}:/models:ro",
        "-v",
        f"{output_dir}:/work/output:rw",
    ]
    if slot.device_kind == "gpu":
        if not slot.gpu_uuid:
            raise NodeAgentError("GPU slot missing physical UUID")
        cmd.extend(["--gpus", f"device={slot.gpu_uuid}"])
    cmd.append(image_ref)
    return cmd


def verify_local_trainer_artifact(
    *,
    entrypoint_path: Path,
    expected_entrypoint_sha256: str,
    lockfile_path: Path,
    expected_lockfile_sha256: str,
    allowed_entrypoints: frozenset[Path],
    os_isolation_supported: bool,
    slot: SlotLayout,
    base_env: Mapping[str, str],
) -> dict[str, str]:
    if not os_isolation_supported:
        raise NodeAgentError(
            "Refusing local_process training when OS isolation cannot be enforced"
        )
    resolved_entry = entrypoint_path.resolve()
    if resolved_entry not in {p.resolve() for p in allowed_entrypoints}:
        raise NodeAgentError(
            "Local training entrypoint is not pre-authorized on this node"
        )
    actual_entry_sha = hashlib.sha256(resolved_entry.read_bytes()).hexdigest()
    if actual_entry_sha != expected_entrypoint_sha256:
        raise NodeAgentError("Local training entrypoint digest mismatch")
    actual_lock_sha = hashlib.sha256(lockfile_path.resolve().read_bytes()).hexdigest()
    if actual_lock_sha != expected_lockfile_sha256:
        raise NodeAgentError("Local training lockfile digest mismatch")

    child_env = sanitize_child_subprocess_env(base_env)
    child_env["TRAINING_ENABLE_EMBEDDED_PREVIEW"] = "0"
    if slot.device_kind == "gpu" and slot.gpu_uuid:
        child_env["CUDA_VISIBLE_DEVICES"] = slot.gpu_uuid
    else:
        child_env["CUDA_VISIBLE_DEVICES"] = ""
    return child_env


def build_node_agent_topology(
    *,
    node_id: str,
    state_dir: Path,
    gpu_uuids: list[str],
    cpu_slots: int,
    available_gpus: list[PhysicalGpuDevice] | None = None,
) -> dict[str, object]:
    slots = build_slot_layouts(
        node_id=node_id,
        state_dir=state_dir,
        gpu_uuids=gpu_uuids,
        cpu_slots=cpu_slots,
        available_gpus=available_gpus,
    )
    return {
        "agent_version": NODE_AGENT_VERSION,
        "node_id": node_id,
        "install_units_per_node": 1,
        "bridge_containers": 0,
        "injected_docker_sockets": 0,
        "roles": {
            "deploy_runner": {"enabled": True},
            "training_slots": [
                {
                    "slot_id": slot.slot_id,
                    "resource_id": slot.resource_id,
                    "device_kind": slot.device_kind,
                    "gpu_uuid": slot.gpu_uuid,
                    "state_dir": str(slot.slot_dir),
                    "embedded_preview_enabled": False,
                }
                for slot in slots
            ],
            "augmentation_preview": {
                "resource_id": NODE_PREVIEW_RESOURCE_ID,
                "singleton": True,
                "cuda_visible_devices": "",
            },
        },
    }


def migrate_legacy_training_state(
    *,
    legacy_state_dir: Path,
    slot: SlotLayout,
) -> dict[str, object]:
    copied: list[str] = []
    for filename in ("executor.json", "assignment.json"):
        src = legacy_state_dir / filename
        if src.is_file():
            dest = slot.slot_dir / filename
            if dest.exists():
                raise NodeAgentError(
                    f"Refusing to overwrite existing slot state: {dest}"
                )
            shutil.copy2(src, dest)
            os.chmod(dest, 0o600)
            copied.append(filename)
    return {
        "migrated_files": copied,
        "legacy_preserved": True,
        "target_slot": slot.slot_id,
    }


def persist_launch_evidence(
    attempt_log_path: Path,
    evidence: LaunchRuntimeEvidence,
) -> dict[str, Any]:
    payload = asdict(evidence)
    attempt_log_path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    tmp = attempt_log_path.with_suffix(".tmp")
    tmp.write_text(
        json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    os.chmod(tmp, 0o600)
    os.replace(tmp, attempt_log_path)
    return payload
