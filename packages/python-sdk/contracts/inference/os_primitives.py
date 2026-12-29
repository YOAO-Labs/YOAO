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
import ctypes
import ctypes.util
import os
from pathlib import Path
import shutil
import signal
import stat
import struct
import sys
import tempfile
from typing import Any
import uuid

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


def _require_posix_permissions() -> None:
    if os.name != "posix":
        raise PermissionError("Private Windows paths require the yoao_native wheel")


def ensure_private_dir(path: Path | str) -> Path:
    target = Path(path)
    if _native is not None:
        _native.ensure_private_dir(str(target))
        return target
    _require_posix_permissions()
    if target.is_symlink():
        raise PermissionError(f"Private directory must not be a symlink: {target}")
    target.mkdir(parents=True, mode=0o700, exist_ok=True)
    os.chmod(target, 0o700)
    return target


def check_private_path(path: Path | str, *, expect_dir: bool = False) -> None:
    target = Path(path)
    if _native is not None:
        _native.check_private_path(str(target), expect_dir)
        return
    _require_posix_permissions()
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


def ensure_private_state_dir(target: Path) -> None:
    if os.name == "nt":
        if target.resolve() != target.absolute():
            raise ValueError("Private state must not use symlinks")
        if target.exists():
            check_private_path(target, expect_dir=True)
            return
        if not target.parent.exists():
            ensure_private_dir(target.parent)
    ensure_private_dir(target)


def read_private_bytes(
    path: Path | str, limit: int | None = None, *, owner_uid: int | None = None
) -> bytes:
    """Check ownership on the open file, never on a path reopened for reading."""
    if os.name == "nt":
        if _native is None:
            raise PermissionError("Private Windows paths require the yoao_native wheel")
        return _native.read_private_bytes(
            str(path), sys.maxsize if limit is None else limit
        )
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if (
            not stat.S_ISREG(info.st_mode)
            or not check_private_mode(info)
            or info.st_uid != (os.geteuid() if owner_uid is None else owner_uid)
        ):
            raise PermissionError(f"Unsafe private file: {path}")
        return stream.read(limit)


def atomic_create_private(path: Path | str, data: bytes) -> None:
    """Publish private bytes once, raising FileExistsError if another writer won."""
    if _native is not None:
        _native.atomic_create_private(str(path), data)
        return
    _require_posix_permissions()
    _write_temp_file(Path(path), data, private=True, replace=False)


def atomic_write_bytes(path: Path | str, data: bytes, *, private: bool = True) -> None:
    if _native is not None:
        _native.atomic_write_bytes(str(path), data, private)
        return
    if private:
        _require_posix_permissions()
    _write_temp_file(Path(path), data, private=private, replace=True)


def _write_temp_file(
    target: Path, data: bytes, *, private: bool, replace: bool
) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{target.name}.", suffix=".tmp", dir=target.parent
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as stream:
            if os.name == "posix":
                os.fchmod(fd, 0o600 if private else 0o644)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        if replace:
            os.replace(tmp_path, target)
        else:
            os.link(tmp_path, target)
            tmp_path.unlink()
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


def is_valid_start_ticks(raw: str | None) -> bool:
    """Return True if raw is a valid integer or macOS `sec.usec` creation timestamp."""
    if not raw or not isinstance(raw, str) or not raw.isascii():
        return False
    if "." in raw:
        parts = raw.split(".")
        return (
            len(parts) == 2
            and parts[0].isdigit()
            and parts[1].isdigit()
            and int(parts[1]) < 1_000_000
        )
    return raw.isdigit()


def parse_start_ticks_int(raw: str | None) -> int | None:
    """Convert platform start_ticks string to a comparable integer within one boot."""
    if not is_valid_start_ticks(raw):
        return None
    assert raw is not None
    if "." in raw:
        sec_s, usec_s = raw.split(".", 1)
        return int(sec_s) * 1_000_000 + int(usec_s)
    return int(raw)


_MACOS_LIBC: ctypes.CDLL | None = None
_MACOS_LIBPROC: ctypes.CDLL | None = None


