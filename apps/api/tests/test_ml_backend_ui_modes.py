"""API endpoint, monochrome SVG icon ownership, health, and interactive proxy tests for PR-U3."""

from __future__ import annotations

import copy
from datetime import UTC, datetime
from pathlib import Path
import re
from types import MappingProxyType, SimpleNamespace
import uuid

from fastapi import FastAPI, HTTPException
from httpx import ASGITransport, AsyncClient
import pytest

from yoao.contracts.inference.backend_control import BackendControlSetupResult
from yoao.contracts.inference.plugin import (
    PluginInstallation,
    PluginResourceBinding,
    parse_inference_manifest,
)
from yoao.contracts.inference.ui_modes import WORKBENCH_TOOL_ICON_IDS
from yoao_server_core.workspace.access import ProjectAccess

from app.api.v1 import ml_backends as ml_backends_api
from app.deps import (
    get_current_user,
    get_db,
    project_access_for_path,
    require_project_owner,
)
from app.services.inference_backend_control import BackendControlService
from app.services.ml_interaction_proxy import prepare_interactive_context
from app.services.plugin_icon_store import (
    PluginIconStore,
    StoredPluginIcon,
    is_sanitized_monochrome_svg,
    resolve_owned_plugin_svg_icons,
    sanitize_plugin_icon,
)

_MONOCHROME_HEX_SVG = (
    b'<svg fill="#60a5fa" role="img" viewBox="0 0 24 24" '
    b'xmlns="http://www.w3.org/2000/svg"><title>SAM3</title>'
    b'<path d="M2 2h20v20H2z"/></svg>'
)
_MONOCHROME_CURRENTCOLOR_SVG = (
    b'<svg fill="none" stroke="currentColor" viewBox="0 0 24 24" '
    b'xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="8"/></svg>'
)
_MONOCHROME_SHORTHAND_SVG = (
    b'<svg fill="#abc" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">'
    b'<path d="M1 1h10v10z" stroke="#AABBCC"/></svg>'
)
_MULTICOLOR_SVG = (
    b'<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">'
    b'<path d="M2 2h10v10H2z" fill="#ef4444"/>'
    b'<path d="M12 12h10v10H12z" fill="#3b82f6"/>'
    b"</svg>"
)
_XSS_SVG = (
    b'<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">'
    b'<path d="M0 0h10v10z"/></svg>'
)


def _installation_extra_params(
    *,
    execution_mode: str = "container",
    icon_path: str | None = "icon.svg",
    icon_url: str | None = None,
) -> dict:
    artifact = (
        f"ghcr.io/yoao/sam3@sha256:{'1' * 64}"
        if execution_mode == "container"
        else None
    )
    manifest_doc: dict = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "inference",
        "plugin_id": "yoao.infer.sam3",
        "version": "2.1.0",
        "display_name": "SAM3",
        "description": "SAM3 interactive plugin",
        "publisher": "YOAO",
        "license": "MIT",
        "protocol_version": "yoao-inference/v2",
        "capabilities": ["inference", "interactive"],
        "extension": {
            "execution_mode": execution_mode,
            "models": [
                {
                    "id": "sam3-interactive-seg",
                    "task": "interactive_seg",
                    "is_interactive": True,
                    "supported_prompts": ["point", "interactive_box"],
                    "supported_inputs": ["point_prompt", "bbox_prompt", "full_image"],
                    "supported_geometric_outputs": ["polygon", "mask"],
                }
            ],
            "pools": {"default": {"cap": 1}},
            "compute": {"device": "cpu", "gpu_memory_mb": 0},
        },
    }
    if execution_mode == "container":
        manifest_doc["entrypoint"] = ["yoao-sam3-serve"]
        manifest_doc["resource"] = {"memory_mb": 2048}
        manifest_doc["extension"]["asset_manifest_sha256"] = "a" * 64
    if icon_path is not None:
        manifest_doc["icon"] = icon_path

    manifest = parse_inference_manifest(manifest_doc, artifact=artifact)
    installation = PluginInstallation(
        installation_id=uuid.uuid4(),
        manifest=manifest,
        status="active",
        revision=1,
        resource=PluginResourceBinding(logical_device="cpu"),
        execution_mode=execution_mode,
        icon_url=icon_url,
    )
    return {"plugin": installation.model_dump(mode="json")}


