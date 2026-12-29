#!/usr/bin/env python3
"""Primary development storage identity guard, repair, channel recovery, and stock readback.

Stdlib-only so the installed host wrapper running under ``/usr/bin/python3`` can
import and execute it directly while delegating database reads to the checkout's
``apps/api/.venv/bin/python`` running ``primary_dev_db_probe.py``.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import tempfile
import time
from typing import Any, Callable
import urllib.error
import urllib.parse
import urllib.request

GUARD_VERSION = "2026.12.29.1"

LEGACY_LOCATION_ID = "4fcc68cb-ce7a-5da2-ab39-143a6de6d0f7"

STORAGE_CONSUMING_WORKERS = (
    "celery-worker",
    "celery-worker-maintenance",
    "celery-worker-gpu",
    "celery-worker-cpu",
    "celery-worker-export",
    "celery-worker-image-pyramid",
)
EXTRA_MANAGED_WORKERS = (
    "celery-worker-gpu-control",
    "celery-beat",
)
RECOVERY_WORKER = "celery-worker-jobs-recovery"
ALL_MANAGED_WORKERS = (
    *STORAGE_CONSUMING_WORKERS,
    *EXTRA_MANAGED_WORKERS,
    RECOVERY_WORKER,
)
BASE_INFRA_SERVICES = ("postgres", "redis", "minio")
ALL_BASE_INFRA_SERVICES = ("postgres", "redis", "minio", "rustfs")
OPTIONAL_INFRA_SERVICES = ("mailpit",)

API_STORAGE_KEYS = (
    "S3_ENDPOINT",
    "S3_USE_SSL",
    "S3_PUBLIC_URL",
    "ML_BACKEND_STORAGE_HOST",
)
ASSETS_SOURCE_STORAGE_KEYS = (
    "ASSETS_SOURCE_S3_ENDPOINT",
    "ASSETS_SOURCE_S3_PUBLIC_ENDPOINT",
)
WEB_STORAGE_KEYS = ("S3_PROXY_TARGET",)
WORKER_STORAGE_KEYS = (
    "S3_ENDPOINT",
    "S3_USE_SSL",
    "S3_PUBLIC_URL",
    "ML_BACKEND_STORAGE_HOST",
)
WORKER_FORBIDDEN_RECOVERY_STORAGE_KEYS = (
    "S3_ENDPOINT",
    "S3_USE_SSL",
    "S3_PUBLIC_URL",
    "ML_BACKEND_STORAGE_HOST",
    "S3_ACCESS_KEY",
    "S3_SECRET_KEY",
    "ASSETS_SOURCE_URL",
)
ALL_NON_SECRET_STORAGE_KEYS = frozenset(
    {
        *API_STORAGE_KEYS,
        *ASSETS_SOURCE_STORAGE_KEYS,
        *WEB_STORAGE_KEYS,
        *WORKER_STORAGE_KEYS,
        "S3_ENDPOINT_DOCKER",
    }
)

MANAGED_SYSTEMD_UNITS = (
    "yoao-development-assets-source.service",
    "yoao-development-api.service",
    "yoao-development-web.service",
)
STORAGE_GUARD_DROPIN_NAME = "zz-storage-guard.conf"

DIAGNOSTIC_CATEGORIES = frozenset(
    {
        "scope_mismatch",
        "identity_drift",
        "dependency_unavailable",
        "access_denied",
        "content_mismatch",
        "unverified",
    }
)

_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1", "[::1]"})
_HEX64 = re.compile(r"^[0-9a-f]{64}$")
_SAFE_GENERATION_ID = re.compile(r"^[A-Za-z0-9._-]{4,80}$")


@dataclass(frozen=True)
class DiagnosticFinding:
    category: str
    service: str
    field: str
    expected: str | None = None
    candidate: str | None = None
    running: str | None = None
    source_file: str | None = None
    message: str = ""
    next_step: str = ""

    def __post_init__(self) -> None:
        if self.category not in DIAGNOSTIC_CATEGORIES:
            raise ValueError(f"Unknown diagnostic category: {self.category}")

    def to_dict(self) -> dict[str, Any]:
        return {
            "category": self.category,
            "service": self.service,
            "field": self.field,
            "expected": self.expected,
            "candidate": self.candidate,
            "running": self.running,
            "source_file": self.source_file,
            "message": self.message,
            "next_step": self.next_step,
        }


@dataclass(frozen=True)
class ComposeGroupSpec:
    name: str
    services: tuple[str, ...]
    compose_files: tuple[Path, ...]
    env_files: tuple[Path, ...]
    required_env_vars: dict[str, str] = field(default_factory=dict)
    recreate_on_storage_repair: bool = True

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "services": list(self.services),
            "compose_files": [str(p) for p in self.compose_files],
            "env_files": [str(p) for p in self.env_files],
            "required_env_vars": dict(self.required_env_vars),
            "recreate_on_storage_repair": self.recreate_on_storage_repair,
        }


@dataclass(frozen=True)
class BridgeSocketSpec:
    name: str
    listen_address: str
    backend_address: str
    enabled: bool = True
    required: bool = False
    health_path: str | None = None

    @property
    def listen_host(self) -> str:
        host, _ = split_host_port(self.listen_address)
        return host

    @property
    def listen_port(self) -> int:
        _, port = split_host_port(self.listen_address)
        return port

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "listen_address": self.listen_address,
            "backend_address": self.backend_address,
            "enabled": self.enabled,
            "required": self.required,
            "health_path": self.health_path,
        }


@dataclass(frozen=True)
class VerificationSampleSpec:
    name: str
    task_id: str
    content_id: str
    sha256: str
    size_bytes: int
    has_storage_ref: bool = False
    browser_proxy_mode: str | None = None
    browser_expected_sha256: str | None = None
    browser_expected_size_bytes: int | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "task_id": self.task_id,
            "content_id": self.content_id,
            "sha256": self.sha256,
            "size_bytes": self.size_bytes,
            "has_storage_ref": self.has_storage_ref,
            "browser_proxy_mode": self.browser_proxy_mode,
            "browser_expected_sha256": self.browser_expected_sha256,
            "browser_expected_size_bytes": self.browser_expected_size_bytes,
        }


@dataclass(frozen=True)
class DeploymentManifest:
    schema_version: int
    project_dir: Path
    database_name: str
    compose_project: str
    runtime_dir: Path
    systemd_user_dir: Path
    managed_units: tuple[str, ...]
    allowed_storage_endpoints: tuple[str, ...]
    minio_public_url: str
    ml_backend_storage_host: str
    assets_source_public_endpoint: str
    compose_groups: tuple[ComposeGroupSpec, ...]
    bridge_sockets: tuple[BridgeSocketSpec, ...]
    verification_samples: tuple[VerificationSampleSpec, ...] = ()
    read_only_api_key_file: Path | None = None
    api_base_url: str = "http://127.0.0.1:8000"
    web_base_url: str = "http://127.0.0.1:3000"
    assets_source_base_url: str = "http://127.0.0.1:8767"
    ml_probe: dict[str, Any] | None = None
    shared_network: str | None = None

    @property
    def storage_guard_dir(self) -> Path:
        return self.runtime_dir / "storage-guard"

    @property
    def current_generation_link(self) -> Path:
        return self.storage_guard_dir / "current"

    @property
    def generations_dir(self) -> Path:
        return self.storage_guard_dir / "generations"

    @property
    def backups_dir(self) -> Path:
        return self.storage_guard_dir / "backups"

    @property
    def all_registered_compose_files(self) -> set[str]:
        files: set[str] = set()
        for group in self.compose_groups:
            for item in group.compose_files:
                files.add(str(item))
                files.add(str(item.resolve()))
        return files

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema_version": self.schema_version,
            "project_dir": str(self.project_dir),
            "database_name": self.database_name,
            "compose_project": self.compose_project,
            "runtime_dir": str(self.runtime_dir),
            "systemd_user_dir": str(self.systemd_user_dir),
            "managed_units": list(self.managed_units),
            "allowed_storage_endpoints": list(self.allowed_storage_endpoints),
            "minio_public_url": self.minio_public_url,
            "ml_backend_storage_host": self.ml_backend_storage_host,
            "assets_source_public_endpoint": self.assets_source_public_endpoint,
            "compose_groups": [g.to_dict() for g in self.compose_groups],
            "bridge_sockets": [s.to_dict() for s in self.bridge_sockets],
            "verification_samples": [s.to_dict() for s in self.verification_samples],
            "read_only_api_key_file": (
                str(self.read_only_api_key_file)
                if self.read_only_api_key_file is not None
                else None
            ),
            "api_base_url": self.api_base_url,
            "web_base_url": self.web_base_url,
            "assets_source_base_url": self.assets_source_base_url,
            "ml_probe": self.ml_probe,
            **({"shared_network": self.shared_network} if self.shared_network else {}),
        }


@dataclass(frozen=True)
class ExpectedStorageConfig:
    database_name: str
    location_id: str
    config_revision: int
    gate_revision: int
    minio_endpoint: str
    minio_use_ssl: bool
    minio_endpoint_url: str
    minio_public_url: str
    ml_backend_storage_host: str
    assets_source_s3_endpoint: str
    assets_source_s3_public_endpoint: str
    minio_proxy_target: str
    minio_endpoint_docker: str
    purpose_bindings: dict[str, dict[str, Any]]

    @property
    def minio_use_ssl_str(self) -> str:
        return "true" if self.minio_use_ssl else "false"

    def api_env(self) -> dict[str, str]:
        return {
            "S3_ENDPOINT": self.minio_endpoint,
            "S3_USE_SSL": self.minio_use_ssl_str,
            "S3_PUBLIC_URL": self.minio_public_url,
            "ML_BACKEND_STORAGE_HOST": self.ml_backend_storage_host,
        }

    def assets_source_env(self) -> dict[str, str]:
        return {
            "ASSETS_SOURCE_S3_ENDPOINT": self.assets_source_s3_endpoint,
            "ASSETS_SOURCE_S3_PUBLIC_ENDPOINT": self.assets_source_s3_public_endpoint,
        }

    def web_env(self) -> dict[str, str]:
        return {
            "S3_PROXY_TARGET": self.minio_proxy_target,
        }

    def workers_compose_env(self) -> dict[str, str]:
        return {
            "S3_ENDPOINT_DOCKER": self.minio_endpoint_docker,
            "S3_USE_SSL": self.minio_use_ssl_str,
            "S3_PUBLIC_URL": self.minio_public_url,
            "ML_BACKEND_STORAGE_HOST": self.ml_backend_storage_host,
        }

    def worker_container_env(self) -> dict[str, str]:
        return {
            "S3_ENDPOINT": self.minio_endpoint,
            "S3_USE_SSL": self.minio_use_ssl_str,
            "S3_PUBLIC_URL": self.minio_public_url,
            "ML_BACKEND_STORAGE_HOST": self.ml_backend_storage_host,
        }

    def fingerprint(self) -> str:
        payload = {
            "database_name": self.database_name,
            "location_id": self.location_id,
            "config_revision": self.config_revision,
            "api": self.api_env(),
            "assets_source": self.assets_source_env(),
            "web": self.web_env(),
            "workers": self.workers_compose_env(),
            "purpose_bindings": {
                k: {
                    "location_id": v.get("location_id"),
                    "bucket": v.get("bucket"),
                    "generation": v.get("generation"),
                }
                for k, v in sorted(self.purpose_bindings.items())
            },
        }
        return hashlib.sha256(
            json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest()


@dataclass(frozen=True)
class EnvAssignment:
    value: str | None
    source_file: str | None


@dataclass(frozen=True)
class SystemdServiceCandidate:
    unit_name: str
    unit_files: tuple[Path, ...]
    working_directory: str | None
    exec_start: str | None
    exec_start_pre: tuple[str, ...]
    mode: str | None
    effective_env: dict[str, EnvAssignment]
    missing_required_env_files: tuple[str, ...]
    duplicate_storage_sources: dict[str, tuple[str, ...]]


@dataclass(frozen=True)
class DiagnosticReport:
    ok: bool
    guard_version: str
    database_snapshot: dict[str, Any] | None
    expected: ExpectedStorageConfig | None
    findings: tuple[DiagnosticFinding, ...]
    consumers: dict[str, Any]
    channels: dict[str, Any]
    generation: dict[str, Any] | None

    @property
    def blocking_categories(self) -> set[str]:
        return {f.category for f in self.findings}

    def blocks_normal_update(self) -> bool:
        return bool(
            self.blocking_categories
            & {"scope_mismatch", "identity_drift", "dependency_unavailable"}
        )

    def has_scope_or_identity_block(self) -> bool:
        return bool(self.blocking_categories & {"scope_mismatch", "identity_drift"})

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "guard_version": self.guard_version,
            "blocking_categories": sorted(self.blocking_categories),
            "database_name": (
                self.database_snapshot.get("database_name")
                if isinstance(self.database_snapshot, dict)
                else None
            ),
            "expected": (
                {
                    "location_id": self.expected.location_id,
                    "config_revision": self.expected.config_revision,
                    "gate_revision": self.expected.gate_revision,
                    "minio_endpoint": self.expected.minio_endpoint,
                    "minio_use_ssl": self.expected.minio_use_ssl,
                    "minio_public_url": self.expected.minio_public_url,
                    "ml_backend_storage_host": self.expected.ml_backend_storage_host,
                    "assets_source_s3_endpoint": self.expected.assets_source_s3_endpoint,
                    "assets_source_s3_public_endpoint": self.expected.assets_source_s3_public_endpoint,
                    "minio_proxy_target": self.expected.minio_proxy_target,
                    "fingerprint": self.expected.fingerprint(),
                }
                if self.expected is not None
                else None
            ),
            "generation": self.generation,
            "consumers": self.consumers,
            "channels": self.channels,
            "findings": [f.to_dict() for f in self.findings],
        }


def split_host_port(value: str) -> tuple[str, int]:
    if not isinstance(value, str) or not value or "://" in value:
        raise ValueError(f"Invalid host:port value: {value!r}")
    parsed = urllib.parse.urlsplit(f"http://{value}")
    if (
        not parsed.hostname
        or parsed.port is None
        or parsed.port <= 0
        or parsed.path
        or parsed.query
        or parsed.fragment
        or parsed.username is not None
        or parsed.password is not None
    ):
        raise ValueError(f"Invalid host:port value: {value!r}")
    return parsed.hostname, parsed.port


def parse_endpoint_url(value: str) -> tuple[str, str, int | None]:
    if not isinstance(value, str) or not value or value.endswith("/") or "\\" in value:
        raise ValueError("Invalid endpoint URL")
    parsed = urllib.parse.urlsplit(value)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path
        or parsed.query
        or parsed.fragment
        or parsed.port == 0
    ):
        raise ValueError("Invalid endpoint URL")
    return parsed.scheme, parsed.hostname, parsed.port


def normalize_bool_env(value: str | None, *, default: str = "false") -> str:
    if value is None or value == "":
        return default
    lowered = value.strip().lower()
    if lowered in {"1", "true", "yes", "on"}:
        return "true"
    if lowered in {"0", "false", "no", "off"}:
        return "false"
    return lowered


def is_loopback_host(host: str) -> bool:
    return host.lower() in _LOOPBACK_HOSTS


def _expand_path(raw: str, *, home: Path | None = None) -> Path:
    base_home = home if home is not None else Path.home()
    if raw.startswith("%h/"):
        return base_home / raw[3:]
    if raw == "%h":
        return base_home
    if raw.startswith("~/"):
        return base_home / raw[2:]
    return Path(raw)


def parse_dotenv_file(path: Path) -> dict[str, str]:
    """Parse a dotenv / systemd EnvironmentFile into key -> value without mutating os.environ."""
    result: dict[str, str] = {}
    if not path.is_file():
        return result
    for raw_line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or line.startswith(";"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        result[key] = value
    return result


def load_deployment_manifest(
    path: Path, *, home: Path | None = None
) -> DeploymentManifest:
    if not path.is_file():
        raise FileNotFoundError(f"Deployment manifest missing: {path}")
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict) or raw.get("schema_version") != 1:
        raise ValueError("Unsupported deployment manifest schema_version")
    groups: list[ComposeGroupSpec] = []
    for item in raw.get("compose_groups", []):
        groups.append(
            ComposeGroupSpec(
                name=str(item["name"]),
                services=tuple(str(s) for s in item["services"]),
                compose_files=tuple(
                    _expand_path(str(p), home=home) for p in item["compose_files"]
                ),
                env_files=tuple(
                    _expand_path(str(p), home=home) for p in item.get("env_files", [])
                ),
                required_env_vars={
                    str(k): str(_expand_path(str(v), home=home))
                    for k, v in (item.get("required_env_vars") or {}).items()
                },
                recreate_on_storage_repair=bool(
                    item.get("recreate_on_storage_repair", True)
                ),
            )
        )
    sockets: list[BridgeSocketSpec] = []
    for item in raw.get("bridge_sockets", []):
        sockets.append(
            BridgeSocketSpec(
                name=str(item["name"]),
                listen_address=str(item["listen_address"]),
                backend_address=str(item["backend_address"]),
                enabled=bool(item.get("enabled", True)),
                required=bool(item.get("required", False)),
                health_path=(
                    str(item["health_path"])
                    if item.get("health_path") is not None
                    else None
                ),
            )
        )
    samples: list[VerificationSampleSpec] = []
    for item in raw.get("verification_samples", []):
        sha = str(item["sha256"]).lower()
        if not _HEX64.fullmatch(sha):
            raise ValueError(f"Invalid sample sha256 for {item.get('name')}")
        browser_sha = item.get("browser_expected_sha256")
        if browser_sha is not None:
            browser_sha = str(browser_sha).lower()
            if not _HEX64.fullmatch(browser_sha):
                raise ValueError(
                    f"Invalid sample browser_expected_sha256 for {item.get('name')}"
                )
        samples.append(
            VerificationSampleSpec(
                name=str(item["name"]),
                task_id=str(item["task_id"]),
                content_id=str(item["content_id"]),
                sha256=sha,
                size_bytes=int(item["size_bytes"]),
                has_storage_ref=bool(item.get("has_storage_ref", False)),
                browser_proxy_mode=(
                    str(item["browser_proxy_mode"])
                    if item.get("browser_proxy_mode") is not None
                    else None
                ),
                browser_expected_sha256=browser_sha,
                browser_expected_size_bytes=(
                    int(item["browser_expected_size_bytes"])
                    if item.get("browser_expected_size_bytes") is not None
                    else None
                ),
            )
        )
    api_key_raw = raw.get("read_only_api_key_file")
    return DeploymentManifest(
        schema_version=1,
        project_dir=_expand_path(str(raw["project_dir"]), home=home),
        database_name=str(raw["database_name"]),
        compose_project=str(raw.get("compose_project", "ai-annotation-platform")),
        runtime_dir=_expand_path(str(raw["runtime_dir"]), home=home),
        systemd_user_dir=_expand_path(str(raw["systemd_user_dir"]), home=home),
        managed_units=tuple(
            str(u) for u in raw.get("managed_units", MANAGED_SYSTEMD_UNITS)
        ),
        allowed_storage_endpoints=tuple(
            str(ep) for ep in raw.get("allowed_storage_endpoints", [])
        ),
        minio_public_url=str(raw.get("minio_public_url", "/minio")),
        ml_backend_storage_host=str(raw.get("ml_backend_storage_host", "")),
        assets_source_public_endpoint=str(raw.get("assets_source_public_endpoint", "")),
        compose_groups=tuple(groups),
        bridge_sockets=tuple(sockets),
        verification_samples=tuple(samples),
        read_only_api_key_file=(
            _expand_path(str(api_key_raw), home=home) if api_key_raw else None
        ),
        api_base_url=str(raw.get("api_base_url", "http://127.0.0.1:8000")).rstrip("/"),
        web_base_url=str(raw.get("web_base_url", "http://127.0.0.1:3000")).rstrip("/"),
        assets_source_base_url=str(
            raw.get("assets_source_base_url", "http://127.0.0.1:8767")
        ).rstrip("/"),
        ml_probe=raw.get("ml_probe") if isinstance(raw.get("ml_probe"), dict) else None,
        shared_network=(
            str(raw["shared_network"]).strip() if raw.get("shared_network") else None
        ),
    )


def manifest_base_infra_services(manifest: DeploymentManifest) -> tuple[str, ...]:
    """Return expected base infrastructure services (supporting both rustfs and legacy minio)."""
    infra_group = next((g for g in manifest.compose_groups if g.name == "infra"), None)
    if infra_group is not None:
        if "rustfs" in infra_group.services and "minio" not in infra_group.services:
            return ("postgres", "redis", "rustfs")
        if "minio" in infra_group.services and "rustfs" not in infra_group.services:
            return ("postgres", "redis", "minio")
    return BASE_INFRA_SERVICES


def default_deployment_manifest(
    *,
    project_dir: Path,
    runtime_dir: Path,
    systemd_user_dir: Path,
    database_name: str = "annotation",
    allowed_storage_endpoints: tuple[str, ...] = ("172.17.0.1:9000",),
    minio_public_url: str = "/minio",
    ml_backend_storage_host: str = "172.26.1.23:9000",
    assets_source_public_endpoint: str = "http://172.17.0.1:9000",
    lan_ip: str = "172.26.1.23",
    verification_samples: tuple[VerificationSampleSpec, ...] = (),
    read_only_api_key_file: Path | None = None,
) -> DeploymentManifest:
    resolved_project = project_dir.resolve()
    workers_env = runtime_dir / "workers.env"
    storage_guard_workers_env = (
        runtime_dir / "storage-guard" / "current" / "workers.storage.env"
    )
    workers_restart_override = (
        runtime_dir / "storage-guard" / "workers-restart.override.yml"
    )
    inference_clients_dir = runtime_dir / "inference"
    base_compose = resolved_project / "docker-compose.yml"
    inference_compose = (
        resolved_project
        / "infra"
        / "compose"
        / "docker-compose.inference-workers-development.yml"
    )
    infra_override = runtime_dir / "infra.yml"
    infra_env = runtime_dir / "infra.env"
    root_env = resolved_project / ".env"

    groups = (
        ComposeGroupSpec(
            name="infra",
            services=(*BASE_INFRA_SERVICES, *OPTIONAL_INFRA_SERVICES),
            compose_files=(base_compose, infra_override),
            env_files=(root_env, infra_env),
            required_env_vars={},
            recreate_on_storage_repair=False,
        ),
        ComposeGroupSpec(
            name="workers-inference",
            services=(
                "celery-worker",
                "celery-worker-gpu",
                "celery-worker-cpu",
                "celery-worker-gpu-control",
            ),
            compose_files=(
                base_compose,
                inference_compose,
                workers_restart_override,
            ),
            env_files=(root_env, workers_env, storage_guard_workers_env),
            required_env_vars={
                "INFERENCE_DEVELOPMENT_CLIENTS_DIR": str(inference_clients_dir),
            },
            recreate_on_storage_repair=True,
        ),
        ComposeGroupSpec(
            name="workers-core",
            services=(
                "celery-worker-maintenance",
                "celery-worker-export",
                "celery-worker-image-pyramid",
                RECOVERY_WORKER,
                "celery-beat",
            ),
            compose_files=(base_compose, workers_restart_override),
            env_files=(root_env, workers_env, storage_guard_workers_env),
            required_env_vars={},
            recreate_on_storage_repair=True,
        ),
    )

    sockets = (
        BridgeSocketSpec(
            name="yoao-daily-storage-bridge.socket",
            listen_address="172.17.0.1:9000",
            backend_address="127.0.0.1:9000",
            enabled=True,
            required=True,
            health_path="/minio/health/live",
        ),
        BridgeSocketSpec(
            name="yoao-lan-storage-bridge.socket",
            listen_address=f"{lan_ip}:9000",
            backend_address="127.0.0.1:9000",
            enabled=True,
            required=False,
            health_path="/minio/health/live",
        ),
        BridgeSocketSpec(
            name="yoao-lan-api-bridge.socket",
            listen_address=f"{lan_ip}:8000",
            backend_address="127.0.0.1:8000",
            enabled=True,
            required=False,
            health_path="/health/db",
        ),
        BridgeSocketSpec(
            name="yoao-lan-registry-bridge.socket",
            listen_address=f"{lan_ip}:5050",
            backend_address="127.0.0.1:5050",
            enabled=True,
            required=False,
            health_path="/v2/",
        ),
    )
    return DeploymentManifest(
        schema_version=1,
        project_dir=resolved_project,
        database_name=database_name,
        compose_project="ai-annotation-platform",
        runtime_dir=runtime_dir,
        systemd_user_dir=systemd_user_dir,
        managed_units=MANAGED_SYSTEMD_UNITS,
        allowed_storage_endpoints=allowed_storage_endpoints,
        minio_public_url=minio_public_url,
        ml_backend_storage_host=ml_backend_storage_host,
        assets_source_public_endpoint=assets_source_public_endpoint,
        compose_groups=groups,
        bridge_sockets=sockets,
        verification_samples=verification_samples,
        read_only_api_key_file=read_only_api_key_file,
    )


def derive_expected_storage_config(
    manifest: DeploymentManifest,
    db_snapshot: dict[str, Any],
    *,
    requested_project_dir: Path,
) -> tuple[ExpectedStorageConfig | None, list[DiagnosticFinding]]:
    """Combine DB authoritative identity and manifest scope into ExpectedStorageConfig."""
    findings: list[DiagnosticFinding] = []
    if requested_project_dir.resolve() != manifest.project_dir.resolve():
        findings.append(
            DiagnosticFinding(
                category="scope_mismatch",
                service="deployment",
                field="project_dir",
                expected=str(manifest.project_dir.resolve()),
                running=str(requested_project_dir.resolve()),
                message="Requested project directory does not match registered primary checkout",
                next_step="Run maintenance from the registered primary checkout or update deployment-manifest.json intentionally",
            )
        )

    if not db_snapshot or not db_snapshot.get("ok"):
        error_code = (
            db_snapshot.get("error_code")
            if isinstance(db_snapshot, dict)
            else "probe_failed"
        )
        errors = (
            db_snapshot.get("errors") if isinstance(db_snapshot, dict) else None
        ) or []
        if error_code in {
            "database_unavailable",
            "database_url_missing",
            "venv_unavailable",
            "storage_identity_missing",
        }:
            findings.append(
                DiagnosticFinding(
                    category="dependency_unavailable",
                    service="database",
                    field="storage_identity",
                    message=f"Unable to read authoritative storage identity from database ({error_code})",
                    next_step="Ensure apps/api/.venv and primary PostgreSQL are ready, then re-run --check",
                )
            )
            return None, findings
        for err in errors:
            code = str(err.get("code", "storage_identity_invalid"))
            cat = (
                "dependency_unavailable"
                if code
                in {"storage_maintenance_active", "storage_migration_in_progress"}
                else "identity_drift"
            )
            findings.append(
                DiagnosticFinding(
                    category=cat,
                    service="database",
                    field=code,
                    message=str(err.get("message", code)),
                    next_step="Inspect yoao_assets_storage_v1.location_metadata and purpose_bindings before updating",
                )
            )
        if not findings:
            findings.append(
                DiagnosticFinding(
                    category="dependency_unavailable",
                    service="database",
                    field="storage_identity",
                    message=f"Database storage identity probe failed ({error_code})",
                    next_step="Inspect database connectivity and storage metadata",
                )
            )
        return None, findings

    actual_db_name = str(db_snapshot.get("database_name", ""))
    if actual_db_name != manifest.database_name:
        findings.append(
            DiagnosticFinding(
                category="scope_mismatch",
                service="database",
                field="database_name",
                expected=manifest.database_name,
                running=actual_db_name,
                message="Connected database name does not match registered primary development database",
                next_step="Verify DATABASE_URL targets the registered primary development database",
            )
        )

    legacy = db_snapshot.get("legacy_location") or {}
    endpoint = str(legacy.get("endpoint", ""))
    use_ssl = bool(legacy.get("use_ssl"))
    endpoint_url = str(legacy.get("endpoint_url", ""))
    if (
        manifest.allowed_storage_endpoints
        and endpoint not in manifest.allowed_storage_endpoints
    ):
        findings.append(
            DiagnosticFinding(
                category="scope_mismatch",
                service="database",
                field="allowed_storage_endpoints",
                expected=", ".join(manifest.allowed_storage_endpoints),
                running=endpoint,
                message=(
                    f"Database registered endpoint {endpoint!r} is not in deployment manifest "
                    "allowed_storage_endpoints; refusing automatic listener or credentialed use"
                ),
                next_step="Verify database location_metadata or explicitly approve the endpoint in deployment-manifest.json",
            )
        )

    internal_host, _ = split_host_port(endpoint)
    public_url = manifest.minio_public_url.strip()
    if public_url.startswith("/"):
        proxy_target = endpoint_url
    elif public_url:
        try:
            pub_scheme, pub_host, _ = parse_endpoint_url(public_url.rstrip("/"))
            if not is_loopback_host(internal_host) and is_loopback_host(pub_host):
                findings.append(
                    DiagnosticFinding(
                        category="identity_drift",
                        service="deployment",
                        field="S3_PUBLIC_URL",
                        expected=f"non-loopback origin or relative /minio (internal={endpoint})",
                        candidate=public_url,
                        message="S3_PUBLIC_URL degrades non-loopback browser signing to loopback",
                        next_step="Use /minio or an approved LAN public URL in deployment-manifest.json",
                    )
                )
            proxy_target = endpoint_url
        except ValueError:
            findings.append(
                DiagnosticFinding(
                    category="identity_drift",
                    service="deployment",
                    field="S3_PUBLIC_URL",
                    candidate=public_url,
                    message="S3_PUBLIC_URL is not a valid relative path or HTTP(S) origin",
                    next_step="Fix minio_public_url in deployment-manifest.json",
                )
            )
            proxy_target = endpoint_url
    else:
        proxy_target = endpoint_url

    assets_public = manifest.assets_source_public_endpoint.strip() or endpoint_url
    try:
        _, assets_pub_host, _ = parse_endpoint_url(assets_public)
        if not is_loopback_host(internal_host) and is_loopback_host(assets_pub_host):
            findings.append(
                DiagnosticFinding(
                    category="identity_drift",
                    service="yoao-development-assets-source.service",
                    field="ASSETS_SOURCE_S3_PUBLIC_ENDPOINT",
                    expected=endpoint_url,
                    candidate=assets_public,
                    message="ASSETS_SOURCE_S3_PUBLIC_ENDPOINT must not degrade to loopback when internal storage is non-loopback",
                    next_step="Set assets_source_public_endpoint to an approved non-loopback endpoint in deployment-manifest.json",
                )
            )
    except ValueError:
        findings.append(
            DiagnosticFinding(
                category="identity_drift",
                service="yoao-development-assets-source.service",
                field="ASSETS_SOURCE_S3_PUBLIC_ENDPOINT",
                candidate=assets_public,
                message="Invalid ASSETS_SOURCE_S3_PUBLIC_ENDPOINT in deployment manifest",
                next_step="Set a valid HTTP(S) origin for assets_source_public_endpoint",
            )
        )

    ml_host = manifest.ml_backend_storage_host.strip()
    if ml_host:
        try:
            ml_hostname, _ = split_host_port(ml_host)
            if not is_loopback_host(internal_host) and is_loopback_host(ml_hostname):
                findings.append(
                    DiagnosticFinding(
                        category="identity_drift",
                        service="deployment",
                        field="ML_BACKEND_STORAGE_HOST",
                        expected=f"non-loopback host:port (e.g. {endpoint})",
                        candidate=ml_host,
                        message="ML_BACKEND_STORAGE_HOST degrades non-loopback ML audience signing to loopback",
                        next_step="Configure a LAN or bridge host:port for ml_backend_storage_host",
                    )
                )
        except ValueError:
            findings.append(
                DiagnosticFinding(
                    category="identity_drift",
                    service="deployment",
                    field="ML_BACKEND_STORAGE_HOST",
                    candidate=ml_host,
                    message="ML_BACKEND_STORAGE_HOST must contain only host:port",
                    next_step="Fix ml_backend_storage_host in deployment-manifest.json",
                )
            )

    expected = ExpectedStorageConfig(
        database_name=actual_db_name,
        location_id=str(legacy.get("location_id", LEGACY_LOCATION_ID)),
        config_revision=int(legacy.get("config_revision", 1)),
        gate_revision=int((db_snapshot.get("gate") or {}).get("revision", 1)),
        minio_endpoint=endpoint,
        minio_use_ssl=use_ssl,
        minio_endpoint_url=endpoint_url,
        minio_public_url=public_url,
        ml_backend_storage_host=ml_host,
        assets_source_s3_endpoint=endpoint_url,
        assets_source_s3_public_endpoint=assets_public,
        minio_proxy_target=proxy_target,
        minio_endpoint_docker=endpoint,
        purpose_bindings=dict(db_snapshot.get("purpose_bindings") or {}),
    )
    return expected, findings


def _parse_systemd_environment_tokens(raw_value: str) -> list[tuple[str, str]]:
    """Parse systemd Environment= line (multiple KEY=VAL pairs, quoted or unquoted)."""
    pairs: list[tuple[str, str]] = []
    for token in shlex.split(raw_value):
        if "=" in token:
            k, v = token.split("=", 1)
            pairs.append((k, v))
    return pairs


def parse_systemd_unit_candidate(
    systemd_user_dir: Path,
    unit_name: str,
    *,
    project_dir: Path,
    home: Path | None = None,
) -> SystemdServiceCandidate:
    """Resolve effective candidate env and ExecStart in systemd load order."""
    unit_path = systemd_user_dir / unit_name
    dropin_dir = systemd_user_dir / f"{unit_name}.d"
    unit_files: list[Path] = []
    if unit_path.is_file():
        unit_files.append(unit_path)
    if dropin_dir.is_dir():
        unit_files.extend(sorted(dropin_dir.glob("*.conf")))

    env_values: dict[str, EnvAssignment] = {}
    storage_sources: dict[str, list[str]] = {}
    missing_required_env_files: list[str] = []
    working_directory: str | None = None
    exec_start: str | None = None
    exec_start_pre: list[str] = []

    def record_assignment(key: str, value: str, source: str) -> None:
        env_values[key] = EnvAssignment(value=value, source_file=source)
        if key in ALL_NON_SECRET_STORAGE_KEYS:
            bucket = storage_sources.setdefault(key, [])
            if source not in bucket:
                bucket.append(source)

    for path in unit_files:
        section = ""
        for raw_line in path.read_text(encoding="utf-8", errors="replace").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or line.startswith(";"):
                continue
            if line.startswith("[") and line.endswith("]"):
                section = line[1:-1].strip()
                continue
            if section != "Service" or "=" not in line:
                continue
            directive, val = line.split("=", 1)
            directive = directive.strip()
            val = val.strip()
            if directive == "WorkingDirectory":
                working_directory = str(_expand_path(val, home=home))
            elif directive == "ExecStart":
                exec_start = None if val == "" else val
            elif directive == "ExecStartPre":
                if val == "":
                    exec_start_pre.clear()
                else:
                    exec_start_pre.append(val)
            elif directive == "Environment":
                if val == "":
                    env_values.clear()
                else:
                    for k, v in _parse_systemd_environment_tokens(val):
                        record_assignment(k, v, str(path))
            elif directive == "EnvironmentFile":
                if val == "":
                    continue
                optional = val.startswith("-")
                target_raw = val[1:] if optional else val
                target_path = _expand_path(target_raw, home=home)
                if not target_path.is_file():
                    if not optional:
                        missing_required_env_files.append(str(target_path))
                    continue
                for k, v in parse_dotenv_file(target_path).items():
                    record_assignment(k, v, str(target_path))
            elif directive == "UnsetEnvironment":
                for token in shlex.split(val):
                    key = token.split("=", 1)[0]
                    env_values.pop(key, None)

    if unit_name == "yoao-development-api.service":
        dotenv_fallback: dict[str, EnvAssignment] = {}
        for rel in (".env", ".env.local"):
            dotenv_path = project_dir / rel
            if dotenv_path.is_file():
                for k, v in parse_dotenv_file(dotenv_path).items():
                    dotenv_fallback[k] = EnvAssignment(
                        value=v, source_file=str(dotenv_path)
                    )
        for k, assignment in dotenv_fallback.items():
            if k not in env_values:
                env_values[k] = assignment

    mode: str | None = None
    if unit_name == "yoao-development-web.service":
        if exec_start and "vite" in exec_start and "preview" in exec_start:
            mode = "vite-preview"
        elif exec_start and ("run dev" in exec_start or "vite" in exec_start):
            mode = "vite-hmr"
        else:
            mode = "unknown"
        if "S3_PROXY_TARGET" not in env_values:
            env_values["S3_PROXY_TARGET"] = EnvAssignment(
                value="http://localhost:9000",
                source_file="vite.config.ts:default",
            )

    duplicates = {
        k: tuple(sources) for k, sources in storage_sources.items() if len(sources) > 1
    }
    return SystemdServiceCandidate(
        unit_name=unit_name,
        unit_files=tuple(unit_files),
        working_directory=working_directory,
        exec_start=exec_start,
        exec_start_pre=tuple(exec_start_pre),
        mode=mode,
        effective_env=env_values,
        missing_required_env_files=tuple(missing_required_env_files),
        duplicate_storage_sources=duplicates,
    )


def read_proc_storage_environ(
    pid: int, *, proc_root: Path = Path("/proc")
) -> dict[str, str] | None:
    """Read ONLY allowlisted non-secret storage keys from /proc/<pid>/environ."""
    env_path = proc_root / str(pid) / "environ"
    try:
        raw = env_path.read_bytes()
    except OSError:
        return None
    result: dict[str, str] = {}
    for item in raw.split(b"\x00"):
        if b"=" not in item:
            continue
        k_bytes, v_bytes = item.split(b"=", 1)
        try:
            key = k_bytes.decode("utf-8")
        except UnicodeDecodeError:
            continue
        if key not in ALL_NON_SECRET_STORAGE_KEYS:
            continue
        result[key] = v_bytes.decode("utf-8", errors="replace")
    return result


def read_proc_cmdline(pid: int, *, proc_root: Path = Path("/proc")) -> str:
    try:
        raw = (proc_root / str(pid) / "cmdline").read_bytes()
    except OSError:
        return ""
    return " ".join(
        part.decode("utf-8", errors="replace") for part in raw.split(b"\x00") if part
    )


def find_leaf_pid_for_unit(
    unit_name: str,
    main_pid: int,
    control_group: str | None,
    *,
    cgroup_root: Path = Path("/sys/fs/cgroup"),
    proc_root: Path = Path("/proc"),
) -> int | None:
    """Locate the actual traffic-serving leaf worker PID for a systemd unit."""
    pids: list[int] = []
    if control_group:
        procs_file = cgroup_root / control_group.lstrip("/") / "cgroup.procs"
        try:
            for line in procs_file.read_text(encoding="utf-8").splitlines():
                if line.strip().isdigit():
                    pids.append(int(line.strip()))
        except OSError:
            pass
    if not pids and main_pid > 0:
        pids = [main_pid]
        queue = [main_pid]
        seen = {main_pid}
        while queue:
            cur = queue.pop(0)
            task_dir = proc_root / str(cur) / "task"
            try:
                for tid in task_dir.iterdir():
                    children_file = tid / "children"
                    if children_file.is_file():
                        for tok in children_file.read_text(encoding="utf-8").split():
                            if tok.isdigit():
                                cpid = int(tok)
                                if cpid not in seen:
                                    seen.add(cpid)
                                    pids.append(cpid)
                                    queue.append(cpid)
            except OSError:
                pass

    if not pids:
        return None
    if unit_name == "yoao-development-api.service":
        python_children = [
            p
            for p in pids
            if p != main_pid and "python" in read_proc_cmdline(p, proc_root=proc_root)
        ]
        if python_children:
            return python_children[-1]
        return main_pid if main_pid in pids else pids[-1]
    if unit_name == "yoao-development-web.service":
        node_procs = [
            p
            for p in pids
            if "vite" in read_proc_cmdline(p, proc_root=proc_root)
            and "pnpm" not in read_proc_cmdline(p, proc_root=proc_root)
        ]
        if node_procs:
            return node_procs[-1]
        any_node = [
            p for p in pids if "node" in read_proc_cmdline(p, proc_root=proc_root)
        ]
        if any_node:
            return any_node[-1]
        return main_pid if main_pid in pids else pids[-1]
    if unit_name == "yoao-development-assets-source.service":
        gw = [
            p
            for p in pids
            if "yoao_storage_gateway_runtime"
            in read_proc_cmdline(p, proc_root=proc_root)
        ]
        if gw:
            return gw[-1]
    return main_pid if main_pid in pids else pids[-1]


def run_db_probe(
    project_dir: Path,
    *,
    env_files: list[Path] | None = None,
    database_url_file: Path | None = None,
    timeout: int = 15,
    runner: Callable[..., subprocess.CompletedProcess] | None = None,
) -> dict[str, Any]:
    """Run primary_dev_db_probe.py under checkout apps/api/.venv/bin/python."""
    venv_python = project_dir / "apps" / "api" / ".venv" / "bin" / "python"
    if not venv_python.is_file():
        return {"ok": False, "error_code": "venv_unavailable"}
    probe_script = Path(__file__).resolve().parent / "primary_dev_db_probe.py"
    if not probe_script.is_file():
        probe_script = project_dir / "scripts" / "ops" / "primary_dev_db_probe.py"
    if not probe_script.is_file():
        return {"ok": False, "error_code": "storage_identity_missing"}
    cmd = [str(venv_python), str(probe_script), "--project-dir", str(project_dir)]
    for env_file in env_files or [project_dir / ".env", project_dir / ".env.local"]:
        if env_file.is_file():
            cmd.extend(["--env-file", str(env_file)])
    if database_url_file is not None:
        cmd.extend(["--database-url-file", str(database_url_file)])
    exec_fn = runner or subprocess.run
    try:
        completed = exec_fn(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return {"ok": False, "error_code": "venv_unavailable"}
    stdout = (completed.stdout or "").strip()
    if not stdout:
        return {"ok": False, "error_code": "database_unavailable"}
    try:
        return json.loads(stdout.splitlines()[-1])
    except ValueError:
        return {"ok": False, "error_code": "database_unavailable"}


def _compare_env_field(
    findings: list[DiagnosticFinding],
    *,
    service: str,
    field_name: str,
    expected_val: str,
    candidate_val: str | None,
    running_val: str | None,
    source_file: str | None,
    is_bool: bool = False,
) -> None:
    exp = normalize_bool_env(expected_val) if is_bool else expected_val
    cand = (
        normalize_bool_env(candidate_val)
        if is_bool and candidate_val is not None
        else candidate_val
    )
    run_v = (
        normalize_bool_env(running_val)
        if is_bool and running_val is not None
        else running_val
    )
    cand_drift = cand != exp
    run_drift = run_v is not None and run_v != exp
    if not cand_drift and not run_drift:
        return
    if cand_drift and not run_drift and running_val is not None:
        detail = (
            f"Candidate {field_name} drifts from registered storage identity "
            f"(running process still matches, hidden drift will activate on next restart)"
        )
    elif run_drift and not cand_drift:
        detail = (
            f"Running process {field_name} drifts from registered storage identity "
            f"(candidate config matches; process must be restarted/recreated)"
        )
    else:
        detail = f"{field_name} drifts from registered storage identity"
    findings.append(
        DiagnosticFinding(
            category="identity_drift",
            service=service,
            field=field_name,
            expected=exp,
            candidate=cand,
            running=run_v,
            source_file=source_file or "unknown",
            message=detail,
            next_step="Run explicit --repair-storage-config after confirming database storage identity",
        )
    )


def evaluate_systemd_consumers(
    manifest: DeploymentManifest,
    expected: ExpectedStorageConfig,
    *,
    systemd_show: Callable[[str], dict[str, str]] | None = None,
    proc_env_reader: Callable[[int], dict[str, str] | None] | None = None,
    leaf_pid_finder: Callable[[str, int, str | None], int | None] | None = None,
    home: Path | None = None,
) -> tuple[dict[str, Any], list[DiagnosticFinding]]:
    findings: list[DiagnosticFinding] = []
    consumers: dict[str, Any] = {}

    def default_systemd_show(unit: str) -> dict[str, str]:
        try:
            out = subprocess.check_output(
                [
                    "systemctl",
                    "--user",
                    "show",
                    unit,
                    "-p",
                    "LoadState",
                    "-p",
                    "ActiveState",
                    "-p",
                    "SubState",
                    "-p",
                    "MainPID",
                    "-p",
                    "ControlGroup",
                    "--no-pager",
                ],
                text=True,
                stderr=subprocess.PIPE,
                timeout=10,
            )
        except (OSError, subprocess.SubprocessError):
            return {"ActiveState": "unknown", "MainPID": "0"}
        info: dict[str, str] = {}
        for line in out.splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                info[k] = v
        return info

    show_fn = systemd_show or default_systemd_show
    env_reader = proc_env_reader or read_proc_storage_environ
    leaf_finder = leaf_pid_finder or find_leaf_pid_for_unit

    unit_expected_maps: dict[str, dict[str, str]] = {
        "yoao-development-api.service": expected.api_env(),
        "yoao-development-assets-source.service": expected.assets_source_env(),
        "yoao-development-web.service": expected.web_env(),
    }

    for unit in manifest.managed_units:
        candidate = parse_systemd_unit_candidate(
            manifest.systemd_user_dir,
            unit,
            project_dir=manifest.project_dir,
            home=home,
        )
        state = show_fn(unit)
        active_state = state.get("ActiveState", "unknown")
        main_pid = int(state.get("MainPID", "0") or "0")
        control_group = state.get("ControlGroup") or None
        leaf_pid = (
            leaf_finder(unit, main_pid, control_group)
            if active_state == "active" and main_pid > 0
            else None
        )
        running_env = env_reader(leaf_pid) if leaf_pid is not None else None

        if not candidate.unit_files:
            findings.append(
                DiagnosticFinding(
                    category="dependency_unavailable",
                    service=unit,
                    field="unit_file",
                    message=f"Managed systemd unit file is missing under {manifest.systemd_user_dir}",
                    next_step="Install unit templates via --install-host-guard",
                )
            )
        if candidate.working_directory:
            expected_wd_prefix = str(manifest.project_dir.resolve())
            resolved_wd = str(Path(candidate.working_directory).resolve())
            if not (
                resolved_wd == expected_wd_prefix
                or resolved_wd.startswith(expected_wd_prefix + os.sep)
            ):
                findings.append(
                    DiagnosticFinding(
                        category="scope_mismatch",
                        service=unit,
                        field="WorkingDirectory",
                        expected=expected_wd_prefix,
                        candidate=resolved_wd,
                        source_file=str(candidate.unit_files[0])
                        if candidate.unit_files
                        else None,
                        message="Systemd unit WorkingDirectory points outside registered primary checkout",
                        next_step="Check installed unit ownership before running maintenance",
                    )
                )

        for missing_file in candidate.missing_required_env_files:
            findings.append(
                DiagnosticFinding(
                    category="dependency_unavailable",
                    service=unit,
                    field="EnvironmentFile",
                    source_file=missing_file,
                    message=f"Required systemd EnvironmentFile is missing: {missing_file}",
                    next_step="Run --repair-storage-config or restore the missing EnvironmentFile",
                )
            )

        if active_state != "active":
            findings.append(
                DiagnosticFinding(
                    category="dependency_unavailable",
                    service=unit,
                    field="ActiveState",
                    expected="active",
                    running=active_state,
                    message=f"Managed systemd unit {unit} is not active ({active_state})",
                    next_step=f"Inspect journalctl --user -u {unit}",
                )
            )

        expected_map = unit_expected_maps.get(unit, {})
        candidate_view: dict[str, dict[str, str | None]] = {}
        running_view: dict[str, str | None] = {}
        for key, exp_val in expected_map.items():
            assign = candidate.effective_env.get(key)
            cand_val = assign.value if assign is not None else None
            src = assign.source_file if assign is not None else "unset"
            if key == "S3_USE_SSL" and cand_val is None:
                cand_val = "false"
                src = "app.config:default"
            if key == "ML_BACKEND_STORAGE_HOST" and cand_val is None:
                cand_val = ""
                src = "app.config:default"
            candidate_view[key] = {"value": cand_val, "source_file": src}

            if running_env is None:
                run_val = None
            elif key in running_env:
                run_val = running_env[key]
            elif unit == "yoao-development-web.service" and key == "S3_PROXY_TARGET":
                run_val = "http://localhost:9000"
            elif unit == "yoao-development-api.service" and key == "S3_USE_SSL":
                run_val = None
            else:
                run_val = None
            running_view[key] = run_val

            _compare_env_field(
                findings,
                service=unit,
                field_name=key,
                expected_val=exp_val,
                candidate_val=cand_val,
                running_val=run_val,
                source_file=src,
                is_bool=(key == "S3_USE_SSL"),
            )

        consumers[unit] = {
            "active_state": active_state,
            "main_pid": main_pid,
            "leaf_pid": leaf_pid,
            "mode": candidate.mode,
            "unit_files": [str(p) for p in candidate.unit_files],
            "duplicate_storage_sources": {
                k: list(v) for k, v in candidate.duplicate_storage_sources.items()
            },
            "candidate": candidate_view,
            "running": running_view,
        }

    return consumers, findings


def _merge_env_files(
    env_files: tuple[Path, ...],
    extra_env: dict[str, str],
) -> tuple[dict[str, str], dict[str, str]]:
    merged: dict[str, str] = {}
    sources: dict[str, str] = {}
    for env_path in env_files:
        if not env_path.is_file():
            continue
        for k, v in parse_dotenv_file(env_path).items():
            merged[k] = v
            sources[k] = str(env_path)
    for k, v in extra_env.items():
        merged[k] = v
        sources[k] = "deployment-manifest:required_env_vars"
    return merged, sources


def _resolve_compose_group_config(
    manifest: DeploymentManifest,
    group: ComposeGroupSpec,
    *,
    compose_config_runner: Callable[[ComposeGroupSpec, dict[str, str]], dict[str, Any]]
    | None = None,
) -> tuple[dict[str, dict[str, Any]] | None, str | None]:
    """Expand a Compose group's candidate service environments."""
    env = dict(os.environ)
    env.update(group.required_env_vars)
    if compose_config_runner is not None:
        try:
            rendered = compose_config_runner(group, env)
            return rendered.get("services") or {}, None
        except Exception as exc:
            return None, str(exc) or type(exc).__name__

    cmd = [
        "docker",
        "--context",
        "default",
        "compose",
        "--project-directory",
        str(manifest.project_dir),
        "--project-name",
        manifest.compose_project,
    ]
    for env_file in group.env_files:
        if env_file.is_file():
            cmd.extend(["--env-file", str(env_file)])
    for compose_file in group.compose_files:
        if compose_file.is_file():
            cmd.extend(["-f", str(compose_file)])
    cmd.extend(["config", "--format", "json"])
    try:
        completed = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            env=env,
            timeout=20,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return None, type(exc).__name__
    if completed.returncode != 0:
        err_line = (
            (completed.stderr or completed.stdout or "compose config failed")
            .strip()
            .splitlines()
        )
        return None, err_line[-1] if err_line else "compose config failed"
    try:
        parsed = json.loads(completed.stdout)
    except ValueError:
        return None, "compose_config_invalid_json"
    return parsed.get("services") or {}, None


