"""AnnotationFeedback service.

ADR-0027：旧 bug_reports / annotation_comments / tasks.reject_reason 的
写路径通过 mirror_* 在同一事务中插入反馈表；失败时两边一起回滚。
"""

from __future__ import annotations

import base64
import binascii
import logging
import uuid
from datetime import datetime, timezone

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import and_, any_, cast, func, or_, select
from sqlalchemy.dialects.postgresql import ARRAY, UUID as PGUUID, array
from sqlalchemy.exc import DBAPIError, InvalidRequestError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.elements import ColumnElement

from app.db.models.annotation_feedback import AnnotationFeedback
from app.schemas.annotation_feedback import FeedbackAnchorPosition
from app.services.labeling_annotation_data import _native_error_fields
from app.services.labeling_discussion_relations import (
    annotation_feedback_facts,
    feedback_facts_alias,
)
from app.services.labeling_core_read_relations import (
    alias_core_row,
    annotation_row,
    get_core_row,
    task_row,
)

logger = logging.getLogger(__name__)

_BUG_REPORT_MIRROR_NAMESPACE = uuid.UUID("8f5c41a2-5b88-4f4c-9f2d-1a9c5a2c7c01")
_ANNOTATION_COMMENT_MIRROR_NAMESPACE = uuid.UUID("9e6d52b3-6c99-4a5d-8e3e-2b0d6b3d8d02")
_LOCK_FAILURES = {"55P03", "40P01", "40001"}


def bug_report_mirror_feedback_id(bug_report_id: uuid.UUID) -> uuid.UUID:
    return uuid.uuid5(_BUG_REPORT_MIRROR_NAMESPACE, str(bug_report_id))


def annotation_comment_mirror_feedback_id(comment_id: uuid.UUID) -> uuid.UUID:
    return uuid.uuid5(_ANNOTATION_COMMENT_MIRROR_NAMESPACE, str(comment_id))


def bug_report_status_to_feedback_status(status: str) -> str:
    if status == "fixed":
        return "resolved"
    if status in {"wont_fix", "duplicate"}:
        return "wont_fix"
    return "open"


