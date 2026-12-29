from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime
from types import SimpleNamespace
from uuid import uuid4
import time

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from yoao.contracts.protocol_v2.lifecycle import (
    LifecycleModeResponse,
    LifecycleResetResponse,
    verify_admission_token,
)

from yoao_inference.backend_transport import GPU_HEALTH_CHALLENGE_ECHO_MARKER
from yoao_inference.gpu.contracts import GPUArbiterDispatchError, GPUArbiterErrorCode
from yoao_inference.gpu.installation_activation import activate_gpu_installation
from yoao_inference.gpu.installation_bootstrap import bootstrap_gpu_installation
from yoao_inference.gpu.installation_quiescence import quiesce_gpu_installation
from yoao_inference.gpu.signing import GPUAdmissionTokenSigner
from yoao.contracts.inference.gpu import (
    GPUInstallationControlRequest,
    GPUProcessLaunchIdentity,
)
from yoao.contracts.inference.plugin import (
    PluginInstallation,
    PluginManifest,
    PluginProcessLaunchReceipt,
    PluginResourceBinding,
)


class Clock:
    def __init__(self):
        self.now = float(int(time.time()))
        self.elapsed = 0.0

    def time(self):
        return self.now + self.elapsed

    def monotonic(self):
        return self.elapsed

    async def sleep(self, duration):
        self.elapsed += duration