def _parse_iso_utc(raw: str | None) -> datetime | None:
    if not raw or not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    if cleaned.endswith("Z"):
        cleaned = cleaned[:-1] + "+00:00"
    if "." in cleaned:
        prefix, rest = cleaned.split(".", 1)
        tz_idx = max(rest.find("+"), rest.find("-"))
        if tz_idx != -1:
            frac = rest[:tz_idx][:6].ljust(6, "0")
            tz = rest[tz_idx:]
            cleaned = f"{prefix}.{frac}{tz}"
        else:
            cleaned = f"{prefix}.{rest[:6].ljust(6, '0')}"
    try:
        dt = datetime.fromisoformat(cleaned)
    except ValueError:
        return None
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


def _container_env_dict(container: dict[str, Any]) -> dict[str, str]:
    result: dict[str, str] = {}
    for item in container.get("Config", {}).get("Env") or []:
        if "=" in item:
            k, v = item.split("=", 1)
            result[k] = v
    return result


def _compose_env_to_dict(raw_env: Any) -> dict[str, str]:
    if isinstance(raw_env, dict):
        return {str(k): "" if v is None else str(v) for k, v in raw_env.items()}
    if isinstance(raw_env, list):
        out: dict[str, str] = {}
        for item in raw_env:
            if isinstance(item, str) and "=" in item:
                k, v = item.split("=", 1)
                out[k] = v
        return out
    return {}