class FeedbackService:
    def __init__(self, db: AsyncSession) -> None:
        self.db = db

    async def _lock_row(self, feedback_id: uuid.UUID) -> AnnotationFeedback:
        try:
            async with self.db.begin_nested():
                with self.db.no_autoflush:
                    entry = await self.db.scalar(
                        select(AnnotationFeedback)
                        .where(AnnotationFeedback.id == feedback_id)
                        .with_for_update(nowait=True)
                        .execution_options(populate_existing=True)
                    )
        except DBAPIError as exc:
            _, _, sqlstate = _native_error_fields(exc)
            if sqlstate in _LOCK_FAILURES:
                raise HTTPException(409, detail={"reason": "feedback_busy"}) from exc
            raise
        if entry is None or not entry.is_active:
            raise HTTPException(status_code=404, detail="feedback not found")
        return entry

    async def refresh(self, entry: AnnotationFeedback) -> AnnotationFeedback:
        refreshed = await self.get(entry.id, populate_existing=True)
        if refreshed is None:
            raise InvalidRequestError(f"Could not refresh instance '{entry}'")
        return refreshed

    async def create(
        self,
        *,
        author_id: uuid.UUID,
        kind: str,
        anchor_type: str,
        project_id: uuid.UUID,
        task_id: uuid.UUID | None,
        annotation_id: uuid.UUID | None,
        anchor_position: dict | None,
        severity: str | None,
        title: str | None,
        body: str,
        attachments: list[dict],
        thread_parent_id: uuid.UUID | None,
        canvas_drawing: dict | None = None,
        mentions: list[dict] | None = None,
    ) -> AnnotationFeedback:
        if anchor_position and anchor_position.get("video_context") is not None:
            parent = (
                await self.get(thread_parent_id)
                if kind == "comment" and thread_parent_id is not None
                else None
            )
            inherits_anchor = (
                parent is not None
                and parent.is_active
                and parent.anchor_type == anchor_type
                and parent.project_id == project_id
                and parent.task_id == task_id
                and parent.annotation_id == annotation_id
                and parent.anchor_position == anchor_position
            )
            if not inherits_anchor:
                await self._validate_video_context(
                    actor_id=author_id,
                    anchor_type=anchor_type,
                    project_id=project_id,
                    task_id=task_id,
                    annotation_id=annotation_id,
                    anchor_position=anchor_position,
                )
        await self.db.flush()
        entry = AnnotationFeedback(
            id=uuid.uuid4(),
            kind=kind,
            anchor_type=anchor_type,
            project_id=project_id,
            task_id=task_id,
            annotation_id=annotation_id,
            anchor_position=anchor_position,
            status="open",
            severity=severity,
            title=title,
            body=body,
            author_id=author_id,
            attachments=attachments,
            mentions=mentions or [],
            canvas_drawing=canvas_drawing,
            thread_parent_id=thread_parent_id,
            is_active=True,
        )
        self.db.add(entry)
        await self.db.flush()
        return entry

    async def get(
        self, feedback_id: uuid.UUID, *, populate_existing: bool = False
    ) -> AnnotationFeedback | None:
        query = select(annotation_feedback_facts).where(
            annotation_feedback_facts.id == feedback_id
        )
        if populate_existing:
            query = query.execution_options(populate_existing=True)
        return await self.db.scalar(query)

    async def read_snapshot(self, feedback_id: uuid.UUID):
        feedback = feedback_facts_alias(name="feedback_snapshot")
        return (
            await self.db.execute(
                select(
                    feedback.id,
                    feedback.kind,
                    feedback.anchor_type,
                    feedback.project_id,
                    feedback.task_id,
                    feedback.annotation_id,
                    feedback.anchor_position,
                    feedback.thread_parent_id,
                    feedback.is_active,
                ).where(feedback.id == feedback_id)
            )
        ).one_or_none()

    async def lock_lineage(self, ids: list[uuid.UUID]) -> list[AnnotationFeedback]:
        unique_ids = sorted(set(ids))
        if not unique_ids:
            return []
        try:
            async with self.db.begin_nested():
                with self.db.no_autoflush:
                    rows = await self.db.scalars(
                        select(AnnotationFeedback)
                        .where(AnnotationFeedback.id.in_(unique_ids))
                        .order_by(AnnotationFeedback.id)
                        .with_for_update(nowait=True)
                        .execution_options(populate_existing=True)
                    )
                    return list(rows.all())
        except DBAPIError as exc:
            _, _, sqlstate = _native_error_fields(exc)
            if sqlstate in _LOCK_FAILURES:
                raise HTTPException(409, detail={"reason": "feedback_busy"}) from exc
            raise

    async def _validate_video_context(
        self,
        *,
        actor_id: uuid.UUID,
        anchor_type: str,
        project_id: uuid.UUID,
        task_id: uuid.UUID | None,
        annotation_id: uuid.UUID | None,
        anchor_position: dict,
    ) -> None:
        if anchor_type != "pixel" or task_id is None:
            raise HTTPException(
                status_code=422, detail="video_context requires a task pixel anchor"
            )
        try:
            anchor = FeedbackAnchorPosition.model_validate(anchor_position)
        except ValidationError as exc:
            raise HTTPException(
                status_code=422, detail="Invalid video_context anchor"
            ) from exc
        context = anchor.video_context
        if (
            context is None
            or anchor.x is None
            or anchor.y is None
            or anchor.frame is None
        ):
            raise HTTPException(
                status_code=422, detail="video_context requires x, y and frame"
            )
        if context.annotation_version is not None and annotation_id is None:
            raise HTTPException(
                status_code=422, detail="annotation_version requires annotation_id"
            )

        task = await get_core_row(self.db, task_row, task_id)
        if task is None:
            raise HTTPException(status_code=404, detail="Task not found")
        if task.project_id != project_id:
            raise HTTPException(
                status_code=422, detail="Feedback task does not belong to project"
            )
        if task.file_type != "video":
            raise HTTPException(
                status_code=422, detail="video_context requires a video task"
            )
        if annotation_id is not None:
            annotation = await get_core_row(self.db, annotation_row, annotation_id)
            if (
                annotation is None
                or not annotation.is_active
                or annotation.was_cancelled
            ):
                raise HTTPException(status_code=404, detail="Annotation not found")
            if annotation.task_id != task_id or annotation.project_id != project_id:
                raise HTTPException(
                    status_code=422,
                    detail="Feedback annotation does not belong to task",
                )

        from app.services.video_frame_service import build_context_from_task

        media = await build_context_from_task(self.db, task)
        frame_count = media.metadata.frame_count
        if frame_count is None or frame_count < 1:
            raise HTTPException(status_code=503, detail="Video metadata not ready")
        last_frame = frame_count - 1
        if anchor.frame > last_frame:
            raise HTTPException(
                status_code=422, detail="Feedback frame is outside video"
            )
        frame_range = context.frame_range
        if frame_range is not None and not (
            0
            <= frame_range.from_frame
            <= anchor.frame
            <= frame_range.to_frame
            <= last_frame
        ):
            raise HTTPException(
                status_code=422,
                detail="Feedback frame range must contain frame within video",
            )
        window = context.timeline_window
        if window is not None and not (0 <= window.from_ <= window.to <= last_frame):
            raise HTTPException(
                status_code=422,
                detail="Feedback timeline window is outside video or unordered",
            )

    async def patch(
        self,
        feedback_id: uuid.UUID,
        *,
        actor_id: uuid.UUID,
        status: str | None = None,
        severity: str | None = None,
        title: str | None = None,
        body: str | None = None,
        mentions: list[dict] | None = None,
    ) -> AnnotationFeedback:
        entry = await self._lock_row(feedback_id)
        changed_status = status is not None and status != entry.status
        changed_body = body is not None and body != entry.body
        changed = (
            changed_status
            or (severity is not None and severity != entry.severity)
            or (title is not None and title != entry.title)
            or changed_body
            or (mentions is not None and mentions != entry.mentions)
        )
        if changed:
            if status is not None:
                entry.status = status
            if changed_status:
                if status in ("resolved", "wont_fix"):
                    entry.resolved_at = datetime.now(timezone.utc)
                    entry.resolved_by_id = actor_id
                else:
                    entry.resolved_at = None
                    entry.resolved_by_id = None
            if severity is not None:
                entry.severity = severity
            if title is not None:
                entry.title = title
            if body is not None:
                entry.body = body
            if mentions is not None:
                entry.mentions = mentions
            elif changed_body:
                entry.mentions = []
            entry.updated_at = func.now()
            await self.db.flush()
        return entry

    async def mirror_bug_report(self, bug_report) -> AnnotationFeedback:
        """legacy bug_reports.INSERT 后镜像写入 annotation_feedbacks (kind=bug)."""
        if bug_report.project_id is None:
            logger.debug(
                "[ADR-0027] skip mirror bug_report=%s (project_id is null)",
                bug_report.id,
            )
            return None  # type: ignore[return-value]
        await self.db.flush()
        feedback = AnnotationFeedback(
            id=bug_report_mirror_feedback_id(bug_report.id),
            kind="bug",
            anchor_type="project" if bug_report.task_id is None else "task",
            project_id=bug_report.project_id,
            task_id=bug_report.task_id,
            annotation_id=None,
            anchor_position=None,
            status="open",
            severity=bug_report.severity,
            title=bug_report.title,
            body=bug_report.description,
            author_id=bug_report.reporter_id,
            attachments=[],
            mentions=[],
            thread_parent_id=None,
            is_active=True,
        )
        self.db.add(feedback)
        await self.db.flush()
        logger.info(
            "[ADR-0027 double-write] bug_reports %s → feedback %s",
            bug_report.id,
            feedback.id,
        )
        return feedback

    async def sync_bug_report_mirror(
        self, bug_report, *, actor_id: uuid.UUID
    ) -> AnnotationFeedback | None:
        if bug_report.project_id is None:
            return None
        existing = await self.get(bug_report_mirror_feedback_id(bug_report.id))
        if existing is None or not existing.is_active:
            return None
        return await self.patch(
            existing.id,
            actor_id=actor_id,
            status=bug_report_status_to_feedback_status(bug_report.status),
            severity=bug_report.severity,
            title=bug_report.title,
            body=bug_report.description,
        )

    async def sync_bug_report_mirror_status(
        self, bug_report_id: uuid.UUID, *, status: str, actor_id: uuid.UUID
    ) -> AnnotationFeedback | None:
        existing = await self.get(bug_report_mirror_feedback_id(bug_report_id))
        if existing is None or not existing.is_active:
            return None
        return await self.patch(
            existing.id,
            actor_id=actor_id,
            status=bug_report_status_to_feedback_status(status),
        )

    async def soft_delete_bug_report_mirror(
        self, bug_report_id: uuid.UUID
    ) -> AnnotationFeedback | None:
        existing = await self.get(bug_report_mirror_feedback_id(bug_report_id))
        if existing is None or not existing.is_active:
            return None
        return await self.soft_delete(existing.id)

    async def mirror_annotation_comment(
        self, comment, *, task_id: uuid.UUID
    ) -> AnnotationFeedback:
        """legacy annotation_comments.INSERT 后镜像写入 (kind=comment, anchor=annotation).

        task_id 由调用方从 Annotation 实例取出 (annotation_feedbacks.anchor_type='annotation'
        CHECK 要求 task_id NOT NULL).
        """
        await self.db.flush()
        feedback = AnnotationFeedback(
            id=annotation_comment_mirror_feedback_id(comment.id),
            kind="comment",
            anchor_type="annotation",
            project_id=comment.project_id,
            task_id=task_id,
            annotation_id=comment.annotation_id,
            anchor_position=None,
            status="open",
            severity=None,
            title=None,
            body=comment.body,
            author_id=comment.author_id,
            attachments=comment.attachments or [],
            mentions=comment.mentions or [],
            thread_parent_id=None,
            is_active=True,
        )
        self.db.add(feedback)
        await self.db.flush()
        logger.info(
            "[ADR-0027 double-write] annotation_comments %s → feedback %s",
            comment.id,
            feedback.id,
        )
        return feedback

    async def sync_annotation_comment_mirror(
        self, comment, *, actor_id: uuid.UUID
    ) -> AnnotationFeedback | None:
        if comment.project_id is None:
            return None
        existing = await self.get(annotation_comment_mirror_feedback_id(comment.id))
        if existing is None or not existing.is_active:
            return None
        return await self.patch(
            existing.id,
            actor_id=actor_id,
            status="resolved" if comment.is_resolved else "open",
            body=comment.body,
            mentions=comment.mentions if comment.mentions is not None else [],
        )

    async def soft_delete_annotation_comment_mirror(
        self, comment_id: uuid.UUID
    ) -> AnnotationFeedback | None:
        existing = await self.get(annotation_comment_mirror_feedback_id(comment_id))
        if existing is None or not existing.is_active:
            return None
        return await self.soft_delete(existing.id)

    async def mirror_task_reject(
        self,
        task,
        *,
        reviewer_id: uuid.UUID,
    ) -> AnnotationFeedback:
        """legacy tasks.reject_reason 设置后镜像写入 (kind=reject, anchor=task).

        reject_reason_type → severity (info/warn/blocker 不强制, 沿用枚举原值).
        """
        await self.db.flush()
        feedback = AnnotationFeedback(
            id=uuid.uuid4(),
            kind="reject",
            anchor_type="task",
            project_id=task.project_id,
            task_id=task.id,
            annotation_id=None,
            anchor_position=None,
            status="open",
            severity=task.reject_reason_type,
            title=None,
            body=task.reject_reason or "",
            author_id=reviewer_id,
            attachments=[],
            mentions=[],
            thread_parent_id=None,
            is_active=True,
        )
        self.db.add(feedback)
        await self.db.flush()
        logger.info(
            "[ADR-0027 double-write] tasks.reject %s → feedback %s",
            task.id,
            feedback.id,
        )
        return feedback

    async def soft_delete(self, feedback_id: uuid.UUID) -> AnnotationFeedback:
        entry = await self._lock_row(feedback_id)
        entry.is_active = False
        entry.updated_at = func.now()
        await self.db.flush()
        return entry

    async def resolve_root(
        self,
        feedback_id: uuid.UUID,
        *,
        require_active_root: bool = True,
    ) -> AnnotationFeedback:
        """Resolve a feedback row to its root while validating the ancestry.

        The feedback table deliberately keeps a nullable self-reference rather
        than a materialized root column.  All mutation paths therefore use this
        bounded, cycle-aware walk before changing or appending a row.  Deleted
        intermediate replies are valid ancestry; only a deleted root makes the
        thread unavailable.
        """

        current = await self.get(feedback_id)
        if current is None:
            raise HTTPException(status_code=404, detail="feedback not found")

        seen: set[uuid.UUID] = set()
        while current.thread_parent_id is not None:
            if current.id in seen:
                raise HTTPException(
                    status_code=404, detail="feedback thread is unavailable"
                )
            seen.add(current.id)
            parent = await self.get(current.thread_parent_id)
            if parent is None:
                raise HTTPException(
                    status_code=404, detail="feedback thread is unavailable"
                )
            if not _same_scope(current, parent):
                raise HTTPException(
                    status_code=404, detail="feedback thread is unavailable"
                )
            current = parent

        if current.id in seen:
            raise HTTPException(
                status_code=404, detail="feedback thread is unavailable"
            )
        if require_active_root and not current.is_active:
            raise HTTPException(
                status_code=404, detail="feedback thread is unavailable"
            )
        return current

    async def validate_parent(
        self,
        parent_id: uuid.UUID,
        *,
        project_id: uuid.UUID,
        task_id: uuid.UUID | None,
        annotation_id: uuid.UUID | None,
        anchor_type: str,
        anchor_position: dict | None,
    ) -> tuple[AnnotationFeedback, AnnotationFeedback]:
        """Validate a direct-create parent exactly like the reply endpoint.

        Keeping this in the service prevents a caller from bypassing
        ``POST /feedbacks/{id}/replies`` by posting an arbitrary
        ``thread_parent_id`` to the generic create endpoint.
        """

        parent = await self.get(parent_id)
        if parent is None or not parent.is_active:
            raise HTTPException(status_code=404, detail="feedback not found")
        root = await self.resolve_root(parent_id)
        if (
            parent.project_id != project_id
            or parent.task_id != task_id
            or parent.annotation_id != annotation_id
            or parent.anchor_type != anchor_type
            or parent.anchor_position != anchor_position
        ):
            raise HTTPException(
                status_code=422,
                detail="reply parent must remain in the same feedback scope",
            )
        return parent, root

    async def list_paged(
        self,
        *,
        project_id: uuid.UUID,
        task_id: uuid.UUID | None = None,
        annotation_id: uuid.UUID | None = None,
        kind: str | None = None,
        anchor_type: str | None = None,
        status: str | None = None,
        allowed_task_ids: set[uuid.UUID] | None = None,
        cursor: str | None = None,
        limit: int = 50,
        root_only: bool = False,
    ) -> tuple[list[AnnotationFeedback], str | None]:
        q = self._scoped_query(
            project_id=project_id,
            task_id=task_id,
            annotation_id=annotation_id,
            kind=kind,
            anchor_type=anchor_type,
            status=status,
            allowed_task_ids=allowed_task_ids,
            root_only=root_only,
        )
        if cursor:
            last_ts, last_id = _decode_cursor(cursor)
            q = q.where(
                or_(
                    annotation_feedback_facts.created_at < last_ts,
                    and_(
                        annotation_feedback_facts.created_at == last_ts,
                        annotation_feedback_facts.id < last_id,
                    ),
                )
            )
        q = q.order_by(
            annotation_feedback_facts.created_at.desc(),
            annotation_feedback_facts.id.desc(),
        ).limit(limit + 1)
        rows = list((await self.db.execute(q)).scalars().all())
        next_cursor: str | None = None
        if len(rows) > limit:
            anchor = rows[limit - 1]
            next_cursor = _encode_cursor(anchor.created_at, anchor.id)
            rows = rows[:limit]
        return rows, next_cursor

    async def count_paged(
        self,
        *,
        project_id: uuid.UUID,
        task_id: uuid.UUID | None = None,
        annotation_id: uuid.UUID | None = None,
        kind: str | None = None,
        anchor_type: str | None = None,
        status: str | None = None,
        allowed_task_ids: set[uuid.UUID] | None = None,
        root_only: bool = False,
    ) -> int:
        """Return the exact count using the same root/scope predicates as list."""

        scoped = self._scoped_query(
            project_id=project_id,
            task_id=task_id,
            annotation_id=annotation_id,
            kind=kind,
            anchor_type=anchor_type,
            status=status,
            allowed_task_ids=allowed_task_ids,
            root_only=root_only,
        ).subquery()
        return int(
            (
                await self.db.execute(select(func.count()).select_from(scoped))
            ).scalar_one()
        )

    async def status_counts(
        self,
        *,
        project_id: uuid.UUID,
        task_id: uuid.UUID | None = None,
        annotation_id: uuid.UUID | None = None,
        kind: str | None = None,
        anchor_type: str | None = None,
        allowed_task_ids: set[uuid.UUID] | None = None,
        root_only: bool = False,
    ) -> dict[str, int]:
        """Count each status while intentionally ignoring the status filter."""

        scoped = self._scoped_query(
            project_id=project_id,
            task_id=task_id,
            annotation_id=annotation_id,
            kind=kind,
            anchor_type=anchor_type,
            status=None,
            allowed_task_ids=allowed_task_ids,
            root_only=root_only,
        ).subquery()
        rows = (
            await self.db.execute(
                select(scoped.c.status, func.count())
                .group_by(scoped.c.status)
                .order_by(scoped.c.status)
            )
        ).all()
        counts = {status: int(count) for status, count in rows}
        return {status: counts.get(status, 0) for status in _FEEDBACK_STATUSES}

    async def thread_paged(
        self,
        root_feedback_id: uuid.UUID,
        *,
        cursor: str | None = None,
        limit: int = 50,
    ) -> tuple[AnnotationFeedback, list[AnnotationFeedback], str | None, int]:
        """Read active descendants of a root through deleted intermediates.

        The recursive CTE carries a UUID path to make malformed cyclic data
        finite and to prevent a cycle from duplicating a reply.  Deleted rows
        remain in the CTE as traversal nodes but are excluded from the returned
        items and total.
        """

        root = await self.get(root_feedback_id)
        if root is None or not root.is_active or root.thread_parent_id is not None:
            raise HTTPException(
                status_code=404, detail="feedback thread is unavailable"
            )

        descendants = self._descendants_cte(root)
        active_ids = (
            select(descendants.c.id).where(descendants.c.is_active.is_(True)).subquery()
        )
        count = int(
            (
                await self.db.execute(select(func.count()).select_from(active_ids))
            ).scalar_one()
        )

        q = (
            select(annotation_feedback_facts)
            .join(active_ids, annotation_feedback_facts.id == active_ids.c.id)
            .order_by(
                annotation_feedback_facts.created_at.desc(),
                annotation_feedback_facts.id.desc(),
            )
        )
        if cursor:
            cursor_root, last_ts, last_id = _decode_thread_cursor(cursor)
            if cursor_root != root.id:
                raise HTTPException(status_code=400, detail="invalid feedback cursor")
            q = q.where(
                or_(
                    annotation_feedback_facts.created_at < last_ts,
                    and_(
                        annotation_feedback_facts.created_at == last_ts,
                        annotation_feedback_facts.id < last_id,
                    ),
                )
            )
        q = q.limit(limit + 1)
        rows = list((await self.db.execute(q)).scalars().all())
        next_cursor: str | None = None
        if len(rows) > limit:
            anchor = rows[limit - 1]
            next_cursor = _encode_thread_cursor(root.id, anchor.created_at, anchor.id)
            rows = rows[:limit]
        return root, rows, next_cursor, count

    async def active_descendant_author_ids(
        self, root: AnnotationFeedback
    ) -> list[uuid.UUID]:
        descendants = self._descendants_cte(root)
        feedback = feedback_facts_alias(name="feedback_author")
        rows = await self.db.scalars(
            select(feedback.author_id)
            .select_from(descendants)
            .join(feedback, feedback.id == descendants.c.id)
            .where(descendants.c.is_active.is_(True))
            .distinct()
        )
        return list(rows.all())

    def _scoped_query(
        self,
        *,
        project_id: uuid.UUID,
        task_id: uuid.UUID | None,
        annotation_id: uuid.UUID | None,
        kind: str | None,
        anchor_type: str | None,
        status: str | None,
        allowed_task_ids: set[uuid.UUID] | None,
        root_only: bool,
    ):
        """Build the canonical root-filtered feedback relation.

        A row is visible only when its terminal root is active and has the same
        project/task scope.  This deliberately excludes orphan descendants from
        both normal and root-only queries, while retaining descendants below an
        inactive *intermediate* reply.
        """

        af = annotation_feedback_facts
        if root_only:
            q = select(af).where(
                af.project_id == project_id,
                af.is_active.is_(True),
                af.thread_parent_id.is_(None),
                _valid_root_clause(af),
            )
        else:
            root_map = self._root_map_cte(project_id)
            root = feedback_facts_alias(name="feedback_root")
            q = (
                select(af)
                .join(root_map, root_map.c.origin_id == af.id)
                .join(root, root.id == root_map.c.root_id)
                .where(
                    af.project_id == project_id,
                    af.is_active.is_(True),
                    root.is_active.is_(True),
                    root.project_id == project_id,
                    _same_scope_clause(af, root),
                    _same_anchor_scope_clause(af, root),
                    _valid_root_clause(root),
                )
            )
        if allowed_task_ids is not None:
            q = q.where(or_(af.task_id.is_(None), af.task_id.in_(allowed_task_ids)))
        if task_id is not None:
            q = q.where(af.task_id == task_id)
        if annotation_id is not None:
            q = q.where(af.annotation_id == annotation_id)
        if kind is not None:
            q = q.where(af.kind == kind)
        if anchor_type is not None:
            q = q.where(af.anchor_type == anchor_type)
        if status is not None:
            q = q.where(af.status == status)
        return q

    @staticmethod
    def _root_map_cte(project_id: uuid.UUID):
        af = feedback_facts_alias(name="feedback_origin")
        lineage = (
            select(
                af.id.label("origin_id"),
                af.id.label("ancestor_id"),
                af.thread_parent_id.label("next_parent_id"),
                af.project_id.label("origin_project_id"),
                af.task_id.label("origin_task_id"),
                af.anchor_type.label("origin_anchor_type"),
                af.annotation_id.label("origin_annotation_id"),
                cast(array([af.id]), ARRAY(PGUUID(as_uuid=True))).label("path"),
            )
            .where(af.project_id == project_id)
            .cte("feedback_lineage", recursive=True)
        )
        parent = feedback_facts_alias(name="feedback_parent")
        lineage = lineage.union_all(
            select(
                lineage.c.origin_id,
                parent.id.label("ancestor_id"),
                parent.thread_parent_id.label("next_parent_id"),
                lineage.c.origin_project_id,
                lineage.c.origin_task_id,
                lineage.c.origin_anchor_type,
                lineage.c.origin_annotation_id,
                lineage.c.path.concat(array([parent.id])).label("path"),
            )
            .join(parent, parent.id == lineage.c.next_parent_id)
            .where(
                parent.project_id == lineage.c.origin_project_id,
                _same_optional_value(parent.task_id, lineage.c.origin_task_id),
                parent.anchor_type == lineage.c.origin_anchor_type,
                _same_optional_value(
                    parent.annotation_id, lineage.c.origin_annotation_id
                ),
                ~(parent.id == any_(lineage.c.path)),
            )
        )
        return (
            select(
                lineage.c.origin_id,
                lineage.c.ancestor_id.label("root_id"),
            )
            .where(lineage.c.next_parent_id.is_(None))
            .cte("feedback_roots")
        )

    @staticmethod
    def _descendants_cte(root: AnnotationFeedback):
        af = feedback_facts_alias(name="feedback_descendant")
        descendants = (
            select(
                af.id.label("id"),
                af.thread_parent_id.label("parent_id"),
                af.project_id.label("project_id"),
                af.task_id.label("task_id"),
                af.is_active.label("is_active"),
                cast(array([af.id]), ARRAY(PGUUID(as_uuid=True))).label("path"),
            )
            .where(
                af.thread_parent_id == root.id,
                af.project_id == root.project_id,
                _same_task_value(af.task_id, root.task_id),
                af.anchor_type == root.anchor_type,
                _same_optional_value(af.annotation_id, root.annotation_id),
            )
            .cte("feedback_descendants", recursive=True)
        )
        child = feedback_facts_alias(name="feedback_child")
        descendants = descendants.union_all(
            select(
                child.id,
                child.thread_parent_id,
                child.project_id,
                child.task_id,
                child.is_active,
                descendants.c.path.concat(array([child.id])).label("path"),
            )
            .select_from(descendants)
            .join(child, child.thread_parent_id == descendants.c.id)
            .where(
                child.project_id == root.project_id,
                _same_task_value(child.task_id, root.task_id),
                child.anchor_type == root.anchor_type,
                _same_optional_value(child.annotation_id, root.annotation_id),
                ~(child.id == any_(descendants.c.path)),
            )
        )
        return descendants


