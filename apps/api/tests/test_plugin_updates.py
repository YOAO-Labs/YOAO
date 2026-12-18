from __future__ import annotations

import asyncio
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch
import uuid

from fastapi.testclient import TestClient
import pytest

from app.api.v1 import admin_plugin_deployments as deployments_api
from app.db.enums import UserRole
from app.deps import get_current_user, get_db
from app.main import app
from app.services.identity_contracts import IdentityActorFacts
from app.services.plugin_deploy_operations import PluginDeployJobStore
from app.services.plugin_update_service import (
    PluginUpdateConflictError,
    PluginUpdateCoordinator,
    PluginUpdateRejectedError,
    PluginUpdateStateStore,
    evaluate_installation_update_status,
)
from yoao_inference_contract.plugin import (
    PluginInstallation,
    PluginInstallationResponse,
    PluginManifest,
    PluginModelCapability,
    PluginPoolTopology,
    PluginResourceBinding,
    PluginResourceRequirements,
)


def _sample_installation(
    *,
    inst_id: uuid.UUID | None = None,
    execution_mode: str = "container",
    version: str = "1.0.0",
    digest_char: str = "a",
) -> PluginInstallationResponse:
    iid = inst_id or uuid.uuid4()
    artifact = (
        f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{digest_char * 64}"
        if execution_mode == "container"
        else None
    )
    manifest = PluginManifest(
        plugin_id="rapidocr",
        version=version,
        display_name="RapidOCR",
        publisher="YOAO Labs",
        license="Apache-2.0",
        execution_mode=execution_mode,
        entrypoint=["python", "-m", "server"]
        if execution_mode == "container"
        else None,
        artifact=artifact,
        asset_manifest_sha256="0" * 64 if execution_mode == "container" else None,
        capabilities=["inference"],
        pools={"default": PluginPoolTopology(cap=1)},
        resource=PluginResourceRequirements(device="cpu", memory_mb=512),
        models=[
            PluginModelCapability(
                id="rapidocr-v4",
                task="ocr",
                is_interactive=False,
                supported_prompts=["auto"],
                supported_inputs=["image"],
                supported_geometric_outputs=["bbox"],
            )
        ],
    )
    inst = PluginInstallation(
        installation_id=iid,
        status="active",
        revision=2,
        execution_mode=execution_mode,
        source_tier="official",
        manifest=manifest,
        resource=PluginResourceBinding(logical_device="cpu"),
    )
    return PluginInstallationResponse(registry_id=uuid.uuid4(), installation=inst)


def test_metadata_only_vs_tag_digest_drift_and_offline() -> None:
    artifact_a = f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'a' * 64}"
    artifact_b = f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'b' * 64}"

    meta_only = evaluate_installation_update_status(
        installation_id="inst-1",
        plugin_id="rapidocr",
        execution_mode="container",
        policy="notify_only",
        installed_version="1.0.0",
        installed_artifact=artifact_a,
        running_version="1.0.0",
        running_artifact=artifact_a,
        upstream_version="1.0.0",
        upstream_artifact=artifact_a,
        installed_content_hash="hash-old-readme",
        upstream_content_hash="hash-new-readme",
    )
    assert meta_only.update_available is False
    assert meta_only.change_classification == "metadata_only"

    tag_drift = evaluate_installation_update_status(
        installation_id="inst-1",
        plugin_id="rapidocr",
        execution_mode="container",
        policy="auto_compatible_idle",
        installed_version="1.0.0",
        installed_artifact=artifact_a,
        upstream_version="1.0.0",
        upstream_artifact=artifact_b,
        tracked_image_ref="ghcr.io/yoao-labs/rapidocr-cpu:v1",
    )
    assert tag_drift.update_available is True
    assert tag_drift.change_classification == "tag_digest_drift"
    assert tag_drift.can_auto_execute is True

    offline_ev = evaluate_installation_update_status(
        installation_id="inst-1",
        plugin_id="rapidocr",
        execution_mode="container",
        policy="auto_compatible_idle",
        installed_version="1.0.0",
        installed_artifact=artifact_a,
        upstream_version="1.1.0",
        upstream_artifact=artifact_b,
        offline=True,
        last_successful_check_at="2026-12-18T08:00:00+00:00",
        last_check_error="upstream timeout",
    )
    assert offline_ev.offline is True
    assert offline_ev.last_successful_check_at == "2026-12-18T08:00:00+00:00"
    assert offline_ev.can_auto_execute is False


