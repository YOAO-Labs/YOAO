"""Private queue & multi-node coordinator shared by the API and plugin-deployer runners."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from contextlib import contextmanager
import copy
from datetime import UTC, datetime
import fcntl
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import tempfile
import time
from typing import Any, Literal, get_args
from urllib.parse import urlparse
import uuid

DeployAction = Literal[
    "open_inference_data_channel",
    "close_inference_data_channel",
    "open_training_data_channel",
    "close_training_data_channel",
    "deploy_inference_container",
    "deploy_inference_uv",
    "deploy_inference_ssh",
    "manage_inference_ssh",
    "prepare_inference_weights",
    "update_inference_plugin",
    "start_inference_container",
    "stop_inference_container",
    "retire_inference_container",
    "recover_inference_container",
    "logs_inference_container",
    "onboard_trainer_container",
    "build_plugin_image",
    "deploy_notification_channel_container",
    "start_notification_channel_container",
    "stop_notification_channel_container",
    "retire_notification_channel_container",
]

DeployPhase = Literal[
    "queued",
    "validating",
    "pulling",
    "preparing",
    "building",
    "pushing",
    "describing",
    "qualifying",
    "activating",
    "stopping",
    "retiring",
    "recovering",
    "complete",
]

LogStream = Literal["stdout", "stderr", "system"]

DEPLOY_ACTIONS = frozenset(get_args(DeployAction))

INSTALLATION_SCOPED_ACTIONS: frozenset[str] = frozenset(
    {
        "recover_inference_container",
        "start_inference_container",
        "stop_inference_container",
        "retire_inference_container",
        "logs_inference_container",
        "prepare_inference_weights",
    }
)

RECOVERY_BACKOFF_INITIAL_SECONDS = 5
RECOVERY_BACKOFF_MAX_SECONDS = 300
RECOVERY_WINDOW_SECONDS = 900
RECOVERY_MAX_ATTEMPTS_IN_WINDOW = 5

DEPLOY_PHASES: frozenset[str] = frozenset(
    {
        "queued",
        "validating",
        "pulling",
        "preparing",
        "building",
        "pushing",
        "describing",
        "qualifying",
        "activating",
        "stopping",
        "retiring",
        "recovering",
        "complete",
    }
)

LOG_STREAMS: frozenset[str] = frozenset({"stdout", "stderr", "system"})

TERMINAL_STATUSES: frozenset[str] = frozenset({"succeeded", "failed", "interrupted"})
_OCI_DIGEST_RE = re.compile(r"^[^@\s]+@sha256:[0-9a-f]{64}$")
_NETWORK_NAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")
_DEPLOYMENT_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_ENDPOINT_HOST_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,254}$")
_GPU_UUID_RE = re.compile(
    r"^GPU-[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$"
)
_CATALOG_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_IMAGE_REPO_RE = re.compile(
    r"^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$"
)
_IMAGE_TAG_RE = re.compile(r"^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$")
_GIT_REF_RE = re.compile(r"^[a-zA-Z0-9._/@-]{1,128}$")
_DIGEST_ONLY_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
_SSH_HOST_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,253}$")
_SSH_USER_RE = re.compile(r"^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$")
_SSH_FINGERPRINT_RE = re.compile(r"^SHA256:[A-Za-z0-9+/]{43}$")
_FORBIDDEN_PERSISTED_SSH_KEYS = frozenset(
    {"ssh_password", "ssh_private_key", "ssh_passphrase"}
)
_ALLOWED_SSH_MANAGE_OPERATIONS = frozenset(
    {
        "logs",
        "restart",
        "stop",
        "uninstall",
        "reauth_preflight",
        "recover",
        "prepare_weights",
    }
)
HEARTBEAT_TTL_SECONDS = 30.0
MAX_JOB_EVENTS = 60
MAX_JOB_LOG_LINES = 400
MAX_LOG_LINE_CHARS = 1000


def utc_now_iso() -> str:
    return datetime.now(UTC).isoformat()


def plugin_deploy_operations_directory() -> Path:
    from app.config import settings

    parents = Path(__file__).resolve().parents
    default = (
        parents[4] / "data/plugin-deployer"
        if len(parents) > 4
        else Path("/run/aap-plugin-deployer")
    )
    return Path(
        getattr(settings, "plugin_deploy_operations_dir", None)
        or os.environ.get("PLUGIN_DEPLOY_OPERATIONS_DIR")
        or default
    )


def extract_oci_registry_host(image_ref: str) -> str:
    """Extract normalized lowercase registry host from a digest-pinned OCI image reference."""
    if not isinstance(image_ref, str) or not _OCI_DIGEST_RE.fullmatch(image_ref):
        raise ValueError("容器镜像必须固定为 @sha256:<64位十六进制摘要> 格式")
    name_part = image_ref.split("@", 1)[0]
    first, sep, rest = name_part.partition("/")
    if not sep or not rest:
        return "docker.io"
    if "." in first or ":" in first or first == "localhost":
        return first.lower()
    return "docker.io"


def validate_digest_pinned_image(
    image_ref: str, allowed_image_hosts: Sequence[str]
) -> str:
    """Validate that an OCI image is digest-pinned and hosted on an allowed registry."""
    cleaned = image_ref.strip()
    host = extract_oci_registry_host(cleaned)
    normalized_allowed = {
        h.strip().lower()
        for h in allowed_image_hosts
        if isinstance(h, str) and h.strip()
    }
    if not normalized_allowed or host not in normalized_allowed:
        raise ValueError(f"镜像仓库主机 {host!r} 不在部署节点允许的镜像源白名单中")
    return cleaned


def _validate_safe_relative_path(raw: str, label: str) -> str:
    cleaned = raw.strip()
    if not cleaned or "\x00" in cleaned or "\\" in cleaned:
        raise DeployerValidationError(f"无效的 {label}")
    posix = PurePosixPath(cleaned)
    if posix.is_absolute() or any(part in {"..", ""} for part in posix.parts):
        raise DeployerValidationError(f"{label} 必须为不包含 .. 的安全相对路径")
    return posix.as_posix()


def _normalize_absolute_posix(raw: str) -> PurePosixPath | None:
    cleaned = raw.strip()
    if (
        not cleaned
        or "\x00" in cleaned
        or "\\" in cleaned
        or not cleaned.startswith("/")
    ):
        return None
    posix = PurePosixPath(cleaned)
    if any(part == ".." for part in posix.parts):
        return None
    return posix


def _validate_build_source_path(raw_path: str, allowed_roots: Sequence[str]) -> str:
    target = _normalize_absolute_posix(raw_path)
    if target is None or target.as_posix() == "/":
        raise DeployerValidationError(
            "源码目录必须为合法绝对路径且不能为根目录或包含 .."
        )
    valid_roots: list[PurePosixPath] = []
    for root in allowed_roots:
        root_path = _normalize_absolute_posix(root)
        if root_path is None or root_path.as_posix() == "/":
            continue
        valid_roots.append(root_path)
    if not valid_roots:
        raise DeployerValidationError(
            "目标部署节点未配置受控本地包目录（--allowed-build-roots），拒绝在未授权目录执行"
        )
    for root_path in valid_roots:
        if target == root_path or root_path in target.parents:
            return target.as_posix()
    raise DeployerValidationError(
        "源码目录不在目标构建节点允许的 --allowed-build-roots 白名单范围内"
    )


def _validate_catalog_images(raw_items: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_items, list):
        return []
    result: list[dict[str, Any]] = []
    for item in raw_items[:100]:
        if not isinstance(item, Mapping):
            continue
        image = item.get("image")
        digest = item.get("digest")
        registry_host = item.get("registry_host")
        repository = item.get("repository")
        if (
            not isinstance(image, str)
            or not _OCI_DIGEST_RE.fullmatch(image.strip())
            or not isinstance(digest, str)
            or not _DIGEST_ONLY_RE.fullmatch(digest.strip())
            or not isinstance(registry_host, str)
            or not registry_host.strip()
            or not isinstance(repository, str)
            or not repository.strip()
        ):
            continue
        raw_models = item.get("models")
        models = (
            [
                str(m).strip()
                for m in raw_models[:32]
                if isinstance(m, str) and m.strip()
            ]
            if isinstance(raw_models, list)
            else []
        )
        source = item.get("source")
        normalized_source = source if source in {"local", "registry"} else "registry"
        result.append(
            {
                "image": image.strip(),
                "repo_tag": str(item["repo_tag"]).strip()
                if isinstance(item.get("repo_tag"), str) and item["repo_tag"].strip()
                else None,
                "registry_host": registry_host.strip().lower(),
                "repository": repository.strip(),
                "tag": str(item["tag"]).strip()
                if isinstance(item.get("tag"), str) and item["tag"].strip()
                else None,
                "digest": digest.strip(),
                "plugin_id": str(item["plugin_id"]).strip()
                if isinstance(item.get("plugin_id"), str) and item["plugin_id"].strip()
                else None,
                "version": str(item["version"]).strip()
                if isinstance(item.get("version"), str) and item["version"].strip()
                else None,
                "display_name": str(item["display_name"]).strip()
                if isinstance(item.get("display_name"), str)
                and item["display_name"].strip()
                else None,
                "device": str(item["device"]).strip().lower()
                if isinstance(item.get("device"), str) and item["device"].strip()
                else None,
                "memory_mb": int(item["memory_mb"])
                if isinstance(item.get("memory_mb"), int)
                and not isinstance(item.get("memory_mb"), bool)
                else None,
                "gpu_memory_mb": int(item["gpu_memory_mb"])
                if isinstance(item.get("gpu_memory_mb"), int)
                and not isinstance(item.get("gpu_memory_mb"), bool)
                else None,
                "models": models,
                "has_prepare_assets": bool(item.get("has_prepare_assets", False)),
                "has_qualification": bool(item.get("has_qualification", False)),
                "asset_manifest_sha256": str(item["asset_manifest_sha256"]).strip()
                if isinstance(item.get("asset_manifest_sha256"), str)
                and item["asset_manifest_sha256"].strip()
                else None,
                "source": normalized_source,
            }
        )
    return result


def _platform_facts(raw: Mapping[str, Any]) -> dict[str, str]:
    return {
        key: value.strip()
        for key in ("host_os", "host_arch", "python_version")
        if isinstance(value := raw.get(key), str) and value.strip()
    }


def _validate_ssh_targets(raw_items: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_items, list):
        return []
    result: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for item in raw_items[:512]:
        if not isinstance(item, Mapping):
            continue
        if any(item.get(k) not in (None, "") for k in _FORBIDDEN_PERSISTED_SSH_KEYS):
            continue
        raw_inst_id = item.get("installation_id")
        if not isinstance(raw_inst_id, str) or not raw_inst_id.strip():
            continue
        try:
            normalized_id = str(uuid.UUID(raw_inst_id.strip()))
            pending_id = item.get("pending_start_job_id")
            if pending_id is not None:
                pending_id = str(uuid.UUID(str(pending_id)))
        except ValueError:
            continue
        if normalized_id in seen_ids:
            continue
        ssh_host = item.get("ssh_host")
        ssh_port = item.get("ssh_port", 22)
        ssh_username = item.get("ssh_username")
        fingerprint = item.get("expected_host_key_fingerprint")
        runtime_mode = item.get("runtime_mode", "container")
        host_port = item.get("host_port")
        if (
            not isinstance(ssh_host, str)
            or not _SSH_HOST_RE.fullmatch(ssh_host.strip())
            or isinstance(ssh_port, bool)
            or not isinstance(ssh_port, int)
            or not (1 <= ssh_port <= 65535)
            or not isinstance(ssh_username, str)
            or not _SSH_USER_RE.fullmatch(ssh_username.strip())
            or not isinstance(fingerprint, str)
            or not _SSH_FINGERPRINT_RE.fullmatch(fingerprint.strip())
            or runtime_mode not in {"container", "uv_venv"}
            or isinstance(host_port, bool)
            or not isinstance(host_port, int)
            or not (1 <= host_port <= 65535)
        ):
            continue
        auth_method = item.get("auth_method")
        normalized_auth = (
            auth_method if auth_method in {"password", "private_key"} else "password"
        )
        last_verified_at = (
            str(item["last_verified_at"]).strip()
            if isinstance(item.get("last_verified_at"), str)
            and item["last_verified_at"].strip()
            else None
        )
        seen_ids.add(normalized_id)
        result.append(
            {
                "installation_id": normalized_id,
                "pending_start_job_id": pending_id,
                "ssh_host": ssh_host.strip(),
                "ssh_port": int(ssh_port),
                "ssh_username": ssh_username.strip(),
                "expected_host_key_fingerprint": fingerprint.strip(),
                "auth_method": normalized_auth,
                "runtime_mode": runtime_mode,
                "host_port": int(host_port),
                "last_verified_at": last_verified_at,
                **_platform_facts(item),
            }
        )
    return result


def build_request_summary(
    action: DeployAction, payload: Mapping[str, Any]
) -> dict[str, Any]:
    """Build sanitized non-secret input summary stored on a job for UI retry prefill."""
    if action == "deploy_inference_container":
        keys = (
            "catalog_id",
            "name",
            "image",
            "host_port",
            "cpus",
            "gpu_resource_id",
            "physical_gpu_uuid",
            "prepare_assets",
            "run_qualify",
            "source_tier",
        )
    elif action == "deploy_inference_uv":
        keys = (
            "catalog_id",
            "name",
            "package_path",
            "package_url",
            "package_sha256",
            "host_port",
            "gpu_resource_id",
            "physical_gpu_uuid",
            "source_tier",
        )
    elif action == "deploy_inference_ssh":
        keys = (
            "catalog_id",
            "name",
            "ssh_host",
            "ssh_port",
            "ssh_username",
            "expected_host_key_fingerprint",
            "auth_method",
            "runtime_mode",
            "image",
            "package_path",
            "package_url",
            "package_sha256",
            "host_port",
            "container_port",
            "cpus",
            "gpu_resource_id",
            "gpu_uuid",
            "return_probe_url",
            "source_tier",
        )
    elif action == "manage_inference_ssh":
        keys = (
            "installation_id",
            "expected_revision",
            "reconcile_job_id",
            "ssh_host",
            "ssh_port",
            "ssh_username",
            "expected_host_key_fingerprint",
            "auth_method",
            "runtime_mode",
            "operation",
            "tail",
        )
    elif action == "update_inference_plugin":
        keys = (
            "installation_id",
            "expected_revision",
            "candidate_image",
            "candidate_package_path",
            "candidate_version",
            "cutover_strategy",
            "candidate_host_port",
            "confirm_interruption",
            "confirm_permission_expansion",
            "allow_incompatible",
            "confirm_strict_approval",
            "defer_when_busy",
            "trigger",
            "is_ssh_managed",
            "ssh_host",
            "ssh_port",
            "ssh_username",
            "expected_host_key_fingerprint",
            "auth_method",
            "runtime_mode",
        )
    elif action.endswith("_data_channel"):
        keys = ("registry_id", "node_id", "channel_epoch", "remote_bind_port")
    elif action == "onboard_trainer_container":
        keys = ("execution_mode", "image", "package_path", "source_tier", "auto_enable")
    elif action == "build_plugin_image":
        keys = (
            "catalog_id",
            "source_mode",
            "source_path",
            "git_url",
            "git_ref",
            "subdir",
            "dockerfile",
            "target_registry",
            "image_repo",
            "image_tag",
            "device",
            "base_image",
            "push",
            "inject_sdk",
        )
    elif action == "deploy_notification_channel_container":
        summary: dict[str, Any] = {
            k: payload[k]
            for k in (
                "catalog_id",
                "channel_id",
                "display_name",
                "image",
                "host_port",
                "rate_limit_per_minute",
                "source_tier",
                "auto_allowlist_host",
            )
            if k in payload
        }
        raw_cfg = payload.get("config_values")
        raw_sec_keys = payload.get("configured_secret_keys")
        raw_sec = payload.get("secret_values")
        if isinstance(raw_cfg, Mapping):
            summary["configured_config_keys"] = sorted(str(k) for k in raw_cfg)
        if isinstance(raw_sec_keys, list):
            summary["configured_secret_keys"] = sorted(str(k) for k in raw_sec_keys)
        elif isinstance(raw_sec, Mapping):
            summary["configured_secret_keys"] = sorted(str(k) for k in raw_sec)
        return summary
    elif action in {
        "start_notification_channel_container",
        "stop_notification_channel_container",
        "retire_notification_channel_container",
    }:
        keys = ("channel_id", "expected_revision")
    elif action == "logs_inference_container":
        keys = ("installation_id", "expected_revision", "tail")
    elif action == "recover_inference_container":
        keys = (
            "installation_id",
            "expected_revision",
            "expected_intent_revision",
            "previous_host_boot_id",
            "current_host_boot_id",
            "termination_kind",
            "gpu_resource_id",
            "host_port",
        )
    else:
        keys = ("installation_id", "expected_revision")
    summary = {k: payload[k] for k in keys if k in payload}
    if "manual_catalog_id" in payload:
        summary["catalog_id"] = payload["manual_catalog_id"]
    return summary


def _validate_heartbeat_payload(hb: Mapping[str, Any]) -> dict[str, Any] | None:
    if not isinstance(hb, Mapping):
        return None
    deployment = hb.get("deployment")
    runner_id = hb.get("runner_id")
    timestamp = hb.get("timestamp")
    allowed_image_hosts = hb.get("allowed_image_hosts")
    net = hb.get("docker_network")
    allowed_ports = hb.get("allowed_ports")
    available_gpus = hb.get("available_gpus")
    owned_installations = hb.get("owned_installations")
    if (
        not isinstance(deployment, str)
        or not _DEPLOYMENT_NAME_RE.fullmatch(deployment)
        or not isinstance(runner_id, str)
        or not runner_id.strip()
        or len(runner_id) > 128
        or not isinstance(timestamp, (int, float))
        or not isinstance(allowed_image_hosts, list)
        or not isinstance(net, str)
        or not _NETWORK_NAME_RE.fullmatch(net)
        or net == "host"
        or not isinstance(allowed_ports, list)
        or not isinstance(available_gpus, list)
        or not isinstance(owned_installations, list)
    ):
        return None

    endpoint_host = hb.get("endpoint_host")
    if endpoint_host is not None:
        if not isinstance(endpoint_host, str) or not _ENDPOINT_HOST_RE.fullmatch(
            endpoint_host.strip()
        ):
            return None
        endpoint_host = endpoint_host.strip()

    hostname = hb.get("hostname")
    if hostname is not None:
        if not isinstance(hostname, str) or len(hostname.strip()) > 255:
            return None
        hostname = hostname.strip() or None

    transport = hb.get("transport", "local")
    if transport not in {"local", "http"}:
        return None

    ports: list[int] = []
    for raw_port in allowed_ports:
        if isinstance(raw_port, bool) or not isinstance(raw_port, int):
            return None
        if not (1 <= raw_port <= 65535):
            return None
        ports.append(raw_port)

    hosts = [
        h.strip().lower()
        for h in allowed_image_hosts
        if isinstance(h, str) and h.strip()
    ]
    owned = [
        str(x).strip() for x in owned_installations if isinstance(x, str) and x.strip()
    ]
    gpus: list[dict[str, Any]] = []
    for slot in available_gpus:
        if not isinstance(slot, Mapping):
            return None
        gpu_id = slot.get("gpu_resource_id")
        gpu_uuid = slot.get("physical_gpu_uuid")
        if (
            not isinstance(gpu_id, str)
            or not gpu_id.strip()
            or not isinstance(gpu_uuid, str)
            or not _GPU_UUID_RE.fullmatch(gpu_uuid)
        ):
            return None
        gpus.append(
            {
                "gpu_resource_id": gpu_id.strip(),
                "physical_gpu_uuid": gpu_uuid,
                "name": str(slot["name"]).strip()
                if isinstance(slot.get("name"), str) and slot["name"].strip()
                else None,
                "memory_mb": int(slot["memory_mb"])
                if isinstance(slot.get("memory_mb"), int)
                and not isinstance(slot.get("memory_mb"), bool)
                else None,
            }
        )

    occupied_ports_raw = hb.get("occupied_ports")
    occupied_ports: list[int] = []
    if isinstance(occupied_ports_raw, list):
        for raw_port in occupied_ports_raw:
            if (
                isinstance(raw_port, int)
                and not isinstance(raw_port, bool)
                and 1 <= raw_port <= 65535
            ):
                occupied_ports.append(raw_port)

    insecure_raw = hb.get("docker_insecure_registries")
    insecure_registries = (
        sorted(
            {
                str(x).strip().lower()
                for x in insecure_raw[:64]
                if isinstance(x, str) and x.strip()
            }
        )
        if isinstance(insecure_raw, list)
        else []
    )

    build_roots_raw = hb.get("allowed_build_roots")
    allowed_build_roots: list[str] = []
    if isinstance(build_roots_raw, list):
        for item in build_roots_raw[:32]:
            if isinstance(item, str):
                normalized = _normalize_absolute_posix(item)
                if normalized is not None and normalized.as_posix() != "/":
                    allowed_build_roots.append(normalized.as_posix())

    git_hosts_raw = hb.get("allowed_git_hosts")
    allowed_git_hosts = (
        sorted(
            {
                str(x).strip().lower()
                for x in git_hosts_raw[:32]
                if isinstance(x, str) and x.strip()
            }
        )
        if isinstance(git_hosts_raw, list)
        else []
    )

    push_regs_raw = hb.get("build_push_registries")
    build_push_registries = (
        sorted(
            {
                str(x).strip().lower()
                for x in push_regs_raw[:32]
                if isinstance(x, str) and x.strip()
            }
        )
        if isinstance(push_regs_raw, list)
        else []
    )

    docker_available = bool(hb.get("docker_available", True))
    uv_available = bool(hb.get("uv_available", False))
    build_enabled = bool(docker_available and hb.get("build_enabled", False))
    raw_modes = hb.get("execution_modes")
    if isinstance(raw_modes, list):
        execution_modes = list(
            dict.fromkeys(
                m
                for m in raw_modes
                if isinstance(m, str)
                and (
                    (m == "container" and docker_available)
                    or (m == "uv_venv" and uv_available)
                )
            )
        )
    else:
        execution_modes = []
        if docker_available:
            execution_modes.append("container")
        if uv_available:
            execution_modes.append("uv_venv")

    catalog_images = _validate_catalog_images(hb.get("catalog_images"))
    ssh_targets = _validate_ssh_targets(hb.get("ssh_targets"))
    for target_entry in ssh_targets:
        owned.append(target_entry["installation_id"])

    raw_node_id = hb.get("node_id")
    node_id_str: str | None = None
    if raw_node_id is not None:
        try:
            node_id_str = str(uuid.UUID(str(raw_node_id)))
        except ValueError:
            return None

    raw_session_id = hb.get("runner_session_id")
    runner_session_id: str | None = None
    if raw_session_id is not None:
        if (
            not isinstance(raw_session_id, str)
            or not raw_session_id.strip()
            or len(raw_session_id) > 128
        ):
            return None
        runner_session_id = raw_session_id.strip()
    else:
        runner_session_id = runner_id.strip()

    raw_boot_id = hb.get("host_boot_id")
    host_boot_id_str: str | None = None
    if raw_boot_id is not None:
        try:
            host_boot_id_str = str(uuid.UUID(str(raw_boot_id)))
        except ValueError:
            return None

    raw_kbt = hb.get("kernel_boot_time")
    kernel_boot_time_str: str | None = None
    if isinstance(raw_kbt, str) and raw_kbt.strip():
        try:
            datetime.fromisoformat(raw_kbt.strip().replace("Z", "+00:00"))
            kernel_boot_time_str = raw_kbt.strip()[:64]
        except ValueError:
            return None

    observed_containers: list[dict[str, Any]] = []
    raw_obs = hb.get("observed_containers")
    if isinstance(raw_obs, list):
        for entry in raw_obs[:64]:
            if not isinstance(entry, Mapping):
                continue
            try:
                inst_uuid = str(uuid.UUID(str(entry.get("installation_id"))))
            except ValueError:
                continue
            cid = entry.get("container_id")
            if cid is not None and (
                not isinstance(cid, str) or not re.fullmatch(r"^[0-9a-f]{64}$", cid)
            ):
                continue
            img = entry.get("image_id")
            if img is not None and (
                not isinstance(img, str)
                or not re.fullmatch(r"^sha256:[0-9a-f]{64}$", img)
            ):
                continue
            rec_boot = entry.get("recorded_host_boot_id")
            rec_boot_str: str | None = None
            if rec_boot is not None:
                try:
                    rec_boot_str = str(uuid.UUID(str(rec_boot)))
                except ValueError:
                    continue
            cur_boot = entry.get("current_host_boot_id")
            cur_boot_str: str | None = None
            if cur_boot is not None:
                try:
                    cur_boot_str = str(uuid.UUID(str(cur_boot)))
                except ValueError:
                    continue
            status_val = entry.get("status")
            if (
                not isinstance(status_val, str)
                or not status_val.strip()
                or len(status_val) > 32
            ):
                continue
            exit_code = entry.get("exit_code")
            if exit_code is not None and (
                isinstance(exit_code, bool) or not isinstance(exit_code, int)
            ):
                continue
            observed_containers.append(
                {
                    "installation_id": inst_uuid,
                    "container_id": cid,
                    "image_id": img,
                    "running": bool(entry.get("running", False)),
                    "status": status_val.strip(),
                    "exit_code": exit_code,
                    "started_at": (
                        str(entry["started_at"]).strip()[:64]
                        if isinstance(entry.get("started_at"), str)
                        and entry["started_at"].strip()
                        else None
                    ),
                    "finished_at": (
                        str(entry["finished_at"]).strip()[:64]
                        if isinstance(entry.get("finished_at"), str)
                        and entry["finished_at"].strip()
                        else None
                    ),
                    "recorded_host_boot_id": rec_boot_str,
                    "current_host_boot_id": cur_boot_str,
                    "host_boot_changed": bool(entry.get("host_boot_changed", False)),
                    "driver_version": (
                        str(entry["driver_version"]).strip()[:64]
                        if isinstance(entry.get("driver_version"), str)
                        and entry["driver_version"].strip()
                        else None
                    ),
                    "has_live_pids": (
                        entry["has_live_pids"]
                        if isinstance(entry.get("has_live_pids"), bool)
                        else None
                    ),
                }
            )

    return {
        "timestamp": float(timestamp),
        "deployment": deployment,
        **_platform_facts(hb),
        "node_id": node_id_str,
        "runner_id": runner_id.strip(),
        "runner_session_id": runner_session_id,
        "host_boot_id": host_boot_id_str,
        "kernel_boot_time": kernel_boot_time_str,
        "observed_containers": observed_containers,
        "endpoint_host": endpoint_host,
        "hostname": hostname,
        "transport": transport,
        "allowed_image_hosts": hosts,
        "docker_network": net,
        "allowed_ports": sorted(set(ports)),
        "occupied_ports": sorted(set(occupied_ports)),
        "available_gpus": gpus,
        "owned_installations": sorted(set(owned)),
        "ssh_targets": ssh_targets,
        "docker_insecure_registries": insecure_registries,
        "docker_available": docker_available,
        "uv_available": uv_available,
        "supports_data_channels": hb.get("supports_data_channels") is True,
        "execution_modes": execution_modes,
        "build_enabled": build_enabled,
        "allowed_build_roots": sorted(set(allowed_build_roots)),
        "allowed_git_hosts": allowed_git_hosts,
        "build_push_registries": build_push_registries,
        "catalog_images": catalog_images,
    }


def _is_heartbeat_fresh(hb: Mapping[str, Any], now: float | None = None) -> bool:
    ref = time.time() if now is None else now
    age = ref - float(hb["timestamp"])
    return -2.0 <= age < HEARTBEAT_TTL_SECONDS


class DeployerConflict(Exception):
    def __init__(self, job_id: str) -> None:
        self.job_id = job_id
        super().__init__(job_id)


class DeployerUnavailable(Exception):
    pass


class DeployerTargetChanged(Exception):
    pass


class DeployerValidationError(ValueError):
    pass


def launch_identity_snapshot(
    execution_mode: str, lifecycle: Mapping[str, Any] | None
) -> dict[str, Any]:
    launch = (lifecycle or {}).get("launch")
    if not isinstance(launch, Mapping):
        return {}
    fields = (
        ("pid", "pgid", "start_ticks", "launch_generation")
        if execution_mode == "uv_venv"
        else ("container_id", "image_id")
    )
    return {key: launch[key] for key in fields if launch.get(key) is not None}


def _matches_pending_start(
    payload: Mapping[str, Any], pending: Mapping[str, Any]
) -> bool:
    original = pending["payload"]
    if pending["action"] == "manage_inference_ssh":
        if original.get("operation") != "restart" or original.get(
            "installation_id"
        ) != payload.get("installation_id"):
            return False
    elif pending["action"] == "deploy_inference_ssh":
        installation = (pending.get("result") or {}).get("installation_id")
        if installation and installation != payload.get("installation_id"):
            return False
    else:
        return False
    return (
        payload.get("pending_start_job_id") == pending["id"]
        and payload.get("reconcile_job_id")
        == (pending["id"] if payload.get("operation") == "recover" else None)
        and payload.get("operation")
        in {"logs", "reauth_preflight", "stop", "uninstall", "recover"}
        and all(
            original.get(key) == payload.get(key)
            for key in (
                "ssh_host",
                "ssh_port",
                "expected_host_key_fingerprint",
                "runtime_mode",
            )
        )
    )


def _pending_ssh_launch(job_id: str, heartbeat: Mapping[str, Any]) -> bool:
    return any(
        target.get("pending_start_job_id") == job_id
        for target in heartbeat.get("ssh_targets", ())
    )


def _cutover_pending(job: Mapping[str, Any]) -> bool:
    result = job.get("result")
    return (
        job["action"] == "update_inference_plugin"
        and isinstance(result, Mapping)
        and result.get("outcome") in {"switching_routing", "cutover_uncertain"}
    )


def compute_recovery_backoff_seconds(attempts_in_window: int) -> int:
    """Compute bounded exponential backoff (5s initial, 300s cap)."""
    exp = max(0, int(attempts_in_window) - 1)
    return min(
        RECOVERY_BACKOFF_INITIAL_SECONDS * (2**exp), RECOVERY_BACKOFF_MAX_SECONDS
    )


def _extract_lock_scope(action: str, payload: Mapping[str, Any]) -> dict[str, Any]:
    raw_inst = payload.get("installation_id")
    inst_id = (
        str(raw_inst).strip()
        if raw_inst is not None and str(raw_inst).strip()
        else None
    )
    raw_gpu = payload.get("gpu_resource_id")
    gpu_id = (
        str(raw_gpu).strip() if isinstance(raw_gpu, str) and raw_gpu.strip() else None
    )
    raw_port = payload.get("host_port")
    host_port = (
        int(raw_port)
        if isinstance(raw_port, int)
        and not isinstance(raw_port, bool)
        and 1 <= raw_port <= 65535
        else None
    )
    if action in INSTALLATION_SCOPED_ACTIONS and inst_id is not None:
        scope: dict[str, Any] = {"installation_id": inst_id}
        if gpu_id is not None:
            scope["gpu_resource_id"] = gpu_id
        if host_port is not None:
            scope["host_port"] = host_port
        return scope
    scope = {"node_wide": True}
    if inst_id is not None:
        scope["installation_id"] = inst_id
    if gpu_id is not None:
        scope["gpu_resource_id"] = gpu_id
    if host_port is not None:
        scope["host_port"] = host_port
    return scope


def _job_lock_scope(job: Mapping[str, Any]) -> dict[str, Any]:
    explicit = job.get("lock_scope")
    if isinstance(explicit, Mapping) and explicit:
        return dict(explicit)
    return _extract_lock_scope(str(job.get("action") or ""), job.get("payload") or {})


def _lock_scopes_conflict(
    existing_job: Mapping[str, Any],
    incoming_action: str,
    incoming_payload: Mapping[str, Any],
    *,
    for_claim: bool = False,
) -> bool:
    """Fine-grained conflict check: isolate independent installations by installation_id / GPU / port."""
    existing_action = str(existing_job.get("action") or "")
    existing_scope = _job_lock_scope(existing_job)
    incoming_scope = _extract_lock_scope(incoming_action, incoming_payload)

    if incoming_action == "logs_inference_container":
        if existing_scope.get("node_wide"):
            return True
        if existing_action != "logs_inference_container":
            return False
        return existing_job.get(
            "status"
        ) not in TERMINAL_STATUSES and existing_scope.get(
            "installation_id"
        ) == incoming_scope.get("installation_id")
    if existing_action == "logs_inference_container":
        return False

    existing_node_wide = bool(existing_scope.get("node_wide"))
    incoming_node_wide = bool(incoming_scope.get("node_wide"))
    if existing_node_wide or incoming_node_wide:
        if (
            not existing_node_wide
            and existing_action == "recover_inference_container"
            and existing_job.get("status") != "running"
        ):
            same_gpu = (
                existing_scope.get("gpu_resource_id") is not None
                and incoming_scope.get("gpu_resource_id") is not None
                and existing_scope.get("gpu_resource_id")
                == incoming_scope.get("gpu_resource_id")
            )
            same_port = (
                existing_scope.get("host_port") is not None
                and incoming_scope.get("host_port") is not None
                and existing_scope.get("host_port") == incoming_scope.get("host_port")
            )
            return same_gpu or same_port
        return True

    if existing_scope.get("installation_id") is not None and existing_scope.get(
        "installation_id"
    ) == incoming_scope.get("installation_id"):
        return True
    if (
        existing_scope.get("gpu_resource_id") is not None
        and incoming_scope.get("gpu_resource_id") is not None
        and existing_scope.get("gpu_resource_id")
        == incoming_scope.get("gpu_resource_id")
    ):
        return True
    if (
        existing_scope.get("host_port") is not None
        and incoming_scope.get("host_port") is not None
        and existing_scope.get("host_port") == incoming_scope.get("host_port")
    ):
        return True
    return False


def _is_next_attempt_ready(job: Mapping[str, Any], now: float | None = None) -> bool:
    raw = job.get("next_attempt_at")
    if not isinstance(raw, str) or not raw.strip():
        return True
    try:
        target = datetime.fromisoformat(raw).timestamp()
    except ValueError:
        return True
    ref = time.time() if now is None else now
    return ref >= target


def _record_result(
    job: dict[str, Any], result: dict[str, Any] | None, uncertain: bool
) -> None:
    if result is not None:
        job["result"] = result
    if (
        uncertain
        or (result and result.get("requires_inspection") is True)
        or (job["status"] in TERMINAL_STATUSES and _cutover_pending(job))
    ):
        job["requires_inspection"] = True


class PluginDeployJobStore:
    """0700 no-symlink flock-serialized private queue supporting local and remote HTTP runners."""

    def __init__(self, directory: str | Path) -> None:
        self.directory = Path(directory).absolute()

    @property
    def nodes_directory(self) -> Path:
        return self.directory / "nodes"

    def _ensure_private_dir(self, target: Path) -> None:
        if target.resolve() != target:
            raise ValueError("Private plugin deploy queue must not use symlinks")
        target.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd = os.open(target, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            if os.geteuid() not in {0, info.st_uid}:
                raise PermissionError("Private queue owner mismatch")
            os.fchmod(fd, 0o700)
        finally:
            os.close(fd)

    def prepare(self) -> None:
        self._ensure_private_dir(self.directory)
        self._ensure_private_dir(self.nodes_directory)

    @contextmanager
    def lock(self, name: str = "queue.lock", blocking: bool = True):
        self.prepare()
        fd = os.open(
            self.directory / name,
            os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
            0o600,
        )
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise PermissionError("Queue lock must be a regular file")
            if os.geteuid() == 0:
                info = self.directory.stat()
                os.fchown(fd, info.st_uid, info.st_gid)
            fcntl.flock(fd, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
            yield
        finally:
            os.close(fd)

    def _read_path(self, target: Path) -> dict[str, Any]:
        fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_mode & 0o077
                or info.st_uid != self.directory.stat().st_uid
            ):
                raise PermissionError("Unsafe private queue file")
            raw = stream.read(1048577)
            if len(raw) > 1048576:
                raise ValueError("Queue document exceeds limit")
            data = json.loads(raw)
            if not isinstance(data, dict):
                raise ValueError("Queue document must be a JSON object")
            return data

    def _write_path(self, target: Path, value: Mapping[str, Any]) -> None:
        self.prepare()
        parent = target.parent
        fd, path = tempfile.mkstemp(prefix=".write-", dir=parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                if os.geteuid() == 0:
                    info = self.directory.stat()
                    os.fchown(stream.fileno(), info.st_uid, info.st_gid)
                json.dump(value, stream, ensure_ascii=False)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(path, target)
            directory_fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        finally:
            Path(path).unlink(missing_ok=True)

    def read(self, name: str) -> dict[str, Any]:
        return self._read_path(self.directory / name)

    def write(self, name: str, value: Mapping[str, Any]) -> None:
        self._write_path(self.directory / name, value)

    def _save_progress(self, job: dict[str, Any]) -> None:
        self.write(f"{job['id']}.json", job)
        if job["status"] not in TERMINAL_STATUSES or job["action"] not in {
            "deploy_inference_uv",
            "deploy_inference_ssh",
            "update_inference_plugin",
        }:
            return

        from app.services.plugin_update_service import (
            PluginUpdateStateStore,
            derive_last_result_from_job,
        )

        states = PluginUpdateStateStore(self.directory)
        receipt = job.get("result") or {}
        package_sha = receipt.get("package_sha256")
        if (
            job["status"] == "succeeded"
            and isinstance(package_sha, str)
            and re.fullmatch("[0-9a-f]{64}", package_sha)
        ):
            installed_id = receipt.get("candidate_installation_id") or receipt.get(
                "installation_id"
            )
            if installed_id:
                states.record_installed_package(installed_id, package_sha)
        if job["action"] != "update_inference_plugin":
            return
        result = derive_last_result_from_job(job, None)
        if result is None:
            return
        states.record_cutover_outcome(
            job["payload"]["installation_id"],
            job_id=job["id"],
            status=result["status"],
            message=result["message"],
            at=result["at"],
            trigger=result["trigger"],
            candidate_installation_id=result["candidate_installation_id"],
            traffic_halted=result["status"] == "rollback_failed_halted"
            or bool((job.get("result") or {}).get("traffic_halted")),
            carry_to_candidate=result["status"] == "succeeded",
            new_installed_content_hash=(
                job["payload"].get("catalog_expected_identity") or {}
            ).get("content_hash"),
        )

    @staticmethod
    def validate_job(job: Mapping[str, Any], job_id: str) -> None:
        if (
            not isinstance(job, Mapping)
            or job.get("id") != job_id
            or job.get("action") not in DEPLOY_ACTIONS
            or job.get("status") not in TERMINAL_STATUSES | {"queued", "running"}
            or job.get("phase") not in DEPLOY_PHASES
        ):
            raise ValueError("Invalid plugin deploy job document")
        for key in ("created_at", "updated_at"):
            datetime.fromisoformat(str(job[key]))
        if (
            not isinstance(job.get("deployment"), str)
            or not isinstance(job.get("runner_id"), str)
            or not isinstance(job.get("submitted"), bool)
            or not isinstance(job.get("events"), list)
            or not isinstance(job.get("payload"), dict)
            or (job.get("error") is not None and not isinstance(job["error"], str))
            or not isinstance(job.get("requires_inspection", False), bool)
            or (
                job.get("requested_by_id") is not None
                and not isinstance(job["requested_by_id"], str)
            )
            or (
                job.get("requested_by_role") is not None
                and not isinstance(job["requested_by_role"], str)
            )
            or (
                job.get("endpoint_host") is not None
                and not isinstance(job["endpoint_host"], str)
            )
            or (
                job.get("request_summary") is not None
                and not isinstance(job["request_summary"], dict)
            )
        ):
            raise ValueError("Invalid plugin deploy job metadata")
        for event in job["events"]:
            if (
                not isinstance(event, Mapping)
                or not isinstance(event.get("message"), str)
                or not isinstance(event.get("at"), str)
                or event.get("kind") not in {"info", "success", "error"}
                or (
                    event.get("phase") is not None
                    and event.get("phase") not in DEPLOY_PHASES
                )
            ):
                raise ValueError("Invalid plugin deploy job event")
        logs = job.get("logs")
        if logs is not None:
            if not isinstance(logs, list):
                raise ValueError("Invalid plugin deploy job logs")
            for entry in logs:
                if (
                    not isinstance(entry, Mapping)
                    or not isinstance(entry.get("seq"), int)
                    or not isinstance(entry.get("at"), str)
                    or entry.get("phase") not in DEPLOY_PHASES
                    or entry.get("stream") not in LOG_STREAMS
                    or not isinstance(entry.get("line"), str)
                ):
                    raise ValueError("Invalid plugin deploy job log entry")

    def jobs(self) -> list[dict[str, Any]]:
        if not self.directory.exists():
            return []
        jobs: list[dict[str, Any]] = []
        for path in self.directory.glob("*.json"):
            if path.stem == "heartbeat":
                continue
            try:
                job_id = str(uuid.UUID(path.stem))
                job = self.read(f"{job_id}.json")
                self.validate_job(job, job_id)
                job.setdefault("logs", [])
                job.setdefault("endpoint_host", None)
                if job.get("request_summary") is None and isinstance(
                    job.get("payload"), Mapping
                ):
                    job["request_summary"] = build_request_summary(
                        job["action"], job["payload"]
                    )
                jobs.append(job)
            except (KeyError, TypeError) as exc:
                raise ValueError("Invalid plugin deploy queue document") from exc
        return sorted(jobs, key=lambda j: j["created_at"], reverse=True)

    def _all_heartbeats_map(self) -> dict[str, dict[str, Any]]:
        by_name: dict[str, dict[str, Any]] = {}
        if self.nodes_directory.is_dir():
            for path in sorted(self.nodes_directory.glob("*.json")):
                if not _DEPLOYMENT_NAME_RE.fullmatch(path.stem):
                    continue
                try:
                    raw = self._read_path(path)
                except (OSError, ValueError, PermissionError):
                    continue
                validated = _validate_heartbeat_payload(raw)
                if validated is None or validated["deployment"] != path.stem:
                    continue
                by_name[validated["deployment"]] = validated

        legacy_path = self.directory / "heartbeat.json"
        if legacy_path.exists():
            try:
                raw_legacy = self._read_path(legacy_path)
            except (OSError, ValueError, PermissionError):
                raw_legacy = None
            if raw_legacy is not None:
                validated = _validate_heartbeat_payload(raw_legacy)
                if validated is not None:
                    existing = by_name.get(validated["deployment"])
                    if (
                        existing is None
                        or validated["timestamp"] > existing["timestamp"]
                    ):
                        by_name[validated["deployment"]] = validated
        return by_name

    def online_nodes(self) -> list[dict[str, Any]]:
        now = time.time()
        fresh = [
            hb
            for hb in self._all_heartbeats_map().values()
            if _is_heartbeat_fresh(hb, now)
        ]
        return sorted(fresh, key=lambda item: item["deployment"])

    def heartbeat(self, deployment: str | None = None) -> dict[str, Any] | None:
        online = self.online_nodes()
        if not online:
            return None
        if deployment is not None:
            for item in online:
                if item["deployment"] == deployment:
                    return item
            return None
        return online[0]

    def node_for_installation(self, installation_id: str) -> dict[str, Any] | None:
        normalized = str(installation_id)
        for node in self.online_nodes():
            if normalized in node["owned_installations"]:
                return node
        return None

    def ssh_target_for_installation(
        self, installation_id: str
    ) -> dict[str, Any] | None:
        normalized = str(installation_id)
        for node in self.online_nodes():
            for item in node.get("ssh_targets") or []:
                if item.get("installation_id") == normalized:
                    return {**item, "deployment": node["deployment"]}
        return None

    def record_node_heartbeat(
        self,
        heartbeat: Mapping[str, Any],
        *,
        recover: bool = False,
        acknowledge_jobs: Sequence[str] = (),
    ) -> dict[str, Any]:
        stamped = dict(heartbeat)
        stamped["timestamp"] = time.time()
        validated = _validate_heartbeat_payload(stamped)
        if validated is None:
            raise DeployerValidationError("无效的部署节点心跳上报负载")
        ack_set = {str(uuid.UUID(x)) for x in acknowledge_jobs}
        deployment = validated["deployment"]
        with self.lock():
            self._write_path(self.nodes_directory / f"{deployment}.json", validated)
            if recover or ack_set:
                for job in self.jobs():
                    if job["deployment"] != deployment:
                        continue
                    if recover and job["status"] not in TERMINAL_STATUSES:
                        running = job["status"] == "running"
                        payload = job["payload"]
                        if job["action"] == "recover_inference_container":
                            live_boot_id = validated.get("host_boot_id")
                            if (
                                isinstance(live_boot_id, str)
                                and live_boot_id
                                and isinstance(payload, dict)
                            ):
                                if (
                                    payload.get("termination_kind")
                                    == "legacy_host_reboot_takeover"
                                    and payload.get("current_host_boot_id")
                                    and payload.get("current_host_boot_id")
                                    != live_boot_id
                                ):
                                    job["blocker_code"] = "host_boot_id_changed"
                                    job["requires_inspection"] = False
                                    self._record_event_unlocked(
                                        job,
                                        "recovering",
                                        "宿主机在存量接管审批后再次重启，已自动取消旧接管任务，请重新预检审批。",
                                        status="failed",
                                        kind="error",
                                        uncertain=False,
                                    )
                                    continue
                                payload["current_host_boot_id"] = live_boot_id
                            job["runner_id"] = validated["runner_id"]
                            job["next_attempt_at"] = None
                            job["recovery_stage"] = "resuming_after_crash"
                            job["requires_inspection"] = False
                            self._record_event_unlocked(
                                job,
                                "recovering",
                                "部署节点重启后自动续办异常恢复任务（幂等对账已有候选）。",
                                status="queued",
                                kind="info",
                                uncertain=False,
                            )
                            continue
                        uncertain = (
                            running
                            and job["action"] != "prepare_inference_weights"
                            and not (
                                job["action"] == "manage_inference_ssh"
                                and (
                                    payload.get("operation")
                                    in {"logs", "reauth_preflight", "prepare_weights"}
                                    or payload.get("pending_start_job_id")
                                )
                            )
                        )
                        self._record_event_unlocked(
                            job,
                            job["phase"],
                            "部署节点进程曾中断；未自动重试，请刷新实例状态后再操作。"
                            if running
                            else "未执行的部署任务已安全取消，可重新提交。",
                            status="interrupted",
                            kind="error",
                            uncertain=uncertain,
                        )
                    if (
                        job["id"] in ack_set
                        and job.get("requires_inspection")
                        and not _cutover_pending(job)
                        and not _pending_ssh_launch(job["id"], validated)
                    ):
                        job["requires_inspection"] = False
                        job["updated_at"] = utc_now_iso()
                        self._save_progress(job)
        return validated

    def claim_next_job(
        self, *, deployment: str, runner_id: str, now: float | None = None
    ) -> dict[str, Any] | None:
        if not _DEPLOYMENT_NAME_RE.fullmatch(deployment):
            raise DeployerValidationError("无效的部署节点标识")
        with self.lock():
            hb = self.heartbeat(deployment)
            if hb is None or hb["runner_id"] != runner_id:
                raise DeployerTargetChanged()
            ref_now = time.time() if now is None else now
            node_jobs = [j for j in self.jobs() if j["deployment"] == deployment]
            running_jobs = [j for j in node_jobs if j["status"] == "running"]
            if any(_job_lock_scope(j).get("node_wide") for j in running_jobs):
                return None
            locked = [j for j in node_jobs if j.get("requires_inspection")]
            node_wide_locked = [
                j for j in locked if _job_lock_scope(j).get("node_wide")
            ]

            def _can_claim(candidate: Mapping[str, Any]) -> bool:
                if candidate["status"] != "queued" or not candidate.get("submitted"):
                    return False
                if candidate["runner_id"] != runner_id:
                    return False
                if not _is_next_attempt_ready(candidate, ref_now):
                    return False
                if node_wide_locked:
                    return (
                        len(locked) == 1
                        and candidate["action"] == "manage_inference_ssh"
                        and _matches_pending_start(candidate["payload"], locked[0])
                    )
                if candidate["payload"].get("pending_start_job_id"):
                    return (
                        len(locked) == 1
                        and candidate["action"] == "manage_inference_ssh"
                        and _matches_pending_start(candidate["payload"], locked[0])
                    )
                for active_job in running_jobs:
                    if _lock_scopes_conflict(
                        active_job,
                        candidate["action"],
                        candidate["payload"],
                        for_claim=True,
                    ):
                        return False
                for locked_job in locked:
                    if _lock_scopes_conflict(
                        locked_job,
                        candidate["action"],
                        candidate["payload"],
                        for_claim=True,
                    ):
                        return False
                return True

            queued = [j for j in node_jobs if _can_claim(j)]
            if not queued:
                return None
            queued.sort(key=lambda j: j["created_at"])
            chosen = queued[0]
            if chosen["action"] == "recover_inference_container":
                chosen["next_attempt_at"] = None
                chosen["waiting_for"] = []
            transient_secrets: dict[str, str] | None = None
            if chosen.get(
                "action"
            ) == "deploy_notification_channel_container" and isinstance(
                chosen.get("payload"), dict
            ):
                enc_blob = chosen["payload"].pop("encrypted_secrets", None)
                if isinstance(enc_blob, str) and enc_blob:
                    from app.modules.notifications.channel_crypto import (
                        decrypt_channel_token,
                    )
                    from app.services.notification_channel_delivery import (
                        channel_encryption_key,
                    )

                    raw_json = decrypt_channel_token(enc_blob, channel_encryption_key())
                    parsed = json.loads(raw_json)
                    if isinstance(parsed, dict):
                        transient_secrets = {str(k): str(v) for k, v in parsed.items()}
                chosen["payload"]["secret_values"] = {}

            updated = self._record_event_unlocked(
                chosen,
                "validating",
                f"部署节点 {deployment} 已领取任务并开始参数校验",
                status="running",
                kind="info",
            )
            claimed_out = copy.deepcopy(updated)
            if transient_secrets is not None and isinstance(
                claimed_out.get("payload"), dict
            ):
                claimed_out["payload"]["secret_values"] = transient_secrets
            return claimed_out

    def _append_logs_to_job(
        self,
        job: dict[str, Any],
        lines: Sequence[Mapping[str, Any]],
        default_phase: DeployPhase,
    ) -> None:
        if not lines:
            return
        existing: list[dict[str, Any]] = list(job.get("logs") or [])
        next_seq = (existing[-1]["seq"] + 1) if existing else 1
        for raw in lines:
            text = str(raw.get("line") or "").rstrip("\r\n")
            if not text:
                continue
            if len(text) > MAX_LOG_LINE_CHARS:
                text = text[: MAX_LOG_LINE_CHARS - 3] + "..."
            stream = raw.get("stream", "stdout")
            if stream not in LOG_STREAMS:
                stream = "stdout"
            phase = raw.get("phase") or default_phase
            if phase not in DEPLOY_PHASES:
                phase = default_phase
            at = raw.get("at")
            if not isinstance(at, str) or not at:
                at = utc_now_iso()
            existing.append(
                {
                    "seq": next_seq,
                    "at": at,
                    "phase": phase,
                    "stream": stream,
                    "line": text,
                }
            )
            next_seq += 1
        job["logs"] = existing[-MAX_JOB_LOG_LINES:]

    def _record_event_unlocked(
        self,
        job: dict[str, Any],
        phase: DeployPhase,
        message: str,
        *,
        status: Literal[
            "queued", "running", "succeeded", "failed", "interrupted"
        ] = "running",
        kind: Literal["info", "success", "error"] = "info",
        uncertain: bool = False,
        result: dict[str, Any] | None = None,
        log_lines: Sequence[Mapping[str, Any]] = (),
    ) -> dict[str, Any]:
        now_iso = utc_now_iso()
        job.update(phase=phase, status=status, updated_at=now_iso)
        job["events"] = [
            *job["events"][-(MAX_JOB_EVENTS - 1) :],
            {"at": now_iso, "phase": phase, "message": message, "kind": kind},
        ]
        stream: LogStream = "stderr" if kind == "error" else "system"
        combined_logs: list[Mapping[str, Any]] = [
            *log_lines,
            {"at": now_iso, "phase": phase, "stream": stream, "line": message},
        ]
        self._append_logs_to_job(job, combined_logs, phase)
        if status in {"failed", "interrupted"}:
            job["error"] = message
        _record_result(job, result, uncertain)
        self._save_progress(job)
        return job

    def append_progress(
        self,
        *,
        job_id: str,
        deployment: str,
        runner_id: str,
        phase: DeployPhase | None = None,
        message: str | None = None,
        kind: Literal["info", "success", "error"] = "info",
        status: Literal["queued", "running", "succeeded", "failed", "interrupted"]
        | None = None,
        result: dict[str, Any] | None = None,
        error: str | None = None,
        uncertain: bool = False,
        log_lines: Sequence[Mapping[str, Any]] = (),
        requeue: bool = False,
        consume_attempt: bool = False,
        delay_seconds: int | None = None,
        waiting_for: Sequence[str] | None = None,
        blocker_code: str | None = None,
        recovery_stage: str | None = None,
        now: float | None = None,
    ) -> dict[str, Any]:
        normalized = str(uuid.UUID(job_id))
        with self.lock():
            job = self.read(f"{normalized}.json")
            self.validate_job(job, normalized)
            if job["deployment"] != deployment or job["runner_id"] != runner_id:
                raise DeployerTargetChanged()
            if job["status"] in TERMINAL_STATUSES:
                return job

            next_phase: DeployPhase = phase or job["phase"]
            next_status = status or job["status"]
            ref_now = time.time() if now is None else now
            if recovery_stage is not None:
                job["recovery_stage"] = recovery_stage
            if waiting_for is not None:
                job["waiting_for"] = [
                    str(x).strip() for x in waiting_for if str(x).strip()
                ]
            if blocker_code is not None:
                job["blocker_code"] = blocker_code

            if requeue and job["action"] == "recover_inference_container":
                if consume_attempt:
                    prev_ts = [
                        float(t)
                        for t in (job.get("attempt_timestamps") or [])
                        if isinstance(t, (int, float))
                        and (ref_now - float(t)) <= RECOVERY_WINDOW_SECONDS
                    ]
                    prev_ts.append(ref_now)
                    job["attempt_timestamps"] = prev_ts
                    job["attempt_count"] = len(prev_ts)
                    job["max_attempts"] = RECOVERY_MAX_ATTEMPTS_IN_WINDOW
                    if len(prev_ts) >= RECOVERY_MAX_ATTEMPTS_IN_WINDOW:
                        next_status = "failed"
                        uncertain = True
                        job["next_attempt_at"] = None
                        job["waiting_for"] = []
                        job["blocker_code"] = blocker_code or "max_attempts_exceeded"
                        job["recovery_stage"] = "requires_inspection"
                        if not message:
                            message = (
                                f"15 分钟内自动恢复已达最大重试次数（{RECOVERY_MAX_ATTEMPTS_IN_WINDOW} 次），"
                                "已转入人工核查（不影响同节点其他 GPU 实例）。"
                            )
                        kind = "error"
                    else:
                        backoff_s = (
                            max(
                                1, min(int(delay_seconds), RECOVERY_BACKOFF_MAX_SECONDS)
                            )
                            if delay_seconds is not None
                            else compute_recovery_backoff_seconds(len(prev_ts))
                        )
                        next_status = "queued"
                        uncertain = False
                        job["next_attempt_at"] = datetime.fromtimestamp(
                            ref_now + backoff_s, tz=UTC
                        ).isoformat()
                        job["waiting_for"] = []
                        job["recovery_stage"] = recovery_stage or "backing_off"
                else:
                    wait_s = (
                        max(1, min(int(delay_seconds), RECOVERY_BACKOFF_MAX_SECONDS))
                        if delay_seconds is not None
                        else RECOVERY_BACKOFF_INITIAL_SECONDS
                    )
                    next_status = "queued"
                    uncertain = False
                    job["next_attempt_at"] = datetime.fromtimestamp(
                        ref_now + wait_s, tz=UTC
                    ).isoformat()
                    job["recovery_stage"] = recovery_stage or "waiting_dependencies"
            elif next_status == "queued":
                next_status = "running"

            if next_status == "succeeded":
                job["next_attempt_at"] = None
                job["waiting_for"] = []
                if job["action"] == "recover_inference_container":
                    job["recovery_stage"] = recovery_stage or "complete"

            if message:
                return self._record_event_unlocked(
                    job,
                    next_phase,
                    message,
                    status=next_status,
                    kind=kind,
                    uncertain=uncertain,
                    result=result,
                    log_lines=log_lines,
                )

            now_iso = utc_now_iso()
            job.update(phase=next_phase, status=next_status, updated_at=now_iso)
            self._append_logs_to_job(job, log_lines, next_phase)
            if error is not None:
                job["error"] = error
            _record_result(job, result, uncertain)
            self._save_progress(job)
            return job

    def status(self) -> dict[str, Any]:
        now = time.time()
        all_heartbeats = self._all_heartbeats_map()
        try:
            jobs = self.jobs()
        except (OSError, ValueError, KeyError, TypeError):
            return {
                "available": False,
                "reason": "插件部署队列损坏或权限异常，请部署管理员检查私有目录。",
                "deployment": None,
                "runner_id": None,
                "endpoint_host": None,
                "allowed_image_hosts": [],
                "docker_network": None,
                "allowed_ports": [],
                "available_gpus": [],
                "owned_installations": [],
                "ssh_targets": [],
                "requires_inspection": True,
                "nodes": [],
                "jobs": [],
            }

        node_views: list[dict[str, Any]] = []
        for deployment in sorted(all_heartbeats.keys()):
            hb = all_heartbeats[deployment]
            online = _is_heartbeat_fresh(hb, now)
            node_jobs = [j for j in jobs if j["deployment"] == deployment]
            uncertain = next(
                (
                    j
                    for j in node_jobs
                    if j.get("requires_inspection")
                    and j["action"] != "recover_inference_container"
                ),
                None,
            )
            any_node_uncertain = next(
                (j for j in node_jobs if j.get("requires_inspection")), None
            )
            active = next(
                (
                    j
                    for j in node_jobs
                    if j["status"] not in TERMINAL_STATUSES
                    and (
                        j["action"] != "recover_inference_container"
                        or j["status"] == "running"
                    )
                ),
                None,
            )
            if not online and any_node_uncertain is None and active is None:
                continue
            node_modes = list(hb.get("execution_modes") or [])
            node_reason: str | None = None
            if not online:
                node_reason = f"部署节点 {deployment} 离线或心跳已过期。"
            elif not node_modes:
                node_reason = f"部署节点 {deployment} 未检测到可用运行环境（Docker 与 uv 均不可用）。"
            elif uncertain is not None:
                node_reason = (
                    "存在待核查的中断部署任务，请在核实宿主机实例状态后执行恢复确认。"
                )
            elif active is not None:
                node_reason = "该节点已有插件部署或启停任务正在执行。"

            allowed_ports = [int(p) for p in hb["allowed_ports"]]
            occupied_ports = sorted(
                {int(p) for p in hb.get("occupied_ports") or []} & set(allowed_ports)
            )
            free_ports = [p for p in allowed_ports if p not in set(occupied_ports)]

            node_views.append(
                {
                    "deployment": hb["deployment"],
                    "node_id": hb.get("node_id"),
                    "runner_id": hb["runner_id"],
                    "runner_session_id": hb.get("runner_session_id"),
                    "host_boot_id": hb.get("host_boot_id"),
                    "kernel_boot_time": hb.get("kernel_boot_time"),
                    "observed_containers": list(hb.get("observed_containers") or []),
                    "endpoint_host": hb.get("endpoint_host"),
                    "hostname": hb.get("hostname"),
                    "transport": hb.get("transport", "local"),
                    "online": online,
                    "available": online and uncertain is None and len(node_modes) > 0,
                    "reason": node_reason,
                    "allowed_image_hosts": list(hb["allowed_image_hosts"]),
                    "docker_network": hb["docker_network"],
                    "allowed_ports": allowed_ports,
                    "occupied_ports": occupied_ports,
                    "free_ports": free_ports,
                    "available_gpus": list(hb["available_gpus"]),
                    "owned_installations": list(hb["owned_installations"]),
                    "ssh_targets": list(hb.get("ssh_targets") or []),
                    "docker_insecure_registries": list(
                        hb.get("docker_insecure_registries") or []
                    ),
                    "docker_available": bool(hb.get("docker_available", False)),
                    "uv_available": bool(hb.get("uv_available", False)),
                    "supports_data_channels": hb["supports_data_channels"],
                    "execution_modes": node_modes,
                    "build_enabled": bool(hb.get("build_enabled", False)),
                    "allowed_build_roots": list(hb.get("allowed_build_roots") or []),
                    "allowed_git_hosts": list(hb.get("allowed_git_hosts") or []),
                    "build_push_registries": list(
                        hb.get("build_push_registries") or []
                    ),
                    "catalog_images": list(hb.get("catalog_images") or []),
                    "requires_inspection": uncertain is not None,
                    "active_job_id": active["id"] if active else None,
                    "last_seen_at": datetime.fromtimestamp(
                        hb["timestamp"], tz=UTC
                    ).isoformat(),
                }
            )

        online_views = [n for n in node_views if n["online"]]
        available_views = [n for n in node_views if n["available"]]
        primary = (
            available_views[0]
            if available_views
            else (online_views[0] if online_views else None)
        )
        any_uncertain = any(j.get("requires_inspection") for j in jobs)
        any_active = any(j["status"] not in TERMINAL_STATUSES for j in jobs)

        if not online_views:
            reason = "宿主机插件部署器未运行或心跳已过期；请部署管理员在宿主机启动 scripts/ops/plugin-deployer-runner.py。"
        elif not available_views and any_uncertain:
            reason = "存在待核查的中断部署任务，请在核实宿主机容器状态后执行恢复确认。"
        elif primary is not None and primary["reason"] is not None:
            reason = primary["reason"]
        elif any_active and len(online_views) == 1:
            reason = "已有插件部署或启停任务正在执行。"
        else:
            reason = None

        all_owned = sorted(
            {inst for node in online_views for inst in node["owned_installations"]}
        )
        all_ssh_targets: list[dict[str, Any]] = []
        seen_ssh_ids: set[str] = set()
        for node in online_views:
            for item in node.get("ssh_targets") or []:
                inst_key = str(item.get("installation_id") or "")
                if inst_key and inst_key not in seen_ssh_ids:
                    seen_ssh_ids.add(inst_key)
                    all_ssh_targets.append({**item, "deployment": node["deployment"]})

        sanitized_jobs: list[dict[str, Any]] = []
        for index, raw_job in enumerate(jobs):
            if index >= 30 and not raw_job.get("requires_inspection"):
                continue
            public_job = dict(raw_job)
            raw_payload = public_job.get("payload")
            if isinstance(raw_payload, Mapping):
                public_job["payload"] = {
                    k: v
                    for k, v in raw_payload.items()
                    if k
                    not in {
                        "encrypted_secrets",
                        "secret_values",
                        "ephemeral_credential_id",
                        "ssh_password",
                        "ssh_private_key",
                        "ssh_passphrase",
                    }
                }
            sanitized_jobs.append(public_job)

        return {
            "available": len(available_views) > 0,
            "reason": reason,
            "deployment": primary["deployment"] if primary else None,
            "runner_id": primary["runner_id"] if primary else None,
            "endpoint_host": primary["endpoint_host"] if primary else None,
            "allowed_image_hosts": list(primary["allowed_image_hosts"])
            if primary
            else [],
            "docker_network": primary["docker_network"] if primary else None,
            "allowed_ports": list(primary["allowed_ports"]) if primary else [],
            "available_gpus": list(primary["available_gpus"]) if primary else [],
            "owned_installations": all_owned,
            "ssh_targets": all_ssh_targets,
            "docker_available": bool(primary["docker_available"]) if primary else False,
            "uv_available": bool(primary["uv_available"]) if primary else False,
            "execution_modes": list(primary["execution_modes"]) if primary else [],
            "allowed_build_roots": list(primary["allowed_build_roots"])
            if primary
            else [],
            "requires_inspection": any_uncertain,
            "nodes": node_views,
            "jobs": sanitized_jobs,
        }

    def _validate_against_heartbeat(
        self, action: DeployAction, payload: Mapping[str, Any], hb: Mapping[str, Any]
    ) -> None:
        if action == "deploy_inference_container":
            if not bool(hb.get("docker_available", True)) or "container" not in (
                hb.get("execution_modes") or []
            ):
                raise DeployerValidationError(
                    f"部署节点 {hb['deployment']} 未检测到可用 Docker 环境，请改用独立 uv 环境模式部署"
                )
            image = str(payload.get("image") or "")
            try:
                validate_digest_pinned_image(image, hb["allowed_image_hosts"])
            except ValueError as exc:
                raise DeployerValidationError(str(exc)) from None
            host_port = payload.get("host_port")
            allowed_ports = {int(p) for p in hb.get("allowed_ports") or []}
            if not isinstance(host_port, int) or host_port not in allowed_ports:
                raise DeployerValidationError(
                    f"宿主端口 {host_port} 不在部署节点 {hb['deployment']} 允许的端口白名单内"
                )
            gpu_id = payload.get("gpu_resource_id")
            gpu_uuid = payload.get("physical_gpu_uuid")
            if gpu_id or gpu_uuid:
                if not gpu_id or not gpu_uuid:
                    raise DeployerValidationError(
                        "GPU 部署必须同时提供 gpu_resource_id 与 physical_gpu_uuid"
                    )
                if not _GPU_UUID_RE.fullmatch(str(gpu_uuid)):
                    raise DeployerValidationError("无效的物理 GPU UUID 格式")
                slots = hb.get("available_gpus") or []
                matched = any(
                    isinstance(slot, Mapping)
                    and slot.get("gpu_resource_id") == gpu_id
                    and slot.get("physical_gpu_uuid") == gpu_uuid
                    for slot in slots
                )
                if not matched:
                    raise DeployerValidationError(
                        f"所选 GPU 槽位不在部署节点 {hb['deployment']} 上报的可用 GPU 列表中"
                    )
        elif action == "deploy_inference_uv":
            if not bool(hb.get("uv_available", False)) or "uv_venv" not in (
                hb.get("execution_modes") or []
            ):
                raise DeployerValidationError(
                    f"部署节点 {hb['deployment']} 未安装 uv 或未启用独立 uv 环境模式"
                )
            if str(payload.get("source_tier") or "third_party") != "official":
                raise DeployerValidationError(
                    "独立 uv 环境仅允许部署受信任的官方插件包"
                )
            raw_pkg = str(payload.get("package_path") or "").strip()
            raw_pkg_url = str(payload.get("package_url") or "").strip()
            raw_pkg_sha = str(payload.get("package_sha256") or "").strip().lower()
            if raw_pkg and (raw_pkg_url or raw_pkg_sha):
                raise DeployerValidationError("受控目录与下载包不能同时使用")
            if raw_pkg_url:
                parsed_pkg_url = urlparse(raw_pkg_url)
                if (
                    parsed_pkg_url.scheme not in {"http", "https"}
                    or not (parsed_pkg_url.hostname or "").strip()
                ):
                    raise DeployerValidationError(
                        "官方 uv 插件包 package_url 必须为合法的 http:// 或 https:// URL"
                    )
                if not re.fullmatch(r"[0-9a-f]{64}", raw_pkg_sha):
                    raise DeployerValidationError(
                        "通过 package_url 安装官方 uv 插件包必须提供 64 位小写十六进制 package_sha256"
                    )
            elif raw_pkg:
                allowed_roots = list(hb.get("allowed_build_roots") or [])
                _validate_build_source_path(raw_pkg, allowed_roots)
            else:
                raise DeployerValidationError(
                    "独立 uv 环境部署必须提供官方 package_url+package_sha256 或受控本地 package_path"
                )
            host_port = payload.get("host_port")
            allowed_ports = {int(p) for p in hb.get("allowed_ports") or []}
            if not isinstance(host_port, int) or host_port not in allowed_ports:
                raise DeployerValidationError(
                    f"宿主端口 {host_port} 不在部署节点 {hb['deployment']} 允许的端口白名单内"
                )
            gpu_id = payload.get("gpu_resource_id")
            gpu_uuid = payload.get("physical_gpu_uuid")
            if gpu_id or gpu_uuid:
                if not gpu_id or not gpu_uuid:
                    raise DeployerValidationError(
                        "GPU 部署必须同时提供 gpu_resource_id 与 physical_gpu_uuid"
                    )
                if not _GPU_UUID_RE.fullmatch(str(gpu_uuid)):
                    raise DeployerValidationError("无效的物理 GPU UUID 格式")
                slots = hb.get("available_gpus") or []
                matched = any(
                    isinstance(slot, Mapping)
                    and slot.get("gpu_resource_id") == gpu_id
                    and slot.get("physical_gpu_uuid") == gpu_uuid
                    for slot in slots
                )
                if not matched:
                    raise DeployerValidationError(
                        f"所选 GPU 槽位不在部署节点 {hb['deployment']} 上报的可用 GPU 列表中"
                    )
        elif action in {"deploy_inference_ssh", "manage_inference_ssh"}:
            if any(
                payload.get(k) not in (None, "") for k in _FORBIDDEN_PERSISTED_SSH_KEYS
            ):
                raise DeployerValidationError(
                    "临时 SSH 密码或私钥禁止写入持久化任务队列"
                )
            cred_id = str(payload.get("ephemeral_credential_id") or "").strip()
            if not cred_id:
                raise DeployerValidationError("缺少一次性 SSH 凭据引用")
            ssh_host = str(payload.get("ssh_host") or "").strip()
            if not _SSH_HOST_RE.fullmatch(ssh_host):
                raise DeployerValidationError("无效的远程 SSH 主机地址")
            ssh_port = payload.get("ssh_port")
            if (
                isinstance(ssh_port, bool)
                or not isinstance(ssh_port, int)
                or not (1 <= ssh_port <= 65535)
            ):
                raise DeployerValidationError("远程 SSH 端口必须为 1..65535 之间的整数")
            ssh_user = str(payload.get("ssh_username") or "").strip()
            if not _SSH_USER_RE.fullmatch(ssh_user):
                raise DeployerValidationError("无效的远程 SSH 登录账号")
            fingerprint = str(
                payload.get("expected_host_key_fingerprint") or ""
            ).strip()
            if not _SSH_FINGERPRINT_RE.fullmatch(fingerprint):
                raise DeployerValidationError(
                    "必须先核对并固定远程主机的 SHA256 SSH 主机指纹"
                )
            if payload.get("auth_method") not in {"password", "private_key"}:
                raise DeployerValidationError("不支持的 SSH 认证方式")
            runtime_mode = str(payload.get("runtime_mode") or "container")
            if runtime_mode not in {"container", "uv_venv"}:
                raise DeployerValidationError("不支持的远程运行方式")
            if action == "deploy_inference_ssh":
                host_port = payload.get("host_port")
                if (
                    isinstance(host_port, bool)
                    or not isinstance(host_port, int)
                    or not (1 <= host_port <= 65535)
                ):
                    raise DeployerValidationError(
                        "远程推理服务端口必须为 1..65535 之间的整数"
                    )
                if runtime_mode == "container":
                    image = str(payload.get("image") or "")
                    try:
                        validate_digest_pinned_image(image, hb["allowed_image_hosts"])
                    except ValueError as exc:
                        raise DeployerValidationError(str(exc)) from None
                else:
                    if str(payload.get("source_tier") or "third_party") != "official":
                        raise DeployerValidationError(
                            "远程独立 uv 环境仅允许部署受信任的官方插件包"
                        )
                    raw_ssh_pkg_url = str(payload.get("package_url") or "").strip()
                    raw_ssh_pkg_sha = (
                        str(payload.get("package_sha256") or "").strip().lower()
                    )
                    if payload.get("package_path") and (
                        raw_ssh_pkg_url or raw_ssh_pkg_sha
                    ):
                        raise DeployerValidationError("受控目录与下载包不能同时使用")
                    if raw_ssh_pkg_url:
                        parsed_ssh_url = urlparse(raw_ssh_pkg_url)
                        if (
                            parsed_ssh_url.scheme not in {"http", "https"}
                            or not (parsed_ssh_url.hostname or "").strip()
                        ):
                            raise DeployerValidationError(
                                "远程 uv 插件包 package_url 必须为合法的 http:// 或 https:// URL"
                            )
                        if not re.fullmatch(r"[0-9a-f]{64}", raw_ssh_pkg_sha):
                            raise DeployerValidationError(
                                "远程 uv 插件包使用 package_url 时必须提供 64 位小写十六进制 package_sha256"
                            )
                    else:
                        _validate_build_source_path(
                            str(payload.get("package_path") or ""),
                            hb["allowed_build_roots"],
                        )
                gpu_uuid = payload.get("gpu_uuid")
                if gpu_uuid is not None and str(gpu_uuid).strip():
                    if not _GPU_UUID_RE.fullmatch(str(gpu_uuid).strip()):
                        raise DeployerValidationError("无效的远程 GPU UUID 格式")
                raw_cpus = payload.get("cpus")
                if raw_cpus is not None:
                    if (
                        isinstance(raw_cpus, bool)
                        or not isinstance(raw_cpus, (int, float))
                        or not (0 < float(raw_cpus) <= 256)
                    ):
                        raise DeployerValidationError("CPU 核数必须位于 (0, 256] 区间")
                return_probe_url = payload.get("return_probe_url")
                if return_probe_url is not None and str(return_probe_url).strip():
                    parsed_return = urlparse(str(return_probe_url).strip())
                    if (
                        parsed_return.scheme not in {"http", "https"}
                        or not (parsed_return.hostname or "").strip()
                    ):
                        raise DeployerValidationError(
                            "数据回程探测地址必须为合法的 http:// 或 https:// URL"
                        )
            else:
                raw_inst_id = str(payload.get("installation_id") or "").strip()
                if not raw_inst_id:
                    raise DeployerValidationError("缺少远程实例标识")
                try:
                    inst_id = str(uuid.UUID(raw_inst_id))
                except ValueError:
                    raise DeployerValidationError(
                        "远程实例标识必须为平台预留的受管 installation_id UUID，禁止使用伪造标识"
                    ) from None
                target = next(
                    (
                        item
                        for item in hb["ssh_targets"]
                        if item["installation_id"] == inst_id
                    ),
                    None,
                )
                if target is None:
                    raise DeployerValidationError(
                        f"目标远程实例不由部署节点 {hb['deployment']} 纳管，拒绝越权操作"
                    )
                if (
                    target["ssh_host"] != ssh_host
                    or target["ssh_port"] != ssh_port
                    or target["runtime_mode"] != runtime_mode
                    or target["expected_host_key_fingerprint"] != fingerprint
                ):
                    raise DeployerValidationError(
                        "SSH 主机、指纹或运行模式与登记实例不匹配"
                    )
                if payload.get("operation") == "recover":
                    if (
                        not target.get("pending_start_job_id")
                        or payload.get("reconcile_job_id")
                        != target["pending_start_job_id"]
                    ):
                        raise DeployerValidationError(
                            "恢复必须指定该实例当前待核查的启动作业"
                        )
                elif payload.get("reconcile_job_id") is not None:
                    raise DeployerValidationError("仅恢复操作可以指定待核查作业")
                expected_rev = payload.get("expected_revision")
                if expected_rev is not None and (
                    isinstance(expected_rev, bool)
                    or not isinstance(expected_rev, int)
                    or expected_rev < 1
                ):
                    raise DeployerValidationError("expected_revision 必须为正整数")
                if payload.get("operation") not in _ALLOWED_SSH_MANAGE_OPERATIONS:
                    raise DeployerValidationError("不支持的远程实例管理操作")
        elif action == "update_inference_plugin":
            from app.services.plugin_update_service import PluginUpdateStateStore

            if any(
                payload.get(k) not in (None, "") for k in _FORBIDDEN_PERSISTED_SSH_KEYS
            ):
                raise DeployerValidationError(
                    "临时 SSH 密码或私钥禁止写入持久化任务队列"
                )
            inst_id = str(payload.get("installation_id") or "").strip()
            owned = {str(x) for x in hb.get("owned_installations") or []}
            ssh_owned = {
                str(item.get("installation_id"))
                for item in (hb.get("ssh_targets") or [])
                if isinstance(item, Mapping) and item.get("installation_id")
            }
            if not inst_id or inst_id not in (owned | ssh_owned):
                raise DeployerValidationError(
                    f"目标推理实例不由部署节点 {hb['deployment']} 纳管"
                )
            state = PluginUpdateStateStore(self.directory).read(inst_id)
            if state["superseded_by_installation_id"]:
                raise DeployerValidationError("该实例已被替换，请刷新后操作新实例")
            if "checked_at" in payload and (
                state["last_checked_at"] != payload["checked_at"]
                or (
                    payload.get("trigger") == "scheduled"
                    and state["policy"] != "auto_compatible_idle"
                )
            ):
                raise DeployerTargetChanged()
            if inst_id in ssh_owned or bool(payload.get("is_ssh_managed")):
                cred_id = str(payload.get("ephemeral_credential_id") or "").strip()
                if not cred_id:
                    raise DeployerValidationError(
                        "SSH 远端实例升级缺少一次性重新授权凭据"
                    )
            candidate_image = str(payload.get("candidate_image") or "").strip()
            if candidate_image:
                try:
                    validate_digest_pinned_image(
                        candidate_image, hb["allowed_image_hosts"]
                    )
                except ValueError as exc:
                    raise DeployerValidationError(str(exc)) from None
            candidate_pkg = str(payload.get("candidate_package_path") or "").strip()
            if candidate_pkg:
                if (
                    candidate_image
                    or payload.get("candidate_package_url")
                    or payload.get("candidate_package_sha256")
                ):
                    raise DeployerValidationError("受控目录与远程制品不能同时使用")
                _validate_build_source_path(candidate_pkg, hb["allowed_build_roots"])
            strategy = str(payload.get("cutover_strategy") or "blue_green")
            if strategy not in {"blue_green", "drain_and_replace"}:
                raise DeployerValidationError("不支持的升级切换策略")
            cand_port = payload.get("candidate_host_port")
            if cand_port is not None:
                if (
                    isinstance(cand_port, bool)
                    or not isinstance(cand_port, int)
                    or not (1 <= cand_port <= 65535)
                ):
                    raise DeployerValidationError("候选实例宿主端口必须为合法端口整数")
                if not (inst_id in ssh_owned or bool(payload.get("is_ssh_managed"))):
                    allowed_ports = {int(p) for p in hb.get("allowed_ports") or []}
                    if cand_port not in allowed_ports:
                        raise DeployerValidationError(
                            f"候选宿主端口 {cand_port} 不在部署节点 {hb['deployment']} 允许的端口白名单内"
                        )
        elif action in {
            "start_inference_container",
            "stop_inference_container",
            "retire_inference_container",
            "recover_inference_container",
            "logs_inference_container",
            "prepare_inference_weights",
        }:
            inst_id = str(payload.get("installation_id") or "")
            if action == "prepare_inference_weights" and any(
                target["installation_id"] == inst_id for target in hb["ssh_targets"]
            ):
                raise DeployerValidationError("远程实例需要重新授权 SSH 后管理权重")
            owned = {str(x) for x in hb.get("owned_installations") or []}
            if not inst_id or inst_id not in owned:
                raise DeployerValidationError(
                    f"目标推理容器收据不由部署节点 {hb['deployment']} 纳管"
                )
            if (
                action != "logs_inference_container"
                and payload.get("expected_revision") is not None
            ):
                raw_rev = payload.get("expected_revision")
                if (
                    isinstance(raw_rev, bool)
                    or not isinstance(raw_rev, int)
                    or raw_rev < 1
                ):
                    raise DeployerValidationError("expected_revision 须为正整数")
            if action == "logs_inference_container" and payload.get("tail") is not None:
                raw_tail = payload.get("tail")
                if (
                    isinstance(raw_tail, bool)
                    or not isinstance(raw_tail, int)
                    or not (1 <= raw_tail <= 500)
                ):
                    raise DeployerValidationError("日志行数须为 1..500 之间的整数")
        elif action.endswith("_data_channel"):
            if not hb["supports_data_channels"]:
                raise DeployerValidationError("部署节点未启用受限 SSH 通道")
            if any(payload.get(k) for k in _FORBIDDEN_PERSISTED_SSH_KEYS):
                raise DeployerValidationError("临时 SSH 凭据禁止写入任务队列")
            if not payload.get("node_id" if "training" in action else "registry_id"):
                raise DeployerValidationError("数据通道缺少目标")
            if action.startswith("open_"):
                if not payload.get("ephemeral_credential_id"):
                    raise DeployerValidationError("数据通道缺少一次性凭据")
                if action == "open_inference_data_channel" and not any(
                    all(
                        payload.get(key) == target[key]
                        for key in (
                            "installation_id",
                            "ssh_host",
                            "ssh_port",
                            "ssh_username",
                            "expected_host_key_fingerprint",
                        )
                    )
                    and payload.get("execution_mode") == target["runtime_mode"]
                    for target in hb["ssh_targets"]
                ):
                    raise DeployerValidationError("SSH 目标已变化，请重新授权")
        elif action == "onboard_trainer_container":
            raise DeployerValidationError(
                "训练器接入已统一迁移至训练执行器试训接口（/api/v1/admin/trainer-plugins/trials）"
            )
        elif action == "build_plugin_image":
            if not bool(hb.get("build_enabled", False)):
                raise DeployerValidationError(
                    f"部署节点 {hb['deployment']} 未启用前端镜像构建能力，请选择已启用构建的节点或配置 --allowed-build-roots"
                )
            source_mode = str(payload.get("source_mode") or "")
            if source_mode not in {"official_catalog", "local_source", "git_url"}:
                raise DeployerValidationError("不支持的构建源码模式")
            allowed_roots = list(hb.get("allowed_build_roots") or [])
            allowed_git_hosts = {
                str(h).strip().lower() for h in (hb.get("allowed_git_hosts") or [])
            }
            if source_mode == "local_source":
                raw_source = str(payload.get("source_path") or "")
                _validate_build_source_path(raw_source, allowed_roots)
            elif source_mode == "official_catalog":
                catalog_id = str(payload.get("catalog_id") or "").strip().lower()
                if not _CATALOG_ID_RE.fullmatch(catalog_id):
                    raise DeployerValidationError("官方插件目录 ID 格式无效")
                if not allowed_roots and not allowed_git_hosts:
                    raise DeployerValidationError(
                        f"节点 {hb['deployment']} 未配置本地源码根目录或 Git 白名单，无法拉取官方插件源码"
                    )
            else:
                raw_git_url = str(payload.get("git_url") or "").strip()
                parsed_git = urlparse(raw_git_url)
                git_host = (parsed_git.hostname or "").strip().lower()
                if parsed_git.scheme not in {"https", "http"} or not git_host:
                    raise DeployerValidationError(
                        "Git 仓库地址必须为合法的 https:// 或 http:// URL"
                    )
                if git_host not in allowed_git_hosts:
                    raise DeployerValidationError(
                        f"Git 主机 {git_host!r} 不在节点 {hb['deployment']} 允许的 --allowed-git-hosts 白名单内"
                    )
                git_ref = payload.get("git_ref")
                if git_ref is not None and str(git_ref).strip():
                    cleaned_ref = str(git_ref).strip()
                    if (
                        not _GIT_REF_RE.fullmatch(cleaned_ref)
                        or cleaned_ref.startswith("-")
                        or ".." in cleaned_ref
                    ):
                        raise DeployerValidationError("无效的 Git 分支/标签/提交引用")
            if payload.get("subdir"):
                _validate_safe_relative_path(str(payload["subdir"]), "子目录")
            if payload.get("dockerfile"):
                _validate_safe_relative_path(
                    str(payload["dockerfile"]), "Dockerfile 路径"
                )
            image_repo = str(payload.get("image_repo") or "").strip()
            image_tag = str(payload.get("image_tag") or "").strip()
            if not _IMAGE_REPO_RE.fullmatch(image_repo):
                raise DeployerValidationError(
                    "目标镜像仓库路径格式无效（仅支持小写字母、数字、/、._-）"
                )
            if not _IMAGE_TAG_RE.fullmatch(image_tag):
                raise DeployerValidationError("目标镜像标签格式无效")
            device = str(payload.get("device") or "cuda").strip().lower()
            if device not in {"cuda", "cpu"}:
                raise DeployerValidationError("目标构建设备仅支持 cuda 或 cpu")
            push = bool(payload.get("push", True))
            target_registry = str(payload.get("target_registry") or "").strip().lower()
            push_registries = {
                str(r).strip().lower() for r in (hb.get("build_push_registries") or [])
            }
            image_hosts = {
                str(h).strip().lower() for h in (hb.get("allowed_image_hosts") or [])
            }
            if push:
                if not target_registry or target_registry not in push_registries:
                    raise DeployerValidationError(
                        f"目标推送仓库 {target_registry!r} 不在节点 {hb['deployment']} 允许的 --build-push-registries 白名单内"
                    )
            elif target_registry and target_registry not in (
                push_registries | image_hosts
            ):
                raise DeployerValidationError(
                    f"目标镜像仓库 {target_registry!r} 不在节点允许的仓库白名单内"
                )
        elif action == "deploy_notification_channel_container":
            from app.modules.notifications.channel_contract import (
                validate_channel_id,
                validate_config_env_map,
            )

            image = str(payload.get("image") or "")
            try:
                validate_digest_pinned_image(image, hb["allowed_image_hosts"])
            except ValueError as exc:
                raise DeployerValidationError(str(exc)) from None
            host_port = payload.get("host_port")
            allowed_ports = {int(p) for p in hb.get("allowed_ports") or []}
            if not isinstance(host_port, int) or host_port not in allowed_ports:
                raise DeployerValidationError(
                    f"宿主端口 {host_port} 不在部署节点 {hb['deployment']} 允许的端口白名单内"
                )
            channel_id = payload.get("channel_id")
            if channel_id is not None and str(channel_id).strip():
                try:
                    validate_channel_id(str(channel_id).strip())
                except ValueError as exc:
                    raise DeployerValidationError(str(exc)) from None
            rate_limit = payload.get("rate_limit_per_minute", 60)
            if (
                isinstance(rate_limit, bool)
                or not isinstance(rate_limit, int)
                or not (1 <= rate_limit <= 600)
            ):
                raise DeployerValidationError("限流配额必须为 1..600 之间的整数")
            try:
                cfg_map = validate_config_env_map(
                    payload.get("config_values") or {}, label="config_values"
                )
                sec_map = validate_config_env_map(
                    payload.get("secret_values") or {}, label="secret_values"
                )
            except ValueError as exc:
                raise DeployerValidationError(str(exc)) from None
            overlap = set(cfg_map) & set(sec_map)
            if overlap:
                raise DeployerValidationError(
                    f"配置项与密钥项不能包含重复环境变量名: {sorted(overlap)}"
                )
        elif action in {
            "start_notification_channel_container",
            "stop_notification_channel_container",
            "retire_notification_channel_container",
        }:
            from app.modules.notifications.channel_contract import validate_channel_id

            raw_cid = str(payload.get("channel_id") or "").strip()
            try:
                cid = validate_channel_id(raw_cid)
            except ValueError as exc:
                raise DeployerValidationError(str(exc)) from None
            owned = {str(x) for x in hb.get("owned_installations") or []}
            if f"notification_channel:{cid}" not in owned:
                raise DeployerValidationError(
                    f"目标通知渠道容器 {cid!r} 不由部署节点 {hb['deployment']} 纳管"
                )
        else:
            raise DeployerValidationError(f"不支持的部署动作: {action}")

    def reserve(
        self,
        *,
        action: DeployAction,
        payload: Mapping[str, Any],
        requested_by_id: str,
        requested_by_role: str,
        expected_deployment: str,
        expected_runner_id: str,
    ) -> dict[str, Any]:
        if action not in DEPLOY_ACTIONS:
            raise DeployerValidationError(f"未知部署动作: {action}")
        with self.lock():
            online = self.online_nodes()
            if not online:
                raise DeployerUnavailable()
            hb = next(
                (item for item in online if item["deployment"] == expected_deployment),
                None,
            )
            if hb is None or hb["runner_id"] != expected_runner_id:
                raise DeployerTargetChanged()
            self._validate_against_heartbeat(action, payload, hb)
            stored_payload = dict(payload)
            pending_id = None
            if action == "manage_inference_ssh":
                target = next(
                    item
                    for item in hb["ssh_targets"]
                    if item["installation_id"] == payload["installation_id"]
                )
                pending_id = target.get("pending_start_job_id")
                if pending_id:
                    stored_payload["pending_start_job_id"] = pending_id
            if action in {"stop_inference_container", "retire_inference_container"}:
                target_inst = str(stored_payload.get("installation_id") or "").strip()
                if target_inst:
                    for existing in self.jobs():
                        if (
                            existing["deployment"] == hb["deployment"]
                            and existing["action"] == "recover_inference_container"
                            and existing["status"] == "queued"
                            and str(existing["payload"].get("installation_id") or "")
                            == target_inst
                        ):
                            existing["next_attempt_at"] = None
                            existing["waiting_for"] = []
                            existing["blocker_code"] = "desired_stopped"
                            existing["recovery_stage"] = "cancelled"
                            self._record_event_unlocked(
                                existing,
                                existing["phase"],
                                "管理员已下发停止/退役指令，已取消排队的自动恢复任务。",
                                status="failed",
                                kind="info",
                                uncertain=False,
                            )
            for existing in self.jobs():
                if existing["deployment"] != hb["deployment"]:
                    continue
                if existing["status"] not in TERMINAL_STATUSES:
                    if _lock_scopes_conflict(existing, action, stored_payload):
                        raise DeployerConflict(existing["id"])
                if existing.get("requires_inspection"):
                    if pending_id and _matches_pending_start(stored_payload, existing):
                        pending_id = None
                    elif _lock_scopes_conflict(existing, action, stored_payload):
                        raise DeployerConflict(existing["id"])
            if pending_id:
                raise DeployerValidationError(
                    "未找到该实例待核查的启动作业，请刷新节点状态"
                )
            now_iso = utc_now_iso()
            if action == "deploy_notification_channel_container":
                raw_secrets = stored_payload.get("secret_values")
                secret_dict = (
                    {str(k): str(v) for k, v in raw_secrets.items() if str(v)}
                    if isinstance(raw_secrets, Mapping)
                    else {}
                )
                stored_payload["configured_secret_keys"] = sorted(secret_dict)
                stored_payload["secret_values"] = {}
                if secret_dict:
                    from app.modules.notifications.channel_crypto import (
                        encrypt_channel_token,
                    )
                    from app.services.notification_channel_delivery import (
                        channel_encryption_key,
                    )

                    key = channel_encryption_key()
                    if not key:
                        raise DeployerValidationError(
                            "服务端未配置 NOTIFICATION_CHANNEL_ENCRYPTION_KEY，无法加密托管通知渠道密钥"
                        )
                    stored_payload["encrypted_secrets"] = encrypt_channel_token(
                        json.dumps(
                            secret_dict, separators=(",", ":"), ensure_ascii=False
                        ),
                        key,
                    )

            job = {
                "id": str(uuid.uuid4()),
                "action": action,
                "status": "queued",
                "phase": "queued",
                "created_at": now_iso,
                "updated_at": now_iso,
                "deployment": hb["deployment"],
                "runner_id": hb["runner_id"],
                "endpoint_host": hb.get("endpoint_host"),
                "requested_by_id": requested_by_id,
                "requested_by_role": requested_by_role,
                "payload": stored_payload,
                "request_summary": build_request_summary(action, stored_payload),
                "lock_scope": _extract_lock_scope(action, stored_payload),
                "events": [],
                "logs": [],
                "error": None,
                "result": None,
                "requires_inspection": False,
                "submitted": False,
            }
            self.write(f"{job['id']}.json", job)
            return job

    def enqueue_recovery_job(
        self,
        *,
        deployment: str,
        runner_id: str,
        installation_id: str,
        previous_host_boot_id: str | None,
        current_host_boot_id: str | None,
        intent_revision: int,
        expected_revision: int,
        termination_kind: Literal[
            "host_reboot", "legacy_host_reboot_takeover"
        ] = "host_reboot",
        gpu_resource_id: str | None = None,
        host_port: int | None = None,
        requested_by_id: str = "system:auto-recovery",
        requested_by_role: str = "super_admin",
        extra_payload: Mapping[str, Any] | None = None,
        raise_on_conflict: bool = False,
    ) -> tuple[dict[str, Any] | None, bool]:
        """Idempotently enqueue an installation-scoped recovery job without blocking other GPUs/ports."""
        inst_str = str(uuid.UUID(str(installation_id)))
        op_key = f"{inst_str}:{previous_host_boot_id or termination_kind}:{int(intent_revision)}"
        payload: dict[str, Any] = {
            "installation_id": inst_str,
            "expected_revision": int(expected_revision),
            "expected_intent_revision": int(intent_revision),
            "previous_host_boot_id": previous_host_boot_id,
            "current_host_boot_id": current_host_boot_id,
            "termination_kind": termination_kind,
            "operation_key": op_key,
            **({"gpu_resource_id": gpu_resource_id} if gpu_resource_id else {}),
            **({"host_port": int(host_port)} if host_port is not None else {}),
            **(dict(extra_payload) if extra_payload else {}),
        }
        with self.lock():
            hb = self.heartbeat(deployment)
            if hb is None or hb["runner_id"] != runner_id:
                raise DeployerTargetChanged()
            self._validate_against_heartbeat("recover_inference_container", payload, hb)
            for existing in self.jobs():
                if existing["deployment"] != deployment:
                    continue
                if existing.get("operation_key") == op_key and (
                    existing["status"] not in TERMINAL_STATUSES
                    or existing.get("requires_inspection")
                    or existing["status"] == "succeeded"
                ):
                    return existing, False
                if (
                    existing["status"] not in TERMINAL_STATUSES
                    or existing.get("requires_inspection")
                ) and _lock_scopes_conflict(
                    existing, "recover_inference_container", payload
                ):
                    if raise_on_conflict:
                        raise DeployerConflict(existing["id"])
                    return existing, False
            now_iso = utc_now_iso()
            job = {
                "id": str(uuid.uuid4()),
                "action": "recover_inference_container",
                "status": "queued",
                "phase": "queued",
                "created_at": now_iso,
                "updated_at": now_iso,
                "deployment": hb["deployment"],
                "runner_id": hb["runner_id"],
                "endpoint_host": hb.get("endpoint_host"),
                "requested_by_id": requested_by_id,
                "requested_by_role": requested_by_role,
                "payload": payload,
                "request_summary": build_request_summary(
                    "recover_inference_container", payload
                ),
                "lock_scope": _extract_lock_scope(
                    "recover_inference_container", payload
                ),
                "operation_key": op_key,
                "attempt_count": 0,
                "max_attempts": RECOVERY_MAX_ATTEMPTS_IN_WINDOW,
                "attempt_timestamps": [],
                "next_attempt_at": None,
                "waiting_for": [],
                "blocker_code": None,
                "recovery_stage": "queued",
                "events": [
                    {
                        "at": now_iso,
                        "phase": "queued",
                        "message": "检测到宿主机重启后实例离线，已创建幂等自动恢复任务。",
                        "kind": "info",
                    }
                ],
                "logs": [],
                "error": None,
                "result": None,
                "requires_inspection": False,
                "submitted": True,
            }
            self.write(f"{job['id']}.json", job)
            return job, True

    def cancel_queued_recovery_for_installation(
        self,
        installation_id: str,
        *,
        reason: str = "期望状态已变更为 stopped，已取消排队的自动恢复任务。",
    ) -> list[str]:
        inst_str = str(uuid.UUID(str(installation_id)))
        cancelled: list[str] = []
        with self.lock():
            for job in self.jobs():
                if (
                    job["action"] == "recover_inference_container"
                    and job["status"] == "queued"
                    and str(job["payload"].get("installation_id") or "") == inst_str
                ):
                    job["next_attempt_at"] = None
                    job["waiting_for"] = []
                    job["blocker_code"] = "desired_stopped"
                    job["recovery_stage"] = "cancelled"
                    self._record_event_unlocked(
                        job,
                        job["phase"],
                        reason,
                        status="failed",
                        kind="info",
                        uncertain=False,
                    )
                    cancelled.append(job["id"])
        return cancelled

    def publish(
        self, job_id: str, *, channel: Mapping[str, Any] | None = None
    ) -> dict[str, Any]:
        with self.lock():
            job = self.read(f"{uuid.UUID(job_id)}.json")
            if job["action"] in {
                "open_inference_data_channel",
                "open_training_data_channel",
            }:
                if not channel or channel["job_id"] != job["id"] or job["submitted"]:
                    raise DeployerValidationError("通道授权与作业不匹配或已提交")
                job["payload"].update(
                    channel_epoch=channel["channel_epoch"],
                    expires_at=channel["expires_at"],
                )
                job["request_summary"] = build_request_summary(
                    job["action"], job["payload"]
                )
            job["submitted"] = True
            self.write(f"{job['id']}.json", job)
            return job

    def abort_reservation(self, job_id: str) -> None:
        with self.lock():
            try:
                job = self.read(f"{uuid.UUID(job_id)}.json")
            except FileNotFoundError:
                return
            if not job.get("submitted"):
                (self.directory / f"{job['id']}.json").unlink(missing_ok=True)

    def pending_inspection_jobs(self, *, deployment: str) -> list[dict[str, Any]]:
        if not _DEPLOYMENT_NAME_RE.fullmatch(deployment):
            raise DeployerValidationError("无效的部署节点标识")
        with self.lock():
            matched = [
                j
                for j in self.jobs()
                if j["deployment"] == deployment and j.get("requires_inspection")
            ]
        matched.sort(key=lambda item: item["created_at"])
        return matched

    def reconcile_job(
        self,
        *,
        job_id: str,
        deployment: str,
        runner_id: str,
        message: str,
        verified_clean: bool,
        result: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if not _DEPLOYMENT_NAME_RE.fullmatch(deployment):
            raise DeployerValidationError("无效的部署节点标识")
        normalized = str(uuid.UUID(job_id))
        with self.lock():
            hb = self.heartbeat(deployment)
            if hb is None or hb["runner_id"] != runner_id:
                raise DeployerTargetChanged()
            job = self.read(f"{normalized}.json")
            self.validate_job(job, normalized)
            if job["deployment"] != deployment:
                raise DeployerTargetChanged()
            if not job.get("requires_inspection"):
                return job
            if job["action"] == "update_inference_plugin":
                pending = job.get("result") or {}
                if result is not None and (
                    result.get("job_id") != normalized
                    or result.get("previous_installation_id")
                    != job["payload"].get("installation_id")
                    or (
                        pending.get("candidate_installation_id")
                        and result.get("candidate_installation_id")
                        != pending["candidate_installation_id"]
                    )
                ):
                    raise DeployerValidationError("更新对账结果与原作业或实例不符")
                if verified_clean:
                    if (
                        not result
                        or result.get("outcome") != "succeeded"
                        or result.get("requires_inspection") is not False
                        or not result.get("candidate_installation_id")
                        or result.get("active_installation_id")
                        != result["candidate_installation_id"]
                    ):
                        raise DeployerValidationError("未确认切流结果，不能解除核查锁")
                    job.update(status="succeeded", phase="complete", error=None)
            now_iso = utc_now_iso()
            job["requires_inspection"] = not verified_clean
            job["updated_at"] = now_iso
            kind: Literal["info", "success", "error"] = (
                "info" if verified_clean else "error"
            )
            job["events"] = [
                *job["events"][-(MAX_JOB_EVENTS - 1) :],
                {
                    "at": now_iso,
                    "phase": job["phase"],
                    "message": message,
                    "kind": kind,
                },
            ]
            self._append_logs_to_job(
                job,
                [
                    {
                        "at": now_iso,
                        "phase": job["phase"],
                        "stream": "system" if verified_clean else "stderr",
                        "line": message,
                    }
                ],
                job["phase"],
            )
            if result is not None:
                job["result"] = result
            self._save_progress(job)
            return job

    def acknowledge(self, job_id: str) -> dict[str, Any]:
        with self.lock():
            normalized = str(uuid.UUID(job_id))
            job = self.read(f"{normalized}.json")
            self.validate_job(job, normalized)
            if _cutover_pending(job) or _pending_ssh_launch(
                normalized, self._all_heartbeats_map().get(job["deployment"], {})
            ):
                raise DeployerConflict(normalized)
            if not job.get("requires_inspection"):
                return job
            now_iso = utc_now_iso()
            job["requires_inspection"] = False
            job["updated_at"] = now_iso
            job["events"] = [
                *job["events"][-(MAX_JOB_EVENTS - 1) :],
                {
                    "at": now_iso,
                    "phase": job["phase"],
                    "message": "超级管理员已核查宿主机状态并解除任务队列锁定。",
                    "kind": "info",
                },
            ]
            self._append_logs_to_job(
                job,
                [
                    {
                        "at": now_iso,
                        "phase": job["phase"],
                        "stream": "system",
                        "line": "超级管理员已核查宿主机状态并解除任务队列锁定。",
                    }
                ],
                job["phase"],
            )
            self._save_progress(job)
            return job

    def delete_job(self, job_id: str) -> dict[str, Any]:
        with self.lock():
            normalized = str(uuid.UUID(job_id))
            job = self.read(f"{normalized}.json")
            self.validate_job(job, normalized)
            if job["status"] not in TERMINAL_STATUSES or job.get("requires_inspection"):
                raise DeployerConflict(normalized)
            (self.directory / f"{normalized}.json").unlink(missing_ok=True)
            return job

    def prune_jobs(
        self,
        *,
        statuses: Sequence[str] | None = None,
        deployment: str | None = None,
        job_ids: Sequence[str] | None = None,
    ) -> tuple[list[str], int]:
        allowed_statuses = (
            set(statuses) if statuses is not None else {"failed", "interrupted"}
        )
        if not allowed_statuses or not allowed_statuses.issubset(TERMINAL_STATUSES):
            raise DeployerValidationError(
                "仅允许清理已结束状态的部署/构建记录（succeeded、failed、interrupted）"
            )
        target_ids: set[str] | None = None
        if job_ids is not None:
            target_ids = {str(uuid.UUID(str(item))) for item in job_ids}
        deleted_ids: list[str] = []
        skipped_count = 0
        with self.lock():
            for job in self.jobs():
                jid = job["id"]
                if target_ids is not None and jid not in target_ids:
                    continue
                if deployment is not None and job.get("deployment") != deployment:
                    continue
                if job["status"] not in allowed_statuses:
                    if target_ids is not None:
                        skipped_count += 1
                    continue
                if job.get("requires_inspection"):
                    skipped_count += 1
                    continue
                (self.directory / f"{jid}.json").unlink(missing_ok=True)
                deleted_ids.append(jid)
        return deleted_ids, skipped_count

    def event(
        self,
        job: dict[str, Any],
        phase: DeployPhase,
        message: str,
        *,
        status: Literal[
            "queued", "running", "succeeded", "failed", "interrupted"
        ] = "running",
        kind: Literal["info", "success", "error"] = "info",
        uncertain: bool = False,
        result: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        return self._record_event_unlocked(
            job,
            phase,
            message,
            status=status,
            kind=kind,
            uncertain=uncertain,
            result=result,
        )

    def append_logs(
        self,
        job: dict[str, Any],
        lines: Sequence[Mapping[str, Any]],
        *,
        phase: DeployPhase | None = None,
    ) -> dict[str, Any]:
        if not lines:
            return job
        job["updated_at"] = utc_now_iso()
        self._append_logs_to_job(job, lines, phase or job["phase"])
        self.write(f"{job['id']}.json", job)
        return job


def sanitize_job_for_project_admin(job: Mapping[str, Any]) -> dict[str, Any]:
    """Strip infrastructure details (ports, GPUs, deployment names, host logs) for project_admin."""
    raw_result = job.get("result")
    safe_result: dict[str, Any] | None = None
    if isinstance(raw_result, Mapping):
        safe_result = {
            k: raw_result[k]
            for k in ("installation_id", "status", "revision")
            if k in raw_result
        }
    return {
        "id": job["id"],
        "action": job["action"],
        "status": job["status"],
        "phase": job["phase"],
        "created_at": job["created_at"],
        "updated_at": job["updated_at"],
        "deployment": "managed-host",
        "endpoint_host": None,
        "request_summary": None,
        "events": list(job.get("events") or []),
        "logs": [],
        "error": job.get("error"),
        "result": safe_result,
        "requires_inspection": bool(job.get("requires_inspection", False)),
        "attempt_count": job.get("attempt_count"),
        "max_attempts": job.get("max_attempts"),
        "next_attempt_at": job.get("next_attempt_at"),
        "waiting_for": list(job.get("waiting_for") or []),
        "blocker_code": job.get("blocker_code"),
        "recovery_stage": job.get("recovery_stage"),
    }