def _encode_cursor(created_at: datetime, fid: uuid.UUID) -> str:
    if created_at.tzinfo is None or created_at.utcoffset() is None:
        created_at = created_at.replace(tzinfo=timezone.utc)
    ts = created_at.astimezone(timezone.utc).isoformat()
    return base64.urlsafe_b64encode(f"{ts}|{fid.hex}".encode()).decode()


def _decode_cursor(cursor: str) -> tuple[datetime, uuid.UUID]:
    if not isinstance(cursor, str) or not cursor or len(cursor) > 2048:
        raise HTTPException(status_code=400, detail="invalid feedback cursor")
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        raw = base64.b64decode(
            padded.encode("ascii"), altchars=b"-_", validate=True
        ).decode("utf-8")
        parts = raw.split("|")
        if len(parts) != 2:
            raise ValueError("unexpected cursor fields")
        ts = datetime.fromisoformat(parts[0])
        if ts.tzinfo is None or ts.utcoffset() is None:
            raise ValueError("cursor timestamp must include timezone")
        fid = uuid.UUID(parts[1])
        return ts, fid
    except (ValueError, TypeError, UnicodeError, binascii.Error) as exc:
        raise HTTPException(status_code=400, detail="invalid feedback cursor") from exc


def _encode_thread_cursor(
    root_id: uuid.UUID, created_at: datetime, fid: uuid.UUID
) -> str:
    if created_at.tzinfo is None or created_at.utcoffset() is None:
        created_at = created_at.replace(tzinfo=timezone.utc)
    ts = created_at.astimezone(timezone.utc).isoformat()
    raw = f"thread-v1|{root_id.hex}|{ts}|{fid.hex}".encode()
    return base64.urlsafe_b64encode(raw).decode()


