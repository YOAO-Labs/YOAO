from __future__ import annotations

import uuid
from types import SimpleNamespace

import pytest
from sqlalchemy import text

from app.config import settings
from app.services.inference_project_availability import (
    current_edition,
    is_personal_edition,
    is_plugin_service_approved,
    is_registry_available_for_project,
    service_compatible_with_project,
)
from app.services.inference_topology_data import InferenceTopologyData
from app.services.ml_backend import MLBackendService
from app.services.plugin_removal import (
    recheck_plugin_removal,
    start_plugin_removal,
)
from yoao.contracts.inference.master_key import generate_master_key
from yoao.contracts.inference.plugin import RegisterDirectPluginRequest
from tests.plugin_catalog_fixtures import active_plugin_extra_params


@pytest.mark.parametrize("edition", ["personal", "team"])
@pytest.mark.parametrize(
    ("extra_params", "approved"),
    [
        (None, False),
        ({}, False),
        ({"connection_mode": "external_backend"}, False),
        ({"plugin": {"status": "active"}}, False),
        (active_plugin_extra_params(), True),
    ],
)
def test_only_active_plugins_are_available_in_both_editions(
    edition, extra_params, approved
):
    assert is_plugin_service_approved(extra_params) is approved
    assert (
        is_registry_available_for_project(
            edition=edition,
            association_enabled=True,
            project_data_type="image",
            extra_params=extra_params,
        )
        is approved
    )


def test_compatibility_and_edition_availability_pure_rules(monkeypatch):
    monkeypatch.setattr(settings, "yoao_edition", "team")
    assert current_edition() == "team"
    assert is_personal_edition() is False

    img_meta = {
        "capabilities": {
            "models": [
                {
                    "id": "yolo11n",
                    "task": "detect",
                    "supported_inputs": ["full_image"],
                }
            ]
        }
    }
    pc_meta = {
        "capabilities": {
            "models": [
                {
                    "id": "lidar3d",
                    "task": "3d_detect",
                    "supported_inputs": ["point_cloud"],
                }
            ]
        }
    }
    active_plugin = active_plugin_extra_params()
    disabled_plugin = {"plugin": {"status": "disabled"}}

    assert service_compatible_with_project("image", health_meta=img_meta)[0] is True
    assert service_compatible_with_project("video", health_meta=img_meta)[0] is True
    assert (
        service_compatible_with_project("point_cloud", health_meta=img_meta)[0] is False
    )
    assert service_compatible_with_project("image", health_meta=pc_meta)[0] is False
    assert (
        service_compatible_with_project("point_cloud", health_meta=pc_meta)[0] is True
    )
    assert service_compatible_with_project("multimodal", health_meta=pc_meta)[0] is True

    assert (
        is_registry_available_for_project(
            edition="team",
            association_enabled=None,
            project_data_type="image",
            health_meta=img_meta,
            extra_params=active_plugin,
        )
        is False
    )
    assert (
        is_registry_available_for_project(
            edition="team",
            association_enabled=True,
            project_data_type="image",
            health_meta=img_meta,
            extra_params=active_plugin,
        )
        is True
    )
    assert (
        is_registry_available_for_project(
            edition="personal",
            association_enabled=None,
            project_data_type="image",
            health_meta=img_meta,
            extra_params=active_plugin,
        )
        is True
    )
    assert (
        is_registry_available_for_project(
            edition="personal",
            association_enabled=False,
            project_data_type="image",
            health_meta=img_meta,
            extra_params=active_plugin,
        )
        is False
    )
    assert (
        is_registry_available_for_project(
            edition="personal",
            association_enabled=None,
            project_data_type="image",
            health_meta=pc_meta,
            extra_params=active_plugin,
        )
        is False
    )
    assert (
        is_registry_available_for_project(
            edition="personal",
            association_enabled=None,
            project_data_type="image",
            health_meta=img_meta,
            extra_params=disabled_plugin,
        )
        is False
    )
    assert (
        is_registry_available_for_project(
            edition="personal",
            association_enabled=True,
            project_data_type="image",
            health_meta=img_meta,
            extra_params=active_plugin,
            has_active_removal=True,
        )
        is False
    )


async def _seed_active_direct_plugin(
    db_session,
    *,
    name: str,
    url: str,
    supported_inputs: list[str],
    auth_token: str | None = None,
    asset_manifest_sha256: str | None = None,
    terminal_drain_supported: bool = False,
):
    topology = InferenceTopologyData(db_session)
    inst_id = uuid.uuid4()
    req = RegisterDirectPluginRequest(
        name=name,
        url=url,
        auth_token=auth_token,
    )
    manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "protocol_version": "yoao-inference/v2",
        "plugin_id": f"demo.{inst_id.hex[:8]}",
        "version": "1.0.0",
        "publisher": "demo",
        "license": "Apache-2.0",
        "execution_mode": "direct",
        "capabilities": ["inference"],
        "resource": {"device": "cpu"},
        "pools": {"default": {"cap": 1}},
        "asset_manifest_sha256": asset_manifest_sha256,
        "models": [
            {
                "id": "demo-model",
                "task": "3d_detect" if "point_cloud" in supported_inputs else "detect",
                "is_interactive": False,
                "supported_prompts": ["none"],
                "supported_inputs": supported_inputs,
                "supported_geometric_outputs": ["bbox"],
            }
        ],
    }
    prepared = await topology.prepare_direct_plugin_installation(
        inst_id,
        req,
        {"endpoint": url, "manifest": manifest, "resource": {"logical_device": "cpu"}},
    )
    activated = await topology.command_plugin_installation(
        inst_id,
        prepared.installation.revision,
        "activate",
        evidence={
            "endpoint": url.rstrip("/"),
            "boot_id": f"boot-{inst_id.hex[:8]}",
            "control_epoch": None,
            "terminal_drain_supported": terminal_drain_supported,
        },
    )
    pool = await topology.pool_for_registry(activated.registry_id)
    assert pool is not None
    await db_session.execute(
        text(
            "UPDATE public.ml_backend_service_pools SET enabled = true WHERE id = :pid"
        ),
        {"pid": pool.id},
    )
    await db_session.execute(
        text(
            "UPDATE public.ml_backend_registry SET state = 'connected', "
            "health_meta = CAST(:hm AS jsonb) WHERE id = :rid"
        ),
        {
            "rid": activated.registry_id,
            "hm": (
                '{"capabilities":{"models":[{"id":"demo-model","task":"'
                + ("3d_detect" if "point_cloud" in supported_inputs else "detect")
                + '","supported_inputs":'
                + str(supported_inputs).replace("'", '"')
                + "}]}}"
            ),
        },
    )
    await db_session.flush()
    return activated, pool


