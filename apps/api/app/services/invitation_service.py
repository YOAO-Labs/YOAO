"""Direct SQLAlchemy service for user invitations, registration, acceptance, and mail."""

from __future__ import annotations

import asyncio
import json
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import HTTPException, Request
from sqlalchemy import and_, case, func, or_, select, text, tuple_
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.core.cursor import (
    decode_created_uuid_cursor,
    encode_created_cursor,
    should_include_total,
)
from app.db.models.audit_log import AuditLog
from app.db.models.group import Group
from app.db.models.project import Project
from app.db.models.project_member import ProjectMember
from app.db.models.task_batch import TaskBatch
from app.db.models.user import User
from app.db.models.user_invitation import UserInvitation
from app.db.pg_errors import is_pg_contention_error
from app.middleware.request_id import request_id_var
from app.modules.identity.recovery_crypto import (
    mail_encryption_id,
    mail_key_from_secret,
    token_hash,
)
from app.modules.identity.security import create_access_token, hash_password
from app.schemas.invitation import (
    AcceptInvitationRequest,
    AcceptInvitationResponse,
    InvitationAcceptance,
    InvitationCreate,
    InvitationCreated,
    InvitationOut,
    InvitationResendResponse,
    InvitationResolve,
    RegisterRequest,
    RegisterResponse,
)
from app.schemas.management import (
    BulkInviteRequest,
    BulkInviteResponse,
    BulkInviteResultItem,
    InvitationPage,
    InvitationSendEmailResponse,
    InvitationStats,
)
from app.schemas.user import UserOut
from app.services.audit import audit_origin_from_request
from app.services.identity_contracts import IdentityActorFacts
from app.services.identity_helpers import serialize_user_out
from app.services.system_settings_service import SystemSettingsService
from cryptography.fernet import Fernet

_ALLOWED_PLATFORM_ROLES = {"super_admin", "project_admin", "employee", "viewer"}
_ALLOWED_PROJECT_ROLES = {"annotator", "reviewer", "viewer"}


def _invite_url(base_url: str, token: str) -> str:
    return f"{base_url.rstrip('/')}/register?token={token}"


def _new_token() -> str:
    return secrets.token_urlsafe(32)


def _normalize_email(raw: str) -> str:
    value = (raw or "").strip().lower()
    if "@" not in value or len(value) < 3 or len(value) > 255:
        raise ValueError("邮箱格式不正确")
    return value


def _normalize_group_name(raw: str | None) -> str | None:
    if raw is None:
        return None
    stripped = raw.strip()
    if not stripped:
        return None
    if len(stripped) > 100:
        raise ValueError("数据组名称长度不能超过 100 个字符")
    return stripped


def _effective_project_role(inv: UserInvitation) -> str | None:
    if inv.project_id is None:
        return None
    if inv.project_role:
        return inv.project_role
    if inv.role in _ALLOWED_PROJECT_ROLES:
        return inv.role
    return None


def _mail_error_message(code: str | None) -> str:
    if code == "not_configured":
        return "SMTP 未完整配置（host / port / from 必填）"
    if code == "message_invalid":
        return "SMTP 邮件内容无效"
    if code:
        return f"SMTP 发送失败: {code}"
    return "邀请邮件发送结果暂未确认，请稍后重试"


def _mail_key() -> str:
    configured = (settings.identity_mail_encryption_key or "").strip()
    if configured:
        return configured
    return mail_key_from_secret(settings.secret_key)


async def _frontend_base_url(db: AsyncSession) -> str:
    value = await SystemSettingsService.get(db, "frontend_base_url")
    if isinstance(value, str) and value.strip():
        return value.strip()
    return settings.frontend_base_url


def _record_audit(
    db: AsyncSession,
    *,
    action: str,
    actor_id: uuid.UUID,
    actor_email: str,
    actor_role: str,
    target_type: str,
    target_id: str,
    request: Request,
    detail: dict[str, Any],
    status_code: int = 200,
) -> None:
    origin = audit_origin_from_request(request)
    db.add(
        AuditLog(
            actor_id=actor_id,
            actor_email=actor_email,
            actor_role=actor_role,
            action=action,
            target_type=target_type,
            target_id=target_id,
            method=origin.method,
            path=origin.path,
            status_code=status_code,
            ip=origin.ip,
            request_id=request_id_var.get() or None,
            detail_json=detail,
        )
    )


async def _serialize_invitations(
    db: AsyncSession, rows: list[UserInvitation]
) -> list[InvitationOut]:
    if not rows:
        return []
    project_ids = {r.project_id for r in rows if r.project_id is not None}
    inviter_ids = {r.invited_by for r in rows}
    projects: dict[uuid.UUID, str] = {}
    if project_ids:
        p_rows = (
            await db.execute(
                select(Project.id, Project.name).where(Project.id.in_(project_ids))
            )
        ).all()
        projects = {pid: name for pid, name in p_rows}
    inviters: dict[uuid.UUID, str] = {}
    if inviter_ids:
        u_rows = (
            await db.execute(select(User.id, User.name).where(User.id.in_(inviter_ids)))
        ).all()
        inviters = {uid: name for uid, name in u_rows}
    return [
        InvitationOut(
            id=r.id,
            email=r.email,
            role=r.role,
            group_name=r.group_name,
            project_id=r.project_id,
            project_name=projects.get(r.project_id) if r.project_id else None,
            project_member_role=_effective_project_role(r),
            status=r.status,
            expires_at=r.expires_at,
            invited_by=r.invited_by,
            invited_by_name=inviters.get(r.invited_by),
            accepted_at=r.accepted_at,
            revoked_at=r.revoked_at,
            created_at=r.created_at,
        )
        for r in rows
    ]


