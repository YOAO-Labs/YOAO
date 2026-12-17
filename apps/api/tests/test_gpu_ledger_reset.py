from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, Mock

import pytest
from fastapi import HTTPException

from app.api.v1 import admin_ml_integrations as admin
from app.config import settings
from app.workers.ml_health import repair_gpu_arbiter_resources
from yoao_inference.gpu.ledger import GPUArbiterStore, GPUArbiterStoreError
from yoao_inference.gpu.manager import GPUAuthorityManager
from yoao_inference.gpu.reconciliation import observe_gpu_resource_runtime
from yoao_inference.pipeline_server import PipelineHttpServer
from tests.test_gpu_arbiter_proof_recovery import (
    _RESOURCE_A,
    _RESOURCE_B,
    _ProofDispatchClock,
    _redis_url,
    _resource_config,
    proof_store as proof_store,
)


pytestmark = pytest.mark.asyncio


@pytest.fixture
async def admin_reset(proof_store, monkeypatch, unused_tcp_port):
    config = _resource_config(_RESOURCE_A)
    manager = GPUAuthorityManager(
        None,
        data=None,
        collector_data=None,
        store_factory=lambda: GPUArbiterStore.from_url(
            _redis_url(), namespace=proof_store.namespace
        ),
        signer_factory=None,
        endpoint_source=None,
        backend_transport=None,
        config=config,
        readiness_demoter=None,
        clock=_ProofDispatchClock(),
        max_dispatch_duration_seconds=30,
    )
    owner = PipelineHttpServer(
        None,
        None,
        "control-token",
        gpu_manager=manager,
        gpu_control_token="gpu-token",
        host="127.0.0.1",
        port=unused_tcp_port,
    )
    monkeypatch.setattr(
        settings, "inference_gpu_url", f"http://127.0.0.1:{unused_tcp_port}"
    )
    monkeypatch.setattr(settings, "inference_gpu_token_file", "")
    monkeypatch.setattr(settings, "inference_gpu_token", "gpu-token")
    monkeypatch.setattr(
        admin,
        "settings",
        SimpleNamespace(
            gpu_arbiter_resources=_resource_config(
                _RESOURCE_A, _RESOURCE_B
            ).gpu_arbiter_resources,
            redis_url="invalid://api-must-not-open-redis",
        ),
    )
    repair = Mock()
    audit = AsyncMock()
    monkeypatch.setattr(repair_gpu_arbiter_resources, "delay", repair)
    monkeypatch.setattr(admin.AuditService, "log", audit)

    async def reset(resource_id):
        return await admin.reset_gpu_arbiter_resource_ledger(
            admin.GPUArbiterLedgerResetRequest(gpu_resource_id=resource_id),
            request=Mock(),
            db=AsyncMock(),
            admin=Mock(),
        )

    await owner.start()
    try:
        yield reset, repair, audit
    finally:
        await owner.close()
        await manager.aclose()


async def test_admin_ledger_reset_uses_only_authenticated_gpu_owner_store(
    proof_store, admin_reset
):
    reset, repair, audit = admin_reset
    target = proof_store.keys(_RESOURCE_A)
    other = proof_store.keys(_RESOURCE_B)
    receipt = target.tombstone_gc_receipt("retired", 1, "receipt")
    await proof_store._redis.hset(target.card, "not_ready_reason", "stale")
    await proof_store._redis.hset(target.allocations, "retired", "stale")
    await proof_store._redis.rpush(target.backend_queue("retired"), "stale")
    await proof_store._redis.set(receipt, "pending")
    await proof_store._redis.hset(other.card, "resource_id", _RESOURCE_B)

    result = await reset(_RESOURCE_A)
    assert result.deleted_keys == 3
    assert result.repair_dispatched
    repair.assert_called_once_with()
    assert audit.await_args.kwargs["detail"]["deleted_keys"] == 3
    assert not await proof_store._redis.exists(
        target.card, target.allocations, target.backend_queue("retired")
    )
    assert await proof_store._redis.hget(other.card, "resource_id") == _RESOURCE_B
    assert await proof_store._redis.get(receipt) == "pending"


