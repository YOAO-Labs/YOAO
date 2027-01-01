"""Task-authorized read-only plugin UI discovery and RPC gateway service."""

from __future__ import annotations

import asyncio
from collections import deque
from collections.abc import Mapping
from dataclasses import dataclass
from functools import lru_cache
import json
import logging
import math
import time
from types import SimpleNamespace
import uuid
from typing import Any

from fastapi import HTTPException, Request
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from yoao.contracts.inference.backend_control_client import BackendControlUnavailable
from yoao.contracts.inference.backend_endpoint import (
    BackendEndpointSubject,
    make_backend_endpoint_subject,
)
from yoao.contracts.inference.plugin import (
    PluginInstallation,
    PluginInstallationResponse,
)
from yoao.contracts.inference.plugin_assets import (
    plugin_asset_reason,
    plugin_requires_asset_approval,
    resolve_plugin_selection,
)
from yoao.contracts.inference.topology import RegistryPublicFacts
from yoao.contracts.plugin.ui import (
    PLUGIN_UI_MAX_PAYLOAD_BYTES,
    PLUGIN_UI_SANDBOX_BRIDGE_VERSION,
    PLUGIN_UI_SANDBOX_IMAGE_ANALYSIS_CAPABILITIES,
    PLUGIN_UI_SANDBOX_SUPPORTED_CAPABILITIES,
    PLUGIN_UI_VIEW_PROTOCOL,
    PluginUiContext,
    PluginUiManifestV1,
    PluginUiPanelV1,
    PluginUiRpcMethodV1,
    build_synthetic_ui_trial_envelope,
    validate_plugin_ui_identifier,
    validate_rpc_input_against_schema,
    validate_ui_view_against_panel,
)
from yoao_server_core.workspace.access import (
    ProjectAccess,
    ProjectAccessPolicyFailure,
    project_manager_access,
    project_member_access,
)

from app.config import settings
from app.db.models.audit_log import AuditLog
from app.db.models.dataset import VideoSegment
from app.db.models.task import Task
from app.deps import assert_request_scopes
from app.middleware.request_id import request_id_var
from app.schemas.plugin_ui import (
    PluginUiActionTargetOut,
    PluginUiHostCapabilitiesOut,
    PluginUiMethodSummaryOut,
    PluginUiPanelDiscoveryOut,
    PluginUiPanelsResponse,
    PluginUiRpcInvokeRequest,
    PluginUiRpcInvokeResponse,
    PluginUiRpcTimingOut,
    PluginUiSandboxMetaOut,
    PluginUiSandboxSummaryFieldsOut,
    PluginUiSummaryItemOut,
    PluginUiTaskSummaryPayloadOut,
    PluginUiTaskSummaryRequest,
    PluginUiTaskSummaryResponse,
)
from app.services.workbench_plugin_service import (
    WorkbenchPluginStore,
    require_trusted_workbench_manifest,
)
from app.services.assets_media_summary import AssetsTaskMediaSummaryReader
from app.services.audit import AuditAction, audit_origin_from_request
from app.services.inference_backend_control import (
    BackendControlOperationError,
    backend_control_service,
)
from app.services.inference_project_availability import (
    ACTIVE_REMOVAL_JOB_STATUSES,
    is_registry_available_for_project,
)
from app.services.inference_topology_data import (
    PLUGIN_RPC_ROUTE,
    InferenceTopologyData,
)
from app.services.managed_plugin_panels import (
    has_managed_panels,
    require_managed_panels,
)
from app.services.ml_backend import MLBackendService
from app.services.model_catalog import backend_reason, native_metadata
from app.services.plugin_annotation_schema import plugin_label_schema
from app.services.task_access import assert_task_visible

_TASK_ACCESS_COLUMNS = """
      af.actor_id AS actor_id,
      af.platform_role AS platform_role,
      af.is_active AS actor_is_active,
      p.id AS project_id,
      p.data_type AS project_data_type,
      p.owner_id AS project_owner_id,
      p.video_collaboration AS project_video_collaboration,
      pm.id AS member_id,
      pm.role AS member_role,
      pm.version AS member_version,
      t.id AS task_id,
      t.project_id AS task_project_id,
      t.dataset_item_id AS task_dataset_item_id,
      t.file_type AS task_file_type,
      t.status AS task_status,
      t.assignee_id AS task_assignee_id,
      t.reviewer_id AS task_reviewer_id,
      t.batch_id AS task_batch_id,
      b.status AS batch_status,
      b.annotator_id AS batch_annotator_id
"""
_RPC_ACCESS_COLUMNS = f"{_TASK_ACCESS_COLUMNS}, route.*"
_TASK_ACCESS_JOINS = """
    LEFT JOIN public.projects p ON p.id = CAST(:project_id AS uuid)
    LEFT JOIN public.project_members pm
      ON pm.project_id = p.id AND pm.user_id = CAST(:actor_id AS uuid)
    LEFT JOIN public.tasks t
      ON t.id = CAST(:task_id AS uuid) AND t.project_id = p.id
    LEFT JOIN yoao_labeling_v1.batch_rows b ON b.id = t.batch_id
"""
_RPC_ACCESS_FROM = f"""
    FROM {PLUGIN_RPC_ROUTE} AS route
    LEFT JOIN yoao_identity_v1.read_actor_facts(CAST(:actor_id AS uuid)) af ON TRUE
    {_TASK_ACCESS_JOINS}
"""
_RPC_VIDEO_SCOPE_FROM = """
    LEFT JOIN yoao_labeling_v1.video_segment_rows segment
      ON segment.id = CAST(:video_segment_id AS uuid)
     AND segment.dataset_item_id = t.dataset_item_id
     AND t.file_type = 'video'
"""
_RPC_ANNOTATION_SCOPE = """
    a.task_id = t.id
    AND a.is_active IS TRUE
    AND a.was_cancelled IS FALSE
    AND (CAST(:video_segment_id AS uuid) IS NULL OR a.video_segment_id = CAST(:video_segment_id AS uuid))
"""
_VIDEO_COLUMNS = """
      segment.start_frame AS segment_start_frame,
      segment.end_frame AS segment_end_frame,
      CASE WHEN :include_video_summary AND t.file_type = 'video'
                     AND t.dataset_item_id IS NOT NULL
           THEN yoao_assets_v1.read_media_summaries(ARRAY[t.dataset_item_id])
      END AS video_summary
"""
_RPC_PRE_COLUMNS = f"""
      p.tool_bindings AS project_tool_bindings,
      {_VIDEO_COLUMNS},
      CASE WHEN af.is_active IS TRUE
                AND t.id IS NOT NULL
                AND route.pool_enabled IS TRUE
                AND route.association_enabled IS DISTINCT FROM FALSE
                AND route.traffic_state = 'active'
                AND route.installation_active
           THEN yoao_inference_backend_endpoint_v1.capture_backend_endpoint_subject(
               CAST(:installation_id AS uuid), CAST(:request_id AS uuid), 'backend_read', NULL
           )
      END AS endpoint_subject_json
"""
_COMBINED_RPC_PRE_SQL = text(
    f"""
    SELECT {_RPC_ACCESS_COLUMNS}, {_RPC_PRE_COLUMNS},
        (SELECT count(*) FROM public.annotations a WHERE {_RPC_ANNOTATION_SCOPE}) AS annotation_count,
        COALESCE(
            (
                SELECT json_agg(annotation ORDER BY annotation.created_at, annotation.id)
                FROM (
                    SELECT a.id, a.class_name, a.annotation_type, a.geometry, a.track_id,
                           a.is_locked, a.attributes, a.tool_unit_id, a.created_at
                    FROM public.annotations a
                    WHERE {_RPC_ANNOTATION_SCOPE}
                      AND (NOT :has_selection OR a.id = ANY(CAST(:selected_annotation_ids AS uuid[])))
                    ORDER BY a.created_at, a.id
                    LIMIT 200
                ) AS annotation
            ), '[]'::json
        ) AS annotations_json
    {_RPC_ACCESS_FROM}
    {_RPC_VIDEO_SCOPE_FROM}
    """
).execution_options(autoflush=False)
_COMBINED_RPC_POST_SQL = text(
    f"SELECT {_RPC_ACCESS_COLUMNS} {_RPC_ACCESS_FROM}"
).execution_options(autoflush=False)


