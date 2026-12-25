from __future__ import annotations

import base64
from dataclasses import dataclass, field
import getpass
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import stat
import sys
import tempfile
from typing import Any, Literal, Mapping

try:
    import grp
except ImportError:
    grp = None  # type: ignore[assignment]

try:
    import pwd
except ImportError:
    pwd = None  # type: ignore[assignment]

if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

_SDK_SRC = Path(__file__).resolve().parents[2] / "packages" / "python-sdk" / "src"
if _SDK_SRC.is_dir() and str(_SDK_SRC) not in sys.path:
    sys.path.insert(0, str(_SDK_SRC))

from yoao_inference_contract.master_key import (  # noqa: E402
    MasterKeyError,
    compute_master_key_fingerprint,
    derive_capability_token,
    hkdf_sha256,
    materialize_role_credentials,
    resolve_master_key_bytes,
)

try:
    from yoao_inference_contract.os_primitives import (  # noqa: E402
        acquire_file_lock,
        current_uid,
        is_unix_root,
    )
except ImportError:

    def current_uid() -> int | None:
        geteuid = getattr(os, "geteuid", None)
        return int(geteuid()) if geteuid is not None else None

    def is_unix_root() -> bool:
        uid = current_uid()
        return uid == 0

    def acquire_file_lock(
        path: Path | str,
        *,
        exclusive: bool = True,
        blocking: bool = True,
        inheritable: bool = False,
    ):  # type: ignore[misc]
        import fcntl as _fcntl

        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(target, os.O_CREAT | os.O_RDWR, 0o600)
        op = (_fcntl.LOCK_EX if exclusive else _fcntl.LOCK_SH) | (
            0 if blocking else _fcntl.LOCK_NB
        )
        _fcntl.flock(fd, op)

        class _FallbackLock:
            def close(self) -> None:
                try:
                    _fcntl.flock(fd, _fcntl.LOCK_UN)
                finally:
                    os.close(fd)

        return _FallbackLock()


from yoao_inference_contract.paths import YoaoPaths  # noqa: E402
from yoao_runtime_config import (  # noqa: E402
    RuntimeConfig,
    _find_in_tree,
    load_optional_runtime_config,
    load_runtime_manifest,
    render_unit_template,
)

_UNIX_NAME_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$")
_DOCKER_NETWORK_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")

Mode = Literal["compose", "bare-metal"]
SecurityProfile = Literal["default", "strict"]
SecretKind = Literal["master_key", "fernet", "token", "ed25519_keyring", "jwt_secret"]

_DEFAULT_INSECURE_SECRET_KEYS = frozenset(
    {
        "",
        "dev-secret-change-in-production",
        "change-this-to-a-random-string-in-production",
    }
)
_KEY_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
_RAW_ED25519_SEED_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")
_ENV_LINE_RE = re.compile(r"^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$")
_MASTER_VARS = ("YOAO_MASTER_KEY", "YOAO_MASTER_KEY_FILE")
_DIGEST = re.compile(r"[a-f0-9]{64}")

ALL_CAPABILITIES: tuple[str, ...] = (
    "core",
    "format",
    "notifications",
    "connectors",
    "gpu",
    "inference",
    "training",
    "media_probe",
    "storage_source",
    "identity_recovery",
    "jobs",
)


@dataclass(frozen=True)
class CredentialSpec:
    spec_id: str
    capability: str
    kind: SecretKind
    primary_var: str
    file_var: str | None
    paired_file_vars: tuple[str, ...]
    filename: str
    consumers: tuple[str, ...]
    encryption_at_rest: bool = False
    active_kid_var: str | None = None
    public_keys_filename: str | None = None
    description: str = ""


@dataclass(frozen=True)
class ExternalDependencySpec:
    dep_id: str
    capability: str
    env_vars: tuple[str, ...]
    consumers: tuple[str, ...]
    description: str


@dataclass(frozen=True)
class RestrictedDbAccountSpec:
    account_id: str
    capability: str
    env_var: str
    file_var: str
    consumers: tuple[str, ...]
    grant_sql: str
    runtime_forbidden: bool = False
    description: str = ""


CREDENTIAL_SPECS: tuple[CredentialSpec, ...] = (
    CredentialSpec(
        spec_id="platform_jwt_secret",
        capability="core",
        kind="jwt_secret",
        primary_var="SECRET_KEY",
        file_var=None,
        paired_file_vars=(),
        filename="secret_key",
        consumers=("api",),
        encryption_at_rest=False,
        description="API media signing and embedded JWT secret; never shared with domain or worker services.",
    ),
    CredentialSpec(
        spec_id="yoao_master_key",
        capability="core",
        kind="master_key",
        primary_var="YOAO_MASTER_KEY",
        file_var="YOAO_MASTER_KEY_FILE",
        paired_file_vars=(),
        filename="master.key",
        consumers=("api",),
        encryption_at_rest=True,
        description="Authoritative root master key for HKDF-SHA256 derivation; mounted only to api.",
    ),
    CredentialSpec(
        spec_id="notification_publication_token",
        capability="notifications",
        kind="token",
        primary_var="NOTIFICATION_PUBLICATION_TOKEN",
        file_var="NOTIFICATION_PUBLICATION_TOKEN_FILE",
        paired_file_vars=("NOTIFICATION_PUBLISH_API_TOKEN_FILE",),
        filename="notification_publication_token",
        consumers=(
            "api",
            "celery-worker",
            "celery-worker-export",
            "notifications-publisher",
        ),
        description="Paired bearer token between notification producers and independent publisher.",
    ),
    CredentialSpec(
        spec_id="connector_encryption_key",
        capability="connectors",
        kind="fernet",
        primary_var="ASSETS_SOURCE_CONNECTOR_ENCRYPTION_KEY",
        file_var="ASSETS_SOURCE_CONNECTOR_ENCRYPTION_KEY_FILE",
        paired_file_vars=("CONNECTOR_ENCRYPTION_KEY_FILE",),
        filename="assets_source_connector_encryption_key",
        consumers=("assets-source", "storage-gateway"),
        encryption_at_rest=True,
        description="Fernet keyring for S3/OSS/SFTP storage connector secrets.",
    ),
    CredentialSpec(
        spec_id="identity_recovery_mail_key",
        capability="identity_recovery",
        kind="fernet",
        primary_var="IDENTITY_RECOVERY_MAIL_KEY",
        file_var="IDENTITY_RECOVERY_MAIL_KEY_FILE",
        paired_file_vars=("IDENTITY_RUNTIME_RECOVERY_MAIL_KEY_FILE",),
        filename="identity_recovery_mail_key",
        consumers=("api", "identity-mail"),
        encryption_at_rest=True,
        description="Fernet keyring for identity recovery mail proofs.",
    ),
    CredentialSpec(
        spec_id="media_probe_token",
        capability="media_probe",
        kind="token",
        primary_var="MEDIA_PROBE_TOKEN",
        file_var="MEDIA_PROBE_TOKEN_FILE",
        paired_file_vars=(),
        filename="media_probe_token",
        consumers=("api", "celery-worker", "media-probe"),
        description="Paired bearer token for media-probe service.",
    ),
    CredentialSpec(
        spec_id="assets_source_read_token",
        capability="storage_source",
        kind="token",
        primary_var="ASSETS_SOURCE_SAVED_IO_READ_TOKEN",
        file_var="ASSETS_SOURCE_CLIENT_READ_TOKEN_FILE",
        paired_file_vars=("ASSETS_SOURCE_SAVED_IO_READ_TOKEN_FILE",),
        filename="assets_source_saved_io_read_token",
        consumers=(
            "api",
            "celery-worker",
            "celery-worker-cpu",
            "celery-worker-gpu",
            "celery-worker-export",
            "celery-worker-maintenance",
            "celery-worker-image-pyramid",
            "assets-source",
        ),
        description="Paired read-scope token for assets-source saved I/O.",
    ),
    CredentialSpec(
        spec_id="assets_source_write_token",
        capability="storage_source",
        kind="token",
        primary_var="ASSETS_SOURCE_SAVED_IO_WRITE_TOKEN",
        file_var="ASSETS_SOURCE_CLIENT_WRITE_TOKEN_FILE",
        paired_file_vars=("ASSETS_SOURCE_SAVED_IO_WRITE_TOKEN_FILE",),
        filename="assets_source_saved_io_write_token",
        consumers=(
            "api",
            "celery-worker",
            "celery-worker-cpu",
            "celery-worker-gpu",
            "celery-worker-export",
            "celery-worker-maintenance",
            "celery-worker-image-pyramid",
            "assets-source",
        ),
        description="Paired write-scope token for assets-source saved I/O.",
    ),
    CredentialSpec(
        spec_id="assets_source_cleanup_token",
        capability="storage_source",
        kind="token",
        primary_var="ASSETS_SOURCE_SAVED_IO_CLEANUP_TOKEN",
        file_var="ASSETS_SOURCE_CLIENT_CLEANUP_TOKEN_FILE",
        paired_file_vars=("ASSETS_SOURCE_SAVED_IO_CLEANUP_TOKEN_FILE",),
        filename="assets_source_saved_io_cleanup_token",
        consumers=(
            "api",
            "celery-worker",
            "celery-worker-cpu",
            "celery-worker-gpu",
            "celery-worker-export",
            "assets-source",
        ),
        description="Paired cleanup-scope token for assets-source saved I/O.",
    ),
    CredentialSpec(
        spec_id="assets_source_connections_token",
        capability="storage_source",
        kind="token",
        primary_var="ASSETS_SOURCE_CONNECTIONS_TOKEN",
        file_var="ASSETS_SOURCE_CLIENT_CONNECTIONS_TOKEN_FILE",
        paired_file_vars=("ASSETS_SOURCE_CONNECTIONS_TOKEN_FILE",),
        filename="assets_source_connections_token",
        consumers=("api", "assets-source"),
        description="Paired connections-scope token for assets-source.",
    ),
    CredentialSpec(
        spec_id="inference_pipelines_token",
        capability="inference",
        kind="token",
        primary_var="INFERENCE_PIPELINES_TOKEN",
        file_var="INFERENCE_PIPELINES_TOKEN_FILE",
        paired_file_vars=(),
        filename="inference_pipelines_token",
        consumers=("api", "inference"),
        description="Paired token for standalone inference pipelines endpoint.",
    ),
    CredentialSpec(
        spec_id="inference_backend_probe_token",
        capability="inference",
        kind="token",
        primary_var="INFERENCE_BACKEND_PROBE_TOKEN",
        file_var="INFERENCE_BACKEND_PROBE_TOKEN_FILE",
        paired_file_vars=(),
        filename="inference_backend_probe_token",
        consumers=("api", "inference"),
        description="Paired token for standalone inference backend probe endpoint.",
    ),
    CredentialSpec(
        spec_id="inference_health_observation_token",
        capability="inference",
        kind="token",
        primary_var="INFERENCE_HEALTH_OBSERVATION_TOKEN",
        file_var="INFERENCE_HEALTH_OBSERVATION_TOKEN_FILE",
        paired_file_vars=(),
        filename="inference_health_observation_token",
        consumers=("api", "celery-worker", "inference"),
        description="Paired token for standalone inference health observation endpoint.",
    ),
    CredentialSpec(
        spec_id="inference_registry_ingress_token",
        capability="inference",
        kind="token",
        primary_var="INFERENCE_REGISTRY_INGRESS_TOKEN",
        file_var="INFERENCE_REGISTRY_INGRESS_TOKEN_FILE",
        paired_file_vars=(),
        filename="inference_registry_ingress_token",
        consumers=("api", "inference"),
        description="Paired token for standalone inference registry ingress endpoint.",
    ),
    CredentialSpec(
        spec_id="inference_routing_token",
        capability="inference",
        kind="token",
        primary_var="INFERENCE_ROUTING_TOKEN",
        file_var="INFERENCE_ROUTING_TOKEN_FILE",
        paired_file_vars=(),
        filename="inference_routing_token",
        consumers=("api", "celery-worker-gpu", "celery-worker-cpu", "inference"),
        description="Paired token for standalone inference routing endpoint.",
    ),
    CredentialSpec(
        spec_id="inference_model_execution_token",
        capability="inference",
        kind="token",
        primary_var="INFERENCE_MODEL_EXECUTION_TOKEN",
        file_var="INFERENCE_MODEL_EXECUTION_TOKEN_FILE",
        paired_file_vars=(),
        filename="inference_model_execution_token",
        consumers=("api", "celery-worker-gpu", "celery-worker-cpu", "inference"),
        description="Paired token for standalone inference model execution endpoint.",
    ),
    CredentialSpec(
        spec_id="inference_backend_control_token",
        capability="inference",
        kind="token",
        primary_var="INFERENCE_BACKEND_CONTROL_TOKEN",
        file_var="INFERENCE_BACKEND_CONTROL_TOKEN_FILE",
        paired_file_vars=(),
        filename="inference_backend_control_token",
        consumers=("api", "celery-worker-gpu-control", "inference"),
        description="Paired token for standalone inference backend control endpoint.",
    ),
    CredentialSpec(
        spec_id="inference_gpu_token",
        capability="inference",
        kind="token",
        primary_var="INFERENCE_GPU_TOKEN",
        file_var="INFERENCE_GPU_TOKEN_FILE",
        paired_file_vars=(),
        filename="inference_gpu_token",
        consumers=(
            "api",
            "celery-worker-gpu",
            "celery-worker-gpu-control",
            "inference",
        ),
        description="Paired token for standalone inference GPU arbiter endpoint.",
    ),
    CredentialSpec(
        spec_id="gpu_lifecycle_signing_keys",
        capability="gpu",
        kind="ed25519_keyring",
        primary_var="GPU_LIFECYCLE_SIGNING_KEYS_FILE",
        file_var="GPU_LIFECYCLE_SIGNING_KEYS_FILE",
        paired_file_vars=(),
        filename="gpu_lifecycle_signing_keys.json",
        consumers=(
            "api",
            "celery-worker",
            "celery-worker-gpu",
            "celery-worker-gpu-control",
            "inference",
        ),
        active_kid_var="GPU_LIFECYCLE_ACTIVE_SIGNING_KID",
        public_keys_filename="gpu_lifecycle_verify_public_keys.json",
        description="Ed25519 private signing keyring for GPU lifecycle tokens; plugins receive only public keys.",
    ),
)

