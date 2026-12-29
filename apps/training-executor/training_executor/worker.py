"""Single-resource supervisor with durable claims, heartbeats and upload recovery."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from yoao.contracts.inference.os_primitives import (
    FileLockHandle,
    acquire_file_lock,
    check_owner_matches_current_user,
    check_private_mode,
    lock_fd,
)
import hashlib
import json
import math
import os
from pathlib import Path
import platform
import re
import signal
import stat
import subprocess
import sys
import threading
import time
from typing import Any
import uuid

import httpx
import psutil
from yoao.contracts.training.assets import (
    available_asset_digests,
    resolve_asset,
)
from yoao.contracts.training.observability import (
    FAILURE_CODES,
    InputMismatchError,
    failure_receipt,
    redact_text,
)
from yoao.contracts.training.trainer_plugin import (
    TRAINER_PROTOCOL_VERSION,
    TrainerCapabilitiesV1,
    TrainEventV1,
    TrainReceiptV1,
    TrainSpecV1,
    atomic_write_json,
    canonical_json_digest,
    trainer_entrypoint_digest,
)
from yoao._trainer_trial import (
    TrainerTrialError,
    build_trial_train_spec,
    parse_validate_config_stdout,
    set_tree_readonly,
    verify_trial_output_directory,
    write_fixed_trial_fixture,
)
from yoao.container_runtime import ContainerRuntimePort

from .dataset_cache import sync_frozen_dataset
from .files import (
    atomic_json,
    digest_file,
    immutable_copy,
    resumable_download,
    resumable_upload,
    should_trust_proxy_env,
)
from .process_identity import (
    capture_process_identity,
    terminate_verified_process,
    verify_physical_process,
)
from .plugin_runner import (
    JobHandle,
    LeaseRetainedError,
    LocalPluginTrustError,
    build_oneshot_trainer_container_spec,
    build_train_container_spec,
    discover_local_trainer_plugins,
    index_approved_local_plugins,
    launch_container_job,
    launch_local_process,
    live_group,
    reconcile_container_by_id_or_name,
    reconcile_orphan_containers,
    resolve_approved_local_identity,
    resolve_container_runtime,
    resolve_local_plugin_entrypoint,
    stop_process_group,
    trainer_container_labels,
    trainer_container_name,
    validate_plugin_entrypoint,
    verify_local_trainer_artifact,
)

_UNSET = object()
_IMAGE_REFERENCE_RE = re.compile(r"[^@\s]+@(sha256:[0-9a-f]{64})")
_CPU_SLOT_RE = re.compile(r"^[0-9]{1,6}$")
_CHECKPOINT_EPOCH_RE = re.compile(r"^checkpoint-([0-9]{1,4})\.[a-zA-Z0-9_-]{1,32}$")
_MAX_CHECKPOINT_BYTES = 2 * 1024 * 1024 * 1024
_VALID_EVENT_PHASES = frozenset({"preparing", "training", "evaluating", "uploading"})
_SUPERVISOR_OWNED_ARTIFACTS = frozenset(
    {"manifest.json", "train.log", "observability.json", "config.json", "result.json"}
)
_MAX_UPLOAD_ARTIFACTS = 12


class RetiredAttempt(Exception):
    pass


class StopTraining(Exception):
    pass


def retryable_publication_response(response, *, storage=False):
    """Classify transient HTTP failures without relaxing immutable API conflicts."""
    status = response.status_code
    if status >= 500 or status in {408, 425, 429}:
        return True
    if storage:
        return status in {403, 404, 409}
    if status != 409:
        return False
    try:
        detail = response.json().get("detail")
    except (ValueError, AttributeError):
        return False
    return isinstance(detail, dict) and detail.get("reason") in {
        "account_busy",
        "membership_busy",
        "project_busy",
    }


def require_upload_response(response, target):
    """A prior conditional upload must still pass the API's finish verification."""
    if response.status_code != 412 or target["headers"].get("If-None-Match") != "*":
        response.raise_for_status()


def _parse_image_reference(raw: str, *, required: bool) -> str | None:
    if not raw:
        if required:
            raise ValueError("An immutable executor image reference is required")
        return None
    selected_image = _IMAGE_REFERENCE_RE.fullmatch(raw)
    if selected_image is None:
        raise ValueError("An immutable executor image reference is required")
    return selected_image[1]


def _probe_nvidia_gpu(configured_gpu_uuid: str) -> tuple[str | None, str | None]:
    try:
        raw_rows = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=uuid,name,driver_version",
                "--format=csv,noheader",
            ],
            text=True,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise RuntimeError(
            "Executor could not query physical GPUs via nvidia-smi"
        ) from exc
    matches: list[tuple[str | None, str | None]] = []
    for line in raw_rows.strip().splitlines():
        parts = [item.strip() for item in line.split(",")]
        if not parts or not parts[0]:
            continue
        if parts[0] == configured_gpu_uuid:
            gpu_name = parts[1] if len(parts) > 1 and parts[1] else None
            driver_version = parts[2] if len(parts) > 2 and parts[2] else None
            matches.append((gpu_name, driver_version))
    if len(matches) != 1:
        raise RuntimeError(
            "Executor must match exactly one physical GPU for configured UUID"
        )
    return matches[0]


def _probe_apple_mps() -> dict[str, Any]:
    if platform.system() != "Darwin" or platform.machine().lower() not in {
        "arm64",
        "aarch64",
    }:
        raise RuntimeError("Apple Silicon MPS requires macOS arm64")
    chip_name: str | None = None
    unified_memory_mb: int | None = None
    try:
        raw_brand = subprocess.check_output(
            ["sysctl", "-n", "machdep.cpu.brand_string"],
            text=True,
            timeout=2,
        ).strip()
        if raw_brand:
            chip_name = raw_brand
    except (OSError, subprocess.SubprocessError):
        chip_name = None
    try:
        raw_mem = subprocess.check_output(
            ["sysctl", "-n", "hw.memsize"],
            text=True,
            timeout=2,
        ).strip()
        mem_bytes = int(raw_mem)
        if mem_bytes > 0:
            unified_memory_mb = mem_bytes // (1024 * 1024)
    except (OSError, ValueError, subprocess.SubprocessError):
        unified_memory_mb = None
    torch_verified = False
    try:
        import torch  # type: ignore[import-not-found]
    except ImportError:
        torch = None
    if torch is not None:
        mps_backend = getattr(getattr(torch, "backends", None), "mps", None)
        is_built = bool(mps_backend and mps_backend.is_built())
        is_available = bool(mps_backend and mps_backend.is_available())
        if not (is_built and is_available):
            raise RuntimeError("PyTorch MPS backend is not available on this host")
        torch_verified = True
    return {
        "mps_device_id": "mps:0",
        "mps_chip_name": chip_name,
        "unified_memory_mb": unified_memory_mb,
        "mps_torch_verified": torch_verified,
    }


def _cpu_slot() -> str:
    raw = os.environ.get("TRAINING_CPU_SLOT", "0").strip()
    if _CPU_SLOT_RE.fullmatch(raw) is None:
        raise ValueError("TRAINING_CPU_SLOT must be a non-negative integer")
    return str(int(raw))


def evaluate_mps_unified_memory_guard(
    sample: Mapping[str, Any],
    *,
    required_headroom_mb: int = 2048,
    min_free_ratio: float = 0.15,
    block_on_warn: bool = False,
) -> tuple[bool, str]:
    """Enforce Apple Silicon MPS unified-memory pressure without CUDA VRAM thresholds."""
    total_mb = int(sample.get("total_mb") or 0)
    available_mb = int(sample.get("available_mb") or 0)
    pressure = str(sample.get("pressure_level") or "normal").strip().lower()
    if total_mb <= 0 or available_mb < 0:
        return False, "mps_unified_memory_snapshot_invalid"
    free_ratio = available_mb / total_mb
    if pressure == "critical":
        return False, "mps_unified_memory_pressure_critical"
    if block_on_warn and pressure == "warn":
        return False, "mps_unified_memory_pressure_warn"
    if available_mb < required_headroom_mb:
        return False, "mps_unified_memory_headroom_insufficient"
    if free_ratio < min_free_ratio:
        return False, "mps_unified_memory_free_ratio_below_floor"
    return True, "mps_unified_memory_ok"


def verify_training_exit_proof(
    journal: Mapping[str, Any],
    *,
    expected_attempt_id: str | None = None,
    container_runtime: ContainerRuntimePort | None = None,
) -> dict[str, Any]:
    """Prove physical training process/container exit before releasing device occupancy."""
    attempt_id = expected_attempt_id or str(
        (journal.get("assignment") or {}).get("attempt_id") or ""
    )
    container_id = journal.get("container_id")
    container_name = journal.get("container_name")
    if container_id or container_name:
        if container_runtime is None:
            return {
                "proven": False,
                "verification_state": "container_runtime_unavailable",
                "attempt_id": attempt_id,
                "reason": "container_runtime_unavailable",
            }
        try:
            if container_id:
                inspection = container_runtime.inspect_container(
                    container_id=str(container_id)
                )
            else:
                inspection = container_runtime.inspect_container(
                    name=str(container_name)
                )
        except Exception:
            return {
                "proven": False,
                "verification_state": "container_inspect_failed",
                "attempt_id": attempt_id,
                "reason": "container_inspect_failed",
            }
        if inspection is not None and inspection.state.running:
            return {
                "proven": False,
                "verification_state": "container_running",
                "attempt_id": attempt_id,
                "reason": "container_still_running",
            }
        return {
            "proven": True,
            "verification_state": "container_exited",
            "attempt_id": attempt_id,
            "reason": "container_exit_verified",
        }
    recorded = journal.get("process")
    state = verify_physical_process(
        recorded if isinstance(recorded, Mapping) else None,
        expected_attempt_id=attempt_id or None,
    )
    proven = state in {"exited_or_reused", "rebooted", "unrecorded"}
    return {
        "proven": proven,
        "verification_state": state,
        "attempt_id": attempt_id,
        "reason": "process_exit_verified" if proven else state,
    }


def runtime_identity(
    *,
    container_runtime_available: bool | None = None,
    discovered_local_plugins: Sequence[Mapping[str, Any]] | None = None,
    force_cpu: bool = False,
    node_id: str | None = None,
    resource_id: str | None = None,
):
    from yoao.contracts.training.budget import POLICY_DIGEST as BUDGET_POLICY_DIGEST
    from yoao.contracts.training.input_membership import (
        POLICY_DIGEST as INPUT_POLICY_DIGEST,
    )
    from yoao.contracts.training.preview import POLICY_DIGEST

    device_env = os.environ.get("TRAINING_DEVICE_KIND", "").strip().lower()
    if device_env not in {"", "gpu", "cuda", "mps", "cpu"}:
        raise ValueError(f"Unsupported TRAINING_DEVICE_KIND: {device_env}")
    if force_cpu and device_env in {"gpu", "cuda", "mps"}:
        raise ValueError("Preview-only supervisor requires TRAINING_DEVICE_KIND=cpu")
    models_dir = os.environ.get("TRAINING_MODELS_DIR", "/models")
    if force_cpu or device_env == "cpu":
        device_kind = "cpu"
    elif device_env == "mps":
        device_kind = "mps"
    else:
        device_kind = "gpu"
    mps_info: dict[str, Any] = {
        "mps_device_id": None,
        "mps_chip_name": None,
        "unified_memory_mb": None,
        "mps_torch_verified": None,
    }
    if device_kind == "gpu":
        gpu_uuid: str | None = os.environ["TRAINING_GPU_UUID"]
        gpu_name, driver_version = _probe_nvidia_gpu(gpu_uuid)
        configured_device = "cuda"
        effective_device = "cuda"
        available_devices = ["cuda", "cpu"]
    elif device_kind == "mps":
        mps_info = _probe_apple_mps()
        gpu_uuid = None
        gpu_name = None
        driver_version = None
        configured_device = "mps"
        effective_device = "mps"
        available_devices = ["mps", "cpu"]
    else:
        _cpu_slot()
        gpu_uuid = None
        gpu_name = None
        driver_version = None
        configured_device = "cpu"
        effective_device = "cpu"
        available_devices = ["cpu"]
    image_digest = _parse_image_reference(
        os.environ.get("TRAINING_IMAGE_REFERENCE", ""), required=False
    )
    discovered = (
        discover_local_trainer_plugins(node_id=node_id, resource_id=resource_id)
        if discovered_local_plugins is None
        else [dict(item) for item in discovered_local_plugins]
    )
    has_container = (
        resolve_container_runtime() is not None
        if container_runtime_available is None
        else bool(container_runtime_available)
    )
    execution_modes: list[str] = []
    if has_container and device_kind != "mps":
        execution_modes.append("container")
    execution_modes.append("local_process")
    return {
        "executor_protocol": 3,
        "trainer_protocols": [TRAINER_PROTOCOL_VERSION],
        "execution_modes": execution_modes,
        "discovered_local_plugins": discovered,
        "device_kind": device_kind,
        "configured_device": configured_device,
        "effective_device": effective_device,
        "available_devices": available_devices,
        "gpu_uuid": gpu_uuid,
        "gpu_name": gpu_name,
        "driver_version": driver_version,
        **mps_info,
        "image_digest": image_digest,
        "training_saved_prefix_schema": 2,
        "preview_protocol": 1,
        "observability_protocol": 1,
        "native_budget_policy_digest": BUDGET_POLICY_DIGEST,
        "input_receipt_policy_digest": INPUT_POLICY_DIGEST,
        "preview_policy_digest": POLICY_DIGEST,
        "base_asset_sha256": available_asset_digests(models_dir),
        "python": sys.version.split()[0],
        "frameworks": {},
    }


def stop_process(process: subprocess.Popen):
    stop_process_group(process)


def _is_plugin_run(assignment: Mapping[str, Any]) -> bool:
    config = assignment.get("config") or {}
    return bool(
        config.get("trainer_protocol") == TRAINER_PROTOCOL_VERSION
        or config.get("adapter_revision") == 3
        or isinstance(config.get("trainer_plugin"), Mapping)
        or isinstance(assignment.get("trainer_plugin"), Mapping)
    )