def test_permission_expansion_incompatibility_external_and_ssh_reauth() -> None:
    artifact_a = f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'a' * 64}"
    artifact_b = f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'b' * 64}"

    perm_ev = evaluate_installation_update_status(
        installation_id="inst-1",
        plugin_id="rapidocr",
        execution_mode="container",
        policy="auto_compatible_idle",
        installed_version="1.0.0",
        installed_artifact=artifact_a,
        upstream_version="1.1.0",
        upstream_artifact=artifact_b,
        installed_permissions=["read_image"],
        upstream_permissions=["read_image", "host_gpu_exec"],
    )
    assert perm_ev.requires_reconfirmation is True
    assert perm_ev.can_auto_execute is False

    incompat = evaluate_installation_update_status(
        installation_id="inst-1",
        plugin_id="rapidocr",
        execution_mode="container",
        policy="auto_compatible_idle",
        installed_version="1.2.0",
        installed_artifact=artifact_a,
        upstream_version="2.0.0",
        upstream_artifact=artifact_b,
    )
    assert incompat.compatible is False
    assert incompat.change_classification == "incompatible"
    assert incompat.can_auto_execute is False

    direct = evaluate_installation_update_status(
        installation_id="inst-2",
        plugin_id="rapidocr",
        execution_mode="direct",
        policy="auto_compatible_idle",
        installed_version="1.0.0",
        installed_artifact=None,
        upstream_version="1.1.0",
    )
    assert direct.policy == "external_manual"
    assert direct.can_platform_update is False
    assert direct.can_auto_execute is False

    ssh_no_auth = evaluate_installation_update_status(
        installation_id="inst-3",
        plugin_id="rapidocr",
        execution_mode="container",
        policy="auto_compatible_idle",
        installed_version="1.0.0",
        installed_artifact=artifact_a,
        upstream_version="1.1.0",
        upstream_artifact=artifact_b,
        is_ssh_managed=True,
        has_remote_ssh_auth=False,
    )
    assert ssh_no_auth.requires_reauth is True
    assert ssh_no_auth.can_auto_execute is False


