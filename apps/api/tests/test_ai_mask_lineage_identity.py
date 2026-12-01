"""Real-PostgreSQL identity-map parity for Inference routing lineage reads."""

from __future__ import annotations

from types import SimpleNamespace
import uuid

import pytest
from sqlalchemy import delete, event, inspect as sa_inspect, text
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.db.models.ml_backend_pool import MLBackendPoolMember, MLBackendServicePool
from app.db.models.ml_backend_registry import MLBackendRegistry
from app.services.ai_mask_accept import _read_lineage_row, _resolve_routing_lineage
from app.services.inference_topology_data import InferenceTopologyData
from tests.conftest import create_registry_with_pool
from tests.factory import create_project, create_user


def _identity_state(row, session) -> dict[str, object]:
    state = sa_inspect(row)
    return {
        "persistent": state.persistent,
        "deleted": state.deleted,
        "detached": state.detached,
        "attached": row in session,
        "expired": state.expired,
    }


def _routing_request(registry_id: uuid.UUID, pool_id: uuid.UUID):
    return SimpleNamespace(
        routing=SimpleNamespace(
            backend_instance_id=registry_id,
            backend_pool_id=pool_id,
        )
    )


@pytest.mark.asyncio
async def test_lineage_partial_expiry_hit_skips_sql_and_flush(
    db_session, project_admin
):
    owner, _ = project_admin
    backend, pool = await create_registry_with_pool(
        db_session,
        name=f"lineage-hit-{uuid.uuid4().hex[:8]}",
        url=f"http://lineage-hit-{uuid.uuid4().hex[:8]}.invalid",
    )
    anchor = await create_project(db_session, owner_id=owner.id, name="lineage-anchor")
    db_session.expire(backend, ["name"])
    db_session.expire(pool, ["name"])
    assert not sa_inspect(backend).expired and not sa_inspect(pool).expired

    anchor.name = "pending dirty anchor"
    statements: list[str] = []
    flushes: list[int] = []

    def record_sql(_conn, _cursor, statement, _params, _context, _many):
        statements.append(statement)

    def record_flush(_session, _flush_context, _instances):
        flushes.append(1)

    engine = db_session.bind.sync_engine
    event.listen(engine, "before_cursor_execute", record_sql)
    event.listen(db_session.sync_session, "before_flush", record_flush)
    try:
        topology = InferenceTopologyData(db_session)
        actual = await _read_lineage_row(
            db_session, MLBackendRegistry, backend.id, topology.registry_reference
        )
        resolved_pool = await _read_lineage_row(
            db_session, MLBackendServicePool, pool.id, topology.pool_reference
        )
        pair = await _resolve_routing_lineage(
            db_session, _routing_request(backend.id, pool.id)
        )
    finally:
        event.remove(engine, "before_cursor_execute", record_sql)
        event.remove(db_session.sync_session, "before_flush", record_flush)

    assert actual is backend
    assert resolved_pool is pool
    assert pair == (backend.id, pool.id)
    assert statements == []
    assert flushes == []
    assert sa_inspect(anchor).attrs.name.history.has_changes()


@pytest.mark.asyncio
async def test_lineage_expired_missing_removes_identity_and_rolls_back(test_engine):
    sessions = async_sessionmaker(test_engine, expire_on_commit=False)
    registry_id: uuid.UUID | None = None
    pool_id: uuid.UUID | None = None
    owner_id: uuid.UUID | None = None
    try:
        async with sessions.begin() as setup:
            actor = await create_user(
                setup,
                "project_admin",
                f"lineage-{uuid.uuid4().hex}@test.local",
                "Lineage actor",
            )
            owner_id = actor.id
            backend, pool = await create_registry_with_pool(
                setup,
                name=f"lineage-del-{uuid.uuid4().hex[:8]}",
                url=f"http://lineage-del-{uuid.uuid4().hex[:8]}.invalid",
            )
            registry_id, pool_id = backend.id, pool.id

        request = _routing_request(registry_id, pool_id)
        async with sessions() as legacy, sessions() as reader:
            legacy_registry = await legacy.get(MLBackendRegistry, registry_id)
            legacy_pool = await legacy.get(MLBackendServicePool, pool_id)
            cached_registry = await reader.get(MLBackendRegistry, registry_id)
            cached_pool = await reader.get(MLBackendServicePool, pool_id)
            assert legacy_registry is not None and legacy_pool is not None
            assert cached_registry is not None and cached_pool is not None

            reader.expire(cached_registry)
            reader.expire(cached_pool)
            assert await _resolve_routing_lineage(reader, request) == (
                registry_id,
                pool_id,
            )

            async with sessions.begin() as deleter:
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
                    delete(MLBackendRegistry).where(MLBackendRegistry.id == registry_id)
                )

            legacy_sp = await legacy.begin_nested()
            reader_sp = await reader.begin_nested()
            legacy.expire(legacy_registry)
            legacy.expire(legacy_pool)
            reader.expire(cached_registry)
            reader.expire(cached_pool)

            assert await legacy.get(MLBackendRegistry, registry_id) is None
            assert await legacy.get(MLBackendServicePool, pool_id) is None
            assert await _resolve_routing_lineage(reader, request) == (None, None)

            assert _identity_state(cached_registry, reader) == _identity_state(
                legacy_registry, legacy
            )
            assert _identity_state(cached_pool, reader) == _identity_state(
                legacy_pool, legacy
            )
            assert sa_inspect(cached_registry).deleted is True
            assert sa_inspect(cached_pool).deleted is True
            assert cached_registry not in reader and cached_pool not in reader

            await legacy_sp.rollback()
            await reader_sp.rollback()
            assert _identity_state(cached_registry, reader) == _identity_state(
                legacy_registry, legacy
            )
            assert _identity_state(cached_pool, reader) == _identity_state(
                legacy_pool, legacy
            )
            assert cached_registry in reader and cached_pool in reader

            assert await legacy.get(MLBackendRegistry, registry_id) is None
            assert await legacy.get(MLBackendServicePool, pool_id) is None
            assert await _resolve_routing_lineage(reader, request) == (None, None)
            assert cached_registry not in reader and cached_pool not in reader

            await legacy.rollback()
            await reader.rollback()
            assert _identity_state(cached_registry, reader) == _identity_state(
                legacy_registry, legacy
            )
            assert _identity_state(cached_pool, reader) == _identity_state(
                legacy_pool, legacy
            )
            assert cached_registry in reader and cached_pool in reader
    finally:
        async with sessions.begin() as cleanup:
            if pool_id is not None:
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
            if registry_id is not None:
                await cleanup.execute(
                    delete(MLBackendRegistry).where(MLBackendRegistry.id == registry_id)
                )
            if owner_id is not None:
                await cleanup.execute(
                    text("DELETE FROM public.users WHERE id = :id"), {"id": owner_id}
                )
