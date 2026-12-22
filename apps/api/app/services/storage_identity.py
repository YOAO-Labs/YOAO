"""Physical identity of managed storage locations."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import uuid
from urllib.parse import urlsplit

LEGACY_LOCATION_ID = uuid.uuid5(uuid.NAMESPACE_URL, "aap:platform-storage:legacy")

REQUIRED_STORAGE_PURPOSES = (
    "annotations",
    "audit-archive",
    "avatars",
    "bug-reports",
    "datasets",
    "export",
    "import",
    "media-cache",
    "training",
)


@dataclass(frozen=True, slots=True)
class LegacyLocationIdentity:
    location_id: uuid.UUID
    kind: str
    enabled: bool
    config_revision: int
    endpoint: str
    use_ssl: bool
    endpoint_url: str
    connection_id: uuid.UUID | None


def managed_storage_identity(endpoint_url, bucket):
    """Match the existing full-cache physical identity recipe."""
    return hashlib.sha256(
        json.dumps([endpoint_url.rstrip("/"), bucket]).encode()
    ).hexdigest()


def plain(value, maximum):
    return (
        isinstance(value, str)
        and 0 < len(value) <= maximum
        and value.isascii()
        and not any(ord(char) <= 32 or ord(char) == 127 for char in value)
    )


def parse_endpoint(value):
    if not plain(value, 2048) or value.endswith("/") or "\\" in value:
        raise ValueError("Invalid storage endpoint")
    parsed = urlsplit(value)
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
        raise ValueError("Invalid storage endpoint")
    parsed.port
    return value


def format_endpoint_url(endpoint: str, use_ssl: bool) -> str:
    """Format and validate a host[:port] endpoint + boolean TLS flag without settings."""
    if not isinstance(endpoint, str) or type(use_ssl) is not bool:
        raise ValueError("Invalid legacy endpoint configuration")
    if "://" in endpoint or endpoint.endswith("/"):
        raise ValueError("Legacy endpoint must be host[:port] without scheme or path")
    scheme = "https" if use_ssl else "http"
    return parse_endpoint(f"{scheme}://{endpoint}")


def _coerce_uuid(value) -> uuid.UUID | None:
    if value is None:
        return None
    if isinstance(value, uuid.UUID):
        return value
    if isinstance(value, str):
        try:
            return uuid.UUID(value)
        except ValueError:
            return None
    return None


def validate_legacy_location_identity(
    *,
    location_id,
    kind,
    enabled,
    config_revision,
    config,
    connection_id=None,
    expected_endpoint: str | None = None,
    expected_use_ssl: bool | None = None,
    require_no_connection: bool = False,
) -> LegacyLocationIdentity:
    """Validate built-in legacy S3 location identity purely from passed values.

    Never imports ``app.config.settings`` and never treats loopback, bridge, or
    container hostnames as interchangeable.
    """
    parsed_id = _coerce_uuid(location_id)
    parsed_conn = _coerce_uuid(connection_id)
    if connection_id is not None and parsed_conn is None:
        raise ValueError("invalid_connection_id")
    if parsed_id != LEGACY_LOCATION_ID:
        raise ValueError("location_id_mismatch")
    if enabled is not True:
        raise ValueError("location_disabled")
    if kind != "s3":
        raise ValueError("location_kind_unsupported")
    if type(config_revision) is not int or config_revision != 1:
        raise ValueError("location_revision_unexpected")
    if require_no_connection and parsed_conn is not None:
        raise ValueError("legacy_connection_unexpected")
    if (
        not isinstance(config, dict)
        or set(config.keys()) != {"endpoint", "use_ssl"}
        or not isinstance(config.get("endpoint"), str)
        or type(config.get("use_ssl")) is not bool
    ):
        raise ValueError("location_config_invalid")
    endpoint = config["endpoint"]
    use_ssl = config["use_ssl"]
    endpoint_url = format_endpoint_url(endpoint, use_ssl)
    if expected_endpoint is not None or expected_use_ssl is not None:
        if type(expected_use_ssl) is not bool or config != {
            "endpoint": expected_endpoint,
            "use_ssl": expected_use_ssl,
        }:
            raise ValueError("location_endpoint_mismatch")
    return LegacyLocationIdentity(
        location_id=parsed_id,
        kind=kind,
        enabled=enabled,
        config_revision=config_revision,
        endpoint=endpoint,
        use_ssl=use_ssl,
        endpoint_url=endpoint_url,
        connection_id=parsed_conn,
    )


def group_lock_identity(bucket, object_key):
    return json.dumps(
        ["managed-original-retention", bucket, object_key], separators=(",", ":")
    )