async def _invitation_filter_conditions(
    db: AsyncSession,
    actor: IdentityActorFacts,
    *,
    status_filter: str = "all",
    scope: str = "me",
    project_id: uuid.UUID | None = None,
    role: str | None = None,
    email: str | None = None,
    search: str | None = None,
    created_from: datetime | None = None,
    created_to: datetime | None = None,
) -> list[Any]:
    now = datetime.now(timezone.utc)
    actor_role = getattr(actor.role, "value", actor.role)
    conditions: list[Any] = []
    if scope == "me" or actor_role != "super_admin":
        if actor_role == "super_admin":
            conditions.append(UserInvitation.invited_by == actor.id)
        else:
            owned_pids = select(Project.id).where(Project.owner_id == actor.id)
            if scope == "all":
                conditions.append(
                    or_(
                        UserInvitation.invited_by == actor.id,
                        UserInvitation.project_id.in_(owned_pids),
                    )
                )
            else:
                conditions.append(UserInvitation.invited_by == actor.id)

    if status_filter == "pending":
        conditions.append(
            and_(
                UserInvitation.accepted_at.is_(None),
                UserInvitation.revoked_at.is_(None),
                UserInvitation.expires_at > now,
            )
        )
    elif status_filter == "accepted":
        conditions.append(UserInvitation.accepted_at.is_not(None))
    elif status_filter == "revoked":
        conditions.append(
            and_(
                UserInvitation.accepted_at.is_(None),
                UserInvitation.revoked_at.is_not(None),
            )
        )
    elif status_filter == "expired":
        conditions.append(
            and_(
                UserInvitation.accepted_at.is_(None),
                UserInvitation.revoked_at.is_(None),
                UserInvitation.expires_at <= now,
            )
        )

    if project_id is not None:
        conditions.append(UserInvitation.project_id == project_id)
    if role:
        conditions.append(UserInvitation.role == role)
    if email and email.strip():
        conditions.append(UserInvitation.email.ilike(f"%{email.strip()}%"))
    if search and search.strip():
        term = f"%{search.strip()}%"
        conditions.append(
            or_(
                UserInvitation.email.ilike(term),
                UserInvitation.group_name.ilike(term),
            )
        )
    if created_from is not None:
        conditions.append(UserInvitation.created_at >= created_from)
    if created_to is not None:
        conditions.append(UserInvitation.created_at <= created_to)
    return conditions


async def _validate_invitation_item(
    db: AsyncSession,
    actor: IdentityActorFacts,
    *,
    email: str,
    role: str,
    group_name: str | None,
    project_id: uuid.UUID | None,
    project_member_role: str | None,
) -> tuple[str, str, str | None, Project | None, str | None]:
    actor_role = getattr(actor.role, "value", actor.role)
    normalized_email = _normalize_email(email)
    normalized_group = _normalize_group_name(group_name)
    if role not in _ALLOWED_PLATFORM_ROLES:
        raise ValueError(f"无效的平台角色: {role}")
    if actor_role == "project_admin" and role in {"super_admin", "project_admin"}:
        raise PermissionError("项目管理员不能邀请管理员角色")

    project: Project | None = None
    effective_project_role: str | None = None
    if project_id is not None:
        if role in {"super_admin", "project_admin"}:
            raise ValueError(
                "账号平台角色与项目职责不兼容：员工可持有标注员/质检员/观察者，"
                "平台观察者仅可持有观察者，管理员通过项目负责人身份管理项目"
            )
        effective_project_role = project_member_role or (
            "viewer" if role == "viewer" else "annotator"
        )
        if effective_project_role not in _ALLOWED_PROJECT_ROLES:
            raise ValueError(
                "目标项目只能分配标注员、审核员或观察者角色；超级管理员和项目管理员是全局角色"
            )
        if role == "viewer" and effective_project_role != "viewer":
            raise ValueError("平台观察者仅可分配项目观察者职责")
        project = (
            await db.execute(select(Project).where(Project.id == project_id))
        ).scalar_one_or_none()
        if project is None:
            raise LookupError("目标项目不存在")
        if actor_role == "project_admin" and project.owner_id != actor.id:
            raise PermissionError("仅能邀请用户加入自己负责的项目")
    elif actor_role == "project_admin":
        raise PermissionError("项目管理员邀请成员时必须指定自己负责的项目")

    existing_user = (
        await db.execute(select(User).where(User.email == normalized_email))
    ).scalar_one_or_none()
    if existing_user is not None:
        if project is None:
            raise ValueError(
                f"邮箱 {normalized_email} 已注册，请选择目标项目后邀请该用户加入"
            )
        existing_role = getattr(existing_user.role, "value", existing_user.role)
        if existing_role not in {"employee", "viewer"} or (
            existing_role == "viewer" and effective_project_role != "viewer"
        ):
            raise ValueError("该账号当前平台角色与目标项目职责不兼容")
        already_member = (
            await db.execute(
                select(ProjectMember.id).where(
                    ProjectMember.project_id == project.id,
                    ProjectMember.user_id == existing_user.id,
                )
            )
        ).scalar_one_or_none()
        if already_member is not None:
            raise ValueError("该账号已是目标项目成员")

    return (
        normalized_email,
        role,
        normalized_group,
        project,
        effective_project_role,
    )