def _sam3_raw_setup(*, include_plugin_svg: bool = False) -> dict:
    ui_modes = [
        {
            "id": "sam3-box-polygon",
            "label": "框选分割",
            "description": "拖框生成多边形候选",
            "prompt_family": "interactive_box",
            "model_id": "sam3-interactive-seg",
            "default_params": {"simplify_tolerance": 1.5},
            "default_output_geometry": "polygon",
            "icon": {"kind": "host", "id": "smart-box"},
            "suggested_hotkey": None,
        },
        {
            "id": "bad-unknown-model",
            "label": "未知模型",
            "prompt_family": "point",
            "model_id": "missing-model",
            "default_params": {},
            "default_output_geometry": "polygon",
            "icon": {"kind": "host", "id": "smart-point"},
        },
        {
            "id": "bad-ocr-mode",
            "label": "OCR 框选",
            "prompt_family": "interactive_box",
            "model_id": "ocr-e2e",
            "default_params": {},
            "default_output_geometry": "polygon",
            "icon": {"kind": "host", "id": "smart-box"},
        },
        {
            "id": "bad-tracker-mode",
            "label": "文本跟踪",
            "prompt_family": "interactive_box",
            "model_id": "sam3-video-tracker",
            "default_params": {},
            "default_output_geometry": "mask",
            "icon": {"kind": "host", "id": "smart-box"},
        },
    ]
    if include_plugin_svg:
        ui_modes.append(
            {
                "id": "sam3-branded-point",
                "label": "品牌点选",
                "prompt_family": "point",
                "model_id": "sam3-interactive-seg",
                "default_params": {"simplify_tolerance": 1.0},
                "default_output_geometry": "mask",
                "icon": {"kind": "plugin_svg", "path": "icon.svg"},
                "suggested_hotkey": None,
            }
        )
        ui_modes.append(
            {
                "id": "sam3-cross-plugin-svg",
                "label": "越权图标",
                "prompt_family": "point",
                "model_id": "sam3-interactive-seg",
                "default_params": {},
                "default_output_geometry": "mask",
                "icon": {"kind": "plugin_svg", "path": "other-plugin.svg"},
                "suggested_hotkey": None,
            }
        )
    return {
        "name": "sam3-plugin",
        "version": "2.1.0",
        "protocol_version": "2",
        "infra": "pytorch",
        "labels": ["person", "car"],
        "video_model_version": "sam3-video-2.1",
        "params": {
            "type": "object",
            "properties": {
                "top_level_hint": {"type": "number", "default": 0.25},
            },
        },
        "models": [
            {
                "id": "sam3-interactive-seg",
                "task": "interactive_seg",
                "is_interactive": True,
                "supported_prompts": [
                    "point",
                    "interactive_box",
                    "scribble",
                    "exemplar",
                ],
                "supported_inputs": [
                    "point_prompt",
                    "bbox_prompt",
                    "scribble_prompt",
                    "mask_prompt",
                    "full_image",
                ],
                "supported_geometric_outputs": ["polygon", "mask"],
                "params": {
                    "type": "object",
                    "properties": {
                        "simplify_tolerance": {
                            "type": "number",
                            "minimum": 0.0,
                            "maximum": 10.0,
                            "default": 1.5,
                        },
                        "multimask_output": {"type": "boolean", "default": False},
                    },
                },
            },
            {
                "id": "ocr-e2e",
                "task": "ocr",
                "is_interactive": False,
                "supported_prompts": ["none"],
                "supported_inputs": ["full_image", "crop"],
                "supported_geometric_outputs": ["bbox"],
            },
            {
                "id": "sam3-video-tracker",
                "task": "tracker",
                "is_interactive": False,
                "supported_prompts": ["text"],
                "supported_trackers": ["sam3_video"],
                "text_driven_trackers": ["sam3_video"],
                "max_window_frames": 7,
                "supported_inputs": ["video", "bbox_prompt"],
                "supported_geometric_outputs": ["mask"],
            },
        ],
        "ui_modes": ui_modes,
        "tracker_ui": {"sam3_video": {"label": "字幕目标", "correction_label": "定位"}},
        "tracker_options": [{"model_key": "injected"}],
    }


def _stored_icon(svg_bytes: bytes) -> StoredPluginIcon:
    sanitized = sanitize_plugin_icon(svg_bytes, "icon.svg")
    return StoredPluginIcon(
        sha256=sanitized.sha256,
        ext="svg",
        media_type="image/svg+xml",
        content=sanitized.content,
        byte_size=sanitized.byte_size,
    )