class BootstrapHarness:
    def __init__(self):
        self.request = GPUInstallationControlRequest(
            registry_id=uuid4(),
            resource_id="node/GPU-a",
            endpoint="http://backend:8000",
            boot_id="boot-1",
            operation_id=uuid4(),
            container_id="a" * 64,
            pool_ids=["embeddings", "models"],
        )
        self.endpoint = SimpleNamespace(
            url=self.request.endpoint,
            gpu_resource_id=self.request.resource_id,
            endpoint_sha256="prepared-endpoint",
        )
        self.clock = Clock()
        self.key = Ed25519PrivateKey.generate()
        self.signer = GPUAdmissionTokenSigner(active_kid="test", _private_key=self.key)
        self.events = []
        self.gate = "legacy"
        self.epoch = None
        self.horizon_responses = 0
        self.block_reason = None
        self.expired = False
        self.health_mutations = {}
        self.fail_phase = None
        self.replay_challenge = False
        self.complete = False
        self.demote_failure = False

    def residency(self):
        r = self.request
        return {
            "state": "unloaded",
            "gpu_loaded": False,
            "active_requests": 0,
            "builders": 0,
            "borrowers": 0,
            "draining": False,
            "evictable": False,
            "generation": None,
            "pools": {
                p: {"resident": False, "device": None, "provider": None}
                for p in r.pool_ids
            },
            "boot_id": r.boot_id,
            "lifecycle_gate": self.gate,
            "control_epoch": self.epoch,
            "identity": {
                "audience": "aap-gpu-lifecycle",
                "backend_registry_id": str(r.registry_id),
                "gpu_resource_id": r.resource_id,
            },
        }

    async def open_owned(self, registry_id, *, request_id, purpose, binding):
        self.events.append(("open", purpose))
        return self.endpoint

    async def health_meta(
        self, endpoint, *, request_id, gpu_health_challenge, timeout_seconds
    ):
        index = sum(event[0] == "health" for event in self.events)
        self.events.append(("health", gpu_health_challenge))
        residency = self.residency()
        residency.update(self.health_mutations.get(index, {}))
        echo = "replayed" if self.replay_challenge else gpu_health_challenge
        return True, {GPU_HEALTH_CHALLENGE_ECHO_MARKER: echo, "residency": residency}

    @asynccontextmanager
    async def transaction(self):
        self.events.append(("begin",))
        try:
            yield self
        except BaseException:
            self.events.append(("rollback",))
            raise
        else:
            self.events.append(("commit",))

    async def step(self, operation, payload):
        assert operation == "installation_control"
        self.events.append(("native", payload))
        assert payload["request"]["registry_id"] == str(self.request.registry_id)
        assert payload["request"]["boot_id"] == self.request.boot_id
        assert (
            datetime.fromisoformat(payload["probe_started_at"]).timestamp()
            <= self.clock.time()
        )
        if self.block_reason:
            return {"status": "blocked", "reason": self.block_reason}
        if self.complete:
            return {"status": "complete", "preparation": {"control_epoch": "8"}}
        if self.horizon_responses:
            self.horizon_responses -= 1
            return {"status": "blocked", "reason": "control_token_horizon"}
        expiry = (
            payload["probe_started_at"] if self.expired else payload["token_expires_at"]
        )
        return {
            "status": "prepared",
            "preparation": {
                "control_epoch": "7" if payload["phase"] == "reset" else "8",
                "token_expires_at": expiry,
            },
        }

    @asynccontextmanager
    async def control_binding(self, registry_id, *, request_id, operation):
        self.events.append(("binding", operation))
        yield object()

    def verify(self, phase, request, token):
        claims = verify_admission_token(token, keyring={"test": self.key.public_key()})
        self.events.append((phase, claims))
        assert claims.backend_registry_id == str(self.request.registry_id)
        assert claims.gpu_resource_id == self.request.resource_id
        assert claims.boot_id == self.request.boot_id
        assert claims.control_epoch == request.control_epoch
        assert claims.scope.value == ("reset" if phase == "reset" else "mode")
        assert (
            claims.operation
            == f"installation:{'reset' if phase == 'reset' else 'mode_enforce'}"
        )
        assert claims.owner == f"installation:{self.request.operation_id}"
        assert claims.generation is None
        if self.fail_phase == phase:
            raise RuntimeError("control unavailable")
        self.epoch = request.control_epoch

    async def lifecycle_reset(
        self, endpoint, request, token, *, request_id, timeout_seconds
    ):
        self.verify("reset", request, token)
        self.gate = "legacy"
        return LifecycleResetResponse.model_validate(
            {
                "ok": True,
                "control_epoch": self.epoch,
                "unloaded": True,
                "unloaded_count": 0,
                "residency": self.residency(),
            }
        )

    async def lifecycle_mode(
        self, endpoint, request, token, *, request_id, timeout_seconds
    ):
        self.verify("mode", request, token)
        assert request.gate.value == "enforce"
        self.gate = "enforce"
        return LifecycleModeResponse.model_validate(
            {
                "ok": True,
                "gate": "enforce",
                "control_epoch": self.epoch,
                "residency": self.residency(),
            }
        )

    async def demote(self, resource_id):
        assert resource_id == self.request.resource_id
        self.events.append(("demote", resource_id))
        if self.demote_failure:
            raise RuntimeError("readiness demotion failed")

    async def bootstrap(self):
        return await bootstrap_gpu_installation(
            self.request,
            data=self,
            signer_factory=lambda: self.signer,
            endpoint_source=self,
            backend_transport=self,
            clock=self.clock,
            readiness_demoter=self.demote,
        )


@pytest.fixture
def harness():
    return BootstrapHarness()


@pytest.mark.asyncio
async def test_bootstrap_signs_reset_then_enforce_for_exact_inactive_installation(
    harness,
):
    assert await harness.bootstrap() == "8"
    events = [event[0] for event in harness.events]
    assert [
        event for event in events if event in {"health", "native", "reset", "mode"}
    ] == [
        "health",
        "native",
        "reset",
        "health",
        "native",
        "mode",
        "health",
    ]
    assert [
        event
        for event in events
        if event in {"begin", "native", "demote", "commit", "reset", "mode"}
    ] == [
        "begin",
        "native",
        "demote",
        "commit",
        "reset",
        "begin",
        "native",
        "demote",
        "commit",
        "mode",
    ]
    native = [event[1] for event in harness.events if event[0] == "native"]
    assert [item["phase"] for item in native] == ["reset", "mode_enforce"]
    assert native[1]["residency"]["control_epoch"] == "7"
    challenges = [event[1] for event in harness.events if event[0] == "health"]
    assert len(set(challenges)) == 3


