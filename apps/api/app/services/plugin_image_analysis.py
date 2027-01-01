"""Controlled read-only image analysis gateway for sandboxed inference panels (A7)."""

from __future__ import annotations

import asyncio
import math
import re
import time
import uuid
from typing import Any

from fastapi import HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from yoao.contracts.inference.backend_control_client import BackendControlUnavailable
from yoao.contracts.inference.execution import FrozenModelOperation, ModelExecutionError
from yoao.contracts.inference.topology import RegistryPublicFacts
from yoao_inference.input_locators import endpoint_is_colocated
from yoao.contracts.plugin.ui import (
    PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
    PLUGIN_UI_MAX_PAYLOAD_BYTES,
    PLUGIN_UI_SANDBOX_IMAGE_ANALYSIS_CAPABILITIES,
    PluginUiImageAnalysisModelSpecV1,
    PluginUiPanelV1,
    PluginUiRpcMethodV1,
    validate_image_analysis_target,
    validate_plugin_image_analysis_result,
    validate_plugin_ui_identifier,
    validate_rpc_input_against_schema,
)

from app.db.models.task import Task
from app.deps import assert_request_scopes
from app.schemas.plugin_ui import (
    PluginUiImageAnalysisBindingOut,
    PluginUiImageAnalysisRequest,
    PluginUiImageAnalysisResponse,
    PluginUiRpcTimingOut,
)
from app.services.audit import AuditAction, AuditService
from app.services.identity_contracts import IdentityActorFacts
from app.services.inference_backend_control import (
    BackendControlOperationError,
    backend_control_service,
)
from app.services.inference_data_channel import prepare_bound_operation_for_backend
from app.services.prediction_originals import physical
from app.services.managed_plugin_panels import require_managed_panels
from app.services.plugin_rpc_proxy import (
    _ImageAnalysisSelection,
    _RpcInstallationState,
    _derive_task_context,
    _image_analysis_selections,
    _load_rpc_installation_state,
    _map_inference_rpc_error,
)
from app.services.project_access import get_workspace_project, resolve_project_access
from app.services.reference_inference import reference_image_operation
from app.services.task_access import assert_task_visible


def _image_version_from_identity(identity: dict[str, Any]) -> str:
    sha = identity.get("sha256")
    rev = identity.get("maintenance_revision")
    if (
        not isinstance(sha, str)
        or not re.fullmatch(r"[0-9a-f]{64}", sha)
        or rev is None
    ):
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "image_version_unavailable",
                "message": "无法确认当前图片版本，请刷新后重试。",
            },
        )
    return f"{sha}:r{rev}"


async def _remote_image_url(
    backend: RegistryPublicFacts,
    image_input,
    identity: dict[str, Any],
    project_id: uuid.UUID,
    task_id: uuid.UUID,
) -> str:
    request = FrozenModelOperation(
        request_id=image_input.inputs.record.id,
        operation="interactive_predict",
        task_inputs=({"id": str(task_id), "file_path": image_input.url},),
        context=None,
        project_id=project_id,
        requested_registry_id=backend.id,
        requested_pool_id=None,
        endpoint_registry_id=backend.id,
        required_instance_id=backend.id,
        route_owner="plugin_image_analysis",
        route_operation="plugin_image_analysis",
        input_provenance={
            "accepted_input": {
                "sha256": identity["sha256"],
                "byte_size": identity.get("size_bytes", identity.get("size")),
            }
        },
    )
    try:
        prepared = await physical(
            prepare_bound_operation_for_backend, request, backend=backend
        )
    except ModelExecutionError as exc:
        raise HTTPException(
            status_code=exc.failure.status_code or 502,
            detail={
                "error_code": exc.failure.code,
                "message": "远端模型无法读取受控图片，请检查推理数据通道。",
            },
        ) from None
    return prepared.task_inputs[0]["file_path"]


