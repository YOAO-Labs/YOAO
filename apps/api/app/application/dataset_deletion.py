"""Dataset deletion and direct SQLAlchemy project-dataset unlink workflows."""

from __future__ import annotations

from datetime import UTC, datetime
import uuid

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict
from sqlalchemy import and_, delete, exists, func, inspect, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.active_learning import (
    ActiveLearningCandidate,
    ActiveLearningPoolMember,
)
from app.db.models.annotation import Annotation
from app.db.models.annotation_comment import AnnotationComment
from app.db.models.annotation_feedback import AnnotationFeedback
from app.db.models.asset_image import AssetImageGarbage, AssetImageJob
from app.db.models.asset_storage_deletion import AssetStorageDeletion
from app.db.models.async_job import AsyncJob
from app.db.models.audit_log import AuditLog
from app.db.models.bug_report import BugReport
from app.db.models.dataset import Dataset, DatasetItem, ProjectDataset
from app.db.models.dataset_unlink_operation import DatasetUnlinkOperation
from app.db.models.image_pyramid import ImagePyramidAsset, ImagePyramidGeneration
from app.db.models.prediction import FailedPrediction, Prediction, PredictionMeta
from app.db.models.project import Project
from app.db.models.project_member import ProjectMember
from app.db.models.task import Task
from app.db.models.task_batch import TaskBatch
from app.db.models.task_dataset_item_link import TaskDatasetItemLink
from app.db.models.task_lock import AnnotationDraft, TaskLock
from app.db.models.user import User
from app.db.models.video_tracker_job import VideoTrackerJob
from app.services.assets_source import AssetsSourceGateway
from yoao_storage_gateway.contract import SourceDeletionRequest
from yoao_storage_gateway.deletion_contract import DatasetSourceDeletionReceipt
from yoao_audit_contract import ProjectDeletionAuditContext
from yoao_workspace_contract.access import (
    ProjectAccessPolicyFailure,
    project_manager_access,
    project_member_access,
)

_BUSY_SQLSTATES = frozenset({"55P03", "40001", "40P01"})
_TERMINAL_VIDEO_JOB_STATUSES = (
    "queued",
    "completed",
    "failed",
    "cancelled",
    "pending_review",
    "partially_reviewed",
    "accepted",
    "discarded",
)


