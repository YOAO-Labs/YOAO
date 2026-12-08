import csv
import io
import json
from datetime import datetime, timezone
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request, status
from fastapi.responses import StreamingResponse
from fastapi.security import HTTPAuthorizationCredentials
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.cursor import (
    decode_created_uuid_cursor,
    encode_created_cursor,
    should_include_total,
)
from app.core.ratelimit import limiter
from app.db.enums import UserRole
from app.deps import bearer_scheme, get_db, require_roles
from app.services.identity_contracts import IdentityActorFacts
from app.schemas.user import (
    OffboardingCommitRequest,
    OffboardingPreview,
    OffboardingResult,
    ReactivateRequest,
    UserOut,
)
from app.schemas.invitation import InvitationCreate, InvitationCreated
from app.schemas.management import (
    BulkGroupAssignmentPreview,
    BulkGroupAssignmentRequest,
    BulkGroupAssignmentResponse,
    BulkInviteRequest,
    BulkInviteResponse,
    RoleImpactPreview,
    UserPage,
)
from app.services.csv_export import csv_literal
from app.api.v1.platform_role_commands import (
    execute_platform_role,
    get_platform_role_commands,
)
from app.services.identity_platform_role_commands import PlatformRoleCommandsPort
from app.api.v1.deletion_commands import execute_deletion, get_deletion_commands
from app.services.identity_deletion_commands import DeletionCommandsPort
from app.api.v1.offboarding_commands import (
    execute_offboarding,
    get_offboarding_commands,
)
from app.services.identity_offboarding_commands import OffboardingCommandsPort
from app.services.identity_directory_commands import DirectoryCommandsPort
from app.api.v1.directory_commands import execute_directory, get_directory_commands
from app.api.v1.group_commands import execute_group, get_group_commands
from app.api.v1.invitation_commands import (
    execute_invitation,
    get_invitation_manager_commands,
)
from app.services.identity_invitation_commands import InvitationCommandsPort
from app.services.identity_group_commands import GroupCommandsPort

router = APIRouter()


class UsersStats(BaseModel):
    total: int
    online: int
    weekly_active: int


def _directory_filters(status_filter, project_id, group_id, role, search):
    return {
        "status": status_filter,
        "project_id": str(project_id) if project_id is not None else None,
        "group_id": str(group_id) if group_id is not None else None,
        "role": role,
        "search": search,
    }


@router.get("/stats", response_model=UsersStats)
async def users_stats(
    request: Request,
    status_filter: Literal["active", "inactive", "all"] = Query(
        "active", alias="status"
    ),
    project_id: UUID | None = Query(None),
    group_id: UUID | None = Query(None),
    role: str | None = Query(None),
    search: str | None = Query(None, max_length=255),
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: DirectoryCommandsPort = Depends(get_directory_commands),
):
    """用户目录筛选统计，按最近七天活动时间聚合。"""
    return await execute_directory(
        request,
        credentials,
        commands,
        "user_stats",
        _directory_filters(status_filter, project_id, group_id, role, search),
    )


@router.get("/query", response_model=UserPage)
async def query_users(
    request: Request,
    limit: int = Query(50, ge=1, le=500),
    cursor: str | None = Query(default=None),
    include_total: bool | None = Query(default=None),
    status_filter: Literal["active", "inactive", "all"] = Query(
        "active", alias="status"
    ),
    project_id: UUID | None = Query(None),
    group_id: UUID | None = Query(None),
    role: str | None = Query(None),
    search: str | None = Query(None, max_length=255),
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: DirectoryCommandsPort = Depends(get_directory_commands),
):
    after = None
    if cursor is not None:
        cur_ts, cur_id = decode_created_uuid_cursor(cursor)
        after = {"created_at": cur_ts.isoformat(), "id": str(cur_id)}
    result = await execute_directory(
        request,
        credentials,
        commands,
        "query_users",
        {
            **_directory_filters(status_filter, project_id, group_id, role, search),
            "limit": limit,
            "after": after,
            "include_total": should_include_total(cursor, include_total),
        },
    )
    items = result["items"]
    has_more = bool(result["has_more"])
    next_cursor = (
        encode_created_cursor(items[-1]["created_at"], items[-1]["id"])
        if has_more and items
        else None
    )
    return {
        "items": items,
        "next_cursor": next_cursor,
        "has_more": has_more,
        "total": result["total"],
    }