@pytest.mark.asyncio
@pytest.mark.parametrize("digest", [None, "f" * 64])
async def test_stale_plugin_health_does_not_report_a_missing_weight(db_session, digest):
    from app.services.model_catalog import pool_asset_candidates

    installed, _ = await _seed_active_direct_plugin(
        db_session,
        name="stale service",
        url="http://127.0.0.1:29341",
        supported_inputs=["full_image"],
        asset_manifest_sha256=digest,
    )
    topology = InferenceTopologyData(db_session)
    backend = await topology.registry_facts(installed.registry_id)
    assert await pool_asset_candidates(db_session, backend, "demo-model", {}) == (
        [],
        "health_stale",
    )
    await db_session.execute(
        text(
            "UPDATE public.ml_backend_registry SET last_checked_at = now() WHERE id = :id"
        ),
        {"id": installed.registry_id},
    )
    expected = ([], "plugin_asset_unapproved") if digest else (None, None)
    assert (
        await pool_asset_candidates(db_session, backend, "demo-model", {}) == expected
    )


@pytest.mark.asyncio
async def test_team_vs_personal_on_demand_availability_explicit_disable_and_route_locks(
    db_session, monkeypatch
):
    from app.db.models.project import Project
    from app.db.models.user import User

    owner = User(
        id=uuid.uuid4(),
        email=f"w3a-{uuid.uuid4().hex[:8]}@example.test",
        name="W3a Owner",
        password_hash="!",
        role="super_admin",
    )
    db_session.add(owner)
    await db_session.flush()

    proj_img_1 = Project(
        id=uuid.uuid4(),
        display_id=f"P-W3A-{uuid.uuid4().hex[:6]}",
        name="W3a Image 1",
        type_key="object_detection",
        type_label="目标检测",
        owner_id=owner.id,
        data_type="image",
        status="active",
    )
    proj_pc = Project(
        id=uuid.uuid4(),
        display_id=f"P-W3A-{uuid.uuid4().hex[:6]}",
        name="W3a PointCloud",
        type_key="point_cloud_3d_bbox",
        type_label="3D 检测",
        owner_id=owner.id,
        data_type="point_cloud",
        status="active",
    )
    db_session.add_all([proj_img_1, proj_pc])
    await db_session.flush()

    activated, pool = await _seed_active_direct_plugin(
        db_session,
        name=f"W3a Img Svc {uuid.uuid4().hex[:6]}",
        url=f"http://127.0.0.1:{29100 + (uuid.uuid4().int % 800)}",
        supported_inputs=["full_image"],
    )

    proj_img_2 = Project(
        id=uuid.uuid4(),
        display_id=f"P-W3A-{uuid.uuid4().hex[:6]}",
        name="W3a Image 2 After Install",
        type_key="object_detection",
        type_label="目标检测",
        owner_id=owner.id,
        data_type="image",
        status="active",
    )
    db_session.add(proj_img_2)
    await db_session.flush()

    ml_svc = MLBackendService(db_session)
    topology = InferenceTopologyData(db_session)

    monkeypatch.setattr(settings, "yoao_edition", "team")
    assert await ml_svc.is_enabled(proj_img_1.id, activated.registry_id) is False
    assert await ml_svc.is_enabled(proj_img_2.id, activated.registry_id) is False
    assert (
        await topology.lock_video_prediction_pool(
            proj_img_1.id, activated.registry_id, pool.id
        )
        is None
    )
    assert (
        await topology.lock_native_prediction_route(
            proj_img_1.id, pool.id, activated.registry_id
        )
        is False
    )

    await ml_svc.set_pool_enabled(proj_img_1.id, pool.id, True)
    assert await ml_svc.is_enabled(proj_img_1.id, activated.registry_id) is True
    assert await ml_svc.is_enabled(proj_img_2.id, activated.registry_id) is False

    monkeypatch.setattr(settings, "yoao_edition", "personal")
    assert await ml_svc.is_enabled(proj_img_1.id, activated.registry_id) is True
    assert await ml_svc.is_enabled(proj_img_2.id, activated.registry_id) is True
    pc_dt = await ml_svc._project_data_type(proj_pc.id)
    reg_facts = await topology.registry_facts(activated.registry_id)
    assert await ml_svc.is_enabled(proj_pc.id, activated.registry_id) is False, (
        f"pc_dt={pc_dt!r}, hm={reg_facts.health_meta!r}, ep={reg_facts.extra_params!r}"
    )
    assoc_count_img2 = await db_session.scalar(
        text(
            "SELECT count(*) FROM public.project_ml_backend_pool "
            "WHERE project_id = :pid AND pool_id = :pool_id"
        ),
        {"pid": proj_img_2.id, "pool_id": pool.id},
    )
    assert assoc_count_img2 == 0

    assert (
        await topology.lock_video_prediction_pool(
            proj_img_2.id, activated.registry_id, pool.id
        )
        == pool.id
    )
    assert (
        await topology.lock_native_prediction_route(
            proj_img_2.id, pool.id, activated.registry_id
        )
        is True
    )

    await ml_svc.set_pool_enabled(proj_img_2.id, pool.id, False)
    assert await ml_svc.is_enabled(proj_img_2.id, activated.registry_id) is False
    assert (
        await topology.lock_video_prediction_pool(
            proj_img_2.id, activated.registry_id, pool.id
        )
        is None
    )
    assert (
        await topology.lock_native_prediction_route(
            proj_img_2.id, pool.id, activated.registry_id
        )
        is False
    )


