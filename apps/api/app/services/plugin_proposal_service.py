"""Task-level plugin proposal RPC gateway and Labeling atomic commit service (PR-U6b)."""

from __future__ import annotations

import base64
from collections.abc import Mapping
from datetime import datetime, timezone
import hashlib
import hmac
import json
import time
from typing import Any
import uuid

from fastapi import HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.application.annotation_mutation import (
    _AnnotationMutationSqlAdapter,
    validate_annotation_update_preconditions,
)
from app.config import settings
from app.core.edition_guard import parse_optional_task_lock_token
from app.db.models.annotation import Annotation
from app.db.models.prediction import Prediction
from app.db.models.project import Project
from app.db.models.task import Task
from app.schemas.annotation import AnnotationOut, AnnotationUpdate
from app.schemas.plugin_ui import (
    PluginUiProposalCommitRequest,
    PluginUiProposalCommitResponse,
    PluginUiProposalInvokeRequest,
    PluginUiProposalInvokeResponse,
    PluginUiProposalProvenanceOut,
    PluginUiRpcTimingOut,
)
from app.services import acceptance_history, task_access
from app.services.annotation_mutation_contract import (
    AnnotationMutationError,
    AnnotationUpdateCommand,
)
from app.deps import assert_request_scopes
from app.services.audit import AuditAction, AuditService, audit_origin_from_request
from app.services.inference_backend_control import (
    BackendControlOperationError,
    backend_control_service,
)
from app.services.inference_topology_data import InferenceTopologyData
from yoao.contracts.inference.backend_control_client import BackendControlUnavailable
from app.services.identity_contracts import IdentityActorFacts
from app.services.labeling_core_read_relations import (
    annotation_row,
    lock_task_for_core_read,
)
from app.services.plugin_rpc_proxy import (
    _annotation_frame_index_from_geom,
    _derive_task_context,
    _extract_label_schema_from_config,
    _load_rpc_installation_state,
    _map_inference_rpc_error,
    _validate_video_scope,
)
from app.services.task_lock import (
    TaskLockConflictError,
    TaskLockService,
    TaskLockTakenOverError,
)
from app.services.video_collaboration import assert_video_annotation_write_scope
from yoao.contracts.plugin.ui import (
    FORBIDDEN_ATTRIBUTE_PATCH_KEYS,
    PLUGIN_UI_MAX_PAYLOAD_BYTES,
    PLUGIN_UI_PROPOSAL_PROTOCOL,
    ProposalBundlePatchSelectedAttributesV1,
    ProposalBundleProposeCandidatesV1,
    ProposalBundleV1,
    ProposalCandidateBboxV1,
    ProposalCandidateNativeMaskRefV1,
    ProposalCandidatePolygonV1,
    validate_plugin_proposal_bundle,
    validate_plugin_ui_identifier,
    validate_rpc_input_against_schema,
)

PROPOSAL_TOKEN_TTL_SECONDS = 900
PLUGIN_PROPOSAL_PREDICTION_SOURCE = "plugin_proposal"


def _canonical_digest(value: Any) -> str:
    raw = json.dumps(
        value,
        sort_keys=True,
        ensure_ascii=False,
        allow_nan=False,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _proposal_hmac_key() -> bytes:
    return hashlib.sha256(
        f"yoao-plugin-proposal-v1:{settings.secret_key}".encode("utf-8")
    ).digest()


def sign_proposal_token(claims: Mapping[str, Any]) -> str:
    body_bytes = json.dumps(
        dict(claims),
        sort_keys=True,
        ensure_ascii=False,
        allow_nan=False,
        separators=(",", ":"),
    ).encode("utf-8")
    body_b64 = base64.urlsafe_b64encode(body_bytes).decode("ascii").rstrip("=")
    sig = hmac.new(
        _proposal_hmac_key(), body_b64.encode("ascii"), hashlib.sha256
    ).digest()
    sig_b64 = base64.urlsafe_b64encode(sig).decode("ascii").rstrip("=")
    return f"v1.{body_b64}.{sig_b64}"


def verify_proposal_token(token: str) -> dict[str, Any]:
    parts = token.split(".")
    if len(parts) != 3 or parts[0] != "v1":
        raise HTTPException(
            status_code=403,
            detail={
                "reason": "invalid_proposal_provenance",
                "message": "提案来源凭据无效。",
            },
        )
    _, body_b64, sig_b64 = parts
    expected_sig = hmac.new(
        _proposal_hmac_key(), body_b64.encode("ascii"), hashlib.sha256
    ).digest()
    expected_b64 = base64.urlsafe_b64encode(expected_sig).decode("ascii").rstrip("=")
    if not hmac.compare_digest(sig_b64, expected_b64):
        raise HTTPException(
            status_code=403,
            detail={
                "reason": "invalid_proposal_provenance",
                "message": "提案来源签名校验失败。",
            },
        )
    padded = body_b64 + "=" * (-len(body_b64) % 4)
    try:
        claims = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))
    except Exception as exc:
        raise HTTPException(
            status_code=403,
            detail={
                "reason": "invalid_proposal_provenance",
                "message": "提案来源载荷损坏。",
            },
        ) from exc
    if not isinstance(claims, dict):
        raise HTTPException(
            status_code=403,
            detail={
                "reason": "invalid_proposal_provenance",
                "message": "提案来源载荷无效。",
            },
        )
    exp = claims.get("exp")
    if type(exp) is not int or exp < int(time.time()):
        raise HTTPException(
            status_code=409,
            detail={
                "reason": "proposal_expired",
                "message": "提案已过期，请重新生成。",
            },
        )
    return claims


