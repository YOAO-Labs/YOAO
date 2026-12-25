"""Invitation management HTTP endpoints."""

from __future__ import annotations

import csv
import io
import json
import uuid
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, Depends, Query, Request, status
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.edition_guard import require_team_edition
from app.db.enums import UserRole
from app.deps import get_db, require_roles
from app.schemas.invitation import InvitationOut, InvitationResendResponse
from app.schemas.management import (
    InvitationPage,
    InvitationSendEmailResponse,
    InvitationStats,
)
from app.services.audit import export_metadata_header
from app.services.csv_export import csv_literal
from app.services.identity_contracts import IdentityActorFacts
from app.services.invitation_service import (
    export_invitations_direct,
    invitation_stats_direct,
    list_invitations_direct,
    query_invitations_direct,
    resend_invitation_direct,
    revoke_invitation_direct,
    send_invitation_email_direct,
)

router = APIRouter(dependencies=[Depends(require_team_edition)])
_StatusFilter = Literal["pending", "accepted", "expired", "revoked", "all"]
_ScopeFilter = Literal["me", "all"]


@router.get("", response_model=list[InvitationOut])
async def list_invitations(
    status_filter: _StatusFilter = Query("all", alias="status"),
    scope: _ScopeFilter = Query("me"),
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(
        require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)
    ),
):
    return await list_invitations_direct(
        db, actor, status_filter=status_filter, scope=scope
    )


@router.get("/query", response_model=InvitationPage)
async def query_invitations(
    limit: int = Query(50, ge=1, le=500),
    cursor: str | None = Query(default=None),
    include_total: bool | None = Query(default=None),
    status_filter: _StatusFilter = Query("all", alias="status"),
    scope: _ScopeFilter = Query("me"),
    project_id: uuid.UUID | None = Query(None),
    role: str | None = Query(None),
    email: str | None = Query(None, max_length=255),
    search: str | None = Query(None, max_length=255),
    created_from: datetime | None = Query(None),
    created_to: datetime | None = Query(None),
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(
        require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)
    ),
):
    return await query_invitations_direct(
        db,
        actor,
        limit=limit,
        cursor=cursor,
        include_total=include_total,
        status_filter=status_filter,
        scope=scope,
        project_id=project_id,
        role=role,
        email=email,
        search=search,
        created_from=created_from,
        created_to=created_to,
    )


@router.get("/stats", response_model=InvitationStats)
async def invitation_stats_endpoint(
    status_filter: _StatusFilter = Query("all", alias="status"),
    scope: _ScopeFilter = Query("me"),
    project_id: uuid.UUID | None = Query(None),
    role: str | None = Query(None),
    email: str | None = Query(None, max_length=255),
    search: str | None = Query(None, max_length=255),
    created_from: datetime | None = Query(None),
    created_to: datetime | None = Query(None),
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(
        require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)
    ),
):
    return await invitation_stats_direct(
        db,
        actor,
        status_filter=status_filter,
        scope=scope,
        project_id=project_id,
        role=role,
        email=email,
        search=search,
        created_from=created_from,
        created_to=created_to,
    )


@router.get("/export")
async def export_invitations(
    request: Request,
    format: Literal["csv", "json"] = Query("csv"),
    status_filter: _StatusFilter = Query("all", alias="status"),
    scope: _ScopeFilter = Query("me"),
    project_id: uuid.UUID | None = Query(None),
    role: str | None = Query(None),
    email: str | None = Query(None, max_length=255),
    search: str | None = Query(None, max_length=255),
    created_from: datetime | None = Query(None),
    created_to: datetime | None = Query(None),
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(
        require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)
    ),
):
    items = await export_invitations_direct(
        db,
        actor,
        request,
        fmt=format,
        status_filter=status_filter,
        scope=scope,
        project_id=project_id,
        role=role,
        email=email,
        search=search,
        created_from=created_from,
        created_to=created_to,
    )
    if format == "json":
        body = json.dumps(
            {
                "_export_meta": {
                    "exported_by": actor.email,
                    "exported_at": datetime.now(timezone.utc).isoformat(),
                    "count": len(items),
                },
                "invitations": [item.model_dump(mode="json") for item in items],
            },
            ensure_ascii=False,
            indent=2,
        )
        return StreamingResponse(
            iter([body]),
            media_type="application/json; charset=utf-8",
            headers={"Content-Disposition": 'attachment; filename="invitations.json"'},
        )

    buf = io.StringIO()
    buf.write("\ufeff")
    buf.write(export_metadata_header(actor=actor, fmt="csv", request=request))
    writer = csv.writer(buf)
    writer.writerow(
        [
            "id",
            "email",
            "role",
            "group_name",
            "project_id",
            "project_name",
            "status",
            "expires_at",
            "invited_by",
            "invited_by_name",
            "accepted_at",
            "revoked_at",
            "created_at",
        ]
    )
    for item in items:
        writer.writerow(
            [
                str(item.id),
                csv_literal(item.email),
                item.role,
                csv_literal(item.group_name or ""),
                str(item.project_id) if item.project_id else "",
                csv_literal(item.project_name or ""),
                item.status,
                item.expires_at.isoformat(),
                str(item.invited_by),
                csv_literal(item.invited_by_name or ""),
                item.accepted_at.isoformat() if item.accepted_at else "",
                item.revoked_at.isoformat() if item.revoked_at else "",
                item.created_at.isoformat(),
            ]
        )
    return StreamingResponse(
        iter([buf.getvalue()]),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="invitations.csv"'},
    )


@router.delete("/{invitation_id}", status_code=status.HTTP_204_NO_CONTENT)
async def revoke_invitation(
    invitation_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(
        require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)
    ),
):
    await revoke_invitation_direct(db, actor, invitation_id, request)


@router.post("/{invitation_id}/resend", response_model=InvitationResendResponse)
async def resend_invitation(
    invitation_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(
        require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)
    ),
):
    return await resend_invitation_direct(db, actor, invitation_id, request)


@router.post("/{invitation_id}/send-email", response_model=InvitationSendEmailResponse)
async def send_invitation_email_endpoint(
    invitation_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(
        require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)
    ),
):
    return await send_invitation_email_direct(db, actor, invitation_id, request)