EXTERNAL_DEPENDENCIES: tuple[ExternalDependencySpec, ...] = (
    ExternalDependencySpec(
        dep_id="postgresql",
        capability="core",
        env_vars=("DATABASE_URL",),
        consumers=(
            "api",
            "celery-worker",
            "celery-worker-gpu",
            "celery-worker-cpu",
            "celery-worker-export",
        ),
        description="External PostgreSQL application database connection.",
    ),
    ExternalDependencySpec(
        dep_id="redis",
        capability="core",
        env_vars=("REDIS_URL",),
        consumers=("api", "celery-worker", "celery-beat"),
        description="External Redis cache and Celery broker connection.",
    ),
    ExternalDependencySpec(
        dep_id="object_storage",
        capability="core",
        env_vars=("S3_ENDPOINT", "S3_ACCESS_KEY", "S3_SECRET_KEY"),
        consumers=("api", "celery-worker", "celery-worker-export"),
        description="External MinIO or S3-compatible object storage credentials.",
    ),
    ExternalDependencySpec(
        dep_id="direct_inference_endpoints",
        capability="inference",
        env_vars=("ML_BACKEND_OBSERVE_URLS", "ML_BACKEND_DEFAULT_URL"),
        consumers=("api", "inference"),
        description="Externally managed direct inference plugin endpoints and server-side tokens.",
    ),
)

RESTRICTED_DB_ACCOUNTS: tuple[RestrictedDbAccountSpec, ...] = (
    RestrictedDbAccountSpec(
        account_id="migration_owner",
        capability="core",
        env_var="MIGRATION_DATABASE_URL",
        file_var="MIGRATION_DATABASE_URL_FILE",
        consumers=("migrate",),
        grant_sql="infra/docker/pg-platform-grants.sql",
        runtime_forbidden=True,
        description="Schema-owner DDL role used only by explicit Alembic migration and grant runs.",
    ),
    RestrictedDbAccountSpec(
        account_id="jobs_dispatch",
        capability="jobs",
        env_var="JOBS_DISPATCH_DATABASE_URL",
        file_var="JOBS_DISPATCH_DATABASE_URL_FILE",
        consumers=("celery-worker-jobs-recovery",),
        grant_sql="infra/docker/pg-jobs-grants.sql",
        description="Function-only LOGIN restricted to jobs recovery claim worker.",
    ),
    RestrictedDbAccountSpec(
        account_id="jobs_publication",
        capability="jobs",
        env_var="JOBS_PUBLICATION_DATABASE_URL",
        file_var="JOBS_PUBLICATION_DATABASE_URL_FILE",
        consumers=(
            "api",
            "celery-worker",
            "celery-worker-gpu",
            "celery-worker-cpu",
            "celery-worker-export",
            "celery-worker-jobs-recovery",
        ),
        grant_sql="infra/docker/pg-jobs-grants.sql",
        description="Function-only LOGIN restricted to Jobs publishers and recovery worker.",
    ),
    RestrictedDbAccountSpec(
        account_id="export_execution",
        capability="jobs",
        env_var="EXPORT_EXECUTION_DATABASE_URL",
        file_var="EXPORT_EXECUTION_DATABASE_URL_FILE",
        consumers=("celery-worker-export",),
        grant_sql="infra/docker/pg-module-owners-grants.sql",
        description="Dedicated export worker execution-control LOGIN.",
    ),
    RestrictedDbAccountSpec(
        account_id="insights_refresh",
        capability="core",
        env_var="INSIGHTS_REFRESH_DATABASE_URL",
        file_var="INSIGHTS_REFRESH_DATABASE_URL_FILE",
        consumers=("celery-worker-maintenance",),
        grant_sql="infra/docker/pg-lan-production-grants.sql",
        description="Dedicated maintenance-worker Insights refresh LOGIN.",
    ),
    RestrictedDbAccountSpec(
        account_id="gpu_arbiter_collector",
        capability="gpu",
        env_var="GPU_ARBITER_COLLECTOR_DATABASE_URL",
        file_var="GPU_ARBITER_COLLECTOR_DATABASE_URL_FILE",
        consumers=("celery-worker-gpu-control", "inference"),
        grant_sql="infra/docker/pg-inference-grants.sql",
        description="Function-only LOGIN for Inference GPU arbiter collector.",
    ),
    RestrictedDbAccountSpec(
        account_id="notification_channel_delivery",
        capability="notifications",
        env_var="NOTIFICATION_CHANNEL_DELIVERY_DATABASE_URL",
        file_var="NOTIFICATION_CHANNEL_DELIVERY_DATABASE_URL_FILE",
        consumers=("celery-worker",),
        grant_sql="infra/docker/pg-notifications-channel-delivery-grants.sql",
        description="Restricted LOGIN for notification channel delivery sweep.",
    ),
    RestrictedDbAccountSpec(
        account_id="assets_source_saved_io",
        capability="storage_source",
        env_var="ASSETS_SOURCE_SAVED_IO_DATABASE_URL",
        file_var="ASSETS_SOURCE_SAVED_IO_DATABASE_URL_FILE",
        consumers=("assets-source", "storage-gateway"),
        grant_sql="infra/docker/pg-assets-source-saved-io-grants.sql",
        description="Restricted LOGIN for independent assets-source saved I/O.",
    ),
)

_SPEC_BY_ID: dict[str, CredentialSpec] = {
    spec.spec_id: spec for spec in CREDENTIAL_SPECS
}


class CredentialInitError(RuntimeError):
    pass


def parse_env_file(path: Path) -> dict[str, str]:
    if not path.exists():
        return {}
    return _parse_env(path.read_text(encoding="utf-8"))


def _parse_env(text: str) -> dict[str, str]:
    result: dict[str, str] = {}
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        match = _ENV_LINE_RE.match(line)
        if not match:
            continue
        key, value = match.group(1), match.group(2).strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
            value = value[1:-1]
        if (
            key in (*_MASTER_VARS, "YOAO_DATA_DIR")
            and key in result
            and result[key] != value
        ):
            raise CredentialInitError(
                f"Conflicting {key} assignments in environment file"
            )
        result[key] = value
    return result


def write_env_file_atomic(path: Path, updates: Mapping[str, str]) -> None:
    existing = path.read_text(encoding="utf-8") if path.exists() else ""
    _atomic_write_bytes(path, _render_env(existing, updates))


def _render_env(existing: str, updates: Mapping[str, str]) -> bytes:
    remaining = dict(updates)
    output_lines: list[str] = []
    for raw_line in existing.splitlines():
        stripped = raw_line.strip()
        match = (
            _ENV_LINE_RE.match(stripped)
            if stripped and not stripped.startswith("#")
            else None
        )
        if match and match.group(1) in updates:
            key = match.group(1)
            if key in remaining:
                output_lines.append(f"{key}={remaining.pop(key)}")
        else:
            output_lines.append(raw_line)
    if remaining:
        if output_lines and output_lines[-1].strip():
            output_lines.append("")
        for key, value in remaining.items():
            output_lines.append(f"{key}={value}")
    return ("\n".join(output_lines) + "\n").encode("utf-8")


def _atomic_write_bytes(
    target: Path, data: bytes, *, mode: int = 0o600, replace: bool = True
) -> None:
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", dir=str(target.parent))
    tmp_path = Path(tmp_name)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        if replace:
            os.replace(tmp_path, target)
        else:
            os.link(tmp_path, target)
    finally:
        tmp_path.unlink(missing_ok=True)


def validate_allowed_build_roots_config(
    raw_roots: str, *, create_missing: bool = False
) -> tuple[list[str], list[str]]:
    issues: list[str] = []
    normalized: list[str] = []
    seen: set[str] = set()
    for part in raw_roots.split(","):
        item = part.strip()
        if not item:
            continue
        candidate = Path(item).expanduser()
        if not candidate.is_absolute():
            issues.append(
                f"PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS entry must be an absolute path: {item}"
            )
            continue
        if candidate == Path("/"):
            issues.append(
                "PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS must not include filesystem root '/'."
            )
            continue
        if not candidate.exists():
            if create_missing:
                candidate.mkdir(parents=True, mode=0o700, exist_ok=True)
        if candidate.exists():
            try:
                st = candidate.lstat()
            except OSError as exc:
                issues.append(
                    f"Unable to inspect allowed build root {candidate}: {exc}"
                )
                continue
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                issues.append(
                    f"Allowed build root must be a real directory, not a symlink/file: {candidate}"
                )
                continue
        resolved = candidate.resolve()
        if resolved == Path("/"):
            issues.append(
                f"Allowed build root resolves to filesystem root '/': {candidate}"
            )
            continue
        resolved_str = str(resolved)
        if resolved_str not in seen:
            seen.add(resolved_str)
            normalized.append(resolved_str)
    return normalized, issues


