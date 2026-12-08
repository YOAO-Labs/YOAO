"""Execute Labeling discussion commands directly against SQLAlchemy models."""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import HTTPException
from sqlalchemy import delete, func, select, update
from sqlalchemy.exc import DBAPIError, InvalidRequestError
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.annotation import Annotation
from app.db.models.annotation_comment import AnnotationComment
from app.services.labeling_annotation_data import _native_error_fields

_LOCK_FAILURES = {"55P03", "40P01", "40001"}


def _validate_comment_content(
    body: str,
    attachments: list[dict[str, Any]] | None,
    canvas_drawing: dict[str, Any] | None,
) -> None:
    shapes = canvas_drawing.get("shapes") if isinstance(canvas_drawing, dict) else None
    has_shapes = isinstance(shapes, list) and len(shapes) > 0
    if len(body) > 4000 or (
        body.strip() == "" and not (attachments or []) and not has_shapes
    ):
        raise HTTPException(
            status_code=422,
            detail="评论需至少包含正文、附件或画布批注之一",
        )


class AnnotationCommentData:
    """Read and mutate annotation comments in the caller transaction."""

    def __init__(self, db: AsyncSession) -> None:
        self.db = db

    async def _lock_row(self, comment_id: uuid.UUID) -> AnnotationComment:
        try:
            async with self.db.begin_nested():
                with self.db.no_autoflush:
                    comment = await self.db.scalar(
                        select(AnnotationComment)
                        .where(AnnotationComment.id == comment_id)
                        .with_for_update(nowait=True)
                        .execution_options(populate_existing=True)
                    )
        except DBAPIError as exc:
            _, _, sqlstate = _native_error_fields(exc)
            if sqlstate in _LOCK_FAILURES:
                raise HTTPException(409, detail={"reason": "comment_busy"}) from exc
            raise
        if comment is None:
            raise HTTPException(status_code=404, detail="Comment not found")
        return comment

    async def refresh(self, comment: AnnotationComment) -> AnnotationComment:
        refreshed = await self.db.scalar(
            select(AnnotationComment)
            .where(AnnotationComment.id == comment.id)
            .execution_options(populate_existing=True)
        )
        if refreshed is None:
            raise InvalidRequestError(f"Could not refresh instance '{comment}'")
        return refreshed

    async def select_expired_attachment_comments(
        self, *, now: datetime | None = None
    ) -> list[AnnotationComment]:
        """Select inactive comments older than seven days, including empty attachments."""
        cutoff = (now or datetime.now(timezone.utc)) - timedelta(days=7)
        result = await self.db.execute(
            select(AnnotationComment)
            .where(
                AnnotationComment.is_active.is_(False),
                AnnotationComment.updated_at < cutoff,
            )
            .limit(500)
        )
        return list(result.scalars().all())

    async def clear_attachments(self, comment_id: uuid.UUID) -> None:
        """Clear one comment's attachment row without committing the caller's transaction."""
        if self.db.autoflush:
            await self.db.flush()
        try:
            async with self.db.begin_nested():
                await self.db.scalar(
                    update(AnnotationComment)
                    .where(AnnotationComment.id == comment_id)
                    .values(attachments=[], updated_at=func.now())
                    .returning(AnnotationComment),
                    execution_options={"populate_existing": True},
                )
        except DBAPIError as exc:
            _, _, sqlstate = _native_error_fields(exc)
            if sqlstate in _LOCK_FAILURES:
                raise HTTPException(409, detail={"reason": "comment_busy"}) from exc
            raise

    async def create(
        self,
        *,
        annotation_id: uuid.UUID,
        project_id: uuid.UUID,
        author_id: uuid.UUID,
        body: str,
        mentions: list[dict[str, Any]],
        attachments: list[dict[str, Any]],
        canvas_drawing: dict[str, Any] | None,
        anchor: dict[str, Any] | None,
    ) -> AnnotationComment:
        _validate_comment_content(body, attachments, canvas_drawing)
        await self.db.flush()
        comment = AnnotationComment(
            id=uuid.uuid4(),
            annotation_id=annotation_id,
            project_id=project_id,
            author_id=author_id,
            body=body,
            mentions=mentions,
            attachments=attachments,
            canvas_drawing=canvas_drawing,
            anchor=anchor,
        )
        self.db.add(comment)
        await self.db.flush()
        return comment

    async def get(self, comment_id: uuid.UUID) -> AnnotationComment | None:
        return await self.db.scalar(
            select(AnnotationComment).where(AnnotationComment.id == comment_id)
        )

    async def lock(self, comment_id: uuid.UUID) -> AnnotationComment:
        return await self._lock_row(comment_id)

    async def list_for_annotation(
        self, annotation_id: uuid.UUID, *, active_only: bool = True
    ) -> list[AnnotationComment]:
        query = select(AnnotationComment).where(
            AnnotationComment.annotation_id == annotation_id
        )
        if active_only:
            query = query.where(AnnotationComment.is_active.is_(True))
        return list((await self.db.scalars(query)).all())

    async def list_for_task(
        self,
        task_id: uuid.UUID,
        *,
        annotation_id: uuid.UUID | None = None,
        active_only: bool = True,
        cursor: tuple[datetime, uuid.UUID] | None = None,
        limit: int | None = None,
    ) -> list[AnnotationComment]:
        query = (
            select(AnnotationComment)
            .join(Annotation, Annotation.id == AnnotationComment.annotation_id)
            .where(Annotation.task_id == task_id)
        )
        if annotation_id is not None:
            query = query.where(AnnotationComment.annotation_id == annotation_id)
        if active_only:
            query = query.where(AnnotationComment.is_active.is_(True))
        if cursor is not None:
            timestamp, comment_id = cursor
            query = query.where(
                (AnnotationComment.created_at < timestamp)
                | (
                    (AnnotationComment.created_at == timestamp)
                    & (AnnotationComment.id < comment_id)
                )
            )
        query = query.order_by(
            AnnotationComment.created_at.desc(),
            AnnotationComment.id.desc(),
        )
        if limit is not None:
            query = query.limit(limit)
        return list((await self.db.scalars(query)).all())

    async def counts_for_active_annotations(
        self, *, task_id: uuid.UUID, project_id: uuid.UUID
    ) -> list[tuple[uuid.UUID, int]]:
        return list(
            (
                await self.db.execute(
                    select(
                        AnnotationComment.annotation_id,
                        func.count(AnnotationComment.id),
                    )
                    .join(Annotation, Annotation.id == AnnotationComment.annotation_id)
                    .where(
                        Annotation.task_id == task_id,
                        Annotation.project_id == project_id,
                        Annotation.is_active.is_(True),
                        Annotation.was_cancelled.is_(False),
                        AnnotationComment.is_active.is_(True),
                    )
                    .group_by(AnnotationComment.annotation_id)
                )
            ).all()
        )

    async def ids_for_task_deletion(self, task_ids: list[uuid.UUID]) -> list[uuid.UUID]:
        if not task_ids:
            return []
        doomed_comments = (
            select(AnnotationComment.id)
            .join(Annotation, Annotation.id == AnnotationComment.annotation_id)
            .where(Annotation.task_id.in_(task_ids))
        )
        with self.db.no_autoflush:
            return list(await self.db.scalars(doomed_comments))

    async def delete_for_tasks(self, task_ids: list[uuid.UUID]) -> int:
        if self.db.autoflush:
            await self.db.flush()
        if not task_ids:
            return 0
        try:
            async with self.db.begin_nested():
                result = await self.db.execute(
                    delete(AnnotationComment)
                    .where(
                        AnnotationComment.annotation_id.in_(
                            select(Annotation.id).where(
                                Annotation.task_id.in_(task_ids)
                            )
                        )
                    )
                    .execution_options(synchronize_session=False)
                )
        except DBAPIError as exc:
            _, _, sqlstate = _native_error_fields(exc)
            if sqlstate in _LOCK_FAILURES:
                raise HTTPException(409, detail={"reason": "comment_busy"}) from exc
            raise
        return int(result.rowcount or 0)

    async def update(
        self,
        comment: AnnotationComment,
        *,
        body: str | None,
        is_resolved: bool | None,
    ) -> AnnotationComment:
        locked = await self._lock_row(comment.id)
        if not locked.is_active:
            raise HTTPException(status_code=404, detail="Comment not found")
        if body is not None:
            _validate_comment_content(body, locked.attachments, locked.canvas_drawing)
        changed = False
        if body is not None and body != locked.body:
            locked.body = body
            changed = True
        if is_resolved is not None and is_resolved != locked.is_resolved:
            locked.is_resolved = is_resolved
            changed = True
        if changed:
            locked.updated_at = func.now()
            await self.db.flush()
        return locked

    async def soft_delete(self, comment: AnnotationComment) -> AnnotationComment:
        """Deactivate a row admitted and refreshed by the application workflow."""
        locked = await self._lock_row(comment.id)
        locked.is_active = False
        locked.is_resolved = False
        locked.updated_at = func.now()
        await self.db.flush()
        return locked
