"""Project-scoped read-only plugin UI panel discovery and task-level RPC routes."""

from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, Request
from fastapi.responses import Response
from fastapi.security import HTTPAuthorizationCredentials
from sqlalchemy.ext.asyncio import AsyncSession

from app.deps import (
    bearer_scheme,
    get_current_principal,
    get_current_user,
    get_db,
    project_access_for_path,
    request_identity_gateway,
)
from app.schemas.plugin_ui import (
    PluginUiPanelsResponse,
    PluginUiProposalInvokeRequest,
    PluginUiProposalInvokeResponse,
    PluginUiRpcInvokeRequest,
    PluginUiRpcInvokeResponse,
)
from app.services.identity_contracts import IdentityActorFacts
from app.services.identity_gateway import IdentityGateway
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
