"""Direct SQLAlchemy user lifecycle operations: platform role changes & soft deletion."""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import HTTPException, Request
from sqlalchemy import func, select, text, update
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.project import Project
from app.db.models.project_member import ProjectMember
from app.db.models.task import Task
from app.db.models.task_batch import TaskBatch
from app.db.models.user import User
from app.db.pg_errors import raise_for_pg_contention
from app.services.audit import AuditAction, AuditService
from app.services.identity_contracts import IdentityActorFacts
from app.services.identity_helpers import (
    other_unreserved_super_admin_count,
    retire_account_credentials,
    serialize_user_out,
    target_project_ownership_scope,
)

_VALID_PLATFORM_ROLES = frozenset(
    {"super_admin", "project_admin", "employee", "viewer"}
)
_PENDING_TASK_STATUSES = ("pending", "in_progress", "review", "rejected")
_ROLE_CHANGE_WARNINGS = [
    "平台角色对所有项目生效；已有项目成员身份和批次负责人不会自动改变。",
    "若新平台角色与现有项目身份不匹配，成员可能无法继续标注或审核；请检查并重新分派。",
]


async def _collect_role_impact_facts(
    db: AsyncSession, target_user_id: uuid.UUID
) -> tuple[list[dict[str, Any]], int, int, int, int, int, int]:
    memberships = (
        await db.execute(
            select(ProjectMember.project_id, Project.name, ProjectMember.role)
            .join(Project, Project.id == ProjectMember.project_id)
            .where(ProjectMember.user_id == target_user_id)
            .order_by(Project.name, Project.id)
        )
    ).all()
    owned_project_count = int(
        (
            await db.execute(
                select(func.count())
                .select_from(Project)
                .where(Project.owner_id == target_user_id)
            )
        ).scalar_one()
    )
    non_viewer_membership_count = sum(
        1 for _, _, role in memberships if getattr(role, "value", role) != "viewer"
    )

    ann_batch_rows = (
        await db.execute(
            select(TaskBatch.project_id, func.count())
            .where(TaskBatch.annotator_id == target_user_id)
            .group_by(TaskBatch.project_id)
        )
    ).all()
    rev_batch_rows = (
        await db.execute(
            select(TaskBatch.project_id, func.count())
            .where(TaskBatch.reviewer_id == target_user_id)
            .group_by(TaskBatch.project_id)
        )
    ).all()
    ann_task_rows = (
        await db.execute(
            select(Task.project_id, func.count())
            .where(
                Task.assignee_id == target_user_id,
                Task.status.in_(_PENDING_TASK_STATUSES),
            )
            .group_by(Task.project_id)
        )
    ).all()
    rev_task_rows = (
        await db.execute(
            select(Task.project_id, func.count())
            .where(Task.reviewer_id == target_user_id, Task.status == "review")
            .group_by(Task.project_id)
        )
    ).all()

    ann_batches = {pid: int(c) for pid, c in ann_batch_rows}
    rev_batches = {pid: int(c) for pid, c in rev_batch_rows}
    ann_tasks = {pid: int(c) for pid, c in ann_task_rows}
    rev_tasks = {pid: int(c) for pid, c in rev_task_rows}

    projects: list[dict[str, Any]] = []
    total_batches = 0
    total_assigned_tasks = 0
    total_review_tasks = 0
    for pid, pname, mrole in memberships:
        ab = ann_batches.get(pid, 0)
        rb = rev_batches.get(pid, 0)
        at = ann_tasks.get(pid, 0)
        rt = rev_tasks.get(pid, 0)
        total_batches += ab + rb
        total_assigned_tasks += at
        total_review_tasks += rt
        projects.append(
            {
                "project_id": pid,
                "project_name": pname,
                "membership_role": getattr(mrole, "value", mrole),
                "annotator_batch_count": ab,
                "reviewer_batch_count": rb,
                "assigned_task_count": at,
                "review_task_count": rt,
            }
        )

    unfinished_work_count = int(sum(ann_tasks.values()) + sum(rev_tasks.values()))
    return (
        projects,
        non_viewer_membership_count,
        owned_project_count,
        unfinished_work_count,
        total_batches,
        total_assigned_tasks,
        total_review_tasks,
    )