def _decode_thread_cursor(
    cursor: str,
) -> tuple[uuid.UUID, datetime, uuid.UUID]:
    if not isinstance(cursor, str) or not cursor or len(cursor) > 2048:
        raise HTTPException(status_code=400, detail="invalid feedback cursor")
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        raw = base64.b64decode(
            padded.encode("ascii"), altchars=b"-_", validate=True
        ).decode("utf-8")
        version, root_id, ts_str, feedback_id = raw.split("|")
        if version != "thread-v1":
            raise ValueError("unexpected cursor version")
        timestamp = datetime.fromisoformat(ts_str)
        if timestamp.tzinfo is None or timestamp.utcoffset() is None:
            raise ValueError("cursor timestamp must include timezone")
        return (
            uuid.UUID(root_id),
            timestamp,
            uuid.UUID(feedback_id),
        )
    except (ValueError, TypeError, UnicodeError, binascii.Error) as exc:
        raise HTTPException(status_code=400, detail="invalid feedback cursor") from exc


_FEEDBACK_STATUSES = ("open", "resolved", "wont_fix")


def _same_task_value(left, right):
    """Build a SQL null-safe equality expression for task scope."""

    return _same_optional_value(left, right)


def _same_scope(left: AnnotationFeedback, right: AnnotationFeedback) -> bool:
    if left.project_id != right.project_id:
        return False
    return (
        left.task_id == right.task_id
        and left.anchor_type == right.anchor_type
        and left.annotation_id == right.annotation_id
    )


