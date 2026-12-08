"""Jobs row capabilities and lifecycle commands with caller-owned transactions.

Payload updates merge shallowly; result projections replace. State writers do
not commit or publish notices. Creation and track_job explicitly flush; dispatch
failure uses a conditional SQL update; other state writers defer to the caller's
flush. Default cancellation allows pending/running; specialized workers supply
their own precedence.
"""

from __future__ import annotations

import contextlib
import uuid
from collections.abc import AsyncIterator, Collection, Mapping
from datetime import datetime, timezone

from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import attributes

from app.db.models.async_job import AsyncJob, AsyncJobStatus
from app.db.models.prediction_execution import PredictionExecutionSnapshot
from app.modules.jobs.lifecycle import JobsLifecycleManager

_LOCK_CONTENTION_SQLSTATES = frozenset({"55P03", "40001", "40P01"})
_SNAPSHOT_ELIGIBLE_KINDS = frozenset({"batch_predict", "prediction_retry"})
_VIDEO_SUMMARY_KINDS = frozenset({"video_tracker", "video_correction"})


def job_lock_statement(job_id, *, mode, populate_existing=False):
    """Keep the caller's ORM result, refresh flag and autoflush around a row lock."""
    statement = select(AsyncJob).where(AsyncJob.id == job_id)
    if mode == "update":
        statement = statement.with_for_update()
    elif mode == "share_nowait":
        statement = statement.with_for_update(read=True, nowait=True)
    elif mode == "update_nowait":
        statement = statement.with_for_update(nowait=True)
    else:
        raise KeyError(mode)
    return statement.execution_options(populate_existing=populate_existing)


@contextlib.contextmanager
def _observe_job_changes(row, operation: str, arguments: Mapping):
    before_payload = getattr(row, "payload", None)
    yield row
    if (
        operation == "request_cancel"
        and row.payload is not before_payload
        and isinstance(row.payload, dict)
    ):
        raw_ts = row.payload.get("cancel_requested_at")
        if isinstance(raw_ts, str):
            row.cancel_requested_at = datetime.fromisoformat(raw_ts)


