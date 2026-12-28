"""Portable installation intent and fail-closed Registry admission facts.

The manifest is an administrator-approved intent, not evidence that an endpoint
is running the artifact or has qualified for GPU admission.
"""

from __future__ import annotations

import hashlib
import ipaddress
import json
import math
import re
from collections.abc import Mapping, Sequence
from typing import Any, Literal
from urllib.parse import urlsplit
from uuid import UUID

from yoao_task_contract import Task
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    StrictStr,
    field_validator,
    model_serializer,
    model_validator,
)

from .execution import thaw_json
from .plugin_assets import PluginWeightPlan

PLUGIN_MANIFEST_OCI_LABEL = "io.yoao.plugin.manifest"
PLUGIN_ICON_OCI_LABEL = "io.yoao.plugin.icon"
PLUGIN_QUALIFICATION_COMMAND_OCI_LABEL = "io.yoao.plugin.qualification-command"

MAX_PLUGIN_ICON_BYTES = 65536
PLUGIN_ICON_EXTENSIONS = (".png", ".webp", ".svg")
PLUGIN_ICON_URL_PATTERN = r"^/api/v1/plugins/icons/[0-9a-f]{64}\.(?:png|webp|svg)$"
_PLUGIN_ICON_URL_RE = re.compile(PLUGIN_ICON_URL_PATTERN)

EXTENSION_MANIFEST_SCHEMA = "yoao-extension-manifest/v1"
INFERENCE_PROTOCOL_VERSION = "yoao-inference/v2"
INFERENCE_WIRE_PROTOCOL_VERSION = "2.0"
INFERENCE_EXECUTION_MODES = ("container", "direct", "uv_venv")
PLUGIN_SOURCE_TIERS = ("official", "third_party")
INFERENCE_TASK_VALUES = (
    "detect",
    "segment",
    "classify",
    "pose",
    "obb",
    "ocr",
    "doc_layout",
    "tracker",
    "interactive_seg",
)
INFERENCE_CAPABILITIES = (
    "inference",
    "detection",
    "segmentation",
    "interactive",
    "video_tracking",
    "ocr",
    "classification",
    "obb",
    "pose",
    "doc_layout",
    "managed_models",
    "managed_evaluation",
)

InferenceExecutionMode = Literal["container", "direct", "uv_venv"]
InferenceComputeDevice = Literal["cpu", "cuda", "mps"]
PluginSourceTier = Literal["official", "third_party"]
InferenceCapability = Literal[
    "inference",
    "detection",
    "segmentation",
    "interactive",
    "video_tracking",
    "ocr",
    "classification",
    "obb",
    "pose",
    "doc_layout",
    "managed_models",
    "managed_evaluation",
]

_MAX_OCI_MANIFEST_BYTES = 65536
_MAX_OCI_QUALIFICATION_COMMAND_BYTES = 4096
_EXECUTABLE_NAME = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")
_SHELL_EXECUTABLES = frozenset({"sh", "bash", "dash", "ash", "zsh", "ksh", "fish"})
_PLUGIN_ID_RE = re.compile(r"^[a-z0-9]+(?:[._-][a-z0-9]+)*$")
_NUMERIC_HOST_RE = re.compile(
    r"^(?:[0-9]+|0[xX][0-9a-fA-F]+)(?:\.(?:[0-9]+|0[xX][0-9a-fA-F]+)){0,3}$"
)

_OCI_DIGEST_REFERENCE = (
    r"^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]+)?"
    r"(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)*"
    r"(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:[0-9a-f]{64}$"
)


def _has_control_chars(value: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def _is_forbidden_public_host(hostname: str) -> bool:
    lowered = hostname.lower().rstrip(".")
    if lowered == "localhost" or lowered.endswith(".localhost"):
        return True
    try:
        addr = ipaddress.ip_address(lowered)
        if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
            addr = addr.ipv4_mapped
    except ValueError:
        return bool(_NUMERIC_HOST_RE.fullmatch(lowered))
    return (
        addr.is_loopback
        or addr.is_link_local
        or addr.is_private
        or addr.is_multicast
        or addr.is_unspecified
        or addr.is_reserved
        or not addr.is_global
    )


def _validate_printable_text(value: str, *, max_length: int, label: str) -> str:
    cleaned = value.strip()
    if not cleaned or len(cleaned) > max_length or _has_control_chars(value):
        raise ValueError(f"{label} must be 1..{max_length} printable characters")
    return cleaned


def _validate_display_text(
    value: str | None, *, max_length: int, label: str
) -> str | None:
    if value is None:
        return None
    return _validate_printable_text(value, max_length=max_length, label=label)


def validate_plugin_homepage(value: str | None) -> str | None:
    if value is None:
        return None
    if (
        not value
        or value != value.strip()
        or len(value) > 255
        or any(ord(ch) < 0x21 or ord(ch) > 0x7E for ch in value)
    ):
        raise ValueError("homepage must be a valid https:// URL up to 255 ASCII chars")
    parsed = urlsplit(value)
    if parsed.netloc.endswith(":"):
        raise ValueError("homepage must not contain an empty port")
    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError("homepage contains an invalid port") from exc
    if port is not None and not (1 <= port <= 65535):
        raise ValueError("homepage port out of range")
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or _is_forbidden_public_host(parsed.hostname)
    ):
        raise ValueError("homepage must be a public https:// URL")
    return value


def validate_plugin_icon_path(
    value: str | None, *, label: str = "icon", max_length: int = 128
) -> str | None:
    """Validate an optional package-relative canonical icon path (.png/.webp/.svg)."""
    if value is None:
        return None
    if type(value) is not str:
        raise ValueError(f"{label} must be a canonical relative path string")
    if (
        not value
        or value != value.strip()
        or len(value) > max_length
        or _has_control_chars(value)
    ):
        raise ValueError(f"{label} must be 1..{max_length} printable characters")
    if (
        value.startswith("/")
        or value.startswith("~")
        or value.endswith("/")
        or "\\" in value
        or ":" in value
        or "?" in value
        or "#" in value
        or "//" in value
    ):
        raise ValueError(
            f"{label} must be a canonical package-relative path without schemes, queries, or traversal"
        )
    parts = value.split("/")
    if any(not part or part in {".", ".."} for part in parts):
        raise ValueError(f"{label} must not contain empty, '.', or '..' path segments")
    filename = parts[-1]
    lower_name = filename.lower()
    matched_ext = next(
        (ext for ext in PLUGIN_ICON_EXTENSIONS if lower_name.endswith(ext)), None
    )
    if matched_ext is None or len(filename) <= len(matched_ext):
        raise ValueError(f"{label} must end with .png, .webp, or .svg")
    return value


def validate_hosted_plugin_icon_url(
    value: str | None, *, label: str = "icon_url"
) -> str | None:
    """Validate a platform-hosted immutable plugin icon URL."""
    if value is None:
        return None
    if type(value) is not str or _PLUGIN_ICON_URL_RE.fullmatch(value) is None:
        raise ValueError(
            f"{label} must match /api/v1/plugins/icons/<64-hex-sha256>.<png|webp|svg>"
        )
    return value