class DatasetUnlinkPreview(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    will_delete_tasks: int
    will_delete_annotations: int
    will_delete_batches: int


def _sqlstate(error: DBAPIError) -> str | None:
    current: BaseException | None = error
    visited: set[int] = set()
    while current is not None and id(current) not in visited:
        visited.add(id(current))
        state = getattr(current, "sqlstate", None) or getattr(current, "pgcode", None)
        if state:
            return str(state)
        current = getattr(current, "orig", None) or current.__cause__
    return None


async def delete_dataset(
    db: AsyncSession,
    dataset_id: uuid.UUID,
    *,
    actor_id: uuid.UUID,
    cleanup_bucket: str,
    item_id: uuid.UUID | None = None,
    operation_id: uuid.UUID | None = None,
    audit_context: ProjectDeletionAuditContext | None = None,
) -> DatasetSourceDeletionReceipt:
    return await AssetsSourceGateway(db, cleanup_bucket=cleanup_bucket).delete_source(
        SourceDeletionRequest(
            operation_id=operation_id or uuid.uuid4(),
            actor_id=actor_id,
            dataset_id=dataset_id,
            item_id=item_id,
            audit_context=audit_context,
        )
    )


async def _lock_unlink_manager(
    db: AsyncSession, *, actor_id: uuid.UUID, project_id: uuid.UUID
) -> tuple[User, Project]:
    try:
        actor = (
            await db.execute(
                select(User)
                .where(User.id == actor_id)
                .with_for_update(read=True, nowait=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        if _sqlstate(exc) in _BUSY_SQLSTATES:
            raise HTTPException(409, {"reason": "account_busy"}) from exc
        raise
    if actor is None or not actor.is_active:
        raise HTTPException(
            401, "账号已停用或不存在", headers={"WWW-Authenticate": "Bearer"}
        )

    try:
        project = (
            await db.execute(
                select(Project)
                .where(Project.id == project_id)
                .with_for_update(nowait=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        if _sqlstate(exc) in _BUSY_SQLSTATES:
            raise HTTPException(409, {"reason": "project_busy"}) from exc
        raise
    if project is None:
        raise HTTPException(404, "项目不存在")

    platform_role = getattr(actor.role, "value", actor.role)
    try:
        access = project_manager_access(
            actor_id=actor.id,
            platform_role=platform_role,
            project_id=project.id,
            owner_id=project.owner_id,
        )
        if access is None:
            member = (
                await db.execute(
                    select(ProjectMember)
                    .where(
                        ProjectMember.project_id == project.id,
                        ProjectMember.user_id == actor.id,
                    )
                    .with_for_update(read=True, nowait=True)
                )
            ).scalar_one_or_none()
            access = project_member_access(
                actor_id=actor.id,
                platform_role=platform_role,
                project_id=project.id,
                membership_id=member.id if member is not None else None,
                project_role=(
                    getattr(member.role, "value", member.role)
                    if member is not None
                    else None
                ),
                membership_version=member.version if member is not None else None,
            )
    except DBAPIError as exc:
        if _sqlstate(exc) in _BUSY_SQLSTATES:
            raise HTTPException(409, {"reason": "membership_busy"}) from exc
        raise
    except ProjectAccessPolicyFailure as exc:
        raise HTTPException(exc.status_code, exc.detail) from exc

    if not access.is_manager:
        raise HTTPException(403, "仅项目负责人或超级管理员可取消关联")
    return actor, project


def _target_task_filter(dataset_id: uuid.UUID, project_id: uuid.UUID):
    dataset_item_ids = select(DatasetItem.id).where(
        DatasetItem.dataset_id == dataset_id
    )
    legacy_link_exists = exists(
        select(1).where(
            TaskDatasetItemLink.task_id == Task.id,
            TaskDatasetItemLink.role == "primary_lidar",
            TaskDatasetItemLink.dataset_item_id.in_(dataset_item_ids),
        )
    )
    return and_(
        Task.project_id == project_id,
        or_(
            Task.dataset_item_id.in_(dataset_item_ids),
            and_(Task.dataset_item_id.is_(None), legacy_link_exists),
        ),
    )


async def preview_dataset_unlink(
    db: AsyncSession,
    *,
    actor_id: uuid.UUID,
    dataset_id: uuid.UUID,
    project_id: uuid.UUID,
) -> DatasetUnlinkPreview:
    await _lock_unlink_manager(db, actor_id=actor_id, project_id=project_id)

    target_rows = (
        await db.execute(
            select(Task.id, Task.batch_id)
            .where(_target_task_filter(dataset_id, project_id))
            .order_by(Task.id.asc())
        )
    ).all()
    task_ids = [row[0] for row in target_rows]
    affected_batch_ids = sorted({row[1] for row in target_rows if row[1] is not None})

    will_delete_annotations = 0
    if task_ids:
        will_delete_annotations = int(
            await db.scalar(
                select(func.count()).where(Annotation.task_id.in_(task_ids))
            )
            or 0
        )

    will_delete_batches = 0
    if affected_batch_ids:
        will_delete_batches = int(
            await db.scalar(
                select(func.count())
                .select_from(TaskBatch)
                .where(
                    TaskBatch.project_id == project_id,
                    TaskBatch.id.in_(affected_batch_ids),
                    TaskBatch.display_id != "B-DEFAULT",
                    ~exists(
                        select(1).where(
                            Task.batch_id == TaskBatch.id,
                            ~Task.id.in_(task_ids),
                        )
                    ),
                )
            )
            or 0
        )

    return DatasetUnlinkPreview(
        will_delete_tasks=len(task_ids),
        will_delete_annotations=will_delete_annotations,
        will_delete_batches=will_delete_batches,
    )


def _invalidate_unlink_cache(
    db: AsyncSession, *, project_id: uuid.UUID, association_id: uuid.UUID
) -> None:
    for row in list(db.sync_session.identity_map.values()):
        state = inspect(row)
        if isinstance(row, Project) and state.identity == (project_id,):
            db.expire(
                row,
                [
                    "total_tasks",
                    "completed_tasks",
                    "review_tasks",
                    "in_progress_tasks",
                    "batch_summary",
                    "updated_at",
                ],
            )
        elif isinstance(row, (Task, TaskBatch)) and state.dict.get("project_id") in (
            None,
            project_id,
        ):
            db.expunge(row)
        elif isinstance(row, ProjectDataset) and state.identity == (association_id,):
            db.expunge(row)


async def _prepare_unlink_pyramid_cleanup(
    db: AsyncSession,
    *,
    operation_id: uuid.UUID,
    task_ids: list[uuid.UUID],
    cleanup_bucket: str,
    now: datetime,
) -> None:
    if not task_ids:
        return
    deadline = now
    jobs = (
        (
            await db.execute(
                select(AssetImageJob)
                .where(
                    AssetImageJob.owner_kind == "task",
                    AssetImageJob.owner_id.in_(task_ids),
                )
                .order_by(AssetImageJob.job_id.asc())
                .with_for_update(nowait=True)
            )
        )
        .scalars()
        .all()
    )
    for job in jobs:
        if job.lease_expires_at is not None and job.lease_expires_at > deadline:
            deadline = job.lease_expires_at
        if job.output_prefix is not None:
            not_before = max(now, job.lease_expires_at) if job.lease_expires_at else now
            await db.execute(
                pg_insert(AssetImageGarbage)
                .values(
                    prefix=job.output_prefix,
                    reason="task_unlinked",
                    not_before=not_before,
                )
                .on_conflict_do_update(
                    index_elements=[AssetImageGarbage.prefix],
                    set_={
                        "not_before": func.greatest(
                            AssetImageGarbage.not_before, not_before
                        )
                    },
                )
            )
        if job.status in ("pending", "running"):
            job.status = "canceled"
            job.error_code = "source_changed"
            job.error_detail = "task_unlinked"
            job.completed_at = now
            job.updated_at = now
            if job.lease_token is not None:
                job.last_lease_token = job.lease_token
                job.last_outcome = "source_changed"
            job.lease_owner = None
            job.lease_token = None
            job.lease_expires_at = None

    assets = (
        (
            await db.execute(
                select(ImagePyramidAsset)
                .where(ImagePyramidAsset.task_id.in_(task_ids))
                .order_by(ImagePyramidAsset.id.asc())
                .with_for_update(nowait=True)
            )
        )
        .scalars()
        .all()
    )
    if not assets:
        return

    asset_ids = [asset.id for asset in assets]
    generations = (
        (
            await db.execute(
                select(ImagePyramidGeneration)
                .where(ImagePyramidGeneration.asset_id.in_(asset_ids))
                .order_by(
                    ImagePyramidGeneration.asset_id.asc(),
                    ImagePyramidGeneration.generation.asc(),
                )
                .with_for_update(nowait=True)
            )
        )
        .scalars()
        .all()
    )
    max_lease_by_asset: dict[uuid.UUID, datetime] = {}
    for gen in generations:
        if gen.status == "building":
            if gen.lease_expires_at is None:
                raise HTTPException(409, {"reason": "project_busy"})
            prev = max_lease_by_asset.get(gen.asset_id)
            if prev is None or gen.lease_expires_at > prev:
                max_lease_by_asset[gen.asset_id] = gen.lease_expires_at

    for asset_id in asset_ids:
        gen_deadline = max_lease_by_asset.get(asset_id)
        not_before = max(deadline, gen_deadline) if gen_deadline else deadline
        await db.execute(
            pg_insert(AssetStorageDeletion)
            .values(
                operation_id=operation_id,
                asset_id=asset_id,
                bucket=cleanup_bucket,
                prefix=f"image-pyramids/{asset_id}/",
                not_before=not_before,
                retained=True,
            )
            .on_conflict_do_nothing(
                index_elements=[
                    AssetStorageDeletion.operation_id,
                    AssetStorageDeletion.asset_id,
                ]
            )
        )

    await db.execute(
        delete(ImagePyramidAsset).where(ImagePyramidAsset.id.in_(asset_ids))
    )


async def unlink_dataset_from_project(
    db: AsyncSession,
    dataset_id: uuid.UUID,
    project_id: uuid.UUID,
    *,
    actor_id: uuid.UUID,
    cleanup_bucket: str,
    operation_id: uuid.UUID | None = None,
    audit_context: ProjectDeletionAuditContext | None = None,
) -> dict | None:
    op_id = operation_id or uuid.uuid4()
    await db.flush()

    try:
        actor = (
            await db.execute(
                select(User)
                .where(User.id == actor_id)
                .with_for_update(read=True, nowait=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        if _sqlstate(exc) in _BUSY_SQLSTATES:
            raise HTTPException(409, {"reason": "account_busy"}) from exc
        raise
    if actor is None or not actor.is_active:
        raise HTTPException(
            401, "账号已停用或不存在", headers={"WWW-Authenticate": "Bearer"}
        )

    request_payload = {
        "operation_id": str(op_id),
        "actor_id": str(actor_id),
        "dataset_id": str(dataset_id),
        "project_id": str(project_id),
        "cleanup_bucket": cleanup_bucket,
    }
    saved = (
        await db.execute(
            select(DatasetUnlinkOperation)
            .where(DatasetUnlinkOperation.operation_id == op_id)
            .with_for_update()
        )
    ).scalar_one_or_none()
    if saved is not None:
        if saved.request != request_payload:
            raise HTTPException(409, {"reason": "operation_conflict"})
        data = saved.result.get("data", saved.result)
        return {
            "deleted_tasks": int(data["deleted_tasks"]),
            "deleted_annotations": int(data["deleted_annotations"]),
            "deleted_batches": int(data["deleted_batches"]),
            "deleted_batch_ids": [str(item) for item in data["deleted_batch_ids"]],
            "soft": False,
        }

    try:
        dataset_exists = (
            await db.execute(
                select(Dataset.id)
                .where(Dataset.id == dataset_id)
                .with_for_update(read=True, nowait=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        if _sqlstate(exc) in _BUSY_SQLSTATES:
            raise HTTPException(409, {"reason": "project_busy"}) from exc
        raise
    if dataset_exists is None:
        return None

    actor, project = await _lock_unlink_manager(
        db, actor_id=actor_id, project_id=project_id
    )

    try:
        association_id = (
            await db.execute(
                select(ProjectDataset.id)
                .where(
                    ProjectDataset.dataset_id == dataset_id,
                    ProjectDataset.project_id == project_id,
                )
                .with_for_update(nowait=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        if _sqlstate(exc) in _BUSY_SQLSTATES:
            raise HTTPException(409, {"reason": "project_busy"}) from exc
        raise
    if association_id is None:
        return None

    now = datetime.now(UTC)
    platform_role = getattr(actor.role, "value", actor.role)

    try:
        target_rows = (
            await db.execute(
                select(Task.id, Task.batch_id)
                .where(_target_task_filter(dataset_id, project_id))
                .order_by(Task.id.asc())
                .with_for_update(nowait=True)
            )
        ).all()
        task_ids = [row[0] for row in target_rows]
        affected_batch_ids = sorted(
            {row[1] for row in target_rows if row[1] is not None}
        )
        if affected_batch_ids:
            (
                await db.execute(
                    select(TaskBatch.id)
                    .where(TaskBatch.id.in_(affected_batch_ids))
                    .order_by(TaskBatch.id.asc())
                    .with_for_update(nowait=True)
                )
            ).all()

        annotation_ids: list[uuid.UUID] = []
        if task_ids:
            annotation_ids = list(
                (
                    await db.execute(
                        select(Annotation.id)
                        .where(Annotation.task_id.in_(task_ids))
                        .order_by(Annotation.id.asc())
                        .with_for_update(nowait=True)
                    )
                ).scalars()
            )

            has_al = await db.scalar(
                select(ActiveLearningPoolMember.task_id)
                .where(ActiveLearningPoolMember.task_id.in_(task_ids))
                .limit(1)
            )
            if has_al is None:
                has_al = await db.scalar(
                    select(ActiveLearningCandidate.task_id)
                    .where(ActiveLearningCandidate.task_id.in_(task_ids))
                    .limit(1)
                )
            if has_al is not None:
                raise HTTPException(
                    409,
                    {
                        "code": "active_learning_reference",
                        "message": "主动学习历史仍引用此来源；未删除数据或存储对象",
                    },
                )

            feedback_cond = (
                or_(
                    AnnotationFeedback.task_id.in_(task_ids),
                    AnnotationFeedback.annotation_id.in_(annotation_ids),
                )
                if annotation_ids
                else AnnotationFeedback.task_id.in_(task_ids)
            )
            if (
                await db.scalar(
                    select(AnnotationFeedback.id).where(feedback_cond).limit(1)
                )
                is not None
            ):
                raise HTTPException(
                    409,
                    {
                        "code": "task_feedback_retained",
                        "message": "任务或标注仍有反馈记录，未取消关联或删除内容",
                    },
                )

            if annotation_ids:
                external_child = await db.scalar(
                    select(Annotation.id)
                    .where(
                        Annotation.parent_annotation_id.in_(annotation_ids),
                        ~Annotation.task_id.in_(task_ids),
                    )
                    .limit(1)
                )
                if external_child is not None:
                    raise HTTPException(
                        409,
                        {
                            "code": "annotation_reference_retained",
                            "message": "其他任务的标注仍引用此来源，未取消关联或删除内容",
                        },
                    )

            video_cond = (
                or_(
                    VideoTrackerJob.task_id.in_(task_ids),
                    VideoTrackerJob.annotation_id.in_(annotation_ids),
                )
                if annotation_ids
                else VideoTrackerJob.task_id.in_(task_ids)
            )
            video_jobs = (
                (
                    await db.execute(
                        select(VideoTrackerJob)
                        .where(video_cond)
                        .order_by(VideoTrackerJob.id.asc())
                        .with_for_update(nowait=True)
                    )
                )
                .scalars()
                .all()
            )
            for vjob in video_jobs:
                vstatus = getattr(vjob.status, "value", vjob.status)
                if vstatus not in _TERMINAL_VIDEO_JOB_STATUSES:
                    raise HTTPException(
                        409,
                        {
                            "code": "video_execution_not_retired",
                            "message": "存在尚未退役的视频执行，请先取消并完成退役后重试",
                        },
                    )

            await db.execute(
                update(BugReport)
                .where(BugReport.task_id.in_(task_ids))
                .values(task_id=None)
            )
            await _prepare_unlink_pyramid_cleanup(
                db,
                operation_id=op_id,
                task_ids=task_ids,
                cleanup_bucket=cleanup_bucket,
                now=now,
            )

        pending_jobs = (
            (
                await db.execute(
                    select(AsyncJob)
                    .where(
                        AsyncJob.kind == "create_tasks",
                        AsyncJob.status.in_(("pending", "running")),
                        AsyncJob.project_id == project_id,
                    )
                    .order_by(AsyncJob.id.asc())
                    .with_for_update()
                )
            )
            .scalars()
            .all()
        )
        for ajob in pending_jobs:
            payload = ajob.payload if isinstance(ajob.payload, dict) else {}
            if (
                payload.get("dataset_id") == str(dataset_id)
                and payload.get("project_id") == str(project_id)
                and payload.get("association_id") == str(association_id)
            ):
                ajob.status = "cancelled"
                ajob.completed_at = now
                ajob.updated_at = now

        deleted_annotations = 0
        deleted_tasks = 0
        if task_ids:
            if annotation_ids:
                await db.execute(
                    delete(AnnotationComment).where(
                        AnnotationComment.annotation_id.in_(annotation_ids)
                    )
                )
            draft_cond = (
                or_(
                    AnnotationDraft.task_id.in_(task_ids),
                    AnnotationDraft.annotation_id.in_(annotation_ids),
                )
                if annotation_ids
                else AnnotationDraft.task_id.in_(task_ids)
            )
            await db.execute(delete(AnnotationDraft).where(draft_cond))

            pred_ids = select(Prediction.id).where(Prediction.task_id.in_(task_ids))
            failed_ids = select(FailedPrediction.id).where(
                FailedPrediction.task_id.in_(task_ids)
            )
            await db.execute(
                delete(PredictionMeta).where(
                    or_(
                        PredictionMeta.prediction_id.in_(pred_ids),
                        PredictionMeta.failed_prediction_id.in_(failed_ids),
                    )
                )
            )
            await db.execute(delete(TaskLock).where(TaskLock.task_id.in_(task_ids)))
            await db.execute(
                update(Annotation)
                .where(Annotation.task_id.in_(task_ids))
                .values(parent_annotation_id=None, parent_prediction_id=None)
            )
            deleted_annotations = int(
                (
                    await db.execute(
                        delete(Annotation).where(Annotation.task_id.in_(task_ids))
                    )
                ).rowcount
                or 0
            )
            await db.execute(delete(Prediction).where(Prediction.task_id.in_(task_ids)))
            await db.execute(
                delete(FailedPrediction).where(FailedPrediction.task_id.in_(task_ids))
            )
            deleted_tasks = int(
                (await db.execute(delete(Task).where(Task.id.in_(task_ids)))).rowcount
                or 0
            )

        batch_counts_rows = (
            await db.execute(
                select(
                    TaskBatch.id,
                    func.count(Task.id),
                    func.count().filter(Task.status == "completed"),
                    func.count().filter(Task.status == "review"),
                )
                .outerjoin(Task, Task.batch_id == TaskBatch.id)
                .where(TaskBatch.project_id == project_id)
                .group_by(TaskBatch.id)
            )
        ).all()
        for b_id, b_total, b_completed, b_review in batch_counts_rows:
            await db.execute(
                update(TaskBatch)
                .where(TaskBatch.id == b_id)
                .values(
                    total_tasks=int(b_total or 0),
                    completed_tasks=int(b_completed or 0),
                    review_tasks=int(b_review or 0),
                    updated_at=now,
                )
            )

        deleted_batch_ids: list[uuid.UUID] = []
        if affected_batch_ids:
            deleted_batch_ids = list(
                (
                    await db.execute(
                        select(TaskBatch.id)
                        .where(
                            TaskBatch.id.in_(affected_batch_ids),
                            TaskBatch.display_id != "B-DEFAULT",
                            ~exists(select(1).where(Task.batch_id == TaskBatch.id)),
                        )
                        .order_by(TaskBatch.id.asc())
                    )
                ).scalars()
            )
            if deleted_batch_ids:
                await db.execute(
                    delete(TaskBatch).where(TaskBatch.id.in_(deleted_batch_ids))
                )

        project_task_counts = (
            await db.execute(
                select(
                    func.count(),
                    func.count().filter(Task.status == "completed"),
                    func.count().filter(Task.status == "review"),
                    func.count().filter(Task.status == "in_progress"),
                ).where(Task.project_id == project_id)
            )
        ).one()
        project_batch_counts = (
            await db.execute(
                select(
                    func.count(),
                    func.count().filter(TaskBatch.annotator_id.is_not(None)),
                    func.count().filter(TaskBatch.status == "reviewing"),
                ).where(TaskBatch.project_id == project_id)
            )
        ).one()
        await db.execute(
            update(Project)
            .where(Project.id == project_id)
            .values(
                total_tasks=int(project_task_counts[0] or 0),
                completed_tasks=int(project_task_counts[1] or 0),
                review_tasks=int(project_task_counts[2] or 0),
                in_progress_tasks=int(project_task_counts[3] or 0),
                batch_summary={
                    "total": int(project_batch_counts[0] or 0),
                    "assigned": int(project_batch_counts[1] or 0),
                    "in_review": int(project_batch_counts[2] or 0),
                },
                updated_at=now,
            )
        )

        await db.execute(
            delete(ProjectDataset).where(
                ProjectDataset.id == association_id,
                ProjectDataset.dataset_id == dataset_id,
                ProjectDataset.project_id == project_id,
            )
        )

        ctx = audit_context
        deleted_batch_id_strs = [str(item) for item in deleted_batch_ids]
        audit_entry = AuditLog(
            actor_id=actor_id,
            actor_email=actor.email,
            actor_role=platform_role,
            action="dataset.unlink",
            target_type="dataset",
            target_id=str(dataset_id),
            method=ctx.method if ctx is not None else None,
            path=ctx.path if ctx is not None else None,
            status_code=200,
            ip=ctx.ip if (ctx is not None and ctx.ip) else None,
            request_id=ctx.request_id if ctx is not None else None,
            detail_json={
                "operation_id": str(op_id),
                "project_id": str(project_id),
                "deleted_tasks": deleted_tasks,
                "deleted_annotations": deleted_annotations,
                "deleted_batches": len(deleted_batch_ids),
                "deleted_batch_ids": deleted_batch_id_strs,
            },
        )
        db.add(audit_entry)
        await db.flush()

        public_result = {
            "deleted_tasks": deleted_tasks,
            "deleted_annotations": deleted_annotations,
            "deleted_batches": len(deleted_batch_ids),
            "deleted_batch_ids": deleted_batch_id_strs,
            "soft": False,
        }
        result_payload = {
            "schema": "aap-dataset-unlink/v1",
            "ok": True,
            "data": {
                **public_result,
                "operation_id": str(op_id),
                "actor_id": str(actor_id),
                "dataset_id": str(dataset_id),
                "project_id": str(project_id),
                "association_id": str(association_id),
                "cleanup_bucket": cleanup_bucket,
                "audit_id": int(audit_entry.id),
            },
        }
        db.add(
            DatasetUnlinkOperation(
                operation_id=op_id,
                actor_id=actor_id,
                dataset_id=dataset_id,
                project_id=project_id,
                request=request_payload,
                result=result_payload,
            )
        )
        await db.flush()
    except IntegrityError as exc:
        if _sqlstate(exc) == "23503":
            raise HTTPException(
                409,
                {
                    "code": "source_in_use",
                    "message": "其他记录仍引用此来源，未取消关联或删除内容",
                },
            ) from exc
        raise
    except DBAPIError as exc:
        if _sqlstate(exc) in _BUSY_SQLSTATES:
            raise HTTPException(409, {"reason": "project_busy"}) from exc
        raise

    _invalidate_unlink_cache(db, project_id=project_id, association_id=association_id)
    return public_result
