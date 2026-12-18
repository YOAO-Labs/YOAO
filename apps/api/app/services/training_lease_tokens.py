from __future__ import annotations

import hashlib
import hmac
from typing import Literal

LeaseDomain = Literal["training", "preview"]


class LeaseTokenError(PermissionError):
    pass


def parse_versioned_lease_keys(raw: str) -> list[tuple[str, str]]:
    if not raw or not raw.strip():
        return []
    result: list[tuple[str, str]] = []
    seen: set[str] = set()
    for idx, part in enumerate(item.strip() for item in raw.split(",") if item.strip()):
        if ":" in part:
            version, secret = part.split(":", 1)
            version = version.strip()
            secret = secret.strip()
        else:
            version, secret = f"v{idx + 1}", part
        if not version or len(secret) < 16 or version in seen:
            raise ValueError("Invalid versioned lease signing key entry")
        seen.add(version)
        result.append((version, secret))
    return result


def _message(
    *,
    domain: LeaseDomain,
    resource_id: str,
    subject_id: str,
    claim_id: str,
    fence_token: int | str,
) -> bytes:
    return f"{domain}:{resource_id}:{subject_id}:{claim_id}:{fence_token}".encode(
        "utf-8"
    )


def issue_versioned_lease_token(
    *,
    domain: LeaseDomain,
    resource_id: str,
    subject_id: str,
    claim_id: str,
    fence_token: int | str,
    keyring_raw: str,
) -> str:
    keys = parse_versioned_lease_keys(keyring_raw)
    if not keys:
        raise LeaseTokenError(f"Lease signing key for {domain} is not configured")
    version, secret = keys[0]
    sig = hmac.new(
        secret.encode("utf-8"),
        _message(
            domain=domain,
            resource_id=resource_id,
            subject_id=subject_id,
            claim_id=claim_id,
            fence_token=fence_token,
        ),
        hashlib.sha256,
    ).hexdigest()
    return f"{version}.{sig}"


def candidate_versioned_lease_tokens(
    *,
    domain: LeaseDomain,
    resource_id: str,
    subject_id: str,
    claim_id: str,
    fence_token: int | str,
    keyring_raw: str,
) -> list[str]:
    keys = parse_versioned_lease_keys(keyring_raw)
    if not keys:
        return []
    msg = _message(
        domain=domain,
        resource_id=resource_id,
        subject_id=subject_id,
        claim_id=claim_id,
        fence_token=fence_token,
    )
    return [
        f"{version}.{hmac.new(secret.encode('utf-8'), msg, hashlib.sha256).hexdigest()}"
        for version, secret in keys
    ]


def verify_versioned_lease_token(
    token: str,
    *,
    domain: LeaseDomain,
    resource_id: str,
    subject_id: str,
    claim_id: str,
    fence_token: int | str,
    keyring_raw: str,
    allow_previous_versions: bool = True,
) -> str:
    keys = parse_versioned_lease_keys(keyring_raw)
    if not keys:
        raise LeaseTokenError(f"Lease signing key for {domain} is not configured")
    if not isinstance(token, str) or "." not in token:
        raise LeaseTokenError("Malformed lease token")
    version, provided_sig = token.split(".", 1)
    key_map = dict(keys)
    secret = key_map.get(version)
    if secret is None:
        raise LeaseTokenError("Unknown or retired lease signing key version")
    active_version = keys[0][0]
    if version != active_version and not allow_previous_versions:
        raise LeaseTokenError(
            "Previous lease key version is not permitted for this operation"
        )
    expected_sig = hmac.new(
        secret.encode("utf-8"),
        _message(
            domain=domain,
            resource_id=resource_id,
            subject_id=subject_id,
            claim_id=claim_id,
            fence_token=fence_token,
        ),
        hashlib.sha256,
    ).hexdigest()
    if not hmac.compare_digest(provided_sig, expected_sig):
        raise LeaseTokenError("Lease token verification failed")
    return version