def _label_attribute_specs(label_config: Any) -> dict[str, dict[str, dict[str, Any]]]:
    labels_by_name: dict[str, dict[str, dict[str, Any]]] = {}
    if not isinstance(label_config, Mapping):
        return labels_by_name
    raw_labels = label_config.get("labels")
    if not isinstance(raw_labels, list):
        return labels_by_name
    for item in raw_labels:
        if not isinstance(item, Mapping):
            continue
        name = str(item.get("name") or "").strip()
        if not name:
            continue
        attrs_map: dict[str, dict[str, Any]] = {}
        raw_attrs = item.get("attributes")
        if isinstance(raw_attrs, list):
            for attr in raw_attrs:
                if not isinstance(attr, Mapping):
                    continue
                aname = str(attr.get("name") or "").strip()
                if aname:
                    attrs_map[aname] = dict(attr)
        labels_by_name[name] = attrs_map
    return labels_by_name


def _validate_editable_attributes_for_label(
    label_config: Any,
    *,
    class_name: str,
    attributes: Mapping[str, Any],
    require_declared_label: bool = True,
) -> dict[str, Any]:
    label_specs = _label_attribute_specs(label_config)
    if require_declared_label and label_specs and class_name not in label_specs:
        raise HTTPException(
            status_code=422,
            detail={
                "reason": "proposal_unknown_label",
                "message": f"类别 {class_name!r} 未在项目标签配置中声明。",
            },
        )
    attr_specs = label_specs.get(class_name, {})
    cleaned: dict[str, Any] = {}
    for key, value in attributes.items():
        if key in FORBIDDEN_ATTRIBUTE_PATCH_KEYS or key.startswith("_"):
            raise HTTPException(
                status_code=422,
                detail={
                    "reason": "proposal_forbidden_attribute",
                    "message": f"属性 {key!r} 属于受保护字段，不允许通过提案修改。",
                },
            )
        spec = attr_specs.get(key)
        if spec is None:
            raise HTTPException(
                status_code=422,
                detail={
                    "reason": "proposal_undeclared_attribute",
                    "message": f"属性 {key!r} 未在类别 {class_name!r} 的可编辑属性配置中声明。",
                },
            )
        if spec.get("read_only") is True or spec.get("readOnly") is True:
            raise HTTPException(
                status_code=422,
                detail={
                    "reason": "proposal_readonly_attribute",
                    "message": f"属性 {key!r} 为只读字段，不允许修改。",
                },
            )
        attr_type = str(spec.get("type") or "text")
        options = spec.get("options") if isinstance(spec.get("options"), list) else []
        if attr_type in {"select", "radio"} and options:
            if not isinstance(value, str) or value not in options:
                raise HTTPException(
                    status_code=422,
                    detail={
                        "reason": "proposal_invalid_attribute_value",
                        "message": f"属性 {key!r} 的取值不在允许选项内。",
                    },
                )
        elif attr_type == "multiselect" and options:
            if not isinstance(value, list) or any(
                not isinstance(v, str) or v not in options for v in value
            ):
                raise HTTPException(
                    status_code=422,
                    detail={
                        "reason": "proposal_invalid_attribute_value",
                        "message": f"多选属性 {key!r} 包含非法选项。",
                    },
                )
        elif attr_type == "boolean":
            if type(value) is not bool:
                raise HTTPException(
                    status_code=422,
                    detail={
                        "reason": "proposal_invalid_attribute_value",
                        "message": f"属性 {key!r} 必须为布尔值。",
                    },
                )
        elif attr_type == "number":
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise HTTPException(
                    status_code=422,
                    detail={
                        "reason": "proposal_invalid_attribute_value",
                        "message": f"属性 {key!r} 必须为数值。",
                    },
                )
        elif attr_type == "text":
            if not isinstance(value, str):
                raise HTTPException(
                    status_code=422,
                    detail={
                        "reason": "proposal_invalid_attribute_value",
                        "message": f"属性 {key!r} 必须为文本。",
                    },
                )
        cleaned[key] = value
    return cleaned