@pytest.mark.asyncio
async def test_direct_quiescence_only_detaches_routing(
    db_session, httpx_client, auth_headers, monkeypatch
):
    from app.api.v1 import admin_plugin_installations as installations

    def reject_control(*args, **kwargs):
        pytest.fail("Direct detach must not contact or control the provider")

    monkeypatch.setattr(installations, "observe_direct_plugin_endpoint", reject_control)
    monkeypatch.setattr(installations, "backend_control_service", reject_control)
    activated, _ = await _seed_active_direct_plugin(
        db_session,
        name=f"External {uuid.uuid4().hex[:6]}",
        url="http://127.0.0.1:29421",
        supported_inputs=["full_image"],
        terminal_drain_supported=True,
    )
    inst_id = activated.installation.installation_id
    base = f"/api/v1/admin/ml-integrations/plugins/installations/{inst_id}"
    disabled = await httpx_client.post(
        f"{base}/disable",
        headers=auth_headers,
        json={"expected_revision": activated.installation.revision},
    )
    assert disabled.status_code == 200, disabled.text
    result = await httpx_client.post(
        f"{base}/quiesce",
        headers=auth_headers,
        json={"expected_revision": disabled.json()["installation"]["revision"]},
    )
    assert result.status_code == 200, result.text
    lifecycle = await InferenceTopologyData(
        db_session
    ).get_plugin_installation_evidence(inst_id)
    assert lifecycle["proof"]["boot_id"] == lifecycle["activation"]["boot_id"]
    assert lifecycle["proof"]["terminal_drain_supported"] is False
    assert not lifecycle.get("stopped")


@pytest.mark.asyncio
async def test_direct_credential_update_and_single_confirm_async_removal_dedup_and_recheck(
    db_session, monkeypatch
):
    monkeypatch.setenv("YOAO_MASTER_KEY", generate_master_key())
    monkeypatch.delenv("YOAO_MASTER_KEY_FILE", raising=False)

    activated, pool = await _seed_active_direct_plugin(
        db_session,
        name=f"W3a Remove Svc {uuid.uuid4().hex[:6]}",
        url=f"http://127.0.0.1:{29100 + (uuid.uuid4().int % 800)}",
        supported_inputs=["full_image"],
        terminal_drain_supported=True,
    )
    topology = InferenceTopologyData(db_session)

    rotated = await topology.update_direct_plugin_credentials(
        activated.installation.installation_id,
        expected_revision=activated.installation.revision,
        auth_token="updated-external-token-1234",
    )
    assert rotated.installation.revision == activated.installation.revision + 1
    facts = await topology.registry_facts(activated.registry_id)
    assert (
        facts is not None
        and facts.auth_method == "token"
        and facts.credential_configured
    )

    from app.db.models.user import User

    admin_user = User(
        id=uuid.uuid4(),
        email=f"w3a-admin-{uuid.uuid4().hex[:8]}@example.test",
        name="Admin",
        password_hash="!",
        role="super_admin",
    )
    db_session.add(admin_user)
    await db_session.flush()
    fake_admin = SimpleNamespace(
        id=admin_user.id,
        role="super_admin",
        email=admin_user.email,
        name=admin_user.name,
    )
    fake_request = SimpleNamespace(
        headers={},
        client=SimpleNamespace(host="127.0.0.1"),
        url=SimpleNamespace(path="/api/v1/admin/ml-integrations/plugins/remove"),
    )

    job1 = await start_plugin_removal(
        db_session,
        installation_id=activated.installation.installation_id,
        admin=fake_admin,
        request=fake_request,
        schedule_background=False,
    )
    assert job1.removal_kind == "disconnect"
    assert job1.status == "draining"
    assert job1.deduplicated is False

    inst_after_stop = await topology.get_plugin_installation(
        activated.installation.installation_id
    )
    assert inst_after_stop is not None
    assert inst_after_stop.installation.status == "disabled"
    assert inst_after_stop.installation.desired_state == "stopped"
    pool_after_stop = await MLBackendService(db_session).get_pool(pool.id)
    assert pool_after_stop is not None and pool_after_stop.enabled is False

    job2 = await start_plugin_removal(
        db_session,
        installation_id=activated.installation.installation_id,
        admin=fake_admin,
        request=fake_request,
        schedule_background=False,
    )
    assert job2.id == job1.id
    assert job2.deduplicated is True

    completed = await recheck_plugin_removal(db_session, job_id=job1.id)
    assert completed.status == "succeeded", (
        f"status={completed.status!r} code={completed.error_code!r} msg={completed.error_message!r}"
    )
    retired = await topology.get_plugin_installation(
        activated.installation.installation_id
    )
    assert retired is not None and retired.installation.status == "retired"
    assert await topology.registry_url_owner(facts.url) is None


