"""Private, crash-safe local ownership receipt for an administrator installation.

The core Registry remains authoritative. This file holds only the local ownership
and recovery information needed to reconnect to that Registry entry, modeled as
a versioned discriminated union (schema_version = 2) with smooth v1 compatibility.
"""

from __future__ import annotations

import fcntl
import json
import os
import stat
import tempfile
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Annotated, Any, Iterator, Literal, TypeAlias

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter

from yoao.errors import SDKError

RECEIPT_SCHEMA_VERSION = 2


class _BaseReceiptState(BaseModel):
    model_config = ConfigDict(extra="allow")
    schema_version: Literal[2] = RECEIPT_SCHEMA_VERSION
    operation_id: str = Field(min_length=1)


class PreparedReceiptState(_BaseReceiptState):
    phase: Literal["prepared"] = "prepared"


class LaunchingReceiptState(_BaseReceiptState):
    phase: Literal["launching"] = "launching"
    launch_attempted: bool = True
    launch: dict[str, Any] | None = None
    started_at: str | None = None


class ActiveReceiptState(_BaseReceiptState):
    phase: Literal["active"] = "active"
    launch: dict[str, Any]
    started_at: str | None = None


class RestartingReceiptState(_BaseReceiptState):
    phase: Literal["restarting"] = "restarting"
    restart_intent: dict[str, Any] | None = None
    restart_candidate: dict[str, Any] | None = None
    quiescence: dict[str, Any] | None = None


class DisablingReceiptState(_BaseReceiptState):
    phase: Literal["disabling"] = "disabling"
    quiescence: dict[str, Any]


class RetiredReceiptState(_BaseReceiptState):
    phase: Literal["retired"] = "retired"


ReceiptState: TypeAlias = Annotated[
    PreparedReceiptState
    | LaunchingReceiptState
    | ActiveReceiptState
    | RestartingReceiptState
    | DisablingReceiptState
    | RetiredReceiptState,
    Field(discriminator="phase"),
]

_RECEIPT_STATE_ADAPTER = TypeAdapter(ReceiptState)


def derive_receipt_phase(value: dict[str, Any]) -> str:
    """Derive the canonical discriminated-union phase for a receipt dict."""
    if value.get("restart_candidate") or value.get("restart_intent"):
        return "restarting"
    if value.get("phase") == "retired":
        return "retired"
    if value.get("quiescence") and not value.get("restart_candidate"):
        return "disabling"
    if value.get("launch") and value.get("phase") == "active":
        return "active"
    if value.get("launch_attempted") or value.get("launch"):
        return "launching"
    return "prepared"


def normalize_receipt(value: dict[str, Any]) -> dict[str, Any]:
    """Upgrade legacy v1 receipts to schema_version=2 with operation_id and explicit phase."""
    normalized = dict(value)
    normalized["schema_version"] = RECEIPT_SCHEMA_VERSION
    op_id = normalized.get("operation_id")
    if not isinstance(op_id, str) or not op_id.strip():
        normalized["operation_id"] = str(uuid.uuid4())
    normalized["phase"] = derive_receipt_phase(normalized)
    _RECEIPT_STATE_ADAPTER.validate_python(normalized)
    return normalized


def parse_receipt_state(value: dict[str, Any]) -> ReceiptState:
    """Validate and return the typed discriminated-union receipt state."""
    return _RECEIPT_STATE_ADAPTER.validate_python(normalize_receipt(value))


def _check_private(path: Path, *, directory: bool) -> None:
    st = path.lstat()
    expected = stat.S_ISDIR(st.st_mode) if directory else stat.S_ISREG(st.st_mode)
    if not expected or st.st_uid != os.geteuid() or st.st_mode & 0o077:
        raise SDKError(
            f"Installation state must be private and owned by this user: {path}"
        )


def atomic_write_private(path: Path, content: str, *, prefix: str = ".tmp-") -> None:
    fd, temporary = tempfile.mkstemp(prefix=prefix, dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        dir_fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


class ReceiptStore:
    """A single local receipt, serialized across concurrent operator commands."""

    def __init__(self, directory: Path):
        self.directory = directory.absolute()
        self.path = self.directory / "receipt.json"

    @contextmanager
    def locked(self, *, create: bool = False) -> Iterator[ReceiptStore]:
        if create:
            try:
                self.directory.mkdir(mode=0o700)
            except FileExistsError:
                pass
        _check_private(self.directory, directory=True)
        flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(self.directory / ".lock", flags, 0o600)
        try:
            st = os.fstat(fd)
            if (
                not stat.S_ISREG(st.st_mode)
                or st.st_uid != os.geteuid()
                or st.st_mode & 0o077
            ):
                raise SDKError(
                    "Installation lock must be private and owned by this user"
                )
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield self
        finally:
            os.close(fd)

    def load(self) -> dict[str, Any] | None:
        try:
            _check_private(self.path, directory=False)
            with self.path.open("r", encoding="utf-8") as stream:
                value = json.load(stream)
        except FileNotFoundError:
            return None
        except (ValueError, OSError) as exc:
            raise SDKError("Unable to read the private installation receipt") from exc
        if not isinstance(value, dict):
            raise SDKError("Invalid installation receipt")
        try:
            return normalize_receipt(value)
        except Exception as exc:
            raise SDKError("Invalid installation receipt") from exc

    def save(self, value: dict[str, Any]) -> None:
        try:
            normalized = normalize_receipt(value)
        except Exception as exc:
            raise SDKError("Invalid installation receipt") from exc
        value.update(
            {
                "schema_version": normalized["schema_version"],
                "operation_id": normalized["operation_id"],
                "phase": normalized["phase"],
            }
        )
        atomic_write_private(
            self.path,
            json.dumps(normalized, sort_keys=True, separators=(",", ":")),
            prefix=".receipt-",
        )