def _validate_proposal_bundle_against_task(
    bundle: ProposalBundleV1,
    *,
    project: Project,
    task: Task,
    selected_annotation: Annotation | None,
) -> None:
    if isinstance(bundle, ProposalBundlePatchSelectedAttributesV1):
        if selected_annotation is None:
            raise HTTPException(
                status_code=422,
                detail={
                    "reason": "proposal_missing_target_annotation",
                    "message": "属性修改提案必须针对当前选中的标注。",
                },
            )
        if bundle.patch.annotation_id != str(selected_annotation.id):
            raise HTTPException(
                status_code=502,
                detail={
                    "reason": "proposal_target_mismatch",
                    "message": "插件返回的属性提案目标与宿主选中标注不一致。",
                },
            )
        if bundle.patch.expected_version != selected_annotation.version:
            raise HTTPException(
                status_code=502,
                detail={
                    "reason": "proposal_version_spoofed",
                    "message": "插件返回的属性提案版本与宿主快照版本不一致。",
                },
            )
        if selected_annotation.is_locked:
            raise HTTPException(
                status_code=409,
                detail={"reason": "annotation_locked", "message": "目标标注已锁定。"},
            )
        _validate_editable_attributes_for_label(
            project.label_config,
            class_name=selected_annotation.class_name,
            attributes=bundle.patch.attributes,
            require_declared_label=True,
        )
        return

    for cand in bundle.candidates:
        if isinstance(cand.geometry, ProposalCandidateNativeMaskRefV1):
            raise HTTPException(
                status_code=422,
                detail={
                    "reason": "proposal_unverified_mask_receipt",
                    "message": "原生 Mask 候选必须使用平台签发的有效采纳凭据，拒绝未核验来源。",
                },
            )
        if cand.attributes:
            _validate_editable_attributes_for_label(
                project.label_config,
                class_name=cand.label,
                attributes=cand.attributes,
                require_declared_label=True,
            )
        else:
            label_specs = _label_attribute_specs(project.label_config)
            if label_specs and cand.label not in label_specs:
                raise HTTPException(
                    status_code=422,
                    detail={
                        "reason": "proposal_unknown_label",
                        "message": f"候选类别 {cand.label!r} 未在项目标签配置中声明。",
                    },
                )
        if task.file_type == "image" and cand.frame_index is not None:
            raise HTTPException(
                status_code=422,
                detail={
                    "reason": "proposal_invalid_frame_index",
                    "message": "图像任务候选不得携带视频帧索引。",
                },
            )


async def _assert_lock_owned(
    db: AsyncSession,
    task_id: uuid.UUID,
    actor_id: uuid.UUID,
    request: Request,
) -> None:
    lock_token = parse_optional_task_lock_token(request)
    try:
        await TaskLockService(db).assert_write_allowed(
            task_id, actor_id, lock_token=lock_token
        )
    except TaskLockConflictError as exc:
        raise HTTPException(
            status_code=423,
            detail={"reason": "task_locked_by_other", "message": str(exc)},
        ) from exc
    except TaskLockTakenOverError as exc:
        raise HTTPException(
            status_code=409,
            detail={"reason": "task_lock_taken_over", "message": str(exc)},
        ) from exc


