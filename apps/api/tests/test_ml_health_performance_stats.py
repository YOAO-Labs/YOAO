from __future__ import annotations

from contextlib import asynccontextmanager
from types import MappingProxyType, SimpleNamespace
import uuid

import pytest
from yoao.contracts.inference.backend_control import BackendStatsSnapshot

from app.services.ml_stats_snapshot import stats_node_index, stats_payload
from app.workers import ml_health


def test_stats_payload_normalizes_total_memory_mb_into_memory_total_mb():
    gpu_uuid = "GPU-58863733-f399-e302-3980-de3a0ead6df1"
    snapshot = BackendStatsSnapshot(
        physical_key="endpoint:http://172.26.1.17:18105",
        url_host="172.26.1.17:18105",
        backend_id=uuid.uuid4(),
        backend_name="rapidocr",
        bindings=(),
        state="ok",
        timestamp="2026-12-15T01:00:00+00:00",
        meta={
            "gpu_info": {
                "physical_device_token": gpu_uuid,
                "device_uuid": gpu_uuid,
                "total_memory_mb": 8188,
                "uuid_source": "observed",
            }
        },
    )
    node_index = stats_node_index(
        f'{{"gpu-node-17/{gpu_uuid}":{{"node_id":"gpu-node-17","physical_device_token":"{gpu_uuid}","allocatable_mb":6500,"mode":"observe"}}}}',
        "{}",
    )

    payload = stats_payload(snapshot, node_index)

    assert payload["node_id"] == "gpu-node-17"
    assert payload["gpu_info"]["device_uuid"] == gpu_uuid
    assert payload["gpu_info"]["memory_total_mb"] == 8188
    assert payload["gpu_info"]["total_memory_mb"] == 8188


def test_stats_payload_preserves_explicit_memory_total_mb_and_ignores_bool():
    gpu_uuid = "GPU-0d0ff398-3fa6-778c-8611-a45fbadecabb"
    explicit = BackendStatsSnapshot(
        physical_key="endpoint:http://127.0.0.1:18100",
        url_host="127.0.0.1:18100",
        backend_id=uuid.uuid4(),
        backend_name="yolo",
        bindings=(),
        state="ok",
        timestamp="2026-12-15T01:00:00+00:00",
        meta={
            "gpu_info": {
                "device_uuid": gpu_uuid,
                "memory_total_mb": 24576,
                "total_memory_mb": 12288,
                "uuid_source": "observed",
            }
        },
    )
    bad_bool = BackendStatsSnapshot(
        physical_key="endpoint:http://127.0.0.1:18101",
        url_host="127.0.0.1:18101",
        backend_id=uuid.uuid4(),
        backend_name="bad",
        bindings=(),
        state="ok",
        timestamp="2026-12-15T01:00:00+00:00",
        meta={
            "gpu_info": {
                "device_uuid": gpu_uuid,
                "total_memory_mb": True,
                "uuid_source": "observed",
            }
        },
    )

    assert stats_payload(explicit, {})["gpu_info"]["memory_total_mb"] == 24576
    assert "memory_total_mb" not in stats_payload(bad_bool, {})["gpu_info"]


