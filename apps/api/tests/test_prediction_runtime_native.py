"""Prediction transactions on the ordinary LOGIN of a disposable verifier database."""

from datetime import datetime, timedelta, timezone
import os
from types import SimpleNamespace
import uuid

import pytest
from sqlalchemy import delete, event, inspect as sa_inspect, select, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.orm import make_transient_to_detached

from app.db.models.ml_backend_pool import MLBackendPoolMember, MLBackendServicePool
from app.db.models.ml_backend_registry import MLBackendRegistry, ProjectMLBackendPool
from app.db.models.prediction_execution import PredictionExecutionSnapshot
from app.db.models.prediction_input import PredictionInputLease
from app.db.models.storage_usage import StorageUsageMutation
from app.services import prediction_inputs
from app.services.inference_topology_data import InferenceTopologyData
from app.services.prediction_execution import (
    create_snapshot,
    load_snapshot,
    prune_retained_snapshots,
)
from tests.conftest import create_registry_with_pool
from tests.test_prediction_inputs import input_storage_world
from tests.test_workspace_project_authority_locking import _api_url, _world

pytestmark = [
    pytest.mark.asyncio,
    pytest.mark.skipif(
        os.environ.get("AAP_MODULE_DATA_ROLE_ACCEPTANCE") != "1",
        reason="requires the disposable verifier and the real application LOGIN",
    ),
]


async def _assert_denied(db, statement):
    with pytest.raises(DBAPIError) as denied:
        async with db.begin_nested():
            await db.execute(text(statement))
    assert denied.value.orig.sqlstate == "42501"


async def test_prediction_locks_and_snapshots_borrow_the_ordinary_transaction(
    test_engine,
):
    async with _world(test_engine) as (owner, api, world, url):
        capabilities = {"models": [{"id": "video", "task": "tracker"}]}
        project_id = world["project_id"]
        async with owner.begin() as db:
            backend, pool = await create_registry_with_pool(
                db,
                name=f"prediction-native-{uuid.uuid4().hex}",
                enabled_pool=True,
                auth_method="bearer",
                auth_token="registry-token-not-a-projection",
                health_meta={"capabilities": capabilities, "probe_note": "private"},
            )
            registry_id, pool_id = backend.id, pool.id
            db.add(
                ProjectMLBackendPool(
                    project_id=project_id, pool_id=pool_id, enabled=True
                )
            )
        try:
            async with api() as db:
                assert await db.scalar(text("SELECT session_user")) == url.username
                topology = InferenceTopologyData(db)
                facts = await topology.lock_video_prediction_registry(registry_id)
                assert dict(facts._mapping) == {
                    "state": "connected",
                    "capabilities": capabilities,
                }
                assert (
                    await topology.lock_video_prediction_pool(
                        project_id, registry_id, pool_id
                    )
                    == pool_id
                )
                assert await topology.lock_native_prediction_route(
                    project_id, pool_id, registry_id
                )
                for model, where in (
                    (MLBackendRegistry, MLBackendRegistry.id == registry_id),
                    (MLBackendServicePool, MLBackendServicePool.id == pool_id),
                    (
                        MLBackendPoolMember,
                        MLBackendPoolMember.registry_id == registry_id,
                    ),
                    (ProjectMLBackendPool, ProjectMLBackendPool.pool_id == pool_id),
                ):
                    async with owner() as writer:
                        with pytest.raises(DBAPIError) as busy:
                            await writer.execute(
                                select(model.id)
                                .where(where)
                                .with_for_update(nowait=True)
                            )
                        assert busy.value.orig.sqlstate == "55P03"
                payload = {"stages": [], "execution_scope": "bulk"}
                snapshot = await create_snapshot(db, project_id, payload)
                assert await load_snapshot(db, snapshot.id, project_id) == (
                    payload,
                    snapshot.digest,
                )
                with pytest.raises(ValueError, match="快照"):
                    await load_snapshot(db, snapshot.id, uuid.uuid4())
                await prune_retained_snapshots(
                    db, datetime.now(timezone.utc) + timedelta(seconds=1)
                )
                with pytest.raises(ValueError, match="快照"):
                    await load_snapshot(db, snapshot.id, project_id)
                for relation in (
                    "ml_backend_registry",
                    "ml_backend_service_pools",
                    "ml_backend_pool_members",
                    "project_ml_backend_pool",
                    "project_pipelines",
                    "prediction_execution_snapshots",
                    "prediction_input_leases",
                    "prediction_retry_deliveries",
                ):
                    column = (
                        "job_id" if relation == "prediction_retry_deliveries" else "id"
                    )
                    await _assert_denied(
                        db, f"SELECT {column} FROM public.{relation} LIMIT 1"
                    )
                for schema in ("yoao_jobs_v1", "yoao_labeling_v1"):
                    await _assert_denied(
                        db,
                        f"SELECT {schema}.prediction_execution_snapshot_in_use(NULL::uuid)",
                    )
                rolled_back = await create_snapshot(db, project_id, payload)
                await db.rollback()
            async with owner() as db:
                assert await db.get(PredictionExecutionSnapshot, rolled_back.id) is None
                await db.execute(
                    select(MLBackendRegistry.id)
                    .where(MLBackendRegistry.id == registry_id)
                    .with_for_update(nowait=True)
                )
                async with api() as reader:
                    with pytest.raises(DBAPIError) as busy:
                        await InferenceTopologyData(
                            reader
                        ).lock_video_prediction_registry(registry_id)
                    assert busy.value.orig.sqlstate == "55P03"
        finally:
            async with owner.begin() as db:
                for model, where in (
                    (ProjectMLBackendPool, ProjectMLBackendPool.pool_id == pool_id),
                    (MLBackendPoolMember, MLBackendPoolMember.pool_id == pool_id),
                    (MLBackendServicePool, MLBackendServicePool.id == pool_id),
                    (MLBackendRegistry, MLBackendRegistry.id == registry_id),
                ):
                    await db.execute(delete(model).where(where))


