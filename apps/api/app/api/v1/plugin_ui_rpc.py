"""Project-scoped read-only plugin UI panel discovery and task-level RPC routes."""

from __future__ import annotations

import json
import uuid

from fastapi import APIRouter, Depends, Request
from fastapi.responses import Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.deps import (
    get_current_principal,
    get_current_user,
    get_db,
    project_access_for_path,
)
from app.modules.identity.contract import Principal
from app.schemas.plugin_ui import (
    PluginUiPanelsResponse,
    PluginUiProposalInvokeRequest,
    PluginUiProposalInvokeResponse,
    PluginUiRpcInvokeRequest,
    PluginUiRpcInvokeResponse,
)
from app.services.identity_contracts import IdentityActorFacts
from app.services.plugin_proposal_service import invoke_project_plugin_ui_proposal
from app.services.plugin_rpc_proxy import (
    invoke_project_plugin_ui_rpc,
    list_project_plugin_ui_panels,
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
    principal: Principal = Depends(get_current_principal),
    db: AsyncSession = Depends(get_db),
) -> Response:
    raw_len_hdr = request.headers.get("content-length")
    try:
        raw_body_len = int(raw_len_hdr) if raw_len_hdr else 0
    except ValueError:
        raw_body_len = 0
    result = await invoke_project_plugin_ui_rpc(
        db,
        project_id=project_id,
        installation_id=installation_id,
        method=method,
        payload=payload,
        request=request,
        actor_id=principal.actor_id,
        actor_role=principal.role,
        access=None,
        raw_body_len=raw_body_len,
    )
    body_obj = (
        result
        if isinstance(result, dict)
        else result.model_dump(mode="json", by_alias=True, exclude_none=True)
    )
    body_bytes = json.dumps(
        body_obj,
        ensure_ascii=False,
        allow_nan=False,
        separators=(",", ":"),
    ).encode("utf-8")
    return Response(
        content=body_bytes,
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
    raw_len_hdr = request.headers.get("content-length")
    try:
        raw_body_len = int(raw_len_hdr) if raw_len_hdr else 0
    except ValueError:
        raw_body_len = 0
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