@router.get("", response_model=list[UserOut])
async def list_users(
    request: Request,
    role: str | None = None,
    status_filter: Literal["active", "inactive", "all"] = Query(
        "active", alias="status"
    ),
    project_id: UUID | None = Query(
        None, description="可选项目过滤；project_admin 入参被忽略，强制限定到其管理项目"
    ),
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: DirectoryCommandsPort = Depends(get_directory_commands),
):
    """用户列表。
    - super_admin：默认全量；可选 `project_id` 过滤到该项目成员。
    - project_admin：
      * `role=employee`：放开限制返回全量候选（用于指派 modal 选人）。
      * 其他场景：限定到 `Project.owner_id == actor.id` 的项目成员（actor 自身始终可见）。
    """
    data = await execute_directory(
        request,
        credentials,
        commands,
        "list_users",
        {
            "role": role,
            "status": status_filter,
            "project_id": str(project_id) if project_id is not None else None,
        },
    )
    return data["users"]


_ExportFormat = Literal["csv", "json"]


@router.get("/export")
async def export_users(
    request: Request,
    format: _ExportFormat = Query("csv"),
    status_filter: Literal["active", "inactive", "all"] = Query(
        "active", alias="status"
    ),
    project_id: UUID | None = Query(None),
    group_id: UUID | None = Query(None),
    role: str | None = Query(None),
    search: str | None = Query(None, max_length=255),
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: DirectoryCommandsPort = Depends(get_directory_commands),
):
    data = await execute_directory(
        request,
        credentials,
        commands,
        "export_users",
        {
            **_directory_filters(status_filter, project_id, group_id, role, search),
            "format": format,
        },
    )
    rows = [
        {
            **row,
            "id": str(row["id"]),
            "group_id": str(row["group_id"]) if row["group_id"] else None,
            "created_at": row["created_at"].isoformat(),
        }
        for row in data["users"]
    ]
    exported_at = data["exported_at"]
    ts = exported_at.strftime("%Y%m%d_%H%M%S")
    if format == "json":
        body = json.dumps(
            {
                "_export_meta": {
                    "exported_by": data["exported_by"],
                    "exported_at": exported_at.isoformat(),
                    "request_id": data["request_id"],
                    "count": len(rows),
                },
                "users": rows,
            },
            ensure_ascii=False,
            indent=2,
        )
        media_type = "application/json; charset=utf-8"
    else:
        buf = io.StringIO()
        buf.write("\ufeff")
        buf.write(
            f"# Exported by: {data['exported_by'] or 'anonymous'}\n"
            f"# Exported at: {exported_at.isoformat()}\n"
            f"# Request ID: {data['request_id'] or ''}\n"
        )
        writer = csv.writer(buf)
        writer.writerow(
            [
                "id",
                "email",
                "name",
                "role",
                "group_name",
                "group_id",
                "status",
                "created_at",
            ]
        )
        for row in rows:
            writer.writerow(
                [
                    row["id"],
                    csv_literal(row["email"]),
                    csv_literal(row["name"]),
                    row["role"],
                    csv_literal(row["group_name"] or ""),
                    row["group_id"] or "",
                    row["status"],
                    row["created_at"],
                ]
            )
        body = buf.getvalue()
        media_type = "text/csv; charset=utf-8"
    return StreamingResponse(
        iter([body]),
        media_type=media_type,
        headers={"Content-Disposition": f'attachment; filename="users_{ts}.{format}"'},
    )


@router.post(
    "/invite",
    response_model=InvitationCreated,
    status_code=status.HTTP_201_CREATED,
)
async def invite_user(
    payload: InvitationCreate,
    request: Request,
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: InvitationCommandsPort = Depends(get_invitation_manager_commands),
):
    return await execute_invitation(
        request,
        credentials,
        commands,
        "create_invitation",
        payload.model_dump(mode="json"),
    )


@router.post("/bulk-invite/preview", response_model=BulkInviteResponse)
async def preview_bulk_invites(
    payload: BulkInviteRequest,
    request: Request,
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: InvitationCommandsPort = Depends(get_invitation_manager_commands),
):
    return await execute_invitation(
        request,
        credentials,
        commands,
        "preview_invitation_batch",
        payload.model_dump(mode="json"),
    )


@router.post("/bulk-invite", response_model=BulkInviteResponse)
async def apply_bulk_invites(
    payload: BulkInviteRequest,
    request: Request,
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: InvitationCommandsPort = Depends(get_invitation_manager_commands),
):
    return await execute_invitation(
        request,
        credentials,
        commands,
        "apply_invitation_batch",
        payload.model_dump(mode="json"),
    )