def ensure_private_dir(path: Path, *, create: bool) -> list[str]:
    issues: list[str] = []
    if not path.exists():
        if not create:
            issues.append(f"Secrets directory does not exist: {path}")
            return issues
        path.mkdir(parents=True, mode=0o700, exist_ok=True)
        os.chmod(path, 0o700)
        return issues
    if not path.is_dir() or path.is_symlink():
        issues.append(
            f"Secrets path must be a real directory, not a symlink/file: {path}"
        )
        return issues
    mode = stat.S_IMODE(path.stat().st_mode)
    if mode & 0o077:
        issues.append(
            f"Secrets directory {path} has overly permissive mode {oct(mode)}; "
            f"run `chmod 700 {path}` before proceeding."
        )
    return issues


def check_secret_file_permissions(path: Path) -> str | None:
    if not path.exists():
        return f"Configured secret file is missing: {path}"
    if path.is_symlink() or not path.is_file():
        return f"Configured secret path must be a regular file: {path}"
    mode = stat.S_IMODE(path.stat().st_mode)
    if mode & 0o077:
        return (
            f"Secret file {path} has overly permissive mode {oct(mode)}; "
            f"run `chmod 600 {path}` before proceeding."
        )
    return None


def resolve_non_root_runner_identity(
    *,
    runner_user: str | None = None,
    runner_group: str | None = None,
    docker_group: str = "docker",
) -> dict[str, str]:
    user = (runner_user or "").strip()
    uid = current_uid()
    if not user:
        if not is_unix_root():
            if pwd is not None and uid is not None:
                try:
                    user = pwd.getpwuid(uid).pw_name
                except KeyError:
                    user = "yoao"
            else:
                user = getpass.getuser() or "yoao"
        else:
            sudo_user = os.environ.get("SUDO_USER", "").strip()
            user = sudo_user if sudo_user and sudo_user != "root" else "yoao"
    if user == "root" or not _UNIX_NAME_RE.fullmatch(user):
        raise CredentialInitError(
            f"Plugin deployer runner must use a valid non-root host user, got {user!r}."
        )
    pw_entry = None
    if pwd is not None:
        try:
            pw_entry = pwd.getpwnam(user)
        except KeyError:
            pw_entry = None
    if pw_entry is not None and pw_entry.pw_uid == 0:
        raise CredentialInitError(
            f"Plugin deployer runner user {user!r} has UID 0; use an authorized non-root account."
        )
    group = (runner_group or "").strip()
    if not group:
        if pw_entry is not None and grp is not None:
            try:
                group = grp.getgrgid(pw_entry.pw_gid).gr_name
            except KeyError:
                group = user
        else:
            group = user
    if group == "root" or not _UNIX_NAME_RE.fullmatch(group):
        raise CredentialInitError(
            f"Plugin deployer runner must use a valid non-root group, got {group!r}."
        )
    cleaned_docker_group = docker_group.strip() or "docker"
    if not _UNIX_NAME_RE.fullmatch(cleaned_docker_group):
        raise CredentialInitError(
            f"Invalid Docker supplementary group name: {docker_group!r}."
        )
    return {
        "runner_user": user,
        "runner_group": group,
        "docker_group": cleaned_docker_group,
    }


def _default_plugin_deployer_api_url(
    mode: Mode,
    env_map: Mapping[str, str],
    runtime_config: RuntimeConfig | None = None,
) -> str:
    if runtime_config is not None:
        return runtime_config.api_url
    existing = env_map.get("PLUGIN_DEPLOYER_API_URL", "").strip()
    if existing:
        return existing
    if mode == "compose":
        if env_map.get("LAN_BIND_IP", "").strip():
            return "http://127.0.0.1:18080"
        proxy_host = env_map.get("PROXY_BIND_HOST", "").strip() or "127.0.0.1"
        if proxy_host in {"0.0.0.0", "::"}:
            proxy_host = "127.0.0.1"
        return f"http://{proxy_host}:8080"
    return "http://127.0.0.1:8000"


def _external_master_mask(env_file: Path) -> str:
    configured = parse_env_file(env_file).get("YOAO_MASTER_KEY_FILE", "").strip()
    inherited = os.environ.get("YOAO_MASTER_KEY_FILE", "").strip()
    if not (configured or inherited):
        return ""
    base = env_file.absolute().parent if configured else Path.cwd()
    path = str((base / Path(configured or inherited).expanduser()).resolve())
    escaped = "".join(
        f"\\x{ord(char):02x}" if char in "\\\"'@" or char.isspace() else char
        for char in path.replace("%", "%%")
    )
    return f"InaccessiblePaths=-{escaped}"


def render_plugin_deployer_systemd_units(
    *,
    runtime_config: RuntimeConfig | None = None,
    program_dir: Path | None = None,
    env_file: Path,
    runtime_dir: Path,
    python_bin: str | None = None,
    runner_user: str | None = None,
    runner_group: str | None = None,
    docker_group: str = "docker",
    write_files: bool = True,
) -> dict[str, object]:
    identity = resolve_non_root_runner_identity(
        runner_user=runner_user,
        runner_group=runner_group,
        docker_group=docker_group,
    )
    resolved_env = (
        runtime_config.env_file
        if runtime_config is not None
        else env_file.expanduser().resolve()
    )
    resolved_data = (
        runtime_config.data_dir
        if runtime_config is not None
        else runtime_dir.expanduser().resolve()
    )
    py = (
        str(runtime_config.python)
        if runtime_config is not None
        else (python_bin or sys.executable)
    )
    resolved_prog: Path | None = None
    if runtime_config is not None:
        resolved_prog = runtime_config.program_dir
    elif program_dir is not None:
        resolved_prog = program_dir.expanduser().resolve()
    else:
        inferred_repo_root = Path(__file__).resolve().parents[2]
        if (
            inferred_repo_root / "infra" / "systemd" / "yoao-plugin-deployer.service.in"
        ).is_file():
            resolved_prog = inferred_repo_root

    if runtime_config is not None:
        ops_dir = runtime_config.ops_dir
    elif resolved_prog is not None:
        candidate_ops = resolved_prog / "scripts" / "ops"
        if candidate_ops.is_dir():
            ops_dir = candidate_ops
        else:
            found_runner = _find_in_tree(resolved_prog, ("plugin-deployer-runner.py",))
            ops_dir = (
                found_runner.parent
                if found_runner is not None
                else Path(__file__).resolve().parent
            )
    else:
        ops_dir = Path(__file__).resolve().parent
    runner_script = (
        str(runtime_config.resolve_runner_script())
        if runtime_config is not None
        else str(ops_dir / "plugin-deployer-runner.py")
    )
    system_unit: str | None = None
    if runtime_config is not None:
        manifest = load_runtime_manifest(runtime_config)
        unset_env = " ".join(manifest.service_unset_env_keys("plugin-deployer"))
        system_unit = render_unit_template(
            runtime_config,
            "yoao-plugin-deployer.service.in",
            extra={
                "@UNSET_ENV@": unset_env,
                "@RUNNER_USER@": identity["runner_user"],
                "@RUNNER_GROUP@": identity["runner_group"],
                "@DOCKER_GROUP@": identity["docker_group"],
                "@MASTER_KEY_MASK@": _external_master_mask(resolved_env),
            },
        )
    elif resolved_prog is not None:
        template_path = _find_in_tree(
            resolved_prog,
            ("yoao-plugin-deployer.service.in",),
        )
        if template_path is not None:
            manifest = load_runtime_manifest(program_dir=resolved_prog)
            unset_env = " ".join(manifest.service_unset_env_keys("plugin-deployer"))
            raw_template = template_path.read_text(encoding="utf-8")
            replacements = {
                "@DATA_DIR@": str(resolved_data),
                "@ENV_FILE@": str(resolved_env),
                "@PYTHON_BIN@": py,
                "@OPS_DIR@": str(ops_dir),
                "@RUNTIME_CONFIG@": "",
                "@UNSET_ENV@": unset_env,
                "@RUNNER_USER@": identity["runner_user"],
                "@RUNNER_GROUP@": identity["runner_group"],
                "@DOCKER_GROUP@": identity["docker_group"],
                "@MASTER_KEY_MASK@": _external_master_mask(resolved_env),
            }
            system_unit = raw_template
            for token, val in replacements.items():
                system_unit = system_unit.replace(token, val)

    system_unit_path: Path | None = None
    user_unit_path: Path | None = None
    if system_unit is not None:
        user_lines: list[str] = []
        for line in system_unit.splitlines():
            if line.startswith(("User=", "Group=", "SupplementaryGroups=")):
                continue
            if line.startswith("WantedBy="):
                user_lines.append("WantedBy=default.target")
                continue
            user_lines.append(line)
        user_unit = "\n".join(user_lines) + "\n"

        systemd_dir = resolved_data / "systemd"
        system_unit_path = systemd_dir / "yoao-plugin-deployer.service"
        user_unit_path = systemd_dir / "user" / "yoao-plugin-deployer.service"
        if write_files:
            _atomic_write_bytes(
                system_unit_path, system_unit.encode("utf-8"), mode=0o644
            )
            _atomic_write_bytes(user_unit_path, user_unit.encode("utf-8"), mode=0o644)

    return {
        **identity,
        "program_dir": str(resolved_prog) if resolved_prog is not None else None,
        "ops_dir": str(ops_dir),
        "python_bin": py,
        "system_unit_path": str(system_unit_path) if system_unit_path else None,
        "user_unit_path": str(user_unit_path) if user_unit_path else None,
        "config_ready": bool(user_unit_path is not None),
        "service_installed": False,
        "runner_online": False,
        "preflight_argv": [
            py,
            runner_script,
            "--transport",
            "http",
            "--preflight-only",
        ],
        "exec_argv": [py, runner_script, "--transport", "http"],
    }


def generate_fernet_key() -> str:
    return base64.urlsafe_b64encode(os.urandom(32)).decode("ascii")


def generate_token(nbytes: int = 36) -> str:
    return secrets.token_urlsafe(nbytes)


def generate_ed25519_keypair(kid: str | None = None) -> tuple[str, str, str]:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

    key_id = kid or f"gpu-k-{secrets.token_hex(4)}"
    seed = os.urandom(32)
    private_key = Ed25519PrivateKey.from_private_bytes(seed)
    public_raw = private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    seed_b64 = base64.urlsafe_b64encode(seed).rstrip(b"=").decode("ascii")
    pub_b64 = base64.urlsafe_b64encode(public_raw).rstrip(b"=").decode("ascii")
    return key_id, seed_b64, pub_b64


