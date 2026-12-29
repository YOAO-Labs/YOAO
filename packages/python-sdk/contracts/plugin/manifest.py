"""Shared extension manifest constants, strict JSON helpers, and validators."""

from __future__ import annotations

import ipaddress
import json
import math
import re
from collections.abc import Sequence
from typing import Any, Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, StrictInt

EXTENSION_MANIFEST_SCHEMA = "yoao-extension-manifest/v1"
PLUGIN_MANIFEST_OCI_LABEL = "io.yoao.plugin.manifest"
PLUGIN_SOURCE_TIERS = ("official", "third_party")
PluginSourceTier = Literal["official", "third_party"]

MAX_MANIFEST_BYTES = 65536
PLUGIN_ID_PATTERN = r"^[a-z0-9]+(?:[._-][a-z0-9]+)*$"
PLUGIN_ID_RE = re.compile(PLUGIN_ID_PATTERN)
EXECUTABLE_NAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")
SHELL_EXECUTABLES = frozenset({"sh", "bash", "dash", "ash", "zsh", "ksh", "fish"})
NUMERIC_HOST_RE = re.compile(
    r"^(?:[0-9]+|0[xX][0-9a-fA-F]+)(?:\.(?:[0-9]+|0[xX][0-9a-fA-F]+)){0,3}$"
)
OCI_DIGEST_REFERENCE_PATTERN = (
    r"^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]+)?"
    r"(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)*"
    r"(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:[0-9a-f]{64}$"
)
_OCI_DIGEST_REFERENCE_RE = re.compile(OCI_DIGEST_REFERENCE_PATTERN)


def has_control_chars(value: str, *, allow_multiline: bool = False) -> bool:
    for ch in value:
        code = ord(ch)
        if allow_multiline and ch in ("\n", "\t"):
            continue
        if code < 0x20 or code == 0x7F:
            return True
    return False


def is_forbidden_public_host(hostname: str) -> bool:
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


def validate_printable_text(value: str, *, max_length: int, label: str) -> str:
    cleaned = value.strip()
    if not cleaned or len(cleaned) > max_length or has_control_chars(value):
        raise ValueError(f"{label} must be 1..{max_length} printable characters")
    return cleaned


def validate_display_text(
    value: str | None, *, max_length: int, label: str
) -> str | None:
    if value is None:
        return None
    return validate_printable_text(value, max_length=max_length, label=label)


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
        or is_forbidden_public_host(parsed.hostname)
    ):
        raise ValueError("homepage must be a public https:// URL")
    return value


def validate_non_shell_entrypoint(entrypoint: Sequence[str]) -> list[str]:
    if not entrypoint or len(entrypoint) > 64:
        raise ValueError("entrypoint must contain 1..64 arguments")
    if any(
        not arg or not arg.strip() or any(c in arg for c in "\x00\r\n")
        for arg in entrypoint
    ):
        raise ValueError("entrypoint arguments must be non-empty single-line strings")
    head = entrypoint[0]
    if EXECUTABLE_NAME_RE.fullmatch(head) is None or head.lower() in SHELL_EXECUTABLES:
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
    if not isinstance(value, str) or _OCI_DIGEST_REFERENCE_RE.fullmatch(value) is None:
        raise ValueError("invalid OCI digest-pinned image reference")
    return value


def no_duplicate_json_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key: {key}")
        result[key] = value
    return result


def finite_json_float(value: str) -> float:
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("JSON numbers must be finite")
    return number


def reject_json_constant(value: str) -> Any:
    raise ValueError(f"non-finite JSON constant: {value}")


def loads_strict_json(raw: object, *, max_bytes: int, label: str) -> Any:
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
            object_pairs_hook=no_duplicate_json_keys,
            parse_float=finite_json_float,
            parse_constant=reject_json_constant,
        )
    except RecursionError as exc:
        raise ValueError(f"{label} JSON nesting depth exceeded") from exc


class ExtensionResourceV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    memory_mb: StrictInt = Field(ge=16, le=65536)


__all__ = [
    "EXECUTABLE_NAME_RE",
    "EXTENSION_MANIFEST_SCHEMA",
    "ExtensionResourceV1",
    "MAX_MANIFEST_BYTES",
    "NUMERIC_HOST_RE",
    "OCI_DIGEST_REFERENCE_PATTERN",
    "PLUGIN_ID_PATTERN",
    "PLUGIN_ID_RE",
    "PLUGIN_MANIFEST_OCI_LABEL",
    "PLUGIN_SOURCE_TIERS",
    "PluginSourceTier",
    "SHELL_EXECUTABLES",
    "finite_json_float",
    "has_control_chars",
    "is_forbidden_public_host",
    "loads_strict_json",
    "no_duplicate_json_keys",
    "reject_json_constant",
    "validate_display_text",
    "validate_non_shell_entrypoint",
    "validate_oci_digest_reference",
    "validate_plugin_homepage",
    "validate_printable_text",
]
