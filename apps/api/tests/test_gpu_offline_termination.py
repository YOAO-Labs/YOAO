"""PR2 tests: GPU offline host-reboot termination, Redis targeted lease drain, and routing scope closure."""

from __future__ import annotations

import hashlib
import json
import secrets
import time
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import asyncpg
import pytest
from redis.asyncio import Redis
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker

from app.db.models.gpu_backend_fence import GPUBackendFence
from app.db.models.ml_backend_registry import MLBackendRegistry
from app.services.inference_topology_data import InferenceTopologyData
from tests.test_gpu_arbiter_proof_recovery import (
    _RESOURCE_A,
    _cleanup_backends,
    _install_live_health,
)
from yoao_inference.gpu.installation_quiescence import (
    offline_terminate_gpu_installation,
)
from yoao_inference.gpu.ledger.store import GPUArbiterStore
from yoao_inference.gpu.ledger.types import (
    GPUAllocationState,
    GPUBackendDomainMember,
)
from yoao_inference.gpu.native import GPUAuthorityPoolData
from yoao_inference_contract.gpu import GPUInstallationOfflineTerminateRequest

pytestmark = pytest.mark.asyncio

_TEST_REDIS_URL = "redis://127.0.0.1:6379/14"


class _EphemeralGPUProvider:
    def __init__(
        self,
        sessions: async_sessionmaker[AsyncSession],
        authority_data: GPUAuthorityPoolData,
        authority_pool: asyncpg.Pool,
        role_name: str,
        engine: AsyncEngine,
    ) -> None:
        self._sessions = sessions
        self._authority_data = authority_data
        self._authority_pool = authority_pool
        self._role_name = role_name
        self._engine = engine

    def __call__(self, *args, **kwargs) -> AsyncSession:
        return self._sessions(*args, **kwargs)

    def begin(self):
        return self._sessions.begin()

    @asynccontextmanager
    async def transaction(self):
        async with self._authority_data.transaction() as data:
            yield data

    async def aclose(self) -> None:
        await self._authority_pool.close()
        db_name = self._engine.url.database
        async with self._engine.begin() as conn:
            await conn.execute(
                text(
                    f'REVOKE ALL ON FUNCTION yoao_inference_gpu_v1.gpu_authority_policy() FROM "{self._role_name}"'
                )
            )
            await conn.execute(
                text(
                    f'REVOKE ALL ON FUNCTION yoao_inference_gpu_v1.gpu_authority_step(text,text) FROM "{self._role_name}"'
                )
            )
            await conn.execute(
                text(
                    f'REVOKE ALL ON SCHEMA yoao_inference_gpu_v1 FROM "{self._role_name}"'
                )
            )
            await conn.execute(
                text(f'REVOKE ALL ON DATABASE "{db_name}" FROM "{self._role_name}"')
            )
            await conn.execute(text(f'DROP ROLE IF EXISTS "{self._role_name}"'))


