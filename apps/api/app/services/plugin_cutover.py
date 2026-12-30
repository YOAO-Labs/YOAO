"""Transaction-scoped identity, topology and audit evidence for plugin cutover."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, NamedTuple
from uuid import UUID

from pydantic import BaseModel, ConfigDict
from sqlalchemy import and_, or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession
from yoao.contracts.inference.plugin import PluginInstallationResponse
from yoao.contracts.inference.topology import PoolFacts

from app.db.models.audit_log import AuditLog
from app.services.inference_topology_data import InferenceTopologyData
from app.services.plugin_deploy_operations import PluginDeployJobStore

COMMITTED = "ml_plugin_installation.update_cutover"
ABANDONED = "ml_plugin_installation.abandon_cutover"


def update_job(store: PluginDeployJobStore, job_id: UUID) -> dict[str, Any] | None:
    try:
        job = store.read(f"{job_id}.json")
        store.validate_job(job, str(job_id))
    except (OSError, ValueError, KeyError, TypeError):
        return None
    if job["action"] == "update_inference_plugin" and job["submitted"]:
        return job
    return None


class CutoverIdentity(BaseModel):
    model_config = ConfigDict(extra="forbid")

    job_id: UUID
    previous_installation_id: UUID
    candidate_installation_id: UUID

    def matches(self, record: Mapping[str, Any]) -> bool:
        return (
            record.get("job_id") == str(self.job_id)
            and record.get("previous_installation_id")
            == str(self.previous_installation_id)
            and record.get("candidate_installation_id")
            == str(self.candidate_installation_id)
        )

    def matches_reservation(self, record: object) -> bool:
        return (
            isinstance(record, Mapping)
            and record.get("job_id") == str(self.job_id)
            and record.get("previous_installation_id")
            == str(self.previous_installation_id)
        )

    def pending_job(
        self, store: PluginDeployJobStore, *, candidate_revision: int
    ) -> bool:
        job = self.original_job(store)
        if job is None:
            return False
        result = job.get("result")
        return (
            (job["status"] == "running" or job.get("requires_inspection"))
            and isinstance(result, Mapping)
            and result.get("outcome") in {"switching_routing", "cutover_uncertain"}
            and self.matches(result)
            and result.get("candidate_expected_revision") == candidate_revision
        )

    def original_job(self, store: PluginDeployJobStore) -> dict[str, Any] | None:
        job = update_job(store, self.job_id)
        if job and job["payload"].get("installation_id") == str(
            self.previous_installation_id
        ):
            return job
        return None

    async def change_candidate(
        self, db: AsyncSession, action: str, revision: int
    ) -> bool:
        return await db.scalar(
            text(
                "SELECT yoao_inference_topology_v1.change_plugin_update_candidate("
                ":candidate, :job, :previous, :action, :revision)"
            ),
            {
                "candidate": self.candidate_installation_id,
                "job": self.job_id,
                "previous": self.previous_installation_id,
                "action": action,
                "revision": revision,
            },
        )


async def _try_lock(db: AsyncSession, namespace: str, key: str) -> bool:
    return await db.scalar(
        text(
            "SELECT pg_catalog.pg_try_advisory_xact_lock("
            "pg_catalog.hashtext(:namespace), pg_catalog.hashtext(:key))"
        ),
        {"namespace": namespace, "key": key},
    )


async def lock_identity(db: AsyncSession, identity: CutoverIdentity) -> bool:
    if identity.previous_installation_id == identity.candidate_installation_id:
        return False
    pair = sorted(
        (
            str(identity.previous_installation_id),
            str(identity.candidate_installation_id),
        )
    )
    return await _try_lock(
        db, "yoao_plugin_cutover_job", str(identity.job_id)
    ) and await _try_lock(db, "yoao_plugin_cutover_pair", ":".join(pair))


async def decision(
    db: AsyncSession, identity: CutoverIdentity
) -> tuple[str, dict[str, Any]] | None:
    detail = AuditLog.detail_json
    row = (
        await db.execute(
            select(AuditLog.action, detail)
            .where(
                AuditLog.action.in_((COMMITTED, ABANDONED)),
                AuditLog.status_code == 200,
                or_(
                    detail["job_id"].astext == str(identity.job_id),
                    and_(
                        detail["previous_installation_id"].astext
                        == str(identity.previous_installation_id),
                        detail["candidate_installation_id"].astext
                        == str(identity.candidate_installation_id),
                    ),
                ),
            )
            .order_by(AuditLog.id.desc())
            .limit(1)
        )
    ).first()
    return (row[0], row[1]) if row else None


class Targets(NamedTuple):
    previous: PluginInstallationResponse
    candidate: PluginInstallationResponse
    old_pool: PoolFacts | None
    new_pool: PoolFacts


async def _targets(
    topology: InferenceTopologyData, identity: CutoverIdentity
) -> Targets | None:
    previous = await topology.get_plugin_installation(identity.previous_installation_id)
    candidate = await topology.get_plugin_installation(
        identity.candidate_installation_id
    )
    if previous is None or candidate is None:
        return None
    old_pool = await topology.pool_for_registry(previous.registry_id)
    new_pool = await topology.pool_for_registry(candidate.registry_id)
    if new_pool is None or (
        old_pool is None and previous.installation.status != "retired"
    ):
        return None
    if old_pool and old_pool.id == new_pool.id:
        return None
    return Targets(previous, candidate, old_pool, new_pool)


async def locked_targets(db: AsyncSession, identity: CutoverIdentity) -> Targets | None:
    topology = InferenceTopologyData(db)
    before = await _targets(topology, identity)
    if before is None:
        return None
    pools = (before.old_pool, before.new_pool)
    for pool_id in sorted(str(pool.id) for pool in pools if pool is not None):
        if not await _try_lock(db, "yoao_plugin_pool_cutover", pool_id):
            return None
    after = await _targets(topology, identity)
    if after is None or (after.old_pool, after.new_pool) != pools:
        return None
    return after


async def previous_matches_commit(
    db: AsyncSession, targets: Targets, detail: Mapping[str, Any]
) -> bool:
    current = targets.previous.installation
    status = detail.get("previous_status")
    revision = detail.get("previous_revision")
    if (
        type(revision) is not int
        or revision < 1
        or detail.get("previous_retired") is not (status == "retired")
        or (current.status == "retired" and targets.old_pool is not None)
    ):
        return False
    if (status, revision) == (current.status, current.revision):
        return True

    if current.status != "retired" or not (
        (status == "active" and current.revision == revision + 3)
        or (status == "disabled" and current.revision - revision in (1, 2))
    ):
        return False
    evidence = await InferenceTopologyData(db).get_plugin_installation_evidence(
        current.installation_id
    )
    if not evidence:
        return False
    proof = evidence.get("proof")
    launch = evidence.get("launch")
    return (
        isinstance(proof, Mapping)
        and isinstance(launch, Mapping)
        and launch.get("installation_id") == str(current.installation_id)
        and proof.get("revision") == current.revision - 1
        and all(proof.get(key) == value for key, value in launch.items())
    )


async def project_bindings(db: AsyncSession, pool_id: UUID) -> dict[str, list[str]]:
    rows = await db.execute(
        text(
            "SELECT 'enabled', project_id::text AS pid FROM public.project_ml_backend_pool "
            "WHERE pool_id = CAST(:pool_id AS uuid) AND enabled "
            "UNION ALL SELECT 'primary', id::text AS pid FROM public.projects "
            "WHERE ml_backend_pool_id = CAST(:pool_id AS uuid) ORDER BY pid"
        ),
        {"pool_id": pool_id},
    )
    bindings: dict[str, list[str]] = {"enabled": [], "primary": []}
    for kind, project_id in rows:
        bindings[kind].append(project_id)
    return bindings