def derive_ed25519_public_keys(private_keyring: Mapping[str, str]) -> dict[str, str]:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

    public_keys: dict[str, str] = {}
    for kid, encoded_seed in private_keyring.items():
        if not isinstance(kid, str) or _KEY_ID_RE.fullmatch(kid) is None:
            raise ValueError(f"Invalid GPU signing key id: {kid!r}")
        if (
            not isinstance(encoded_seed, str)
            or _RAW_ED25519_SEED_RE.fullmatch(encoded_seed) is None
        ):
            raise ValueError(f"Invalid Ed25519 private seed for {kid!r}")
        padded = encoded_seed + "=" * (-len(encoded_seed) % 4)
        seed = base64.urlsafe_b64decode(padded.encode("ascii"))
        if len(seed) != 32:
            raise ValueError(f"Invalid Ed25519 seed length for {kid!r}")
        private_key = Ed25519PrivateKey.from_private_bytes(seed)
        public_raw = private_key.public_key().public_bytes(
            Encoding.Raw, PublicFormat.Raw
        )
        public_keys[kid] = (
            base64.urlsafe_b64encode(public_raw).rstrip(b"=").decode("ascii")
        )
    return public_keys


def is_valid_fernet_keyring(raw: str) -> bool:
    parts = [item.strip() for item in raw.split(",") if item.strip()]
    if not parts:
        return False
    for part in parts:
        try:
            decoded = base64.urlsafe_b64decode(part.encode("ascii"))
        except Exception:
            return False
        if len(decoded) != 32:
            return False
    return True


def resolve_capabilities(selected: tuple[str, ...] | list[str]) -> tuple[str, ...]:
    normalized = [item.strip().lower() for item in selected if item.strip()]
    if not normalized or "all" in normalized:
        return ALL_CAPABILITIES
    unknown = sorted(set(normalized) - set(ALL_CAPABILITIES))
    if unknown:
        raise CredentialInitError(
            f"Unknown capabilities: {', '.join(unknown)}. Valid: {', '.join(ALL_CAPABILITIES)}"
        )
    ordered = ["core"] + [
        cap for cap in ALL_CAPABILITIES if cap in normalized and cap != "core"
    ]
    return tuple(ordered)


def _selected_specs(capabilities: tuple[str, ...]) -> tuple[CredentialSpec, ...]:
    cap_set = set(capabilities)
    return tuple(spec for spec in CREDENTIAL_SPECS if spec.capability in cap_set)


def _read_spec_state(
    spec: CredentialSpec,
    env_map: Mapping[str, str],
) -> tuple[str | None, str | None, list[str]]:
    errors: list[str] = []
    if spec.kind == "jwt_secret":
        value = env_map.get(spec.primary_var, "").strip()
        if value in _DEFAULT_INSECURE_SECRET_KEYS:
            return None, None, errors
        return value, "inline", errors

    if spec.kind == "ed25519_keyring":
        file_path = env_map.get(spec.file_var or "", "").strip()
        if not file_path:
            return None, None, errors
        perm_err = check_secret_file_permissions(Path(file_path))
        if perm_err:
            errors.append(perm_err)
            return None, "file", errors
        return Path(file_path).read_text(encoding="utf-8").strip(), "file", errors

    direct = env_map.get(spec.primary_var, "").strip()
    file_path = env_map.get(spec.file_var or "", "").strip() if spec.file_var else ""
    if direct and file_path:
        errors.append(
            f"Mutual exclusion violation: both {spec.primary_var} and {spec.file_var} are set. "
            f"Clear one of them before continuing."
        )
        return None, "conflict", errors
    if direct:
        return direct, "inline", errors
    if file_path:
        perm_err = check_secret_file_permissions(Path(file_path))
        if perm_err:
            errors.append(perm_err)
            return None, "file", errors
        value = Path(file_path).read_text(encoding="utf-8").strip()
        if not value:
            errors.append(
                f"Configured secret file for {spec.file_var} is empty: {file_path}"
            )
            return None, "file", errors
        return value, "file", errors
    return None, None, errors


@dataclass(frozen=True)
class _MasterRoot:
    mode: Mode
    data_dir: Path
    external: dict[str, str] = field(repr=False)

    @property
    def source(self) -> str:
        return next(iter(self.external), "automatic")

    @property
    def path(self) -> Path:
        if "YOAO_MASTER_KEY_FILE" in self.external:
            return Path(self.external["YOAO_MASTER_KEY_FILE"])
        return YoaoPaths(self.data_dir).master_key_file

    @property
    def fingerprint_file(self) -> Path:
        return YoaoPaths(self.data_dir).master_key_fingerprint_file

    @property
    def deployer_cap_file(self) -> Path:
        return YoaoPaths(self.data_dir).deployer_cap_file

    def verify(self, master: bytes) -> str:
        fingerprint = compute_master_key_fingerprint(master)
        if self.fingerprint_file.exists():
            if self.fingerprint_file.read_bytes().strip() != fingerprint.encode():
                raise CredentialInitError(
                    "Wrong master key. Restore the matching key and data."
                )
        elif self.deployer_cap_file.is_file():
            expected = derive_capability_token(master, "deployer_runner").encode()
            if not secrets.compare_digest(
                self.deployer_cap_file.read_bytes().strip(), expected
            ):
                raise CredentialInitError(
                    "Master key does not match persisted deployer credentials. Restore the matching key and data."
                )
        return fingerprint

    def read(self, *, create: bool = False) -> bytes:
        if self.source != "YOAO_MASTER_KEY" and (not create or self.path.exists()):
            issue = check_secret_file_permissions(self.path)
            if issue:
                raise CredentialInitError(f"{issue}. Restore the original master key.")
        try:
            master = resolve_master_key_bytes(
                environ=self.external, data_dir=self.data_dir, auto_create=create
            )
        except MasterKeyError as exc:
            raise CredentialInitError(
                f"{exc}. Restore the original master key."
            ) from exc
        self.verify(master)
        return master


def _credential_paths(
    env_file: Path | None, secrets_dir: Path | None, cfg: RuntimeConfig | None
) -> tuple[Path, Path]:
    if env_file is None:
        if cfg is None:
            raise CredentialInitError("env_file or runtime_config is required")
        env_file = cfg.env_file
    env_file = env_file.expanduser().absolute()
    if secrets_dir is None:
        if cfg is not None:
            secrets_dir = cfg.secrets_dir
        else:
            configured = parse_env_file(env_file).get("YOAO_DATA_DIR", "").strip()
            inherited = os.environ.get("YOAO_DATA_DIR", "").strip()
            base = env_file.parent if configured or not inherited else Path.cwd()
            secrets_dir = (
                base / Path(configured or inherited or "data").expanduser() / "secrets"
            )
    secrets_dir = Path(os.path.abspath(secrets_dir.expanduser()))
    if secrets_dir.is_symlink():
        raise CredentialInitError("Secrets directory must not be a symbolic link")
    return env_file, secrets_dir


def _master_root(
    env_file: Path,
    secrets_dir: Path,
    env_map: Mapping[str, str],
    cfg: RuntimeConfig | None,
    mode: Mode | None,
    *,
    overrides: Mapping[str, str] | None = None,
) -> _MasterRoot:
    data_dirs: list[Path] = [Path(os.path.abspath(cfg.data_dir))] if cfg else []
    external: dict[str, str] = {}
    for values, base in (
        (env_map, env_file.absolute().parent),
        (os.environ, Path.cwd()),
        (overrides or {}, Path.cwd()),
    ):
        raw_dir = values.get("YOAO_DATA_DIR", "").strip()
        if raw_dir:
            data_dirs.append(Path(os.path.abspath(base / Path(raw_dir).expanduser())))
        for name in _MASTER_VARS:
            value = values.get(name, "").strip()
            if not value:
                continue
            if name == "YOAO_MASTER_KEY_FILE":
                value = os.path.abspath(base / Path(value).expanduser())
            if name in external and external[name] != value:
                raise CredentialInitError(
                    f"Conflicting {name} sources. Restore the original configuration."
                )
            external[name] = value
    if len({item.resolve() for item in data_dirs}) > 1:
        raise CredentialInitError("Conflicting YOAO_DATA_DIR and runtime configuration")
    if len(external) > 1:
        raise CredentialInitError(
            "Mutual exclusion violation: set only one of YOAO_MASTER_KEY and YOAO_MASTER_KEY_FILE"
        )
    data_dir = data_dirs[0] if data_dirs else secrets_dir.parent
    if data_dir.resolve() == Path("/"):
        raise CredentialInitError("YOAO_DATA_DIR cannot be the filesystem root")
    paths = YoaoPaths(data_dir)
    canonical_key = paths.master_key_file
    if mode is None:
        mode = "bare-metal" if cfg else "compose"
    root = _MasterRoot(mode, data_dir, external)
    resolved_root_path = root.path.resolve()
    candidates = {
        canonical_key,
        data_dir / "master.key",
        data_dir / "plugin-keys" / "master.key",
        secrets_dir / "master.key",
        secrets_dir.parent / "master.key",
        secrets_dir.parent / "keys" / "master.key",
    }
    for candidate in candidates:
        if candidate.is_symlink() or (
            candidate.exists()
            and (
                root.source == "YOAO_MASTER_KEY"
                or candidate.resolve() != resolved_root_path
            )
        ):
            raise CredentialInitError(
                f"Conflicting master key at {candidate}. Restore the original key and configuration."
            )
    derived = paths.capabilities_dir
    for directory in (
        canonical_key.parent,
        derived,
        derived / "deployer",
        derived / "schedule",
        derived / "channel",
        derived / "notification",
        derived / "inference",
    ):
        if directory.is_symlink() or (directory.exists() and not directory.is_dir()):
            raise CredentialInitError("Expected real key and role directories")
    for path in (root.fingerprint_file, root.deployer_cap_file):
        if path.is_symlink() or (path.exists() and not path.is_file()):
            raise CredentialInitError("Invalid fingerprint or deployer credential file")
    env_path = env_file.resolve()
    if env_path in {
        root.path,
        root.fingerprint_file,
        secrets_dir,
    } or env_path.is_relative_to(derived):
        raise CredentialInitError(
            "Environment file conflicts with the persisted credentials"
        )
    if not root.external and root.path.is_relative_to(secrets_dir):
        raise CredentialInitError(
            "Automatic master keys cannot be stored in the secrets directory"
        )
    if root.source == "YOAO_MASTER_KEY_FILE":
        reserved = {
            secrets_dir / name
            for spec in CREDENTIAL_SPECS
            if spec.kind != "master_key"
            for name in (spec.filename, spec.public_keys_filename)
            if name
        }
        if (
            root.path in reserved
            or root.path == root.fingerprint_file
            or root.path.is_relative_to(derived)
        ):
            raise CredentialInitError(
                "External master key file conflicts with a generated credential"
            )
    return root


def resolve_offline_master_key(
    *,
    env_file: Path,
    secrets_dir: Path | None,
    runtime_config: RuntimeConfig | None,
    mode: Mode | None,
    master_key: str | None,
    master_key_file: Path | None,
) -> bytes:
    env_file, secrets_dir = _credential_paths(env_file, secrets_dir, runtime_config)
    root = _master_root(
        env_file,
        secrets_dir,
        parse_env_file(env_file),
        runtime_config,
        mode,
        overrides={
            "YOAO_MASTER_KEY": master_key or "",
            "YOAO_MASTER_KEY_FILE": str(master_key_file) if master_key_file else "",
        },
    )
    return root.read()


