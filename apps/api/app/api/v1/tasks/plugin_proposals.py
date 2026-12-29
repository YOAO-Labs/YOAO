"""Labeling-owned atomic commit endpoint for user-confirmed plugin proposals."""

from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, Header, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.deps import get_current_user, get_db
from app.schemas.plugin_ui import (
    PluginUiProposalCommitRequest,
    PluginUiProposalCommitResponse,
)
from app.services.identity_contracts import IdentityActorFacts
from app.services.plugin_proposal_service import commit_task_plugin_proposal

router = APIRouter()


@router.post(
    "/{task_id}/plugin-proposals/commit",
    response_model=PluginUiProposalCommitResponse,
    summary="Atomically commit a user-confirmed plugin proposal under Labeling transaction and version checks",
)
async def post_task_plugin_proposal_commit(
    task_id: uuid.UUID,
    payload: PluginUiProposalCommitRequest,
    request: Request,
    current_user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    if_match: str | None = Header(default=None, alias="If-Match"),
) -> PluginUiProposalCommitResponse:
    return await commit_task_plugin_proposal(
        db,
        task_id=task_id,
        payload=payload,
        request=request,
        actor=current_user,
        if_match=if_match,
    )
