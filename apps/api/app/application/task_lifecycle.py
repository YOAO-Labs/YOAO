from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import set_committed_value

from app.application.task_workflow_errors import TaskWorkflowError
from app.application.task_workflow_locks import lock_current_task_target
from app.core.edition_guard import is_personal_edition_active
from app.db.models.task import Task
from app.services import task_access
from app.services.annotation_evidence import task_contributor_snapshot
from app.services.audit import AuditAction, AuditService
from app.services.audit_origin_contract import AuditOriginContext
from app.services.batch import BatchService
from app.services.labeling_tasks import LabelingTaskService
from app.services.notification import NotificationService
from app.services.task_lock import (
    TaskLockConflictError,
    TaskLockService,
    TaskLockTakenOverError,
)
from yoao_server_core.workspace.access import ProjectAccess


class TaskLifecycleWorkflow:
    """Compose labeling lifecycle transitions with their transactional effects."""

    def __init__(self, db: AsyncSession) -> None:
        self.db = db
        self.labeling = LabelingTaskService(db)

    async def complete_task_personal(
        self,
        task_id: uuid.UUID,
        *,
        actor_id: uuid.UUID,
        access: ProjectAccess,
        origin: AuditOriginContext,
        lock_token: uuid.UUID | None = None,
        expected_version: int | None = None,
    ) -> dict[str, Any]:
        """Complete a task directly in personal edition without forging review metadata."""
        task, actor, _project, access = await lock_current_task_target(
            self.db,
            task_id=task_id,
            actor_id=actor_id,
            expected_access=access,
            drain_readers=True,
        )
        await task_access.assert_task_visible(self.db, task, actor.id, access=access)
        effective_assignee_id = await task_access.resolve_effective_task_assignee_id(
            self.db, task
        )
        task_access.assert_effective_task_assignee(
            actor.id,
            effective_assignee_id,
            action="complete",
            project_id=task.project_id,
            allow_open_pool=True,
            access=access,
        )

        lock_service = TaskLockService(self.db)
        try:
            await lock_service.assert_write_allowed(
                task.id, actor.id, lock_token=lock_token
            )
        except TaskLockTakenOverError as exc:
            raise TaskWorkflowError(
                409,
                {
                    "reason": "task_lock_taken_over",
                    "message": "该任务已在其他窗口打开并接管编辑权",
                },
            ) from exc
        except TaskLockConflictError as exc:
            raise TaskWorkflowError(
                409,
                {
                    "reason": "task_locked_by_other",
                    "message": "Task is locked by another user",
                },
            ) from exc

        current_version = int(task.version or 1)
        if (
            task.status == "completed"
            and task.reviewer_id is None
            and task.reviewed_at is None
        ):
            if expected_version is not None and current_version not in {
                expected_version,
                expected_version + 1,
            }:
                raise TaskWorkflowError(
                    409,
                    {
                        "reason": "task_version_conflict",
                        "current_version": current_version,
                    },
                )
            return {
                "status": "completed",
                "task_id": str(task_id),
                "already_completed": True,
                "version": current_version,
            }

        if task.status not in ("pending", "in_progress"):
            raise TaskWorkflowError(
                409,
                {"reason": "task_not_completable", "status": task.status},
            )
        if expected_version is not None and current_version != expected_version:
            raise TaskWorkflowError(
                409,
                {
                    "reason": "task_version_conflict",
                    "current_version": current_version,
                },
            )
        task_access.assert_task_editable(task, actor.id, access=access)

        now = datetime.now(timezone.utc)
        next_version = current_version + 1
        assigned_user_id = task.assignee_id or effective_assignee_id or actor.id
        assigned_at = task.assigned_at or now

        values = {
            "status": "completed",
            "assignee_id": assigned_user_id,
            "assigned_at": assigned_at,
            "submitted_at": now,
            "submission_kind": "annotated",
            "reviewer_id": None,
            "reviewer_is_override": False,
            "reviewer_claimed_at": None,
            "reviewed_at": None,
            "review_outcome": None,
            "reject_reason": None,
            "reject_reason_type": None,
            "skip_reason": None,
            "skipped_at": None,
            "review_round_id": None,
            "review_contributor_ids": None,
            "review_submitter_id": None,
            "version": next_version,
            "updated_at": now,
        }
        updated_id = await self.db.scalar(
            update(Task)
            .where(
                Task.id == task.id,
                Task.status.in_(("pending", "in_progress")),
                Task.version == current_version,
            )
            .values(**values)
            .returning(Task.id)
            .execution_options(synchronize_session=False)
        )
        if updated_id is None:
            raise TaskWorkflowError(409, {"reason": "task_state_changed"})
        for field, value in values.items():
            set_committed_value(task, field, value)

        await lock_service.release(task.id, actor.id)

        batch_service = BatchService(self.db)
        if task.batch_id:
            await batch_service.recalculate_counters(task.batch_id)
        else:
            await batch_service._sync_project_counters(task.project_id)

        await AuditService.log(
            self.db,
            actor=actor,
            action=AuditAction.TASK_SUBMIT,
            target_type="task",
            target_id=str(task_id),
            origin=origin,
            status_code=200,
            detail={
                "project_id": str(task.project_id),
                "assignee_id": str(task.assignee_id) if task.assignee_id else None,
                "mode": "personal_complete",
                "reviewed": False,
                "version": next_version,
                "result": "completed",
            },
        )
        await self.db.commit()
        return {
            "status": "completed",
            "task_id": str(task_id),
            "already_completed": False,
            "version": next_version,
        }

    async def skip_task(
        self,
        task_id: uuid.UUID,
        *,
        reason: str,
        note: str | None,
        actor_id: uuid.UUID,
        access: ProjectAccess,
        origin: AuditOriginContext,
    ) -> dict[str, Any]:
        task, actor, _project, access = await lock_current_task_target(
            self.db,
            task_id=task_id,
            actor_id=actor_id,
            expected_access=access,
        )
        await task_access.assert_task_visible(self.db, task, actor.id, access=access)
        task_access.assert_effective_task_assignee(
            actor.id,
            await task_access.resolve_effective_task_assignee_id(self.db, task),
            action="skip",
            project_id=task.project_id,
            allow_open_pool=True,
            access=access,
        )
        if task.status not in ("pending", "in_progress"):
            raise TaskWorkflowError(
                409,
                {"reason": "task_not_skippable", "status": task.status},
            )
        task_access.assert_task_editable(task, actor.id, access=access)

        now = datetime.now(timezone.utc)
        review_round_id, inherited_assignee_id = await self.labeling.skip_task(
            task, reason=reason, actor_id=actor.id, now=now
        )
        batch_service = BatchService(self.db)
        await batch_service.check_auto_transitions(task.batch_id)
        if task.batch_id:
            await batch_service.recalculate_counters(task.batch_id)

        contributor_ids = await task_contributor_snapshot(self.db, task)
        await self.labeling.capture_first_review_contributor_snapshot(
            task, actor_id=actor.id, contributor_ids=contributor_ids
        )
        first_review_contributors = list(contributor_ids)

        if (
            inherited_assignee_id is not None
            and str(inherited_assignee_id) not in first_review_contributors
        ):
            first_review_contributors.append(str(inherited_assignee_id))
        await self.labeling.freeze_review_contributor_evidence(
            task,
            submitter_id=actor.id,
            contributor_ids=first_review_contributors,
        )
        await AuditService.log(
            self.db,
            actor=actor,
            action=AuditAction.TASK_SKIP,
            target_type="task",
            target_id=str(task_id),
            origin=origin,
            status_code=200,
            detail={
                "project_id": str(task.project_id),
                "skip_reason": reason,
                "note": note,
                "assignee_id": str(task.assignee_id) if task.assignee_id else None,
                "contributor_ids": contributor_ids,
                "review_contributor_ids": task.review_contributor_ids,
                "review_submitter_id": (
                    str(task.review_submitter_id) if task.review_submitter_id else None
                ),
                "review_round_id": str(review_round_id),
                "result": "skipped",
            },
        )
        await self.db.commit()
        return {"status": "skipped", "task_id": str(task_id), "skip_reason": reason}

    async def withdraw_task(
        self,
        task_id: uuid.UUID,
        *,
        actor_id: uuid.UUID,
        access: ProjectAccess,
        origin: AuditOriginContext,
    ) -> dict[str, str]:
        task, actor, project, access = await lock_current_task_target(
            self.db,
            task_id=task_id,
            actor_id=actor_id,
            expected_access=access,
        )
        task_access.assert_effective_task_assignee(
            actor.id,
            await task_access.resolve_effective_task_assignee_id(self.db, task),
            action="withdraw",
            project_id=task.project_id,
            access=access,
        )
        if task.status != "review":
            raise TaskWorkflowError(
                409, {"reason": "task_not_in_review", "status": task.status}
            )
        if task.reviewer_claimed_at is not None:
            raise TaskWorkflowError(
                409,
                {
                    "reason": "task_already_claimed",
                    "reviewer_id": str(task.reviewer_id) if task.reviewer_id else None,
                },
            )

        await self.labeling.withdraw_task(task, actor_id=actor.id)
        await self.labeling.clear_review_contributor_evidence(task, actor_id=actor.id)
        await self.labeling.decrement_project_review_count(project)
        batch_service = BatchService(self.db)
        await batch_service.check_auto_transitions(task.batch_id)
        if task.batch_id:
            await batch_service.recalculate_counters(task.batch_id)
        await AuditService.log(
            self.db,
            actor=actor,
            action=AuditAction.TASK_WITHDRAW,
            target_type="task",
            target_id=str(task_id),
            origin=origin,
            status_code=200,
            detail={"project_id": str(task.project_id)},
        )
        await self.db.commit()
        return {"status": "withdrawn", "task_id": str(task_id)}

    async def reopen_task(
        self,
        task_id: uuid.UUID,
        *,
        actor_id: uuid.UUID,
        access: ProjectAccess,
        origin: AuditOriginContext,
    ) -> dict[str, Any]:
        task, actor, project, access = await lock_current_task_target(
            self.db,
            task_id=task_id,
            actor_id=actor_id,
            expected_access=access,
        )

        task_access.assert_effective_task_assignee(
            actor.id,
            await task_access.resolve_effective_task_assignee_id(self.db, task),
            action="reopen",
            project_id=task.project_id,
            access=access,
        )
        if task.status != "completed":
            raise TaskWorkflowError(
                409, {"reason": "task_not_completed", "status": task.status}
            )

        original_reviewer_id = await self.labeling.reopen_task(
            task, actor_id=actor.id, now=datetime.now(timezone.utc)
        )
        await self.labeling.clear_review_contributor_evidence(task, actor_id=actor.id)
        if is_personal_edition_active():
            next_version = int(task.version or 1) + 1
            await self.db.execute(
                update(Task)
                .where(Task.id == task.id)
                .values(version=next_version)
                .execution_options(synchronize_session=False)
            )
            set_committed_value(task, "version", next_version)
        await self.labeling.decrement_project_completed_count(project)
        batch_service = BatchService(self.db)
        if not is_personal_edition_active():
            await batch_service.check_auto_transitions(task.batch_id)
        if task.batch_id:
            await batch_service.recalculate_counters(task.batch_id)
        elif is_personal_edition_active():
            await batch_service._sync_project_counters(task.project_id)
        await AuditService.log(
            self.db,
            actor=actor,
            action=AuditAction.TASK_REOPEN,
            target_type="task",
            target_id=str(task_id),
            origin=origin,
            status_code=200,
            detail={
                "project_id": str(task.project_id),
                "original_reviewer_id": str(original_reviewer_id)
                if original_reviewer_id
                else None,
                "contributor_ids": await task_contributor_snapshot(self.db, task),
                "review_round_id": str(task.review_round_id),
                "reopened_count": task.reopened_count,
            },
        )

        pending_notifications = []
        if original_reviewer_id is not None:
            pending_notifications = await NotificationService(self.db).notify_many(
                user_ids=[original_reviewer_id],
                type="task.reopened",
                target_type="task",
                target_id=task.id,
                payload={
                    "task_display_id": task.display_id,
                    "project_id": str(task.project_id),
                    "actor_id": str(actor.id),
                    "actor_name": actor.name,
                    "reopened_count": task.reopened_count,
                },
            )

        await self.db.commit()
        if pending_notifications:
            await NotificationService(self.db).publish_committed(pending_notifications)
        return {
            "status": "reopened",
            "task_id": str(task_id),
            "reopened_count": task.reopened_count,
        }

    async def accept_rejection(
        self,
        task_id: uuid.UUID,
        *,
        actor_id: uuid.UUID,
        access: ProjectAccess,
        origin: AuditOriginContext,
    ) -> dict[str, str]:
        task, actor, _project, access = await lock_current_task_target(
            self.db,
            task_id=task_id,
            actor_id=actor_id,
            expected_access=access,
        )

        task_access.assert_effective_task_assignee(
            actor.id,
            await task_access.resolve_effective_task_assignee_id(self.db, task),
            action="accept rejection",
            project_id=task.project_id,
            access=access,
        )
        if task.status != "rejected":
            raise TaskWorkflowError(
                409, {"reason": "task_not_rejected", "status": task.status}
            )

        await self.labeling.accept_rejection(task, actor_id=actor.id)
        await self.labeling.clear_review_contributor_evidence(task, actor_id=actor.id)
        batch_service = BatchService(self.db)
        await batch_service.check_auto_transitions(task.batch_id)
        if task.batch_id:
            await batch_service.recalculate_counters(task.batch_id)
        await AuditService.log(
            self.db,
            actor=actor,
            action=AuditAction.TASK_ACCEPT_REJECTION,
            target_type="task",
            target_id=str(task_id),
            origin=origin,
            status_code=200,
            detail={
                "project_id": str(task.project_id),
                "reject_reason": task.reject_reason,
                "review_round_id": str(task.review_round_id),
                "contributor_ids": await task_contributor_snapshot(self.db, task),
            },
        )
        await self.db.commit()
        return {"status": "in_progress", "task_id": str(task_id)}
