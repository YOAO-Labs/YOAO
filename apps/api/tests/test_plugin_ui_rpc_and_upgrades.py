"""Unit tests for PR-U5 plugin UI discovery, task RPC authorization, Inference transport, and 7 upgrade scenarios."""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
import uuid

from fastapi import HTTPException
import pytest
from starlette.requests import Request
from yoao_inference.backend_control_manager import BackendControlManager
from yoao_inference.backend_endpoint import BackendEndpointSnapshot
from yoao.contracts.inference.backend_control import (
    BACKEND_CONTROL_PROTOCOL,
    BackendControlFailure,
    BackendControlRequest,
)
from yoao.contracts.inference.backend_endpoint import BackendEndpointSubject
from yoao.contracts.inference.plugin import (
    InferenceExtensionManifestV1,
    PluginInstallation,
    PluginInstallationResponse,
    PluginResourceBinding,
)
from yoao.contracts.plugin.ui import (
    PLUGIN_UI_MAX_PAYLOAD_BYTES,
    PLUGIN_UI_VIEW_PROTOCOL,
)

from app.schemas.plugin_ui import PluginUiRpcInvokeRequest
from app.services.inference_backend_control import BackendControlOperationError
from app.services.plugin_rpc_proxy import (
    invoke_project_plugin_ui_rpc,
    list_project_plugin_ui_panels,
    run_candidate_ui_synthetic_trial,
)
from app.services.plugin_update_service import (
    PluginUpdateStateStore,
    evaluate_installation_update_status,
)
from app.services.plugin_url_inspector import validate_extension_manifest_v1
from yoao_server_core.workspace.access import ProjectAccess


def _sample_ui(
    *,
    title: str = "必填属性质检",
    extra_context: str | None = None,
    extra_prop: bool = False,
) -> dict:
    contexts = ["annotate:image", "annotate:video", "review:image"]
    if extra_context:
        contexts.append(extra_context)
    props: dict = {"only_missing": {"type": "boolean", "default": True}}
    if extra_prop:
        props["label_filter"] = {"type": "string", "maxLength": 64}
    return {
        "panels": [
            {
                "id": "inspect",
                "title": title,
                "description": "规则质检面板",
                "slot": "workbench.inspector",
                "renderer": "declarative",
                "view_protocol": PLUGIN_UI_VIEW_PROTOCOL,
                "contexts": contexts,
                "methods": ["inspect_required_attributes"],
                "initial_method": "inspect_required_attributes",
            }
        ],
        "rpc_methods": [
            {
                "name": "inspect_required_attributes",
                "description": "检查必填属性",
                "read_only": True,
                "output_kind": "ui_view",
                "view_protocol": PLUGIN_UI_VIEW_PROTOCOL,
                "timeout_ms": 5000,
                "input_schema": {
                    "type": "object",
                    "properties": props,
                    "additionalProperties": False,
                },
            }
        ],
    }


def _make_installation_response(
    *,
    installation_id: uuid.UUID | None = None,
    execution_mode: str = "container",
    status: str = "active",
    revision: int = 1,
    ui: dict | None = None,
    version: str = "1.0.0",
) -> PluginInstallationResponse:
    inst_id = installation_id or uuid.uuid4()
    raw = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "inference",
        "plugin_id": "yoao.sample.attribute-qc",
        "version": version,
        "display_name": "属性质检",
        "publisher": "YOAO Official",
        "license": "MIT",
        "protocol_version": "yoao-inference/v2",
        "capabilities": ["inference"],
        "extension": {
            "execution_mode": execution_mode,
            "models": [
                {
                    "id": "attribute-qc-rules",
                    "task": "classify",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image"],
                    "supported_geometric_outputs": [],
                }
            ],
            "pools": {"rules": {"cap": 2}},
            "compute": {"device": "cpu", "gpu_memory_mb": 0},
            "asset_manifest_sha256": "a" * 64
            if execution_mode == "container"
            else None,
        },
    }
    if execution_mode == "container":
        raw["entrypoint"] = ["python3", "-m", "uvicorn", "main:app"]
        raw["resource"] = {"memory_mb": 256}
    if ui is not None:
        raw["ui"] = ui
    layered = InferenceExtensionManifestV1.model_validate(raw)
    manifest = layered.to_plugin_manifest(
        artifact=("ghcr.io/yoao/qc@sha256:" + "1" * 64)
        if execution_mode == "container"
        else None
    )
    inst = PluginInstallation(
        installation_id=inst_id,
        manifest=manifest,
        status=status,  # type: ignore[arg-type]
        revision=revision,
        resource=PluginResourceBinding(
            gpu_resource_id=None, physical_gpu_uuid=None, logical_device="cpu"
        ),
        execution_mode=execution_mode,  # type: ignore[arg-type]
        source_tier="official",
    )
    return PluginInstallationResponse(
        installation=inst,
        registry_id=inst_id,
    )