def evaluate_compose_and_containers(
    manifest: DeploymentManifest,
    expected: ExpectedStorageConfig,
    containers: list[dict[str, Any]],
    *,
    active_generation: dict[str, Any] | None = None,
    compose_config_runner: Callable[[ComposeGroupSpec, dict[str, str]], dict[str, Any]]
    | None = None,
) -> tuple[dict[str, Any], list[DiagnosticFinding]]:
    findings: list[DiagnosticFinding] = []
    report: dict[str, Any] = {"groups": {}, "containers": {}}

    by_service: dict[str, list[dict[str, Any]]] = {}
    for container in containers:
        labels = container.get("Config", {}).get("Labels") or {}
        if labels.get("com.docker.compose.project") != manifest.compose_project:
            continue
        svc = labels.get("com.docker.compose.service")
        if svc:
            by_service.setdefault(svc, []).append(container)

    candidate_by_service: dict[str, dict[str, str]] = {}
    source_map_by_service: dict[str, dict[str, str]] = {}
    group_by_service: dict[str, ComposeGroupSpec] = {}

    for group in manifest.compose_groups:
        missing_vars: list[str] = []
        for var_name, var_val in group.required_env_vars.items():
            if not var_val or not Path(var_val).exists():
                missing_vars.append(var_name)
                findings.append(
                    DiagnosticFinding(
                        category="dependency_unavailable",
                        service=f"compose:{group.name}",
                        field=var_name,
                        expected=var_val or "<set>",
                        message=f"Required Compose interpolation variable/path {var_name} is missing",
                        next_step="Verify deployment-manifest.json required_env_vars path exists before recreating workers",
                    )
                )

        missing_compose_files = [
            str(cf)
            for cf in group.compose_files
            if not cf.is_file() and cf.name != "workers-restart.override.yml"
        ]
        for missing_cf in missing_compose_files:
            findings.append(
                DiagnosticFinding(
                    category="dependency_unavailable",
                    service=f"compose:{group.name}",
                    field="compose_file",
                    source_file=missing_cf,
                    message=f"Registered Compose file is missing: {missing_cf}",
                    next_step="Check deployment-manifest.json compose_files paths",
                )
            )

        _, env_sources = _merge_env_files(group.env_files, group.required_env_vars)
        rendered_services, render_err = (
            (None, "missing_required_env_vars")
            if missing_vars or missing_compose_files
            else _resolve_compose_group_config(
                manifest, group, compose_config_runner=compose_config_runner
            )
        )
        if render_err is not None and not missing_vars and not missing_compose_files:
            findings.append(
                DiagnosticFinding(
                    category="dependency_unavailable",
                    service=f"compose:{group.name}",
                    field="compose_config",
                    message=f"Failed to expand Compose group {group.name}: {render_err}",
                    next_step="Inspect Compose files and --env-file entries for this group",
                )
            )

        report["groups"][group.name] = {
            "services": list(group.services),
            "compose_files": [str(p) for p in group.compose_files],
            "env_files": [str(p) for p in group.env_files],
            "expanded": rendered_services is not None,
            "error": render_err,
        }
        if rendered_services is not None:
            for svc in group.services:
                group_by_service[svc] = group
                svc_cfg = rendered_services.get(svc)
                if isinstance(svc_cfg, dict):
                    candidate_by_service[svc] = _compose_env_to_dict(
                        svc_cfg.get("environment")
                    )
                    source_map_by_service[svc] = env_sources

    gen_published_at = (
        _parse_iso_utc(active_generation.get("published_at"))
        if isinstance(active_generation, dict)
        else None
    )

    for infra_svc in manifest_base_infra_services(manifest):
        matches = by_service.get(infra_svc, [])
        if not matches:
            findings.append(
                DiagnosticFinding(
                    category="dependency_unavailable",
                    service=infra_svc,
                    field="container_status",
                    expected="running",
                    running="missing",
                    message=f"Base infrastructure container {infra_svc} is missing",
                    next_step="Start base infrastructure containers using the registered infra compose group",
                )
            )
            report["containers"][infra_svc] = {"status": "missing"}
            continue
        c = matches[0]
        status = c.get("State", {}).get("Status")
        health = (c.get("State", {}).get("Health") or {}).get("Status")
        restart_policy = (c.get("HostConfig", {}).get("RestartPolicy") or {}).get(
            "Name", ""
        )
        report["containers"][infra_svc] = {
            "status": status,
            "health": health,
            "restart_policy": restart_policy,
            "started_at": c.get("State", {}).get("StartedAt"),
        }
        if status != "running" or (health is not None and health != "healthy"):
            findings.append(
                DiagnosticFinding(
                    category="dependency_unavailable",
                    service=infra_svc,
                    field="container_status",
                    expected="running/healthy",
                    running=f"{status}/{health}",
                    message=f"Base infrastructure container {infra_svc} is not healthy",
                    next_step=f"Inspect docker logs for {infra_svc}",
                )
            )
        if restart_policy not in {"unless-stopped", "always"}:
            findings.append(
                DiagnosticFinding(
                    category="dependency_unavailable",
                    service=infra_svc,
                    field="RestartPolicy",
                    expected="unless-stopped",
                    running=restart_policy or "no",
                    message=f"Base infrastructure container {infra_svc} lacks cold-boot auto-restart policy",
                    next_step="Apply infra.yml restart: unless-stopped via --install-host-guard / --ensure-channels",
                )
            )

    expected_worker_env = expected.worker_container_env()
    for svc in ALL_MANAGED_WORKERS:
        matches = by_service.get(svc, [])
        if len(matches) != 1:
            findings.append(
                DiagnosticFinding(
                    category="dependency_unavailable"
                    if not matches
                    else "scope_mismatch",
                    service=svc,
                    field="container_count",
                    expected="1",
                    running=str(len(matches)),
                    message=(
                        f"Managed worker {svc} is missing"
                        if not matches
                        else f"Duplicate containers detected for {svc}"
                    ),
                    next_step="Verify primary Compose workers before running maintenance",
                )
            )
            report["containers"][svc] = {
                "status": "missing" if not matches else "duplicate"
            }
            continue

        c = matches[0]
        status = c.get("State", {}).get("Status")
        health = (c.get("State", {}).get("Health") or {}).get("Status")
        started_at_str = c.get("State", {}).get("StartedAt")
        restart_policy = (c.get("HostConfig", {}).get("RestartPolicy") or {}).get(
            "Name", ""
        )
        running_env = _container_env_dict(c)
        candidate_env = candidate_by_service.get(svc)
        src_map = source_map_by_service.get(svc, {})

        if svc == RECOVERY_WORKER:
            for forbidden in WORKER_FORBIDDEN_RECOVERY_STORAGE_KEYS:
                if running_env.get(forbidden):
                    findings.append(
                        DiagnosticFinding(
                            category="identity_drift",
                            service=svc,
                            field=forbidden,
                            expected="<unset>",
                            running="<set>",
                            source_file="running-container",
                            message="celery-worker-jobs-recovery must not inherit storage credentials or endpoints",
                            next_step="Recreate celery-worker-jobs-recovery without *celery-env",
                        )
                    )
                if candidate_env is not None and candidate_env.get(forbidden):
                    findings.append(
                        DiagnosticFinding(
                            category="identity_drift",
                            service=svc,
                            field=forbidden,
                            expected="<unset>",
                            candidate="<set>",
                            source_file=src_map.get(forbidden, "docker-compose.yml"),
                            message="Candidate config grants storage variables to celery-worker-jobs-recovery",
                            next_step="Remove *celery-env inheritance from celery-worker-jobs-recovery",
                        )
                    )
        else:
            for key, exp_val in expected_worker_env.items():
                lookup_src_key = "S3_ENDPOINT_DOCKER" if key == "S3_ENDPOINT" else key
                source_file = src_map.get(lookup_src_key)
                if source_file is None:
                    source_file = (
                        "docker-compose.yml:default"
                        if candidate_env is not None and key in candidate_env
                        else "unknown"
                    )
                cand_val = candidate_env.get(key) if candidate_env is not None else None
                run_val = running_env.get(key)
                if key == "S3_USE_SSL":
                    if run_val is None:
                        run_val = "false"
                    if candidate_env is not None and cand_val is None:
                        cand_val = "false"
                if key == "ML_BACKEND_STORAGE_HOST":
                    if run_val is None:
                        run_val = ""
                    if candidate_env is not None and cand_val is None:
                        cand_val = ""
                if candidate_env is not None:
                    _compare_env_field(
                        findings,
                        service=svc,
                        field_name=key,
                        expected_val=exp_val,
                        candidate_val=cand_val,
                        running_val=run_val,
                        source_file=source_file,
                        is_bool=(key == "S3_USE_SSL"),
                    )
                else:
                    _compare_env_field(
                        findings,
                        service=svc,
                        field_name=key,
                        expected_val=exp_val,
                        candidate_val=exp_val,
                        running_val=run_val,
                        source_file="running-container",
                        is_bool=(key == "S3_USE_SSL"),
                    )

        if status != "running" or (health is not None and health != "healthy"):
            findings.append(
                DiagnosticFinding(
                    category="dependency_unavailable",
                    service=svc,
                    field="container_status",
                    expected="running/healthy",
                    running=f"{status}/{health}",
                    message=f"Managed worker {svc} is not healthy",
                    next_step=f"Inspect docker logs for {svc}",
                )
            )
        if restart_policy not in {"unless-stopped", "always"}:
            findings.append(
                DiagnosticFinding(
                    category="dependency_unavailable",
                    service=svc,
                    field="RestartPolicy",
                    expected="unless-stopped",
                    running=restart_policy or "no",
                    message=f"Managed worker {svc} lacks cold-boot auto-restart policy",
                    next_step="Apply workers-restart.override.yml via --repair-storage-config or --ensure-channels",
                )
            )
        if svc in STORAGE_CONSUMING_WORKERS and gen_published_at is not None:
            started_dt = _parse_iso_utc(started_at_str)
            if started_dt is None or started_dt < gen_published_at:
                findings.append(
                    DiagnosticFinding(
                        category="identity_drift",
                        service=svc,
                        field="StartedAt",
                        expected=f">= {active_generation.get('published_at')}",
                        running=started_at_str,
                        source_file="running-container",
                        message=(
                            f"Storage worker {svc} started before active storage config generation; "
                            "in-memory storage_service.client may hold stale settings"
                        ),
                        next_step="Recreate affected workers via --repair-storage-config",
                    )
                )

        report["containers"][svc] = {
            "id": c.get("Id"),
            "status": status,
            "health": health,
            "started_at": started_at_str,
            "restart_policy": restart_policy,
            "candidate_storage": (
                {k: candidate_env.get(k) for k in WORKER_STORAGE_KEYS}
                if candidate_env is not None and svc != RECOVERY_WORKER
                else None
            ),
            "running_storage": (
                {k: running_env.get(k) for k in WORKER_STORAGE_KEYS}
                if svc != RECOVERY_WORKER
                else {}
            ),
        }

    return report, findings