def _macos_libc() -> ctypes.CDLL | None:
    global _MACOS_LIBC
    if sys.platform != "darwin":
        return None
    if _MACOS_LIBC is None:
        lib = ctypes.util.find_library("c")
        if lib:
            libc = ctypes.CDLL(lib, use_errno=True)
            libc.sysctl.argtypes = [
                ctypes.POINTER(ctypes.c_int),
                ctypes.c_uint,
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_size_t),
                ctypes.c_void_p,
                ctypes.c_size_t,
            ]
            libc.sysctl.restype = ctypes.c_int
            libc.sysctlbyname.argtypes = [
                ctypes.c_char_p,
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_size_t),
                ctypes.c_void_p,
                ctypes.c_size_t,
            ]
            libc.sysctlbyname.restype = ctypes.c_int
            libc.proc_pidinfo.argtypes = [
                ctypes.c_int,
                ctypes.c_int,
                ctypes.c_uint64,
                ctypes.c_void_p,
                ctypes.c_int,
            ]
            libc.proc_pidinfo.restype = ctypes.c_int
            libc.proc_pidpath.argtypes = [
                ctypes.c_int,
                ctypes.c_void_p,
                ctypes.c_uint32,
            ]
            libc.proc_pidpath.restype = ctypes.c_int
            libc.proc_listpids.argtypes = [
                ctypes.c_uint32,
                ctypes.c_uint32,
                ctypes.c_void_p,
                ctypes.c_int,
            ]
            libc.proc_listpids.restype = ctypes.c_int
            _MACOS_LIBC = libc
    return _MACOS_LIBC


_MACOS_PROC_PIDTBSDINFO = 3
_MACOS_SZOMB = 5
_MACOS_CTL_KERN = 1
_MACOS_KERN_PROCARGS2 = 49


def _macos_libproc() -> ctypes.CDLL | None:
    global _MACOS_LIBPROC
    if sys.platform != "darwin":
        return None
    if _MACOS_LIBPROC is None:
        _MACOS_LIBPROC = _macos_libc()
    return _MACOS_LIBPROC


class _MacOsProcBsdInfo(ctypes.Structure):
    _fields_ = [
        ("pbi_flags", ctypes.c_uint32),
        ("pbi_status", ctypes.c_uint32),
        ("pbi_xstatus", ctypes.c_uint32),
        ("pbi_pid", ctypes.c_uint32),
        ("pbi_ppid", ctypes.c_uint32),
        ("pbi_uid", ctypes.c_uint32),
        ("pbi_gid", ctypes.c_uint32),
        ("pbi_ruid", ctypes.c_uint32),
        ("pbi_rgid", ctypes.c_uint32),
        ("pbi_svuid", ctypes.c_uint32),
        ("pbi_svgid", ctypes.c_uint32),
        ("rfu_1", ctypes.c_uint32),
        ("pbi_comm", ctypes.c_char * 16),
        ("pbi_name", ctypes.c_char * 32),
        ("pbi_nfiles", ctypes.c_uint32),
        ("pbi_pgid", ctypes.c_uint32),
        ("pbi_pjobc", ctypes.c_uint32),
        ("e_tdev", ctypes.c_uint32),
        ("e_tpgid", ctypes.c_uint32),
        ("pbi_nice", ctypes.c_int32),
        ("pbi_start_tvsec", ctypes.c_uint64),
        ("pbi_start_tvusec", ctypes.c_uint64),
    ]


def _macos_read_bsdinfo(pid: int) -> _MacOsProcBsdInfo | None:
    lib = _macos_libproc()
    if lib is None:
        return None
    info = _MacOsProcBsdInfo()
    ret = lib.proc_pidinfo(
        ctypes.c_int(pid),
        ctypes.c_int(_MACOS_PROC_PIDTBSDINFO),
        ctypes.c_uint64(0),
        ctypes.byref(info),
        ctypes.c_int(ctypes.sizeof(info)),
    )
    if ret <= 0 or info.pbi_status == _MACOS_SZOMB:
        return None
    return info


def _macos_read_pidpath(pid: int) -> str | None:
    lib = _macos_libproc()
    if lib is None:
        return None
    buf = ctypes.create_string_buffer(4096)
    ret = lib.proc_pidpath(ctypes.c_int(pid), buf, ctypes.c_uint32(len(buf)))
    if ret <= 0:
        return None
    return buf.raw[:ret].decode("utf-8", errors="replace")