@pytest.mark.parametrize(
    "resource, token, error_code",
    [
        (_RESOURCE_A, "wrong-token", "gpu_arbiter_unavailable"),
        (_RESOURCE_B, "gpu-token", "gpu_config_invalid"),
    ],
)
async def test_owner_rejection_does_not_report_or_dispatch_repair(
    proof_store, admin_reset, monkeypatch, resource, token, error_code
):
    reset, repair, audit = admin_reset
    monkeypatch.setattr(settings, "inference_gpu_token", token)
    card = proof_store.keys(resource).card
    await proof_store._redis.hset(card, "resource_id", resource)
    with pytest.raises(HTTPException) as rejected:
        await reset(resource)
    assert rejected.value.status_code == 503
    assert rejected.value.detail["error_code"] == error_code
    repair.assert_not_called()
    audit.assert_not_awaited()
    assert await proof_store._redis.hget(card, "resource_id") == resource


@pytest.mark.parametrize("state", ["lease", "prepared", "ready"])
async def test_ledger_reset_preserves_active_work(proof_store, state):
    keys = proof_store.keys(_RESOURCE_A)
    redis = proof_store._redis
    if state == "lease":
        await redis.hset(keys.leases("busy"), "request", "active")
        await redis.hset(keys.card, "ledger_revision", "1")
    elif state == "prepared":
        await redis.hset(keys.card, "proof_reset_state", "prepared")
    else:
        seconds, _ = await redis.time()
        await redis.hset(
            keys.card,
            mapping={
                "bootstrap_state": "ready",
                "reconcile_deadline_ms": (seconds + 60) * 1000,
            },
        )
    before = await redis.hgetall(keys.card)
    with pytest.raises(GPUArbiterStoreError):
        await proof_store.reset_resource_ledger(_RESOURCE_A)
    assert await redis.hgetall(keys.card) == before


async def test_ledger_reset_preserves_concurrent_repairs(proof_store, monkeypatch):
    keys = proof_store.keys(_RESOURCE_A)
    redis = proof_store._redis
    await redis.hset(keys.card, "ledger_revision", "1")
    scan = redis.scan_iter

    async def repair_during_scan(**kwargs):
        async for key in scan(**kwargs):
            yield key
        await redis.hincrby(keys.card, "ledger_revision", 1)

    monkeypatch.setattr(redis, "scan_iter", repair_during_scan)
    with pytest.raises(GPUArbiterStoreError):
        await proof_store.reset_resource_ledger(_RESOURCE_A)
    assert await redis.hget(keys.card, "ledger_revision") == "2"


@pytest.mark.parametrize(
    "status, blocker, can_reset",
    [
        ("corrupt", None, True),
        ("missing", None, False),
        ("not_ready", "membership_promotion_timeout", False),
        ("not_ready", "stored_backend_domain_exceeds_closed_domain", True),
    ],
)
async def test_readiness_offers_reset_for_corruption_or_stale_backend_domain(
    proof_store, monkeypatch, status, blocker, can_reset
):
    if status == "corrupt":
        await proof_store._redis.hset(
            proof_store.keys(_RESOURCE_A).card, "resource_id", _RESOURCE_A
        )
    elif status == "not_ready":
        await proof_store.mark_card_not_ready(
            _RESOURCE_A, 8192, reason="bootstrap_incomplete"
        )
    native = MagicMock()
    native.transaction.return_value.__aenter__.return_value.step = AsyncMock(
        return_value={"status": "ok", "memberships": []}
    )
    runtime = await observe_gpu_resource_runtime(native, proof_store, _RESOURCE_A)
    assert runtime.status == status
    gpu = SimpleNamespace(
        gpu_resource_id=_RESOURCE_A,
        desired_mode="enforce",
        runtime=runtime,
        rollout=SimpleNamespace(blocked_reason=blocker),
    )
    backend = SimpleNamespace(
        id="backend",
        name="Detector",
        state="connected",
        extra_params={},
        health_meta={},
        gpu_resource_id=_RESOURCE_A,
    )
    topology = AsyncMock()
    topology.registry_catalog.return_value = [backend]
    topology.pool_for_registry.return_value = None
    monkeypatch.setattr(admin, "InferenceTopologyData", lambda db: topology)
    monkeypatch.setattr(
        admin,
        "list_gpu_resources",
        AsyncMock(return_value=SimpleNamespace(resources=[gpu])),
    )
    monkeypatch.setattr(
        admin,
        "_check_import_bucket_versioning",
        lambda: admin.InferenceReadinessCheckItem(
            key="storage_inputs", label="Storage", status="ok", message="Ready"
        ),
    )

    readiness = await admin.get_inference_readiness(db=Mock(), admin=Mock())
    (item,) = readiness.items
    check = next(check for check in item.checks if check.key == "gpu_admission")
    assert item.can_reset_gpu_ledger is can_reset
    assert check.action == ("reset_gpu_ledger" if can_reset else None)