@pytest.mark.asyncio
async def test_manageable_projects_scope_and_trained_models_personal_backend(
    db_session, monkeypatch
):
    from fastapi import HTTPException
    from app.api.v1.plugins import list_manageable_plugin_projects
    from app.db.enums import ProjectRole, UserRole
    from app.db.models.project import Project
    from app.db.models.project_member import ProjectMember
    from app.db.models.user import User
    from app.services.identity_contracts import IdentityActorFacts
    from app.services.trained_models import enabled_backend

    super_admin = User(
        id=uuid.uuid4(),
        email=f"w3a-sa-{uuid.uuid4().hex[:8]}@example.test",
        name="Super Admin",
        password_hash="!",
        role=UserRole.SUPER_ADMIN,
    )
    pm_a = User(
        id=uuid.uuid4(),
        email=f"w3a-pma-{uuid.uuid4().hex[:8]}@example.test",
        name="PM A",
        password_hash="!",
        role=UserRole.PROJECT_ADMIN,
    )
    pm_b = User(
        id=uuid.uuid4(),
        email=f"w3a-pmb-{uuid.uuid4().hex[:8]}@example.test",
        name="PM B",
        password_hash="!",
        role=UserRole.PROJECT_ADMIN,
    )
    db_session.add_all([super_admin, pm_a, pm_b])
    await db_session.flush()

    proj_a_img = Project(
        id=uuid.uuid4(),
        display_id=f"P-A1-{uuid.uuid4().hex[:6]}",
        name="PM A Image Project",
        type_key="object_detection",
        type_label="目标检测",
        owner_id=pm_a.id,
        data_type="image",
        status="active",
    )
    proj_b_pc = Project(
        id=uuid.uuid4(),
        display_id=f"P-B1-{uuid.uuid4().hex[:6]}",
        name="PM B PointCloud Project",
        type_key="point_cloud_3d_bbox",
        type_label="3D 检测",
        owner_id=pm_b.id,
        data_type="point_cloud",
        status="active",
    )
    db_session.add_all([proj_a_img, proj_b_pc])
    await db_session.flush()

    db_session.add(
        ProjectMember(
            project_id=proj_b_pc.id,
            user_id=pm_a.id,
            role=ProjectRole.REVIEWER,
        )
    )
    await db_session.flush()

    monkeypatch.setenv("YOAO_MASTER_KEY", generate_master_key())
    monkeypatch.delenv("YOAO_MASTER_KEY_FILE", raising=False)
    activated, pool = await _seed_active_direct_plugin(
        db_session,
        name=f"W3a Scope Svc {uuid.uuid4().hex[:6]}",
        url=f"http://127.0.0.1:{29100 + (uuid.uuid4().int % 800)}",
        supported_inputs=["full_image"],
        auth_token="w3a-model-return-token-1234",
    )

    sa_actor = IdentityActorFacts(
        id=super_admin.id,
        email=super_admin.email,
        name=super_admin.name,
        role=UserRole.SUPER_ADMIN,
        is_active=True,
    )
    pma_actor = IdentityActorFacts(
        id=pm_a.id,
        email=pm_a.email,
        name=pm_a.name,
        role=UserRole.PROJECT_ADMIN,
        is_active=True,
    )

    monkeypatch.setattr(settings, "yoao_edition", "team")
    res_sa = await list_manageable_plugin_projects(
        registry_id=activated.registry_id,
        db=db_session,
        actor=sa_actor,
    )
    by_id_sa = {item.id: item for item in res_sa.items}
    assert res_sa.edition == "team"
    assert proj_a_img.id in by_id_sa and by_id_sa[proj_a_img.id].compatible is True
    assert by_id_sa[proj_a_img.id].already_enabled is False
    assert proj_b_pc.id in by_id_sa and by_id_sa[proj_b_pc.id].compatible is False

    res_pma = await list_manageable_plugin_projects(
        registry_id=activated.registry_id,
        db=db_session,
        actor=pma_actor,
    )
    pma_ids = {item.id for item in res_pma.items}
    assert proj_a_img.id in pma_ids
    assert proj_b_pc.id not in pma_ids

    with pytest.raises(HTTPException) as exc_team:
        await enabled_backend(db_session, proj_a_img.id, activated.registry_id)
    assert exc_team.value.status_code == 404

    monkeypatch.setattr(settings, "yoao_edition", "personal")
    personal_backend = await enabled_backend(
        db_session, proj_a_img.id, activated.registry_id
    )
    assert personal_backend is not None and personal_backend.id == activated.registry_id
    with pytest.raises(HTTPException) as exc_pc:
        await enabled_backend(db_session, proj_b_pc.id, activated.registry_id)
    assert exc_pc.value.status_code == 404

    res_pma_personal = await list_manageable_plugin_projects(
        registry_id=activated.registry_id,
        db=db_session,
        actor=pma_actor,
    )
    by_id_pma = {item.id: item for item in res_pma_personal.items}
    assert res_pma_personal.edition == "personal"
    assert by_id_pma[proj_a_img.id].already_enabled is True
    assert by_id_pma[proj_a_img.id].explicitly_disabled is False

    await MLBackendService(db_session).set_pool_enabled(proj_a_img.id, pool.id, False)
    with pytest.raises(HTTPException) as exc_dis:
        await enabled_backend(db_session, proj_a_img.id, activated.registry_id)
    assert exc_dis.value.status_code == 404
    res_pma_disabled = await list_manageable_plugin_projects(
        registry_id=activated.registry_id,
        db=db_session,
        actor=pma_actor,
    )
    by_id_disabled = {item.id: item for item in res_pma_disabled.items}
    assert by_id_disabled[proj_a_img.id].already_enabled is False
    assert by_id_disabled[proj_a_img.id].explicitly_disabled is True


@pytest.mark.asyncio
async def test_p0_04_personal_edition_lists_facts_and_sql_routing_admission(
    db_session, monkeypatch
):
    from app.db.models.project import Project
    from app.db.models.user import User
    from app.services.inference_topology_data import InferenceTopologyData
    from app.services.ml_backend import MLBackendService

    owner = User(
        id=uuid.uuid4(),
        email=f"p004-{uuid.uuid4().hex[:8]}@test.local",
        name="P0-04 Owner",
        password_hash="not-used",
        role="super_admin",
        is_active=True,
    )
    db_session.add(owner)
    await db_session.flush()

    proj_img = Project(
        id=uuid.uuid4(),
        display_id=f"P004-IMG-{uuid.uuid4().hex[:6]}",
        name="P004 Image",
        type_key="object_detection",
        type_label="目标检测",
        owner_id=owner.id,
        data_type="image",
        status="active",
    )
    proj_pc = Project(
        id=uuid.uuid4(),
        display_id=f"P004-PC-{uuid.uuid4().hex[:6]}",
        name="P004 Lidar",
        type_key="3d_detection",
        type_label="3D 检测",
        owner_id=owner.id,
        data_type="point_cloud",
        status="active",
    )
    db_session.add_all([proj_img, proj_pc])
    await db_session.flush()

    activated, pool = await _seed_active_direct_plugin(
        db_session,
        name=f"P004 Svc {uuid.uuid4().hex[:6]}",
        url=f"http://127.0.0.1:{29200 + (uuid.uuid4().int % 600)}",
        supported_inputs=["full_image"],
    )
    ml_svc = MLBackendService(db_session)
    topology = InferenceTopologyData(db_session)

    monkeypatch.setattr(settings, "yoao_edition", "personal")
    avail = await ml_svc.list_available_for_project(proj_img.id)
    found_reg = next(((r, a) for r, a in avail if r.id == activated.registry_id), None)
    assert found_reg is not None
    assert found_reg[1] is not None
    assert found_reg[1].enabled is True
    assert found_reg[1].created_at is not None
    assert found_reg[1].updated_at is not None

    pool_avail = await ml_svc.list_pools_available_for_project(proj_img.id)
    found_pool = next(((p, c, a) for p, c, a in pool_avail if p.id == pool.id), None)
    assert found_pool is not None
    assert found_pool[2] is not None and found_pool[2].created_at is not None

    facts = await ml_svc.list_enabled_backend_facts_for_project(proj_img.id)
    assert any(f.registry.id == activated.registry_id for f in facts)
    pc_facts = await ml_svc.list_enabled_backend_facts_for_project(proj_pc.id)
    assert not any(f.registry.id == activated.registry_id for f in pc_facts)

    team_admit = await db_session.scalar(
        text(
            "SELECT yoao_inference_routing_v1._routing_project_pool_admitted("
            "CAST(:pid AS uuid), CAST(:pool_id AS uuid), false)"
        ),
        {"pid": proj_img.id, "pool_id": pool.id},
    )
    assert team_admit is False

    personal_img_admit = await db_session.scalar(
        text(
            "SELECT yoao_inference_routing_v1._routing_project_pool_admitted("
            "CAST(:pid AS uuid), CAST(:pool_id AS uuid), true)"
        ),
        {"pid": proj_img.id, "pool_id": pool.id},
    )
    assert personal_img_admit is True

    personal_pc_admit = await db_session.scalar(
        text(
            "SELECT yoao_inference_routing_v1._routing_project_pool_admitted("
            "CAST(:pid AS uuid), CAST(:pool_id AS uuid), true)"
        ),
        {"pid": proj_pc.id, "pool_id": pool.id},
    )
    assert personal_pc_admit is False

    await ml_svc.set_pool_enabled(proj_img.id, pool.id, False)
    personal_disabled_admit = await db_session.scalar(
        text(
            "SELECT yoao_inference_routing_v1._routing_project_pool_admitted("
            "CAST(:pid AS uuid), CAST(:pool_id AS uuid), true)"
        ),
        {"pid": proj_img.id, "pool_id": pool.id},
    )
    assert personal_disabled_admit is False

    await db_session.execute(
        text(
            "UPDATE public.ml_backend_registry "
            "SET state = 'disconnected', error_message = 'w2_cutover_needs_reauth', "
            "    extra_params = jsonb_set(extra_params, '{plugin,needs_reauth}', 'true'::jsonb, true) "
            "WHERE id = CAST(:rid AS uuid)"
        ),
        {"rid": activated.registry_id},
    )
    listed = await topology.list_plugin_installations()
    reauth_item = next(
        (item for item in listed if item.registry_id == activated.registry_id), None
    )
    assert reauth_item is not None
    assert reauth_item.installation.status == "needs_reauth"
    assert reauth_item.installation.desired_state == "stopped"

    reauthed = await topology.update_direct_plugin_credentials(
        activated.registry_id,
        expected_revision=reauth_item.installation.revision,
        auth_token=None,
    )
    assert reauthed.installation.status == "disabled"
    assert reauthed.installation.revision == reauth_item.installation.revision + 1


