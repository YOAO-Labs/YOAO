"""ISM-04 regression tests for /health ready:false rejection and connected error_message reset."""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest

from yoao_inference.backend_transport import BackendTransport
from yoao_inference.health import BackendHealthCoordinator
from yoao_inference.health_data_postgres import BackendHealthRow
from yoao.contracts.inference.capabilities import CapabilityLimits


class _StubOptions:
    ml_health_timeout = 2.0
    ml_predict_timeout = 5.0


@asynccontextmanager
async def _noop_dispatch(_op, _scope):
    yield None


def _make_transport(handler) -> BackendTransport:
    backend = SimpleNamespace(
        id=uuid4(),
        url="http://plugin.example.test:8000",
        auth_method="none",
        auth_token=None,
        gpu_resource_id=None,
        vram_budget_mb=None,
        extra_params={},
        health_meta=None,
    )
    transport = BackendTransport(
        backend,
        options=_StubOptions(),
        dispatch_context=_noop_dispatch,
        observe=lambda *_args: None,
    )
    mock_transport = httpx.MockTransport(handler)
    transport._http_client = lambda timeout: httpx.AsyncClient(
        transport=mock_transport, timeout=timeout
    )
    return transport


@pytest.mark.asyncio
async def test_backend_transport_health_rejects_ready_false_even_on_200():
    transport = _make_transport(
        lambda request: httpx.Response(200, json={"status": "ok", "ready": False})
    )
    assert await transport.health() is False
    ok, meta = await transport.health_meta()
    assert ok is False
    assert meta is None


@pytest.mark.asyncio
async def test_backend_transport_health_accepts_ready_true_or_absent():
    transport_ready = _make_transport(
        lambda request: httpx.Response(
            200, json={"status": "ok", "ready": True, "loaded": True}
        )
    )
    assert await transport_ready.health() is True
    ok, meta = await transport_ready.health_meta()
    assert ok is True
    assert meta == {"loaded": True}

    transport_legacy = _make_transport(
        lambda request: httpx.Response(200, json={"status": "ok", "loaded": False})
    )
    assert await transport_legacy.health() is True


@pytest.mark.asyncio
async def test_health_service_clears_error_message_on_recovery_to_connected():
    now = datetime.now(timezone.utc)
    registry_id = uuid4()
    row = BackendHealthRow(
        id=registry_id,
        name="plugin",
        url="http://plugin.example.test:8000",
        state="error",
        is_interactive=False,
        auth_method="none",
        auth_token=None,
        extra_params={},
        gpu_resource_id=None,
        vram_budget_mb=None,
        eviction_priority=0,
        health_meta=None,
        source="manual",
        error_message="previous connection refused",
        last_checked_at=now - timedelta(minutes=5),
        created_at=now - timedelta(hours=1),
        updated_at=now - timedelta(minutes=5),
    )

    class _FakeData:
        def __init__(self) -> None:
            self.written: dict | None = None

        async def get_backend(self, rid):
            return row

        async def clock_timestamp(self):
            return now

        async def lock_current_backend(self, rid):
            return row

        async def write_health(self, rid, values):
            self.written = dict(values)
            row.state = values["state"]
            if "error_message" in values:
                row.error_message = values["error_message"]
            return 1

        async def refresh_backend(self, backend):
            return None

        async def read_member_pool(self, rid):
            return None

    class _FakeProbe:
        async def health_meta(self, *, gpu_health_challenge=None):
            return True, {"loaded": True}

        async def setup(self):
            return None

    data = _FakeData()
    coordinator = BackendHealthCoordinator(
        data,
        client_factory=lambda _backend: _FakeProbe(),
        capability_limits_factory=CapabilityLimits,
    )
    ok = await coordinator.check_health(registry_id)
    assert ok is True
    assert data.written is not None
    assert data.written["state"] == "connected"
    assert data.written["error_message"] is None
    assert row.error_message is None
