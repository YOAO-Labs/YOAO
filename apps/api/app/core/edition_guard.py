"""Edition-aware operation guards and optional task-lock request header parsers."""

from __future__ import annotations

import uuid

from fastapi import HTTPException, Request, status

from app.config import settings

TASK_LOCK_TOKEN_HEADER = "X-Task-Lock-Token"
TASK_EXPECTED_VERSION_HEADER = "X-Task-Expected-Version"


def is_personal_edition_active() -> bool:
    return settings.yoao_edition == "personal"


def require_team_edition() -> None:
    """Reject team-only operations when running in personal edition."""
    if settings.yoao_edition == "personal":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={
                "reason": "team_edition_required",
                "message": "个人版未启用该团队协作功能",
            },
        )


def parse_optional_task_lock_token(request: Request) -> uuid.UUID | None:
    """Parse an optional fencing token sent by a workbench editing window."""
    raw = request.headers.get(TASK_LOCK_TOKEN_HEADER)
    if raw is None or not raw.strip():
        return None
    try:
        return uuid.UUID(raw.strip())
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"reason": "invalid_task_lock_token"},
        ) from exc


def parse_optional_expected_task_version(request: Request) -> int | None:
    """Parse an optional expected task revision sent by a workbench client."""
    raw = request.headers.get(TASK_EXPECTED_VERSION_HEADER)
    if raw is None or not raw.strip():
        return None
    try:
        value = int(raw.strip())
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"reason": "invalid_expected_version"},
        ) from exc
    if value < 1:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"reason": "invalid_expected_version"},
        )
    return value
