"""Cross-platform OS primitives facade backed by the `yoao_native` Rust wheel.

When `yoao_native` is installed, file locking, atomic replace, private directory
creation, minimal role environments, and process identity checks delegate to the
native Rust implementation (`native/crates/yoao-os`). When running from source
without the wheel built, safe platform-specific fallbacks are used for file
locking and process helpers — never silently degrading sandbox isolation.
"""

from __future__ import annotations

from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
import os
from pathlib import Path
import shutil
import signal
import stat
import tempfile
from typing import Any

try:
    import yoao_native as _native  # type: ignore[import-not-found]
except ImportError:
    _native = None

try:
    import fcntl as _fcntl
except ImportError:
    _fcntl = None  # type: ignore[assignment]

try:
    import msvcrt as _msvcrt
except ImportError:
    _msvcrt = None  # type: ignore[assignment]

try:
    import resource as _resource
except ImportError:
    _resource = None  # type: ignore[assignment]

NATIVE_AVAILABLE: bool = _native is not None

_UNIX_ESSENTIAL_ENV_KEYS: frozenset[str] = frozenset(
    {
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "TZ",
        "TMPDIR",
        "XDG_RUNTIME_DIR",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "NO_PROXY",
        "no_proxy",
    }
)

_WINDOWS_ESSENTIAL_ENV_KEYS: frozenset[str] = frozenset(
    {
        "PATH",
        "SYSTEMROOT",
        "WINDIR",
        "USERPROFILE",
        "TEMP",
        "TMP",
        "COMSPEC",
        "PATHEXT",
        "LOCALAPPDATA",
        "APPDATA",
        "SYSTEMDRIVE",
        "PROGRAMDATA",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
        "OS",
        "NO_PROXY",
        "no_proxy",
    }
)


def is_unix_root() -> bool:
    """Return True only on Unix when euid == 0. Never equates Windows admin to Unix root."""
    if _native is not None:
        return bool(_native.is_unix_root())
    geteuid = getattr(os, "geteuid", None)
    return bool(geteuid is not None and geteuid() == 0)


def current_uid() -> int | None:
    geteuid = getattr(os, "geteuid", None)
    if geteuid is not None:
        return int(geteuid())
    getuid = getattr(os, "getuid", None)
    if getuid is not None:
        return int(getuid())
    return None


def current_uid_gid_spec() -> str | None:
    getuid = getattr(os, "getuid", None)
    getgid = getattr(os, "getgid", None)
    if getuid is not None and getgid is not None:
        return f"{getuid()}:{getgid()}"
    return None


def check_owner_matches_current_user(
    st: os.stat_result,
    *,
    allow_root: bool = False,
) -> bool:
    """Return True if file owner matches current user on POSIX; on Windows returns True."""
    uid = current_uid()
    if uid is None:
        return True
    if allow_root and uid == 0:
        return True
    return st.st_uid == uid


def check_private_mode(st: os.stat_result) -> bool:
    """Return True if path does not expose group/other bits on POSIX; on Windows returns True."""
    if os.name != "posix":
        return True
    return (stat.S_IMODE(st.st_mode) & 0o077) == 0


def ensure_private_dir(path: Path | str) -> Path:
    target = Path(path)
    if _native is not None:
        _native.ensure_private_dir(str(target))
        return target
    if target.is_symlink():
        raise PermissionError(f"Private directory must not be a symlink: {target}")
    target.mkdir(parents=True, mode=0o700, exist_ok=True)
    if os.name == "posix":
        os.chmod(target, 0o700)
    return target


def check_private_path(path: Path | str, *, expect_dir: bool = False) -> None:
    target = Path(path)
    if _native is not None:
        _native.check_private_path(str(target), expect_dir)
        return
    st = target.lstat()
    if stat.S_ISLNK(st.st_mode):
        raise PermissionError(f"Path must not be a symlink: {target}")
    if expect_dir and not stat.S_ISDIR(st.st_mode):
        raise PermissionError(f"Expected directory: {target}")
    if not expect_dir and not stat.S_ISREG(st.st_mode):
        raise PermissionError(f"Expected regular file: {target}")
    if not check_owner_matches_current_user(st) or not check_private_mode(st):
        raise PermissionError(
            f"Path must be private and owned by current user: {target}"
        )


