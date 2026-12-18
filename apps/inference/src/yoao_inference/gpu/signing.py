"""Platform-only Ed25519 signer for managed GPU lifecycle admission tokens.

Moved verbatim from the legacy flat module ``gpu_admission_signer.py``; this is a
cycle-safe leaf (no ``ml_client`` / orchestration imports) consumed by the dispatch,
membership and rollout-control orchestration modules.
"""

from __future__ import annotations

import base64
from dataclasses import dataclass, field
import json
from pathlib import Path
import re
from typing import Sequence

from yoao_protocol_v2.lifecycle import (
    AdmissionTokenClaims,
    encode_ed25519_public_key,
    sign_admission_token,
)
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from yoao_inference.gpu.settings import GPUAuthoritySettings as Settings


_KEY_ID_RE = re.compile(r"[A-Za-z0-9._-]{1,64}\Z")
_RAW_ED25519_PRIVATE_KEY_RE = re.compile(r"[A-Za-z0-9_-]{43}\Z")
_MAX_SIGNING_KEY_FILE_BYTES = 64 * 1024
_MAX_SIGNING_KEYS = 64


class GPUAdmissionSignerConfigError(ValueError):
    """The platform signer secret is absent, unreadable, or malformed."""


def _json_without_duplicate_keys(raw: str) -> object:
    def _object_pairs(pairs: list[tuple[str, object]]) -> dict[str, object]:
        value: dict[str, object] = {}
        for key, item in pairs:
            if key in value:
                raise GPUAdmissionSignerConfigError(
                    "GPU lifecycle signing key file contains duplicate key ids"
                )
            value[key] = item
        return value

    try:
        return json.loads(raw, object_pairs_hook=_object_pairs)
    except GPUAdmissionSignerConfigError:
        raise
    except (TypeError, json.JSONDecodeError):
        raise GPUAdmissionSignerConfigError(
            "GPU lifecycle signing key file must contain a JSON object"
        ) from None


def _decode_private_key(kid: str, encoded: object) -> Ed25519PrivateKey:
    if (
        not isinstance(encoded, str)
        or _RAW_ED25519_PRIVATE_KEY_RE.fullmatch(encoded) is None
    ):
        raise GPUAdmissionSignerConfigError(
            f"GPU lifecycle signing key {kid!r} must be an unpadded "
            "base64url Ed25519 private seed"
        )
    padded = encoded + "=" * (-len(encoded) % 4)
    try:
        raw = base64.b64decode(padded, altchars=b"-_", validate=True)
    except (TypeError, ValueError) as exc:
        raise GPUAdmissionSignerConfigError(
            f"GPU lifecycle signing key {kid!r} is invalid"
        ) from exc
    canonical = base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")
    if len(raw) != 32 or canonical != encoded:
        raise GPUAdmissionSignerConfigError(
            f"GPU lifecycle signing key {kid!r} is invalid"
        )
    try:
        return Ed25519PrivateKey.from_private_bytes(raw)
    except ValueError as exc:
        raise GPUAdmissionSignerConfigError(
            f"GPU lifecycle signing key {kid!r} is invalid"
        ) from exc


@dataclass(frozen=True)
class GPUAdmissionTokenSigner:
    """One process-local active signing key loaded explicitly by GPU authority."""

    active_kid: str
    _private_key: Ed25519PrivateKey = field(repr=False)

    @classmethod
    def from_file(cls, path: str, active_kid: str) -> "GPUAdmissionTokenSigner":
        if not path or path != path.strip():
            raise GPUAdmissionSignerConfigError(
                "GPU lifecycle signing key file is not configured"
            )
        if not isinstance(active_kid, str) or _KEY_ID_RE.fullmatch(active_kid) is None:
            raise GPUAdmissionSignerConfigError(
                "GPU lifecycle active signing kid is missing or invalid"
            )

        try:
            with Path(path).open("rb") as stream:
                raw_bytes = stream.read(_MAX_SIGNING_KEY_FILE_BYTES + 1)
        except OSError as exc:
            raise GPUAdmissionSignerConfigError(
                "GPU lifecycle signing key file is unavailable"
            ) from exc
        if not raw_bytes:
            raise GPUAdmissionSignerConfigError(
                "GPU lifecycle signing key file is empty"
            )
        if len(raw_bytes) > _MAX_SIGNING_KEY_FILE_BYTES:
            raise GPUAdmissionSignerConfigError(
                "GPU lifecycle signing key file is too large"
            )
        try:
            raw_json = raw_bytes.decode("utf-8")
        except UnicodeDecodeError:
            raise GPUAdmissionSignerConfigError(
                "GPU lifecycle signing key file must be UTF-8 JSON"
            ) from None

        payload = _json_without_duplicate_keys(raw_json)
        if not isinstance(payload, dict) or not payload:
            raise GPUAdmissionSignerConfigError(
                "GPU lifecycle signing key file must contain a non-empty JSON object"
            )
        if len(payload) > _MAX_SIGNING_KEYS:
            raise GPUAdmissionSignerConfigError(
                "GPU lifecycle signing key file contains too many keys"
            )

        keyring: dict[str, Ed25519PrivateKey] = {}
        for kid, encoded in payload.items():
            if not isinstance(kid, str) or _KEY_ID_RE.fullmatch(kid) is None:
                raise GPUAdmissionSignerConfigError(
                    "GPU lifecycle signing key ids must match [A-Za-z0-9._-]{1,64}"
                )
            keyring[kid] = _decode_private_key(kid, encoded)

        private_key = keyring.get(active_kid)
        if private_key is None:
            raise GPUAdmissionSignerConfigError(
                "GPU lifecycle active signing kid is not present in the key file"
            )
        return cls(active_kid=active_kid, _private_key=private_key)

    @classmethod
    def from_settings(cls, config: Settings) -> "GPUAdmissionTokenSigner":
        """Load lazily; constructing Settings never reads or decodes the secret."""

        return cls.from_file(
            config.gpu_lifecycle_signing_keys_file,
            config.gpu_lifecycle_active_signing_kid,
        )

    @property
    def public_key_b64(self) -> str:
        return encode_ed25519_public_key(self._private_key.public_key())

    def sign(self, claims: AdmissionTokenClaims) -> str:
        return sign_admission_token(
            claims,
            private_key=self._private_key,
            kid=self.active_kid,
        )