def _make_endpoint_test_app() -> FastAPI:
    app = FastAPI()
    app.include_router(
        ml_backends_api.router,
        prefix="/api/v1/projects/{project_id}/ml-backends",
    )

    async def _fake_db():
        yield object()

    def _fake_access():
        return ProjectAccess(
            project_id=uuid.uuid4(),
            user_id=uuid.uuid4(),
            platform_role="super_admin",
            project_role="owner",
            membership_id=None,
            membership_version=None,
            access_kind="platform_admin",
            capabilities=frozenset(),
            is_super_admin=True,
            is_owner=True,
            is_manager=True,
        )

    def _fake_user():
        return SimpleNamespace(id=uuid.uuid4(), role="super_admin")

    app.dependency_overrides[get_db] = _fake_db
    app.dependency_overrides[project_access_for_path] = _fake_access
    app.dependency_overrides[require_project_owner] = _fake_user
    app.dependency_overrides[get_current_user] = _fake_user
    return app


def test_is_sanitized_monochrome_svg_variants():
    assert is_sanitized_monochrome_svg(_MONOCHROME_HEX_SVG) is True
    assert is_sanitized_monochrome_svg(_MONOCHROME_CURRENTCOLOR_SVG) is True
    assert is_sanitized_monochrome_svg(_MONOCHROME_SHORTHAND_SVG) is True
    assert (
        is_sanitized_monochrome_svg(
            b'<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h5v5z"/></svg>'
        )
        is True
    )
    assert is_sanitized_monochrome_svg(_MULTICOLOR_SVG) is False
    assert (
        is_sanitized_monochrome_svg(
            b'<svg xmlns="http://www.w3.org/2000/svg">'
            b'<path d="M0 0h5v5z"/><path fill="#ff0000" d="M5 5h5v5z"/></svg>'
        )
        is False
    )
    assert (
        is_sanitized_monochrome_svg(
            b'<svg xmlns="http://www.w3.org/2000/svg" fill="none">'
            b'<path d="M0 0h5v5z"/></svg>'
        )
        is False
    )
    assert (
        is_sanitized_monochrome_svg(
            b'<svg xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor">'
            b'<path d="M0 0h5v5z"/></svg>'
        )
        is True
    )
    assert is_sanitized_monochrome_svg(_XSS_SVG) is False
    assert (
        is_sanitized_monochrome_svg(
            b'<svg xmlns="http://www.w3.org/2000/svg"><title>No geometry</title></svg>'
        )
        is False
    )
    assert (
        is_sanitized_monochrome_svg(
            b'<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h5v5z" fill=""/></svg>'
        )
        is False
    )
    assert is_sanitized_monochrome_svg(b"") is False
    assert is_sanitized_monochrome_svg(b"not-xml") is False