async def _check_daily_quota(
    db: AsyncSession, actor_id: uuid.UUID, needed: int = 1
) -> None:
    limit = settings.max_invitations_per_day
    if limit <= 0:
        return
    since = datetime.now(timezone.utc) - timedelta(days=1)
    count = int(
        (
            await db.execute(
                select(func.count())
                .select_from(UserInvitation)
                .where(
                    UserInvitation.invited_by == actor_id,
                    UserInvitation.created_at >= since,
                )
            )
        ).scalar_one()
    )
    if count + needed > limit:
        raise HTTPException(
            status_code=429,
            detail=f"24 小时内最多发送 {limit} 条邀请，请稍后再试",
        )


async def _active_batch_count(
    db: AsyncSession, project_id: uuid.UUID, user_id: uuid.UUID, role: str
) -> int:
    col = TaskBatch.annotator_id if role == "annotator" else TaskBatch.reviewer_id
    return int(
        (
            await db.execute(
                select(func.count())
                .select_from(TaskBatch)
                .where(
                    TaskBatch.project_id == project_id,
                    col == user_id,
                    TaskBatch.status != "archived",
                )
            )
        ).scalar_one()
    )


async def resolve_invitation_direct(db: AsyncSession, token: str) -> InvitationResolve:
    if not 1 <= len(token) <= 64:
        raise HTTPException(status_code=404, detail="邀请链接无效")
    inv = (
        await db.execute(select(UserInvitation).where(UserInvitation.token == token))
    ).scalar_one_or_none()
    if inv is None:
        raise HTTPException(status_code=404, detail="邀请链接无效")
    if inv.accepted_at is not None:
        raise HTTPException(status_code=410, detail="该邀请已被使用")
    if inv.revoked_at is not None:
        raise HTTPException(status_code=410, detail="该邀请已撤销")
    if inv.expires_at <= datetime.now(timezone.utc):
        raise HTTPException(status_code=410, detail="该邀请已过期")

    project_name: str | None = None
    if inv.project_id is not None:
        project_name = (
            await db.execute(select(Project.name).where(Project.id == inv.project_id))
        ).scalar_one_or_none()
    inviter_name = (
        await db.execute(select(User.name).where(User.id == inv.invited_by))
    ).scalar_one_or_none()
    return InvitationResolve(
        email=inv.email,
        role=inv.role,
        group_name=inv.group_name,
        project_id=inv.project_id,
        project_name=project_name,
        project_member_role=_effective_project_role(inv),
        expires_at=inv.expires_at,
        invited_by_name=inviter_name,
    )


