from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException
from sqlalchemy import delete, func, select, text, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.util import identity_key

from app.db.models.task import Task
from app.db.models.task_lock import TaskLock
from app.services.identity_account_lock_data import IdentityAccountLockData

TASK_LOCK_SCOPE_PREFIX = "task-edit-lock:"
_RETRYABLE_SQLSTATES = {"40P01", "40001"}
_MAX_DEADLOCK_RETRY = 3


class TaskLockConflictError(RuntimeError):
    pass


class TaskLockTakenOverError(TaskLockConflictError):
    """Raised when a stale editing window's lock token no longer matches the active lock."""

    pass


async def assert_task_user_active(
    db: AsyncSession, user_id: uuid.UUID, *, lock: bool = True
) -> bool:
    """Serialize task acquisition with Identity account suspension."""

    if lock:
        accounts = await IdentityAccountLockData(db).lock_accounts(
            [user_id] if user_id is not None else [], mode="share", nowait=False
        )
        actor = accounts.get(user_id)
    else:
        actor = await IdentityAccountLockData(db).read_actor_status(user_id)
    return actor is not None and actor.is_active


def _is_retryable_db_error(exc: DBAPIError) -> bool:
    orig = getattr(exc, "orig", None)
    sqlstate = getattr(orig, "sqlstate", None) or getattr(orig, "pgcode", None)
    return sqlstate in _RETRYABLE_SQLSTATES


