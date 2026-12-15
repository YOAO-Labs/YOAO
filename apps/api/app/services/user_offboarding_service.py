"""Direct SQLAlchemy service for administrator offboarding preview and commit."""

from __future__ import annotations

import hashlib
import json
import uuid
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from fastapi import HTTPException, Request
from sqlalchemy import delete, or_, select, text, update
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.api_key import ApiKey, IdentityApiKeyUsage
from app.db.models.audit_log import AuditLog
from app.db.models.project import Project
from app.db.models.project_member import ProjectMember
from app.db.models.task import Task
from app.db.models.task_batch import TaskBatch
from app.db.models.task_lock import TaskLock
from app.db.models.user import User
from app.db.pg_errors import is_pg_contention_error
from app.middleware.request_id import request_id_var
from app.schemas.user import (
    OffboardingApiKeyPreview,
    OffboardingBatchRef,
    OffboardingBlocker,
    OffboardingCommitRequest,
    OffboardingPreview,
    OffboardingProjectPreview,
    OffboardingResult,
    OffboardingRolePreview,
    OffboardingTransferResult,
    OffboardingUnresolvedResult,
    UserOut,
    UserReceiverOption,
)
from app.services.audit import audit_origin_from_request
from app.services.identity_helpers import (
    other_unreserved_super_admin_count,
    retire_account_credentials,
    serialize_user_out,
)
from app.services.identity_contracts import IdentityActorFacts

_REACTIVATABLE_KINDS = {"suspended", "emergency_suspended"}
_HISTORICAL_KINDS = {"deleted", "historical_unknown"}
_HANDOFF_STATUSES = {"pending", "in_progress", "review", "rejected"}
_ROLE_ORDER = ("owner", "annotator", "reviewer")
_LABELING_ROLES = ("annotator", "reviewer")
_VALID_PROJECT_ROLES = {"annotator", "reviewer", "viewer"}
_MANAGER_ROLES = {"super_admin", "project_admin"}


@dataclass(slots=True)
class _OffboardingFacts:
    target: User
    target_out: dict[str, Any]
    other_unreserved: int
    projects: list[Project]
    members: list[ProjectMember]
    candidate_users: list[User]
    candidate_memberships: list[tuple[uuid.UUID, uuid.UUID, str]]
    batches: list[TaskBatch]
    tasks: list[Task]
    locks: list[TaskLock]
    api_keys: list[ApiKey]
    api_key_last_used: dict[uuid.UUID, datetime | None]


def _normalize_reason(raw_reason: str | None) -> tuple[str | None, bool]:
    stripped = (raw_reason or "").strip()
    return stripped[:500] or None, bool(stripped)