async def test_prediction_input_publication_and_reclaim_as_ordinary_login(
    test_engine, monkeypatch
):
    url = _api_url(test_engine)
    engine = create_async_engine(url, hide_parameters=True)
    api = async_sessionmaker(engine, expire_on_commit=False)
    owner = async_sessionmaker(test_engine, expire_on_commit=False)
    try:
        async with input_storage_world(test_engine, monkeypatch) as storage:
            async with api() as db:
                assert await db.scalar(text("SELECT session_user")) == url.username
                await _assert_denied(
                    db, "SELECT inventory FROM public.prediction_input_leases"
                )
            async with prediction_inputs.prediction_inputs(
                api,
                owner_id=storage.owner_id,
                owner_kind="batch_predict",
                task_id=storage.task_id,
            ) as inputs:
                identifier = inputs.record.id
                task = SimpleNamespace(id=storage.task_id)
                signed = await inputs.upload_crop(
                    task, 0, b"a version-pinned prediction crop"
                )
                async with api() as db:
                    assert await prediction_inputs.check_metadata(db, inputs) == (
                        inputs.record
                    )
                    async with owner() as observer:
                        saved = await observer.get(PredictionInputLease, identifier)
                        receipt = next(iter(saved.inventory["objects"].values()))
                        assert (
                            saved.state == "active" and receipt["state"] == "verified"
                        )
                        assert receipt["version_id"] != "null"
                        assert receipt["version_id"] in signed
                        assert len(storage.objects) == 1
                        with pytest.raises(DBAPIError) as busy:
                            await observer.execute(
                                select(PredictionInputLease.id)
                                .where(PredictionInputLease.id == identifier)
                                .with_for_update(nowait=True)
                            )
                        assert busy.value.orig.sqlstate == "55P03"
            async with owner.begin() as db:
                saved = await db.get(PredictionInputLease, identifier)
                assert saved.state == "deleted"
                assert next(iter(saved.inventory["objects"].values())) == receipt
                assert not storage.objects
                await db.delete(saved)
                await db.execute(
                    delete(StorageUsageMutation).where(
                        StorageUsageMutation.owner_id == identifier
                    )
                )
    finally:
        await engine.dispose()


