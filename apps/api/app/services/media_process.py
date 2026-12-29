"""Unified verified media input and fully settled decoder subprocesses.

Prefers borrowing a seekable read-only file descriptor when the OS supports
``/proc/self/fd`` (Linux). When a C library or external tool (pyvips, ffmpeg,
ffprobe) requires a filesystem path on platforms without ``/proc/self/fd``
(macOS, Windows), streams the verified stage into a bounded, quota-checked,
private (0700/0600), reclaimable single-item staging file — never passing the
user's original directory path to any decoder.
"""

from __future__ import annotations

import asyncio
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import threading
import time
import uuid

from billiard.exceptions import SoftTimeLimitExceeded
from yoao.contracts.inference import os_primitives


_FORMATS = "mov,matroska,webm,avi,asf,flv"
_MOV_ATOMS = {b"ftyp", b"moov", b"mdat", b"free", b"wide", b"skip", b"uuid", b"pnot"}
_ASF_HEADER = bytes.fromhex("3026b2758e66cf11a6d900aa0062ce6c")
_POLICY_OPTIONS = {
    "-protocol_whitelist",
    "-protocol_blacklist",
    "-format_whitelist",
    "-enable_drefs",
    "-use_absolute_path",
}
_STAGE_CHUNK_BYTES = 256 * 1024
_STAGE_PREFIX = "yoao-media-stage-"
MEDIA_STAGE_QUOTA_BYTES = 2 * 1024 * 1024 * 1024
_WINDOWS_DLL_DIR_HANDLES: list[object] = []
_WINDOWS_DLL_DIRS_REGISTERED: set[str] = set()
_WINDOWS_DLL_LOCK = threading.Lock()


def prepare_windows_libvips_dll_path() -> None:
    """Register YOAO_LIBVIPS_DIR for ctypes/cffi pyvips DLL loading on Windows."""
    if sys.platform != "win32":
        return
    raw_dir = os.environ.get("YOAO_LIBVIPS_DIR", "").strip()
    if not raw_dir:
        return
    resolved = os.path.abspath(raw_dir)
    if not os.path.isdir(resolved):
        return
    norm = os.path.normcase(resolved)
    with _WINDOWS_DLL_LOCK:
        if norm not in _WINDOWS_DLL_DIRS_REGISTERED:
            add_dll_directory = getattr(os, "add_dll_directory", None)
            if callable(add_dll_directory):
                _WINDOWS_DLL_DIR_HANDLES.append(add_dll_directory(resolved))
            _WINDOWS_DLL_DIRS_REGISTERED.add(norm)
        existing = [p for p in os.environ.get("PATH", "").split(os.pathsep) if p]
        if not any(os.path.normcase(p) == norm for p in existing):
            os.environ["PATH"] = os.pathsep.join([resolved, *existing])


class _MediaInputQuota:
    """Process-wide bounded disk accounting for single-item verified decoder stages."""

    def __init__(self, limit_bytes: int):
        self._limit = limit_bytes
        self._used = 0
        self._lock = threading.Lock()

    @property
    def limit_bytes(self) -> int:
        return self._limit

    @property
    def used_bytes(self) -> int:
        with self._lock:
            return self._used

    def reserve(self, amount: int) -> None:
        if amount <= 0:
            return
        with self._lock:
            if self._used + amount > self._limit:
                _invalid("media_input_stage_quota_exceeded")
            self._used += amount

    def release(self, amount: int) -> None:
        if amount <= 0:
            return
        with self._lock:
            self._used = max(0, self._used - amount)


_media_stage_quota = _MediaInputQuota(MEDIA_STAGE_QUOTA_BYTES)


def _invalid(code="video_decoder_input_invalid"):
    raise ValueError(code)


def _canonical_tool_name(executable: str) -> str:
    basename = executable.replace("\\", "/").rsplit("/", 1)[-1]
    lower = basename.lower()
    if lower.endswith(".exe"):
        lower = lower[:-4]
    return lower