def _validate_panel_and_model(
    inst,
    *,
    panel_id: str,
    clean_method: str,
    context: str,
    model_id: str,
    expected_revision: int,
) -> tuple[PluginUiPanelV1, PluginUiRpcMethodV1, PluginUiImageAnalysisModelSpecV1]:
    if inst is None:
        raise HTTPException(status_code=404, detail="Plugin installation not found")
    if inst.execution_mode == "direct":
        raise HTTPException(
            status_code=403,
            detail="Direct inference services cannot perform sandbox image analysis",
        )
    if inst.status != "active":
        raise HTTPException(status_code=409, detail="Plugin installation is not active")
    if inst.revision != expected_revision:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "installation_revision_mismatch",
                "current_revision": inst.revision,
                "message": "插件安装修订已过期，请刷新后重试。",
            },
        )
    if inst.ui is None or not inst.enabled_for_project:
        raise HTTPException(
            status_code=403,
            detail="Plugin installation is not enabled or authorized for this project",
        )
    panel = next((item for item in inst.ui.panels if item.id == panel_id), None)
    if (
        panel is None
        or panel.renderer != "webview"
        or panel.sandbox is None
        or panel.sandbox.data_source != "backend_rpc"
        or panel.image_analysis is None
    ):
        raise HTTPException(
            status_code=403,
            detail="Requested panel does not declare authorized image analysis",
        )
    if context not in panel.contexts:
        raise HTTPException(
            status_code=403,
            detail=f"Panel {panel.id!r} is not permitted in context {context!r}",
        )
    caps = set(panel.sandbox.required_capabilities)
    if (
        not set(PLUGIN_UI_SANDBOX_IMAGE_ANALYSIS_CAPABILITIES).issubset(caps)
        or "analyze_image" not in panel.sandbox.allowed_actions
    ):
        raise HTTPException(
            status_code=403,
            detail="Panel is missing required image analysis or heatmap capabilities",
        )
    if panel.image_analysis.method != clean_method:
        raise HTTPException(
            status_code=403,
            detail=f"Method {clean_method!r} is not authorized for image analysis on panel {panel.id!r}",
        )
    method_spec = next(
        (item for item in inst.ui.rpc_methods if item.name == clean_method),
        None,
    )
    if (
        method_spec is None
        or method_spec.read_only is not True
        or method_spec.output_kind != "image_analysis_heatmap"
    ):
        raise HTTPException(
            status_code=403,
            detail=f"Method {clean_method!r} is not a read-only image analysis method",
        )
    model_spec = next(
        (m for m in panel.image_analysis.models if m.model_id == model_id),
        None,
    )
    if model_spec is None:
        raise HTTPException(
            status_code=403,
            detail=f"Model {model_id!r} is not declared for image analysis on panel {panel.id!r}",
        )
    return panel, method_spec, model_spec


async def _require_selection(
    db: AsyncSession, inst: _RpcInstallationState, model_id: str
) -> _ImageAnalysisSelection:
    if inst.parsed is None or inst.parsed.installation_id != inst.installation_id:
        raise HTTPException(status_code=403, detail="Invalid managed installation")
    selections = await _image_analysis_selections(db, inst.parsed, {model_id})
    selection = selections.get(model_id)
    if selection is None:
        raise HTTPException(
            status_code=403,
            detail="Image analysis model is unavailable or not approved",
        )
    return selection