def test_pure_rules_reauth_desktop_runtime_and_modality_drift(monkeypatch):
    """Desktop runtime never grants personal edition; needs_reauth and modality drift always deny."""
    monkeypatch.setattr(settings, "yoao_runtime", "desktop")
    monkeypatch.setattr(settings, "yoao_edition", "team")
    assert current_edition() == "team"
    assert is_personal_edition() is False

    img_meta = {"capabilities": {"models": [{"id": "sam3", "task": "interactive_seg"}]}}
    doc_meta = {"capabilities": {"models": [{"id": "layout", "task": "doc_layout"}]}}
    modality_only_meta = {"capabilities": {"modalities": ["point_cloud"]}}
    assert service_compatible_with_project("image", health_meta=img_meta)[0] is True
    assert (
        service_compatible_with_project("point_cloud", health_meta=img_meta)[0] is False
    )
    assert service_compatible_with_project("image", health_meta=doc_meta)[0] is True
    assert (
        service_compatible_with_project("point_cloud", health_meta=doc_meta)[0] is False
    )
    assert (
        service_compatible_with_project("image", health_meta=modality_only_meta)[0]
        is False
    )
    assert (
        service_compatible_with_project("point_cloud", health_meta=modality_only_meta)[
            0
        ]
        is True
    )

    assert (
        is_registry_available_for_project(
            edition="personal",
            association_enabled=True,
            project_data_type="image",
            health_meta=img_meta,
            extra_params=active_plugin_extra_params(),
            error_message="w2_cutover_needs_reauth",
        )
        is False
    )
    assert (
        is_registry_available_for_project(
            edition="personal",
            association_enabled=True,
            project_data_type="image",
            health_meta=img_meta,
            extra_params={"plugin": {"status": "active", "needs_reauth": True}},
        )
        is False
    )