def _macos_list_pids() -> list[int]:
    lib = _macos_libproc()
    if lib is None:
        return []
    bytes_needed = lib.proc_listpids(
        ctypes.c_uint32(1), ctypes.c_uint32(0), None, ctypes.c_int(0)
    )
    if bytes_needed <= 0:
        return []
    cap = (bytes_needed // ctypes.sizeof(ctypes.c_int32)) + 64
    arr = (ctypes.c_int32 * cap)()
    written = lib.proc_listpids(
        ctypes.c_uint32(1),
        ctypes.c_uint32(0),
        arr,
        ctypes.c_int(ctypes.sizeof(arr)),
    )
    if written <= 0:
        return []
    count = written // ctypes.sizeof(ctypes.c_int32)
    return [int(arr[i]) for i in range(count) if arr[i] > 0]


def _macos_read_procargs2(
    pid: int, *, env_key: str = "YOAO_SUPERVISOR_LAUNCH_ID"
) -> tuple[list[str], str | None] | None:
    libc = _macos_libc()
    if libc is None:
        return None
    mib = (ctypes.c_int * 3)(_MACOS_CTL_KERN, _MACOS_KERN_PROCARGS2, pid)
    size = ctypes.c_size_t(0)
    if (
        libc.sysctl(mib, 3, None, ctypes.byref(size), None, ctypes.c_size_t(0)) != 0
        or size.value < 4
    ):
        return None
    buf = ctypes.create_string_buffer(size.value + 256)
    out_size = ctypes.c_size_t(len(buf))
    if (
        libc.sysctl(mib, 3, buf, ctypes.byref(out_size), None, ctypes.c_size_t(0)) != 0
        or out_size.value < 4
    ):
        return None
    raw = buf.raw[: out_size.value]
    (argc,) = struct.unpack_from("=i", raw, 0)
    if argc < 0 or argc > 65_536:
        return None
    pos = 4
    n = len(raw)
    while pos < n and raw[pos] != 0:
        pos += 1
    while pos < n and raw[pos] == 0:
        pos += 1
    argv: list[str] = []
    for _ in range(argc):
        if pos >= n:
            break
        end = raw.find(b"\x00", pos)
        if end == -1:
            end = n
        argv.append(raw[pos:end].decode("utf-8", errors="replace"))
        pos = end + 1
    prefix = f"{env_key}=".encode("utf-8")
    env_val: str | None = None
    while pos < n:
        if raw[pos] == 0:
            pos += 1
            continue
        end = raw.find(b"\x00", pos)
        if end == -1:
            end = n
        entry = raw[pos:end]
        if entry.startswith(prefix):
            env_val = entry[len(prefix) :].decode("utf-8", errors="replace")
            break
        pos = end + 1
    return argv, env_val


def _macos_boottime_fallback_uuid(tv_sec: int, tv_usec: int) -> str:
    sec_bytes = max(tv_sec, 0).to_bytes(8, "big")
    usec = max(tv_usec, 0)
    raw = bytearray(16)
    raw[0:6] = sec_bytes[2:8]
    raw[6] = 0x80 | ((usec >> 16) & 0x0F)
    raw[7] = (usec >> 8) & 0xFF
    raw[8] = 0x80 | ((usec >> 2) & 0x3F)
    raw[9] = (usec & 0x03) | 0x50
    raw[10:16] = b"yoaobt"
    return str(uuid.UUID(bytes=bytes(raw)))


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
    if sys.platform == "darwin":
        libc = _macos_libc()
        if libc is not None:
            uuid_buf = ctypes.create_string_buffer(64)
            uuid_size = ctypes.c_size_t(len(uuid_buf))
            if (
                libc.sysctlbyname(
                    b"kern.bootsessionuuid",
                    uuid_buf,
                    ctypes.byref(uuid_size),
                    None,
                    ctypes.c_size_t(0),
                )
                == 0
                and uuid_size.value > 0
            ):
                raw_uuid = (
                    uuid_buf.raw[: uuid_size.value]
                    .split(b"\x00", 1)[0]
                    .decode("utf-8", errors="ignore")
                    .strip()
                )
                if raw_uuid:
                    try:
                        return str(uuid.UUID(raw_uuid))
                    except ValueError:
                        pass
            buf = ctypes.create_string_buffer(16)
            size = ctypes.c_size_t(len(buf))
            if (
                libc.sysctlbyname(
                    b"kern.boottime",
                    buf,
                    ctypes.byref(size),
                    None,
                    ctypes.c_size_t(0),
                )
                == 0
                and size.value >= 12
            ):
                tv_sec, tv_usec = struct.unpack_from("=qi", buf.raw, 0)
                if tv_sec > 0:
                    return _macos_boottime_fallback_uuid(tv_sec, tv_usec)
    return None


def process_identity(pid: int) -> dict[str, Any]:
    if _native is not None:
        return dict(_native.process_identity(int(pid)))
    if os.name == "nt":
        raise RuntimeError("Windows process identity requires the yoao_native wheel")
    if pid < 1:
        return {
            "pid": pid,
            "pgid": None,
            "start_ticks": None,
            "exe_path": None,
            "launch_id": None,
            "alive": False,
        }
    if os.name == "posix":
        try:
            os.waitpid(pid, os.WNOHANG)
        except (ChildProcessError, PermissionError, OSError):
            pass
    start_ticks: str | None = None
    pgid: int | None = None
    exe_path: str | None = None
    launch_id: str | None = None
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
        if alive:
            try:
                exe_path = os.readlink(f"/proc/{pid}/exe")
            except OSError:
                exe_path = None
            try:
                raw_env = Path(f"/proc/{pid}/environ").read_bytes()
                prefix = b"YOAO_SUPERVISOR_LAUNCH_ID="
                for entry in raw_env.split(b"\x00"):
                    if entry.startswith(prefix):
                        launch_id = entry[len(prefix) :].decode(
                            "utf-8", errors="replace"
                        )
                        break
            except OSError:
                pass
    elif sys.platform == "darwin":
        info = _macos_read_bsdinfo(pid)
        if info is not None:
            alive = True
            pgid = int(info.pbi_pgid)
            start_ticks = str(info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec)
            exe_path = _macos_read_pidpath(pid)
            parsed = _macos_read_procargs2(pid)
            if parsed is not None:
                launch_id = parsed[1]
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
        "exe_path": exe_path,
        "launch_id": launch_id,
        "alive": alive,
    }


