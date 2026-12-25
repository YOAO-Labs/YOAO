"""Read-only controlled roots backed by shared Rust safe-root primitives.

No path resolution ever falls back to string joining or plain ``open()``.
"""

from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
import ctypes
import errno
import hashlib
import json
import os
import platform
from pathlib import Path
import re
import stat
import time
import uuid

try:
    import yoao_native as _native  # type: ignore[import-not-found]
except ImportError:
    _native = None

MAX_ENTRIES = 5000
_BENEATH = 0x08
_NO_SYMLINKS = 0x04
_NO_XDEV = 0x01

_WINDOWS_RESERVED_NAMES = frozenset(
    {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        "COM1",
        "COM2",
        "COM3",
        "COM4",
        "COM5",
        "COM6",
        "COM7",
        "COM8",
        "COM9",
        "LPT1",
        "LPT2",
        "LPT3",
        "LPT4",
        "LPT5",
        "LPT6",
        "LPT7",
        "LPT8",
        "LPT9",
    }
)


def _native_safe_root():
    if _native is not None and hasattr(_native, "safe_root_open_content_file"):
        return _native
    return None


NATIVE_SAFE_ROOT_AVAILABLE: bool = _native_safe_root() is not None


class FilesystemStorageError(ValueError):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def _translate_native_error(exc: BaseException) -> FilesystemStorageError:
    args = getattr(exc, "args", ())
    code = "filesystem_unavailable"
    fault_category = None
    if args:
        if len(args) == 1 and isinstance(args[0], tuple) and args[0]:
            code = str(args[0][0])
            if len(args[0]) > 1 and args[0][1] is not None:
                fault_category = str(args[0][1])
        else:
            code = str(args[0])
            if len(args) > 1 and args[1] is not None:
                fault_category = str(args[1])
    err = FilesystemStorageError(code)
    if fault_category is not None:
        err.storage_fault_category = fault_category
    return err


def _is_windows_platform(platform_name: str | None = None) -> bool:
    if platform_name is not None:
        return platform_name.lower() in {"windows", "win32", "nt"}
    return os.name == "nt" or platform.system() == "Windows"


def _is_windows_reserved_name(component: str) -> bool:
    trimmed = component.rstrip(". ")
    if not trimmed:
        return True
    stem = trimmed.split(".", 1)[0].upper()
    return stem in _WINDOWS_RESERVED_NAMES


def validate_absolute_root(root: str, *, platform_name: str | None = None) -> str:
    """Validate an absolute controlled root path for the active or specified OS.

    Rejects relative paths, filesystem/drive roots, traversal segments, null bytes,
    and on Windows rejects device namespaces (``\\\\.\\``, ``\\\\?\\``, ``\\??\\``),
    UNC roots, alternate data streams (``:``), and reserved device names.
    """
    if not isinstance(root, str) or not root or "\x00" in root:
        raise FilesystemStorageError("invalid_root_spec")
    try:
        root.encode("utf-8", errors="strict")
    except UnicodeError:
        raise FilesystemStorageError("unsupported_path_encoding") from None

    if _is_windows_platform(platform_name):
        if (
            root.startswith("\\\\")
            or root.startswith("//")
            or root.startswith("\\??\\")
            or root.startswith("/??/")
        ):
            raise FilesystemStorageError("invalid_root_spec")
        if (
            len(root) < 4
            or not ("A" <= root[0] <= "Z" or "a" <= root[0] <= "z")
            or root[1] != ":"
            or root[2] not in {"\\", "/"}
        ):
            raise FilesystemStorageError("invalid_root_spec")
        rest = root[3:]
        if not rest or ":" in rest:
            raise FilesystemStorageError("invalid_root_spec")
        parts = re.split(r"[\\/]", rest)
        if not parts or any(
            part in {"", ".", ".."} or _is_windows_reserved_name(part) for part in parts
        ):
            raise FilesystemStorageError("invalid_root_spec")
        return root

    if (
        not root.startswith("/")
        or root == "/"
        or any(part in {".", "..", ""} for part in root[1:].split("/"))
    ):
        raise FilesystemStorageError("invalid_root_spec")
    return root


def _close_descriptors(handles):
    failure = None
    for handle in handles:
        try:
            os.close(handle)
        except BaseException as exc:
            failure = mark_unsettled(exc)
    if failure is not None:
        raise failure