async def warm_plugin_rpc_pool(sessions: async_sessionmaker[AsyncSession]) -> None:
    """Prepare both live reads on the two leases shared by an RPC and its audit."""
    access = dict(actor_id=None, project_id=None, task_id=None, installation_id=None)
    preflight = dict(
        access,
        video_segment_id=None,
        request_id=None,
        include_video_summary=False,
        has_selection=False,
        selected_annotation_ids=[],
    )
    async with sessions() as first, sessions() as second:
        for db in (first, second):
            await db.execute(_COMBINED_RPC_PRE_SQL, preflight)
            await db.execute(_COMBINED_RPC_POST_SQL, access)


@dataclass(frozen=True)
class _RpcRequestSnapshot:
    project: SimpleNamespace
    access: ProjectAccess
    task: SimpleNamespace
    installation: _RpcInstallationState | None
    annotations: list[dict[str, Any]]
    annotation_count: int
    endpoint_subject: BackendEndpointSubject | None
    segment_bounds: tuple[int, int] | None
    video_summary: dict[str, Any] | None


async def _authorized_task(
    db: AsyncSession,
    row: Mapping[str, Any],
    *,
    actor_id: uuid.UUID,
    project_id: uuid.UUID,
) -> tuple[SimpleNamespace, ProjectAccess, SimpleNamespace]:
    if row["actor_id"] != actor_id or row["actor_is_active"] is not True:
        raise HTTPException(
            status_code=401,
            detail="账号已停用或不存在",
            headers={"WWW-Authenticate": "Bearer"},
        )
    if row["project_id"] is None:
        raise HTTPException(status_code=404, detail="项目不存在")
    platform_role = str(row["platform_role"] or "")
    try:
        access = project_manager_access(
            actor_id=actor_id,
            platform_role=platform_role,
            project_id=project_id,
            owner_id=row["project_owner_id"],
        )
        if access is None:
            access = project_member_access(
                actor_id=actor_id,
                platform_role=platform_role,
                project_id=project_id,
                membership_id=row["member_id"],
                project_role=row["member_role"],
                membership_version=row["member_version"],
            )
    except ProjectAccessPolicyFailure as failure:
        raise HTTPException(
            status_code=failure.status_code, detail=failure.detail
        ) from failure
    if row["task_id"] is None:
        raise HTTPException(status_code=404, detail="Task not found")

    project = SimpleNamespace(
        id=row["project_id"],
        video_collaboration=row["project_video_collaboration"],
    )
    task = SimpleNamespace(
        id=row["task_id"],
        project_id=row["task_project_id"],
        dataset_item_id=row["task_dataset_item_id"],
        file_type=row["task_file_type"],
        status=row["task_status"],
        assignee_id=row["task_assignee_id"],
        reviewer_id=row["task_reviewer_id"],
        batch_id=row["task_batch_id"],
    )
    await assert_task_visible(
        db,
        task,
        actor_id,
        access=access,
        project=project,
        batch_facts=(row["batch_status"], row["batch_annotator_id"]),
    )

    return project, access, task


async def _read_live_rpc_access_and_context(
    db: AsyncSession,
    *,
    actor_id: uuid.UUID,
    project_id: uuid.UUID,
    installation_id: uuid.UUID,
    payload: PluginUiRpcInvokeRequest,
    request_id: uuid.UUID | None = None,
) -> _RpcRequestSnapshot:
    pre_dispatch = request_id is not None
    sql = _COMBINED_RPC_PRE_SQL if pre_dispatch else _COMBINED_RPC_POST_SQL
    params: dict[str, Any] = {
        "actor_id": actor_id,
        "project_id": project_id,
        "task_id": payload.task_id,
        "installation_id": installation_id,
    }
    if pre_dispatch:
        params.update(
            video_segment_id=payload.video_segment_id,
            request_id=request_id,
            include_video_summary=payload.frame_index is not None
            and not settings.assets_media_url,
            has_selection=bool(payload.selected_annotation_ids),
            selected_annotation_ids=payload.selected_annotation_ids,
        )
    if db.autoflush:
        await db.flush()
    result = await db.execute(sql, params)
    row = result.mappings().one()
    project, access, task = await _authorized_task(
        db, row, actor_id=actor_id, project_id=project_id
    )
    annotations = []
    annotation_count = 0
    endpoint_subject = None
    segment_bounds = None
    if pre_dispatch:
        if row["segment_start_frame"] is not None:
            segment_bounds = (row["segment_start_frame"], row["segment_end_frame"])
        project.tool_bindings = row["project_tool_bindings"]
        annotations = row["annotations_json"]
        annotation_count = row["annotation_count"]
        subject = row["endpoint_subject_json"]
        if subject is not None and subject.get("status") == "ok":
            endpoint_subject = make_backend_endpoint_subject(
                installation_id,
                request_id=request_id,
                purpose="backend_read",
                binding=None,
                subject=subject["subject"],
            )
    return _RpcRequestSnapshot(
        project=project,
        access=access,
        task=task,
        installation=_build_rpc_installation_state(
            row,
            installation_id=installation_id,
            project_data_type=row["project_data_type"],
            parse_ui=pre_dispatch,
        ),
        annotations=annotations,
        annotation_count=annotation_count,
        endpoint_subject=endpoint_subject,
        segment_bounds=segment_bounds,
        video_summary=row["video_summary"] if pre_dispatch else None,
    )


def _annotation_frame_index_from_geom(geom: Any) -> int | None:
    geom = geom if isinstance(geom, dict) else {}
    raw_frame = geom.get("frame")
    if type(raw_frame) is int and raw_frame >= 0:
        return raw_frame
    raw_frame_idx = geom.get("frame_index")
    if type(raw_frame_idx) is int and raw_frame_idx >= 0:
        return raw_frame_idx
    keyframes = geom.get("keyframes")
    if isinstance(keyframes, list):
        for kf in keyframes:
            if isinstance(kf, dict):
                kf_frame = kf.get("frame_index")
                if type(kf_frame) is int and kf_frame >= 0:
                    return kf_frame
    return None