async def _create_active_backends(
    test_engine: AsyncEngine,
    *,
    resource_id: str,
    budgets: tuple[int, ...],
    extra_params_factory,
):
    role_name = f"yoao_offline_gpu_{uuid4().hex[:12]}"
    role_pw = secrets.token_hex(16)
    db_name = test_engine.url.database
    async with test_engine.begin() as conn:
        await conn.execute(
            text(f'REVOKE CREATE, TEMP ON DATABASE "{db_name}" FROM PUBLIC')
        )
        await conn.execute(text("REVOKE CREATE ON SCHEMA public FROM PUBLIC"))
        await conn.execute(
            text(f"CREATE ROLE \"{role_name}\" LOGIN PASSWORD '{role_pw}'")
        )
        await conn.execute(
            text(f'GRANT CONNECT ON DATABASE "{db_name}" TO "{role_name}"')
        )
        await conn.execute(
            text(f'GRANT USAGE ON SCHEMA yoao_inference_gpu_v1 TO "{role_name}"')
        )
        await conn.execute(
            text(
                f"GRANT EXECUTE ON FUNCTION yoao_inference_gpu_v1.gpu_authority_policy(), "
                f'yoao_inference_gpu_v1.gpu_authority_step(text,text) TO "{role_name}"'
            )
        )
    dsn = test_engine.url.set(
        drivername="postgresql",
        username=role_name,
        password=role_pw,
    ).render_as_string(hide_password=False)
    pool = await asyncpg.create_pool(dsn=dsn, min_size=1, max_size=4)
    sessions = async_sessionmaker(
        test_engine, class_=AsyncSession, expire_on_commit=False
    )
    provider = _EphemeralGPUProvider(
        sessions,
        GPUAuthorityPoolData(pool, expected_role=role_name),
        pool,
        role_name,
        test_engine,
    )
    ids = []
    async with provider.begin() as db:
        for idx, budget in enumerate(budgets):
            bid = uuid4()
            ids.append(bid)
            db.add(
                MLBackendRegistry(
                    id=bid,
                    name=f"offline-test-{bid.hex[:8]}",
                    url=f"http://127.0.0.1:182{idx:02d}/{bid.hex[:8]}",
                    state="connected",
                    is_interactive=False,
                    auth_method="token",
                    auth_token="t" * 48,
                    gpu_resource_id=resource_id,
                    vram_budget_mb=budget,
                    eviction_priority=0,
                    extra_params=extra_params_factory(bid, idx),
                    source="manual",
                )
            )
        await db.flush()
        for bid in ids:
            await db.execute(
                text(
                    "UPDATE public.gpu_backend_fences SET runtime_epoch_high_water=1 WHERE backend_registry_id=:bid"
                ),
                {"bid": bid},
            )
            await db.execute(
                text(
                    "UPDATE public.gpu_backend_memberships SET state='active' WHERE backend_registry_id=:bid"
                ),
                {"bid": bid},
            )
    return provider, ids


class _FixedClock:
    def __init__(self, now_ts: float) -> None:
        self._now = now_ts

    def time(self) -> float:
        return self._now

    def monotonic(self) -> float:
        return self._now


async def _step(factory, action: str, arguments: dict):
    async with factory.transaction() as data:
        return await data.step(action, arguments)


async def _register_node(factory, node_id, deployment: str) -> None:
    async with factory.begin() as db:
        await InferenceTopologyData(db).register_plugin_deploy_node(
            node_id=node_id,
            deployment=deployment,
            token_sha256=hashlib.sha256(f"tok-{node_id}".encode()).hexdigest(),
        )


def _gpu_plugin_extra(
    backend_id,
    *,
    owner_node_id,
    host_boot_id,
    container_id: str,
    boot_id: str,
    revision: int = 4,
    status: str = "disabled",
):
    resource = {
        "gpu_resource_id": _RESOURCE_A,
        "physical_gpu_uuid": "GPU-11111111-2222-3333-4444-555555555555",
        "logical_device": "cuda:0",
    }
    launch = {
        "installation_id": str(backend_id),
        "registry_id": str(backend_id),
        "artifact": "registry.example/yolo@sha256:" + "a" * 64,
        "image_id": "sha256:" + "b" * 64,
        "container_id": container_id,
        "resource": resource,
    }
    if host_boot_id is not None:
        launch["host_boot_id"] = str(host_boot_id)
    return {
        "max_concurrency": 4,
        "plugin": {
            "installation_id": str(backend_id),
            "status": status,
            "revision": revision,
            "desired_state": "running",
            "intent_revision": 2,
            "owner_node_id": str(owner_node_id) if owner_node_id else None,
            "execution_mode": "container",
            "resource": resource,
            "manifest": {
                "plugin_id": "yolo",
                "version": "1.0.0",
                "publisher": "yoao",
                "license": "MIT",
                "artifact": "registry.example/yolo@sha256:" + "a" * 64,
                "sdk_compatibility": ">=1",
                "entrypoint": ["python3", "-m", "plugin"],
                "capabilities": ["inference", "detection"],
                "models": [
                    {
                        "id": "yolo",
                        "task": "detect",
                        "is_interactive": False,
                        "supported_prompts": ["none"],
                        "supported_inputs": ["full_image"],
                        "supported_geometric_outputs": ["bbox"],
                    }
                ],
                "pools": {"models": {"cap": 1}},
                "resource": {
                    "device": "cuda",
                    "memory_mb": 1024,
                    "gpu_memory_mb": 1024,
                },
                "asset_manifest_sha256": "c" * 64,
                "allowed_asset_sources": ["https://example.com"],
                "managed_model_compatibility": [],
            },
        },
        "plugin_lifecycle": {
            "launch": launch,
            "activation": {
                **launch,
                "endpoint": f"http://backend-{backend_id}",
                "boot_id": boot_id,
                "control_epoch": "1",
            },
            "stopped": [],
        },
    }


