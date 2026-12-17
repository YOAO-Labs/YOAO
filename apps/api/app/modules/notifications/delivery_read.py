"""Pure scope decisions for Notifications' current delivery readers."""

from __future__ import annotations

from collections.abc import Iterable
from typing import Protocol
import uuid

from .publication_contract import PublicationAuthorization, publication_allowed

Pair = tuple[uuid.UUID, uuid.UUID]
DeliveryScope = tuple[bool, uuid.UUID | None, bool]
GLOBAL_ASYNC_JOB_KINDS = frozenset(
    {
        "audit_archive",
        "dataset_import",
        "dataset_scan",
        "dataset_registration",
        "dataset_quality",
        "dataset_quality_review",
        "media_backfill",
        "storage_usage",
        "video_asset_retry",
        "managed_original_verification",
        "managed_original_reclaim",
        "managed_reference_reconciliation",
    }
)
PRIVATE_MIGRATION_JOB_KINDS = frozenset(
    {"storage_migration_inventory", "storage_migration_copy"}
)
PROJECT_SCOPED_ASYNC_JOB_KINDS = frozenset(
    {
        "batch_predict",
        "video_tracker",
        "video_correction",
        "predictions_import",
        "prediction_retry",
        "export",
        "training_dataset",
        "training_run",
        "training_preview",
        "sample_evaluation",
        "active_learning_round",
        "create_tasks",
        "mask_qc",
        "video_track_quality",
        "mask_repair",
        "mask_repair_rollback",
        "mask_format_import",
        "point_cloud_cross_frame",
        "scene_cross_frame",
        "point_cloud_quality",
    }
)
KNOWN_ASYNC_JOB_KINDS = (
    GLOBAL_ASYNC_JOB_KINDS
    | PRIVATE_MIGRATION_JOB_KINDS
    | PROJECT_SCOPED_ASYNC_JOB_KINDS
)
_ACTUAL_TARGET_TYPES = frozenset({"export", "async_job"})


class NotificationDeliveryReadData(Protocol):
    async def job_scopes(
        self, job_ids: set[uuid.UUID]
    ) -> Iterable[tuple[uuid.UUID, uuid.UUID | None, str]]: ...

    async def member_pairs(self, pairs: set[Pair]) -> Iterable[Pair]: ...

    async def reviewer_pairs(self, pairs: set[Pair]) -> Iterable[Pair]: ...

    async def owner_pairs(self, pairs: set[Pair]) -> Iterable[Pair]: ...

    async def super_pairs(self, pairs: set[Pair]) -> Iterable[Pair]: ...

    async def global_super_admins(
        self, user_ids: set[uuid.UUID]
    ) -> Iterable[uuid.UUID]: ...


def notification_project_id(row) -> uuid.UUID | None:
    """Use the existing dict-only payload UUID parser without normalization."""

    payload = row.payload
    if not isinstance(payload, dict):
        return None
    raw = payload.get("project_id")
    if raw is None:
        return None
    try:
        return uuid.UUID(str(raw))
    except (TypeError, ValueError):
        return None


def unrestricted_delivery_indices(rows) -> set[int]:
    """Fail closed after a scope-read failure exactly as the API publisher did."""

    allowed: set[int] = set()
    for index, row in enumerate(rows):
        payload = row.payload if isinstance(row.payload, dict) else {}
        restricted = row.target_type in _ACTUAL_TARGET_TYPES or "project_id" in payload
        if not restricted:
            allowed.add(index)
    return allowed


