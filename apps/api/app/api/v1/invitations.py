"""Public invitation proof and authenticated acceptance HTTP endpoints."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.edition_guard import require_team_edition
from app.deps import get_current_user, get_db
from app.schemas.invitation import (
    AcceptInvitationRequest,
    AcceptInvitationResponse,
    InvitationResolve,
    RegisterRequest,
    RegisterResponse,
)
from app.services.identity_contracts import IdentityActorFacts
from app.services.invitation_service import (
    accept_invitation_direct,
    register_via_invitation_direct,
    resolve_invitation_direct,
)

router = APIRouter(dependencies=[Depends(require_team_edition)])


@router.get("/invitations/{token}", response_model=InvitationResolve)
async def resolve_invitation(
    token: str,
    db: AsyncSession = Depends(get_db),
):
    return await resolve_invitation_direct(db, token)


@router.post("/register", response_model=RegisterResponse, status_code=201)
async def register_via_invitation(
    payload: RegisterRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    return await register_via_invitation_direct(db, payload, request)


@router.post("/invitations/accept", response_model=AcceptInvitationResponse)
async def accept_invitation_for_existing_user(
    payload: AcceptInvitationRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(get_current_user),
):
    """Explicitly attach the matching account without changing its platform role."""
    return await accept_invitation_direct(db, actor, payload, request)
