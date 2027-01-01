"""Project-scoped read-only plugin UI panel discovery and task-level RPC routes."""

from __future__ import annotations

from typing import Literal
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import Response
from fastapi.security import HTTPAuthorizationCredentials
from sqlalchemy.ext.asyncio import AsyncSession

from app.deps import (
    bearer_scheme,
    get_current_principal,
    get_current_user,
    get_db,
    get_prediction_input_session_factory,
    project_access_for_path,
    request_identity_gateway,
)
from app.schemas.plugin_ui import (
    PluginUiImageAnalysisRequest,
    PluginUiImageAnalysisResponse,
    PluginUiPanelsResponse,
    PluginUiProposalInvokeRequest,
    PluginUiProposalInvokeResponse,
    PluginUiRpcInvokeRequest,
    PluginUiRpcInvokeResponse,
    PluginUiTaskSummaryRequest,
    PluginUiTaskSummaryResponse,
)
from app.services.audit import AuditAction, AuditService
from app.services.identity_contracts import IdentityActorFacts
from app.services.identity_gateway import IdentityGateway
from app.services.project_access import get_workspace_project
from app.services.managed_plugin_panels import require_managed_panels
from app.services.plugin_image_analysis import invoke_project_plugin_image_analysis
from app.services.plugin_proposal_service import invoke_project_plugin_ui_proposal
from app.services.plugin_rpc_proxy import (
    _load_rpc_installation_state,
    invoke_project_plugin_ui_rpc,
    list_project_plugin_ui_panels,
    read_project_plugin_task_summary,
)
from app.services.workbench_plugin_service import (
    is_sandbox_enabled_for_target,
    load_authorized_workbench_script,
)
from yoao_server_core.workspace.access import ProjectAccess

router = APIRouter()


@router.get(
    "/projects/{project_id}/plugin-ui/panels",
    response_model=PluginUiPanelsResponse,
    summary="List authorized read-only plugin UI panels available in a project",
)
async def get_project_plugin_ui_panels(
    project_id: uuid.UUID,
    _access: ProjectAccess = Depends(project_access_for_path),
    db: AsyncSession = Depends(get_db),
) -> PluginUiPanelsResponse:
    return await list_project_plugin_ui_panels(db, project_id)


async def _rpc_caller(
    request: Request,
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    db: AsyncSession = Depends(get_db, scope="function"),
    identity: IdentityGateway = Depends(request_identity_gateway),
) -> tuple[AsyncSession, uuid.UUID]:
    principal = await get_current_principal(
        request=request, credentials=credentials, db=db, identity=identity
    )
    return db, principal.actor_id


@router.post(
    "/projects/{project_id}/plugins/{installation_id}/rpc/{method}",
    response_model=PluginUiRpcInvokeResponse,
    summary="Invoke a read-only plugin UI RPC method for a visible task",
)
async def post_project_plugin_ui_rpc(
    project_id: uuid.UUID,
    installation_id: uuid.UUID,
    method: str,
    payload: PluginUiRpcInvokeRequest,
    request: Request,
    caller: tuple[AsyncSession, uuid.UUID] = Depends(_rpc_caller),
) -> Response:
    db, actor_id = caller
    result = await invoke_project_plugin_ui_rpc(
        db,
        project_id=project_id,
        installation_id=installation_id,
        method=method,
        payload=payload,
        request=request,
        actor_id=actor_id,
        raw_body_len=len(await request.body()),
    )
    return Response(
        content=result.model_dump_json(by_alias=True, exclude_none=True),
        status_code=200,
        media_type="application/json",
    )