def _has_existing_data(
    root: _MasterRoot, env_file: Path, secrets_dir: Path, cfg: RuntimeConfig | None
) -> bool:
    if secrets_dir.exists() and any(secrets_dir.iterdir()):
        return True
    if not root.data_dir.exists():
        return False
    paths = YoaoPaths(root.data_dir)
    allowed = {env_file.absolute(), secrets_dir, paths.keys_dir}
    if cfg:
        allowed.update(
            (
                cfg.path,
                cfg.state_dir,
                cfg.runner_state_root.parent,
                cfg.runner_package_root,
            )
        )
        if cfg.state_dir.exists() and any(
            child not in {cfg.tool_shim_dir, cfg.beat_schedule.parent}
            for child in cfg.state_dir.iterdir()
        ):
            return True
        for path in (
            cfg.runner_state_root,
            cfg.runner_package_root,
            cfg.beat_schedule.parent,
        ):
            if path.exists() and any(path.iterdir()):
                return True
    return any(
        child not in allowed and not paths.is_empty_mount(child)
        for child in root.data_dir.iterdir()
    ) or (paths.keys_dir.exists() and any(paths.keys_dir.iterdir()))


def _runner_owner(runner_user: str | None) -> Any | None:
    if pwd is None:
        return None
    uid = current_uid()
    if not runner_user:
        if not is_unix_root():
            return None
        runner_user = resolve_non_root_runner_identity()["runner_user"]
    try:
        owner = pwd.getpwnam(runner_user)
    except KeyError:
        raise CredentialInitError(f"Unknown runner account {runner_user}") from None
    if owner.pw_uid == 0 or (uid is not None and uid not in (0, owner.pw_uid)):
        raise CredentialInitError(
            "Use the non-root runner account or run init as root with --runner-user"
        )
    return owner


def _issue_credentials(root: _MasterRoot, master: bytes, owner: Any | None) -> None:
    if not root.fingerprint_file.exists():
        _atomic_write_bytes(
            root.fingerprint_file,
            (compute_master_key_fingerprint(master) + "\n").encode(),
            replace=False,
        )
    deployer_dir = root.deployer_cap_file.parent
    if owner is not None and is_unix_root():
        deployer_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        deployer_dir.chmod(0o700)
        os.chown(deployer_dir, owner.pw_uid, owner.pw_gid)
        for parent in (root.data_dir, deployer_dir.parent):
            parent.chmod(stat.S_IMODE(parent.stat().st_mode) | 0o011)
    materialize_role_credentials(master, root.data_dir)


def check_credentials(
    *,
    env_file: Path | None = None,
    secrets_dir: Path | None = None,
    mode: Mode | None = None,
    capabilities: tuple[str, ...] = ("core", "format", "notifications", "connectors"),
    existing_data: bool = False,
    runtime_config: RuntimeConfig | None = None,
) -> dict[str, object]:
    cfg = runtime_config or load_optional_runtime_config()
    caps = resolve_capabilities(capabilities)
    specs = _selected_specs(caps)
    try:
        env_file, secrets_dir = _credential_paths(env_file, secrets_dir, cfg)
        env_map = parse_env_file(env_file)
        root = _master_root(env_file, secrets_dir, env_map, cfg, mode)
        mode = root.mode
        if root.external or root.path.exists():
            root.read()
            env_map.update(root.external or {"YOAO_MASTER_KEY_FILE": str(root.path)})
        elif existing_data or _has_existing_data(root, env_file, secrets_dir, cfg):
            raise CredentialInitError(
                "Existing data requires its original master.key. Restore from backup."
            )
    except CredentialInitError as exc:
        return {
            "ok": False,
            "errors": [str(exc)],
            "recovery_hints": [
                "Restore the matching master key and data before starting."
            ],
        }
    errors: list[str] = []
    warnings: list[str] = []
    recovery_hints: list[str] = []

    if secrets_dir.exists():
        errors.extend(ensure_private_dir(secrets_dir, create=False))

    generated_items: list[dict[str, object]] = []
    resolved_values: dict[str, str] = {}
    jwt_secret = env_map.get("SECRET_KEY", "").strip()

    for spec in specs:
        value, source, spec_errors = _read_spec_state(spec, env_map)
        errors.extend(spec_errors)
        status = "configured" if value else "missing"

        if value is None and not spec_errors:
            if existing_data and spec.encryption_at_rest:
                errors.append(
                    f"Existing data requires {spec.primary_var} (or {spec.file_var}) to decrypt historical rows."
                )
                recovery_hints.append(
                    f"Restore {spec.filename} from backup or configure {spec.file_var} pointing to the original key before starting."
                )
            else:
                warnings.append(f"{spec.spec_id} is not configured yet.")

        if value is not None:
            if source == "file" and spec.file_var:
                raw_file_path = env_map.get(spec.file_var, "").strip()
                if raw_file_path and not Path(raw_file_path).is_absolute():
                    warnings.append(
                        f"{spec.file_var} uses a relative path ({raw_file_path}); use an absolute path so services starting from subdirectories can locate it."
                    )
            if spec.kind == "fernet" and not is_valid_fernet_keyring(value):
                errors.append(
                    f"{spec.spec_id} does not contain a valid Fernet key or comma-separated keyring."
                )
            elif spec.kind == "token" and len(value) < 32:
                errors.append(f"{spec.spec_id} token must be at least 32 characters.")
            elif spec.kind == "jwt_secret" and len(value) < 32:
                errors.append("SECRET_KEY must be at least 32 characters.")
            elif spec.kind == "ed25519_keyring":
                try:
                    payload = json.loads(value)
                    if not isinstance(payload, dict) or not payload:
                        raise ValueError("keyring must be a non-empty JSON object")
                    derive_ed25519_public_keys(payload)
                    active_kid = env_map.get(spec.active_kid_var or "", "").strip()
                    if not active_kid or active_kid not in payload:
                        errors.append(
                            f"{spec.active_kid_var} ({active_kid!r}) must reference a key id in {spec.file_var}."
                        )
                except Exception as exc:
                    errors.append(f"{spec.spec_id} invalid Ed25519 keyring: {exc}")

            if spec.kind != "jwt_secret" and jwt_secret and value == jwt_secret:
                errors.append(
                    f"JWT isolation violation: {spec.spec_id} reuses SECRET_KEY. Generate an independent credential."
                )
            if spec.kind in {"master_key", "fernet", "token"}:
                resolved_values[spec.spec_id] = value

            for paired_var in spec.paired_file_vars:
                paired_path = env_map.get(paired_var, "").strip()
                if source == "file" and paired_path:
                    perm_err = check_secret_file_permissions(Path(paired_path))
                    if perm_err:
                        errors.append(perm_err)
                    elif Path(paired_path).read_text(encoding="utf-8").strip() != value:
                        errors.append(
                            f"Paired credential mismatch between {spec.file_var} and {paired_var}."
                        )

        generated_items.append(
            {
                "spec_id": spec.spec_id,
                "capability": spec.capability,
                "kind": spec.kind,
                "primary_var": spec.primary_var,
                "file_var": spec.file_var,
                "paired_file_vars": list(spec.paired_file_vars),
                "consumers": list(spec.consumers),
                "source": source or "unset",
                "status": status,
                "encryption_at_rest": spec.encryption_at_rest,
            }
        )

    seen_values: dict[str, str] = {}
    for spec_id, val in resolved_values.items():
        if val in seen_values:
            errors.append(
                f"Credential reuse detected between {seen_values[val]} and {spec_id}; each purpose must use an independent secret."
            )
        else:
            seen_values[val] = spec_id

    db_url = env_map.get("DATABASE_URL", "").strip()
    migration_url = env_map.get("MIGRATION_DATABASE_URL", "").strip()
    if migration_url and db_url and migration_url == db_url:
        warnings.append(
            "MIGRATION_DATABASE_URL equals DATABASE_URL; separate migration owner and ordinary runtime DB roles for production."
        )

    for account in RESTRICTED_DB_ACCOUNTS:
        if account.capability not in caps:
            continue
        direct_val = env_map.get(account.env_var, "").strip()
        file_val = env_map.get(account.file_var, "").strip()
        if direct_val and file_val:
            errors.append(
                f"Mutual exclusion violation: both {account.env_var} and {account.file_var} are set."
            )
        if (
            not account.runtime_forbidden
            and migration_url
            and direct_val
            and direct_val == migration_url
        ):
            errors.append(
                f"Privilege separation violation: {account.env_var} reuses MIGRATION_DATABASE_URL."
            )

    ext_deps = [
        {
            "dep_id": dep.dep_id,
            "capability": dep.capability,
            "env_vars": list(dep.env_vars),
            "configured": all(
                bool(env_map.get(var, "").strip()) for var in dep.env_vars
            ),
            "consumers": list(dep.consumers),
            "description": dep.description,
        }
        for dep in EXTERNAL_DEPENDENCIES
        if dep.capability in caps
    ]
    db_accounts = [
        {
            "account_id": acc.account_id,
            "capability": acc.capability,
            "env_var": acc.env_var,
            "file_var": acc.file_var,
            "consumers": list(acc.consumers),
            "grant_sql": acc.grant_sql,
            "runtime_forbidden": acc.runtime_forbidden,
            "configured": bool(
                env_map.get(acc.env_var, "").strip()
                or env_map.get(acc.file_var, "").strip()
            ),
            "description": acc.description,
        }
        for acc in RESTRICTED_DB_ACCOUNTS
        if acc.capability in caps
    ]

    deployer_net = env_map.get("PLUGIN_DEPLOYER_DOCKER_NETWORK", "yoao-plugins").strip()
    if deployer_net == "host" or not _DOCKER_NETWORK_RE.fullmatch(deployer_net):
        errors.append(
            f"PLUGIN_DEPLOYER_DOCKER_NETWORK ({deployer_net!r}) must be an explicit non-host Docker network."
        )
    raw_state_root = env_map.get("PLUGIN_DEPLOYER_STATE_ROOT", "").strip()
    if raw_state_root:
        state_root_path = Path(raw_state_root)
        if state_root_path.exists():
            errors.extend(ensure_private_dir(state_root_path, create=False))

    raw_build_roots = env_map.get("PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS", "").strip()
    parsed_build_roots: list[str] = []
    if raw_build_roots:
        parsed_build_roots, build_root_issues = validate_allowed_build_roots_config(
            raw_build_roots, create_missing=False
        )
        errors.extend(build_root_issues)

    default_state_root = (
        cfg.runner_state_root
        if cfg is not None
        else YoaoPaths(root.data_dir).plugins_state_dir
    )
    derived_deployer_path = root.deployer_cap_file
    deployer_cap_ok = False
    if derived_deployer_path.exists():
        deployer_perm_err = check_secret_file_permissions(derived_deployer_path)
        if deployer_perm_err:
            errors.append(deployer_perm_err)
        else:
            deployer_cap_ok = bool(
                derived_deployer_path.read_text(encoding="utf-8").strip()
            )
    host_runner_summary = {
        "deployment_name": env_map.get(
            "PLUGIN_DEPLOYER_DEPLOYMENT_NAME", "local"
        ).strip()
        or "local",
        "api_url": _default_plugin_deployer_api_url(mode, env_map, cfg),
        "endpoint_host": env_map.get(
            "PLUGIN_DEPLOYER_ENDPOINT_HOST",
            "host.docker.internal"
            if mode == "compose"
            else (cfg.connect_host if cfg is not None else "127.0.0.1"),
        ).strip(),
        "docker_network": deployer_net,
        "allowed_ports": env_map.get(
            "PLUGIN_DEPLOYER_ALLOWED_PORTS",
            cfg.runner_allowed_ports if cfg is not None else "18100-18120",
        ).strip(),
        "state_root": raw_state_root or str(default_state_root),
        "allowed_build_roots": parsed_build_roots,
        "deployer_cap_file": str(derived_deployer_path),
        "token_configured": deployer_cap_ok,
    }

    return {
        "ok": len(errors) == 0,
        "mode": mode,
        "env_file": str(env_file),
        "secrets_dir": str(secrets_dir),
        "capabilities": list(caps),
        "external_dependencies": ext_deps,
        "restricted_db_accounts": db_accounts,
        "generated_items": generated_items,
        "host_runner": host_runner_summary,
        "errors": errors,
        "warnings": warnings,
        "recovery_hints": recovery_hints,
    }