class NotificationDeliveryReadPolicy:
    """Resolve delivery scope and authorization facts from native owner reads."""

    def __init__(self, data: NotificationDeliveryReadData):
        self.data = data
        self._migration_inventory_rows: dict[int, bool] = {}

    async def resolve_scopes(self, rows) -> list[DeliveryScope]:
        self._migration_inventory_rows = {}
        job_ids = {
            row.target_id for row in rows if row.target_type in _ACTUAL_TARGET_TYPES
        }
        jobs: dict[uuid.UUID, tuple[uuid.UUID | None, str]] = {}
        if job_ids:
            jobs = {
                job_id: (project_id, kind)
                for job_id, project_id, kind in await self.data.job_scopes(job_ids)
            }

        scopes: list[DeliveryScope] = []
        for row in rows:
            payload = row.payload if isinstance(row.payload, dict) else {}
            target_type = row.target_type
            if target_type in _ACTUAL_TARGET_TYPES:
                job = jobs.get(row.target_id)
                if job is not None:
                    job_project, job_kind = job
                elif target_type == "export":
                    job_project = notification_project_id(row)
                    job_kind = "export"
                else:
                    raw_kind = payload.get("kind")
                    if isinstance(raw_kind, str) and raw_kind in KNOWN_ASYNC_JOB_KINDS:
                        job_kind = raw_kind
                        job_project = notification_project_id(row)
                    else:
                        job_kind = None
                        job_project = None
                if target_type == "export":
                    restricted = True
                    export_required = True
                    if job is not None and job_kind != "export":
                        job_project = None
                else:
                    migration_inventory = job_kind in PRIVATE_MIGRATION_JOB_KINDS
                    self._migration_inventory_rows[id(row)] = migration_inventory
                    restricted = (
                        migration_inventory
                        or job_kind is None
                        or job_project is not None
                        or job_kind not in GLOBAL_ASYNC_JOB_KINDS
                    )
                    export_required = job_kind == "export"
                project_id = job_project
            else:
                restricted = "project_id" in payload
                export_required = False
                project_id = notification_project_id(row)
            scopes.append((restricted, project_id, export_required))
        return scopes

    async def blocked_job_indices(
        self, rows, *, include_migration_inventory: bool
    ) -> set[int]:
        """Apply unresolved-job and private-kind fences, not project authorization."""
        scopes = await self.resolve_scopes(rows)
        private_users = {
            row.user_id
            for row in rows
            if self._migration_inventory_rows.get(id(row), False)
        }
        private_supers = (
            set(await self.data.global_super_admins(private_users))
            if include_migration_inventory and private_users
            else set()
        )
        return {
            index
            for index, (row, (restricted, project_id, _)) in enumerate(
                zip(rows, scopes)
            )
            if row.target_type in _ACTUAL_TARGET_TYPES
            and (
                (
                    self._migration_inventory_rows.get(id(row), False)
                    and row.user_id not in private_supers
                )
                or (
                    restricted
                    and project_id is None
                    and not self._migration_inventory_rows.get(id(row), False)
                )
            )
        }

    async def authorization_facts(
        self,
        rows,
        scopes: list[DeliveryScope],
    ) -> list[PublicationAuthorization]:
        pairs = {
            (project_id, row.user_id)
            for row, (restricted, project_id, _export_required) in zip(rows, scopes)
            if restricted and project_id is not None
        }
        member_pairs: set[Pair] = set()
        reviewer_pairs: set[Pair] = set()
        owner_pairs: set[Pair] = set()
        super_pairs: set[Pair] = set()
        if pairs:
            member_pairs = set(await self.data.member_pairs(pairs))
            reviewer_pairs = set(await self.data.reviewer_pairs(pairs))
            owner_pairs = set(await self.data.owner_pairs(pairs))
            super_pairs = set(await self.data.super_pairs(pairs))
        projectless_users = {
            row.user_id
            for row, (restricted, project_id, _export_required) in zip(rows, scopes)
            if restricted
            and project_id is None
            and self._migration_inventory_rows.get(id(row), False)
        }
        projectless_supers = (
            set(await self.data.global_super_admins(projectless_users))
            if projectless_users
            else set()
        )

        facts: list[PublicationAuthorization] = []
        for index, (restricted, project_id, export_required) in enumerate(scopes):
            member = reviewer = owner = super_admin = False
            if restricted and project_id is not None:
                pair = (project_id, rows[index].user_id)
                member = pair in member_pairs
                reviewer = pair in reviewer_pairs
                owner = pair in owner_pairs
                super_admin = pair in super_pairs
            elif (
                restricted
                and project_id is None
                and self._migration_inventory_rows.get(id(rows[index]), False)
            ):
                super_admin = rows[index].user_id in projectless_supers
            facts.append(
                PublicationAuthorization(
                    restricted=restricted,
                    project_id=project_id,
                    export_required=export_required,
                    member=member,
                    reviewer=reviewer,
                    owner=owner,
                    super_admin=super_admin,
                )
            )
        return facts

    async def allowed_indices(
        self,
        rows,
        scopes: list[DeliveryScope],
    ) -> set[int]:
        facts = await self.authorization_facts(rows, scopes)
        return {
            index
            for index, authorization in enumerate(facts)
            if publication_allowed(authorization)
        }