class TaskLockService:
    DEFAULT_TTL = 300

    def __init__(self, db: AsyncSession) -> None:
        self.db = db

    async def _flush_for_orm_query(self) -> None:
        if self.db.autoflush:
            await self.db.flush()

    def _expire_cached_ids(self, ids) -> None:
        for lock_id in ids:
            key = identity_key(TaskLock, ident=lock_id)
            instance = self.db.sync_session.identity_map.get(key)
            if instance is not None:
                self.db.expunge(instance)

    async def _delete_expired(self, task_id: uuid.UUID) -> list[uuid.UUID]:
        deleted_ids = list(
            (
                await self.db.scalars(
                    delete(TaskLock)
                    .where(
                        TaskLock.task_id == task_id,
                        TaskLock.expire_at < func.clock_timestamp(),
                    )
                    .returning(TaskLock.id)
                    .execution_options(synchronize_session=False)
                )
            ).all()
        )
        self._expire_cached_ids(deleted_ids)
        return deleted_ids

    async def assert_final_write_available(
        self, task_id: uuid.UUID, actor_id: uuid.UUID, *, allow_own: bool
    ) -> None:
        """Fence editor acquisition through the final write transaction."""
        acquired = await self.db.scalar(
            text("SELECT pg_try_advisory_xact_lock(hashtextextended(:key, 0))"),
            {"key": f"{TASK_LOCK_SCOPE_PREFIX}{task_id}"},
        )
        if not acquired:
            raise HTTPException(status_code=409, detail={"reason": "task_busy"})
        locks = await self.active_locks(task_id)
        if any(not allow_own or lock.user_id != actor_id for lock in locks):
            raise HTTPException(
                status_code=409, detail={"reason": "task_locked_for_editing"}
            )

    async def batch_final_write_available(
        self,
        batch_id: uuid.UUID,
        actor_id: uuid.UUID,
        *,
        allow_own: bool,
        allowed_statuses: frozenset[str],
    ) -> bool:
        """Fence the finite batch task/editor set without per-task queries."""
        await self._flush_for_orm_query()
        try:
            task_rows = (
                await self.db.execute(
                    select(Task.id, Task.status)
                    .where(Task.batch_id == batch_id)
                    .order_by(Task.id)
                    .with_for_update(nowait=True)
                )
            ).all()
        except DBAPIError as exc:
            orig = getattr(exc, "orig", None)
            sqlstate = getattr(orig, "sqlstate", None) or getattr(orig, "pgcode", None)
            if sqlstate in {"55P03", "40001", "40P01"}:
                raise HTTPException(
                    status_code=409, detail={"reason": "task_busy"}
                ) from exc
            raise

        available = True
        for task_id_item, status in task_rows:
            lock_acquired = await self.db.scalar(
                text("SELECT pg_try_advisory_xact_lock(hashtextextended(:key, 0))"),
                {"key": f"{TASK_LOCK_SCOPE_PREFIX}{task_id_item}"},
            )
            if not lock_acquired or status not in allowed_statuses:
                available = False

        if available:
            conflict_query = (
                select(TaskLock.id)
                .join(Task, Task.id == TaskLock.task_id)
                .where(
                    Task.batch_id == batch_id,
                    TaskLock.expire_at > func.clock_timestamp(),
                )
            )
            if allow_own:
                conflict_query = conflict_query.where(TaskLock.user_id != actor_id)
            available = (await self.db.scalar(conflict_query.limit(1))) is None

        return available

    async def _lock_task_scope(
        self,
        task_id: uuid.UUID,
        *,
        nowait: bool = False,
        shared: bool = False,
    ) -> None:
        """Serialize TaskLock operations with annotation writes in this transaction."""

        key = f"{TASK_LOCK_SCOPE_PREFIX}{task_id}"
        if not shared:
            if nowait:
                acquired = await self.db.scalar(
                    text("SELECT pg_try_advisory_xact_lock(hashtextextended(:key, 0))"),
                    {"key": key},
                )
                if not acquired:
                    raise TaskLockConflictError("task edit scope is busy")
                return
            await self.db.execute(
                text("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))"),
                {"key": key},
            )
            return
        if nowait:
            acquired = await self.db.scalar(
                text(
                    "SELECT pg_try_advisory_xact_lock_shared(hashtextextended(:key, 0))"
                ),
                {"key": key},
            )
            if not acquired:
                raise TaskLockConflictError("task edit scope is busy")
            return
        await self.db.execute(
            text("SELECT pg_advisory_xact_lock_shared(hashtextextended(:key, 0))"),
            {"key": key},
        )

    async def acquire(
        self,
        task_id: uuid.UUID,
        user_id: uuid.UUID,
        ttl: int | None = None,
        force_takeover: bool = False,
        current_lock_token: uuid.UUID | None = None,
    ) -> TaskLock | None:
        for attempt in range(_MAX_DEADLOCK_RETRY):
            try:
                return await self._acquire_once(
                    task_id,
                    user_id,
                    ttl=ttl,
                    force_takeover=force_takeover,
                    current_lock_token=current_lock_token,
                )
            except DBAPIError as exc:
                if attempt + 1 < _MAX_DEADLOCK_RETRY and _is_retryable_db_error(exc):
                    await self.db.rollback()
                    continue
                raise
        return None

    async def _acquire_once(
        self,
        task_id: uuid.UUID,
        user_id: uuid.UUID,
        ttl: int | None = None,
        force_takeover: bool = False,
        current_lock_token: uuid.UUID | None = None,
    ) -> TaskLock | None:
        await self._flush_for_orm_query()
        if not await assert_task_user_active(self.db, user_id, lock=True):
            return None

        await self._lock_task_scope(task_id)
        await self._delete_expired(task_id)

        existing_locks = list(
            (
                await self.db.scalars(
                    select(TaskLock)
                    .where(TaskLock.task_id == task_id)
                    .execution_options(populate_existing=True)
                )
            ).all()
        )
        now_ts = await self.db.scalar(select(func.clock_timestamp()))
        assert now_ts is not None
        stale_threshold = now_ts + timedelta(seconds=self.DEFAULT_TTL / 2)
        my_lock = next(
            (lock for lock in existing_locks if lock.user_id == user_id), None
        )
        has_mine = my_lock is not None
        other_locks = [lock for lock in existing_locks if lock.user_id != user_id]
        has_others = bool(other_locks)
        others_stale = bool(other_locks) and all(
            lock.expire_at < stale_threshold for lock in other_locks
        )

        if has_others and not has_mine and not force_takeover and not others_stale:
            return None

        if has_others:
            evicted_ids = list(
                (
                    await self.db.scalars(
                        delete(TaskLock)
                        .where(
                            TaskLock.task_id == task_id,
                            TaskLock.user_id != user_id,
                        )
                        .returning(TaskLock.id)
                        .execution_options(synchronize_session=False)
                    )
                ).all()
            )
            self._expire_cached_ids(evicted_ids)

        effective_ttl = ttl if ttl else self.DEFAULT_TTL
        new_expire = (await self.db.scalar(select(func.clock_timestamp()))) + timedelta(
            seconds=effective_ttl
        )
        keep_token = (
            my_lock is not None
            and current_lock_token is not None
            and my_lock.unique_id == current_lock_token
        )
        next_unique_id = my_lock.unique_id if keep_token else uuid.uuid4()
        lock = await self.db.scalar(
            pg_insert(TaskLock)
            .values(
                id=uuid.uuid4(),
                task_id=task_id,
                user_id=user_id,
                expire_at=new_expire,
                unique_id=next_unique_id,
            )
            .on_conflict_do_update(
                index_elements=[TaskLock.task_id, TaskLock.user_id],
                set_={"expire_at": new_expire, "unique_id": next_unique_id},
            )
            .returning(TaskLock),
            execution_options={"populate_existing": True},
        )
        await self.db.flush()
        return lock

    async def release(
        self,
        task_id: uuid.UUID,
        user_id: uuid.UUID,
        *,
        lock_token: uuid.UUID | None = None,
    ) -> bool:
        await self._lock_task_scope(task_id)
        await self._flush_for_orm_query()
        stmt = delete(TaskLock).where(
            TaskLock.task_id == task_id,
            TaskLock.user_id == user_id,
        )
        if lock_token is not None:
            stmt = stmt.where(TaskLock.unique_id == lock_token)
        deleted_id = await self.db.scalar(
            stmt.returning(TaskLock.id).execution_options(synchronize_session=False)
        )
        if deleted_id is None:
            return False
        self._expire_cached_ids([deleted_id])
        await self.db.flush()
        return True

    async def heartbeat(
        self,
        task_id: uuid.UUID,
        user_id: uuid.UUID,
        ttl: int | None = None,
        *,
        lock_token: uuid.UUID | None = None,
    ) -> datetime | None:
        await self._lock_task_scope(task_id)
        await self._flush_for_orm_query()
        if lock_token is not None:
            await self._delete_expired(task_id)
            existing = await self.db.scalar(
                select(TaskLock)
                .where(TaskLock.task_id == task_id, TaskLock.user_id == user_id)
                .execution_options(populate_existing=True)
            )
            if existing is None:
                return None
            if existing.unique_id != lock_token:
                raise TaskLockTakenOverError(
                    "task lock was taken over by another window"
                )
        effective_ttl = ttl if ttl else self.DEFAULT_TTL
        new_expire = (await self.db.scalar(select(func.clock_timestamp()))) + timedelta(
            seconds=effective_ttl
        )
        stmt = update(TaskLock).where(
            TaskLock.task_id == task_id, TaskLock.user_id == user_id
        )
        if lock_token is not None:
            stmt = stmt.where(TaskLock.unique_id == lock_token)
        row = await self.db.scalar(
            stmt.values(expire_at=new_expire).returning(TaskLock),
            execution_options={"populate_existing": True},
        )
        if row is None:
            return None
        await self.db.flush()
        return row.expire_at

    async def assert_write_allowed(
        self,
        task_id: uuid.UUID,
        user_id: uuid.UUID,
        *,
        lock_token: uuid.UUID | None = None,
    ) -> None:
        """Reject a write while another user or newer editing window owns the active lock."""

        await self._lock_task_scope(task_id)
        await self._flush_for_orm_query()
        await self._delete_expired(task_id)
        locks = list(
            (
                await self.db.scalars(
                    select(TaskLock)
                    .where(TaskLock.task_id == task_id)
                    .order_by(TaskLock.expire_at.desc())
                    .with_for_update()
                    .execution_options(populate_existing=True)
                )
            ).all()
        )
        if any(lock.user_id != user_id for lock in locks):
            raise TaskLockConflictError("task is locked by another user")
        if lock_token is not None:
            if any(
                lock.user_id == user_id and lock.unique_id != lock_token
                for lock in locks
            ):
                raise TaskLockTakenOverError(
                    "task lock was taken over by another window"
                )

    async def is_locked(self, task_id: uuid.UUID) -> tuple[bool, uuid.UUID | None]:
        await self._flush_for_orm_query()
        await self._delete_expired(task_id)
        lock = await self.db.scalar(
            select(TaskLock)
            .where(TaskLock.task_id == task_id)
            .limit(1)
            .execution_options(populate_existing=True)
        )
        return (lock is not None, lock.user_id if lock is not None else None)

    async def active_lock(self, task_id: uuid.UUID) -> TaskLock | None:
        await self._flush_for_orm_query()
        await self._delete_expired(task_id)
        return await self.db.scalar(
            select(TaskLock)
            .where(TaskLock.task_id == task_id)
            .order_by(TaskLock.expire_at.desc())
            .limit(1)
            .execution_options(populate_existing=True)
        )

    async def active_locks(
        self, task_id: uuid.UUID, *, cleanup: bool = True
    ) -> list[TaskLock]:
        """Return every current lock row for one task.

        ``cleanup=False`` is the read-only form: it filters expired rows instead
        of deleting them, so a read path never writes.
        """

        if cleanup:
            await self._flush_for_orm_query()
            await self._delete_expired(task_id)
            rows = await self.db.scalars(
                select(TaskLock)
                .where(TaskLock.task_id == task_id)
                .execution_options(populate_existing=True)
            )
            return list(rows.all())
        rows = await self.db.execute(
            select(TaskLock).where(
                TaskLock.task_id == task_id,
                TaskLock.expire_at >= datetime.now(timezone.utc),
            )
        )
        return list(rows.scalars().all())