def _derive_task_context(task: Task) -> PluginUiContext:
    if task.file_type == "video":
        media = "video"
    elif task.file_type == "image":
        media = "image"
    else:
        raise HTTPException(
            status_code=422,
            detail="Plugin UI RPC only supports image and video tasks",
        )
    mode = "review" if task.status in {"review", "completed"} else "annotate"
    return f"{mode}:{media}"  # type: ignore[return-value]


@dataclass(frozen=True)
class _RpcInstallationState:
    installation_id: uuid.UUID
    status: str
    revision: int
    execution_mode: str
    ui: PluginUiManifestV1 | None
    enabled_for_project: bool
    parsed: PluginInstallation | None = None


@lru_cache(maxsize=64)
def _parse_rpc_installation(
    plugin_json: str,
) -> tuple[dict[str, Any] | None, PluginInstallation | None]:
    raw = json.loads(plugin_json)
    if not isinstance(raw, dict) or type(raw.get("revision")) is not int:
        return None, None
    try:
        return raw, PluginInstallation.model_validate(raw)
    except (TypeError, ValueError):
        return raw, None


def _build_rpc_installation_state(
    route: Mapping[str, Any],
    *,
    installation_id: uuid.UUID,
    project_data_type: str | None,
    parse_ui: bool,
) -> _RpcInstallationState | None:
    plugin_json = route["plugin_json"]
    if plugin_json is None:
        return None
    plugin, parsed = _parse_rpc_installation(plugin_json)
    if plugin is None:
        return None
    manifest = plugin.get("manifest") or {}
    ui = None
    if parse_ui:
        if parsed is not None:
            ui = parsed.manifest.ui
        elif (raw_ui := manifest.get("ui")) is not None:
            ui = PluginUiManifestV1.model_validate_json(json.dumps(raw_ui))
    extra_params: dict[str, Any] = {"plugin": plugin}
    if route["update_candidate"]:
        extra_params["plugin_update_candidate"] = None
    traffic_state = route["traffic_state"]
    enabled = (
        parsed is not None
        and traffic_state is not None
        and is_registry_available_for_project(
            association_enabled=route["association_enabled"],
            pool_enabled=route["pool_enabled"] is True,
            traffic_state=traffic_state,
            project_data_type=project_data_type,
            health_meta={"capabilities": route["capabilities"]},
            extra_params=extra_params,
            error_message=route["error_message"],
            has_active_removal=any(
                status in ACTIVE_REMOVAL_JOB_STATUSES
                for status in route["removal_statuses"]
            ),
            parsed_installation=parsed,
        )
    )
    return _RpcInstallationState(
        installation_id=installation_id,
        status=plugin["status"],
        revision=plugin["revision"],
        execution_mode=(
            plugin.get("execution_mode")
            or manifest.get("execution_mode")
            or "container"
        ),
        ui=ui,
        enabled_for_project=enabled,
        parsed=parsed,
    )


async def _load_rpc_installation_state(
    db: AsyncSession,
    *,
    project_id: uuid.UUID,
    project_data_type: str | None,
    installation_id: uuid.UUID,
    parse_ui: bool,
) -> _RpcInstallationState | None:
    route = await InferenceTopologyData(db).read_plugin_rpc_project_context(
        project_id, installation_id
    )
    return _build_rpc_installation_state(
        route,
        installation_id=installation_id,
        project_data_type=project_data_type,
        parse_ui=parse_ui,
    )


@dataclass(frozen=True)
class _ImageAnalysisSelection:
    backend: RegistryPublicFacts
    model_variants: dict[str, str]
    approval_revision: int | None


async def _image_analysis_selections(
    db: AsyncSession,
    installation: PluginInstallation,
    model_ids: set[str],
) -> dict[str, _ImageAnalysisSelection]:
    """Resolve only the enabled installation itself, never a sibling in its pool."""
    if not model_ids:
        return {}
    topology = InferenceTopologyData(db)
    registry_id = installation.installation_id
    pool = await topology.pool_for_registry(registry_id)
    if pool is None:
        return {}
    members = await topology.pool_members(pool.id)
    member = next((m for m in members if m.registry_id == registry_id), None)
    if member is None or member.registry.id != registry_id:
        return {}
    backend = member.registry
    code, _ = backend_reason(
        backend,
        pool,
        member,
        enabled=True,
        member_count=sum(m.traffic_state == "active" for m in members),
    )
    if code is not None:
        return {}
    extra = backend.extra_params
    plugin = extra["plugin"]
    if (
        plugin["installation_id"] != str(registry_id)
        or plugin["revision"] != installation.revision
    ):
        return {}
    caps = (backend.health_meta or {}).get("capabilities")
    if not isinstance(caps, Mapping) or not isinstance(
        caps.get("models"), (list, tuple)
    ):
        return {}
    approval = (
        await topology.get_plugin_asset_approval(registry_id)
        if plugin_requires_asset_approval(extra)
        else None
    )
    selections = {}
    for declared in installation.manifest.models:
        if (
            declared.id not in model_ids
            or "full_image" not in declared.supported_inputs
        ):
            continue
        model_id, variants = resolve_plugin_selection(
            backend.health_meta, {"model_id": declared.id}
        )
        if model_id != declared.id or any(
            not isinstance(value, str) or not value for value in variants.values()
        ):
            continue
        model = next(
            m
            for m in caps["models"]
            if isinstance(m, Mapping) and m.get("id") == model_id
        )
        inputs = model.get("supported_inputs")
        if (
            model.get("task") != declared.task
            or not isinstance(inputs, (list, tuple))
            or "full_image" not in inputs
            or plugin_asset_reason(extra, approval, model_id, variants) is not None
        ):
            continue
        if backend.health_meta.get("model_metadata"):
            classes = model.get("classes") or ()
            if not isinstance(classes, (list, tuple)) or any(
                not isinstance(c, Mapping) or not isinstance(c.get("name"), str)
                for c in classes
            ):
                continue
            metadata, _ = native_metadata(backend, model, variants)
            if metadata.verification_status == "mismatch":
                continue
        selections[model_id] = _ImageAnalysisSelection(
            backend, variants, approval["revision"] if approval is not None else None
        )
    return selections


async def _load_authorized_installations_for_project(
    db: AsyncSession,
    project_id: uuid.UUID,
) -> dict[uuid.UUID, PluginInstallationResponse]:
    ml_service = MLBackendService(db)
    enabled_facts = await ml_service.list_enabled_backend_facts_for_project(project_id)
    enabled_ids = {
        fact.registry.id for fact in enabled_facts if fact.pool_id is not None
    }
    if not enabled_ids:
        return {}
    topology = InferenceTopologyData(db)
    installations = await topology.list_plugin_installations()
    result: dict[uuid.UUID, PluginInstallationResponse] = {}
    for resp in installations:
        inst = resp.installation
        if (
            inst.installation_id in enabled_ids
            and inst.status == "active"
            and inst.execution_mode != "direct"
            and inst.manifest.ui is not None
        ):
            result[inst.installation_id] = resp
    return result