def _fake_request(*, scopes: list[str] | None = None) -> Request:
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/api/v1/projects/00000000-0000-0000-0000-000000000001/plugins/00000000-0000-0000-0000-000000000002/rpc/inspect_required_attributes",
        "headers": [],
        "client": ("127.0.0.1", 12345),
    }
    req = Request(scope)
    req.state.api_key_scopes = scopes
    return req


def _project_access(
    project_id: uuid.UUID, *, actor_id: uuid.UUID | None = None, role: str = "annotator"
) -> ProjectAccess:
    return ProjectAccess(
        user_id=actor_id or uuid.uuid4(),
        project_id=project_id,
        platform_role="employee",
        project_role=role,
        membership_id=uuid.uuid4(),
        membership_version=1,
        access_kind="member",
        capabilities=frozenset({"project.read", "task.read", "annotation.write"}),
        is_manager=(role == "manager"),
    )


def _valid_view() -> dict:
    return {
        "protocol": PLUGIN_UI_VIEW_PROTOCOL,
        "title": "质检结果",
        "nodes": [
            {
                "type": "metric_row",
                "items": [{"label": "缺项", "value": 1, "tone": "danger"}],
            },
            {
                "type": "action_bar",
                "actions": [
                    {
                        "kind": "invoke_rpc",
                        "label": "重查",
                        "method": "inspect_required_attributes",
                        "input": {"only_missing": True},
                    }
                ],
            },
        ],
    }


def _mock_db_for_rpc(project, task, annotations=None, segment=None):
    db = AsyncMock()
    ann_list = annotations or []
    call_idx = {"n": 0}

    async def execute_side_effect(stmt, *_args, **_kwargs):
        sql = str(stmt)
        res = MagicMock()
        if "FROM tasks JOIN projects" in sql:
            res.one_or_none.return_value = (
                task,
                getattr(project, "label_config", None),
                getattr(project, "data_type", "image"),
            )
        elif "FROM projects" in sql:
            res.scalar_one_or_none.return_value = project
        elif "FROM tasks" in sql:
            res.scalar_one_or_none.return_value = task
        elif "FROM video_segments" in sql:
            res.scalar_one_or_none.return_value = segment
        elif "FROM dataset_items" in sql:
            res.scalar_one_or_none.return_value = None
        elif "FROM annotations" in sql:
            res.all.return_value = ann_list
            scalars = MagicMock()
            scalars.all.return_value = ann_list
            res.scalars.return_value = scalars
        else:
            res.scalar_one_or_none.return_value = None
        call_idx["n"] += 1
        return res

    db.execute = AsyncMock(side_effect=execute_side_effect)
    db.commit = AsyncMock()
    return db


@pytest.mark.asyncio
async def test_panel_discovery_excludes_direct_and_exposes_no_credentials() -> None:
    project_id = uuid.uuid4()
    inst_ok = _make_installation_response(ui=_sample_ui())
    inst_direct = _make_installation_response(execution_mode="direct", ui=None)
    db = AsyncMock()

    with (
        patch("app.services.plugin_rpc_proxy.MLBackendService") as mock_ml,
        patch("app.services.plugin_rpc_proxy.InferenceTopologyData") as mock_topo,
    ):
        mock_ml.return_value.list_enabled_backend_facts_for_project = AsyncMock(
            return_value=[
                SimpleNamespace(registry=SimpleNamespace(id=inst_ok.registry_id)),
                SimpleNamespace(registry=SimpleNamespace(id=inst_direct.registry_id)),
            ]
        )
        mock_topo.return_value.list_plugin_installations = AsyncMock(
            return_value=[inst_ok, inst_direct]
        )
        resp = await list_project_plugin_ui_panels(db, project_id)

    assert len(resp.panels) == 1
    dumped = resp.model_dump(mode="json")
    assert dumped["panels"][0]["panel_id"] == "inspect"
    assert dumped["panels"][0]["installation_revision"] == 1
    assert "url" not in dumped["panels"][0]
    assert "auth_token" not in json.dumps(dumped)


