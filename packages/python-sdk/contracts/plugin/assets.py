"""Shared plugin icon and static resource declaration contracts."""

from __future__ import annotations

import re

from .manifest import has_control_chars

PLUGIN_ICON_OCI_LABEL = "io.yoao.plugin.icon"
MAX_PLUGIN_ICON_BYTES = 65536
PLUGIN_ICON_EXTENSIONS = (".png", ".webp", ".svg")
PLUGIN_ICON_URL_PATTERN = r"^/api/v1/plugins/icons/[0-9a-f]{64}\.(?:png|webp|svg)$"
_PLUGIN_ICON_URL_RE = re.compile(PLUGIN_ICON_URL_PATTERN)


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
        or has_control_chars(value)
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


__all__ = [
    "MAX_PLUGIN_ICON_BYTES",
    "PLUGIN_ICON_EXTENSIONS",
    "PLUGIN_ICON_OCI_LABEL",
    "PLUGIN_ICON_URL_PATTERN",
    "validate_hosted_plugin_icon_url",
    "validate_plugin_icon_path",
]