def _validate_non_shell_entrypoint(entrypoint: Sequence[str]) -> list[str]:
    if not entrypoint or len(entrypoint) > 64:
        raise ValueError("entrypoint must contain 1..64 arguments")
    if any(
        not arg or not arg.strip() or any(c in arg for c in "\x00\r\n")
        for arg in entrypoint
    ):
        raise ValueError("entrypoint arguments must be non-empty single-line strings")
    head = entrypoint[0]
    if _EXECUTABLE_NAME.fullmatch(head) is None or head.lower() in _SHELL_EXECUTABLES:
        raise ValueError("entrypoint must not invoke a shell")
    if head.lower().startswith("python") and any(
        arg == "-c"
        or (arg.startswith("-") and not arg.startswith("--") and "c" in arg[1:])
        for arg in entrypoint[1:]
    ):
        raise ValueError("entrypoint must not invoke python -c")
    return list(entrypoint)


def validate_oci_digest_reference(value: str) -> str:
    """Validate a digest-pinned image reference before passing it to a runtime."""
    if not isinstance(value, str) or re.fullmatch(_OCI_DIGEST_REFERENCE, value) is None:
        raise ValueError("invalid OCI digest-pinned image reference")
    return value


def _no_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key: {key}")
        result[key] = value
    return result


def _finite_json_float(value: str) -> float:
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("JSON numbers must be finite")
    return number


def _reject_json_constant(value: str) -> Any:
    raise ValueError(f"non-finite JSON constant: {value}")


def _loads_strict_json(raw: object, *, max_bytes: int, label: str) -> Any:
    if not isinstance(raw, str) or not raw:
        raise ValueError(f"{label} must be a nonempty JSON string")
    try:
        encoded = raw.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise ValueError(f"{label} must be valid UTF-8") from exc
    if len(encoded) > max_bytes:
        raise ValueError(f"{label} exceeds {max_bytes} bytes")
    if not raw.strip():
        raise ValueError(f"{label} must be a nonempty JSON string")
    try:
        return json.loads(
            raw,
            object_pairs_hook=_no_duplicate_keys,
            parse_float=_finite_json_float,
            parse_constant=_reject_json_constant,
        )
    except RecursionError as exc:
        raise ValueError(f"{label} JSON nesting depth exceeded") from exc


class ExtensionResourceV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    memory_mb: StrictInt = Field(ge=16, le=65536)


class InferenceComputeV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    device: InferenceComputeDevice
    gpu_memory_mb: StrictInt = Field(default=0, ge=0)

    @model_validator(mode="after")
    def _validate_compute(self) -> InferenceComputeV1:
        if self.device == "cpu" and self.gpu_memory_mb != 0:
            raise ValueError("CPU compute must have gpu_memory_mb == 0")
        if self.device == "mps" and self.gpu_memory_mb != 0:
            raise ValueError(
                "MPS compute uses unified memory and must have gpu_memory_mb == 0"
            )
        return self