def process_cmdline(pid: int) -> list[str]:
    """Return argv for `pid` cross-platform (Linux /proc, macOS KERN_PROCARGS2)."""
    if pid < 1:
        return []
    if _native is not None and hasattr(_native, "process_cmdline"):
        return list(_native.process_cmdline(int(pid)))
    cmdline_path = Path(f"/proc/{pid}/cmdline")
    if cmdline_path.is_file():
        try:
            raw = cmdline_path.read_bytes()
            return [
                part.decode("utf-8", errors="replace")
                for part in raw.split(b"\x00")
                if part
            ]
        except OSError:
            return []
    if sys.platform == "darwin":
        parsed = _macos_read_procargs2(pid)
        return parsed[0] if parsed is not None else []
    return []


def process_env_var(pid: int, key: str) -> str | None:
    """Return a single environment variable from `pid` cross-platform."""
    if pid < 1 or not key:
        return None
    if _native is not None and hasattr(_native, "process_env_var"):
        return _native.process_env_var(int(pid), key)
    env_path = Path(f"/proc/{pid}/environ")
    if env_path.is_file():
        try:
            raw = env_path.read_bytes()
            prefix = f"{key}=".encode("utf-8")
            for entry in raw.split(b"\x00"):
                if entry.startswith(prefix):
                    return entry[len(prefix) :].decode("utf-8", errors="replace")
        except OSError:
            return None
        return None
    if sys.platform == "darwin":
        parsed = _macos_read_procargs2(pid, env_key=key)
        return parsed[1] if parsed is not None else None
    return None


def list_processes() -> list[tuple[int, int, int]]:
    """Return active non-zombie `(pid, ppid, pgid)` rows cross-platform."""
    if _native is not None and hasattr(_native, "list_processes"):
        return [(int(a), int(b), int(c)) for a, b, c in _native.list_processes()]
    proc_root = Path("/proc")
    if proc_root.is_dir():
        rows: list[tuple[int, int, int]] = []
        for entry in proc_root.iterdir():
            if not entry.name.isdigit():
                continue
            pid = int(entry.name)
            try:
                os.waitpid(pid, os.WNOHANG)
            except (ChildProcessError, PermissionError, OSError):
                pass
            try:
                content = (entry / "stat").read_text(encoding="utf-8")
                rparen = content.rfind(")")
                if rparen == -1:
                    continue
                fields = content[rparen + 2 :].split()
                if len(fields) > 2 and fields[0] != "Z":
                    rows.append((pid, int(fields[1]), int(fields[2])))
            except (OSError, ValueError):
                continue
        rows.sort()
        return rows
    if sys.platform == "darwin":
        rows = []
        for pid in _macos_list_pids():
            try:
                os.waitpid(pid, os.WNOHANG)
            except (ChildProcessError, PermissionError, OSError):
                pass
            info = _macos_read_bsdinfo(pid)
            if info is not None:
                rows.append((pid, int(info.pbi_ppid), int(info.pbi_pgid)))
        rows.sort()
        return rows
    return []


def find_launch_descendants(
    launch_id: str, min_start_ticks: int | None = None
) -> list[int]:
    """Find live processes carrying `YOAO_SUPERVISOR_LAUNCH_ID=<launch_id>`."""
    if not launch_id:
        return []
    if _native is not None and hasattr(_native, "find_launch_descendants"):
        return [
            int(p) for p in _native.find_launch_descendants(launch_id, min_start_ticks)
        ]
    self_pid = os.getpid()
    found: list[int] = []
    for pid, _ppid, _pgid in list_processes():
        if pid == self_pid:
            continue
        ident = process_identity(pid)
        if not ident.get("alive") or ident.get("launch_id") != launch_id:
            continue
        if min_start_ticks is not None:
            t = parse_start_ticks_int(ident.get("start_ticks"))
            if t is not None and t < min_start_ticks:
                continue
        found.append(pid)
    found.sort()
    return found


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