def _same_scope_clause(left: AnnotationFeedback, right: AnnotationFeedback):
    return and_(
        left.project_id == right.project_id,
        _same_task_value(left.task_id, right.task_id),
    )


def _same_optional_value(left, right):
    if right is None:
        return left.is_(None)
    if left is None:
        return right.is_(None)
    if hasattr(left, "is_not_distinct_from"):
        return left.is_not_distinct_from(right)
    return right.is_not_distinct_from(left)


def _same_anchor_scope_clause(left: AnnotationFeedback, right: AnnotationFeedback):
    return and_(
        left.anchor_type == right.anchor_type,
        _same_optional_value(left.annotation_id, right.annotation_id),
    )


def _valid_root_clause(root: AnnotationFeedback):
    """Reject malformed roots that point at another task/project annotation."""

    root_task = alias_core_row(task_row, name="root_task")
    root_annotation = alias_core_row(annotation_row, name="root_annotation")
    task_ok = (
        ~select(root_task.id)
        .where(
            root_task.id == root.task_id,
            root_task.project_id != root.project_id,
        )
        .exists()
    )
    annotation_ok = (
        ~select(root_annotation.id)
        .where(
            root_annotation.id == root.annotation_id,
            or_(
                root_annotation.project_id != root.project_id,
                ~_same_task_value(root_annotation.task_id, root.task_id),
            ),
        )
        .exists()
    )
    return and_(task_ok, annotation_ok)