async def test_offline_termination_enforces_token_horizon_and_identity_fences(
    test_engine: AsyncEngine,
):
    node_a = uuid4()
    node_b = uuid4()
    boot_old = uuid4()
    boot_new = uuid4()
    cid_a = "a" * 64
    factory, ids = await _create_active_backends(
        test_engine,
        resource_id=_RESOURCE_A,
        budgets=(1024,),
        extra_params_factory=lambda bid, _i: _gpu_plugin_extra(
            bid,
            owner_node_id=node_a,
            host_boot_id=boot_old,
            container_id=cid_a,
            boot_id="plugin-boot-a",
        ),
    )
    backend_a = ids[0]
    try:
        await _register_node(factory, node_a, f"node-a-{uuid4().hex[:8]}")
        await _register_node(factory, node_b, f"node-b-{uuid4().hex[:8]}")
        await _install_live_health(
            factory, ids, resource_id=_RESOURCE_A, resident_backend_ids=frozenset(ids)
        )
        async with factory.begin() as db:
            row = await db.get(MLBackendRegistry, backend_a)
            endpoint = row.url
            fence = await db.get(GPUBackendFence, backend_a)
            fence.generation_high_water = 3
            fence.control_epoch_high_water = 1
            fence.token_expiry_high_water = datetime.now(UTC) + timedelta(minutes=2)

        def _req(owner=node_a, prev=boot_old, curr=boot_new):
            return GPUInstallationOfflineTerminateRequest(
                registry_id=backend_a,
                resource_id=_RESOURCE_A,
                endpoint=endpoint,
                boot_id="plugin-boot-a",
                operation_id=uuid4(),
                container_id=cid_a,
                pool_ids=["models"],
                termination_kind="host_reboot",
                owner_node_id=owner,
                previous_host_boot_id=prev,
                current_host_boot_id=curr,
                container_running=False,
            ).to_native_request_dict()

        wrong_owner = await _step(
            factory,
            "installation_offline_terminal",
            {
                "phase": "reserve",
                "request": _req(owner=node_b),
                "preparation": None,
                "ledger_source_generation": "3",
            },
        )
        assert wrong_owner == {
            "status": "blocked",
            "reason": "offline_termination_unproven",
        }

        wrong_boot = await _step(
            factory,
            "installation_offline_terminal",
            {
                "phase": "reserve",
                "request": _req(prev=uuid4()),
                "preparation": None,
                "ledger_source_generation": "3",
            },
        )
        assert wrong_boot == {
            "status": "blocked",
            "reason": "offline_termination_unproven",
        }

        before_horizon = await _step(
            factory,
            "installation_offline_terminal",
            {
                "phase": "reserve",
                "request": _req(),
                "preparation": None,
                "ledger_source_generation": "3",
            },
        )
        assert before_horizon["status"] == "blocked"
        assert before_horizon["reason"] == "token_horizon_not_passed"

        async with factory.begin() as db:
            fence = await db.get(GPUBackendFence, backend_a)
            fence.token_expiry_high_water = datetime.now(UTC) - timedelta(seconds=5)

        req_doc = _req()
        reserved = await _step(
            factory,
            "installation_offline_terminal",
            {
                "phase": "reserve",
                "request": req_doc,
                "preparation": None,
                "ledger_source_generation": "3",
            },
        )
        assert reserved["status"] == "prepared"
        prep = reserved["preparation"]
        assert prep["generation"] == "4"
        assert prep["termination_kind"] == "host_reboot"
        assert prep["settled"] is False

        committed = await _step(
            factory,
            "installation_offline_terminal",
            {
                "phase": "commit",
                "request": req_doc,
                "preparation": prep,
                "ledger_source_generation": "3",
            },
        )
        assert committed == {"status": "verified"}
    finally:
        await _cleanup_backends(factory, ids)


