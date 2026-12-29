"""Task-authorized read-only plugin UI discovery and RPC gateway service."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from functools import lru_cache
import json
import time
from types import SimpleNamespace
import uuid
from typing import Any

from fastapi import HTTPException, Request
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession
from yoao.contracts.inference.backend_control_client import BackendControlUnavailable
from yoao.contracts.inference.backend_endpoint import (
    BackendEndpointSubject,
    make_backend_endpoint_subject,
)
from yoao.contracts.inference.plugin import PluginInstallationResponse
from yoao.contracts.plugin.ui import (
    PLUGIN_UI_MAX_PAYLOAD_BYTES,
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

from app.db.models.annotation import Annotation
from app.db.models.dataset import DatasetItem, VideoSegment
from app.db.models.project import Project
from app.db.models.task import Task
from app.deps import assert_request_scopes
from app.schemas.plugin_ui import (
    PluginUiMethodSummaryOut,
    PluginUiPanelDiscoveryOut,
    PluginUiPanelsResponse,
    PluginUiRpcInvokeRequest,
    PluginUiRpcInvokeResponse,
    PluginUiRpcTimingOut,
)
from app.services.audit import AuditAction, AuditService, audit_origin_from_request
from app.services.inference_backend_control import (
    BackendControlOperationError,
    backend_control_service,
)
from app.services.inference_topology_data import InferenceTopologyData
from app.services.ml_backend import MLBackendService
from app.services.project_access import resolve_project_access_by_id
from app.services.task_access import assert_task_visible

_COMBINED_RPC_PRE_SQL = text(
    """
    SELECT
      p.id AS project_id,
      p.owner_id AS project_owner_id,
      p.label_config AS project_label_config,
      p.data_type AS project_data_type,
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
      yoao_inference_topology_v1.pool_for_registry(CAST(:installation_id AS uuid)) AS pool_json,
      yoao_inference_topology_v1.project_backend_catalog(CAST(:project_id AS uuid)) AS catalog_json,
      yoao_inference_topology_v1.list_plugin_removal_jobs(CAST(:installation_id AS uuid)) AS removals_json,
      yoao_inference_backend_endpoint_v1.capture_backend_endpoint_subject(
        CAST(:installation_id AS uuid),
        CAST(:request_id AS uuid),
        'backend_read',
        NULL
      ) AS endpoint_subject_json,
      COALESCE(
        (
          SELECT json_agg(
            json_build_object(
              'id', a.id::text,
              'class_name', a.class_name,
              'annotation_type', a.annotation_type,
              'geometry', a.geometry,
              'track_id', a.track_id,
              'is_locked', a.is_locked,
              'attributes', a.attributes
            )
            ORDER BY a.created_at ASC
          )
          FROM public.annotations a
          WHERE a.task_id = t.id
            AND a.is_active IS TRUE
            AND a.was_cancelled IS FALSE
            AND (CAST(:video_segment_id AS uuid) IS NULL OR a.video_segment_id = CAST(:video_segment_id AS uuid))
        ),
        '[]'::json
      ) AS annotations_json
    FROM (SELECT 1) AS _anchor
    LEFT JOIN public.projects p ON p.id = CAST(:project_id AS uuid)
    LEFT JOIN public.project_members pm
      ON pm.project_id = p.id AND pm.user_id = CAST(:actor_id AS uuid)
    LEFT JOIN public.tasks t
      ON t.id = CAST(:task_id AS uuid) AND t.project_id = p.id
    """
)

_COMBINED_RPC_AUTH_AND_CONTEXT_SQL = text(
    """
    SELECT
      af.actor_id AS actor_id,
      af.platform_role AS platform_role,
      af.is_active AS actor_is_active,
      p.id AS project_id,
      p.owner_id AS project_owner_id,
      p.label_config AS project_label_config,
      p.data_type AS project_data_type,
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
      yoao_inference_topology_v1.registry_facts(CAST(:installation_id AS uuid)) AS registry_json,
      yoao_inference_topology_v1.pool_for_registry(CAST(:installation_id AS uuid)) AS pool_json,
      yoao_inference_topology_v1.project_assoc_for_registry(CAST(:project_id AS uuid), CAST(:installation_id AS uuid)) AS assoc_json,
      yoao_inference_topology_v1.list_plugin_removal_jobs(CAST(:installation_id AS uuid)) AS removals_json
    FROM (SELECT 1) AS _anchor
    LEFT JOIN yoao_identity_v1.read_actor_facts(CAST(:actor_id AS uuid)) af ON TRUE
    LEFT JOIN public.projects p ON p.id = CAST(:project_id AS uuid)
    LEFT JOIN public.project_members pm
      ON pm.project_id = p.id AND pm.user_id = CAST(:actor_id AS uuid)
    LEFT JOIN public.tasks t
      ON t.id = CAST(:task_id AS uuid) AND t.project_id = p.id
    """
)


def _decode_json_field(raw: Any) -> Any:
    if isinstance(raw, (bytes, bytearray, memoryview)):
        raw = bytes(raw).decode("utf-8")
    if isinstance(raw, str):
        return json.loads(raw)
    return raw


def _build_rpc_inst_state_from_point_lookups(
    *,
    installation_id: uuid.UUID,
    project_data_type: str | None,
    registry_raw: Any,
    pool_raw: Any,
    assoc_raw: Any,
    removals_raw: Any,
) -> _RpcInstallationState | None:
    from app.services.inference_project_availability import (
        ACTIVE_REMOVAL_JOB_STATUSES,
        is_personal_edition,
        is_registry_available_for_project,
    )

    registry = _decode_json_field(registry_raw)
    if not isinstance(registry, dict):
        return None
    extra = registry.get("extra_params")
    plugin_dict = extra.get("plugin") if isinstance(extra, dict) else None
    if not isinstance(plugin_dict, dict):
        return None
    status = str(plugin_dict.get("status") or "")
    revision = plugin_dict.get("revision")
    if type(revision) is not int:
        return None
    manifest_dict = plugin_dict.get("manifest")
    execution_mode = str(
        plugin_dict.get("execution_mode")
        or (
            manifest_dict.get("execution_mode")
            if isinstance(manifest_dict, dict)
            else None
        )
        or "container"
    )
    inst_str = str(installation_id)
    removals_list = [
        dict(item)
        for item in (_decode_json_field(removals_raw) or [])
        if isinstance(item, dict)
    ]
    has_active_removal = any(
        job.get("status") in ACTIVE_REMOVAL_JOB_STATUSES
        and str(job.get("installation_id") or "") == inst_str
        for job in removals_list
    )
    pool_obj = _decode_json_field(pool_raw)
    pool_enabled = (
        bool(pool_obj.get("enabled", True)) if isinstance(pool_obj, dict) else True
    )
    assoc_obj = _decode_json_field(assoc_raw)
    assoc_enabled = (
        bool(assoc_obj.get("enabled")) if isinstance(assoc_obj, dict) else None
    )
    edition = "personal" if is_personal_edition() else "team"
    if edition == "team" and not assoc_enabled:
        enabled = False
    else:
        enabled = is_registry_available_for_project(
            edition=edition,
            association_enabled=assoc_enabled,
            pool_enabled=pool_enabled,
            traffic_state="active",
            project_data_type=project_data_type,
            health_meta=registry.get("health_meta"),
            extra_params=extra,
            error_message=registry.get("error_message"),
            has_active_removal=has_active_removal,
        )
    return _RpcInstallationState(
        installation_id=installation_id,
        status=status,
        revision=revision,
        execution_mode=execution_mode,
        ui=None,
        enabled_for_project=enabled,
    )


def _build_rpc_inst_state_from_catalog(
    *,
    installation_id: uuid.UUID,
    project_data_type: str | None,
    pool_raw: Any,
    catalog_raw: Any,
    removals_raw: Any,
    parse_ui: bool,
) -> _RpcInstallationState | None:
    pool_obj = _decode_json_field(pool_raw)
    pools_list = [dict(pool_obj)] if isinstance(pool_obj, dict) else []
    catalog_list = [
        dict(item)
        for item in (_decode_json_field(catalog_raw) or [])
        if isinstance(item, dict)
    ]
    removals_list = [
        dict(item)
        for item in (_decode_json_field(removals_raw) or [])
        if isinstance(item, dict)
    ]
    inst_str = str(installation_id)
    plugin_dict: dict[str, Any] | None = None
    for entry in catalog_list:
        registry = entry.get("registry")
        if isinstance(registry, dict) and str(registry.get("id") or "") == inst_str:
            extra = registry.get("extra_params")
            if isinstance(extra, dict) and isinstance(extra.get("plugin"), dict):
                plugin_dict = extra["plugin"]
            break
    if plugin_dict is None:
        return None
    status = str(plugin_dict.get("status") or "")
    revision = plugin_dict.get("revision")
    if type(revision) is not int:
        return None
    manifest_dict = plugin_dict.get("manifest")
    execution_mode = str(
        plugin_dict.get("execution_mode")
        or (
            manifest_dict.get("execution_mode")
            if isinstance(manifest_dict, dict)
            else None
        )
        or "container"
    )
    ui_obj: PluginUiManifestV1 | None = None
    if parse_ui:
        raw_ui = manifest_dict.get("ui") if isinstance(manifest_dict, dict) else None
        if isinstance(raw_ui, dict):
            ui_json = json.dumps(
                raw_ui, ensure_ascii=False, sort_keys=True, separators=(",", ":")
            )
            ui_obj = _parse_plugin_ui_manifest_cached(ui_json)
    enabled = _evaluate_project_availability_from_raw(
        installation_id=installation_id,
        project_data_type=project_data_type,
        pools_raw=pools_list,
        catalog_raw=catalog_list,
        removals_raw=removals_list,
    )
    return _RpcInstallationState(
        installation_id=installation_id,
        status=status,
        revision=revision,
        execution_mode=execution_mode,
        ui=ui_obj,
        enabled_for_project=enabled,
    )


async def _read_live_rpc_access_and_context(
    db: AsyncSession,
    *,
    actor_id: uuid.UUID,
    actor_role: str | None = None,
    project_id: uuid.UUID,
    task_id: uuid.UUID,
    installation_id: uuid.UUID,
    parse_ui: bool,
    include_annotations: bool = False,
    video_segment_id: uuid.UUID | None = None,
    capture_request_id: uuid.UUID | None = None,
) -> tuple[
    Any,
    ProjectAccess,
    Any,
    _RpcInstallationState | None,
    list[dict[str, Any]] | None,
    BackendEndpointSubject | None,
]:
    """Read live actor, project access, task, and installation state in one DB round-trip."""
    if db.autoflush:
        await db.flush()
    sql = (
        _COMBINED_RPC_PRE_SQL
        if include_annotations
        else _COMBINED_RPC_AUTH_AND_CONTEXT_SQL
    )
    params: dict[str, Any] = {
        "actor_id": actor_id,
        "project_id": project_id,
        "task_id": task_id,
        "installation_id": installation_id,
    }
    if include_annotations:
        params["video_segment_id"] = video_segment_id
        params["request_id"] = capture_request_id or uuid.uuid4()
    row = (
        (
            await db.execute(
                sql.execution_options(autoflush=False),
                params,
            )
        )
        .mappings()
        .one()
    )
    if include_annotations:
        platform_role = str(actor_role or "")
    else:
        if row["actor_id"] != actor_id or row["actor_is_active"] is not True:
            raise HTTPException(
                status_code=401,
                detail="账号已停用或不存在",
                headers={"WWW-Authenticate": "Bearer"},
            )
        platform_role = str(row["platform_role"] or "")
    if row["project_id"] is None:
        raise HTTPException(status_code=404, detail="项目不存在")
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
    project_snap = SimpleNamespace(
        id=row["project_id"],
        owner_id=row["project_owner_id"],
        label_config=row["project_label_config"],
        data_type=row["project_data_type"],
        video_collaboration=row["project_video_collaboration"],
    )
    task_snap = SimpleNamespace(
        id=row["task_id"],
        project_id=row["task_project_id"],
        dataset_item_id=row["task_dataset_item_id"],
        file_type=row["task_file_type"],
        status=row["task_status"],
        assignee_id=row["task_assignee_id"],
        reviewer_id=row["task_reviewer_id"],
        batch_id=row["task_batch_id"],
    )
    if include_annotations:
        inst_state = _build_rpc_inst_state_from_catalog(
            installation_id=installation_id,
            project_data_type=row["project_data_type"],
            pool_raw=row["pool_json"],
            catalog_raw=row["catalog_json"],
            removals_raw=row["removals_json"],
            parse_ui=parse_ui,
        )
    else:
        inst_state = _build_rpc_inst_state_from_point_lookups(
            installation_id=installation_id,
            project_data_type=row["project_data_type"],
            registry_raw=row["registry_json"],
            pool_raw=row["pool_json"],
            assoc_raw=row["assoc_json"],
            removals_raw=row["removals_json"],
        )
    if inst_state is None:
        inst_resp = await InferenceTopologyData(db).get_plugin_installation(
            installation_id
        )
        if inst_resp is not None:
            inst_obj = inst_resp.installation
            inst_state = _RpcInstallationState(
                installation_id=inst_obj.installation_id,
                status=inst_obj.status,
                revision=inst_obj.revision,
                execution_mode=inst_obj.execution_mode,
                ui=inst_obj.manifest.ui if parse_ui else None,
                enabled_for_project=False,
            )
    prefetched_anns: list[dict[str, Any]] | None = None
    captured_subject: BackendEndpointSubject | None = None
    if include_annotations:
        decoded_anns = _decode_json_field(row["annotations_json"])
        prefetched_anns = decoded_anns if isinstance(decoded_anns, list) else []
        subj_payload = _decode_json_field(row["endpoint_subject_json"])
        if (
            isinstance(subj_payload, dict)
            and subj_payload.get("status") == "ok"
            and isinstance(subj_payload.get("subject"), str)
        ):
            captured_subject = make_backend_endpoint_subject(
                installation_id,
                request_id=params["request_id"],
                purpose="backend_read",
                binding=None,
                subject=subj_payload["subject"],
            )
    return (
        project_snap,
        access,
        task_snap,
        inst_state,
        prefetched_anns,
        captured_subject,
    )


def _extract_label_schema_from_config(config: Any) -> list[dict[str, Any]]:
    config = config if isinstance(config, dict) else {}
    raw_labels = config.get("labels")
    if not isinstance(raw_labels, list):
        return []
    schema: list[dict[str, Any]] = []
    for item in raw_labels:
        if not isinstance(item, dict):
            continue
        name = item.get("name")
        if not isinstance(name, str) or not name.strip():
            continue
        raw_attrs = item.get("attributes")
        attrs: list[dict[str, Any]] = []
        if isinstance(raw_attrs, list):
            for attr in raw_attrs:
                if not isinstance(attr, dict):
                    continue
                attr_name = attr.get("name")
                if not isinstance(attr_name, str) or not attr_name.strip():
                    continue
                attrs.append(
                    {
                        "name": attr_name,
                        "type": str(attr.get("type") or "text"),
                        "required": bool(attr.get("required", False)),
                        "options": list(attr.get("options") or [])
                        if isinstance(attr.get("options"), list)
                        else [],
                    }
                )
        schema.append({"name": name, "attributes": attrs})
    return schema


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


@lru_cache(maxsize=64)
def _parse_plugin_ui_manifest_cached(ui_json: str) -> PluginUiManifestV1:
    return PluginUiManifestV1.model_validate_json(ui_json)


def _evaluate_project_availability_from_raw(
    *,
    installation_id: uuid.UUID,
    project_data_type: str | None,
    pools_raw: list[dict[str, Any]],
    catalog_raw: list[dict[str, Any]],
    removals_raw: list[dict[str, Any]],
) -> bool:
    from app.services.inference_project_availability import (
        ACTIVE_REMOVAL_JOB_STATUSES,
        is_personal_edition,
        is_registry_available_for_project,
    )

    inst_str = str(installation_id)
    has_active_removal = any(
        job.get("status") in ACTIVE_REMOVAL_JOB_STATUSES
        and str(job.get("installation_id") or "") == inst_str
        for job in removals_raw
    )
    if has_active_removal:
        return False
    edition = "personal" if is_personal_edition() else "team"
    pools_enabled = {
        str(p.get("id")): bool(p.get("enabled", True))
        for p in pools_raw
        if p.get("id") is not None
    }
    for entry in catalog_raw:
        registry = entry.get("registry")
        if not isinstance(registry, dict) or str(registry.get("id") or "") != inst_str:
            continue
        association = entry.get("association")
        assoc_enabled = (
            bool(association.get("enabled")) if isinstance(association, dict) else None
        )
        if edition == "team" and not assoc_enabled:
            continue
        pool_id = entry.get("pool_id")
        pool_enabled = (
            pools_enabled.get(str(pool_id), True) if pool_id is not None else True
        )
        if is_registry_available_for_project(
            edition=edition,
            association_enabled=assoc_enabled,
            pool_enabled=pool_enabled,
            traffic_state=entry.get("traffic_state"),
            project_data_type=project_data_type,
            health_meta=registry.get("health_meta"),
            extra_params=registry.get("extra_params"),
            error_message=registry.get("error_message"),
            has_active_removal=False,
        ):
            return True
    return False


async def _load_rpc_installation_state(
    db: AsyncSession,
    *,
    project_id: uuid.UUID,
    project_data_type: str | None,
    installation_id: uuid.UUID,
    parse_ui: bool,
) -> _RpcInstallationState | None:
    topology = InferenceTopologyData(db)
    raw_ctx = await topology.read_plugin_rpc_project_context(
        project_id, installation_id
    )
    if isinstance(raw_ctx, tuple) and len(raw_ctx) == 4:
        inst_raw, pools_raw, catalog_raw, removals_raw = raw_ctx
        if inst_raw is None:
            return None
        inst_dict = inst_raw.get("installation")
        if not isinstance(inst_dict, dict):
            return None
        status = str(inst_dict.get("status") or "")
        revision = inst_dict.get("revision")
        if type(revision) is not int:
            return None
        manifest_dict = inst_dict.get("manifest")
        execution_mode = str(
            inst_dict.get("execution_mode")
            or (
                manifest_dict.get("execution_mode")
                if isinstance(manifest_dict, dict)
                else None
            )
            or "container"
        )
        ui_obj: PluginUiManifestV1 | None = None
        if parse_ui:
            raw_ui = (
                manifest_dict.get("ui") if isinstance(manifest_dict, dict) else None
            )
            if isinstance(raw_ui, dict):
                ui_json = json.dumps(
                    raw_ui, ensure_ascii=False, sort_keys=True, separators=(",", ":")
                )
                ui_obj = _parse_plugin_ui_manifest_cached(ui_json)
        enabled = _evaluate_project_availability_from_raw(
            installation_id=installation_id,
            project_data_type=project_data_type,
            pools_raw=pools_raw,
            catalog_raw=catalog_raw,
            removals_raw=removals_raw,
        )
        return _RpcInstallationState(
            installation_id=installation_id,
            status=status,
            revision=revision,
            execution_mode=execution_mode,
            ui=ui_obj,
            enabled_for_project=enabled,
        )

    inst_resp = await topology.get_plugin_installation(installation_id)
    if inst_resp is None:
        return None
    inst = inst_resp.installation
    enabled = await _is_installation_enabled_for_project(
        db, project_id, installation_id
    )
    return _RpcInstallationState(
        installation_id=inst.installation_id,
        status=inst.status,
        revision=inst.revision,
        execution_mode=inst.execution_mode,
        ui=inst.manifest.ui if parse_ui else None,
        enabled_for_project=enabled,
    )


async def _is_installation_enabled_for_project(
    db: AsyncSession,
    project_id: uuid.UUID,
    installation_id: uuid.UUID,
) -> bool:
    ml_service = MLBackendService(db)
    enabled_facts = await ml_service.list_enabled_backend_facts_for_project(project_id)
    return any(fact.registry.id == installation_id for fact in enabled_facts)


async def _load_authorized_installations_for_project(
    db: AsyncSession,
    project_id: uuid.UUID,
) -> dict[uuid.UUID, PluginInstallationResponse]:
    ml_service = MLBackendService(db)
    enabled_facts = await ml_service.list_enabled_backend_facts_for_project(project_id)
    enabled_ids = {fact.registry.id for fact in enabled_facts}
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


async def list_project_plugin_ui_panels(
    db: AsyncSession,
    project_id: uuid.UUID,
) -> PluginUiPanelsResponse:
    """Return public panel declarations for authorized active installations in this project."""
    installations = await _load_authorized_installations_for_project(db, project_id)
    panels_out: list[PluginUiPanelDiscoveryOut] = []
    for inst_id in sorted(installations, key=str):
        resp = installations[inst_id]
        inst = resp.installation
        manifest = inst.manifest
        ui = manifest.ui
        if ui is None:
            continue
        method_map = {m.name: m for m in ui.rpc_methods}
        for panel in ui.panels:
            ordered_method_names = [*panel.methods, *panel.proposal_methods]
            panel_methods = [
                PluginUiMethodSummaryOut(
                    name=method_map[m_name].name,
                    description=method_map[m_name].description,
                    read_only=method_map[m_name].read_only,
                    output_kind=method_map[m_name].output_kind,
                    view_protocol=method_map[m_name].view_protocol,
                    proposal_protocol=method_map[m_name].proposal_protocol,
                    timeout_ms=method_map[m_name].timeout_ms,
                    input_schema=dict(method_map[m_name].input_schema),
                )
                for m_name in ordered_method_names
                if m_name in method_map
            ]
            panels_out.append(
                PluginUiPanelDiscoveryOut(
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
                )
            )
    return PluginUiPanelsResponse(panels=panels_out)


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
                select(VideoSegment).where(
                    VideoSegment.id == video_segment_id,
                    VideoSegment.dataset_item_id == task.dataset_item_id,
                )
            )
        ).scalar_one_or_none()
        if seg is None:
            raise HTTPException(status_code=404, detail="Video segment not found")
        if frame_index is not None and not (
            seg.start_frame <= frame_index <= seg.end_frame
        ):
            raise HTTPException(
                status_code=422,
                detail="frame_index is outside the requested video segment",
            )

    if frame_index is not None and task.dataset_item_id is not None:
        item = (
            await db.execute(
                select(DatasetItem).where(DatasetItem.id == task.dataset_item_id)
            )
        ).scalar_one_or_none()
        if item is not None:
            media_meta = (
                item.media_metadata
                if isinstance(getattr(item, "media_metadata", None), dict)
                else {}
            )
            frame_count = media_meta.get("frame_count") or media_meta.get(
                "total_frames"
            )
            if (
                type(frame_count) is int
                and frame_count > 0
                and frame_index >= frame_count
            ):
                raise HTTPException(
                    status_code=422,
                    detail="frame_index exceeds video frame count",
                )


async def _build_authorized_task_envelope(
    db: AsyncSession,
    label_config: Any,
    task: Task,
    *,
    panel_id: str,
    method: str,
    context: PluginUiContext,
    video_segment_id: uuid.UUID | None,
    frame_index: int | None,
    selected_annotation_ids: list[uuid.UUID],
    rpc_input: dict[str, Any],
    prefetched_annotations: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    if prefetched_annotations is not None:
        total_count = len(prefetched_annotations)
        if selected_annotation_ids:
            selected_set = {str(item) for item in selected_annotation_ids}
            scoped_dicts = [
                row
                for row in prefetched_annotations
                if str(row.get("id")) in selected_set
            ]
        else:
            scoped_dicts = prefetched_annotations[:200]
        annotation_summaries = [
            {
                "id": str(row.get("id")),
                "label": row.get("class_name"),
                "type": row.get("annotation_type"),
                "frame_index": _annotation_frame_index_from_geom(row.get("geometry")),
                "track_id": row.get("track_id"),
                "is_locked": bool(row.get("is_locked")),
                "attributes": dict(row.get("attributes") or {}),
            }
            for row in scoped_dicts
        ]
        selected_ids_out = [str(row.get("id")) for row in scoped_dicts]
    else:
        stmt = select(
            Annotation.id,
            Annotation.class_name,
            Annotation.annotation_type,
            Annotation.geometry,
            Annotation.track_id,
            Annotation.is_locked,
            Annotation.attributes,
        ).where(
            Annotation.task_id == task.id,
            Annotation.is_active.is_(True),
            Annotation.was_cancelled.is_(False),
        )
        if video_segment_id is not None:
            stmt = stmt.where(Annotation.video_segment_id == video_segment_id)
        rows = list(
            (await db.execute(stmt.order_by(Annotation.created_at.asc()))).all()
        )
        total_count = len(rows)

        if selected_annotation_ids:
            selected_set_uuids = set(selected_annotation_ids)
            scoped_rows = [row for row in rows if row.id in selected_set_uuids]
        else:
            scoped_rows = rows[:200]

        annotation_summaries = [
            {
                "id": str(row.id),
                "label": row.class_name,
                "type": row.annotation_type,
                "frame_index": _annotation_frame_index_from_geom(row.geometry),
                "track_id": row.track_id,
                "is_locked": bool(row.is_locked),
                "attributes": dict(row.attributes or {}),
            }
            for row in scoped_rows
        ]
        selected_ids_out = [str(row.id) for row in scoped_rows]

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
            "label_schema": _extract_label_schema_from_config(label_config),
        },
        "selection": {
            "annotations": annotation_summaries,
            "selected_ids": selected_ids_out,
            "total_task_annotations": total_count,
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
    actor_role: str | None,
    access: ProjectAccess | None,
    raw_body_len: int,
    project: Project | None = None,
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

    use_combined = access is None
    prefetched_anns: list[dict[str, Any]] | None = None
    pre_captured_subject: tuple[uuid.UUID, BackendEndpointSubject] | None = None
    if use_combined:
        capture_req_id = uuid.uuid4()
        (
            project_obj,
            access,
            task,
            inst,
            prefetched_anns,
            captured_subj,
        ) = await _read_live_rpc_access_and_context(
            db,
            actor_id=actor_id,
            actor_role=actor_role,
            project_id=project_id,
            task_id=payload.task_id,
            installation_id=installation_id,
            parse_ui=True,
            include_annotations=True,
            video_segment_id=payload.video_segment_id,
            capture_request_id=capture_req_id,
        )
        if captured_subj is not None:
            pre_captured_subject = (capture_req_id, captured_subj)
        label_config = project_obj.label_config
        project_data_type = project_obj.data_type
        await assert_task_visible(
            db, task, actor_id, access=access, project=project_obj
        )
    else:
        if project is not None:
            task = (
                await db.execute(
                    select(Task).where(
                        Task.id == payload.task_id, Task.project_id == project_id
                    )
                )
            ).scalar_one_or_none()
            if task is None:
                raise HTTPException(status_code=404, detail="Task not found")
            label_config = project.label_config
            project_data_type = project.data_type
        else:
            task_row = (
                await db.execute(
                    select(Task, Project.label_config, Project.data_type)
                    .join(Project, Project.id == Task.project_id)
                    .where(Task.id == payload.task_id, Task.project_id == project_id)
                )
            ).one_or_none()
            if task_row is None:
                raise HTTPException(status_code=404, detail="Task not found")
            task, label_config, project_data_type = task_row
        await assert_task_visible(db, task, actor_id, access=access, project=project)
        inst = await _load_rpc_installation_state(
            db,
            project_id=project_id,
            project_data_type=project_data_type,
            installation_id=installation_id,
            parse_ui=True,
        )

    context = _derive_task_context(task)
    await _validate_video_scope(
        db,
        task,
        video_segment_id=payload.video_segment_id,
        frame_index=payload.frame_index,
    )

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

    try:
        validate_rpc_input_against_schema(
            payload.input, method_spec.input_schema, label="input"
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    envelope = await _build_authorized_task_envelope(
        db,
        label_config,
        task,
        panel_id=panel.id,
        method=clean_method,
        context=context,
        video_segment_id=payload.video_segment_id,
        frame_index=payload.frame_index,
        selected_annotation_ids=payload.selected_annotation_ids,
        rpc_input=payload.input,
        prefetched_annotations=prefetched_anns,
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
    origin = audit_origin_from_request(request)
    outcome = "ok"
    t_inf_start = time.perf_counter()
    try:
        bc_kwargs: dict[str, Any] = {
            "panel_id": panel.id,
            "method": clean_method,
            "expected_revision": inst.revision,
            "timeout_ms": method_spec.timeout_ms,
            "payload": envelope,
        }
        if pre_captured_subject is not None:
            bc_kwargs["pre_captured_subject"] = pre_captured_subject
        rpc_result = await backend_control_service(db).plugin_ui_rpc(
            installation_id,
            **bc_kwargs,
        )
    except BackendControlOperationError as exc:
        outcome = exc.failure.code
        await _record_rpc_audit(
            db,
            actor_id=actor_id,
            actor_role=actor_role,
            project_id=project_id,
            task_id=task.id,
            installation_id=installation_id,
            installation_revision=inst.revision,
            panel_id=panel.id,
            method=clean_method,
            duration_ms=(time.perf_counter() - t_total_start) * 1000.0,
            outcome=outcome,
            origin=origin,
        )
        raise _map_inference_rpc_error(exc) from None
    except BackendControlUnavailable:
        outcome = "inference_unavailable"
        await _record_rpc_audit(
            db,
            actor_id=actor_id,
            actor_role=actor_role,
            project_id=project_id,
            task_id=task.id,
            installation_id=installation_id,
            installation_revision=inst.revision,
            panel_id=panel.id,
            method=clean_method,
            duration_ms=(time.perf_counter() - t_total_start) * 1000.0,
            outcome=outcome,
            origin=origin,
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

    if use_combined:
        (
            post_project,
            post_access,
            post_task,
            post_inst,
            _,
            _,
        ) = await _read_live_rpc_access_and_context(
            db,
            actor_id=actor_id,
            project_id=project_id,
            task_id=payload.task_id,
            installation_id=installation_id,
            parse_ui=False,
        )
        await assert_task_visible(
            db, post_task, actor_id, access=post_access, project=post_project
        )
        if _derive_task_context(post_task) not in panel.contexts:
            raise HTTPException(
                status_code=403,
                detail="Task context changed and panel is no longer permitted",
            )
    else:
        post_project, post_access = await resolve_project_access_by_id(
            db, actor_id=actor_id, project_id=project_id
        )
        post_task = (
            await db.execute(
                select(Task).where(
                    Task.id == payload.task_id, Task.project_id == project_id
                )
            )
        ).scalar_one_or_none()
        if post_task is None:
            raise HTTPException(status_code=404, detail="Task not found")
        await assert_task_visible(
            db, post_task, actor_id, access=post_access, project=post_project
        )
        if _derive_task_context(post_task) not in panel.contexts:
            raise HTTPException(
                status_code=403,
                detail="Task context changed and panel is no longer permitted",
            )
        post_inst = await _load_rpc_installation_state(
            db,
            project_id=project_id,
            project_data_type=project_data_type,
            installation_id=installation_id,
            parse_ui=False,
        )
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
    from app.middleware.request_id import request_id_var

    audit_payload = {
        "actor_id": actor_id,
        "actor_role": actor_role,
        "project_id": project_id,
        "task_id": task.id,
        "installation_id": installation_id,
        "installation_revision": inst.revision,
        "panel_id": panel.id,
        "method": clean_method,
        "duration_ms": total_ms,
        "outcome": "ok",
        "origin": origin,
        "request_id": request_id_var.get() or None,
    }
    if use_combined:
        request.state.audit_recorded = True
        _enqueue_rpc_audit_batch(audit_payload)
        return {
            "installation_id": str(installation_id),
            "installation_revision": inst.revision,
            "panel_id": panel.id,
            "method": clean_method,
            "context": context,
            "view": validated_view.model_dump(
                mode="json", by_alias=True, exclude_none=True
            ),
            "timing_ms": {
                "total_ms": round(total_ms, 3),
                "api_auth_ms": round(api_auth_ms, 3),
                "inference_ms": round(inference_ms, 3),
                **({"plugin_ms": round(plugin_ms, 3)} if plugin_ms is not None else {}),
            },
        }  # type: ignore[return-value]

    await _record_rpc_audit(
        db,
        request=request,
        **{k: v for k, v in audit_payload.items() if k != "request_id"},
    )
    await db.commit()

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


_AUDIT_BATCH_BUFFER: list[dict[str, Any]] = []
_AUDIT_FLUSH_HANDLE: asyncio.TimerHandle | None = None
_AUDIT_FLUSH_TASKS: set[asyncio.Task[None]] = set()
_AUDIT_BATCH_MAX = 128
_AUDIT_FLUSH_DELAY_S = 0.05


def _enqueue_rpc_audit_batch(audit_payload: dict[str, Any]) -> None:
    """Buffer 200 OK audit rows and persist them in batches off the hot request path."""
    global _AUDIT_FLUSH_HANDLE
    _AUDIT_BATCH_BUFFER.append(audit_payload)
    if len(_AUDIT_BATCH_BUFFER) >= _AUDIT_BATCH_MAX:
        _trigger_audit_batch_flush()
        return
    if _AUDIT_FLUSH_HANDLE is None:
        loop = asyncio.get_running_loop()
        _AUDIT_FLUSH_HANDLE = loop.call_later(
            _AUDIT_FLUSH_DELAY_S, _trigger_audit_batch_flush
        )


def _trigger_audit_batch_flush() -> None:
    global _AUDIT_FLUSH_HANDLE
    if _AUDIT_FLUSH_HANDLE is not None:
        _AUDIT_FLUSH_HANDLE.cancel()
        _AUDIT_FLUSH_HANDLE = None
    if not _AUDIT_BATCH_BUFFER:
        return
    batch = _AUDIT_BATCH_BUFFER[:]
    _AUDIT_BATCH_BUFFER.clear()
    task = asyncio.create_task(_flush_rpc_audit_batch(batch))
    _AUDIT_FLUSH_TASKS.add(task)
    task.add_done_callback(_AUDIT_FLUSH_TASKS.discard)


async def _flush_rpc_audit_batch(batch: list[dict[str, Any]]) -> None:
    from app.db.base import async_session
    from app.db.models.audit_log import AuditLog

    try:
        rows = [
            AuditLog(
                actor_id=item["actor_id"],
                actor_email=None,
                actor_role=item["actor_role"],
                action=AuditAction.PLUGIN_UI_RPC_INVOKE.value,
                target_type="plugin_installation",
                target_id=str(item["installation_id"]),
                method=getattr(item.get("origin"), "method", "POST"),
                path=getattr(item.get("origin"), "path", None),
                status_code=200 if item["outcome"] == "ok" else 500,
                ip=getattr(item.get("origin"), "ip", None),
                detail_json={
                    "project_id": str(item["project_id"]),
                    "task_id": str(item["task_id"]),
                    "installation_id": str(item["installation_id"]),
                    "installation_revision": item["installation_revision"],
                    "panel_id": item["panel_id"],
                    "method": item["method"],
                    "duration_ms": round(float(item["duration_ms"]), 3),
                    "outcome": item["outcome"],
                },
                request_id=item.get("request_id"),
            )
            for item in batch
        ]
        async with async_session() as audit_db:
            audit_db.add_all(rows)
            await audit_db.commit()
    except Exception:
        pass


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


async def _record_rpc_audit(
    db: AsyncSession,
    *,
    actor_id: uuid.UUID,
    actor_role: str | None,
    project_id: uuid.UUID,
    task_id: uuid.UUID,
    installation_id: uuid.UUID,
    installation_revision: int,
    panel_id: str,
    method: str,
    duration_ms: float,
    outcome: str,
    origin: Any,
    request: Request | None = None,
) -> None:
    try:
        from types import SimpleNamespace

        await AuditService.log(
            db,
            actor=SimpleNamespace(id=actor_id, role=actor_role),  # type: ignore[arg-type]
            action=AuditAction.PLUGIN_UI_RPC_INVOKE,
            target_type="plugin_installation",
            target_id=str(installation_id),
            origin=origin,
            status_code=200 if outcome == "ok" else 500,
            detail={
                "project_id": str(project_id),
                "task_id": str(task_id),
                "installation_id": str(installation_id),
                "installation_revision": installation_revision,
                "panel_id": panel_id,
                "method": method,
                "duration_ms": round(duration_ms, 3),
                "outcome": outcome,
            },
        )
        if request is not None:
            request.state.audit_recorded = True
    except Exception:
        pass