class JobsLifecyclePostgresData:
    def __init__(self, db):
        self.db = db

    changes = staticmethod(_observe_job_changes)

    async def create_job(self, **values):
        if "execution_snapshot_id" in values:
            raise ValueError(
                "execution_snapshot_id must be bound after creation through "
                "bind_execution_snapshot"
            )
        row = AsyncJob(**values)
        self.db.add(row)
        await self.db.flush()
        return row

    async def flush(self):
        await self.db.flush()

    async def read_execution_snapshot_id(self, job_id):
        """Read the immutable snapshot binding after the caller read/locked the Job."""
        return await self.db.scalar(
            select(AsyncJob.execution_snapshot_id).where(AsyncJob.id == job_id)
        )

    async def get_job(self, job_id, *, populate_existing=False):
        return await self.db.get(AsyncJob, job_id, populate_existing=populate_existing)

    async def find_by_execution_id(self, execution_id):
        if not execution_id:
            return None
        result = await self.db.execute(
            select(AsyncJob).where(AsyncJob.celery_task_id == execution_id)
        )
        return result.scalar_one_or_none()

    async def find_archive_deliveries(self, execution_id: str):
        result = await self.db.execute(
            select(AsyncJob.id, AsyncJob.status, AsyncJob.result)
            .where(
                AsyncJob.celery_task_id == execution_id,
                AsyncJob.kind == "audit_archive",
            )
            .order_by(AsyncJob.created_at, AsyncJob.id)
            .limit(2)
        )
        return result.all()

    async def insert_video_summary(self, **values):
        tracker_job_id = values.get("id")
        kind = values.get("kind")
        payload = values.get("payload")
        if (
            tracker_job_id is None
            or kind not in _VIDEO_SUMMARY_KINDS
            or not isinstance(payload, dict)
            or payload.get("video_tracker_job_id") != str(tracker_job_id)
        ):
            raise ValueError("invalid_video_tracker_summary")
        merged_payload = {
            **payload,
            "video_execution_protocol": "aap-video-execution-data/v1",
        }
        stmt = (
            pg_insert(AsyncJob)
            .values(
                id=tracker_job_id,
                kind=kind,
                user_id=values.get("user_id"),
                project_id=values.get("project_id"),
                payload=merged_payload,
                celery_task_id=values.get("celery_task_id"),
                status=AsyncJobStatus.PENDING.value,
            )
            .on_conflict_do_nothing(index_elements=[AsyncJob.id])
        )
        await self.db.execute(stmt)

    async def mark_dispatch_failed(self, job_id, *, failed_at, error):
        truncated_error = (error or "")[:4000]
        result = await self.db.execute(
            update(AsyncJob)
            .where(
                AsyncJob.id == job_id,
                AsyncJob.status == AsyncJobStatus.PENDING.value,
            )
            .values(
                status=AsyncJobStatus.FAILED.value,
                completed_at=failed_at,
                updated_at=func.now(),
                error_message=truncated_error,
            )
            .returning(AsyncJob.id)
            .execution_options(synchronize_session="fetch")
        )
        return result.scalar_one_or_none() is not None

    async def delete_batch_predict_jobs(self, batch_id, *, completed_at):
        batch_id_text = str(batch_id)
        await self.db.execute(
            update(AsyncJob)
            .where(
                AsyncJob.kind == "batch_predict",
                AsyncJob.payload["batch_id"].astext == batch_id_text,
                AsyncJob.status.in_(
                    (AsyncJobStatus.PENDING.value, AsyncJobStatus.RUNNING.value)
                ),
            )
            .values(
                status=AsyncJobStatus.CANCELLED.value,
                completed_at=completed_at,
                updated_at=func.now(),
            )
            .execution_options(synchronize_session="fetch")
        )
        deleted = await self.db.execute(
            delete(AsyncJob)
            .where(
                AsyncJob.kind == "batch_predict",
                AsyncJob.payload["batch_id"].astext == batch_id_text,
            )
            .returning(AsyncJob.id)
            .execution_options(synchronize_session="fetch")
        )
        return len(deleted.scalars().all())

    async def delete_terminal_jobs_before(self, cutoff, *, statuses):
        status_list = list(statuses)
        if not status_list:
            return []
        deleted = await self.db.execute(
            delete(AsyncJob)
            .where(
                AsyncJob.status.in_(status_list),
                AsyncJob.created_at < cutoff,
                or_(
                    AsyncJob.kind != "dataset_import",
                    AsyncJob.payload["import_protocol"].astext.is_distinct_from(
                        "aap-dataset-import/v1"
                    ),
                ),
            )
            .returning(AsyncJob.id)
            .execution_options(synchronize_session="fetch")
        )
        return list(deleted.scalars().all())


def _manager(db):
    return JobsLifecycleManager(
        JobsLifecyclePostgresData(db), clock=lambda: datetime.now(timezone.utc)
    )


async def get_job(
    db: AsyncSession, job_id: uuid.UUID, *, populate_existing: bool = False
) -> AsyncJob | None:
    return await JobsLifecyclePostgresData(db).get_job(
        job_id, populate_existing=populate_existing
    )


async def execution_snapshot_id(
    db: AsyncSession, job_id: uuid.UUID
) -> uuid.UUID | None:
    """Read the immutable binding after the Job row was read or locked."""
    return await JobsLifecyclePostgresData(db).read_execution_snapshot_id(job_id)


async def create_job(
    db: AsyncSession,
    *,
    kind: str,
    user_id: uuid.UUID | None = None,
    project_id: uuid.UUID | None = None,
    payload: dict | None = None,
    celery_task_id: str | None = None,
) -> AsyncJob:
    """创建 async_jobs 行。调用方负责 commit。

    Call ``bind_execution_snapshot`` after the pending row exists.
    """
    return await _manager(db).create_job(
        kind=kind,
        user_id=user_id,
        project_id=project_id,
        payload=payload,
        celery_task_id=celery_task_id,
    )