def _load_private_keyring(path: str) -> dict[str, Ed25519PrivateKey]:
    if not path or path != path.strip():
        raise GPUAdmissionSignerConfigError(
            "GPU lifecycle signing key file is not configured"
        )
    try:
        with Path(path).open("rb") as stream:
            raw_bytes = stream.read(_MAX_SIGNING_KEY_FILE_BYTES + 1)
    except OSError as exc:
        raise GPUAdmissionSignerConfigError(
            "GPU lifecycle signing key file is unavailable"
        ) from exc
    if not raw_bytes:
        raise GPUAdmissionSignerConfigError("GPU lifecycle signing key file is empty")
    if len(raw_bytes) > _MAX_SIGNING_KEY_FILE_BYTES:
        raise GPUAdmissionSignerConfigError(
            "GPU lifecycle signing key file is too large"
        )
    try:
        raw_json = raw_bytes.decode("utf-8")
    except UnicodeDecodeError:
        raise GPUAdmissionSignerConfigError(
            "GPU lifecycle signing key file must be UTF-8 JSON"
        ) from None
    payload = _json_without_duplicate_keys(raw_json)
    if not isinstance(payload, dict) or not payload:
        raise GPUAdmissionSignerConfigError(
            "GPU lifecycle signing key file must contain a non-empty JSON object"
        )
    if len(payload) > _MAX_SIGNING_KEYS:
        raise GPUAdmissionSignerConfigError(
            "GPU lifecycle signing key file contains too many keys"
        )
    keyring: dict[str, Ed25519PrivateKey] = {}
    for kid, encoded in payload.items():
        if not isinstance(kid, str) or _KEY_ID_RE.fullmatch(kid) is None:
            raise GPUAdmissionSignerConfigError(
                "GPU lifecycle signing key ids must match [A-Za-z0-9._-]{1,64}"
            )
        keyring[kid] = _decode_private_key(kid, encoded)
    return keyring


def export_verify_keyring_json(
    path: str,
    *,
    include_kids: Sequence[str] | None = None,
) -> str:
    """Derive a verification-only public keyring JSON from the private signer file."""

    private_keys = _load_private_keyring(path)
    if include_kids is None:
        selected = sorted(private_keys.keys())
    else:
        selected = []
        for kid in include_kids:
            if kid not in private_keys:
                raise GPUAdmissionSignerConfigError(
                    f"requested verify kid {kid!r} is missing from signer file"
                )
            if kid not in selected:
                selected.append(kid)
        if not selected:
            raise GPUAdmissionSignerConfigError(
                "verify keyring must contain at least one key id"
            )
    public_map = {
        kid: encode_ed25519_public_key(private_keys[kid].public_key())
        for kid in selected
    }
    return json.dumps(public_map, sort_keys=True, separators=(",", ":"))


def generate_ed25519_private_seed_b64() -> str:
    """Generate a new canonical unpadded base64url Ed25519 private seed."""

    private_key = Ed25519PrivateKey.generate()
    raw = private_key.private_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PrivateFormat.Raw,
        encryption_algorithm=serialization.NoEncryption(),
    )
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def write_private_keyring_file(
    path: str | Path,
    seeds: dict[str, str],
) -> None:
    """Persist validated private signing seeds with strict 0600 permissions."""

    if not seeds or len(seeds) > _MAX_SIGNING_KEYS:
        raise GPUAdmissionSignerConfigError("signing keyring must contain 1..64 keys")
    for kid, encoded in seeds.items():
        if not isinstance(kid, str) or _KEY_ID_RE.fullmatch(kid) is None:
            raise GPUAdmissionSignerConfigError(
                "GPU lifecycle signing key ids must match [A-Za-z0-9._-]{1,64}"
            )
        _decode_private_key(kid, encoded)
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    rendered = json.dumps(seeds, sort_keys=True, separators=(",", ":")) + "\n"
    target.write_text(rendered, encoding="utf-8")
    target.chmod(0o600)


__all__ = [
    "GPUAdmissionSignerConfigError",
    "GPUAdmissionTokenSigner",
    "export_verify_keyring_json",
    "generate_ed25519_private_seed_b64",
    "write_private_keyring_file",
]