@pytest.mark.asyncio
async def test_resolve_owned_plugin_svg_icons_ownership_and_modes(monkeypatch):
    mono_stored = _stored_icon(_MONOCHROME_HEX_SVG)
    multi_stored = _stored_icon(_MULTICOLOR_SVG)
    store_by_sha = {
        mono_stored.sha256: mono_stored,
        multi_stored.sha256: multi_stored,
    }

    async def _fake_get(_db, sha256: str, ext: str):
        if ext != "svg":
            return None
        return store_by_sha.get(sha256)

    monkeypatch.setattr(PluginIconStore, "get", staticmethod(_fake_get))

    valid_extra = _installation_extra_params(
        execution_mode="container",
        icon_path="icon.svg",
        icon_url=mono_stored.icon_url,
    )
    frozen_extra = MappingProxyType({"plugin": MappingProxyType(valid_extra["plugin"])})
    assert await resolve_owned_plugin_svg_icons(object(), frozen_extra) == {
        "icon.svg": mono_stored.icon_url
    }

    multi_extra = _installation_extra_params(
        execution_mode="container",
        icon_path="icon.svg",
        icon_url=multi_stored.icon_url,
    )
    assert await resolve_owned_plugin_svg_icons(object(), multi_extra) == {}

    direct_extra = _installation_extra_params(
        execution_mode="direct",
        icon_path="icon.svg",
        icon_url=mono_stored.icon_url,
    )
    assert await resolve_owned_plugin_svg_icons(object(), direct_extra) == {}

    png_extra = _installation_extra_params(
        execution_mode="container",
        icon_path="icon.png",
        icon_url=f"/api/v1/plugins/icons/{'e' * 64}.png",
    )
    assert await resolve_owned_plugin_svg_icons(object(), png_extra) == {}

    assert await resolve_owned_plugin_svg_icons(object(), None) == {}
    assert await resolve_owned_plugin_svg_icons(object(), {}) == {}
    assert await resolve_owned_plugin_svg_icons(object(), {"plugin": "bad"}) == {}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("scenario", "svg_bytes", "execution_mode", "expect_branded_mode"),
    [
        ("owned_monochrome_svg", _MONOCHROME_HEX_SVG, "container", True),
        ("multicolor_svg_rejected", _MULTICOLOR_SVG, "container", False),
        ("direct_backend_rejected", _MONOCHROME_HEX_SVG, "direct", False),
        ("manual_backend_rejected", None, "manual", False),
    ],
)
async def test_setup_capabilities_refresh_and_health_return_identical_ui_modes_and_warnings(
    monkeypatch,
    scenario: str,
    svg_bytes: bytes | None,
    execution_mode: str,
    expect_branded_mode: bool,
):
    project_id = uuid.uuid4()
    backend_id = uuid.uuid4()
    stored = _stored_icon(svg_bytes) if svg_bytes is not None else None
    if execution_mode == "manual":
        extra_params: dict = {}
    else:
        assert stored is not None
        extra_params = _installation_extra_params(
            execution_mode=execution_mode,
            icon_path="icon.svg",
            icon_url=stored.icon_url,
        )

    backend_row = SimpleNamespace(
        id=backend_id,
        name="sam3-backend",
        extra_params=extra_params,
        gpu_resource_id=None,
        endpoint_sha256="a" * 64,
        last_checked_at=None,
    )
    raw_setup = _sam3_raw_setup(include_plugin_svg=True)

    ml_backends_api._setup_cache.clear()

    class _FakeMLBackendService:
        def __init__(self, _db):
            pass

        async def get_registry(self, target_id: uuid.UUID):
            return backend_row if target_id == backend_id else None

        async def is_enabled(self, _pid: uuid.UUID, target_id: uuid.UUID) -> bool:
            return target_id == backend_id

    class _FakeControlService:
        def __init__(self):
            self.setup_calls = 0

        async def setup(self, target_id: uuid.UUID) -> BackendControlSetupResult:
            self.setup_calls += 1
            return BackendControlSetupResult(
                registry_id=target_id,
                setup=copy.deepcopy(raw_setup),
            )

    fake_control = _FakeControlService()

    async def _fake_icon_get(_db, sha256: str, ext: str):
        if stored is not None and sha256 == stored.sha256 and ext == "svg":
            return stored
        return None

    monkeypatch.setattr(ml_backends_api, "MLBackendService", _FakeMLBackendService)
    monkeypatch.setattr(
        ml_backends_api, "backend_control_service", lambda _db: fake_control
    )
    monkeypatch.setattr(PluginIconStore, "get", staticmethod(_fake_icon_get))

    app = _make_endpoint_test_app()
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        base = f"/api/v1/projects/{project_id}/ml-backends/{backend_id}"
        setup_resp = await client.get(f"{base}/setup")
        assert setup_resp.status_code == 200, setup_resp.text
        setup_body = setup_resp.json()

        caps_resp = await client.get(f"{base}/capabilities")
        assert caps_resp.status_code == 200, caps_resp.text
        caps_body = caps_resp.json()

        refresh_resp = await client.post(f"{base}/capabilities/refresh")
        assert refresh_resp.status_code == 200, refresh_resp.text
        refresh_body = refresh_resp.json()

    assert fake_control.setup_calls == 2
    assert setup_body["params"] == raw_setup["params"]
    assert setup_body["labels"] == ["person", "car"]
    assert setup_body["video_model_version"] == "sam3-video-2.1"

    assert setup_body["ui_modes"] == caps_body["ui_modes"] == refresh_body["ui_modes"]
    assert (
        setup_body["tracker_options"]
        == caps_body["tracker_options"]
        == refresh_body["tracker_options"]
    )
    (option,) = setup_body["tracker_options"]
    assert option["model_key"] == "sam3_video"
    assert option["label"] == "字幕目标"
    assert option["max_window_frames"] == 7
    assert option["correction"] == "bbox"
    assert option["seed_modes"] == []
    assert setup_body["warnings"] == caps_body["warnings"] == refresh_body["warnings"]

    mode_ids = [mode["id"] for mode in caps_body["ui_modes"]]
    if expect_branded_mode:
        assert stored is not None
        assert mode_ids == ["sam3-box-polygon", "sam3-branded-point"], scenario
        assert caps_body["ui_modes"][1]["icon"] == {
            "kind": "plugin_svg",
            "path": "icon.svg",
            "icon_url": stored.icon_url,
        }
    else:
        assert mode_ids == ["sam3-box-polygon"], scenario
        assert any(
            w["field"] == "ui_modes.icon" and w["value"] == "icon.svg"
            for w in caps_body["warnings"]
        )

    assert any(
        w["field"] == "ui_modes.icon" and w["value"] == "other-plugin.svg"
        for w in caps_body["warnings"]
    )
    rejected_models = {
        w["model_id"]
        for w in caps_body["warnings"]
        if w["field"] == "ui_modes.model_id"
    }
    assert rejected_models == {"missing-model", "ocr-e2e", "sam3-video-tracker"}

    health_written: dict = {}

    class _FakeHealthData:
        async def get_backend(self, _rid):
            return backend_row

        async def clock_timestamp(self):
            return datetime(2026, 4, 1, tzinfo=UTC)

        async def lock_current_backend(self, _rid):
            return backend_row

        async def write_health(self, _rid, values):
            health_written.update(values)
            return 1

        async def refresh_backend(self, _b):
            return None

        async def read_member_pool(self, _rid):
            return None

        async def flush(self):
            return None

    class _FakeHealthClient:
        async def health_meta(self, *, gpu_health_challenge=None):
            return True, {"compute": {}}

        async def setup(self):
            return copy.deepcopy(raw_setup)

    class _FakeTopologyData:
        def __init__(self, _db):
            pass

        async def registry_facts(self, _rid):
            return SimpleNamespace(extra_params=extra_params)

    monkeypatch.setattr(
        "app.services.inference_backend_control.InferenceHealthData",
        lambda _db: _FakeHealthData(),
    )
    monkeypatch.setattr(
        "app.services.inference_backend_control.health_observation_client_factory",
        lambda _db: lambda _b: _FakeHealthClient(),
    )
    monkeypatch.setattr(
        "app.services.inference_topology_data.InferenceTopologyData",
        _FakeTopologyData,
    )

    healthy = await BackendControlService(object()).check_health(backend_id)
    assert healthy is True
    health_caps = health_written["health_meta"]["capabilities"]
    assert health_caps["ui_modes"] == caps_body["ui_modes"]
    assert health_caps["tracker_options"] == caps_body["tracker_options"]
    assert health_caps["warnings"] == caps_body["warnings"]