class PluginResourceRequirements(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    device: InferenceComputeDevice
    memory_mb: int | None = Field(default=None, gt=0, strict=True)
    gpu_memory_mb: int = Field(default=0, ge=0, strict=True)

    @model_validator(mode="after")
    def validate_device(self):
        if self.device == "cpu" and self.gpu_memory_mb != 0:
            raise ValueError("CPU must not have a GPU memory budget")
        if self.device == "mps" and self.gpu_memory_mb != 0:
            raise ValueError("MPS must not declare a CUDA GPU memory budget")
        return self


class ManagedModelCompatibility(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    framework: StrictStr = Field(min_length=1, max_length=64)
    format: StrictStr | None = Field(
        min_length=1,
        max_length=64,
        description="Null identifies a native checkpoint without a separate export format.",
    )
    runtime_device: InferenceComputeDevice

    @model_validator(mode="after")
    def validate_canonical(self):
        if self.framework.strip() != self.framework:
            raise ValueError("framework must be canonical")
        if self.format is not None and self.format.strip() != self.format:
            raise ValueError("format must be canonical")
        return self


class PluginModelCapability(BaseModel):
    """The security-relevant projection of one advertised protocol model."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    id: StrictStr = Field(min_length=1, max_length=128)
    task: Task
    is_interactive: StrictBool
    supported_prompts: list[StrictStr] = Field(min_length=1)
    supported_inputs: list[StrictStr] = Field(min_length=1)
    supported_geometric_outputs: list[StrictStr]

    @model_validator(mode="after")
    def validate_capabilities(self):
        if self.id.strip() != self.id:
            raise ValueError("model id must be canonical")
        for values in (
            self.supported_prompts,
            self.supported_inputs,
            self.supported_geometric_outputs,
        ):
            if any(not value or value.strip() != value for value in values):
                raise ValueError("capabilities must be nonempty canonical strings")
            if len(values) != len(set(values)):
                raise ValueError("capabilities must be unique")
        return self


class PluginPoolTopology(BaseModel):
    """Approved maximum handles for one named pool."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    cap: int = Field(gt=0, strict=True)


class InferenceRuntimeTargetV1(BaseModel):
    """One concrete runtime target declared inside a source inference manifest."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    execution_mode: Literal["container", "uv_venv"]
    os: Literal["linux", "darwin", "windows"] = "linux"
    arch: Literal["amd64", "arm64"]
    device: InferenceComputeDevice
    entrypoint: list[StrictStr]
    resource: ExtensionResourceV1 | None = None
    gpu_memory_mb: StrictInt = Field(default=0, ge=0)
    extras: list[StrictStr] = Field(default_factory=list, max_length=16)
    system_dependencies: list[StrictStr] = Field(default_factory=list, max_length=64)
    capabilities: list[InferenceCapability] | None = None
    models: list[PluginModelCapability] | None = None
    managed_model_compatibility: list[ManagedModelCompatibility] | None = None
    asset_manifest_sha256: StrictStr | None = Field(
        default=None, pattern=r"^[0-9a-f]{64}$"
    )
    weight_plan: PluginWeightPlan | None = None

    @field_validator("entrypoint")
    @classmethod
    def _validate_target_entrypoint(cls, value: list[str]) -> list[str]:
        return _validate_non_shell_entrypoint(value)

    @field_validator("extras")
    @classmethod
    def _validate_extras(cls, value: list[str]) -> list[str]:
        if any(not item or item.strip() != item for item in value):
            raise ValueError("runtime target extras must be nonempty canonical strings")
        if len(value) != len(set(value)):
            raise ValueError("runtime target extras must not contain duplicates")
        return value

    @field_validator("system_dependencies")
    @classmethod
    def _validate_system_dependencies(cls, value: list[str]) -> list[str]:
        if any(not item or item.strip() != item for item in value):
            raise ValueError(
                "runtime target system_dependencies must be nonempty canonical strings"
            )
        if len(value) != len(set(value)):
            raise ValueError(
                "runtime target system_dependencies must not contain duplicates"
            )
        return value

    @model_validator(mode="after")
    def _validate_target(self) -> InferenceRuntimeTargetV1:
        if self.device in {"cpu", "mps"} and self.gpu_memory_mb != 0:
            raise ValueError(
                f"{self.device.upper()} runtime target must have gpu_memory_mb == 0"
            )
        if self.device == "cuda" and self.gpu_memory_mb <= 0:
            raise ValueError("CUDA runtime target requires gpu_memory_mb > 0")
        if self.execution_mode == "container":
            if self.device == "mps":
                raise ValueError(
                    "container runtime target does not support Apple Silicon MPS"
                )
            if self.extras:
                raise ValueError("container runtime target must not declare uv extras")
            if self.weight_plan is not None:
                raise ValueError(
                    "weight_plan is only supported for uv_venv runtime targets"
                )
        if self.capabilities is not None:
            if not (1 <= len(self.capabilities) <= 16):
                raise ValueError(
                    "runtime target capabilities must contain 1..16 entries"
                )
            if len(set(self.capabilities)) != len(self.capabilities):
                raise ValueError(
                    "runtime target capabilities must not contain duplicates"
                )
            if "inference" not in self.capabilities:
                raise ValueError("runtime target capabilities must include 'inference'")
            if (
                "managed_evaluation" in self.capabilities
                and "managed_models" not in self.capabilities
            ):
                raise ValueError(
                    "managed_evaluation capability requires managed_models capability"
                )
        if self.models is not None:
            if not (1 <= len(self.models) <= 128):
                raise ValueError("runtime target models must contain 1..128 entries")
            if len({m.id for m in self.models}) != len(self.models):
                raise ValueError("runtime target model ids must be unique")
        if self.managed_model_compatibility is not None:
            if any(
                item.runtime_device != self.device
                for item in self.managed_model_compatibility
            ):
                raise ValueError(
                    "runtime target managed_model_compatibility runtime_device must match device"
                )
        return self


class InferenceExtensionV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    execution_mode: InferenceExecutionMode
    models: list[PluginModelCapability] = Field(min_length=1, max_length=128)
    pools: dict[str, PluginPoolTopology] = Field(min_length=1, max_length=128)
    compute: InferenceComputeV1
    sdk_compatibility: StrictStr | None = Field(
        default=None, min_length=1, max_length=255
    )
    asset_manifest_sha256: StrictStr | None = Field(
        default=None, pattern=r"^[0-9a-f]{64}$"
    )
    allowed_asset_sources: list[StrictStr] = Field(default_factory=list)
    managed_model_compatibility: list[ManagedModelCompatibility] = Field(
        default_factory=list
    )
    runtime_targets: list[InferenceRuntimeTargetV1] = Field(
        default_factory=list, max_length=64
    )
    weight_plan: PluginWeightPlan | None = None

    @model_validator(mode="after")
    def _validate_extension(self) -> InferenceExtensionV1:
        has_uv_runtime_target = any(
            rt.execution_mode == "uv_venv" for rt in self.runtime_targets
        )
        if (
            self.weight_plan is not None
            and self.execution_mode != "uv_venv"
            and not has_uv_runtime_target
        ):
            raise ValueError("weight_plan is only supported for uv_venv execution_mode")
        if len({model.id for model in self.models}) != len(self.models):
            raise ValueError("model ids must be unique")
        if any(
            not pool or len(pool) > 128 or pool.strip() != pool for pool in self.pools
        ):
            raise ValueError("pool ids must be nonempty and canonical")
        if self.sdk_compatibility is not None and not self.sdk_compatibility.strip():
            raise ValueError("sdk_compatibility must not be blank")
        if any(not item or not item.strip() for item in self.allowed_asset_sources):
            raise ValueError("allowed_asset_sources must not contain blank entries")
        if any(
            item.runtime_device != self.compute.device
            for item in self.managed_model_compatibility
        ):
            raise ValueError(
                "managed_model_compatibility runtime_device must match compute.device"
            )
        seen_targets: set[tuple[str, str, str, str]] = set()
        for rt in self.runtime_targets:
            key = (rt.execution_mode, rt.os, rt.arch, rt.device)
            if key in seen_targets:
                raise ValueError(f"duplicate runtime_targets entry: {key}")
            seen_targets.add(key)
        return self


class InferenceExtensionManifestV1(BaseModel):
    """Layered yoao-extension-manifest/v1 contract for extension_point='inference'."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    manifest_schema: Literal["yoao-extension-manifest/v1"]
    extension_point: Literal["inference"]
    plugin_id: StrictStr = Field(min_length=1, max_length=128)
    version: StrictStr = Field(min_length=1, max_length=128)
    display_name: StrictStr | None = None
    description: StrictStr | None = None
    homepage: StrictStr | None = None
    icon: StrictStr | None = None
    publisher: StrictStr = Field(min_length=1, max_length=255)
    license: StrictStr = Field(min_length=1, max_length=255)
    protocol_version: Literal["yoao-inference/v2"]
    entrypoint: list[StrictStr] | None = None
    capabilities: list[InferenceCapability] = Field(min_length=1, max_length=16)
    resource: ExtensionResourceV1 | None = None
    extension: InferenceExtensionV1
    artifact: StrictStr | None = None

    @field_validator("plugin_id")
    @classmethod
    def _validate_plugin_id(cls, value: str) -> str:
        if not _PLUGIN_ID_RE.fullmatch(value):
            raise ValueError("plugin_id must match ^[a-z0-9]+(?:[._-][a-z0-9]+)*$")
        return value

    @field_validator("version")
    @classmethod
    def _validate_version(cls, value: str) -> str:
        return _validate_printable_text(value, max_length=128, label="version")

    @field_validator("publisher")
    @classmethod
    def _validate_publisher(cls, value: str) -> str:
        return _validate_printable_text(value, max_length=255, label="publisher")

    @field_validator("license")
    @classmethod
    def _validate_license(cls, value: str) -> str:
        return _validate_printable_text(value, max_length=255, label="license")

    @field_validator("display_name")
    @classmethod
    def _validate_display_name(cls, value: str | None) -> str | None:
        return _validate_display_text(value, max_length=64, label="display_name")

    @field_validator("description")
    @classmethod
    def _validate_description(cls, value: str | None) -> str | None:
        return _validate_display_text(value, max_length=280, label="description")

    @field_validator("homepage")
    @classmethod
    def _validate_homepage(cls, value: str | None) -> str | None:
        return validate_plugin_homepage(value)

    @field_validator("icon")
    @classmethod
    def _validate_icon(cls, value: str | None) -> str | None:
        return validate_plugin_icon_path(value)

    @field_validator("entrypoint")
    @classmethod
    def _validate_entrypoint(cls, value: list[str] | None) -> list[str] | None:
        return None if value is None else _validate_non_shell_entrypoint(value)

    @field_validator("artifact")
    @classmethod
    def _validate_artifact(cls, value: str | None) -> str | None:
        return None if value is None else validate_oci_digest_reference(value)

    @model_validator(mode="after")
    def _validate_rules(self) -> InferenceExtensionManifestV1:
        if len(set(self.capabilities)) != len(self.capabilities):
            raise ValueError("capabilities must not contain duplicates")
        if "inference" not in self.capabilities:
            raise ValueError("inference manifest must include 'inference' capability")
        if ("managed_models" in self.capabilities) != bool(
            self.extension.managed_model_compatibility
        ):
            raise ValueError(
                "managed_models capability and managed_model_compatibility declarations must agree"
            )
        if (
            "managed_evaluation" in self.capabilities
            and "managed_models" not in self.capabilities
        ):
            raise ValueError(
                "managed_evaluation capability requires managed_models capability"
            )
        if self.extension.execution_mode == "container":
            if self.extension.compute.device == "mps":
                raise ValueError(
                    "container inference manifest does not support Apple Silicon MPS"
                )
            if not self.entrypoint:
                raise ValueError("container inference manifest requires entrypoint")
            if self.resource is None:
                raise ValueError(
                    "container inference manifest requires resource.memory_mb"
                )
            if self.extension.asset_manifest_sha256 is None:
                raise ValueError(
                    "container inference manifest requires extension.asset_manifest_sha256"
                )
            if (
                self.extension.compute.device == "cuda"
                and self.extension.compute.gpu_memory_mb <= 0
            ):
                raise ValueError(
                    "container CUDA inference manifest requires extension.compute.gpu_memory_mb > 0"
                )
        elif self.artifact is not None:
            raise ValueError("direct inference manifest must not carry an OCI artifact")
        for rt in self.extension.runtime_targets:
            eff_caps = (
                rt.capabilities if rt.capabilities is not None else self.capabilities
            )
            eff_models = rt.models if rt.models is not None else self.extension.models
            eff_compat = (
                rt.managed_model_compatibility
                if rt.managed_model_compatibility is not None
                else (
                    self.extension.managed_model_compatibility
                    if rt.device == self.extension.compute.device
                    else []
                )
            )
            if ("managed_models" in eff_caps) != bool(eff_compat):
                raise ValueError(
                    "runtime target managed_models capability and managed_model_compatibility must agree"
                )
            eff_plan = (
                rt.weight_plan
                if rt.weight_plan is not None
                else (
                    self.extension.weight_plan
                    if rt.execution_mode == "uv_venv"
                    else None
                )
            )
            if eff_plan is not None:
                desc = eff_plan.descriptor(self.plugin_id, self.version)
                if (
                    rt.asset_manifest_sha256 is not None
                    and rt.asset_manifest_sha256 != desc.asset_manifest_sha256
                ):
                    raise ValueError(
                        "runtime target asset_manifest_sha256 does not match weight_plan digest"
                    )
                if {s.model_id for s in desc.selections} != {m.id for m in eff_models}:
                    raise ValueError(
                        "runtime target weight_plan does not cover its declared models"
                    )
        return self

    def resolve_runtime_manifest(
        self,
        *,
        execution_mode: Literal["container", "uv_venv"],
        os: str = "linux",
        arch: str = "amd64",
        device: InferenceComputeDevice,
        lockfile_sha256: str | None = None,
        artifact: str | None = None,
    ) -> PluginManifest:
        """Resolve a single-mode runtime PluginManifest for an explicit target."""
        matched: InferenceRuntimeTargetV1 | None = None
        for rt in self.extension.runtime_targets:
            if (
                rt.execution_mode == execution_mode
                and rt.os == os
                and rt.arch == arch
                and rt.device == device
            ):
                matched = rt
                break

        if matched is None:
            raise ValueError(
                f"manifest for {self.plugin_id} does not declare runtime target "
                f"({execution_mode}, {os}/{arch}, {device})"
            )

        eff_caps = list(
            matched.capabilities
            if matched.capabilities is not None
            else self.capabilities
        )
        eff_models = list(
            matched.models if matched.models is not None else self.extension.models
        )
        eff_compat = list(
            matched.managed_model_compatibility
            if matched.managed_model_compatibility is not None
            else (
                self.extension.managed_model_compatibility
                if matched.device == self.extension.compute.device
                else []
            )
        )
        eff_resource = matched.resource or self.resource
        eff_weight_plan = (
            matched.weight_plan
            if matched.weight_plan is not None
            else (
                self.extension.weight_plan
                if matched.execution_mode == "uv_venv"
                else None
            )
        )
        eff_asset_sha = matched.asset_manifest_sha256
        if eff_weight_plan is not None:
            desc = eff_weight_plan.descriptor(self.plugin_id, self.version)
            if (
                eff_asset_sha is not None
                and eff_asset_sha != desc.asset_manifest_sha256
            ):
                raise ValueError(
                    "weight_plan digest mismatch for resolved runtime target"
                )
            eff_asset_sha = desc.asset_manifest_sha256
        elif eff_asset_sha is None:
            eff_asset_sha = self.extension.asset_manifest_sha256

        payload: dict[str, Any] = {
            "manifest_schema": self.manifest_schema,
            "plugin_id": self.plugin_id,
            "version": self.version,
            "display_name": self.display_name,
            "description": self.description,
            "homepage": self.homepage,
            **({"icon": self.icon} if self.icon is not None else {}),
            "publisher": self.publisher,
            "license": self.license,
            "protocol_version": self.protocol_version,
            "execution_mode": matched.execution_mode,
            "sdk_compatibility": self.extension.sdk_compatibility,
            "entrypoint": list(matched.entrypoint),
            "capabilities": eff_caps,
            "models": [item.model_dump(mode="python") for item in eff_models],
            "pools": {
                key: value.model_dump(mode="python")
                for key, value in self.extension.pools.items()
            },
            "resource": {
                "device": matched.device,
                "memory_mb": eff_resource.memory_mb if eff_resource else None,
                "gpu_memory_mb": matched.gpu_memory_mb,
            },
            "asset_manifest_sha256": eff_asset_sha,
            "managed_model_compatibility": [
                item.model_dump(mode="python") for item in eff_compat
            ],
            "allowed_asset_sources": list(self.extension.allowed_asset_sources),
        }
        if matched.execution_mode == "uv_venv":
            if lockfile_sha256 is None:
                raise ValueError("uv_venv runtime manifest requires lockfile_sha256")
            payload["lockfile_sha256"] = lockfile_sha256
            payload["artifact"] = None
            if eff_weight_plan is not None:
                payload["weight_plan"] = eff_weight_plan.model_dump(mode="python")
            return PluginManifest.model_validate(payload)
        resolved_artifact = artifact if artifact is not None else self.artifact
        if resolved_artifact is None:
            raise ValueError("container runtime manifest requires a bound OCI artifact")
        payload["artifact"] = validate_oci_digest_reference(resolved_artifact)
        return PluginManifest.model_validate(payload)

    def _projected_fields(self) -> dict[str, Any]:
        return {
            "manifest_schema": self.manifest_schema,
            "plugin_id": self.plugin_id,
            "version": self.version,
            "display_name": self.display_name,
            "description": self.description,
            "homepage": self.homepage,
            **({"icon": self.icon} if self.icon is not None else {}),
            "publisher": self.publisher,
            "license": self.license,
            "protocol_version": self.protocol_version,
            "execution_mode": self.extension.execution_mode,
            "sdk_compatibility": self.extension.sdk_compatibility,
            "entrypoint": self.entrypoint,
            "capabilities": list(self.capabilities),
            "models": [
                item.model_dump(mode="python") for item in self.extension.models
            ],
            "pools": {
                key: value.model_dump(mode="python")
                for key, value in self.extension.pools.items()
            },
            "resource": {
                "device": self.extension.compute.device,
                "memory_mb": self.resource.memory_mb if self.resource else None,
                "gpu_memory_mb": self.extension.compute.gpu_memory_mb,
            },
            "asset_manifest_sha256": self.extension.asset_manifest_sha256,
            "managed_model_compatibility": [
                item.model_dump(mode="python")
                for item in self.extension.managed_model_compatibility
            ],
            "allowed_asset_sources": list(self.extension.allowed_asset_sources),
            **(
                {"weight_plan": self.extension.weight_plan.model_dump(mode="python")}
                if self.extension.execution_mode == "uv_venv"
                and self.extension.weight_plan is not None
                else {}
            ),
        }

    def to_plugin_image_manifest(self) -> PluginImageManifest:
        if self.artifact is not None:
            raise ValueError("image manifest must not embed artifact")
        return PluginImageManifest.model_validate(self._projected_fields())

    def to_plugin_manifest(self, *, artifact: str | None = None) -> PluginManifest:
        if (
            self.artifact is not None
            and artifact is not None
            and self.artifact != artifact
        ):
            raise ValueError("manifest already embeds a different artifact")
        resolved_artifact = artifact if artifact is not None else self.artifact
        if self.extension.execution_mode == "direct":
            if resolved_artifact is not None:
                raise ValueError(
                    "direct inference manifest cannot bind an OCI artifact"
                )
            return PluginManifest.model_validate(
                {**self._projected_fields(), "artifact": None}
            )
        if resolved_artifact is None:
            raise ValueError(
                "container inference manifest requires a bound OCI artifact"
            )
        validated = validate_oci_digest_reference(resolved_artifact)
        return PluginManifest.model_validate(
            {**self._projected_fields(), "artifact": validated}
        )


class PluginImageManifest(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    manifest_schema: Literal["yoao-extension-manifest/v1"] | None = None
    plugin_id: str = Field(pattern=r"^[a-z0-9]+(?:[._-][a-z0-9]+)*$", max_length=128)
    version: str = Field(min_length=1, max_length=128)
    display_name: StrictStr | None = None
    description: StrictStr | None = None
    homepage: StrictStr | None = None
    icon: StrictStr | None = None
    publisher: str = Field(min_length=1, max_length=255)
    license: str = Field(min_length=1, max_length=255)
    protocol_version: Literal["yoao-inference/v2"] | None = None
    execution_mode: InferenceExecutionMode = "container"
    sdk_compatibility: str | None = Field(default=None, min_length=1, max_length=255)
    entrypoint: list[str] | None = None
    capabilities: list[InferenceCapability] = Field(min_length=1, max_length=16)
    models: list[PluginModelCapability] = Field(min_length=1, max_length=128)
    pools: dict[str, PluginPoolTopology] = Field(min_length=1, max_length=128)
    resource: PluginResourceRequirements
    asset_manifest_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    lockfile_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    managed_model_compatibility: list[ManagedModelCompatibility] = Field(
        default_factory=list
    )
    allowed_asset_sources: list[str] = Field(default_factory=list)

    @field_validator("version")
    @classmethod
    def _validate_version(cls, value: str) -> str:
        return _validate_printable_text(value, max_length=128, label="version")

    @field_validator("publisher")
    @classmethod
    def _validate_publisher(cls, value: str) -> str:
        return _validate_printable_text(value, max_length=255, label="publisher")

    @field_validator("license")
    @classmethod
    def _validate_license(cls, value: str) -> str:
        return _validate_printable_text(value, max_length=255, label="license")

    @field_validator("display_name")
    @classmethod
    def _validate_display_name(cls, value: str | None) -> str | None:
        return _validate_display_text(value, max_length=64, label="display_name")

    @field_validator("description")
    @classmethod
    def _validate_description(cls, value: str | None) -> str | None:
        return _validate_display_text(value, max_length=280, label="description")

    @field_validator("homepage")
    @classmethod
    def _validate_homepage(cls, value: str | None) -> str | None:
        return validate_plugin_homepage(value)

    @field_validator("icon")
    @classmethod
    def _validate_icon(cls, value: str | None) -> str | None:
        return validate_plugin_icon_path(value)

    @model_validator(mode="after")
    def validate_intent(self):
        if self.sdk_compatibility is not None and not self.sdk_compatibility.strip():
            raise ValueError("sdk_compatibility must not be blank")
        if self.execution_mode == "container":
            if self.resource.device == "mps":
                raise ValueError(
                    "container manifest does not support Apple Silicon MPS"
                )
            if not self.entrypoint:
                raise ValueError("container manifest requires entrypoint")
            if self.resource.memory_mb is None:
                raise ValueError("container manifest requires resource.memory_mb")
            if self.resource.device == "cuda" and self.resource.gpu_memory_mb <= 0:
                raise ValueError(
                    "CUDA requires a GPU memory budget; CPU must not have one"
                )
            if self.asset_manifest_sha256 is None:
                raise ValueError("container manifest requires asset_manifest_sha256")
            if self.lockfile_sha256 is not None:
                raise ValueError("container manifest must not declare lockfile_sha256")
        elif self.execution_mode == "uv_venv":
            if not self.entrypoint:
                raise ValueError("uv_venv manifest requires entrypoint")
            if self.lockfile_sha256 is None:
                raise ValueError("uv_venv manifest requires lockfile_sha256")
            if self.resource.device == "cuda" and self.resource.gpu_memory_mb <= 0:
                raise ValueError(
                    "CUDA requires a GPU memory budget; CPU must not have one"
                )
        elif self.lockfile_sha256 is not None:
            raise ValueError("direct manifest must not declare lockfile_sha256")
        if self.entrypoint is not None and (
            not self.entrypoint
            or any(not item or not item.strip() for item in self.entrypoint)
        ):
            raise ValueError("entrypoint must contain nonempty arguments")
        if len(set(self.capabilities)) != len(self.capabilities):
            raise ValueError("capabilities must be unique")
        if "inference" not in self.capabilities:
            raise ValueError("inference capability is required")
        if (
            "managed_evaluation" in self.capabilities
            and "managed_models" not in self.capabilities
        ):
            raise ValueError("managed_evaluation requires managed_models capability")
        if len({model.id for model in self.models}) != len(self.models):
            raise ValueError("model ids must be unique")
        if any(
            not pool or len(pool) > 128 or pool.strip() != pool for pool in self.pools
        ):
            raise ValueError("pool ids must be nonempty and canonical")
        if any(not item or not item.strip() for item in self.allowed_asset_sources):
            raise ValueError("asset sources must not be empty")
        if ("managed_models" in self.capabilities) != bool(
            self.managed_model_compatibility
        ):
            raise ValueError(
                "managed model capability and compatibility declarations must agree"
            )
        if any(
            item.runtime_device != self.resource.device
            for item in self.managed_model_compatibility
        ):
            raise ValueError("managed model runtime must match the instance device")
        return self

    @model_serializer(mode="wrap")
    def _serialize_compat(self, handler):
        data = handler(self)
        if self.lockfile_sha256 is None:
            data.pop("lockfile_sha256", None)
        if self.icon is None:
            data.pop("icon", None)
        return data

    def bind_artifact(self, artifact: str) -> PluginManifest:
        if self.execution_mode != "container":
            raise ValueError("non-container manifest cannot bind an OCI artifact")
        validated = validate_oci_digest_reference(artifact)
        return PluginManifest.model_validate(
            {**self.model_dump(mode="python"), "artifact": validated}
        )


class PluginManifest(PluginImageManifest):
    artifact: str | None = None
    weight_plan: PluginWeightPlan | None = Field(
        default=None, exclude_if=lambda value: value is None
    )

    @model_validator(mode="after")
    def validate_artifact_for_mode(self):
        if self.weight_plan is not None:
            descriptor = self.weight_plan.descriptor(self.plugin_id, self.version)
            if (
                self.execution_mode != "uv_venv"
                or descriptor.asset_manifest_sha256 != self.asset_manifest_sha256
            ):
                raise ValueError(
                    "weight plan requires a matching uv asset manifest digest"
                )
            if {s.model_id for s in descriptor.selections} != {
                m.id for m in self.models
            }:
                raise ValueError("weight plan does not cover the declared models")
        if self.execution_mode == "container":
            if self.artifact is None:
                raise ValueError("container manifest requires a digest-pinned artifact")
            validate_oci_digest_reference(self.artifact)
        elif self.artifact is not None:
            raise ValueError(
                f"{self.execution_mode} manifest must not declare an OCI artifact"
            )
        return self


def parse_oci_plugin_manifest(raw: object, *, artifact: str) -> PluginManifest:
    validated_artifact = validate_oci_digest_reference(artifact)
    parsed = _loads_strict_json(
        raw,
        max_bytes=_MAX_OCI_MANIFEST_BYTES,
        label=PLUGIN_MANIFEST_OCI_LABEL,
    )
    if not isinstance(parsed, dict):
        raise ValueError(f"{PLUGIN_MANIFEST_OCI_LABEL} must contain a JSON object")
    if parsed.get("manifest_schema") != EXTENSION_MANIFEST_SCHEMA:
        raise ValueError(
            f"{PLUGIN_MANIFEST_OCI_LABEL} must declare manifest_schema={EXTENSION_MANIFEST_SCHEMA!r}"
        )
    if "artifact" in parsed:
        raise ValueError("image manifest must not embed artifact before installation")
    layered = InferenceExtensionManifestV1.model_validate(parsed)
    if layered.extension.execution_mode != "container":
        raise ValueError("OCI image label manifest must use execution_mode='container'")
    return layered.to_plugin_manifest(artifact=validated_artifact)


def parse_inference_manifest(
    raw: object, *, artifact: str | None = None
) -> PluginManifest:
    parsed = (
        _loads_strict_json(
            raw,
            max_bytes=_MAX_OCI_MANIFEST_BYTES,
            label="inference manifest",
        )
        if isinstance(raw, str)
        else raw
    )
    if not isinstance(parsed, dict):
        raise ValueError("inference manifest must be a JSON object")
    if parsed.get("manifest_schema") != EXTENSION_MANIFEST_SCHEMA:
        raise ValueError(
            f"inference manifest must declare manifest_schema={EXTENSION_MANIFEST_SCHEMA!r}"
        )
    if "extension" not in parsed or "extension_point" not in parsed:
        raise ValueError(
            f"inference manifest must follow layered {EXTENSION_MANIFEST_SCHEMA} structure"
        )
    layered = InferenceExtensionManifestV1.model_validate(parsed)
    return layered.to_plugin_manifest(artifact=artifact)


def validate_oci_qualification_command(command: Sequence[object]) -> tuple[str, ...]:
    """Validate a qualification argument vector as a fixed non-shell command."""
    if (
        isinstance(command, (str, bytes, bytearray))
        or not isinstance(command, Sequence)
        or not (1 <= len(command) <= 64)
    ):
        raise ValueError(
            f"{PLUGIN_QUALIFICATION_COMMAND_OCI_LABEL} must be a list of 1 to 64 arguments"
        )
    if any(
        type(arg) is not str
        or not arg
        or arg.strip() != arg
        or any(c in arg for c in "\x00\r\n")
        for arg in command
    ):
        raise ValueError(
            f"{PLUGIN_QUALIFICATION_COMMAND_OCI_LABEL} arguments must be nonempty canonical strings"
        )
    argv = tuple(str(arg) for arg in command)
    executable = argv[0]
    if (
        _EXECUTABLE_NAME.fullmatch(executable) is None
        or executable.lower() in _SHELL_EXECUTABLES
        or (
            executable.lower().startswith("python")
            and any(
                arg == "-c"
                or (arg.startswith("-") and not arg.startswith("--") and "c" in arg[1:])
                for arg in argv[1:]
            )
        )
    ):
        raise ValueError(
            f"{PLUGIN_QUALIFICATION_COMMAND_OCI_LABEL} declares a disallowed executable"
        )
    return argv


def parse_oci_qualification_command(raw: object) -> tuple[str, ...]:
    """Parse an OCI qualification command label as a fixed non-shell argument vector."""
    parsed = _loads_strict_json(
        raw,
        max_bytes=_MAX_OCI_QUALIFICATION_COMMAND_BYTES,
        label=PLUGIN_QUALIFICATION_COMMAND_OCI_LABEL,
    )
    if not isinstance(parsed, list):
        raise ValueError(
            f"{PLUGIN_QUALIFICATION_COMMAND_OCI_LABEL} must be a JSON list of 1 to 64 arguments"
        )
    return validate_oci_qualification_command(parsed)


class PluginResourceBinding(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    gpu_resource_id: str | None = None
    physical_gpu_uuid: str | None = None
    logical_device: str


class PluginInstallation(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    installation_id: UUID
    manifest: PluginManifest
    status: Literal["prepared", "active", "disabled", "needs_reauth", "retired"]
    revision: int = Field(ge=1, strict=True)
    resource: PluginResourceBinding
    execution_mode: InferenceExecutionMode = "container"
    source_tier: PluginSourceTier = "third_party"
    desired_state: Literal["running", "stopped"] = "stopped"
    intent_revision: int = Field(default=1, ge=1, strict=True)
    owner_node_id: UUID | None = None
    icon_url: StrictStr | None = Field(
        default=None, exclude_if=lambda value: value is None
    )

    @field_validator("icon_url")
    @classmethod
    def _validate_icon_url(cls, value: str | None) -> str | None:
        return validate_hosted_plugin_icon_url(value)

    @model_validator(mode="before")
    @classmethod
    def _default_legacy_desired_state(cls, value: Any) -> Any:
        if isinstance(value, Mapping) and "desired_state" not in value:
            data = dict(value)
            data["desired_state"] = (
                "running" if data.get("status") == "active" else "stopped"
            )
            return data
        return value

    @model_validator(mode="after")
    def validate_binding(self):
        if self.execution_mode != self.manifest.execution_mode:
            raise ValueError("installation execution_mode must match manifest")
        resource = self.resource
        if self.manifest.resource.device == "cuda":
            locally_arbitrated = (
                self.execution_mode in {"container", "uv_venv"}
                or resource.gpu_resource_id is not None
                or resource.physical_gpu_uuid is not None
            )
            if locally_arbitrated:
                if (
                    not resource.gpu_resource_id
                    or not resource.physical_gpu_uuid
                    or resource.gpu_resource_id.strip() != resource.gpu_resource_id
                    or not resource.physical_gpu_uuid.startswith("GPU-")
                    or len(resource.physical_gpu_uuid) <= 4
                    or resource.physical_gpu_uuid.strip() != resource.physical_gpu_uuid
                    or re.fullmatch(r"cuda:(0|[1-9][0-9]*)", resource.logical_device)
                    is None
                    or self.manifest.resource.gpu_memory_mb <= 0
                ):
                    raise ValueError(
                        "CUDA requires an explicit resource, physical UUID, logical device, and GPU memory budget"
                    )
            else:
                if (
                    resource.logical_device != "cuda"
                    and re.fullmatch(r"cuda:(0|[1-9][0-9]*)", resource.logical_device)
                    is None
                ):
                    raise ValueError(
                        "Direct external CUDA requires logical_device 'cuda' or 'cuda:N'"
                    )
                if self.manifest.resource.gpu_memory_mb != 0:
                    raise ValueError(
                        "Unarbitrated direct CUDA must not declare a local GPU memory budget"
                    )
        elif self.manifest.resource.device == "mps":
            if (
                resource.gpu_resource_id is not None
                or resource.physical_gpu_uuid is not None
                or resource.logical_device not in {"mps", "mps:0"}
                or self.manifest.resource.gpu_memory_mb != 0
            ):
                raise ValueError(
                    "MPS installation must use logical_device 'mps' or 'mps:0' without a CUDA GPU binding"
                )
        elif (
            resource.gpu_resource_id is not None
            or resource.physical_gpu_uuid is not None
            or resource.logical_device != "cpu"
            or self.manifest.resource.gpu_memory_mb != 0
        ):
            raise ValueError("CPU installation must not have a GPU binding")
        return self


class PreparePluginInstallation(BaseModel):
    model_config = ConfigDict(extra="forbid")

    installation_id: UUID
    name: str = Field(min_length=1, max_length=255)
    url: str = Field(min_length=1)
    auth_token: str = Field(min_length=32, repr=False)
    manifest: PluginManifest
    resource: PluginResourceBinding
    icon_url: StrictStr | None = Field(
        default=None, exclude_if=lambda value: value is None
    )

    @field_validator("icon_url")
    @classmethod
    def _validate_icon_url(cls, value: str | None) -> str | None:
        return validate_hosted_plugin_icon_url(value)

    @model_validator(mode="after")
    def validate_resource(self):
        if self.manifest.execution_mode not in {"container", "uv_venv"}:
            raise ValueError(
                "PreparePluginInstallation only supports container or uv_venv execution_mode"
            )
        if self.icon_url is not None and self.manifest.icon is None:
            raise ValueError("icon_url requires manifest.icon to be declared")
        PluginInstallation(
            installation_id=self.installation_id,
            manifest=self.manifest,
            status="prepared",
            revision=1,
            resource=self.resource,
            execution_mode=self.manifest.execution_mode,
            icon_url=self.icon_url,
        )
        return self


class PluginInstallationCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_revision: int = Field(ge=1, strict=True)


class PluginDisableRequest(PluginInstallationCommand):
    desired_state: Literal["running", "stopped"] | None = None


class PluginDesiredStateRequest(PluginInstallationCommand):
    desired_state: Literal["running", "stopped"]
    expected_intent_revision: int | None = Field(default=None, ge=1, strict=True)


class PluginLaunchReceipt(BaseModel):
    """Trusted administrator's local container-runtime inspection evidence."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    installation_id: UUID
    registry_id: UUID
    artifact: str = Field(pattern=_OCI_DIGEST_REFERENCE)
    image_id: str = Field(pattern=r"^sha256:[0-9a-f]{64}$")
    container_id: str = Field(pattern=r"^[0-9a-f]{64}$")
    resource: PluginResourceBinding
    host_boot_id: UUID | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class PluginContainerObservation(BaseModel):
    """Read-only observation of a managed container's local runtime state."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    installation_id: UUID
    container_id: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    image_id: str | None = Field(default=None, pattern=r"^sha256:[0-9a-f]{64}$")
    running: StrictBool
    status: StrictStr = Field(min_length=1, max_length=32)
    exit_code: StrictInt | None = None
    started_at: StrictStr | None = Field(default=None, max_length=64)
    finished_at: StrictStr | None = Field(default=None, max_length=64)
    recorded_host_boot_id: UUID | None = None
    current_host_boot_id: UUID | None = None
    host_boot_changed: StrictBool = False
    driver_version: StrictStr | None = Field(default=None, max_length=64)
    has_live_pids: StrictBool | None = None


class PluginProcessLaunchReceipt(BaseModel):
    """Real OS process identity and locked dependency evidence for uv_venv plugins."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    installation_id: UUID
    registry_id: UUID
    pid: StrictInt = Field(ge=1)
    pgid: StrictInt | None = Field(default=None, ge=1)
    start_ticks: StrictStr | None = Field(
        default=None, pattern=r"^[0-9]+$", max_length=64
    )
    launch_generation: StrictInt = Field(default=1, ge=1)
    python_executable: StrictStr = Field(min_length=1, max_length=512)
    venv_path: StrictStr = Field(min_length=1, max_length=512)
    entrypoint: list[StrictStr] = Field(min_length=1, max_length=64)
    lockfile_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    entrypoint_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    resource: PluginResourceBinding

    @field_validator("entrypoint")
    @classmethod
    def _validate_receipt_entrypoint(cls, value: list[str]) -> list[str]:
        return _validate_non_shell_entrypoint(value)

    @model_validator(mode="after")
    def _validate_paths(self) -> PluginProcessLaunchReceipt:
        if (
            self.python_executable.strip() != self.python_executable
            or self.venv_path.strip() != self.venv_path
            or any(ch in self.python_executable for ch in "\x00\r\n")
            or any(ch in self.venv_path for ch in "\x00\r\n")
        ):
            raise ValueError(
                "process launch paths must be canonical single-line strings"
            )
        return self

    def to_gpu_process_identity(self):
        from .gpu import GPUProcessLaunchIdentity

        return GPUProcessLaunchIdentity(
            pid=self.pid,
            pgid=self.pgid,
            start_ticks=self.start_ticks,
            launch_generation=self.launch_generation,
            python_executable=self.python_executable,
            venv_path=self.venv_path,
            entrypoint=list(self.entrypoint),
            lockfile_sha256=self.lockfile_sha256,
            entrypoint_sha256=self.entrypoint_sha256,
        )

    def control_operation_token(self) -> str:
        return self.to_gpu_process_identity().control_operation_token()


class PluginProcessExit(BaseModel):
    """Owning runner's observation of an absent CPU process and process group."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    job_id: UUID
    runner_id: StrictStr = Field(min_length=1, max_length=128)
    host_boot_id: UUID
    launch: PluginProcessLaunchReceipt


class PluginOfflineContainerTermination(BaseModel):
    """Owning node's verified offline container termination evidence after host reboot."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    termination_kind: Literal["host_reboot", "legacy_host_reboot_takeover"]
    container_id: str = Field(pattern=r"^[0-9a-f]{64}$")
    previous_host_boot_id: UUID | None = None
    current_host_boot_id: UUID
    container_running: Literal[False] = False
    container_started_at: StrictStr | None = Field(default=None, max_length=64)
    container_finished_at: StrictStr | None = Field(default=None, max_length=64)
    takeover_job_id: UUID | None = None

    @model_validator(mode="after")
    def _validate_kind(self) -> PluginOfflineContainerTermination:
        if self.termination_kind == "host_reboot":
            if self.previous_host_boot_id is None:
                raise ValueError("host_reboot requires previous_host_boot_id")
            if self.previous_host_boot_id == self.current_host_boot_id:
                raise ValueError(
                    "host_reboot requires current_host_boot_id != previous_host_boot_id"
                )
            if self.takeover_job_id is not None:
                raise ValueError("host_reboot must not specify takeover_job_id")
        else:
            if self.previous_host_boot_id is not None:
                raise ValueError(
                    "legacy_host_reboot_takeover must not specify previous_host_boot_id"
                )
            if self.takeover_job_id is None:
                raise ValueError("legacy_host_reboot_takeover requires takeover_job_id")
        return self


class PluginQuiesceRequest(PluginInstallationCommand):
    process_exit: PluginProcessExit | None = None
    offline_termination: PluginOfflineContainerTermination | None = None

    @model_validator(mode="after")
    def _validate_proof_exclusivity(self) -> PluginQuiesceRequest:
        if self.process_exit is not None and self.offline_termination is not None:
            raise ValueError(
                "Specify at most one of process_exit or offline_termination"
            )
        return self


class PluginLifecycleQualification(BaseModel):
    """Administrator-approved, canonically hashed lifecycle qualification report."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    report: dict[str, Any]
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")

    @model_validator(mode="after")
    def validate_digest(self):
        try:
            payload = json.dumps(
                self.report,
                sort_keys=True,
                separators=(",", ":"),
                ensure_ascii=True,
                allow_nan=False,
            ).encode("utf-8")
        except (TypeError, ValueError) as exc:
            raise ValueError("lifecycle report must be finite JSON") from exc
        if hashlib.sha256(payload).hexdigest() != self.sha256:
            raise ValueError("lifecycle report digest mismatch")
        return self


class RegisterDirectPluginRequest(BaseModel):
    """Super-admin registration request for a direct inference plugin."""

    model_config = ConfigDict(extra="forbid")

    installation_id: UUID | None = None
    name: StrictStr = Field(min_length=1, max_length=255)
    url: StrictStr = Field(min_length=1, max_length=512)
    auth_token: StrictStr | None = Field(
        default=None, min_length=1, max_length=4096, repr=False
    )
    source_tier: PluginSourceTier = "third_party"
    display_name: StrictStr | None = None
    description: StrictStr | None = None
    homepage: StrictStr | None = None
    publisher: StrictStr | None = None
    license: StrictStr | None = None
    asset_manifest_sha256: StrictStr | None = Field(
        default=None, pattern=r"^[0-9a-f]{64}$"
    )
    approved_managed_model_compatibility: list[ManagedModelCompatibility] = Field(
        default_factory=list
    )
    approved_managed_evaluation: StrictBool = False

    @field_validator("name")
    @classmethod
    def _validate_name(cls, value: str) -> str:
        return _validate_printable_text(value, max_length=255, label="name")

    @field_validator("display_name")
    @classmethod
    def _validate_display_name(cls, value: str | None) -> str | None:
        return _validate_display_text(value, max_length=64, label="display_name")

    @field_validator("description")
    @classmethod
    def _validate_description(cls, value: str | None) -> str | None:
        return _validate_display_text(value, max_length=280, label="description")

    @field_validator("homepage")
    @classmethod
    def _validate_homepage(cls, value: str | None) -> str | None:
        return validate_plugin_homepage(value)

    @field_validator("publisher")
    @classmethod
    def _validate_publisher(cls, value: str | None) -> str | None:
        return _validate_display_text(value, max_length=255, label="publisher")

    @field_validator("license")
    @classmethod
    def _validate_license(cls, value: str | None) -> str | None:
        return _validate_display_text(value, max_length=255, label="license")

    @model_validator(mode="after")
    def _validate_approvals(self) -> RegisterDirectPluginRequest:
        keys = [
            (item.framework, item.format, item.runtime_device)
            for item in self.approved_managed_model_compatibility
        ]
        if len(keys) != len(set(keys)):
            raise ValueError(
                "approved_managed_model_compatibility must not contain duplicates"
            )
        if (
            self.approved_managed_evaluation
            and not self.approved_managed_model_compatibility
        ):
            raise ValueError(
                "approved_managed_evaluation requires approved_managed_model_compatibility"
            )
        return self


class PluginActivateRequest(PluginInstallationCommand):
    receipt: PluginLaunchReceipt | None = None
    process_receipt: PluginProcessLaunchReceipt | None = None
    qualification: PluginLifecycleQualification | None = None
    recovery_mode: StrictBool = False
    expected_intent_revision: int | None = Field(default=None, ge=1, strict=True)

    @model_validator(mode="after")
    def _validate_receipt_exclusivity(self) -> PluginActivateRequest:
        if self.receipt is not None and self.process_receipt is not None:
            raise ValueError("Specify at most one of receipt or process_receipt")
        return self


class InferencePluginSummary(BaseModel):
    """Unified read-only projection shared across container and direct inference plugins."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    extension_point: Literal["inference"] = "inference"
    plugin_id: str
    version: str
    display_name: str | None = None
    description: str | None = None
    homepage: str | None = None
    icon_url: str | None = None
    source_tier: PluginSourceTier
    execution_mode: InferenceExecutionMode
    status: Literal["prepared", "active", "disabled", "needs_reauth", "retired"]
    desired_state: Literal["running", "stopped"] = "stopped"
    intent_revision: int = Field(default=1, ge=1, strict=True)
    device: InferenceComputeDevice
    configured_device: str | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    locally_arbitrated_gpu: bool


class PluginInstallationResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    registry_id: UUID
    installation: PluginInstallation
    summary: InferencePluginSummary | None = None

    @model_validator(mode="after")
    def _populate_summary(self) -> PluginInstallationResponse:
        inst = self.installation
        expected = InferencePluginSummary(
            extension_point="inference",
            plugin_id=inst.manifest.plugin_id,
            version=inst.manifest.version,
            display_name=inst.manifest.display_name,
            description=inst.manifest.description,
            homepage=inst.manifest.homepage,
            icon_url=inst.icon_url,
            source_tier=inst.source_tier,
            execution_mode=inst.execution_mode,
            status=inst.status,
            desired_state=inst.desired_state,
            intent_revision=inst.intent_revision,
            device=inst.manifest.resource.device,
            configured_device=inst.resource.logical_device,
            locally_arbitrated_gpu=(
                inst.resource.gpu_resource_id is not None
                or (
                    inst.execution_mode != "direct"
                    and inst.manifest.resource.device == "cuda"
                )
            ),
        )
        self.summary = expected
        return self


class PluginQuiesceResponse(PluginInstallationResponse):
    safe_to_stop: bool
    termination_kind: Literal[
        "live_drain", "host_reboot", "legacy_host_reboot_takeover"
    ] = "live_drain"
    launch: PluginLaunchReceipt | None = None
    process_launch: PluginProcessLaunchReceipt | None = None


class DirectPluginProbeResponse(BaseModel):
    """Read-only probe snapshot for an installed inference plugin."""

    model_config = ConfigDict(extra="forbid")

    registry_id: UUID
    installation_id: UUID
    execution_mode: InferenceExecutionMode
    status: Literal["prepared", "active", "disabled", "needs_reauth", "retired"]
    healthy: bool
    protocol_version: str | None = None
    boot_id: str | None = None
    device: InferenceComputeDevice | None = None
    configured_device: str | None = None
    effective_device: str | None = None
    available_devices: list[str] = Field(default_factory=list)
    observed_models: list[PluginModelCapability] = Field(default_factory=list)
    observed_pools: dict[str, PluginPoolTopology] = Field(default_factory=dict)
    observed_managed_model_compatibility: list[ManagedModelCompatibility] = Field(
        default_factory=list
    )
    observed_managed_evaluation: bool = False
    terminal_drain_supported: bool = False
    matches_manifest: bool
    mismatch_reason: str | None = None


def has_reserved_plugin_metadata(extra_params: object) -> bool:
    """Recognize either installation-owner key, including malformed values."""
    return isinstance(extra_params, Mapping) and (
        "plugin" in extra_params or "plugin_lifecycle" in extra_params
    )


def plugin_is_active(extra_params: object) -> bool:
    """Legacy registries remain usable; malformed reserved metadata fails closed."""
    if extra_params is None:
        return True
    if not isinstance(extra_params, Mapping):
        return False
    if "plugin" not in extra_params:
        return "plugin_lifecycle" not in extra_params
    try:
        return (
            PluginInstallation.model_validate(thaw_json(extra_params["plugin"])).status
            == "active"
        )
    except (ValueError, TypeError):
        return False
