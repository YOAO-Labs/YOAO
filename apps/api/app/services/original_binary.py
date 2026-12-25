"""Authenticated complete managed-original downloads with frozen ownership.

Routes own HTTP serialization. Physical capture and response ownership stay in
original_binary_response; this module owns current authority and source checks.
"""

from collections import OrderedDict
from contextlib import asynccontextmanager
from dataclasses import dataclass, field, replace
import threading
import time
from typing import Literal
import uuid

from fastapi import HTTPException

from app.services import original_content_access as access
from app.services import fixture_original_read, original_sources, storage_access
from app.services.content_snapshot import ContentError


@dataclass(frozen=True)
class Resource:
    kind: Literal["task", "item", "camera"]
    task_id: uuid.UUID | None = None
    dataset_id: uuid.UUID | None = None
    item_id: uuid.UUID | None = None
    link_id: uuid.UUID | None = None

    def __post_init__(self):
        required = {
            "task": ("task_id",),
            "item": ("dataset_id", "item_id"),
            "camera": ("task_id", "link_id"),
        }.get(self.kind)
        if required is None or any(
            (not isinstance(getattr(self, name), uuid.UUID))
            if name in required
            else getattr(self, name) is not None
            for name in ("task_id", "dataset_id", "item_id", "link_id")
        ):
            raise ContentError("original_resource_invalid", 422)

    @property
    def scope(self):
        return "datasets:read" if self.kind == "item" else "tasks:read"


async def _credentials(db, actor, request, api_key_id):
    if request is None:
        raise HTTPException(403, {"code": "content_authority_revoked"})
    proof = await access.capture_credentials(db, actor, request)
    if proof is None:
        raise HTTPException(403, {"code": "content_authority_revoked"})
    if api_key_id is not None:
        try:
            matches = uuid.UUID(str(api_key_id)) == proof.key_id
        except (ValueError, TypeError, AttributeError):
            matches = False
        if not matches:
            raise HTTPException(403, {"code": "api_key_authority_revoked"})
    return proof


async def _source(db, resource, actor):
    with db.no_autoflush:
        if resource.kind == "item":
            dataset_id = await access.managed_dataset(
                db, resource.item_id, actor, lock=True
            )
            if dataset_id != resource.dataset_id:
                raise HTTPException(404, "Dataset item not found")
            source = await original_sources.resolve_item(
                db, resource.item_id, lock=True
            )
            if source.item_facts.dataset_id != resource.dataset_id:
                raise ContentError("content_binding_changed")
        else:
            await access.visible_task(
                db, resource.task_id, actor, lock=True, wait_for_task=True
            )
            source = await (
                original_sources.resolve_task_link(
                    db,
                    resource.task_id,
                    resource.link_id,
                    lock=True,
                    wait_for_task=True,
                )
                if resource.kind == "camera"
                else original_sources.resolve_task(
                    db,
                    resource.task_id,
                    lock=True,
                    wait_for_item=True,
                    wait_for_task=True,
                )
            )
    if source.bucket is None:
        from app.services.dataset_reference_binding import reference_binding_state
        from app.services.reference_keys import is_reference

        if not is_reference(source.object_key):
            raise ContentError("reference_requires_verified_content")
        state = await reference_binding_state(
            db,
            source.item_id,
            link_id=resource.link_id if resource.kind == "camera" else None,
        )
        if source.media_type == "video":
            source = state.pin_original(source)
    return source


async def _current(db, resource, proof):
    actor, key = await access.actor_and_key(
        db, proof.actor_id, proof.key_id, resource.scope, proof
    )
    return await _source(db, resource, actor), key


@dataclass(frozen=True)
class _PlaybackReadGrant:
    source: original_sources.OriginalSource
    location_id: uuid.UUID
    maintenance_revision: int
    expires_at: float
    root_handle: str | None = None
    grant_revision: int | None = None


_GRANT_TTL_SECONDS = 30.0
_GRANT_MAX_ENTRIES = 2048
_GRANT_MAX_BYTES = 4 * 1024 * 1024
_grants_lock = threading.Lock()
_grants: OrderedDict[tuple, _PlaybackReadGrant] = OrderedDict()


