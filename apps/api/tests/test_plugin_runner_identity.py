from __future__ import annotations

import asyncio
import hashlib
import json
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import delete, event, text
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker

from app.config import settings
from app.core.master_key import internal_capability_token
from app.core.security import create_access_token
from app.db.models.audit_log import AuditLog
from app.db.models.user import User
from app.deps import get_db
from app.services.inference_topology_data import InferenceTopologyData
from tests.factory import create_user
from yoao._plugin_docker import read_host_boot_id
from yoao.contracts.inference.plugin import (
    PluginManifest,
    PluginResourceBinding,
    PreparePluginInstallation,
)

pytestmark = pytest.mark.asyncio


def _cpu_manifest() -> PluginManifest:
    return PluginManifest.model_validate(
        {
            "plugin_id": "test-detect-cpu",
            "version": "1.0.0",
            "publisher": "yoao",
            "license": "MIT",
            "artifact": "registry.example/test-detect@sha256:" + "a" * 64,
            "sdk_compatibility": ">=1",
            "entrypoint": ["python3", "-m", "plugin"],
            "capabilities": ["inference", "detection"],
            "models": [
                {
                    "id": "detect",
                    "task": "detect",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ],
            "pools": {"models": {"cap": 1}},
            "resource": {"device": "cpu", "memory_mb": 512, "gpu_memory_mb": 0},
            "asset_manifest_sha256": "b" * 64,
            "allowed_asset_sources": ["https://example.com"],
            "managed_model_compatibility": [],
        }
    )


async def test_deploy_nodes_table_is_private_to_definer(test_engine: AsyncEngine):
    role_name = f"yoao_node_priv_probe_{uuid4().hex[:12]}"
    async with test_engine.begin() as conn:
        await conn.execute(text(f'CREATE ROLE "{role_name}" NOLOGIN'))
        try:
            for priv in ("SELECT", "INSERT", "UPDATE", "DELETE"):
                has_priv = await conn.scalar(
                    text(
                        "SELECT has_table_privilege(:role, 'yoao_inference_topology_v1.plugin_deploy_nodes', :priv)"
                    ),
                    {"role": role_name, "priv": priv},
                )
                assert not has_priv
            public_exec = await conn.scalar(
                text(
                    """
                    SELECT EXISTS (
                        SELECT 1
                        FROM pg_proc p,
                             LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
                        WHERE p.oid = 'yoao_inference_topology_v1.authenticate_plugin_deploy_node(text)'::regprocedure
                          AND acl.grantee = 0
                          AND acl.privilege_type = 'EXECUTE'
                    )
                    """
                )
            )
            assert not public_exec
        finally:
            await conn.execute(text(f'DROP ROLE IF EXISTS "{role_name}"'))


async def test_node_pairing_auth_rotation_revocation_and_cross_node_rejection(
    httpx_client: httpx.AsyncClient,
    super_admin,
    monkeypatch,
    tmp_path,
):
    monkeypatch.setattr(settings, "plugin_deploy_operations_dir", str(tmp_path / "ops"))
    runner_token = internal_capability_token("deployer_runner")
    _, admin_token = super_admin
    admin_headers = {"Authorization": f"Bearer {admin_token}"}

    pair_resp = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/nodes/pair",
        headers=admin_headers,
        json={
            "deployment": "gpu-node-alpha",
            "hostname": "alpha-host",
            "endpoint_host": "127.0.0.1",
        },
    )
    assert pair_resp.status_code == 200, pair_resp.text
    paired = pair_resp.json()
    node_id = paired["node_id"]
    token_1 = paired["token"]
    assert paired["deployment"] == "gpu-node-alpha"
    assert paired["status"] == "active"
    assert len(token_1) >= 32

    list_resp = await httpx_client.get(
        "/api/v1/admin/plugin-deployments/nodes", headers=admin_headers
    )
    assert list_resp.status_code == 200
    listed = list_resp.json()
    matched = [item for item in listed if item["node_id"] == node_id]
    assert len(matched) == 1
    assert "token" not in matched[0]
    assert "token_sha256" not in matched[0]

    current_boot = read_host_boot_id() or str(uuid4())
    hb_body = {
        "deployment": "gpu-node-alpha",
        "node_id": node_id,
        "runner_id": "session-1",
        "runner_session_id": "session-1",
        "host_boot_id": current_boot,
        "endpoint_host": "127.0.0.1",
        "hostname": "alpha-host",
        "allowed_image_hosts": ["127.0.0.1:5050"],
        "docker_network": "yoao-plugins",
        "allowed_ports": [18101, 18102],
        "available_gpus": [],
        "owned_installations": [],
        "observed_containers": [],
    }
    ok_hb = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/heartbeat",
        headers={"Authorization": f"Bearer {token_1}"},
        json=hb_body,
    )
    assert ok_hb.status_code == 200, ok_hb.text
    assert ok_hb.json()["node_id"] == node_id
    assert ok_hb.json()["runner_session_id"] == "session-1"

    scoped = {"Authorization": f"Bearer {internal_capability_token('deployer_runner')}"}
    for route, body in (
        ("heartbeat", {**hb_body, "node_id": None}),
        ("claim", {"deployment": paired["deployment"], "runner_id": "session-1"}),
    ):
        denied = await httpx_client.post(
            f"/api/v1/admin/plugin-deployments/runners/{route}",
            headers=scoped,
            json=body,
        )
        assert denied.status_code == 403
        assert (
            denied.json()["detail"]["error_code"]
            == "plugin_deployer_node_credential_required"
        )

    wrong_dep = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/heartbeat",
        headers={"Authorization": f"Bearer {token_1}"},
        json={**hb_body, "deployment": "gpu-node-beta"},
    )
    assert wrong_dep.status_code == 403
    assert (
        wrong_dep.json()["detail"]["error_code"]
        == "plugin_deployer_node_deployment_mismatch"
    )

    wrong_node = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/heartbeat",
        headers={"Authorization": f"Bearer {token_1}"},
        json={**hb_body, "node_id": str(uuid4())},
    )
    assert wrong_node.status_code == 403
    assert (
        wrong_node.json()["detail"]["error_code"]
        == "plugin_deployer_node_identity_mismatch"
    )

    unpaired_claim = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/heartbeat",
        headers={"Authorization": f"Bearer {runner_token}"},
        json=hb_body,
    )
    assert unpaired_claim.status_code == 403
    assert (
        unpaired_claim.json()["detail"]["error_code"]
        == "plugin_deployer_node_identity_unverified"
    )

    wrong_scope = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/claim",
        headers={"Authorization": f"Bearer {internal_capability_token('channel')}"},
        json={"deployment": "gpu-node-alpha", "runner_id": "session-1"},
    )
    assert wrong_scope.status_code == 403

    cross_node = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/paired-node-credentials",
        headers={"Authorization": f"Bearer {token_1}"},
        json={
            "deployment": "gpu-node-beta",
            "runner_id": "session-2",
            "job_id": str(uuid4()),
            "remote_node_id": str(uuid4()),
        },
    )
    assert cross_node.status_code == 403
    assert (
        cross_node.json()["detail"]["error_code"]
        == "plugin_deployer_node_deployment_mismatch"
    )

    forged = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/heartbeat",
        headers={"Authorization": "Bearer forged-token-" + "z" * 40},
        json=hb_body,
    )
    assert forged.status_code == 401

    rotate_resp = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/nodes/pair",
        headers=admin_headers,
        json={"deployment": "gpu-node-alpha"},
    )
    assert rotate_resp.status_code == 200
    rotated = rotate_resp.json()
    assert rotated["node_id"] == node_id
    assert rotated["token"] != token_1

    old_after_rotate = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/heartbeat",
        headers={"Authorization": f"Bearer {token_1}"},
        json=hb_body,
    )
    assert old_after_rotate.status_code == 401

    revoke_resp = await httpx_client.post(
        f"/api/v1/admin/plugin-deployments/nodes/{node_id}/revoke",
        headers=admin_headers,
    )
    assert revoke_resp.status_code == 200
    assert revoke_resp.json()["status"] == "revoked"
    after_revoke = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/heartbeat",
        headers={"Authorization": f"Bearer {rotated['token']}"},
        json=hb_body,
    )
    assert after_revoke.status_code == 401


