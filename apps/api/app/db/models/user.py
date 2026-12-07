import uuid
from datetime import datetime
from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    Index,
    String,
    Boolean,
    DateTime,
    ForeignKey,
    Integer,
    desc,
    func,
)
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column
from app.db.base import Base


class User(Base):
    __tablename__ = "users"
    __table_args__ = (
        CheckConstraint(
            "account_status IN ('active', 'pending_deactivation', 'suspended', 'disabled', 'deleted')",
            name="ck_users_account_status",
        ),
        CheckConstraint(
            "disabled_kind IS NULL OR disabled_kind IN ("
            "'suspended', 'emergency_suspended', 'deleted', 'manual', 'historical_unknown')",
            name="ck_users_disabled_kind",
        ),
        CheckConstraint(
            "(account_status = 'active' AND is_active IS TRUE AND disabled_kind IS NULL AND deactivation_scheduled_at IS NULL) "
            "OR (account_status = 'pending_deactivation' AND is_active IS TRUE AND disabled_kind IS NULL AND deactivation_scheduled_at IS NOT NULL) "
            "OR (account_status = 'suspended' AND is_active IS FALSE AND disabled_kind IN ('suspended', 'emergency_suspended')) "
            "OR (account_status = 'disabled' AND is_active IS FALSE AND (disabled_kind IS NULL OR disabled_kind IN ('manual', 'historical_unknown'))) "
            "OR (account_status = 'deleted' AND is_active IS FALSE AND disabled_kind = 'deleted' AND deactivation_scheduled_at IS NULL)",
            name="ck_users_account_status_binding",
        ),
        Index("ix_users_created_id_desc", desc("created_at"), desc("id")),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    email: Mapped[str] = mapped_column(
        String(255), unique=True, nullable=False, index=True
    )
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    credential_generation: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default="0"
    )
    role: Mapped[str] = mapped_column(
        String(50), default="employee", server_default="employee"
    )
    group_name: Mapped[str | None] = mapped_column(String(100))
    group_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("groups.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    disabled_kind: Mapped[str | None] = mapped_column(
        String(32), nullable=True, index=True
    )
    disabled_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True, index=True
    )
    disabled_by: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    disabled_reason: Mapped[str | None] = mapped_column(String(500), nullable=True)
    email_verified_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    last_login_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    password_admin_reset_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    deactivation_requested_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    deactivation_reason: Mapped[str | None] = mapped_column(String(500), nullable=True)
    deactivation_scheduled_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True, index=True
    )
    weekly_target_default: Mapped[int | None] = mapped_column(Integer, nullable=True)
    avatar_ref: Mapped[str | None] = mapped_column(String(80), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    account_status: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
