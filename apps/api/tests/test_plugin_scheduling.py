from datetime import timedelta
import json
import time
from uuid import uuid4

import pytest
from sqlalchemy import text

from app.config import settings
from app.services.inference_topology_data import InferenceTopologyData
from tests.test_gpu_arbiter_proof_recovery import (
    _proof_timestamp,
    _residency,
    proof_store as proof_store,
)
from tests.test_plugin_updates import _sample_installation
from yoao_inference.gpu.ledger import (
    GPUAllocation,
    GPUAllocationState,
    GPUBackendDomainMember,
)
from yoao.contracts.inference.plugin import PreparePluginInstallation


@pytest.mark.asyncio
async def test_managed_gpu_scheduling_preserves_launch_and_fences_old_subjects(
    db_session, httpx_client, auth_headers, project_admin, monkeypatch
):
    inst = _sample_installation(device="cuda").installation
    rid = inst.installation_id
    gpu = f"local/{inst.resource.physical_gpu_uuid}"
    inst = inst.model_copy(
        update={
            "resource": inst.resource.model_copy(update={"gpu_resource_id": gpu}),
            "manifest": inst.manifest.model_copy(
                update={
                    "resource": inst.manifest.resource.model_copy(
                        update={"gpu_memory_mb": 6000}
                    )
                }
            ),
        }
    )
    monkeypatch.setattr(
        settings,
        "gpu_arbiter_resources_json",
        json.dumps(
            {
                gpu: {
                    "node_id": "local",
                    "physical_device_token": inst.resource.physical_gpu_uuid,
                    "allocatable_mb": 8192,
                }
            }
        ),
    )
    topology = InferenceTopologyData(db_session)
    prepared = await topology.prepare_plugin_installation(
        PreparePluginInstallation(
            installation_id=rid,
            name="worker",
            url=f"http://test.invalid/{rid}",
            auth_token="a" * 40,
            manifest=inst.manifest,
            resource=inst.resource,
        )
    )
    endpoint = f"/api/v1/admin/ml-integrations/plugins/installations/{rid}/scheduling"
    policy = dict(
        name="worker-2",
        gpu_resource_id=gpu,
        eviction_priority=-2,
        expected_revision=prepared.installation.revision,
        vram_budget_mb=8000,
        max_concurrency=7,
    )

    async def execute(sql, **values):
        return await db_session.execute(text(sql), {"id": rid, **values})

    async def reject(status, code=None, **changes):
        savepoint = await db_session.begin_nested()
        try:
            response = await httpx_client.put(
                endpoint, headers=auth_headers, json={**policy, **changes}
            )
            assert response.status_code == status, response.text
            if code:
                assert response.json()["detail"]["error_code"] == code
        finally:
            await savepoint.rollback()

    denied = await httpx_client.put(
        endpoint, headers={"Authorization": f"Bearer {project_admin[1]}"}, json=policy
    )
    assert denied.status_code == 403
    await reject(409, "plugin_not_active")
    await reject(422, "gpu_config_invalid", vram_budget_mb=8193)
    await reject(422, max_concurrency=33)
    await reject(422, extra_params={"plugin": {"status": "active"}})
    await reject(409, "invalid_plugin_configuration", gpu_resource_id="local/gpu-1")

    observed = (
        await db_session.scalar(text("SELECT transaction_timestamp()"))
    ) - timedelta(seconds=1)
    health = {
        "gpu_arbiter_probe": {
            "protocol_version": "1",
            "challenge": "a" * 64,
            "backend_registry_id": str(rid),
            "gpu_resource_id": gpu,
            "membership_epoch": "1",
            "membership_state": "active",
            "probe_started_at": _proof_timestamp(observed - timedelta(seconds=1)),
            "observed_at": _proof_timestamp(observed),
        },
        "residency": _residency(rid, gpu, resident=False),
    }
    await execute(
        """UPDATE ml_backend_registry SET plugin_activation_phase='active',
        extra_params=jsonb_set(jsonb_set(extra_params,'{plugin,status}','"active"'),
            '{plugin_lifecycle,activation}',jsonb_build_object('boot_id',CAST(:boot AS text))),
        state='connected',last_checked_at=:observed,health_meta=CAST(:health AS jsonb) WHERE id=:id""",
        boot=f"boot-{rid}",
        observed=observed,
        health=json.dumps(health),
    )
    await execute(
        """UPDATE gpu_backend_fences SET control_epoch_high_water=1,runtime_epoch_high_water=1,
        token_expiry_high_water=:horizon WHERE backend_registry_id=:id""",
        horizon=observed,
    )
    await execute(
        "UPDATE gpu_backend_memberships SET state='active' WHERE backend_registry_id=:id"
    )
    await execute(
        "UPDATE ml_backend_pool_members SET traffic_state='active' WHERE registry_id=:id"
    )
    await reject(409, "plugin_pause_required")
    await execute(
        "UPDATE ml_backend_pool_members SET traffic_state='draining' WHERE registry_id=:id"
    )
    await reject(409, "plugin_gpu_not_idle")
    await execute(
        "UPDATE gpu_backend_fences SET token_expiry_high_water=:horizon WHERE backend_registry_id=:id",
        horizon=observed - timedelta(seconds=3),
    )
    for changes in ({"builders": 1}, {"gpu_loaded": None}, {"boot_id": "old-boot"}):
        await execute(
            "UPDATE ml_backend_registry SET health_meta=CAST(:health AS jsonb) WHERE id=:id",
            health=json.dumps(
                {**health, "residency": {**health["residency"], **changes}}
            ),
        )
        await reject(409, "plugin_gpu_not_idle")
    assert (await topology.registry_facts(rid)).vram_budget_mb == 6000
    await execute(
        "UPDATE ml_backend_registry SET health_meta=CAST(:health AS jsonb) WHERE id=:id",
        health=json.dumps(health),
    )
    before = (
        await execute(
            "SELECT auth_token, extra_params->'plugin_lifecycle' FROM ml_backend_registry WHERE id=:id"
        )
    ).one()
    saved = await httpx_client.put(endpoint, headers=auth_headers, json=policy)
    assert saved.status_code == 200, saved.text
    assert saved.json()["installation"]["revision"] == policy["expected_revision"] + 1
    await reject(409, "plugin_installation_conflict", max_concurrency=1)
    after = await topology.get_plugin_installation(rid)
    assert after.installation.manifest == inst.manifest
    assert after.installation.resource == inst.resource
    assert (
        await execute(
            "SELECT auth_token, extra_params->'plugin_lifecycle' FROM ml_backend_registry WHERE id=:id"
        )
    ).one() == before
    assert (
        await execute("""SELECT r.name, r.vram_budget_mb, r.eviction_priority, r.extra_params->'max_concurrency',
        m.state, m.membership_epoch, m.vram_budget_mb, m.eviction_priority, m.max_concurrency,
        f.runtime_epoch_high_water, r.state, p.traffic_state FROM ml_backend_registry r
        JOIN gpu_backend_memberships m ON m.backend_registry_id=r.id
        JOIN gpu_backend_fences f ON f.backend_registry_id=r.id
        JOIN ml_backend_pool_members p ON p.registry_id=r.id WHERE r.id=:id""")
    ).one() == (
        "worker-2",
        8000,
        -2,
        7,
        "active",
        1,
        8000,
        -2,
        7,
        2,
        "disconnected",
        "draining",
    )