@pytest.mark.asyncio
async def test_demotion_failure_rolls_back_preparation_before_control(harness):
    harness.demote_failure = True
    with pytest.raises(RuntimeError, match="readiness demotion failed"):
        await harness.bootstrap()
    events = [event[0] for event in harness.events]
    assert [
        event
        for event in events
        if event in {"begin", "native", "demote", "commit", "rollback", "reset", "mode"}
    ] == [
        "begin",
        "native",
        "demote",
        "rollback",
    ]


def already_enforced_busy(harness):
    harness.complete = True
    harness.gate, harness.epoch = "enforce", "8"
    resident = {
        "state": "resident",
        "gpu_loaded": True,
        "generation": "12",
        "evictable": True,
        "active_requests": 1,
        "builders": 1,
        "borrowers": 1,
        "pools": {
            "embeddings": {"resident": True, "device": "cuda:0", "provider": None},
            "models": {"resident": False, "device": None, "provider": None},
        },
    }
    harness.health_mutations = {0: resident, 1: dict(resident)}


@pytest.mark.asyncio
async def test_native_complete_reuses_matching_busy_enforced_installation(harness):
    already_enforced_busy(harness)
    assert await harness.bootstrap() == "8"
    events = [event[0] for event in harness.events]
    assert [
        event for event in events if event in {"health", "native", "reset", "mode"}
    ] == [
        "health",
        "native",
        "health",
    ]
    assert (
        harness.events[events.index("native")][1]["residency"]["active_requests"] == 1
    )
    assert "demote" not in events
    challenges = [event[1] for event in harness.events if event[0] == "health"]
    assert len(challenges) == 2 and challenges[0] != challenges[1]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mutation",
    [
        {"boot_id": "wrong"},
        {"control_epoch": "9"},
        {"lifecycle_gate": "legacy"},
        {"draining": True},
        {"pools": {"models": {"resident": True}}},
        {"gpu_loaded": False},
        {"identity": {"audience": "other"}},
    ],
)
async def test_native_complete_still_requires_coherent_fresh_same_identity(
    harness, mutation
):
    already_enforced_busy(harness)
    harness.health_mutations[1].update(mutation)
    with pytest.raises(GPUArbiterDispatchError):
        await harness.bootstrap()
    assert not any(event[0] in {"reset", "mode"} for event in harness.events)


@pytest.mark.asyncio
async def test_horizon_wait_reprobes_before_authorizing_reset(harness):
    harness.horizon_responses = 2
    assert await harness.bootstrap() == "8"
    native = [event[1] for event in harness.events if event[0] == "native"]
    assert [item["phase"] for item in native] == [
        "reset",
        "reset",
        "reset",
        "mode_enforce",
    ]
    assert [item["probe_started_at"] for item in native[:3]] == sorted(
        {item["probe_started_at"] for item in native[:3]}
    )
    challenges = [event[1] for event in harness.events if event[0] == "health"]
    assert len(challenges) == len(set(challenges)) == 5


@pytest.mark.asyncio
async def test_reset_horizon_wait_does_not_consume_enforce_phase_deadline(harness):
    step = harness.step

    async def distinct_horizons(operation, payload):
        horizon = 239.5 if payload["phase"] == "reset" else 269.5
        harness.block_reason = (
            "control_token_horizon" if harness.clock.elapsed < horizon else None
        )
        return await step(operation, payload)

    harness.step = distinct_horizons
    assert await harness.bootstrap() == "8"
    assert harness.clock.elapsed >= 269.5
    assert harness.gate == "enforce"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "reason", ["stale_health", "registry_active", "identity_changed", "registry_busy"]
)
async def test_native_rejection_never_sends_signed_control(harness, reason):
    harness.block_reason = reason
    with pytest.raises(GPUArbiterDispatchError) as failure:
        await harness.bootstrap()
    assert failure.value.status_code == 503
    code = (
        GPUArbiterErrorCode.CAPACITY_UNAVAILABLE
        if reason == "registry_busy"
        else GPUArbiterErrorCode.NOT_READY
    )
    assert failure.value.error_code == code.value
    assert not any(event[0] in {"reset", "mode"} for event in harness.events)