@router.post("/groups/bulk/preview", response_model=BulkGroupAssignmentPreview)
async def preview_bulk_group_assignment(
    payload: BulkGroupAssignmentRequest,
    request: Request,
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: GroupCommandsPort = Depends(get_group_commands),
):
    return await execute_group(
        request,
        credentials,
        commands,
        "preview_group_assignments",
        payload.model_dump(mode="json"),
    )


@router.post("/groups/bulk", response_model=BulkGroupAssignmentResponse)
async def apply_bulk_group_assignment(
    payload: BulkGroupAssignmentRequest,
    request: Request,
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: GroupCommandsPort = Depends(get_group_commands),
):
    return await execute_group(
        request,
        credentials,
        commands,
        "apply_group_assignments",
        payload.model_dump(mode="json"),
    )


class RoleChangePayload(BaseModel):
    role: str


@router.get("/{user_id}/role/preview", response_model=RoleImpactPreview)
async def preview_user_role_change(
    user_id: UUID,
    request: Request,
    role: str = Query(..., min_length=1),
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: PlatformRoleCommandsPort = Depends(get_platform_role_commands),
):
    """Preview a platform-role change with current project and work blockers."""
    return await execute_platform_role(
        request, credentials, commands, "preview_role_change", user_id, role
    )


@router.patch("/{user_id}/role", response_model=UserOut)
async def change_user_role(
    user_id: str,
    payload: RoleChangePayload,
    request: Request,
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: PlatformRoleCommandsPort = Depends(get_platform_role_commands),
):
    """Change a platform role while preserving existing project responsibilities.

    A platform-role edit never cascades into any project's membership; project
    responsibility is changed through the project member role endpoints.
    """

    data = await execute_platform_role(
        request, credentials, commands, "change_platform_role", user_id, payload.role
    )
    return data["user"]


class AdminResetPasswordResponse(BaseModel):
    temp_password: str = Field(repr=False)
    message: str
    target_email: str


_ADMIN_PW_UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ"
_ADMIN_PW_LOWER = "abcdefghijkmnopqrstuvwxyz"
_ADMIN_PW_DIGITS = "23456789"
_ADMIN_PW_SYMBOLS = "!@#$%^&*-_=+"
_ADMIN_PW_ALL = _ADMIN_PW_UPPER + _ADMIN_PW_LOWER + _ADMIN_PW_DIGITS + _ADMIN_PW_SYMBOLS
_ROLE_RANKS = {
    "super_admin": 0,
    "project_admin": 1,
    "reviewer": 2,
    "employee": 3,
    "annotator": 3,
    "viewer": 4,
}


def _generate_temp_password(length: int = 16) -> str:
    import secrets

    rng = secrets.SystemRandom()
    chars = [
        rng.choice(_ADMIN_PW_UPPER),
        rng.choice(_ADMIN_PW_LOWER),
        rng.choice(_ADMIN_PW_DIGITS),
        rng.choice(_ADMIN_PW_SYMBOLS),
        *(rng.choice(_ADMIN_PW_ALL) for _ in range(length - 4)),
    ]
    rng.shuffle(chars)
    return "".join(chars)