def initialize_credentials(
    *,
    env_file: Path | None = None,
    secrets_dir: Path | None = None,
    mode: Mode | None = None,
    security_profile: SecurityProfile = "default",
    capabilities: tuple[str, ...] = ("core", "format", "notifications", "connectors"),
    existing_data: bool = False,
    dry_run: bool = False,
    runner_user: str | None = None,
    runner_group: str | None = None,
    docker_group: str = "docker",
    allow_no_docker: bool = False,
    program_dir: Path | None = None,
    runtime_config: RuntimeConfig | None = None,
) -> dict[str, object]:
    cfg = runtime_config or load_optional_runtime_config()
    env_file, secrets_dir = _credential_paths(env_file, secrets_dir, cfg)
    caps = resolve_capabilities(capabilities)
    root = _master_root(env_file, secrets_dir, parse_env_file(env_file), cfg, mode)
    lock = None
    if not dry_run:
        root.data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        lock = acquire_file_lock(
            root.data_dir.parent / f".{root.data_dir.name}.yoao-init.lock",
            blocking=True,
        )
    try:
        env_map = parse_env_file(env_file)
        if _master_root(env_file, secrets_dir, env_map, cfg, mode) != root:
            raise CredentialInitError(
                "Master key configuration changed during initialization"
            )
        return _initialize(
            env_file=env_file,
            secrets_dir=secrets_dir,
            caps=caps,
            root=root,
            env_map=env_map,
            cfg=cfg,
            existing_data=existing_data,
            dry_run=dry_run,
            security_profile=security_profile,
            runner_user=runner_user,
            runner_group=runner_group,
            docker_group=docker_group,
            allow_no_docker=allow_no_docker,
            program_dir=program_dir,
        )
    finally:
        if lock is not None:
            lock.close()


def _initialize(
    *,
    env_file: Path,
    secrets_dir: Path,
    caps: tuple[str, ...],
    root: _MasterRoot,
    env_map: dict[str, str],
    cfg: RuntimeConfig | None,
    existing_data: bool,
    dry_run: bool,
    security_profile: SecurityProfile,
    runner_user: str | None,
    runner_group: str | None,
    docker_group: str,
    allow_no_docker: bool,
    program_dir: Path | None,
) -> dict[str, object]:
    mode = root.mode
    specs = _selected_specs(caps)
    if secrets_dir.exists():
        issues = ensure_private_dir(secrets_dir, create=False)
        if issues:
            raise CredentialInitError("\n".join(issues))
    owner = _runner_owner(runner_user)
    fresh = not root.external and not root.path.exists()
    if fresh and (
        existing_data or _has_existing_data(root, env_file, secrets_dir, cfg)
    ):
        raise CredentialInitError(
            "Refusing to create a new master key for existing data. Restore the original master key."
        )
    master = None if fresh and dry_run else root.read(create=fresh)
    if not dry_run:
        secrets_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
    updates: dict[str, str] = {}
    if env_map.get("YOAO_DATA_DIR") != str(root.data_dir):
        updates["YOAO_DATA_DIR"] = str(root.data_dir)
    created: list[str] = []
    preserved: list[str] = []
    paired_assignments: dict[str, str] = {}

    if "PLUGIN_SECURITY_PROFILE" not in env_map and security_profile == "strict":
        updates["PLUGIN_SECURITY_PROFILE"] = "strict"

    for spec in specs:
        if spec.kind == "master_key":
            (created if fresh else preserved).append(spec.spec_id)
            continue
        value, source, spec_errors = _read_spec_state(spec, env_map)
        if spec_errors:
            raise CredentialInitError("\n".join(spec_errors))

        if value is not None:
            preserved.append(spec.spec_id)
            if spec.file_var and source == "file":
                primary_path = env_map.get(spec.file_var, "").strip()
                for paired_var in spec.paired_file_vars:
                    if not env_map.get(paired_var, "").strip():
                        updates[paired_var] = primary_path
                        paired_assignments[paired_var] = primary_path
            continue

        if existing_data and spec.encryption_at_rest:
            raise CredentialInitError(
                f"Refusing to generate a new {spec.primary_var} when --existing-data is set. "
                f"Restore the original {spec.filename} from backup or configure {spec.file_var} "
                f"so existing ciphertext remains readable."
            )

        target_path = secrets_dir / spec.filename
        if target_path.exists():
            perm_err = check_secret_file_permissions(target_path)
            if perm_err:
                raise CredentialInitError(perm_err)
            existing_disk_value = target_path.read_text(encoding="utf-8").strip()
            if existing_disk_value:
                if spec.kind == "jwt_secret":
                    updates[spec.primary_var] = existing_disk_value
                elif spec.kind == "ed25519_keyring":
                    payload = json.loads(existing_disk_value)
                    active_kid = next(iter(payload.keys()))
                    updates[spec.file_var or spec.primary_var] = str(target_path)
                    if spec.active_kid_var:
                        updates[spec.active_kid_var] = active_kid
                else:
                    if spec.file_var:
                        updates[spec.file_var] = str(target_path)
                        for paired_var in spec.paired_file_vars:
                            updates[paired_var] = str(target_path)
                            paired_assignments[paired_var] = str(target_path)
                    else:
                        updates[spec.primary_var] = existing_disk_value
                preserved.append(spec.spec_id)
                continue

        if spec.kind == "jwt_secret":
            new_secret = generate_token(48)
            updates[spec.primary_var] = new_secret
            created.append(spec.spec_id)
        elif spec.kind == "fernet":
            new_key = generate_fernet_key()
            if not dry_run:
                _atomic_write_bytes(
                    target_path, (new_key + "\n").encode("ascii"), mode=0o600
                )
            if spec.file_var:
                updates[spec.file_var] = str(target_path)
                updates[spec.primary_var] = ""
                for paired_var in spec.paired_file_vars:
                    updates[paired_var] = str(target_path)
                    paired_assignments[paired_var] = str(target_path)
            created.append(spec.spec_id)
        elif spec.kind == "token":
            new_token = generate_token(36)
            if not dry_run:
                _atomic_write_bytes(
                    target_path, (new_token + "\n").encode("ascii"), mode=0o600
                )
            if spec.file_var:
                updates[spec.file_var] = str(target_path)
                if spec.primary_var != spec.file_var:
                    updates[spec.primary_var] = ""
                for paired_var in spec.paired_file_vars:
                    updates[paired_var] = str(target_path)
                    paired_assignments[paired_var] = str(target_path)
            created.append(spec.spec_id)
        elif spec.kind == "ed25519_keyring":
            kid, seed_b64, pub_b64 = generate_ed25519_keypair()
            private_payload = (
                json.dumps({kid: seed_b64}, indent=2, sort_keys=True) + "\n"
            )
            public_payload = json.dumps({kid: pub_b64}, indent=2, sort_keys=True) + "\n"
            if not dry_run:
                _atomic_write_bytes(
                    target_path, private_payload.encode("utf-8"), mode=0o600
                )
                if spec.public_keys_filename:
                    pub_path = secrets_dir / spec.public_keys_filename
                    _atomic_write_bytes(
                        pub_path, public_payload.encode("utf-8"), mode=0o644
                    )
            updates[spec.file_var or spec.primary_var] = str(target_path)
            if spec.active_kid_var:
                updates[spec.active_kid_var] = kid
            created.append(spec.spec_id)

    host_runner_units: dict[str, object] | None = None
    if "core" in caps:
        configured_state_root = env_map.get("PLUGIN_DEPLOYER_STATE_ROOT", "").strip()
        state_root_path = (
            Path(configured_state_root).expanduser().resolve()
            if configured_state_root
            else (
                cfg.runner_state_root
                if cfg is not None
                else YoaoPaths(root.data_dir).plugins_state_dir
            )
        )
        state_issues = ensure_private_dir(state_root_path, create=not dry_run)
        if state_issues and not dry_run:
            raise CredentialInitError("\n".join(state_issues))
        configured_build_roots = env_map.get(
            "PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS", ""
        ).strip()
        if configured_build_roots:
            normalized_roots, build_root_issues = validate_allowed_build_roots_config(
                configured_build_roots, create_missing=not dry_run
            )
        else:
            default_package_root = (
                cfg.runner_package_root
                if cfg is not None
                else YoaoPaths(root.data_dir).plugins_packages_dir
            )
            normalized_roots, build_root_issues = validate_allowed_build_roots_config(
                str(default_package_root), create_missing=not dry_run
            )
        if build_root_issues or not normalized_roots:
            raise CredentialInitError(
                "\n".join(build_root_issues)
                or "At least one controlled PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS directory is required"
            )
        runner_defaults = {
            "PLUGIN_DEPLOYER_DEPLOYMENT_NAME": "local",
            "PLUGIN_DEPLOYER_API_URL": _default_plugin_deployer_api_url(
                mode, env_map, cfg
            ),
            "PLUGIN_DEPLOYER_ENDPOINT_HOST": (
                "host.docker.internal"
                if mode == "compose"
                else (cfg.connect_host if cfg is not None else "127.0.0.1")
            ),
            "PLUGIN_DEPLOYER_DOCKER_NETWORK": "yoao-plugins",
            "PLUGIN_DEPLOYER_ALLOWED_IMAGE_HOSTS": "ghcr.io,docker.io",
            "PLUGIN_DEPLOYER_ALLOWED_PORTS": (
                cfg.runner_allowed_ports if cfg is not None else "18100-18120"
            ),
            "PLUGIN_DEPLOYER_STATE_ROOT": str(state_root_path),
            "PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS": ",".join(normalized_roots),
        }
        if allow_no_docker:
            runner_defaults["PLUGIN_DEPLOYER_ALLOW_NO_DOCKER"] = "true"
        for key, default_val in runner_defaults.items():
            if not env_map.get(key, "").strip() and key not in updates:
                updates[key] = default_val
        if (
            cfg is not None
            and env_map.get("PLUGIN_DEPLOYER_API_URL", "").strip() != cfg.api_url
        ):
            updates["PLUGIN_DEPLOYER_API_URL"] = cfg.api_url
        gpu_pub_path = secrets_dir / "gpu_lifecycle_verify_public_keys.json"
        if (
            gpu_pub_path.is_file()
            and not env_map.get("GPU_LIFECYCLE_VERIFY_PUBLIC_KEYS_FILE", "").strip()
        ):
            updates["GPU_LIFECYCLE_VERIFY_PUBLIC_KEYS_FILE"] = str(gpu_pub_path)
        host_runner_units = render_plugin_deployer_systemd_units(
            runtime_config=cfg,
            program_dir=program_dir,
            env_file=env_file,
            runtime_dir=root.data_dir,
            runner_user=runner_user,
            runner_group=runner_group,
            docker_group=docker_group,
            write_files=not dry_run,
        )

    if updates and not dry_run:
        write_env_file_atomic(env_file, updates)

    if master is not None and not dry_run:
        _issue_credentials(root, master, owner)

    report = check_credentials(
        env_file=env_file,
        secrets_dir=secrets_dir,
        mode=mode,
        capabilities=caps,
        existing_data=existing_data,
        runtime_config=cfg,
    )
    if host_runner_units is not None and isinstance(report.get("host_runner"), dict):
        report["host_runner"] = {**report["host_runner"], **host_runner_units}
    return {
        **report,
        "dry_run": dry_run,
        "created": created,
        "preserved": preserved,
        "paired_assignments": paired_assignments,
        "manual_internal_keys_required": 0,
        "unexpected_rotations": 0,
    }