@pytest.mark.asyncio
async def test_check_all_backends_skips_inactive_plugin_installations(monkeypatch):
    active_plugin_id = uuid.uuid4()
    retired_plugin_id = uuid.uuid4()
    prepared_plugin_id = uuid.uuid4()
    disabled_plugin_id = uuid.uuid4()
    direct_backend_id = uuid.uuid4()

    catalog_rows = [
        SimpleNamespace(
            id=active_plugin_id,
            state="connected",
            extra_params=MappingProxyType(
                {"plugin": MappingProxyType({"status": "active"})}
            ),
        ),
        SimpleNamespace(
            id=retired_plugin_id,
            state="disconnected",
            extra_params=MappingProxyType(
                {"plugin": MappingProxyType({"status": "retired"})}
            ),
        ),
        SimpleNamespace(
            id=prepared_plugin_id,
            state="disconnected",
            extra_params=MappingProxyType(
                {"plugin": MappingProxyType({"status": "prepared"})}
            ),
        ),
        SimpleNamespace(
            id=disabled_plugin_id,
            state="disconnected",
            extra_params=MappingProxyType(
                {"plugin": MappingProxyType({"status": "disabled"})}
            ),
        ),
        SimpleNamespace(
            id=direct_backend_id,
            state="connected",
            extra_params=MappingProxyType({}),
        ),
    ]

    checked_ids: list[uuid.UUID] = []

    class FakeSession:
        async def commit(self) -> None:
            return None

    @asynccontextmanager
    async def fake_task_session():
        yield FakeSession()

    class FakeTopology:
        def __init__(self, _db):
            pass

        async def registry_catalog(self):
            return catalog_rows

        async def registry_facts(self, backend_id: uuid.UUID):
            return SimpleNamespace(id=backend_id, state="connected")

    class FakeControl:
        async def check_health(self, backend_id: uuid.UUID) -> bool:
            checked_ids.append(backend_id)
            return True

    monkeypatch.setattr(ml_health, "task_session", fake_task_session)
    monkeypatch.setattr(ml_health, "InferenceTopologyData", FakeTopology)
    monkeypatch.setattr(ml_health, "backend_control_service", lambda _db: FakeControl())

    outcome = await ml_health.check_all_backends(jitter_max_seconds=0)

    assert checked_ids == [active_plugin_id, direct_backend_id]
    assert outcome["checked"] == 2
    assert {item["id"] for item in outcome["results"]} == {
        str(active_plugin_id),
        str(direct_backend_id),
    }


@pytest.mark.asyncio
async def test_build_topology_excludes_retired_plugin_pools(monkeypatch):
    from datetime import UTC, datetime
    from app.services.ml_routing import diagnostics

    now = datetime.now(UTC)
    active_pool_id = uuid.uuid4()
    retired_pool_id = uuid.uuid4()
    active_reg_id = uuid.uuid4()
    retired_reg_id = uuid.uuid4()

    pools = [
        SimpleNamespace(
            id=active_pool_id,
            name="rapidocr",
            enabled=True,
            routing_policy="smooth_weighted_round_robin",
            legacy_instance_id=active_reg_id,
            routing_generation=2,
            capability_fingerprint=None,
            created_at=now,
        ),
        SimpleNamespace(
            id=retired_pool_id,
            name="rapidocr",
            enabled=False,
            routing_policy="smooth_weighted_round_robin",
            legacy_instance_id=retired_reg_id,
            routing_generation=1,
            capability_fingerprint=None,
            created_at=now,
        ),
    ]
    members_by_pool = {
        active_pool_id: [
            SimpleNamespace(
                traffic_state="active",
                weight=1,
                registry=SimpleNamespace(
                    id=active_reg_id,
                    name="rapidocr",
                    state="connected",
                    last_checked_at=now,
                    gpu_resource_id="gpu-node-17/GPU-1",
                    health_meta={"capabilities": {"models": []}},
                    extra_params=MappingProxyType(
                        {"plugin": MappingProxyType({"status": "active"})}
                    ),
                ),
            )
        ],
        retired_pool_id: [
            SimpleNamespace(
                traffic_state="active",
                weight=1,
                registry=SimpleNamespace(
                    id=retired_reg_id,
                    name="rapidocr",
                    state="disconnected",
                    last_checked_at=None,
                    gpu_resource_id=None,
                    health_meta=None,
                    extra_params=MappingProxyType(
                        {"plugin": MappingProxyType({"status": "retired"})}
                    ),
                ),
            )
        ],
    }

    class FakeTopology:
        def __init__(self, _db):
            pass

        async def pool_catalog(self):
            return pools

        async def pool_members(self, pool_id):
            return members_by_pool[pool_id]

    monkeypatch.setattr(diagnostics, "InferenceTopologyData", FakeTopology)
    topo = await diagnostics.build_topology(None, super_admin=True)

    assert len(topo.pools) == 1
    assert topo.pools[0].id == active_pool_id
    assert topo.pools[0].status == "healthy"
    assert topo.pools[0].routable_instances == 1
