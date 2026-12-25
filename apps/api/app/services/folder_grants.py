"""Host-owned dynamic folder grants, revision fencing, and revocation drain.

The host (``yoao-host grants ...``) owns canonical root paths, system authorization
state, captured anchors, opaque ``root_handle``s, and monotonically increasing
``grant_revision``s in a private JSON registry file. Raw file descriptors are
never persisted.

API, Scan Workers, and readers read the registry dynamically (stat-keyed cache,
atomic replacement observed immediately without restarting or editing env vars),
re-verify the active revision & anchor before and after physical I/O, and drain
in-flight reads on revocation.
"""

from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
import json
import os
from pathlib import Path
import threading
import time
from typing import Callable
import uuid

from yoao_filesystem_read import (
    FilesystemStorageError,
    RootSpec,
    canonicalize_macos_sip_root,
    capture_anchor,
)
from yoao_inference_contract import os_primitives

from app.config import settings

GRANTS_SCHEMA_VERSION = 1
GRANTS_LOCK_SUFFIX = ".lock"


@dataclass(frozen=True, slots=True)
class DynamicGrant:
    root_handle: str
    canonical_root: str
    grant_revision: int
    status: str
    system_auth_state: str
    anchor: dict
    pause_reason: str | None = None
    label: str | None = None
    revoked_at_unix_ms: int | None = None

    @property
    def is_active(self) -> bool:
        return self.status == "active" and self.system_auth_state == "authorized"


@dataclass(slots=True)
class ActiveReadToken:
    root_handle: str
    grant_revision: int
    stop_event: threading.Event
    registry_path: Path | None
    _closed: bool = False

    def assert_still_authorized(self) -> None:
        if self.stop_event.is_set():
            raise FilesystemStorageError("root_grant_revoked")
        resolve_active_grant(
            self.root_handle,
            expected_revision=self.grant_revision,
            registry_path=self.registry_path,
        )


_cache_lock = threading.Lock()
_cached_key: tuple[str, int, int, int, int] | None = None
_cached_grants: dict[str, DynamicGrant] = {}

_reads_cond = threading.Condition(threading.Lock())
_active_reads: dict[tuple[str, int], list[ActiveReadToken]] = {}
_draining_barriers: set[tuple[str, int]] = set()
_revocation_listeners: list[Callable[[str, int], None]] = []
_listeners_lock = threading.Lock()


def register_revocation_listener(callback: Callable[[str, int], None]) -> None:
    """Register an in-process cache/grant invalidation hook invoked on revocation."""
    with _listeners_lock:
        if callback not in _revocation_listeners:
            _revocation_listeners.append(callback)


def _notify_revocation_listeners(root_handle: str, previous_revision: int) -> None:
    with _listeners_lock:
        listeners = list(_revocation_listeners)
    for callback in listeners:
        try:
            callback(root_handle, previous_revision)
        except Exception:
            pass


def _resolve_registry_path(registry_path: str | Path | None = None) -> Path | None:
    raw = (
        registry_path
        if registry_path is not None
        else settings.storage_dynamic_grants_file
    )
    if not raw:
        return None
    return Path(raw)


def _invalidate_cache() -> None:
    global _cached_key, _cached_grants
    with _cache_lock:
        _cached_key = None
        _cached_grants = {}


def _parse_grant(handle: str, raw: dict) -> DynamicGrant | None:
    if not isinstance(raw, dict):
        return None
    canonical_root = raw.get("canonical_root")
    rev = raw.get("grant_revision")
    status = raw.get("status")
    auth_state = raw.get("system_auth_state")
    anchor = raw.get("anchor")
    if (
        not isinstance(canonical_root, str)
        or type(rev) is not int
        or rev < 1
        or not isinstance(status, str)
        or not isinstance(auth_state, str)
        or not isinstance(anchor, dict)
    ):
        return None
    return DynamicGrant(
        root_handle=handle,
        canonical_root=canonical_root,
        grant_revision=rev,
        status=status,
        system_auth_state=auth_state,
        anchor=dict(anchor),
        pause_reason=raw.get("pause_reason")
        if isinstance(raw.get("pause_reason"), str)
        else None,
        label=raw.get("label") if isinstance(raw.get("label"), str) else None,
        revoked_at_unix_ms=raw.get("revoked_at_unix_ms")
        if isinstance(raw.get("revoked_at_unix_ms"), int)
        else None,
    )


