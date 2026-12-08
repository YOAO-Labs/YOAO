"""Persist Labeling-owned Project counters inside the caller's ORM flush."""

from __future__ import annotations

from datetime import datetime
import uuid

from sqlalchemy import event, func, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Session, attributes, object_session
from sqlalchemy.orm.exc import StaleDataError

from app.db.models.project import Project

_PENDING_PROJECT_IDS = "labeling_project_counter_pending_ids"
_EXPIRE_UPDATED_AT_IDS = "labeling_project_counter_expire_updated_at_ids"
_COUNTER_FIELDS = (
    "total_tasks",
    "completed_tasks",
    "review_tasks",
    "in_progress_tasks",
    "batch_summary",
)
_COUNTER_FIELD_SET = frozenset(_COUNTER_FIELDS)


def _project_identity(target: Project) -> uuid.UUID | None:
    identity = attributes.instance_state(target).identity
    if not identity:
        return None
    project_id = identity[0]
    return project_id if isinstance(project_id, uuid.UUID) else None


def _discard_project_id(session: Session, info_key: str, project_id: uuid.UUID) -> None:
    project_ids = session.info.get(info_key)
    if not project_ids:
        return
    project_ids.discard(project_id)
    if not project_ids:
        session.info.pop(info_key, None)


def register_project_counter_projection(
    db: AsyncSession, project_id: uuid.UUID
) -> None:
    """Opt this Project into the scoped mapper bridge until its next flush."""
    db.sync_session.info.setdefault(_PENDING_PROJECT_IDS, set()).add(project_id)


def clear_project_counter_projection(db: AsyncSession, project_id: uuid.UUID) -> None:
    """Drop an opt-in when the corresponding Project lookup found no row."""
    _discard_project_id(db.sync_session, _PENDING_PROJECT_IDS, project_id)


def _validate_updated_at(value: datetime | None) -> datetime | None:
    if isinstance(value, datetime) and value.utcoffset() is None:
        raise ValueError("Project updated_at must be timezone-aware")
    return value


@event.listens_for(Project, "before_update")
def _write_project_counters_before_update(mapper, connection, target: Project) -> None:
    session = object_session(target)
    project_id = _project_identity(target)
    if session is None or project_id is None:
        return
    if project_id not in session.info.get(_PENDING_PROJECT_IDS, ()):
        return

    state = attributes.instance_state(target)
    changed_counters = {
        name: getattr(target, name)
        for name in _COUNTER_FIELDS
        if state.attrs[name].history.has_changes()
    }
    if not changed_counters:
        _discard_project_id(session, _PENDING_PROJECT_IDS, project_id)
        return

    explicit_updated_at = state.attrs.updated_at.history.has_changes()
    values: dict[str, object] = dict(changed_counters)
    if explicit_updated_at:
        values["updated_at"] = _validate_updated_at(target.updated_at)
    else:
        values["updated_at"] = func.now()

    other_dirty_fields = any(
        name not in _COUNTER_FIELD_SET and name != "updated_at"
        for name in state.committed_state
    )
    raw_project_id = connection.execute(
        update(Project)
        .where(Project.id == project_id)
        .values(**values)
        .returning(Project.id)
    ).scalar_one_or_none()
    if raw_project_id is None:
        raise StaleDataError(
            "UPDATE statement on table 'projects' expected to update 1 row(s); "
            "0 were matched."
        )

    for name, value in changed_counters.items():
        attributes.set_committed_value(target, name, value)
    if explicit_updated_at and not other_dirty_fields:
        attributes.set_committed_value(target, "updated_at", target.updated_at)
    elif not explicit_updated_at:
        session.info.setdefault(_EXPIRE_UPDATED_AT_IDS, set()).add(project_id)
    _discard_project_id(session, _PENDING_PROJECT_IDS, project_id)


@event.listens_for(Project, "after_update")
def _expire_implicit_counter_updated_at(mapper, connection, target: Project) -> None:
    session = object_session(target)
    project_id = _project_identity(target)
    if session is None or project_id is None:
        return
    if project_id not in session.info.get(_EXPIRE_UPDATED_AT_IDS, ()):
        return
    _discard_project_id(session, _EXPIRE_UPDATED_AT_IDS, project_id)
    session.expire(target, ["updated_at"])


@event.listens_for(Session, "after_soft_rollback")
def _clear_project_counter_flush_state(session: Session, previous_transaction) -> None:
    session.info.pop(_PENDING_PROJECT_IDS, None)
    session.info.pop(_EXPIRE_UPDATED_AT_IDS, None)


@event.listens_for(Session, "after_transaction_end")
def _clear_finished_project_counter_scope(session: Session, transaction) -> None:
    if transaction.parent is None:
        session.info.pop(_PENDING_PROJECT_IDS, None)
        session.info.pop(_EXPIRE_UPDATED_AT_IDS, None)