@pytest.mark.asyncio
async def test_execution_gateway_blocks_disable_drift_removal_and_never_reroutes(
    monkeypatch,
):
    """Execution gateway enforces identical availability rules for new and pinned tasks without rerouting."""
    from datetime import UTC, datetime
    from types import SimpleNamespace

    from yoao.contracts.inference.execution import FrozenModelOperation
    from yoao.contracts.inference.routing import RoutingScopeView
    from app.services import inference_model_execution as exec_mod
    from app.services.ml_routing.contracts import RejectionReason, RoutingError

    project_a = uuid.uuid4()
    project_b = uuid.uuid4()
    pool_id = uuid.uuid4()
    reg_a = uuid.uuid4()
    reg_b = uuid.uuid4()
    now = datetime.now(UTC)

    state = {
        "pool_enabled": True,
        "assocs": {},
        "removal_jobs": [],
        "reg_a_health": {
            "capabilities": {
                "models": [
                    {
                        "id": "det",
                        "task": "detect",
                        "supported_inputs": ["full_image"],
                    }
                ]
            }
        },
        "reg_a_extra": active_plugin_extra_params(),
        "reg_a_error": None,
        "reg_a_traffic": "active",
    }

    def _reg(rid, *, health_meta, extra_params, error_message=None):
        return SimpleNamespace(
            id=rid,
            name=f"svc-{rid.hex[:4]}",
            url="http://127.0.0.1:18080",
            state="connected",
            is_interactive=True,
            auth_method="none",
            credential_configured=False,
            extra_params=extra_params,
            gpu_resource_id=None,
            vram_budget_mb=None,
            eviction_priority=100,
            health_meta=health_meta,
            source="plugin",
            error_message=error_message,
            last_checked_at=now,
            created_at=now,
            updated_at=now,
        )

    class _FakeTopology:
        def __init__(self, _db):
            pass

        async def pool_reference(self, pid):
            if pid == pool_id:
                return SimpleNamespace(
                    id=pool_id,
                    name="pool",
                    enabled=state["pool_enabled"],
                    legacy_instance_id=reg_a,
                    created_at=now,
                    updated_at=now,
                )
            return None

        async def pool_for_registry(self, rid):
            if rid in {reg_a, reg_b}:
                return await self.pool_reference(pool_id)
            return None

        async def registry_facts(self, rid):
            if rid == reg_a:
                return _reg(
                    reg_a,
                    health_meta=state["reg_a_health"],
                    extra_params=state["reg_a_extra"],
                    error_message=state["reg_a_error"],
                )
            if rid == reg_b:
                return _reg(
                    reg_b,
                    health_meta={
                        "capabilities": {
                            "models": [
                                {
                                    "id": "det-b",
                                    "task": "detect",
                                    "supported_inputs": ["full_image"],
                                }
                            ]
                        }
                    },
                    extra_params=active_plugin_extra_params(),
                )
            return None

        async def pool_members(self, pid):
            if pid != pool_id:
                return []
            r_a = await self.registry_facts(reg_a)
            r_b = await self.registry_facts(reg_b)
            return [
                SimpleNamespace(
                    id=uuid.uuid4(),
                    pool_id=pool_id,
                    registry_id=reg_a,
                    traffic_state=state["reg_a_traffic"],
                    registry=r_a,
                ),
                SimpleNamespace(
                    id=uuid.uuid4(),
                    pool_id=pool_id,
                    registry_id=reg_b,
                    traffic_state="active",
                    registry=r_b,
                ),
            ]

        async def project_assoc_for_registry(self, pid, _rid):
            enabled = state["assocs"].get(pid)
            return None if enabled is None else SimpleNamespace(enabled=enabled)

        async def list_plugin_removal_jobs(self):
            return list(state["removal_jobs"])

    acquire_calls: list[dict] = []

    class _RecordingRouter:
        def __init__(self, _db, **_kwargs):
            pass

        async def acquire(self, *args, **kwargs):
            acquire_calls.append({"args": args, "kwargs": kwargs})
            raise AssertionError("Router acquire must not be reached when rejected")

    async def _fake_project(_db, *, project_id):
        return SimpleNamespace(id=project_id, data_type="image")

    async def _fake_pool_has_plugin(_db, _source):
        return False

    monkeypatch.setattr(exec_mod, "InferenceTopologyData", _FakeTopology)
    monkeypatch.setattr(exec_mod, "MLBackendRouter", _RecordingRouter)
    monkeypatch.setattr(
        "app.services.project_access.get_workspace_project", _fake_project
    )
    monkeypatch.setattr(
        "app.services.model_catalog.pool_has_plugin", _fake_pool_has_plugin
    )
    monkeypatch.setattr(settings, "yoao_edition", "personal")

    def _op(project_id, *, required_instance_id=None):
        return FrozenModelOperation(
            request_id=uuid.uuid4(),
            operation="batch_predict",
            task_inputs=({"id": str(uuid.uuid4()), "file_path": "http://img/1.jpg"},),
            context=None,
            project_id=project_id,
            requested_registry_id=reg_a,
            requested_pool_id=pool_id,
            endpoint_registry_id=None,
            required_instance_id=required_instance_id,
            route_owner="worker:test",
            route_operation="batch_predict",
        )

    state["assocs"][project_b] = False
    with pytest.raises(RoutingError) as exc_dis:
        await exec_mod.model_execution_port(object()).execute(_op(project_b))
    assert exc_dis.value.reason == RejectionReason.POOL_NOT_ENABLED
    assert acquire_calls == []

    monkeypatch.setattr(settings, "yoao_edition", "team")
    state["assocs"].clear()
    state["assocs"][project_a] = True
    with pytest.raises(RoutingError) as exc_team:
        await exec_mod.model_execution_port(object()).execute(_op(project_b))
    assert exc_team.value.reason == RejectionReason.POOL_NOT_ENABLED
    assert acquire_calls == []

    monkeypatch.setattr(settings, "yoao_edition", "personal")
    state["assocs"][project_a] = True
    state["reg_a_health"] = {
        "capabilities": {
            "models": [
                {
                    "id": "lidar-3d",
                    "task": "3d_detect",
                    "supported_inputs": ["point_cloud"],
                }
            ]
        }
    }
    with pytest.raises(RoutingError) as exc_drift:
        await exec_mod.model_execution_port(object()).execute(
            _op(project_a, required_instance_id=reg_a)
        )
    assert exc_drift.value.reason == RejectionReason.POOL_NOT_ENABLED
    assert acquire_calls == []

    pinned_scope = RoutingScopeView(
        id=uuid.uuid4(),
        registry_id=reg_a,
        pool_id=pool_id,
        project_id=project_a,
        mode="enforce",
        owner="worker:old-task",
        operation="batch_predict",
        generation=1,
        config_revision=1,
        eligibility_revision=1,
        authority_epoch=uuid.uuid4(),
        state="active",
        closed=False,
        heartbeat_deadline_ms=9999999999999,
        capability="cap",
    )
    with pytest.raises(RoutingError) as exc_pinned_drift:
        await exec_mod.model_execution_port(object(), bound_route=pinned_scope).execute(
            _op(project_a, required_instance_id=reg_a)
        )
    assert exc_pinned_drift.value.reason == RejectionReason.POOL_NOT_ENABLED

    state["reg_a_health"] = {
        "capabilities": {
            "models": [
                {"id": "det", "task": "detect", "supported_inputs": ["full_image"]}
            ]
        }
    }
    state["removal_jobs"] = [{"installation_id": str(reg_a), "status": "draining"}]
    with pytest.raises(RoutingError) as exc_pinned_removal:
        await exec_mod.model_execution_port(object(), bound_route=pinned_scope).execute(
            _op(project_a, required_instance_id=reg_a)
        )
    assert exc_pinned_removal.value.reason == RejectionReason.POOL_NOT_ENABLED

    state["removal_jobs"] = []
    state["reg_a_error"] = "w2_cutover_needs_reauth"
    with pytest.raises(RoutingError) as exc_pinned_reauth:
        await exec_mod.model_execution_port(object(), bound_route=pinned_scope).execute(
            _op(project_a, required_instance_id=reg_a)
        )
    assert exc_pinned_reauth.value.reason == RejectionReason.POOL_NOT_ENABLED


