"""Validation, qualification binding, and shared lifecycle gates for yoao-trainer/v1 plugins."""

from __future__ import annotations

from collections.abc import Sequence
from datetime import UTC, datetime
import ipaddress
import json
import math
import re
from typing import Any, Literal
from urllib.parse import urlsplit

from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession
from yoao.contracts.training.trainer_plugin import (
    TRAINER_PROTOCOL_VERSION,
    canonical_json_digest,
    trainer_entrypoint_digest,
)
from yoao.contracts.inference.plugin import validate_oci_digest_reference

from app.db.enums import UserRole
from app.schemas.trainer_plugin import (
    QualifyTrainerPluginRequest,
    RegisterTrainerPluginRequest,
    TrainerPluginRecord,
)
from app.services.identity_contracts import IdentityActorFacts

EXTENSION_MANIFEST_SCHEMA = "yoao-extension-manifest/v1"
PLUGIN_ID_RE = re.compile(r"^[a-z][a-z0-9._-]{1,127}$")
FRAMEWORK_ID_RE = re.compile(r"^[a-z][a-z0-9_-]{0,63}$")
OCI_DIGEST_RE = re.compile(r"^[^@\s]+@sha256:[0-9a-f]{64}$")
NUMERIC_HOST_RE = re.compile(
    r"^(?:[0-9]+|0[xX][0-9a-fA-F]+)(?:\.(?:[0-9]+|0[xX][0-9a-fA-F]+)){0,3}$"
)
TRAINER_CAPABILITIES = frozenset({"train", "evaluate", "preview", "export_weights"})
SHELL_EXECUTABLES = frozenset(
    {
        "sh",
        "bash",
        "dash",
        "zsh",
        "ash",
        "cmd",
        "powershell",
        "pwsh",
        "ksh",
        "fish",
        "csh",
        "tcsh",
        "env",
        "busybox",
        "toybox",
        "xargs",
        "sudo",
        "su",
        "doas",
        "nohup",
        "timeout",
        "setsid",
    }
)
SAFE_PYTHON_FLAGS = frozenset({"-u", "-B", "-I", "-s", "-S", "-E", "-O", "-OO"})
VALUE_PYTHON_FLAGS = frozenset({"-W", "-X"})
FORBIDDEN_NODE_FLAGS = frozenset({"-e", "--eval", "-p", "--print"})
ALLOWED_RESOURCE_KEYS = frozenset(
    {"memory_mb", "cpus", "pids_limit", "shm_size_mb", "gpu_memory_mb", "device"}
)
MIN_MEMORY_MB = 16
MAX_MEMORY_MB = 65536
MIN_PIDS_LIMIT = 16
MAX_PIDS_LIMIT = 4096
MIN_SHM_SIZE_MB = 16
MAX_SHM_SIZE_MB = 16384