async def invoke_project_plugin_ui_proposal(
    db: AsyncSession,
    *,
    project_id: uuid.UUID,
    installation_id: uuid.UUID,
    method: str,
    payload: PluginUiProposalInvokeRequest,
    request: Request,
    actor: IdentityActorFacts,
    raw_body_len: int,
) -> PluginUiProposalInvokeResponse:
    """Authorize and dispatch a plugin write-proposal request without writing annotations."""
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

    assert_request_scopes(request, "tasks:write", "annotations:write")

    project = await db.get(Project, project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")
    task = (
        await db.execute(
            select(Task).where(
                Task.id == payload.task_id, Task.project_id == project_id
            )
        )
    ).scalar_one_or_none()
    if task is None:
        raise HTTPException(status_code=404, detail="Task not found")

    access = await task_access.resolve_task_access(db, task, actor.id)
    await task_access.assert_task_visible(
        db, task, actor.id, access=access, project=project
    )
    task_access.assert_annotation_write_allowed(task, access)
    task_access.assert_task_editable(task, actor.id, access=access)
    if not project.ai_interactive_enabled:
        raise HTTPException(
            status_code=403,
            detail={
                "error_code": "interactive_ai_disabled",
                "message": "当前项目已关闭交互式智能建议。",
            },
        )
    await _assert_lock_owned(db, task.id, actor.id, request)

    context = _derive_task_context(task)
    if not context.startswith("annotate:"):
        raise HTTPException(
            status_code=403,
            detail={
                "error_code": "proposal_review_forbidden",
                "message": "审核上下文禁止请求或提交插件提案。",
            },
        )
    await _validate_video_scope(
        db,
        task,
        video_segment_id=payload.video_segment_id,
        frame_index=payload.frame_index,
    )

    inst = await _load_rpc_installation_state(
        db,
        project_id=project_id,
        project_data_type=project.data_type,
        installation_id=installation_id,
        parse_ui=True,
    )
    if inst is None or inst.status != "active" or not inst.enabled_for_project:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "installation_unavailable",
                "message": "插件实例已停用或未对当前项目启用。",
            },
        )
    topo_inst_resp = await InferenceTopologyData(db).get_plugin_installation(
        installation_id
    )
    topo_manifest = (
        topo_inst_resp.installation.manifest if topo_inst_resp is not None else None
    )
    inst_plugin_id = topo_manifest.plugin_id if topo_manifest is not None else "plugin"
    inst_plugin_version = topo_manifest.version if topo_manifest is not None else "0"
    inst_artifact = (
        str(topo_manifest.artifact)
        if topo_manifest is not None and topo_manifest.artifact
        else f"{inst_plugin_id}@{inst_plugin_version}"
    )
    if inst.revision != payload.installation_revision:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "installation_revision_mismatch",
                "current_revision": inst.revision,
                "message": "插件安装修订已变化，请刷新面板。",
            },
        )
    ui = inst.ui
    if ui is None:
        raise HTTPException(
            status_code=403,
            detail={
                "error_code": "plugin_ui_not_declared",
                "message": "插件未声明 UI。",
            },
        )
    panel = next((p for p in ui.panels if p.id == payload.panel_id), None)
    if panel is None or context not in panel.contexts:
        raise HTTPException(
            status_code=403,
            detail={
                "error_code": "panel_context_not_allowed",
                "message": "面板不支持当前上下文。",
            },
        )
    if clean_method not in panel.proposal_methods:
        raise HTTPException(
            status_code=403,
            detail={
                "error_code": "proposal_method_not_authorized",
                "message": "该方法未在面板的获准提案方法清单中声明。",
            },
        )
    method_spec = next((m for m in ui.rpc_methods if m.name == clean_method), None)
    if (
        method_spec is None
        or method_spec.read_only is not False
        or method_spec.output_kind != "proposal_bundle"
    ):
        raise HTTPException(
            status_code=403,
            detail={
                "error_code": "proposal_method_not_authorized",
                "message": "提案方法声明不合法。",
            },
        )
    try:
        validate_rpc_input_against_schema(
            payload.input, method_spec.input_schema, label="input"
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    selected_ann: Annotation | None = None
    if payload.selected_annotation_id is not None:
        selected_ann = (
            await db.execute(
                select(Annotation).where(
                    Annotation.id == payload.selected_annotation_id,
                    Annotation.task_id == task.id,
                    Annotation.is_active.is_(True),
                    Annotation.was_cancelled.is_(False),
                )
            )
        ).scalar_one_or_none()
        if selected_ann is None:
            raise HTTPException(
                status_code=404,
                detail={
                    "reason": "annotation_not_found",
                    "message": "选中的标注不存在。",
                },
            )
        if (
            payload.video_segment_id is not None
            and selected_ann.video_segment_id != payload.video_segment_id
        ):
            raise HTTPException(
                status_code=404,
                detail={
                    "reason": "annotation_not_in_segment",
                    "message": "选中标注不属于当前分段。",
                },
            )
        if (
            payload.selected_annotation_version is not None
            and selected_ann.version != payload.selected_annotation_version
        ):
            raise HTTPException(
                status_code=409,
                detail={
                    "reason": "version_mismatch",
                    "current_version": selected_ann.version,
                    "message": "选中标注版本已变化，请刷新后重试。",
                },
            )

    ann_rows = list(
        (
            await db.execute(
                select(Annotation)
                .where(
                    Annotation.task_id == task.id,
                    Annotation.is_active.is_(True),
                    Annotation.was_cancelled.is_(False),
                )
                .order_by(Annotation.created_at.asc())
            )
        )
        .scalars()
        .all()
    )
    if payload.video_segment_id is not None:
        ann_rows = [
            row for row in ann_rows if row.video_segment_id == payload.video_segment_id
        ]

    envelope = {
        "protocol": PLUGIN_UI_PROPOSAL_PROTOCOL,
        "trial": False,
        "panel_id": panel.id,
        "method": clean_method,
        "context": context,
        "mode": "annotate",
        "request_id": payload.request_id,
        "source_revision": payload.source_revision,
        "task": {
            "id": str(task.id),
            "file_type": task.file_type,
            "status": task.status,
            "frame_index": payload.frame_index,
            "video_segment_id": (
                str(payload.video_segment_id) if payload.video_segment_id else None
            ),
            "label_schema": _extract_label_schema_from_config(project.label_config),
        },
        "selection": {
            "selected_annotation": (
                {
                    "id": str(selected_ann.id),
                    "version": selected_ann.version,
                    "label": selected_ann.class_name,
                    "type": selected_ann.annotation_type,
                    "frame_index": _annotation_frame_index_from_geom(
                        selected_ann.geometry
                    ),
                    "is_locked": bool(selected_ann.is_locked),
                    "attributes": dict(selected_ann.attributes or {}),
                }
                if selected_ann is not None
                else None
            ),
            "annotations": [
                {
                    "id": str(row.id),
                    "version": row.version,
                    "label": row.class_name,
                    "type": row.annotation_type,
                    "frame_index": _annotation_frame_index_from_geom(row.geometry),
                    "is_locked": bool(row.is_locked),
                    "attributes": dict(row.attributes or {}),
                }
                for row in ann_rows[:200]
            ],
            "total_task_annotations": len(ann_rows),
        },
        "input": payload.input,
    }
    encoded = json.dumps(
        envelope, ensure_ascii=False, allow_nan=False, separators=(",", ":")
    ).encode("utf-8")
    if len(encoded) > PLUGIN_UI_MAX_PAYLOAD_BYTES:
        raise HTTPException(
            status_code=413,
            detail={
                "error_code": "plugin_rpc_payload_too_large",
                "message": "请求信封超限。",
            },
        )

    t_auth_done = time.perf_counter()
    try:
        rpc_result = await backend_control_service(db).plugin_ui_rpc(
            installation_id,
            panel_id=panel.id,
            method=clean_method,
            expected_revision=inst.revision,
            timeout_ms=method_spec.timeout_ms,
            payload=envelope,
        )
    except BackendControlOperationError as exc:
        raise _map_inference_rpc_error(exc) from exc
    except BackendControlUnavailable as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "inference_unavailable",
                "message": "推理服务暂不可用。",
            },
        ) from exc
    t_inf_done = time.perf_counter()

    raw_proposal = rpc_result.get("proposal") if isinstance(rpc_result, dict) else None
    try:
        proposal = validate_plugin_proposal_bundle(
            raw_proposal,
            expected_request_id=payload.request_id,
            expected_source_revision=payload.source_revision,
        )
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail={
                "error_code": "invalid_plugin_proposal_bundle",
                "message": f"插件返回了非法的提案结构：{exc}",
            },
        ) from exc

    _validate_proposal_bundle_against_task(
        proposal,
        project=project,
        task=task,
        selected_annotation=selected_ann,
    )

    post_inst = await _load_rpc_installation_state(
        db,
        project_id=project_id,
        project_data_type=project.data_type,
        installation_id=installation_id,
        parse_ui=False,
    )
    if (
        post_inst is None
        or post_inst.status != "active"
        or not post_inst.enabled_for_project
        or post_inst.revision != inst.revision
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "installation_changed_in_flight",
                "message": "提案执行期间插件状态已变更，结果已丢弃。",
            },
        )

    proposal_dict = proposal.model_dump(mode="json", by_alias=True, exclude_none=True)
    bundle_sha256 = _canonical_digest(proposal_dict)
    artifact = inst_artifact
    now_ts = int(time.time())
    proposal_token = sign_proposal_token(
        {
            "actor_id": str(actor.id),
            "project_id": str(project_id),
            "task_id": str(task.id),
            "installation_id": str(installation_id),
            "installation_revision": inst.revision,
            "plugin_id": inst_plugin_id,
            "plugin_version": inst_plugin_version,
            "artifact": artifact,
            "panel_id": panel.id,
            "method": clean_method,
            "request_id": payload.request_id,
            "source_revision": payload.source_revision,
            "bundle_sha256": bundle_sha256,
            "iat": now_ts,
            "exp": now_ts + PROPOSAL_TOKEN_TTL_SECONDS,
        }
    )

    plugin_ms = (
        float(rpc_result["plugin_duration_ms"])
        if isinstance(rpc_result, dict)
        and isinstance(rpc_result.get("plugin_duration_ms"), (int, float))
        else None
    )
    total_ms = round((time.perf_counter() - t_total_start) * 1000.0, 3)
    api_auth_ms = round((t_auth_done - t_total_start) * 1000.0, 3)
    inference_ms = round((t_inf_done - t_auth_done) * 1000.0, 3)

    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.PLUGIN_UI_PROPOSAL_REQUEST,
        target_type="task",
        target_id=str(task.id),
        origin=audit_origin_from_request(request),
        status_code=200,
        detail={
            "project_id": str(project_id),
            "installation_id": str(installation_id),
            "installation_revision": inst.revision,
            "panel_id": panel.id,
            "method": clean_method,
            "request_id": payload.request_id,
            "proposal_kind": proposal.kind,
            "duration_ms": total_ms,
        },
    )
    request.state.audit_recorded = True
    await db.commit()

    return PluginUiProposalInvokeResponse(
        provenance=PluginUiProposalProvenanceOut(
            installation_id=installation_id,
            installation_revision=inst.revision,
            plugin_id=inst_plugin_id,
            plugin_version=inst_plugin_version,
            artifact=artifact,
            panel_id=panel.id,
            method=clean_method,
            request_id=payload.request_id,
            source_revision=payload.source_revision,
            context=context,
        ),
        proposal=proposal,
        proposal_token=proposal_token,
        timing_ms=PluginUiRpcTimingOut(
            total_ms=total_ms,
            api_auth_ms=api_auth_ms,
            inference_ms=inference_ms,
            plugin_ms=plugin_ms,
        ),
    )