def _sandbox_meta_out(panel: PluginUiPanelV1) -> PluginUiSandboxMetaOut | None:
    sb = panel.sandbox
    if sb is None:
        return None
    return PluginUiSandboxMetaOut(
        entry=sb.entry,
        media_type=sb.media_type,
        sha256=sb.sha256,
        size_bytes=sb.size_bytes,
        targets=list(sb.targets),
        bridge_version=sb.bridge_version,
        required_capabilities=list(sb.required_capabilities),
        data_source=sb.data_source,
        summary_fields=(
            PluginUiSandboxSummaryFieldsOut(
                fields=list(sb.summary_fields.fields),
                attributes=list(sb.summary_fields.attributes),
            )
            if sb.summary_fields is not None
            else None
        ),
        allowed_actions=list(sb.allowed_actions),
    )


def _current_host_capabilities() -> PluginUiHostCapabilitiesOut:
    return PluginUiHostCapabilitiesOut(
        sandbox_web_enabled=bool(settings.plugin_sandbox_web_enabled),
        sandbox_desktop_enabled=bool(settings.plugin_sandbox_desktop_enabled),
        bridge_version=PLUGIN_UI_SANDBOX_BRIDGE_VERSION,
        capabilities=list(PLUGIN_UI_SANDBOX_SUPPORTED_CAPABILITIES),
    )


async def list_project_plugin_ui_panels(
    db: AsyncSession,
    project_id: uuid.UUID,
) -> PluginUiPanelsResponse:
    """Return public panel declarations for authorized active inference and workbench installations."""
    installations = await _load_authorized_installations_for_project(db, project_id)
    panels_out: list[PluginUiPanelDiscoveryOut] = []
    for inst_id in sorted(installations, key=str):
        resp = installations[inst_id]
        inst = resp.installation
        manifest = inst.manifest
        ui = manifest.ui
        if ui is None:
            continue
        if has_managed_panels(manifest):
            try:
                await require_managed_panels(db, inst)
            except HTTPException as exc:
                if exc.status_code not in (403, 409):
                    raise
                continue
        method_map = {m.name: m for m in ui.rpc_methods}
        selections = await _image_analysis_selections(
            db,
            inst,
            {
                model.model_id
                for panel in ui.panels
                if panel.image_analysis is not None
                for model in panel.image_analysis.models
            },
        )
        for panel in ui.panels:
            ordered_method_names = [*panel.methods, *panel.proposal_methods]
            analysis = panel.image_analysis
            sandbox = _sandbox_meta_out(panel)
            if analysis is not None:
                models = [m for m in analysis.models if m.model_id in selections]
                if models:
                    if len(models) != len(analysis.models):
                        analysis = analysis.model_copy(update={"models": models})
                    ordered_method_names.append(analysis.method)
                elif not ordered_method_names:
                    continue
                else:
                    analysis = None
                    sandbox.required_capabilities = [
                        cap
                        for cap in sandbox.required_capabilities
                        if cap not in PLUGIN_UI_SANDBOX_IMAGE_ANALYSIS_CAPABILITIES
                    ]
                    sandbox.allowed_actions.remove("analyze_image")
            panel_methods = [
                PluginUiMethodSummaryOut(
                    name=method_map[m_name].name,
                    description=method_map[m_name].description,
                    read_only=method_map[m_name].read_only,
                    output_kind=method_map[m_name].output_kind,
                    view_protocol=method_map[m_name].view_protocol,
                    proposal_protocol=method_map[m_name].proposal_protocol,
                    analysis_protocol=method_map[m_name].analysis_protocol,
                    timeout_ms=method_map[m_name].timeout_ms,
                    input_schema=dict(method_map[m_name].input_schema),
                )
                for m_name in ordered_method_names
                if m_name in method_map
            ]
            panels_out.append(
                PluginUiPanelDiscoveryOut(
                    extension_point="inference",
                    installation_id=inst.installation_id,
                    installation_revision=inst.revision,
                    plugin_id=manifest.plugin_id,
                    plugin_display_name=manifest.display_name or manifest.plugin_id,
                    plugin_version=manifest.version,
                    icon_url=inst.icon_url,
                    panel_id=panel.id,
                    title=panel.title,
                    description=panel.description,
                    slot=panel.slot,
                    renderer=panel.renderer,
                    view_protocol=panel.view_protocol,
                    contexts=list(panel.contexts),
                    methods=list(panel.methods),
                    proposal_methods=list(panel.proposal_methods),
                    initial_method=panel.initial_method,
                    rpc_methods=panel_methods,
                    sandbox=sandbox,
                    image_analysis=analysis,
                )
            )

    for row in await WorkbenchPluginStore(db).list_project_plugins(project_id):
        try:
            wb_manifest = require_trusted_workbench_manifest(row)
        except HTTPException as exc:
            if exc.status_code not in (403, 409):
                raise
            continue
        wb_inst_id = uuid.UUID(str(row["installation_id"]))
        wb_rev = int(row["revision"])
        for panel in wb_manifest.ui.panels:
            panels_out.append(
                PluginUiPanelDiscoveryOut(
                    extension_point="workbench",
                    installation_id=wb_inst_id,
                    installation_revision=wb_rev,
                    plugin_id=wb_manifest.plugin_id,
                    plugin_display_name=wb_manifest.display_name
                    or wb_manifest.plugin_id,
                    plugin_version=wb_manifest.version,
                    icon_url=row.get("icon_url"),
                    panel_id=panel.id,
                    title=panel.title,
                    description=panel.description,
                    slot=panel.slot,
                    renderer=panel.renderer,
                    view_protocol=None,
                    contexts=list(panel.contexts),
                    methods=[],
                    proposal_methods=[],
                    initial_method=None,
                    rpc_methods=[],
                    sandbox=_sandbox_meta_out(panel),
                )
            )

    return PluginUiPanelsResponse(
        panels=panels_out,
        host_capabilities=_current_host_capabilities(),
    )


_SUMMARY_SCOPE = f"""
    {_RPC_ANNOTATION_SCOPE}
    AND (NOT :has_selection OR a.id = ANY(CAST(:selected_annotation_ids AS uuid[])))
"""
_WORKBENCH_SUMMARY_SQL = text(
    f"""
    SELECT {_TASK_ACCESS_COLUMNS}, {_VIDEO_COLUMNS},
      (SELECT count(*) FROM public.annotations a WHERE {_SUMMARY_SCOPE}) AS annotation_count,
      COALESCE(
          (
              SELECT json_agg(annotation ORDER BY annotation.created_at, annotation.id)
              FROM (
                  SELECT a.id, a.class_name, a.annotation_type, a.geometry, a.track_id,
                         a.is_locked, a.attributes, a.created_at
                  FROM public.annotations a
                  WHERE {_SUMMARY_SCOPE}
                  ORDER BY a.created_at, a.id
                  LIMIT 200
              ) AS annotation
          ), '[]'::json
      ) AS annotations_json
    FROM yoao_identity_v1.read_actor_facts(CAST(:actor_id AS uuid)) af
    {_TASK_ACCESS_JOINS}
    {_RPC_VIDEO_SCOPE_FROM}
    """
).execution_options(autoflush=False)


