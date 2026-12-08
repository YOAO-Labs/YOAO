"""Execute Labeling batch-control commands directly against SQLAlchemy models."""

from __future__ import annotations

import uuid
from datetime import date, datetime
from typing import Annotated, Literal, TypeAlias

from fastapi import HTTPException
from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    StrictStr,
    model_validator,
)
from sqlalchemy import delete, exists, func, or_, select, update
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import set_committed_value

from app.db.models.annotation import Annotation
from app.db.models.project_member import ProjectMember
from app.db.models.task import Task
from app.db.models.task_batch import TaskBatch
from app.db.models.task_lock import TaskLock

BATCH_CONTROL_PROTOCOL = "aap-labeling-batch-control/v1"

BATCH_TRANSITIONS: dict[str, frozenset[str]] = {
    "draft": frozenset({"active"}),
    "active": frozenset({"annotating", "pre_annotated", "archived"}),
    "pre_annotated": frozenset({"annotating", "active", "archived"}),
    "annotating": frozenset({"reviewing", "archived"}),
    "reviewing": frozenset({"approved", "rejected"}),
    "approved": frozenset({"archived", "reviewing"}),
    "rejected": frozenset({"active", "archived", "reviewing"}),
    "archived": frozenset({"active"}),
}


class _ClosedModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)


class _Command(_ClosedModel):
    protocol: Literal["aap-labeling-batch-control/v1"] = Field(
        default="aap-labeling-batch-control/v1", alias="schema"
    )


class SequenceOrder(_ClosedModel):
    task_id: uuid.UUID
    sequence_order: StrictInt


class CreateBatch(_Command):
    operation: Literal["create_batch"]
    batch_id: uuid.UUID
    project_id: uuid.UUID
    dataset_id: uuid.UUID | None
    display_id: StrictStr
    name: StrictStr
    description: StrictStr
    priority: StrictInt
    deadline: date | None
    annotator_id: uuid.UUID | None
    reviewer_id: uuid.UUID | None
    created_by: uuid.UUID | None


class UpdateBatch(_Command):
    operation: Literal["update_batch"]
    batch_id: uuid.UUID
    project_id: uuid.UUID | None
    name_set: StrictBool
    name: StrictStr | None
    description_set: StrictBool
    description: StrictStr | None
    priority_set: StrictBool
    priority: StrictInt | None
    deadline_set: StrictBool
    deadline: date | None
    annotator_set: StrictBool
    annotator_id: uuid.UUID | None
    reviewer_set: StrictBool
    reviewer_id: uuid.UUID | None
    tracked_task_ids: list[uuid.UUID] = Field(default_factory=list)


class TransitionBatch(_Command):
    operation: Literal["transition_batch"]
    batch_id: uuid.UUID
    expected_status: StrictStr
    target_status: StrictStr
    actor_id: uuid.UUID | None


class SetBatchAdminLock(_Command):
    operation: Literal["set_batch_admin_lock"]
    batch_id: uuid.UUID
    locked: StrictBool
    locked_at: AwareDatetime | None
    reason: StrictStr | None
    actor_id: uuid.UUID | None


class PrepareBatchCleanup(_Command):
    operation: Literal["prepare_batch_cleanup"]
    batch_id: uuid.UUID
    protect_task_work: StrictBool = False
    expected_non_pending: StrictInt | None = None
    expected_predicted: StrictInt | None = None
    tracked_task_ids: list[uuid.UUID] = Field(default_factory=list)


class ResetBatchToDraft(_Command):
    operation: Literal["reset_batch_to_draft"]
    batch_id: uuid.UUID
    expected_status: StrictStr


class DeleteBatch(_Command):
    operation: Literal["delete_batch"]
    batch_id: uuid.UUID
    project_id: uuid.UUID


class ReassignBatchTasks(_Command):
    operation: Literal["reassign_batch_tasks"]
    batch_id: uuid.UUID
    project_id: uuid.UUID
    default_batch_id: uuid.UUID | None
    tracked_task_ids: list[uuid.UUID] = Field(default_factory=list)


class AssignTasks(_Command):
    operation: Literal["assign_tasks"]
    batch_id: uuid.UUID
    task_ids: list[uuid.UUID]
    tracked_task_ids: list[uuid.UUID] = Field(default_factory=list)


class SetSequenceOrders(_Command):
    operation: Literal["set_sequence_orders"]
    sequence_orders: list[SequenceOrder]
    tracked_task_ids: list[uuid.UUID] = Field(default_factory=list)


class BatchAssignment(_ClosedModel):
    batch_id: uuid.UUID
    expected_annotator_id: uuid.UUID | None
    expected_reviewer_id: uuid.UUID | None
    annotator_set: StrictBool
    annotator_id: uuid.UUID | None
    reviewer_set: StrictBool
    reviewer_id: uuid.UUID | None


class ApplyBatchAssignments(_Command):
    operation: Literal["apply_batch_assignments"]
    project_id: uuid.UUID
    assignments: list[BatchAssignment]
    tracked_task_ids: list[uuid.UUID] = Field(default_factory=list)

    @model_validator(mode="after")
    def check_ids(self):
        if len({item.batch_id for item in self.assignments}) != len(self.assignments):
            raise ValueError("batch IDs must be unique")
        return self


class TaskAssignment(_ClosedModel):
    task_id: uuid.UUID
    project_id: uuid.UUID
    batch_id: uuid.UUID | None
    expected_status: StrictStr
    expected_assignee_id: uuid.UUID | None
    expected_assignee_is_override: StrictBool
    expected_reviewer_id: uuid.UUID | None
    expected_reviewer_is_override: StrictBool
    expected_reviewer_claimed_at: AwareDatetime | None
    annotator_set: StrictBool
    annotator_id: uuid.UUID | None
    assigned_at: AwareDatetime | None
    reviewer_set: StrictBool
    reviewer_id: uuid.UUID | None


class ApplyTaskAssignments(_Command):
    operation: Literal["apply_task_assignments"]
    assignments: list[TaskAssignment]

    @model_validator(mode="after")
    def check_ids(self):
        if len({item.task_id for item in self.assignments}) != len(self.assignments):
            raise ValueError("task IDs must be unique")
        return self


class BatchStatusItem(_ClosedModel):
    batch_id: uuid.UUID
    expected_status: StrictStr


class BulkBatchStatus(_Command):
    operation: Literal["bulk_archive", "bulk_activate"]
    project_id: uuid.UUID
    batches: list[BatchStatusItem]


class BulkDeleteBatchItem(_ClosedModel):
    batch_id: uuid.UUID


class BulkDeleteBatches(_Command):
    operation: Literal["bulk_delete"]
    project_id: uuid.UUID
    default_batch_id: uuid.UUID | None
    batches: list[BulkDeleteBatchItem]
    tracked_task_ids: list[uuid.UUID] = Field(default_factory=list)


class BulkReviewBatchItem(_ClosedModel):
    batch_id: uuid.UUID
    expected_status: StrictStr


class BulkApproveBatches(_Command):
    operation: Literal["bulk_approve"]
    project_id: uuid.UUID
    actor_id: uuid.UUID
    batches: list[BulkReviewBatchItem]


class BulkRejectBatches(_Command):
    operation: Literal["bulk_reject"]
    project_id: uuid.UUID
    actor_id: uuid.UUID
    reviewer_id: uuid.UUID
    feedback: StrictStr
    reviewed_at: AwareDatetime
    batches: list[BulkReviewBatchItem]
    tracked_task_ids: list[uuid.UUID] = Field(default_factory=list)


class RejectBatch(_Command):
    operation: Literal["reject_batch"]
    batch_id: uuid.UUID
    expected_status: StrictStr
    actor_id: uuid.UUID
    reviewer_id: uuid.UUID
    feedback: StrictStr
    reviewed_at: AwareDatetime
    tracked_task_ids: list[uuid.UUID] = Field(default_factory=list)


class RecalculateBatchCounters(_Command):
    operation: Literal["recalculate_batch_counters"]
    batch_id: uuid.UUID


class MarkPreannotated(_Command):
    operation: Literal["mark_preannotated"]
    batch_id: uuid.UUID
    expected_status: Literal["active"]


class CheckAutoTransition(_Command):
    operation: Literal["check_auto_transition"]
    batch_id: uuid.UUID
    expected_status: StrictStr


class ReactivatePreannotated(_Command):
    operation: Literal["reactivate_preannotated"]
    batch_id: uuid.UUID
    expected_status: StrictStr


class ClearAnnotationContributors(_Command):
    operation: Literal["clear_annotation_contributors"]
    task_ids: list[uuid.UUID]
    tracked_task_ids: list[uuid.UUID] = Field(default_factory=list)