def _candidate_to_annotation_geometry(
    cand_geom: ProposalCandidateBboxV1 | ProposalCandidatePolygonV1,
    *,
    task: Task,
    frame_index: int | None,
) -> tuple[str, str, dict[str, Any]]:
    if isinstance(cand_geom, ProposalCandidateBboxV1):
        if task.file_type == "video":
            if frame_index is None:
                raise HTTPException(
                    status_code=422,
                    detail={
                        "reason": "video_frame_required",
                        "message": "视频候选必须指定帧索引。",
                    },
                )
            return (
                "video_bbox",
                "bbox",
                {
                    "type": "video_bbox",
                    "frame_index": frame_index,
                    "x": float(cand_geom.x),
                    "y": float(cand_geom.y),
                    "w": float(cand_geom.w),
                    "h": float(cand_geom.h),
                },
            )
        return (
            "bbox",
            "bbox",
            {
                "type": "bbox",
                "x": float(cand_geom.x),
                "y": float(cand_geom.y),
                "w": float(cand_geom.w),
                "h": float(cand_geom.h),
            },
        )
    pts = [[float(p[0]), float(p[1])] for p in cand_geom.points]
    if task.file_type == "video":
        if frame_index is None:
            raise HTTPException(
                status_code=422,
                detail={
                    "reason": "video_frame_required",
                    "message": "视频候选必须指定帧索引。",
                },
            )
        return (
            "video_polygon",
            "region",
            {
                "type": "video_polygon",
                "frame_index": frame_index,
                "points": pts,
                "holes": [],
            },
        )
    return (
        "polygon",
        "region",
        {"type": "polygon", "points": pts, "holes": []},
    )