async def _load_facts(
    db: AsyncSession,
    target_user_id: uuid.UUID,
    *,
    for_update: bool = False,
    extra_project_ids: list[uuid.UUID] | None = None,
    receiver_ids: list[uuid.UUID] | None = None,
) -> _OffboardingFacts:
    stmt = (
        select(User)
        .where(User.id == target_user_id)
        .execution_options(populate_existing=True)
    )
    if for_update:
        stmt = stmt.with_for_update(nowait=True)
    target = (await db.execute(stmt)).scalar_one_or_none()
    if target is None:
        raise HTTPException(status_code=404, detail="用户不存在")

    owner_pids = (
        (await db.execute(select(Project.id).where(Project.owner_id == target_user_id)))
        .scalars()
        .all()
    )
    member_pids = (
        (
            await db.execute(
                select(ProjectMember.project_id).where(
                    ProjectMember.user_id == target_user_id
                )
            )
        )
        .scalars()
        .all()
    )
    batch_pids = (
        (
            await db.execute(
                select(TaskBatch.project_id).where(
                    or_(
                        TaskBatch.annotator_id == target_user_id,
                        TaskBatch.reviewer_id == target_user_id,
                    )
                )
            )
        )
        .scalars()
        .all()
    )
    task_pids = (
        (
            await db.execute(
                select(Task.project_id).where(
                    Task.project_id.is_not(None),
                    or_(
                        Task.assignee_id == target_user_id,
                        Task.reviewer_id == target_user_id,
                    ),
                )
            )
        )
        .scalars()
        .all()
    )
    lock_task_pids = (
        (
            await db.execute(
                select(Task.project_id)
                .join(TaskLock, TaskLock.task_id == Task.id)
                .where(
                    Task.project_id.is_not(None),
                    TaskLock.user_id == target_user_id,
                )
            )
        )
        .scalars()
        .all()
    )

    derived_pids = sorted(
        {
            pid
            for pid in (
                *owner_pids,
                *member_pids,
                *batch_pids,
                *task_pids,
                *lock_task_pids,
            )
            if pid is not None
        }
    )

    if for_update:
        lock_pids = sorted({*derived_pids, *(extra_project_ids or [])})
        if lock_pids:
            await db.execute(
                select(Project.id)
                .where(Project.id.in_(lock_pids))
                .order_by(Project.id)
                .with_for_update(nowait=True)
            )
            member_uids = list({target_user_id, *(receiver_ids or [])})
            await db.execute(
                select(ProjectMember.id)
                .where(
                    ProjectMember.project_id.in_(lock_pids),
                    ProjectMember.user_id.in_(member_uids),
                )
                .order_by(ProjectMember.project_id, ProjectMember.user_id)
                .with_for_update(nowait=True)
            )
            await db.execute(
                select(TaskBatch.id)
                .where(
                    TaskBatch.project_id.in_(lock_pids),
                    or_(
                        TaskBatch.annotator_id == target_user_id,
                        TaskBatch.reviewer_id == target_user_id,
                    ),
                )
                .order_by(TaskBatch.id)
                .with_for_update(nowait=True)
            )
        locked_task_ids = (
            (
                await db.execute(
                    select(Task.id)
                    .where(
                        or_(
                            Task.assignee_id == target_user_id,
                            Task.reviewer_id == target_user_id,
                            Task.id.in_(
                                select(TaskLock.task_id).where(
                                    TaskLock.user_id == target_user_id
                                )
                            ),
                        )
                    )
                    .order_by(Task.id)
                    .with_for_update(nowait=True)
                )
            )
            .scalars()
            .all()
        )
        for task_id in locked_task_ids:
            acquired = (
                await db.execute(
                    text(
                        "SELECT pg_catalog.pg_try_advisory_xact_lock("
                        "pg_catalog.hashtextextended(:key, 0))"
                    ),
                    {"key": f"aap:task-edit-lock:{task_id}"},
                )
            ).scalar_one()
            if not acquired:
                raise HTTPException(
                    status_code=409,
                    detail="账号正在更新，请刷新后重试",
                )
        await db.execute(
            select(TaskLock.id)
            .where(TaskLock.user_id == target_user_id)
            .order_by(TaskLock.id)
            .with_for_update(nowait=True)
        )

    projects = (
        list(
            (
                await db.execute(
                    select(Project)
                    .where(Project.id.in_(derived_pids))
                    .order_by(Project.id)
                    .execution_options(populate_existing=True)
                )
            )
            .scalars()
            .all()
        )
        if derived_pids
        else []
    )
    members = list(
        (
            await db.execute(
                select(ProjectMember)
                .where(ProjectMember.user_id == target_user_id)
                .order_by(ProjectMember.project_id, ProjectMember.role)
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .all()
    )
    candidate_memberships: list[tuple[uuid.UUID, uuid.UUID, str]] = (
        [
            (row[0], row[1], getattr(row[2], "value", row[2]))
            for row in (
                await db.execute(
                    select(
                        ProjectMember.project_id,
                        ProjectMember.user_id,
                        ProjectMember.role,
                    )
                    .where(
                        ProjectMember.project_id.in_(derived_pids),
                        ProjectMember.user_id != target_user_id,
                        ProjectMember.role.in_(("annotator", "reviewer")),
                    )
                    .order_by(ProjectMember.project_id, ProjectMember.user_id)
                )
            ).all()
        ]
        if derived_pids
        else []
    )
    candidate_users = list(
        (
            await db.execute(
                select(User)
                .where(User.id != target_user_id, User.is_active.is_(True))
                .order_by(User.name, User.email, User.id)
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .all()
    )
    batches = list(
        (
            await db.execute(
                select(TaskBatch)
                .where(
                    or_(
                        TaskBatch.annotator_id == target_user_id,
                        TaskBatch.reviewer_id == target_user_id,
                    ),
                    TaskBatch.status != "archived",
                )
                .order_by(TaskBatch.project_id, TaskBatch.id)
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .all()
    )
    tasks = list(
        (
            await db.execute(
                select(Task)
                .where(
                    or_(
                        Task.assignee_id == target_user_id,
                        Task.reviewer_id == target_user_id,
                        Task.id.in_(
                            select(TaskLock.task_id).where(
                                TaskLock.user_id == target_user_id
                            )
                        ),
                    )
                )
                .order_by(Task.project_id.asc().nulls_last(), Task.id)
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .all()
    )
    locks = list(
        (
            await db.execute(
                select(TaskLock)
                .where(TaskLock.user_id == target_user_id)
                .order_by(TaskLock.task_id, TaskLock.id)
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .all()
    )
    api_key_rows = (
        await db.execute(
            select(ApiKey, IdentityApiKeyUsage.last_used_at)
            .outerjoin(IdentityApiKeyUsage, IdentityApiKeyUsage.api_key_id == ApiKey.id)
            .where(ApiKey.user_id == target_user_id)
            .order_by(ApiKey.created_at.desc(), ApiKey.id)
            .execution_options(populate_existing=True)
        )
    ).all()
    api_keys = [key for key, _ in api_key_rows]
    api_key_last_used = {key.id: last_used_at for key, last_used_at in api_key_rows}
    other_unreserved = await other_unreserved_super_admin_count(db, target_user_id)
    target_out = await serialize_user_out(db, target)
    return _OffboardingFacts(
        target=target,
        target_out=target_out,
        other_unreserved=other_unreserved,
        projects=projects,
        members=members,
        candidate_users=candidate_users,
        candidate_memberships=candidate_memberships,
        batches=batches,
        tasks=tasks,
        locks=locks,
        api_keys=api_keys,
        api_key_last_used=api_key_last_used,
    )


def _assert_scope(actor: IdentityActorFacts, facts: _OffboardingFacts) -> None:
    actor_role = getattr(actor.role, "value", actor.role)
    target_role = getattr(facts.target.role, "value", facts.target.role)
    if not actor.is_active or actor_role not in _MANAGER_ROLES:
        raise HTTPException(status_code=403, detail="当前账号已无管理权限")
    if actor.id == facts.target.id:
        raise HTTPException(status_code=400, detail="不能交接自己")
    if (
        facts.target.is_active
        and target_role == "super_admin"
        and facts.other_unreserved == 0
    ):
        raise HTTPException(status_code=400, detail="不能停用最后一名超级管理员")
    if actor_role != "project_admin":
        return
    if target_role != "employee":
        raise HTTPException(
            status_code=403, detail="项目管理员仅能处理标注员/审核员账号"
        )
    if not facts.projects:
        if not facts.target.is_active:
            raise HTTPException(
                status_code=403,
                detail="该用户已停用且不在你管理的项目内，须由超级管理员处理",
            )
    elif any(project.owner_id != actor.id for project in facts.projects):
        raise HTTPException(status_code=403, detail="该用户存在不在你管理范围内的项目")


def _options_by_role(
    facts: _OffboardingFacts,
) -> dict[uuid.UUID, dict[str, list[UserReceiverOption]]]:
    memberships = set(facts.candidate_memberships)
    result: dict[uuid.UUID, dict[str, list[UserReceiverOption]]] = {}
    for project in facts.projects:
        role_map: dict[str, list[UserReceiverOption]] = {}
        for role in _ROLE_ORDER:
            options: list[UserReceiverOption] = []
            for user in facts.candidate_users:
                user_role = getattr(user.role, "value", user.role)
                if role == "owner":
                    if user_role != "project_admin":
                        continue
                    member_role = None
                else:
                    if (project.id, user.id, role) not in memberships:
                        continue
                    member_role = role
                options.append(
                    UserReceiverOption(
                        id=user.id,
                        name=user.name,
                        email=user.email,
                        role=user_role,
                        project_member_role=member_role,
                    )
                )
            role_map[role] = options
        result[project.id] = role_map
    return result


def _preview_version(facts: _OffboardingFacts) -> str:
    memberships = set(facts.candidate_memberships)
    receivers: dict[str, dict[str, list[dict[str, object]]]] = {}
    for project in facts.projects:
        role_options: dict[str, list[dict[str, object]]] = {}
        for role in _ROLE_ORDER:
            options: list[dict[str, object]] = []
            for user in facts.candidate_users:
                user_role = getattr(user.role, "value", user.role)
                if role == "owner":
                    if user_role != "project_admin":
                        continue
                    member_role = None
                else:
                    if (project.id, user.id, role) not in memberships:
                        continue
                    member_role = role
                options.append(
                    {
                        "id": user.id,
                        "name": user.name,
                        "email": user.email,
                        "role": user_role,
                        "project_member_role": member_role,
                    }
                )
            role_options[role] = options
        receivers[str(project.id)] = role_options

    target = facts.target
    state = {
        "target": {
            "id": str(target.id),
            "is_active": target.is_active,
            "disabled_kind": target.disabled_kind,
            "disabled_at": target.disabled_at,
            "disabled_by": target.disabled_by,
            "disabled_reason": target.disabled_reason,
            "role": getattr(target.role, "value", target.role),
        },
        "projects": [
            {
                "id": str(project.id),
                "owner_id": str(project.owner_id) if project.owner_id else None,
            }
            for project in facts.projects
        ],
        "members": [
            {
                "id": str(member.id),
                "project_id": str(member.project_id),
                "role": getattr(member.role, "value", member.role),
            }
            for member in facts.members
        ],
        "batches": [
            {
                "id": str(batch.id),
                "project_id": str(batch.project_id),
                "status": getattr(batch.status, "value", batch.status),
                "annotator_id": (
                    str(batch.annotator_id) if batch.annotator_id else None
                ),
                "reviewer_id": str(batch.reviewer_id) if batch.reviewer_id else None,
                "assigned_user_ids": list(batch.assigned_user_ids or []),
            }
            for batch in facts.batches
        ],
        "tasks": [
            {
                "id": str(task.id),
                "project_id": str(task.project_id),
                "batch_id": str(task.batch_id) if task.batch_id else None,
                "status": getattr(task.status, "value", task.status),
                "assignee_id": str(task.assignee_id) if task.assignee_id else None,
                "reviewer_id": str(task.reviewer_id) if task.reviewer_id else None,
                "version": task.version,
            }
            for task in facts.tasks
        ],
        "locks": [
            {
                "id": str(lock.id),
                "task_id": str(lock.task_id),
                "expire_at": lock.expire_at,
            }
            for lock in facts.locks
        ],
        "api_keys": [
            {
                "id": str(key.id),
                "revoked_at": key.revoked_at,
                "name": key.name,
                "prefix": key.key_prefix,
            }
            for key in facts.api_keys
        ],
        "receivers": receivers,
    }
    canonical = json.dumps(state, sort_keys=True, default=str).encode()
    return hashlib.sha256(canonical).hexdigest()


def _build_preview(facts: _OffboardingFacts) -> OffboardingPreview:
    target = facts.target
    version = _preview_version(facts)
    options = _options_by_role(facts)
    member_roles: dict[uuid.UUID, set[str]] = defaultdict(set)
    batches_by_project: dict[uuid.UUID, list[TaskBatch]] = defaultdict(list)
    tasks_by_project: dict[uuid.UUID, list[Task]] = defaultdict(list)
    locks_by_task: dict[uuid.UUID, int] = defaultdict(int)
    for member in facts.members:
        member_roles[member.project_id].add(getattr(member.role, "value", member.role))
    for batch in facts.batches:
        batches_by_project[batch.project_id].append(batch)
    for task in facts.tasks:
        if task.project_id is not None:
            tasks_by_project[task.project_id].append(task)
    for lock in facts.locks:
        locks_by_task[lock.task_id] += 1

    blockers: list[OffboardingBlocker] = []
    if not target.is_active and target.disabled_kind in _HISTORICAL_KINDS:
        blockers.append(
            OffboardingBlocker(
                code="historical_inactive",
                message="该账号的停用来源无法可靠判定，不能恢复或再次交接",
            )
        )

    projects: list[OffboardingProjectPreview] = []
    for project in facts.projects:
        role_present: dict[str, bool] = {}
        role_batches: dict[str, list[TaskBatch]] = {}
        project_blockers: list[OffboardingBlocker] = []
        project_members = member_roles[project.id]
        project_batches = batches_by_project[project.id]
        project_tasks = tasks_by_project[project.id]
        for role in _ROLE_ORDER:
            if role == "owner":
                matching_batches: list[TaskBatch] = []
                present = project.owner_id == target.id
            elif role == "annotator":
                matching_batches = [
                    batch
                    for batch in project_batches
                    if batch.annotator_id == target.id
                ]
                present = (
                    bool(matching_batches)
                    or any(task.assignee_id == target.id for task in project_tasks)
                    or "annotator" in project_members
                )
            else:
                matching_batches = [
                    batch for batch in project_batches if batch.reviewer_id == target.id
                ]
                present = (
                    bool(matching_batches)
                    or any(task.reviewer_id == target.id for task in project_tasks)
                    or "reviewer" in project_members
                )
            role_batches[role] = matching_batches
            role_present[role] = present
            if present and not options[project.id][role]:
                project_blockers.append(
                    OffboardingBlocker(
                        code=f"no_{role}_receiver",
                        message=(
                            f"项目「{project.name}」没有符合当前 {role} 权限的启用接收人"
                        ),
                    )
                )

        mismatched = any(role not in _VALID_PROJECT_ROLES for role in project_members)
        if any(
            (batch.annotator_id == target.id and "annotator" not in project_members)
            or (batch.reviewer_id == target.id and "reviewer" not in project_members)
            for batch in project_batches
        ):
            mismatched = True
        if mismatched:
            project_blockers.append(
                OffboardingBlocker(
                    code="historic_mixed_role",
                    message="该账号在项目成员或批次历史中同时出现不同职责，需人工核对",
                )
            )
        blockers.extend(project_blockers)

        counts = {
            role: {
                name: 0
                for name in ("pending", "in_progress", "review", "rejected", "locked")
            }
            for role in _LABELING_ROLES
        }
        for task in project_tasks:
            task_status = getattr(task.status, "value", task.status)
            if task_status not in _HANDOFF_STATUSES:
                continue
            task_locks = locks_by_task[task.id]
            if task.assignee_id == target.id:
                counts["annotator"][task_status] += 1
                counts["annotator"]["locked"] += task_locks
            if task.reviewer_id == target.id:
                counts["reviewer"][task_status] += 1
                counts["reviewer"]["locked"] += task_locks

        projects.append(
            OffboardingProjectPreview(
                project_id=project.id,
                project_name=project.name,
                roles={
                    role: OffboardingRolePreview(
                        present=role_present[role],
                        batches=[
                            OffboardingBatchRef(
                                batch_id=batch.id,
                                batch_name=batch.name,
                            )
                            for batch in role_batches[role]
                        ],
                        receiver_options=options[project.id][role],
                    )
                    for role in _ROLE_ORDER
                },
                tasks=counts,
                locked_task_count=sum(locks_by_task[task.id] for task in project_tasks),
                blockers=project_blockers,
            )
        )

    can_commit = bool(
        (target.is_active or target.disabled_kind in _REACTIVATABLE_KINDS)
        and not blockers
        and target.disabled_kind not in _HISTORICAL_KINDS
    )
    return OffboardingPreview(
        user=UserOut(**facts.target_out),
        preview_version=version,
        generated_at=datetime.now(timezone.utc),
        projects=projects,
        api_keys=[
            OffboardingApiKeyPreview(
                id=key.id,
                name=key.name,
                key_prefix=key.key_prefix,
                last_used_at=facts.api_key_last_used.get(key.id),
                revoked_at=key.revoked_at,
            )
            for key in facts.api_keys
        ],
        blockers=blockers,
        can_commit=can_commit,
    )


async def preview_offboarding(
    db: AsyncSession, actor: IdentityActorFacts, target_user_id: uuid.UUID
) -> OffboardingPreview:
    facts = await _load_facts(db, target_user_id, for_update=False)
    _assert_scope(actor, facts)
    return _build_preview(facts)


async def commit_offboarding(
    db: AsyncSession,
    actor: IdentityActorFacts,
    target_user_id: uuid.UUID,
    payload: OffboardingCommitRequest,
    request: Request,
) -> OffboardingResult:
    if len({item.project_id for item in payload.projects}) != len(payload.projects):
        raise HTTPException(status_code=422, detail="同一项目不能重复提交交接映射")
    project_requests = {item.project_id: item for item in payload.projects}
    extra_pids = list(project_requests.keys())
    receiver_ids = [
        rid
        for item in payload.projects
        for rid in (
            item.owner_receiver_id,
            item.annotator_receiver_id,
            item.reviewer_receiver_id,
        )
        if rid is not None
    ]

    try:
        facts = await _load_facts(
            db,
            target_user_id,
            for_update=True,
            extra_project_ids=extra_pids,
            receiver_ids=receiver_ids,
        )
    except DBAPIError as exc:
        if is_pg_contention_error(exc):
            raise HTTPException(
                status_code=409, detail="账号正在更新，请刷新后重试"
            ) from None
        raise

    _assert_scope(actor, facts)
    preview = _build_preview(facts)
    if payload.preview_version != preview.preview_version:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "offboarding_preview_stale",
                "expected_preview_version": payload.preview_version,
                "current_preview_version": preview.preview_version,
                "blockers": [
                    blocker.model_dump(mode="json") for blocker in preview.blockers
                ],
            },
        )
    target = facts.target
    if not target.is_active and target.disabled_kind in _HISTORICAL_KINDS:
        raise HTTPException(status_code=409, detail="历史未知或已删除账号不可再次交接")
    if not target.is_active and target.disabled_kind not in _REACTIVATABLE_KINDS:
        raise HTTPException(status_code=409, detail="账号当前状态不可交接")

    if payload.mode == "handoff":
        for project_preview in preview.projects:
            mapping = project_requests.get(project_preview.project_id)
            for role in _ROLE_ORDER:
                role_preview = project_preview.roles[role]
                if not role_preview.present:
                    continue
                receiver_id = (
                    getattr(mapping, f"{role}_receiver_id")
                    if mapping is not None
                    else None
                )
                if receiver_id is None:
                    raise HTTPException(
                        status_code=409,
                        detail={
                            "code": "receiver_required",
                            "project_id": str(project_preview.project_id),
                            "role": role,
                        },
                    )
                option_ids = {option.id for option in role_preview.receiver_options}
                if receiver_id not in option_ids:
                    raise HTTPException(
                        status_code=409,
                        detail={
                            "code": "receiver_ineligible",
                            "project_id": str(project_preview.project_id),
                            "role": role,
                            "receiver_id": str(receiver_id),
                        },
                    )
        if preview.blockers:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "offboarding_blocked",
                    "blockers": [
                        blocker.model_dump(mode="json") for blocker in preview.blockers
                    ],
                },
            )

    now = datetime.now(timezone.utc)
    preview_by_id = {p.project_id: p for p in preview.projects}
    tasks_by_project: dict[uuid.UUID, list[Task]] = defaultdict(list)
    batches_by_project: dict[uuid.UUID, list[TaskBatch]] = defaultdict(list)
    locks_by_task: dict[uuid.UUID, int] = defaultdict(int)
    for task in facts.tasks:
        if task.project_id is not None:
            tasks_by_project[task.project_id].append(task)
    for batch in facts.batches:
        batches_by_project[batch.project_id].append(batch)
    for lock in facts.locks:
        locks_by_task[lock.task_id] += 1

    transfers: list[OffboardingTransferResult] = []
    unresolved: list[OffboardingUnresolvedResult] = []

    for project in facts.projects:
        project_preview = preview_by_id[project.id]
        mapping = project_requests.get(project.id)
        for role in _ROLE_ORDER:
            if not project_preview.roles[role].present:
                continue
            if payload.mode == "emergency_suspend":
                if role == "owner":
                    batch_ids: list[uuid.UUID] = []
                    task_count = lock_count = 0
                else:
                    related_tasks = [
                        task
                        for task in tasks_by_project[project.id]
                        if getattr(task.status, "value", task.status)
                        in _HANDOFF_STATUSES
                    ]
                    batch_ids = [batch.id for batch in batches_by_project[project.id]]
                    task_count = sum(
                        1
                        for task in related_tasks
                        if (
                            task.assignee_id == target.id
                            if role == "annotator"
                            else task.reviewer_id == target.id
                        )
                    )
                    lock_count = sum(locks_by_task[task.id] for task in related_tasks)
                unresolved.append(
                    OffboardingUnresolvedResult(
                        project_id=project.id,
                        role=role,
                        reason="emergency_suspension_requires_later_handoff",
                        batch_ids=batch_ids,
                        task_count=task_count,
                        lock_count=lock_count,
                    )
                )
                continue

            receiver_id = getattr(mapping, f"{role}_receiver_id") if mapping else None
            if role == "owner":
                await db.execute(
                    update(Project)
                    .where(Project.id == project.id, Project.owner_id == target.id)
                    .values(owner_id=receiver_id, updated_at=now)
                )
                transfers.append(
                    OffboardingTransferResult(
                        project_id=project.id,
                        role=role,
                        receiver_id=receiver_id,
                        batch_ids=[],
                        task_count=0,
                        lock_count=0,
                    )
                )
                continue

            if role == "annotator":
                matching_batches = [
                    batch
                    for batch in batches_by_project[project.id]
                    if batch.annotator_id == target.id
                ]
                matching_tasks = [
                    task
                    for task in tasks_by_project[project.id]
                    if getattr(task.status, "value", task.status) in _HANDOFF_STATUSES
                    and task.assignee_id == target.id
                ]
                for batch in matching_batches:
                    assigned = [
                        str(uid)
                        for uid in (receiver_id, batch.reviewer_id)
                        if uid is not None
                    ]
                    batch.annotator_id = receiver_id
                    batch.assigned_user_ids = assigned
                    batch.updated_at = now
                if matching_tasks:
                    await db.execute(
                        update(Task)
                        .where(Task.id.in_([t.id for t in matching_tasks]))
                        .values(
                            assignee_id=receiver_id,
                            assigned_at=now,
                            updated_at=now,
                        )
                    )
            else:
                matching_batches = [
                    batch
                    for batch in batches_by_project[project.id]
                    if batch.reviewer_id == target.id
                ]
                matching_tasks = [
                    task
                    for task in tasks_by_project[project.id]
                    if getattr(task.status, "value", task.status) in _HANDOFF_STATUSES
                    and task.reviewer_id == target.id
                ]
                for batch in matching_batches:
                    assigned = [
                        str(uid)
                        for uid in (batch.annotator_id, receiver_id)
                        if uid is not None
                    ]
                    batch.reviewer_id = receiver_id
                    batch.assigned_user_ids = assigned
                    batch.updated_at = now
                if matching_tasks:
                    await db.execute(
                        update(Task)
                        .where(Task.id.in_([t.id for t in matching_tasks]))
                        .values(reviewer_id=receiver_id, updated_at=now)
                    )

            batch_ids = [batch.id for batch in matching_batches]
            lock_count = sum(locks_by_task[task.id] for task in matching_tasks)
            transfers.append(
                OffboardingTransferResult(
                    project_id=project.id,
                    role=role,
                    receiver_id=receiver_id,
                    batch_ids=batch_ids,
                    task_count=len(matching_tasks),
                    lock_count=lock_count,
                )
            )

    await db.execute(delete(TaskLock).where(TaskLock.user_id == target.id))

    revoked_key_ids = sorted(key.id for key in facts.api_keys if key.revoked_at is None)
    normalized_reason, reason_present = _normalize_reason(payload.reason)
    disabled_kind = (
        "emergency_suspended" if payload.mode == "emergency_suspend" else "suspended"
    )
    target.is_active = False
    target.account_status = "suspended"
    target.disabled_kind = disabled_kind
    target.disabled_at = now
    target.disabled_by = actor.id
    target.disabled_reason = normalized_reason
    target.updated_at = now

    await retire_account_credentials(db, target.id)

    origin = audit_origin_from_request(request)
    audit_entry = AuditLog(
        actor_id=actor.id,
        actor_email=actor.email,
        actor_role=getattr(actor.role, "value", actor.role),
        action="user.offboard",
        target_type="user",
        target_id=str(target.id),
        method=origin.method,
        path=origin.path,
        status_code=200,
        ip=origin.ip,
        request_id=request_id_var.get() or None,
        detail_json={
            "mode": payload.mode,
            "reason_present": reason_present,
            "transfers": [t.model_dump(mode="json") for t in transfers],
            "unresolved": [u.model_dump(mode="json") for u in unresolved],
            "revoked_api_key_count": len(revoked_key_ids),
        },
    )
    db.add(audit_entry)
    await db.flush()
    audit_id = int(audit_entry.id)
    user_out = await serialize_user_out(db, target)
    await db.commit()

    return OffboardingResult(
        user=UserOut(**user_out),
        status="completed",
        mode=payload.mode,
        transfers=transfers,
        unresolved=unresolved,
        revoked_api_key_ids=revoked_key_ids,
        audit_id=audit_id,
    )