def invalidate_read_grants_for_root(
    root_handle: str, previous_revision: int | None = None
) -> int:
    """Immediately evict cached playback read grants bound to a revoked dynamic root."""
    removed = 0
    with _grants_lock:
        for key in list(_grants.keys()):
            grant = _grants[key]
            if grant.root_handle == root_handle and (
                previous_revision is None
                or grant.grant_revision is None
                or grant.grant_revision <= previous_revision
            ):
                _grants.pop(key, None)
                removed += 1
    return removed


def _register_grant_invalidation_hook() -> None:
    from app.services import folder_grants

    folder_grants.register_revocation_listener(invalidate_read_grants_for_root)


_register_grant_invalidation_hook()


def _grant_key(actor_id, resource: Resource, content_id, sha256) -> tuple:
    return (
        actor_id,
        resource.kind,
        resource.task_id,
        resource.dataset_id,
        resource.item_id,
        resource.link_id,
        content_id,
        sha256,
    )


def _record_read_grant(
    actor_id, resource: Resource, source: original_sources.OriginalSource
) -> None:
    if (
        source.bucket is None
        or source.location_id is None
        or source.maintenance_revision is None
        or not (0 < source.size_bytes <= _GRANT_MAX_BYTES)
    ):
        return
    key = _grant_key(actor_id, resource, source.content_id, source.sha256)
    grant = _PlaybackReadGrant(
        source=source,
        location_id=source.location_id,
        maintenance_revision=source.maintenance_revision,
        expires_at=time.monotonic() + _GRANT_TTL_SECONDS,
    )
    with _grants_lock:
        _grants[key] = grant
        _grants.move_to_end(key)
        while len(_grants) > _GRANT_MAX_ENTRIES:
            _grants.popitem(last=False)


def _lookup_read_grant(
    actor_id, resource: Resource, content_id, sha256
) -> _PlaybackReadGrant | None:
    if content_id is None or sha256 is None:
        return None
    key = _grant_key(actor_id, resource, content_id, sha256)
    now = time.monotonic()
    with _grants_lock:
        grant = _grants.get(key)
        if grant is None:
            return None
        if grant.expires_at <= now:
            _grants.pop(key, None)
            return None
        _grants.move_to_end(key)
    if grant.root_handle is not None:
        from app.services import folder_grants
        from yoao_filesystem_read import FilesystemStorageError

        try:
            active = folder_grants.resolve_active_grant(
                grant.root_handle, expected_revision=grant.grant_revision
            )
            if active is None:
                _evict_read_grant(actor_id, resource, content_id, sha256)
                return None
        except FilesystemStorageError:
            _evict_read_grant(actor_id, resource, content_id, sha256)
            return None
    return grant


def _evict_read_grant(actor_id, resource: Resource, content_id, sha256) -> None:
    key = _grant_key(actor_id, resource, content_id, sha256)
    with _grants_lock:
        _grants.pop(key, None)


@dataclass(frozen=True)
class AuthorizedOriginal:
    resource: Resource
    proof: object = field(repr=False)
    source: original_sources.OriginalSource
    key: tuple | None = field(repr=False)


async def authorize_original(
    db,
    resource,
    actor,
    *,
    request,
    api_key_id=None,
    expected_content_id=None,
    expected_sha256=None,
):
    """Freeze current authority and source, releasing all business locks."""
    proof = await _credentials(db, actor, request, api_key_id)
    source, key = await _current(db, resource, proof)
    if (
        expected_content_id is not None and source.content_id != expected_content_id
    ) or (expected_sha256 is not None and source.sha256 != expected_sha256):
        error = ContentError("content_binding_changed")
        error.actual_content_id = source.content_id
        error.actual_sha256 = source.sha256
        error.actual_item_id = source.item_id
        raise error
    await db.commit()
    access.check_clock(proof, key)
    return AuthorizedOriginal(resource, proof, source, key)