@pytest.mark.asyncio
async def test_rpc_gateway_enforces_status_codes_and_inflight_revocation() -> None:
    project_id = uuid.uuid4()
    task_id = uuid.uuid4()
    actor_id = uuid.uuid4()
    inst = _make_installation_response(ui=_sample_ui(), revision=2)
    project = SimpleNamespace(id=project_id, label_config={"labels": []})
    task = SimpleNamespace(
        id=task_id,
        project_id=project_id,
        dataset_item_id=uuid.uuid4(),
        file_type="image",
        status="in_progress",
    )
    access = _project_access(project_id)
    req_payload = PluginUiRpcInvokeRequest(
        task_id=task_id,
        panel_id="inspect",
        installation_revision=2,
        input={"only_missing": True},
    )

    with pytest.raises(HTTPException) as exc_413:
        await invoke_project_plugin_ui_rpc(
            AsyncMock(),
            project_id=project_id,
            installation_id=inst.registry_id,
            method="inspect_required_attributes",
            payload=req_payload,
            request=_fake_request(),
            actor_id=actor_id,
            actor_role="employee",
            access=access,
            raw_body_len=PLUGIN_UI_MAX_PAYLOAD_BYTES + 1,
        )
    assert exc_413.value.status_code == 413

    with pytest.raises(HTTPException) as exc_scope:
        await invoke_project_plugin_ui_rpc(
            AsyncMock(),
            project_id=project_id,
            installation_id=inst.registry_id,
            method="inspect_required_attributes",
            payload=req_payload,
            request=_fake_request(scopes=["projects:read"]),
            actor_id=actor_id,
            actor_role="employee",
            access=access,
            raw_body_len=128,
        )
    assert exc_scope.value.status_code == 403

    db = _mock_db_for_rpc(project, task)
    with patch(
        "app.services.plugin_rpc_proxy.assert_task_visible",
        AsyncMock(side_effect=HTTPException(status_code=404, detail="Task not found")),
    ):
        with pytest.raises(HTTPException) as exc_404:
            await invoke_project_plugin_ui_rpc(
                db,
                project_id=project_id,
                installation_id=inst.registry_id,
                method="inspect_required_attributes",
                payload=req_payload,
                request=_fake_request(),
                actor_id=actor_id,
                actor_role="employee",
                access=access,
                raw_body_len=128,
            )
    assert exc_404.value.status_code == 404

    stale_payload = req_payload.model_copy(update={"installation_revision": 1})
    with (
        patch("app.services.plugin_rpc_proxy.assert_task_visible", AsyncMock()),
        patch("app.services.plugin_rpc_proxy.MLBackendService") as mock_ml,
        patch("app.services.plugin_rpc_proxy.InferenceTopologyData") as mock_topo,
    ):
        mock_ml.return_value.list_enabled_backend_facts_for_project = AsyncMock(
            return_value=[
                SimpleNamespace(registry=SimpleNamespace(id=inst.registry_id))
            ]
        )
        mock_topo.return_value.read_plugin_rpc_project_context = AsyncMock(
            return_value=None
        )
        mock_topo.return_value.get_plugin_installation = AsyncMock(return_value=inst)
        with pytest.raises(HTTPException) as exc_409:
            await invoke_project_plugin_ui_rpc(
                _mock_db_for_rpc(project, task),
                project_id=project_id,
                installation_id=inst.registry_id,
                method="inspect_required_attributes",
                payload=stale_payload,
                request=_fake_request(),
                actor_id=actor_id,
                actor_role="employee",
                access=access,
                raw_body_len=128,
            )
    assert exc_409.value.status_code == 409

    with (
        patch("app.services.plugin_rpc_proxy.assert_task_visible", AsyncMock()),
        patch(
            "app.services.plugin_rpc_proxy.resolve_project_access_by_id",
            AsyncMock(return_value=(project, access)),
        ),
        patch("app.services.plugin_rpc_proxy.MLBackendService") as mock_ml,
        patch("app.services.plugin_rpc_proxy.InferenceTopologyData") as mock_topo,
        patch("app.services.plugin_rpc_proxy.backend_control_service") as mock_ctrl,
        patch("app.services.plugin_rpc_proxy._record_rpc_audit", AsyncMock()),
    ):
        mock_ml.return_value.list_enabled_backend_facts_for_project = AsyncMock(
            return_value=[
                SimpleNamespace(registry=SimpleNamespace(id=inst.registry_id))
            ]
        )
        mock_topo.return_value.read_plugin_rpc_project_context = AsyncMock(
            return_value=None
        )
        mock_topo.return_value.list_plugin_installations = AsyncMock(
            return_value=[inst]
        )
        mock_topo.return_value.get_plugin_installation = AsyncMock(return_value=inst)

        with pytest.raises(HTTPException) as exc_undeclared:
            await invoke_project_plugin_ui_rpc(
                _mock_db_for_rpc(project, task),
                project_id=project_id,
                installation_id=inst.registry_id,
                method="other_method",
                payload=req_payload,
                request=_fake_request(),
                actor_id=actor_id,
                actor_role="employee",
                access=access,
                raw_body_len=128,
            )
        assert exc_undeclared.value.status_code == 403

        bad_input_payload = req_payload.model_copy(update={"input": {"forged": "x"}})
        with pytest.raises(HTTPException) as exc_422:
            await invoke_project_plugin_ui_rpc(
                _mock_db_for_rpc(project, task),
                project_id=project_id,
                installation_id=inst.registry_id,
                method="inspect_required_attributes",
                payload=bad_input_payload,
                request=_fake_request(),
                actor_id=actor_id,
                actor_role="employee",
                access=access,
                raw_body_len=128,
            )
        assert exc_422.value.status_code == 422

        mock_ctrl.return_value.plugin_ui_rpc = AsyncMock(
            side_effect=BackendControlOperationError(
                BackendControlFailure(code="plugin_rpc_timeout", status_code=504)
            )
        )
        with pytest.raises(HTTPException) as exc_504:
            await invoke_project_plugin_ui_rpc(
                _mock_db_for_rpc(project, task),
                project_id=project_id,
                installation_id=inst.registry_id,
                method="inspect_required_attributes",
                payload=req_payload,
                request=_fake_request(),
                actor_id=actor_id,
                actor_role="employee",
                access=access,
                raw_body_len=128,
            )
        assert exc_504.value.status_code == 504

        mock_ctrl.return_value.plugin_ui_rpc = AsyncMock(
            return_value={
                "view": {
                    "protocol": PLUGIN_UI_VIEW_PROTOCOL,
                    "nodes": [
                        {
                            "type": "section",
                            "title": "Nested",
                            "children": [
                                {
                                    "type": "action_bar",
                                    "actions": [
                                        {"kind": "propose_patch", "label": "Write"}
                                    ],
                                }
                            ],
                        }
                    ],
                },
                "plugin_duration_ms": 1.2,
            }
        )
        with pytest.raises(HTTPException) as exc_502:
            await invoke_project_plugin_ui_rpc(
                _mock_db_for_rpc(project, task),
                project_id=project_id,
                installation_id=inst.registry_id,
                method="inspect_required_attributes",
                payload=req_payload,
                request=_fake_request(),
                actor_id=actor_id,
                actor_role="employee",
                access=access,
                raw_body_len=128,
            )
        assert exc_502.value.status_code == 502

        disabled_inst = _make_installation_response(
            installation_id=inst.registry_id,
            status="disabled",
            revision=3,
            ui=_sample_ui(),
        )
        mock_topo.return_value.get_plugin_installation = AsyncMock(
            side_effect=[inst, disabled_inst]
        )
        mock_ctrl.return_value.plugin_ui_rpc = AsyncMock(
            return_value={"view": _valid_view(), "plugin_duration_ms": 1.0}
        )
        with pytest.raises(HTTPException) as exc_inflight:
            await invoke_project_plugin_ui_rpc(
                _mock_db_for_rpc(project, task),
                project_id=project_id,
                installation_id=inst.registry_id,
                method="inspect_required_attributes",
                payload=req_payload,
                request=_fake_request(),
                actor_id=actor_id,
                actor_role="employee",
                access=access,
                raw_body_len=128,
            )
        assert exc_inflight.value.status_code == 409