async def read_project_plugin_task_summary(
    db: AsyncSession,
    *,
    project_id: uuid.UUID,
    installation_id: uuid.UUID,
    payload: PluginUiTaskSummaryRequest,
    request: Request,
    actor_id: uuid.UUID,
) -> PluginUiTaskSummaryResponse:
    """Return an authorized field-intersected read-only task summary for pure-frontend workbench panels."""
    assert_request_scopes(request, "tasks:read", "annotations:read")

    store = WorkbenchPluginStore(db)
    enabled_list = await store.list_project_plugins(project_id)
    wb_record = next(
        (
            item
            for item in enabled_list
            if item.get("installation_id") == str(installation_id)
        ),
        None,
    )
    if wb_record is None:
        raise HTTPException(
            status_code=403,
            detail={
                "error_code": "plugin_not_enabled_for_project",
                "message": "该纯前端插件未处于启用状态或未授权给当前项目。",
            },
        )
    if int(wb_record["revision"]) != payload.installation_revision:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "installation_revision_mismatch",
                "message": "插件安装修订已更新，请刷新面板。",
            },
        )
    wb_manifest = require_trusted_workbench_manifest(wb_record)
    panel = next((p for p in wb_manifest.ui.panels if p.id == payload.panel_id), None)
    if panel is None or panel.sandbox is None or panel.sandbox.summary_fields is None:
        raise HTTPException(
            status_code=403,
            detail="Declared pure-frontend task_summary panel not found",
        )

    if db.autoflush:
        await db.flush()
    row = (
        (
            await db.execute(
                _WORKBENCH_SUMMARY_SQL,
                {
                    "actor_id": actor_id,
                    "project_id": project_id,
                    "task_id": payload.task_id,
                    "video_segment_id": payload.video_segment_id,
                    "include_video_summary": payload.frame_index is not None
                    and not settings.assets_media_url,
                    "has_selection": bool(payload.selected_annotation_ids),
                    "selected_annotation_ids": list(payload.selected_annotation_ids),
                },
            )
        )
        .mappings()
        .first()
    )
    if row is None:
        raise HTTPException(status_code=401, detail="Not authenticated")
    _, access, task_ns = await _authorized_task(
        db, row, actor_id=actor_id, project_id=project_id
    )
    actor_ns = SimpleNamespace(id=actor_id, role=access.platform_role)

    context = _derive_task_context(task_ns)
    if context not in panel.contexts:
        raise HTTPException(
            status_code=403,
            detail=f"Panel {panel.id!r} is not enabled for context {context!r}",
        )

    await _validate_snapshot_video(
        db,
        task_ns,
        payload,
        (row["segment_start_frame"], row["segment_end_frame"])
        if row["segment_start_frame"] is not None
        else None,
        row["video_summary"],
    )
    approved_fields = set(panel.sandbox.summary_fields.fields)
    approved_attrs = list(panel.sandbox.summary_fields.attributes)
    allowed_actions = set(panel.sandbox.allowed_actions)
    raw_annotations = list(row["annotations_json"] or [])
    total_count = int(row["annotation_count"] or 0)
    truncated = total_count > len(raw_annotations)

    items: list[PluginUiSummaryItemOut] = []
    action_targets: list[PluginUiActionTargetOut] = []
    byte_budget = PLUGIN_UI_MAX_PAYLOAD_BYTES - 8192
    used_bytes = 0

    generation = uuid.uuid4().hex
    for idx, ann in enumerate(raw_annotations):
        ref = f"act_{generation}_{idx}"
        frame_idx = _annotation_frame_index_from_geom(ann.get("geometry"))
        raw_attrs = (
            ann.get("attributes") if isinstance(ann.get("attributes"), Mapping) else {}
        )
        filtered_attrs = {
            attr_name: raw_attrs[attr_name]
            for attr_name in approved_attrs
            if attr_name in raw_attrs
        }
        item = PluginUiSummaryItemOut(
            action_ref=ref,
            label=str(ann["class_name"])
            if "label" in approved_fields and ann.get("class_name") is not None
            else None,
            type=str(ann["annotation_type"])
            if "type" in approved_fields and ann.get("annotation_type") is not None
            else None,
            frame_index=frame_idx if "frame_index" in approved_fields else None,
            track_id=str(ann["track_id"])
            if "track_id" in approved_fields and ann.get("track_id") is not None
            else None,
            is_locked=bool(ann["is_locked"])
            if "is_locked" in approved_fields and ann.get("is_locked") is not None
            else None,
            attributes=filtered_attrs,
        )
        target = None
        if "focus_annotation" in allowed_actions:
            target = PluginUiActionTargetOut(
                ref=ref,
                kind="focus_annotation",
                annotation_id=str(ann["id"]),
                frame_index=frame_idx,
                label_hint=item.label,
            )
        elif (
            "seek_frame" in allowed_actions
            and task_ns.file_type == "video"
            and frame_idx is not None
        ):
            target = PluginUiActionTargetOut(
                ref=ref,
                kind="seek_frame",
                frame_index=frame_idx,
                label_hint=f"第 {frame_idx} 帧",
            )
        encoded_len = len(item.model_dump_json(exclude_none=True).encode()) + 1
        if target is not None:
            encoded_len += len(target.model_dump_json(exclude_none=True).encode()) + 1
        if used_bytes + encoded_len > byte_budget:
            truncated = True
            break
        used_bytes += encoded_len
        items.append(item)
        if target is not None:
            action_targets.append(target)

    mode = "review" if context.startswith("review:") else "annotate"
    summary_payload = PluginUiTaskSummaryPayloadOut(
        context=context,
        mode=mode,
        task_file_type="video" if task_ns.file_type == "video" else "image",
        frame_index=payload.frame_index,
        items=items,
        truncated=truncated,
        total_count=total_count,
        returned_count=len(items),
        approved_fields=sorted(approved_fields),
        approved_attributes=approved_attrs,
    )

    from app.services.audit import AuditService

    await AuditService.log(
        db,
        actor=actor_ns,
        action=AuditAction.PLUGIN_UI_SUMMARY_READ,
        target_type="workbench_plugin_installation",
        target_id=str(installation_id),
        detail={
            "project_id": str(project_id),
            "task_id": str(payload.task_id),
            "installation_revision": payload.installation_revision,
            "panel_id": payload.panel_id,
            "returned_count": len(items),
            "total_count": total_count,
            "truncated": truncated,
        },
        request=request,
    )
    return PluginUiTaskSummaryResponse(
        installation_id=installation_id,
        installation_revision=payload.installation_revision,
        panel_id=payload.panel_id,
        context=context,
        summary=summary_payload,
        action_targets=action_targets,
    )