class DeactivatePredictionAnnotations(_Command):
    operation: Literal["deactivate_prediction_annotations"]
    task_ids: list[uuid.UUID]
    tracked_annotation_ids: list[uuid.UUID] = Field(default_factory=list)


class DetachPredictionParents(_Command):
    operation: Literal["detach_prediction_parents"]
    task_ids: list[uuid.UUID] | None = None
    batch_id: uuid.UUID | None = None
    tracked_annotation_ids: list[uuid.UUID] = Field(default_factory=list)

    @model_validator(mode="after")
    def check_scope(self):
        if (self.task_ids is None) == (self.batch_id is None):
            raise ValueError("exactly one prediction-detach scope is required")
        if self.task_ids is not None and len(self.task_ids) != len(set(self.task_ids)):
            raise ValueError("task IDs must be unique")
        return self


class ClearPredictionProjection(_Command):
    operation: Literal["clear_prediction_projection"]
    task_ids: list[uuid.UUID]
    tracked_task_ids: list[uuid.UUID] = Field(default_factory=list)


BatchControlCommand: TypeAlias = Annotated[
    CreateBatch
    | UpdateBatch
    | TransitionBatch
    | SetBatchAdminLock
    | PrepareBatchCleanup
    | ResetBatchToDraft
    | DeleteBatch
    | ReassignBatchTasks
    | AssignTasks
    | SetSequenceOrders
    | ApplyBatchAssignments
    | ApplyTaskAssignments
    | BulkBatchStatus
    | BulkDeleteBatches
    | BulkApproveBatches
    | BulkRejectBatches
    | RejectBatch
    | RecalculateBatchCounters
    | MarkPreannotated
    | CheckAutoTransition
    | ReactivatePreannotated
    | ClearAnnotationContributors
    | DeactivatePredictionAnnotations
    | DetachPredictionParents
    | ClearPredictionProjection,
    Field(discriminator="operation"),
]


class TaskControlState(_ClosedModel):
    id: uuid.UUID
    project_id: uuid.UUID
    batch_id: uuid.UUID | None
    status: StrictStr
    assignee_id: uuid.UUID | None
    assignee_is_override: StrictBool
    assigned_at: AwareDatetime | None
    reviewer_id: uuid.UUID | None
    reviewer_is_override: StrictBool
    reviewer_claimed_at: AwareDatetime | None
    review_contributor_ids: object | None
    review_submitter_id: uuid.UUID | None
    annotation_contributor_ids: object | None
    total_annotations: StrictInt
    total_predictions: StrictInt
    is_labeled: StrictBool
    sequence_order: StrictInt | None
    updated_at: AwareDatetime


class AnnotationControlState(_ClosedModel):
    id: uuid.UUID
    is_active: StrictBool
    parent_prediction_id: uuid.UUID | None
    updated_at: AwareDatetime


class BatchControlState(_ClosedModel):
    id: uuid.UUID
    project_id: uuid.UUID
    dataset_id: uuid.UUID | None
    display_id: StrictStr
    name: StrictStr
    description: StrictStr
    status: StrictStr
    priority: StrictInt
    deadline: date | None
    assigned_user_ids: list[StrictStr]
    total_tasks: StrictInt
    completed_tasks: StrictInt
    review_tasks: StrictInt
    approved_tasks: StrictInt
    rejected_tasks: StrictInt
    created_by: uuid.UUID | None
    created_at: AwareDatetime
    updated_at: AwareDatetime
    review_feedback: StrictStr | None
    reviewed_at: AwareDatetime | None
    reviewed_by: uuid.UUID | None
    annotator_id: uuid.UUID | None
    reviewer_id: uuid.UUID | None
    admin_locked: StrictBool
    admin_lock_reason: StrictStr | None
    admin_locked_at: AwareDatetime | None
    admin_locked_by: uuid.UUID | None


class BatchControlResult(_ClosedModel):
    batch_id: uuid.UUID | None = None
    project_id: uuid.UUID | None = None
    batch_ids: list[uuid.UUID] = Field(default_factory=list)
    deleted_batch_ids: list[uuid.UUID] = Field(default_factory=list)
    cleared_assignee_task_ids: list[uuid.UUID] = Field(default_factory=list)
    cleared_reviewer_task_ids: list[uuid.UUID] = Field(default_factory=list)
    task_ids: list[uuid.UUID] = Field(default_factory=list)
    batches: list[BatchControlState] = Field(default_factory=list)
    tasks: list[TaskControlState] = Field(default_factory=list)
    annotations: list[AnnotationControlState] = Field(default_factory=list)
    changed: StrictBool = False
    from_status: StrictStr | None = None
    status: StrictStr | None = None
    affected: StrictInt = 0
    tasks_reset: StrictInt = 0
    total_tasks: StrictInt = 0
    completed_tasks: StrictInt = 0
    review_tasks: StrictInt = 0
    predictions: StrictInt = 0
    failed_predictions: StrictInt = 0
    ai_annotations_deactivated: StrictInt = 0


class BatchControlFailure(Exception):
    def __init__(self, code: str, details: dict[str, object] | None = None):
        super().__init__(code)
        self.code = code
        self.details = details or {}


def _assigned_user_ids(
    annotator_id: uuid.UUID | None, reviewer_id: uuid.UUID | None
) -> list[str]:
    assigned: list[str] = []
    if annotator_id is not None:
        assigned.append(str(annotator_id))
    if reviewer_id is not None:
        assigned.append(str(reviewer_id))
    return assigned


def _task_control_state(row: Task) -> TaskControlState:
    return TaskControlState(
        id=row.id,
        project_id=row.project_id,
        batch_id=row.batch_id,
        status=row.status,
        assignee_id=row.assignee_id,
        assignee_is_override=bool(row.assignee_is_override),
        assigned_at=row.assigned_at,
        reviewer_id=row.reviewer_id,
        reviewer_is_override=bool(row.reviewer_is_override),
        reviewer_claimed_at=row.reviewer_claimed_at,
        review_contributor_ids=row.review_contributor_ids,
        review_submitter_id=row.review_submitter_id,
        annotation_contributor_ids=row.annotation_contributor_ids,
        total_annotations=int(row.total_annotations or 0),
        total_predictions=int(row.total_predictions or 0),
        is_labeled=bool(row.is_labeled),
        sequence_order=row.sequence_order,
        updated_at=row.updated_at,
    )


def _annotation_control_state(row: Annotation) -> AnnotationControlState:
    return AnnotationControlState(
        id=row.id,
        is_active=bool(row.is_active),
        parent_prediction_id=row.parent_prediction_id,
        updated_at=row.updated_at,
    )


def _batch_control_state(row: TaskBatch) -> BatchControlState:
    return BatchControlState(
        id=row.id,
        project_id=row.project_id,
        dataset_id=row.dataset_id,
        display_id=row.display_id,
        name=row.name,
        description=row.description or "",
        status=row.status,
        priority=int(row.priority),
        deadline=row.deadline,
        assigned_user_ids=list(row.assigned_user_ids or []),
        total_tasks=int(row.total_tasks or 0),
        completed_tasks=int(row.completed_tasks or 0),
        review_tasks=int(row.review_tasks or 0),
        approved_tasks=int(row.approved_tasks or 0),
        rejected_tasks=int(row.rejected_tasks or 0),
        created_by=row.created_by,
        created_at=row.created_at,
        updated_at=row.updated_at,
        review_feedback=row.review_feedback,
        reviewed_at=row.reviewed_at,
        reviewed_by=row.reviewed_by,
        annotator_id=row.annotator_id,
        reviewer_id=row.reviewer_id,
        admin_locked=bool(row.admin_locked),
        admin_lock_reason=row.admin_lock_reason,
        admin_locked_at=row.admin_locked_at,
        admin_locked_by=row.admin_locked_by,
    )


