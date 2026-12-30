"""Private deployment and maintenance queues shared by the API and host runners."""

from __future__ import annotations

from collections.abc import Generator, Mapping
from contextlib import contextmanager
import json
import os
from pathlib import Path
import stat
import tempfile
from typing import Any

from yoao.contracts.inference import os_primitives


class PrivateJobStore:
    _max_document_bytes = 1 << 20
    _lock_name = "queue.lock"

    def __init__(self, directory: str | Path) -> None:
        self.directory = Path(directory).absolute()

    def _ensure_private_dir(self, target: Path) -> None:
        if os.name == "nt":
            os_primitives.ensure_private_state_dir(target)
            return
        if target.resolve() != target:
            raise ValueError("Private queue must not use symlinks")
        target.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd = os.open(target, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            if not os_primitives.check_owner_matches_current_user(
                os.fstat(fd), allow_root=True
            ):
                raise PermissionError("Private queue owner mismatch")
            os.fchmod(fd, 0o700)
        finally:
            os.close(fd)

    def prepare(self) -> None:
        self._ensure_private_dir(self.directory)

    @contextmanager
    def lock(self, name: str | None = None, blocking: bool = True) -> Generator[None]:
        self.prepare()
        target = self.directory / (self._lock_name if name is None else name)
        if os.name == "nt":
            with os_primitives.exclusive_file_lock(target, blocking=blocking):
                yield
            return
        fd = os.open(
            target, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600
        )
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise PermissionError("Queue lock must be a regular file")
            if os_primitives.is_unix_root():
                info = self.directory.stat()
                os.fchown(fd, info.st_uid, info.st_gid)
            os_primitives.lock_fd(fd, exclusive=True, blocking=blocking)
            yield
        finally:
            os.close(fd)

    def _read_path(self, target: Path) -> dict[str, Any]:
        raw = os_primitives.read_private_bytes(
            target,
            self._max_document_bytes + 1,
            owner_uid=self.directory.stat().st_uid if os.name == "posix" else None,
        )
        if len(raw) > self._max_document_bytes:
            raise ValueError("Queue document exceeds limit")
        data = json.loads(raw)
        if not isinstance(data, dict):
            raise ValueError("Queue document must be a JSON object")
        return data

    def _write_path(self, target: Path, value: Mapping[str, Any]) -> None:
        self.prepare()
        if not os_primitives.is_unix_root():
            os_primitives.atomic_write_text(
                target, json.dumps(value, ensure_ascii=False)
            )
            return
        fd, path = tempfile.mkstemp(prefix=".write-", dir=target.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                info = self.directory.stat()
                os.fchown(stream.fileno(), info.st_uid, info.st_gid)
                json.dump(value, stream, ensure_ascii=False)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(path, target)
            directory_fd = os.open(target.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        finally:
            Path(path).unlink(missing_ok=True)

    def read(self, name: str) -> dict[str, Any]:
        return self._read_path(self.directory / name)

    def write(self, name: str, value: Mapping[str, Any]) -> None:
        self._write_path(self.directory / name, value)
