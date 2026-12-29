"""Closed contracts for external format adapter plugins (stdio-v1) and extension manifests."""

from __future__ import annotations

import copy
import ipaddress
import json
import re
import uuid
from collections.abc import Mapping, Sequence
from datetime import datetime
from typing import Any, Literal
from urllib.parse import urlsplit

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    StrictStr,
    field_validator,
    model_validator,
)

EXTENSION_MANIFEST_SCHEMA = "yoao-extension-manifest/v1"
FORMAT_ADAPTER_PROTOCOL_STDIO_V1 = "yoao-format-adapter/stdio-v1"
FORMAT_ADAPTER_PROTOCOL = FORMAT_ADAPTER_PROTOCOL_STDIO_V1
SUPPORTED_FORMAT_ADAPTER_PROTOCOLS = frozenset({FORMAT_ADAPTER_PROTOCOL_STDIO_V1})

FORMAT_ID_PATTERN = re.compile(r"^[a-z][a-z0-9_-]{1,63}$")
FORMAT_GROUP_PATTERN = re.compile(r"^[a-z][a-z0-9_-]{0,63}$")
ACCEPT_EXT_PATTERN = re.compile(r"^\.[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$")
ACCEPT_MIME_PATTERN = re.compile(r"^[a-z0-9][a-z0-9.+-]*/(\*|[a-z0-9][a-z0-9.+_-]*)$")
PLUGIN_ID_PATTERN = re.compile(r"^[a-z0-9]+(?:[._-][a-z0-9]+)*$")
ENTRYPOINT_HEAD_PATTERN = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")
ARTIFACT_SHA256_PATTERN = re.compile(r"^sha256:[0-9a-f]{64}$")

BUILTIN_FORMAT_IDS = frozenset(
    {
        "native_json",
        "coco",
        "yolo",
        "yolo-det",
        "yolo-obb",
        "yolo-seg",
        "label-studio-brush",
        "binary-png",
        "indexed-png",
        "video_json",
        "yolo-frames-det",
        "yolo-frames-seg",
        "coco-frames-seg",
        "davis",
        "youtube-vos",
        "mots",
        "mot",
        "kitti",
        "nuscenes",
        "coco-multicamera",
        "pointmask",
        "voc",
    }
)
BUILTIN_FORMAT_GROUPS = frozenset({"yolo", "coco", "png-mask", "native-json", "mot"})

SOURCE_TIERS = ("official", "third_party")
PLUGIN_STATUSES = ("prepared", "active", "disabled", "retired")
FORMAT_ADAPTER_CAPABILITIES = frozenset({"import", "export"})
FORMAT_ADAPTER_MEDIA_TYPES = frozenset({"image", "video", "lidar"})
_SHELL_EXECUTABLES = frozenset({"sh", "bash", "dash", "ash", "zsh", "ksh", "fish"})

MAX_OPTION_SCHEMA_BYTES = 8192
MAX_OPTION_SCHEMA_PROPERTIES = 8
MAX_OPTION_SCHEMA_ENUM = 32
MAX_STDIO_RECORD_BYTES = 4 * 1024 * 1024
MAX_STDIO_STDERR_BYTES = 64 * 1024
MAX_IMPORT_INPUT_BYTES = 256 * 1024 * 1024
MAX_EXPORT_TOTAL_BYTES = 512 * 1024 * 1024
MAX_PARSED_ITEMS = 10_000
MAX_EXPORT_FILES = 10_000
MAX_EXPORT_MEDIA_LAYOUT = 10_000
DEFAULT_STDIO_TIMEOUT_SECONDS = 120.0

_ALLOWED_SCHEMA_TOP_KEYS = frozenset(
    {"type", "properties", "required", "additionalProperties", "title", "description"}
)
_ALLOWED_PROP_KEYS = frozenset(
    {
        "type",
        "title",
        "description",
        "default",
        "minLength",
        "maxLength",
        "minimum",
        "maximum",
        "enum",
    }
)
_ALLOWED_SCALAR_TYPES = frozenset({"string", "integer", "boolean"})