async def invoke_project_plugin_image_analysis(
    db: AsyncSession,
    *,
    project_id: uuid.UUID,
    installation_id: uuid.UUID,
    method: str,
    payload: PluginUiImageAnalysisRequest,
    request: Request,
    actor: IdentityActorFacts,
    raw_body_len: int,
    input_session_factory,
) -> PluginUiImageAnalysisResponse:
    """Authorize read-only image analysis, deliver controlled media via Inference, re-verify, and return bounded heatmap."""
    t_total_start = time.perf_counter()
    if raw_body_len > PLUGIN_UI_MAX_PAYLOAD_BYTES:
        raise HTTPException(
            status_code=413,
            detail={
                "error_code": "plugin_rpc_payload_too_large",
                "message": "请求体超过 256 KiB 上限。",
            },
        )
    try:
        clean_method = validate_plugin_ui_identifier(method, label="method")
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    assert_request_scopes(request, "tasks:read")

    project = await get_workspace_project(db, actor_id=actor.id, project_id=project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="项目不存在")
    if project.data_type != "image":
        raise HTTPException(
            status_code=422,
            detail="只读图片分析仅支持图片项目",
        )
    access = await resolve_project_access(db, actor_id=actor.id, project=project)
    task = (
        await db.execute(
            select(Task).where(
                Task.id == payload.task_id, Task.project_id == project_id
            )
        )
    ).scalar_one_or_none()
    if task is None:
        raise HTTPException(status_code=404, detail="Task not found")
    if task.file_type != "image":
        raise HTTPException(
            status_code=422,
            detail="只读图片分析仅支持图片任务",
        )
    await assert_task_visible(db, task, actor.id, access=access, project=project)
    context = _derive_task_context(task)

    pre_inst = await _load_rpc_installation_state(
        db,
        project_id=project_id,
        project_data_type=project.data_type,
        installation_id=installation_id,
        parse_ui=True,
    )
    panel, method_spec, model_spec = _validate_panel_and_model(
        pre_inst,
        panel_id=payload.panel_id,
        clean_method=clean_method,
        context=context,
        model_id=payload.model_id,
        expected_revision=payload.installation_revision,
    )
    selection = await _require_selection(db, pre_inst, model_spec.model_id)
    await require_managed_panels(db, pre_inst.parsed, panel_id=panel.id)

    try:
        resolved_target = validate_image_analysis_target(payload.target, model_spec)
        validate_rpc_input_against_schema(
            payload.params, method_spec.input_schema, label="params"
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    async def _revalidate(image_input, image_version: str) -> RegistryPublicFacts:
        current_task = await image_input.validate()
        if _derive_task_context(current_task) != context:
            raise HTTPException(
                status_code=403, detail="Task context changed in flight"
            )
        if _image_version_from_identity(image_input.identity()) != image_version:
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "image_version_changed_in_flight",
                    "message": "图片版本在分析期间已变更，结果已丢弃。",
                },
            )

        current = await _load_rpc_installation_state(
            db,
            project_id=project_id,
            project_data_type="image",
            installation_id=installation_id,
            parse_ui=True,
        )
        if current is None or current.parsed != pre_inst.parsed:
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "installation_changed_in_flight",
                    "message": "插件在分析期间已停用或变更版本，结果已丢弃。",
                },
            )
        if not current.enabled_for_project:
            raise HTTPException(
                status_code=403,
                detail="Plugin installation authorization revoked in flight",
            )
        await require_managed_panels(db, current.parsed, panel_id=panel.id)
        fresh = await _require_selection(db, current, model_spec.model_id)
        if (
            fresh.backend.url != selection.backend.url
            or fresh.model_variants != selection.model_variants
            or fresh.approval_revision != selection.approval_revision
        ):
            raise HTTPException(
                status_code=409, detail="Model selection changed in flight"
            )
        return fresh.backend

    async def _record_audit(
        outcome: str,
        status_code: int,
        duration_ms: float,
        image_version: str | None = None,
    ) -> None:
        await AuditService.log(
            db,
            actor=actor,
            action=AuditAction.PLUGIN_UI_IMAGE_ANALYSIS,
            target_type="ml_plugin_installation",
            target_id=str(installation_id),
            detail={
                "project_id": str(project_id),
                "task_id": str(payload.task_id),
                "installation_revision": payload.installation_revision,
                "panel_id": panel.id,
                "method": clean_method,
                "model_id": model_spec.model_id,
                "target": resolved_target,
                "image_version": image_version,
                "duration_ms": round(duration_ms, 3),
                "outcome": outcome,
                "status_code": status_code,
            },
            request=request,
        )
        await db.commit()

    async with reference_image_operation(
        db,
        task,
        actor,
        request,
        "plugin_image_analysis",
        input_session_factory,
    ) as image_input:
        if image_input is None or not getattr(image_input, "url", None):
            raise HTTPException(
                status_code=503,
                detail={
                    "error_code": "image_media_unavailable",
                    "message": "当前任务缺少可用的受控图片媒体。",
                },
            )
        identity = image_input.identity()
        image_version = _image_version_from_identity(identity)
        image_width = int(identity["width"])
        image_height = int(identity["height"])
        if payload.expected_image_version not in (
            None,
            image_version,
            identity["sha256"],
        ):
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "image_version_mismatch",
                    "current_image_version": image_version,
                    "message": "当前图片版本已变化，请刷新后重试。",
                },
            )

        backend = await _revalidate(image_input, image_version)
        await db.commit()
        envelope = {
            "protocol": PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
            "panel_id": panel.id,
            "method": clean_method,
            "context": context,
            "task_id": str(task.id),
            "image": {
                "url": (
                    image_input.url
                    if endpoint_is_colocated(backend.url)
                    else await _remote_image_url(
                        backend, image_input, identity, project_id, payload.task_id
                    )
                ),
                "width": image_width,
                "height": image_height,
                "version": image_version,
            },
            "model_id": model_spec.model_id,
            "target": resolved_target,
            "params": payload.params,
        }

        async def before_dispatch() -> None:
            await _revalidate(image_input, image_version)

        api_auth_ms = (time.perf_counter() - t_total_start) * 1000.0
        t_inf_start = time.perf_counter()
        try:
            async with asyncio.timeout(method_spec.timeout_ms / 1000):
                rpc_result = await backend_control_service(db).plugin_image_analysis(
                    installation_id,
                    panel_id=panel.id,
                    method=clean_method,
                    expected_revision=pre_inst.revision,
                    timeout_ms=method_spec.timeout_ms,
                    payload=envelope,
                    model_variants=selection.model_variants,
                    before_dispatch=before_dispatch,
                )
        except TimeoutError:
            await db.rollback()
            await _record_audit(
                "plugin_rpc_timeout",
                504,
                (time.perf_counter() - t_total_start) * 1000.0,
                image_version=image_version,
            )
            raise HTTPException(
                status_code=504,
                detail={
                    "error_code": "plugin_rpc_timeout",
                    "message": "图片分析超时。",
                },
            ) from None
        except BackendControlOperationError as exc:
            error = _map_inference_rpc_error(exc)
            await _record_audit(
                exc.failure.code,
                error.status_code,
                (time.perf_counter() - t_total_start) * 1000.0,
                image_version=image_version,
            )
            raise error from None
        except BackendControlUnavailable:
            await _record_audit(
                "inference_unavailable",
                502,
                (time.perf_counter() - t_total_start) * 1000.0,
                image_version=image_version,
            )
            raise HTTPException(
                status_code=502,
                detail={
                    "error_code": "inference_unavailable",
                    "message": "推理执行服务暂不可用。",
                },
            ) from None
        inference_ms = (time.perf_counter() - t_inf_start) * 1000.0

        await _revalidate(image_input, image_version)

        if not isinstance(rpc_result, dict) or not isinstance(
            rpc_result.get("result"), dict
        ):
            raise HTTPException(
                status_code=502,
                detail={
                    "error_code": "plugin_image_analysis_invalid_upstream",
                    "message": "插件返回了无效的图片分析结果。",
                },
            )

        try:
            validated = validate_plugin_image_analysis_result(
                rpc_result["result"],
                expected_task_id=str(task.id),
                expected_image_version=image_version,
                expected_width=image_width,
                expected_height=image_height,
                expected_model_id=model_spec.model_id,
                expected_target=resolved_target,
            )
            stats = validated.heatmap.compute_stats()
        except ValueError:
            raise HTTPException(
                status_code=502,
                detail={
                    "error_code": "plugin_image_analysis_invalid_upstream",
                    "message": "插件返回了不符合契约或坐标无效的热图结果。",
                },
            ) from None

        total_ms = (time.perf_counter() - t_total_start) * 1000.0
        plugin_ms_raw = rpc_result.get("plugin_duration_ms")
        plugin_ms = (
            float(plugin_ms_raw) if type(plugin_ms_raw) in (int, float) else None
        )
        if plugin_ms is not None and not math.isfinite(plugin_ms):
            plugin_ms = None

        await _record_audit("ok", 200, total_ms, image_version=image_version)

        result_ref = f"hm_{uuid.uuid4().hex}"
        return PluginUiImageAnalysisResponse(
            result_ref=result_ref,
            context=context,
            binding=PluginUiImageAnalysisBindingOut(
                session_id=payload.session_id,
                project_id=project_id,
                task_id=task.id,
                image_version=image_version,
                installation_id=installation_id,
                installation_revision=pre_inst.revision,
                panel_id=panel.id,
                method=clean_method,
                model_id=model_spec.model_id,
                target=resolved_target,
            ),
            heatmap=validated.heatmap,
            stats=stats,
            summary=validated.summary,
            timing_ms=PluginUiRpcTimingOut(
                total_ms=round(total_ms, 3),
                api_auth_ms=round(api_auth_ms, 3),
                inference_ms=round(inference_ms, 3),
                plugin_ms=round(plugin_ms, 3) if plugin_ms is not None else None,
            ),
        )