async def test_desired_state_intent_revision_and_host_boot_id_persistence(
    db_session: AsyncSession,
):
    topology = InferenceTopologyData(db_session)
    node_id = uuid4()
    token_sha = hashlib.sha256(b"node-secret-for-intent-test").hexdigest()
    await topology.register_plugin_deploy_node(
        node_id=node_id,
        deployment="local-intent-node",
        token_sha256=token_sha,
    )

    inst_id = uuid4()
    prep = PreparePluginInstallation(
        installation_id=inst_id,
        name="Intent Test Plugin",
        url=f"http://127.0.0.1:18199/{inst_id.hex[:8]}",
        auth_token="s" * 48,
        manifest=_cpu_manifest(),
        resource=PluginResourceBinding(logical_device="cpu"),
    )
    prepared = await topology.prepare_plugin_installation(prep)
    assert prepared.installation.status == "prepared"
    assert prepared.installation.desired_state == "stopped"
    assert prepared.installation.intent_revision == 1
    assert prepared.installation.owner_node_id is None

    host_boot = read_host_boot_id() or str(uuid4())
    launch_receipt = {
        "installation_id": str(inst_id),
        "registry_id": str(inst_id),
        "artifact": prep.manifest.artifact,
        "image_id": "sha256:" + "1" * 64,
        "container_id": "2" * 64,
        "resource": prep.resource.model_dump(mode="json"),
        "host_boot_id": host_boot,
    }
    recorded = await topology.command_plugin_installation(
        inst_id, prepared.installation.revision, "record_launch", launch_receipt
    )
    assert recorded.installation.revision == 2

    activated = await topology.command_plugin_installation(
        inst_id,
        recorded.installation.revision,
        "activate",
        {
            **launch_receipt,
            "endpoint": prep.url,
            "boot_id": "plugin-boot-1",
            "control_epoch": None,
            "owner_node_id": str(node_id),
        },
    )
    assert activated.installation.status == "active"
    assert activated.installation.desired_state == "running"
    assert activated.installation.intent_revision == 2
    assert activated.installation.owner_node_id == node_id

    evidence = await topology.get_plugin_installation_evidence(inst_id)
    assert evidence is not None
    assert evidence["launch"]["host_boot_id"] == host_boot
    assert evidence["activation"]["host_boot_id"] == host_boot

    disabled_keep = await topology.command_plugin_installation(
        inst_id, activated.installation.revision, "disable"
    )
    assert disabled_keep.installation.status == "disabled"
    assert disabled_keep.installation.desired_state == "running"
    assert disabled_keep.installation.intent_revision == 2

    stopped_intent = await topology.command_plugin_installation(
        inst_id,
        disabled_keep.installation.revision,
        "set_desired_state",
        {"desired_state": "stopped", "expected_intent_revision": 2},
    )
    assert stopped_intent.installation.status == "disabled"
    assert stopped_intent.installation.revision == disabled_keep.installation.revision
    assert stopped_intent.installation.desired_state == "stopped"
    assert stopped_intent.installation.intent_revision == 3

    with pytest.raises(ValueError):
        await topology.command_plugin_installation(
            inst_id,
            stopped_intent.installation.revision,
            "set_desired_state",
            {"desired_state": "running", "expected_intent_revision": 2},
        )