@pytest.mark.asyncio
async def test_rpc_gateway_rejects_review_video_context_when_not_declared() -> None:
    project_id = uuid.uuid4()
    task_id = uuid.uuid4()
    actor_id = uuid.uuid4()
    inst = _make_installation_response(ui=_sample_ui(), revision=1)
    project = SimpleNamespace(id=project_id, label_config={"labels": []})
    review_video_task = SimpleNamespace(
        id=task_id,
        project_id=project_id,
        dataset_item_id=None,
        file_type="video",
        status="review",
    )
    access = _project_access(project_id, role="reviewer")
    req_payload = PluginUiRpcInvokeRequest(
        task_id=task_id,
        panel_id="inspect",
        installation_revision=1,
        frame_index=0,
        input={},
    )
    with (
        patch("app.services.plugin_rpc_proxy.assert_task_visible", AsyncMock()),
        patch("app.services.plugin_rpc_proxy.MLBackendService") as mock_ml,
        patch("app.services.plugin_rpc_proxy.InferenceTopologyData") as mock_topo,
    ):
        mock_ml.return_value.list_enabled_backend_facts_for_project = AsyncMock(
            return_value=[
                SimpleNamespace(registry=SimpleNamespace(id=inst.registry_id))
            ]
        )
        mock_topo.return_value.read_plugin_rpc_project_context = AsyncMock(
            return_value=None
        )
        mock_topo.return_value.list_plugin_installations = AsyncMock(
            return_value=[inst]
        )
        mock_topo.return_value.get_plugin_installation = AsyncMock(return_value=inst)
        with pytest.raises(HTTPException) as exc_ctx:
            await invoke_project_plugin_ui_rpc(
                _mock_db_for_rpc(project, review_video_task),
                project_id=project_id,
                installation_id=inst.registry_id,
                method="inspect_required_attributes",
                payload=req_payload,
                request=_fake_request(),
                actor_id=actor_id,
                actor_role="employee",
                access=access,
                raw_body_len=128,
            )
    assert exc_ctx.value.status_code == 403