def load_grants(
    registry_path: str | Path | None = None,
) -> dict[str, DynamicGrant]:
    """Load persisted host grants dynamically without restart; stat-cached per inode/mtime."""
    global _cached_key, _cached_grants
    path = _resolve_registry_path(registry_path)
    if path is None:
        return {}
    try:
        st = path.lstat()
    except FileNotFoundError:
        return {}
    except OSError:
        raise FilesystemStorageError("grant_registry_unavailable") from None

    if os.path.islink(path):
        raise FilesystemStorageError("grant_registry_invalid")

    key = (str(path), st.st_dev, st.st_ino, st.st_mtime_ns, st.st_size)
    with _cache_lock:
        if _cached_key == key:
            return dict(_cached_grants)

    try:
        os_primitives.check_private_path(path, expect_dir=False)
    except PermissionError:
        raise FilesystemStorageError("grant_registry_invalid") from None
    except OSError:
        raise FilesystemStorageError("grant_registry_unavailable") from None

    try:
        raw = json.loads(path.read_bytes().decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError):
        raise FilesystemStorageError("grant_registry_invalid") from None

    if not isinstance(raw, dict) or raw.get("schema_version") != GRANTS_SCHEMA_VERSION:
        raise FilesystemStorageError("grant_registry_invalid")

    grants_raw = raw.get("grants")
    if not isinstance(grants_raw, dict):
        raise FilesystemStorageError("grant_registry_invalid")

    parsed: dict[str, DynamicGrant] = {}
    for handle, entry in grants_raw.items():
        if not isinstance(handle, str):
            continue
        item = _parse_grant(handle, entry)
        if item is not None:
            parsed[handle] = item

    with _cache_lock:
        _cached_key = key
        _cached_grants = parsed
    return dict(parsed)


def active_grant_revisions(
    registry_path: str | Path | None = None,
) -> dict[str, int]:
    """Return opaque handle -> grant_revision for currently active dynamic grants."""
    grants = load_grants(registry_path)
    out: dict[str, int] = {}
    for handle, grant in grants.items():
        if not grant.is_active:
            continue
        with _reads_cond:
            if (handle, grant.grant_revision) in _draining_barriers:
                continue
        out[handle] = grant.grant_revision
    return out


def resolve_active_grant(
    root_handle: str,
    *,
    expected_revision: int | None = None,
    registry_path: str | Path | None = None,
) -> DynamicGrant | None:
    """Return the active dynamic grant if present, or None if not managed dynamically.

    Raises explicit ``FilesystemStorageError`` codes if the grant exists but is
    revoked, paused (offline / anchor mismatch / auth required), draining, or
    has a mismatched revision.
    """
    grants = load_grants(registry_path)
    grant = grants.get(root_handle)
    if grant is None:
        return None
    if grant.status == "revoked" or grant.system_auth_state == "revoked":
        raise FilesystemStorageError("root_grant_revoked")
    if grant.status == "paused_anchor_mismatch":
        raise FilesystemStorageError("root_identity_changed")
    if grant.status == "paused_offline":
        err = FilesystemStorageError("root_unavailable")
        err.storage_fault_category = "root_unavailable"
        raise err
    if (
        grant.status == "paused_auth_required"
        or grant.system_auth_state != "authorized"
    ):
        raise FilesystemStorageError("root_authorization_required")
    if expected_revision is not None and grant.grant_revision != expected_revision:
        raise FilesystemStorageError("root_revision_changed")
    with _reads_cond:
        if (root_handle, grant.grant_revision) in _draining_barriers:
            raise FilesystemStorageError("root_grant_revoked")
    return grant


def is_revocation_draining(root_handle: str, grant_revision: int) -> bool:
    with _reads_cond:
        return (root_handle, grant_revision) in _draining_barriers


def active_read_count(root_handle: str, grant_revision: int | None = None) -> int:
    with _reads_cond:
        if grant_revision is not None:
            return len(_active_reads.get((root_handle, grant_revision), ()))
        return sum(
            len(tokens)
            for (handle, _), tokens in _active_reads.items()
            if handle == root_handle
        )