def open_root_issue_clause(af: AnnotationFeedback) -> ColumnElement[bool]:
    """Predicate for active, valid, open root issues.

    Matches the Workbench issue relation (``kind=issue``, root only, open) so
    task-level issue counts agree with ``DiscussionIssuesTab``. Replies,
    ordinary comments, resolved/shelved/deleted issues, bugs and rejection
    records are excluded.
    """

    return and_(
        af.kind == "issue",
        af.thread_parent_id.is_(None),
        af.is_active.is_(True),
        af.status == "open",
        _valid_root_clause(af),
    )


def unresolved_issue_count_sq() -> ColumnElement[int]:
    """Correlated count of active open root issues per ``Task`` row."""

    af = annotation_feedback_facts
    return (
        select(func.count(af.id))
        .where(
            af.project_id == task_row.project_id,
            af.task_id == task_row.id,
            open_root_issue_clause(af),
        )
        .scalar_subquery()
    )


def annotation_unresolved_issue_count_sq(annotation) -> ColumnElement[int]:
    """Correlated count of active open root issues anchored to one annotation."""

    af = annotation_feedback_facts
    return (
        select(func.count(af.id))
        .where(
            af.annotation_id == annotation.id,
            open_root_issue_clause(af),
        )
        .correlate(annotation)
        .scalar_subquery()
    )