def _has_control_chars(value: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def _validate_text(value: Any, *, field_name: str, max_length: int) -> str:
    if type(value) is not str:
        raise ValueError(f"{field_name} must be a string")
    cleaned = value.strip()
    if not cleaned or len(cleaned) > max_length or _has_control_chars(value):
        raise ValueError(f"{field_name} must be 1..{max_length} printable characters")
    return cleaned


def _validate_optional_text(
    value: Any, *, field_name: str, max_length: int
) -> str | None:
    if value is None:
        return None
    return _validate_text(value, field_name=field_name, max_length=max_length)


def _is_forbidden_public_host(hostname: str) -> bool:
    lowered = hostname.lower().rstrip(".")
    if lowered == "localhost" or lowered.endswith(".localhost"):
        return True
    try:
        addr = ipaddress.ip_address(lowered)
        if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
            addr = addr.ipv4_mapped
    except ValueError:
        return bool(NUMERIC_HOST_RE.fullmatch(lowered))
    return (
        addr.is_loopback
        or addr.is_link_local
        or addr.is_private
        or addr.is_multicast
        or addr.is_unspecified
        or addr.is_reserved
        or not addr.is_global
    )


def validate_homepage_url(value: Any) -> str | None:
    if value is None:
        return None
    if type(value) is not str:
        raise ValueError("homepage must be a string")
    if (
        not value
        or value != value.strip()
        or len(value) > 255
        or any(ord(ch) < 0x21 or ord(ch) > 0x7E for ch in value)
    ):
        raise ValueError("homepage must be a valid https:// URL up to 255 ASCII chars")
    try:
        parsed = urlsplit(value)
        hostname = parsed.hostname
        port = parsed.port
    except ValueError as exc:
        raise ValueError("homepage must be a valid https:// URL") from exc
    if (
        parsed.scheme != "https"
        or not hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.netloc.endswith(":")
        or (port is not None and not 1 <= port <= 65535)
        or _is_forbidden_public_host(hostname)
    ):
        raise ValueError(
            "homepage must be a public https:// URL without credentials or private hosts"
        )
    return value


def validate_entrypoint(entrypoint: Any) -> list[str]:
    if not isinstance(entrypoint, list) or not entrypoint:
        raise ValueError("entrypoint must be a non-empty list of strings")
    if len(entrypoint) > 64:
        raise ValueError("entrypoint has too many arguments")
    if any(
        type(arg) is not str or not arg or any(ch in arg for ch in "\x00\r\n")
        for arg in entrypoint
    ):
        raise ValueError("entrypoint arguments must be non-empty strings")
    head = entrypoint[0]
    if any(ch.isspace() for ch in head) or ".." in head.split("/"):
        raise ValueError("entrypoint executable must be a safe command path or name")
    basename = head.rsplit("/", 1)[-1].rsplit("\\", 1)[-1].lower()
    for suffix in (".exe", ".cmd", ".bat"):
        if basename.endswith(suffix):
            basename = basename[: -len(suffix)]
            break
    if not basename or basename in SHELL_EXECUTABLES:
        raise ValueError("entrypoint must not invoke a shell interpreter")
    if basename.startswith("python") or basename.startswith("pypy"):
        args = entrypoint[1:]
        idx = 0
        while idx < len(args):
            arg = args[idx]
            if arg == "--" or not arg.startswith("-"):
                break
            if arg == "-m":
                if idx + 1 >= len(args) or args[idx + 1].startswith("-"):
                    raise ValueError("entrypoint python -m requires a module name")
                break
            if arg in VALUE_PYTHON_FLAGS:
                if idx + 1 >= len(args):
                    raise ValueError(f"entrypoint option {arg} requires a value")
                idx += 2
                continue
            if arg in SAFE_PYTHON_FLAGS:
                idx += 1
                continue
            raise ValueError(
                "entrypoint must not invoke python -c or unsupported interpreter options"
            )
    elif basename in {"node", "nodejs"}:
        for arg in entrypoint[1:]:
            if arg == "--" or not arg.startswith("-"):
                break
            flag = arg.split("=", 1)[0]
            if flag in FORBIDDEN_NODE_FLAGS:
                raise ValueError("entrypoint must not invoke inline node evaluation")
    return list(entrypoint)


def validate_capabilities(capabilities: Any) -> list[str]:
    if not isinstance(capabilities, list) or not capabilities:
        raise ValueError("capabilities must be a non-empty list")
    seen: set[str] = set()
    validated: list[str] = []
    for item in capabilities:
        if type(item) is not str or item not in TRAINER_CAPABILITIES:
            raise ValueError(f"unsupported trainer capability: {item!r}")
        if item in seen:
            raise ValueError(f"duplicate trainer capability: {item!r}")
        seen.add(item)
        validated.append(item)
    return validated


def validate_resource(resource: Any, *, execution_mode: str) -> dict[str, Any]:
    if resource is None:
        if execution_mode == "container":
            raise ValueError("container execution_mode requires resource.memory_mb")
        return {}
    if not isinstance(resource, dict):
        raise ValueError("resource must be an object")
    unknown = set(resource) - ALLOWED_RESOURCE_KEYS
    if unknown:
        raise ValueError(f"unsupported resource keys: {sorted(unknown)}")
    memory_mb = resource.get("memory_mb")
    if execution_mode == "container":
        if type(memory_mb) is not int or not (
            MIN_MEMORY_MB <= memory_mb <= MAX_MEMORY_MB
        ):
            raise ValueError(
                "container resource.memory_mb must be an integer in 16..65536"
            )
    elif memory_mb is not None:
        if type(memory_mb) is not int or not (
            MIN_MEMORY_MB <= memory_mb <= MAX_MEMORY_MB
        ):
            raise ValueError("resource.memory_mb must be an integer in 16..65536")
    if "cpus" in resource and resource["cpus"] is not None:
        cpus = resource["cpus"]
        if (
            isinstance(cpus, bool)
            or not isinstance(cpus, (int, float))
            or not math.isfinite(cpus)
            or not 0 < float(cpus) <= 256
        ):
            raise ValueError("resource.cpus must be a finite number in (0, 256]")
    if "pids_limit" in resource and resource["pids_limit"] is not None:
        pids_limit = resource["pids_limit"]
        if type(pids_limit) is not int or not (
            MIN_PIDS_LIMIT <= pids_limit <= MAX_PIDS_LIMIT
        ):
            raise ValueError("resource.pids_limit must be an integer in 16..4096")
    if "shm_size_mb" in resource and resource["shm_size_mb"] is not None:
        shm_size_mb = resource["shm_size_mb"]
        if type(shm_size_mb) is not int or not (
            MIN_SHM_SIZE_MB <= shm_size_mb <= MAX_SHM_SIZE_MB
        ):
            raise ValueError("resource.shm_size_mb must be an integer in 16..16384")
    if "gpu_memory_mb" in resource and resource["gpu_memory_mb"] is not None:
        gpu_memory_mb = resource["gpu_memory_mb"]
        if type(gpu_memory_mb) is not int or not (0 <= gpu_memory_mb <= 1048576):
            raise ValueError("resource.gpu_memory_mb must be an integer in 0..1048576")
    if "device" in resource and resource["device"] is not None:
        if resource["device"] not in {"cuda", "cpu", "auto"}:
            raise ValueError("resource.device must be cuda, cpu, or auto")
    return dict(resource)


def entrypoint_digest(entrypoint: Sequence[str]) -> str:
    return trainer_entrypoint_digest(entrypoint)


def is_verified_official_trainer_entry(catalog_or_plugin_id: str | None) -> bool:
    from app.services.plugin_catalog_sync import get_cached_official_plugin_catalog

    cleaned = (catalog_or_plugin_id or "").strip().lower()
    if not cleaned:
        return False
    try:
        catalog = get_cached_official_plugin_catalog()
    except Exception:
        return False
    for entry in catalog.items:
        if entry.extension_point != "trainer" or entry.source_tier != "official":
            continue
        known_ids = {
            entry.catalog_id.lower(),
            *(pid.lower() for pid in entry.match_plugin_ids),
        }
        if cleaned in known_ids:
            return True
    return False


def is_verified_official_trainer_artifact(
    catalog_or_plugin_id: str | None, image_ref: str | None
) -> bool:
    from app.services.plugin_catalog_sync import get_cached_official_plugin_catalog

    cleaned_image = (image_ref or "").strip()
    if "@sha256:" not in cleaned_image:
        return False
    cleaned_digest = cleaned_image.split("@", 1)[1].lower()
    cleaned_id = (catalog_or_plugin_id or "").strip().lower()
    try:
        catalog = get_cached_official_plugin_catalog()
    except Exception:
        return False
    for entry in catalog.items:
        if entry.extension_point != "trainer" or entry.source_tier != "official":
            continue
        if cleaned_id:
            known_ids = {
                entry.catalog_id.lower(),
                *(pid.lower() for pid in entry.match_plugin_ids),
            }
            if cleaned_id not in known_ids:
                continue
        pinned_candidates: set[str] = set()
        if isinstance(entry.artifact, str) and entry.artifact.strip():
            pinned_candidates.add(entry.artifact.strip())
        if isinstance(entry.raw_manifest_json, str) and entry.raw_manifest_json.strip():
            try:
                parsed_manifest = json.loads(entry.raw_manifest_json)
                if isinstance(parsed_manifest, dict) and isinstance(
                    parsed_manifest.get("artifact"), str
                ):
                    pinned_candidates.add(parsed_manifest["artifact"].strip())
            except ValueError:
                pass
        if cleaned_image in pinned_candidates:
            return True
        if cleaned_id and any(
            "@sha256:" in cand and cand.split("@", 1)[1].lower() == cleaned_digest
            for cand in pinned_candidates
        ):
            return True
    return False


def normalize_local_artifact_identity(
    raw: Any,
    *,
    expected_plugin_id: str | None = None,
    fallback_node_id: str | None = None,
    fallback_resource_id: str | None = None,
) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError("local_process requires a verified artifact_identity object")
    plugin_id = str(raw.get("plugin_id") or expected_plugin_id or "").strip()
    if not plugin_id or not PLUGIN_ID_RE.fullmatch(plugin_id):
        raise ValueError("artifact_identity.plugin_id is invalid")
    if expected_plugin_id and plugin_id != expected_plugin_id:
        raise ValueError(
            "artifact_identity.plugin_id does not match manifest plugin_id"
        )
    package_dir = str(raw.get("package_dir") or "").strip()
    if not package_dir.startswith("/") or ".." in package_dir.split("/"):
        raise ValueError("artifact_identity.package_dir must be a safe absolute path")
    entrypoint = validate_entrypoint(raw.get("entrypoint"))
    manifest_sha = str(raw.get("manifest_sha256") or "").strip().lower()
    entry_sha = str(raw.get("entrypoint_sha256") or "").strip().lower()
    pkg_digest = str(raw.get("package_digest") or "").strip().lower()
    for field_name, digest in (
        ("manifest_sha256", manifest_sha),
        ("entrypoint_sha256", entry_sha),
        ("package_digest", pkg_digest),
    ):
        if not _HEX_SHA256_RE.fullmatch(digest):
            raise ValueError(f"artifact_identity.{field_name} must be a 64-hex sha256")
    raw_lock_sha = raw.get("lockfile_sha256")
    lock_sha: str | None = None
    if raw_lock_sha is not None and str(raw_lock_sha).strip():
        lock_sha = str(raw_lock_sha).strip().lower()
        if not _HEX_SHA256_RE.fullmatch(lock_sha):
            raise ValueError(
                "artifact_identity.lockfile_sha256 must be a 64-hex sha256"
            )
    node_id = str(raw.get("node_id") or fallback_node_id or "").strip() or None
    resource_id = (
        str(raw.get("resource_id") or fallback_resource_id or "").strip() or None
    )
    entrypoint_file = (
        str(raw.get("entrypoint_file")).strip()
        if isinstance(raw.get("entrypoint_file"), str)
        and raw.get("entrypoint_file").strip()
        else None
    )
    lockfile = (
        str(raw.get("lockfile")).strip()
        if isinstance(raw.get("lockfile"), str) and raw.get("lockfile").strip()
        else None
    )
    version = (
        str(raw.get("version")).strip()
        if isinstance(raw.get("version"), str) and raw.get("version").strip()
        else None
    )
    display_name = (
        str(raw.get("display_name")).strip()
        if isinstance(raw.get("display_name"), str) and raw.get("display_name").strip()
        else None
    )
    resource = raw.get("resource") if isinstance(raw.get("resource"), dict) else {}
    return {
        "plugin_id": plugin_id,
        "version": version,
        "display_name": display_name,
        "node_id": node_id,
        "resource_id": resource_id,
        "package_dir": package_dir,
        "entrypoint": entrypoint,
        "entrypoint_file": entrypoint_file,
        "entrypoint_sha256": entry_sha,
        "lockfile": lockfile,
        "lockfile_sha256": lock_sha,
        "manifest_sha256": manifest_sha,
        "package_digest": pkg_digest,
        "resource": resource,
    }


def local_artifact_identity_matches(
    expected: dict[str, Any] | None,
    observed: dict[str, Any] | None,
    *,
    node_id: str | None = None,
    resource_id: str | None = None,
) -> bool:
    if not isinstance(expected, dict) or not isinstance(observed, dict):
        return False
    if expected.get("plugin_id") != observed.get("plugin_id"):
        return False
    exp_node = expected.get("node_id")
    obs_node = observed.get("node_id") or node_id
    if exp_node:
        if not obs_node or exp_node != obs_node:
            return False
    else:
        exp_res = expected.get("resource_id")
        obs_res = observed.get("resource_id") or resource_id
        if exp_res and obs_res and exp_res != obs_res:
            return False
    return (
        expected.get("package_dir") == observed.get("package_dir")
        and expected.get("entrypoint") == observed.get("entrypoint")
        and expected.get("manifest_sha256") == observed.get("manifest_sha256")
        and expected.get("entrypoint_sha256") == observed.get("entrypoint_sha256")
        and (expected.get("lockfile_sha256") or None)
        == (observed.get("lockfile_sha256") or None)
        and expected.get("package_digest") == observed.get("package_digest")
    )


def verify_local_plugin_matches_runtime(
    plugin: TrainerPluginRecord,
    runtime: dict[str, Any] | None,
    *,
    node_id: str | None = None,
    resource_id: str | None = None,
) -> bool:
    if plugin.execution_mode != "local_process":
        return True
    if not isinstance(plugin.approved_artifact, dict) or not isinstance(runtime, dict):
        return False
    discovered = runtime.get("discovered_local_plugins")
    if not isinstance(discovered, list):
        return False
    runtime_node_id = str(runtime.get("node_id") or "").strip() or node_id or None
    for entry in discovered:
        if not isinstance(entry, dict):
            continue
        if entry.get("plugin_id") != plugin.plugin_id:
            continue
        if local_artifact_identity_matches(
            plugin.approved_artifact,
            entry,
            node_id=runtime_node_id,
            resource_id=resource_id,
        ):
            return True
    return False


def resolve_verified_trainer_source_tier(
    *,
    execution_mode: str,
    plugin_id: str | None = None,
    catalog_id: str | None = None,
    artifact: str | None = None,
) -> Literal["official", "third_party"]:
    lookup_id = catalog_id or plugin_id
    if execution_mode == "container":
        return (
            "official"
            if is_verified_official_trainer_artifact(lookup_id, artifact)
            else "third_party"
        )
    if is_verified_official_trainer_entry(lookup_id):
        return "official"
    return "third_party"


def validate_registration_payload(
    body: RegisterTrainerPluginRequest,
    *,
    enforce_catalog_source_tier: bool = False,
) -> dict[str, Any]:
    manifest = body.manifest
    if not isinstance(manifest, dict):
        raise ValueError("manifest must be a JSON object")
    if manifest.get("manifest_schema") != EXTENSION_MANIFEST_SCHEMA:
        raise ValueError("manifest_schema must be 'yoao-extension-manifest/v1'")
    if manifest.get("extension_point") != "trainer":
        raise ValueError("extension_point must be 'trainer'")
    if manifest.get("protocol_version") != TRAINER_PROTOCOL_VERSION:
        raise ValueError("protocol_version must be 'yoao-trainer/v1'")
    if "source_tier" in manifest:
        raise ValueError("manifest must not declare source_tier")

    plugin_id = manifest.get("plugin_id")
    if type(plugin_id) is not str or not PLUGIN_ID_RE.fullmatch(plugin_id):
        raise ValueError("plugin_id must match ^[a-z][a-z0-9._-]{1,127}$")

    version = _validate_text(
        manifest.get("version"), field_name="version", max_length=64
    )
    display_name = _validate_text(
        manifest.get("display_name"), field_name="display_name", max_length=64
    )
    description = _validate_optional_text(
        manifest.get("description"), field_name="description", max_length=280
    )
    homepage = validate_homepage_url(manifest.get("homepage"))
    from yoao.contracts.inference.plugin import (
        validate_hosted_plugin_icon_url,
        validate_plugin_icon_path,
    )

    icon_path = validate_plugin_icon_path(manifest.get("icon"))
    icon_url = validate_hosted_plugin_icon_url(body.icon_url)
    if icon_url is not None and icon_path is None:
        raise ValueError("icon_url requires manifest.icon to be declared")
    publisher = _validate_optional_text(
        manifest.get("publisher"), field_name="publisher", max_length=128
    )
    license_name = _validate_optional_text(
        manifest.get("license"), field_name="license", max_length=64
    )
    entrypoint = validate_entrypoint(manifest.get("entrypoint"))
    capabilities = validate_capabilities(manifest.get("capabilities"))
    resource = validate_resource(
        manifest.get("resource"), execution_mode=body.execution_mode
    )

    extension = manifest.get("extension")
    if not isinstance(extension, dict):
        raise ValueError("manifest.extension must be an object")
    if "source_tier" in extension:
        raise ValueError("manifest.extension must not declare source_tier")

    snapshot_framework_id = body.capabilities_snapshot.framework_id
    if not FRAMEWORK_ID_RE.fullmatch(snapshot_framework_id):
        raise ValueError(
            "capabilities_snapshot.framework_id must match ^[a-z][a-z0-9_-]{0,63}$"
        )

    ext_framework_id = extension.get("framework_id")
    if ext_framework_id is not None:
        if type(ext_framework_id) is not str or not FRAMEWORK_ID_RE.fullmatch(
            ext_framework_id
        ):
            raise ValueError("manifest.extension.framework_id is invalid")
        if ext_framework_id != snapshot_framework_id:
            raise ValueError(
                "capabilities_snapshot.framework_id does not match manifest.extension.framework_id"
            )
    if (
        "framework_version" in extension
        and extension["framework_version"] is not None
        and extension["framework_version"]
        != body.capabilities_snapshot.framework_version
    ):
        raise ValueError(
            "capabilities_snapshot.framework_version does not match manifest.extension.framework_version"
        )
    if "requires_gpu" in extension and type(extension["requires_gpu"]) is not bool:
        raise ValueError("manifest.extension.requires_gpu must be a boolean")

    raw_artifact = manifest.get("artifact")
    if raw_artifact is not None:
        raise ValueError(
            "manifest must not pre-fill artifact; bind artifact during platform registration"
        )
    if body.execution_mode == "container":
        if body.artifact is None:
            raise ValueError(
                "container execution_mode requires a digest-pinned artifact (@sha256:...)"
            )
        try:
            validate_oci_digest_reference(body.artifact)
        except ValueError as exc:
            raise ValueError(
                "container execution_mode requires a valid digest-pinned OCI artifact (@sha256:...)"
            ) from exc
        artifact: str | None = body.artifact
        approved_artifact: dict[str, Any] | None = None
    else:
        if body.artifact is not None:
            raise ValueError("local_process execution_mode forbids artifact")
        artifact = None
        approved_artifact = normalize_local_artifact_identity(
            body.approved_artifact,
            expected_plugin_id=plugin_id,
        )

    effective_source_tier: str = body.source_tier
    if enforce_catalog_source_tier:
        effective_source_tier = resolve_verified_trainer_source_tier(
            execution_mode=body.execution_mode,
            plugin_id=plugin_id,
            artifact=artifact,
        )

    capabilities_digest = canonical_json_digest(body.capabilities_snapshot)
    stored_manifest = dict(manifest)
    if artifact is not None:
        stored_manifest["artifact"] = artifact
    else:
        stored_manifest.pop("artifact", None)

    return {
        "plugin_id": plugin_id,
        "version": version,
        "framework_id": snapshot_framework_id,
        "display_name": display_name,
        "description": description,
        "homepage": homepage,
        "icon_url": icon_url,
        "publisher": publisher,
        "license": license_name,
        "source_tier": effective_source_tier,
        "execution_mode": body.execution_mode,
        "protocol_version": TRAINER_PROTOCOL_VERSION,
        "artifact": artifact,
        "approved_artifact": approved_artifact,
        "entrypoint": entrypoint,
        "resource": resource,
        "capabilities": capabilities,
        "manifest": stored_manifest,
        "capabilities_snapshot": body.capabilities_snapshot.model_dump(mode="json"),
        "capabilities_digest": capabilities_digest,
    }


_HEX_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


def _validate_trial_artifact_list(
    raw: Any, *, field_name: str, require_non_empty: bool
) -> None:
    if not isinstance(raw, list):
        raise ValueError(f"qualification_report.trial_run.{field_name} must be a list")
    if require_non_empty and not raw:
        raise ValueError(
            f"qualification_report.trial_run.{field_name} must contain at least one verified artifact"
        )
    for item in raw:
        if not isinstance(item, dict):
            raise ValueError(
                f"qualification_report.trial_run.{field_name} entries must be objects"
            )
        rel = item.get("path")
        sha = item.get("sha256")
        size = item.get("size_bytes")
        if (
            not isinstance(rel, str)
            or not rel.strip()
            or rel.startswith("/")
            or ".." in rel.split("/")
        ):
            raise ValueError(
                f"qualification_report.trial_run.{field_name} contains an invalid artifact path"
            )
        if not isinstance(sha, str) or not _HEX_SHA256_RE.fullmatch(sha):
            raise ValueError(
                f"qualification_report.trial_run.{field_name} requires a 64-hex sha256 digest"
            )
        if isinstance(size, bool) or not isinstance(size, int) or size <= 0:
            raise ValueError(
                f"qualification_report.trial_run.{field_name} requires positive size_bytes"
            )


def validate_qualification_report(
    record: TrainerPluginRecord, body: QualifyTrainerPluginRequest
) -> None:
    report = body.qualification_report
    if not isinstance(report, dict):
        raise ValueError("qualification_report must be a JSON object")
    actual_sha256 = canonical_json_digest(report)
    if actual_sha256 != body.qualification_report_sha256:
        raise ValueError(
            "qualification_report_sha256 does not match canonical digest of qualification_report"
        )
    if report.get("passed") is not True:
        raise ValueError("qualification_report.passed must be true")
    if report.get("plugin_id") != record.plugin_id:
        raise ValueError(
            "qualification_report.plugin_id does not match registered plugin"
        )
    if report.get("version") != record.version:
        raise ValueError(
            "qualification_report.version does not match registered plugin"
        )
    if report.get("execution_mode") != record.execution_mode:
        raise ValueError(
            "qualification_report.execution_mode does not match registered plugin"
        )
    if report.get("capabilities_digest") != record.capabilities_digest:
        raise ValueError(
            "qualification_report.capabilities_digest does not match registered plugin"
        )
    if "capabilities" in report and report["capabilities"] is not None:
        if list(report["capabilities"]) != list(record.capabilities):
            raise ValueError(
                "qualification_report.capabilities does not match registered plugin"
            )
    if record.execution_mode == "container":
        if report.get("artifact") != record.artifact:
            raise ValueError(
                "qualification_report.artifact does not match registered plugin artifact"
            )
    else:
        expected_ep_digest = entrypoint_digest(record.entrypoint)
        if report.get("entrypoint_digest") != expected_ep_digest:
            raise ValueError(
                "qualification_report.entrypoint_digest does not match registered plugin entrypoint"
            )

    trial = report.get("trial_run")
    if not isinstance(trial, dict):
        raise ValueError(
            "qualification_report.trial_run is required with real validate-config and train evidence"
        )
    if trial.get("validate_config_ok") is not True:
        raise ValueError(
            "qualification_report.trial_run.validate_config_ok must be true"
        )
    if trial.get("real_train_ok") is not True:
        raise ValueError("qualification_report.trial_run.real_train_ok must be true")
    if trial.get("exit_code") != 0 or isinstance(trial.get("exit_code"), bool):
        raise ValueError("qualification_report.trial_run.exit_code must be 0")
    events_count = trial.get("events_count")
    if (
        isinstance(events_count, bool)
        or not isinstance(events_count, int)
        or events_count < 1
    ):
        raise ValueError("qualification_report.trial_run.events_count must be >= 1")
    for hash_key in ("events_sha256", "result_sha256"):
        val = trial.get(hash_key)
        if not isinstance(val, str) or not _HEX_SHA256_RE.fullmatch(val):
            raise ValueError(
                f"qualification_report.trial_run.{hash_key} must be a 64-hex sha256 digest"
            )
    if trial.get("trial_published") is not False:
        raise ValueError("qualification_report.trial_run.trial_published must be false")
    _validate_trial_artifact_list(
        trial.get("weights"), field_name="weights", require_non_empty=True
    )
    if "checkpoints" in trial and trial["checkpoints"] is not None:
        _validate_trial_artifact_list(
            trial.get("checkpoints"), field_name="checkpoints", require_non_empty=False
        )
    if "loaded_members" in trial and trial["loaded_members"] is not None:
        lm = trial["loaded_members"]
        if (
            not isinstance(lm, list)
            or not lm
            or any(not isinstance(item, str) or not item.strip() for item in lm)
        ):
            raise ValueError(
                "qualification_report.trial_run.loaded_members must be a non-empty list of member IDs"
            )


def verify_record_qualification_evidence(record: TrainerPluginRecord) -> None:
    """Verify stored qualification evidence still matches current plugin identity and trial requirements."""
    if not record.qualification_report_sha256 or not isinstance(
        record.qualification_report, dict
    ):
        raise ValueError("trainer plugin has no verified qualification_report evidence")
    validate_qualification_report(
        record,
        QualifyTrainerPluginRequest(
            expected_revision=max(1, int(record.revision)),
            qualification_report_sha256=record.qualification_report_sha256,
            qualification_report=record.qualification_report,
        ),
    )


def build_verified_qualification_report(
    record: TrainerPluginRecord,
    *,
    trial_evidence: dict[str, Any],
    image_id: str | None = None,
) -> tuple[dict[str, Any], str]:
    ep_digest = entrypoint_digest(record.entrypoint)
    report: dict[str, Any] = {
        "passed": True,
        "protocol_version": TRAINER_PROTOCOL_VERSION,
        "plugin_id": record.plugin_id,
        "version": record.version,
        "execution_mode": record.execution_mode,
        "capabilities": list(record.capabilities),
        "capabilities_digest": record.capabilities_digest,
        "entrypoint_digest": ep_digest,
        "network_mode": str(
            trial_evidence.get("network_mode")
            or (
                "none"
                if record.execution_mode == "container"
                else "local_isolated_process"
            )
        ),
        "verified_at": datetime.now(UTC).isoformat(),
        "trial_run": trial_evidence,
    }
    if record.execution_mode == "container":
        report["artifact"] = record.artifact
        if image_id:
            report["image_id"] = image_id
    report_sha = canonical_json_digest(report)
    validate_qualification_report(
        record,
        QualifyTrainerPluginRequest(
            expected_revision=max(1, int(record.revision)),
            qualification_report_sha256=report_sha,
            qualification_report=report,
        ),
    )
    return report, report_sha


async def count_inflight_runs_for_trainer(
    db: AsyncSession, *, plugin_id: str | None, framework_id: str | None
) -> int:
    from app.services.trainer_plugins_data import TrainerPluginsPostgresData

    if db is None or not hasattr(db, "scalar"):
        return 0
    return await TrainerPluginsPostgresData(db).count_blocking_runs(
        plugin_id=plugin_id, framework_id=framework_id
    )


def _is_strict_security_profile() -> bool:
    from app.services.plugin_egress_settings import (
        get_inference_security_profile,
    )

    return get_inference_security_profile() == "strict"


async def ensure_trainer_can_enable(
    db: AsyncSession,
    existing: Any,
    *,
    actor: IdentityActorFacts,
    candidate: TrainerPluginRecord | None = None,
    count_inflight_fn: Any = None,
    store: Any = None,
) -> TrainerPluginRecord | Any:
    """Shared enablement gate across admin_trainer_plugins.py and marketplace plugins.py."""
    if existing is None:
        raise HTTPException(status_code=404, detail="trainer plugin not found")

    status = getattr(existing, "status", None)
    if status == "retired":
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_instance_retired",
                "message": "已退役的训练器插件不可启用。",
            },
        )
    if status == "enabled" and candidate is None:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_instance_already_active",
                "message": "训练器插件已处于启用状态。",
            },
        )
    if status == "registered":
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "trainer_plugin_not_qualified",
                "message": "训练器尚未完成执行器试训资格核验（qualify），无法启用。",
            },
        )

    target_record = candidate if candidate is not None else existing
    if (
        _is_strict_security_profile()
        and actor.role != UserRole.SUPER_ADMIN
        and (
            candidate is not None
            or (
                getattr(target_record, "source_tier", "third_party") != "official"
                and getattr(target_record, "enabled_at", None) is None
            )
        )
    ):
        raise HTTPException(
            status_code=403,
            detail={
                "error_code": "strict_profile_requires_super_admin_approval",
                "message": "严格安全档（strict）要求超级管理员显式审批后才可启用该训练器或切换候选版本。",
            },
        )
    if isinstance(target_record, TrainerPluginRecord) or hasattr(
        target_record, "qualification_report"
    ):
        try:
            verify_record_qualification_evidence(target_record)
        except ValueError as exc:
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "trainer_plugin_not_qualified",
                    "message": f"训练器缺少与当前版本、能力及制品匹配的有效试训证据，拒绝重新启用：{exc}",
                },
            ) from None

    framework_id = getattr(target_record, "framework_id", None)
    plugin_id = getattr(target_record, "plugin_id", None)
    if framework_id and plugin_id:
        checker = count_inflight_fn or count_inflight_runs_for_trainer
        should_check_inflight = candidate is not None
        active_plugin_id = plugin_id
        if (
            not should_check_inflight
            and store is not None
            and hasattr(store, "get_enabled_by_framework")
        ):
            current_enabled = await store.get_enabled_by_framework(framework_id)
            if current_enabled is not None and current_enabled.plugin_id != plugin_id:
                should_check_inflight = True
                active_plugin_id = current_enabled.plugin_id
        if should_check_inflight:
            inflight = await checker(
                db,
                plugin_id=active_plugin_id,
                framework_id=framework_id,
            )
            if inflight > 0:
                raise HTTPException(
                    status_code=409,
                    detail={
                        "error_code": "trainer_plugin_update_deferred_inflight",
                        "message": f"框架 {framework_id} 当前仍有 {inflight} 个在途或待恢复训练任务，请等待旧任务安全收尾后再切换新版本。",
                        "inflight_runs": inflight,
                    },
                )

    return target_record


async def ensure_trainer_can_retire(
    db: AsyncSession,
    existing: Any,
    *,
    count_inflight_fn: Any = None,
) -> None:
    if existing is None:
        return
    checker = count_inflight_fn or count_inflight_runs_for_trainer
    inflight = await checker(
        db,
        plugin_id=getattr(existing, "plugin_id", None),
        framework_id=getattr(existing, "framework_id", None),
    )
    if inflight > 0:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "trainer_plugin_retire_blocked_inflight",
                "message": f"训练器 {existing.plugin_id} 仍有 {inflight} 个在途或待恢复训练任务，禁止卸载退役。",
                "inflight_runs": inflight,
            },
        )
