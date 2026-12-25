"""Read-only controlled roots backed by yoao-filesystem-read and dynamic host grants."""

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
from app.services import folder_grants

__all__ = [
    "MAX_ENTRIES",
    "FilesystemStorageError",
    "assert_grant_active",
    "browse_directory",
    "capture_anchor",
    "configured_root_handles",
    "configured_root_revisions",
    "content_file",
    "file_observation",
    "host_identity",
    "location_directory",
    "probe_directory",
    "relative_path",
    "scan_directory",
]


def configured_root_revisions() -> dict[str, int]:
    """Return all currently readable root handles and their active binding revisions.

    Static roots (``STORAGE_FILESYSTEM_ROOTS``) keep revision 1; dynamic host grants
    advertise their current monotonic ``grant_revision`` (never host paths).
    """
    revisions: dict[str, int] = {
        handle: 1 for handle in settings.storage_filesystem_roots.keys()
    }
    try:
        dynamic_all = folder_grants.load_grants()
    except FilesystemStorageError:
        dynamic_all = {}
    for handle, grant in dynamic_all.items():
        if grant.is_active and not folder_grants.is_revocation_draining(
            handle, grant.grant_revision
        ):
            revisions[handle] = grant.grant_revision
        else:
            revisions.pop(handle, None)
    return revisions


def configured_root_handles() -> list[str]:
    return sorted(configured_root_revisions().keys())


def config_grant_revision(config) -> int | None:
    """Read the persisted dynamic root revision from a location config dict."""
    if not isinstance(config, dict):
        return None
    value = config.get("root_revision")
    if value is None:
        value = config.get("grant_revision")
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _resolve_root(config) -> tuple[RootSpec, folder_grants.DynamicGrant | None]:
    base = relative_path(config.get("relative_path", ""))
    handle = config["root_handle"]
    expected_revision = config_grant_revision(config)
    dynamic = folder_grants.resolve_active_grant(
        handle, expected_revision=expected_revision
    )
    if dynamic is not None:
        return (
            RootSpec(
                root_handle=handle,
                absolute_root=dynamic.canonical_root,
                relative_base=base,
                binding_revision=dynamic.grant_revision,
            ),
            dynamic,
        )
    root = settings.storage_filesystem_roots.get(handle)
    if root is None:
        raise FilesystemStorageError("root_not_configured")
    if expected_revision is not None and expected_revision != 1:
        raise FilesystemStorageError("root_revision_changed")
    return RootSpec(root_handle=handle, absolute_root=root, relative_base=base), None


def _root_spec(config) -> RootSpec:
    spec, _ = _resolve_root(config)
    return spec


def assert_grant_active(config) -> int | None:
    """Verify that a dynamic root grant (if any) is still active at its pinned revision."""
    if not isinstance(config, dict) or "root_handle" not in config:
        return None
    _, dynamic = _resolve_root(config)
    return dynamic.grant_revision if dynamic is not None else None


def _verify_dynamic_root_anchor(
    dynamic: folder_grants.DynamicGrant, anchor: dict
) -> None:
    if anchor.get("path_digest") != dynamic.anchor.get("path_digest") or anchor.get(
        "root"
    ) != dynamic.anchor.get("root"):
        raise FilesystemStorageError("root_identity_changed")


@contextmanager
def location_directory(config, path="", *, expected_anchor=None):
    path = relative_path(path)
    spec, dynamic = _resolve_root(config)
    if dynamic is None:
        with _location_directory(spec, path, expected_anchor=expected_anchor) as result:
            yield result
        return
    with folder_grants.track_active_read(dynamic.root_handle, dynamic.grant_revision):
        with _location_directory(spec, path, expected_anchor=expected_anchor) as (
            fd,
            anchor,
        ):
            _verify_dynamic_root_anchor(dynamic, anchor)
            yield fd, anchor


def capture_anchor(config):
    spec, dynamic = _resolve_root(config)
    if dynamic is None:
        return _capture_anchor(spec)
    with folder_grants.track_active_read(dynamic.root_handle, dynamic.grant_revision):
        anchor = _capture_anchor(spec)
        _verify_dynamic_root_anchor(dynamic, anchor)
        return anchor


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
    spec, dynamic = _resolve_root(config)
    if dynamic is None:
        with _content_file(
            spec,
            source_path,
            path,
            expected_anchor=expected_anchor,
            expected=expected,
            expected_source_identity=expected_source_identity,
        ) as result:
            yield result
        return
    if expected_anchor is not None:
        _verify_dynamic_root_anchor(dynamic, expected_anchor)
    with folder_grants.track_active_read(
        dynamic.root_handle, dynamic.grant_revision
    ) as token:
        with _content_file(
            spec,
            source_path,
            path,
            expected_anchor=expected_anchor,
            expected=expected,
            expected_source_identity=expected_source_identity,
        ) as (body, observation):
            token.assert_still_authorized()
            yield body, observation
            token.assert_still_authorized()


def scan_directory(config, path, *, expected_anchor, expected_identity=None):
    """Capture one bounded directory; callers commit the whole manifest atomically."""
    path = relative_path(path)
    spec, dynamic = _resolve_root(config)
    if dynamic is None:
        return _scan_directory(
            spec,
            path,
            expected_anchor=expected_anchor,
            expected_identity=expected_identity,
        )
    if expected_anchor is not None:
        _verify_dynamic_root_anchor(dynamic, expected_anchor)
    with folder_grants.track_active_read(dynamic.root_handle, dynamic.grant_revision):
        return _scan_directory(
            spec,
            path,
            expected_anchor=expected_anchor,
            expected_identity=expected_identity,
        )


def browse_directory(
    config, path, *, expected_anchor, limit, after=None, snapshot=None
):
    path = relative_path(path)
    spec, dynamic = _resolve_root(config)
    if dynamic is None:
        return _browse_directory(
            spec,
            path,
            expected_anchor=expected_anchor,
            limit=limit,
            after=after,
            snapshot=snapshot,
        )
    if expected_anchor is not None:
        _verify_dynamic_root_anchor(dynamic, expected_anchor)
    with folder_grants.track_active_read(dynamic.root_handle, dynamic.grant_revision):
        return _browse_directory(
            spec,
            path,
            expected_anchor=expected_anchor,
            limit=limit,
            after=after,
            snapshot=snapshot,
        )


def probe_directory(config, sample_file=None, *, expected_anchor=None):
    try:
        spec, dynamic = _resolve_root(config)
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
    if dynamic is None:
        return _probe_directory(spec, sample_file, expected_anchor=expected_anchor)
    try:
        with folder_grants.track_active_read(
            dynamic.root_handle, dynamic.grant_revision
        ):
            report = _probe_directory(
                spec, sample_file, expected_anchor=expected_anchor
            )
            if report.get("ok") and report.get("anchor") is not None:
                _verify_dynamic_root_anchor(dynamic, report["anchor"])
            report["grant_revision"] = dynamic.grant_revision
            return report
    except FilesystemStorageError as exc:
        if getattr(exc, "storage_operation_unsettled", False):
            raise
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