async def test_heartbeat_payload_size_and_constant_query_bound_for_32_instances(
    httpx_client: httpx.AsyncClient,
    test_engine: AsyncEngine,
    super_admin,
    monkeypatch,
    tmp_path,
):
    monkeypatch.setattr(
        settings, "plugin_deploy_operations_dir", str(tmp_path / "ops-perf")
    )
    _, admin_token = super_admin
    admin_headers = {"Authorization": f"Bearer {admin_token}"}
    pair_resp = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/nodes/pair",
        headers=admin_headers,
        json={"deployment": "perf-node"},
    )
    assert pair_resp.status_code == 200
    paired = pair_resp.json()
    node_headers = {"Authorization": f"Bearer {paired['token']}"}

    boot_prev = str(uuid4())
    boot_curr = read_host_boot_id() or str(uuid4())
    owned_ids = [str(uuid4()) for _ in range(32)]
    observed = [
        {
            "installation_id": inst_id,
            "container_id": f"{idx:064x}",
            "image_id": f"sha256:{idx:064x}",
            "running": False,
            "status": "exited",
            "exit_code": 255,
            "started_at": "2026-12-22T01:00:00Z",
            "finished_at": "2026-12-22T02:00:00Z",
            "recorded_host_boot_id": boot_prev,
            "current_host_boot_id": boot_curr,
            "host_boot_changed": True,
            "driver_version": "570.124.06",
            "has_live_pids": False,
        }
        for idx, inst_id in enumerate(owned_ids, start=1)
    ]
    payload = {
        "deployment": "perf-node",
        "node_id": paired["node_id"],
        "runner_id": "perf-session-1",
        "runner_session_id": "perf-session-1",
        "host_boot_id": boot_curr,
        "endpoint_host": "127.0.0.1",
        "hostname": "perf-host",
        "allowed_image_hosts": ["127.0.0.1:5050"],
        "docker_network": "yoao-plugins",
        "allowed_ports": list(range(18100, 18140)),
        "available_gpus": [],
        "owned_installations": owned_ids,
        "observed_containers": observed,
    }
    raw_bytes = len(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    assert raw_bytes < 64 * 1024, f"Heartbeat payload {raw_bytes} bytes exceeded 64 KiB"

    queries: list[str] = []

    def _on_execute(_conn, _cursor, statement, _params, _ctx, _executemany):
        if not statement.startswith(
            ("SAVEPOINT ", "RELEASE SAVEPOINT ", "ROLLBACK TO SAVEPOINT ")
        ):
            queries.append(statement)

    event.listen(test_engine.sync_engine, "before_cursor_execute", _on_execute)
    try:
        r = await httpx_client.post(
            "/api/v1/admin/plugin-deployments/runners/heartbeat",
            headers=node_headers,
            json=payload,
        )
    finally:
        event.remove(test_engine.sync_engine, "before_cursor_execute", _on_execute)

    assert r.status_code == 200
    assert r.json()["enqueued_recovery_jobs"] == []
    assert 0 < len(queries) <= 4, (
        f"Expected bounded application SQL for 32 instances, got {queries}"
    )


@pytest.fixture
async def pairing_clients(test_engine: AsyncEngine, app_module, monkeypatch, tmp_path):
    monkeypatch.setattr(
        settings, "plugin_deploy_operations_dir", str(tmp_path / "ops-pair-mode")
    )
    deployment = f"pair-guard-{uuid4().hex}"
    sessions = async_sessionmaker(test_engine, expire_on_commit=False)
    async with sessions.begin() as db:
        admin = await create_user(
            db, "super_admin", f"{deployment}@test.local", "Admin"
        )

    arrivals = asyncio.Barrier(2)

    async def request_db():
        nonlocal arrivals
        async with sessions() as db:
            if arrivals is not None:
                await db.connection()
                async with asyncio.timeout(10):
                    await arrivals.wait()
                arrivals = None
            yield db

    try:
        with monkeypatch.context() as patch:
            patch.setitem(app_module.dependency_overrides, get_db, request_db)
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app_module), base_url="http://test"
            ) as client:
                token = create_access_token(subject=str(admin.id), role="super_admin")
                yield client, {"Authorization": f"Bearer {token}"}, deployment
    finally:
        async with sessions.begin() as db:
            await db.execute(
                text(
                    "DELETE FROM yoao_inference_topology_v1.plugin_deploy_nodes "
                    "WHERE deployment = :deployment"
                ),
                {"deployment": deployment},
            )
            await db.execute(text("SET LOCAL \"app.allow_audit_update\" = 'true'"))
            await db.execute(delete(AuditLog).where(AuditLog.actor_id == admin.id))
            await db.execute(delete(User).where(User.id == admin.id))


