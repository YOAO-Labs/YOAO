"""ISM-04 regression tests for resumable plugin activation saga and health DB invariants."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from uuid import UUID, uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from yoao_inference_contract.routing import RoutingEpochView, RoutingUnavailable
from app.services.plugin_installation_observation import PluginObservationRejected
from tests.test_plugin_installation_api import BASE, payload

pytestmark = pytest.mark.asyncio


async def _prepare_cpu_plugin(httpx_client, headers) -> tuple[UUID, dict]:
    inst_id = uuid4()
    body = payload(inst_id)
    body["url"] = f"http://detector-{inst_id.hex[:8]}.example.test:8000"
    resp = await httpx_client.post(BASE, headers=headers, json=body)
    assert resp.status_code == 200, resp.text
    return inst_id, body


def _receipt_payload(inst_id: UUID, body: dict) -> dict:
    return {
        "installation_id": str(inst_id),
        "registry_id": str(inst_id),
        "artifact": body["manifest"]["artifact"],
        "image_id": "sha256:" + "c" * 64,
        "container_id": "d" * 64,
        "resource": body["resource"],
    }


async def test_plugin_activate_saga_resumes_after_endpoint_and_routing_faults(
    httpx_client, db_session, super_admin, monkeypatch
):
    from app.api.v1 import admin_plugin_installations as routes

    _, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    inst_id, body = await _prepare_cpu_plugin(httpx_client, headers)
    receipt = _receipt_payload(inst_id, body)
    activate_body = {"expected_revision": 1, "receipt": receipt}

    obs_calls = {"n": 0}

    async def flaky_observe(db, reserved, rcpt, qualification):
        obs_calls["n"] += 1
        if obs_calls["n"] == 1:
            raise PluginObservationRejected("transient probe failure")
        return {
            **rcpt.model_dump(mode="json"),
            "endpoint": body["url"],
            "boot_id": "boot-saga-1",
            "control_epoch": None,
        }

    route_calls = {"n": 0}

    async def flaky_reconcile(self, operation, req_body, *, request_id=None):
        route_calls["n"] += 1
        if route_calls["n"] == 1:
            raise RoutingUnavailable()
        return RoutingEpochView(
            control_id=UUID(req_body["control_id"]),
            registry_id=UUID(req_body["registry_id"]),
            phase="completed",
            authority_epoch=uuid4(),
            backend_incarnation=uuid4(),
        )

    monkeypatch.setattr(routes, "observe_plugin_endpoint", flaky_observe)
    monkeypatch.setattr(routes.RoutingAuthority, "execute", flaky_reconcile)

    r1 = await httpx_client.post(
        f"{BASE}/{inst_id}/activate", headers=headers, json=activate_body
    )
    assert r1.status_code == 409, r1.text
    phase1 = (
        await db_session.execute(
            text(
                "SELECT plugin_activation_phase FROM public.ml_backend_registry WHERE id = :id"
            ),
            {"id": inst_id},
        )
    ).scalar_one()
    assert phase1 == "launch_recorded"

    r2 = await httpx_client.post(
        f"{BASE}/{inst_id}/activate", headers=headers, json=activate_body
    )
    assert r2.status_code == 503, r2.text
    phase2 = (
        await db_session.execute(
            text(
                "SELECT plugin_activation_phase FROM public.ml_backend_registry WHERE id = :id"
            ),
            {"id": inst_id},
        )
    ).scalar_one()
    assert phase2 == "endpoint_observed"

    r3 = await httpx_client.post(
        f"{BASE}/{inst_id}/activate", headers=headers, json=activate_body
    )
    assert r3.status_code == 200, r3.text
    assert r3.json()["installation"]["status"] == "active"
    phase3 = (
        await db_session.execute(
            text(
                "SELECT plugin_activation_phase FROM public.ml_backend_registry WHERE id = :id"
            ),
            {"id": inst_id},
        )
    ).scalar_one()
    assert phase3 == "active"

    r4 = await httpx_client.post(
        f"{BASE}/{inst_id}/activate", headers=headers, json=activate_body
    )
    assert r4.status_code == 200, r4.text
    assert r4.json()["installation"]["status"] == "active"


async def test_health_write_backend_clears_error_message_and_checks_reject_dirty_connected(
    db_session,
):
    rid = uuid4()
    await db_session.execute(
        text(
            "INSERT INTO public.ml_backend_registry "
            "(id, name, url, state, error_message) "
            "VALUES (:id, 'health-test', :url, 'error', 'connection refused')"
        ),
        {"id": rid, "url": f"http://health-{rid.hex[:8]}.example.test:8000"},
    )
    await db_session.flush()

    written = await db_session.scalar(
        text(
            "SELECT yoao_inference_health_data_v1.write_backend("
            ":id, 'connected', :at, :meta, false, false)"
        ),
        {
            "id": rid,
            "at": datetime.now(timezone.utc),
            "meta": json.dumps({"loaded": True}),
        },
    )
    assert written == 1
    row = (
        await db_session.execute(
            text(
                "SELECT state, error_message FROM public.ml_backend_registry WHERE id = :id"
            ),
            {"id": rid},
        )
    ).one()
    assert row.state == "connected"
    assert row.error_message is None

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    "UPDATE public.ml_backend_registry "
                    "SET error_message = 'stale error' WHERE id = :id"
                ),
                {"id": rid},
            )

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    "UPDATE public.ml_backend_registry "
                    "SET plugin_activation_phase = 'bogus_phase' WHERE id = :id"
                ),
                {"id": rid},
            )
