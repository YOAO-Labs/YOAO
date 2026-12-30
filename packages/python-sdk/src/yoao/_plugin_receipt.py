"""Private, crash-safe local ownership receipt for an administrator installation.

The core Registry remains authoritative. This file holds only the local ownership
and recovery information needed to reconnect to that Registry entry, modeled as
a versioned discriminated union (schema_version = 2) with smooth v1 compatibility.
"""

from __future__ import annotations

import json
import os
import stat
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Annotated, Any, Iterator, Literal, TypeAlias

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter

from yoao.errors import SDKError
from yoao.contracts.inference.os_primitives import (
    atomic_create_private,
    atomic_write_text,
    check_owner_matches_current_user,
    check_private_mode,
    check_private_path,
    ensure_private_dir,
    exclusive_file_lock,
    lock_fd,
    read_private_bytes,
)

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
    host_boot_id: str | None = None


class ActiveReceiptState(_BaseReceiptState):
    phase: Literal["active"] = "active"
    launch: dict[str, Any]
    started_at: str | None = None
    host_boot_id: str | None = None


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


def _check_private(path: Path, *, directory: bool) -> None:
    try:
        check_private_path(path, expect_dir=directory)
    except PermissionError as exc:
        raise SDKError(
            f"Installation state must be private and owned by this user: {path}"
        ) from exc


def atomic_write_private(path: Path, content: str, *, prefix: str = ".tmp-") -> None:
    _ = prefix
    atomic_write_text(path, content, private=True)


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
            else:
                if os.name == "nt":
                    ensure_private_dir(self.directory)
        _check_private(self.directory, directory=True)
        lock = self.directory / ".lock"
        if os.name == "nt":
            if not lock.exists():
                try:
                    atomic_create_private(lock, b"")
                except FileExistsError:
                    pass
            with exclusive_file_lock(lock):
                _check_private(lock, directory=False)
                yield self
            return
        flags = os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
        fd = os.open(lock, flags, 0o600)
        try:
            st = os.fstat(fd)
            if (
                not stat.S_ISREG(st.st_mode)
                or not check_owner_matches_current_user(st)
                or not check_private_mode(st)
            ):
                raise SDKError(
                    "Installation lock must be private and owned by this user"
                )
            lock_fd(fd, exclusive=True, blocking=True)
            yield self
        finally:
            os.close(fd)

    def load(self) -> dict[str, Any] | None:
        try:
            value = json.loads(read_private_bytes(self.path))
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