def relative_path(value: str, *, platform_name: str | None = None) -> str:
    if not isinstance(value, str):
        raise FilesystemStorageError("invalid_relative_path")
    try:
        value.encode("utf-8", errors="strict")
    except UnicodeError:
        raise FilesystemStorageError("unsupported_path_encoding") from None
    if (
        len(value) > 1000
        or len(value.split("/")) > 32
        or value.startswith("/")
        or "\\" in value
        or "\x00" in value
        or (value and any(part in {"", ".", ".."} for part in value.split("/")))
    ):
        raise FilesystemStorageError("invalid_relative_path")
    if value and _is_windows_platform(platform_name):
        for part in value.split("/"):
            if ":" in part or _is_windows_reserved_name(part):
                raise FilesystemStorageError("invalid_relative_path")
    return value


def mark_unsettled(exc):
    """Keep physical close uncertainty visible to the caller's admission owner."""
    exc.storage_operation_unsettled = True
    return exc


def close_registered(resource):
    try:
        resource.close()
    except BaseException as exc:
        raise mark_unsettled(exc)


@contextmanager
def closing_registered(resource):
    try:
        yield resource
    finally:
        close_registered(resource)


@dataclass(frozen=True)
class RootSpec:
    """An explicit local root binding; no environment or settings lookup occurs."""

    root_handle: str
    absolute_root: str
    relative_base: str = ""
    binding_revision: int = 1

    def __post_init__(self):
        if (
            not isinstance(self.root_handle, str)
            or re.fullmatch(r"[A-Za-z0-9_-]{1,64}", self.root_handle) is None
            or type(self.binding_revision) is not int
            or self.binding_revision < 1
        ):
            raise FilesystemStorageError("invalid_root_spec")
        validate_absolute_root(self.absolute_root)
        relative_path(self.relative_base)


def _map_unix_errno(error: int) -> str:
    return {
        errno.ENOSYS: "safe_open_unsupported",
        errno.EINVAL: "safe_open_unsupported",
        errno.ENOENT: "path_unavailable",
        errno.ENOTDIR: "not_a_directory",
        errno.EACCES: "permission_denied",
        errno.EPERM: "permission_denied",
        errno.ELOOP: "symlink_rejected",
        errno.EXDEV: "path_boundary_rejected",
        errno.EAGAIN: "path_changed",
    }.get(error, "filesystem_unavailable")


def _open_beneath_macos_walk(
    parent: int, path: str, *, directory: bool, no_xdev=True
) -> int:
    """Component-by-component openat + O_NOFOLLOW + st_dev check for macOS without wheel."""
    o_nofollow = getattr(os, "O_NOFOLLOW", None)
    o_directory = getattr(os, "O_DIRECTORY", None)
    if o_nofollow is None or o_directory is None:
        raise FilesystemStorageError("safe_open_unsupported")
    parent_info = os.fstat(parent)
    if not stat.S_ISDIR(parent_info.st_mode):
        raise FilesystemStorageError("not_a_directory")
    root_dev = parent_info.st_dev
    base_flags = (
        os.O_RDONLY
        | getattr(os, "O_CLOEXEC", 0)
        | getattr(os, "O_NONBLOCK", 0)
        | o_nofollow
    )

    if not path:
        if not directory:
            raise FilesystemStorageError("invalid_relative_path")
        try:
            fd = os.open(".", base_flags | o_directory, dir_fd=parent)
        except OSError as exc:
            raise FilesystemStorageError(
                _map_unix_errno(exc.errno or errno.EIO)
            ) from None
        info = os.fstat(fd)
        if no_xdev and info.st_dev != root_dev:
            _close_descriptors([fd])
            raise FilesystemStorageError("path_boundary_rejected")
        return fd

    parts = path.split("/")
    current = None
    try:
        for idx, part in enumerate(parts):
            if part in {"", ".", ".."} or "\x00" in part:
                raise FilesystemStorageError("invalid_relative_path")
            is_last = idx + 1 == len(parts)
            expect_dir = not is_last or directory
            flags = base_flags | (o_directory if expect_dir else 0)
            dir_fd = parent if current is None else current
            try:
                nxt = os.open(part, flags, dir_fd=dir_fd)
            except OSError as exc:
                err = exc.errno or errno.EIO
                if err in {errno.ENOTDIR, errno.ELOOP}:
                    try:
                        lst = os.stat(part, dir_fd=dir_fd, follow_symlinks=False)
                        if stat.S_ISLNK(lst.st_mode):
                            raise FilesystemStorageError("symlink_rejected") from None
                    except OSError:
                        pass
                raise FilesystemStorageError(_map_unix_errno(err)) from None
            try:
                info = os.fstat(nxt)
                if no_xdev and info.st_dev != root_dev:
                    raise FilesystemStorageError("path_boundary_rejected")
                if expect_dir and not stat.S_ISDIR(info.st_mode):
                    raise FilesystemStorageError("not_a_directory")
                if not expect_dir and stat.S_ISLNK(info.st_mode):
                    raise FilesystemStorageError("symlink_rejected")
            except BaseException:
                _close_descriptors([nxt])
                raise
            if current is not None:
                _close_descriptors([current])
            current = nxt
        return current
    except BaseException:
        if current is not None:
            _close_descriptors([current])
        raise