def test_url_inspector_rejects_incompatible_ui_with_missing_capabilities() -> None:
    manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "inference",
        "plugin_id": "acme.bad-ui",
        "version": "1.0.0",
        "publisher": "Acme",
        "license": "MIT",
        "protocol_version": "yoao-inference/v2",
        "entrypoint": ["python3", "main.py"],
        "capabilities": ["inference"],
        "resource": {"memory_mb": 256},
        "extension": {
            "execution_mode": "container",
            "models": [
                {
                    "id": "m1",
                    "task": "classify",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image"],
                    "supported_geometric_outputs": [],
                }
            ],
            "pools": {"p": {"cap": 1}},
            "compute": {"device": "cpu", "gpu_memory_mb": 0},
            "asset_manifest_sha256": "a" * 64,
        },
        "ui": {
            "panels": [
                {
                    "id": "p1",
                    "title": "Bad",
                    "slot": "workbench.inspector",
                    "renderer": "webview",
                    "view_protocol": "yoao-ui-view/v2",
                    "contexts": ["annotate:image"],
                    "methods": ["m1"],
                    "initial_method": "m1",
                }
            ],
            "rpc_methods": [
                {"name": "m1", "read_only": True, "output_kind": "ui_view"}
            ],
        },
    }
    with pytest.raises(ValueError, match="renderer:webview"):
        validate_extension_manifest_v1(manifest)