async def recheck_original(db, context, *, captured=False):
    """Reauthorize current facts; captured bytes no longer need the old I/O fence."""
    current, key = await _current(db, context.resource, context.proof)
    if key != context.key:
        raise HTTPException(403, {"code": "api_key_authority_revoked"})
    expected = context.source
    if captured:
        expected = replace(expected, maintenance_revision=current.maintenance_revision)
        if expected.read_route is not None and current.read_route is not None:
            expected = replace(
                expected,
                read_route=replace(
                    expected.read_route,
                    maintenance_revision=current.read_route.maintenance_revision,
                ),
            )
    if current != expected:
        error = ContentError("content_binding_changed")
        error.actual_content_id = current.content_id
        error.actual_sha256 = current.sha256
        error.actual_item_id = current.item_id
        raise error
    if current.bucket is not None:
        await original_sources.recheck_read_route(db, current)
    await db.commit()
    access.check_clock(context.proof, key)


async def public_identity(db, resource, actor, request, api_key_id=None):
    """Return saved identity only; neither probe nor claim physical availability."""
    proof = await _credentials(db, actor, request, api_key_id)
    source, key = await _current(db, resource, proof)
    await db.commit()
    access.check_clock(proof, key)
    return {
        "owner_kind": source.owner_kind,
        "content_id": source.content_id,
        "sha256": source.sha256,
        "size_bytes": source.size_bytes,
        "media_type": source.media_type,
        "verification_state": "verified",
        "original_availability": "unchecked",
    }


async def public_identities(db, resources, actor, request, api_key_id=None):
    """Resolve multiple saved original identities in one credential check and commit."""
    if not resources:
        return {}
    proof = await _credentials(db, actor, request, api_key_id)
    resolved = {}
    last_key = None
    actor_by_scope = {}
    visible_tasks = set()
    resolver = original_sources.CachedResolver(db, lock=True, wait_for_task=True)
    for resource in resources:
        try:
            scope = resource.scope
            cached_actor = actor_by_scope.get(scope)
            if cached_actor is None:
                cached_actor = await access.actor_and_key(
                    db, proof.actor_id, proof.key_id, scope, proof
                )
                actor_by_scope[scope] = cached_actor
            current_actor, key = cached_actor
            with db.no_autoflush:
                if resource.kind == "item":
                    dataset_id = await access.managed_dataset(
                        db, resource.item_id, current_actor, lock=True
                    )
                    if dataset_id != resource.dataset_id:
                        raise HTTPException(404, "Dataset item not found")
                    source = await original_sources.resolve_item(
                        db, resource.item_id, lock=True
                    )
                    if source.item_facts.dataset_id != resource.dataset_id:
                        raise ContentError("content_binding_changed")
                else:
                    if resource.task_id not in visible_tasks:
                        await access.visible_task(
                            db,
                            resource.task_id,
                            current_actor,
                            lock=True,
                            wait_for_task=True,
                        )
                        visible_tasks.add(resource.task_id)
                    source = await (
                        resolver.link(resource.task_id, resource.link_id)
                        if resource.kind == "camera"
                        else resolver.task(resource.task_id)
                    )
            if source.bucket is None:
                from app.services.dataset_reference_binding import (
                    reference_binding_state,
                )
                from app.services.reference_keys import is_reference

                if not is_reference(source.object_key):
                    raise ContentError("reference_requires_verified_content")
                await reference_binding_state(
                    db,
                    source.item_id,
                    link_id=resource.link_id if resource.kind == "camera" else None,
                )
        except Exception:
            resolved[resource] = None
            continue
        last_key = key
        if source.bucket is not None:
            _record_read_grant(proof.actor_id, resource, source)
        resolved[resource] = {
            "owner_kind": source.owner_kind,
            "content_id": source.content_id,
            "sha256": source.sha256,
            "size_bytes": source.size_bytes,
            "media_type": source.media_type,
            "verification_state": "verified",
            "original_availability": "unchecked",
        }
    await db.commit()
    if last_key is not None:
        access.check_clock(proof, last_key)
    return resolved


