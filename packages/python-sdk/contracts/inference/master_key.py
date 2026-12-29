"""Authoritative root master key management and HKDF-SHA256 subkey derivation."""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import secrets
import stat
from collections.abc import Mapping
from pathlib import Path
from typing import Literal

from yoao.contracts.inference import os_primitives
from yoao.contracts.inference.paths import (
    YoaoPaths,
    default_data_dir,
)

MASTER_KEY_ENV_VAR = "YOAO_MASTER_KEY"
MASTER_KEY_FILE_ENV_VAR = "YOAO_MASTER_KEY_FILE"
DEFAULT_MASTER_KEY_FILENAME = "master.key"
INFERENCE_KEY_FILE_ENV_VAR = "YOAO_INFERENCE_KEY_FILE"
NOTIFICATION_KEY_FILE_ENV_VAR = "YOAO_NOTIFICATION_KEY_FILE"

MasterKeyPurpose = Literal[
    "inference_credentials",
    "notification_credentials",
    "training_lease_hmac",
    "training_preview_lease_hmac",
    "node_ssh_key_wrap",
    "master_key_fingerprint",
]

CapabilityScope = Literal[
    "schedule",
    "channel",
    "deployer_runner",
]

CAPABILITY_FILES: dict[CapabilityScope, str] = {
    "schedule": "schedule/schedule.cap",
    "channel": "channel/channel.cap",
    "deployer_runner": "deployer/deployer-runner.cap",
}

_PURPOSE_INFO: dict[MasterKeyPurpose, bytes] = {
    "inference_credentials": b"yoao/v1/inference-credentials",
    "notification_credentials": b"yoao/v1/notification-credentials",
    "training_lease_hmac": b"yoao/v1/training-lease-hmac",
    "training_preview_lease_hmac": b"yoao/v1/training-preview-lease-hmac",
    "node_ssh_key_wrap": b"yoao/v1/node-ssh-key-wrap",
    "master_key_fingerprint": b"yoao/v1/master-key-fingerprint",
}

_HKDF_SALT = b"yoao-master-key-hkdf-sha256-v1"
_FINGERPRINT_MESSAGE = b"yoao-master-key-fingerprint-check-v1"
_MIN_MASTER_KEY_BYTES = 32
_MAX_MASTER_KEY_FILE_BYTES = 4096


class MasterKeyError(RuntimeError):
    pass


class MasterKeyConfigError(MasterKeyError):
    pass


class MasterKeyMismatchError(MasterKeyError):
    pass


def hkdf_sha256(
    ikm: bytes,
    *,
    info: bytes,
    length: int = 32,
    salt: bytes = _HKDF_SALT,
) -> bytes:
    if length <= 0 or length > 255 * 32:
        raise ValueError("HKDF output length out of range")
    prk = hmac.new(salt, ikm, hashlib.sha256).digest()
    okm = bytearray()
    previous = b""
    counter = 1
    while len(okm) < length:
        previous = hmac.new(
            prk,
            previous + info + bytes([counter]),
            hashlib.sha256,
        ).digest()
        okm.extend(previous)
        counter += 1
    return bytes(okm[:length])


def generate_master_key() -> str:
    return base64.urlsafe_b64encode(secrets.token_bytes(32)).decode("ascii")


def _decode_master_key_material(raw_text: str, *, source_label: str) -> bytes:
    cleaned = raw_text.strip()
    if not cleaned:
        raise MasterKeyConfigError(f"{source_label} must not be empty")
    if any(ord(ch) < 0x21 or ord(ch) > 0x7E for ch in cleaned):
        raise MasterKeyConfigError(
            f"{source_label} must contain printable ASCII without whitespace"
        )
    try:
        padded = cleaned + ("=" * ((4 - len(cleaned) % 4) % 4))
        decoded = base64.urlsafe_b64decode(padded.encode("ascii"))
    except Exception:
        decoded = cleaned.encode("ascii")
    if len(decoded) < _MIN_MASTER_KEY_BYTES:
        raise MasterKeyConfigError(
            f"{source_label} must provide at least {_MIN_MASTER_KEY_BYTES} bytes of entropy"
        )
    return decoded