async def test_dual_backend_redis_targeted_offline_drain_preserves_peer_and_perf_bound(
    test_engine: AsyncEngine,
):
    redis = Redis.from_url(_TEST_REDIS_URL, decode_responses=True)
    await redis.flushdb()
    node_a = uuid4()
    boot_old = uuid4()
    boot_new = uuid4()
    cid_a = "a" * 64
    cid_b = "b" * 64
    factory, ids = await _create_active_backends(
        test_engine,
        resource_id=_RESOURCE_A,
        budgets=(1024, 2048),
        extra_params_factory=lambda bid, idx: _gpu_plugin_extra(
            bid,
            owner_node_id=node_a,
            host_boot_id=boot_old,
            container_id=cid_a if idx == 0 else cid_b,
            boot_id=f"plugin-boot-{idx}",
            status="disabled" if idx == 0 else "active",
        ),
    )
    backend_a, backend_b = ids[0], ids[1]
    try:
        await _register_node(factory, node_a, f"node-dual-{uuid4().hex[:8]}")
        await _install_live_health(
            factory, ids, resource_id=_RESOURCE_A, resident_backend_ids=frozenset(ids)
        )
        async with factory.begin() as db:
            row_a = await db.get(MLBackendRegistry, backend_a)
            endpoint_a = row_a.url
            fence_a = await db.get(GPUBackendFence, backend_a)
            fence_a.generation_high_water = 5
            fence_a.control_epoch_high_water = 1
            fence_a.token_expiry_high_water = datetime.now(UTC) - timedelta(seconds=10)

        store = GPUArbiterStore(redis, namespace=f"test-offline-{uuid4().hex[:8]}")
        now_ms = int(time.time() * 1000)
        domain_members = tuple(
            sorted(
                (
                    GPUBackendDomainMember(str(backend_a), 1, "active"),
                    GPUBackendDomainMember(str(backend_b), 1, "active"),
                ),
                key=lambda item: item.backend_id,
            )
        )
        boot = await store.reconcile_card(
            _RESOURCE_A,
            8192,
            expected_ledger_revision=None,
            expected_ledger_incarnation=None,
            backend_memberships=domain_members,
            allocations=(),
            lease_cleanup=None,
            ready=True,
            reconcile_deadline_ms=now_ms + 60000,
            repair_id=f"repair-{uuid4().hex}",
        )
        assert boot.status == "reconciled", (boot.status, boot.reason)
        keys = store.keys(_RESOURCE_A)
        await redis.hset(
            keys.allocations,
            mapping={
                str(backend_a): json.dumps(
                    {
                        "backend_id": str(backend_a),
                        "state": "reserving",
                        "budget_mb": 1024,
                        "generation": "5",
                        "eviction_priority": 0,
                        "evictable": False,
                        "max_concurrency": 4,
                        "reservation_lease_id": "lease-a-res",
                        "reservation_owner_id": "owner-a",
                        "last_used_at_ms": now_ms - 5000,
                        "not_evict_before_ms": 0,
                    }
                ),
                str(backend_b): json.dumps(
                    {
                        "backend_id": str(backend_b),
                        "state": "resident",
                        "budget_mb": 2048,
                        "generation": "7",
                        "eviction_priority": 0,
                        "evictable": False,
                        "max_concurrency": 4,
                        "last_used_at_ms": now_ms,
                        "not_evict_before_ms": now_ms + 1000,
                    }
                ),
            },
        )
        await redis.hset(
            keys.card,
            mapping={"committed_mb": "3072", "allocation_count": "2"},
        )
        await redis.hset(
            keys.leases(str(backend_a)),
            "lease-a-res",
            json.dumps(
                {
                    "lease_id": "lease-a-res",
                    "backend_id": str(backend_a),
                    "owner_id": "owner-a",
                    "generation": "5",
                    "operation": "predict",
                    "state": "active",
                    "created_at_ms": now_ms - 10000,
                    "heartbeat_deadline_ms": now_ms - 2000,
                    "hard_deadline_ms": now_ms - 2000,
                }
            ),
        )
        await redis.hset(
            keys.leases(str(backend_b)),
            "lease-b-live",
            json.dumps(
                {
                    "lease_id": "lease-b-live",
                    "backend_id": str(backend_b),
                    "owner_id": "owner-b",
                    "generation": "7",
                    "operation": "predict",
                    "state": "active",
                    "created_at_ms": now_ms,
                    "heartbeat_deadline_ms": now_ms + 60000,
                    "hard_deadline_ms": now_ms + 60000,
                }
            ),
        )
        await redis.hset(
            keys.card,
            "lease_counts",
            json.dumps({str(backend_a): 1, str(backend_b): 1}),
        )

        req = GPUInstallationOfflineTerminateRequest(
            registry_id=backend_a,
            resource_id=_RESOURCE_A,
            endpoint=endpoint_a,
            boot_id="plugin-boot-0",
            operation_id=uuid4(),
            container_id=cid_a,
            pool_ids=["models"],
            termination_kind="host_reboot",
            owner_node_id=node_a,
            previous_host_boot_id=boot_old,
            current_host_boot_id=boot_new,
            container_running=False,
        )

        demoted = []

        async def _demote(res_id):
            demoted.append(res_id)

        class _NoCloseStore:
            def __init__(self, inner):
                self._inner = inner

            def __getattr__(self, name):
                return getattr(self._inner, name)

            async def aclose(self):
                return None

        reply = await offline_terminate_gpu_installation(
            req,
            data=factory,
            store_factory=lambda: _NoCloseStore(store),
            readiness_demoter=_demote,
            clock=_FixedClock(time.time()),
        )
        assert reply.unloaded is False
        assert reply.offline_terminated is True
        assert reply.generation == "6"

        snap = await store.snapshot(_RESOURCE_A)
        alloc_by_id = {item.backend_id: item for item in snap.allocations}
        assert alloc_by_id[str(backend_a)].state == GPUAllocationState.UNLOADED
        assert alloc_by_id[str(backend_a)].generation == "6"
        assert alloc_by_id[str(backend_a)].reservation_lease_id is None
        assert alloc_by_id[str(backend_b)].state == GPUAllocationState.RESIDENT
        assert alloc_by_id[str(backend_b)].generation == "7"
        assert snap.committed_mb == 2048
        remaining_leases = {(lease.backend_id, lease.lease_id) for lease in snap.leases}
        assert remaining_leases == {(str(backend_b), "lease-b-live")}

        empty_store = GPUArbiterStore(redis, namespace=f"test-empty-{uuid4().hex[:8]}")
        replay_empty = await offline_terminate_gpu_installation(
            req,
            data=factory,
            store_factory=lambda: _NoCloseStore(empty_store),
            readiness_demoter=_demote,
            clock=_FixedClock(time.time()),
        )
        assert replay_empty.generation == "6"
        assert replay_empty.offline_terminated is True

        perf_store = GPUArbiterStore(redis, namespace=f"test-perf-{uuid4().hex[:8]}")
        await perf_store.reconcile_card(
            _RESOURCE_A,
            8192,
            expected_ledger_revision=None,
            expected_ledger_incarnation=None,
            backend_memberships=domain_members,
            allocations=(),
            lease_cleanup=None,
            ready=True,
            reconcile_deadline_ms=now_ms + 60000,
            repair_id=f"repair-perf-{uuid4().hex}",
        )
        pkeys = perf_store.keys(_RESOURCE_A)
        await redis.hset(
            pkeys.allocations,
            str(backend_a),
            json.dumps(
                {
                    "backend_id": str(backend_a),
                    "state": "resident",
                    "budget_mb": 1024,
                    "generation": "1",
                    "eviction_priority": 0,
                    "evictable": False,
                    "max_concurrency": 4,
                    "last_used_at_ms": now_ms - 5000,
                    "not_evict_before_ms": now_ms - 4000,
                }
            ),
        )
        await redis.hset(
            pkeys.card,
            mapping={"committed_mb": "1024", "allocation_count": "1"},
        )
        for i in range(4):
            await redis.hset(
                pkeys.leases(str(backend_a)),
                f"perf-lease-{i}",
                json.dumps(
                    {
                        "lease_id": f"perf-lease-{i}",
                        "backend_id": str(backend_a),
                        "owner_id": "owner-perf",
                        "generation": "1",
                        "operation": "predict",
                        "state": "active",
                        "created_at_ms": now_ms - 10000,
                        "heartbeat_deadline_ms": now_ms - 1000,
                        "hard_deadline_ms": now_ms - 1000,
                    }
                ),
            )
        await redis.hset(
            pkeys.card,
            "lease_counts",
            json.dumps({str(backend_a): 4, str(backend_b): 0}),
        )
        await perf_store.begin_installation_drain(
            _RESOURCE_A,
            backend_id=str(backend_a),
            membership_epoch=1,
            source_generation="1",
            generation="2",
            owner_id="perf-owner",
        )
        p_snap = await perf_store.snapshot(_RESOURCE_A)
        t0 = time.perf_counter()
        res_lua = await perf_store.conclude_offline_installation_leases(
            _RESOURCE_A,
            backend_id=str(backend_a),
            membership_epoch=1,
            generation="2",
            owner_id="perf-owner",
            ledger_incarnation=p_snap.ledger_incarnation,
            ledger_revision=p_snap.ledger_revision,
            cutoff_ms=int(time.time() * 1000),
        )
        lua_ms = (time.perf_counter() - t0) * 1000.0
        assert res_lua.status == "owned"
        assert lua_ms < 5.0, f"Offline conclude Lua took {lua_ms:.2f}ms (limit 5ms)"
    finally:
        await redis.flushdb()
        await redis.aclose()
        await _cleanup_backends(factory, ids)