async def commit_task_plugin_proposal(
    db: AsyncSession,
    *,
    task_id: uuid.UUID,
    payload: PluginUiProposalCommitRequest,
    request: Request,
    actor: IdentityActorFacts,
    if_match: str | None,
) -> PluginUiProposalCommitResponse:
    """Commit a user-confirmed plugin proposal atomically inside Labeling transaction."""
    assert_request_scopes(request, "tasks:write", "annotations:write")
    acceptance_history.validate_key(payload.idempotency_key)

    claims = verify_proposal_token(payload.proposal_token)
    proposal_dict = payload.proposal.model_dump(
        mode="json", by_alias=True, exclude_none=True
    )
    bundle_sha256 = _canonical_digest(proposal_dict)
    if (
        claims.get("actor_id") != str(actor.id)
        or claims.get("task_id") != str(task_id)
        or claims.get("installation_id") != str(payload.installation_id)
        or claims.get("installation_revision") != payload.installation_revision
        or claims.get("panel_id") != payload.panel_id
        or claims.get("method") != payload.method
        or claims.get("request_id") != payload.proposal.request_id
        or claims.get("source_revision") != payload.proposal.source_revision
        or claims.get("bundle_sha256") != bundle_sha256
    ):
        raise HTTPException(
            status_code=403,
            detail={
                "reason": "proposal_provenance_mismatch",
                "message": "提案内容或上下文与平台签发凭据不匹配，已拒绝写入。",
            },
        )

    task = await lock_task_for_core_read(db, task_id, populate_existing=True)
    if task is None or str(task.project_id) != claims.get("project_id"):
        raise HTTPException(status_code=404, detail="Task not found")
    project = await db.get(Project, task.project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")

    access = await task_access.resolve_task_access(
        db, task, actor.id, lock_membership=True
    )
    await task_access.assert_task_visible(
        db, task, actor.id, access=access, project=project
    )
    task_access.assert_annotation_write_allowed(task, access)
    task_access.assert_task_editable(task, actor.id, access=access)
    if not project.ai_interactive_enabled:
        raise HTTPException(
            status_code=403,
            detail={
                "reason": "interactive_ai_disabled",
                "message": "当前项目已关闭交互式智能建议。",
            },
        )
    context = _derive_task_context(task)
    if not context.startswith("annotate:"):
        raise HTTPException(
            status_code=403,
            detail={
                "reason": "proposal_review_forbidden",
                "message": "审核上下文禁止写入。",
            },
        )
    await _assert_lock_owned(db, task.id, actor.id, request)
    await _validate_video_scope(
        db,
        task,
        video_segment_id=payload.video_segment_id,
        frame_index=payload.frame_index,
    )

    inst = await _load_rpc_installation_state(
        db,
        project_id=project.id,
        project_data_type=project.data_type,
        installation_id=payload.installation_id,
        parse_ui=True,
    )
    if (
        inst is None
        or inst.status != "active"
        or not inst.enabled_for_project
        or inst.revision != payload.installation_revision
        or inst.ui is None
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "reason": "installation_unavailable",
                "message": "插件已停用、撤权或版本变更，提案不可提交。",
            },
        )
    panel = next((p for p in inst.ui.panels if p.id == payload.panel_id), None)
    if (
        panel is None
        or context not in panel.contexts
        or payload.method not in panel.proposal_methods
    ):
        raise HTTPException(
            status_code=403,
            detail={
                "reason": "proposal_method_not_authorized",
                "message": "提案方法已不再获准。",
            },
        )

    if isinstance(payload.proposal, ProposalBundlePatchSelectedAttributesV1):
        patch = payload.proposal.patch
        header = if_match.strip() if if_match is not None else ""
        if not header:
            raise HTTPException(
                status_code=428,
                detail={
                    "reason": "if_match_required",
                    "message": "属性提案提交必须携带原始版本 If-Match 请求头。",
                },
            )
        try:
            header_ver = int(header.removeprefix('W/"').removesuffix('"'))
        except ValueError as exc:
            raise HTTPException(
                status_code=400, detail="Invalid If-Match format"
            ) from exc
        if header_ver != patch.expected_version:
            raise HTTPException(
                status_code=409,
                detail={
                    "reason": "version_mismatch",
                    "message": "If-Match 版本与提案原始版本不一致。",
                },
            )
        try:
            target_id = uuid.UUID(patch.annotation_id)
        except ValueError as exc:
            raise HTTPException(
                status_code=422, detail="Invalid annotation_id"
            ) from exc
        existing = (
            await db.execute(
                select(annotation_row)
                .where(annotation_row.id == target_id)
                .with_for_update()
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
        validate_annotation_update_preconditions(
            existing,
            task_id=task.id,
            fields={"attributes": patch.attributes},
            if_match=header,
        )
        assert existing is not None
        if existing.is_locked:
            raise HTTPException(
                status_code=409,
                detail={"reason": "annotation_locked", "message": "目标标注已锁定。"},
            )
        if (
            payload.video_segment_id is not None
            and existing.video_segment_id != payload.video_segment_id
        ):
            raise HTTPException(
                status_code=404, detail="Annotation does not belong to this segment"
            )

        cleaned_patch = _validate_editable_attributes_for_label(
            project.label_config,
            class_name=existing.class_name,
            attributes=patch.attributes,
            require_declared_label=True,
        )
        before_attributes = dict(existing.attributes or {})
        after_attributes = {**before_attributes, **cleaned_patch}
        previous_version = existing.version

        try:
            updated = await _AnnotationMutationSqlAdapter(
                db,
                task=task,
                actor=actor,
                access=access,
                verified_mask_content=None,
            ).update(
                AnnotationUpdateCommand(
                    task_id=task.id,
                    annotation_id=existing.id,
                    actor_id=actor.id,
                    data=AnnotationUpdate(attributes=after_attributes),
                    if_match=header,
                    audit_origin=audit_origin_from_request(request),
                )
            )
        except AnnotationMutationError as exc:
            raise HTTPException(
                status_code=exc.status_code,
                detail=exc.detail,
                headers=exc.headers,
            ) from exc

        await AuditService.log(
            db,
            actor=actor,
            action=AuditAction.PLUGIN_UI_PROPOSAL_COMMIT,
            target_type="annotation",
            target_id=str(updated.id),
            origin=audit_origin_from_request(request),
            status_code=200,
            detail={
                "project_id": str(project.id),
                "task_id": str(task.id),
                "installation_id": str(payload.installation_id),
                "installation_revision": payload.installation_revision,
                "panel_id": payload.panel_id,
                "method": payload.method,
                "request_id": payload.proposal.request_id,
                "proposal_kind": "patch_selected_attributes",
                "previous_version": previous_version,
                "result_version": updated.version,
            },
        )
        request.state.audit_recorded = True
        await db.commit()
        return PluginUiProposalCommitResponse(
            kind="patch_selected_attributes",
            replayed=False,
            updated_annotation=AnnotationOut.model_validate(updated),
            before_attributes=before_attributes,
            after_attributes=after_attributes,
            previous_version=previous_version,
            result_version=updated.version,
        )

    assert isinstance(payload.proposal, ProposalBundleProposeCandidatesV1)
    by_id = {cand.id: cand for cand in payload.proposal.candidates}
    selected_ids = (
        list(payload.selected_candidate_ids)
        if payload.selected_candidate_ids is not None
        else [cand.id for cand in payload.proposal.candidates]
    )
    if not selected_ids or len(selected_ids) != len(set(selected_ids)):
        raise HTTPException(
            status_code=422,
            detail={
                "reason": "invalid_selected_candidates",
                "message": "所选候选列表不能为空或重复。",
            },
        )
    selected_candidates = []
    for cid in selected_ids:
        cand = by_id.get(cid)
        if cand is None:
            raise HTTPException(
                status_code=422,
                detail={
                    "reason": "unknown_candidate_id",
                    "message": f"候选 {cid!r} 不在本次提案中。",
                },
            )
        selected_candidates.append(cand)

    request_digest = acceptance_history.digest(
        {
            "task_id": str(task.id),
            "installation_id": str(payload.installation_id),
            "installation_revision": payload.installation_revision,
            "request_id": payload.proposal.request_id,
            "bundle_sha256": bundle_sha256,
            "selected_candidate_ids": selected_ids,
            "video_segment_id": (
                str(payload.video_segment_id) if payload.video_segment_id else None
            ),
            "frame_index": payload.frame_index,
        }
    )
    replayed = await acceptance_history.replay(
        db, task.id, actor.id, payload.idempotency_key, request_digest
    )
    if replayed is not None:
        resp = PluginUiProposalCommitResponse.model_validate(replayed)
        resp.replayed = True
        return resp

    prepared_rows: list[
        tuple[str, str, str, dict[str, Any], float | None, dict[str, Any]]
    ] = []
    for cand in selected_candidates:
        if isinstance(cand.geometry, ProposalCandidateNativeMaskRefV1):
            raise HTTPException(
                status_code=422,
                detail={
                    "reason": "proposal_unverified_mask_receipt",
                    "message": "原生 Mask 候选缺少平台签发凭据，已整体回滚。",
                },
            )
        cleaned_attrs = (
            _validate_editable_attributes_for_label(
                project.label_config,
                class_name=cand.label,
                attributes=cand.attributes,
                require_declared_label=True,
            )
            if cand.attributes
            else {}
        )
        if not cand.attributes:
            label_specs = _label_attribute_specs(project.label_config)
            if label_specs and cand.label not in label_specs:
                raise HTTPException(
                    status_code=422,
                    detail={
                        "reason": "proposal_unknown_label",
                        "message": f"候选类别 {cand.label!r} 未在项目标签配置中声明。",
                    },
                )
        eff_frame = (
            cand.frame_index if cand.frame_index is not None else payload.frame_index
        )
        ann_type, tool_unit_id, geom_dict = _candidate_to_annotation_geometry(
            cand.geometry, task=task, frame_index=eff_frame
        )
        if task.file_type == "video":
            await assert_video_annotation_write_scope(
                db,
                task=task,
                user=actor,
                segment_id=payload.video_segment_id,
                geometry=geom_dict,
            )
        prepared_rows.append(
            (
                cand.label,
                ann_type,
                tool_unit_id,
                geom_dict,
                float(cand.score) if cand.score is not None else None,
                cleaned_attrs,
            )
        )

    prediction = Prediction(
        id=uuid.uuid4(),
        task_id=task.id,
        project_id=project.id,
        ml_backend_id=payload.installation_id,
        model_version=f"{claims.get('plugin_id', 'plugin')}@{claims.get('plugin_version', '0')}"[
            :100
        ],
        tool_unit_id=prepared_rows[0][2],
        source=PLUGIN_PROPOSAL_PREDICTION_SOURCE,
        result={
            "request_id": payload.proposal.request_id,
            "source_revision": payload.proposal.source_revision,
            "method": payload.method,
            "installation_revision": payload.installation_revision,
            "candidate_ids": selected_ids,
        },
        created_at=datetime.now(timezone.utc),
    )
    db.add(prediction)
    await db.flush()

    created_annotations: list[Annotation] = []
    for class_name, ann_type, tool_unit_id, geom_dict, score, attrs in prepared_rows:
        ann = Annotation(
            id=uuid.uuid4(),
            task_id=task.id,
            project_id=project.id,
            video_segment_id=payload.video_segment_id,
            user_id=actor.id,
            source="ai",
            annotation_type=ann_type,
            tool_unit_id=tool_unit_id,
            class_name=class_name,
            geometry=geom_dict,
            confidence=score,
            parent_prediction_id=prediction.id,
            attributes=attrs,
            is_active=True,
            was_cancelled=False,
        )
        db.add(ann)
        created_annotations.append(ann)
    await db.flush()

    result_versions = {str(ann.id): ann.version for ann in created_annotations}
    restore_expires_at = (
        datetime.now(timezone.utc) + acceptance_history.SLICE_RESTORE_TTL
    ).isoformat()
    response_obj = PluginUiProposalCommitResponse(
        kind="propose_candidates",
        replayed=False,
        created_annotations=[
            AnnotationOut.model_validate(ann) for ann in created_annotations
        ],
        acceptance_key=payload.idempotency_key,
        result_versions=result_versions,
        restore_expires_at=restore_expires_at,
    )
    await acceptance_history.record(
        db,
        task,
        actor.id,
        key=payload.idempotency_key,
        request_digest=request_digest,
        prediction_id=prediction.id,
        annotations=created_annotations,
        video_segment_id=payload.video_segment_id,
        response=response_obj.model_dump(mode="json"),
    )
    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.PLUGIN_UI_PROPOSAL_COMMIT,
        target_type="task",
        target_id=str(task.id),
        origin=audit_origin_from_request(request),
        status_code=200,
        detail={
            "project_id": str(project.id),
            "installation_id": str(payload.installation_id),
            "installation_revision": payload.installation_revision,
            "panel_id": payload.panel_id,
            "method": payload.method,
            "request_id": payload.proposal.request_id,
            "proposal_kind": "propose_candidates",
            "created_count": len(created_annotations),
            "acceptance_key": payload.idempotency_key,
        },
    )
    request.state.audit_recorded = True
    await db.commit()
    return response_obj