@pytest.mark.asyncio
async def test_changed_budget_requires_exclusive_new_cold_generation(proof_store):
    backend = str(uuid4())
    gpu = "local/gpu-0"
    initial = GPUAllocation(
        backend_id=backend,
        state=GPUAllocationState.UNLOADED,
        budget_mb=6000,
        generation="1",
        eviction_priority=0,
        evictable=False,
        max_concurrency=4,
        reservation_lease_id=None,
        reservation_owner_id=None,
        last_used_at_ms=1,
        not_evict_before_ms=0,
    )
    result = await proof_store.reconcile_card(
        gpu,
        8192,
        expected_ledger_revision=None,
        expected_ledger_incarnation=None,
        backend_memberships=(GPUBackendDomainMember(backend, 1, "active"),),
        allocations=(initial,),
        lease_cleanup=None,
        ready=True,
        reconcile_deadline_ms=int(time.time() * 1000) + 120_000,
        repair_id=str(uuid4()),
    )
    assert result.status == "reconciled", result.reason
    owner = dict(
        backend_id=backend, membership_epoch=1, owner_id=str(uuid4()), generation="2"
    )
    request = dict(
        **owner,
        budget_mb=8000,
        eviction_priority=-2,
        max_concurrency=7,
        evictable=False,
        lease_id=str(uuid4()),
        operation="predict",
        heartbeat_ttl_ms=15_000,
        hard_ttl_ms=120_000,
    )
    denied = await proof_store.admit(gpu, **request)
    assert denied.reason == "allocation_config_mismatch"
    acquired = await proof_store.acquire_cold_admission_owner(
        gpu, **owner, ttl_ms=30_000
    )
    assert acquired.status == "acquired", acquired.reason
    admitted = await proof_store.admit(gpu, **request, require_cold_owner=True)
    assert admitted.admitted, admitted.reason
    card = await proof_store.snapshot(gpu)
    (allocation,) = card.allocations
    assert (
        card.committed_mb,
        allocation.max_concurrency,
        allocation.eviction_priority,
    ) == (8000, 7, -2)