async def test_offline_routing_reconcile_closes_dead_tracker_and_uncertain_scopes_only(
    test_engine: AsyncEngine,
):
    node_a = uuid4()
    boot_old = uuid4()
    boot_new = uuid4()
    cid_a = "c" * 64
    factory, ids = await _create_active_backends(
        test_engine,
        resource_id=_RESOURCE_A,
        budgets=(1024,),
        extra_params_factory=lambda bid, _i: _gpu_plugin_extra(
            bid,
            owner_node_id=node_a,
            host_boot_id=boot_old,
            container_id=cid_a,
            boot_id="sam3-boot-old",
            status="active",
        ),
    )
    backend_a = ids[0]
    try:
        await _register_node(factory, node_a, f"node-rt-{uuid4().hex[:8]}")
        await _install_live_health(
            factory, ids, resource_id=_RESOURCE_A, resident_backend_ids=frozenset(ids)
        )
        async with factory.begin() as db:
            row = await db.get(MLBackendRegistry, backend_a)
            endpoint = row.url
            old_boot_id = row.health_meta["residency"]["boot_id"]
            extra = dict(row.extra_params)
            extra["plugin_lifecycle"] = {
                **extra["plugin_lifecycle"],
                "activation": {
                    **extra["plugin_lifecycle"]["activation"],
                    "boot_id": old_boot_id,
                },
            }
            row.extra_params = extra
            fence = await db.get(GPUBackendFence, backend_a)
            fence.generation_high_water = 1
            fence.control_epoch_high_water = 1
            fence.token_expiry_high_water = datetime.now(UTC) - timedelta(seconds=5)

            realm = (
                await db.execute(
                    text("SELECT yoao_inference_routing_v1._routing_realm()")
                )
            ).scalar_one()
            epoch = uuid4()
            scope_uncertain = uuid4()
            scope_tracker = uuid4()
            scope_open_active = uuid4()
            now = datetime.now(UTC)
            tracker_job_id = uuid4()
            await db.execute(
                text(
                    """
                    INSERT INTO yoao_inference_routing_v1.video_execution_scope_permits (
                        scope_id, job_id, run_id, generation, request_id, command_sha256, transaction_id
                    ) VALUES (
                        :sid, :jid, :rid, 1, :reqid, :sha, pg_current_xact_id()
                    )
                    """
                ),
                {
                    "sid": scope_tracker,
                    "jid": tracker_job_id,
                    "rid": uuid4(),
                    "reqid": uuid4(),
                    "sha": "1" * 64,
                },
            )
            for sid, op_name, owner_val, state, closed, boot in (
                (scope_uncertain, "predict", "test", "uncertain", True, old_boot_id),
                (
                    scope_tracker,
                    "tracker",
                    f"tracker:{tracker_job_id}",
                    "active",
                    False,
                    old_boot_id,
                ),
                (
                    scope_open_active,
                    "predict",
                    "test",
                    "active",
                    False,
                    "sam3-boot-new",
                ),
            ):
                await db.execute(
                    text(
                        """
                        INSERT INTO yoao_inference_routing_v1.scopes (
                            id, command_sha256, registry_id, pool_id, project_id, mode,
                            owner, operation, generation, config_revision, eligibility_revision,
                            authority_epoch, realm, state, closed, heartbeat_deadline,
                            admission_expires_at, reservation_boot_id
                        ) VALUES (
                            :id, :sha, :rid, NULL, NULL, 'direct',
                            :owner, :op, NULL, 1, 1,
                            :epoch, :realm, :state, :closed, :hb,
                            :exp, :boot
                        )
                        """
                    ),
                    {
                        "id": sid,
                        "sha": "1" * 64,
                        "rid": backend_a,
                        "owner": owner_val,
                        "op": op_name,
                        "epoch": epoch,
                        "realm": realm,
                        "state": state,
                        "closed": closed,
                        "hb": now - timedelta(seconds=30),
                        "exp": now - timedelta(seconds=30),
                        "boot": boot,
                    },
                )
            await db.execute(
                text(
                    """
                    INSERT INTO yoao_inference_routing_v1.attempts (
                        id, scope_id, method, path, transport_identity_sha256,
                        state, status_code, reason, dispatch_state
                    ) VALUES (
                        :aid, :sid, 'POST', '/predict', :sha,
                        'uncertain', NULL, 'timeout', 'unmanaged'
                    )
                    """
                ),
                {"aid": uuid4(), "sid": scope_uncertain, "sha": "2" * 64},
            )

        with pytest.raises(ValueError):
            async with factory.begin() as db:
                await InferenceTopologyData(db).reconcile_offline_host_reboot_scopes(
                    backend_a, old_boot_id=old_boot_id, termination_kind="host_reboot"
                )

        req_doc = GPUInstallationOfflineTerminateRequest(
            registry_id=backend_a,
            resource_id=_RESOURCE_A,
            endpoint=endpoint,
            boot_id=old_boot_id,
            operation_id=uuid4(),
            container_id=cid_a,
            pool_ids=["models"],
            termination_kind="host_reboot",
            owner_node_id=node_a,
            previous_host_boot_id=boot_old,
            current_host_boot_id=boot_new,
            container_running=False,
        ).to_native_request_dict()
        res = await _step(
            factory,
            "installation_offline_terminal",
            {
                "phase": "reserve",
                "request": req_doc,
                "preparation": None,
                "ledger_source_generation": "1",
            },
        )
        assert res["status"] == "prepared"
        assert await _step(
            factory,
            "installation_offline_terminal",
            {
                "phase": "commit",
                "request": req_doc,
                "preparation": res["preparation"],
                "ledger_source_generation": "1",
            },
        ) == {"status": "verified"}

        async with factory.begin() as db:
            summary = await InferenceTopologyData(
                db
            ).reconcile_offline_host_reboot_scopes(
                backend_a, old_boot_id=old_boot_id, termination_kind="host_reboot"
            )
            assert summary["reconciled_scopes"] == 1
            assert summary["reconciled_attempts"] == 1
            assert summary["retired_tracker_scopes"] == 1

            states = dict(
                (
                    await db.execute(
                        text(
                            "SELECT id, state FROM yoao_inference_routing_v1.scopes WHERE registry_id = :rid"
                        ),
                        {"rid": backend_a},
                    )
                ).all()
            )
            assert states[scope_uncertain] == "reconciled"
            assert states[scope_tracker] == "reconciled"
            assert states[scope_open_active] == "active"

            tracker_retired = (
                await db.execute(
                    text(
                        "SELECT yoao_inference_routing_v1._tracker_scopes_physically_retired(:rid)"
                    ),
                    {"rid": backend_a},
                )
            ).scalar_one()
            assert tracker_retired is True
    finally:
        async with factory.begin() as db:
            await db.execute(
                text(
                    "DELETE FROM yoao_inference_routing_v1.scope_retirements WHERE registry_id = :rid"
                ),
                {"rid": backend_a},
            )
            await db.execute(
                text(
                    "DELETE FROM yoao_inference_routing_v1.attempts WHERE scope_id IN (SELECT id FROM yoao_inference_routing_v1.scopes WHERE registry_id = :rid)"
                ),
                {"rid": backend_a},
            )
            await db.execute(
                text(
                    "DELETE FROM yoao_inference_routing_v1.scopes WHERE registry_id = :rid"
                ),
                {"rid": backend_a},
            )
        await _cleanup_backends(factory, ids)