def _extract_image_reference(
    plugin: Mapping[str, Any], config: Mapping[str, Any]
) -> str | None:
    for candidate in (
        plugin.get("image"),
        plugin.get("artifact"),
        config.get("image_reference"),
        config.get("image"),
    ):
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
        if isinstance(candidate, Mapping):
            for key in ("image", "reference", "oci_reference"):
                value = candidate.get(key)
                if isinstance(value, str) and value.strip():
                    return value.strip()
    return None


def _resolve_plugin_descriptor(
    assignment: Mapping[str, Any], runtime: Mapping[str, Any]
) -> dict[str, Any]:
    config = assignment.get("config") or {}
    merged: dict[str, Any] = {}
    if isinstance(config.get("trainer_plugin"), Mapping):
        merged.update(config["trainer_plugin"])
    if isinstance(assignment.get("trainer_plugin"), Mapping):
        merged.update(assignment["trainer_plugin"])
    plugin_id = (
        merged.get("plugin_id") or config.get("plugin_id") or config.get("framework")
    )
    if not isinstance(plugin_id, str) or not plugin_id.strip():
        raise InputMismatchError("Plugin run is missing plugin_id")
    execution_mode = merged.get("execution_mode") or config.get("execution_mode")
    if execution_mode not in {"container", "local_process"}:
        raise InputMismatchError(
            "Plugin execution_mode must be container or local_process"
        )
    raw_requires_gpu = merged.get("requires_gpu", config.get("requires_gpu"))
    if isinstance(raw_requires_gpu, bool):
        requires_gpu = raw_requires_gpu
    elif raw_requires_gpu is None:
        requires_gpu = runtime.get("device_kind", "gpu") == "gpu"
    else:
        raise InputMismatchError("Plugin requires_gpu must be a boolean")
    resource = merged.get("resource") or config.get("resource") or {}
    if not isinstance(resource, Mapping):
        raise InputMismatchError("Plugin resource specification must be a mapping")
    approved_artifact = (
        assignment.get("approved_artifact")
        or merged.get("approved_artifact")
        or config.get("approved_artifact")
        or assignment.get("artifact_identity")
        or merged.get("artifact_identity")
    )
    if approved_artifact is not None and not isinstance(approved_artifact, Mapping):
        raise LocalPluginTrustError("Plugin approved_artifact must be a mapping")
    return {
        "plugin_id": plugin_id.strip(),
        "execution_mode": execution_mode,
        "entrypoint": merged.get("entrypoint") or config.get("entrypoint"),
        "image": _extract_image_reference(merged, config),
        "resource": dict(resource),
        "requires_gpu": requires_gpu,
        "approved_artifact": dict(approved_artifact)
        if isinstance(approved_artifact, Mapping)
        else None,
    }


def _finite_float_metrics(raw: Mapping[str, Any]) -> dict[str, float]:
    result: dict[str, float] = {}
    for key, value in raw.items():
        if len(result) >= 100:
            break
        if (
            isinstance(key, str)
            and 1 <= len(key) <= 100
            and not isinstance(value, bool)
            and isinstance(value, (int, float))
            and math.isfinite(value)
        ):
            as_float = float(value)
            result[key] = 0.0 if as_float == 0.0 else as_float
    return result


def _translate_plugin_events(path: Path) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    last_seq = 0
    with path.open() as source:
        for line in source:
            if not line.endswith("\n"):
                break
            event = TrainEventV1.model_validate(json.loads(line))
            if event.seq <= last_seq:
                raise ValueError("Plugin events.jsonl sequence must strictly increase")
            last_seq = event.seq
            metrics = _finite_float_metrics(event.metrics)
            sequence = len(result) + 1
            if (
                event.kind == "epoch"
                and event.epoch is not None
                and 1 <= event.epoch <= 1000
            ):
                translated: dict[str, Any] = {
                    "sequence": sequence,
                    "kind": "epoch",
                    "epoch": event.epoch,
                    "metrics": metrics,
                }
            else:
                kind = event.phase if event.phase in _VALID_EVENT_PHASES else "training"
                translated = {
                    "sequence": sequence,
                    "kind": kind,
                    "metrics": metrics,
                }
                if event.epoch is not None and 1 <= event.epoch <= 1000:
                    translated["epoch"] = event.epoch
            result.append(translated)
    return result


def _checkpoint_epoch_for(filename: str, output_dir: Path) -> int | None:
    pointer_path = output_dir / "checkpoint.json"
    if pointer_path.is_file() and pointer_path.stat().st_size <= 64 * 1024:
        try:
            pointer = json.loads(pointer_path.read_text())
            if (
                isinstance(pointer, dict)
                and pointer.get("name") == filename
                and type(pointer.get("epoch")) is int
                and 1 <= pointer["epoch"] <= 1000
            ):
                return pointer["epoch"]
        except ValueError:
            pass
    match = _CHECKPOINT_EPOCH_RE.fullmatch(filename)
    if match:
        epoch = int(match[1])
        if 1 <= epoch <= 1000:
            return epoch
    return None


def _project_plugin_failure(
    receipt: TrainReceiptV1, config_digest: str, secrets: tuple[str, ...]
) -> dict[str, Any]:
    raw_code = receipt.failure_code or "native_exception"
    code = raw_code if raw_code in FAILURE_CODES else "native_exception"
    message = receipt.failure_message or raw_code
    if raw_code != code and not message.startswith(raw_code):
        message = f"{raw_code}: {message}"
    return failure_receipt(
        code,
        "execution",
        config_digest,
        message,
        secrets=secrets,
        source="native",
    )


def _slot_state_dirname(resource: str) -> str:
    slug = re.sub(r"[^A-Za-z0-9._-]+", "_", resource).strip("._")
    return slug or "slot"


def control_client(
    *, base_url: str | httpx.URL, headers: Mapping[str, str], timeout: float
) -> httpx.Client:
    return httpx.Client(
        base_url=base_url,
        headers=headers,
        timeout=timeout,
        trust_env=should_trust_proxy_env(str(base_url)),
        mounts={"http://127.0.0.1": None},
    )