@pytest.mark.asyncio
async def test_coordinator_busy_deferral_concurrent_lock_and_rollback_paths() -> None:
    artifact_a = f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'a' * 64}"
    artifact_b = f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'b' * 64}"
    ev = evaluate_installation_update_status(
        installation_id="inst-1",
        plugin_id="rapidocr",
        execution_mode="container",
        policy="notify_only",
        installed_version="1.0.0",
        installed_artifact=artifact_a,
        upstream_version="1.1.0",
        upstream_artifact=artifact_b,
    )
    coord = PluginUpdateCoordinator()
    noop = AsyncMock()

    deferred = await coord.execute_update(
        installation_id="inst-1",
        candidate_installation_id="inst-2",
        candidate_artifact=artifact_b,
        strategy="blue_green",
        in_flight_jobs=3,
        defer_when_busy=True,
        allow_incompatible=False,
        confirm_permission_expansion=False,
        evaluation=ev,
        drain_old=noop,
        launch_candidate=AsyncMock(return_value={}),
        smoke_test_candidate=AsyncMock(return_value=True),
        switch_routing=noop,
        restore_previous=noop,
        verify_previous=AsyncMock(return_value=True),
        halt_traffic=noop,
        cleanup_candidate=noop,
    )
    assert deferred.status == "deferred_busy"
    assert deferred.active_installation_id == "inst-1"

    switch_mock = AsyncMock()
    restore_mock = AsyncMock()
    cleanup_mock = AsyncMock()
    rolled_back = await coord.execute_update(
        installation_id="inst-1",
        candidate_installation_id="inst-2",
        candidate_artifact=artifact_b,
        strategy="drain_and_replace",
        in_flight_jobs=0,
        defer_when_busy=False,
        allow_incompatible=False,
        confirm_permission_expansion=False,
        evaluation=ev,
        drain_old=AsyncMock(),
        launch_candidate=AsyncMock(return_value={"container_id": "cand-1"}),
        smoke_test_candidate=AsyncMock(return_value=False),
        switch_routing=switch_mock,
        restore_previous=restore_mock,
        verify_previous=AsyncMock(return_value=True),
        halt_traffic=AsyncMock(),
        cleanup_candidate=cleanup_mock,
    )
    assert rolled_back.status == "rolled_back"
    assert rolled_back.downtime_expected is True
    assert rolled_back.active_installation_id == "inst-1"
    switch_mock.assert_not_awaited()
    restore_mock.assert_awaited_once_with("inst-1")
    cleanup_mock.assert_awaited_once_with("inst-2")

    halt_mock = AsyncMock()
    halted = await coord.execute_update(
        installation_id="inst-1",
        candidate_installation_id="inst-3",
        candidate_artifact=artifact_b,
        strategy="drain_and_replace",
        in_flight_jobs=0,
        defer_when_busy=False,
        allow_incompatible=False,
        confirm_permission_expansion=False,
        evaluation=ev,
        drain_old=AsyncMock(),
        launch_candidate=AsyncMock(return_value={}),
        smoke_test_candidate=AsyncMock(return_value=False),
        switch_routing=AsyncMock(),
        restore_previous=AsyncMock(),
        verify_previous=AsyncMock(return_value=False),
        halt_traffic=halt_mock,
        cleanup_candidate=AsyncMock(),
    )
    assert halted.status == "rollback_failed_halted"
    assert halted.traffic_halted is True
    assert halted.alert_required is True
    assert halted.active_installation_id is None
    halt_mock.assert_awaited_once_with("inst-1")

    gate = asyncio.Event()

    async def _slow_launch(_cid: str, _art: str) -> dict[str, str]:
        await gate.wait()
        return {"ok": "1"}

    task1 = asyncio.create_task(
        coord.execute_update(
            installation_id="inst-1",
            candidate_installation_id="inst-4",
            candidate_artifact=artifact_b,
            strategy="blue_green",
            in_flight_jobs=0,
            defer_when_busy=False,
            allow_incompatible=False,
            confirm_permission_expansion=False,
            evaluation=ev,
            drain_old=noop,
            launch_candidate=_slow_launch,
            smoke_test_candidate=AsyncMock(return_value=True),
            switch_routing=noop,
            restore_previous=noop,
            verify_previous=AsyncMock(return_value=True),
            halt_traffic=noop,
            cleanup_candidate=noop,
        )
    )
    await asyncio.sleep(0.02)
    with pytest.raises(PluginUpdateConflictError):
        await coord.execute_update(
            installation_id="inst-1",
            candidate_installation_id="inst-5",
            candidate_artifact=artifact_b,
            strategy="blue_green",
            in_flight_jobs=0,
            defer_when_busy=False,
            allow_incompatible=False,
            confirm_permission_expansion=False,
            evaluation=ev,
            drain_old=noop,
            launch_candidate=AsyncMock(return_value={}),
            smoke_test_candidate=AsyncMock(return_value=True),
            switch_routing=noop,
            restore_previous=noop,
            verify_previous=AsyncMock(return_value=True),
            halt_traffic=noop,
            cleanup_candidate=noop,
        )
    gate.set()
    res_ok = await task1
    assert res_ok.status == "succeeded"
    assert res_ok.active_installation_id == "inst-4"


@pytest.mark.asyncio
async def test_coordinator_rejects_unconfirmed_permission_and_incompatibility() -> None:
    artifact_a = f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'a' * 64}"
    artifact_b = f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'b' * 64}"
    coord = PluginUpdateCoordinator()
    noop = AsyncMock()
    incompat_ev = evaluate_installation_update_status(
        installation_id="inst-1",
        plugin_id="rapidocr",
        execution_mode="container",
        policy="notify_only",
        installed_version="1.0.0",
        installed_artifact=artifact_a,
        upstream_version="2.0.0",
        upstream_artifact=artifact_b,
    )
    with pytest.raises(PluginUpdateRejectedError):
        await coord.execute_update(
            installation_id="inst-1",
            candidate_installation_id="inst-2",
            candidate_artifact=artifact_b,
            strategy="blue_green",
            in_flight_jobs=0,
            defer_when_busy=False,
            allow_incompatible=False,
            confirm_permission_expansion=False,
            evaluation=incompat_ev,
            drain_old=noop,
            launch_candidate=AsyncMock(return_value={}),
            smoke_test_candidate=AsyncMock(return_value=True),
            switch_routing=noop,
            restore_previous=noop,
            verify_previous=AsyncMock(return_value=True),
            halt_traffic=noop,
            cleanup_candidate=noop,
        )


