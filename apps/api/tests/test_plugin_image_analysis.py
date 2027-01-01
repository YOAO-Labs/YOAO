"""API tests for A7 read-only plugin image analysis authorization, media delivery, and install confirmation."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock
import uuid

from fastapi import HTTPException
import pytest
from yoao.contracts.inference.backend_control import BackendControlFailure
from yoao.contracts.inference.plugin import PluginInstallation
from yoao.contracts.inference.plugin_assets import PluginAssetDescriptor
from yoao.contracts.plugin import PluginSignatureVerificationResult
from yoao.contracts.plugin.ui import PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL

from app.schemas.plugin_ui import PluginUiImageAnalysisRequest
from app.services.inference_backend_control import BackendControlOperationError
from app.services.plugin_bundle_verifier import build_install_confirmation_prompt
from app.services import plugin_image_analysis as mod, plugin_rpc_proxy as proxy

SHA = "a" * 64


def _ui_dict() -> dict:
    return {
        "panels": [
            {
                "id": "heatmap-inspector",
                "title": "Attribution Lens",
                "renderer": "webview",
                "contexts": ["annotate:image", "review:image"],
                "methods": [],
                "initial_method": None,
                "sandbox": {
                    "entry": "panel.worker.js",
                    "sha256": SHA,
                    "size_bytes": 512,
                    "targets": ["web", "desktop"],
                    "bridge_version": "1.1",
                    "required_capabilities": [
                        "image.analyze_read_only",
                        "overlay.heatmap_2d",
                    ],
                    "data_source": "backend_rpc",
                    "allowed_actions": ["analyze_image"],
                },
                "image_analysis": {
                    "protocol": PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
                    "method": "analyze_heatmap",
                    "output_types": ["heatmap_2d"],
                    "models": [
                        {
                            "model_id": "classifier-r50",
                            "display_name": "Classifier R50",
                            "output_types": ["heatmap_2d"],
                            "target_groups": [
                                {
                                    "key": "target_class",
                                    "label": "目标类别",
                                    "required": True,
                                    "default": "cat",
                                    "options": [
                                        {"value": "cat", "label": "猫"},
                                        {"value": "dog", "label": "狗"},
                                    ],
                                }
                            ],
                        }
                    ],
                },
            }
        ],
        "rpc_methods": [
            {
                "name": "analyze_heatmap",
                "read_only": True,
                "output_kind": "image_analysis_heatmap",
                "analysis_protocol": PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
                "timeout_ms": 15_000,
            }
        ],
    }


def _installation(installation_id, ui):
    return PluginInstallation.model_validate(
        {
            "installation_id": installation_id,
            "execution_mode": "uv_venv",
            "status": "active",
            "revision": 3,
            "resource": {"logical_device": "cpu"},
            "manifest": {
                "plugin_id": "org.example.attribution",
                "version": "0.1.0",
                "publisher": "example-author",
                "license": "MIT",
                "execution_mode": "uv_venv",
                "entrypoint": ["python", "server.py"],
                "lockfile_sha256": "b" * 64,
                "asset_manifest_sha256": SHA,
                "capabilities": ["inference"],
                "resource": {"device": "cpu"},
                "pools": {"default": {"cap": 1}},
                "models": [
                    {
                        "id": "classifier-r50",
                        "task": "classify",
                        "is_interactive": False,
                        "supported_prompts": ["none"],
                        "supported_inputs": ["full_image"],
                        "supported_geometric_outputs": ["none"],
                    }
                ],
                "ui": ui,
            },
        }
    )


def _approval():
    weights = [
        {"sha256": digest * 64, "path": f"models/{size}.bin", "size_bytes": 100}
        for size, digest in (("small", "d"), ("large", "e"))
    ]
    descriptor = PluginAssetDescriptor(
        schema_version=1,
        plugin_id="org.example.attribution",
        plugin_version="0.1.0",
        artifact=None,
        asset_manifest_sha256=SHA,
        selections=[
            {
                "model_id": "classifier-r50",
                "variants": {"size": size},
                "asset_free": False,
                "assets": [asset],
            }
            for size, asset in zip(("small", "large"), weights)
        ],
    )
    return {
        "revision": 2,
        "decision": {
            "expected_revision": 1,
            "expected_installation_revision": 3,
            "runtime_instance_id": "boot-1",
            "descriptor": descriptor.model_dump(mode="json"),
            "descriptor_sha256": descriptor.sha256(),
            "approved": [{"model_id": "classifier-r50", "variants": {"size": "small"}}],
            "inventory": weights,
        },
    }


class _Topology:
    def __init__(self, inst):
        self.inst = inst
        self.enabled = True
        self.pool = SimpleNamespace(
            id=uuid.uuid4(),
            legacy_instance_id=inst.installation_id,
            enabled=True,
            capability_fingerprint=None,
        )
        model = inst.manifest.models[0].model_dump(mode="json")
        model.update(
            supported_variants=[
                {"key": "size", "variants": [{"value": "small"}, {"value": "large"}]}
            ],
            default_variants={"size": "small"},
        )
        self.caps = {"models": [model]}
        self.backend = SimpleNamespace(
            id=inst.installation_id,
            url="http://127.0.0.1:8003",
            extra_params={
                "plugin": inst.model_dump(mode="json"),
                "plugin_lifecycle": {"activation": {"boot_id": "boot-1"}},
            },
            state="connected",
            last_checked_at=datetime.now(timezone.utc),
            health_meta={"capabilities": self.caps},
        )
        self.approval = _approval()

    async def pool_for_registry(self, registry_id):
        return self.pool

    async def pool_members(self, pool_id):
        return [
            SimpleNamespace(
                registry_id=self.backend.id,
                registry=self.backend,
                traffic_state="active",
            )
        ]

    async def get_plugin_asset_approval(self, registry_id):
        return self.approval

    async def read_plugin_rpc_project_context(self, project_id, installation_id):
        return {
            "plugin_json": json.dumps(self.backend.extra_params["plugin"]),
            "update_candidate": False,
            "capabilities": self.caps,
            "pool_enabled": True,
            "traffic_state": "active",
            "association_enabled": self.enabled,
            "error_message": None,
            "removal_statuses": [],
        }


def test_install_confirmation_explicitly_discloses_backend_image_receipt() -> None:
    manifest = {
        "plugin_id": "org.example.attribution",
        "display_name": "Attribution Lens",
        "version": "0.1.0",
        "publisher": "example-author",
        "extension_point": "inference",
        "ui": _ui_dict(),
    }
    verification = PluginSignatureVerificationResult(
        status="unverified_confirmable",
        signature_valid=True,
        publisher_verified=False,
        key_id="k1",
        key_fingerprint="f" * 64,
        manifest_sha256="b" * 64,
        payload_sha256="c" * 64,
        block_reason=None,
        remediation=None,
        message="ok",
    )
    prompt = build_install_confirmation_prompt(
        manifest=manifest,
        verification=verification,
        install_source="推理部署随附包",
        requires_backend_node=True,
        bundle_sha256="d" * 64,
        scripts_meta=[
            {"panel_id": "heatmap-inspector", "sha256": SHA, "size_bytes": 512}
        ],
    )
    assert "插件后端将接收当前图片" in prompt["summary"]
    assert "面板沙箱本身不能读取原图" in prompt["summary"]
    assert any("原图" in item for item in prompt["data_access_items"])
    assert any("热图" in item for item in prompt["action_items"])


class _FakeDb:
    def __init__(self, task):
        self._task = task
        self.committed = 0

    async def execute(self, stmt, *args, **kwargs):
        return SimpleNamespace(scalar_one_or_none=lambda: self._task)

    async def commit(self):
        self.committed += 1

    async def rollback(self):
        self.rolled_back = True


def _fake_request() -> SimpleNamespace:
    return SimpleNamespace(
        state=SimpleNamespace(api_key_scopes=None, api_key_id=None),
        headers={},
        method="POST",
        url=SimpleNamespace(
            path="/api/v1/projects/p/plugins/i/image-analysis/analyze_heatmap"
        ),
        client=SimpleNamespace(host="127.0.0.1"),
    )


@pytest.fixture
def analysis(monkeypatch):
    project = SimpleNamespace(id=uuid.uuid4(), data_type="image")
    task = SimpleNamespace(
        id=uuid.uuid4(), project_id=project.id, file_type="image", status="in_progress"
    )
    inst = _installation(uuid.uuid4(), _ui_dict())
    route = _Topology(inst)
    digest = "c" * 64
    image_version = f"{digest}:r2"
    payload = PluginUiImageAnalysisRequest(
        task_id=task.id,
        panel_id="heatmap-inspector",
        installation_revision=3,
        session_id="sess-1",
        model_id="classifier-r50",
        target={"target_class": "dog"},
        expected_image_version=image_version,
    )
    ctx = SimpleNamespace(
        task=task,
        route=route,
        payload=payload,
        digest=digest,
        image_version=image_version,
        prepared=False,
        sent=[],
        ready_hook=None,
        dispatch_hook=None,
        reply_hook=None,
        audit=AsyncMock(),
    )

    @asynccontextmanager
    async def image_operation(*args, **kwargs):
        assert args[4] == "plugin_image_analysis"
        ctx.prepared = True
        if ctx.ready_hook:
            ctx.ready_hook()
        yield SimpleNamespace(
            url="https://storage.example/presigned-temp",
            identity=lambda: {
                "sha256": digest,
                "maintenance_revision": 2,
                "width": 400,
                "height": 200,
            },
            validate=AsyncMock(return_value=task),
        )

    class BackendControl:
        async def plugin_image_analysis(self, reg_id, **kwargs):
            if ctx.dispatch_hook:
                ctx.dispatch_hook()
                await kwargs["before_dispatch"]()
            ctx.sent.append(kwargs)
            if ctx.reply_hook:
                await ctx.reply_hook()
            return {
                "result": {
                    "protocol": PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
                    "task_id": str(task.id),
                    "image_version": image_version,
                    "model_id": "classifier-r50",
                    "output_type": "heatmap_2d",
                    "target": {"target_class": "dog"},
                    "heatmap": {
                        "width": 2,
                        "height": 2,
                        "encoding": "float_list",
                        "values": [0.0, 0.5, 0.25, 1.0],
                        "value_range": [0.0, 1.0],
                        "transform": {
                            "source_width": 400,
                            "source_height": 200,
                            "input_width": 224,
                            "input_height": 224,
                            "scale_x": 0.56,
                            "scale_y": 0.56,
                            "pad": {"left": 0, "top": 56, "right": 0, "bottom": 56},
                        },
                    },
                    "summary": "Dog class attribution",
                },
                "plugin_duration_ms": 18.2,
            }

    monkeypatch.setattr(mod, "get_workspace_project", AsyncMock(return_value=project))
    monkeypatch.setattr(
        mod,
        "resolve_project_access",
        AsyncMock(return_value=SimpleNamespace(is_manager=False)),
    )
    monkeypatch.setattr(mod, "assert_task_visible", AsyncMock())
    monkeypatch.setattr(proxy, "InferenceTopologyData", lambda db: route)
    monkeypatch.setattr(mod, "require_managed_panels", AsyncMock())
    monkeypatch.setattr(mod, "reference_image_operation", image_operation)
    monkeypatch.setattr(mod, "backend_control_service", lambda db: BackendControl())
    monkeypatch.setattr(mod.AuditService, "log", ctx.audit)

    async def invoke(*, raw_body_len=256):
        return await mod.invoke_project_plugin_image_analysis(
            _FakeDb(task),
            project_id=project.id,
            installation_id=inst.installation_id,
            method="analyze_heatmap",
            payload=payload,
            request=_fake_request(),
            actor=SimpleNamespace(id=uuid.uuid4(), role="employee"),
            raw_body_len=raw_body_len,
            input_session_factory=None,
        )

    ctx.invoke = invoke
    return ctx


@pytest.mark.parametrize(
    "task_status, expected_ctx",
    [("in_progress", "annotate:image"), ("review", "review:image")],
)
async def test_image_analysis_works_read_only_in_annotate_and_review(
    analysis, task_status, expected_ctx
):
    analysis.task.status = task_status
    if task_status == "review":
        analysis.payload.expected_image_version = analysis.digest
    resp = await analysis.invoke()
    assert resp.context == expected_ctx
    assert resp.result_ref.startswith("hm_")
    assert resp.binding.task_id == analysis.task.id
    assert resp.binding.image_version == analysis.image_version
    assert resp.binding.session_id == "sess-1"
    assert resp.binding.target == {"target_class": "dog"}
    assert resp.stats.max == 1.0
    (dispatch,) = analysis.sent
    image = dispatch["payload"]["image"]
    assert image["url"] == "https://storage.example/presigned-temp"
    assert image["version"] == analysis.image_version
    assert dispatch["model_variants"] == {"size": "small"}
    assert "model_variants" not in dispatch["payload"]
    assert (
        analysis.audit.await_args.kwargs["action"]
        == mod.AuditAction.PLUGIN_UI_IMAGE_ANALYSIS
    )


@pytest.mark.parametrize("expected", ["d" * 64, "C" * 64, "c" * 63, "c" * 64 + ":r3"])
async def test_image_version_mismatch_never_sends_media(analysis, expected):
    analysis.payload.expected_image_version = expected
    with pytest.raises(HTTPException) as exc:
        await analysis.invoke()
    assert exc.value.status_code == 409
    assert exc.value.detail["error_code"] == "image_version_mismatch"
    assert not analysis.sent


@pytest.mark.parametrize(
    "change",
    [
        "missing",
        "ambiguous",
        "sibling",
        "invalid_inputs",
        "disconnected",
        "stale",
        "unapproved",
        "weights",
        "boot",
        "no_default",
    ],
)
async def test_image_analysis_requires_live_exact_approved_selection(analysis, change):
    route = analysis.route
    model = route.caps["models"][0]
    if change == "missing":
        route.caps["models"] = []
    elif change == "ambiguous":
        route.caps["models"].append(model)
    elif change == "sibling":
        route.backend.id = uuid.uuid4()
    elif change == "invalid_inputs":
        model["supported_inputs"] = "full_image"
    elif change == "disconnected":
        route.backend.state = "disconnected"
    elif change == "stale":
        route.backend.last_checked_at -= timedelta(days=1)
    elif change == "unapproved":
        model["default_variants"]["size"] = "large"
    elif change == "weights":
        route.approval["decision"]["inventory"].pop(0)
    elif change == "boot":
        lifecycle = route.backend.extra_params["plugin_lifecycle"]
        lifecycle["activation"]["boot_id"] = "boot-2"
    else:
        del model["default_variants"]
    with pytest.raises(HTTPException) as exc:
        await analysis.invoke()
    assert exc.value.status_code == 403
    assert not analysis.prepared
    assert not analysis.sent


@pytest.mark.parametrize("when", ["ready", "dispatch", "reply"])
@pytest.mark.parametrize(
    "change, status",
    [("grant", 403), ("weight", 403), ("model", 403), ("revision", 409)],
)
async def test_image_analysis_rechecks_authority_at_each_boundary(
    analysis, when, change, status
):
    def revoke():
        route = analysis.route
        if change == "grant":
            route.enabled = False
        elif change == "weight":
            route.approval["decision"]["approved"].clear()
        elif change == "model":
            route.caps["models"][0]["id"] = "another-model"
        else:
            route.backend.extra_params["plugin"]["revision"] += 1

    if when == "reply":
        analysis.reply_hook = AsyncMock(side_effect=revoke)
    elif when == "dispatch":
        analysis.dispatch_hook = revoke
    else:
        analysis.ready_hook = revoke

    with pytest.raises(HTTPException) as exc:
        await analysis.invoke()
    assert exc.value.status_code == status
    assert len(analysis.sent) == (1 if when == "reply" else 0)


async def test_image_analysis_discards_results_for_another_approved_default(analysis):
    route = analysis.route
    route.approval["decision"]["approved"].append(
        {"model_id": "classifier-r50", "variants": {"size": "large"}}
    )

    async def switch_default():
        route.caps["models"][0]["default_variants"]["size"] = "large"

    analysis.reply_hook = switch_default
    with pytest.raises(HTTPException) as exc:
        await analysis.invoke()
    assert exc.value.status_code == 409
    assert len(analysis.sent) == 1


async def test_image_analysis_rejects_stale_installation_and_oversized_body(analysis):
    analysis.payload.installation_revision -= 1
    with pytest.raises(HTTPException) as rev_exc:
        await analysis.invoke()
    assert rev_exc.value.status_code == 409
    with pytest.raises(HTTPException) as big_exc:
        await analysis.invoke(raw_body_len=300_000)
    assert big_exc.value.status_code == 413
    assert not analysis.prepared


@pytest.mark.parametrize("hang", [False, True])
async def test_image_analysis_times_out_without_retry(analysis, hang):
    if hang:
        plugin = analysis.route.backend.extra_params["plugin"]
        plugin["manifest"]["ui"]["rpc_methods"][0]["timeout_ms"] = 5
        analysis.reply_hook = asyncio.Event().wait
    else:
        analysis.reply_hook = AsyncMock(
            side_effect=BackendControlOperationError(
                BackendControlFailure(code="plugin_rpc_timeout", status_code=504)
            )
        )
    with pytest.raises(HTTPException) as exc:
        await asyncio.wait_for(analysis.invoke(), timeout=1)
    assert exc.value.status_code == 504
    assert len(analysis.sent) == 1


@pytest.mark.parametrize("mixed", [False, True])
async def test_discovery_withdraws_only_revoked_analysis_access(
    analysis, monkeypatch, mixed
):
    ui = _ui_dict()
    panel = ui["panels"][0]
    panel["image_analysis"]["models"].append({"model_id": "unavailable-model"})
    if mixed:
        panel["methods"] = ["summary"]
        panel["initial_method"] = "summary"
        panel["sandbox"]["required_capabilities"].append("rpc.read_only")
        ui["rpc_methods"].append({"name": "summary", "read_only": True})
    route = analysis.route
    inst = _installation(route.inst.installation_id, ui)
    route.backend.extra_params["plugin"] = inst.model_dump(mode="json")
    monkeypatch.setattr(
        proxy,
        "_load_authorized_installations_for_project",
        AsyncMock(
            return_value={inst.installation_id: SimpleNamespace(installation=inst)}
        ),
    )
    monkeypatch.setattr(proxy, "require_managed_panels", AsyncMock())
    monkeypatch.setattr(
        proxy.WorkbenchPluginStore, "list_project_plugins", AsyncMock(return_value=[])
    )

    async def panels():
        response = await proxy.list_project_plugin_ui_panels(
            _FakeDb(analysis.task), analysis.task.project_id
        )
        return response.panels

    (available,) = await panels()
    assert [model.model_id for model in available.image_analysis.models] == [
        "classifier-r50"
    ]
    route.approval["decision"]["approved"].clear()
    remaining = await panels()
    if not mixed:
        assert not remaining
    else:
        (summary,) = remaining
        assert summary.image_analysis is None
        assert [method.name for method in summary.rpc_methods] == ["summary"]
        assert summary.sandbox.required_capabilities == ["rpc.read_only"]
        assert "analyze_image" not in summary.sandbox.allowed_actions