def _has_control_chars(value: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def _canonical_json_bytes(value: Any) -> bytes:
    return json.dumps(
        value,
        separators=(",", ":"),
        sort_keys=True,
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")


def validate_format_id(value: str) -> str:
    if type(value) is not str or not FORMAT_ID_PATTERN.fullmatch(value):
        raise ValueError("format_id must match ^[a-z][a-z0-9_-]{1,63}$")
    if value in BUILTIN_FORMAT_IDS:
        raise ValueError(f"format_id {value!r} collides with a built-in format")
    return value


def validate_display_name(value: str) -> str:
    if type(value) is not str:
        raise ValueError("display_name must be a string")
    cleaned = value.strip()
    if not cleaned or len(cleaned) > 64 or _has_control_chars(value):
        raise ValueError("display_name must be 1..64 printable characters")
    return cleaned


def validate_description(value: str | None) -> str | None:
    if value is None:
        return None
    if type(value) is not str:
        raise ValueError("description must be a string")
    cleaned = value.strip()
    if not cleaned or len(cleaned) > 280 or _has_control_chars(value):
        raise ValueError("description must be 1..280 printable characters")
    return cleaned


def validate_group_id(value: str | None) -> str | None:
    if value is None:
        return None
    if type(value) is not str or not FORMAT_GROUP_PATTERN.fullmatch(value):
        raise ValueError("group must match ^[a-z][a-z0-9_-]{0,63}$")
    if value in BUILTIN_FORMAT_GROUPS:
        raise ValueError(f"group {value!r} collides with a built-in format group")
    return value


def validate_adapter_version(value: str) -> str:
    if type(value) is not str:
        raise ValueError("adapter_version must be a string")
    cleaned = value.strip()
    if not cleaned or len(cleaned) > 64 or _has_control_chars(value):
        raise ValueError("adapter_version must be 1..64 printable characters")
    return cleaned


def validate_manifest_version(value: str) -> str:
    if type(value) is not str:
        raise ValueError("manifest_version must be a string")
    cleaned = value.strip()
    if not cleaned or len(cleaned) > 32 or _has_control_chars(value):
        raise ValueError("manifest_version must be 1..32 printable characters")
    return cleaned


def validate_group_label(value: str | None) -> str | None:
    if value is None:
        return None
    if type(value) is not str:
        raise ValueError("group_label must be a string")
    cleaned = value.strip()
    if not cleaned or len(cleaned) > 64 or _has_control_chars(value):
        raise ValueError("group_label must be 1..64 printable characters")
    return cleaned


def validate_accept_entry(value: str) -> str:
    if type(value) is not str or not value or len(value) > 128:
        raise ValueError("accept entry must be a non-empty string up to 128 chars")
    if _has_control_chars(value):
        raise ValueError("accept entry must not contain control characters")
    if ACCEPT_EXT_PATTERN.fullmatch(value) or ACCEPT_MIME_PATTERN.fullmatch(value):
        return value
    raise ValueError(f"invalid accept entry: {value!r}")


def merge_option_schemas(*schemas: Mapping[str, Any] | None) -> dict[str, Any]:
    merged_properties: dict[str, Any] = {}
    merged_required: list[str] = []
    for schema in schemas:
        if not schema:
            continue
        props = schema.get("properties")
        if isinstance(props, Mapping):
            for key, spec in props.items():
                if key not in merged_properties and isinstance(spec, Mapping):
                    merged_properties[key] = copy.deepcopy(dict(spec))
        req = schema.get("required")
        if isinstance(req, list):
            for key in req:
                if isinstance(key, str) and key not in merged_required:
                    merged_required.append(key)
    if not merged_properties:
        return {}
    result: dict[str, Any] = {
        "type": "object",
        "additionalProperties": False,
        "properties": merged_properties,
    }
    required = [key for key in merged_required if key in merged_properties]
    if required:
        result["required"] = required
    return result


def _unwrap_ip(
    address: ipaddress.IPv4Address | ipaddress.IPv6Address,
) -> ipaddress.IPv4Address | ipaddress.IPv6Address:
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        return address.ipv4_mapped
    return address


def _is_forbidden_public_host(hostname: str) -> bool:
    lowered = hostname.lower().rstrip(".")
    if lowered == "localhost" or lowered.endswith(".localhost"):
        return True
    try:
        addr = _unwrap_ip(ipaddress.ip_address(lowered))
    except ValueError:
        return False
    return (
        addr.is_loopback
        or addr.is_link_local
        or addr.is_private
        or addr.is_multicast
        or addr.is_unspecified
        or addr.is_reserved
        or not addr.is_global
    )


def validate_homepage_url(value: str | None) -> str | None:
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
        raise ValueError("homepage must be a valid https URL up to 255 ASCII chars")
    try:
        parsed = urlsplit(value)
        hostname = parsed.hostname
        port = parsed.port
    except ValueError as exc:
        raise ValueError("homepage must be a valid https URL") from exc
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


def validate_entrypoint(entrypoint: list[str] | tuple[str, ...]) -> tuple[str, ...]:
    if not isinstance(entrypoint, (list, tuple)) or not entrypoint:
        raise ValueError("entrypoint must be a non-empty string list")
    if len(entrypoint) > 64:
        raise ValueError("entrypoint has too many arguments")
    items = tuple(entrypoint)
    if any(
        type(arg) is not str or not arg or any(c in arg for c in "\x00\r\n")
        for arg in items
    ):
        raise ValueError("entrypoint arguments must be non-empty strings")
    head = items[0]
    if (
        not ENTRYPOINT_HEAD_PATTERN.fullmatch(head)
        or head.lower() in _SHELL_EXECUTABLES
    ):
        raise ValueError("entrypoint must not invoke a shell")
    if head.lower().startswith("python") and any(
        arg == "-c"
        or (arg.startswith("-") and not arg.startswith("--") and "c" in arg[1:])
        for arg in items[1:]
    ):
        raise ValueError("entrypoint must not use python -c")
    return items


def validate_option_schema(schema: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(schema, dict):
        raise ValueError("option_schema must be an object")
    if not schema:
        return {}
    if len(_canonical_json_bytes(schema)) > MAX_OPTION_SCHEMA_BYTES:
        raise ValueError("option_schema exceeds 8 KiB")
    extra_top = set(schema) - _ALLOWED_SCHEMA_TOP_KEYS
    if extra_top:
        raise ValueError(f"option_schema contains disallowed keys: {sorted(extra_top)}")
    if schema.get("type") != "object":
        raise ValueError("option_schema.type must be 'object'")
    if schema.get("additionalProperties") is not False:
        raise ValueError("option_schema.additionalProperties must be false")
    properties = schema.get("properties")
    if (
        not isinstance(properties, dict)
        or len(properties) > MAX_OPTION_SCHEMA_PROPERTIES
    ):
        raise ValueError(
            "option_schema.properties must be an object with at most 8 keys"
        )
    for prop_name, prop_spec in properties.items():
        if type(prop_name) is not str or not prop_name or len(prop_name) > 64:
            raise ValueError("option_schema property names must be 1..64 chars")
        if prop_name == "overwrite":
            raise ValueError("option_schema property 'overwrite' is reserved")
        if not isinstance(prop_spec, dict):
            raise ValueError(f"option_schema property {prop_name!r} must be an object")
        extra_prop = set(prop_spec) - _ALLOWED_PROP_KEYS
        if extra_prop:
            raise ValueError(
                f"option_schema property {prop_name!r} has disallowed keys: {sorted(extra_prop)}"
            )
        prop_type = prop_spec.get("type")
        if prop_type not in _ALLOWED_SCALAR_TYPES:
            raise ValueError(
                f"option_schema property {prop_name!r} type must be string, integer, or boolean"
            )
        if "enum" in prop_spec:
            enum_values = prop_spec["enum"]
            if (
                not isinstance(enum_values, list)
                or not enum_values
                or len(enum_values) > MAX_OPTION_SCHEMA_ENUM
            ):
                raise ValueError(
                    f"option_schema property {prop_name!r} enum must have 1..32 values"
                )
    required = schema.get("required")
    if required is not None:
        if not isinstance(required, list) or any(
            type(item) is not str or item not in properties for item in required
        ):
            raise ValueError(
                "option_schema.required must reference declared properties"
            )
    return schema


def validate_option_values(
    schema: dict[str, Any], values: dict[str, Any]
) -> dict[str, Any]:
    if not isinstance(values, dict):
        raise ValueError("option values must be an object")
    if not schema:
        if values:
            raise ValueError(f"unknown options: {sorted(values)}")
        return {}
    properties = schema.get("properties")
    if not isinstance(properties, dict):
        raise ValueError("invalid option schema")
    unknown = sorted(set(values) - set(properties))
    if unknown:
        raise ValueError(f"unknown options: {unknown}")
    required = set(schema.get("required") or [])
    cleaned: dict[str, Any] = {}
    for prop_name, prop_spec in properties.items():
        if prop_name in values:
            val = values[prop_name]
        elif "default" in prop_spec:
            val = prop_spec["default"]
        else:
            if prop_name in required:
                raise ValueError(f"missing required option: {prop_name}")
            continue
        if val is None:
            if prop_name in required:
                raise ValueError(f"missing required option: {prop_name}")
            raise ValueError(f"option {prop_name!r} must not be null")
        prop_type = prop_spec.get("type")
        if prop_type == "boolean":
            if type(val) is not bool:
                raise ValueError(f"option {prop_name!r} must be a boolean")
        elif prop_type == "integer":
            if type(val) is not int:
                raise ValueError(f"option {prop_name!r} must be an integer")
            minimum = prop_spec.get("minimum")
            if minimum is not None and val < minimum:
                raise ValueError(f"option {prop_name!r} must be >= {minimum}")
            maximum = prop_spec.get("maximum")
            if maximum is not None and val > maximum:
                raise ValueError(f"option {prop_name!r} must be <= {maximum}")
        elif prop_type == "string":
            if type(val) is not str:
                raise ValueError(f"option {prop_name!r} must be a string")
            min_length = prop_spec.get("minLength")
            if min_length is not None and len(val) < min_length:
                raise ValueError(f"option {prop_name!r} length must be >= {min_length}")
            max_length = prop_spec.get("maxLength")
            if max_length is not None and len(val) > max_length:
                raise ValueError(f"option {prop_name!r} length must be <= {max_length}")
        else:
            raise ValueError(f"unsupported option type for {prop_name!r}")
        if "enum" in prop_spec:
            enum_values = prop_spec["enum"]
            if not any(
                type(val) is type(allowed) and val == allowed for allowed in enum_values
            ):
                raise ValueError(f"option {prop_name!r} must be one of {enum_values!r}")
        cleaned[prop_name] = val
    return cleaned


def validate_safe_relative_path(path: str) -> str:
    if type(path) is not str or not path or len(path) > 255:
        raise ValueError("export file path must be 1..255 characters")
    if "\x00" in path or "\\" in path or path.startswith("/") or path.endswith("/"):
        raise ValueError(f"unsafe export file path: {path!r}")
    parts = path.split("/")
    if any(part in {"", ".", ".."} for part in parts):
        raise ValueError(f"unsafe export file path: {path!r}")
    return path


class FormatAdapterResourceV1(BaseModel):
    model_config = ConfigDict(extra="forbid")

    memory_mb: StrictInt = Field(ge=32, le=16384)


class FormatAdapterImportSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    accept: list[StrictStr] = Field(default_factory=list, max_length=16)
    options: dict[str, Any] = Field(default_factory=dict)

    @field_validator("accept")
    @classmethod
    def _validate_accept(cls, value: list[str]) -> list[str]:
        cleaned = [validate_accept_entry(item) for item in value]
        if len(set(cleaned)) != len(cleaned):
            raise ValueError("accept entries must not contain duplicates")
        return cleaned

    @field_validator("options")
    @classmethod
    def _validate_options(cls, value: dict[str, Any]) -> dict[str, Any]:
        return validate_option_schema(value)


class FormatAdapterExportSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    options: dict[str, Any] = Field(default_factory=dict)
    includes_media: StrictBool = False

    @field_validator("options")
    @classmethod
    def _validate_options(cls, value: dict[str, Any]) -> dict[str, Any]:
        return validate_option_schema(value)


class FormatAdapterExtensionStdioV1(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    format_id: StrictStr
    adapter_version: StrictStr = Field(min_length=1, max_length=64)
    manifest_version: StrictStr = Field(default="1", min_length=1, max_length=32)
    media_types: list[Literal["image", "video", "lidar"]] = Field(
        min_length=1, max_length=3
    )
    group: StrictStr | None = None
    group_label: StrictStr | None = None
    group_description: StrictStr | None = None
    import_spec: FormatAdapterImportSpec | None = Field(default=None, alias="import")
    export_spec: FormatAdapterExportSpec | None = Field(default=None, alias="export")

    @field_validator("format_id")
    @classmethod
    def _validate_format_id(cls, value: str) -> str:
        return validate_format_id(value)

    @field_validator("adapter_version")
    @classmethod
    def _validate_adapter_version(cls, value: str) -> str:
        return validate_adapter_version(value)

    @field_validator("manifest_version")
    @classmethod
    def _validate_manifest_version(cls, value: str) -> str:
        return validate_manifest_version(value)

    @field_validator("media_types")
    @classmethod
    def _validate_media_types(cls, value: list[str]) -> list[str]:
        if len(set(value)) != len(value):
            raise ValueError("media_types must not contain duplicates")
        return value

    @field_validator("group")
    @classmethod
    def _validate_group(cls, value: str | None) -> str | None:
        return validate_group_id(value)

    @field_validator("group_label")
    @classmethod
    def _validate_group_label(cls, value: str | None) -> str | None:
        return validate_group_label(value)

    @field_validator("group_description")
    @classmethod
    def _validate_group_description(cls, value: str | None) -> str | None:
        return validate_description(value)

    @model_validator(mode="after")
    def _validate_group_meta(self) -> FormatAdapterExtensionStdioV1:
        if self.group is None and (
            self.group_label is not None or self.group_description is not None
        ):
            raise ValueError("group_label and group_description require group")
        return self


class FormatAdapterManifestV1(BaseModel):
    model_config = ConfigDict(extra="forbid")

    manifest_schema: Literal["yoao-extension-manifest/v1"] = EXTENSION_MANIFEST_SCHEMA
    extension_point: Literal["format_adapter"] = "format_adapter"
    plugin_id: StrictStr = Field(min_length=1, max_length=128)
    version: StrictStr = Field(min_length=1, max_length=128)
    display_name: StrictStr | None = None
    description: StrictStr | None = None
    homepage: StrictStr | None = None
    icon: StrictStr | None = None
    publisher: StrictStr = Field(min_length=1, max_length=255)
    license: StrictStr = Field(min_length=1, max_length=255)
    protocol_version: Literal["yoao-format-adapter/stdio-v1"] = (
        FORMAT_ADAPTER_PROTOCOL_STDIO_V1
    )
    entrypoint: list[StrictStr] = Field(min_length=1, max_length=64)
    capabilities: list[Literal["import", "export"]] = Field(min_length=1, max_length=2)
    resource: FormatAdapterResourceV1 | None = None
    extension: FormatAdapterExtensionStdioV1
    artifact: None = None

    @model_validator(mode="after")
    def _validate_capabilities_match_extension(self) -> FormatAdapterManifestV1:
        if self.extension.import_spec is not None and "import" not in self.capabilities:
            raise ValueError("extension.import requires 'import' capability")
        if self.extension.export_spec is not None and "export" not in self.capabilities:
            raise ValueError("extension.export requires 'export' capability")
        return self

    @field_validator("plugin_id")
    @classmethod
    def _validate_plugin_id(cls, value: str) -> str:
        if not PLUGIN_ID_PATTERN.fullmatch(value):
            raise ValueError("plugin_id must match ^[a-z0-9]+(?:[._-][a-z0-9]+)*$")
        return value

    @field_validator("display_name")
    @classmethod
    def _validate_display_name(cls, value: str | None) -> str | None:
        return None if value is None else validate_display_name(value)

    @field_validator("description")
    @classmethod
    def _validate_description(cls, value: str | None) -> str | None:
        return validate_description(value)

    @field_validator("homepage")
    @classmethod
    def _validate_homepage(cls, value: str | None) -> str | None:
        return validate_homepage_url(value)

    @field_validator("icon")
    @classmethod
    def _validate_icon(cls, value: str | None) -> str | None:
        from yoao.contracts.inference.plugin import validate_plugin_icon_path

        return validate_plugin_icon_path(value)

    @field_validator("entrypoint")
    @classmethod
    def _validate_entrypoint(cls, value: list[str]) -> list[str]:
        return list(validate_entrypoint(value))

    @field_validator("capabilities")
    @classmethod
    def _validate_capabilities(cls, value: list[str]) -> list[str]:
        if len(set(value)) != len(value):
            raise ValueError("capabilities must not contain duplicates")
        return value


class FormatAdapterParsedAnnotation(BaseModel):
    model_config = ConfigDict(extra="forbid")

    class_name: StrictStr = Field(min_length=1, max_length=128)
    tool_unit_id: StrictStr = Field(min_length=1, max_length=64)
    geometry: dict[str, Any]
    source_id: StrictStr | None = Field(default=None, max_length=128)
    attributes: dict[str, Any] = Field(default_factory=dict)


class FormatAdapterParsedItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    media_path: StrictStr = Field(min_length=1, max_length=512)
    width: StrictInt | None = Field(default=None, gt=0)
    height: StrictInt | None = Field(default=None, gt=0)
    losses: list[StrictStr] = Field(default_factory=list, max_length=16)
    warnings: list[dict[str, Any]] = Field(default_factory=list, max_length=32)
    annotations: list[FormatAdapterParsedAnnotation] = Field(default_factory=list)
    mask_objects: dict[str, dict[str, Any]] = Field(default_factory=dict)


class FormatAdapterExportMediaRef(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task_id: StrictStr
    path: StrictStr

    @field_validator("task_id")
    @classmethod
    def _validate_task_id(cls, value: str) -> str:
        try:
            parsed = uuid.UUID(value)
        except ValueError as exc:
            raise ValueError(f"invalid media_ref task_id: {value!r}") from exc
        if str(parsed) != value:
            raise ValueError(
                f"media_ref task_id must be a canonical lowercase UUID: {value!r}"
            )
        return value

    @field_validator("path")
    @classmethod
    def _validate_path(cls, value: str) -> str:
        return validate_safe_relative_path(value)


def _path_parents(path: str) -> set[str]:
    parts = path.split("/")
    return {"/".join(parts[:index]) for index in range(1, len(parts))}


_REQUIRED_BY_LABELS: Mapping[str, str] = {
    "training:ultralytics-yolo": "在线学习（Ultralytics YOLO 训练数据集冻结）",
}


def builtin_format_disable_blocker_reason(
    required_by: Sequence[str],
) -> str | None:
    items = [item for item in required_by if item]
    if not items:
        return None
    labels = [_REQUIRED_BY_LABELS.get(item, item) for item in items]
    return f"{'、'.join(labels)}依赖此格式，不可停用"


class BuiltinFormatState(BaseModel):
    model_config = ConfigDict(extra="forbid")

    format_id: str
    status: Literal["active", "disabled"]
    revision: int = Field(ge=1)
    updated_at: datetime
    disabled_at: datetime | None = None


class BuiltinFormatVariant(BaseModel):
    format_id: str
    label: str
    media_types: list[str]
    capabilities: list[str]


class FormatAdapterPluginRecord(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: uuid.UUID
    installation_id: uuid.UUID | None = None
    plugin_id: str | None = None
    format_id: str
    display_name: str
    description: str | None = None
    homepage: str | None = None
    icon_url: str | None = None
    source_tier: Literal["builtin", "official", "third_party"] = "third_party"
    status: Literal["prepared", "active", "disabled", "retired"]
    revision: int
    protocol_version: str
    adapter_version: str
    manifest_version: str
    media_types: list[str]
    capabilities: list[str]
    option_schema: dict[str, Any] = Field(default_factory=dict)
    group: str | None = None
    group_label: str | None = None
    group_description: str | None = None
    import_spec: dict[str, Any] | None = None
    export_spec: dict[str, Any] | None = None
    entrypoint: list[str] | None = None
    artifact_sha256: str | None = None
    artifact_path: str | None = None
    source_origin: dict[str, Any] | None = None
    manifest: dict[str, Any] | None = None
    variants: list[BuiltinFormatVariant] = Field(default_factory=list)
    required_by: list[str] = Field(default_factory=list)
    can_disable: bool = True
    disable_blocker_reason: str | None = None
    created_at: datetime
    updated_at: datetime
    disabled_at: datetime | None = None
    retired_at: datetime | None = None


def format_adapter_public_projection_from_row(
    row: Mapping[str, Any],
) -> FormatAdapterPluginRecord:
    return FormatAdapterPluginRecord.model_validate(dict(row))
