"""Read-only controlled Linux roots backed by yoao-filesystem-read."""

from __future__ import annotations

from contextlib import contextmanager

from yoao_filesystem_read import (
    MAX_ENTRIES,
    FilesystemStorageError,
    RootSpec,
    browse_directory as _browse_directory,
    capture_anchor as _capture_anchor,
    content_file as _content_file,
    file_observation,
    host_identity,
    location_directory as _location_directory,
    probe_directory as _probe_directory,
    relative_path,
    scan_directory as _scan_directory,
)

from app.config import settings

__all__ = [
    "MAX_ENTRIES",
    "FilesystemStorageError",
    "browse_directory",
    "capture_anchor",
    "content_file",
    "file_observation",
    "host_identity",
    "location_directory",
    "probe_directory",
    "relative_path",
    "scan_directory",
]


def _root_spec(config) -> RootSpec:
    base = relative_path(config.get("relative_path", ""))
    handle = config["root_handle"]
    root = settings.storage_filesystem_roots.get(handle)
    if root is None:
        raise FilesystemStorageError("root_not_configured")
    return RootSpec(root_handle=handle, absolute_root=root, relative_base=base)


@contextmanager
def location_directory(config, path="", *, expected_anchor=None):
    path = relative_path(path)
    with _location_directory(
        _root_spec(config), path, expected_anchor=expected_anchor
    ) as result:
        yield result


def capture_anchor(config):
    return _capture_anchor(_root_spec(config))


@contextmanager
def content_file(
    config,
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
    with _content_file(
        _root_spec(config),
        source_path,
        path,
        expected_anchor=expected_anchor,
        expected=expected,
        expected_source_identity=expected_source_identity,
    ) as result:
        yield result


def scan_directory(config, path, *, expected_anchor, expected_identity=None):
    """Capture one bounded directory; callers commit the whole manifest atomically."""
    path = relative_path(path)
    return _scan_directory(
        _root_spec(config),
        path,
        expected_anchor=expected_anchor,
        expected_identity=expected_identity,
    )


def browse_directory(
    config, path, *, expected_anchor, limit, after=None, snapshot=None
):
    path = relative_path(path)
    return _browse_directory(
        _root_spec(config),
        path,
        expected_anchor=expected_anchor,
        limit=limit,
        after=after,
        snapshot=snapshot,
    )


def probe_directory(config, sample_file=None, *, expected_anchor=None):
    try:
        spec = _root_spec(config)
    except FilesystemStorageError as exc:
        return {
            "ok": False,
            "code": exc.code,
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
    return _probe_directory(spec, sample_file, expected_anchor=expected_anchor)
