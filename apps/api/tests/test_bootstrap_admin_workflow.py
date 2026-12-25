import uuid

from sqlalchemy import func, select

from app.application.bootstrap_admin import bootstrap_admin
from app.db.enums import UserRole
from app.db.models.audit_log import AuditLog
from app.db.models.user import User
from app.services.identity_commands import IdentityCommandService


async def test_bootstrap_admin_is_idempotent_and_audits_only_creation(db_session):
    email = f"bootstrap-{uuid.uuid4()}@example.test"

    assert await bootstrap_admin(
        db_session, email=email, name="Initial Admin", password="initial-secret"
    )
    admin = await db_session.scalar(select(User).where(User.email == email))
    original_password_hash = admin.password_hash
    audit = await db_session.scalar(
        select(AuditLog).where(
            AuditLog.action == "system.bootstrap_admin",
            AuditLog.actor_id == admin.id,
        )
    )

    assert admin.role == UserRole.SUPER_ADMIN.value
    assert admin.is_active is True
    assert audit.target_type == "user"
    assert audit.target_id == str(admin.id)

    assert not await bootstrap_admin(
        db_session, email=email, name="Changed Name", password="replacement-secret"
    )
    await db_session.refresh(admin)
    assert admin.name == "Initial Admin"
    assert admin.password_hash == original_password_hash
    assert (
        await db_session.scalar(
            select(func.count(AuditLog.id)).where(
                AuditLog.action == "system.bootstrap_admin",
                AuditLog.actor_id == admin.id,
            )
        )
        == 1
    )


async def test_bootstrap_admin_is_compatible_with_seed_persona_and_additional_admins(
    db_session,
):
    email = f"admin-{uuid.uuid4().hex[:8]}"
    assert await bootstrap_admin(
        db_session, email=email, name="超级管理员", password="123456"
    )
    admin = await db_session.scalar(select(User).where(User.email == email))
    assert admin is not None

    seed_id, created = await IdentityCommandService(db_session).ensure_seed_persona(
        email=email,
        name="超级管理员",
        password="123456",
        role="super_admin",
        group_name=None,
    )
    assert seed_id == admin.id
    assert created is False

    extra_email = f"ops-{uuid.uuid4().hex[:8]}@example.test"
    assert await bootstrap_admin(
        db_session, email=extra_email, name="Ops Admin", password="ops-secret-password"
    )
    extra = await db_session.scalar(select(User).where(User.email == extra_email))
    assert extra is not None
    assert extra.role == UserRole.SUPER_ADMIN.value