def _open_beneath(parent: int, path: str, *, directory: bool, no_xdev=True) -> int:
    sys_name = platform.system()
    if sys_name == "Darwin":
        return _open_beneath_macos_walk(
            parent, path, directory=directory, no_xdev=no_xdev
        )
    if sys_name != "Linux" or platform.machine() not in {"x86_64", "aarch64"}:
        raise FilesystemStorageError("safe_open_unsupported")

    class OpenHow(ctypes.Structure):
        _fields_ = [
            ("flags", ctypes.c_uint64),
            ("mode", ctypes.c_uint64),
            ("resolve", ctypes.c_uint64),
        ]

    flags = os.O_RDONLY | os.O_CLOEXEC | os.O_NONBLOCK
    if directory:
        flags |= os.O_DIRECTORY
    how = OpenHow(flags, 0, _BENEATH | _NO_SYMLINKS | (_NO_XDEV if no_xdev else 0))
    libc = ctypes.CDLL(None, use_errno=True)
    libc.syscall.restype = ctypes.c_long
    result = libc.syscall(
        ctypes.c_long(437),
        ctypes.c_int(parent),
        ctypes.c_char_p(os.fsencode(path or ".")),
        ctypes.byref(how),
        ctypes.c_size_t(ctypes.sizeof(how)),
    )
    if result < 0:
        raise FilesystemStorageError(_map_unix_errno(ctypes.get_errno()))
    return int(result)


def _identity(fd):
    info = os.fstat(fd)
    return [info.st_dev, info.st_ino]


def _resolve_macos_sip_root_rel(slash_fd: int, root_rel: str) -> str:
    if platform.system() != "Darwin":
        return root_rel
    first, sep, rest = root_rel.partition("/")
    expected_map = {
        "tmp": "private/tmp",
        "var": "private/var",
        "etc": "private/etc",
    }
    expected = expected_map.get(first)
    if expected is None:
        return root_rel
    try:
        st = os.stat(first, dir_fd=slash_fd, follow_symlinks=False)
        if not stat.S_ISLNK(st.st_mode) or st.st_uid != 0:
            return root_rel
        target = os.readlink(first, dir_fd=slash_fd)
    except OSError:
        return root_rel
    if target != expected:
        return root_rel
    return f"{expected}/{rest}" if sep else expected


def canonicalize_macos_sip_root(absolute_root: str) -> str:
    """Normalize only macOS's root-owned SIP symlinks (/tmp, /var, /etc -> /private/...)."""
    if platform.system() != "Darwin" or not isinstance(absolute_root, str):
        return absolute_root
    try:
        validate_absolute_root(absolute_root, platform_name="Darwin")
    except FilesystemStorageError:
        return absolute_root
    slash_fd = None
    try:
        slash_fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        resolved = _resolve_macos_sip_root_rel(
            slash_fd, absolute_root.removeprefix("/")
        )
        return f"/{resolved}"
    except OSError:
        return absolute_root
    finally:
        if slash_fd is not None:
            try:
                os.close(slash_fd)
            except OSError:
                pass


def _darwin_boot_session_uuid() -> str | None:
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        sysctlbyname = libc.sysctlbyname
        sysctlbyname.argtypes = [
            ctypes.c_char_p,
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_size_t),
            ctypes.c_void_p,
            ctypes.c_size_t,
        ]
        sysctlbyname.restype = ctypes.c_int
        buf = ctypes.create_string_buffer(64)
        size = ctypes.c_size_t(len(buf))
        if (
            sysctlbyname(
                b"kern.bootsessionuuid",
                buf,
                ctypes.byref(size),
                None,
                ctypes.c_size_t(0),
            )
            == 0
            and size.value > 0
        ):
            raw = (
                buf.raw[: size.value]
                .split(b"\x00", 1)[0]
                .decode("utf-8", errors="ignore")
                .strip()
            )
            if raw:
                return str(uuid.UUID(raw))
    except (OSError, ValueError, AttributeError):
        return None
    return None