def _paired_exports(
    database_dump: Path | None, artifacts_archive: Path | None, fingerprint: str
) -> dict[str, str]:
    if database_dump is None and artifacts_archive is None:
        return {}
    if database_dump is None or artifacts_archive is None:
        raise CredentialInitError(
            "Provide both --database-dump and --artifacts-archive"
        )
    for path in (database_dump, artifacts_archive):
        if path.is_symlink() or not path.is_file() or not path.stat().st_size:
            raise CredentialInitError(f"Missing or empty offline export: {path}")
    if database_dump.samefile(artifacts_archive):
        raise CredentialInitError(
            "The database and artifact exports must be separate files"
        )

    digest = hashlib.sha256()
    columns: list[bytes] | None = None
    found = complete = False
    with database_dump.open("rb") as stream:
        for line in stream:
            digest.update(line)
            if columns is None:
                if line.startswith(b"COPY public.system_settings ("):
                    match = re.fullmatch(
                        rb"COPY public\.system_settings \(([^)]+)\) FROM stdin;",
                        line.rstrip(),
                    )
                    if not match:
                        raise CredentialInitError("Invalid system_settings COPY header")
                    columns = [item.strip(b' "') for item in match[1].split(b",")]
                    if columns.count(b"key") != 1 or columns.count(b"value_json") != 1:
                        raise CredentialInitError(
                            "Missing key or value_json in system_settings"
                        )
                elif line.rstrip() == b"-- PostgreSQL database dump complete":
                    complete = True
                continue
            if line.rstrip() == b"\\.":
                columns = None
                continue
            row = line.rstrip(b"\r\n").split(b"\t")
            if len(row) != len(columns):
                raise CredentialInitError("Incomplete system_settings COPY row")
            if row[columns.index(b"key")] == b"master_key_fingerprint":
                if (
                    found
                    or row[columns.index(b"value_json")]
                    != json.dumps(fingerprint).encode()
                ):
                    raise CredentialInitError(
                        "Database dump and master key do not match"
                    )
                found = True
    if not found or not complete or columns is not None:
        raise CredentialInitError(
            "Expected a complete plain pg_dump with the master key fingerprint"
        )
    with artifacts_archive.open("rb") as stream:
        artifact_digest = hashlib.file_digest(stream, "sha256").hexdigest()
    return {"database_dump": digest.hexdigest(), "artifacts_archive": artifact_digest}


def _manifest_mac(master: bytes, manifest: dict[str, object]) -> str:
    key = hkdf_sha256(master, info=b"yoao/v1/credential-backup")
    payload = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()
    return hmac.digest(key, payload, "sha256").hex()


def _snapshot_environment(
    text: str,
    *,
    source_data: Path,
    source_secrets: Path,
    data_dir: Path,
    secrets_dir: Path,
    files: Mapping[str, bytes],
    external: Mapping[str, str],
) -> bytes:
    updates = {"YOAO_DATA_DIR": str(data_dir), **external}
    for name, value in _parse_env(text).items():
        if name in _MASTER_VARS:
            raise CredentialInitError(
                "Backup must not contain external master key settings"
            )
        if name.endswith("_FILE") and value:
            path = Path(value)
            if path.parent == source_secrets:
                if f"secrets/{path.name}" not in files:
                    raise CredentialInitError(
                        f"Backup is missing the file referenced by {name}"
                    )
                updates[name] = str(secrets_dir / path.name)
        if name in {
            "PLUGIN_DEPLOYER_STATE_ROOT",
            "PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS",
        }:
            updates[name] = ",".join(
                str(data_dir / path.relative_to(source_data))
                if path.is_relative_to(source_data)
                else str(path)
                for path in map(Path, value.split(","))
            )
    return _render_env(text, updates)


