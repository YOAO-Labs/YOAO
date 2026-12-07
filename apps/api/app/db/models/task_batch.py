import uuid
from datetime import date, datetime
import sqlalchemy as sa
from sqlalchemy import (
    CheckConstraint,
    String,
    Integer,
    Date,
    DateTime,
    Text,
    ForeignKey,
    Index,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import UUID, JSONB
from sqlalchemy.orm import Mapped, mapped_column
from app.db.base import Base


class TaskBatch(Base):
    __tablename__ = "task_batches"
    __table_args__ = (
        UniqueConstraint(
            "project_id", "display_id", name="uq_task_batches_project_display"
        ),
        CheckConstraint(
            "status IN ('draft', 'active', 'pre_annotated', 'annotating', 'reviewing', 'approved', 'rejected', 'archived')",
            name="ck_task_batches_status",
        ),
        CheckConstraint(
            "total_tasks >= 0 AND completed_tasks >= 0 AND review_tasks >= 0 AND approved_tasks >= 0 AND rejected_tasks >= 0",
            name="ck_task_batches_counters_nonneg",
        ),
        CheckConstraint(
            "admin_locked IS TRUE OR (admin_lock_reason IS NULL AND admin_locked_at IS NULL AND admin_locked_by IS NULL)",
            name="ck_task_batches_admin_lock_fields",
        ),
        Index(
            "ix_task_batches_status_updated_id_desc",
            "status",
            text("updated_at DESC"),
            text("id DESC"),
        ),
        Index(
            "ix_task_batches_project_status_updated_id_desc",
            "project_id",
            "status",
            text("updated_at DESC"),
            text("id DESC"),
        ),
        Index(
            "ix_task_batches_annotator_status_created_id_desc",
            "annotator_id",
            "status",
            text("created_at DESC"),
            text("id DESC"),
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("projects.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    dataset_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("datasets.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    display_id: Mapped[str] = mapped_column(String(30), nullable=False)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    description: Mapped[str] = mapped_column(Text, server_default="")
    status: Mapped[str] = mapped_column(
        String(30), nullable=False, server_default="draft"
    )
    priority: Mapped[int] = mapped_column(Integer, server_default="50")
    deadline: Mapped[date | None] = mapped_column(Date, nullable=True)
    assigned_user_ids: Mapped[list] = mapped_column(JSONB, server_default="[]")
    total_tasks: Mapped[int] = mapped_column(Integer, server_default="0")
    completed_tasks: Mapped[int] = mapped_column(Integer, server_default="0")
    review_tasks: Mapped[int] = mapped_column(Integer, server_default="0")
    approved_tasks: Mapped[int] = mapped_column(Integer, server_default="0")
    rejected_tasks: Mapped[int] = mapped_column(Integer, server_default="0")
    created_by: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )
    review_feedback: Mapped[str | None] = mapped_column(Text, nullable=True)
    reviewed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    reviewed_by: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    annotator_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    reviewer_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    admin_locked: Mapped[bool] = mapped_column(
        sa.Boolean, nullable=False, server_default=sa.text("false")
    )
    admin_lock_reason: Mapped[str | None] = mapped_column(String(500), nullable=True)
    admin_locked_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    admin_locked_by: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