@pytest.mark.asyncio
async def test_model_catalog_personal_default_disable_drift_and_builtin_not_trained(
    monkeypatch,
):
    """Model catalog mirrors personal/team availability rules and never turns an installed plugin into a published trained model."""
    from datetime import UTC, datetime
    from types import SimpleNamespace

    from app.services import model_catalog

    now = datetime.now(UTC)
    proj_img = SimpleNamespace(
        id=uuid.uuid4(),
        name="ImgProj",
        owner_id=uuid.uuid4(),
        data_type="image",
        tool_bindings={},
    )
    reg_id = uuid.uuid4()
    pool_id = uuid.uuid4()

    state = {
        "assoc_enabled": None,
        "removal_jobs": [],
        "health_meta": {
            "capabilities": {
                "models": [
                    {
                        "id": "yolo11s",
                        "display_name": "YOLO11s",
                        "task": "detect",
                        "supported_prompts": ["none"],
                        "supported_inputs": ["full_image"],
                        "supported_geometric_outputs": ["bbox"],
                        "classes": [{"index": 0, "name": "person"}],
                    }
                ]
            }
        },
    }

    def _reg():
        return SimpleNamespace(
            id=reg_id,
            name="YOLO Plugin",
            state="connected",
            extra_params=active_plugin_extra_params(),
            error_message=None,
            last_checked_at=now,
            health_meta=state["health_meta"],
        )

    class _FakeTopology:
        def __init__(self, _db):
            pass

        async def registry_catalog(self):
            return [_reg()]

        async def pool_catalog(self):
            return [
                SimpleNamespace(
                    id=pool_id,
                    enabled=True,
                    legacy_instance_id=reg_id,
                    capability_fingerprint=None,
                )
            ]

        async def pool_members(self, _pid):
            return [
                SimpleNamespace(
                    pool_id=pool_id,
                    registry_id=reg_id,
                    traffic_state="active",
                    registry=_reg(),
                )
            ]

        async def project_pool_catalog(self, _pid):
            assoc = (
                None
                if state["assoc_enabled"] is None
                else SimpleNamespace(enabled=state["assoc_enabled"])
            )
            return [
                SimpleNamespace(
                    pool=SimpleNamespace(id=pool_id),
                    association=assoc,
                )
            ]

        async def list_plugin_removal_jobs(self):
            return list(state["removal_jobs"])

    class _FakeDB:
        async def execute(self, _stmt):
            return SimpleNamespace(all=lambda: [proj_img])

    monkeypatch.setattr(model_catalog, "InferenceTopologyData", _FakeTopology)
    monkeypatch.setattr(
        model_catalog, "backend_control_service", lambda _db: SimpleNamespace()
    )
    monkeypatch.setattr(
        model_catalog.model_data,
        "catalog_models",
        lambda *_a, **_kw: _async_val([]),
    )
    user = SimpleNamespace(id=proj_img.owner_id, role="super_admin")

    monkeypatch.setattr(settings, "yoao_edition", "personal")
    resp = await model_catalog.list_catalog(_FakeDB(), user, project=proj_img)
    assert len(resp.items) == 1
    assert resp.items[0].source == "builtin"
    assert resp.items[0].placements[0].ready is True
    assert resp.items[0].operations["preannotate"].allowed is True
    assert resp.current_release is None
    assert resp.current_releases == {}

    state["assoc_enabled"] = False
    resp_disabled = await model_catalog.list_catalog(_FakeDB(), user, project=proj_img)
    assert resp_disabled.items[0].placements[0].ready is False
    assert resp_disabled.items[0].placements[0].reason_code == "project_disabled"
    assert resp_disabled.items[0].operations["preannotate"].allowed is False

    state["assoc_enabled"] = True
    state["health_meta"] = {
        "capabilities": {
            "models": [
                {
                    "id": "lidar3d",
                    "display_name": "Lidar3D",
                    "task": "3d_detect",
                    "supported_prompts": ["none"],
                    "supported_inputs": ["point_cloud"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ]
        }
    }
    resp_drift = await model_catalog.list_catalog(_FakeDB(), user, project=proj_img)
    assert resp_drift.items[0].placements[0].ready is False
    assert resp_drift.items[0].placements[0].reason_code == "project_incompatible"

    state["removal_jobs"] = [{"installation_id": str(reg_id), "status": "removing"}]
    resp_rem = await model_catalog.list_catalog(_FakeDB(), user, project=proj_img)
    assert resp_rem.items[0].placements[0].ready is False
    assert resp_rem.items[0].placements[0].reason_code == "plugin_removing"

    monkeypatch.setattr(settings, "yoao_edition", "team")
    state["assoc_enabled"] = None
    state["removal_jobs"] = []
    state["health_meta"] = {
        "capabilities": {
            "models": [
                {
                    "id": "yolo11s",
                    "display_name": "YOLO11s",
                    "task": "detect",
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ]
        }
    }
    resp_team = await model_catalog.list_catalog(_FakeDB(), user, project=proj_img)
    assert resp_team.items[0].placements[0].ready is False
    assert resp_team.items[0].placements[0].reason_code == "project_disabled"


async def _async_val(value):
    return value


@pytest.mark.asyncio
async def test_ml_backend_service_list_available_and_upgrade_drift_no_db(
    monkeypatch,
):
    """MLBackendService projects consistent availability across list, available, interactive, and tracker in both editions."""
    from datetime import UTC, datetime
    from types import SimpleNamespace

    from yoao.contracts.inference.topology import ProjectAssociationFacts
    from app.services import inference_topology_data, ml_backend as ml_backend_mod

    now = datetime.now(UTC)
    proj_old = uuid.uuid4()
    proj_new = uuid.uuid4()
    proj_pc = uuid.uuid4()
    pool_id = uuid.uuid4()
    reg_id = uuid.uuid4()

    projects = {
        proj_old: SimpleNamespace(
            id=proj_old, data_type="image", ml_backend_pool_id=None
        ),
        proj_new: SimpleNamespace(
            id=proj_new, data_type="image", ml_backend_pool_id=None
        ),
        proj_pc: SimpleNamespace(
            id=proj_pc, data_type="point_cloud", ml_backend_pool_id=None
        ),
    }
    state = {
        "assocs": {},
        "pool_enabled": True,
        "traffic_state": "active",
        "health_meta": {
            "capabilities": {
                "models": [
                    {
                        "id": "sam3",
                        "task": "interactive_seg",
                        "supported_inputs": ["full_image"],
                    }
                ],
                "supported_trackers": ["sam3_video"],
            }
        },
        "extra_params": active_plugin_extra_params(),
        "error_message": None,
        "removal_jobs": [],
    }

    def _reg():
        return SimpleNamespace(
            id=reg_id,
            name="SAM3",
            url="http://127.0.0.1:18100",
            state="connected",
            is_interactive=True,
            extra_params=state["extra_params"],
            health_meta=state["health_meta"],
            error_message=state["error_message"],
            created_at=now,
            updated_at=now,
        )

    def _assoc(pid):
        enabled = state["assocs"].get(pid)
        if enabled is None:
            return None
        return ProjectAssociationFacts(
            id=uuid.uuid5(pid, f"assoc:{pool_id}"),
            project_id=pid,
            pool_id=pool_id,
            enabled=enabled,
            default_variants=None,
            created_at=now,
            updated_at=now,
        )

    class _FakeTopology:
        def __init__(self, _db):
            pass

        async def pool_catalog(self):
            return [
                SimpleNamespace(
                    id=pool_id,
                    enabled=state["pool_enabled"],
                    legacy_instance_id=reg_id,
                    created_at=now,
                    updated_at=now,
                )
            ]

        async def pool_for_registry(self, _rid):
            return (await self.pool_catalog())[0]

        async def pool_members(self, _pid):
            return [
                SimpleNamespace(
                    pool_id=pool_id,
                    registry_id=reg_id,
                    traffic_state=state["traffic_state"],
                    registry=_reg(),
                )
            ]

        async def registry_facts(self, _rid):
            return _reg()

        async def project_backend_catalog(self, pid):
            return [
                SimpleNamespace(
                    project_id=pid,
                    pool_id=pool_id,
                    traffic_state=state["traffic_state"],
                    association=_assoc(pid),
                    registry=_reg(),
                )
            ]

        async def project_pool_catalog(self, pid):
            return [
                SimpleNamespace(
                    pool=(await self.pool_catalog())[0],
                    member_count=1,
                    association=_assoc(pid),
                )
            ]

        async def project_assoc_for_registry(self, pid, _rid):
            return _assoc(pid)

        async def list_plugin_removal_jobs(self):
            return list(state["removal_jobs"])

    async def _fake_project(_db, *, project_id):
        return projects.get(project_id)

    monkeypatch.setattr(inference_topology_data, "InferenceTopologyData", _FakeTopology)
    monkeypatch.setattr(ml_backend_mod, "get_workspace_project", _fake_project)

    svc = MLBackendService(object())

    monkeypatch.setattr(settings, "yoao_edition", "personal")
    for pid in (proj_old, proj_new):
        assert await svc.is_enabled(pid, reg_id) is True
        assert [b.id for b in await svc.list_enabled_for_project(pid)] == [reg_id]
        avail = await svc.list_available_for_project(pid)
        assert avail[0][1] is not None and avail[0][1].enabled is True
        assert (await svc.get_interactive_backend(pid)).id == reg_id
        assert (await svc.get_tracker_backend(pid, "sam3_video")).id == reg_id
    assert await svc.is_enabled(proj_pc, reg_id) is False
    assert await svc.list_enabled_for_project(proj_pc) == []
    assert state["assocs"] == {}

    state["assocs"][proj_new] = False
    assert await svc.is_enabled(proj_new, reg_id) is False
    assert await svc.list_enabled_for_project(proj_new) == []
    avail_disabled = await svc.list_available_for_project(proj_new)
    assert avail_disabled[0][1] is not None and avail_disabled[0][1].enabled is False
    assert await svc.get_interactive_backend(proj_new) is None
    assert await svc.get_tracker_backend(proj_new, "sam3_video") is None

    state["assocs"][proj_new] = True
    assert await svc.is_enabled(proj_new, reg_id) is True
    state["health_meta"] = {
        "capabilities": {
            "models": [
                {
                    "id": "lidar3d",
                    "task": "3d_detect",
                    "supported_inputs": ["point_cloud"],
                }
            ],
            "supported_trackers": ["sam3_video"],
        }
    }
    assert await svc.is_enabled(proj_new, reg_id) is False
    assert await svc.list_enabled_for_project(proj_new) == []
    avail_drifted = await svc.list_available_for_project(proj_new)
    assert avail_drifted[0][1] is not None and avail_drifted[0][1].enabled is False
    pool_drifted = await svc.list_pools_available_for_project(proj_new)
    assert pool_drifted[0][2] is not None and pool_drifted[0][2].enabled is False
    assert await svc.get_interactive_backend(proj_new) is None
    assert await svc.get_tracker_backend(proj_new, "sam3_video") is None

    monkeypatch.setattr(settings, "yoao_edition", "team")
    state["health_meta"] = {
        "capabilities": {
            "models": [
                {
                    "id": "sam3",
                    "task": "interactive_seg",
                    "supported_inputs": ["full_image"],
                }
            ],
            "supported_trackers": ["sam3_video"],
        }
    }
    state["assocs"] = {proj_old: True}
    assert await svc.is_enabled(proj_old, reg_id) is True
    assert await svc.is_enabled(proj_new, reg_id) is False
    assert (await svc.get_interactive_backend(proj_old)).id == reg_id
    assert await svc.get_interactive_backend(proj_new) is None
    assert (await svc.get_tracker_backend(proj_old, "sam3_video")).id == reg_id
    assert await svc.get_tracker_backend(proj_new, "sam3_video") is None


@pytest.mark.asyncio
async def test_mask_repair_lock_model_personal_default_and_disable(monkeypatch):
    """Mask repair lock_model supports personal default without binding and rejects disabled or unauthorized team projects."""
    from app.services import mask_repair_model
    from app.services.content_snapshot import ContentError

    project_id = uuid.uuid4()
    pool_id = uuid.uuid4()
    backend_id = uuid.uuid4()
    state = {"native_route_ok": True, "service_enabled": True}

    class _FakeTopology:
        def __init__(self, _db):
            pass

        async def lock_repair_model_rows(self, _pid, _pool_id, _rids):
            return "backend_unavailable"

        async def lock_native_prediction_route(self, _pid, _pool_id, _rid):
            return state["native_route_ok"]

    class _FakeMLBackendService:
        def __init__(self, _db):
            pass

        async def is_enabled(self, _pid, _rid):
            return state["service_enabled"]

    monkeypatch.setattr(mask_repair_model, "InferenceTopologyData", _FakeTopology)
    monkeypatch.setattr(mask_repair_model, "MLBackendService", _FakeMLBackendService)
    model = {"pool_id": str(pool_id), "backend_id": str(backend_id)}
    route = {"pool_id": str(pool_id), "instance_id": str(backend_id)}

    monkeypatch.setattr(settings, "yoao_edition", "team")
    with pytest.raises(ContentError, match="sam_backend_unavailable"):
        await mask_repair_model.lock_model(object(), project_id, model, route)

    monkeypatch.setattr(settings, "yoao_edition", "personal")
    await mask_repair_model.lock_model(object(), project_id, model, route)

    state["service_enabled"] = False
    with pytest.raises(ContentError, match="sam_backend_unavailable"):
        await mask_repair_model.lock_model(object(), project_id, model, route)