def backup_credentials(
    *,
    env_file: Path | None = None,
    secrets_dir: Path | None = None,
    backup_dir: Path,
    mode: Mode | None = None,
    runtime_config: RuntimeConfig | None = None,
    database_dump: Path | None = None,
    artifacts_archive: Path | None = None,
) -> dict[str, object]:
    cfg = runtime_config or load_optional_runtime_config()
    env_file, secrets_dir = _credential_paths(env_file, secrets_dir, cfg)
    if secrets_dir.exists():
        issues = ensure_private_dir(secrets_dir, create=False)
        if issues:
            raise CredentialInitError("\n".join(issues))
    env_text = env_file.read_text(encoding="utf-8") if env_file.exists() else ""
    root = _master_root(env_file, secrets_dir, _parse_env(env_text), cfg, mode)
    master = root.read()
    fingerprint = compute_master_key_fingerprint(master)
    exports = _paired_exports(database_dump, artifacts_archive, fingerprint)
    if backup_dir.resolve().is_relative_to(secrets_dir.resolve()):
        raise CredentialInitError("Store the backup outside the secrets directory")
    if backup_dir.is_symlink() or (
        backup_dir.exists() and (not backup_dir.is_dir() or any(backup_dir.iterdir()))
    ):
        raise CredentialInitError("Use a new or empty backup directory")

    files: dict[str, bytes] = {}
    if secrets_dir.exists():
        for child in secrets_dir.iterdir():
            if child == root.path or child == env_file.absolute():
                continue
            if child.is_symlink() or not child.is_file():
                raise CredentialInitError(f"Expected a regular secret file: {child}")
            files[f"secrets/{child.name}"] = child.read_bytes()

    clean_env = "\n".join(
        line
        for line in env_text.splitlines()
        if not (
            (match := _ENV_LINE_RE.match(line.strip())) and match[1] in _MASTER_VARS
        )
    )
    files["env.backup"] = _snapshot_environment(
        clean_env,
        source_data=root.data_dir,
        source_secrets=secrets_dir,
        data_dir=root.data_dir,
        secrets_dir=secrets_dir,
        files=files,
        external={},
    )
    if root.source == "YOAO_MASTER_KEY":
        raw = root.external[root.source].encode()
    else:
        raw = root.path.read_bytes()
    if not raw.strip() or any(raw.strip() in data for data in files.values()):
        raise CredentialInitError(
            "Master key material must not be reused in other credentials"
        )
    if not root.external:
        if not secrets.compare_digest(_snapshot_master(raw), master):
            raise CredentialInitError("Master key changed while preparing the snapshot")
        files["master.key"] = raw
    manifest: dict[str, object] = {
        "version": 2,
        "mode": root.mode,
        "master_key_source": root.source,
        "requires_external_master_key": bool(root.external),
        "master_key_fingerprint": fingerprint,
        "data_dir": str(root.data_dir),
        "secrets_dir": str(secrets_dir),
        "paired_exports": exports,
        "files": {
            name: hashlib.sha256(data).hexdigest() for name, data in files.items()
        },
    }
    manifest["mac"] = _manifest_mac(master, manifest)
    backup_dir.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=backup_dir.parent) as tmp:
        staging = Path(tmp)
        (staging / "secrets").mkdir(mode=0o700)
        for name, data in files.items():
            _atomic_write_bytes(staging / name, data)
        _atomic_write_bytes(
            staging / "manifest.json",
            (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode(),
        )
        staging.rename(backup_dir)
    return {
        "backup_dir": str(backup_dir),
        "file_count": len(files),
        "master_key_source": root.source,
        "requires_external_master_key": bool(root.external),
        "paired_exports": bool(exports),
    }


def _snapshot_master(raw: bytes) -> bytes:
    if not raw.strip():
        raise CredentialInitError("Empty backed-up master key")
    try:
        return resolve_master_key_bytes(
            environ={"YOAO_MASTER_KEY": raw.decode("ascii")}
        )
    except (UnicodeError, MasterKeyError):
        raise CredentialInitError("Invalid backed-up master key") from None


def _unique_fields(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise CredentialInitError("Duplicate field in backup manifest")
    return result


def _read_snapshot(backup_dir: Path) -> tuple[dict, dict[str, bytes]]:
    for directory in (backup_dir, backup_dir / "secrets"):
        issues = ensure_private_dir(directory, create=False)
        if issues:
            raise CredentialInitError("\n".join(issues))
    manifest_path = backup_dir / "manifest.json"
    issue = check_secret_file_permissions(manifest_path)
    if issue:
        raise CredentialInitError(issue)
    try:
        manifest = json.loads(
            manifest_path.read_bytes(), object_pairs_hook=_unique_fields
        )
    except (UnicodeError, ValueError):
        raise CredentialInitError("Invalid backup manifest JSON") from None
    if (
        not isinstance(manifest, dict)
        or set(manifest)
        != {
            "version",
            "mode",
            "master_key_source",
            "master_key_fingerprint",
            "requires_external_master_key",
            "data_dir",
            "secrets_dir",
            "files",
            "paired_exports",
            "mac",
        }
        or type(manifest["version"]) is not int
        or manifest["version"] != 2
        or manifest["mode"] not in ("compose", "bare-metal")
        or manifest["master_key_source"] not in ("automatic", *_MASTER_VARS)
        or manifest["requires_external_master_key"]
        is not (manifest["master_key_source"] != "automatic")
        or not isinstance(manifest["files"], dict)
        or not isinstance(manifest["paired_exports"], dict)
        or not all(
            isinstance(manifest[key], str) and Path(manifest[key]).is_absolute()
            for key in ("data_dir", "secrets_dir")
        )
        or not all(
            isinstance(manifest[key], str) and _DIGEST.fullmatch(manifest[key])
            for key in ("master_key_fingerprint", "mac")
        )
    ):
        raise CredentialInitError("Invalid or unsupported backup manifest")
    expected = {"env.backup", "manifest.json", "secrets"}
    if manifest["master_key_source"] == "automatic":
        expected.add("master.key")
    if {p.name for p in backup_dir.iterdir()} != expected:
        raise CredentialInitError("Incomplete backup or unexpected backup files")
    names = expected - {"manifest.json", "secrets"}
    names.update(f"secrets/{p.name}" for p in (backup_dir / "secrets").iterdir())
    if names != manifest["files"].keys():
        raise CredentialInitError("Backup files do not match the manifest")
    files: dict[str, bytes] = {}
    for name in names:
        path = backup_dir / name
        issue = check_secret_file_permissions(path)
        if issue:
            raise CredentialInitError(issue)
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != manifest["files"][name]:
            raise CredentialInitError(f"Backup checksum mismatch for {name}")
        files[name] = data
    return manifest, files


def restore_credentials(
    *,
    env_file: Path | None = None,
    secrets_dir: Path | None = None,
    backup_dir: Path,
    mode: Mode | None = None,
    runtime_config: RuntimeConfig | None = None,
    database_dump: Path | None = None,
    artifacts_archive: Path | None = None,
    runner_user: str | None = None,
) -> dict[str, object]:
    manifest, files = _read_snapshot(backup_dir)
    cfg = runtime_config or load_optional_runtime_config()
    env_file, secrets_dir = _credential_paths(env_file, secrets_dir, cfg)
    if secrets_dir.exists():
        issues = ensure_private_dir(secrets_dir, create=False)
        if issues:
            raise CredentialInitError("\n".join(issues))
    if env_file.is_symlink() or (env_file.exists() and not env_file.is_file()):
        raise CredentialInitError("Restore requires a regular environment file")
    env_map = parse_env_file(env_file)
    root = _master_root(
        env_file,
        secrets_dir,
        env_map,
        cfg,
        mode or ("bare-metal" if cfg else manifest["mode"]),
    )
    owner = _runner_owner(runner_user)
    install_root = not root.external and not root.path.exists()
    if "master.key" in files:
        if root.external:
            raise CredentialInitError(
                "Automatic backup conflicts with the external master key configuration"
            )
        master = _snapshot_master(files["master.key"])
        if not install_root and not secrets.compare_digest(root.read(), master):
            raise CredentialInitError("Refusing to overwrite a different master key")
    else:
        if not root.external:
            raise CredentialInitError(
                "Configure the original externally managed master key before recovery"
            )
        master = root.read()
    fingerprint = root.verify(master)
    signature = manifest.pop("mac")
    if fingerprint != manifest["master_key_fingerprint"] or not secrets.compare_digest(
        _manifest_mac(master, manifest), signature
    ):
        raise CredentialInitError("Backup does not match the original key or manifest")
    if manifest["paired_exports"] != _paired_exports(
        database_dump, artifacts_archive, fingerprint
    ):
        raise CredentialInitError(
            "Provide the database dump and artifact archive paired with this backup"
        )

    try:
        text = files["env.backup"].decode("utf-8")
    except UnicodeError:
        raise CredentialInitError("Invalid backup environment encoding") from None
    restored_env = _snapshot_environment(
        text,
        source_data=Path(manifest["data_dir"]),
        source_secrets=Path(manifest["secrets_dir"]),
        data_dir=root.data_dir,
        secrets_dir=secrets_dir,
        files=files,
        external={
            key: value for key, value in root.external.items() if env_map.get(key)
        },
    )
    targets = {env_file.absolute(): restored_env}
    for name, data in files.items():
        if not name.startswith("secrets/"):
            continue
        target = secrets_dir / Path(name).name
        if (
            target in targets
            or target in (root.path, root.fingerprint_file)
            or target.is_symlink()
            or (target.exists() and not target.is_file())
        ):
            raise CredentialInitError("Unsafe or conflicting secret restore target")
        targets[target] = data

    if install_root:
        _atomic_write_bytes(root.path, files["master.key"], replace=False)
    secrets_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    public_keys = secrets_dir / "gpu_lifecycle_verify_public_keys.json"
    for target, data in targets.items():
        public = target == public_keys and target != env_file
        _atomic_write_bytes(target, data, mode=0o644 if public else 0o600)
    _issue_credentials(root, master, owner)
    return {
        "restored_count": len(files),
        "secrets_dir": str(secrets_dir),
        "env_file": str(env_file),
        "master_key_source": root.source,
        "paired_exports": bool(manifest["paired_exports"]),
    }


def rotate_credential(
    *,
    env_file: Path | None = None,
    secrets_dir: Path | None = None,
    spec_id: str,
    phase: Literal["stage", "activate", "finalize"] = "stage",
    mode: Mode | None = None,
    runtime_config: RuntimeConfig | None = None,
) -> dict[str, object]:
    cfg = runtime_config or load_optional_runtime_config()
    env_file, secrets_dir = _credential_paths(env_file, secrets_dir, cfg)
    spec = _SPEC_BY_ID.get(spec_id)
    if spec is None:
        raise CredentialInitError(
            f"Unknown credential spec_id: {spec_id}. Valid: {', '.join(sorted(_SPEC_BY_ID))}"
        )
    if spec.kind == "master_key":
        raise CredentialInitError(
            "The root key cannot be rotated independently of stored data"
        )
    env_map = parse_env_file(env_file)
    value, source, spec_errors = _read_spec_state(spec, env_map)
    if spec_errors:
        raise CredentialInitError("\n".join(spec_errors))
    if value is None:
        raise CredentialInitError(f"Cannot rotate unconfigured credential {spec_id}")
    if source == "file" and spec.file_var:
        root = _master_root(env_file, secrets_dir, env_map, cfg, mode)
        if root.path.exists() and root.path.samefile(env_map[spec.file_var]):
            raise CredentialInitError(
                "A credential rotation cannot replace the root key"
            )

    backup_root = (
        secrets_dir.parent / ".backups" / f"rotate-{spec_id}-{secrets.token_hex(4)}"
    )
    backup_credentials(
        env_file=env_file,
        secrets_dir=secrets_dir,
        backup_dir=backup_root,
        mode=mode,
        runtime_config=cfg,
    )

    if spec.kind == "fernet":
        if source != "file" or not spec.file_var:
            raise CredentialInitError(
                f"Rotation requires file-backed {spec.file_var}; migrate inline value first."
            )
        target_path = Path(env_map[spec.file_var])
        keys = [item.strip() for item in value.split(",") if item.strip()]
        if phase == "stage":
            new_key = generate_fernet_key()
            updated = ",".join([new_key, *keys])
            _atomic_write_bytes(
                target_path, (updated + "\n").encode("ascii"), mode=0o600
            )
            return {
                "spec_id": spec_id,
                "phase": "stage",
                "active_key_count": len(keys) + 1,
                "backup_dir": str(backup_root),
                "next_step": "Deploy/reload consumers, re-encrypt stored rows, then run rotate --phase finalize.",
            }
        if phase == "finalize":
            if len(keys) < 2:
                raise CredentialInitError(
                    f"{spec_id} has only {len(keys)} key; stage a rotation before finalizing."
                )
            _atomic_write_bytes(
                target_path, (keys[0] + "\n").encode("ascii"), mode=0o600
            )
            return {
                "spec_id": spec_id,
                "phase": "finalize",
                "active_key_count": 1,
                "retired_key_count": len(keys) - 1,
                "backup_dir": str(backup_root),
            }
        raise CredentialInitError(
            f"Unsupported phase {phase!r} for Fernet key rotation"
        )

    if spec.kind == "ed25519_keyring":
        target_path = Path(env_map[spec.file_var or spec.primary_var])
        keyring: dict[str, str] = json.loads(value)
        active_kid = env_map.get(spec.active_kid_var or "", "").strip()
        if phase == "stage":
            new_kid, new_seed, _ = generate_ed25519_keypair()
            keyring[new_kid] = new_seed
            public_keys = derive_ed25519_public_keys(keyring)
            _atomic_write_bytes(
                target_path,
                (json.dumps(keyring, indent=2, sort_keys=True) + "\n").encode("utf-8"),
                mode=0o600,
            )
            if spec.public_keys_filename:
                _atomic_write_bytes(
                    secrets_dir / spec.public_keys_filename,
                    (json.dumps(public_keys, indent=2, sort_keys=True) + "\n").encode(
                        "utf-8"
                    ),
                    mode=0o644,
                )
            return {
                "spec_id": spec_id,
                "phase": "stage",
                "staged_kid": new_kid,
                "active_kid": active_kid,
                "backup_dir": str(backup_root),
                "next_step": "Distribute updated public keys to GPU plugins, then run rotate --phase activate.",
            }
        if phase == "activate":
            candidates = [k for k in keyring if k != active_kid]
            if not candidates:
                raise CredentialInitError(
                    "No staged GPU signing key found to activate."
                )
            new_active = candidates[-1]
            if spec.active_kid_var:
                write_env_file_atomic(env_file, {spec.active_kid_var: new_active})
            return {
                "spec_id": spec_id,
                "phase": "activate",
                "previous_kid": active_kid,
                "active_kid": new_active,
                "backup_dir": str(backup_root),
                "next_step": "After transition window, run rotate --phase finalize to retire old keys.",
            }
        if phase == "finalize":
            if active_kid not in keyring:
                raise CredentialInitError(f"Active kid {active_kid!r} not in keyring")
            retained = {active_kid: keyring[active_kid]}
            public_keys = derive_ed25519_public_keys(retained)
            _atomic_write_bytes(
                target_path,
                (json.dumps(retained, indent=2, sort_keys=True) + "\n").encode("utf-8"),
                mode=0o600,
            )
            if spec.public_keys_filename:
                _atomic_write_bytes(
                    secrets_dir / spec.public_keys_filename,
                    (json.dumps(public_keys, indent=2, sort_keys=True) + "\n").encode(
                        "utf-8"
                    ),
                    mode=0o644,
                )
            return {
                "spec_id": spec_id,
                "phase": "finalize",
                "active_kid": active_kid,
                "retired_kids": sorted(k for k in keyring if k != active_kid),
                "backup_dir": str(backup_root),
            }

    if spec.kind == "token":
        new_token = generate_token(36)
        if source == "file" and spec.file_var:
            target_path = Path(env_map[spec.file_var])
            _atomic_write_bytes(
                target_path, (new_token + "\n").encode("ascii"), mode=0o600
            )
        else:
            write_env_file_atomic(env_file, {spec.primary_var: new_token})
        return {
            "spec_id": spec_id,
            "phase": phase,
            "rotated": True,
            "backup_dir": str(backup_root),
        }

    raise CredentialInitError(
        f"Rotation for {spec_id} ({spec.kind}) is not supported automatically"
    )


def grants_plan(*, capabilities: tuple[str, ...]) -> dict[str, object]:
    caps = resolve_capabilities(capabilities)
    accounts = [acc for acc in RESTRICTED_DB_ACCOUNTS if acc.capability in caps]
    sql_files = sorted({acc.grant_sql for acc in accounts})
    return {
        "capabilities": list(caps),
        "note": "Execute database role creation and grants using MIGRATION_DATABASE_URL in a dedicated maintenance step; never hand migration DSN to runtime processes.",
        "grant_sql_files": sql_files,
        "accounts": [
            {
                "account_id": acc.account_id,
                "env_var": acc.env_var,
                "file_var": acc.file_var,
                "consumers": list(acc.consumers),
                "grant_sql": acc.grant_sql,
                "runtime_forbidden": acc.runtime_forbidden,
            }
            for acc in accounts
        ],
    }