def test_prepare_interactive_context_preserves_all_runtime_dispatch_guards():
    caps = {
        "models": [
            {
                "id": "sam3-interactive-seg",
                "task": "interactive_seg",
                "is_interactive": True,
                "supported_prompts": [
                    "point",
                    "interactive_box",
                    "scribble",
                    "exemplar",
                ],
                "supported_inputs": [
                    "point_prompt",
                    "bbox_prompt",
                    "scribble_prompt",
                    "full_image",
                ],
                "supported_geometric_outputs": ["polygon", "mask"],
            },
            {
                "id": "ocr-e2e",
                "task": "ocr",
                "is_interactive": False,
                "supported_prompts": ["none"],
                "supported_inputs": ["full_image"],
                "supported_geometric_outputs": ["bbox"],
            },
            {
                "id": "sam3-video-tracker",
                "task": "tracker",
                "is_interactive": False,
                "supported_prompts": ["text"],
                "supported_inputs": ["video"],
                "supported_geometric_outputs": ["mask"],
            },
        ]
    }
    task_id = str(uuid.uuid4())
    backend_id = str(uuid.uuid4())

    prepared_box, model_id = prepare_interactive_context(
        {
            "type": "interactive_box",
            "bbox": [0.1, 0.1, 0.5, 0.5],
            "model_id": "sam3-interactive-seg",
            "output_geometry": "polygon",
            "simplify_tolerance": 1.5,
        },
        caps,
        task_id=task_id,
        requested_backend_id=backend_id,
    )
    assert model_id == "sam3-interactive-seg"
    assert prepared_box["model_id"] == "sam3-interactive-seg"

    for bad_model in ("ocr-e2e", "sam3-video-tracker", "unknown"):
        with pytest.raises(HTTPException) as exc:
            prepare_interactive_context(
                {
                    "type": "interactive_box",
                    "model_id": bad_model,
                    "output_geometry": "polygon",
                },
                caps,
                task_id=task_id,
                requested_backend_id=backend_id,
            )
        assert exc.value.status_code == 422
        assert exc.value.detail["reason"] == "unknown_model"

    with pytest.raises(HTTPException) as exc_prompt:
        prepare_interactive_context(
            {
                "type": "text",
                "model_id": "sam3-interactive-seg",
                "output_geometry": "polygon",
            },
            caps,
            task_id=task_id,
            requested_backend_id=backend_id,
        )
    assert exc_prompt.value.status_code == 422
    assert exc_prompt.value.detail["reason"] == "unsupported_prompt"

    with pytest.raises(HTTPException) as exc_geo:
        prepare_interactive_context(
            {
                "type": "point",
                "model_id": "sam3-interactive-seg",
                "output_geometry": "bbox",
            },
            caps,
            task_id=task_id,
            requested_backend_id=backend_id,
        )
    assert exc_geo.value.status_code == 422
    assert exc_geo.value.detail["reason"] == "unsupported_output_geometry"

    with pytest.raises(HTTPException) as exc_input:
        prepare_interactive_context(
            {
                "type": "point",
                "model_id": "sam3-interactive-seg",
                "output_geometry": "mask",
                "mask_prompt": {
                    "encoding": "coco_rle",
                    "size": [4, 4],
                    "counts": [16],
                },
            },
            caps,
            task_id=task_id,
            requested_backend_id=backend_id,
        )
    assert exc_input.value.status_code == 422
    assert exc_input.value.detail["reason"] == "unsupported_input"
    assert exc_input.value.detail["missing_inputs"] == ["mask_prompt"]

    with pytest.raises(HTTPException) as exc_neg:
        prepare_interactive_context(
            {
                "type": "scribble",
                "model_id": "sam3-interactive-seg",
                "output_geometry": "mask",
                "scribbles": [
                    {
                        "polarity": 0,
                        "points": [[0.1, 0.1], [0.2, 0.2]],
                        "width": 0.02,
                    }
                ],
            },
            caps,
            task_id=task_id,
            requested_backend_id=backend_id,
        )
    assert exc_neg.value.status_code == 422
    assert exc_neg.value.detail["reason"] == "negative_scribble_requires_seed"

    with pytest.raises(HTTPException) as exc_unavail:
        prepare_interactive_context(
            {
                "type": "interactive_box",
                "output_geometry": "polygon",
            },
            {"models": [caps["models"][1], caps["models"][2]]},
            task_id=task_id,
            requested_backend_id=backend_id,
        )
    assert exc_unavail.value.status_code == 503
    assert exc_unavail.value.detail["reason"] == "capability_unavailable"


