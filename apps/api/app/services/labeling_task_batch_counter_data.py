"""Persist the source-less Batch counter snapshot inside its caller's flush."""

from __future__ import annotations

from datetime import datetime
import uuid

from fastapi import HTTPException
from sqlalchemy import event, func, update
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session, attributes
from sqlalchemy.orm.exc import StaleDataError

from app.db.models.task_batch import TaskBatch
from app.services.labeling_annotation_data import _native_error_fields

_PENDING_BATCHES = "labeling_source_less_batch_counter_pending"
_LISTENERS_INSTALLED = "labeling_source_less_batch_counter_listeners"
_COUNTER_FIELDS = ("total_tasks", "completed_tasks", "review_tasks")
_COUNTER_FIELD_SET = frozenset(_COUNTER_FIELDS)
_LOCK_SQLSTATES = {"55P03", "40P01", "40001"}


def register_source_less_batch_counter_projection(
    db, project_id: uuid.UUID, batch: TaskBatch
) -> None:
    """Opt one loaded Batch into the next flush on this Session only."""
    session = db.sync_session
    pending = session.info.setdefault(_PENDING_BATCHES, {})
    pending.setdefault(project_id, {})[batch.id] = batch
    if session.info.get(_LISTENERS_INSTALLED):
        return
    event.listen(session, "before_flush", _write_pending_batch_counters)
    event.listen(session, "after_soft_rollback", _clear_pending_batch_counters)
    event.listen(session, "after_transaction_end", _clear_finished_batch_counter_scope)
    session.info[_LISTENERS_INSTALLED] = True


def _discard_batch(
    session: Session, project_id: uuid.UUID, batch_id: uuid.UUID
) -> None:
    pending = session.info.get(_PENDING_BATCHES)
    if not pending:
        return
    project_batches = pending.get(project_id)
    if project_batches is None:
        return
    project_batches.pop(batch_id, None)
    if not project_batches:
        pending.pop(project_id, None)
    if not pending:
        session.info.pop(_PENDING_BATCHES, None)


def _changed_batch_values(
    batch: TaskBatch,
) -> tuple[dict[str, int], bool, datetime | None, bool]:
    state = attributes.instance_state(batch)
    changed = {
        name: getattr(batch, name)
        for name in _COUNTER_FIELDS
        if state.attrs[name].history.has_changes()
    }
    if not changed:
        return {}, False, None, False
    batch_id = state.identity[0] if state.identity else None
    if not isinstance(batch_id, uuid.UUID) or batch.id != batch_id:
        raise StaleDataError(
            "UPDATE statement on table 'task_batches' expected to update 1 row(s); 0 were matched."
        )
    explicit_updated_at = state.attrs.updated_at.history.has_changes()
    updated_at = batch.updated_at if explicit_updated_at else None
    other_dirty_fields = any(
        name not in _COUNTER_FIELD_SET and name != "updated_at"
        for name in state.committed_state
    )
    return changed, explicit_updated_at, updated_at, other_dirty_fields


def _write_pending_batch_counters(session: Session, flush_context, instances) -> None:
    pending = session.info.get(_PENDING_BATCHES)
    if not pending:
        return
    connection = session.connection()
    for project_id, project_batches in list(pending.items()):
        targets = dict(project_batches)
        for batch_id in sorted(targets):
            batch = targets[batch_id]
            changed, explicit_updated_at, updated_at, other_dirty_fields = (
                _changed_batch_values(batch)
            )
            if not changed:
                _discard_batch(session, project_id, batch_id)
                continue

            values: dict[str, object] = dict(changed)
            values["updated_at"] = updated_at if explicit_updated_at else func.now()
            try:
                saved_updated_at = connection.execute(
                    update(TaskBatch)
                    .where(
                        TaskBatch.id == batch_id,
                        TaskBatch.project_id == project_id,
                    )
                    .values(**values)
                    .returning(TaskBatch.updated_at)
                ).scalar_one_or_none()
            except DBAPIError as exc:
                _, _, sqlstate = _native_error_fields(exc)
                if sqlstate in _LOCK_SQLSTATES:
                    raise HTTPException(409, detail={"reason": "batch_busy"}) from exc
                raise

            if saved_updated_at is None:
                raise StaleDataError(
                    "UPDATE statement on table 'task_batches' expected to update 1 row(s); 0 were matched."
                )

            for name, value in changed.items():
                attributes.set_committed_value(batch, name, value)
            if explicit_updated_at and not other_dirty_fields:
                attributes.set_committed_value(batch, "updated_at", saved_updated_at)
            elif not explicit_updated_at and not other_dirty_fields:
                session.expire(batch, ["updated_at"])
            _discard_batch(session, project_id, batch_id)


def _clear_pending_batch_counters(session: Session, previous_transaction) -> None:
    session.info.pop(_PENDING_BATCHES, None)


def _clear_finished_batch_counter_scope(session: Session, transaction) -> None:
    if transaction.parent is None:
        session.info.pop(_PENDING_BATCHES, None)