async def register_via_invitation_direct(
    db: AsyncSession, payload: RegisterRequest, request: Request
) -> RegisterResponse:
    if not 1 <= len(payload.token) <= 64:
        raise HTTPException(status_code=404, detail="邀请链接无效")
    try:
        inv = (
            await db.execute(
                select(UserInvitation)
                .where(UserInvitation.token == payload.token)
                .with_for_update(nowait=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        if is_pg_contention_error(exc):
            raise HTTPException(
                status_code=409, detail="邀请正在处理中，请稍后重试"
            ) from None
        raise
    if inv is None:
        raise HTTPException(status_code=404, detail="邀请链接无效")
    now = datetime.now(timezone.utc)
    if inv.accepted_at is not None:
        raise HTTPException(status_code=410, detail="该邀请已被使用")
    if inv.revoked_at is not None:
        raise HTTPException(status_code=410, detail="该邀请已撤销")
    if inv.expires_at <= now:
        raise HTTPException(status_code=410, detail="该邀请已过期")

    inviter = (
        await db.execute(select(User).where(User.id == inv.invited_by))
    ).scalar_one_or_none()
    inviter_role = getattr(inviter.role, "value", inviter.role) if inviter else None
    if (
        inviter is None
        or not inviter.is_active
        or inviter_role not in {"super_admin", "project_admin"}
    ):
        raise HTTPException(status_code=403, detail="邀请人已停用或不再具备管理权限")
    if inv.role in {"super_admin", "project_admin"} and inviter_role != "super_admin":
        raise HTTPException(status_code=403, detail="该邀请权限已失效")

    project: Project | None = None
    owner: User | None = None
    if inv.project_id is not None:
        project = (
            await db.execute(select(Project).where(Project.id == inv.project_id))
        ).scalar_one_or_none()
        if project is None:
            raise HTTPException(status_code=409, detail="目标项目已删除，无法接受邀请")
        if inviter_role == "project_admin" and project.owner_id != inv.invited_by:
            raise HTTPException(status_code=403, detail="邀请人已不再管理目标项目")
        if project.owner_id is not None:
            owner = (
                await db.execute(select(User).where(User.id == project.owner_id))
            ).scalar_one_or_none()
        owner_role = getattr(owner.role, "value", owner.role) if owner else None
        if (
            owner is None
            or not owner.is_active
            or owner_role not in {"super_admin", "project_admin"}
        ):
            raise HTTPException(status_code=409, detail="目标项目当前没有可用的负责人")

    if inv.role not in _ALLOWED_PLATFORM_ROLES:
        raise HTTPException(
            status_code=400, detail="该邀请包含已失效的账号角色，请联系管理员重发"
        )
    if inv.project_id is not None and inv.role in {"super_admin", "project_admin"}:
        raise HTTPException(
            status_code=400,
            detail="账号平台角色与项目职责不兼容：员工可持有标注员/质检员/观察者，"
            "平台观察者仅可持有观察者，管理员通过项目负责人身份管理项目",
        )
    existing = (
        await db.execute(select(User.id).where(User.email == inv.email))
    ).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(
            status_code=409, detail="该邮箱已注册，请让该用户登录后确认项目邀请"
        )

    group_id: uuid.UUID | None = None
    group_name = (inv.group_name or "").strip() or None
    if group_name is not None:
        if len(group_name) > 100:
            raise HTTPException(
                status_code=400, detail="邀请中的数据组名称无效，请联系管理员重发邀请"
            )
        group = (
            await db.execute(select(Group).where(Group.name == group_name))
        ).scalar_one_or_none()
        if group is None:
            group = Group(name=group_name, created_by=inv.invited_by)
            db.add(group)
            await db.flush()
        group_id = group.id
        group_name = group.name
        inv.group_name = group_name

    user = User(
        email=inv.email,
        name=payload.name.strip(),
        password_hash=hash_password(payload.password),
        credential_generation=0,
        role=inv.role,
        group_name=group_name,
        group_id=group_id,
        is_active=True,
        account_status="active",
        email_verified_at=now,
    )
    db.add(user)
    await db.flush()

    await db.execute(
        text(
            "INSERT INTO public.identity_account_presence (user_id, status, last_seen_at) "
            "VALUES (:uid, 'online', :now) "
            "ON CONFLICT (user_id) DO UPDATE SET status = 'online', last_seen_at = :now"
        ),
        {"uid": user.id, "now": now},
    )

    project_role = _effective_project_role(inv)
    if project is not None and project_role is not None:
        db.add(
            ProjectMember(
                project_id=project.id,
                user_id=user.id,
                role=project_role,
                invited_by=inv.invited_by,
            )
        )

    inv.accepted_at = now
    inv.accepted_user_id = user.id

    active_batches = 0
    if project is not None and project_role in {"annotator", "reviewer"}:
        active_batches = await _active_batch_count(
            db, project.id, user.id, project_role
        )
    if project is None:
        next_action = "wait_for_allocation"
        next_action_label = "等待管理员分配项目"
    elif active_batches > 0:
        next_action = "start_work"
        next_action_label = "开始工作"
    else:
        next_action = "wait_for_allocation"
        next_action_label = "等待分派"

    acceptance = InvitationAcceptance(
        project_id=project.id if project else None,
        project_name=project.name if project else None,
        project_member_role=project_role,
        next_action=next_action,
        next_action_label=next_action_label,
        responsible_person_name=owner.name if owner else None,
        active_batch_count=active_batches,
    )

    _record_audit(
        db,
        action="user.register",
        actor_id=user.id,
        actor_email=user.email,
        actor_role=inv.role,
        target_type="user",
        target_id=str(user.id),
        request=request,
        status_code=201,
        detail={
            "email": user.email,
            "role": inv.role,
            "invitation_id": str(inv.id),
            "project_id": str(inv.project_id) if inv.project_id else None,
        },
    )

    user_out = await serialize_user_out(db, user)
    await db.commit()
    access_token = create_access_token(
        str(user.id),
        inv.role,
        secret=settings.secret_key,
        expire_minutes=settings.access_token_expire_minutes,
        gen=0,
    )
    return RegisterResponse(
        access_token=access_token,
        token_type="bearer",
        user=UserOut(**user_out),
        email_verification_required=False,
        acceptance=acceptance,
    )


async def accept_invitation_direct(
    db: AsyncSession,
    actor: IdentityActorFacts,
    payload: AcceptInvitationRequest,
    request: Request,
) -> AcceptInvitationResponse:
    if not 1 <= len(payload.token) <= 64:
        raise HTTPException(status_code=404, detail="邀请链接无效")
    try:
        inv = (
            await db.execute(
                select(UserInvitation)
                .where(UserInvitation.token == payload.token)
                .with_for_update(nowait=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        if is_pg_contention_error(exc):
            raise HTTPException(
                status_code=409, detail="邀请正在处理中，请稍后重试"
            ) from None
        raise
    if inv is None:
        raise HTTPException(status_code=404, detail="邀请链接无效")
    now = datetime.now(timezone.utc)
    if inv.accepted_at is not None:
        raise HTTPException(status_code=410, detail="该邀请已被使用")
    if inv.revoked_at is not None:
        raise HTTPException(status_code=410, detail="该邀请已撤销")
    if inv.expires_at <= now:
        raise HTTPException(status_code=410, detail="该邀请已过期")

    if inv.project_id is None:
        raise HTTPException(
            status_code=400,
            detail="该邀请仅用于创建新账号，已有账号只能接受带目标项目的邀请",
        )
    project_role = _effective_project_role(inv)
    if project_role not in _ALLOWED_PROJECT_ROLES:
        raise HTTPException(
            status_code=400,
            detail="目标项目只能分配标注员、审核员或观察者角色；超级管理员和项目管理员是全局角色",
        )
    if actor.email != inv.email:
        raise HTTPException(
            status_code=403,
            detail="当前登录邮箱与邀请邮箱不一致，请使用被邀请邮箱登录",
        )
    actor_role = getattr(actor.role, "value", actor.role)
    if actor_role not in {"employee", "viewer"} or (
        actor_role == "viewer" and project_role != "viewer"
    ):
        raise HTTPException(
            status_code=400,
            detail="当前账号平台角色与目标项目职责不兼容",
        )

    project = (
        await db.execute(select(Project).where(Project.id == inv.project_id))
    ).scalar_one_or_none()
    if project is None:
        raise HTTPException(status_code=409, detail="目标项目已删除，无法接受邀请")
    owner = (
        (
            await db.execute(select(User).where(User.id == project.owner_id))
        ).scalar_one_or_none()
        if project.owner_id
        else None
    )
    owner_role = getattr(owner.role, "value", owner.role) if owner else None
    if (
        owner is None
        or not owner.is_active
        or owner_role not in {"super_admin", "project_admin"}
    ):
        raise HTTPException(status_code=409, detail="目标项目当前没有可用的负责人")

    existing_member = (
        await db.execute(
            select(ProjectMember.id).where(
                ProjectMember.project_id == project.id,
                ProjectMember.user_id == actor.id,
            )
        )
    ).scalar_one_or_none()
    if existing_member is not None:
        raise HTTPException(status_code=409, detail="该账号已是目标项目成员")

    db.add(
        ProjectMember(
            project_id=project.id,
            user_id=actor.id,
            role=project_role,
            invited_by=inv.invited_by,
        )
    )
    inv.accepted_at = now
    inv.accepted_user_id = actor.id

    active_batches = 0
    if project_role in {"annotator", "reviewer"}:
        active_batches = await _active_batch_count(
            db, project.id, actor.id, project_role
        )
    acceptance = InvitationAcceptance(
        project_id=project.id,
        project_name=project.name,
        project_member_role=project_role,
        next_action="start_work" if active_batches > 0 else "wait_for_allocation",
        next_action_label="开始工作" if active_batches > 0 else "等待分派",
        responsible_person_name=owner.name,
        active_batch_count=active_batches,
    )
    _record_audit(
        db,
        action="user.invite_accept_existing",
        actor_id=actor.id,
        actor_email=actor.email,
        actor_role=actor_role,
        target_type="invitation",
        target_id=str(inv.id),
        request=request,
        detail={"email": actor.email, "project_id": str(project.id)},
    )
    user_row = (await db.execute(select(User).where(User.id == actor.id))).scalar_one()
    user_out = await serialize_user_out(db, user_row)
    await db.commit()
    return AcceptInvitationResponse(
        user=UserOut(**user_out),
        acceptance=acceptance,
    )


async def list_invitations_direct(
    db: AsyncSession,
    actor: IdentityActorFacts,
    *,
    status_filter: str = "all",
    scope: str = "me",
) -> list[InvitationOut]:
    conditions = await _invitation_filter_conditions(
        db, actor, status_filter=status_filter, scope=scope
    )
    rows = list(
        (
            await db.execute(
                select(UserInvitation)
                .where(*conditions)
                .order_by(UserInvitation.created_at.desc(), UserInvitation.id.desc())
                .limit(500)
            )
        )
        .scalars()
        .all()
    )
    return await _serialize_invitations(db, rows)


async def query_invitations_direct(
    db: AsyncSession,
    actor: IdentityActorFacts,
    *,
    limit: int = 50,
    cursor: str | None = None,
    include_total: bool | None = None,
    status_filter: str = "all",
    scope: str = "me",
    project_id: uuid.UUID | None = None,
    role: str | None = None,
    email: str | None = None,
    search: str | None = None,
    created_from: datetime | None = None,
    created_to: datetime | None = None,
) -> InvitationPage:
    conditions = await _invitation_filter_conditions(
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
    total: int | None = None
    if should_include_total(cursor, include_total):
        total = int(
            (
                await db.execute(
                    select(func.count()).select_from(UserInvitation).where(*conditions)
                )
            ).scalar_one()
        )
    page_conditions = list(conditions)
    if cursor is not None:
        cur_ts, cur_id = decode_created_uuid_cursor(cursor)
        page_conditions.append(
            tuple_(UserInvitation.created_at, UserInvitation.id) < (cur_ts, cur_id)
        )
    rows = list(
        (
            await db.execute(
                select(UserInvitation)
                .where(*page_conditions)
                .order_by(UserInvitation.created_at.desc(), UserInvitation.id.desc())
                .limit(limit + 1)
            )
        )
        .scalars()
        .all()
    )
    has_more = len(rows) > limit
    page_rows = rows[:limit]
    items = await _serialize_invitations(db, page_rows)
    next_cursor = (
        encode_created_cursor(items[-1].created_at, items[-1].id)
        if has_more and items
        else None
    )
    return InvitationPage(
        items=items,
        next_cursor=next_cursor,
        has_more=has_more,
        total=total,
    )


async def invitation_stats_direct(
    db: AsyncSession,
    actor: IdentityActorFacts,
    *,
    status_filter: str = "all",
    scope: str = "me",
    project_id: uuid.UUID | None = None,
    role: str | None = None,
    email: str | None = None,
    search: str | None = None,
    created_from: datetime | None = None,
    created_to: datetime | None = None,
) -> InvitationStats:
    conditions = await _invitation_filter_conditions(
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
    now = datetime.now(timezone.utc)
    row = (
        await db.execute(
            select(
                func.count().label("total"),
                func.coalesce(
                    func.sum(
                        case(
                            (
                                and_(
                                    UserInvitation.accepted_at.is_(None),
                                    UserInvitation.revoked_at.is_(None),
                                    UserInvitation.expires_at > now,
                                ),
                                1,
                            ),
                            else_=0,
                        )
                    ),
                    0,
                ).label("pending"),
                func.coalesce(
                    func.sum(
                        case(
                            (UserInvitation.accepted_at.is_not(None), 1),
                            else_=0,
                        )
                    ),
                    0,
                ).label("accepted"),
                func.coalesce(
                    func.sum(
                        case(
                            (
                                and_(
                                    UserInvitation.accepted_at.is_(None),
                                    UserInvitation.revoked_at.is_(None),
                                    UserInvitation.expires_at <= now,
                                ),
                                1,
                            ),
                            else_=0,
                        )
                    ),
                    0,
                ).label("expired"),
                func.coalesce(
                    func.sum(
                        case(
                            (
                                and_(
                                    UserInvitation.accepted_at.is_(None),
                                    UserInvitation.revoked_at.is_not(None),
                                ),
                                1,
                            ),
                            else_=0,
                        )
                    ),
                    0,
                ).label("revoked"),
            )
            .select_from(UserInvitation)
            .where(*conditions)
        )
    ).one()
    return InvitationStats(
        total=int(row.total),
        pending=int(row.pending),
        accepted=int(row.accepted),
        expired=int(row.expired),
        revoked=int(row.revoked),
    )


async def export_invitations_direct(
    db: AsyncSession,
    actor: IdentityActorFacts,
    request: Request,
    *,
    fmt: str = "csv",
    status_filter: str = "all",
    scope: str = "me",
    project_id: uuid.UUID | None = None,
    role: str | None = None,
    email: str | None = None,
    search: str | None = None,
    created_from: datetime | None = None,
    created_to: datetime | None = None,
) -> list[InvitationOut]:
    conditions = await _invitation_filter_conditions(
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
    rows = list(
        (
            await db.execute(
                select(UserInvitation)
                .where(*conditions)
                .order_by(UserInvitation.created_at.desc(), UserInvitation.id.desc())
                .limit(10000)
            )
        )
        .scalars()
        .all()
    )
    items = await _serialize_invitations(db, rows)
    _record_audit(
        db,
        action="invitation.export",
        actor_id=actor.id,
        actor_email=actor.email,
        actor_role=getattr(actor.role, "value", actor.role),
        target_type="invitation",
        target_id="export",
        request=request,
        detail={"format": fmt, "count": len(items)},
    )
    await db.commit()
    return items


async def create_invitation_direct(
    db: AsyncSession,
    actor: IdentityActorFacts,
    payload: InvitationCreate,
    request: Request,
) -> InvitationCreated:
    try:
        (
            email,
            role,
            group_name,
            project,
            project_role,
        ) = await _validate_invitation_item(
            db,
            actor,
            email=payload.email,
            role=payload.role,
            group_name=payload.group_name,
            project_id=payload.project_id,
            project_member_role=payload.project_member_role,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from None
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from None
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None

    await _check_daily_quota(db, actor.id, needed=1)
    now = datetime.now(timezone.utc)
    expires_at = now + timedelta(days=settings.invitation_ttl_days)
    token = _new_token()
    inv = UserInvitation(
        email=email,
        role=role,
        project_role=project_role,
        group_name=group_name,
        project_id=project.id if project else None,
        token=token,
        expires_at=expires_at,
        invited_by=actor.id,
    )
    db.add(inv)
    await db.flush()
    _record_audit(
        db,
        action="user.invite",
        actor_id=actor.id,
        actor_email=actor.email,
        actor_role=getattr(actor.role, "value", actor.role),
        target_type="invitation",
        target_id=str(inv.id),
        request=request,
        status_code=201,
        detail={
            "email": email,
            "role": role,
            "project_id": str(project.id) if project else None,
            "project_member_role": project_role,
        },
    )
    base_url = await _frontend_base_url(db)
    await db.commit()
    return InvitationCreated(
        invite_url=_invite_url(base_url, token),
        token=token,
        expires_at=expires_at,
        project_id=project.id if project else None,
        project_name=project.name if project else None,
        project_member_role=project_role,
    )


async def _run_batch(
    db: AsyncSession,
    actor: IdentityActorFacts,
    payload: BulkInviteRequest,
    *,
    apply: bool,
    request: Request | None = None,
) -> BulkInviteResponse:
    results: list[BulkInviteResultItem] = []
    valid_items: list[tuple[int, str, str, str | None, Project | None, str | None]] = []
    seen_keys: set[tuple[str, uuid.UUID | None]] = set()

    for idx, item in enumerate(payload.items):
        raw_email = (item.email or "").strip().lower()
        try:
            (
                email,
                role,
                group_name,
                project,
                project_role,
            ) = await _validate_invitation_item(
                db,
                actor,
                email=item.email,
                role=item.role,
                group_name=item.group_name,
                project_id=item.project_id,
                project_member_role=item.project_member_role,
            )
            dedup_key = (email, project.id if project else None)
            if dedup_key in seen_keys:
                raise ValueError("批量邀请中存在重复的邮箱与目标项目组合")
            seen_keys.add(dedup_key)
        except (PermissionError, LookupError, ValueError) as exc:
            results.append(
                BulkInviteResultItem(
                    index=idx,
                    email=raw_email,
                    ok=False,
                    retryable=False,
                    project_id=item.project_id,
                    error=str(exc),
                )
            )
            continue
        valid_items.append((idx, email, role, group_name, project, project_role))

    if apply and valid_items:
        await _check_daily_quota(db, actor.id, needed=len(valid_items))
        now = datetime.now(timezone.utc)
        expires_at = now + timedelta(days=settings.invitation_ttl_days)
        base_url = await _frontend_base_url(db)
        for idx, email, role, group_name, project, project_role in valid_items:
            token = _new_token()
            inv = UserInvitation(
                email=email,
                role=role,
                project_role=project_role,
                group_name=group_name,
                project_id=project.id if project else None,
                token=token,
                expires_at=expires_at,
                invited_by=actor.id,
            )
            db.add(inv)
            await db.flush()
            results.append(
                BulkInviteResultItem(
                    index=idx,
                    email=email,
                    ok=True,
                    retryable=False,
                    invitation_id=inv.id,
                    token=token,
                    invite_url=_invite_url(base_url, token),
                    project_id=project.id if project else None,
                    project_name=project.name if project else None,
                )
            )
        if request is not None:
            _record_audit(
                db,
                action="user.invite_batch",
                actor_id=actor.id,
                actor_email=actor.email,
                actor_role=getattr(actor.role, "value", actor.role),
                target_type="invitation",
                target_id="batch",
                request=request,
                detail={
                    "succeeded": len(valid_items),
                    "failed": len(payload.items) - len(valid_items),
                },
            )
        await db.commit()
    elif not apply:
        for idx, email, _role, _group_name, project, _project_role in valid_items:
            results.append(
                BulkInviteResultItem(
                    index=idx,
                    email=email,
                    ok=True,
                    retryable=False,
                    project_id=project.id if project else None,
                    project_name=project.name if project else None,
                )
            )

    results.sort(key=lambda r: r.index)
    succeeded = sum(1 for r in results if r.ok)
    return BulkInviteResponse(
        items=results,
        succeeded=succeeded,
        failed=len(results) - succeeded,
        preview=not apply,
    )


async def preview_invitation_batch_direct(
    db: AsyncSession, actor: IdentityActorFacts, payload: BulkInviteRequest
) -> BulkInviteResponse:
    return await _run_batch(db, actor, payload, apply=False)


async def apply_invitation_batch_direct(
    db: AsyncSession,
    actor: IdentityActorFacts,
    payload: BulkInviteRequest,
    request: Request,
) -> BulkInviteResponse:
    return await _run_batch(db, actor, payload, apply=True, request=request)


async def _load_managed_invitation(
    db: AsyncSession, actor: IdentityActorFacts, invitation_id: uuid.UUID
) -> UserInvitation:
    inv = (
        await db.execute(
            select(UserInvitation)
            .where(UserInvitation.id == invitation_id)
            .with_for_update(nowait=True)
        )
    ).scalar_one_or_none()
    if inv is None:
        raise HTTPException(status_code=404, detail="邀请不存在")
    actor_role = getattr(actor.role, "value", actor.role)
    if actor_role != "super_admin" and inv.invited_by != actor.id:
        if inv.project_id is None:
            raise HTTPException(status_code=403, detail="无权操作该邀请")
        owner_id = (
            await db.execute(
                select(Project.owner_id).where(Project.id == inv.project_id)
            )
        ).scalar_one_or_none()
        if owner_id != actor.id:
            raise HTTPException(status_code=403, detail="无权操作该邀请")
    return inv


async def revoke_invitation_direct(
    db: AsyncSession,
    actor: IdentityActorFacts,
    invitation_id: uuid.UUID,
    request: Request,
) -> None:
    try:
        inv = await _load_managed_invitation(db, actor, invitation_id)
    except DBAPIError as exc:
        if is_pg_contention_error(exc):
            raise HTTPException(
                status_code=409, detail="邀请正在更新，请稍后重试"
            ) from None
        raise
    if inv.accepted_at is not None:
        raise HTTPException(status_code=400, detail="已接受的邀请无法撤销")
    if inv.revoked_at is None:
        inv.revoked_at = datetime.now(timezone.utc)
        _record_audit(
            db,
            action="invitation.revoke",
            actor_id=actor.id,
            actor_email=actor.email,
            actor_role=getattr(actor.role, "value", actor.role),
            target_type="invitation",
            target_id=str(inv.id),
            request=request,
            status_code=204,
            detail={"email": inv.email},
        )
        await db.commit()


async def resend_invitation_direct(
    db: AsyncSession,
    actor: IdentityActorFacts,
    invitation_id: uuid.UUID,
    request: Request,
) -> InvitationResendResponse:
    try:
        inv = await _load_managed_invitation(db, actor, invitation_id)
    except DBAPIError as exc:
        if is_pg_contention_error(exc):
            raise HTTPException(
                status_code=409, detail="邀请正在更新，请稍后重试"
            ) from None
        raise
    if inv.accepted_at is not None:
        raise HTTPException(status_code=400, detail="该邀请已被使用，无法重发")
    if inv.revoked_at is not None:
        raise HTTPException(status_code=400, detail="该邀请已撤销，无法重发")

    now = datetime.now(timezone.utc)
    inv.token = _new_token()
    inv.expires_at = now + timedelta(days=settings.invitation_ttl_days)
    _record_audit(
        db,
        action="invitation.resend",
        actor_id=actor.id,
        actor_email=actor.email,
        actor_role=getattr(actor.role, "value", actor.role),
        target_type="invitation",
        target_id=str(inv.id),
        request=request,
        detail={"email": inv.email},
    )
    base_url = await _frontend_base_url(db)
    await db.commit()
    return InvitationResendResponse(
        invite_url=_invite_url(base_url, inv.token),
        token=inv.token,
        expires_at=inv.expires_at,
    )


async def send_invitation_email_direct(
    db: AsyncSession,
    actor: IdentityActorFacts,
    invitation_id: uuid.UUID,
    request: Request,
) -> InvitationSendEmailResponse:
    try:
        inv = await _load_managed_invitation(db, actor, invitation_id)
    except DBAPIError as exc:
        if is_pg_contention_error(exc):
            raise HTTPException(
                status_code=409, detail="邀请正在更新，请稍后重试"
            ) from None
        raise
    now = datetime.now(timezone.utc)
    if inv.accepted_at is not None:
        raise HTTPException(status_code=400, detail="该邀请已被使用")
    if inv.revoked_at is not None:
        raise HTTPException(status_code=400, detail="该邀请已撤销")
    if inv.expires_at <= now:
        raise HTTPException(status_code=400, detail="该邀请已过期，请先重新生成链接")

    project_name: str | None = None
    if inv.project_id is not None:
        project_name = (
            await db.execute(select(Project.name).where(Project.id == inv.project_id))
        ).scalar_one_or_none()
    base_url = await _frontend_base_url(db)
    key = _mail_key()
    ciphertext = (
        Fernet(key.encode("ascii")).encrypt(inv.token.encode("utf-8")).decode("ascii")
    )
    origin = audit_origin_from_request(request)
    outbox_id = uuid.uuid4()
    mail_context = {
        "project_name": project_name,
        "project_member_role": _effective_project_role(inv),
        "sender_actor": {
            "actor_id": str(actor.id),
            "email": actor.email,
            "role": getattr(actor.role, "value", actor.role),
        },
        "audit_context": {
            "method": origin.method,
            "path": origin.path,
            "ip": origin.ip,
            "request_id": request_id_var.get() or None,
        },
    }
    await db.execute(
        text(
            "INSERT INTO public.identity_credential_mail_outbox ("
            "id, actor_id, challenge_id, purpose, email, frontend_base_url, "
            "token_hash, token_ciphertext, encryption_id, expires_at, "
            "invitation_id, invitation_context"
            ") VALUES ("
            ":id, :actor_id, NULL, 'invitation', :email, :base_url, "
            ":token_hash, :ciphertext, :enc_id, :expires_at, "
            ":invitation_id, CAST(:context AS jsonb))"
        ),
        {
            "id": outbox_id,
            "actor_id": inv.invited_by,
            "email": inv.email,
            "base_url": base_url,
            "token_hash": token_hash(inv.token),
            "ciphertext": ciphertext,
            "enc_id": mail_encryption_id(key),
            "expires_at": inv.expires_at,
            "invitation_id": inv.id,
            "context": json.dumps(mail_context, ensure_ascii=False),
        },
    )
    invite_url = _invite_url(base_url, inv.token)
    email = inv.email
    await db.commit()

    mail_status = "pending"
    failure_code: str | None = None
    delay = 0.1
    try:
        async with asyncio.timeout(settings.identity_invitation_mail_timeout_seconds):
            while True:
                row = (
                    await db.execute(
                        text(
                            "SELECT status, last_error_code "
                            "FROM public.identity_credential_mail_outbox "
                            "WHERE id = :id"
                        ),
                        {"id": outbox_id},
                    )
                ).first()
                await db.rollback()
                if row is not None and row[0] != "pending":
                    mail_status = str(row[0])
                    failure_code = row[1]
                    break
                await asyncio.sleep(delay)
                delay = min(1.0, delay * 2)
    except TimeoutError:
        pass

    if mail_status != "sent":
        raise HTTPException(
            status_code=502,
            detail={
                "code": "invitation_email_failed",
                "message": _mail_error_message(failure_code),
                "invitation_id": str(invitation_id),
            },
        )
    return InvitationSendEmailResponse(
        ok=True,
        invitation_id=invitation_id,
        email=email,
        invite_url=invite_url,
        message=f"邀请邮件已发送至 {email}",
    )
