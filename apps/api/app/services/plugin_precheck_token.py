from __future__ import annotations

import base64
from dataclasses import dataclass
import hashlib
import hmac
import json
import time
from typing import Any, Literal, Mapping
from uuid import UUID

from app.config import settings

PRECHECK_TOKEN_DOMAIN = b"yoao-plugin-precheck-observation/v1"
DEFAULT_PRECHECK_TTL_SECONDS = 300

_DISPLAY_ONLY_FIELDS = frozenset(
    {"display_name", "description", "homepage", "publisher", "license"}
)
_REVALIDATION_FIELDS = frozenset(
    {
        "models",
        "pools",
        "resource",
        "capabilities",
        "managed_model_compatibility",
        "asset_manifest_sha256",
        "allowed_asset_sources",
        "default_params",
        "class_order",
        "labels",
    }
)


class PrecheckTokenError(ValueError):
    def __init__(self, message: str, *, diff: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.diff = diff or {}


@dataclass(frozen=True)
class PrecheckObservationClaims:
    actor_id: str
    project_id: str | None
    normalized_url: str
    auth_token_sha256: str
    policy_revision: str
    plugin_id: str
    plugin_version: str
    boot_id: str
    capability_digest: str
    issued_at: int
    expires_at: int


def _signing_key(secret_key: str | None = None) -> bytes:
    raw = (secret_key if secret_key is not None else settings.secret_key).encode(
        "utf-8"
    )
    return hmac.new(raw, PRECHECK_TOKEN_DOMAIN, hashlib.sha256).digest()


def compute_capability_digest(
    *,
    device: str,
    models: list[dict[str, Any]],
    pools: dict[str, Any],
    managed_model_compatibility: list[dict[str, Any]],
    managed_evaluation_supported: bool,
    asset_manifest_sha256: str | None,
) -> str:
    canonical = json.dumps(
        {
            "device": device,
            "models": models,
            "pools": pools,
            "managed_model_compatibility": managed_model_compatibility,
            "managed_evaluation_supported": bool(managed_evaluation_supported),
            "asset_manifest_sha256": asset_manifest_sha256,
        },
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
    ).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def issue_precheck_observation_token(
    *,
    actor_id: UUID | str,
    project_id: UUID | str | None,
    normalized_url: str,
    auth_token_sha256: str,
    policy_revision: str,
    plugin_id: str,
    plugin_version: str,
    boot_id: str,
    capability_digest: str,
    ttl_seconds: int = DEFAULT_PRECHECK_TTL_SECONDS,
    now: int | None = None,
    secret_key: str | None = None,
) -> tuple[str, int]:
    issued_at = int(time.time()) if now is None else int(now)
    expires_at = issued_at + max(30, min(int(ttl_seconds), 900))
    payload = {
        "actor_id": str(actor_id),
        "project_id": str(project_id) if project_id is not None else None,
        "normalized_url": normalized_url.rstrip("/"),
        "auth_token_sha256": auth_token_sha256,
        "policy_revision": policy_revision,
        "plugin_id": plugin_id,
        "plugin_version": plugin_version,
        "boot_id": boot_id,
        "capability_digest": capability_digest,
        "issued_at": issued_at,
        "expires_at": expires_at,
    }
    encoded_body = (
        base64.urlsafe_b64encode(
            json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
        )
        .rstrip(b"=")
        .decode("ascii")
    )
    signature = (
        base64.urlsafe_b64encode(
            hmac.new(
                _signing_key(secret_key),
                encoded_body.encode("ascii"),
                hashlib.sha256,
            ).digest()
        )
        .rstrip(b"=")
        .decode("ascii")
    )
    return f"obs1.{encoded_body}.{signature}", expires_at


def decode_precheck_observation_token(
    token: str,
    *,
    now: int | None = None,
    secret_key: str | None = None,
) -> PrecheckObservationClaims:
    if not isinstance(token, str) or not token.startswith("obs1."):
        raise PrecheckTokenError("invalid precheck observation token format")
    parts = token.split(".")
    if len(parts) != 3:
        raise PrecheckTokenError("malformed precheck observation token")
    _, encoded_body, provided_sig = parts
    expected_sig = (
        base64.urlsafe_b64encode(
            hmac.new(
                _signing_key(secret_key),
                encoded_body.encode("ascii"),
                hashlib.sha256,
            ).digest()
        )
        .rstrip(b"=")
        .decode("ascii")
    )
    if not hmac.compare_digest(provided_sig, expected_sig):
        raise PrecheckTokenError("precheck observation token signature mismatch")
    padded = encoded_body + "=" * (-len(encoded_body) % 4)
    try:
        data = json.loads(
            base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8")
        )
    except Exception as exc:
        raise PrecheckTokenError(
            "corrupted precheck observation token payload"
        ) from exc
    current = int(time.time()) if now is None else int(now)
    expires_at = int(data.get("expires_at", 0))
    if current > expires_at:
        raise PrecheckTokenError(
            "precheck observation token expired; run precheck again",
            diff={"expired": True},
        )
    return PrecheckObservationClaims(
        actor_id=str(data["actor_id"]),
        project_id=data.get("project_id"),
        normalized_url=str(data["normalized_url"]),
        auth_token_sha256=str(data["auth_token_sha256"]),
        policy_revision=str(data["policy_revision"]),
        plugin_id=str(data["plugin_id"]),
        plugin_version=str(data["plugin_version"]),
        boot_id=str(data["boot_id"]),
        capability_digest=str(data["capability_digest"]),
        issued_at=int(data["issued_at"]),
        expires_at=expires_at,
    )


def verify_precheck_observation_token(
    token: str,
    *,
    actor_id: UUID | str,
    project_id: UUID | str | None,
    normalized_url: str,
    auth_token_sha256: str,
    policy_revision: str,
    plugin_id: str,
    plugin_version: str,
    boot_id: str,
    capability_digest: str,
    now: int | None = None,
    secret_key: str | None = None,
) -> PrecheckObservationClaims:
    claims = decode_precheck_observation_token(token, now=now, secret_key=secret_key)
    expected_project = str(project_id) if project_id is not None else None
    checks = {
        "actor_id": (claims.actor_id, str(actor_id)),
        "project_id": (claims.project_id, expected_project),
        "normalized_url": (claims.normalized_url, normalized_url.rstrip("/")),
        "auth_token_sha256": (claims.auth_token_sha256, auth_token_sha256),
        "policy_revision": (claims.policy_revision, policy_revision),
        "plugin_id": (claims.plugin_id, plugin_id),
        "plugin_version": (claims.plugin_version, plugin_version),
        "boot_id": (claims.boot_id, boot_id),
        "capability_digest": (claims.capability_digest, capability_digest),
    }
    diff: dict[str, dict[str, Any]] = {}
    for field_name, (recorded, current) in checks.items():
        if recorded != current:
            diff[field_name] = {
                "prechecked": recorded
                if field_name != "auth_token_sha256"
                else "redacted",
                "current": current if field_name != "auth_token_sha256" else "redacted",
            }
    if diff:
        raise PrecheckTokenError(
            "endpoint state or authorization changed after precheck; review diff and re-confirm",
            diff=diff,
        )
    return claims


ChangeClassification = Literal[
    "unchanged",
    "display_only",
    "revalidation_required",
    "new_installation_required",
]


def classify_plugin_capability_change(
    previous_manifest: Mapping[str, Any],
    candidate_manifest: Mapping[str, Any],
) -> tuple[ChangeClassification, list[str]]:
    changed_fields: list[str] = []
    if previous_manifest.get("artifact") != candidate_manifest.get("artifact") or (
        previous_manifest.get("plugin_id") != candidate_manifest.get("plugin_id")
    ):
        if previous_manifest.get("artifact") != candidate_manifest.get("artifact"):
            changed_fields.append("artifact")
        if previous_manifest.get("plugin_id") != candidate_manifest.get("plugin_id"):
            changed_fields.append("plugin_id")
        return "new_installation_required", changed_fields

    all_keys = set(previous_manifest.keys()) | set(candidate_manifest.keys())
    reval_changed: list[str] = []
    display_changed: list[str] = []
    for key in sorted(all_keys):
        if previous_manifest.get(key) == candidate_manifest.get(key):
            continue
        if key in _DISPLAY_ONLY_FIELDS:
            display_changed.append(key)
        elif key in _REVALIDATION_FIELDS or key == "version":
            reval_changed.append(key)
        else:
            reval_changed.append(key)

    if reval_changed:
        return "revalidation_required", reval_changed
    if display_changed:
        return "display_only", display_changed
    return "unchanged", []