async def delete_batch_predict_jobs(db: AsyncSession, batch_id: uuid.UUID) -> int:
    """Cancel live batch_predict jobs, then remove history in the caller's transaction.

    The status transition lets durable result owners revoke execution leases and
    retire pending snapshots before the guarded history delete runs.
    """
    return await JobsLifecyclePostgresData(db).delete_batch_predict_jobs(
        batch_id, completed_at=datetime.now(timezone.utc)
    )


async def delete_terminal_jobs_before(
    db: AsyncSession, cutoff: datetime, *, statuses: Collection[str]
) -> list[uuid.UUID]:
    """Delete selected terminal jobs older than cutoff; caller owns commit."""
    return await JobsLifecyclePostgresData(db).delete_terminal_jobs_before(
        cutoff, statuses=statuses
    )


async def mark_running(
    db: AsyncSession, job_id: uuid.UUID, *, celery_task_id: str | None = None
) -> None:
    """pending → running，记录 started_at。幂等。"""
    job = await get_job(db, job_id)
    if job is not None:
        _manager(db).mark_running(job, celery_task_id=celery_task_id)


def bind_execution_id(job: AsyncJob, execution_id: str | None) -> None:
    """Set or clear the execution ID; the caller owns lookup, commit, and ordering."""
    _manager(None).bind_execution_id(job, execution_id)


async def bind_execution_snapshot(
    db: AsyncSession,
    job: AsyncJob,
    *,
    actor_id: uuid.UUID,
    snapshot_id: uuid.UUID,
) -> None:
    """Bind the immutable execution snapshot with owner, project, and pending checks."""
    if job is None:
        raise ValueError("execution snapshot binding requires a Job row")
    if job.id is None or actor_id is None or snapshot_id is None:
        raise ValueError("execution snapshot binding rejected")
    try:
        async with db.begin_nested():
            locked = (
                await db.execute(
                    select(
                        AsyncJob.kind,
                        AsyncJob.user_id,
                        AsyncJob.status,
                        AsyncJob.project_id,
                        AsyncJob.retained_project_id,
                        AsyncJob.execution_snapshot_id,
                    )
                    .where(AsyncJob.id == job.id)
                    .with_for_update(nowait=True)
                )
            ).one_or_none()
    except DBAPIError as exc:
        sqlstate = getattr(getattr(exc, "orig", None), "sqlstate", None)
        if sqlstate in _LOCK_CONTENTION_SQLSTATES:
            raise ValueError("execution snapshot binding rejected") from exc
        raise
    if (
        locked is None
        or locked.kind not in _SNAPSHOT_ELIGIBLE_KINDS
        or locked.user_id != actor_id
        or locked.status != AsyncJobStatus.PENDING.value
    ):
        raise ValueError("execution snapshot binding rejected")
    snapshot_project_id = await db.scalar(
        select(PredictionExecutionSnapshot.project_id).where(
            PredictionExecutionSnapshot.id == snapshot_id
        )
    )
    job_project_id = (
        locked.project_id
        if locked.project_id is not None
        else locked.retained_project_id
    )
    if snapshot_project_id is None or job_project_id != snapshot_project_id:
        raise ValueError("execution snapshot binding rejected")
    if locked.execution_snapshot_id is not None:
        if locked.execution_snapshot_id != snapshot_id:
            raise ValueError("execution snapshot binding rejected")
        attributes.set_committed_value(job, "execution_snapshot_id", snapshot_id)
        return
    bound_id = await db.scalar(
        update(AsyncJob)
        .where(
            AsyncJob.id == job.id,
            AsyncJob.execution_snapshot_id.is_(None),
        )
        .values(
            execution_snapshot_id=snapshot_id,
            updated_at=func.clock_timestamp(),
        )
        .returning(AsyncJob.id)
        .execution_options(synchronize_session=False)
    )
    if bound_id is None:
        existing_snapshot = await db.scalar(
            select(AsyncJob.execution_snapshot_id).where(AsyncJob.id == job.id)
        )
        if existing_snapshot != snapshot_id:
            raise ValueError("execution snapshot binding rejected")
    attributes.set_committed_value(job, "execution_snapshot_id", snapshot_id)