def _task_control_cache_fields(request: BatchControlCommand) -> set[str]:
    fields: set[str] = set()
    if isinstance(request, UpdateBatch):
        if request.annotator_set:
            fields.update(
                ("assignee_id", "assignee_is_override", "assigned_at", "updated_at")
            )
        if request.reviewer_set:
            fields.update(("reviewer_id", "reviewer_is_override", "updated_at"))
    elif isinstance(request, PrepareBatchCleanup):
        pass
    elif isinstance(request, (ReassignBatchTasks, AssignTasks, BulkDeleteBatches)):
        fields.update(("batch_id", "updated_at"))
    elif isinstance(request, SetSequenceOrders):
        fields.update(("sequence_order", "updated_at"))
    elif isinstance(request, ApplyBatchAssignments):
        if any(item.annotator_set for item in request.assignments):
            fields.update(
                ("assignee_id", "assignee_is_override", "assigned_at", "updated_at")
            )
        if any(item.reviewer_set for item in request.assignments):
            fields.update(("reviewer_id", "reviewer_is_override", "updated_at"))
    elif isinstance(request, ApplyTaskAssignments):
        if any(item.annotator_set for item in request.assignments):
            fields.update(
                ("assignee_id", "assignee_is_override", "assigned_at", "updated_at")
            )
        reviewer_items = [item for item in request.assignments if item.reviewer_set]
        if reviewer_items:
            fields.update(("reviewer_id", "reviewer_is_override", "updated_at"))
            if any(
                item.expected_reviewer_id != item.reviewer_id for item in reviewer_items
            ):
                fields.add("reviewer_claimed_at")
    elif isinstance(request, (RejectBatch, BulkRejectBatches)):
        fields.update(
            ("status", "review_contributor_ids", "review_submitter_id", "updated_at")
        )
        if isinstance(request, BulkRejectBatches):
            fields.add("is_labeled")
    elif isinstance(request, ClearAnnotationContributors):
        fields.update(("annotation_contributor_ids", "updated_at"))
    elif isinstance(request, ClearPredictionProjection):
        fields.update(
            ("total_predictions", "total_annotations", "is_labeled", "updated_at")
        )
    return fields


def _task_control_cache_fields_for_row(
    request: BatchControlCommand, task: Task, result: BatchControlResult
) -> set[str]:
    if isinstance(request, UpdateBatch):
        fields: set[str] = set()
        if request.annotator_set and (
            not task.assignee_is_override or task.assignee_id is None
        ):
            fields.update(
                ("assignee_id", "assignee_is_override", "assigned_at", "updated_at")
            )
        if request.reviewer_set and (
            not task.reviewer_is_override or task.reviewer_id is None
        ):
            fields.update(("reviewer_id", "reviewer_is_override", "updated_at"))
        return fields
    if isinstance(request, ApplyBatchAssignments):
        assignment = next(
            (item for item in request.assignments if item.batch_id == task.batch_id),
            None,
        )
        if assignment is None:
            return set()
        fields = set()
        if assignment.annotator_set and (
            not task.assignee_is_override or task.assignee_id is None
        ):
            fields.update(
                ("assignee_id", "assignee_is_override", "assigned_at", "updated_at")
            )
        if assignment.reviewer_set and (
            not task.reviewer_is_override or task.reviewer_id is None
        ):
            fields.update(("reviewer_id", "reviewer_is_override", "updated_at"))
        return fields
    if isinstance(request, ApplyTaskAssignments):
        assignment = next(
            (item for item in request.assignments if item.task_id == task.id),
            None,
        )
        if assignment is None:
            return set()
        fields = set()
        if assignment.annotator_set:
            fields.update(
                ("assignee_id", "assignee_is_override", "assigned_at", "updated_at")
            )
        if assignment.reviewer_set:
            fields.update(("reviewer_id", "reviewer_is_override", "updated_at"))
            if assignment.expected_reviewer_id != assignment.reviewer_id:
                fields.add("reviewer_claimed_at")
        return fields
    if isinstance(request, PrepareBatchCleanup):
        fields = set()
        if task.status != "pending":
            fields.update(
                (
                    "status",
                    "review_contributor_ids",
                    "review_submitter_id",
                    "updated_at",
                )
            )
        if task.id in result.cleared_assignee_task_ids:
            fields.update(("assignee_id", "updated_at"))
        if task.id in result.cleared_reviewer_task_ids:
            fields.update(("reviewer_id", "reviewer_claimed_at", "updated_at"))
        return fields
    if isinstance(request, (RejectBatch, BulkRejectBatches)) and task.status not in {
        "review",
        "completed",
    }:
        return set()
    if isinstance(request, AssignTasks) and (
        task.id not in request.task_ids or task.project_id != result.project_id
    ):
        return set()
    if isinstance(request, ReassignBatchTasks) and task.batch_id != request.batch_id:
        return set()
    if isinstance(request, BulkDeleteBatches) and task.batch_id not in {
        item.batch_id for item in request.batches
    }:
        return set()
    if isinstance(request, SetSequenceOrders) and task.id not in {
        item.task_id for item in request.sequence_orders
    }:
        return set()
    if (
        isinstance(request, ClearAnnotationContributors)
        and task.id not in request.task_ids
    ):
        return set()
    if (
        isinstance(request, ClearPredictionProjection)
        and task.id not in request.task_ids
    ):
        return set()
    return _task_control_cache_fields(request)


def _batch_control_cache_fields(request: BatchControlCommand) -> set[str]:
    if isinstance(request, UpdateBatch):
        fields: set[str] = set()
        for selected, names in (
            (request.name_set, ("name",)),
            (request.description_set, ("description",)),
            (request.priority_set, ("priority",)),
            (request.deadline_set, ("deadline",)),
            (request.annotator_set, ("annotator_id", "assigned_user_ids")),
            (request.reviewer_set, ("reviewer_id", "assigned_user_ids")),
        ):
            if selected:
                fields.update(names)
        if fields:
            fields.add("updated_at")
        return fields
    if isinstance(request, TransitionBatch):
        fields = {"status", "updated_at"}
        if (
            request.expected_status == "approved"
            and request.target_status == "reviewing"
        ):
            fields.update(("review_feedback", "reviewed_at", "reviewed_by"))
        elif request.target_status == "approved":
            fields.add("review_feedback")
        return fields
    if isinstance(request, SetBatchAdminLock):
        return {
            "admin_locked",
            "admin_lock_reason",
            "admin_locked_at",
            "admin_locked_by",
            "updated_at",
        }
    if isinstance(request, ResetBatchToDraft):
        return {"status", "review_feedback", "reviewed_at", "reviewed_by", "updated_at"}
    if isinstance(request, ApplyBatchAssignments):
        fields = {"assigned_user_ids", "updated_at"}
        if any(item.annotator_set for item in request.assignments):
            fields.add("annotator_id")
        if any(item.reviewer_set for item in request.assignments):
            fields.add("reviewer_id")
        return fields
    if isinstance(request, BulkBatchStatus):
        return {"status", "updated_at"}
    if isinstance(request, BulkApproveBatches):
        return {"status", "review_feedback", "updated_at"}
    if isinstance(request, BulkRejectBatches):
        return {
            "status",
            "review_feedback",
            "reviewed_at",
            "reviewed_by",
            "total_tasks",
            "completed_tasks",
            "review_tasks",
            "updated_at",
        }
    if isinstance(request, RejectBatch):
        return {"status", "review_feedback", "reviewed_at", "reviewed_by", "updated_at"}
    if isinstance(request, RecalculateBatchCounters):
        return {"total_tasks", "completed_tasks", "review_tasks", "updated_at"}
    if isinstance(
        request, (MarkPreannotated, CheckAutoTransition, ReactivatePreannotated)
    ):
        return {"status", "updated_at"}
    return set()


async def _load_snapshots(
    db: AsyncSession,
    *,
    tracked_task_ids: list[uuid.UUID],
    changed_annotation_ids: list[uuid.UUID],
    batch_ids: list[uuid.UUID],
) -> tuple[
    list[TaskControlState],
    list[AnnotationControlState],
    list[BatchControlState],
]:
    tasks: list[TaskControlState] = []
    if tracked_task_ids:
        with db.no_autoflush:
            task_table = Task.__table__
            task_rows = (
                await db.execute(
                    select(task_table)
                    .where(task_table.c.id.in_(tracked_task_ids))
                    .order_by(task_table.c.id)
                )
            ).all()
            tasks = [_task_control_state(row) for row in task_rows]

    annotations: list[AnnotationControlState] = []
    if changed_annotation_ids:
        with db.no_autoflush:
            ann_table = Annotation.__table__
            ann_rows = (
                await db.execute(
                    select(ann_table)
                    .where(ann_table.c.id.in_(changed_annotation_ids))
                    .order_by(ann_table.c.id)
                )
            ).all()
            annotations = [_annotation_control_state(row) for row in ann_rows]

    batches: list[BatchControlState] = []
    if batch_ids:
        with db.no_autoflush:
            batch_table = TaskBatch.__table__
            batch_rows = (
                await db.execute(
                    select(batch_table)
                    .where(batch_table.c.id.in_(batch_ids))
                    .order_by(batch_table.c.id)
                )
            ).all()
            batches = [_batch_control_state(row) for row in batch_rows]

    return tasks, annotations, batches


async def _lock_batch_row(
    db: AsyncSession,
    batch_id: uuid.UUID,
    *,
    project_id: uuid.UUID | None = None,
):
    batch_table = TaskBatch.__table__
    stmt = select(batch_table).where(batch_table.c.id == batch_id)
    if project_id is not None:
        stmt = stmt.where(batch_table.c.project_id == project_id)
    return (await db.execute(stmt.with_for_update())).one_or_none()