@pytest.mark.asyncio
async def test_seven_upgrade_matrix_scenarios(tmp_path) -> None:
    """Verify the 7 PR-U5 upgrade lifecycle scenarios and approval gating."""
    inst_id = str(uuid.uuid4())
    ui_v1 = _sample_ui(title="质检 v1")
    ui_copy = _sample_ui(title="质检 v1.1")
    ui_expanded = _sample_ui(
        title="质检 v1.2", extra_context="review:video", extra_prop=True
    )

    ev1 = evaluate_installation_update_status(
        installation_id=inst_id,
        plugin_id="yoao.sample.attribute-qc",
        execution_mode="container",
        policy="auto_compatible_idle",
        installed_version="1.0.0",
        installed_artifact="ghcr.io/yoao/qc@sha256:" + "1" * 64,
        upstream_version="1.0.1",
        upstream_artifact="ghcr.io/yoao/qc@sha256:" + "2" * 64,
        installed_ui=None,
        upstream_ui=None,
    )
    assert ev1.ui_approval_diff is None
    assert ev1.can_auto_execute is True

    ev2 = evaluate_installation_update_status(
        installation_id=inst_id,
        plugin_id="yoao.sample.attribute-qc",
        execution_mode="container",
        policy="auto_compatible_idle",
        installed_version="1.0.0",
        installed_artifact="ghcr.io/yoao/qc@sha256:" + "1" * 64,
        upstream_version="1.1.0",
        upstream_artifact="ghcr.io/yoao/qc@sha256:" + "2" * 64,
        installed_ui=None,
        upstream_ui=ui_v1,
    )
    assert ev2.requires_reconfirmation is True
    assert ev2.can_auto_execute is False
    assert ev2.ui_approval_diff is not None
    assert len(ev2.ui_approval_diff["panels_added"]) == 1

    ev3 = evaluate_installation_update_status(
        installation_id=inst_id,
        plugin_id="yoao.sample.attribute-qc",
        execution_mode="container",
        policy="auto_compatible_idle",
        installed_version="1.1.0",
        installed_artifact="ghcr.io/yoao/qc@sha256:" + "2" * 64,
        upstream_version="1.1.1",
        upstream_artifact="ghcr.io/yoao/qc@sha256:" + "3" * 64,
        installed_ui=ui_v1,
        upstream_ui=ui_copy,
    )
    assert ev3.compatible is True
    assert ev3.requires_reconfirmation is False
    assert ev3.can_auto_execute is True
    assert ev3.ui_approval_diff["panels_changed"][0]["copy_only"] is True

    ev4 = evaluate_installation_update_status(
        installation_id=inst_id,
        plugin_id="yoao.sample.attribute-qc",
        execution_mode="container",
        policy="auto_compatible_idle",
        installed_version="1.1.1",
        installed_artifact="ghcr.io/yoao/qc@sha256:" + "3" * 64,
        upstream_version="1.2.0",
        upstream_artifact="ghcr.io/yoao/qc@sha256:" + "4" * 64,
        installed_ui=ui_copy,
        upstream_ui=ui_expanded,
    )
    assert ev4.requires_reconfirmation is True
    assert ev4.can_auto_execute is False
    assert "review:video" in ev4.ui_approval_diff["panels_changed"][0]["contexts_added"]
    assert ev4.ui_approval_diff["methods_changed"][0]["input_scope_expanded"] is True

    cand = _make_installation_response(ui=ui_v1, revision=1)
    with (
        patch("app.services.plugin_rpc_proxy.InferenceTopologyData") as mock_topo,
        patch("app.services.plugin_rpc_proxy.backend_control_service") as mock_ctrl,
    ):
        mock_topo.return_value.get_plugin_installation = AsyncMock(return_value=cand)
        mock_ctrl.return_value.plugin_ui_rpc = AsyncMock(
            return_value={
                "view": {
                    "protocol": PLUGIN_UI_VIEW_PROTOCOL,
                    "nodes": [{"type": "unknown_node"}],
                },
                "plugin_duration_ms": 0.5,
            }
        )
        trial = await run_candidate_ui_synthetic_trial(
            AsyncMock(), cand.registry_id, expected_revision=1
        )
    assert trial["passed"] is False
    assert "invalid" in (trial["reason"] or "")

    store = PluginUpdateStateStore(tmp_path)
    cand_id = str(uuid.uuid4())
    store.record_cutover_outcome(
        inst_id,
        job_id=str(uuid.uuid4()),
        status="succeeded",
        message="cutover committed",
        at="2026-12-29T10:00:00+00:00",
        candidate_installation_id=cand_id,
        carry_to_candidate=True,
    )
    assert store.read(inst_id)["superseded_by_installation_id"] == cand_id
    assert store.read(cand_id)["supersedes_installation_id"] == inst_id

    ev7 = evaluate_installation_update_status(
        installation_id=inst_id,
        plugin_id="yoao.sample.attribute-qc",
        execution_mode="container",
        policy="auto_compatible_idle",
        installed_version="1.1.0",
        installed_artifact="ghcr.io/yoao/qc@sha256:" + "2" * 64,
        upstream_version="1.1.1",
        upstream_artifact="ghcr.io/yoao/qc@sha256:" + "3" * 64,
        installed_ui=ui_v1,
        upstream_ui=ui_copy,
        traffic_halted=True,
    )
    assert ev7.traffic_halted is True
    assert ev7.can_auto_execute is False
    assert any("rollback_failed_halted" in reason for reason in ev7.blocked_reasons)