class Supervisor:
    def __init__(
        self,
        *,
        container_runtime: ContainerRuntimePort | None | object = _UNSET,
        role: str | None = None,
    ):
        raw_role = (
            role
            if role is not None
            else os.environ.get("TRAINING_EXECUTOR_ROLE", "training")
        )
        cleaned_role = raw_role.strip().lower() or "training"
        if cleaned_role not in {"training", "preview"}:
            raise ValueError(f"Unsupported TRAINING_EXECUTOR_ROLE: {cleaned_role}")
        if cleaned_role == "preview" and os.environ.get(
            "TRAINING_DEVICE_KIND", ""
        ).strip().lower() in {"gpu", "cuda", "mps"}:
            raise ValueError(
                "Preview-only supervisor requires TRAINING_DEVICE_KIND=cpu"
            )
        token_path = os.environ.get("TRAINING_EXECUTOR_TOKEN_FILE")
        if not token_path:
            raise ValueError("Missing provisioned training slot credential file")
        token_file = Path(token_path)
        token = token_file.read_text(encoding="ascii").strip()
        if len(token) < 32:
            raise ValueError("Executor authentication token is too short")
        self.role = cleaned_role
        self.models = Path(os.environ.get("TRAINING_MODELS_DIR", "/models"))
        self.boot = str(uuid.uuid4())
        self.container_runtime: ContainerRuntimePort | None = (
            resolve_container_runtime()
            if container_runtime is _UNSET
            else container_runtime
        )
        node_id = os.environ.get("TRAINING_NODE_ID", "local").strip() or "local"
        self.node_id = node_id
        self.local_plugin_roots: tuple[Path, ...] | None = None
        self.discovered_local_plugins: list[dict[str, Any]] = []
        self.approved_local_plugins: dict[str, dict[str, Any]] = {}
        self._has_synced_approved_local_plugins = False
        self._local_plugins_lock = threading.RLock()
        self.runtime = runtime_identity(
            container_runtime_available=self.container_runtime is not None,
            discovered_local_plugins=[],
            force_cpu=self.role == "preview",
            node_id=node_id,
        )
        if self.role == "preview":
            self.resource = f"{node_id}/augmentation-preview/cpu-0"
        elif self.runtime.get("device_kind") == "cpu":
            self.resource = f"{node_id}/cpu-{_cpu_slot()}"
        elif self.runtime.get("device_kind") == "mps":
            self.resource = f"{node_id}/mps-0"
        else:
            self.resource = f"{node_id}/{self.runtime['gpu_uuid']}"
        self.refresh_local_plugins()
        explicit_state_dir = (os.environ.get("TRAINING_STATE_DIR") or "").strip()
        if explicit_state_dir:
            self.state = Path(explicit_state_dir)
        else:
            state_root = Path(os.environ.get("TRAINING_STATE_ROOT", "/state"))
            self.state = state_root / _slot_state_dirname(self.resource)
        self.state.mkdir(parents=True, exist_ok=True)
        self.state.chmod(0o700)
        self._state_lock_file: FileLockHandle | None = None
        try:
            self._state_lock_file = acquire_file_lock(
                self.state / ".slot.lock", exclusive=True, blocking=False
            )
        except BlockingIOError as exc:
            self._state_lock_file = None
            raise RuntimeError(
                f"Training state directory {self.state} is already locked by another live supervisor"
            ) from exc
        identity_path = self.state / "executor.json"
        if not identity_path.exists():
            atomic_json(
                identity_path,
                {"id": "executor-" + uuid.uuid4().hex, "resource": self.resource},
            )
            identity_payload = json.loads(identity_path.read_text(encoding="utf-8"))
        else:
            identity_payload = json.loads(identity_path.read_text(encoding="utf-8"))
            stored_resource = identity_payload.get("resource")
            if stored_resource and stored_resource != self.resource:
                self.close()
                raise RuntimeError(
                    f"Training state directory {self.state} belongs to resource {stored_resource!r}, "
                    f"refusing to share with {self.resource!r}"
                )
            if not stored_resource:
                identity_payload["resource"] = self.resource
                atomic_json(identity_path, identity_payload)
        self.executor_id = identity_payload["id"]
        self.redaction_secrets = (token,)
        self._slot_env_file: Path | None = None
        if "TRAINING_DIRECT_API_URL" in os.environ or (
            token_file.parent.parent.name == "slots"
            and token_file.parent.parent.parent.name == "training"
        ):
            self._slot_env_file = token_file.with_suffix(".env")
        self._direct_api_url = os.environ.get(
            "TRAINING_DIRECT_API_URL", os.environ["TRAINING_API_URL"]
        ).rstrip("/")
        self.executor_token = token
        self.client = control_client(
            base_url=self._direct_api_url + "/",
            headers={"X-Training-Executor-Token": token},
            timeout=15,
        )
        self.journal_path = self.state / "assignment.json"
        self.dataset_cache_dir = self.state / "dataset_cache"
        self.shutdown = threading.Event()
        self.stop_training = threading.Event()
        self.heartbeat_done = threading.Event()
        self.heartbeat_thread = None
        self.stop_reason = None
        self._lease_lock = threading.Lock()
        self._lease_deadline_monotonic: float | None = None
        self.lock = None
        self.active_process = None
        self.active_budget = None
        self.active_capture = None
        self.retiring_observation = None

    def close(self) -> None:
        lock_file = getattr(self, "_state_lock_file", None)
        if lock_file is not None:
            try:
                lock_file.close()
            except OSError:
                pass
            self._state_lock_file = None
        client = getattr(self, "client", None)
        if client is not None:
            try:
                client.close()
            except Exception:
                pass

    def control_url(self, endpoint: str) -> str:
        """Resolve each request independently, including concurrent lease renewals."""
        if self._slot_env_file is None:
            return endpoint
        if os.name == "nt":
            from yoao.contracts.inference import os_primitives

            try:
                raw_text = os_primitives.read_private_bytes(self._slot_env_file).decode(
                    "utf-8"
                )
            except Exception as exc:
                raise ValueError("Unsafe training slot environment file") from exc
            urls = [
                line.removeprefix("TRAINING_API_URL=").rstrip("\r\n")
                for line in raw_text.splitlines()
                if line.startswith("TRAINING_API_URL=")
            ]
        else:
            fd = os.open(
                self._slot_env_file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
            )
            with os.fdopen(fd, encoding="utf-8") as handle:
                info = os.fstat(fd)
                if (
                    not stat.S_ISREG(info.st_mode)
                    or not check_owner_matches_current_user(info)
                    or not check_private_mode(info)
                ):
                    raise ValueError("Unsafe training slot environment file")
                urls = [
                    line.removeprefix("TRAINING_API_URL=").rstrip("\n")
                    for line in handle
                    if line.startswith("TRAINING_API_URL=")
                ]
        if len(urls) != 1:
            raise ValueError("Expected one TRAINING_API_URL in slot environment")
        url = urls[0]
        if url == self._direct_api_url:
            return endpoint
        match = re.fullmatch(
            r"http://127\.0\.0\.1:([1-9][0-9]{3,4})/api/v1/internal/training", url
        )
        if not match or not 1024 <= int(match[1]) <= 65535:
            raise ValueError("Invalid training control channel URL")
        return f"{url}/{endpoint}"

    def api(self, endpoint, payload, *, timeout: float | None = None):
        req_kwargs: dict[str, Any] = {"json": payload}
        if timeout is not None:
            req_kwargs["timeout"] = timeout
        response = self.client.post(self.control_url(endpoint), **req_kwargs)
        if response.status_code in {404, 409}:
            detail = response.json().get("detail")
            if response.status_code == 404 or (
                isinstance(detail, dict) and detail.get("code") == "stale_attempt"
            ):
                raise RetiredAttempt("Attempt was retired")
        response.raise_for_status()
        return response.json()

    def save(self, journal):
        from .assignment_state import normalize_journal

        normalize_journal(journal)
        atomic_json(self.journal_path, journal)
        self.journal_path.chmod(0o600)

    def fence(self, journal):
        return {
            "executor_id": journal["claim"]["executor_id"],
            "boot_id": journal["claim"]["boot_id"],
            "lease_token": journal["assignment"]["lease_token"],
        }

    def endpoint(self, journal, suffix):
        return "attempts/" + journal["assignment"]["attempt_id"] + "/" + suffix

    def refresh_local_plugins(self) -> list[dict[str, Any]]:
        roots = getattr(self, "local_plugin_roots", None)
        node_id = getattr(self, "node_id", None)
        resource_id = getattr(self, "resource", None)
        discovered = discover_local_trainer_plugins(
            roots, node_id=node_id, resource_id=resource_id
        )
        lock = getattr(self, "_local_plugins_lock", None)
        if lock is not None:
            with lock:
                self.discovered_local_plugins = [dict(item) for item in discovered]
                if isinstance(getattr(self, "runtime", None), dict):
                    self.runtime["discovered_local_plugins"] = [
                        dict(item) for item in discovered
                    ]
        else:
            self.discovered_local_plugins = [dict(item) for item in discovered]
            if isinstance(getattr(self, "runtime", None), dict):
                self.runtime["discovered_local_plugins"] = [
                    dict(item) for item in discovered
                ]
        return discovered

    def sync_approved_local_plugins(
        self, raw_approved: Any
    ) -> dict[str, dict[str, Any]]:
        indexed = index_approved_local_plugins(raw_approved)
        lock = getattr(self, "_local_plugins_lock", None)
        if lock is not None:
            with lock:
                self.approved_local_plugins = indexed
                self._has_synced_approved_local_plugins = True
        else:
            self.approved_local_plugins = indexed
            self._has_synced_approved_local_plugins = True
        return dict(indexed)

    def _approved_local_plugins_snapshot(
        self,
    ) -> tuple[dict[str, dict[str, Any]], bool]:
        lock = getattr(self, "_local_plugins_lock", None)
        if lock is not None:
            with lock:
                return (
                    dict(getattr(self, "approved_local_plugins", {}) or {}),
                    bool(getattr(self, "_has_synced_approved_local_plugins", False)),
                )
        return (
            dict(getattr(self, "approved_local_plugins", {}) or {}),
            bool(getattr(self, "_has_synced_approved_local_plugins", False)),
        )

    def claim(self, journal):
        self.refresh_local_plugins()
        if isinstance(journal.get("claim"), dict):
            journal["claim"]["runtime"] = dict(self.runtime)
        body = self.api("claim", journal["claim"])
        if isinstance(body, Mapping) and "approved_local_plugins" in body:
            self.sync_approved_local_plugins(body["approved_local_plugins"])
        result = body.get("assignment")
        if result:
            journal["assignment"] = result
            journal["phase"] = "preparing"
            journal["stage"] = "Claimed"
            self.save(journal)
            return result
        trial = body.get("trial_assignment")
        if trial:
            journal["trial_assignment"] = trial
            journal["phase"] = "preparing"
            journal["stage"] = "Claimed"
            self.save(journal)
            return trial
        return None

    def trial_fence(self, journal):
        return {
            "executor_id": journal["claim"]["executor_id"],
            "boot_id": journal["claim"]["boot_id"],
            "lease_token": journal["trial_assignment"]["lease_token"],
        }

    def trial_endpoint(self, journal, suffix):
        return "trials/" + journal["trial_assignment"]["trial_id"] + "/" + suffix

    def events(self, directory):
        plugin_path = directory / "output" / "events.jsonl"
        if not plugin_path.exists():
            return []
        return _translate_plugin_events(plugin_path)

    @staticmethod
    def _bounded_lease_ttl(raw_ttl: Any, *, default: float = 30.0) -> float:
        try:
            val = float(raw_ttl)
            if math.isfinite(val) and val > 0:
                return max(1.0, min(val, 300.0))
        except (TypeError, ValueError):
            pass
        return default

    def _renew_lease_deadline(self, ttl_seconds: float) -> float:
        bounded = self._bounded_lease_ttl(ttl_seconds)
        deadline = time.monotonic() + bounded
        lock = getattr(self, "_lease_lock", None)
        if lock is not None:
            with lock:
                self._lease_deadline_monotonic = deadline
        else:
            self._lease_deadline_monotonic = deadline
        return deadline

    def _clear_lease_deadline(self) -> None:
        lock = getattr(self, "_lease_lock", None)
        if lock is not None:
            with lock:
                self._lease_deadline_monotonic = None
        else:
            self._lease_deadline_monotonic = None

    def _lease_expired(self) -> bool:
        lock = getattr(self, "_lease_lock", None)
        if lock is not None:
            with lock:
                deadline = getattr(self, "_lease_deadline_monotonic", None)
        else:
            deadline = getattr(self, "_lease_deadline_monotonic", None)
        return deadline is not None and time.monotonic() >= deadline

    def _remaining_lease_seconds(self) -> float | None:
        lock = getattr(self, "_lease_lock", None)
        if lock is not None:
            with lock:
                deadline = getattr(self, "_lease_deadline_monotonic", None)
        else:
            deadline = getattr(self, "_lease_deadline_monotonic", None)
        if deadline is None:
            return None
        return max(0.0, deadline - time.monotonic())

    def _verify_reconnect_identity(self, journal: Mapping[str, Any]) -> str:
        assignment = journal.get("assignment")
        if not isinstance(assignment, Mapping) or not assignment.get("attempt_id"):
            raise InputMismatchError("Reconnect journal is missing original attempt_id")
        attempt_id = str(assignment["attempt_id"])
        spawned_id = journal.get("spawned_attempt_id")
        if isinstance(spawned_id, str) and spawned_id and spawned_id != attempt_id:
            raise InputMismatchError(
                "Reconnect journal attempt_id differs from spawned_attempt_id"
            )
        proc_state = verify_physical_process(
            journal.get("process"), expected_attempt_id=attempt_id
        )
        if proc_state == "attempt_mismatch":
            raise InputMismatchError(
                "Recorded physical OS process belongs to a different attempt_id"
            )
        return proc_state

    def heartbeat(self, journal, directory):
        acknowledged = 0
        assignment = journal.get("assignment") or {}
        lease_ttl = self._bounded_lease_ttl(
            assignment.get("lease_ttl_seconds"), default=30.0
        )
        self._renew_lease_deadline(lease_ttl)
        was_disconnected = False
        with control_client(
            base_url=self.client.base_url,
            headers=self.client.headers,
            timeout=min(10.0, max(2.0, lease_ttl * 0.5)),
        ) as transport:
            while not self.heartbeat_done.is_set():
                events = []
                try:
                    if was_disconnected:
                        proc_state = self._verify_reconnect_identity(journal)
                        if (
                            journal.get("stage") == "Running"
                            and isinstance(journal.get("process"), Mapping)
                            and "pid" in journal["process"]
                            and proc_state != "alive_same_process"
                        ):
                            return
                    events = self.events(directory)[acknowledged : acknowledged + 100]
                    response = transport.post(
                        self.control_url(self.endpoint(journal, "heartbeat")),
                        json={**self.fence(journal), "events": events},
                    )
                    if response.status_code in {403, 404}:
                        self.stop_reason = "executor_authority_lost"
                        self.stop_training.set()
                        return
                    if response.status_code == 409:
                        try:
                            detail = response.json().get("detail")
                        except ValueError:
                            detail = None
                        if (
                            isinstance(detail, Mapping)
                            and detail.get("code") == "stale_attempt"
                        ):
                            self.stop_reason = "stale_attempt"
                            self.stop_training.set()
                            return
                    response.raise_for_status()
                    payload = response.json()
                    if payload["stop"]:
                        self.stop_reason = payload.get("reason") or "cancel_requested"
                        self.stop_training.set()
                    else:
                        lease_ttl = self._bounded_lease_ttl(
                            payload.get("lease_ttl_seconds"), default=lease_ttl
                        )
                        self._renew_lease_deadline(lease_ttl)
                    acknowledged += len(events)
                    was_disconnected = False
                except InputMismatchError:
                    self.stop_reason = "reconnect_identity_mismatch"
                    self.stop_training.set()
                    return
                except Exception:
                    was_disconnected = True
                    if self._lease_expired():
                        self.stop_reason = "lease_expired_offline"
                        self.stop_training.set()
                        return
                wait_slice = (
                    0.2 if len(events) == 100 else min(5.0, max(0.25, lease_ttl * 0.25))
                )
                self.heartbeat_done.wait(wait_slice)

    def _abort_if_stopped(self) -> None:
        if self._lease_expired():
            self.stop_reason = self.stop_reason or "lease_expired_offline"
            self.stop_training.set()
        if self.shutdown.is_set() or self.stop_training.is_set():
            raise StopTraining()

    def download(self, url, path, expected_sha, maximum, *, exact_size=None):
        token = getattr(self, "executor_token", None)
        if not token:
            secrets = getattr(self, "redaction_secrets", ())
            token = secrets[0] if secrets else None
        return resumable_download(
            url,
            path,
            expected_sha,
            maximum,
            exact_size=exact_size,
            executor_token=token,
            on_abort_check=self._abort_if_stopped,
        )

    def _stage_plugin_receipt(
        self, journal, directory: Path, output_dir: Path, *, config_digest: str, secrets
    ) -> None:
        receipt_path = output_dir / "result.json"
        if journal["outcome"] == "succeeded":
            if (
                not receipt_path.is_file()
                or receipt_path.is_symlink()
                or receipt_path.stat().st_size > 1024 * 1024
            ):
                journal["outcome"] = "failed"
                journal["error"] = "训练插件未生成合法的 result.json 终态收据"
                journal["failure"] = failure_receipt(
                    "native_exception",
                    "execution",
                    config_digest,
                    journal["error"],
                    secrets=secrets,
                )
                return
            try:
                receipt = TrainReceiptV1.model_validate(
                    json.loads(receipt_path.read_text())
                )
            except (ValueError, OSError) as exc:
                journal["outcome"] = "failed"
                journal["error"] = "训练插件 result.json 终态收据校验失败"
                journal["failure"] = failure_receipt(
                    "native_exception",
                    "execution",
                    config_digest,
                    str(exc),
                    exception_type=type(exc).__name__,
                    secrets=secrets,
                )
                return
            if receipt.status == "failed":
                journal["outcome"] = "failed"
                journal["error"] = redact_text(
                    receipt.failure_message
                    or receipt.failure_code
                    or "训练插件报告失败",
                    secrets,
                )[:1000]
                journal["failure"] = _project_plugin_failure(
                    receipt, config_digest, secrets
                )
                immutable_copy(receipt_path, directory / "result.json")
                self._stage_committed_checkpoint(output_dir, directory, journal=journal)
                return
            if receipt.status == "cancelled":
                journal["outcome"] = "cancelled"
                immutable_copy(receipt_path, directory / "result.json")
                self._stage_committed_checkpoint(output_dir, directory, journal=journal)
                return
            resolved_output = output_dir.resolve()
            staged: list[dict[str, Any]] = []
            try:
                for item in receipt.artifacts:
                    src = output_dir / item.filename
                    if (
                        src.is_symlink()
                        or not src.is_file()
                        or not src.resolve().is_relative_to(resolved_output)
                    ):
                        raise ValueError(
                            f"Declared plugin artifact is missing or unsafe: {item.filename}"
                        )
                    if (
                        src.stat().st_size != item.size_bytes
                        or digest_file(src) != item.sha256
                    ):
                        raise ValueError(
                            f"Declared plugin artifact digest or size mismatch: {item.filename}"
                        )
                    if (
                        item.role == "input_membership"
                        or item.filename == "input-membership.json"
                    ):
                        if (
                            item.role != "input_membership"
                            or item.filename != "input-membership.json"
                        ):
                            raise ValueError(
                                "input-membership.json must be declared with role='input_membership'"
                            )
                        immutable_copy(src, directory / "input-membership.json")
                        continue
                    if item.filename in _SUPERVISOR_OWNED_ARTIFACTS:
                        raise ValueError(
                            f"Plugin artifact collides with supervisor-owned file: {item.filename}"
                        )
                    if item.size_bytes <= 0:
                        raise ValueError(
                            f"Declared plugin artifact must be non-empty: {item.filename}"
                        )
                    copied = immutable_copy(src, directory / item.filename)
                    mapped_role = "config" if item.role == "extra" else item.role
                    entry: dict[str, Any] = {
                        "name": copied["name"],
                        "role": mapped_role,
                        "sha256": copied["sha256"],
                        "size_bytes": copied["size_bytes"],
                    }
                    if mapped_role == "checkpoint":
                        epoch = _checkpoint_epoch_for(item.filename, output_dir)
                        if epoch is not None:
                            entry["epoch"] = epoch
                    staged.append(entry)
                immutable_copy(receipt_path, directory / "result.json")
            except (ValueError, OSError) as exc:
                journal["outcome"] = "failed"
                journal["error"] = redact_text(f"训练插件产物校验失败：{exc}", secrets)[
                    :1000
                ]
                journal["failure"] = failure_receipt(
                    "native_exception",
                    "execution",
                    config_digest,
                    str(exc),
                    exception_type=type(exc).__name__,
                    secrets=secrets,
                )
                return
            journal["plugin_artifacts"] = staged
            if receipt.serving_compatibility is not None:
                journal["serving_compatibility"] = (
                    receipt.serving_compatibility.model_dump(mode="json")
                )
            return
        if (
            journal["outcome"] == "failed"
            and receipt_path.is_file()
            and not receipt_path.is_symlink()
            and receipt_path.stat().st_size <= 64 * 1024
        ):
            try:
                receipt = TrainReceiptV1.model_validate(
                    json.loads(receipt_path.read_text())
                )
                immutable_copy(receipt_path, directory / "result.json")
                if receipt.status == "failed" and "failure" not in journal:
                    journal["failure"] = _project_plugin_failure(
                        receipt, config_digest, secrets
                    )
            except (ValueError, OSError):
                pass
        self._stage_committed_checkpoint(output_dir, directory, journal=journal)

    @staticmethod
    def _stage_committed_checkpoint(
        output_dir: Path,
        directory: Path,
        *,
        journal: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        pointer_path = output_dir / "checkpoint.json"
        if (
            pointer_path.is_symlink()
            or not pointer_path.is_file()
            or pointer_path.stat().st_size > 64 * 1024
        ):
            return None
        try:
            pointer = json.loads(pointer_path.read_text(encoding="utf-8"))
            if not isinstance(pointer, dict):
                return None
            name = pointer.get("name")
            epoch = pointer.get("epoch")
            sha256 = pointer.get("sha256")
            size_bytes = pointer.get("size_bytes")
            if (
                not isinstance(name, str)
                or _CHECKPOINT_EPOCH_RE.fullmatch(name) is None
                or type(epoch) is not int
                or not 1 <= epoch <= 1000
                or not isinstance(sha256, str)
                or len(sha256) != 64
                or type(size_bytes) is not int
                or not 0 < size_bytes <= _MAX_CHECKPOINT_BYTES
            ):
                return None
            existing_cp_path = directory / "checkpoint.json"
            if existing_cp_path.is_file() and not existing_cp_path.is_symlink():
                try:
                    existing_cp = json.loads(
                        existing_cp_path.read_text(encoding="utf-8")
                    )
                    if (
                        isinstance(existing_cp, dict)
                        and existing_cp.get("name") == name
                        and existing_cp.get("sha256") == sha256
                        and existing_cp.get("size_bytes") == size_bytes
                        and (directory / name).is_file()
                    ):
                        return None
                    if (
                        isinstance(existing_cp, dict)
                        and type(existing_cp.get("epoch")) is int
                        and epoch < existing_cp["epoch"]
                    ):
                        return None
                except (OSError, ValueError):
                    pass
            src = output_dir / name
            resolved_output = output_dir.resolve()
            if (
                src.is_symlink()
                or not src.is_file()
                or not src.resolve().is_relative_to(resolved_output)
                or src.stat().st_size != size_bytes
                or digest_file(src) != sha256
            ):
                return None
            copied = immutable_copy(src, directory / name)
            copied.update(role="checkpoint", epoch=epoch)
            atomic_json(directory / "checkpoint.json", copied)
            if isinstance(journal, dict):
                journal["confirmed_checkpoint"] = dict(copied)
            return copied
        except (ValueError, OSError):
            return None

    def _upload_confirmed_checkpoint(
        self,
        journal: dict[str, Any],
        directory: Path,
        checkpoint: Mapping[str, Any],
    ) -> bool:
        if (
            self.stop_training.is_set()
            or self.shutdown.is_set()
            or self._lease_expired()
        ):
            self._abort_if_stopped_or_record()
            return False
        cp_name = str(checkpoint["name"])
        cp_sha = str(checkpoint["sha256"])
        cp_size = int(checkpoint["size_bytes"])
        uploaded_map = journal.setdefault("uploaded_artifacts", {})
        prev = uploaded_map.get(cp_name)
        if (
            isinstance(prev, Mapping)
            and prev.get("sha256") == cp_sha
            and prev.get("size_bytes") == cp_size
        ):
            return True
        path = directory / cp_name
        if not path.is_file():
            return False
        remaining = self._remaining_lease_seconds()
        if remaining is not None and remaining <= 0.0:
            self._abort_if_stopped_or_record()
            return False
        auth_timeout = min(10.0, max(1.0, remaining)) if remaining is not None else 10.0
        token = getattr(self, "executor_token", None)
        try:
            urls = self.api(
                self.endpoint(journal, "checkpoints"),
                {**self.fence(journal), "artifacts": [dict(checkpoint)]},
                timeout=auth_timeout,
            )
            if (
                self.stop_training.is_set()
                or self.shutdown.is_set()
                or self._lease_expired()
            ):
                self._abort_if_stopped_or_record()
                return False
            remaining_after_auth = self._remaining_lease_seconds()
            if remaining_after_auth is not None and remaining_after_auth <= 0.0:
                self._abort_if_stopped_or_record()
                return False
            upload_timeout = (
                min(10.0, max(1.0, remaining_after_auth))
                if remaining_after_auth is not None
                else 10.0
            )
            target = urls[cp_name]
            resp, _ = resumable_upload(
                path,
                checkpoint,
                target,
                executor_token=token,
                timeout=upload_timeout,
                max_retries=1,
                on_abort_check=self._abort_if_stopped,
            )
            require_upload_response(resp, target)
            uploaded_map[cp_name] = {
                "sha256": cp_sha,
                "size_bytes": cp_size,
                "confirmed": True,
            }
            self.save(journal)
            return True
        except RetiredAttempt:
            self.stop_reason = "stale_attempt"
            self.stop_training.set()
            return False
        except Exception:
            return False

    def _abort_if_stopped_or_record(self) -> None:
        if self._lease_expired():
            self.stop_reason = self.stop_reason or "lease_expired_offline"
            self.stop_training.set()

    def _build_train_spec(
        self,
        assignment: Mapping[str, Any],
        config: Mapping[str, Any],
        *,
        execution_mode: str,
        input_dir: Path,
        base_path: Path | None,
        resume_path: Path | None,
        initialization_path: Path | None,
    ) -> TrainSpecV1:
        def container_or_host(path: Path | None, container_path: str) -> str | None:
            if path is None:
                return None
            return (
                container_path if execution_mode == "container" else str(path.resolve())
            )

        base_weights_path: str | None = None
        if base_path is not None:
            if execution_mode == "container":
                rel = base_path.resolve().relative_to(self.models.resolve()).as_posix()
                base_weights_path = f"/models/{rel}"
            else:
                base_weights_path = str(base_path.resolve())
        base_model = config.get("base_model")
        architecture_id = (
            config.get("architecture_id")
            or (
                base_model.get("id")
                if isinstance(base_model, Mapping)
                else base_model
                if isinstance(base_model, str)
                else None
            )
            or "default"
        )
        dataset_contract = (
            config.get("dataset_contract")
            or (
                config["data_contract"].get("bridge")
                if isinstance(config.get("data_contract"), Mapping)
                else None
            )
            or config.get("format")
        )
        if not isinstance(dataset_contract, str) or not dataset_contract.strip():
            raise InputMismatchError(
                "Plugin run configuration is missing dataset_contract"
            )
        dataset_snapshot_digest = config.get("dataset_snapshot_digest") or config.get(
            "dataset_digest"
        )
        if not isinstance(dataset_snapshot_digest, str):
            raise InputMismatchError(
                "Plugin run configuration is missing dataset_digest"
            )
        classes_digest = config.get("classes_digest")
        if classes_digest is None:
            if "classes" not in config:
                raise InputMismatchError("Plugin run configuration is missing classes")
            classes_digest = canonical_json_digest(config["classes"])
        configuration = config.get("configuration")
        schema_id = config.get("schema_id")
        schema_digest = config.get("schema_digest")
        effective_parameters = dict(config.get("parameters") or {})
        if isinstance(configuration, Mapping):
            identity = configuration.get("identity")
            if schema_id is None and isinstance(identity, Mapping):
                schema_id = identity.get("schema_id")
                schema_digest = identity.get("schema_digest")
            if schema_id is None:
                schema_id = configuration.get("schema_id")
                schema_digest = configuration.get("schema_digest")
            effective_values = configuration.get("effective_values")
            if isinstance(effective_values, Mapping):
                effective_parameters.update(effective_values)
        task = config.get("task")
        if task is None and isinstance(configuration, Mapping):
            identity = configuration.get("identity")
            if isinstance(identity, Mapping):
                task = identity.get("task")
        return TrainSpecV1(
            protocol_version=TRAINER_PROTOCOL_VERSION,
            run_id=str(assignment["run_id"]),
            attempt_id=str(assignment["attempt_id"]),
            framework_id=str(config.get("framework_id") or config["framework"]),
            task=str(task or "detect"),
            architecture_id=str(architecture_id),
            dataset_contract=dataset_contract.strip(),
            dataset_dir=container_or_host(input_dir / "dataset", "/work/input/dataset"),
            dataset_snapshot_digest=dataset_snapshot_digest,
            config_digest=str(assignment["config_digest"]),
            classes_digest=str(classes_digest),
            schema_id=schema_id,
            schema_digest=schema_digest,
            parameters=effective_parameters,
            base_weights_path=base_weights_path,
            resume_checkpoint_path=container_or_host(
                resume_path, "/work/input/resume.pt"
            ),
            init_weights_path=container_or_host(
                initialization_path, "/work/input/initialization.pt"
            ),
            native_budget=assignment.get("native_budget"),
        )

    def inventory(self, journal, directory):
        artifacts = []
        seen_names = set()
        for item in journal.get("plugin_artifacts", []):
            path = directory / item["name"]
            if not path.is_file() or not path.stat().st_size:
                raise ValueError(f"Plugin artifact is missing or empty: {item['name']}")
            if (
                path.stat().st_size != item["size_bytes"]
                or digest_file(path) != item["sha256"]
            ):
                raise ValueError(f"Plugin artifact changed locally: {item['name']}")
            artifacts.append(dict(item))
            seen_names.add(item["name"])
        has_plugin_checkpoint = any(
            item.get("role") == "checkpoint" for item in artifacts
        )
        checkpoint = directory / "checkpoint.json"
        if checkpoint.is_file() and not has_plugin_checkpoint:
            cp = json.loads(checkpoint.read_text())
            if cp["name"] not in seen_names:
                artifacts.append(cp)
                seen_names.add(cp["name"])
        for name, role in (
            ("result.json", "config"),
            ("config.json", "config"),
            ("train.log", "log"),
            ("observability.json", "telemetry"),
        ):
            if name in seen_names:
                continue
            path = directory / name
            if path.is_file() and path.stat().st_size:
                artifacts.append(
                    {
                        "name": name,
                        "role": role,
                        "sha256": digest_file(path),
                        "size_bytes": path.stat().st_size,
                    }
                )
                seen_names.add(name)
        manifest = {
            "run_id": journal["assignment"]["run_id"],
            "attempt_id": journal["assignment"]["attempt_id"],
            "config_digest": journal["assignment"]["config_digest"],
            "config": journal["assignment"]["config"],
            "runtime": journal["claim"]["runtime"],
            "publication_runtime": self.runtime,
            "artifacts": artifacts,
        }
        if "serving_compatibility" in journal:
            manifest["serving_compatibility"] = journal["serving_compatibility"]
        from yoao.contracts.training.input_membership import declared_contract
        from .input_membership import verified_local_receipt

        if (
            journal["outcome"] == "succeeded"
            and declared_contract(manifest["config"]) is not None
        ):
            manifest["input_membership"] = verified_local_receipt(
                manifest["config"],
                manifest["run_id"],
                manifest["attempt_id"],
                directory / "input-membership.json",
            )
        atomic_json(directory / "manifest.json", manifest)
        artifacts.append(
            {
                "name": "manifest.json",
                "role": "manifest",
                "sha256": digest_file(directory / "manifest.json"),
                "size_bytes": (directory / "manifest.json").stat().st_size,
            }
        )
        if len(artifacts) > _MAX_UPLOAD_ARTIFACTS:
            raise ValueError("Artifact inventory exceeds maximum upload limit")
        return artifacts

    def finish_body(self, journal):
        body = {
            **self.fence(journal),
            "status": journal["outcome"],
            "process_exited": True,
            "error_message": journal.get("error"),
        }
        for key in ("failure", "native_accounting"):
            if journal.get(key) is not None:
                body[key] = journal[key]
        return body

    def reject_publication(self, journal, stage, status=None):
        previous = journal.get("finish_body", {})
        journal["outcome"] = "failed"
        journal["error"] = f"训练产物发布失败：{stage}" + (
            f" 返回 HTTP {status}" if status is not None else " 产物校验未通过"
        )
        journal["failure"] = failure_receipt(
            "upload_failed",
            "uploading",
            journal["assignment"]["config_digest"],
            journal["error"],
        )
        journal["publication_rejection"] = {"stage": stage, "status_code": status}
        journal["finish_body"] = self.finish_body(journal)
        if "native_accounting" in previous:
            journal["finish_body"]["native_accounting"] = previous["native_accounting"]
        journal["phase"] = "finishing"
        journal["stage"] = "Finishing"
        self.save(journal)

    def _ensure_process_exited_before_publish(self, journal: Mapping[str, Any]) -> None:
        attempt_id = str(journal["assignment"]["attempt_id"])
        proc_state = self._verify_reconnect_identity(journal)
        if proc_state == "alive_same_process":
            if not terminate_verified_process(
                journal.get("process"),
                expected_attempt_id=attempt_id,
            ):
                raise LeaseRetainedError(
                    "Physical training process is still alive before publication; retaining lease"
                )
        proof = verify_training_exit_proof(
            journal,
            expected_attempt_id=attempt_id,
            container_runtime=getattr(self, "container_runtime", None),
        )
        if not proof["proven"]:
            raise LeaseRetainedError(
                f"Training exit cannot be proven ({proof['reason']}); retaining lease"
            )

    def upload_and_finish(self, journal, directory):
        token = getattr(self, "executor_token", None)
        if not token:
            secrets = getattr(self, "redaction_secrets", ())
            token = secrets[0] if secrets else None
        while not self.shutdown.is_set():
            stage = "finish" if "finish_body" in journal else "inventory"
            try:
                self._ensure_process_exited_before_publish(journal)
                if "finish_body" in journal:
                    self.save(journal)
                    self.api(self.endpoint(journal, "finish"), journal["finish_body"])
                    return True
                if "artifacts" not in journal:
                    journal["artifacts"] = self.inventory(journal, directory)
                    journal["phase"] = "uploading"
                    journal["stage"] = "Uploading"
                    self.save(journal)
                stage = "events"
                events = self.events(directory)
                for offset in range(0, len(events), 100):
                    stage = "heartbeat"
                    self.api(
                        self.endpoint(journal, "heartbeat"),
                        {
                            **self.fence(journal),
                            "events": events[offset : offset + 100],
                        },
                    )
                stage = "uploads"
                urls = self.api(
                    self.endpoint(journal, "uploads"),
                    {**self.fence(journal), "artifacts": journal["artifacts"]},
                )
                uploaded_map = journal.setdefault("uploaded_artifacts", {})
                for spec in journal["artifacts"]:
                    if self.shutdown.is_set():
                        return False
                    stage = "artifact"
                    name = spec["name"]
                    prev = uploaded_map.get(name)
                    if (
                        isinstance(prev, Mapping)
                        and prev.get("confirmed") is True
                        and prev.get("sha256") == spec["sha256"]
                        and prev.get("size_bytes") == spec["size_bytes"]
                    ):
                        continue
                    path = directory / name
                    if digest_file(path) != spec["sha256"]:
                        raise ValueError("Local immutable artifact changed")
                    target = urls[name]
                    stage = "storage"
                    response, _ = resumable_upload(
                        path,
                        spec,
                        target,
                        executor_token=token,
                        timeout=120.0,
                    )
                    require_upload_response(response, target)
                    uploaded_map[name] = {
                        "sha256": spec["sha256"],
                        "size_bytes": spec["size_bytes"],
                        "confirmed": True,
                    }
                    self.save(journal)
                journal["finish_body"] = self.finish_body(journal)
                journal["stage"] = "Finishing"
                self.save(journal)
                stage = "finish"
                self.api(self.endpoint(journal, "finish"), journal["finish_body"])
                return True
            except RetiredAttempt:
                return True
            except LeaseRetainedError:
                raise
            except httpx.HTTPStatusError as exc:
                status = exc.response.status_code
                transient = retryable_publication_response(
                    exc.response, storage=stage == "storage"
                )
                if 400 <= status < 500 and not transient:
                    if (
                        stage == "finish"
                        and status == 422
                        and journal.get("uploaded_artifacts")
                        and "finish_reupload_attempted" not in journal
                    ):
                        journal.pop("finish_body", None)
                        journal.pop("uploaded_artifacts", None)
                        journal["finish_reupload_attempted"] = True
                        journal["stage"] = "Uploading"
                        self.save(journal)
                        continue
                    if stage == "finish" and "publication_rejection" in journal:
                        journal["stage"] = "PublicationBlocked"
                        journal["publication_blocked"] = True
                        journal["blocked_status_code"] = status
                        self.save(journal)
                        print(
                            f"Failed terminal publication rejected (HTTP {status}); "
                            "stopping executor "
                            "and retaining the journal and lease for operator repair.",
                            flush=True,
                        )
                        self.shutdown.set()
                        return False
                    self.reject_publication(journal, stage, status)
                    continue
            except (ValueError, FileNotFoundError):
                if stage in {"inventory", "events", "artifact"}:
                    self.reject_publication(journal, stage)
                    continue
            except Exception:
                pass
            print(
                "Artifact publication pending; retaining local files for upload retry.",
                flush=True,
            )
            self.shutdown.wait(5)
        return False

    def retire_observation(self, observation):
        observation.done.set()
        try:
            observation.stop()
        except Exception:
            self.retiring_observation = observation
        else:
            if getattr(self, "retiring_observation", None) is observation:
                self.retiring_observation = None

    def reap_observation(self):
        observation = getattr(self, "retiring_observation", None)
        if observation and not any(thread.is_alive() for thread in observation.threads):
            self.retire_observation(observation)

    def terminate_process(self, process, reason="failure"):
        budget = getattr(self, "active_budget", None)
        if budget is not None and budget.process is process:
            budget.stop(reason)
        elif isinstance(process, JobHandle):
            process.stop()
        else:
            stop_process(process)

    def budget_deadline(self):
        self.stop_reason = "native_budget_exhausted"
        self.stop_training.set()

    def freeze_accounting(self, journal):
        assignment = journal["assignment"]
        if not assignment.get("native_budget") or "native_accounting" in journal:
            return
        from yoao.contracts.training.budget import receipt

        owner = getattr(self, "active_budget", None)
        if owner is not None:
            journal["native_accounting"] = owner.accounting()
        elif journal.get("spawn_intent"):
            journal["native_accounting"] = receipt(
                assignment["native_budget"], "unknown", reason="recovery"
            )
        else:
            journal["native_accounting"] = receipt(
                assignment["native_budget"], "not_started", seconds=0.0
            )

    def _run_plugin_attempt(
        self,
        journal,
        directory: Path,
        capture,
        observation,
        *,
        config_digest: str,
        secrets,
    ):
        assignment = journal["assignment"]
        config = assignment["config"]
        plugin = _resolve_plugin_descriptor(assignment, getattr(self, "runtime", {}))
        execution_mode = plugin["execution_mode"]
        container_runtime = getattr(self, "container_runtime", None)
        if execution_mode == "container" and container_runtime is None:
            raise InputMismatchError(
                "Container runtime is unavailable on this supervisor"
            )
        approved_local_identity: dict[str, Any] | None = None
        if execution_mode == "local_process":
            synced_approved, has_synced = self._approved_local_plugins_snapshot()
            approved_local_identity = resolve_approved_local_identity(
                plugin["plugin_id"],
                synced_approved=synced_approved,
                claim_approved_artifact=plugin.get("approved_artifact"),
                has_synced_approved=has_synced,
            )
            resolve_local_plugin_entrypoint(
                plugin["plugin_id"],
                approved_local_identity,
                requested_entrypoint=plugin["entrypoint"],
            )
        input_dir = directory / "input"
        output_dir = directory / "output"
        input_dir.mkdir(parents=True, exist_ok=True)
        output_dir.mkdir(parents=True, exist_ok=True)
        atomic_json(directory / "config.json", config)
        base_path: Path | None = None
        base_model = config.get("base_model")
        if (
            isinstance(base_model, Mapping)
            and base_model.get("sha256")
            and base_model.get("filename")
        ):
            try:
                base_path = resolve_asset(self.models, base_model)
            except ValueError as exc:
                raise InputMismatchError(
                    "Controlled base weights are missing or changed"
                ) from exc
        cache_dir = getattr(self, "dataset_cache_dir", None)
        if cache_dir is None:
            state_dir = getattr(self, "state", directory.parent)
            cache_dir = Path(state_dir) / "dataset_cache"
        sync_stats = sync_frozen_dataset(
            cache_root=cache_dir,
            assignment=assignment,
            config=config,
            destination=input_dir / "dataset",
            downloader=lambda url, dst, sha, limit, exact: self.download(
                url, dst, sha, limit, exact_size=exact
            ),
        )
        journal["dataset_sync_stats"] = sync_stats.to_dict()
        resume_path: Path | None = None
        initialization_path: Path | None = None
        if assignment.get("resume"):
            resume = assignment["resume"]
            resume_path = input_dir / "resume.pt"
            self.download(
                resume["url"],
                resume_path,
                resume["sha256"],
                2 * 1024**3,
                exact_size=resume["size_bytes"],
            )
            epoch = resume.get("epoch")
            total_epochs = (config.get("parameters") or {}).get("epochs")
            if (
                type(epoch) is not int
                or epoch <= 0
                or (type(total_epochs) is int and epoch >= total_epochs)
            ):
                raise InputMismatchError(
                    "Resume checkpoint has no valid completed epoch"
                )
            checkpoint = immutable_copy(
                resume_path, directory / f"checkpoint-{epoch:04d}.pt"
            )
            checkpoint.update(role="checkpoint", epoch=epoch)
            atomic_json(directory / "checkpoint.json", checkpoint)
        elif config.get("initialization"):
            from yoao.contracts.training.initialization import (
                MAX_WEIGHTS_BYTES,
                validate_pin,
            )

            pin = validate_pin(config["initialization"])
            source = assignment.get("initialization")
            if (
                not source
                or any(
                    source.get(key) != value for key, value in pin["artifact"].items()
                )
                or source.get("source_digest") != pin["source_digest"]
            ):
                raise InputMismatchError(
                    "Initialization assignment differs from its frozen source"
                )
            initialization_path = input_dir / "initialization.pt"
            self.download(
                source["url"],
                initialization_path,
                pin["artifact"]["sha256"],
                MAX_WEIGHTS_BYTES,
                exact_size=pin["artifact"]["size_bytes"],
            )
        train_spec = self._build_train_spec(
            assignment,
            config,
            execution_mode=execution_mode,
            input_dir=input_dir,
            base_path=base_path,
            resume_path=resume_path,
            initialization_path=initialization_path,
        )
        if config.get("dataset_id") and config.get("dataset_sha256"):
            dataset_identity: dict[str, Any] = {
                "dataset_id": str(config["dataset_id"]),
                "dataset_sha256": str(config["dataset_sha256"]),
                "dataset_digest": str(train_spec.dataset_snapshot_digest),
            }
            if isinstance(config.get("data_contract"), Mapping):
                dataset_identity["data_contract"] = dict(config["data_contract"])
            atomic_write_json(input_dir / "dataset-identity.json", dataset_identity)
        if config.get("initialization"):
            atomic_write_json(
                input_dir / "initialization.json", config["initialization"]
            )
        atomic_write_json(input_dir / "spec.json", train_spec)
        slot_gpu_uuid = getattr(self, "runtime", {}).get("gpu_uuid")
        slot_device_kind = getattr(self, "runtime", {}).get("device_kind")
        container_spec = None
        if execution_mode == "container":
            if not plugin["image"]:
                raise InputMismatchError(
                    "Container plugin run is missing pinned image reference"
                )
            if not plugin["entrypoint"]:
                raise InputMismatchError("Container plugin run is missing entrypoint")
            container_spec = build_train_container_spec(
                resource_id=self.resource,
                attempt_id=str(assignment["attempt_id"]),
                run_id=str(assignment["run_id"]),
                plugin_id=plugin["plugin_id"],
                image=plugin["image"],
                entrypoint=plugin["entrypoint"],
                input_dir=input_dir,
                output_dir=output_dir,
                models_dir=self.models,
                resource=plugin["resource"],
                requires_gpu=plugin["requires_gpu"],
                slot_gpu_uuid=slot_gpu_uuid,
                device_kind=slot_device_kind,
            )
        if self.stop_training.is_set() or self.shutdown.is_set():
            raise StopTraining()
        budget = assignment.get("native_budget")
        if budget:
            from yoao.contracts.training.budget import validate_budget
            from .process_budget import ProcessBudget

            validate_budget(budget, assignment["attempt_id"], config_digest)
            self.active_budget = ProcessBudget(
                budget,
                stop=lambda handle: handle.stop(),
                live=None,
                on_deadline=self.budget_deadline,
            )
        if journal.get("attempt_executed_once"):
            raise RuntimeError(
                "Refusing duplicate execution of already-spawned attempt"
            )
        journal["phase"] = "training"
        journal["stage"] = "Spawning"
        journal["execution_mode"] = execution_mode
        journal["spawn_intent"] = True
        journal["attempt_executed_once"] = True
        journal["spawned_attempt_id"] = str(assignment["attempt_id"])
        if execution_mode == "container":
            journal["container_name"] = trainer_container_name(
                self.resource, str(assignment["attempt_id"])
            )
            journal["container_labels"] = trainer_container_labels(
                resource_id=self.resource,
                attempt_id=str(assignment["attempt_id"]),
                run_id=str(assignment["run_id"]),
                plugin_id=plugin["plugin_id"],
            )
        self.save(journal)
        if self.stop_training.is_set() or self.shutdown.is_set():
            raise StopTraining()

        def spawn():
            if execution_mode == "container":
                return launch_container_job(container_runtime, container_spec)
            lock_fd = self.lock.fileno() if self.lock is not None else None
            assert approved_local_identity is not None
            return launch_local_process(
                plugin_id=plugin["plugin_id"],
                approved_identity=approved_local_identity,
                requested_entrypoint=plugin["entrypoint"],
                args=[
                    "train",
                    "--spec",
                    str((input_dir / "spec.json").resolve()),
                    "--output",
                    str(output_dir.resolve()),
                ],
                requires_gpu=plugin["requires_gpu"],
                gpu_uuid=slot_gpu_uuid,
                device_kind=slot_device_kind,
                lock_fd=lock_fd,
            )

        handle = self.active_budget.launch(spawn) if budget else spawn()
        self.active_process = handle
        if handle.stdout is not None:
            capture.start(handle.stdout)
        if execution_mode == "container":
            journal["container_id"] = handle.container_id
            journal["process"] = {
                "attempt_id": str(assignment["attempt_id"]),
                "container_id": handle.container_id,
                "container_name": handle.name,
            }
        else:
            proc_identity = capture_process_identity(
                handle.pid, attempt_id=str(assignment["attempt_id"])
            )
            journal["process"] = proc_identity
            if observation:
                observation.sampler.attach(handle.pid, proc_identity["started_at"])
        journal["stage"] = "Running"
        self.save(journal)
        last_cp_poll = time.monotonic()
        while handle.poll() is None:
            if self._lease_expired():
                self.stop_reason = self.stop_reason or "lease_expired_offline"
                self.stop_training.set()
            if self.stop_training.is_set() or self.shutdown.is_set():
                self.terminate_process(
                    handle,
                    "shutdown" if self.shutdown.is_set() else "cancel",
                )
                break
            now_mono = time.monotonic()
            if now_mono - last_cp_poll >= 0.25:
                last_cp_poll = now_mono
                staged_cp = self._stage_committed_checkpoint(
                    output_dir, directory, journal=journal
                )
                if staged_cp is not None and not self.stop_training.is_set():
                    self.save(journal)
                    self._upload_confirmed_checkpoint(journal, directory, staged_cp)
            time.sleep(0.05)
        if handle.is_alive():
            self.terminate_process(handle)
        handle.wait()
        self.freeze_accounting(journal)
        self.active_process = None
        interrupted = self.stop_reason in {
            "heartbeat_expired",
            "heartbeat_unavailable",
            "lease_expired_offline",
            "executor_authority_lost",
            "stale_attempt",
            "reconnect_identity_mismatch",
        }
        journal["outcome"] = (
            "failed"
            if interrupted or self.stop_reason == "native_budget_exhausted"
            else "cancelled"
            if self.stop_training.is_set()
            else "succeeded"
            if handle.returncode == 0
            else "failed"
        )
        if journal["outcome"] == "failed":
            journal["error"] = (
                f"训练进程退出码 {handle.returncode}；请下载脱敏日志查看原因"
            )
            if interrupted or self.stop_reason == "native_budget_exhausted":
                code = (
                    "budget_exhausted"
                    if self.stop_reason == "native_budget_exhausted"
                    else "authority_lost"
                    if self.stop_reason == "executor_authority_lost"
                    else "execution_lost"
                )
                journal["failure"] = failure_receipt(
                    code, "execution", config_digest, journal["error"], secrets=secrets
                )
        self._stage_plugin_receipt(
            journal, directory, output_dir, config_digest=config_digest, secrets=secrets
        )
        if journal["outcome"] == "failed" and "failure" not in journal:
            code = (
                "native_signal" if (handle.returncode or 0) < 0 else "native_exception"
            )
            journal["failure"] = failure_receipt(
                code, "execution", config_digest, journal["error"], secrets=secrets
            )

    def _trial_heartbeat_loop(self, journal, state_box: dict[str, Any]):
        sent_logs = int(state_box.get("acked_log_seq", 0))
        last_success = time.monotonic()
        with httpx.Client(
            base_url=self.client.base_url,
            headers=self.client.headers,
            timeout=10,
            trust_env=False,
        ) as transport:
            while not self.heartbeat_done.is_set():
                try:
                    all_logs = list(state_box.get("logs", ()))
                    batch = all_logs[sent_logs : sent_logs + 100]
                    response = transport.post(
                        self.control_url(self.trial_endpoint(journal, "heartbeat")),
                        json={
                            **self.trial_fence(journal),
                            "phase": state_box.get("phase", "preparing"),
                            "log_start_seq": sent_logs,
                            "logs": batch,
                        },
                    )
                    if response.status_code in {403, 404}:
                        self.stop_reason = "executor_authority_lost"
                        self.stop_training.set()
                        return
                    response.raise_for_status()
                    payload = response.json()
                    if payload.get("stop"):
                        self.stop_reason = payload.get("reason") or "cancel_requested"
                        self.stop_training.set()
                    raw_acked = payload.get("acked_log_seq")
                    if isinstance(raw_acked, int) and raw_acked >= sent_logs:
                        sent_logs = raw_acked
                    else:
                        sent_logs += len(batch)
                    state_box["acked_log_seq"] = sent_logs
                    last_success = time.monotonic()
                except Exception:
                    if time.monotonic() - last_success > 30:
                        self.stop_reason = "heartbeat_unavailable"
                        self.stop_training.set()
                self.heartbeat_done.wait(2.0)

    def _flush_trial_logs_chunked(
        self,
        journal: dict[str, Any],
        state_box: dict[str, Any],
        *,
        max_batch: int = 500,
    ) -> tuple[int, list[str]]:
        """Flush all unacked trial logs in <=max_batch chunks via heartbeat so finish never exceeds 500 lines or duplicates acked logs."""
        all_logs = list(state_box.get("logs", ()))
        acked = max(
            int(state_box.get("acked_log_seq", 0)),
            int(journal.get("trial_acked_log_seq", 0)),
        )
        while len(all_logs) - acked > max_batch and not self.shutdown.is_set():
            chunk = all_logs[acked : acked + max_batch]
            try:
                resp = self.api(
                    self.trial_endpoint(journal, "heartbeat"),
                    {
                        **self.trial_fence(journal),
                        "phase": state_box.get("phase", "finishing"),
                        "log_start_seq": acked,
                        "logs": chunk,
                    },
                )
            except RetiredAttempt:
                break
            except httpx.HTTPStatusError as exc:
                status = exc.response.status_code
                if 400 <= status < 500 and status not in {408, 425, 429}:
                    raise
                self.shutdown.wait(2)
                continue
            except Exception:
                self.shutdown.wait(2)
                continue
            raw_acked = resp.get("acked_log_seq") if isinstance(resp, dict) else None
            if isinstance(raw_acked, int) and raw_acked > acked:
                acked = raw_acked
            else:
                acked += len(chunk)
            state_box["acked_log_seq"] = acked
            journal["trial_acked_log_seq"] = acked
            self.save(journal)
        tail = all_logs[acked : acked + max_batch]
        return acked, tail

    def _run_local_oneshot_checked(
        self,
        *,
        plugin_id: str,
        approved_identity: Mapping[str, Any],
        entrypoint: list[str] | tuple[str, ...],
        args: list[str],
        cwd: Path | None,
        memory_mb: int | None,
        timeout_seconds: float,
    ) -> str:
        handle = launch_local_process(
            plugin_id=plugin_id,
            approved_identity=approved_identity,
            requested_entrypoint=entrypoint,
            args=args,
            cwd=cwd,
            memory_mb=memory_mb,
            grace_seconds=(1.0, 2.0, 2.0),
        )
        chunks: list[str] = []

        def _drain() -> None:
            if handle.stdout is None:
                return
            while True:
                raw = handle.stdout.read(65536)
                if not raw:
                    break
                text_chunk = (
                    raw.decode("utf-8", errors="replace")
                    if isinstance(raw, (bytes, bytearray))
                    else str(raw)
                )
                chunks.append(text_chunk)

        reader = threading.Thread(target=_drain, daemon=True)
        reader.start()
        deadline = time.monotonic() + timeout_seconds
        try:
            while handle.poll() is None:
                if self.stop_training.is_set() or self.shutdown.is_set():
                    handle.stop()
                    raise StopTraining()
                if time.monotonic() > deadline:
                    handle.stop()
                    raise TrainerTrialError(
                        f"本地训练器命令 {' '.join(args[:2])} 超时，进程树已终止"
                    )
                time.sleep(0.03)
            if handle.is_alive():
                handle.stop()
            rc = handle.wait(timeout=5.0)
            reader.join(timeout=2.0)
        finally:
            if handle.is_alive():
                handle.stop()
        out_text = "".join(chunks)
        if rc in (137, -9):
            raise RuntimeError("trial_oom:137")
        if rc != 0:
            raise TrainerTrialError(
                f"命令 {args[0]} 执行失败（退出码 {rc}）：{out_text.strip()[:500]}"
            )
        return out_text

    def execute_trial(self, journal, *, recovery=False):
        import shutil

        trial = journal["trial_assignment"]
        trial_id = str(trial["trial_id"])
        directory = self.state / "trials" / trial_id
        directory.mkdir(parents=True, exist_ok=True)
        raw_secrets = list(getattr(self, "redaction_secrets", ()))
        if trial.get("lease_token"):
            raw_secrets.append(str(trial["lease_token"]))
        secrets = tuple(raw_secrets)

        self.stop_training.clear()
        self.stop_reason = None
        self.heartbeat_done.clear()
        state_box: dict[str, Any] = {
            "phase": "preparing",
            "logs": [],
            "acked_log_seq": int(journal.get("trial_acked_log_seq", 0)),
        }

        def _append_log(msg: str) -> None:
            cleaned = redact_text(msg, secrets)[:1000]
            state_box["logs"].append(cleaned)

        if recovery:
            container_id = journal.get("container_id")
            container_name = journal.get("container_name")
            if container_id or container_name:
                container_runtime = getattr(self, "container_runtime", None)
                if container_runtime is None:
                    raise LeaseRetainedError(
                        "Container runtime unavailable during trial recovery; retaining lease"
                    )
                reconcile_container_by_id_or_name(
                    container_runtime,
                    container_id=container_id,
                    name=container_name,
                )
            else:
                previous = journal.get("process")
                if (
                    previous
                    and "pid" in previous
                    and journal["claim"]["boot_id"] == self.boot
                    and live_group(previous["pid"])
                ):
                    raise LeaseRetainedError(
                        "Previous trial process group is still alive; retaining lease"
                    )
            if "trial_finish_body" not in journal:
                while not self.shutdown.is_set():
                    try:
                        self.api(
                            self.trial_endpoint(journal, "recover"),
                            {
                                **self.trial_fence(journal),
                                "new_boot_id": self.boot,
                                "exclusive_resource_lock": True,
                                "process_exited": True,
                            },
                        )
                        shutil.rmtree(directory, ignore_errors=True)
                        self.journal_path.unlink(missing_ok=True)
                        return
                    except RetiredAttempt:
                        shutil.rmtree(directory, ignore_errors=True)
                        self.journal_path.unlink(missing_ok=True)
                        return
                    except Exception:
                        self.shutdown.wait(5)
                return

        if "trial_finish_body" not in journal:
            self.heartbeat_thread = threading.Thread(
                target=self._trial_heartbeat_loop,
                args=(journal, state_box),
                daemon=True,
            )
            self.heartbeat_thread.start()
        else:
            self.heartbeat_thread = None

        input_dir = directory / "input"
        output_dir = directory / "output"
        input_dir.mkdir(parents=True, exist_ok=True)
        output_dir.mkdir(parents=True, exist_ok=True)

        finish_payload: dict[str, Any]
        try:
            if "trial_finish_body" not in journal:
                execution_mode = str(trial.get("execution_mode") or "container")
                timeout_seconds = float(trial.get("timeout_seconds") or 180.0)
                container_runtime = getattr(self, "container_runtime", None)
                verified_artifact_identity: dict[str, Any] | None = None

                manifest: dict[str, Any] | None = (
                    dict(trial["manifest"])
                    if isinstance(trial.get("manifest"), Mapping)
                    else None
                )
                image = (
                    str(trial["image"]).strip()
                    if isinstance(trial.get("image"), str) and trial["image"].strip()
                    else None
                )
                image_id: str | None = None
                package_dir: Path | None = None
                plugin_id = (
                    str(trial["plugin_id"]).strip()
                    if isinstance(trial.get("plugin_id"), str)
                    and trial["plugin_id"].strip()
                    else None
                )

                state_box["phase"] = "describing"
                try:
                    if execution_mode == "container":
                        if container_runtime is None:
                            raise InputMismatchError(
                                "当前训练节点未启用容器运行时，无法执行容器试训"
                            )
                        if not image:
                            raise InputMismatchError("容器试训缺少摘要锁定镜像地址")
                        _append_log(f"正在核验训练器镜像摘要：{image}")
                        try:
                            image_info = container_runtime.inspect_image(image)
                        except Exception:
                            pull_fn = getattr(container_runtime, "pull_image", None)
                            if callable(pull_fn):
                                pull_fn(image)
                            elif hasattr(container_runtime, "executable"):
                                subprocess.run(
                                    [container_runtime.executable, "pull", image],
                                    check=True,
                                    capture_output=True,
                                    text=True,
                                    timeout=300,
                                )
                            image_info = container_runtime.inspect_image(image)
                        image_id = image_info.image_id
                        if manifest is None:
                            raw_label = image_info.labels.get(
                                "io.yoao.plugin.manifest"
                            ) or image_info.labels.get("org.yoao.plugin.manifest")
                            if not raw_label:
                                raise InputMismatchError(
                                    "训练器镜像缺少 OCI 标签 io.yoao.plugin.manifest"
                                )
                            manifest = json.loads(raw_label)
                        if not isinstance(manifest, dict):
                            raise InputMismatchError("训练器清单必须为 JSON 对象")
                        manifest = dict(manifest)
                        manifest.pop("artifact", None)
                        entrypoint = list(
                            validate_plugin_entrypoint(manifest.get("entrypoint") or ())
                        )
                        plugin_id = str(manifest.get("plugin_id") or plugin_id or "")
                        resource_cfg = (
                            dict(manifest["resource"])
                            if isinstance(manifest.get("resource"), Mapping)
                            else {"memory_mb": 1024, "cpus": 1.0, "pids_limit": 128}
                        )
                        if isinstance(trial.get("capabilities_snapshot"), Mapping):
                            capabilities = TrainerCapabilitiesV1.model_validate(
                                trial["capabilities_snapshot"]
                            )
                        else:
                            describe_spec = build_oneshot_trainer_container_spec(
                                image=image,
                                entrypoint=entrypoint,
                                args=("describe",),
                                resource=resource_cfg,
                                requires_gpu=False,
                            )
                            describe_out = container_runtime.run_oneshot(describe_spec)
                            capabilities = TrainerCapabilitiesV1.model_validate(
                                json.loads(describe_out)
                            )
                    elif execution_mode == "local_process":
                        discovered = self.refresh_local_plugins()
                        raw_artifact_identity = trial.get("artifact_identity")
                        if not isinstance(raw_artifact_identity, Mapping):
                            raise LocalPluginTrustError(
                                "本地试训任务缺少冻结的 artifact_identity"
                            )
                        expected_pid = raw_artifact_identity.get("plugin_id")
                        if plugin_id and expected_pid != plugin_id:
                            raise LocalPluginTrustError(
                                "本地试训任务的 plugin_id 与 artifact_identity 不一致"
                            )
                        req_pkg = trial.get("package_path")
                        if isinstance(req_pkg, str) and req_pkg.strip():
                            req_path = Path(req_pkg.strip())
                            if req_path.is_symlink() or str(req_path.resolve()) != str(
                                raw_artifact_identity.get("package_dir") or ""
                            ):
                                raise LocalPluginTrustError(
                                    "本地试训任务的 package_path 与 artifact_identity 不一致"
                                )
                        verified_artifact_identity = verify_local_trainer_artifact(
                            raw_artifact_identity,
                            discovered=discovered,
                            roots=getattr(self, "local_plugin_roots", None),
                        )
                        plugin_id = verified_artifact_identity["plugin_id"]
                        package_dir = Path(verified_artifact_identity["package_dir"])
                        if manifest is None:
                            manifest_file = package_dir / "manifest.json"
                            if (
                                not manifest_file.is_file()
                                or manifest_file.is_symlink()
                            ):
                                raise LocalPluginTrustError(
                                    f"本地训练器包缺少合法的 manifest.json：{manifest_file}"
                                )
                            manifest = json.loads(
                                manifest_file.read_text(encoding="utf-8")
                            )
                        if not isinstance(manifest, dict):
                            raise InputMismatchError("训练器清单必须为 JSON 对象")
                        manifest = dict(manifest)
                        manifest.pop("artifact", None)
                        if (
                            manifest.get("manifest_schema")
                            != "yoao-extension-manifest/v1"
                            or manifest.get("extension_point") != "trainer"
                            or manifest.get("protocol_version") != "yoao-trainer/v1"
                            or manifest.get("plugin_id") != plugin_id
                        ):
                            raise LocalPluginTrustError(
                                "manifest.json 的 schema、扩展点、协议版本或 plugin_id 与已核验产物不匹配"
                            )
                        entrypoint = list(
                            resolve_local_plugin_entrypoint(
                                plugin_id,
                                verified_artifact_identity,
                                requested_entrypoint=manifest.get("entrypoint"),
                            )
                        )
                        manifest["entrypoint"] = entrypoint
                        resource_cfg = (
                            dict(manifest["resource"])
                            if isinstance(manifest.get("resource"), Mapping)
                            else {}
                        )
                        mem_mb = (
                            int(resource_cfg["memory_mb"])
                            if isinstance(resource_cfg.get("memory_mb"), int)
                            else 1024
                        )
                        if isinstance(trial.get("capabilities_snapshot"), Mapping):
                            capabilities = TrainerCapabilitiesV1.model_validate(
                                trial["capabilities_snapshot"]
                            )
                        else:
                            describe_out = self._run_local_oneshot_checked(
                                plugin_id=plugin_id,
                                approved_identity=verified_artifact_identity,
                                entrypoint=entrypoint,
                                args=["describe"],
                                cwd=package_dir,
                                memory_mb=mem_mb,
                                timeout_seconds=30.0,
                            )
                            capabilities = TrainerCapabilitiesV1.model_validate(
                                json.loads(describe_out)
                            )
                    else:
                        raise InputMismatchError(
                            f"不支持的训练器运行方式：{execution_mode}"
                        )

                    first_arch = capabilities.architectures[0]
                    for candidate_arch in capabilities.architectures:
                        if (
                            candidate_arch.base_asset_filename
                            and candidate_arch.base_asset_sha256
                        ):
                            try:
                                resolve_asset(
                                    self.models,
                                    {
                                        "filename": candidate_arch.base_asset_filename,
                                        "sha256": candidate_arch.base_asset_sha256,
                                    },
                                )
                            except ValueError:
                                continue
                            first_arch = candidate_arch
                            break
                    trial_arch = first_arch.id
                    trial_task = first_arch.tasks[0]
                    preferred_contract = (
                        "ultralytics-simple-polygon-1"
                        if trial_task == "segment"
                        else "ultralytics-bbox-1"
                    )
                    if preferred_contract in capabilities.supported_dataset_contracts:
                        trial_contract = preferred_contract
                    else:
                        trial_contract = capabilities.supported_dataset_contracts[0]
                    trial_attempt_id = str(uuid.uuid4())
                    fixture = write_fixed_trial_fixture(
                        input_dir,
                        framework_id=capabilities.framework_id,
                        architecture=trial_arch,
                        task=trial_task,
                        dataset_contract=trial_contract,
                        run_id=trial_id,
                        attempt_id=trial_attempt_id,
                    )

                    state_box["phase"] = "validating_config"
                    _append_log(
                        f"正在执行 yoao-trainer/v1 validate-config（arch={trial_arch}, task={trial_task}）"
                    )
                    if execution_mode == "container":
                        assert container_runtime is not None and image is not None
                        val_spec = build_oneshot_trainer_container_spec(
                            image=image,
                            entrypoint=entrypoint,
                            args=(
                                "validate-config",
                                "--spec",
                                "/work/input/validate-config.json",
                            ),
                            input_dir=input_dir,
                            resource=resource_cfg,
                            requires_gpu=False,
                        )
                        val_out = container_runtime.run_oneshot(val_spec)
                    else:
                        assert (
                            plugin_id is not None
                            and verified_artifact_identity is not None
                        )
                        mem_mb = (
                            int(resource_cfg["memory_mb"])
                            if isinstance(resource_cfg.get("memory_mb"), int)
                            else 1024
                        )
                        val_out = self._run_local_oneshot_checked(
                            plugin_id=plugin_id,
                            approved_identity=verified_artifact_identity,
                            entrypoint=entrypoint,
                            args=[
                                "validate-config",
                                "--spec",
                                str(fixture.validate_config_path),
                            ],
                            cwd=package_dir,
                            memory_mb=mem_mb,
                            timeout_seconds=min(timeout_seconds, 30.0),
                        )
                    validated_cfg = parse_validate_config_stdout(val_out)

                    trial_base_weights_path: str | None = None
                    needs_controlled_base_weights = bool(
                        first_arch.base_asset_filename and first_arch.base_asset_sha256
                    ) and (
                        validated_cfg.effective_values.get("pretrained", True)
                        is not False
                    )
                    if needs_controlled_base_weights:
                        try:
                            resolved_base = resolve_asset(
                                self.models,
                                {
                                    "filename": first_arch.base_asset_filename,
                                    "sha256": first_arch.base_asset_sha256,
                                },
                            )
                        except ValueError as exc:
                            raise InputMismatchError(
                                f"试训所需的受控基础权重缺失或校验失败："
                                f"{first_arch.base_asset_filename}"
                                f"（sha256={first_arch.base_asset_sha256}），"
                                f"请先按受控来源获取并放入执行器权重目录（{self.models}），"
                                f"试训不隐式联网下载也不静默改为从零训练。"
                            ) from exc
                        if execution_mode == "container":
                            rel_base = resolved_base.resolve().relative_to(
                                self.models.resolve()
                            )
                            trial_base_weights_path = f"/models/{rel_base.as_posix()}"
                        else:
                            trial_base_weights_path = str(resolved_base.resolve())

                    state_box["phase"] = "training"
                    train_spec = build_trial_train_spec(
                        fixture,
                        execution_mode=(
                            "container"
                            if execution_mode == "container"
                            else "local_process"
                        ),
                        validated_config=validated_cfg,
                        base_weights_path=trial_base_weights_path,
                    )
                    if execution_mode == "local_process":
                        set_tree_readonly(input_dir, readonly=True)

                    slot_gpu_uuid = getattr(self, "runtime", {}).get("gpu_uuid")
                    slot_device_kind = getattr(self, "runtime", {}).get("device_kind")
                    ext_cfg = (
                        manifest.get("extension")
                        if isinstance(manifest.get("extension"), Mapping)
                        else {}
                    )
                    requires_gpu = bool(
                        ext_cfg.get("requires_gpu", False)
                        and (slot_gpu_uuid or slot_device_kind == "mps")
                    )

                    journal["phase"] = "training"
                    journal["stage"] = "Spawning"
                    journal["execution_mode"] = execution_mode
                    journal["spawn_intent"] = True
                    container_spec = None
                    if execution_mode == "container":
                        assert container_runtime is not None and image is not None
                        container_spec = build_train_container_spec(
                            resource_id=self.resource,
                            attempt_id=trial_attempt_id,
                            run_id=trial_id,
                            plugin_id=plugin_id or "trial",
                            image=image,
                            entrypoint=entrypoint,
                            input_dir=input_dir,
                            output_dir=output_dir,
                            models_dir=self.models,
                            resource=resource_cfg,
                            requires_gpu=requires_gpu,
                            slot_gpu_uuid=slot_gpu_uuid,
                            device_kind=slot_device_kind,
                        )
                        journal["container_name"] = container_spec.name
                        journal["container_labels"] = dict(container_spec.labels)
                    self.save(journal)
                    if self.stop_training.is_set() or self.shutdown.is_set():
                        raise StopTraining()

                    _append_log(
                        "正在启动 yoao-trainer/v1 小型固定样本试训（train --spec ... --output ...，禁止发布）"
                    )
                    if execution_mode == "container":
                        assert (
                            container_runtime is not None and container_spec is not None
                        )
                        handle: JobHandle = launch_container_job(
                            container_runtime, container_spec
                        )
                    else:
                        assert (
                            plugin_id is not None
                            and verified_artifact_identity is not None
                        )
                        lock_fd = self.lock.fileno() if self.lock is not None else None
                        mem_mb = (
                            int(resource_cfg["memory_mb"])
                            if isinstance(resource_cfg.get("memory_mb"), int)
                            else 1024
                        )
                        handle = launch_local_process(
                            plugin_id=plugin_id,
                            approved_identity=verified_artifact_identity,
                            requested_entrypoint=entrypoint,
                            args=[
                                "train",
                                "--spec",
                                str((input_dir / "spec.json").resolve()),
                                "--output",
                                str(output_dir.resolve()),
                            ],
                            requires_gpu=requires_gpu,
                            gpu_uuid=slot_gpu_uuid,
                            device_kind=slot_device_kind,
                            lock_fd=lock_fd,
                            cwd=package_dir,
                            memory_mb=mem_mb,
                        )
                    self.active_process = handle
                    log_reader: threading.Thread | None = None
                    if handle.stdout is not None:

                        def _capture_trial_stdout(stream: Any) -> None:
                            for raw_line in iter(stream.readline, b""):
                                if not raw_line:
                                    break
                                line_str = (
                                    raw_line.decode("utf-8", errors="replace")
                                    if isinstance(raw_line, (bytes, bytearray))
                                    else str(raw_line)
                                ).rstrip("\r\n")
                                if line_str:
                                    _append_log(line_str)

                        log_reader = threading.Thread(
                            target=_capture_trial_stdout,
                            args=(handle.stdout,),
                            daemon=True,
                        )
                        log_reader.start()

                    if execution_mode == "container":
                        cid = getattr(handle, "container_id", "")
                        journal["container_id"] = cid
                        journal["process"] = {
                            "container_id": cid,
                            "container_name": getattr(handle, "name", ""),
                        }
                    else:
                        try:
                            started_at = psutil.Process(int(handle.pid)).create_time()
                        except Exception:
                            started_at = time.time()
                        journal["process"] = {
                            "pid": handle.pid,
                            "started_at": started_at,
                        }
                    journal["stage"] = "Running"
                    self.save(journal)

                    timed_out = False
                    deadline = time.monotonic() + timeout_seconds
                    while handle.poll() is None:
                        if self.stop_training.is_set() or self.shutdown.is_set():
                            self.terminate_process(
                                handle,
                                "shutdown" if self.shutdown.is_set() else "cancel",
                            )
                            break
                        if time.monotonic() > deadline:
                            timed_out = True
                            self.terminate_process(handle, "timeout")
                            break
                        time.sleep(0.05)
                    if handle.is_alive():
                        self.terminate_process(handle)
                    exit_code = handle.wait()
                    self.active_process = None
                    if log_reader is not None:
                        log_reader.join(timeout=2.0)

                    if self.stop_training.is_set():
                        raise StopTraining()
                    if timed_out:
                        raise TrainerTrialError(
                            "试训执行超时，训练进程已强制终止并回收"
                        )
                    if exit_code in (137, -9):
                        raise RuntimeError("trial_oom:137")
                    if exit_code != 0:
                        receipt_path = output_dir / "result.json"
                        detail_msg = f"试训进程退出码 {exit_code}"
                        if receipt_path.is_file() and not receipt_path.is_symlink():
                            try:
                                r_doc = TrainReceiptV1.model_validate(
                                    json.loads(receipt_path.read_text(encoding="utf-8"))
                                )
                                if r_doc.failure_message or r_doc.failure_code:
                                    detail_msg = (
                                        f"{detail_msg}：{r_doc.failure_code or ''} "
                                        f"{r_doc.failure_message or ''}"
                                    ).strip()
                            except Exception:
                                pass
                        raise TrainerTrialError(detail_msg)

                    state_box["phase"] = "verifying"
                    evidence = verify_trial_output_directory(
                        output_dir,
                        trial_config=fixture.trial_config,
                        run_id=fixture.run_id,
                        attempt_id=fixture.attempt_id,
                    )
                    evidence["schema_id"] = train_spec.schema_id
                    evidence["schema_digest"] = train_spec.schema_digest
                    evidence["network_mode"] = (
                        "none"
                        if execution_mode == "container"
                        else "local_isolated_process"
                    )
                    evidence["input_readonly"] = True
                    evidence["entrypoint_digest"] = trainer_entrypoint_digest(
                        entrypoint
                    )
                    _append_log(
                        f"试训产物核验通过：events={evidence['events_count']}, "
                        f"weights={len(evidence['weights'])}, trial_published=False"
                    )
                    trial_icon_base64: str | None = None
                    if execution_mode == "container":
                        if not isinstance(manifest.get("icon"), str):
                            trial_icon_base64 = None
                        else:
                            raw_icon_label = image_info.labels.get(
                                "io.yoao.plugin.icon"
                            )
                            if (
                                isinstance(raw_icon_label, str)
                                and 0 < len(raw_icon_label.strip()) <= 92_000
                            ):
                                trial_icon_base64 = raw_icon_label.strip()
                    elif execution_mode == "local_process":
                        declared_icon = manifest.get("icon")
                        if (
                            isinstance(declared_icon, str)
                            and declared_icon.strip()
                            and not declared_icon.startswith(("/", "~"))
                            and ".." not in declared_icon.split("/")
                            and "\\" not in declared_icon
                        ):
                            import base64 as _base64
                            import stat as _stat

                            cursor = package_dir
                            ok_icon = True
                            for part in declared_icon.strip().split("/"):
                                if not part or part in {".", ".."}:
                                    ok_icon = False
                                    break
                                cursor = cursor / part
                                try:
                                    st = cursor.lstat()
                                except OSError:
                                    ok_icon = False
                                    break
                                if _stat.S_ISLNK(st.st_mode):
                                    ok_icon = False
                                    break
                            if (
                                ok_icon
                                and _stat.S_ISREG(st.st_mode)
                                and 1 <= st.st_size <= 65_536
                            ):
                                resolved_icon = cursor.resolve()
                                resolved_pkg = package_dir.resolve()
                                if (
                                    resolved_icon == resolved_pkg
                                    or resolved_pkg in resolved_icon.parents
                                ):
                                    with cursor.open("rb") as icon_fh:
                                        raw_icon_bytes = icon_fh.read(65_537)
                                    if 1 <= len(raw_icon_bytes) <= 65_536:
                                        trial_icon_base64 = _base64.b64encode(
                                            raw_icon_bytes
                                        ).decode("ascii")

                    finish_payload = {
                        **self.trial_fence(journal),
                        "status": "succeeded",
                        "exit_code": 0,
                        "process_exited": True,
                        "manifest": manifest,
                        "capabilities_snapshot": capabilities.model_dump(mode="json"),
                        "image_id": image_id,
                        **(
                            {"icon_base64": trial_icon_base64}
                            if trial_icon_base64 is not None
                            else {}
                        ),
                        "trial_evidence": evidence,
                        "logs": list(state_box["logs"]),
                    }
                    if verified_artifact_identity is not None:
                        finish_payload["artifact_identity"] = verified_artifact_identity
                except StopTraining:
                    finish_payload = {
                        **self.trial_fence(journal),
                        "status": "cancelled",
                        "exit_code": 130,
                        "process_exited": True,
                        "error_code": "trial_cancelled",
                        "error_message": "试训任务已取消，执行环境已清理",
                        "logs": list(state_box["logs"]),
                    }
                except LeaseRetainedError:
                    raise
                except RuntimeError as exc:
                    if str(exc).startswith("trial_oom:"):
                        finish_payload = {
                            **self.trial_fence(journal),
                            "status": "failed",
                            "exit_code": 137,
                            "process_exited": True,
                            "error_code": "trial_oom",
                            "error_message": "试训进程因内存不足（OOM / 退出码 137）终止",
                            "logs": list(state_box["logs"]),
                        }
                    else:
                        finish_payload = {
                            **self.trial_fence(journal),
                            "status": "failed",
                            "exit_code": 1,
                            "process_exited": True,
                            "error_code": "trial_execution_failed",
                            "error_message": redact_text(str(exc), secrets)[:1000],
                            "logs": list(state_box["logs"]),
                        }
                except Exception as exc:
                    if getattr(self, "active_process", None) is not None:
                        self.terminate_process(self.active_process)
                        self.active_process = None
                    elif journal.get("execution_mode") == "container" and (
                        journal.get("spawn_intent")
                        or journal.get("container_id")
                        or journal.get("container_name")
                    ):
                        if container_runtime is None:
                            raise LeaseRetainedError(
                                "Container runtime unavailable after trial spawn intent; retaining lease"
                            ) from exc
                        reconcile_container_by_id_or_name(
                            container_runtime,
                            container_id=journal.get("container_id"),
                            name=journal.get("container_name"),
                        )
                    err_code = (
                        "trial_input_mismatch"
                        if isinstance(exc, InputMismatchError)
                        else "trial_verification_failed"
                        if isinstance(exc, TrainerTrialError)
                        else "trial_execution_failed"
                    )
                    finish_payload = {
                        **self.trial_fence(journal),
                        "status": "failed",
                        "exit_code": 1,
                        "process_exited": True,
                        "error_code": err_code,
                        "error_message": redact_text(str(exc), secrets)[:1000],
                        "logs": list(state_box["logs"]),
                    }
                finally:
                    set_tree_readonly(input_dir, readonly=False)

                self.heartbeat_done.set()
                if self.heartbeat_thread is not None:
                    self.heartbeat_thread.join(timeout=10)
                    self.heartbeat_thread = None

                tail_start_seq, tail_logs = self._flush_trial_logs_chunked(
                    journal, state_box, max_batch=500
                )
                finish_payload["log_start_seq"] = tail_start_seq
                finish_payload["logs"] = tail_logs
                journal["trial_acked_log_seq"] = tail_start_seq
                journal["trial_finish_body"] = finish_payload
                journal["stage"] = "Finishing"
                self.save(journal)
            else:
                finish_payload = journal["trial_finish_body"]

            finished = False
            while not self.shutdown.is_set():
                try:
                    self.api(
                        self.trial_endpoint(journal, "finish"),
                        finish_payload,
                    )
                    finished = True
                    break
                except RetiredAttempt:
                    finished = True
                    break
                except httpx.HTTPStatusError as exc:
                    status = exc.response.status_code
                    if 400 <= status < 500 and status not in {408, 425, 429}:
                        journal["stage"] = "PublicationBlocked"
                        journal["publication_blocked"] = True
                        journal["trial_finish_blocked"] = True
                        journal["blocked_status_code"] = status
                        self.save(journal)
                        print(
                            f"Trial finish rejected (HTTP {status}); retaining journal and slot for operator inspection.",
                            flush=True,
                        )
                        self.shutdown.set()
                        finished = False
                        break
                    self.shutdown.wait(3)
                except Exception:
                    self.shutdown.wait(3)
        finally:
            self.heartbeat_done.set()
            if self.heartbeat_thread is not None:
                self.heartbeat_thread.join(timeout=10)
            set_tree_readonly(input_dir, readonly=False)

        if finished:
            shutil.rmtree(directory, ignore_errors=True)
            self.journal_path.unlink(missing_ok=True)

    def _reconcile_process_on_reconnect(self, journal: Mapping[str, Any]) -> None:
        proc_state = self._verify_reconnect_identity(journal)
        container_id = journal.get("container_id")
        container_name = journal.get("container_name")
        if container_id or container_name:
            container_runtime = getattr(self, "container_runtime", None)
            if container_runtime is None:
                raise LeaseRetainedError(
                    "Container runtime unavailable during recovery; retaining lease"
                )
            reconcile_container_by_id_or_name(
                container_runtime,
                container_id=container_id,
                name=container_name,
            )
            return
        previous = journal.get("process")
        if isinstance(previous, Mapping) and "pid" in previous:
            if proc_state == "alive_same_process":
                exited = terminate_verified_process(
                    previous,
                    expected_attempt_id=str(journal["assignment"]["attempt_id"]),
                )
                if not exited:
                    raise LeaseRetainedError(
                        "Previous training process (pid, start_ticks) is still alive; retaining its lease"
                    )

    def execute(self, journal, *, recovery=False):
        from .log_capture import LogCapture
        from .observability import ObservationSession

        assignment = journal["assignment"]
        effective_recovery = bool(
            recovery
            or journal.get("attempt_executed_once")
            or journal.get("spawn_intent")
            or "outcome" in journal
            or "artifacts" in journal
            or "finish_body" in journal
        )
        directory = self.state / "attempts" / assignment["attempt_id"]
        directory.mkdir(parents=True, exist_ok=True)
        config_digest = assignment.get("config_digest", "")
        raw_secrets = list(getattr(self, "redaction_secrets", ()))
        if assignment.get("lease_token"):
            raw_secrets.append(assignment["lease_token"])
        secrets = tuple(raw_secrets)
        observation = None
        self.reap_observation()
        capture = getattr(self, "active_capture", None)
        published = False
        process = getattr(self, "active_process", None)
        budget_owner = getattr(self, "active_budget", None)
        if budget_owner is not None and budget_owner.process is not None:
            process = budget_owner.process
        if process is not None:
            self.terminate_process(process, "recovery")
            self.freeze_accounting(journal)
            self.active_process = None
        self.stop_training.clear()
        self.stop_reason = None
        self._renew_lease_deadline(
            self._bounded_lease_ttl(assignment.get("lease_ttl_seconds"), default=30.0)
        )
        self.heartbeat_done.clear()
        self.heartbeat_thread = threading.Thread(
            target=self.heartbeat, args=(journal, directory), daemon=True
        )
        self.heartbeat_thread.start()
        try:
            try:
                try:
                    if getattr(self, "retiring_observation", None) is None:
                        observation = ObservationSession(self, journal, directory)
                        observation.start()
                except Exception:
                    if observation:
                        self.retire_observation(observation)
                    observation = None
                if effective_recovery:
                    self._reconcile_process_on_reconnect(journal)
                    self._stage_committed_checkpoint(
                        directory / "output", directory, journal=journal
                    )
                    if "outcome" not in journal:
                        journal["outcome"] = "failed"
                        journal["error"] = (
                            "执行器重启；已通过独占资源锁确认旧训练进程退出"
                        )
                        journal["failure"] = failure_receipt(
                            "execution_lost",
                            "execution",
                            config_digest,
                            journal["error"],
                        )
                    if (
                        "artifacts" not in journal
                        and capture is None
                        and (directory / ".log-head").exists()
                    ):
                        capture = LogCapture(
                            directory,
                            secrets=secrets,
                            emit=observation.log if observation else None,
                        )
                else:
                    capture = LogCapture(
                        directory,
                        secrets=secrets,
                        emit=observation.log if observation else None,
                    )
                    self.active_capture = capture
                    capture.write(b"Controlled training preparation started.\n")
                    if not _is_plugin_run(assignment):
                        raise InputMismatchError(
                            "Legacy non-plugin training assignments are not supported"
                        )
                    self._run_plugin_attempt(
                        journal,
                        directory,
                        capture,
                        observation,
                        config_digest=config_digest,
                        secrets=secrets,
                    )
                if (
                    self.shutdown.is_set()
                    and journal.get("outcome") == "succeeded"
                    and not (directory / "result.json").exists()
                ):
                    journal["outcome"] = "failed"
            except StopTraining:
                self._stage_committed_checkpoint(
                    directory / "output", directory, journal=journal
                )
                if self.stop_reason in {
                    "heartbeat_expired",
                    "heartbeat_unavailable",
                    "lease_expired_offline",
                    "executor_authority_lost",
                    "stale_attempt",
                }:
                    journal["outcome"] = "failed"
                    journal["error"] = (
                        "执行器控制失联或租约已到期，已按围栏规则停止执行并保留检查点"
                    )
                    code = (
                        "authority_lost"
                        if self.stop_reason == "executor_authority_lost"
                        else "execution_lost"
                    )
                    journal["failure"] = failure_receipt(
                        code,
                        "execution",
                        config_digest,
                        journal["error"],
                        secrets=secrets,
                    )
                else:
                    journal["outcome"] = "cancelled"
            except LeaseRetainedError:
                raise
            except Exception as exc:
                owner = getattr(self, "active_budget", None)
                if owner is not None and owner.process is not None:
                    process = owner.process
                elif getattr(self, "active_process", None) is not None:
                    process = self.active_process
                if process is not None:
                    self.terminate_process(process)
                elif journal.get("execution_mode") == "container" and (
                    journal.get("spawn_intent")
                    or journal.get("container_id")
                    or journal.get("container_name")
                ):
                    container_runtime = getattr(self, "container_runtime", None)
                    if container_runtime is None:
                        raise LeaseRetainedError(
                            "Container runtime unavailable after spawn intent; retaining lease"
                        ) from exc
                    reconcile_container_by_id_or_name(
                        container_runtime,
                        container_id=journal.get("container_id"),
                        name=journal.get("container_name"),
                    )
                if (
                    effective_recovery
                    and isinstance(journal.get("process"), Mapping)
                    and "pid" in journal["process"]
                    and verify_physical_process(
                        journal["process"],
                        expected_attempt_id=str(assignment["attempt_id"]),
                    )
                    == "alive_same_process"
                ):
                    raise
                self.active_process = None
                self._stage_committed_checkpoint(
                    directory / "output", directory, journal=journal
                )
                journal["outcome"] = "failed"
                journal["error"] = f"训练准备失败：{type(exc).__name__}"
                journal["failure"] = failure_receipt(
                    "input_mismatch"
                    if isinstance(exc, InputMismatchError)
                    else "preparation_failed",
                    "preparing",
                    config_digest,
                    str(exc),
                    exception_type=type(exc).__name__,
                    secrets=secrets,
                )
            self.freeze_accounting(journal)
            self.save(journal)
            if capture and "artifacts" not in journal:
                redaction = capture.finish()
                self.active_capture = None
                if observation:
                    try:
                        observation.freeze(redaction)
                    except Exception:
                        pass
            if observation:
                observation.phase("uploading")
            self.save(journal)
            published = self.upload_and_finish(journal, directory)
        finally:
            self._clear_lease_deadline()
            self.heartbeat_done.set()
            self.heartbeat_thread.join(timeout=20)
            if observation:
                self.retire_observation(observation)
        if published:
            import shutil

            shutil.rmtree(directory)
            self.journal_path.unlink(missing_ok=True)
            self.active_budget = None

    def run(self):
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, lambda signum, frame: self.shutdown.set())
        if self.role == "preview":
            from .preview_worker import PreviewSupervisor

            preview = PreviewSupervisor(self)
            try:
                preview.run()
            finally:
                self.shutdown.set()
                self.close()
            return
        embedded_preview = os.environ.get(
            "TRAINING_ENABLE_EMBEDDED_PREVIEW", "1"
        ).strip().lower() not in {"0", "false", "no", "off"}
        thread: threading.Thread | None = None
        if embedded_preview:
            from .preview_worker import PreviewSupervisor

            preview = PreviewSupervisor(self)
            thread = threading.Thread(target=preview.run, name="native-preview-cpu")
            thread.start()
        try:
            self.run_training()
        finally:
            self.shutdown.set()
            if thread is not None:
                thread.join(timeout=90)
                if thread.is_alive():
                    raise RuntimeError(
                        "CPU preview is still stopping; its lease remains held"
                    )
            self.close()

    def run_training(self):
        lock_path = self.state / (
            "gpu-" + hashlib.sha256(self.resource.encode()).hexdigest()[:24] + ".lock"
        )
        self.lock = lock_path.open("a+")
        while not self.shutdown.is_set():
            try:
                lock_fd(self.lock.fileno(), exclusive=True, blocking=False)
                break
            except BlockingIOError:
                self.shutdown.wait(2)
        if self.shutdown.is_set():
            return
        container_runtime = getattr(self, "container_runtime", None)
        if container_runtime is not None:
            reconcile_orphan_containers(container_runtime, self.resource)
        while not self.shutdown.is_set():
            self.reap_observation()
            if self.journal_path.exists():
                from .assignment_state import normalize_journal

                journal = normalize_journal(json.loads(self.journal_path.read_text()))
                try:
                    if (
                        "assignment" not in journal
                        and "trial_assignment" not in journal
                    ):
                        journal["claim"]["recover_only"] = True
                        if not self.claim(journal):
                            self.journal_path.unlink()
                            continue
                    is_recovery = (
                        journal["claim"]["boot_id"] != self.boot
                        or journal["phase"] != "preparing"
                    )
                    if "trial_assignment" in journal:
                        self.execute_trial(journal, recovery=is_recovery)
                    else:
                        self.execute(journal, recovery=is_recovery)
                except Exception:
                    self.shutdown.wait(5)
                continue
            journal = {
                "claim": {
                    "executor_id": self.executor_id,
                    "boot_id": self.boot,
                    "claim_id": str(uuid.uuid4()),
                    "resource_id": self.resource,
                    "runtime": self.runtime,
                },
                "phase": "claiming",
            }
            self.save(journal)
            try:
                if self.claim(journal):
                    if "trial_assignment" in journal:
                        self.execute_trial(journal)
                    else:
                        self.execute(journal)
                else:
                    self.journal_path.unlink(missing_ok=True)
                    self.shutdown.wait(5)
            except Exception:
                self.shutdown.wait(5)


def main(argv: list[str] | None = None):
    import argparse

    parser = argparse.ArgumentParser(
        description="YOAO training/preview slot supervisor"
    )
    parser.add_argument(
        "--role",
        choices=("training", "preview"),
        default=None,
        help="Supervisor purpose; defaults to TRAINING_EXECUTOR_ROLE or training",
    )
    args = parser.parse_args(argv)
    Supervisor(role=args.role).run()


if __name__ == "__main__":
    main()