async def _lock_task_row(
    db: AsyncSession,
    task_id: uuid.UUID,
    *,
    project_id: uuid.UUID,
):
    task_table = Task.__table__
    stmt = (
        select(task_table)
        .where(task_table.c.id == task_id, task_table.c.project_id == project_id)
        .with_for_update()
    )
    return (await db.execute(stmt)).one_or_none()


async def _run_batch_control(
    db: AsyncSession, request: BatchControlCommand
) -> BatchControlResult:
    now_ts: datetime = await db.scalar(select(func.now()))  # type: ignore[assignment]
    tracked_task_ids: list[uuid.UUID] = []
    changed_annotation_ids: list[uuid.UUID] = []
    deleted_batch_ids: list[uuid.UUID] = []
    cleared_assignee_task_ids: list[uuid.UUID] = []
    cleared_reviewer_task_ids: list[uuid.UUID] = []
    result_kwargs: dict[str, object] = {}

    if isinstance(request, CreateBatch):
        assigned = _assigned_user_ids(request.annotator_id, request.reviewer_id)
        batch = TaskBatch(
            id=request.batch_id,
            project_id=request.project_id,
            dataset_id=request.dataset_id,
            display_id=request.display_id,
            name=request.name,
            description=request.description,
            status="draft",
            priority=request.priority,
            deadline=request.deadline,
            assigned_user_ids=assigned,
            created_by=request.created_by,
            annotator_id=request.annotator_id,
            reviewer_id=request.reviewer_id,
        )
        db.add(batch)
        await db.flush()
        result_kwargs = {
            "batch_id": request.batch_id,
            "project_id": request.project_id,
            "batch_ids": [request.batch_id],
            "changed": True,
        }

    elif isinstance(request, UpdateBatch):
        batch = await _lock_batch_row(
            db, request.batch_id, project_id=request.project_id
        )
        if batch is None:
            raise BatchControlFailure("batch_not_found")
        if not (
            request.name_set
            or request.description_set
            or request.priority_set
            or request.deadline_set
            or request.annotator_set
            or request.reviewer_set
        ):
            result_kwargs = {
                "batch_id": request.batch_id,
                "project_id": batch.project_id,
                "batch_ids": [request.batch_id],
                "changed": False,
            }
        else:
            new_annotator = (
                request.annotator_id if request.annotator_set else batch.annotator_id
            )
            new_reviewer = (
                request.reviewer_id if request.reviewer_set else batch.reviewer_id
            )
            new_assigned = (
                _assigned_user_ids(new_annotator, new_reviewer)
                if (request.annotator_set or request.reviewer_set)
                else batch.assigned_user_ids
            )
            batch_changed = (
                (request.name_set and batch.name != request.name)
                or (
                    request.description_set and batch.description != request.description
                )
                or (request.priority_set and batch.priority != request.priority)
                or (request.deadline_set and batch.deadline != request.deadline)
                or (
                    request.annotator_set and batch.annotator_id != request.annotator_id
                )
                or (request.reviewer_set and batch.reviewer_id != request.reviewer_id)
                or (
                    (request.annotator_set or request.reviewer_set)
                    and batch.assigned_user_ids != new_assigned
                )
            )
            operation_changed = False
            if batch_changed:
                values: dict[str, object] = {"updated_at": now_ts}
                if request.name_set:
                    values["name"] = request.name
                if request.description_set:
                    values["description"] = request.description
                if request.priority_set:
                    values["priority"] = request.priority
                if request.deadline_set:
                    values["deadline"] = request.deadline
                if request.annotator_set:
                    values["annotator_id"] = request.annotator_id
                if request.reviewer_set:
                    values["reviewer_id"] = request.reviewer_id
                if request.annotator_set or request.reviewer_set:
                    values["assigned_user_ids"] = new_assigned
                res = await db.execute(
                    update(TaskBatch)
                    .where(TaskBatch.id == request.batch_id)
                    .values(**values)
                    .execution_options(synchronize_session=False)
                )
                operation_changed = (res.rowcount or 0) > 0
            if request.annotator_set:
                res = await db.execute(
                    update(Task)
                    .where(
                        Task.batch_id == request.batch_id,
                        or_(
                            Task.assignee_is_override.is_(False),
                            Task.assignee_id.is_(None),
                        ),
                    )
                    .values(
                        assignee_id=request.annotator_id,
                        assignee_is_override=False,
                        assigned_at=None if request.annotator_id is None else now_ts,
                        updated_at=now_ts,
                    )
                    .execution_options(synchronize_session=False)
                )
                operation_changed = operation_changed or (res.rowcount or 0) > 0
            if request.reviewer_set:
                res = await db.execute(
                    update(Task)
                    .where(
                        Task.batch_id == request.batch_id,
                        or_(
                            Task.reviewer_is_override.is_(False),
                            Task.reviewer_id.is_(None),
                        ),
                    )
                    .values(
                        reviewer_id=request.reviewer_id,
                        reviewer_is_override=False,
                        updated_at=now_ts,
                    )
                    .execution_options(synchronize_session=False)
                )
                operation_changed = operation_changed or (res.rowcount or 0) > 0
            tracked_task_ids = list(request.tracked_task_ids)
            result_kwargs = {
                "batch_id": request.batch_id,
                "project_id": batch.project_id,
                "batch_ids": [request.batch_id],
                "changed": operation_changed,
            }

    elif isinstance(request, TransitionBatch):
        batch = await _lock_batch_row(db, request.batch_id)
        if batch is None:
            raise BatchControlFailure("batch_not_found")
        if batch.admin_locked:
            raise BatchControlFailure("batch_admin_locked")
        if batch.status != request.expected_status:
            raise BatchControlFailure("batch_state_changed", {"status": batch.status})
        allowed = BATCH_TRANSITIONS.get(request.expected_status, frozenset())
        if request.target_status not in allowed:
            raise BatchControlFailure(
                "batch_transition_invalid",
                {
                    "from_status": request.expected_status,
                    "target_status": request.target_status,
                },
            )
        if request.expected_status == "draft" and request.target_status == "active":
            has_task = await db.scalar(
                select(Task.id).where(Task.batch_id == request.batch_id).limit(1)
            )
            if has_task is None:
                raise BatchControlFailure("batch_empty")
        values = {"status": request.target_status, "updated_at": now_ts}
        if (
            request.expected_status == "approved"
            and request.target_status == "reviewing"
        ):
            values["review_feedback"] = None
            values["reviewed_at"] = None
            values["reviewed_by"] = None
        elif request.target_status == "approved":
            values["review_feedback"] = None
        await db.execute(
            update(TaskBatch)
            .where(TaskBatch.id == request.batch_id)
            .values(**values)
            .execution_options(synchronize_session=False)
        )
        result_kwargs = {
            "batch_id": request.batch_id,
            "project_id": batch.project_id,
            "batch_ids": [request.batch_id],
            "changed": request.expected_status != request.target_status,
            "from_status": request.expected_status,
            "status": request.target_status,
        }

    elif isinstance(request, SetBatchAdminLock):
        batch = await _lock_batch_row(db, request.batch_id)
        if batch is None:
            raise BatchControlFailure("batch_not_found")
        if batch.admin_locked and request.locked:
            raise BatchControlFailure("batch_already_locked")
        if not batch.admin_locked and not request.locked:
            raise BatchControlFailure("batch_not_locked")
        await db.execute(
            update(TaskBatch)
            .where(TaskBatch.id == request.batch_id)
            .values(
                admin_locked=request.locked,
                admin_lock_reason=request.reason if request.locked else None,
                admin_locked_at=request.locked_at if request.locked else None,
                admin_locked_by=request.actor_id if request.locked else None,
                updated_at=now_ts,
            )
            .execution_options(synchronize_session=False)
        )
        result_kwargs = {
            "batch_id": request.batch_id,
            "project_id": batch.project_id,
            "batch_ids": [request.batch_id],
            "changed": True,
            "status": batch.status,
        }

    elif isinstance(request, PrepareBatchCleanup):
        if (
            request.protect_task_work
            and (
                request.expected_non_pending is None
                or request.expected_predicted is None
            )
        ) or (
            not request.protect_task_work
            and (
                request.expected_non_pending is not None
                or request.expected_predicted is not None
            )
        ):
            raise ValueError("Invalid Labeling batch-cleanup protection scope")
        if (request.expected_non_pending or 0) < 0 or (
            request.expected_predicted or 0
        ) < 0:
            raise ValueError("Invalid Labeling batch-cleanup protection scope")
        tracked_task_ids = list(request.tracked_task_ids)
        tracked_set = set(tracked_task_ids)
        batch = await _lock_batch_row(db, request.batch_id)
        if batch is None:
            raise BatchControlFailure("batch_not_found")
        await db.execute(
            select(Task.id)
            .where(Task.batch_id == request.batch_id)
            .order_by(Task.id)
            .with_for_update()
        )
        counts_row = (
            await db.execute(
                select(
                    func.count().filter(Task.status != "pending"),
                    func.count().filter(Task.total_predictions > 0),
                    func.count().filter(
                        or_(Task.status != "pending", Task.total_predictions > 0)
                    ),
                ).where(Task.batch_id == request.batch_id)
            )
        ).one()
        non_pending, predicted, affected_tasks = (
            int(counts_row[0]),
            int(counts_row[1]),
            int(counts_row[2]),
        )
        if request.protect_task_work and (
            non_pending != request.expected_non_pending
            or predicted != request.expected_predicted
        ):
            raise BatchControlFailure(
                "batch_delete_protection_changed",
                {
                    "non_pending": non_pending,
                    "predicted": predicted,
                    "affected_tasks": affected_tasks,
                },
            )
        reset_res = await db.execute(
            update(Task)
            .where(Task.batch_id == request.batch_id, Task.status != "pending")
            .values(
                status="pending",
                submitted_at=None,
                submission_kind=None,
                reviewed_at=None,
                review_outcome=None,
                reviewer_claimed_at=None,
                review_round_id=None,
                reject_reason=None,
                reject_reason_type=None,
                skip_reason=None,
                skipped_at=None,
                review_contributor_ids=None,
                review_submitter_id=None,
                updated_at=now_ts,
            )
            .execution_options(synchronize_session=False)
        )
        tasks_reset = int(reset_res.rowcount or 0)
        annotator_exists = exists(
            select(1).where(
                ProjectMember.project_id == Task.project_id,
                ProjectMember.user_id == Task.assignee_id,
                ProjectMember.role == "annotator",
            )
        )
        cleared_assignees = list(
            (
                await db.scalars(
                    update(Task)
                    .where(
                        Task.batch_id == request.batch_id,
                        Task.status == "pending",
                        Task.assignee_id.is_not(None),
                        Task.assignee_is_override.is_(False),
                        ~annotator_exists,
                    )
                    .values(assignee_id=None, updated_at=now_ts)
                    .returning(Task.id)
                    .execution_options(synchronize_session=False)
                )
            ).all()
        )
        cleared_assignee_task_ids = sorted(
            [tid for tid in cleared_assignees if tid in tracked_set]
        )
        reviewer_exists = exists(
            select(1).where(
                ProjectMember.project_id == Task.project_id,
                ProjectMember.user_id == Task.reviewer_id,
                ProjectMember.role == "reviewer",
            )
        )
        cleared_reviewers = list(
            (
                await db.scalars(
                    update(Task)
                    .where(
                        Task.batch_id == request.batch_id,
                        Task.status == "pending",
                        Task.reviewer_id.is_not(None),
                        Task.reviewer_is_override.is_(False),
                        ~reviewer_exists,
                    )
                    .values(
                        reviewer_id=None, reviewer_claimed_at=None, updated_at=now_ts
                    )
                    .returning(Task.id)
                    .execution_options(synchronize_session=False)
                )
            ).all()
        )
        cleared_reviewer_task_ids = sorted(
            [tid for tid in cleared_reviewers if tid in tracked_set]
        )
        await db.execute(
            delete(TaskLock)
            .where(
                TaskLock.task_id.in_(
                    select(Task.id).where(Task.batch_id == request.batch_id)
                )
            )
            .execution_options(synchronize_session=False)
        )
        batch_task_ids = list(
            (
                await db.scalars(
                    select(Task.id)
                    .where(Task.batch_id == request.batch_id)
                    .order_by(Task.id)
                )
            ).all()
        )
        result_kwargs = {
            "batch_id": request.batch_id,
            "project_id": batch.project_id,
            "batch_ids": [request.batch_id],
            "task_ids": batch_task_ids,
            "tasks_reset": tasks_reset,
            "changed": True,
        }

    elif isinstance(request, ResetBatchToDraft):
        batch = await _lock_batch_row(db, request.batch_id)
        if batch is None:
            raise BatchControlFailure("batch_not_found")
        if batch.status != request.expected_status:
            raise BatchControlFailure("batch_state_changed", {"status": batch.status})
        needs_change = (
            batch.status != "draft"
            or batch.review_feedback is not None
            or batch.reviewed_at is not None
            or batch.reviewed_by is not None
        )
        if needs_change:
            await db.execute(
                update(TaskBatch)
                .where(TaskBatch.id == request.batch_id)
                .values(
                    status="draft",
                    review_feedback=None,
                    reviewed_at=None,
                    reviewed_by=None,
                    updated_at=now_ts,
                )
                .execution_options(synchronize_session=False)
            )
        result_kwargs = {
            "batch_id": request.batch_id,
            "project_id": batch.project_id,
            "batch_ids": [request.batch_id],
            "changed": needs_change,
            "from_status": request.expected_status,
            "status": "draft",
        }

    elif isinstance(request, ReassignBatchTasks):
        batch = await _lock_batch_row(
            db, request.batch_id, project_id=request.project_id
        )
        if batch is None:
            raise BatchControlFailure("batch_not_found")
        if batch.display_id == "B-DEFAULT":
            raise BatchControlFailure("default_batch_protected")
        if request.default_batch_id is not None:
            default_exists = await db.scalar(
                select(TaskBatch.id).where(
                    TaskBatch.id == request.default_batch_id,
                    TaskBatch.project_id == request.project_id,
                )
            )
            if default_exists is None:
                raise BatchControlFailure("default_batch_not_found")
        res = await db.execute(
            update(Task)
            .where(Task.batch_id == request.batch_id)
            .values(batch_id=request.default_batch_id, updated_at=now_ts)
            .execution_options(synchronize_session=False)
        )
        count = int(res.rowcount or 0)
        tracked_task_ids = list(request.tracked_task_ids)
        result_kwargs = {
            "batch_id": request.batch_id,
            "project_id": request.project_id,
            "affected": count,
            "changed": count > 0,
        }

    elif isinstance(request, DeleteBatch):
        batch = await _lock_batch_row(
            db, request.batch_id, project_id=request.project_id
        )
        if batch is None:
            raise BatchControlFailure("batch_not_found")
        if batch.display_id == "B-DEFAULT":
            raise BatchControlFailure("default_batch_protected")
        has_task = await db.scalar(
            select(Task.id).where(Task.batch_id == request.batch_id).limit(1)
        )
        if has_task is not None:
            raise BatchControlFailure("batch_tasks_not_reassigned")
        await db.execute(
            delete(TaskBatch)
            .where(TaskBatch.id == request.batch_id)
            .execution_options(synchronize_session=False)
        )
        deleted_batch_ids = [request.batch_id]
        result_kwargs = {
            "batch_id": request.batch_id,
            "project_id": request.project_id,
            "batch_ids": [request.batch_id],
            "changed": True,
        }

    elif isinstance(request, AssignTasks):
        batch = await db.scalar(
            select(TaskBatch).where(TaskBatch.id == request.batch_id)
        )
        if batch is None:
            raise BatchControlFailure("batch_not_found")
        count = 0
        if request.task_ids:
            res = await db.execute(
                update(Task)
                .where(
                    Task.id.in_(request.task_ids),
                    Task.project_id == batch.project_id,
                )
                .values(batch_id=request.batch_id, updated_at=now_ts)
                .execution_options(synchronize_session=False)
            )
            count = int(res.rowcount or 0)
        tracked_task_ids = list(request.tracked_task_ids)
        result_kwargs = {
            "batch_id": request.batch_id,
            "project_id": batch.project_id,
            "task_ids": list(request.task_ids),
            "affected": count,
            "changed": count > 0,
        }

    elif isinstance(request, SetSequenceOrders):
        tracked_task_ids = list(request.tracked_task_ids)
        total = 0
        for item in request.sequence_orders:
            res = await db.execute(
                update(Task)
                .where(Task.id == item.task_id)
                .values(sequence_order=item.sequence_order, updated_at=now_ts)
                .execution_options(synchronize_session=False)
            )
            total += int(res.rowcount or 0)
        result_kwargs = {
            "affected": total,
            "changed": total > 0,
        }

    elif isinstance(request, ApplyBatchAssignments):
        locked_batches = {}
        for item in request.assignments:
            batch = await _lock_batch_row(
                db, item.batch_id, project_id=request.project_id
            )
            if (
                batch is None
                or batch.annotator_id != item.expected_annotator_id
                or batch.reviewer_id != item.expected_reviewer_id
            ):
                raise BatchControlFailure(
                    "batch_assignment_state_changed",
                    {"batch_id": str(item.batch_id)},
                )
            locked_batches[item.batch_id] = batch
        operation_changed = False
        updated_batch_ids: list[uuid.UUID] = []
        for item in request.assignments:
            batch = locked_batches[item.batch_id]
            new_annotator = (
                item.annotator_id if item.annotator_set else batch.annotator_id
            )
            new_reviewer = item.reviewer_id if item.reviewer_set else batch.reviewer_id
            res = await db.execute(
                update(TaskBatch)
                .where(
                    TaskBatch.id == item.batch_id,
                    TaskBatch.project_id == request.project_id,
                )
                .values(
                    annotator_id=new_annotator,
                    reviewer_id=new_reviewer,
                    assigned_user_ids=_assigned_user_ids(new_annotator, new_reviewer),
                    updated_at=now_ts,
                )
                .execution_options(synchronize_session=False)
            )
            operation_changed = operation_changed or (res.rowcount or 0) > 0
            if item.annotator_set:
                res = await db.execute(
                    update(Task)
                    .where(
                        Task.batch_id == item.batch_id,
                        or_(
                            Task.assignee_is_override.is_(False),
                            Task.assignee_id.is_(None),
                        ),
                    )
                    .values(
                        assignee_id=item.annotator_id,
                        assignee_is_override=False,
                        assigned_at=None if item.annotator_id is None else now_ts,
                        updated_at=now_ts,
                    )
                    .execution_options(synchronize_session=False)
                )
                operation_changed = operation_changed or (res.rowcount or 0) > 0
            if item.reviewer_set:
                res = await db.execute(
                    update(Task)
                    .where(
                        Task.batch_id == item.batch_id,
                        or_(
                            Task.reviewer_is_override.is_(False),
                            Task.reviewer_id.is_(None),
                        ),
                    )
                    .values(
                        reviewer_id=item.reviewer_id,
                        reviewer_is_override=False,
                        updated_at=now_ts,
                    )
                    .execution_options(synchronize_session=False)
                )
                operation_changed = operation_changed or (res.rowcount or 0) > 0
            updated_batch_ids.append(item.batch_id)
        tracked_task_ids = list(request.tracked_task_ids)
        result_kwargs = {
            "project_id": request.project_id,
            "batch_ids": updated_batch_ids,
            "changed": operation_changed,
        }

    elif isinstance(request, ApplyTaskAssignments):
        locked_tasks = {}
        for item in request.assignments:
            task = await _lock_task_row(db, item.task_id, project_id=item.project_id)
            if (
                task is None
                or task.batch_id != item.batch_id
                or task.status != item.expected_status
                or task.assignee_id != item.expected_assignee_id
                or bool(task.assignee_is_override) != item.expected_assignee_is_override
                or task.reviewer_id != item.expected_reviewer_id
                or bool(task.reviewer_is_override) != item.expected_reviewer_is_override
                or task.reviewer_claimed_at != item.expected_reviewer_claimed_at
            ):
                raise BatchControlFailure(
                    "task_assignment_state_changed",
                    {"task_id": str(item.task_id)},
                )
            locked_tasks[item.task_id] = task
        updated_task_ids: list[uuid.UUID] = []
        for item in request.assignments:
            task = locked_tasks[item.task_id]
            values: dict[str, object] = {"updated_at": now_ts}
            if item.annotator_set:
                values["assignee_id"] = item.annotator_id
                values["assignee_is_override"] = item.annotator_id is not None
                values["assigned_at"] = item.assigned_at
            if item.reviewer_set:
                values["reviewer_id"] = item.reviewer_id
                values["reviewer_is_override"] = item.reviewer_id is not None
                if task.reviewer_id != item.reviewer_id:
                    values["reviewer_claimed_at"] = None
            await db.execute(
                update(Task)
                .where(Task.id == item.task_id)
                .values(**values)
                .execution_options(synchronize_session=False)
            )
            updated_task_ids.append(item.task_id)
        tracked_task_ids = list(updated_task_ids)
        result_kwargs = {
            "task_ids": updated_task_ids,
            "affected": len(updated_task_ids),
            "changed": len(updated_task_ids) > 0,
        }

    elif isinstance(request, BulkBatchStatus):
        for item in request.batches:
            batch = await _lock_batch_row(
                db, item.batch_id, project_id=request.project_id
            )
            if (
                batch is None
                or batch.status != item.expected_status
                or batch.admin_locked
            ):
                raise BatchControlFailure(
                    "batch_state_changed", {"batch_id": str(item.batch_id)}
                )
            if request.operation == "bulk_activate":
                has_task = await db.scalar(
                    select(Task.id).where(Task.batch_id == item.batch_id).limit(1)
                )
                if (
                    item.expected_status != "draft"
                    or batch.annotator_id is None
                    or has_task is None
                ):
                    raise BatchControlFailure(
                        "batch_activation_state_changed",
                        {"batch_id": str(item.batch_id)},
                    )
        target_status = "archived" if request.operation == "bulk_archive" else "active"
        updated_batch_ids = []
        for item in request.batches:
            await db.execute(
                update(TaskBatch)
                .where(
                    TaskBatch.id == item.batch_id,
                    TaskBatch.project_id == request.project_id,
                )
                .values(status=target_status, updated_at=now_ts)
                .execution_options(synchronize_session=False)
            )
            updated_batch_ids.append(item.batch_id)
        result_kwargs = {
            "project_id": request.project_id,
            "batch_ids": updated_batch_ids,
            "changed": len(updated_batch_ids) > 0,
        }

    elif isinstance(request, BulkDeleteBatches):
        if request.default_batch_id is not None:
            default_exists = await db.scalar(
                select(TaskBatch.id).where(
                    TaskBatch.id == request.default_batch_id,
                    TaskBatch.project_id == request.project_id,
                )
            )
            if default_exists is None:
                raise BatchControlFailure("default_batch_not_found")
        for item in request.batches:
            batch = await _lock_batch_row(
                db, item.batch_id, project_id=request.project_id
            )
            if batch is None or batch.display_id == "B-DEFAULT":
                raise BatchControlFailure(
                    "batch_state_changed", {"batch_id": str(item.batch_id)}
                )
        updated_batch_ids = []
        for item in request.batches:
            await db.execute(
                update(Task)
                .where(Task.batch_id == item.batch_id)
                .values(batch_id=request.default_batch_id, updated_at=now_ts)
                .execution_options(synchronize_session=False)
            )
            await db.execute(
                delete(TaskBatch)
                .where(TaskBatch.id == item.batch_id)
                .execution_options(synchronize_session=False)
            )
            deleted_batch_ids.append(item.batch_id)
            updated_batch_ids.append(item.batch_id)
        tracked_task_ids = list(request.tracked_task_ids)
        result_kwargs = {
            "project_id": request.project_id,
            "batch_ids": updated_batch_ids,
            "changed": len(updated_batch_ids) > 0,
        }

    elif isinstance(request, (BulkApproveBatches, BulkRejectBatches)):
        for item in request.batches:
            if item.expected_status != "reviewing":
                raise BatchControlFailure(
                    "batch_state_changed", {"batch_id": str(item.batch_id)}
                )
            batch = await _lock_batch_row(
                db, item.batch_id, project_id=request.project_id
            )
            if (
                batch is None
                or batch.status != item.expected_status
                or batch.admin_locked
            ):
                raise BatchControlFailure(
                    "batch_state_changed", {"batch_id": str(item.batch_id)}
                )
        updated_batch_ids = []
        for item in request.batches:
            if isinstance(request, BulkApproveBatches):
                await db.execute(
                    update(TaskBatch)
                    .where(
                        TaskBatch.id == item.batch_id,
                        TaskBatch.project_id == request.project_id,
                    )
                    .values(status="approved", review_feedback=None, updated_at=now_ts)
                    .execution_options(synchronize_session=False)
                )
            else:
                await db.execute(
                    update(Task)
                    .where(
                        Task.batch_id == item.batch_id,
                        Task.status.in_(("review", "completed")),
                    )
                    .values(
                        status="pending",
                        is_labeled=False,
                        submitted_at=None,
                        submission_kind=None,
                        reviewed_at=None,
                        review_outcome=None,
                        reviewer_id=None,
                        reviewer_is_override=False,
                        reviewer_claimed_at=None,
                        review_round_id=None,
                        reject_reason=None,
                        reject_reason_type=None,
                        skip_reason=None,
                        skipped_at=None,
                        review_contributor_ids=None,
                        review_submitter_id=None,
                        updated_at=now_ts,
                    )
                    .execution_options(synchronize_session=False)
                )
                await db.execute(
                    update(TaskBatch)
                    .where(
                        TaskBatch.id == item.batch_id,
                        TaskBatch.project_id == request.project_id,
                    )
                    .values(
                        status="rejected",
                        review_feedback=request.feedback,
                        reviewed_at=request.reviewed_at,
                        reviewed_by=request.reviewer_id,
                        updated_at=now_ts,
                    )
                    .execution_options(synchronize_session=False)
                )
            updated_batch_ids.append(item.batch_id)
        if isinstance(request, BulkRejectBatches):
            for item in request.batches:
                counts = (
                    await db.execute(
                        select(
                            func.count(),
                            func.count().filter(Task.is_labeled.is_(True)),
                            func.count().filter(Task.status == "review"),
                        ).where(Task.batch_id == item.batch_id)
                    )
                ).one()
                total_t, completed_t, review_t = (
                    int(counts[0]),
                    int(counts[1]),
                    int(counts[2]),
                )
                await db.execute(
                    update(TaskBatch)
                    .where(
                        TaskBatch.id == item.batch_id,
                        TaskBatch.project_id == request.project_id,
                        or_(
                            TaskBatch.total_tasks != total_t,
                            TaskBatch.completed_tasks != completed_t,
                            TaskBatch.review_tasks != review_t,
                        ),
                    )
                    .values(
                        total_tasks=total_t,
                        completed_tasks=completed_t,
                        review_tasks=review_t,
                        updated_at=now_ts,
                    )
                    .execution_options(synchronize_session=False)
                )
            tracked_task_ids = list(request.tracked_task_ids)
        result_kwargs = {
            "project_id": request.project_id,
            "batch_ids": updated_batch_ids,
            "changed": len(updated_batch_ids) > 0,
            "status": (
                "approved" if isinstance(request, BulkApproveBatches) else "rejected"
            ),
        }

    elif isinstance(request, RejectBatch):
        batch = await _lock_batch_row(db, request.batch_id)
        if batch is None:
            raise BatchControlFailure("batch_not_found")
        if batch.admin_locked:
            raise BatchControlFailure("batch_admin_locked")
        if batch.status != request.expected_status or request.expected_status not in {
            "active",
            "annotating",
            "reviewing",
        }:
            raise BatchControlFailure("batch_state_changed", {"status": batch.status})
        res = await db.execute(
            update(Task)
            .where(
                Task.batch_id == request.batch_id,
                Task.status.in_(("review", "completed")),
            )
            .values(
                status="pending",
                submitted_at=None,
                submission_kind=None,
                reviewed_at=None,
                review_outcome=None,
                reviewer_id=None,
                reviewer_is_override=False,
                reviewer_claimed_at=None,
                review_round_id=None,
                reject_reason=None,
                reject_reason_type=None,
                skip_reason=None,
                skipped_at=None,
                review_contributor_ids=None,
                review_submitter_id=None,
                updated_at=now_ts,
            )
            .execution_options(synchronize_session=False)
        )
        count = int(res.rowcount or 0)
        await db.execute(
            update(TaskBatch)
            .where(TaskBatch.id == request.batch_id)
            .values(
                status="rejected",
                review_feedback=request.feedback,
                reviewed_at=request.reviewed_at,
                reviewed_by=request.reviewer_id,
                updated_at=now_ts,
            )
            .execution_options(synchronize_session=False)
        )
        tracked_task_ids = list(request.tracked_task_ids)
        result_kwargs = {
            "batch_id": request.batch_id,
            "project_id": batch.project_id,
            "batch_ids": [request.batch_id],
            "affected": count,
            "changed": True,
            "from_status": request.expected_status,
            "status": "rejected",
        }

    elif isinstance(request, RecalculateBatchCounters):
        batch = await _lock_batch_row(db, request.batch_id)
        if batch is None:
            result_kwargs = {
                "batch_id": request.batch_id,
                "batch_ids": [request.batch_id],
                "changed": False,
            }
        else:
            counts = (
                await db.execute(
                    select(
                        func.count(),
                        func.count().filter(Task.status == "completed"),
                        func.count().filter(Task.status == "review"),
                    ).where(Task.batch_id == request.batch_id)
                )
            ).one()
            total_t, completed_t, review_t = (
                int(counts[0]),
                int(counts[1]),
                int(counts[2]),
            )
            operation_changed = (
                batch.total_tasks != total_t
                or batch.completed_tasks != completed_t
                or batch.review_tasks != review_t
            )
            if operation_changed:
                await db.execute(
                    update(TaskBatch)
                    .where(TaskBatch.id == request.batch_id)
                    .values(
                        total_tasks=total_t,
                        completed_tasks=completed_t,
                        review_tasks=review_t,
                        updated_at=now_ts,
                    )
                    .execution_options(synchronize_session=False)
                )
            result_kwargs = {
                "batch_id": request.batch_id,
                "project_id": batch.project_id,
                "batch_ids": [request.batch_id],
                "changed": operation_changed,
                "total_tasks": total_t,
                "completed_tasks": completed_t,
                "review_tasks": review_t,
            }

    elif isinstance(
        request, (MarkPreannotated, CheckAutoTransition, ReactivatePreannotated)
    ):
        batch = await _lock_batch_row(db, request.batch_id)
        if batch is None:
            result_kwargs = {
                "batch_id": request.batch_id,
                "batch_ids": [request.batch_id],
                "changed": False,
            }
        elif batch.status != request.expected_status:
            result_kwargs = {
                "batch_id": request.batch_id,
                "project_id": batch.project_id,
                "batch_ids": [request.batch_id],
                "changed": False,
                "from_status": request.expected_status,
                "status": batch.status,
            }
        else:
            from_status = batch.status
            target_status: str | None = None
            if isinstance(request, MarkPreannotated):
                if batch.status == "active" and not batch.admin_locked:
                    target_status = "pre_annotated"
            elif isinstance(request, ReactivatePreannotated):
                if batch.status == "pre_annotated":
                    target_status = "active"
            elif not batch.admin_locked and batch.status in {"active", "pre_annotated"}:
                has_any = (
                    await db.scalar(
                        select(Task.id)
                        .where(Task.batch_id == request.batch_id)
                        .limit(1)
                    )
                    is not None
                )
                has_unfinished = (
                    await db.scalar(
                        select(Task.id)
                        .where(
                            Task.batch_id == request.batch_id,
                            Task.status.in_(
                                ("uploading", "pending", "in_progress", "rejected")
                            ),
                        )
                        .limit(1)
                    )
                    is not None
                )
                if has_any and not has_unfinished:
                    target_status = "reviewing"
                else:
                    has_active = (
                        await db.scalar(
                            select(Task.id)
                            .where(
                                Task.batch_id == request.batch_id,
                                Task.status.in_(
                                    ("in_progress", "rejected", "review", "completed")
                                ),
                            )
                            .limit(1)
                        )
                        is not None
                    )
                    if has_active:
                        target_status = "annotating"
            elif not batch.admin_locked and batch.status == "annotating":
                has_any = (
                    await db.scalar(
                        select(Task.id)
                        .where(Task.batch_id == request.batch_id)
                        .limit(1)
                    )
                    is not None
                )
                has_unfinished = (
                    await db.scalar(
                        select(Task.id)
                        .where(
                            Task.batch_id == request.batch_id,
                            Task.status.in_(
                                ("uploading", "pending", "in_progress", "rejected")
                            ),
                        )
                        .limit(1)
                    )
                    is not None
                )
                if has_any and not has_unfinished:
                    target_status = "reviewing"
            status_changed = False
            if target_status is not None:
                await db.execute(
                    update(TaskBatch)
                    .where(TaskBatch.id == request.batch_id)
                    .values(status=target_status, updated_at=now_ts)
                    .execution_options(synchronize_session=False)
                )
                status_changed = True
            result_kwargs = {
                "batch_id": request.batch_id,
                "project_id": batch.project_id,
                "batch_ids": [request.batch_id],
                "changed": status_changed,
                "from_status": from_status,
                "status": target_status or from_status,
            }

    elif isinstance(request, ClearAnnotationContributors):
        count = 0
        if request.task_ids:
            res = await db.execute(
                update(Task)
                .where(Task.id.in_(request.task_ids))
                .values(annotation_contributor_ids=None, updated_at=now_ts)
                .execution_options(synchronize_session=False)
            )
            count = int(res.rowcount or 0)
        tracked_task_ids = list(request.tracked_task_ids)
        result_kwargs = {
            "task_ids": list(request.task_ids),
            "affected": count,
            "changed": count > 0,
        }

    elif isinstance(request, DeactivatePredictionAnnotations):
        ai_count = 0
        tracked_ann_set = set(request.tracked_annotation_ids)
        if request.task_ids:
            updated_ids = list(
                (
                    await db.scalars(
                        update(Annotation)
                        .where(
                            Annotation.task_id.in_(request.task_ids),
                            Annotation.source == "prediction_based",
                            Annotation.is_active.is_(True),
                        )
                        .values(is_active=False, updated_at=now_ts)
                        .returning(Annotation.id)
                        .execution_options(synchronize_session=False)
                    )
                ).all()
            )
            ai_count = len(updated_ids)
            changed_annotation_ids = sorted(
                [aid for aid in updated_ids if aid in tracked_ann_set]
            )
        result_kwargs = {
            "task_ids": list(request.task_ids),
            "ai_annotations_deactivated": ai_count,
            "affected": ai_count,
            "changed": ai_count > 0,
        }

    elif isinstance(request, DetachPredictionParents):
        if request.batch_id is not None:
            task_ids = list(
                (
                    await db.scalars(
                        select(Task.id)
                        .where(Task.batch_id == request.batch_id)
                        .order_by(Task.id)
                    )
                ).all()
            )
        else:
            task_ids = list(request.task_ids or [])
        count = 0
        tracked_ann_set = set(request.tracked_annotation_ids)
        if task_ids:
            updated_ids = list(
                (
                    await db.scalars(
                        update(Annotation)
                        .where(Annotation.task_id.in_(task_ids))
                        .values(parent_prediction_id=None, updated_at=now_ts)
                        .returning(Annotation.id)
                        .execution_options(synchronize_session=False)
                    )
                ).all()
            )
            count = len(updated_ids)
            changed_annotation_ids = sorted(
                [aid for aid in updated_ids if aid in tracked_ann_set]
            )
        result_kwargs = {
            "task_ids": task_ids,
            "affected": count,
            "changed": count > 0,
        }

    elif isinstance(request, ClearPredictionProjection):
        count = 0
        if request.task_ids:
            active_count = (
                select(func.count())
                .select_from(Annotation)
                .where(
                    Annotation.task_id == Task.id,
                    Annotation.is_active.is_(True),
                    Annotation.was_cancelled.is_(False),
                )
                .correlate(Task)
                .scalar_subquery()
            )
            coalesced_count = func.coalesce(active_count, 0)
            res = await db.execute(
                update(Task)
                .where(Task.id.in_(request.task_ids))
                .values(
                    total_predictions=0,
                    total_annotations=coalesced_count,
                    is_labeled=coalesced_count > 0,
                    updated_at=now_ts,
                )
                .execution_options(synchronize_session=False)
            )
            count = int(res.rowcount or 0)
        tracked_task_ids = list(request.tracked_task_ids)
        result_kwargs = {
            "task_ids": list(request.task_ids),
            "affected": count,
            "changed": count > 0,
        }

    else:
        raise ValueError(f"Unsupported batch-control command: {request}")

    batch_ids_for_snapshot = list(result_kwargs.get("batch_ids", []))  # type: ignore[arg-type]
    tasks_snap, annotations_snap, batches_snap = await _load_snapshots(
        db,
        tracked_task_ids=tracked_task_ids,
        changed_annotation_ids=changed_annotation_ids,
        batch_ids=batch_ids_for_snapshot,
    )
    return BatchControlResult(
        **result_kwargs,  # type: ignore[arg-type]
        tasks=tasks_snap,
        annotations=annotations_snap,
        batches=batches_snap,
        deleted_batch_ids=deleted_batch_ids,
        cleared_assignee_task_ids=cleared_assignee_task_ids,
        cleared_reviewer_task_ids=cleared_reviewer_task_ids,
    )