def _read_credential_bytes(path: Path) -> bytes:
    if os.name == "nt":
        return os_primitives.read_private_bytes(path, _MAX_MASTER_KEY_FILE_BYTES + 1)
    with path.open("rb") as handle:
        return handle.read(_MAX_MASTER_KEY_FILE_BYTES + 1)


def _read_key_file(path: Path, *, source_label: str) -> bytes:
    try:
        raw = _read_credential_bytes(path)
    except PermissionError as exc:
        raise MasterKeyConfigError(
            f"Expected a private master key file: {path}"
        ) from exc
    except OSError as exc:
        raise MasterKeyConfigError(f"Cannot read {source_label}: {path}") from exc
    if len(raw) > _MAX_MASTER_KEY_FILE_BYTES:
        raise MasterKeyConfigError(f"{source_label} exceeds maximum size")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise MasterKeyConfigError(f"{source_label} is not valid UTF-8") from exc
    return _decode_master_key_material(text, source_label=source_label)


def _read_persisted_master_key(path: Path) -> bytes:
    if os.name != "nt" and (
        path.is_symlink() or not path.is_file() or not verify_key_file_permissions(path)
    ):
        raise MasterKeyConfigError(f"Expected a private master key file: {path}")
    return _read_key_file(path, source_label=str(path))


def _atomic_create_master_key_file(path: Path) -> bytes:
    if os.name == "nt":
        os_primitives.ensure_private_dir(path.parent)
    generated = generate_master_key()
    try:
        os_primitives.atomic_create_private(path, f"{generated}\n".encode("ascii"))
    except FileExistsError:
        return _read_persisted_master_key(path)
    return _decode_master_key_material(generated, source_label=str(path))


def default_master_key_path(
    *,
    data_dir: str | Path | None = None,
    environ: Mapping[str, str] | None = None,
) -> Path:
    root = Path(data_dir) if data_dir is not None else default_data_dir(environ)
    return YoaoPaths(root).master_key_file


def resolve_master_key_bytes(
    *,
    environ: Mapping[str, str] | None = None,
    data_dir: str | Path | None = None,
    auto_create: bool = False,
    existing_fingerprint: str | None = None,
) -> bytes:
    source = os.environ if environ is None else environ
    direct = (source.get(MASTER_KEY_ENV_VAR) or "").strip()
    file_path = (source.get(MASTER_KEY_FILE_ENV_VAR) or "").strip()

    if direct and file_path:
        raise MasterKeyConfigError(
            f"Set only one of {MASTER_KEY_ENV_VAR} and {MASTER_KEY_FILE_ENV_VAR}"
        )

    if direct:
        key_bytes = _decode_master_key_material(direct, source_label=MASTER_KEY_ENV_VAR)
    elif file_path:
        key_bytes = _read_key_file(
            Path(file_path), source_label=MASTER_KEY_FILE_ENV_VAR
        )
    else:
        target = default_master_key_path(data_dir=data_dir, environ=source)
        if target.exists() or target.is_symlink():
            key_bytes = _read_persisted_master_key(target)
        elif existing_fingerprint:
            raise MasterKeyMismatchError(
                "Existing database requires its original YOAO_MASTER_KEY; "
                "restore the backed-up master key and retry."
            )
        elif auto_create:
            key_bytes = _atomic_create_master_key_file(target)
        else:
            raise MasterKeyConfigError(
                f"{MASTER_KEY_ENV_VAR} or {MASTER_KEY_FILE_ENV_VAR} is not configured "
                f"and no persisted master key exists at {target}"
            )

    if existing_fingerprint:
        actual = compute_master_key_fingerprint(key_bytes)
        if not secrets.compare_digest(actual, existing_fingerprint):
            raise MasterKeyMismatchError(
                "Configured YOAO_MASTER_KEY does not match the database master key "
                "fingerprint. Restore the matching master key before starting."
            )
    return key_bytes


def verify_key_file_permissions(path: Path) -> bool:
    if os.name == "nt":
        try:
            os_primitives.check_private_path(path)
        except OSError:
            return False
        return True
    mode = stat.S_IMODE(path.stat().st_mode)
    return (mode & 0o077) == 0


def compute_master_key_fingerprint(master_key: bytes) -> str:
    subkey = hkdf_sha256(
        master_key,
        info=_PURPOSE_INFO["master_key_fingerprint"],
        length=32,
    )
    return hmac.new(subkey, _FINGERPRINT_MESSAGE, hashlib.sha256).hexdigest()