async def _validate_snapshot_video(
    db: AsyncSession,
    task: SimpleNamespace,
    payload: PluginUiRpcInvokeRequest | PluginUiTaskSummaryRequest,
    segment_bounds: tuple[int, int] | None,
    video_summary: dict[str, Any] | None,
) -> None:
    if task.file_type == "video":
        if payload.video_segment_id is not None:
            _assert_video_segment(segment_bounds, payload.frame_index)
        await _validate_video_frame_index(
            db, task.dataset_item_id, payload.frame_index, video_summary=video_summary
        )
    elif payload.video_segment_id is not None or payload.frame_index is not None:
        raise HTTPException(
            status_code=422,
            detail="video_segment_id and frame_index are only valid for video tasks",
        )


async def _validate_video_scope(
    db: AsyncSession,
    task: Task,
    *,
    video_segment_id: uuid.UUID | None,
    frame_index: int | None,
) -> None:
    if task.file_type != "video":
        if video_segment_id is not None or frame_index is not None:
            raise HTTPException(
                status_code=422,
                detail="video_segment_id and frame_index are only valid for video tasks",
            )
        return

    if video_segment_id is not None:
        if task.dataset_item_id is None:
            raise HTTPException(status_code=404, detail="Video segment not found")
        seg = (
            await db.execute(
                select(VideoSegment.start_frame, VideoSegment.end_frame).where(
                    VideoSegment.id == video_segment_id,
                    VideoSegment.dataset_item_id == task.dataset_item_id,
                )
            )
        ).one_or_none()
        _assert_video_segment(
            (seg.start_frame, seg.end_frame) if seg is not None else None,
            frame_index,
        )

    await _validate_video_frame_index(db, task.dataset_item_id, frame_index)


def _assert_video_segment(
    bounds: tuple[int, int] | None, frame_index: int | None
) -> None:
    if bounds is None:
        raise HTTPException(status_code=404, detail="Video segment not found")
    if frame_index is not None and not bounds[0] <= frame_index <= bounds[1]:
        raise HTTPException(
            status_code=422,
            detail="frame_index is outside the requested video segment",
        )


async def _validate_video_frame_index(
    db: AsyncSession,
    dataset_item_id: uuid.UUID | None,
    frame_index: int | None,
    *,
    video_summary: dict[str, Any] | None = None,
) -> None:
    if frame_index is not None:
        summary = (
            await AssetsTaskMediaSummaryReader(db).current_video_summary(
                dataset_item_id, native_response=video_summary
            )
            if dataset_item_id is not None
            else None
        )
        frame_count = summary[2].get("frame_count") if summary is not None else None
        if type(frame_count) is not int or frame_count <= 0:
            raise HTTPException(
                status_code=503,
                detail={"reason": "video_metadata_not_ready"},
                headers={"Retry-After": "3"},
            )
        if frame_index >= frame_count:
            raise HTTPException(
                status_code=422,
                detail="frame_index exceeds video frame count",
            )


def _build_authorized_task_envelope(
    snapshot: _RpcRequestSnapshot,
    *,
    panel_id: str,
    method: str,
    context: PluginUiContext,
    video_segment_id: uuid.UUID | None,
    frame_index: int | None,
    rpc_input: dict[str, Any],
) -> dict[str, Any]:
    task = snapshot.task
    units = {row["tool_unit_id"] for row in snapshot.annotations}
    unit = units.pop() if len(units) == 1 else None
    mode = context.split(":", 1)[0]
    return {
        "protocol": PLUGIN_UI_VIEW_PROTOCOL,
        "trial": False,
        "panel_id": panel_id,
        "method": method,
        "context": context,
        "mode": mode,
        "task": {
            "id": str(task.id),
            "file_type": task.file_type,
            "status": task.status,
            "frame_index": frame_index,
            "video_segment_id": str(video_segment_id) if video_segment_id else None,
            "label_schema": plugin_label_schema(snapshot.project, unit=unit),
        },
        "selection": {
            "annotations": [
                {
                    "id": row["id"],
                    "label": row["class_name"],
                    "type": row["annotation_type"],
                    "frame_index": _annotation_frame_index_from_geom(row["geometry"]),
                    "track_id": row["track_id"],
                    "is_locked": row["is_locked"],
                    "attributes": row["attributes"] or {},
                }
                for row in snapshot.annotations
            ],
            "selected_ids": [row["id"] for row in snapshot.annotations],
            "total_task_annotations": snapshot.annotation_count,
        },
        "input": rpc_input,
    }


def _map_inference_rpc_error(exc: BackendControlOperationError) -> HTTPException:
    code = exc.failure.code
    status_code = exc.failure.status_code or 502
    if code == "installation_revision_mismatch" or status_code == 409:
        return HTTPException(
            status_code=409,
            detail={
                "error_code": code,
                "message": "插件安装修订已变化或实例不可用，请刷新面板后重试。",
            },
        )
    if status_code == 413 or code == "plugin_rpc_payload_too_large":
        return HTTPException(
            status_code=413,
            detail={
                "error_code": "plugin_rpc_payload_too_large",
                "message": "插件 RPC 请求体超出 256 KiB 限制。",
            },
        )
    if status_code == 504 or code == "plugin_rpc_timeout":
        return HTTPException(
            status_code=504,
            detail={
                "error_code": "plugin_rpc_timeout",
                "message": "插件面板响应超时。",
            },
        )
    if status_code == 403:
        return HTTPException(
            status_code=403,
            detail={
                "error_code": code,
                "message": "插件面板方法未获授权。",
            },
        )
    return HTTPException(
        status_code=502,
        detail={
            "error_code": "plugin_rpc_invalid_upstream",
            "message": "插件返回了无效响应或上游不可达。",
        },
    )


