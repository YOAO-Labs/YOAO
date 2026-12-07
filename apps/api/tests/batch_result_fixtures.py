"""Stage real batch jobs, member leases and result payloads for reset tests."""

from __future__ import annotations

import hashlib
import json
import uuid
from dataclasses import asdict

from app.db.models.async_job import AsyncJob
from app.services.labeling_write_scope import capture_labeling_write_scope
from sqlalchemy import text

from tests.factory import create_project, create_task

SCHEMA = "aap-preannotation-results/v1"


async def _native(db, schema: str, operation: str, payload: dict):
    result = await db.execute(
        text(f"SELECT {schema}.{operation}(CAST(:payload AS jsonb))"),
        {"payload": json.dumps(payload, separators=(",", ":"), default=str)},
    )
    reply = result.scalar_one()
    return json.loads(reply) if isinstance(reply, str) else reply


def _assert_ok(reply: dict) -> dict:
    assert reply["schema"] == SCHEMA, reply
    assert reply["ok"] is True, reply
    return reply["data"]


def _scope_json(scope) -> dict:
    return {
        key: str(value) if isinstance(value, uuid.UUID) else value
        for key, value in asdict(scope).items()
    }


def _lease_scope(lease: dict) -> dict:
    return {
        "job_id": lease["job_id"],
        "actor_id": lease["actor_id"],
        "project_id": lease["project_id"],
        "request_digest": lease["request_digest"],
        "generation": lease["generation"],
        "lease_token": lease["lease_token"],
    }


def _bundle_digest(
    job_id: str, ordinal: int, request_digest: str, stage: str, bodies: list[bytes]
):
    head = (
        SCHEMA.encode()
        + b"\x00"
        + stage.encode()
        + b"\x00"
        + uuid.UUID(job_id).bytes
        + ordinal.to_bytes(8, "big", signed=True)
        + len(bodies).to_bytes(8, "big", signed=True)
        + bytes.fromhex(request_digest)
    )
    state = hashlib.sha256(head).digest()
    digests = [hashlib.sha256(body).digest() for body in bodies]
    for index, digest in enumerate(digests):
        state = hashlib.sha256(
            state + index.to_bytes(8, "big", signed=True) + digest
        ).digest()
    return state.hex(), [digest.hex() for digest in digests]


def _request_body(
    *,
    task_id: uuid.UUID,
    project_id: uuid.UUID,
    write_scope: dict,
    result: list[dict],
    pipeline_extra=None,
):
    return {
        "task_id": str(task_id),
        "project_id": str(project_id),
        "ml_backend_id": None,
        "ml_backend_pool_id": None,
        "model_version": None,
        "score": None,
        "result": result,
        "write_scope": write_scope,
        "inference_time_ms": None,
        "token_meta": None,
        "source": "ml_backend",
        "pipeline_extra": pipeline_extra,
        "model_provenance": None,
        "accepted_input_job_id": None,
        "accepted_video_input": None,
    }


async def _world(db, actor, *, member_count: int = 1, predict_mode: str = "append"):
    project = await create_project(db, owner_id=actor.id)
    tasks = [await create_task(db, project_id=project.id) for _ in range(member_count)]
    job_id = uuid.uuid4()
    request_digest = "a" * 64
    db.add(
        AsyncJob(
            id=job_id,
            kind="batch_predict",
            project_id=project.id,
            user_id=actor.id,
            status="pending",
            celery_task_id=str(job_id),
            payload={
                "execution_scope": "bulk",
                "predict_mode": predict_mode,
                "cancel_requested": False,
            },
            result={},
        )
    )
    await db.flush()
    base_scope = {
        "job_id": str(job_id),
        "actor_id": str(actor.id),
        "project_id": str(project.id),
        "request_digest": request_digest,
    }
    claimed = _assert_ok(
        await _native(
            db,
            "yoao_jobs_v1",
            "claim_batch_result_execution",
            base_scope
            | {
                "worker_id": str(uuid.uuid4()),
                "execution_id": None,
                "lease_seconds": 120,
            },
        )
    )
    lease = claimed["lease"]
    lease_scope = _lease_scope(lease)
    members = []
    scopes = []
    for index, task in enumerate(tasks, start=1):
        write_scope = _scope_json(
            capture_labeling_write_scope(
                task,
                actor_id=actor.id,
                actor_known=True,
                operation="preannotation",
                execution_scope="bulk",
                execution_scope_known=True,
                job_id=job_id,
                job_id_known=True,
            )
        )
        scopes.append(write_scope)
        members.append(
            {
                "ordinal": index,
                "task_id": str(task.id),
                "write_scope": write_scope,
                "manifest_member": None,
            }
        )
    staged = None
    for after in range(0, len(members), 100):
        page = members[after : after + 100]
        complete = after + len(page) == len(members) and len(page) < 100
        staged = _assert_ok(
            await _native(
                db,
                "yoao_jobs_v1",
                "stage_batch_result_members",
                lease_scope
                | {
                    "after_ordinal": after,
                    "members": page,
                    "complete": complete,
                },
            )
        )
    if len(members) % 100 == 0:
        staged = _assert_ok(
            await _native(
                db,
                "yoao_jobs_v1",
                "stage_batch_result_members",
                lease_scope
                | {
                    "after_ordinal": len(members),
                    "members": [],
                    "complete": True,
                },
            )
        )
    assert staged is not None
    assert staged["progress"]["selection_cursor"] == member_count
    started = _assert_ok(
        await _native(db, "yoao_jobs_v1", "start_batch_result_execution", lease_scope)
    )
    assert started["progress"]["next_ordinal"] == 1
    return project, tasks, job_id, base_scope, lease_scope, scopes


async def _start_member(db, lease_scope, ordinal: int):
    return _assert_ok(
        await _native(
            db,
            "yoao_jobs_v1",
            "start_batch_result_member",
            lease_scope | {"ordinal": ordinal},
        )
    )