@router.post(
    "/projects/{project_id}/plugins/{installation_id}/proposals/{method}",
    response_model=PluginUiProposalInvokeResponse,
    summary="Invoke a plugin write-proposal method for an editable annotate task without writing DB",
)
async def post_project_plugin_ui_proposal(
    project_id: uuid.UUID,
    installation_id: uuid.UUID,
    method: str,
    payload: PluginUiProposalInvokeRequest,
    request: Request,
    current_user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> PluginUiProposalInvokeResponse:
    raw_body_len = len(await request.body())
    return await invoke_project_plugin_ui_proposal(
        db,
        project_id=project_id,
        installation_id=installation_id,
        method=method,
        payload=payload,
        request=request,
        actor=current_user,
        raw_body_len=raw_body_len,
    )


@router.post(
    "/projects/{project_id}/plugins/{installation_id}/image-analysis/{method}",
    response_model=PluginUiImageAnalysisResponse,
    response_model_exclude_none=True,
    summary="Invoke a user-initiated read-only image analysis method returning a bounded 2D heatmap",
)
async def post_project_plugin_image_analysis(
    project_id: uuid.UUID,
    installation_id: uuid.UUID,
    method: str,
    payload: PluginUiImageAnalysisRequest,
    request: Request,
    current_user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    input_session_factory=Depends(get_prediction_input_session_factory),
) -> PluginUiImageAnalysisResponse:
    raw_body_len = len(await request.body())
    return await invoke_project_plugin_image_analysis(
        db,
        project_id=project_id,
        installation_id=installation_id,
        method=method,
        payload=payload,
        request=request,
        actor=current_user,
        raw_body_len=raw_body_len,
        input_session_factory=input_session_factory,
    )


@router.post(
    "/projects/{project_id}/plugins/{installation_id}/summary",
    response_model=PluginUiTaskSummaryResponse,
    response_model_exclude_none=True,
    summary="Fetch an authorized field-filtered task summary for a pure-frontend sandbox panel",
)
async def post_project_plugin_ui_summary(
    project_id: uuid.UUID,
    installation_id: uuid.UUID,
    payload: PluginUiTaskSummaryRequest,
    request: Request,
    caller: tuple[AsyncSession, uuid.UUID] = Depends(_rpc_caller),
) -> PluginUiTaskSummaryResponse:
    db, actor_id = caller
    summary = await read_project_plugin_task_summary(
        db,
        project_id=project_id,
        installation_id=installation_id,
        payload=payload,
        request=request,
        actor_id=actor_id,
    )
    await db.commit()
    return summary


@router.get(
    "/projects/{project_id}/plugins/{installation_id}/panels/{panel_id}/script",
    summary="Deliver verified prebuilt panel.worker.js bytes for an active authorized sandbox panel",
)
async def get_project_plugin_ui_script(
    project_id: uuid.UUID,
    installation_id: uuid.UUID,
    panel_id: str,
    request: Request,
    installation_revision: int = Query(..., ge=1),
    target: Literal["web", "desktop"] = Query("web"),
    _access: ProjectAccess = Depends(project_access_for_path),
    current_user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> Response:
    project = await get_workspace_project(db, project_id=project_id)
    if project is None:
        raise HTTPException(404, detail="项目不存在。")
    state = await _load_rpc_installation_state(
        db,
        project_id=project_id,
        installation_id=installation_id,
        project_data_type=project.data_type,
        parse_ui=True,
    )
    if state is None:
        _media_type, sha256, script_bytes = await load_authorized_workbench_script(
            db,
            project_id=project_id,
            installation_id=installation_id,
            installation_revision=installation_revision,
            panel_id=panel_id,
            target=target,
        )
        target_type = "workbench_plugin_installation"
    else:
        if not is_sandbox_enabled_for_target(target):
            raise HTTPException(403, detail="当前端未启用沙箱面板。")
        if (
            not state.enabled_for_project
            or not state.parsed
            or state.status != "active"
            or not state.ui
        ):
            raise HTTPException(403, detail="该推理安装未启用或未授权给当前项目。")
        if state.revision != installation_revision:
            raise HTTPException(409, detail="面板修订已变化，请刷新后重试。")
        panel = next((p for p in state.ui.panels if p.id == panel_id), None)
        if not panel or not panel.sandbox or target not in panel.sandbox.targets:
            raise HTTPException(403, detail="当前端没有获准的面板脚本。")
        sha256 = panel.sandbox.sha256
        script_bytes = await require_managed_panels(db, state.parsed, panel_id=panel_id)
        target_type = "ml_plugin_installation"
    await AuditService.log(
        db,
        actor=current_user,
        action=AuditAction.PLUGIN_UI_SCRIPT_LOAD,
        target_type=target_type,
        target_id=str(installation_id),
        detail={
            "project_id": str(project_id),
            "installation_revision": installation_revision,
            "panel_id": panel_id,
            "target": target,
            "sha256": sha256,
        },
        request=request,
    )
    await db.commit()
    return Response(
        content=script_bytes,
        status_code=200,
        media_type="text/plain; charset=utf-8",
        headers={
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
            "X-Plugin-Script-SHA256": sha256,
        },
    )