@pytest.mark.asyncio
async def test_expired_native_preparation_is_not_signed(harness):
    harness.expired = True
    with pytest.raises(GPUArbiterDispatchError):
        await harness.bootstrap()
    assert not any(event[0] in {"reset", "mode"} for event in harness.events)


@pytest.mark.asyncio
async def test_horizon_timeout_never_sends_control(harness):
    harness.horizon_responses = 1000
    with pytest.raises(GPUArbiterDispatchError):
        await harness.bootstrap()
    assert harness.clock.elapsed == 240.0
    assert not any(event[0] in {"reset", "mode"} for event in harness.events)


@pytest.mark.asyncio
async def test_unmatched_challenge_never_reaches_native_preparation(harness):
    harness.replay_challenge = True
    with pytest.raises(GPUArbiterDispatchError):
        await harness.bootstrap()
    assert not any(event[0] in {"native", "reset", "mode"} for event in harness.events)


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["reset", "mode"])
async def test_control_failure_does_not_report_bootstrap_success(harness, phase):
    harness.fail_phase = phase
    with pytest.raises(RuntimeError, match="control unavailable"):
        await harness.bootstrap()
    if phase == "reset":
        assert not any(event[0] == "mode" for event in harness.events)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mutation",
    [
        {"boot_id": "wrong"},
        {"control_epoch": "7"},
        {"lifecycle_gate": "legacy"},
        {"pools": {"models": {}}},
        {"identity": {"audience": "other"}},
        {"state": "resident"},
        {"gpu_loaded": True},
        {"generation": "1"},
        {"evictable": True},
        {"draining": True},
        {"active_requests": 1},
        {"builders": 1},
        {"borrowers": 1},
        {"pools": {"embeddings": {"resident": True}, "models": {"resident": False}}},
    ],
)
async def test_final_health_must_match_enforced_process_and_all_pools(
    harness, mutation
):
    harness.health_mutations[2] = mutation
    with pytest.raises(GPUArbiterDispatchError):
        await harness.bootstrap()
    assert any(event[0] == "mode" for event in harness.events)