@pytest.mark.asyncio
async def test_inference_backend_control_manager_plugin_ui_rpc_bounds() -> None:
    inst_ok = _make_installation_response(ui=_sample_ui(), revision=3)
    req_id = uuid.uuid4()
    subject = BackendEndpointSubject(
        schema="aap-inference-backend-endpoint/v1",
        request_id=req_id,
        registry_id=inst_ok.registry_id,
        purpose="backend_read",
        authority=None,
        subject="v1.AAAA",
    )

    class _FakeOpener:
        def __init__(self, snapshot: BackendEndpointSnapshot) -> None:
            self._snapshot = snapshot

        async def open(self, *_args, **_kwargs) -> BackendEndpointSnapshot:
            return self._snapshot

    snapshot = BackendEndpointSnapshot(
        registry_id=inst_ok.registry_id,
        request_id=req_id,
        purpose="backend_read",
        authority=None,
        endpoint_sha256="c" * 64,
        url="http://127.0.0.1:8091",
        auth_method="none",
        auth_token=None,
        gpu_resource_id=None,
        vram_budget_mb=0,
        eviction_priority=0,
        extra_params={"plugin": inst_ok.installation.model_dump(mode="json")},
        plugin_asset_approval=None,
    )
    openers = {
        p: _FakeOpener(snapshot)
        for p in (
            "setup",
            "health_observation",
            "lifecycle",
            "execution",
            "catalog_fallback",
            "stats",
            "backend_read",
        )
    }
    manager = BackendControlManager(
        openers,  # type: ignore[arg-type]
        SimpleNamespace(
            ml_health_timeout=10,
            ml_predict_timeout=30,
            plugin_security_profile="default",
            trusted_internal_networks=None,
        ),  # type: ignore[arg-type]
        request_context_factory=lambda *_a: lambda _req: AsyncMock(),  # type: ignore[arg-type]
        dispatch_context_factory=lambda *_a: lambda *_b: AsyncMock(),  # type: ignore[arg-type]
        unregistered_smoke_dispatch=lambda *_a: AsyncMock(),  # type: ignore[arg-type]
        stats_data=AsyncMock(),  # type: ignore[arg-type]
    )

    stale_req = BackendControlRequest(
        kind="registered",
        schema=BACKEND_CONTROL_PROTOCOL,
        operation="plugin_ui_rpc",
        request_id=req_id,
        registry_id=inst_ok.registry_id,
        endpoint_subject=subject,
        binding=None,
        body={
            "panel_id": "inspect",
            "method": "inspect_required_attributes",
            "expected_revision": 2,
            "timeout_ms": 5000,
            "payload": {"test": True},
        },
    )
    reply_stale = await manager.execute(stale_req)
    assert reply_stale.error is not None
    assert reply_stale.error.status_code == 409
    assert reply_stale.error.code == "installation_revision_mismatch"