async def preview_platform_role_change_direct(
    db: AsyncSession,
    *,
    actor: IdentityActorFacts,
    target_user_id: uuid.UUID,
    requested_role: str,
) -> dict[str, Any]:
    if requested_role not in _VALID_PLATFORM_ROLES:
        raise HTTPException(status_code=400, detail=f"非法平台角色: {requested_role}")
    target = (
        await db.execute(select(User).where(User.id == target_user_id))
    ).scalar_one_or_none()
    if target is None:
        raise HTTPException(status_code=404, detail="用户不存在")

    target_role = getattr(target.role, "value", target.role)
    (
        projects,
        non_viewer_membership_count,
        owned_project_count,
        unfinished_count,
        assigned_batch_count,
        assigned_task_count,
        review_task_count,
    ) = await _collect_role_impact_facts(db, target_user_id)

    blockers: list[str] = []
    if target_user_id == actor.id:
        blockers.append("不能修改自己的角色")
    if requested_role == target_role:
        blockers.append("目标角色与当前角色相同")
    if (
        target_role == "super_admin"
        and requested_role != "super_admin"
        and await other_unreserved_super_admin_count(db, target_user_id) == 0
    ):
        blockers.append("不能降级最后一名超级管理员")
    if requested_role != target_role:
        if (
            requested_role in ("super_admin", "project_admin", "viewer")
            and non_viewer_membership_count > 0
        ):
            blockers.append("账号仍持有标注/质检项目职责，请先在项目中变更职责")
        if (
            requested_role not in ("super_admin", "project_admin")
            and owned_project_count > 0
        ):
            blockers.append("账号仍是项目负责人，请先转移项目后变更平台角色")
        if requested_role == "viewer" and unfinished_count > 0:
            blockers.append("账号仍有未完成的标注/质检工作，请先交接")

    return {
        "user_id": target.id,
        "email": target.email,
        "current_role": target_role,
        "requested_role": requested_role,
        "can_change": len(blockers) == 0,
        "blockers": blockers,
        "projects": projects,
        "assigned_batch_count": assigned_batch_count,
        "assigned_task_count": assigned_task_count,
        "review_task_count": review_task_count,
        "other_project_count": 0,
        "warnings": list(_ROLE_CHANGE_WARNINGS),
    }


