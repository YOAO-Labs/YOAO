"""Project deletion with direct SQLAlchemy queries and caller-owned atomic commit."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy import delete, exists, func, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.active_learning import (
    ActiveLearningCandidate,
    ActiveLearningPoolMember,
    ActiveLearningRound,
)
from app.db.models.annotation import Annotation
from app.db.models.annotation_comment import AnnotationComment
from app.db.models.annotation_feedback import AnnotationFeedback
from app.db.models.asset_image import AssetImageGarbage, AssetImageJob
from app.db.models.async_job import AsyncJob
from app.db.models.audit_log import AuditLog
from app.db.models.bug_report import BugReport
from app.db.models.comment_attachment_upload import CommentAttachmentUpload
from app.db.models.dataset import ProjectDataset
from app.db.models.export_artifact import ExportArtifact
from app.db.models.guide_asset_upload import GuideAssetUpload
from app.db.models.image_pyramid import ImagePyramidAsset, ImagePyramidGeneration
from app.db.models.learning_policy import LearningPolicy, LearningTrigger
from app.db.models.mask_annotation_revision import MaskAnnotationRevision
from app.db.models.mask_format_import import MaskFormatImport
from app.db.models.mask_qc import MaskQCIssue, MaskQCRun
from app.db.models.mask_repair_batch import MaskRepairBatch
from app.db.models.mask_review_scope import MaskReviewScope
from app.db.models.ml_backend_registry import ProjectMLBackendPool
from app.db.models.model_decision import ModelDecision
from app.db.models.point_cloud_quality import (
    PointCloudQualityEvaluation,
    PointCloudQualityIssue,
    PointCloudQualityRun,
)
from app.db.models.prediction import FailedPrediction, Prediction, PredictionMeta
from app.db.models.project import Project
from app.db.models.project_deletion_operation import ProjectDeletionOperation
from app.db.models.project_guide_asset import ProjectGuideAsset
from app.db.models.project_member import ProjectMember
from app.db.models.project_pipeline import ProjectPipeline
from app.db.models.project_task_dataset import ProjectTaskDataset
from app.db.models.project_task_view import ProjectTaskView
from app.db.models.project_template import ProjectTemplate
from app.db.models.sample_evaluation import SampleEvaluationRun
from app.db.models.scene_track import SceneTrack
from app.db.models.storage_connection import StorageConnection
from app.db.models.task import Task
from app.db.models.task_batch import TaskBatch
from app.db.models.task_event import TaskEvent
from app.db.models.task_lock import AnnotationDraft, TaskLock
from app.db.models.trained_model import (
    ModelRelease,
    ProjectModelSelection,
    TrainedModelVersion,
)
from app.db.models.training_dataset import TrainingDatasetVersion
from app.db.models.training_preview import TrainingPreview
from app.db.models.training_recipe import TrainingRecipe, TrainingRecipeRevision
from app.db.models.training_run import TrainingRun
from app.db.models.training_study import TrainingStudy
from app.db.models.user import User
from app.db.models.video_tracker_job import VideoTrackerJob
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

_RETAINED_MESSAGES = {
    "retained_training_studies": "项目包含保留的参数搜索计划与预算证据，不能删除",
    "retained_trained_models": "项目包含候选模型或决策历史，来源数据须保留",
    "retained_model_decisions": "项目包含候选模型或决策历史，来源数据须保留",
    "retained_sample_evaluations": "项目包含冻结样本评估，请先结束并删除评估",
    "retained_learning_policies": "项目包含自动训练策略，请先关闭并移除策略及其依赖",
    "retained_training_dataset_versions": "项目包含训练数据版本，请先删除无引用的数据版本",
    "retained_training_runs": "项目包含保留的训练作业，不能删除",
    "retained_training_previews": "项目包含保留的训练预览，不能删除",
    "retained_learning_triggers": "项目包含保留的自动训练触发记录，不能删除",
}


@dataclass(frozen=True, slots=True)
class ProjectDeletionReceipt:
    operation_id: UUID
    actor_id: UUID
    project_id: UUID
    deleted_tasks: int
    deleted_annotations: int
    audit_id: int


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


async def _check_retention_guards(
    db: AsyncSession, project_id: UUID, task_ids: list[UUID]
) -> None:
    has_al_round = await db.scalar(
        select(ActiveLearningRound.id)
        .where(ActiveLearningRound.project_id == project_id)
        .limit(1)
    )
    has_al_task = None
    if has_al_round is None and task_ids:
        has_al_task = await db.scalar(
            select(ActiveLearningPoolMember.task_id)
            .where(ActiveLearningPoolMember.task_id.in_(task_ids))
            .limit(1)
        )
        if has_al_task is None:
            has_al_task = await db.scalar(
                select(ActiveLearningCandidate.task_id)
                .where(ActiveLearningCandidate.task_id.in_(task_ids))
                .limit(1)
            )
    if has_al_round is not None or has_al_task is not None:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "active_learning_reference",
                "message": "主动学习历史仍引用此来源；未删除数据或存储对象",
            },
        )

    single_checks: list[tuple[str, object]] = [
        ("retained_training_studies", TrainingStudy),
        ("retained_trained_models", TrainedModelVersion),
        ("retained_trained_models", ProjectModelSelection),
        ("retained_trained_models", ModelRelease),
        ("retained_model_decisions", ModelDecision),
        ("retained_sample_evaluations", SampleEvaluationRun),
        ("retained_learning_policies", LearningPolicy),
        ("retained_training_dataset_versions", TrainingDatasetVersion),
        ("retained_training_runs", TrainingRun),
        ("retained_training_previews", TrainingPreview),
        ("retained_learning_triggers", LearningTrigger),
    ]
    for code, model in single_checks:
        found = await db.scalar(
            select(1).select_from(model).where(model.project_id == project_id).limit(1)
        )
        if found is not None:
            raise HTTPException(status_code=409, detail=_RETAINED_MESSAGES[code])


async def _check_video_deletion_guard(
    db: AsyncSession, task_ids: list[UUID], annotation_ids: list[UUID]
) -> None:
    if not task_ids and not annotation_ids:
        return
    conditions = []
    if task_ids:
        conditions.append(VideoTrackerJob.task_id.in_(task_ids))
    if annotation_ids:
        conditions.append(VideoTrackerJob.annotation_id.in_(annotation_ids))
    jobs = (
        (
            await db.execute(
                select(VideoTrackerJob)
                .where(or_(*conditions))
                .order_by(VideoTrackerJob.id.asc())
                .with_for_update(nowait=True)
            )
        )
        .scalars()
        .all()
    )
    for job in jobs:
        job_status = getattr(job.status, "value", job.status)
        if job_status not in _TERMINAL_VIDEO_JOB_STATUSES:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "video_execution_not_retired",
                    "message": "存在尚未退役的视频执行，请先取消并完成退役后重试",
                },
            )


async def _cleanup_project_pyramids(
    db: AsyncSession, task_ids: list[UUID], now: datetime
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
            stmt = (
                pg_insert(AssetImageGarbage)
                .values(
                    prefix=job.output_prefix,
                    reason="project_deleted",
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
            await db.execute(stmt)
        if job.status in ("pending", "running"):
            job.status = "canceled"
            job.error_code = "source_changed"
            job.error_detail = "project_deleted"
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
    max_lease_by_asset: dict[UUID, datetime] = {}
    for gen in generations:
        if gen.status == "building":
            if gen.lease_expires_at is None:
                raise HTTPException(status_code=409, detail={"reason": "project_busy"})
            prev = max_lease_by_asset.get(gen.asset_id)
            if prev is None or gen.lease_expires_at > prev:
                max_lease_by_asset[gen.asset_id] = gen.lease_expires_at

    for asset_id in asset_ids:
        gen_deadline = max_lease_by_asset.get(asset_id)
        not_before = max(deadline, gen_deadline) if gen_deadline else deadline
        stmt = (
            pg_insert(AssetImageGarbage)
            .values(
                prefix=f"image-pyramids/{asset_id}/",
                reason="project_deleted",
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
        await db.execute(stmt)

    await db.execute(
        delete(ImagePyramidAsset).where(ImagePyramidAsset.id.in_(asset_ids))
    )


async def _retire_project_uploads(
    db: AsyncSession, project_id: UUID, annotation_ids: list[UUID], now: datetime
) -> None:
    guide_ids = list(
        (
            await db.execute(
                select(ProjectGuideAsset.upload_id).where(
                    ProjectGuideAsset.project_id == project_id
                )
            )
        ).scalars()
    )
    if guide_ids:
        (
            await db.execute(
                select(GuideAssetUpload.id)
                .where(GuideAssetUpload.id.in_(guide_ids))
                .order_by(GuideAssetUpload.id.asc())
                .with_for_update(nowait=True)
            )
        ).all()
        await db.execute(
            delete(ProjectGuideAsset).where(ProjectGuideAsset.project_id == project_id)
        )
        await db.execute(
            update(GuideAssetUpload)
            .where(
                GuideAssetUpload.id.in_(guide_ids),
                GuideAssetUpload.state == "ready",
                ~exists(
                    select(1).where(ProjectGuideAsset.upload_id == GuideAssetUpload.id)
                ),
            )
            .values(
                state="retired",
                retired_at=func.greatest(now, GuideAssetUpload.created_at),
            )
        )

    comment_filter = (
        or_(
            AnnotationComment.project_id == project_id,
            AnnotationComment.annotation_id.in_(annotation_ids),
        )
        if annotation_ids
        else AnnotationComment.project_id == project_id
    )
    comment_ids_subq = select(AnnotationComment.id).where(comment_filter)
    upload_ids = list(
        (
            await db.execute(
                select(CommentAttachmentUpload.id)
                .where(
                    CommentAttachmentUpload.state == "ready",
                    CommentAttachmentUpload.bound_comment_id.in_(comment_ids_subq),
                )
                .order_by(CommentAttachmentUpload.id.asc())
                .with_for_update(nowait=True)
            )
        ).scalars()
    )
    if upload_ids:
        await db.execute(
            update(CommentAttachmentUpload)
            .where(CommentAttachmentUpload.id.in_(upload_ids))
            .values(
                state="retired",
                retired_at=func.greatest(now, CommentAttachmentUpload.created_at),
            )
        )


async def delete_project(
    db: AsyncSession,
    project_id: UUID,
    *,
    actor_id: UUID,
    operation_id: UUID | None = None,
    audit_context: ProjectDeletionAuditContext | None = None,
) -> ProjectDeletionReceipt:
    """Delete a project and its owned graph atomically within the caller's transaction."""
    op_id = operation_id if operation_id is not None else uuid4()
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
            raise HTTPException(
                status_code=409, detail={"reason": "account_busy"}
            ) from exc
        raise

    if actor is None or not actor.is_active:
        raise HTTPException(
            status_code=401,
            detail="账号已停用或不存在",
            headers={"WWW-Authenticate": "Bearer"},
        )

    request_payload = {
        "operation_id": str(op_id),
        "actor_id": str(actor_id),
        "project_id": str(project_id),
    }
    saved = (
        await db.execute(
            select(ProjectDeletionOperation)
            .where(ProjectDeletionOperation.operation_id == op_id)
            .with_for_update()
        )
    ).scalar_one_or_none()
    if saved is not None:
        if saved.request != request_payload:
            raise HTTPException(
                status_code=409, detail={"reason": "operation_conflict"}
            )
        data = saved.result.get("data", saved.result)
        return ProjectDeletionReceipt(
            operation_id=UUID(str(data["operation_id"])),
            actor_id=UUID(str(data["actor_id"])),
            project_id=UUID(str(data["project_id"])),
            deleted_tasks=int(data["deleted_tasks"]),
            deleted_annotations=int(data["deleted_annotations"]),
            audit_id=int(data["audit_id"]),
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
            raise HTTPException(
                status_code=409, detail={"reason": "project_busy"}
            ) from exc
        raise

    if project is None:
        raise HTTPException(status_code=404, detail="项目不存在")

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
            raise HTTPException(
                status_code=409, detail={"reason": "membership_busy"}
            ) from exc
        raise
    except ProjectAccessPolicyFailure as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

    if not access.is_manager:
        raise HTTPException(status_code=403, detail="仅项目负责人或超级管理员可执行")

    display_id = project.display_id
    project_name = project.name
    now = datetime.now(UTC)

    try:
        (
            await db.execute(
                select(TaskBatch.id)
                .where(TaskBatch.project_id == project_id)
                .order_by(TaskBatch.id.asc())
                .with_for_update(nowait=True)
            )
        ).all()
        task_ids = list(
            (
                await db.execute(
                    select(Task.id)
                    .where(Task.project_id == project_id)
                    .order_by(Task.id.asc())
                    .with_for_update(nowait=True)
                )
            ).scalars()
        )
        ann_filter = (
            or_(Annotation.project_id == project_id, Annotation.task_id.in_(task_ids))
            if task_ids
            else Annotation.project_id == project_id
        )
        annotation_ids = list(
            (
                await db.execute(
                    select(Annotation.id)
                    .where(ann_filter)
                    .order_by(Annotation.id.asc())
                    .with_for_update(nowait=True)
                )
            ).scalars()
        )

        await _check_retention_guards(db, project_id, task_ids)
        await _check_video_deletion_guard(db, task_ids, annotation_ids)

        await db.execute(
            update(BugReport)
            .where(BugReport.project_id == project_id)
            .values(project_id=None)
        )
        if task_ids:
            await db.execute(
                update(BugReport)
                .where(BugReport.task_id.in_(task_ids))
                .values(task_id=None)
            )

        await _cleanup_project_pyramids(db, task_ids, now)
        await db.execute(
            delete(ProjectDataset).where(ProjectDataset.project_id == project_id)
        )
        await db.execute(
            delete(StorageConnection).where(StorageConnection.project_id == project_id)
        )
        await db.execute(
            delete(ProjectMLBackendPool).where(
                ProjectMLBackendPool.project_id == project_id
            )
        )
        await db.execute(
            delete(ProjectPipeline).where(ProjectPipeline.project_id == project_id)
        )
        await db.execute(
            delete(ProjectTaskView).where(ProjectTaskView.project_id == project_id)
        )
        await db.execute(
            delete(ExportArtifact).where(ExportArtifact.project_id == project_id)
        )

        await db.execute(
            update(AsyncJob)
            .where(
                AsyncJob.project_id == project_id,
                AsyncJob.kind == "create_tasks",
                AsyncJob.status.in_(("pending", "running")),
            )
            .values(
                project_id=None,
                status="cancelled",
                completed_at=now,
                updated_at=now,
            )
        )
        await db.execute(
            update(AsyncJob)
            .where(AsyncJob.project_id == project_id)
            .values(project_id=None)
        )

        await db.execute(
            delete(ProjectTaskDataset).where(
                ProjectTaskDataset.project_id == project_id
            )
        )
        await db.execute(
            delete(TrainingRecipeRevision).where(
                TrainingRecipeRevision.project_id == project_id
            )
        )
        await db.execute(
            delete(TrainingRecipe).where(TrainingRecipe.project_id == project_id)
        )

        await _retire_project_uploads(db, project_id, annotation_ids, now)

        pred_filter = (
            or_(Prediction.project_id == project_id, Prediction.task_id.in_(task_ids))
            if task_ids
            else Prediction.project_id == project_id
        )
        failed_pred_filter = (
            or_(
                FailedPrediction.project_id == project_id,
                FailedPrediction.task_id.in_(task_ids),
            )
            if task_ids
            else FailedPrediction.project_id == project_id
        )
        pred_ids = select(Prediction.id).where(pred_filter)
        failed_pred_ids = select(FailedPrediction.id).where(failed_pred_filter)

        await db.execute(
            delete(PredictionMeta).where(
                or_(
                    PredictionMeta.prediction_id.in_(pred_ids),
                    PredictionMeta.failed_prediction_id.in_(failed_pred_ids),
                )
            )
        )
        if annotation_ids:
            await db.execute(
                update(Annotation)
                .where(Annotation.parent_annotation_id.in_(annotation_ids))
                .values(parent_annotation_id=None)
            )
        await db.execute(
            update(Annotation)
            .where(Annotation.parent_prediction_id.in_(pred_ids))
            .values(parent_prediction_id=None)
        )

        feedback_conditions = [AnnotationFeedback.project_id == project_id]
        if task_ids:
            feedback_conditions.append(AnnotationFeedback.task_id.in_(task_ids))
        if annotation_ids:
            feedback_conditions.append(
                AnnotationFeedback.annotation_id.in_(annotation_ids)
            )
        feedback_filter = or_(*feedback_conditions)
        feedback_ids = select(AnnotationFeedback.id).where(feedback_filter)
        await db.execute(
            update(AnnotationFeedback)
            .where(AnnotationFeedback.thread_parent_id.in_(feedback_ids))
            .values(thread_parent_id=None)
        )

        draft_conditions = []
        if task_ids:
            draft_conditions.append(AnnotationDraft.task_id.in_(task_ids))
        if annotation_ids:
            draft_conditions.append(AnnotationDraft.annotation_id.in_(annotation_ids))
        if draft_conditions:
            await db.execute(delete(AnnotationDraft).where(or_(*draft_conditions)))

        if task_ids:
            await db.execute(delete(TaskLock).where(TaskLock.task_id.in_(task_ids)))

        comment_filter = (
            or_(
                AnnotationComment.project_id == project_id,
                AnnotationComment.annotation_id.in_(annotation_ids),
            )
            if annotation_ids
            else AnnotationComment.project_id == project_id
        )
        await db.execute(delete(AnnotationComment).where(comment_filter))
        await db.execute(delete(AnnotationFeedback).where(feedback_filter))
        await db.execute(delete(TaskEvent).where(TaskEvent.project_id == project_id))
        await db.execute(
            delete(MaskReviewScope).where(MaskReviewScope.project_id == project_id)
        )
        await db.execute(
            delete(MaskQCIssue).where(MaskQCIssue.project_id == project_id)
        )
        await db.execute(delete(MaskQCRun).where(MaskQCRun.project_id == project_id))
        await db.execute(
            delete(PointCloudQualityIssue).where(
                PointCloudQualityIssue.project_id == project_id
            )
        )
        await db.execute(
            delete(PointCloudQualityEvaluation).where(
                PointCloudQualityEvaluation.project_id == project_id
            )
        )
        await db.execute(
            delete(PointCloudQualityRun).where(
                PointCloudQualityRun.project_id == project_id
            )
        )
        await db.execute(
            delete(MaskAnnotationRevision).where(
                MaskAnnotationRevision.project_id == project_id
            )
        )
        await db.execute(
            delete(MaskRepairBatch).where(MaskRepairBatch.project_id == project_id)
        )
        await db.execute(
            delete(MaskFormatImport).where(MaskFormatImport.project_id == project_id)
        )

        deleted_annotations = int(
            (await db.execute(delete(Annotation).where(ann_filter))).rowcount or 0
        )
        await db.execute(delete(Prediction).where(pred_filter))
        await db.execute(delete(FailedPrediction).where(failed_pred_filter))
        await db.execute(delete(SceneTrack).where(SceneTrack.project_id == project_id))
        deleted_tasks = int(
            (
                await db.execute(delete(Task).where(Task.project_id == project_id))
            ).rowcount
            or 0
        )
        await db.execute(delete(TaskBatch).where(TaskBatch.project_id == project_id))

        await db.execute(
            delete(ProjectMember).where(ProjectMember.project_id == project_id)
        )
        await db.execute(
            update(ProjectTemplate)
            .where(ProjectTemplate.source_project_id == project_id)
            .values(source_project_id=None)
        )
        await db.execute(delete(Project).where(Project.id == project_id))

        ctx = audit_context
        audit_entry = AuditLog(
            actor_id=actor_id,
            actor_email=actor.email,
            actor_role=platform_role,
            action="project.delete",
            target_type="project",
            target_id=str(project_id),
            method=ctx.method if ctx is not None else None,
            path=ctx.path if ctx is not None else None,
            status_code=204 if (ctx is not None and ctx.method is not None) else None,
            ip=ctx.ip if (ctx is not None and ctx.ip) else None,
            request_id=ctx.request_id if ctx is not None else None,
            detail_json={
                "operation_id": str(op_id),
                "project_display_id": display_id,
                "project_name": project_name,
                "deleted_tasks": deleted_tasks,
                "deleted_annotations": deleted_annotations,
            },
        )
        db.add(audit_entry)
        await db.flush()
        audit_id = int(audit_entry.id)

        result_payload = {
            "schema": "aap-project-delete/v1",
            "ok": True,
            "data": {
                "operation_id": str(op_id),
                "actor_id": str(actor_id),
                "project_id": str(project_id),
                "deleted_tasks": deleted_tasks,
                "deleted_annotations": deleted_annotations,
                "audit_id": audit_id,
            },
        }
        db.add(
            ProjectDeletionOperation(
                operation_id=op_id,
                actor_id=actor_id,
                project_id=project_id,
                request=request_payload,
                result=result_payload,
            )
        )
        await db.flush()
    except DBAPIError as exc:
        if _sqlstate(exc) in _BUSY_SQLSTATES:
            raise HTTPException(
                status_code=409, detail={"reason": "project_busy"}
            ) from exc
        raise

    cached = db.sync_session.identity_map.get((Project, (project_id,), None))
    if cached is not None:
        db.expunge(cached)

    return ProjectDeletionReceipt(
        operation_id=op_id,
        actor_id=actor_id,
        project_id=project_id,
        deleted_tasks=deleted_tasks,
        deleted_annotations=deleted_annotations,
        audit_id=audit_id,
    )