@router.post(
    "/{user_id}/admin-reset-password",
    response_model=AdminResetPasswordResponse,
    status_code=200,
)
@limiter.limit("3/minute")
async def admin_reset_password(
    user_id: UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(
        require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)
    ),
):
    import asyncio
    from sqlalchemy import select
    from sqlalchemy.exc import DBAPIError
    from app.db.models.project import Project
    from app.db.models.project_member import ProjectMember
    from app.db.models.user import User
    from app.db.pg_errors import raise_for_pg_contention
    from app.modules.identity.security import hash_password
    from app.services.audit import AuditAction, AuditService

    try:
        target = (
            await db.execute(
                select(User).where(User.id == user_id).with_for_update(nowait=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        raise_for_pg_contention(exc, detail="账号正在更新，请刷新后重试")
        raise
    if target is None or not target.is_active:
        raise HTTPException(status_code=404, detail="用户不存在")
    if target.id == actor.id:
        raise HTTPException(
            status_code=400, detail="不能给自己重置密码（请用「修改密码」）"
        )
    actor_role = getattr(actor.role, "value", actor.role)
    target_role = getattr(target.role, "value", target.role)
    if _ROLE_RANKS.get(target_role, 99) <= _ROLE_RANKS.get(actor_role, 99):
        raise HTTPException(status_code=403, detail="只能重置等级低于你的用户的密码")
    if actor_role == "project_admin" and target_role != "employee":
        in_scope = (
            await db.execute(
                select(ProjectMember.id)
                .join(Project, Project.id == ProjectMember.project_id)
                .where(
                    Project.owner_id == actor.id,
                    ProjectMember.user_id == target.id,
                )
                .limit(1)
            )
        ).scalar_one_or_none()
        if in_scope is None:
            raise HTTPException(status_code=403, detail="该用户不在你管理的项目内")

    temp_password = _generate_temp_password()
    target.password_hash = await asyncio.to_thread(hash_password, temp_password)
    target.password_admin_reset_at = datetime.now(timezone.utc)
    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.USER_PASSWORD_ADMIN_RESET,
        target_type="user",
        target_id=target.id,
        request=request,
        status_code=200,
        detail={"target_email": target.email, "target_role": target_role},
    )
    await db.commit()

    return AdminResetPasswordResponse(
        temp_password=temp_password,
        message="请通过安全渠道告知用户首次登录后立即修改密码",
        target_email=target.email,
    )


class DeleteUserPayload(BaseModel):
    """可选转交目标 —— 当 target 仍持有未完成任务时必填。"""

    transfer_to_user_id: UUID | None = None


@router.delete("/{user_id}", response_model=UserOut)
async def delete_user(
    user_id: str,
    request: Request,
    payload: DeleteUserPayload | None = Body(None),
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: DeletionCommandsPort = Depends(get_deletion_commands),
):
    """Soft-delete with current manager authority and the existing task handoff rules."""
    return await execute_deletion(
        request,
        credentials,
        commands,
        user_id,
        payload.transfer_to_user_id if payload else None,
    )


@router.post("/{user_id}/deactivate", response_model=UserOut)
async def deactivate_user(
    user_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(
        require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)
    ),
):
    """Suspend an account with current manager authority and retained reservations."""
    from sqlalchemy import select, text
    from sqlalchemy.exc import DBAPIError
    from app.db.models.user import User
    from app.db.pg_errors import raise_for_pg_contention
    from app.services.audit import AuditAction, AuditService
    from app.services.identity_helpers import (
        other_unreserved_super_admin_count,
        retire_account_credentials,
        serialize_user_out,
        target_project_ownership_scope,
    )

    try:
        target_uuid = UUID(str(user_id))
    except (ValueError, TypeError, AttributeError):
        raise HTTPException(status_code=404, detail="用户不存在") from None
    if target_uuid == actor.id:
        raise HTTPException(status_code=400, detail="不能停用自己")
    try:
        target = (
            await db.execute(
                select(User).where(User.id == target_uuid).with_for_update(nowait=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        raise_for_pg_contention(exc, detail="账号正在更新，请刷新后重试")
        raise
    if target is None:
        raise HTTPException(status_code=404, detail="用户不存在")

    actor_role = getattr(actor.role, "value", actor.role)
    target_role = getattr(target.role, "value", target.role)
    if not target.is_active:
        return await serialize_user_out(db, target)

    if actor_role == "project_admin":
        if target_role != "employee":
            raise HTTPException(
                status_code=403, detail="项目管理员仅能停用标注员/审核员账号"
            )
        _, all_owned = await target_project_ownership_scope(
            db, actor_id=actor.id, target_user_id=target.id
        )
        if not all_owned:
            raise HTTPException(
                status_code=403, detail="该用户跨多个项目，须由超级管理员处理"
            )

    if target_role == "super_admin":
        if await other_unreserved_super_admin_count(db, target.id) == 0:
            raise HTTPException(status_code=400, detail="不能停用最后一名超级管理员")

    now = datetime.now(timezone.utc)
    target.is_active = False
    target.account_status = "suspended"
    target.disabled_kind = "suspended"
    target.disabled_at = now
    target.disabled_by = actor.id
    target.disabled_reason = "管理员停用账号"
    target.deactivation_requested_at = None
    target.deactivation_reason = None
    target.deactivation_scheduled_at = None
    await db.execute(
        text(
            "UPDATE public.identity_deactivation_requests "
            "SET state = 'cancelled', updated_at = :now "
            "WHERE user_id = :uid AND state = 'pending'"
        ),
        {"now": now, "uid": target.id},
    )
    await db.execute(
        text(
            "UPDATE public.identity_account_presence "
            "SET status = 'offline' WHERE user_id = :uid"
        ),
        {"uid": target.id},
    )
    await retire_account_credentials(db, target.id)
    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.USER_DEACTIVATE,
        target_type="user",
        target_id=target.id,
        request=request,
        status_code=200,
        detail={"email": target.email},
    )
    await db.commit()
    return await serialize_user_out(db, target)


@router.get(
    "/{user_id}/offboarding-preview",
    response_model=OffboardingPreview,
)
async def offboarding_preview(
    user_id: UUID,
    request: Request,
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: OffboardingCommandsPort = Depends(get_offboarding_commands),
):
    """Return a complete, versioned handoff snapshot without mutating data."""

    return await execute_offboarding(
        request, credentials, commands, "preview_offboarding", user_id
    )


@router.post(
    "/{user_id}/offboarding",
    response_model=OffboardingResult,
)
async def offboarding_commit(
    user_id: UUID,
    payload: OffboardingCommitRequest,
    request: Request,
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: OffboardingCommandsPort = Depends(get_offboarding_commands),
):
    """Atomically transfer current responsibilities and suspend the account."""

    return await execute_offboarding(
        request,
        credentials,
        commands,
        "commit_offboarding",
        user_id,
        payload.model_dump(mode="json"),
    )


@router.post(
    "/{user_id}/reactivate",
    response_model=UserOut,
)
async def reactivate_user(
    user_id: UUID,
    request: Request,
    payload: ReactivateRequest | None = Body(None),
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(
        require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)
    ),
):
    """Reactivate a suspended account and retire its previous credentials."""
    from sqlalchemy import select, text
    from sqlalchemy.exc import DBAPIError
    from app.db.models.user import User
    from app.db.pg_errors import raise_for_pg_contention
    from app.services.audit import AuditAction, AuditService
    from app.services.identity_helpers import (
        retire_account_credentials,
        serialize_user_out,
        target_project_ownership_scope,
    )

    if user_id == actor.id:
        raise HTTPException(status_code=400, detail="不能恢复自己")
    try:
        target = (
            await db.execute(
                select(User).where(User.id == user_id).with_for_update(nowait=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        raise_for_pg_contention(exc, detail="账号正在更新，请刷新后重试")
        raise
    if target is None:
        raise HTTPException(status_code=404, detail="用户不存在")

    actor_role = getattr(actor.role, "value", actor.role)
    target_role = getattr(target.role, "value", target.role)
    if actor_role == "project_admin":
        if target_role != "employee":
            raise HTTPException(status_code=403, detail="项目管理员不能恢复该角色")
        has_projects, all_owned = await target_project_ownership_scope(
            db, actor_id=actor.id, target_user_id=target.id
        )
        if not has_projects:
            raise HTTPException(status_code=403, detail="该用户不在你管理的项目内")
        if not all_owned:
            raise HTTPException(
                status_code=403, detail="该用户存在不在你管理范围内的项目"
            )

    if target.is_active:
        raise HTTPException(status_code=409, detail="账号当前已启用")
    if target.disabled_kind not in ("suspended", "emergency_suspended"):
        raise HTTPException(status_code=409, detail="该停用状态不可恢复")

    await retire_account_credentials(db, target.id)
    target.is_active = True
    target.account_status = "active"
    target.disabled_kind = None
    target.disabled_at = None
    target.disabled_by = None
    target.disabled_reason = None
    await db.execute(
        text(
            "UPDATE public.identity_account_presence "
            "SET status = 'offline' WHERE user_id = :uid"
        ),
        {"uid": target.id},
    )
    reason_present = bool(payload and payload.reason and payload.reason.strip())
    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.USER_REACTIVATE,
        target_type="user",
        target_id=target.id,
        request=request,
        status_code=200,
        detail={"reason_present": reason_present},
    )
    await db.commit()
    return await serialize_user_out(db, target)


class GroupAssignPayload(BaseModel):
    group_id: str | None = None


@router.patch("/{user_id}/group", response_model=UserOut)
async def assign_user_group(
    user_id: str,
    payload: GroupAssignPayload,
    request: Request,
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: GroupCommandsPort = Depends(get_group_commands),
):
    try:
        target_id = str(UUID(user_id))
    except ValueError:
        raise HTTPException(status_code=404, detail="用户不存在") from None
    group_id = None
    if payload.group_id:
        try:
            group_id = str(UUID(payload.group_id))
        except ValueError:
            raise HTTPException(status_code=404, detail="数据组不存在") from None
    data = await execute_group(
        request,
        credentials,
        commands,
        "assign_user_group",
        {"user_id": target_id, "group_id": group_id},
    )
    return data["account"]