async def update_payload(db: AsyncSession, job_id: uuid.UUID, updates: dict) -> None:
    """Merge job-specific payload fields without committing."""
    job = await get_job(db, job_id)
    if job is not None:
        _manager(db).update_payload(job, updates)


async def update_progress(
    db: AsyncSession,
    job_id: uuid.UUID,
    pct: int,
    *,
    extra_payload: dict | None = None,
    result: dict | None = None,
) -> None:
    """Write clamped progress, merge supplied payload, and replace supplied result."""
    job = await get_job(db, job_id)
    if job is not None:
        _manager(db).update_progress(
            job, pct, extra_payload=extra_payload, result=result
        )


async def replace_result(db: AsyncSession, job_id: uuid.UUID, *, result: dict) -> None:
    """Replace the result projection without changing the job lifecycle."""
    job = await get_job(db, job_id)
    if job is not None:
        _manager(db).replace_result(job, result=result)


async def mark_complete(
    db: AsyncSession, job_id: uuid.UUID, *, result: dict | None = None
) -> None:
    """Complete a live job; repeated or conflicting terminal writes are ignored."""
    job = await get_job(db, job_id)
    if job is not None:
        _manager(db).mark_complete(job, result=result)


async def mark_dispatch_failed(
    db: AsyncSession, job_id: uuid.UUID, *, error: str
) -> bool:
    """Fail only an unclaimed job; a broker error may follow successful delivery.

    Check the database state atomically, even when this session still caches
    pending. A worker that has claimed or settled the job keeps its state.
    The caller owns commit.
    """
    return await JobsLifecyclePostgresData(db).mark_dispatch_failed(
        job_id, failed_at=datetime.now(timezone.utc), error=(error or "")[:4000]
    )


async def mark_failed(
    db: AsyncSession,
    job_id: uuid.UUID,
    *,
    error: str,
    result: dict | None = None,
) -> None:
    """Fail a live job, preserving any existing terminal outcome.

    A supplied result records failure statistics for consumers such as batch retries.
    """
    job = await get_job(db, job_id)
    if job is not None:
        _manager(db).mark_failed(job, error=error, result=result)


async def mark_cancelled(
    db: AsyncSession,
    job_id: uuid.UUID,
    *,
    result: dict | None = None,
    allowed_statuses: Collection[str] | None = (
        AsyncJobStatus.PENDING.value,
        AsyncJobStatus.RUNNING.value,
    ),
    progress_pct: int | None = None,
) -> AsyncJob | None:
    """Write cancelled fields when the caller's status policy permits it.

    By default, only pending/running jobs can be cancelled. Callers may pass a
    different status collection, or ``None`` to write regardless of status.
    The caller owns commit and any terminal notification.
    """
    job = await get_job(db, job_id)
    if job is None:
        return None
    return _manager(db).mark_cancelled(
        job, result=result, allowed_statuses=allowed_statuses, progress_pct=progress_pct
    )


async def request_cancel(db: AsyncSession, job_id: uuid.UUID) -> None:
    """请求协作取消，调用方负责终态转换。"""
    job = await get_job(db, job_id)
    if job is not None:
        _manager(db).request_cancel(job)


async def find_by_celery_task_id(
    db: AsyncSession, celery_task_id: str
) -> AsyncJob | None:
    """Celery signals 兜底用，通过 task_id 反查 async_job。"""
    return await JobsLifecyclePostgresData(db).find_by_execution_id(celery_task_id)


@contextlib.asynccontextmanager
async def track_job(
    db: AsyncSession,
    *,
    kind: str,
    user_id: uuid.UUID | None = None,
    project_id: uuid.UUID | None = None,
    payload: dict | None = None,
    celery_task_id: str | None = None,
) -> AsyncIterator[AsyncJob]:
    """上下文管理器：自动 create+running，退出时 complete/failed。

    适合短任务（无中间进度上报）。长任务用 create_job + 显式 update_progress。
    """
    async with _manager(db).track_job(
        kind=kind,
        user_id=user_id,
        project_id=project_id,
        payload=payload,
        celery_task_id=celery_task_id,
    ) as job:
        yield job