@pytest.mark.asyncio
async def test_p2b_uv_venv_gpu_activation_bootstrap_and_quiesce_enforce_typed_process_identity():
    reg_id = uuid4()
    gpu_uuid = "GPU-11111111-2222-3333-4444-555555555555"
    proc_identity = GPUProcessLaunchIdentity(
        pid=54321,
        pgid=54321,
        start_ticks="99887766",
        launch_generation=2,
        python_executable="/srv/yoao/uv/venv/bin/python",
        venv_path="/srv/yoao/uv/venv",
        entrypoint=["python", "server.py", "--port", "18105"],
        lockfile_sha256="a" * 64,
        entrypoint_sha256="b" * 64,
    )
    manifest = PluginManifest.model_validate(
        {
            "plugin_id": "yoao.infer.uvcuda",
            "version": "1.0.0",
            "publisher": "YOAO",
            "license": "Apache-2.0",
            "execution_mode": "uv_venv",
            "entrypoint": ["python", "server.py", "--port", "18105"],
            "lockfile_sha256": "a" * 64,
            "capabilities": ["inference", "ocr"],
            "models": [
                {
                    "id": "ocr-cuda",
                    "task": "ocr",
                    "is_interactive": False,
                    "supported_prompts": ["auto"],
                    "supported_inputs": ["image"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ],
            "pools": {"embeddings": {"cap": 1}, "models": {"cap": 1}},
            "resource": {"device": "cuda", "memory_mb": 2048, "gpu_memory_mb": 4096},
        }
    )
    binding = PluginResourceBinding(
        gpu_resource_id="node/GPU-a",
        physical_gpu_uuid=gpu_uuid,
        logical_device="cuda:0",
    )
    installation = PluginInstallation(
        installation_id=reg_id,
        execution_mode="uv_venv",
        status="prepared",
        revision=3,
        manifest=manifest,
        resource=binding,
    )
    launch_receipt = PluginProcessLaunchReceipt(
        installation_id=reg_id,
        registry_id=reg_id,
        pid=54321,
        pgid=54321,
        start_ticks="99887766",
        launch_generation=2,
        python_executable="/srv/yoao/uv/venv/bin/python",
        venv_path="/srv/yoao/uv/venv",
        entrypoint=["python", "server.py", "--port", "18105"],
        lockfile_sha256="a" * 64,
        entrypoint_sha256="b" * 64,
        resource=binding,
    )

    def _make_harness(stopped_gen: int) -> BootstrapHarness:
        h = BootstrapHarness()
        h.request = GPUInstallationControlRequest(
            registry_id=reg_id,
            resource_id="node/GPU-a",
            endpoint="http://127.0.0.1:18105",
            boot_id="boot-uv-2",
            operation_id=uuid4(),
            process_identity=proc_identity,
            pool_ids=["embeddings", "models"],
        )
        old_proc = {
            **proc_identity.model_dump(mode="json"),
            "pid": 11111,
            "pgid": 11111,
            "start_ticks": "111222",
            "launch_generation": stopped_gen,
        }
        h.endpoint = SimpleNamespace(
            registry_id=reg_id,
            url=h.request.endpoint,
            gpu_resource_id=h.request.resource_id,
            endpoint_sha256="prepared-uv-endpoint",
            extra_params={
                "plugin": installation.model_dump(mode="json"),
                "plugin_lifecycle": {
                    "launch": launch_receipt.model_dump(mode="json"),
                    "stopped": [{"boot_id": "boot-uv-1", "process_identity": old_proc}],
                },
            },
        )
        return h

    harness = _make_harness(stopped_gen=1)
    act_reply = await activate_gpu_installation(
        harness.request,
        data=harness,
        signer_factory=lambda: harness.signer,
        endpoint_source=harness,
        backend_transport=harness,
        readiness_demoter=harness.demote,
        enforce=True,
        clock=harness.clock,
    )
    assert act_reply.control_epoch == "8"
    native_payloads = [event[1] for event in harness.events if event[0] == "native"]
    assert len(native_payloads) == 2
    for item in native_payloads:
        assert "container_id" not in item["request"]
        assert item["request"]["process_identity"]["launch_generation"] == 2

    stale_harness = _make_harness(stopped_gen=2)
    with pytest.raises(GPUArbiterDispatchError, match="identity changed"):
        await activate_gpu_installation(
            stale_harness.request,
            data=stale_harness,
            signer_factory=lambda: stale_harness.signer,
            endpoint_source=stale_harness,
            backend_transport=stale_harness,
            readiness_demoter=stale_harness.demote,
            enforce=True,
            clock=stale_harness.clock,
        )

    import yoao_inference.gpu.installation_quiescence as quiesce_mod

    class _FakeLedgerStore:
        async def snapshot(self, _rid):
            return SimpleNamespace(transition=None, allocations=[])

        async def begin_installation_drain(self, *_args, **_kwargs):
            return SimpleNamespace(status="owned")

        async def finish_installation_drain(self, *_args, **_kwargs):
            return SimpleNamespace(status="settled")

        async def release_installation_drain(self, *_args, **_kwargs):
            return SimpleNamespace(status="released")

        async def aclose(self):
            return None

    class _QuiesceData:
        def __init__(self, *, settled_first: bool):
            self.settled_first = settled_first
            self.terminal_requests = []

        @asynccontextmanager
        async def transaction(self):
            yield self

        async def step(self, operation, payload):
            if operation == "membership_candidates":
                return {
                    "candidates": [
                        {
                            "backend_id": str(reg_id),
                            "state": "active",
                            "membership_epoch": 1,
                            "pool_ids": ["embeddings", "models"],
                        }
                    ]
                }
            assert operation == "installation_terminal"
            assert "container_id" not in payload["request"]
            assert payload["request"]["process_identity"]["launch_generation"] == 2
            self.terminal_requests.append(payload["phase"])
            if payload["phase"] in {"reserve", "authorize"}:
                return {
                    "status": "prepared",
                    "preparation": {
                        "generation": "9",
                        "source_generation": "8",
                        "control_epoch": "8",
                        "membership_epoch": 1,
                        "token_expires_at": payload["token_expires_at"],
                        "settled": self.settled_first,
                    },
                }
            assert payload["phase"] in {"verify", "commit"}
            return {"status": "verified"}

        async def open_installation_terminal(
            self, rid, *, request_id, request, preparation, endpoint_sha256
        ):
            assert rid == reg_id
            assert "container_id" not in request
            assert request["process_identity"]["launch_generation"] == 2
            return SimpleNamespace(
                registry_id=reg_id,
                request_id=request_id,
                purpose="terminal_drain",
                authority=None,
                endpoint_sha256=endpoint_sha256,
                url=harness.request.endpoint,
                gpu_resource_id=harness.request.resource_id,
            )

        async def open_owned(self, rid, *, request_id, purpose, binding):
            return await harness.open_owned(
                rid, request_id=request_id, purpose=purpose, binding=binding
            )

        async def lifecycle_terminal_drain(
            self, _ep, _grant, *, registry_id, request_id, timeout_seconds
        ):
            return {
                "registry_id": str(registry_id),
                "gpu_resource_id": harness.request.resource_id,
                "boot_id": harness.request.boot_id,
                "operation_id": str(harness.request.operation_id),
                "control_epoch": "8",
                "generation": "9",
                "pool_ids": ["embeddings", "models"],
                "unloaded": True,
            }

        async def health_meta(
            self, endpoint, *, request_id, gpu_health_challenge, timeout_seconds
        ):
            return await harness.health_meta(
                endpoint,
                request_id=request_id,
                gpu_health_challenge=gpu_health_challenge,
                timeout_seconds=timeout_seconds,
            )

    orig_ensure_domain = quiesce_mod.ensure_installation_domain
    try:

        async def _noop_ensure_domain(*_a, **_kw):
            return None

        quiesce_mod.ensure_installation_domain = _noop_ensure_domain

        q_settled = _QuiesceData(settled_first=True)
        q_reply = await quiesce_gpu_installation(
            harness.request,
            data=q_settled,
            store_factory=_FakeLedgerStore,
            signer_factory=lambda: harness.signer,
            endpoint_source=q_settled,
            backend_transport=q_settled,
            readiness_demoter=harness.demote,
            clock=harness.clock,
        )
        assert q_settled.terminal_requests == ["reserve", "authorize", "verify"]
        assert q_reply.container_id is None
        assert q_reply.process_identity == proc_identity
        assert q_reply.unloaded is True

        q_unsettled = _QuiesceData(settled_first=False)
        q_reply2 = await quiesce_gpu_installation(
            harness.request,
            data=q_unsettled,
            store_factory=_FakeLedgerStore,
            signer_factory=lambda: harness.signer,
            endpoint_source=q_unsettled,
            backend_transport=q_unsettled,
            readiness_demoter=harness.demote,
            clock=harness.clock,
        )
        assert q_unsettled.terminal_requests == [
            "reserve",
            "authorize",
            "verify",
            "commit",
        ]
        assert q_reply2.container_id is None
        assert q_reply2.process_identity == proc_identity
        assert q_reply2.unloaded is True
    finally:
        quiesce_mod.ensure_installation_domain = orig_ensure_domain