def atomic_write_bytes(path: Path | str, data: bytes, *, private: bool = True) -> None:
    target = Path(path)
    if _native is not None:
        _native.atomic_write_bytes(str(target), data, private)
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{target.name}.", suffix=".tmp", dir=target.parent
    )
    tmp_path = Path(tmp_name)
    try:
        if os.name == "posix":
            os.chmod(fd, 0o600 if private else 0o644)
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp_path, target)
        if os.name == "posix":
            dir_fd = os.open(target.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def atomic_write_text(path: Path | str, text: str, *, private: bool = True) -> None:
    atomic_write_bytes(path, text.encode("utf-8"), private=private)


def lock_fd(fd: int, *, exclusive: bool = True, blocking: bool = True) -> None:
    """Lock an already-open file descriptor cross-platform (flock on POSIX, msvcrt on Windows)."""
    if _fcntl is not None:
        op = _fcntl.LOCK_EX if exclusive else _fcntl.LOCK_SH
        if not blocking:
            op |= _fcntl.LOCK_NB
        _fcntl.flock(fd, op)
        return
    if _msvcrt is not None:
        mode = _msvcrt.LK_LOCK if blocking else _msvcrt.LK_NBLCK
        try:
            _msvcrt.locking(fd, mode, 1)
        except OSError as exc:
            raise BlockingIOError(str(exc)) from exc
        return
    raise OSError("No supported file locking implementation available on this platform")


def unlock_fd(fd: int) -> None:
    """Unlock an already-open file descriptor cross-platform."""
    if _fcntl is not None:
        _fcntl.flock(fd, _fcntl.LOCK_UN)
        return
    if _msvcrt is not None:
        try:
            _msvcrt.locking(fd, _msvcrt.LK_UNLCK, 1)
        except OSError:
            pass
        return


class FileLockHandle:
    """Uniform file lock handle wrapping either `yoao_native.FileLock` or a fallback fd."""

    def __init__(
        self, native_lock: Any | None = None, fallback_fd: int | None = None
    ) -> None:
        self._native_lock = native_lock
        self._fallback_fd = fallback_fd

    def fileno(self) -> int | None:
        if self._native_lock is not None:
            return self._native_lock.fileno()
        return self._fallback_fd

    def close(self) -> None:
        if self._native_lock is not None:
            self._native_lock.unlock()
            self._native_lock = None
        if self._fallback_fd is not None:
            fd = self._fallback_fd
            self._fallback_fd = None
            try:
                unlock_fd(fd)
            finally:
                os.close(fd)

    def __enter__(self) -> FileLockHandle:
        return self

    def __exit__(self, *_exc: object) -> bool:
        self.close()
        return False


def acquire_file_lock(
    path: Path | str,
    *,
    exclusive: bool = True,
    blocking: bool = True,
    inheritable: bool = False,
) -> FileLockHandle:
    target = Path(path)
    if _native is not None:
        if exclusive:
            lock = _native.lock_exclusive(str(target), blocking, inheritable)
        else:
            lock = _native.lock_shared(str(target), blocking, inheritable)
        return FileLockHandle(native_lock=lock)

    target.parent.mkdir(parents=True, exist_ok=True)
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    if not inheritable:
        flags |= getattr(os, "O_CLOEXEC", 0)
    fd = os.open(target, flags, 0o600)
    if inheritable:
        os.set_inheritable(fd, True)
    try:
        lock_fd(fd, exclusive=exclusive, blocking=blocking)
    except BaseException:
        os.close(fd)
        raise
    return FileLockHandle(fallback_fd=fd)


@contextmanager
def exclusive_file_lock(
    path: Path | str,
    *,
    blocking: bool = True,
    inheritable: bool = False,
) -> Iterator[FileLockHandle]:
    handle = acquire_file_lock(
        path, exclusive=True, blocking=blocking, inheritable=inheritable
    )
    try:
        yield handle
    finally:
        handle.close()


def build_minimal_role_env(
    base_env: Mapping[str, str],
    role_env: Mapping[str, str] | None = None,
    allow_keys: Sequence[str] = (),
) -> dict[str, str]:
    if _native is not None:
        return dict(
            _native.build_minimal_role_env(
                dict(base_env),
                dict(role_env or {}),
                list(allow_keys),
            )
        )
    essentials = (
        _WINDOWS_ESSENTIAL_ENV_KEYS if os.name == "nt" else _UNIX_ESSENTIAL_ENV_KEYS
    )
    allowed = set(essentials) | set(allow_keys)
    allowed_upper = {k.upper() for k in allowed} if os.name == "nt" else set()
    out: dict[str, str] = {}
    for k, v in base_env.items():
        if k in allowed or (os.name == "nt" and k.upper() in allowed_upper):
            out[k] = v
    if role_env:
        out.update(role_env)
    return out


def find_tool(
    name: str,
    search_dirs: Sequence[Path | str] = (),
    *,
    path_env: str | None = None,
) -> Path | None:
    if _native is not None:
        found = _native.find_tool(name, [str(d) for d in search_dirs], path_env)
        return Path(found) if found else None
    suffixes = ("", ".exe", ".cmd", ".bat") if os.name == "nt" else ("",)
    for root in search_dirs:
        root_p = Path(root)
        for sub in ("", "bin", "Scripts"):
            base = root_p / sub if sub else root_p
            for suf in suffixes:
                cand = base / (name if name.lower().endswith(suf) else f"{name}{suf}")
                if cand.is_file() and (os.name == "nt" or os.access(cand, os.X_OK)):
                    return cand
    found_path = shutil.which(name, path=path_env)
    return Path(found_path) if found_path else None


def host_boot_id() -> str | None:
    if _native is not None:
        return _native.host_boot_id()
    boot_id_path = Path("/proc/sys/kernel/random/boot_id")
    if boot_id_path.is_file():
        try:
            text = boot_id_path.read_text(encoding="utf-8").strip()
            return text or None
        except OSError:
            return None
    return None


def process_identity(pid: int) -> dict[str, Any]:
    if _native is not None:
        return dict(_native.process_identity(int(pid)))
    if pid < 1:
        return {
            "pid": pid,
            "pgid": None,
            "start_ticks": None,
            "exe_path": None,
            "launch_id": None,
            "alive": False,
        }
    start_ticks: str | None = None
    pgid: int | None = None
    alive = False
    stat_path = Path(f"/proc/{pid}/stat")
    if stat_path.is_file():
        try:
            content = stat_path.read_text(encoding="utf-8")
            rparen = content.rfind(")")
            if rparen != -1:
                fields = content[rparen + 2 :].split()
                if fields and fields[0] != "Z":
                    alive = True
                    if len(fields) > 2:
                        pgid = int(fields[2])
                    if len(fields) > 19 and fields[19].isdigit():
                        start_ticks = fields[19]
        except (OSError, ValueError):
            pass
    else:
        try:
            os.kill(pid, 0)
            alive = True
        except ProcessLookupError:
            alive = False
        except PermissionError:
            alive = True
        except OSError:
            alive = False
    return {
        "pid": pid,
        "pgid": pgid,
        "start_ticks": start_ticks,
        "exe_path": None,
        "launch_id": None,
        "alive": alive,
    }


def terminate_process_group(
    pid: int,
    *,
    pgid: int | None = None,
    sig: int | None = None,
) -> None:
    """Send a signal to a process group on POSIX, or terminate the process on Windows."""
    if pid < 1:
        return
    killpg = getattr(os, "killpg", None)
    target_sig = sig if sig is not None else signal.SIGTERM
    if killpg is not None:
        try:
            killpg(pgid if (pgid is not None and pgid > 0) else pid, target_sig)
            return
        except ProcessLookupError:
            return
        except PermissionError:
            pass
    try:
        os.kill(pid, target_sig)
    except (ProcessLookupError, OSError):
        pass


def apply_posix_rlimit(limit_name: str, soft: int, hard: int) -> None:
    """Apply a POSIX resource limit if `resource` is available on this platform."""
    if _resource is None:
        return
    key = getattr(_resource, limit_name, None)
    if key is None:
        return
    try:
        _resource.setrlimit(key, (soft, hard))
    except (OSError, ValueError):
        pass


def start_new_session_in_child() -> None:
    """Detach child into a new session on POSIX; no-op on Windows."""
    setsid = getattr(os, "setsid", None)
    if setsid is not None:
        setsid()