def host_identity():
    native = _native_safe_root()
    if native is not None:
        return native.safe_root_host_identity()
    if platform.system() == "Darwin":
        boot_uuid = _darwin_boot_session_uuid()
        if boot_uuid is not None:
            return hashlib.sha256(boot_uuid.encode("ascii")).hexdigest()
        return None
    try:
        return hashlib.sha256(
            Path("/proc/sys/kernel/random/boot_id").read_bytes()
        ).hexdigest()
    except OSError:
        return None


class _NativeContentStream:
    """Read-only file-like adapter over ``yoao_native.SafeContentFile``."""

    def __init__(self, handle):
        self._handle = handle

    def read(self, size: int = -1) -> bytes:
        native = _native_safe_root()
        try:
            return self._handle.read(size)
        except Exception as exc:
            if native is not None and isinstance(exc, native.SafeRootError):
                raise _translate_native_error(exc) from None
            raise FilesystemStorageError("filesystem_unavailable") from None

    def fileno(self) -> int:
        fd = self._handle.fileno()
        if fd is None:
            raise OSError("native handle does not expose a POSIX file descriptor")
        return fd

    def close(self) -> None:
        return None


@contextmanager
def location_directory(spec, path="", *, expected_anchor=None):
    path = relative_path(path)
    native = _native_safe_root()
    if native is not None:
        handle = None
        try:
            handle = native.safe_root_open_directory(
                spec.root_handle,
                spec.absolute_root,
                spec.relative_base,
                spec.binding_revision,
                path,
                expected_anchor,
            )
            anchor = handle.anchor()
            yield handle.fileno(), anchor
        except Exception as exc:
            if isinstance(exc, native.SafeRootError):
                raise _translate_native_error(exc) from None
            raise
        finally:
            if handle is not None:
                close_registered(handle)
        return

    base = spec.relative_base
    root = spec.absolute_root
    if _is_windows_platform():
        raise FilesystemStorageError("safe_open_unsupported")
    handles = []
    try:
        handles.append(os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC))
        effective_root_rel = _resolve_macos_sip_root_rel(
            handles[0], root.removeprefix("/")
        )
        try:
            root_fd = _open_beneath(
                handles[0], effective_root_rel, directory=True, no_xdev=False
            )
        except FilesystemStorageError as exc:
            if exc.code in {"path_unavailable", "not_a_directory"}:
                exc.storage_fault_category = "root_unavailable"
            raise
        handles.append(root_fd)
        base_fd = _open_beneath(root_fd, base, directory=True)
        handles.append(base_fd)
        anchor = {
            "path_digest": hashlib.sha256(os.fsencode(root)).hexdigest(),
            "root": _identity(root_fd),
            "base": _identity(base_fd),
        }
        if expected_anchor is not None and anchor != expected_anchor:
            raise FilesystemStorageError("root_identity_changed")
        target_fd = _open_beneath(base_fd, path, directory=True)
        handles.append(target_fd)
        yield target_fd, anchor
    except OSError as exc:
        if getattr(exc, "storage_operation_unsettled", False):
            raise
        raise FilesystemStorageError("filesystem_unavailable") from None
    finally:
        _close_descriptors(reversed(handles))


def capture_anchor(spec):
    native = _native_safe_root()
    if native is not None:
        try:
            return native.safe_root_capture_anchor(
                spec.root_handle,
                spec.absolute_root,
                spec.relative_base,
                spec.binding_revision,
            )
        except Exception as exc:
            if isinstance(exc, native.SafeRootError):
                raise _translate_native_error(exc) from None
            raise
    with location_directory(spec) as (_, anchor):
        return anchor


def file_observation(info):
    return {
        "identity": [info.st_dev, info.st_ino],
        "size": info.st_size,
        "mode": info.st_mode,
        "mtime_ns": info.st_mtime_ns,
        "ctime_ns": info.st_ctime_ns,
    }