@contextmanager
def track_active_read(
    root_handle: str,
    grant_revision: int,
    *,
    registry_path: str | Path | None = None,
):
    """Pin an in-flight physical read to (root_handle, grant_revision) for revocation drain."""
    resolved_path = _resolve_registry_path(registry_path)
    key = (root_handle, grant_revision)
    token = ActiveReadToken(
        root_handle=root_handle,
        grant_revision=grant_revision,
        stop_event=threading.Event(),
        registry_path=resolved_path,
    )
    with _reads_cond:
        if key in _draining_barriers:
            raise FilesystemStorageError("root_grant_revoked")
        _active_reads.setdefault(key, []).append(token)
    try:
        token.assert_still_authorized()
        yield token
        token.assert_still_authorized()
    finally:
        token._closed = True
        with _reads_cond:
            bucket = _active_reads.get(key)
            if bucket is not None:
                try:
                    bucket.remove(token)
                except ValueError:
                    pass
                if not bucket:
                    _active_reads.pop(key, None)
            _reads_cond.notify_all()


def _lock_path_for(registry_path: Path) -> Path:
    if registry_path.name == "folder-grants.json":
        return registry_path.with_name("folder-grants.lock")
    return registry_path.with_name(registry_path.name + GRANTS_LOCK_SUFFIX)


def _now_unix_ms() -> int:
    return int(time.time() * 1000)


def _load_raw_unlocked(registry_path: Path) -> dict:
    if not registry_path.exists():
        return {
            "schema_version": GRANTS_SCHEMA_VERSION,
            "registry_revision": 0,
            "updated_at_unix_ms": _now_unix_ms(),
            "grants": {},
        }
    os_primitives.check_private_path(registry_path, expect_dir=False)
    data = json.loads(registry_path.read_bytes().decode("utf-8"))
    if (
        not isinstance(data, dict)
        or data.get("schema_version") != GRANTS_SCHEMA_VERSION
    ):
        raise FilesystemStorageError("grant_registry_invalid")
    return data


def _save_raw_unlocked(registry_path: Path, data: dict) -> None:
    os_primitives.ensure_private_dir(registry_path.parent)
    data["registry_revision"] = int(data.get("registry_revision", 0)) + 1
    data["updated_at_unix_ms"] = _now_unix_ms()
    payload = (json.dumps(data, indent=2, sort_keys=True) + "\n").encode("utf-8")
    os_primitives.atomic_write_bytes(registry_path, payload, private=True)
    _invalidate_cache()


def grant_folder(
    absolute_root: str,
    *,
    root_handle: str | None = None,
    label: str | None = None,
    system_auth_token_id: str | None = None,
    registry_path: str | Path | None = None,
) -> DynamicGrant:
    """Authorize a local folder, capture its live anchor, and persist atomically."""
    path = _resolve_registry_path(registry_path)
    if path is None:
        raise FilesystemStorageError("grant_registry_not_configured")
    os_primitives.ensure_private_dir(path.parent)
    handle = root_handle or f"root_{uuid.uuid4().hex[:16]}"
    with os_primitives.acquire_file_lock(_lock_path_for(path), exclusive=True):
        data = _load_raw_unlocked(path)
        grants = data.setdefault("grants", {})
        existing = grants.get(handle)
        next_rev = int(existing["grant_revision"]) + 1 if existing else 1
        normalized_root = canonicalize_macos_sip_root(absolute_root)
        spec = RootSpec(handle, normalized_root, "", next_rev)
        anchor = capture_anchor(spec)
        now = _now_unix_ms()
        history = list(existing.get("history", [])) if existing else []
        history.append(
            {
                "grant_revision": next_rev,
                "action": "granted" if next_rev == 1 else "regranted",
                "at_unix_ms": now,
            }
        )
        record = {
            "root_handle": handle,
            "canonical_root": spec.absolute_root,
            "grant_revision": next_rev,
            "status": "active",
            "system_auth_state": "authorized",
            "system_auth_token_id": system_auth_token_id,
            "anchor": anchor,
            "label": label
            if label is not None
            else (existing.get("label") if existing else None),
            "granted_at_unix_ms": existing["granted_at_unix_ms"] if existing else now,
            "updated_at_unix_ms": now,
            "revoked_at_unix_ms": None,
            "pause_reason": None,
            "history": history,
        }
        grants[handle] = record
        _save_raw_unlocked(path, data)
    return _parse_grant(handle, record)  # type: ignore[return-value]