async def invoke_project_plugin_ui_rpc(
    db: AsyncSession,
    *,
    project_id: uuid.UUID,
    installation_id: uuid.UUID,
    method: str,
    payload: PluginUiRpcInvokeRequest,
    request: Request,
    actor_id: uuid.UUID,
    raw_body_len: int,
) -> PluginUiRpcInvokeResponse:
    """Authorize, dispatch via Inference, re-verify, audit, and return a read-only UI view."""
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

    assert_request_scopes(request, "tasks:read", "annotations:read")

    capture_request_id = uuid.uuid4()
    pre = await _read_live_rpc_access_and_context(
        db,
        actor_id=actor_id,
        project_id=project_id,
        installation_id=installation_id,
        payload=payload,
        request_id=capture_request_id,
    )
    actor_role = pre.access.platform_role
    task = pre.task
    inst = pre.installation
    context = _derive_task_context(task)

    if inst is None:
        raise HTTPException(status_code=404, detail="Plugin installation not found")
    if inst.execution_mode == "direct":
        raise HTTPException(
            status_code=403,
            detail="Direct inference services cannot expose UI panels or RPC methods",
        )
    if inst.status != "active":
        raise HTTPException(
            status_code=409,
            detail="Plugin installation is not active",
        )
    if inst.revision != payload.installation_revision:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "installation_revision_mismatch",
                "current_revision": inst.revision,
                "message": "插件安装修订已过期，请刷新后重试。",
            },
        )
    if inst.ui is None:
        raise HTTPException(
            status_code=403,
            detail="Plugin installation does not declare authorized UI panels",
        )

    if not inst.enabled_for_project:
        raise HTTPException(
            status_code=403,
            detail="Plugin installation is not enabled or available for this project",
        )

    panel: PluginUiPanelV1 | None = next(
        (item for item in inst.ui.panels if item.id == payload.panel_id),
        None,
    )
    if panel is None:
        raise HTTPException(
            status_code=403,
            detail="Requested panel is not declared by this installation",
        )
    if context not in panel.contexts:
        raise HTTPException(
            status_code=403,
            detail=f"Panel {panel.id!r} is not permitted in context {context!r}",
        )
    if panel.sandbox is not None:
        if inst.parsed is None:
            raise HTTPException(403, detail="Invalid managed installation")
        await require_managed_panels(db, inst.parsed)
    method_spec: PluginUiRpcMethodV1 | None = next(
        (item for item in inst.ui.rpc_methods if item.name == clean_method),
        None,
    )
    if (
        method_spec is None
        or clean_method not in panel.methods
        or method_spec.read_only is not True
        or method_spec.output_kind != "ui_view"
    ):
        raise HTTPException(
            status_code=403,
            detail=f"Method {clean_method!r} is not authorized on panel {panel.id!r}",
        )

    rpc_input = payload.input
    if not rpc_input and clean_method == panel.initial_method:
        rpc_input = _initial_rpc_input(method_spec)
    try:
        validate_rpc_input_against_schema(
            rpc_input, method_spec.input_schema, label="input"
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    await _validate_snapshot_video(
        db, task, payload, pre.segment_bounds, pre.video_summary
    )
    envelope = _build_authorized_task_envelope(
        pre,
        panel_id=panel.id,
        method=clean_method,
        context=context,
        video_segment_id=payload.video_segment_id,
        frame_index=payload.frame_index,
        rpc_input=rpc_input,
    )
    encoded_envelope = json.dumps(
        envelope, ensure_ascii=False, allow_nan=False, separators=(",", ":")
    ).encode("utf-8")
    if len(encoded_envelope) > PLUGIN_UI_MAX_PAYLOAD_BYTES:
        raise HTTPException(
            status_code=413,
            detail={
                "error_code": "plugin_rpc_payload_too_large",
                "message": "构造的插件 RPC 上下文超出 256 KiB 限制。",
            },
        )

    api_auth_ms = (time.perf_counter() - t_total_start) * 1000.0

    def record_audit(outcome: str, status_code: int, duration_ms: float) -> None:
        request_id = request_id_var.get()
        rpc_audits.enqueue(
            {
                "actor_id": actor_id,
                "actor_role": actor_role,
                "project_id": project_id,
                "task_id": task.id,
                "installation_id": installation_id,
                "installation_revision": inst.revision,
                "panel_id": panel.id,
                "method": clean_method,
                "duration_ms": duration_ms,
                "outcome": outcome,
                "status_code": status_code,
                "origin": audit_origin_from_request(request),
                "request_id": request_id
                if request_id and len(request_id) <= 36
                else None,
            }
        )
        request.state.audit_recorded = True

    t_inf_start = time.perf_counter()
    try:
        rpc_result = await backend_control_service(db).plugin_ui_rpc(
            installation_id,
            panel_id=panel.id,
            method=clean_method,
            expected_revision=inst.revision,
            timeout_ms=method_spec.timeout_ms,
            payload=envelope,
            pre_captured_subject=(
                (capture_request_id, pre.endpoint_subject)
                if pre.endpoint_subject is not None
                else None
            ),
        )
    except BackendControlOperationError as exc:
        error = _map_inference_rpc_error(exc)
        record_audit(
            exc.failure.code,
            error.status_code,
            (time.perf_counter() - t_total_start) * 1000,
        )
        raise error from None
    except BackendControlUnavailable:
        record_audit(
            "inference_unavailable", 502, (time.perf_counter() - t_total_start) * 1000
        )
        raise HTTPException(
            status_code=502,
            detail={
                "error_code": "inference_unavailable",
                "message": "推理执行服务暂不可用。",
            },
        ) from None
    inference_ms = (time.perf_counter() - t_inf_start) * 1000.0

    if not isinstance(rpc_result, dict) or not isinstance(rpc_result.get("view"), dict):
        raise HTTPException(
            status_code=502,
            detail={
                "error_code": "plugin_rpc_invalid_upstream",
                "message": "插件返回了无效视图响应。",
            },
        )

    post = await _read_live_rpc_access_and_context(
        db,
        actor_id=actor_id,
        project_id=project_id,
        installation_id=installation_id,
        payload=payload,
    )
    if _derive_task_context(post.task) != context:
        raise HTTPException(
            status_code=403,
            detail="Task context changed in flight",
        )
    post_inst = post.installation
    if (
        post_inst is None
        or post_inst.status != "active"
        or post_inst.revision != payload.installation_revision
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "installation_changed_in_flight",
                "message": "插件在请求期间已停用或变更版本，结果已丢弃。",
            },
        )
    if not post_inst.enabled_for_project:
        raise HTTPException(
            status_code=403,
            detail="Plugin installation authorization revoked in flight",
        )

    if panel.sandbox is not None:
        if (
            post_inst.parsed is None
            or post_inst.parsed.manifest != inst.parsed.manifest
        ):
            raise HTTPException(409, detail="Managed installation changed in flight")
        await require_managed_panels(db, post_inst.parsed)
    method_schemas = {m.name: m.input_schema for m in inst.ui.rpc_methods}
    try:
        validated_view = validate_ui_view_against_panel(
            rpc_result["view"],
            allowed_methods=panel.methods,
            method_schemas=method_schemas,
        )
    except ValueError:
        raise HTTPException(
            status_code=502,
            detail={
                "error_code": "plugin_rpc_invalid_upstream",
                "message": "插件返回了不符合契约的视图结构。",
            },
        ) from None

    total_ms = (time.perf_counter() - t_total_start) * 1000.0
    plugin_ms_raw = rpc_result.get("plugin_duration_ms")
    plugin_ms = float(plugin_ms_raw) if type(plugin_ms_raw) in (int, float) else None
    if plugin_ms is not None and not math.isfinite(plugin_ms):
        raise ValueError("Plugin duration must be finite")
    record_audit("ok", 200, total_ms)
    return PluginUiRpcInvokeResponse(
        installation_id=installation_id,
        installation_revision=inst.revision,
        panel_id=panel.id,
        method=clean_method,
        context=context,
        view=validated_view,
        timing_ms=PluginUiRpcTimingOut(
            total_ms=round(total_ms, 3),
            api_auth_ms=round(api_auth_ms, 3),
            inference_ms=round(inference_ms, 3),
            plugin_ms=round(plugin_ms, 3) if plugin_ms is not None else None,
        ),
    )


_AUDIT_BATCH_MAX = 128
_AUDIT_FLUSH_DELAY_S = 0.05
_RPC_AUDIT_INSERT = AuditLog.__table__.insert().inline()