def resolve_media_tool(name: str) -> str:
    """Resolve ``ffmpeg`` / ``ffprobe`` (including ``.exe`` on Windows) via os_primitives."""
    canonical = _canonical_tool_name(name)
    if canonical not in {"ffmpeg", "ffprobe"}:
        _invalid()
    if "/" in name or "\\" in name:
        return name
    found = os_primitives.find_tool(canonical)
    if found is not None:
        return str(found)
    return name


def read_at(source, size: int, offset: int) -> bytes:
    """Read ``size`` bytes at ``offset`` without disturbing seek position.

    Uses ``os.pread`` on Unix fds and falls back to seek/read/restore on Windows
    or Python file objects.
    """
    if size <= 0 or offset < 0:
        return b""
    if isinstance(source, int):
        pread = getattr(os, "pread", None)
        if pread is not None:
            return pread(source, size, offset)
        cur = os.lseek(source, 0, os.SEEK_CUR)
        try:
            os.lseek(source, offset, os.SEEK_SET)
            return os.read(source, size)
        finally:
            os.lseek(source, cur, os.SEEK_SET)
    if hasattr(source, "read") and hasattr(source, "seek") and hasattr(source, "tell"):
        pos = source.tell()
        try:
            source.seek(offset)
            data = source.read(size)
            return data if isinstance(data, bytes) else bytes(data)
        finally:
            source.seek(pos)
    if isinstance(source, (str, Path)):
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
        flags |= getattr(os, "O_BINARY", 0)
        fd = os.open(source, flags)
        try:
            return read_at(fd, size, offset)
        finally:
            os.close(fd)
    _invalid()
    return b""


def _source_fd(pass_fds):
    if (
        not isinstance(pass_fds, tuple)
        or len(pass_fds) != 1
        or type(pass_fds[0]) is not int
        or pass_fds[0] < 3
    ):
        _invalid()
    fd = pass_fds[0]
    try:
        source = os.fstat(fd)
    except (OSError, ValueError):
        _invalid()
    if not stat.S_ISREG(source.st_mode) or source.st_size <= 0:
        _invalid()
    return fd, source


def _proc_fd_usable(fd: int) -> bool:
    """Return True only when Linux ``/proc/self/fd/<fd>`` points to the exact same regular file."""
    if sys.platform != "linux":
        return False
    candidate = f"/proc/self/fd/{fd}"
    try:
        fd_stat = os.fstat(fd)
        path_stat = os.stat(candidate)
    except OSError:
        return False
    return stat.S_ISREG(fd_stat.st_mode) and (fd_stat.st_dev, fd_stat.st_ino) == (
        path_stat.st_dev,
        path_stat.st_ino,
    )


def _default_stage_root() -> Path:
    uid = os_primitives.current_uid()
    suffix = str(uid) if uid is not None else f"pid-{os.getpid()}"
    root = Path(tempfile.gettempdir()) / f"yoao-media-input-stage-{suffix}"
    return os_primitives.ensure_private_dir(root)


def reclaim_stale_media_stages(
    root_dir: Path | str | None = None, *, max_age_seconds: float = 3600.0
) -> int:
    """Reclaim orphaned single-item decoder staging files left behind by crashed processes."""
    target = Path(root_dir) if root_dir is not None else _default_stage_root()
    if not target.is_dir():
        return 0
    now = time.time()
    removed = 0
    for entry in target.iterdir():
        if not entry.name.startswith(_STAGE_PREFIX):
            continue
        try:
            st = entry.lstat()
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue
        if now - st.st_mtime < max_age_seconds:
            continue
        try:
            entry.unlink(missing_ok=True)
            removed += 1
        except OSError:
            continue
    return removed


@dataclass(frozen=True, slots=True)
class VerifiedMediaInput:
    """A verified, decoder-safe input pointing either to a borrowed fd or a private single-item stage."""

    path: Path
    pass_fds: tuple[int, ...]
    fd: int | None
    size: int
    is_staged_copy: bool
    staged_bytes: int = 0
    sha256: str | None = None


