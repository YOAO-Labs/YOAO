"""Private API capabilities for the scheduler and batch inference workers."""

from __future__ import annotations

import os
from pathlib import Path
import secrets
from typing import Any, Literal

from fastapi import Header, HTTPException
import httpx
from yoao_protocol_v2.managed_credential import (
    CredentialFileError,
    ensure_credential,
    read_credential,
)

Scope = Literal["schedule", "channel"]
_CAPABILITY_DIRS: dict[Scope, str] = {
    "schedule": "PLUGIN_SCHEDULE_CAPABILITY_DIR",
    "channel": "PLUGIN_CHANNEL_CAPABILITY_DIR",
}


def _directory(scope: Scope) -> Path | None:
    key = _CAPABILITY_DIRS[scope]
    value = os.environ.get(key, "").strip()
    if not value:
        return None
    path = Path(value)
    if not path.is_absolute() or not path.name:
        raise RuntimeError(f"{key} must be an absolute, dedicated directory")
    return path


def initialize_control_capabilities() -> None:
    """Only the API publishes credentials. A worker mount must never include its peer."""
    directories = [path for scope in _CAPABILITY_DIRS if (path := _directory(scope))]
    if len(directories) == 2:
        first, second = directories
        if first.is_relative_to(second) or second.is_relative_to(first):
            raise RuntimeError("Plugin control capability directories must be separate")
    if len({ensure_credential(path) for path in directories}) != len(directories):
        raise RuntimeError("Plugin control capabilities must use distinct tokens")


def _token(scope: Scope) -> str:
    directory = _directory(scope)
    if directory is None:
        raise RuntimeError(f"Plugin {scope} capability not configured")
    try:
        return read_credential(directory)
    except (OSError, CredentialFileError) as exc:
        raise RuntimeError(f"Plugin {scope} capability unavailable") from exc


def _require(scope: Scope, authorization: str | None) -> None:
    try:
        expected = f"Bearer {_token(scope)}"
    except RuntimeError as exc:
        raise HTTPException(503, "Plugin control capability unavailable") from exc
    if (
        not authorization
        or not authorization.isascii()
        or not secrets.compare_digest(authorization, expected)
    ):
        raise HTTPException(403, "Invalid plugin control capability")


def require_schedule_capability(authorization: str | None = Header(None)) -> None:
    _require("schedule", authorization)


def require_channel_capability(authorization: str | None = Header(None)) -> None:
    _require("channel", authorization)


def control_request(
    scope: Scope, path: str, payload: dict[str, Any] | None = None
) -> dict[str, Any]:
    base = httpx.URL(os.environ.get("PLUGIN_CONTROL_API_URL", "").strip())
    if (
        base.scheme not in {"http", "https"}
        or not base.host
        or base.userinfo
        or base.raw_path != b"/"
        or base.fragment
        or not path.startswith("/api/v1/")
    ):
        raise RuntimeError("Invalid plugin control API address")
    response = httpx.post(
        base.copy_with(path=path),
        headers={"Authorization": f"Bearer {_token(scope)}"},
        json=payload,
        timeout=httpx.Timeout(5, read=225 if scope == "schedule" else 30),
        trust_env=False,
        follow_redirects=False,
    )
    response.raise_for_status()
    result = response.json()
    if not isinstance(result, dict):
        raise ValueError("Expected a plugin control API object")
    return result
