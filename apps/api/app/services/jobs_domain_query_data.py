"""Direct SQLAlchemy queries for Jobs domain consumers."""

from __future__ import annotations

from sqlalchemy import (
    String,
    and_,
    case,
    cast,
    exists,
    func,
    literal,
    or_,
    select,
    tuple_,
    union,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import aliased

from app.db.models.async_job import AsyncJob
from app.db.models.dataset import Dataset
from app.db.models.dataset_asset import StorageLocation
from app.db.models.dataset_quality import DatasetQualityResult, DatasetQualityRun
from app.db.models.dataset_quality_review import DatasetQualityReviewBatch
from app.db.models.dataset_source import (
    DatasetRegistrationRun,
    DatasetScanRun,
    DatasetSource,
)
from app.db.models.prediction import FailedPrediction
from app.db.models.prediction_execution import PredictionExecutionSnapshot
from app.db.models.storage_connection import StorageConnection
from app.db.models.user import User
from app.modules.jobs.domain_query_contract import (
    FrozenDeploymentUsage,
    FrozenDeploymentUsageRequest,
)

_UUID_REGEX = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"


def _dataset_location_visible_clause(actor_id, location_id_col):
    actor_id_str = str(actor_id)
    location = aliased(StorageLocation)
    connection = aliased(StorageConnection)
    actor = aliased(User)
    connection_visible = exists(
        select(literal(1)).where(
            connection.id == location.connection_id,
            or_(
                connection.scope == "global",
                connection.created_by == actor_id,
            ),
        )
    )
    local_visible = and_(
        location.kind.in_(("filesystem", "agent")),
        or_(
            location.config["scope"].astext == "global",
            cast(location.config["use_user_ids"], JSONB).contains([actor_id_str]),
        ),
    )
    return exists(
        select(literal(1))
        .select_from(location)
        .join(actor, actor.id == actor_id)
        .where(
            location.id == location_id_col,
            actor.is_active.is_(True),
            or_(
                actor.role == "super_admin",
                connection_visible,
                local_visible,
            ),
        )
    )


def dataset_source_visible_clause(actor_id, source_id_col):
    source = aliased(DatasetSource)
    dataset = aliased(Dataset)
    actor = aliased(User)
    dataset_owned = exists(
        select(literal(1)).where(
            dataset.id == source.dataset_id,
            dataset.created_by == actor_id,
        )
    )
    return exists(
        select(literal(1))
        .select_from(source)
        .join(actor, actor.id == actor_id)
        .where(
            source.id == source_id_col,
            actor.is_active.is_(True),
            or_(
                actor.role == "super_admin",
                and_(
                    actor.role == "project_admin",
                    dataset_owned,
                    _dataset_location_visible_clause(actor_id, source.location_id),
                ),
            ),
        )
    )


def _dataset_quality_run_visible_clause(actor_id, run_id_expr):
    quality_run = aliased(DatasetQualityRun)
    quality_result = aliased(DatasetQualityResult)
    dataset = aliased(Dataset)
    actor = aliased(User)
    dataset_manageable = exists(
        select(literal(1))
        .select_from(dataset)
        .join(actor, actor.id == actor_id)
        .where(
            dataset.id == quality_run.dataset_id,
            actor.is_active.is_(True),
            or_(
                actor.role == "super_admin",
                and_(
                    actor.role == "project_admin",
                    dataset.created_by == actor_id,
                ),
            ),
        )
    )
    hidden_source_exists = exists(
        select(literal(1)).where(
            quality_result.run_id == quality_run.id,
            quality_result.source_id.is_not(None),
            ~dataset_source_visible_clause(actor_id, quality_result.source_id),
        )
    )
    return exists(
        select(literal(1)).where(
            quality_run.id == run_id_expr,
            dataset_manageable,
            ~hidden_source_exists,
        )
    )


def dataset_job_visible_clause(actor_id, job_model=AsyncJob):
    scan_visible = exists(
        select(literal(1))
        .select_from(DatasetScanRun)
        .join(DatasetSource, DatasetSource.id == DatasetScanRun.source_id)
        .where(
            or_(
                DatasetScanRun.async_job_id == job_model.id,
                cast(DatasetScanRun.id, String) == job_model.payload["run_id"].astext,
            ),
            dataset_source_visible_clause(actor_id, DatasetSource.id),
        )
    )
    registration_visible = exists(
        select(literal(1))
        .select_from(DatasetRegistrationRun)
        .join(DatasetSource, DatasetSource.id == DatasetRegistrationRun.source_id)
        .where(
            or_(
                DatasetRegistrationRun.async_job_id == job_model.id,
                cast(DatasetRegistrationRun.id, String)
                == job_model.payload["registration_id"].astext,
            ),
            dataset_source_visible_clause(actor_id, DatasetSource.id),
        )
    )
    run_id_text = job_model.payload["run_id"].astext
    run_uuid = case(
        (
            and_(run_id_text.is_not(None), run_id_text.op("~")(_UUID_REGEX)),
            cast(run_id_text, UUID(as_uuid=True)),
        ),
        else_=None,
    )
    quality_visible = and_(
        run_uuid.is_not(None),
        _dataset_quality_run_visible_clause(actor_id, run_uuid),
    )
    batch_id_text = job_model.payload["batch_id"].astext
    batch_uuid = case(
        (
            and_(batch_id_text.is_not(None), batch_id_text.op("~")(_UUID_REGEX)),
            cast(batch_id_text, UUID(as_uuid=True)),
        ),
        else_=None,
    )
    review_run_id = (
        select(DatasetQualityReviewBatch.quality_run_id)
        .where(DatasetQualityReviewBatch.id == batch_uuid)
        .scalar_subquery()
    )
    quality_review_visible = and_(
        batch_uuid.is_not(None),
        _dataset_quality_run_visible_clause(actor_id, review_run_id),
    )
    return or_(
        and_(job_model.kind == "dataset_scan", scan_visible),
        and_(job_model.kind == "dataset_registration", registration_visible),
        and_(job_model.kind == "dataset_quality", quality_visible),
        and_(job_model.kind == "dataset_quality_review", quality_review_visible),
    )


def _directory_job_ids_subquery(actor_id, location_id):
    visible_sources = (
        select(DatasetSource.id)
        .where(
            DatasetSource.location_id == location_id,
            dataset_source_visible_clause(actor_id, DatasetSource.id),
        )
        .cte("visible_directory_sources")
    )
    scan_runs = select(
        literal("dataset_scan").label("kind"),
        cast(DatasetScanRun.id, String).label("run_id"),
        DatasetScanRun.async_job_id.label("async_job_id"),
    ).where(DatasetScanRun.source_id.in_(select(visible_sources.c.id)))
    registration_runs = select(
        literal("dataset_registration").label("kind"),
        cast(DatasetRegistrationRun.id, String).label("run_id"),
        DatasetRegistrationRun.async_job_id.label("async_job_id"),
    ).where(DatasetRegistrationRun.source_id.in_(select(visible_sources.c.id)))
    visible_runs = scan_runs.union_all(registration_runs).cte("visible_directory_runs")
    by_job_id = (
        select(AsyncJob.id.label("id"))
        .select_from(visible_runs)
        .join(
            AsyncJob,
            and_(
                AsyncJob.id == visible_runs.c.async_job_id,
                AsyncJob.kind == visible_runs.c.kind,
            ),
        )
    )
    by_scan_payload = (
        select(AsyncJob.id.label("id"))
        .select_from(visible_runs)
        .join(
            AsyncJob,
            and_(
                AsyncJob.kind == "dataset_scan",
                AsyncJob.payload["run_id"].astext == visible_runs.c.run_id,
            ),
        )
        .where(visible_runs.c.kind == "dataset_scan")
    )
    by_registration_payload = (
        select(AsyncJob.id.label("id"))
        .select_from(visible_runs)
        .join(
            AsyncJob,
            and_(
                AsyncJob.kind == "dataset_registration",
                AsyncJob.payload["registration_id"].astext == visible_runs.c.run_id,
            ),
        )
        .where(visible_runs.c.kind == "dataset_registration")
    )
    return union(by_job_id, by_scan_payload, by_registration_payload).subquery(
        "visible_directory_job_ids"
    )


def _snapshot_uses_deployment_clause(snapshot_id_expr, deployment_id_str: str):
    snapshot = aliased(PredictionExecutionSnapshot)
    return exists(
        select(literal(1)).where(
            snapshot.id == snapshot_id_expr,
            snapshot.payload.contains(
                {"stages": [{"frozen_model_ref": {"deployment_id": deployment_id_str}}]}
            ),
        )
    )


class JobsDomainQueryPostgresData:
    def __init__(self, db):
        self.db = db

    async def lock_cross_frame_singleflight(self, actor_id, singleflight_key):
        lock_key = f"aap:cross-frame-singleflight:{actor_id}:{singleflight_key}"
        await self.db.execute(
            select(func.pg_advisory_xact_lock(func.hashtextextended(lock_key, 0)))
        )

    async def active_cross_frame_job(self, actor_id, singleflight_key):
        result = await self.db.execute(
            select(AsyncJob)
            .where(
                AsyncJob.kind.in_(("point_cloud_cross_frame", "scene_cross_frame")),
                AsyncJob.user_id == actor_id,
                AsyncJob.status.in_(("pending", "running")),
                AsyncJob.payload["singleflight_key"].astext == singleflight_key,
            )
            .order_by(AsyncJob.created_at.desc())
            .limit(1)
        )
        return result.scalar_one_or_none()

    async def cross_frame_page(self, actor_id, scene_id, limit):
        if limit is None or limit < 1 or limit > 50:
            raise ValueError("invalid cross-frame page limit")
        result = await self.db.execute(
            select(AsyncJob)
            .where(
                AsyncJob.kind.in_(("point_cloud_cross_frame", "scene_cross_frame")),
                AsyncJob.user_id == actor_id,
                AsyncJob.payload["scene_id"].astext == scene_id,
            )
            .order_by(AsyncJob.created_at.desc())
            .limit(limit)
        )
        return list(result.scalars())

    async def cross_frame_count(self, actor_id, scene_id):
        result = await self.db.execute(
            select(func.count())
            .select_from(AsyncJob)
            .where(
                AsyncJob.kind.in_(("point_cloud_cross_frame", "scene_cross_frame")),
                AsyncJob.user_id == actor_id,
                AsyncJob.payload["scene_id"].astext == scene_id,
            )
        )
        return result.scalar_one()

    async def latest_batch_prediction_times(self, project_ids):
        if not project_ids:
            return []
        result = await self.db.execute(
            select(
                AsyncJob.project_id,
                func.max(AsyncJob.created_at).label("latest_created_at"),
            )
            .where(
                AsyncJob.kind == "batch_predict",
                AsyncJob.project_id.in_(project_ids),
            )
            .group_by(AsyncJob.project_id)
        )
        return result.all()

    async def frozen_deployment_usage(
        self, request: FrozenDeploymentUsageRequest
    ) -> FrozenDeploymentUsage:
        """Read deployment usage counts in the caller's fenced transaction."""
        deployment_id_str = str(request.deployment_id)
        model_version_id_str = str(request.model_version_id)
        active_jobs_count = await self.db.scalar(
            select(func.count())
            .select_from(AsyncJob)
            .where(
                AsyncJob.status.in_(("pending", "running")),
                or_(
                    AsyncJob.payload.contains(
                        {"frozen_model_ref": {"deployment_id": deployment_id_str}}
                    ),
                    and_(
                        AsyncJob.execution_snapshot_id.is_not(None),
                        _snapshot_uses_deployment_clause(
                            AsyncJob.execution_snapshot_id, deployment_id_str
                        ),
                    ),
                ),
            )
        )
        extra_snapshot_text = FailedPrediction.extra["execution_snapshot"]["id"].astext
        extra_snapshot_uuid = case(
            (
                and_(
                    extra_snapshot_text.is_not(None),
                    extra_snapshot_text.op("~")(_UUID_REGEX),
                ),
                cast(extra_snapshot_text, UUID(as_uuid=True)),
            ),
            else_=None,
        )
        retryable_failures_count = await self.db.scalar(
            select(func.count())
            .select_from(FailedPrediction)
            .where(
                FailedPrediction.dismissed_at.is_(None),
                or_(
                    FailedPrediction.extra.contains(
                        {
                            "request_context": {
                                "frozen_model_ref": {"deployment_id": deployment_id_str}
                            }
                        }
                    ),
                    and_(
                        FailedPrediction.execution_snapshot_id.is_not(None),
                        _snapshot_uses_deployment_clause(
                            FailedPrediction.execution_snapshot_id, deployment_id_str
                        ),
                    ),
                    and_(
                        extra_snapshot_uuid.is_not(None),
                        _snapshot_uses_deployment_clause(
                            extra_snapshot_uuid, deployment_id_str
                        ),
                    ),
                    and_(
                        FailedPrediction.ml_backend_id == request.registry_id,
                        or_(
                            FailedPrediction.extra["request_context"][
                                "frozen_model_ref"
                            ]["model_version_id"].astext
                            == model_version_id_str,
                            FailedPrediction.model_version
                            == f"trained:{model_version_id_str}",
                        ),
                    ),
                ),
            )
        )
        return FrozenDeploymentUsage(
            active_jobs=int(active_jobs_count or 0),
            retryable_failures=int(retryable_failures_count or 0),
        )

    async def lock_action_idempotency(self, *, action, project_id, actor_id, key):
        lock_key = (
            f"aap:data-manager:{action if action is not None else 'None'}:"
            f"{project_id if project_id is not None else 'None'}:"
            f"{actor_id if actor_id is not None else 'None'}:"
            f"{key if key is not None else 'None'}"
        )
        await self.db.execute(
            select(func.pg_advisory_xact_lock(func.hashtextextended(lock_key, 0)))
        )

    async def find_action_idempotent_job(self, *, kind, project_id, actor_id, key):
        conditions = [
            AsyncJob.kind.is_(None) if kind is None else AsyncJob.kind == kind,
            AsyncJob.project_id.is_(None)
            if project_id is None
            else AsyncJob.project_id == project_id,
            AsyncJob.user_id.is_(None)
            if actor_id is None
            else AsyncJob.user_id == actor_id,
            AsyncJob.payload["data_manager_idempotency_key"].astext.is_(None)
            if key is None
            else AsyncJob.payload["data_manager_idempotency_key"].astext == key,
        ]
        return await self.db.scalar(
            select(AsyncJob)
            .where(*conditions)
            .order_by(AsyncJob.created_at.desc(), AsyncJob.id.desc())
            .with_for_update()
        )

    async def dataset_job_visible(self, actor_id, job_id):
        if actor_id is None or job_id is None:
            return False
        return bool(
            await self.db.scalar(
                select(
                    exists(
                        select(literal(1)).where(
                            AsyncJob.id == job_id,
                            dataset_job_visible_clause(actor_id, AsyncJob),
                        )
                    )
                )
            )
        )

    async def directory_job_page(self, actor_id, location_id, limit, offset):
        if (
            actor_id is None
            or location_id is None
            or limit is None
            or limit < 1
            or limit > 200
            or offset is None
            or offset < 0
        ):
            return []
        visible_ids = _directory_job_ids_subquery(actor_id, location_id)
        rows = await self.db.execute(
            select(
                AsyncJob.id,
                AsyncJob.kind,
                AsyncJob.status,
                AsyncJob.created_at,
                AsyncJob.completed_at,
            )
            .select_from(visible_ids)
            .join(AsyncJob, AsyncJob.id == visible_ids.c.id)
            .order_by(AsyncJob.created_at.desc(), AsyncJob.id)
            .limit(limit)
            .offset(offset)
        )
        return list(rows.mappings())

    async def directory_job_page_cursor(
        self, actor_id, location_id, limit, *, after_created_at=None, after_id=None
    ):
        if (
            actor_id is None
            or location_id is None
            or limit is None
            or limit < 1
            or limit > 200
        ):
            return []
        visible_ids = _directory_job_ids_subquery(actor_id, location_id)
        stmt = (
            select(
                AsyncJob.id,
                AsyncJob.kind,
                AsyncJob.status,
                AsyncJob.created_at,
                AsyncJob.completed_at,
            )
            .select_from(visible_ids)
            .join(AsyncJob, AsyncJob.id == visible_ids.c.id)
        )
        if after_created_at is not None:
            stmt = stmt.where(
                tuple_(AsyncJob.created_at, AsyncJob.id)
                < tuple_(after_created_at, after_id)
            )
        rows = await self.db.execute(
            stmt.order_by(AsyncJob.created_at.desc(), AsyncJob.id.desc()).limit(
                limit + 1
            )
        )
        return list(rows.mappings())

    async def directory_job_total(self, actor_id, location_id):
        if actor_id is None or location_id is None:
            return 0
        visible_ids = _directory_job_ids_subquery(actor_id, location_id)
        return await self.db.scalar(select(func.count()).select_from(visible_ids))