def _open_private_stage_file(directory: Path) -> tuple[int, Path]:
    os_primitives.ensure_private_dir(directory)
    name = f"{_STAGE_PREFIX}{os.getpid()}-{uuid.uuid4().hex}.bin"
    staged_path = directory / name
    flags = (
        os.O_WRONLY
        | os.O_CREAT
        | os.O_EXCL
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_CLOEXEC", 0)
        | getattr(os, "O_BINARY", 0)
    )
    fd = os.open(staged_path, flags, 0o600)
    if os.name == "posix":
        try:
            os.fchmod(fd, 0o600)
        except OSError:
            pass
    return fd, staged_path


def _unlink_stage_file(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError as exc:
        if os.name == "nt":
            for _ in range(5):
                time.sleep(0.02)
                try:
                    path.unlink(missing_ok=True)
                    return
                except OSError:
                    continue
        raise _unsettled(exc)


@contextmanager
def verified_media_input(
    stage,
    *,
    temp_dir: Path | str | None = None,
    max_bytes: int | None = None,
    quota: _MediaInputQuota | None = None,
    allow_proc_fd: bool = True,
    stop=None,
):
    """Provide a decoder-safe path/fd from a verified stage without ever exposing user directories.

    - On Linux when ``/proc/self/fd/<fd>`` matches the verified stage fd, borrows it
      directly with zero byte copying (``is_staged_copy=False``, ``pass_fds=(fd,)``).
    - Otherwise (macOS, Windows, or non-fd streams), copies the verified bytes into a
      bounded, quota-checked, private (0700/0600), reclaimable single-item temp file,
      verifies exact byte length and SHA-256 (when available), and unlinks it on exit,
      cancellation, or exception.
    """
    try:
        stream = stage.file
        expected_size = stage.size
    except AttributeError:
        _invalid()
    if type(expected_size) is not int or expected_size <= 0:
        _invalid()
    if max_bytes is not None and expected_size > max_bytes:
        _invalid("media_input_stage_too_large")

    expected_sha256 = getattr(stage, "sha256", None)
    fd: int | None = None
    before_stat = None
    try:
        raw_fd = stream.fileno()
        if type(raw_fd) is int and raw_fd >= 3:
            before_stat = os.fstat(raw_fd)
            if (
                not stat.S_ISREG(before_stat.st_mode)
                or before_stat.st_size != expected_size
            ):
                _invalid()
            fd = raw_fd
    except (AttributeError, OSError, ValueError):
        fd = None

    if allow_proc_fd and fd is not None and _proc_fd_usable(fd):
        yield VerifiedMediaInput(
            path=Path(f"/proc/self/fd/{fd}"),
            pass_fds=(fd,),
            fd=fd,
            size=expected_size,
            is_staged_copy=False,
            staged_bytes=0,
            sha256=expected_sha256,
        )
        return

    active_quota = quota or _media_stage_quota
    stage_dir = (
        os_primitives.ensure_private_dir(Path(temp_dir))
        if temp_dir is not None
        else _default_stage_root()
    )
    active_quota.reserve(expected_size)
    staged_path: Path | None = None
    reserved = expected_size
    try:
        out_fd, staged_path = _open_private_stage_file(stage_dir)
        digest = hashlib.sha256()
        written = 0
        saved_pos = None
        try:
            saved_pos = stream.tell()
        except (AttributeError, OSError):
            saved_pos = None
        try:
            stream.seek(0)
            with os.fdopen(out_fd, "wb") as out_stream:
                out_fd = -1
                while True:
                    if stop is not None and stop.is_set():
                        _invalid("media_input_stage_cancelled")
                    chunk = stream.read(_STAGE_CHUNK_BYTES)
                    if not chunk:
                        break
                    written += len(chunk)
                    if written > expected_size:
                        _invalid("media_input_source_changed")
                    out_stream.write(chunk)
                    digest.update(chunk)
                out_stream.flush()
        finally:
            if out_fd >= 0:
                try:
                    os.close(out_fd)
                except OSError:
                    pass
            if saved_pos is not None:
                try:
                    stream.seek(saved_pos)
                except (AttributeError, OSError):
                    pass

        if written != expected_size:
            _invalid("media_input_source_changed")
        actual_sha256 = digest.hexdigest()
        if isinstance(expected_sha256, str) and actual_sha256 != expected_sha256:
            _invalid("media_input_content_mismatch")
        if fd is not None and before_stat is not None:
            after_stat = os.fstat(fd)
            if (
                after_stat.st_size,
                after_stat.st_mtime_ns,
                after_stat.st_ctime_ns,
            ) != (
                before_stat.st_size,
                before_stat.st_mtime_ns,
                before_stat.st_ctime_ns,
            ):
                _invalid("media_input_source_changed")

        yield VerifiedMediaInput(
            path=staged_path,
            pass_fds=(),
            fd=fd,
            size=expected_size,
            is_staged_copy=True,
            staged_bytes=expected_size,
            sha256=actual_sha256,
        )
    finally:
        cleanup_err = None
        if staged_path is not None:
            try:
                _unlink_stage_file(staged_path)
            except BaseException as exc:
                cleanup_err = exc
        if reserved:
            active_quota.release(reserved)
            reserved = 0
        if cleanup_err is not None and sys.exception() is None:
            raise cleanup_err


def decoder_input(stage) -> tuple[Path, tuple[int, ...]]:
    """Borrow one open regular stage without copying, duplicating or closing it."""
    try:
        fd = stage.file.fileno()
        expected = stage.size
    except (AttributeError, OSError, ValueError):
        _invalid()
    fd, source = _source_fd((fd,))
    if type(expected) is not int or expected != source.st_size:
        _invalid()
    return Path(f"/proc/self/fd/{fd}"), (fd,)


def is_imkh_video(source) -> bool:
    return (
        read_at(source, 4, 0) == b"IMKH"
        and read_at(source, 4, 80) == b"\x00\x00\x01\xba"
    )


def _demuxer(source):
    header = read_at(source, 16, 0)
    if header[4:8] in _MOV_ATOMS:
        return "mov"
    if header.startswith(b"\x1aE\xdf\xa3"):
        return "matroska"
    if header.startswith(b"RIFF") and header[8:12] == b"AVI ":
        return "avi"
    if header == _ASF_HEADER:
        return "asf"
    if header.startswith(b"FLV"):
        return "flv"
    if is_imkh_video(source):
        return "mpeg"
    _invalid("video_decoder_format_unsupported")


def _decoder_args(args, pass_fds, *, verified_input: VerifiedMediaInput | None = None):
    if verified_input is not None:
        expected_path = str(verified_input.path)
        probe_source = (
            verified_input.fd if verified_input.fd is not None else verified_input.path
        )
    else:
        fd, _ = _source_fd(pass_fds)
        expected_path = f"/proc/self/fd/{fd}"
        probe_source = fd

    if not isinstance(args, (list, tuple)) or not args:
        _invalid()
    command = [os.fspath(value) for value in args]
    binary = _canonical_tool_name(command[0])
    if binary not in {"ffmpeg", "ffprobe"} or any(
        value in _POLICY_OPTIONS for value in command
    ):
        _invalid()
    command[0] = resolve_media_tool(command[0])
    if binary == "ffmpeg":
        inputs = [index for index, value in enumerate(command) if value == "-i"]
        if len(inputs) != 1 or inputs[0] + 1 >= len(command):
            _invalid()
        insertion = inputs[0]
        if command[insertion + 1] != expected_path:
            _invalid()
    else:
        insertion = len(command) - 1
        if command[insertion] != expected_path or "-i" in command:
            _invalid()
    demuxer = _demuxer(probe_source)
    options = [
        "-protocol_whitelist",
        "file",
        "-format_whitelist",
        "mpeg" if demuxer == "mpeg" else _FORMATS,
        "-f",
        demuxer,
    ]
    if demuxer == "mov":
        options += ["-enable_drefs", "0", "-use_absolute_path", "0"]
    return command[:insertion] + options + command[insertion:]


def _unsettled(exc):
    from app.services.storage_access import mark_unsettled

    return mark_unsettled(exc)


def _complete(call):
    interruption = None
    while True:
        try:
            return call(), interruption
        except (
            asyncio.CancelledError,
            KeyboardInterrupt,
            InterruptedError,
            SoftTimeLimitExceeded,
        ) as exc:
            interruption = interruption or exc


def _settle(process, *, failed):
    failure = None
    uncertain = False

    def attempt(call, *, physical=False):
        nonlocal failure, uncertain
        try:
            value, interrupted = _complete(call)
            failure = failure or interrupted
            return value
        except BaseException as exc:
            failure = failure or exc
            uncertain = uncertain or physical
            return None

    if failed:
        attempt(process.kill, physical=True)
    attempt(lambda: process.wait(timeout=1 if uncertain else None), physical=True)
    if process.returncode is None:
        uncertain = True
    elif failed:
        attempt(process.communicate)
    for stream in (process.stdin, process.stdout, process.stderr):
        if stream is not None:
            attempt(stream.close, physical=True)
    if uncertain:
        failure = _unsettled(failure or RuntimeError("video_decoder_process_unsettled"))
    return failure


def run_process(
    args,
    *,
    pass_fds: tuple[int, ...] = (),
    verified_input: VerifiedMediaInput | None = None,
    **kwargs,
):
    """Run a decoder while retaining its verified source through real cleanup.

    Empty inheritance without ``verified_input`` is the legacy subprocess.run path.
    Verified FD or staged-input calls enforce strict protocol/format whitelists and
    own every process and pipe until wait/drain/close has completed, even when
    interrupted by an exception outside subprocess.run's timeout handling.
    """
    if not pass_fds and verified_input is None:
        return subprocess.run(args, **kwargs)
    effective_pass_fds = (
        verified_input.pass_fds if verified_input is not None else pass_fds
    )
    if verified_input is not None:
        command = _decoder_args(args, effective_pass_fds, verified_input=verified_input)
    else:
        command = _decoder_args(args, effective_pass_fds)
    if (
        kwargs.get("shell")
        or kwargs.get("close_fds") is False
        or kwargs.get("executable") is not None
        or kwargs.get("preexec_fn") is not None
    ):
        _invalid()
    options = dict(kwargs)
    input_ = options.pop("input", None)
    capture_output = options.pop("capture_output", False)
    check = options.pop("check", False)
    timeout = options.pop("timeout", None)
    if input_ is not None:
        if options.get("stdin") is not None:
            raise ValueError("stdin and input arguments may not both be used")
        options["stdin"] = subprocess.PIPE
    if capture_output:
        if options.get("stdout") is not None or options.get("stderr") is not None:
            raise ValueError("stdout and stderr may not be used with capture_output")
        options["stdout"] = options["stderr"] = subprocess.PIPE
    if effective_pass_fds:
        options["pass_fds"] = effective_pass_fds
    process = None
    failure = None
    result = None
    try:
        try:
            process = subprocess.Popen(command, **options)
        except BaseException as exc:
            raise _unsettled(exc)
        stdout, stderr = process.communicate(input_, timeout=timeout)
        code = process.poll()
        if code is None:
            raise _unsettled(RuntimeError("video_decoder_process_unsettled"))
        if check and code:
            raise subprocess.CalledProcessError(code, command, stdout, stderr)
        result = subprocess.CompletedProcess(command, code, stdout, stderr)
    except BaseException as exc:
        failure = exc
    finally:
        if process is not None:
            closing = _settle(process, failed=failure is not None)
            if closing is not None:
                if failure is None:
                    failure = closing
                elif getattr(closing, "storage_operation_unsettled", False):
                    _unsettled(failure)
    if failure is not None:
        raise failure
    return result