async def execute_batch_control(
    db: AsyncSession, request: BatchControlCommand
) -> BatchControlResult:
    """Run a Labeling batch-control command in the caller's transaction and refresh tracked rows."""
    if db.autoflush:
        await db.flush()
    try:
        result = await _run_batch_control(db, request)
    except DBAPIError as exc:
        sqlstate = getattr(exc.orig, "sqlstate", None) or getattr(
            exc.orig, "pgcode", None
        )
        if sqlstate in {"55P03", "40P01", "40001"}:
            raise HTTPException(409, detail={"reason": "batch_control_busy"}) from exc
        raise
    except BatchControlFailure as exc:
        details = dict(exc.details)
        if exc.code == "batch_not_found":
            raise HTTPException(404, detail="Batch not found") from exc
        if exc.code == "default_batch_protected":
            raise HTTPException(400, detail="Cannot delete the default batch") from exc
        if exc.code == "batch_tasks_not_reassigned":
            raise HTTPException(
                409, detail={"reason": "batch_tasks_not_reassigned"}
            ) from exc
        if exc.code == "batch_delete_protection_changed":
            raise HTTPException(
                409,
                detail={
                    "code": "batch_has_active_work",
                    "requires_force": True,
                    "non_pending": int(details.get("non_pending", 0)),
                    "predicted": int(details.get("predicted", 0)),
                    "affected_tasks": int(details.get("affected_tasks", 0)),
                    "message": (
                        "批次含进行中/已完成或 AI 预标过的任务；删除将重置为待标注"
                        "并清除 AI 预标。请改用归档，或确认强制删除。"
                    ),
                },
            ) from exc
        if exc.code == "batch_transition_invalid":
            raise HTTPException(
                400,
                detail=(
                    f"Cannot transition from '{details.get('from_status')}' "
                    f"to '{details.get('target_status')}'"
                ),
            ) from exc
        if exc.code == "batch_empty":
            raise HTTPException(400, detail="cannot activate empty batch") from exc
        if exc.code == "batch_already_locked":
            raise HTTPException(409, detail="Batch is already locked") from exc
        if exc.code == "batch_not_locked":
            raise HTTPException(409, detail="Batch is not locked") from exc
        if exc.code == "batch_admin_locked":
            raise HTTPException(409, detail={"reason": "batch_admin_locked"}) from exc
        raise HTTPException(409, detail={"reason": exc.code, **details}) from exc

    tracked = {
        task.id: task for task in db.identity_map.values() if isinstance(task, Task)
    }
    if result.changed:
        for state in result.tasks:
            task = tracked.get(state.id)
            if task is None:
                continue
            was_status = task.status
            fields = _task_control_cache_fields_for_row(request, task, result)
            for field in fields:
                set_committed_value(task, field, getattr(state, field))
            if (
                isinstance(request, (RejectBatch, BulkRejectBatches))
                and was_status in {"review", "completed"}
            ) or (isinstance(request, PrepareBatchCleanup) and was_status != "pending"):
                for cleared_field in (
                    "submitted_at",
                    "submission_kind",
                    "reviewed_at",
                    "review_outcome",
                    "reviewer_claimed_at",
                    "review_round_id",
                    "reject_reason",
                    "reject_reason_type",
                    "skip_reason",
                    "skipped_at",
                ):
                    set_committed_value(task, cleared_field, None)
                if isinstance(request, (RejectBatch, BulkRejectBatches)):
                    set_committed_value(task, "reviewer_id", None)
                    set_committed_value(task, "reviewer_is_override", False)
    annotation_fields: tuple[str, ...] = ()
    if isinstance(request, DeactivatePredictionAnnotations):
        annotation_fields = ("is_active", "updated_at")
    elif isinstance(request, DetachPredictionParents):
        annotation_fields = ("parent_prediction_id", "updated_at")
    annotations = {
        annotation.id: annotation
        for annotation in db.identity_map.values()
        if isinstance(annotation, Annotation)
    }
    for state in result.annotations:
        annotation = annotations.get(state.id)
        if annotation is not None:
            for field in annotation_fields:
                set_committed_value(annotation, field, getattr(state, field))
    batch_fields = _batch_control_cache_fields(request)
    if result.changed and batch_fields:
        batches = {
            row.id: row
            for row in db.identity_map.values()
            if isinstance(row, TaskBatch)
        }
        for state in result.batches:
            batch = batches.get(state.id)
            if batch is not None:
                for field in batch_fields:
                    set_committed_value(batch, field, getattr(state, field))
    deleted_task_ids = (
        set(result.task_ids) if isinstance(request, PrepareBatchCleanup) else set()
    )
    if result.deleted_batch_ids or deleted_task_ids:
        deleted_batches = set(result.deleted_batch_ids)
        for row in list(db.identity_map.values()):
            if (
                isinstance(row, TaskBatch)
                and row.id in deleted_batches
                or isinstance(row, TaskLock)
                and row.task_id in deleted_task_ids
            ):
                db.sync_session.expunge(row)
    return result
