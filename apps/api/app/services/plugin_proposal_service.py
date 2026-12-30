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
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.application.annotation_mutation import (
    _AnnotationMutationSqlAdapter,
    validate_annotation_update_preconditions,
)
from app.config import settings
from app.core.edition_guard import parse_optional_task_lock_token
from app.db.models.annotation import Annotation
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
    lock_annotation_rows_for_core_read,
    lock_task_for_core_read,
)
from app.services.plugin_annotation_schema import ProposalTools, plugin_label_schema
from app.services.project_access import lock_current_project_access
from app.services.dataset_source_access import key_authority
from app.services.video_tracks import resolve_track_at_frame
from app.services.ai_mask_receipt import AiMaskReceiptError, verify_ai_mask_receipt
from app.services.annotation_evidence import record_annotation_actor
from app.services.labeling_annotation_statistics import update_annotation_statistics
from app.services.plugin_rpc_proxy import (
    _annotation_frame_index_from_geom,
    _derive_task_context,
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
    if not token.isascii() or len(parts) != 3 or parts[0] != "v1":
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
    if type(exp) is not int or exp <= int(time.time()):
        raise HTTPException(
            status_code=409,
            detail={
                "reason": "proposal_expired",
                "message": "提案已过期，请重新生成。",
            },
        )
    return claims


def _validate_proposal_bundle_against_task(
    bundle: ProposalBundleV1,
    *,
    project: Project,
    task: Task,
    selected_annotation: Annotation | None,
    frame_index: int | None = None,
    native_ref: ProposalCandidateNativeMaskRefV1 | None = None,
) -> None:
    tools = ProposalTools(project)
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
        tools.validate(
            selected_annotation.tool_unit_id,
            selected_annotation.class_name,
            bundle.patch.attributes,
            existing=selected_annotation.attributes,
        )
        return

    for candidate in bundle.candidates:
        if candidate.frame_index is not None and candidate.frame_index != frame_index:
            raise HTTPException(422, detail={"reason": "proposal_invalid_frame_index"})
        native_mask = isinstance(candidate.geometry, ProposalCandidateNativeMaskRefV1)
        if native_mask:
            if candidate.geometry != native_ref:
                raise HTTPException(
                    422, detail={"reason": "proposal_unverified_mask_receipt"}
                )
            native_ref = None
        unit = (
            "bbox"
            if isinstance(candidate.geometry, ProposalCandidateBboxV1)
            else "region"
        )
        tools.validate(
            unit,
            candidate.label,
            candidate.attributes,
            video_mode=("track" if native_mask else "box")
            if task.file_type == "video"
            else None,
        )


def _native_reference(
    receipt, *, task_id, frame_index, segment_id, actor_id, installation_id, request_id
):
    if receipt is None:
        return None
    try:
        claims = verify_ai_mask_receipt(receipt)
    except AiMaskReceiptError as exc:
        raise HTTPException(422, detail={"reason": exc.reason}) from exc
    if (
        claims.get("task_id") != str(task_id)
        or claims.get("frame_index") != frame_index
        or (claims.get("accept_target") or {}).get("mode") != "create"
        or claims.get("prompt_source")
    ):
        raise HTTPException(422, detail={"reason": "proposal_unverified_mask_receipt"})
    digest = _canonical_digest(
        [receipt, str(actor_id), str(installation_id), str(segment_id), request_id]
    )
    return ProposalCandidateNativeMaskRefV1(
        type="native_mask_ref",
        candidate_id=claims["candidate_id"],
        acceptance_receipt=hmac.new(
            _proposal_hmac_key(), digest.encode(), hashlib.sha256
        ).hexdigest(),
    )


async def _proposal_scope(
    db, *, project_id, task_id, actor, request, payload, write=False
):
    actor, project, access = await lock_current_project_access(
        db, actor_id=actor.id, project_id=project_id
    )
    key_id = getattr(request.state, "api_key_id", None)
    revisions = [
        await key_authority(db, actor, key_id, scope)
        for scope in ("tasks:write", "annotations:write")
    ]
    task = await lock_task_for_core_read(
        db,
        task_id,
        project_id=project_id,
        lock_mode="update" if write else "share",
        populate_existing=True,
    )
    if task is None:
        raise HTTPException(404, detail="Task not found")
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
    if task.file_type == "video":
        if payload.frame_index is None:
            raise HTTPException(422, detail={"reason": "video_frame_required"})
        await assert_video_annotation_write_scope(
            db,
            task=task,
            user=actor,
            segment_id=payload.video_segment_id,
            geometry=None,
        )
    fingerprint = _canonical_digest(
        [
            str(task.id),
            str(task.batch_id),
            str(task.assignee_id),
            str(task.assigned_at),
            task.status,
            task.file_type,
            str(task.dataset_item_id),
            task.media_source_generation,
            task.media_source_drifted,
            project.tool_bindings,
            str(key_id),
            revisions,
            access.project_role,
        ]
    )
    return project, task, access, context, fingerprint


async def _selected_annotation(db, task, payload, annotation_id, version):
    if annotation_id is None and version is None:
        return None
    if annotation_id is None or version is None:
        raise HTTPException(
            422, detail={"reason": "proposal_selection_version_required"}
        )
    rows = await lock_annotation_rows_for_core_read(
        db,
        [uuid.UUID(str(annotation_id))],
        task_id=task.id,
        lock_mode="share",
        populate_existing=True,
    )
    if not rows or not rows[0].is_active or rows[0].was_cancelled:
        raise HTTPException(404, detail={"reason": "annotation_not_found"})
    row = rows[0]
    if row.video_segment_id != payload.video_segment_id:
        raise HTTPException(404, detail={"reason": "annotation_not_in_segment"})
    if row.version != version:
        raise HTTPException(
            409, detail={"reason": "version_mismatch", "current_version": row.version}
        )
    if task.file_type == "video":
        geometry = row.geometry
        visible = (
            resolve_track_at_frame(geometry, payload.frame_index) is not None
            if "keyframes" in geometry
            else _annotation_frame_index_from_geom(geometry) == payload.frame_index
        )
        if not visible:
            raise HTTPException(409, detail={"reason": "annotation_not_in_frame"})
    return row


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

    scope_args = dict(
        project_id=project_id,
        task_id=payload.task_id,
        actor=actor,
        request=request,
        payload=payload,
    )
    project, task, _, context, scope = await _proposal_scope(db, **scope_args)

    inst = await _load_rpc_installation_state(
        db,
        project_id=project_id,
        project_data_type=project.data_type,
        installation_id=installation_id,
        parse_ui=True,
    )
    if (
        inst is None
        or inst.execution_mode == "direct"
        or inst.status != "active"
        or not inst.enabled_for_project
    ):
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
    if topo_manifest is None:
        raise HTTPException(409, detail={"reason": "installation_unavailable"})
    inst_plugin_id = topo_manifest.plugin_id
    inst_plugin_version = topo_manifest.version
    inst_artifact = str(
        topo_manifest.artifact or f"{inst_plugin_id}@{inst_plugin_version}"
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

    selected_ann = await _selected_annotation(
        db,
        task,
        payload,
        payload.selected_annotation_id,
        payload.selected_annotation_version,
    )
    native_args = dict(
        task_id=task.id,
        frame_index=payload.frame_index,
        segment_id=payload.video_segment_id,
        actor_id=actor.id,
        installation_id=installation_id,
        request_id=payload.request_id,
    )
    native_ref = _native_reference(payload.native_mask_receipt, **native_args)
    rows = (
        await db.execute(
            select(annotation_row, func.count().over())
            .where(
                annotation_row.task_id == task.id,
                annotation_row.is_active.is_(True),
                annotation_row.was_cancelled.is_(False),
                annotation_row.video_segment_id == payload.video_segment_id,
            )
            .order_by(annotation_row.created_at, annotation_row.id)
            .limit(200)
        )
    ).all()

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
            "label_schema": plugin_label_schema(
                project, unit=selected_ann.tool_unit_id if selected_ann else None
            ),
        },
        "selection": {
            **({"native_mask": native_ref.model_dump()} if native_ref else {}),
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
                for row, _ in rows
            ],
            "total_task_annotations": rows[0][1] if rows else 0,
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

    await db.commit()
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

    project, task, _, context, fresh_scope = await _proposal_scope(db, **scope_args)
    if fresh_scope != scope:
        raise HTTPException(409, detail={"reason": "proposal_scope_changed"})
    selected_ann = await _selected_annotation(
        db,
        task,
        payload,
        payload.selected_annotation_id,
        payload.selected_annotation_version,
    )
    _validate_proposal_bundle_against_task(
        proposal,
        project=project,
        task=task,
        selected_annotation=selected_ann,
        frame_index=payload.frame_index,
        native_ref=_native_reference(payload.native_mask_receipt, **native_args),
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
        or post_inst.execution_mode == "direct"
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
            "scope": scope,
            "frame_index": payload.frame_index,
            "segment_id": str(payload.video_segment_id),
            "selection_id": str(payload.selected_annotation_id)
            if payload.selected_annotation_id
            else None,
            "selection_version": payload.selected_annotation_version,
            "native_ref": native_ref.model_dump() if native_ref else None,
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


async def _accept_native(db, task, actor, access, request, payload, candidate):
    from app.services.ai_mask_accept import AiMaskAcceptError, accept_ai_mask_candidate
    from app.services.content_snapshot import ContentError
    from app.services.dataset_content import content_http_error
    from app.services.labeling_prediction_contract import ApplyPredictionResultError
    from app.services.managed_image_inference import managed_inference_http_error
    from app.services.raster_mask_storage import RasterMaskContractError

    data = payload.native_mask
    ref = _native_reference(
        data.candidate.receipt,
        task_id=task.id,
        frame_index=payload.frame_index,
        segment_id=payload.video_segment_id,
        actor_id=actor.id,
        installation_id=payload.installation_id,
        request_id=payload.proposal.request_id,
    )
    if (
        candidate.geometry != ref
        or data.class_name != candidate.label
        or data.target.mode != "create"
        or data.target.frame_index != payload.frame_index
        or data.video_segment_id != payload.video_segment_id
        or data.candidate.candidate.candidate_id != ref.candidate_id
    ):
        raise HTTPException(422, detail={"reason": "proposal_unverified_mask_receipt"})
    original = getattr(request.state, "original_native_acceptance", None)
    try:
        result = await accept_ai_mask_candidate(
            db,
            task_id=task.id,
            data=data,
            current_user=actor,
            request=request,
            expected_version=None,
            access=access,
            proposal_attributes=candidate.attributes,
        )
        if result.replayed:
            raise HTTPException(409, detail={"reason": "native_mask_already_accepted"})
        if original is not None:
            from app.services.managed_native_inference import validate_native_receipt

            await validate_native_receipt(
                db, task.id, task.project_id, original, actor_id=actor.id, data=data
            )
        return result
    except ContentError as exc:
        raise (
            managed_inference_http_error(exc)
            if original is not None
            else content_http_error(exc)
        ) from exc
    except (
        AiMaskAcceptError,
        ApplyPredictionResultError,
        RasterMaskContractError,
    ) as exc:
        raise HTTPException(exc.status_code, detail=exc.detail) from exc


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
        or claims.get("frame_index") != payload.frame_index
        or claims.get("segment_id") != str(payload.video_segment_id)
    ):
        raise HTTPException(
            status_code=403,
            detail={
                "reason": "proposal_provenance_mismatch",
                "message": "提案内容或上下文与平台签发凭据不匹配，已拒绝写入。",
            },
        )

    project, task, access, context, scope = await _proposal_scope(
        db,
        project_id=uuid.UUID(claims["project_id"]),
        task_id=task_id,
        actor=actor,
        request=request,
        payload=payload,
        write=True,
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
        or inst.execution_mode == "direct"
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

    request_digest = acceptance_history.digest(
        {
            "proposal_token": payload.proposal_token,
            "selected_candidate_ids": payload.selected_candidate_ids,
            "if_match": if_match,
            "native_mask": payload.native_mask.model_dump(mode="json")
            if payload.native_mask
            else None,
        }
    )
    replayed = await acceptance_history.replay(
        db, task.id, actor.id, payload.idempotency_key, request_digest
    )
    if replayed is not None:
        return PluginUiProposalCommitResponse.model_validate(replayed).model_copy(
            update={"replayed": True}
        )
    if claims.get("scope") != scope:
        raise HTTPException(409, detail={"reason": "proposal_scope_changed"})
    existing = await _selected_annotation(
        db, task, payload, claims["selection_id"], claims["selection_version"]
    )
    native_ref = (
        ProposalCandidateNativeMaskRefV1.model_validate(claims["native_ref"])
        if claims["native_ref"]
        else None
    )
    _validate_proposal_bundle_against_task(
        payload.proposal,
        project=project,
        task=task,
        selected_annotation=existing,
        frame_index=payload.frame_index,
        native_ref=native_ref,
    )
    if isinstance(payload.proposal, ProposalBundlePatchSelectedAttributesV1):
        if (
            payload.selected_candidate_ids is not None
            or payload.native_mask is not None
        ):
            raise HTTPException(
                422, detail={"reason": "unexpected_candidate_selection"}
            )
        assert existing is not None
        patch = payload.proposal.patch
        header = if_match.strip() if if_match else ""
        if not header:
            raise HTTPException(428, detail={"reason": "if_match_required"})
        validate_annotation_update_preconditions(
            existing,
            task_id=task.id,
            fields={"attributes": patch.attributes},
            if_match=header,
        )
        before_attributes = dict(existing.attributes or {})
        after_attributes = {**before_attributes, **patch.attributes}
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

        response = PluginUiProposalCommitResponse(
            kind="patch_selected_attributes",
            updated_annotation=updated,
            before_attributes=before_attributes,
            after_attributes=updated.attributes,
            previous_version=previous_version,
            result_version=updated.version,
        )
        stored = await db.scalar(
            text(
                "SELECT yoao_labeling_v1.record_plugin_attribute_receipt("
                ":task, :actor, :annotation, :key, :digest, CAST(:response AS jsonb))"
            ),
            {
                "task": task.id,
                "actor": actor.id,
                "annotation": updated.id,
                "key": acceptance_history.ledger_key(payload.idempotency_key),
                "digest": request_digest,
                "response": response.model_dump_json(),
            },
        )
        if not stored:
            raise HTTPException(409, detail={"reason": "idempotency_conflict"})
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
        return response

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

    mask = next(
        (
            c
            for c in selected_candidates
            if isinstance(c.geometry, ProposalCandidateNativeMaskRefV1)
        ),
        None,
    )
    if (mask is None) != (payload.native_mask is None):
        raise HTTPException(422, detail={"reason": "proposal_unverified_mask_receipt"})
    prediction_id = None
    ids = []
    shapes = []
    for candidate in selected_candidates:
        if isinstance(candidate.geometry, ProposalCandidateNativeMaskRefV1):
            accepted = await _accept_native(
                db, task, actor, access, request, payload, candidate
            )
            ids.append(accepted.annotation.id)
            prediction_id = accepted.prediction.id
            continue
        _, unit, geometry = _candidate_to_annotation_geometry(
            candidate.geometry, task=task, frame_index=payload.frame_index
        )
        annotation_id = uuid.uuid4()
        ids.append(annotation_id)
        shapes.append(
            {
                "id": str(annotation_id),
                "unit": unit,
                "label": candidate.label,
                "geometry": geometry,
                "score": candidate.score,
                "attributes": candidate.attributes,
            }
        )
    if shapes:
        provenance = {
            "request_id": payload.proposal.request_id,
            "source_revision": payload.proposal.source_revision,
            "method": payload.method,
            "installation_revision": payload.installation_revision,
            "candidate_ids": selected_ids,
        }
        prediction_id = await db.scalar(
            text(
                "SELECT yoao_labeling_v1.accept_plugin_vectors("
                ":task, :project, :actor, :segment, :backend, :model, CAST(:provenance AS jsonb), CAST(:shapes AS jsonb), :native)"
            ),
            {
                "task": task.id,
                "project": project.id,
                "actor": actor.id,
                "segment": payload.video_segment_id,
                "backend": payload.installation_id,
                "model": f"{claims['plugin_id']}@{claims['plugin_version']}"[:100],
                "provenance": json.dumps(provenance),
                "shapes": json.dumps(shapes, allow_nan=False),
                "native": prediction_id,
            },
        )
        await record_annotation_actor(db, task, actor.id, lock=False)
        await update_annotation_statistics(db, task.id)
        await TaskLockService(db).heartbeat(task.id, actor.id)
    rows = await db.scalars(select(annotation_row).where(annotation_row.id.in_(ids)))
    by_annotation_id = {row.id: row for row in rows}
    created_annotations = [by_annotation_id[annotation_id] for annotation_id in ids]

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
        prediction_id=prediction_id,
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