def _lineage_identity_state(row, session) -> dict[str, object]:
    state = sa_inspect(row)
    return {
        "persistent": state.persistent,
        "deleted": state.deleted,
        "detached": state.detached,
        "attached": row in session,
        "expired": state.expired,
    }


async def _attach_without_sql(session, instance):
    make_transient_to_detached(instance)
    return await session.merge(instance, load=False)


async def test_strict_login_inference_lineage_identity_expiry_missing_and_rollback(
    test_engine,
):
    from app.services.ai_mask_accept import _read_lineage_row, _resolve_routing_lineage

    async with _world(test_engine) as (owner, api, _world_data, url):
        async with owner.begin() as seed:
            backend, pool = await create_registry_with_pool(
                seed,
                name=f"lineage-strict-{uuid.uuid4().hex}",
                url=f"http://lineage-strict-{uuid.uuid4().hex}.invalid",
                enabled_pool=True,
            )
            registry_id, pool_id = backend.id, pool.id
            registry_name, registry_url = backend.name, backend.url
            pool_name = pool.name

        routing_request = SimpleNamespace(
            routing=SimpleNamespace(
                backend_instance_id=registry_id,
                backend_pool_id=pool_id,
            )
        )
        try:
            async with owner() as legacy, api() as strict:
                assert await strict.scalar(text("SELECT session_user")) == url.username
                for relation in ("ml_backend_registry", "ml_backend_service_pools"):
                    await _assert_denied(
                        strict, f"SELECT id FROM public.{relation} LIMIT 1"
                    )

                legacy_registry = await legacy.get(MLBackendRegistry, registry_id)
                legacy_pool = await legacy.get(MLBackendServicePool, pool_id)
                assert legacy_registry is not None and legacy_pool is not None

                cached_registry = await _attach_without_sql(
                    strict,
                    MLBackendRegistry(
                        id=registry_id,
                        name=registry_name,
                        url=registry_url,
                        state="connected",
                    ),
                )
                cached_pool = await _attach_without_sql(
                    strict,
                    MLBackendServicePool(
                        id=pool_id,
                        name=pool_name,
                        enabled=True,
                        legacy_instance_id=registry_id,
                    ),
                )

                statements: list[str] = []
                flushes: list[int] = []

                def record_sql(_conn, _cursor, statement, _params, _context, _many):
                    statements.append(statement.lower())

                original_flush = strict.flush

                async def trace_flush(*args, **kwargs):
                    flushes.append(1)
                    return await original_flush(*args, **kwargs)

                strict_engine = strict.bind.sync_engine
                strict.flush = trace_flush
                event.listen(strict_engine, "before_cursor_execute", record_sql)
                try:
                    strict.expire(cached_registry, ["name"])
                    strict.expire(cached_pool, ["name"])
                    assert not sa_inspect(cached_registry).expired
                    assert not sa_inspect(cached_pool).expired
                    topology = InferenceTopologyData(strict)
                    assert (
                        await _read_lineage_row(
                            strict,
                            MLBackendRegistry,
                            registry_id,
                            topology.registry_reference,
                        )
                        is cached_registry
                    )
                    assert (
                        await _read_lineage_row(
                            strict,
                            MLBackendServicePool,
                            pool_id,
                            topology.pool_reference,
                        )
                        is cached_pool
                    )
                    assert await _resolve_routing_lineage(strict, routing_request) == (
                        registry_id,
                        pool_id,
                    )
                    assert statements == []
                    assert flushes == []

                    strict.expire(cached_registry)
                    strict.expire(cached_pool)
                    assert await _resolve_routing_lineage(strict, routing_request) == (
                        registry_id,
                        pool_id,
                    )
                    assert any(
                        "yoao_inference_topology_v1.registry_reference" in sql
                        for sql in statements
                    )
                    assert any(
                        "yoao_inference_topology_v1.pool_reference" in sql
                        for sql in statements
                    )
                    assert flushes == []

                    async with owner.begin() as deleter:
                        await deleter.execute(
                            delete(MLBackendPoolMember).where(
                                MLBackendPoolMember.pool_id == pool_id
                            )
                        )
                        await deleter.execute(
                            delete(MLBackendServicePool).where(
                                MLBackendServicePool.id == pool_id
                            )
                        )
                        await deleter.execute(
                            delete(MLBackendRegistry).where(
                                MLBackendRegistry.id == registry_id
                            )
                        )

                    legacy_sp = await legacy.begin_nested()
                    strict_sp = await strict.begin_nested()
                    legacy.expire(legacy_registry)
                    legacy.expire(legacy_pool)
                    strict.expire(cached_registry)
                    strict.expire(cached_pool)
                    statements.clear()
                    flushes.clear()

                    assert await legacy.get(MLBackendRegistry, registry_id) is None
                    assert await legacy.get(MLBackendServicePool, pool_id) is None
                    assert await _resolve_routing_lineage(strict, routing_request) == (
                        None,
                        None,
                    )
                    assert _lineage_identity_state(
                        cached_registry, strict
                    ) == _lineage_identity_state(legacy_registry, legacy)
                    assert _lineage_identity_state(
                        cached_pool, strict
                    ) == _lineage_identity_state(legacy_pool, legacy)
                    assert sa_inspect(cached_registry).deleted is True
                    assert sa_inspect(cached_pool).deleted is True
                    assert cached_registry not in strict and cached_pool not in strict
                    assert flushes == []
                    assert not any(
                        "ml_backend_registry" in sql
                        or "ml_backend_service_pools" in sql
                        or "update " in sql
                        or "delete " in sql
                        for sql in statements
                    )

                    statements.clear()
                    await legacy_sp.rollback()
                    await strict_sp.rollback()
                    assert _lineage_identity_state(
                        cached_registry, strict
                    ) == _lineage_identity_state(legacy_registry, legacy)
                    assert _lineage_identity_state(
                        cached_pool, strict
                    ) == _lineage_identity_state(legacy_pool, legacy)
                    assert cached_registry in strict and cached_pool in strict
                    assert not any(
                        "ml_backend_registry" in sql
                        or "ml_backend_service_pools" in sql
                        for sql in statements
                    )

                    assert await legacy.get(MLBackendRegistry, registry_id) is None
                    assert await legacy.get(MLBackendServicePool, pool_id) is None
                    assert await _resolve_routing_lineage(strict, routing_request) == (
                        None,
                        None,
                    )
                    assert cached_registry not in strict and cached_pool not in strict
                    statements.clear()
                    await legacy.rollback()
                    await strict.rollback()
                    assert _lineage_identity_state(
                        cached_registry, strict
                    ) == _lineage_identity_state(legacy_registry, legacy)
                    assert _lineage_identity_state(
                        cached_pool, strict
                    ) == _lineage_identity_state(legacy_pool, legacy)
                    assert cached_registry in strict and cached_pool in strict
                    assert not any(
                        "ml_backend_registry" in sql
                        or "ml_backend_service_pools" in sql
                        for sql in statements
                    )
                finally:
                    strict.flush = original_flush
                    event.remove(strict_engine, "before_cursor_execute", record_sql)
        finally:
            async with owner.begin() as cleanup:
                await cleanup.execute(
                    delete(MLBackendPoolMember).where(
                        MLBackendPoolMember.pool_id == pool_id
                    )
                )
                await cleanup.execute(
                    delete(MLBackendServicePool).where(
                        MLBackendServicePool.id == pool_id
                    )
                )
                await cleanup.execute(
                    delete(MLBackendRegistry).where(MLBackendRegistry.id == registry_id)
                )