def test_api_workbench_tool_icon_ids_parity_with_web_tsx():
    tsx_path = (
        Path(__file__).resolve().parents[3]
        / "apps"
        / "web"
        / "src"
        / "components"
        / "ui"
        / "WorkbenchToolIcon.tsx"
    )
    source = tsx_path.read_text(encoding="utf-8")
    match = re.search(
        r"export const WORKBENCH_TOOL_ICON_IDS = \[(.*?)\] as const;",
        source,
        flags=re.DOTALL,
    )
    assert match is not None
    tsx_ids = tuple(re.findall(r'"([^"]+)"', match.group(1)))
    assert tsx_ids == WORKBENCH_TOOL_ICON_IDS


@pytest.mark.asyncio
async def test_fetch_setup_cached_isolates_cached_raw_setup_from_caller_mutation(
    monkeypatch,
):
    backend_id = uuid.uuid4()
    raw_setup = _sam3_raw_setup(include_plugin_svg=False)
    ml_backends_api._setup_cache.clear()

    class _FakeControl:
        def __init__(self):
            self.calls = 0

        async def setup(self, target_id: uuid.UUID) -> BackendControlSetupResult:
            self.calls += 1
            return BackendControlSetupResult(
                registry_id=target_id,
                setup=raw_setup,
            )

    fake_control = _FakeControl()
    monkeypatch.setattr(
        ml_backends_api, "backend_control_service", lambda _db: fake_control
    )

    first = await ml_backends_api._fetch_setup_cached(object(), backend_id)
    first["ui_modes"].clear()
    first["models"][0]["id"] = "tampered"
    raw_setup["labels"].append("mutated_upstream")

    second = await ml_backends_api._fetch_setup_cached(object(), backend_id)
    assert fake_control.calls == 1
    assert len(second["ui_modes"]) == 4
    assert second["models"][0]["id"] == "sam3-interactive-seg"
    assert second["labels"] == ["person", "car"]