def parse_socket_unit_file(path: Path) -> dict[str, Any]:
    result: dict[str, Any] = {
        "exists": path.is_file(),
        "listen_streams": [],
        "free_bind": False,
    }
    if not path.is_file():
        return result
    section = ""
    for raw_line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or line.startswith(";"):
            continue
        if line.startswith("[") and line.endswith("]"):
            section = line[1:-1].strip()
            continue
        if section != "Socket" or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip()
        if k == "ListenStream":
            result["listen_streams"].append(v)
        elif k == "FreeBind":
            result["free_bind"] = v.lower() in {"yes", "true", "1"}
    return result


def default_local_interface_ips() -> set[str]:
    ips: set[str] = set()
    try:
        out = subprocess.check_output(
            ["ip", "-j", "addr", "show"],
            text=True,
            stderr=subprocess.PIPE,
            timeout=5,
        )
        for iface in json.loads(out):
            for info in iface.get("addr_info") or []:
                local = info.get("local")
                if isinstance(local, str):
                    ips.add(local)
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return ips


def default_listening_sockets() -> dict[str, list[str]]:
    """Return mapping of 'ip:port' -> list of process names owning TCP LISTEN sockets."""
    owners: dict[str, list[str]] = {}
    try:
        out = subprocess.check_output(
            ["ss", "-ltnpH"],
            text=True,
            stderr=subprocess.PIPE,
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return owners
    for line in out.splitlines():
        parts = line.split()
        if len(parts) < 5:
            continue
        local_addr = parts[3]
        proc_col = " ".join(parts[5:]) if len(parts) > 5 else ""
        names = re.findall(r'"([^"]+)"', proc_col)
        owners.setdefault(local_addr, []).extend(names or ["unknown"])
    return owners


def default_http_probe(url: str, timeout: float = 4.0) -> tuple[bool, int | None, str]:
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        req = urllib.request.Request(url, method="GET")
        with opener.open(req, timeout=timeout) as resp:
            return (200 <= resp.status < 300), resp.status, ""
    except urllib.error.HTTPError as exc:
        return False, exc.code, f"http_{exc.code}"
    except (OSError, urllib.error.URLError) as exc:
        return False, None, type(exc).__name__


def default_check_linger() -> str:
    user = os.environ.get("USER") or ""
    cmd = ["loginctl", "show-user"]
    if user:
        cmd.append(user)
    cmd.extend(["-p", "Linger", "--value"])
    try:
        return subprocess.check_output(
            cmd, text=True, stderr=subprocess.PIPE, timeout=5
        ).strip()
    except (OSError, subprocess.SubprocessError):
        return "unknown"


def evaluate_channels_and_cold_boot(
    manifest: DeploymentManifest,
    *,
    linger_reader: Callable[[], str] | None = None,
    unit_state_reader: Callable[[str], dict[str, str]] | None = None,
    local_ips_reader: Callable[[], set[str]] | None = None,
    listeners_reader: Callable[[], dict[str, list[str]]] | None = None,
    http_probe: Callable[[str], tuple[bool, int | None, str]] | None = None,
) -> tuple[dict[str, Any], list[DiagnosticFinding]]:
    """Two-step channel readiness & cold-boot checks.

    Step 1: verify kernel assigned the target listen IP to a local interface and
    systemd owns the listener (no unknown process conflict, no 0.0.0.0 widening).
    Step 2: issue a real HTTP health check through the forwarded address so
    systemd-socket-proxyd TCP accept before MinIO readiness never false-passes.
    """
    findings: list[DiagnosticFinding] = []
    linger = (linger_reader or default_check_linger)()
    if linger != "yes":
        findings.append(
            DiagnosticFinding(
                category="dependency_unavailable",
                service="systemd-user",
                field="Linger",
                expected="yes",
                running=linger,
                message="User systemd Linger is not enabled; services will not recover on headless reboot",
                next_step="Run loginctl enable-linger $USER",
            )
        )

    local_ips = (local_ips_reader or default_local_interface_ips)()
    listeners = (listeners_reader or default_listening_sockets)()
    probe_fn = http_probe or default_http_probe

    def default_unit_state(unit: str) -> dict[str, str]:
        try:
            out = subprocess.check_output(
                [
                    "systemctl",
                    "--user",
                    "show",
                    unit,
                    "-p",
                    "UnitFileState",
                    "-p",
                    "ActiveState",
                    "-p",
                    "SubState",
                    "--no-pager",
                ],
                text=True,
                stderr=subprocess.PIPE,
                timeout=5,
            )
        except (OSError, subprocess.SubprocessError):
            return {"UnitFileState": "unknown", "ActiveState": "unknown"}
        info: dict[str, str] = {}
        for line in out.splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                info[k] = v
        return info

    state_fn = unit_state_reader or default_unit_state
    sockets_report: dict[str, Any] = {}

    for sock in manifest.bridge_sockets:
        if not sock.enabled:
            sockets_report[sock.name] = {"enabled": False, "skipped": True}
            continue
        unit_file = manifest.systemd_user_dir / sock.name
        parsed_unit = parse_socket_unit_file(unit_file)
        unit_state = state_fn(sock.name)
        unit_file_state = unit_state.get("UnitFileState", "unknown")
        active_state = unit_state.get("ActiveState", "unknown")

        user_disabled = unit_file_state in {"disabled", "masked"}
        ip_assigned = sock.listen_host in local_ips
        listen_owners = listeners.get(sock.listen_address, [])
        known_systemd_owner = any(name.startswith("systemd") for name in listen_owners)
        unknown_conflict = bool(listen_owners) and not known_systemd_owner
        widened_to_wildcard = any(
            stream.startswith("0.0.0.0:")
            or stream.startswith("[::]:")
            or ":" not in stream
            for stream in parsed_unit["listen_streams"]
        )

        http_ok_flag: bool | None = None
        http_status: int | None = None
        http_err = ""
        if ip_assigned and known_systemd_owner and sock.health_path:
            http_ok_flag, http_status, http_err = probe_fn(
                f"http://{sock.listen_address}{sock.health_path}"
            )

        sockets_report[sock.name] = {
            "required": sock.required,
            "listen_address": sock.listen_address,
            "backend_address": sock.backend_address,
            "unit_file_exists": parsed_unit["exists"],
            "free_bind": parsed_unit["free_bind"],
            "unit_file_state": unit_file_state,
            "active_state": active_state,
            "ip_assigned": ip_assigned,
            "listener_owners": listen_owners,
            "http_ready": http_ok_flag,
            "http_status": http_status,
            "http_error": http_err or None,
        }

        if not parsed_unit["exists"]:
            if sock.required:
                findings.append(
                    DiagnosticFinding(
                        category="dependency_unavailable",
                        service=sock.name,
                        field="unit_file",
                        message=f"Required storage bridge socket unit missing: {unit_file}",
                        next_step="Install bridge socket templates via --install-host-guard",
                    )
                )
            continue

        if (
            widened_to_wildcard
            or sock.listen_address not in parsed_unit["listen_streams"]
        ):
            findings.append(
                DiagnosticFinding(
                    category="identity_drift"
                    if sock.required
                    else "dependency_unavailable",
                    service=sock.name,
                    field="ListenStream",
                    expected=sock.listen_address,
                    candidate=", ".join(parsed_unit["listen_streams"]) or "<empty>",
                    source_file=str(unit_file),
                    message="Bridge socket ListenStream does not match registered fixed address",
                    next_step="Restore exact fixed ListenStream via --install-host-guard (never widen to 0.0.0.0)",
                )
            )

        if not parsed_unit["free_bind"]:
            findings.append(
                DiagnosticFinding(
                    category="dependency_unavailable",
                    service=sock.name,
                    field="FreeBind",
                    expected="yes",
                    candidate="no",
                    source_file=str(unit_file),
                    message=f"Bridge socket {sock.name} lacks FreeBind=yes and can fail on cold boot",
                    next_step="Install FreeBind=yes socket template via --install-host-guard",
                )
            )

        if user_disabled:
            if sock.required:
                findings.append(
                    DiagnosticFinding(
                        category="dependency_unavailable",
                        service=sock.name,
                        field="UnitFileState",
                        expected="enabled",
                        running=unit_file_state,
                        message=f"Required bridge socket {sock.name} is explicitly {unit_file_state}; automatic recovery halted",
                        next_step=f"Re-enable with systemctl --user enable --now {sock.name} if intended",
                    )
                )
            continue

        if unknown_conflict:
            findings.append(
                DiagnosticFinding(
                    category="dependency_unavailable",
                    service=sock.name,
                    field="port_conflict",
                    expected="systemd-socket-proxyd",
                    running=", ".join(listen_owners),
                    message=f"Port {sock.listen_address} is occupied by unknown process; refusing to kill or widen bind",
                    next_step=f"Inspect process holding {sock.listen_address} manually",
                )
            )
            continue

        if not ip_assigned:
            if sock.required:
                findings.append(
                    DiagnosticFinding(
                        category="dependency_unavailable",
                        service=sock.name,
                        field="local_ip",
                        expected=sock.listen_host,
                        running="unassigned",
                        message=f"Target IP {sock.listen_host} is not yet assigned to a local interface",
                        next_step="Wait for docker0 / network interface to come up; do not re-address storage",
                    )
                )
            continue

        if active_state != "active" or not known_systemd_owner:
            if sock.required:
                findings.append(
                    DiagnosticFinding(
                        category="dependency_unavailable",
                        service=sock.name,
                        field="ActiveState",
                        expected="active",
                        running=active_state,
                        message=f"Required bridge socket {sock.name} is not actively listening",
                        next_step=f"Run --ensure-channels or systemctl --user start {sock.name}",
                    )
                )
            continue

        if sock.health_path and http_ok_flag is False:
            if sock.required:
                findings.append(
                    DiagnosticFinding(
                        category="dependency_unavailable",
                        service=sock.name,
                        field="backend_http_health",
                        expected=f"200 {sock.health_path}",
                        running=http_err or str(http_status),
                        message=(
                            f"Bridge socket {sock.name} accepted TCP but backend {sock.backend_address} "
                            f"failed real HTTP health check ({http_err or http_status})"
                        ),
                        next_step="Ensure backend service (e.g. MinIO) is healthy before proceeding",
                    )
                )

    return {"linger": linger, "sockets": sockets_report}, findings


def read_active_generation(manifest: DeploymentManifest) -> dict[str, Any] | None:
    meta_path = manifest.current_generation_link / "manifest.json"
    if not meta_path.is_file():
        return None
    try:
        return json.loads(meta_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _atomic_write_text(path: Path, content: str, *, mode: int = 0o600) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp_name, mode)
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _atomic_symlink(target: Path, link_path: Path) -> None:
    link_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_link = (
        link_path.parent / f".{link_path.name}.tmp.{os.getpid()}.{time.time_ns()}"
    )
    try:
        os.symlink(str(target), str(tmp_link))
        os.replace(tmp_link, link_path)
    except BaseException:
        try:
            os.unlink(tmp_link)
        except OSError:
            pass
        raise


def _format_env_file(header: str, values: dict[str, str]) -> str:
    lines = [f"# {header}"]
    for k, v in values.items():
        lines.append(f"{k}={v}")
    return "\n".join(lines) + "\n"


def render_workers_restart_override_yml(*, shared_network: str | None = None) -> str:
    lines = [
        "# Managed by primary_dev_storage_guard.py — cold-boot auto-restart for primary dev workers.",
        "# GPU inference plugins remain restart: no and are not included here.",
        "services:",
    ]
    for svc in ALL_MANAGED_WORKERS:
        lines.append(f"  {svc}:")
        lines.append('    restart: "unless-stopped"')
    if shared_network:
        lines.extend(
            [
                "networks:",
                "  default:",
                "    external: true",
                f"    name: {shared_network}",
            ]
        )
    return "\n".join(lines) + "\n"


def render_storage_guard_dropin(env_file_path: Path) -> str:
    return (
        "# Managed by primary_dev_storage_guard.py\n"
        "[Unit]\n"
        "StartLimitIntervalSec=0\n"
        "\n"
        "[Service]\n"
        "RestartSec=10s\n"
        f"ExecStartPre=/usr/bin/test -s {env_file_path}\n"
        f"EnvironmentFile={env_file_path}\n"
    )


def strip_duplicate_storage_keys_from_env_file(
    path: Path, keys_to_remove: set[str]
) -> bool:
    """Remove only specified non-secret storage keys from a local runtime env file, preserving secrets."""
    if not path.is_file():
        return False
    original = path.read_text(encoding="utf-8", errors="replace")
    kept: list[str] = []
    changed = False
    for line in original.splitlines():
        stripped = line.strip()
        if stripped and not stripped.startswith("#") and "=" in stripped:
            key = stripped.split("=", 1)[0].strip()
            if key in keys_to_remove:
                changed = True
                continue
        kept.append(line)
    if changed:
        mode = path.stat().st_mode & 0o777
        _atomic_write_text(path, "\n".join(kept) + ("\n" if kept else ""), mode=mode)
    return changed


def _strip_duplicate_storage_from_dropin(path: Path, keys_to_remove: set[str]) -> bool:
    """Remove duplicate storage Environment= lines from legacy drop-in; delete if empty."""
    if not path.is_file():
        return False
    original = path.read_text(encoding="utf-8", errors="replace")
    kept: list[str] = []
    changed = False
    has_non_header_directive = False
    for line in original.splitlines():
        stripped = line.strip()
        if stripped.startswith("Environment="):
            val = stripped.split("=", 1)[1].strip()
            pairs = _parse_systemd_environment_tokens(val)
            if pairs and all(k in keys_to_remove for k, _ in pairs):
                changed = True
                continue
        if stripped and not stripped.startswith("#") and not stripped.startswith("["):
            has_non_header_directive = True
        kept.append(line)
    if not changed:
        return False
    if not has_non_header_directive:
        path.unlink()
    else:
        mode = path.stat().st_mode & 0o777
        _atomic_write_text(path, "\n".join(kept) + "\n", mode=mode)
    return True


def publish_storage_config_generation(
    manifest: DeploymentManifest,
    expected: ExpectedStorageConfig,
    *,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Atomically create a non-secret config generation, backup old managed files, and switch symlink."""
    ts = now or datetime.now(timezone.utc)
    published_at = ts.isoformat().replace("+00:00", "Z")
    gen_id = f"{ts.strftime('%Y%m%dT%H%M%SZ')}-{expected.fingerprint()[:12]}"
    gen_dir = manifest.generations_dir / gen_id
    backup_dir = manifest.backups_dir / ts.strftime("%Y%m%dT%H%M%SZ")
    backup_dir.mkdir(parents=True, exist_ok=True, mode=0o700)

    backed_up: list[str] = []
    backup_candidates = [
        manifest.runtime_dir / "api.env",
        manifest.runtime_dir / "workers.env",
        manifest.runtime_dir / "assets-source" / "server.env",
    ]
    for unit in manifest.managed_units:
        dropin_dir = manifest.systemd_user_dir / f"{unit}.d"
        if dropin_dir.is_dir():
            backup_candidates.extend(sorted(dropin_dir.glob("*.conf")))
    for src in backup_candidates:
        if src.is_file():
            rel_name = str(src).lstrip("/").replace("/", "__")
            dst = backup_dir / rel_name
            shutil.copy2(src, dst)
            os.chmod(dst, 0o600)
            backed_up.append(str(src))

    manifest.generations_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    staging = Path(
        tempfile.mkdtemp(prefix=f".gen-{gen_id}.", dir=str(manifest.generations_dir))
    )
    os.chmod(staging, 0o700)
    try:
        files_content = {
            "api.storage.env": _format_env_file(
                f"Generation {gen_id} API storage identity (non-secret)",
                expected.api_env(),
            ),
            "assets-source.storage.env": _format_env_file(
                f"Generation {gen_id} storage-gateway identity (non-secret)",
                expected.assets_source_env(),
            ),
            "web.storage.env": _format_env_file(
                f"Generation {gen_id} Web proxy target (non-secret)",
                expected.web_env(),
            ),
            "workers.storage.env": _format_env_file(
                f"Generation {gen_id} Compose worker storage identity (non-secret)",
                expected.workers_compose_env(),
            ),
        }
        file_hashes: dict[str, str] = {}
        for filename, content in files_content.items():
            _atomic_write_text(staging / filename, content, mode=0o600)
            file_hashes[filename] = hashlib.sha256(content.encode("utf-8")).hexdigest()

        meta = {
            "generation_id": gen_id,
            "published_at": published_at,
            "guard_version": GUARD_VERSION,
            "database_name": expected.database_name,
            "location_id": expected.location_id,
            "config_revision": expected.config_revision,
            "gate_revision": expected.gate_revision,
            "fingerprint": expected.fingerprint(),
            "files": file_hashes,
            "backup_dir": str(backup_dir),
            "backed_up_count": len(backed_up),
        }
        _atomic_write_text(
            staging / "manifest.json",
            json.dumps(meta, indent=2, ensure_ascii=False) + "\n",
            mode=0o600,
        )
        if gen_dir.exists():
            existing_meta = json.loads(
                (gen_dir / "manifest.json").read_text(encoding="utf-8")
            )
            if existing_meta.get("fingerprint") == expected.fingerprint():
                shutil.rmtree(staging)
                meta = existing_meta
            else:
                gen_id = f"{gen_id}-{time.time_ns() % 10000}"
                gen_dir = manifest.generations_dir / gen_id
                meta["generation_id"] = gen_id
                _atomic_write_text(
                    staging / "manifest.json",
                    json.dumps(meta, indent=2, ensure_ascii=False) + "\n",
                    mode=0o600,
                )
                os.replace(staging, gen_dir)
        else:
            os.replace(staging, gen_dir)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise

    _atomic_symlink(gen_dir, manifest.current_generation_link)

    _atomic_write_text(
        manifest.storage_guard_dir / "workers-restart.override.yml",
        render_workers_restart_override_yml(shared_network=manifest.shared_network),
        mode=0o644,
    )

    unit_env_file_map = {
        "yoao-development-api.service": manifest.current_generation_link
        / "api.storage.env",
        "yoao-development-assets-source.service": (
            manifest.current_generation_link / "assets-source.storage.env"
        ),
        "yoao-development-web.service": manifest.current_generation_link
        / "web.storage.env",
    }
    for unit, env_path in unit_env_file_map.items():
        if unit not in manifest.managed_units:
            continue
        dropin_dir = manifest.systemd_user_dir / f"{unit}.d"
        dropin_dir.mkdir(parents=True, exist_ok=True)
        _atomic_write_text(
            dropin_dir / STORAGE_GUARD_DROPIN_NAME,
            render_storage_guard_dropin(env_path),
            mode=0o644,
        )

    cleaned: list[str] = []
    if strip_duplicate_storage_keys_from_env_file(
        manifest.runtime_dir / "api.env", set(API_STORAGE_KEYS)
    ):
        cleaned.append(str(manifest.runtime_dir / "api.env"))
    if strip_duplicate_storage_keys_from_env_file(
        manifest.runtime_dir / "workers.env",
        {"S3_ENDPOINT_DOCKER", *WORKER_STORAGE_KEYS},
    ):
        cleaned.append(str(manifest.runtime_dir / "workers.env"))
    if strip_duplicate_storage_keys_from_env_file(
        manifest.runtime_dir / "assets-source" / "server.env",
        set(ASSETS_SOURCE_STORAGE_KEYS),
    ):
        cleaned.append(str(manifest.runtime_dir / "assets-source" / "server.env"))

    for unit, keys in (
        ("yoao-development-api.service", set(API_STORAGE_KEYS)),
        ("yoao-development-web.service", set(WEB_STORAGE_KEYS)),
        ("yoao-development-assets-source.service", set(ASSETS_SOURCE_STORAGE_KEYS)),
    ):
        dropin_dir = manifest.systemd_user_dir / f"{unit}.d"
        if not dropin_dir.is_dir():
            continue
        for conf in sorted(dropin_dir.glob("*.conf")):
            if conf.name == STORAGE_GUARD_DROPIN_NAME:
                continue
            if _strip_duplicate_storage_from_dropin(conf, keys):
                cleaned.append(str(conf))

    meta["cleaned_duplicate_sources"] = cleaned
    return meta


def rollback_storage_config_generation(
    manifest: DeploymentManifest,
    expected: ExpectedStorageConfig,
    target_generation_id: str,
) -> dict[str, Any]:
    """Safely switch `current` back to an older generation ONLY if it still matches current DB identity."""
    if not _SAFE_GENERATION_ID.fullmatch(target_generation_id):
        raise ValueError("Invalid target generation ID")
    target_dir = manifest.generations_dir / target_generation_id
    meta_path = target_dir / "manifest.json"
    if not meta_path.is_file():
        raise FileNotFoundError(f"Generation not found: {target_generation_id}")
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    if (
        meta.get("database_name") != expected.database_name
        or meta.get("location_id") != expected.location_id
        or meta.get("config_revision") != expected.config_revision
        or meta.get("fingerprint") != expected.fingerprint()
    ):
        raise RuntimeError(
            "Rollback refused: target generation no longer matches current database storage identity or manifest"
        )
    for filename, expected_hash in (meta.get("files") or {}).items():
        file_path = target_dir / filename
        if not file_path.is_file():
            raise RuntimeError(f"Rollback refused: missing generation file {filename}")
        actual_hash = hashlib.sha256(file_path.read_bytes()).hexdigest()
        if actual_hash != expected_hash:
            raise RuntimeError(
                f"Rollback refused: corrupted generation file {filename}"
            )
    _atomic_symlink(target_dir, manifest.current_generation_link)
    return meta


def ensure_infra_restart_policy_override(infra_yml_path: Path) -> bool:
    """Ensure local development-runtime/infra.yml sets restart: unless-stopped on base infra services."""
    if not infra_yml_path.is_file():
        return False
    text = infra_yml_path.read_text(encoding="utf-8")
    lines = text.splitlines()
    out: list[str] = []
    current_service: str | None = None
    in_services = False
    service_has_restart: dict[str, bool] = {}

    for line in lines:
        if line.startswith("services:"):
            in_services = True
            current_service = None
            continue
        if in_services and line and not line.startswith(" "):
            in_services = False
            current_service = None
            continue
        if in_services:
            m = re.match(r"^  ([a-zA-Z0-9_-]+):\s*$", line)
            if m:
                current_service = m.group(1)
                service_has_restart.setdefault(current_service, False)
            elif current_service and re.match(r"^    restart:\s*", line):
                service_has_restart[current_service] = True

    changed = False
    in_services = False
    for line in lines:
        out.append(line)
        if line.startswith("services:"):
            in_services = True
            continue
        if in_services and line and not line.startswith(" "):
            in_services = False
            continue
        if in_services:
            m = re.match(r"^  ([a-zA-Z0-9_-]+):\s*$", line)
            if m:
                svc = m.group(1)
                if svc in (
                    *ALL_BASE_INFRA_SERVICES,
                    *OPTIONAL_INFRA_SERVICES,
                ) and not service_has_restart.get(svc):
                    out.append('    restart: "unless-stopped"')
                    changed = True

    if changed:
        mode = infra_yml_path.stat().st_mode & 0o777
        _atomic_write_text(infra_yml_path, "\n".join(out) + "\n", mode=mode)
    return changed


def render_bridge_socket_unit(sock: BridgeSocketSpec) -> str:
    return (
        "[Unit]\n"
        f"Description=YOAO managed bridge socket ({sock.name})\n"
        "\n"
        "[Socket]\n"
        f"ListenStream={sock.listen_address}\n"
        "FreeBind=yes\n"
        "\n"
        "[Install]\n"
        "WantedBy=sockets.target\n"
    )


def render_bridge_service_unit(sock: BridgeSocketSpec) -> str:
    return (
        "[Unit]\n"
        f"Description=Forward {sock.listen_address} to {sock.backend_address}\n"
        "\n"
        "[Service]\n"
        f"ExecStart=/lib/systemd/systemd-socket-proxyd {sock.backend_address}\n"
        "NoNewPrivileges=yes\n"
    )


def install_bridge_socket_units(manifest: DeploymentManifest) -> list[str]:
    """Install/update enabled bridge socket/service units with FreeBind=yes."""
    updated: list[str] = []
    manifest.systemd_user_dir.mkdir(parents=True, exist_ok=True)
    for sock in manifest.bridge_sockets:
        if not sock.enabled:
            continue
        socket_path = manifest.systemd_user_dir / sock.name
        service_name = sock.name.removesuffix(".socket") + ".service"
        service_path = manifest.systemd_user_dir / service_name
        socket_content = render_bridge_socket_unit(sock)
        service_content = render_bridge_service_unit(sock)
        if (
            not socket_path.is_file()
            or socket_path.read_text(encoding="utf-8") != socket_content
        ):
            _atomic_write_text(socket_path, socket_content, mode=0o644)
            updated.append(str(socket_path))
        if (
            not service_path.is_file()
            or service_path.read_text(encoding="utf-8") != service_content
        ):
            _atomic_write_text(service_path, service_content, mode=0o644)
            updated.append(str(service_path))
    return updated


def _read_api_key(path: Path | None) -> tuple[str | None, DiagnosticFinding | None]:
    if path is None:
        return None, DiagnosticFinding(
            category="unverified",
            service="stock-verification",
            field="read_only_api_key_file",
            message="No read-only tasks:read API key file configured in deployment manifest",
            next_step="Create a 0600 file with a project read-only tasks:read API key and register it in deployment-manifest.json",
        )
    if not path.is_file():
        return None, DiagnosticFinding(
            category="unverified",
            service="stock-verification",
            field="read_only_api_key_file",
            source_file=str(path),
            message="Configured read-only API key file does not exist",
            next_step="Provision the 0600 read-only API key file before running stock verification",
        )
    mode = path.stat().st_mode & 0o777
    if mode & 0o077:
        return None, DiagnosticFinding(
            category="unverified",
            service="stock-verification",
            field="read_only_api_key_permissions",
            expected="0600",
            running=oct(mode),
            source_file=str(path),
            message="Read-only API key file permissions are too broad; require 0600",
            next_step=f"Run chmod 600 {path}",
        )
    token = path.read_text(encoding="utf-8").strip()
    if not token:
        return None, DiagnosticFinding(
            category="unverified",
            service="stock-verification",
            field="read_only_api_key_file",
            source_file=str(path),
            message="Read-only API key file is empty",
            next_step="Write a valid tasks:read API key into the 0600 file",
        )
    return token, None


def _default_http_fetch(
    url: str,
    *,
    headers: dict[str, str] | None = None,
    method: str = "GET",
    body: bytes | None = None,
    timeout: float = 20.0,
) -> tuple[int, dict[str, str], bytes]:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(url, data=body, headers=headers or {}, method=method)
    try:
        with opener.open(req, timeout=timeout) as resp:
            chunks: list[bytes] = []
            while True:
                buf = resp.read(65536)
                if not buf:
                    break
                chunks.append(buf)
            return (
                resp.status,
                {k.lower(): v for k, v in resp.headers.items()},
                b"".join(chunks),
            )
    except urllib.error.HTTPError as exc:
        data = exc.read() if exc.fp is not None else b""
        return exc.code, {k.lower(): v for k, v in exc.headers.items()}, data


def _extract_error_code(body: bytes) -> str:
    try:
        parsed = json.loads(body.decode("utf-8", errors="replace"))
    except ValueError:
        text = body.decode("utf-8", errors="replace")
        if "SignatureDoesNotMatch" in text:
            return "SignatureDoesNotMatch"
        if "AccessDenied" in text:
            return "AccessDenied"
        return ""
    if isinstance(parsed, dict):
        detail = parsed.get("detail")
        if isinstance(detail, dict) and isinstance(detail.get("code"), str):
            return detail["code"]
        if isinstance(parsed.get("code"), str):
            return parsed["code"]
    return ""


def verify_stock_data_readback(
    manifest: DeploymentManifest,
    expected: ExpectedStorageConfig,
    *,
    http_fetch: Callable[..., tuple[int, dict[str, str], bytes]] | None = None,
    worker_probe_runner: Callable[[str], tuple[bool, str]] | None = None,
    worker_containers: list[dict[str, Any]] | None = None,
    active_generation: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], list[DiagnosticFinding]]:
    """Verify stock originals, assets-source readiness, /minio browser proxy, workers, and optional ML probe.

    Never mutates sample baselines, never holds MinIO root credentials, and never
    replaces stock readback with temporary upload-and-read checks.
    """
    fetch = http_fetch or _default_http_fetch
    findings: list[DiagnosticFinding] = []
    results: dict[str, Any] = {
        "assets_source_health": None,
        "samples": [],
        "workers": {},
        "ml_probe": None,
    }

    try:
        gw_status, _, _ = fetch(
            f"{manifest.assets_source_base_url}/health", timeout=5.0
        )
        results["assets_source_health"] = {"ok": gw_status == 200, "status": gw_status}
        if gw_status != 200:
            findings.append(
                DiagnosticFinding(
                    category="dependency_unavailable",
                    service="yoao-development-assets-source.service",
                    field="health",
                    expected="200",
                    running=str(gw_status),
                    message="Storage gateway health check did not return 200",
                    next_step="Inspect yoao-development-assets-source.service logs",
                )
            )
    except OSError as exc:
        results["assets_source_health"] = {"ok": False, "error": type(exc).__name__}
        findings.append(
            DiagnosticFinding(
                category="dependency_unavailable",
                service="yoao-development-assets-source.service",
                field="health",
                expected="200",
                running=type(exc).__name__,
                message="Storage gateway is unreachable",
                next_step="Check yoao-development-assets-source.service status",
            )
        )

    if not manifest.verification_samples:
        findings.append(
            DiagnosticFinding(
                category="unverified",
                service="stock-verification",
                field="verification_samples",
                message="No stock verification samples registered in deployment manifest",
                next_step="Register at least one stock task sample (task_id, content_id, sha256, size_bytes) in deployment-manifest.json",
            )
        )
    api_key, key_finding = _read_api_key(manifest.read_only_api_key_file)
    if key_finding is not None:
        findings.append(key_finding)

    if api_key is not None and manifest.verification_samples:
        auth_headers = {"Authorization": f"Bearer {api_key}"}
        for sample in manifest.verification_samples:
            sample_res: dict[str, Any] = {
                "name": sample.name,
                "task_id": sample.task_id,
                "has_storage_ref": sample.has_storage_ref,
                "identity_ok": False,
                "original_ok": False,
                "browser_proxy_ok": None,
            }
            id_url = f"{manifest.api_base_url}/api/v1/files/tasks/{sample.task_id}/original-identity"
            try:
                status, _, body = fetch(id_url, headers=auth_headers, timeout=15.0)
            except OSError as exc:
                findings.append(
                    DiagnosticFinding(
                        category="dependency_unavailable",
                        service="yoao-development-api.service",
                        field=f"sample:{sample.name}:original-identity",
                        message=f"Failed to reach original-identity endpoint ({type(exc).__name__})",
                        next_step="Ensure API service is running and reachable",
                    )
                )
                results["samples"].append(sample_res)
                continue

            if status == 401:
                findings.append(
                    DiagnosticFinding(
                        category="unverified",
                        service="stock-verification",
                        field=f"sample:{sample.name}:api_key",
                        message="Read-only verification API key is expired or revoked (HTTP 401)",
                        next_step="Rotate the local 0600 tasks:read API key without altering storage config",
                    )
                )
                results["samples"].append(sample_res)
                continue
            if status == 403:
                code = _extract_error_code(body)
                if code in {
                    "insufficient_scope",
                    "api_key_authority_revoked",
                    "content_authority_revoked",
                    "",
                }:
                    findings.append(
                        DiagnosticFinding(
                            category="unverified",
                            service="stock-verification",
                            field=f"sample:{sample.name}:api_key",
                            message=f"Read-only verification API key lacks access or was revoked ({code or '403'})",
                            next_step="Verify the read-only API key has tasks:read scope for the sample project",
                        )
                    )
                else:
                    findings.append(
                        DiagnosticFinding(
                            category="access_denied",
                            service="storage",
                            field=f"sample:{sample.name}:original-identity",
                            message=f"Storage authorization failed ({code})",
                            next_step="Check MinIO/S3 credentials and bucket policy without rotating keys automatically",
                        )
                    )
                results["samples"].append(sample_res)
                continue
            if status == 404:
                findings.append(
                    DiagnosticFinding(
                        category="unverified",
                        service="stock-verification",
                        field=f"sample:{sample.name}:task",
                        message="Registered verification sample task no longer exists (HTTP 404)",
                        next_step="Manually update verification_samples in deployment-manifest.json",
                    )
                )
                results["samples"].append(sample_res)
                continue
            if status == 409:
                code = _extract_error_code(body)
                cat = (
                    "identity_drift"
                    if code
                    in {
                        "location_unavailable",
                        "media_owner_changed",
                        "content_binding_changed",
                    }
                    else "dependency_unavailable"
                )
                findings.append(
                    DiagnosticFinding(
                        category=cat,
                        service="yoao-development-api.service",
                        field=f"sample:{sample.name}:original-identity",
                        message=f"Original identity check rejected with HTTP 409 ({code or 'conflict'})",
                        next_step="Run --check to inspect storage identity drift across API, assets-source, and workers",
                    )
                )
                results["samples"].append(sample_res)
                continue
            if status != 200:
                findings.append(
                    DiagnosticFinding(
                        category="dependency_unavailable",
                        service="yoao-development-api.service",
                        field=f"sample:{sample.name}:original-identity",
                        running=str(status),
                        message=f"Unexpected HTTP {status} from original-identity",
                        next_step="Inspect API logs for details",
                    )
                )
                results["samples"].append(sample_res)
                continue

            try:
                id_payload = json.loads(body.decode("utf-8"))
            except ValueError:
                findings.append(
                    DiagnosticFinding(
                        category="unverified",
                        service="yoao-development-api.service",
                        field=f"sample:{sample.name}:original-identity",
                        message="Invalid JSON from original-identity",
                        next_step="Inspect API response",
                    )
                )
                results["samples"].append(sample_res)
                continue

            if (
                str(id_payload.get("content_id")) != sample.content_id
                or str(id_payload.get("sha256", "")).lower() != sample.sha256
                or int(id_payload.get("size_bytes", -1)) != sample.size_bytes
            ):
                findings.append(
                    DiagnosticFinding(
                        category="content_mismatch",
                        service="stock-verification",
                        field=f"sample:{sample.name}:metadata",
                        expected=f"content_id={sample.content_id}, size={sample.size_bytes}, sha256={sample.sha256[:12]}...",
                        running=(
                            f"content_id={id_payload.get('content_id')}, "
                            f"size={id_payload.get('size_bytes')}, "
                            f"sha256={str(id_payload.get('sha256', ''))[:12]}..."
                        ),
                        message="Stock sample metadata no longer matches registered baseline; refusing to auto-update baseline",
                        next_step="Verify whether the sample task was intentionally replaced and update deployment-manifest.json manually",
                    )
                )
                results["samples"].append(sample_res)
                continue
            sample_res["identity_ok"] = True

            dl_url = (
                f"{manifest.api_base_url}/api/v1/files/tasks/{sample.task_id}/original"
                f"?content_id={sample.content_id}&sha256={sample.sha256}"
            )
            try:
                dl_status, _, dl_body = fetch(
                    dl_url, headers=auth_headers, timeout=30.0
                )
            except OSError as exc:
                findings.append(
                    DiagnosticFinding(
                        category="dependency_unavailable",
                        service="yoao-development-api.service",
                        field=f"sample:{sample.name}:original",
                        message=f"Original download failed ({type(exc).__name__})",
                        next_step="Verify MinIO bridge and API connectivity",
                    )
                )
                results["samples"].append(sample_res)
                continue

            if dl_status == 200:
                actual_size = len(dl_body)
                actual_sha = hashlib.sha256(dl_body).hexdigest()
                if actual_size != sample.size_bytes or actual_sha != sample.sha256:
                    findings.append(
                        DiagnosticFinding(
                            category="content_mismatch",
                            service="storage",
                            field=f"sample:{sample.name}:original_bytes",
                            expected=f"size={sample.size_bytes}, sha256={sample.sha256[:12]}...",
                            running=f"size={actual_size}, sha256={actual_sha[:12]}...",
                            message="Downloaded original bytes or SHA-256 mismatch registered baseline",
                            next_step="Investigate object integrity; do not overwrite baseline digest",
                        )
                    )
                else:
                    sample_res["original_ok"] = True
            elif dl_status == 409:
                code = _extract_error_code(body=dl_body)
                cat = (
                    "content_mismatch"
                    if code in {"content_mismatch", "media_content_mismatch"}
                    else "identity_drift"
                )
                findings.append(
                    DiagnosticFinding(
                        category=cat,
                        service="storage",
                        field=f"sample:{sample.name}:original",
                        message=f"Original download returned HTTP 409 ({code or 'conflict'})",
                        next_step="Check storage endpoint identity across API and assets-source",
                    )
                )
            elif dl_status == 403:
                findings.append(
                    DiagnosticFinding(
                        category="access_denied",
                        service="storage",
                        field=f"sample:{sample.name}:original",
                        message=f"Original download rejected with HTTP 403 ({_extract_error_code(dl_body) or 'forbidden'})",
                        next_step="Check S3 access policy and credentials",
                    )
                )
            elif dl_status == 401:
                findings.append(
                    DiagnosticFinding(
                        category="unverified",
                        service="stock-verification",
                        field=f"sample:{sample.name}:api_key",
                        message="Read-only API key rejected during download (HTTP 401)",
                        next_step="Rotate the local 0600 tasks:read API key",
                    )
                )
            else:
                findings.append(
                    DiagnosticFinding(
                        category="dependency_unavailable",
                        service="storage",
                        field=f"sample:{sample.name}:original",
                        running=str(dl_status),
                        message=f"Original download failed with HTTP {dl_status}",
                        next_step="Inspect API and MinIO bridge health",
                    )
                )

            if sample.browser_proxy_mode:
                task_url = f"{manifest.api_base_url}/api/v1/tasks/{sample.task_id}"
                try:
                    t_status, _, t_body = fetch(
                        task_url, headers=auth_headers, timeout=15.0
                    )
                except OSError as exc:
                    t_status, t_body = 0, b""
                    findings.append(
                        DiagnosticFinding(
                            category="dependency_unavailable",
                            service="yoao-development-api.service",
                            field=f"sample:{sample.name}:browser_proxy_lookup",
                            message=f"Failed to query task metadata for browser proxy check ({type(exc).__name__})",
                            next_step="Check API reachability",
                        )
                    )
                if t_status == 200:
                    try:
                        task_data = json.loads(t_body.decode("utf-8"))
                    except ValueError:
                        task_data = {}
                    signed_url = (
                        task_data.get("thumbnail_url")
                        if sample.browser_proxy_mode == "thumbnail"
                        else task_data.get("file_url") or task_data.get("thumbnail_url")
                    )
                    if not isinstance(signed_url, str) or not signed_url:
                        findings.append(
                            DiagnosticFinding(
                                category="unverified",
                                service="yoao-development-web.service",
                                field=f"sample:{sample.name}:browser_proxy_url",
                                message=f"Task did not expose a {sample.browser_proxy_mode} presigned URL",
                                next_step="Select a stock sample with an existing browser-presigned derivative or update manifest",
                            )
                        )
                    elif expected.minio_public_url.startswith(
                        "/"
                    ) and not signed_url.startswith(
                        expected.minio_public_url.rstrip("/") + "/"
                    ):
                        findings.append(
                            DiagnosticFinding(
                                category="identity_drift",
                                service="yoao-development-api.service",
                                field="S3_PUBLIC_URL",
                                expected=f"{expected.minio_public_url.rstrip('/')}/...",
                                running=signed_url.split("?", 1)[0],
                                message="Browser presigned URL does not use expected relative proxy prefix",
                                next_step="Repair S3_PUBLIC_URL via --repair-storage-config",
                            )
                        )
                    else:
                        proxy_fetch_url = (
                            f"{manifest.web_base_url}{signed_url}"
                            if signed_url.startswith("/")
                            else signed_url
                        )
                        try:
                            p_status, _, p_body = fetch(proxy_fetch_url, timeout=20.0)
                        except OSError as exc:
                            findings.append(
                                DiagnosticFinding(
                                    category="dependency_unavailable",
                                    service="yoao-development-web.service",
                                    field=f"sample:{sample.name}:browser_proxy",
                                    message=f"Web /minio proxy request failed ({type(exc).__name__})",
                                    next_step="Verify yoao-development-web.service and MinIO bridge",
                                )
                            )
                            p_status, p_body = 0, b""
                        if p_status == 200:
                            p_size = len(p_body)
                            p_sha = hashlib.sha256(p_body).hexdigest()
                            if (
                                sample.browser_expected_size_bytes is not None
                                and p_size != sample.browser_expected_size_bytes
                            ) or (
                                sample.browser_expected_sha256 is not None
                                and p_sha != sample.browser_expected_sha256
                            ):
                                findings.append(
                                    DiagnosticFinding(
                                        category="content_mismatch",
                                        service="yoao-development-web.service",
                                        field=f"sample:{sample.name}:browser_proxy_bytes",
                                        expected=(
                                            f"size={sample.browser_expected_size_bytes}, "
                                            f"sha256={(sample.browser_expected_sha256 or '')[:12]}..."
                                        ),
                                        running=f"size={p_size}, sha256={p_sha[:12]}...",
                                        message="Web /minio proxy response bytes or SHA-256 mismatch baseline",
                                        next_step="Inspect proxied object integrity; do not overwrite baseline",
                                    )
                                )
                            else:
                                sample_res["browser_proxy_ok"] = True
                        elif p_status == 403:
                            code = _extract_error_code(p_body)
                            if code == "SignatureDoesNotMatch":
                                findings.append(
                                    DiagnosticFinding(
                                        category="identity_drift",
                                        service="yoao-development-web.service",
                                        field="S3_PROXY_TARGET",
                                        expected=expected.minio_proxy_target,
                                        message=(
                                            "Web /minio proxy returned 403 SignatureDoesNotMatch; "
                                            "Vite changeOrigin Host header mismatches API S3_ENDPOINT signature"
                                        ),
                                        next_step="Run --repair-storage-config to align S3_PROXY_TARGET with S3_ENDPOINT",
                                    )
                                )
                            else:
                                findings.append(
                                    DiagnosticFinding(
                                        category="access_denied",
                                        service="yoao-development-web.service",
                                        field=f"sample:{sample.name}:browser_proxy",
                                        message=f"Web /minio proxy returned HTTP 403 ({code or 'AccessDenied'})",
                                        next_step="Check S3 bucket read policy and presign clock/credentials",
                                    )
                                )
                        elif p_status > 0:
                            findings.append(
                                DiagnosticFinding(
                                    category="dependency_unavailable",
                                    service="yoao-development-web.service",
                                    field=f"sample:{sample.name}:browser_proxy",
                                    running=str(p_status),
                                    message=f"Web /minio proxy returned HTTP {p_status}",
                                    next_step="Inspect Web Vite proxy and MinIO bridge",
                                )
                            )

            results["samples"].append(sample_res)

    gen_published_at = (
        _parse_iso_utc(active_generation.get("published_at"))
        if isinstance(active_generation, dict)
        else None
    )
    if worker_containers is not None:
        by_svc = {
            (c.get("Config", {}).get("Labels") or {}).get(
                "com.docker.compose.service"
            ): c
            for c in worker_containers
        }
        for svc in STORAGE_CONSUMING_WORKERS:
            c = by_svc.get(svc)
            if c is None:
                results["workers"][svc] = {"ok": False, "reason": "missing"}
                continue
            started_str = c.get("State", {}).get("StartedAt")
            started_dt = _parse_iso_utc(started_str)
            fresh_ok = (
                True
                if gen_published_at is None
                else (started_dt is not None and started_dt >= gen_published_at)
            )
            probe_ok = True
            probe_detail = "skipped"
            if worker_probe_runner is not None and c.get("Id"):
                probe_ok, probe_detail = worker_probe_runner(c["Id"])
                if not probe_ok:
                    cat = (
                        "identity_drift"
                        if "endpoint_mismatch" in probe_detail
                        else "access_denied"
                        if "AccessDenied" in probe_detail or "403" in probe_detail
                        else "dependency_unavailable"
                    )
                    findings.append(
                        DiagnosticFinding(
                            category=cat,
                            service=svc,
                            field="worker_storage_probe",
                            message=f"In-container storage read-only check failed for {svc}: {probe_detail}",
                            next_step="Recreate affected workers via --repair-storage-config and verify MinIO bridge",
                        )
                    )
            if not fresh_ok:
                findings.append(
                    DiagnosticFinding(
                        category="identity_drift",
                        service=svc,
                        field="StartedAt",
                        expected=f">= {active_generation.get('published_at')}",
                        running=started_str,
                        message=f"Worker {svc} was started before current config generation",
                        next_step="Recreate worker container via --repair-storage-config",
                    )
                )
            results["workers"][svc] = {
                "ok": fresh_ok and probe_ok,
                "started_at": started_str,
                "fresh_for_generation": fresh_ok,
                "probe": probe_detail,
            }

    if manifest.ml_probe and manifest.ml_probe.get("enabled") and api_key is not None:
        project_id = manifest.ml_probe.get("project_id")
        backend_id = manifest.ml_probe.get("backend_id")
        task_id = manifest.ml_probe.get("task_id")
        if project_id and backend_id and task_id:
            ml_url = (
                f"{manifest.api_base_url}/api/v1/projects/{project_id}"
                f"/ml-backends/{backend_id}/predict-test"
            )
            payload = {"task_id": task_id}
            if manifest.ml_probe.get("prompt"):
                payload["prompt"] = manifest.ml_probe["prompt"]
            try:
                ml_status, _, ml_body = fetch(
                    ml_url,
                    headers={
                        "Authorization": f"Bearer {api_key}",
                        "Content-Type": "application/json",
                    },
                    method="POST",
                    body=json.dumps(payload).encode("utf-8"),
                    timeout=30.0,
                )
                ml_code = _extract_error_code(ml_body)
                results["ml_probe"] = {
                    "ok": ml_status == 200,
                    "status": ml_status,
                    "code": ml_code or None,
                }
                if ml_status != 200:
                    findings.append(
                        DiagnosticFinding(
                            category="dependency_unavailable",
                            service="ml-probe",
                            field="predict_test",
                            running=f"http_{ml_status}:{ml_code or 'error'}",
                            message=(
                                "Optional ML backend fetch probe failed (reported separately from primary storage; "
                                f"status={ml_status}, code={ml_code or 'unknown'})"
                            ),
                            next_step="Check LAN storage bridge, ML_BACKEND_STORAGE_HOST, GPU admission, and model readiness",
                        )
                    )
            except OSError as exc:
                results["ml_probe"] = {"ok": False, "error": type(exc).__name__}
                findings.append(
                    DiagnosticFinding(
                        category="dependency_unavailable",
                        service="ml-probe",
                        field="predict_test",
                        message=f"Optional ML backend fetch probe failed ({type(exc).__name__})",
                        next_step="Check ML backend and LAN storage bridge separately from primary storage",
                    )
                )

    return results, findings


def build_worker_readonly_probe_script(
    expected_endpoint_url: str, *, bucket: str = "annotations"
) -> str:
    return "\n".join(
        [
            "import sys",
            "from app.services.storage import storage_service",
            "actual = storage_service.client.meta.endpoint_url.rstrip('/')",
            f"expected = {expected_endpoint_url.rstrip('/')!r}",
            "if actual != expected:",
            "    print(f'endpoint_mismatch:{actual}!={expected}')",
            "    sys.exit(2)",
            f"storage_service.client.head_bucket(Bucket={bucket!r})",
            "print('ok')",
        ]
    )


def run_worker_container_readonly_probe(
    container_id: str,
    expected_endpoint_url: str,
    *,
    bucket: str = "annotations",
    timeout: int = 15,
) -> tuple[bool, str]:
    """Run a non-mutating check inside a storage worker proving client endpoint + S3 reachability."""
    script = build_worker_readonly_probe_script(expected_endpoint_url, bucket=bucket)
    try:
        completed = subprocess.run(
            [
                "docker",
                "--context",
                "default",
                "exec",
                container_id,
                "python",
                "-c",
                script,
            ],
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return False, type(exc).__name__
    out = (completed.stdout or "").strip()
    err = (completed.stderr or "").strip().splitlines()
    if completed.returncode == 0 and out.endswith("ok"):
        return True, "ok"
    detail = out or (err[-1] if err else f"exit_{completed.returncode}")
    return False, detail[:160]


def write_maintenance_receipt(
    state_dir: Path,
    *,
    trigger: str,
    mode: str,
    outcome: str,
    report: DiagnosticReport | None,
    verification: dict[str, Any] | None = None,
    extra_findings: list[DiagnosticFinding] | None = None,
    generation: dict[str, Any] | None = None,
) -> Path:
    """Write a strictly secret-free maintenance receipt atomically."""
    receipts_dir = state_dir / "receipts"
    receipts_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    now = datetime.now(timezone.utc)
    filename = f"{now.strftime('%Y%m%dT%H%M%SZ')}-{mode}.json"
    receipt_path = receipts_dir / filename
    all_findings = list(report.findings) if report is not None else []
    if extra_findings:
        all_findings.extend(extra_findings)
    payload = {
        "schema_version": 1,
        "recorded_at": now.isoformat().replace("+00:00", "Z"),
        "guard_version": GUARD_VERSION,
        "trigger": trigger,
        "mode": mode,
        "outcome": outcome,
        "generation": generation or (report.generation if report is not None else None),
        "diagnostic": report.to_dict() if report is not None else None,
        "verification": verification,
        "blocking_categories": sorted({f.category for f in all_findings}),
        "findings": [f.to_dict() for f in all_findings],
    }
    _atomic_write_text(
        receipt_path,
        json.dumps(payload, indent=2, ensure_ascii=False) + "\n",
        mode=0o600,
    )
    return receipt_path


def run_full_diagnostic(
    manifest: DeploymentManifest,
    *,
    requested_project_dir: Path,
    db_snapshot: dict[str, Any],
    containers: list[dict[str, Any]],
    systemd_show: Callable[[str], dict[str, str]] | None = None,
    proc_env_reader: Callable[[int], dict[str, str] | None] | None = None,
    leaf_pid_finder: Callable[[str, int, str | None], int | None] | None = None,
    compose_config_runner: Callable[[ComposeGroupSpec, dict[str, str]], dict[str, Any]]
    | None = None,
    linger_reader: Callable[[], str] | None = None,
    socket_state_reader: Callable[[str], dict[str, str]] | None = None,
    local_ips_reader: Callable[[], set[str]] | None = None,
    listeners_reader: Callable[[], dict[str, list[str]]] | None = None,
    http_probe: Callable[[str], tuple[bool, int | None, str]] | None = None,
    home: Path | None = None,
) -> DiagnosticReport:
    """Execute complete read-only storage diagnostic across DB, systemd, Compose, containers, and channels."""
    expected, base_findings = derive_expected_storage_config(
        manifest, db_snapshot, requested_project_dir=requested_project_dir
    )
    generation = read_active_generation(manifest)
    findings: list[DiagnosticFinding] = list(base_findings)
    consumers: dict[str, Any] = {}
    channels: dict[str, Any] = {}

    if expected is not None:
        systemd_consumers, systemd_findings = evaluate_systemd_consumers(
            manifest,
            expected,
            systemd_show=systemd_show,
            proc_env_reader=proc_env_reader,
            leaf_pid_finder=leaf_pid_finder,
            home=home,
        )
        consumers["systemd"] = systemd_consumers
        findings.extend(systemd_findings)

        compose_consumers, compose_findings = evaluate_compose_and_containers(
            manifest,
            expected,
            containers,
            active_generation=generation,
            compose_config_runner=compose_config_runner,
        )
        consumers["compose"] = compose_consumers
        findings.extend(compose_findings)

        channels, channel_findings = evaluate_channels_and_cold_boot(
            manifest,
            linger_reader=linger_reader,
            unit_state_reader=socket_state_reader,
            local_ips_reader=local_ips_reader,
            listeners_reader=listeners_reader,
            http_probe=http_probe,
        )
        findings.extend(channel_findings)

    priority = {
        "scope_mismatch": 0,
        "identity_drift": 1,
        "access_denied": 2,
        "content_mismatch": 3,
        "dependency_unavailable": 4,
        "unverified": 5,
    }
    findings.sort(key=lambda f: (priority.get(f.category, 9), f.service, f.field))

    return DiagnosticReport(
        ok=len(findings) == 0,
        guard_version=GUARD_VERSION,
        database_snapshot=db_snapshot,
        expected=expected,
        findings=tuple(findings),
        consumers=consumers,
        channels=channels,
        generation=generation,
    )


def format_diagnostic_summary(report: DiagnosticReport) -> str:
    """Human-readable, secret-free diagnostic summary."""
    lines = [
        f"Storage guard v{report.guard_version}: {'OK' if report.ok else 'BLOCKED/ISSUES FOUND'}"
    ]
    if report.expected is not None:
        lines.append(
            f"  DB authoritative identity: db={report.expected.database_name} "
            f"location={report.expected.location_id} rev={report.expected.config_revision} "
            f"endpoint={report.expected.minio_endpoint} use_ssl={report.expected.minio_use_ssl_str}"
        )
    if report.generation is not None:
        lines.append(
            f"  Active config generation: {report.generation.get('generation_id')} "
            f"(published_at={report.generation.get('published_at')})"
        )
    for finding in report.findings:
        parts = [f"[{finding.category}] {finding.service} :: {finding.field}"]
        if finding.expected is not None:
            parts.append(f"expected={finding.expected}")
        if finding.candidate is not None:
            parts.append(f"candidate={finding.candidate}")
        if finding.running is not None:
            parts.append(f"running={finding.running}")
        if finding.source_file:
            parts.append(f"source={finding.source_file}")
        lines.append("  - " + " | ".join(parts))
        if finding.message:
            lines.append(f"      reason: {finding.message}")
        if finding.next_step:
            lines.append(f"      next: {finding.next_step}")
    return "\n".join(lines)