def test_http_update_routes_status_policy_check_and_apply(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    inst_id = uuid.uuid4()
    sample = _sample_installation(inst_id=inst_id, version="1.0.0", digest_char="a")
    store = PluginDeployJobStore(tmp_path / "queue")
    store.record_node_heartbeat(
        {
            "deployment": "local",
            "runner_id": "runner-local-1",
            "allowed_image_hosts": ["ghcr.io"],
            "docker_network": "yoao-plugins",
            "allowed_ports": [18100],
            "available_gpus": [],
            "owned_installations": [str(inst_id)],
        }
    )
    state_store = PluginUpdateStateStore(store.directory)
    state_store.write(
        str(inst_id),
        {
            "policy": "notify_only",
            "tracked_image_ref": "ghcr.io/yoao-labs/rapidocr-cpu:v1",
            "upstream_version": "1.1.0",
            "upstream_artifact": f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'b' * 64}",
        },
    )

    monkeypatch.setattr(deployments_api, "get_plugin_deploy_store", lambda: store)

    admin = IdentityActorFacts(
        id=uuid.uuid4(),
        name="Admin",
        email="admin@example.com",
        role=UserRole.SUPER_ADMIN,
        is_active=True,
    )
    fake_db = MagicMock()
    fake_db.commit = AsyncMock()
    fake_db.rollback = AsyncMock()
    app.dependency_overrides[get_current_user] = lambda: admin
    app.dependency_overrides[get_db] = lambda: fake_db

    fake_topology = MagicMock()
    fake_topology.list_plugin_installations = AsyncMock(return_value=[sample])
    fake_topology.get_plugin_installation = AsyncMock(return_value=sample)
    fake_topology.get_plugin_installation_evidence = AsyncMock(
        return_value={
            "observation": {
                "version": "1.0.0",
                "artifact": sample.installation.manifest.artifact,
            }
        }
    )

    try:
        with (
            patch(
                "app.services.inference_topology_data.InferenceTopologyData",
                return_value=fake_topology,
            ),
            patch(
                "app.services.plugin_catalog_sync.get_cached_official_plugin_catalog",
                return_value=MagicMock(items=[]),
            ),
            patch(
                "app.api.v1.admin_plugin_deployments.resolve_oci_image_reference",
                new=AsyncMock(
                    return_value={
                        "resolved_image": f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'c' * 64}",
                        "version": "1.2.0",
                        "models": ["rapidocr-v4"],
                    }
                ),
            ),
            patch(
                "app.api.v1.admin_plugin_deployments.AuditService.log",
                new=AsyncMock(),
            ),
        ):
            client = TestClient(app)

            st = client.get("/api/v1/admin/plugin-deployments/updates/status")
            assert st.status_code == 200
            items = st.json()["items"]
            assert len(items) == 1
            assert items[0]["installed_version"] == "1.0.0"
            assert items[0]["running_version"] == "1.0.0"
            assert items[0]["upstream_available_version"] == "1.1.0"
            assert items[0]["update_available"] is True

            pol = client.put(
                f"/api/v1/admin/plugin-deployments/updates/{inst_id}/policy",
                json={"policy": "auto_compatible_idle"},
            )
            assert pol.status_code == 200
            assert pol.json()["policy"] == "auto_compatible_idle"

            chk = client.post(
                "/api/v1/admin/plugin-deployments/updates/check",
                json={"installation_id": str(inst_id), "sync_catalog": False},
            )
            assert chk.status_code == 200
            assert chk.json()["items"][0]["upstream_available_version"] == "1.2.0"
            assert chk.json()["items"][0]["last_successful_check_at"] is not None

            applied = client.post(
                f"/api/v1/admin/plugin-deployments/updates/{inst_id}/apply",
                json={"cutover_strategy": "blue_green"},
            )
            assert applied.status_code == 202
            assert applied.json()["action"] == "update_inference_plugin"
    finally:
        app.dependency_overrides.pop(get_current_user, None)
        app.dependency_overrides.pop(get_db, None)