@contextmanager
def content_file(
    spec,
    source_path,
    path,
    *,
    expected_anchor,
    expected=None,
    expected_source_identity=None,
):
    """Keep the safe source directory and opened file pinned throughout copying."""
    path = relative_path(path)
    if not path:
        raise FilesystemStorageError("invalid_relative_path")
    source_path = relative_path(source_path)

    native = _native_safe_root()
    if native is not None:
        handle = None
        verified_closed = False
        try:
            try:
                handle = native.safe_root_open_content_file(
                    spec.root_handle,
                    spec.absolute_root,
                    spec.relative_base,
                    spec.binding_revision,
                    source_path,
                    path,
                    expected_anchor,
                    expected_source_identity,
                )
                observation = handle.observation()
            except Exception as exc:
                if isinstance(exc, native.SafeRootError):
                    raise _translate_native_error(exc) from None
                raise
            if expected and any(observation.get(k) != v for k, v in expected.items()):
                raise FilesystemStorageError("source_changed")
            stream = _NativeContentStream(handle)
            yield stream, observation
            try:
                handle.verify_and_close()
                verified_closed = True
            except Exception as exc:
                verified_closed = True
                if isinstance(exc, native.SafeRootError):
                    raise _translate_native_error(exc) from None
                raise mark_unsettled(exc)
        finally:
            if handle is not None and not verified_closed:
                close_registered(handle)
        return

    with location_directory(spec, source_path, expected_anchor=expected_anchor) as (
        parent,
        _,
    ):
        source_identity = _identity(parent)
        if (
            expected_source_identity is not None
            and source_identity != expected_source_identity
        ):
            raise FilesystemStorageError("directory_identity_changed")
        fd = _open_beneath(parent, path, directory=False)
        try:
            before = os.fstat(fd)
            if not stat.S_ISREG(before.st_mode):
                raise FilesystemStorageError("not_a_regular_file")
            fingerprint = file_observation(before)
            observation = {**fingerprint, "source_identity": source_identity}
            if expected and any(observation.get(k) != v for k, v in expected.items()):
                raise FilesystemStorageError("source_changed")
            with closing_registered(os.fdopen(fd, "rb", closefd=False)) as body:
                yield body, observation
            if file_observation(os.fstat(fd)) != fingerprint:
                raise FilesystemStorageError("source_changed")
            current = _open_beneath(parent, path, directory=False)
            try:
                if file_observation(os.fstat(current)) != fingerprint:
                    raise FilesystemStorageError("source_changed")
            finally:
                _close_descriptors([current])
            with location_directory(
                spec, source_path, expected_anchor=expected_anchor
            ) as (again, _):
                if _identity(again) != _identity(parent):
                    raise FilesystemStorageError("source_changed")
        finally:
            _close_descriptors([fd])


def scan_directory(spec, path, *, expected_anchor, expected_identity=None):
    """Capture one bounded directory; callers commit the whole manifest atomically."""
    path = relative_path(path)
    native = _native_safe_root()
    if native is not None:
        try:
            return native.safe_root_scan_directory(
                spec.root_handle,
                spec.absolute_root,
                spec.relative_base,
                spec.binding_revision,
                path,
                expected_anchor,
                expected_identity,
            )
        except Exception as exc:
            if isinstance(exc, native.SafeRootError):
                raise _translate_native_error(exc) from None
            raise

    with location_directory(spec, path, expected_anchor=expected_anchor) as (fd, _):
        before = os.fstat(fd)
        identity = [before.st_dev, before.st_ino]
        if expected_identity is not None and identity != expected_identity:
            raise FilesystemStorageError("directory_identity_changed")
        entries = []
        deadline = time.monotonic() + 2
        with closing_registered(os.scandir(fd)) as iterator:
            for entry in iterator:
                if len(entries) >= MAX_ENTRIES:
                    raise FilesystemStorageError("directory_too_large")
                if time.monotonic() > deadline:
                    raise FilesystemStorageError("directory_budget_exceeded")
                relative_path(entry.name)
                info = entry.stat(follow_symlinks=False)
                kind = (
                    "directory"
                    if stat.S_ISDIR(info.st_mode)
                    else "file"
                    if stat.S_ISREG(info.st_mode)
                    else "symlink"
                    if stat.S_ISLNK(info.st_mode)
                    else "special"
                )
                entries.append(
                    {
                        "name": entry.name,
                        "kind": kind,
                        "identity": [info.st_dev, info.st_ino],
                        "mode": info.st_mode,
                        "size": info.st_size,
                        "mtime_ns": info.st_mtime_ns,
                        "ctime_ns": info.st_ctime_ns,
                    }
                )
        after = os.fstat(fd)
        if (before.st_mtime_ns, before.st_ctime_ns) != (
            after.st_mtime_ns,
            after.st_ctime_ns,
        ):
            raise FilesystemStorageError("directory_changed")
        entries.sort(key=lambda item: item["name"])
        digest = hashlib.sha256(
            json.dumps([identity, entries], sort_keys=True, ensure_ascii=True).encode()
        ).hexdigest()
        if time.monotonic() > deadline:
            raise FilesystemStorageError("directory_budget_exceeded")
        return {"identity": identity, "digest": digest, "entries": entries}