def relocate_folder(
    root_handle: str,
    new_absolute_root: str,
    *,
    system_auth_token_id: str | None = None,
    registry_path: str | Path | None = None,
) -> DynamicGrant:
    """Relocate a dynamic grant to a new root, capture its anchor, and bump grant_revision."""
    path = _resolve_registry_path(registry_path)
    if path is None:
        raise FilesystemStorageError("grant_registry_not_configured")
    os_primitives.ensure_private_dir(path.parent)
    old_rev = None
    with os_primitives.acquire_file_lock(_lock_path_for(path), exclusive=True):
        data = _load_raw_unlocked(path)
        grants = data.setdefault("grants", {})
        existing = grants.get(root_handle)
        if existing is None:
            raise FilesystemStorageError("root_not_configured")
        old_rev = int(existing["grant_revision"])
        next_rev = old_rev + 1
        normalized_root = canonicalize_macos_sip_root(new_absolute_root)
        spec = RootSpec(root_handle, normalized_root, "", next_rev)
        anchor = capture_anchor(spec)
        now = _now_unix_ms()
        history = list(existing.get("history", []))
        history.append(
            {
                "grant_revision": next_rev,
                "action": "relocated",
                "at_unix_ms": now,
            }
        )
        record = {
            **existing,
            "canonical_root": spec.absolute_root,
            "grant_revision": next_rev,
            "status": "active",
            "system_auth_state": "authorized",
            "system_auth_token_id": system_auth_token_id
            or existing.get("system_auth_token_id"),
            "anchor": anchor,
            "updated_at_unix_ms": now,
            "revoked_at_unix_ms": None,
            "pause_reason": None,
            "history": history,
        }
        grants[root_handle] = record
        _save_raw_unlocked(path, data)
    if old_rev is not None:
        _notify_revocation_listeners(root_handle, old_rev)
    return _parse_grant(root_handle, record)  # type: ignore[return-value]


def revoke_and_drain(
    root_handle: str,
    *,
    registry_path: str | Path | None = None,
    drain_timeout_seconds: float = 5.0,
) -> dict:
    """Revoke a grant, cancel in-flight readers, invalidate caches, and wait for drain.

    If active reads fail to settle before ``drain_timeout_seconds``, the revocation
    barrier stays armed and ``drained`` is returned as ``False``.
    """
    path = _resolve_registry_path(registry_path)
    if path is None:
        raise FilesystemStorageError("grant_registry_not_configured")
    os_primitives.ensure_private_dir(path.parent)
    with os_primitives.acquire_file_lock(_lock_path_for(path), exclusive=True):
        data = _load_raw_unlocked(path)
        grants = data.setdefault("grants", {})
        existing = grants.get(root_handle)
        if existing is None:
            raise FilesystemStorageError("root_not_configured")
        old_rev = int(existing["grant_revision"])
        next_rev = old_rev + 1
        now = _now_unix_ms()
        history = list(existing.get("history", []))
        history.append(
            {
                "grant_revision": next_rev,
                "action": "revoked",
                "at_unix_ms": now,
            }
        )
        record = {
            **existing,
            "grant_revision": next_rev,
            "status": "revoked",
            "system_auth_state": "revoked",
            "system_auth_token_id": None,
            "updated_at_unix_ms": now,
            "revoked_at_unix_ms": now,
            "pause_reason": "root_grant_revoked",
            "history": history,
        }
        grants[root_handle] = record
        _save_raw_unlocked(path, data)

    barrier_keys: list[tuple[str, int]] = []
    with _reads_cond:
        for key, tokens in list(_active_reads.items()):
            if key[0] == root_handle and key[1] <= old_rev:
                _draining_barriers.add(key)
                barrier_keys.append(key)
                for token in tokens:
                    token.stop_event.set()
        _draining_barriers.add((root_handle, old_rev))
        if (root_handle, old_rev) not in barrier_keys:
            barrier_keys.append((root_handle, old_rev))

    _notify_revocation_listeners(root_handle, old_rev)

    deadline = time.monotonic() + max(0.0, drain_timeout_seconds)
    with _reads_cond:
        while True:
            remaining = sum(len(_active_reads.get(k, ())) for k in barrier_keys)
            if remaining == 0:
                for k in barrier_keys:
                    _draining_barriers.discard(k)
                drained = True
                break
            wait_for = deadline - time.monotonic()
            if wait_for <= 0:
                drained = False
                break
            _reads_cond.wait(timeout=min(wait_for, 0.05))

    return {
        "root_handle": root_handle,
        "previous_revision": old_rev,
        "grant_revision": next_rev,
        "drained": drained,
        "remaining_readers": remaining,
    }