async def change_platform_role_direct(
    db: AsyncSession,
    *,
    actor: IdentityActorFacts,
    request: Request,
    target_user_id: uuid.UUID,
    requested_role: str,
) -> dict[str, Any]:
    if requested_role not in _VALID_PLATFORM_ROLES:
        raise HTTPException(status_code=400, detail=f"非法平台角色: {requested_role}")
    try:
        target = (
            await db.execute(
                select(User)
                .where(User.id == target_user_id)
                .with_for_update(nowait=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        raise_for_pg_contention(exc, detail="账号正在更新，请刷新后重试")
        raise
    if target is None or not target.is_active:
        raise HTTPException(status_code=404, detail="用户不存在")
    if target.id == actor.id:
        raise HTTPException(status_code=400, detail="不能修改自己的角色")

    target_role = getattr(target.role, "value", target.role)
    if target_role == requested_role:
        return await serialize_user_out(db, target)

    (
        _,
        non_viewer_membership_count,
        owned_project_count,
        unfinished_count,
        _,
        _,
        _,
    ) = await _collect_role_impact_facts(db, target.id)

    blockers: list[str] = []
    if (
        requested_role in ("super_admin", "project_admin", "viewer")
        and non_viewer_membership_count > 0
    ):
        blockers.append("账号仍持有标注/质检项目职责，请先在项目中变更职责")
    if (
        requested_role not in ("super_admin", "project_admin")
        and owned_project_count > 0
    ):
        blockers.append("账号仍是项目负责人，请先转移项目后变更平台角色")
    if requested_role == "viewer" and unfinished_count > 0:
        blockers.append("账号仍有未完成的标注/质检工作，请先交接")
    if blockers:
        raise HTTPException(
            status_code=409,
            detail={"reason": "platform_role_change_blocked", "blockers": blockers},
        )
    if (
        target_role == "super_admin"
        and requested_role != "super_admin"
        and await other_unreserved_super_admin_count(db, target.id) == 0
    ):
        raise HTTPException(status_code=400, detail="不能降级最后一名超级管理员")

    target.role = requested_role
    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.USER_ROLE_CHANGE,
        target_type="user",
        target_id=target.id,
        request=request,
        status_code=200,
        detail={
            "email": target.email,
            "old_role": target_role,
            "new_role": requested_role,
        },
    )
    await db.commit()
    return await serialize_user_out(db, target)


async def soft_delete_user_direct(
    db: AsyncSession,
    *,
    actor: IdentityActorFacts,
    request: Request,
    target_user_id: uuid.UUID,
    transfer_to_user_id: uuid.UUID | None,
) -> dict[str, Any]:
    if target_user_id == actor.id:
        raise HTTPException(status_code=400, detail="不能删除自己")
    try:
        target = (
            await db.execute(
                select(User)
                .where(User.id == target_user_id)
                .with_for_update(nowait=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        raise_for_pg_contention(exc, detail="账号正在更新，请刷新后重试")
        raise
    if target is None:
        raise HTTPException(status_code=404, detail="用户不存在")
    if not target.is_active:
        return await serialize_user_out(db, target)

    actor_role = getattr(actor.role, "value", actor.role)
    target_role = getattr(target.role, "value", target.role)
    if actor_role == "project_admin":
        if target_role != "employee":
            raise HTTPException(status_code=403, detail="项目管理员仅能删除员工账号")
        _, all_owned = await target_project_ownership_scope(
            db, actor_id=actor.id, target_user_id=target.id
        )
        if not all_owned:
            raise HTTPException(
                status_code=403, detail="该用户跨多个项目，须由超级管理员处理"
            )

    if target_role == "super_admin":
        if await other_unreserved_super_admin_count(db, target.id) == 0:
            raise HTTPException(status_code=400, detail="不能删除最后一名超级管理员")

    pending_task_count = int(
        (
            await db.execute(
                select(func.count())
                .select_from(Task)
                .where(
                    Task.assignee_id == target.id,
                    Task.status.in_(_PENDING_TASK_STATUSES),
                )
            )
        ).scalar_one()
    )
    locked_task_count = int(
        (
            await db.execute(
                text("SELECT count(*) FROM public.task_locks WHERE user_id = :uid"),
                {"uid": target.id},
            )
        ).scalar_one()
    )

    if transfer_to_user_id is None and (
        pending_task_count > 0 or locked_task_count > 0
    ):
        sample_ids = list(
            (
                await db.execute(
                    select(Task.id)
                    .where(
                        Task.assignee_id == target.id,
                        Task.status.in_(_PENDING_TASK_STATUSES),
                    )
                    .order_by(Task.created_at.desc())
                    .limit(5)
                )
            ).scalars()
        )
        raise HTTPException(
            status_code=409,
            detail={
                "reason": "has_pending_tasks",
                "pending_task_count": pending_task_count,
                "locked_task_count": locked_task_count,
                "sample_task_ids": [str(tid) for tid in sample_ids],
                "message": (
                    f"该用户当前有 {pending_task_count} 个未完成任务、"
                    f"{locked_task_count} 个锁定任务，需先转交"
                ),
            },
        )

    transferred_count = 0
    if transfer_to_user_id is not None:
        if transfer_to_user_id == target.id:
            raise HTTPException(status_code=400, detail="转交目标不能与被删用户相同")
        receiver = (
            await db.execute(select(User).where(User.id == transfer_to_user_id))
        ).scalar_one_or_none()
        if receiver is None or not receiver.is_active:
            raise HTTPException(status_code=400, detail="转交目标用户不存在或已禁用")
        receiver_role = getattr(receiver.role, "value", receiver.role)
        if receiver_role not in ("employee", "project_admin"):
            raise HTTPException(status_code=400, detail="转交目标角色不合法")
        if actor_role == "project_admin" and transfer_to_user_id != actor.id:
            pending_project_ids = list(
                (
                    await db.execute(
                        select(Task.project_id)
                        .distinct()
                        .where(
                            Task.assignee_id == target.id,
                            Task.status.in_(_PENDING_TASK_STATUSES),
                            Task.project_id.is_not(None),
                        )
                    )
                ).scalars()
            )
            if pending_project_ids:
                covered = set(
                    (
                        await db.execute(
                            select(ProjectMember.project_id).where(
                                ProjectMember.user_id == transfer_to_user_id,
                                ProjectMember.project_id.in_(pending_project_ids),
                            )
                        )
                    ).scalars()
                )
                if not set(pending_project_ids).issubset(covered):
                    raise HTTPException(
                        status_code=403,
                        detail="转交目标必须是待转交任务所在项目的成员",
                    )
        res = await db.execute(
            update(Task)
            .where(
                Task.assignee_id == target.id,
                Task.status.in_(_PENDING_TASK_STATUSES),
            )
            .values(assignee_id=transfer_to_user_id)
        )
        transferred_count = int(res.rowcount or 0)
        await db.execute(
            text("DELETE FROM public.task_locks WHERE user_id = :uid"),
            {"uid": target.id},
        )

    now = datetime.now(timezone.utc)
    target.is_active = False
    target.account_status = "deleted"
    target.disabled_kind = "deleted"
    target.disabled_at = now
    target.disabled_by = actor.id
    target.disabled_reason = "管理员删除账号"
    target.deactivation_requested_at = None
    target.deactivation_reason = None
    target.deactivation_scheduled_at = None
    await db.execute(
        text(
            "UPDATE public.identity_account_presence "
            "SET status = 'offline' WHERE user_id = :uid"
        ),
        {"uid": target.id},
    )
    await retire_account_credentials(db, target.id)
    prev_audit_update = await db.scalar(
        text("SELECT pg_catalog.current_setting('app.allow_audit_update', true)")
    )
    await db.execute(
        text("SELECT pg_catalog.set_config('app.allow_audit_update', 'true', true)")
    )
    redacted = await db.execute(
        text(
            "UPDATE public.audit_logs "
            "SET actor_email = NULL, actor_role = NULL "
            "WHERE actor_id = :uid"
        ),
        {"uid": target.id},
    )
    redacted_audit_rows = int(redacted.rowcount or 0)
    await db.execute(
        text("SELECT pg_catalog.set_config('app.allow_audit_update', :prev, true)"),
        {"prev": prev_audit_update or ""},
    )
    detail: dict[str, Any] = {
        "email": target.email,
        "role": target_role,
        "transferred_to": str(transfer_to_user_id) if transfer_to_user_id else None,
        "transferred_count": transferred_count,
        "released_locks": locked_task_count if transfer_to_user_id else 0,
    }
    if redacted_audit_rows > 0:
        detail["redacted_audit_rows"] = redacted_audit_rows
    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.USER_DELETE,
        target_type="user",
        target_id=target.id,
        request=request,
        status_code=200,
        detail=detail,
    )
    await db.commit()
    return await serialize_user_out(db, target)