async def try_cached_grant_snapshot(
    db,
    resource: Resource,
    actor,
    *,
    expected_content_id,
    expected_sha256,
    request,
    api_key_id=None,
    timings=None,
):
    """Serve an already-cached, verified immutable original under a live grant without disconnect watcher overhead."""
    if request is None or api_key_id is not None or actor is None:
        return None
    actor_id = getattr(actor, "id", None)
    if actor_id is None:
        return None
    grant = _lookup_read_grant(actor_id, resource, expected_content_id, expected_sha256)
    if grant is None:
        return None
    from app.services import verified_original_cache

    plan = original_sources.read_plan(grant.source)
    cached_stage = verified_original_cache.try_acquire_memory_stage(plan.spec)
    if cached_stage is None:
        return None
    t_gate = time.perf_counter()
    try:
        if await fixture_original_read.is_fixture(db, grant.source):
            cached_stage.close()
            _evict_read_grant(actor_id, resource, expected_content_id, expected_sha256)
            return None
        await storage_access.check(
            db,
            grant.location_id,
            expected_revision=grant.maintenance_revision,
            lock=False,
        )
        await db.commit()
    except Exception:
        cached_stage.close()
        _evict_read_grant(actor_id, resource, expected_content_id, expected_sha256)
        return None
    if timings is not None:
        timings["grant_gate"] = (time.perf_counter() - t_gate) * 1000
        timings["capture"] = 0.0
    return cached_stage


async def _try_grant_fast_path(
    db,
    resource: Resource,
    actor,
    *,
    expected_content_id,
    expected_sha256,
    request,
    api_key_id=None,
    timings=None,
):
    if request is None or api_key_id is not None or actor is None:
        return None
    actor_id = getattr(actor, "id", None)
    if actor_id is None:
        return None
    grant = _lookup_read_grant(actor_id, resource, expected_content_id, expected_sha256)
    if grant is None:
        return None
    if await fixture_original_read.is_fixture(db, grant.source):
        _evict_read_grant(actor_id, resource, expected_content_id, expected_sha256)
        return None
    t_gate = time.perf_counter()
    try:
        await storage_access.check(
            db,
            grant.location_id,
            expected_revision=grant.maintenance_revision,
            lock=False,
        )
        await db.commit()
    except Exception:
        _evict_read_grant(actor_id, resource, expected_content_id, expected_sha256)
        return None
    if timings is not None:
        timings["grant_gate"] = (time.perf_counter() - t_gate) * 1000

    from app.services.original_binary_response import capture_download

    plan = original_sources.read_plan(grant.source)
    t_cap = time.perf_counter()
    try:
        stage = await capture_download(plan.spec, skip_head_revalidate=True)
    except Exception:
        _evict_read_grant(actor_id, resource, expected_content_id, expected_sha256)
        return None
    if timings is not None:
        timings["capture"] = (time.perf_counter() - t_cap) * 1000
    return stage


async def snapshot(
    db,
    resource,
    actor,
    *,
    expected_content_id,
    expected_sha256,
    request,
    api_key_id=None,
    timings=None,
):
    """Return one complete verified stage; its caller must transfer or close it."""
    fast_stage = await _try_grant_fast_path(
        db,
        resource,
        actor,
        expected_content_id=expected_content_id,
        expected_sha256=expected_sha256,
        request=request,
        api_key_id=api_key_id,
        timings=timings,
    )
    if fast_stage is not None:
        return fast_stage

    t0 = time.perf_counter()
    context = await authorize_original(
        db,
        resource,
        actor,
        request=request,
        api_key_id=api_key_id,
        expected_content_id=expected_content_id,
        expected_sha256=expected_sha256,
    )
    if timings is not None:
        timings["auth"] = (time.perf_counter() - t0) * 1000
    from app.services.original_binary_response import capture_download

    return await capture_authorized(db, context, capture_download, timings=timings)