def reverify_grants(
    *,
    root_handle: str | None = None,
    registry_path: str | Path | None = None,
) -> dict:
    """Re-verify persisted dynamic grants against live filesystem anchors.

    Never silently claims a same-named replaced directory or treats an offline
    volume / missing directory as an empty dataset.
    """
    path = _resolve_registry_path(registry_path)
    if path is None:
        raise FilesystemStorageError("grant_registry_not_configured")
    os_primitives.ensure_private_dir(path.parent)
    with os_primitives.acquire_file_lock(_lock_path_for(path), exclusive=True):
        data = _load_raw_unlocked(path)
        grants = data.setdefault("grants", {})
        targets = [root_handle] if root_handle is not None else sorted(grants.keys())
        if root_handle is not None and root_handle not in grants:
            raise FilesystemStorageError("root_not_configured")
        results = []
        changed = False
        now = _now_unix_ms()
        for handle in targets:
            rec = grants[handle]
            prev = rec["status"]
            if rec["status"] == "revoked" or rec["system_auth_state"] == "revoked":
                results.append(
                    {
                        "root_handle": handle,
                        "grant_revision": rec["grant_revision"],
                        "previous_status": prev,
                        "status": "revoked",
                        "pause_reason": "root_grant_revoked",
                        "ok": False,
                    }
                )
                continue
            if rec["system_auth_state"] != "authorized":
                rec["status"] = "paused_auth_required"
                rec["pause_reason"] = "root_authorization_required"
                if rec["status"] != prev:
                    rec["updated_at_unix_ms"] = now
                    changed = True
                results.append(
                    {
                        "root_handle": handle,
                        "grant_revision": rec["grant_revision"],
                        "previous_status": prev,
                        "status": rec["status"],
                        "pause_reason": rec["pause_reason"],
                        "ok": False,
                    }
                )
                continue
            try:
                spec = RootSpec(
                    handle, rec["canonical_root"], "", int(rec["grant_revision"])
                )
                live_anchor = capture_anchor(spec)
            except FilesystemStorageError as exc:
                status = (
                    "paused_anchor_mismatch"
                    if exc.code == "symlink_rejected"
                    else "paused_offline"
                )
                rec["status"] = status
                rec["pause_reason"] = exc.code
                if rec["status"] != prev:
                    rec["updated_at_unix_ms"] = now
                    changed = True
                results.append(
                    {
                        "root_handle": handle,
                        "grant_revision": rec["grant_revision"],
                        "previous_status": prev,
                        "status": status,
                        "pause_reason": exc.code,
                        "ok": False,
                    }
                )
                continue

            if live_anchor != rec["anchor"]:
                rec["status"] = "paused_anchor_mismatch"
                rec["pause_reason"] = "root_identity_changed"
                if rec["status"] != prev:
                    rec["updated_at_unix_ms"] = now
                    changed = True
                results.append(
                    {
                        "root_handle": handle,
                        "grant_revision": rec["grant_revision"],
                        "previous_status": prev,
                        "status": "paused_anchor_mismatch",
                        "pause_reason": "root_identity_changed",
                        "ok": False,
                    }
                )
            else:
                rec["status"] = "active"
                rec["pause_reason"] = None
                if rec["status"] != prev:
                    rec["updated_at_unix_ms"] = now
                    changed = True
                results.append(
                    {
                        "root_handle": handle,
                        "grant_revision": rec["grant_revision"],
                        "previous_status": prev,
                        "status": "active",
                        "pause_reason": None,
                        "ok": True,
                    }
                )
        if changed:
            _save_raw_unlocked(path, data)
        return {
            "ok": all(item["ok"] for item in results),
            "registry_revision": data.get("registry_revision", 0),
            "results": results,
        }