def browse_directory(spec, path, *, expected_anchor, limit, after=None, snapshot=None):
    path = relative_path(path)
    native = _native_safe_root()
    if native is not None:
        try:
            return native.safe_root_browse_directory(
                spec.root_handle,
                spec.absolute_root,
                spec.relative_base,
                spec.binding_revision,
                path,
                expected_anchor,
                limit,
                after,
                snapshot,
            )
        except Exception as exc:
            if isinstance(exc, native.SafeRootError):
                raise _translate_native_error(exc) from None
            raise

    with location_directory(spec, path, expected_anchor=expected_anchor) as (fd, _):
        entries, raw, checked = [], [], 0
        deadline = time.monotonic() + 2
        with closing_registered(os.scandir(fd)) as iterator:
            for entry in iterator:
                try:
                    entry.name.encode("utf-8", errors="strict")
                except UnicodeError:
                    raise FilesystemStorageError("unsupported_path_encoding") from None
                checked += 1
                if checked > MAX_ENTRIES:
                    raise FilesystemStorageError("directory_too_large")
                if time.monotonic() > deadline:
                    raise FilesystemStorageError("directory_budget_exceeded")
                info = entry.stat(follow_symlinks=False)
                raw.append([entry.name, info.st_ino, info.st_mode, info.st_mtime_ns])
                if stat.S_ISDIR(info.st_mode):
                    entries.append(entry.name)
        digest = hashlib.sha256(
            json.dumps([_identity(fd), sorted(raw)], ensure_ascii=True).encode()
        ).hexdigest()
        if snapshot is not None and snapshot != digest:
            raise FilesystemStorageError("directory_changed")
        names = [name for name in sorted(entries) if after is None or name > after]
        return names[:limit], len(names) > limit, digest


def probe_directory(spec, sample_file=None, *, expected_anchor=None):
    native = _native_safe_root()
    if native is not None:
        try:
            return native.safe_root_probe_directory(
                spec.root_handle,
                spec.absolute_root,
                spec.relative_base,
                spec.binding_revision,
                sample_file,
                expected_anchor,
            )
        except Exception as exc:
            if isinstance(exc, native.SafeRootError):
                translated = _translate_native_error(exc)
                return {
                    "ok": False,
                    "code": translated.code,
                    "capabilities": {
                        "list": "unknown",
                        "read": "unknown",
                        "range": "unknown",
                        "write": "unsupported",
                        "delete": "unsupported",
                        "presign": "unsupported",
                    },
                    "anchor": None,
                }
            raise

    capabilities = {
        "list": "unknown",
        "read": "unknown",
        "range": "unknown",
        "write": "unsupported",
        "delete": "unsupported",
        "presign": "unsupported",
    }
    anchor = None
    try:
        with location_directory(spec, expected_anchor=expected_anchor) as (
            fd,
            anchor,
        ):
            browse_directory(spec, "", expected_anchor=anchor, limit=1)
            capabilities["list"] = "verified"
            if sample_file is not None:
                sample = relative_path(sample_file)
                if not sample:
                    raise FilesystemStorageError("sample_file_required")
                file_fd = _open_beneath(fd, sample, directory=False)
                try:
                    if not stat.S_ISREG(os.fstat(file_fd).st_mode):
                        raise FilesystemStorageError("not_a_regular_file")
                    os.read(file_fd, 16)
                    capabilities["read"] = "verified"
                    os.pread(file_fd, 16, 1)
                    capabilities["range"] = "verified"
                finally:
                    _close_descriptors([file_fd])
        return {
            "ok": True,
            "code": "ok",
            "capabilities": capabilities,
            "anchor": anchor,
            "host_id": host_identity(),
        }
    except FilesystemStorageError as exc:
        if getattr(exc, "storage_operation_unsettled", False):
            raise
        return {
            "ok": False,
            "code": exc.code,
            "capabilities": capabilities,
            "anchor": anchor,
        }