@asynccontextmanager
async def _ordinary_admission(db, context, plan, timings=None):
    source = context.source
    purpose = (
        "task_original_read_"
        if source.owner_kind == "task_original"
        else "dataset_original_read_"
    ) + source.content_id.hex
    t_admit = time.perf_counter()
    async with await storage_access.acquire(
        db,
        plan.location_id,
        plan.purpose(purpose),
        expected_revision=plan.maintenance_revision,
    ) as permit:
        if timings is not None:
            timings["admit"] = (time.perf_counter() - t_admit) * 1000
        t_rc1 = time.perf_counter()
        await recheck_original(db, context)
        opts = await original_sources.read_options(db, source, permit=permit)
        if timings is not None:
            timings["recheck1"] = (time.perf_counter() - t_rc1) * 1000
        yield plan.spec, opts
        if timings is not None:
            timings["_settle_start"] = time.perf_counter()


@asynccontextmanager
async def _read_admission(db, context, plan, timings=None):
    source = context.source
    if not await fixture_original_read.is_fixture(db, source):
        async with _ordinary_admission(db, context, plan, timings=timings) as admitted:
            yield admitted
        return

    await db.commit()
    t_admit = time.perf_counter()
    async with fixture_original_read.admitted(
        db, source, context.proof.actor_id, plan.spec
    ) as admitted:
        if timings is not None:
            timings["admit"] = (time.perf_counter() - t_admit) * 1000
        t_rc1 = time.perf_counter()
        await recheck_original(db, context)
        if timings is not None:
            timings["recheck1"] = (time.perf_counter() - t_rc1) * 1000
        yield admitted
        if timings is not None:
            timings["_settle_start"] = time.perf_counter()


async def capture_authorized(db, context, capture, timings=None):
    """Capture one frozen original with its caller's explicit physical budget."""
    from app.services.original_binary_response import close_stage
    from app.services.reference_keys import is_reference

    source = context.source
    if source.bucket is None and is_reference(source.object_key):
        from app.services import dataset_references
        from app.services.dataset_source_capabilities import READ_BUDGETS
        from app.services.managed_original_reader import BinaryStage

        modality = source.media_type if source.media_type in READ_BUDGETS else "image"
        budget = READ_BUDGETS.get(modality, READ_BUDGETS["image"])
        actor, _ = await access.actor_and_key(
            db,
            context.proof.actor_id,
            context.proof.key_id,
            context.resource.scope,
            context.proof,
        )
        t_cap = time.perf_counter()
        snap = await dataset_references.reference_snapshot(
            db,
            source.item_id,
            actor,
            expected_sha256=source.sha256,
            task_id=context.resource.task_id,
            link_id=context.resource.link_id
            if context.resource.kind == "camera"
            else None,
            api_key_id=context.proof.key_id,
            scope=context.resource.scope,
            budget=budget,
            modality=modality,
            bypass_cache=modality != "image",
        )
        if timings is not None:
            timings["capture"] = (time.perf_counter() - t_cap) * 1000
        try:
            await recheck_original(db, context, captured=True)
        except BaseException:
            snap.close()
            raise
        snap.release_slot()
        snap.file.seek(0)
        return BinaryStage(
            snap.file,
            snap.sha256,
            snap.size,
            {"observation": snap.observation},
            _release=snap.close,
        )

    plan = original_sources.read_plan(source)

    stage = None
    try:
        async with _read_admission(db, context, plan, timings=timings) as (
            spec,
            options,
        ):
            t_cap = time.perf_counter()
            stage = await capture(spec, **options)
            if timings is not None:
                timings["capture"] = (time.perf_counter() - t_cap) * 1000
        if timings is not None and "_settle_start" in timings:
            timings["settle"] = (
                time.perf_counter() - timings.pop("_settle_start")
            ) * 1000
        t_rc2 = time.perf_counter()
        await recheck_original(db, context)
        if timings is not None:
            timings["recheck2"] = (time.perf_counter() - t_rc2) * 1000
        return stage
    except BaseException as exc:
        if isinstance(exc, ContentError):
            if (
                getattr(exc, "actual_content_id", None) is None
                and getattr(exc, "actual_sha256", None) is not None
            ):
                exc.actual_content_id = source.content_id
            if getattr(exc, "actual_item_id", None) is None:
                exc.actual_item_id = source.item_id
        if stage is not None:
            await close_stage(stage)
        raise
