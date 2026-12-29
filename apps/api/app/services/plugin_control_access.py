"""Scoped internal API capabilities derived from YOAO_MASTER_KEY via HKDF-SHA256."""

from __future__ import annotations

import os
import secrets
from pathlib import Path
from typing import Any, Literal

import httpx
from fastapi import Header, HTTPException
from yoao.contracts.inference.master_key import (
    CAPABILITY_FILES,
    CapabilityScope,
    MasterKeyError,
    materialize_role_credentials,
    read_derived_credential_file,
)

from yoao.contracts.inference.paths import YoaoPaths

from app.config import settings
from app.core.master_key import internal_capability_token, resolve_app_master_key

_CALLER_FILES = {
    "schedule": "YOAO_SCHEDULE_CAP_FILE",
    "channel": "YOAO_CHANNEL_CAP_FILE",
}


def derived_capability_file(scope: CapabilityScope) -> Path:
    return (
        YoaoPaths(Path(settings.yoao_data_dir)).capabilities_dir
        / CAPABILITY_FILES[scope]
    )


def initialize_control_capabilities(*, fingerprint: str | None = None) -> None:
    materialize_role_credentials(
        resolve_app_master_key(existing_fingerprint=fingerprint),
        Path(settings.yoao_data_dir),
        inference_uid=settings.yoao_inference_key_uid,
    )


def _expected_token(scope: CapabilityScope) -> str:
    try:
        return internal_capability_token(scope)
    except MasterKeyError as exc:
        raise RuntimeError(f"Plugin {scope} capability unavailable") from exc


def _caller_token(scope: Literal["schedule", "channel"]) -> str:
    try:
        token = read_derived_credential_file(_CALLER_FILES[scope])
    except MasterKeyError as exc:
        raise RuntimeError(f"Plugin {scope} capability unavailable") from exc
    if not token.startswith(f"yoao_cap_{scope}_"):
        raise RuntimeError(f"Invalid plugin {scope} capability")
    return token


def _require(scope: CapabilityScope, authorization: str | None) -> None:
    try:
        expected = f"Bearer {_expected_token(scope)}"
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


def require_deployer_runner_capability(
    authorization: str | None = Header(None),
) -> None:
    _require("deployer_runner", authorization)


def control_request(
    scope: Literal["schedule", "channel"],
    path: str,
    payload: dict[str, Any] | None = None,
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
        headers={"Authorization": f"Bearer {_caller_token(scope)}"},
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