class _RpcAuditBuffer:
    """A slow audit commit must not borrow a new connection every flush interval."""

    def __init__(self) -> None:
        self._batch: list[dict[str, Any]] = []
        self._pending: deque[list[dict[str, Any]]] = deque()
        self._timer: asyncio.TimerHandle | None = None
        self._writer: asyncio.Task[None] | None = None

    def enqueue(self, row: dict[str, Any]) -> None:
        self._batch.append(row)
        if len(self._batch) >= _AUDIT_BATCH_MAX:
            self._submit()
        elif self._timer is None:
            self._timer = asyncio.get_running_loop().call_later(
                _AUDIT_FLUSH_DELAY_S, self._submit
            )

    def _submit(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None
        if not self._batch:
            return
        self._pending.append(self._batch)
        self._batch = []
        if self._writer is None:
            self._writer = asyncio.create_task(self._write_pending())

    async def _write_pending(self) -> None:
        try:
            while self._pending:
                await _flush_rpc_audit_batch(self._pending.popleft())
        finally:
            self._writer = None

    async def drain(self) -> None:
        self._submit()
        if self._writer is not None:
            await self._writer


rpc_audits = _RpcAuditBuffer()


async def _flush_rpc_audit_batch(batch: list[dict[str, Any]]) -> None:
    from app.db.base import async_session

    try:
        rows = [
            {
                "actor_id": item["actor_id"],
                "actor_email": None,
                "actor_role": item["actor_role"],
                "action": AuditAction.PLUGIN_UI_RPC_INVOKE.value,
                "target_type": "plugin_installation",
                "target_id": str(item["installation_id"]),
                "method": getattr(item.get("origin"), "method", "POST"),
                "path": getattr(item.get("origin"), "path", None),
                "status_code": item["status_code"],
                "ip": getattr(item.get("origin"), "ip", None),
                "detail_json": {
                    "project_id": str(item["project_id"]),
                    "task_id": str(item["task_id"]),
                    "installation_id": str(item["installation_id"]),
                    "installation_revision": item["installation_revision"],
                    "panel_id": item["panel_id"],
                    "method": item["method"],
                    "duration_ms": round(float(item["duration_ms"]), 3),
                    "outcome": item["outcome"],
                },
                "request_id": item.get("request_id"),
            }
            for item in batch
        ]
        async with async_session() as audit_db:
            await audit_db.execute(_RPC_AUDIT_INSERT, rows)
            await audit_db.commit()
    except Exception:
        logging.getLogger(__name__).warning(
            "Failed to persist %d plugin RPC audits", len(batch)
        )


def _initial_rpc_input(method: PluginUiRpcMethodV1) -> dict[str, Any]:
    return {
        name: field["default"]
        for name, field in (method.input_schema.get("properties") or {}).items()
        if "default" in field
    }


async def run_candidate_ui_synthetic_trial(
    db: AsyncSession,
    installation_id: uuid.UUID,
    *,
    expected_revision: int | None = None,
    installation: PluginInstallationResponse | None = None,
) -> dict[str, Any]:
    """Verify every declared initial read-only UI method using an isolated synthetic envelope."""
    inst_resp = installation
    if inst_resp is None:
        topology = InferenceTopologyData(db)
        inst_resp = await topology.get_plugin_installation(installation_id)
    if inst_resp is None:
        return {
            "passed": False,
            "skipped": False,
            "reason": "installation_not_found",
            "panels": [],
        }
    inst = inst_resp.installation
    if inst.execution_mode == "direct":
        return {"passed": True, "skipped": True, "reason": "direct_no_ui", "panels": []}
    if inst.manifest.ui is None:
        return {
            "passed": True,
            "skipped": True,
            "reason": "no_ui_declared",
            "panels": [],
        }
    if expected_revision is not None and inst.revision != expected_revision:
        return {
            "passed": False,
            "skipped": False,
            "reason": f"revision_mismatch (expected={expected_revision}, actual={inst.revision})",
            "panels": [],
        }

    method_map = {m.name: m for m in inst.manifest.ui.rpc_methods}
    method_schemas = {m.name: m.input_schema for m in inst.manifest.ui.rpc_methods}
    panel_results: list[dict[str, Any]] = []
    for panel in inst.manifest.ui.panels:
        if panel.initial_method is None and panel.image_analysis is not None:
            panel_results.append(
                {
                    "panel_id": panel.id,
                    "initial_method": None,
                    "ok": True,
                    "skipped": "image_analysis_user_initiated_only",
                }
            )
            continue
        method_spec = method_map.get(panel.initial_method)
        if (
            method_spec is None
            or method_spec.read_only is not True
            or method_spec.output_kind != "ui_view"
        ):
            return {
                "passed": False,
                "skipped": False,
                "reason": f"panel {panel.id!r} initial_method {panel.initial_method!r} is not read_only ui_view",
                "panels": panel_results,
            }
        envelope = build_synthetic_ui_trial_envelope(panel, method_spec)
        try:
            validate_rpc_input_against_schema(
                envelope["input"], method_spec.input_schema, label="input"
            )
        except ValueError as exc:
            return {
                "passed": False,
                "skipped": False,
                "reason": f"panel {panel.id!r} initial_method {method_spec.name!r} input invalid: {exc}",
                "panels": panel_results,
            }
        try:
            rpc_result = await backend_control_service(db).plugin_ui_rpc(
                installation_id,
                panel_id=panel.id,
                method=method_spec.name,
                expected_revision=inst.revision,
                timeout_ms=method_spec.timeout_ms,
                payload=envelope,
            )
        except BackendControlOperationError as exc:
            return {
                "passed": False,
                "skipped": False,
                "reason": f"panel {panel.id!r} initial_method {method_spec.name!r} failed: {exc.failure.code}",
                "panels": panel_results,
            }
        except BackendControlUnavailable:
            return {
                "passed": False,
                "skipped": False,
                "reason": f"panel {panel.id!r} initial_method {method_spec.name!r} failed: inference_unavailable",
                "panels": panel_results,
            }
        if not isinstance(rpc_result, dict) or not isinstance(
            rpc_result.get("view"), dict
        ):
            return {
                "passed": False,
                "skipped": False,
                "reason": f"panel {panel.id!r} initial_method {method_spec.name!r} returned non-view payload",
                "panels": panel_results,
            }
        try:
            validate_ui_view_against_panel(
                rpc_result["view"],
                allowed_methods=panel.methods,
                method_schemas=method_schemas,
            )
        except ValueError as exc:
            return {
                "passed": False,
                "skipped": False,
                "reason": f"panel {panel.id!r} initial_method {method_spec.name!r} view invalid: {exc}",
                "panels": panel_results,
            }
        panel_results.append(
            {
                "panel_id": panel.id,
                "initial_method": method_spec.name,
                "ok": True,
                "plugin_duration_ms": rpc_result.get("plugin_duration_ms"),
            }
        )
    return {
        "passed": True,
        "skipped": False,
        "reason": None,
        "installation_id": str(inst.installation_id),
        "installation_revision": inst.revision,
        "panels": panel_results,
    }