async def test_pair_node_create_only_and_rotate_atomicity(pairing_clients):
    httpx_client, admin_headers, deployment = pairing_clients
    r1, r2 = await asyncio.gather(
        httpx_client.post(
            "/api/v1/admin/plugin-deployments/nodes/pair",
            headers=admin_headers,
            json={
                "deployment": deployment,
                "hostname": "host-a",
                "endpoint_host": "10.0.0.10",
                "mode": "create_only",
            },
        ),
        httpx_client.post(
            "/api/v1/admin/plugin-deployments/nodes/pair",
            headers=admin_headers,
            json={
                "deployment": deployment,
                "hostname": "host-b",
                "endpoint_host": "10.0.0.11",
                "mode": "create_only",
            },
        ),
    )
    statuses = sorted([r1.status_code, r2.status_code])
    assert statuses == [200, 409], (r1.text, r2.text)
    ok_resp, conflict_resp = (r1, r2) if r1.status_code == 200 else (r2, r1)
    first_data = ok_resp.json()
    node_id = first_data["node_id"]
    token_1 = first_data["token"]
    assert (
        conflict_resp.json()["detail"]["error_code"]
        == "plugin_deployer_node_already_exists"
    )
    assert conflict_resp.json()["detail"]["existing_node_id"] == node_id

    hb_body = {
        "deployment": deployment,
        "node_id": node_id,
        "runner_id": "runner-guard-1",
        "runner_session_id": "runner-guard-1",
        "host_boot_id": read_host_boot_id() or str(uuid4()),
        "endpoint_host": "10.0.0.10",
        "hostname": "host-a",
        "allowed_image_hosts": ["127.0.0.1:5050"],
        "docker_network": "yoao-plugins",
        "allowed_ports": [18101],
        "available_gpus": [],
        "owned_installations": [],
        "observed_containers": [],
    }
    hb1 = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/heartbeat",
        headers={"Authorization": f"Bearer {token_1}"},
        json=hb_body,
    )
    assert hb1.status_code == 200, hb1.text

    bad_rot = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/nodes/pair",
        headers=admin_headers,
        json={
            "deployment": deployment,
            "mode": "rotate",
            "expected_node_id": str(uuid4()),
        },
    )
    assert bad_rot.status_code == 409
    assert (
        bad_rot.json()["detail"]["error_code"] == "plugin_deployer_node_target_mismatch"
    )

    rot = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/nodes/pair",
        headers=admin_headers,
        json={
            "deployment": deployment,
            "mode": "rotate",
            "expected_node_id": node_id,
        },
    )
    assert rot.status_code == 200, rot.text
    rot_data = rot.json()
    assert rot_data["node_id"] == node_id
    token_2 = rot_data["token"]
    assert token_2 != token_1

    old_hb = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/heartbeat",
        headers={"Authorization": f"Bearer {token_1}"},
        json=hb_body,
    )
    assert old_hb.status_code == 401

    new_hb = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/heartbeat",
        headers={"Authorization": f"Bearer {token_2}"},
        json=hb_body,
    )
    assert new_hb.status_code == 200, new_hb.text
