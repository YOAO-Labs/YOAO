"""Controlled routing native verifier contracts using committed routing admission."""

from __future__ import annotations

from datetime import UTC, datetime

import pytest
from sqlalchemy import func, select

from app.db.models.ml_backend_pool import MLBackendPoolMember
from app.services.ml_routing.contracts import RejectionReason, RouterMode
from app.services.ml_routing.router import MLBackendRouter
from tests.test_ml_routing_router import (  # noqa: F401
    committed_routes,
    routing_admission as routing_admission,
)


@pytest.mark.parametrize(
    "mode", [RouterMode.OFF, RouterMode.OBSERVE, RouterMode.ENFORCE]
)
async def test_exact_target_is_never_replaced_by_another_pool_member(
    routing_admission, mode
):
    db_session, project, pool, legacy, target = routing_admission
    assert legacy.id != target.id
    target.extra_params = {"max_concurrency": 1}
    await db_session.commit()
    await db_session.refresh(target)
    target.state = "connected"
    target.health_meta = legacy.health_meta
    target.last_checked_at = datetime.now(UTC)
    await db_session.commit()

    enforcing = MLBackendRouter(db_session, ledger=None, mode=RouterMode.ENFORCE)
    in_flight = await enforcing.acquire(
        pool.id,
        owner="test:in-flight",
        operation="predict",
        project_id=project.id,
        required_instance_id=target.id,
    )
    assert in_flight.rejection is None
    assert in_flight.instance_id == target.id
    assert in_flight.lease.scope.pool_id == pool.id
    assert in_flight.lease.scope.registry_id == target.id
    assert in_flight.lease.scope.mode == RouterMode.ENFORCE.value
    assert in_flight.lease.scope.state == "reserved"
    try:
        router = MLBackendRouter(db_session, ledger=None, mode=mode)
        selection = await router.acquire(
            pool.id,
            owner="test",
            operation="predict",
            project_id=project.id,
            required_instance_id=target.id,
        )
        assert selection.lease is None
        assert selection.instance_id is None
        if mode == RouterMode.ENFORCE:
            assert selection.rejection == RejectionReason.POOL_SATURATED
        else:
            assert selection.rejection == RejectionReason.POOL_UNAVAILABLE
        sibling = await enforcing.acquire(
            pool.id,
            owner="test:sibling",
            operation="predict",
            project_id=project.id,
            required_instance_id=legacy.id,
        )
        assert sibling.rejection is None
        assert sibling.instance_id == legacy.id
        assert await enforcing.cancel(sibling.lease)
    finally:
        assert await enforcing.cancel(in_flight.lease)


@pytest.mark.parametrize("mode", [RouterMode.OFF, RouterMode.OBSERVE])
async def test_target_filter_does_not_create_a_fake_singleton_fingerprint_exemption(
    routing_admission, mode
):
    db_session, project, pool, legacy, sibling = routing_admission
    assert legacy.id != sibling.id
    assert (
        await db_session.scalar(
            select(func.count())
            .select_from(MLBackendPoolMember)
            .where(
                MLBackendPoolMember.pool_id == pool.id,
                MLBackendPoolMember.traffic_state == "active",
            )
        )
        == 2
    )
    router = MLBackendRouter(db_session, ledger=None, mode=mode)
    matched = await router.acquire(
        pool.id,
        owner="test",
        operation="predict",
        project_id=project.id,
        required_instance_id=legacy.id,
    )
    assert matched.rejection is None
    assert matched.instance_id == legacy.id
    assert matched.lease.scope.registry_id == legacy.id
    assert await router.cancel(matched.lease)

    pool.capability_fingerprint = None
    await db_session.commit()
    selection = await router.acquire(
        pool.id,
        owner="test",
        operation="predict",
        project_id=project.id,
        required_instance_id=legacy.id,
    )
    assert selection.lease is None
    assert selection.instance_id is None
    assert selection.rejection == RejectionReason.POOL_UNAVAILABLE
