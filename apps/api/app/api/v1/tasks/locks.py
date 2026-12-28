import uuid
from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.edition_guard import parse_optional_task_lock_token
from app.deps import (
    get_db,
    get_current_user,
)
from app.schemas.task import (
    TaskLockHeartbeatResponse,
    TaskLockResponse,
)
from yoao_server_core.workspace.access import ProjectAccess
from app.services.task_lock import TaskLockService, TaskLockTakenOverError
from app.services.user_brief import resolve_briefs


from app.services import task_access
from app.api.v1.tasks._shared import (
    _load_task_or_404,
    require_task_annotation_write_lifecycle,
)
from app.services.identity_contracts import IdentityActorFacts

router = APIRouter()


@router.post("/{task_id}/lock", response_model=TaskLockResponse)
async def acquire_lock(
    task_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: IdentityActorFacts = Depends(get_current_user),
    access: ProjectAccess = Depends(require_task_annotation_write_lifecycle),
):
    task = await _load_task_or_404(db, task_id)
    await task_access.assert_task_visible(db, task, current_user.id, access=access)
    is_assignee = (
        await task_access.resolve_effective_task_assignee_id(db, task)
    ) == current_user.id
    lock_token = parse_optional_task_lock_token(request)
    svc = TaskLockService(db)
    lock = await svc.acquire(
        task_id,
        current_user.id,
        force_takeover=is_assignee,
        current_lock_token=lock_token,
    )
    if not lock:
        active_lock = await svc.active_lock(task_id)
        locked_by = None
        if active_lock:
            briefs = await resolve_briefs(db, [active_lock.user_id])
            brief = briefs.get(str(active_lock.user_id))
            locked_by = brief.model_dump(mode="json") if brief else None
        raise HTTPException(
            status_code=409,
            detail={
                "reason": "task_locked_by_other",
                "message": "Task is locked by another user",
                "user_id": str(active_lock.user_id) if active_lock else None,
                "expire_at": active_lock.expire_at.isoformat() if active_lock else None,
                "locked_by": locked_by,
            },
        )
    await db.commit()
    return lock


@router.post("/{task_id}/lock/heartbeat", response_model=TaskLockHeartbeatResponse)
async def heartbeat_lock(
    task_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: IdentityActorFacts = Depends(get_current_user),
    access: ProjectAccess = Depends(require_task_annotation_write_lifecycle),
):
    task = await _load_task_or_404(db, task_id)
    await task_access.assert_task_visible(db, task, current_user.id, access=access)
    lock_token = parse_optional_task_lock_token(request)
    svc = TaskLockService(db)
    try:
        expire_at = await svc.heartbeat(task_id, current_user.id, lock_token=lock_token)
    except TaskLockTakenOverError as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "reason": "task_lock_taken_over",
                "message": "该任务已在其他窗口打开并接管编辑权",
            },
        ) from exc
    if expire_at is None:
        raise HTTPException(status_code=404, detail="No active lock found")
    await db.commit()
    return TaskLockHeartbeatResponse(status="renewed", expire_at=expire_at)


@router.delete("/{task_id}/lock", status_code=204)
async def release_lock(
    task_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: IdentityActorFacts = Depends(get_current_user),
    access: ProjectAccess = Depends(require_task_annotation_write_lifecycle),
):
    task = await _load_task_or_404(db, task_id)
    await task_access.assert_task_visible(db, task, current_user.id, access=access)
    lock_token = parse_optional_task_lock_token(request)
    svc = TaskLockService(db)
    await svc.release(task_id, current_user.id, lock_token=lock_token)
    await db.commit()