def derive_subkey_bytes(master_key: bytes, purpose: MasterKeyPurpose) -> bytes:
    if purpose not in _PURPOSE_INFO:
        raise ValueError(f"Unknown master key purpose: {purpose!r}")
    return hkdf_sha256(master_key, info=_PURPOSE_INFO[purpose], length=32)


def derive_fernet_key(
    master_key: bytes,
    purpose: Literal[
        "inference_credentials",
        "notification_credentials",
        "node_ssh_key_wrap",
    ],
) -> str:
    raw = derive_subkey_bytes(master_key, purpose)
    return base64.urlsafe_b64encode(raw).decode("ascii")


def derive_hmac_secret(
    master_key: bytes,
    purpose: Literal[
        "training_lease_hmac",
        "training_preview_lease_hmac",
    ],
) -> str:
    raw = derive_subkey_bytes(master_key, purpose)
    return base64.urlsafe_b64encode(raw).decode("ascii")


def derive_capability_token(master_key: bytes, scope: CapabilityScope) -> str:
    if scope not in {"schedule", "channel", "deployer_runner"}:
        raise ValueError(f"Unknown capability scope: {scope!r}")
    raw = hkdf_sha256(
        master_key,
        info=f"yoao/v1/internal-capability/{scope}".encode("ascii"),
        length=32,
    )
    return (
        f"yoao_cap_{scope}_{base64.urlsafe_b64encode(raw).decode('ascii').rstrip('=')}"
    )


def materialize_role_credentials(
    master_key: bytes, data_dir: Path, *, inference_uid: int | None = None
) -> None:
    directory = YoaoPaths(data_dir).capabilities_dir
    for scope, filename in CAPABILITY_FILES.items():
        target = directory / filename
        owner = None
        if scope == "deployer_runner" and target.parent.is_dir() and os.name == "posix":
            owner = target.parent.stat().st_uid
        write_derived_credential_file(
            target, derive_capability_token(master_key, scope), owner_uid=owner
        )
    write_derived_credential_file(
        directory / "notification/notification.key",
        derive_fernet_key(master_key, "notification_credentials"),
    )
    write_derived_credential_file(
        directory / "inference/inference.key",
        derive_fernet_key(master_key, "inference_credentials"),
        owner_uid=inference_uid,
    )


def write_derived_credential_file(
    path: Path, value: str, *, owner_uid: int | None = None
) -> Path:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.parent.is_symlink() or path.parent.parent.is_symlink():
        raise MasterKeyConfigError(f"Refusing symbolic link in credential path: {path}")
    if os.name == "nt":
        os_primitives.ensure_private_dir(path.parent)
        os_primitives.atomic_write_bytes(path, f"{value.strip()}\n".encode("ascii"))
        return path
    tmp_path = path.with_name(f".{path.name}.{secrets.token_hex(6)}.tmp")
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    fd = os.open(tmp_path, flags, 0o600)
    try:
        if hasattr(os, "fchmod"):
            os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            geteuid = getattr(os, "geteuid", None)
            if (
                owner_uid is not None
                and geteuid is not None
                and owner_uid != geteuid()
                and hasattr(os, "fchown")
            ):
                os.fchown(stream.fileno(), owner_uid, -1)
            stream.write(f"{value.strip()}\n".encode("ascii"))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp_path, path)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    return path


def read_derived_credential_file(
    env_var: str, *, environ: Mapping[str, str] | None = None
) -> str:
    source = os.environ if environ is None else environ
    resolved = (source.get(env_var) or "").strip()
    if not resolved:
        raise MasterKeyConfigError(f"{env_var} is not configured")
    target = Path(resolved)
    try:
        raw = _read_credential_bytes(target)
    except OSError as exc:
        raise MasterKeyConfigError(f"Cannot read {env_var}: {target}") from exc
    if len(raw) > _MAX_MASTER_KEY_FILE_BYTES:
        raise MasterKeyConfigError(f"{env_var} exceeds maximum size")
    try:
        value = raw.decode("ascii").strip()
    except UnicodeDecodeError as exc:
        raise MasterKeyConfigError(f"Invalid credential in {env_var}") from exc
    if not value:
        raise MasterKeyConfigError(f"{env_var} must not be empty")
    return value
