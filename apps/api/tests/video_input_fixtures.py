"""Build real task, frame-plan and tracker-input records for integration tests."""

from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone

import pytest
from app.db.models.async_job import AsyncJob
from app.db.models.dataset import Dataset, DatasetItem
from app.db.models.task import Task
from app.db.models.user import User
from app.db.models.video_tracker_job import VideoTrackerJob
from sqlalchemy import text
from yoao_media_video_inputs import execution as c
from yoao_media_video_inputs import values as v

from tests.factory import create_project


async def _seed_actor(db_session, *, role: str = "super_admin", active: bool = True):
    actor_id = uuid.uuid4()
    suffix = actor_id.hex
    database = await db_session.scalar(text("SELECT current_database()"))
    if not database or not database.endswith("_test"):
        pytest.fail("refusing to seed Assets catalog data outside the test database")
    db_session.add(
        User(
            id=actor_id,
            email=f"assets-catalog-{suffix}@example.test",
            name="Assets catalog test actor",
            password_hash="test-only",
            role=role,
            is_active=active,
        )
    )
    await db_session.flush()
    return actor_id


async def _seed_dataset(
    db_session,
    *,
    actor_id: uuid.UUID,
    name: str = "catalog fixture",
    data_type: str = "image",
    file_count: int = 0,
    metadata: dict | None = None,
    dataset_id: uuid.UUID | None = None,
    created_at=None,
) -> uuid.UUID:
    dataset_id = dataset_id or uuid.uuid4()
    suffix = dataset_id.hex[:12]
    dataset = Dataset(
        id=dataset_id,
        display_id=f"DC{suffix}",
        name=name,
        description="catalog description",
        data_type=data_type,
        is_temporal=False,
        file_count=file_count,
        created_by=actor_id,
        metadata_=metadata or {},
    )
    if created_at is not None:
        dataset.created_at = created_at
    db_session.add(dataset)
    await db_session.flush()
    return dataset_id


def _reply(value):
    return json.loads(value) if isinstance(value, str) else value


async def _seed_video_task(
    db,
    *,
    owner_id: uuid.UUID | None = None,
    project=None,
    file_type: str = "video",
    linked: bool = True,
    status: str = "pending",
):
    owner_id = owner_id or await _seed_actor(db)
    project = project or await create_project(
        db, owner_id=owner_id, type_key="video-track"
    )
    dataset_id = await _seed_dataset(db, actor_id=owner_id, data_type="video")
    item_id = uuid.uuid4() if linked else None
    if item_id is not None:
        db.add(
            DatasetItem(
                id=item_id,
                dataset_id=dataset_id,
                file_name="source.mp4",
                file_path=f"source/{uuid.uuid4()}.mp4",
                file_type=file_type,
                file_size=128,
                content_hash="a" * 64,
                metadata_={},
            )
        )
    task_id = uuid.uuid4()
    db.add(
        Task(
            id=task_id,
            project_id=project.id,
            dataset_item_id=item_id,
            display_id=f"T-VIDEO-{task_id.hex[:12]}",
            file_name="source.mp4",
            file_path=f"task-source/{task_id}.mp4",
            file_type=file_type,
            status=status,
        )
    )
    await db.flush()
    return owner_id, project, dataset_id, item_id, task_id


def _selection(*, task_ids=None, execution_scope="bulk", batch_id=None, sampling=None):
    return {
        "batch_id": str(batch_id) if batch_id is not None else None,
        "task_ids": task_ids,
        "predict_mode": "skip_predicted",
        "execution_scope": execution_scope,
        "sampling": sampling
        or {"max_frames": 48, "step": 1, "width": 1280, "format": "jpeg"},
    }


def _job_payload(job_id, selection, *, digest=None, **extra):
    payload = {
        "batch_id": selection["batch_id"],
        "execution_scope": selection["execution_scope"],
        "execution_unit": "frame",
        "accepted_video_inputs_protocol": "aap-assets-video-inputs/v1",
        "accepted_video_manifest_id": str(job_id),
        "accepted_video_selection": selection,
    }
    if digest is not None:
        payload["accepted_video_selection_digest"] = digest
    if selection["task_ids"] is not None:
        payload["task_ids"] = selection["task_ids"]
        payload["scope"] = {"task_ids": selection["task_ids"]}
    payload.update(extra)
    return payload


async def _seed_video_job(
    db,
    *,
    actor_id,
    project_id,
    selection,
    payload=None,
    status="pending",
    job_id=None,
    celery_task_id=None,
):
    job_id = job_id or uuid.uuid4()
    db.add(
        AsyncJob(
            id=job_id,
            kind="batch_predict",
            project_id=project_id,
            user_id=actor_id,
            status=status,
            celery_task_id=celery_task_id or str(job_id),
            payload=payload if payload is not None else _job_payload(job_id, selection),
            result={},
            started_at=(datetime.now(timezone.utc) if (status) == "running" else None),
            completed_at=(
                datetime.now(timezone.utc)
                if (status) in ("completed", "failed", "cancelled")
                else None
            ),
        )
    )
    await db.flush()
    return job_id


async def _call(db, operation, request):
    definition = c.OPERATIONS[operation]
    arguments = ",".join(
        f"CAST(:{name} AS {kind})"
        for name, kind in zip(definition.arguments, definition.sql_types, strict=True)
    )
    params = request.model_dump(mode="json")
    for name, kind in zip(definition.arguments, definition.sql_types, strict=True):
        if kind == "jsonb" and params[name] is not None:
            params[name] = json.dumps(params[name], ensure_ascii=False)
    raw = await db.scalar(
        text(f"SELECT yoao_assets_v1.{operation}({arguments})"), params
    )
    return c.parse_native(operation, request, raw)


_SCHEMA = "aap-assets-video-input-execution/v1"


_CAPTURE = text(
    "SELECT yoao_assets_v1.capture_accepted_video_manifest(CAST(:job AS uuid),"
    "CAST(:actor AS uuid),CAST(:project AS uuid),CAST(:selection AS jsonb))"
)


_PAGE = text(
    "SELECT yoao_assets_v1.read_accepted_video_manifest_page(CAST(:job AS uuid),"
    "CAST(:actor AS uuid),CAST(:project AS uuid),CAST(:selection_digest AS text),"
    "CAST(:sealed_digest AS text),CAST(:cursor AS bigint),CAST(:page_size AS integer))"
)


_PREPARE = text(
    "SELECT yoao_assets_v1.prepare_accepted_video_member(CAST(:job AS uuid),"
    "CAST(:actor AS uuid),CAST(:project AS uuid),CAST(:selection_digest AS text),"
    "CAST(:ordinal AS bigint),CAST(:task AS uuid),CAST(:source_snapshot AS text),"
    "CAST(:timetable_revision AS bigint),CAST(:object_identity AS jsonb),CAST(:terminal_error AS text))"
)


_CLAIM_INPUT = text(
    "SELECT yoao_assets_v1.claim_accepted_video_input(CAST(:worker AS uuid),"
    "CAST(:input AS uuid),CAST(:lease_seconds AS integer))"
)


def _video_data(value: object) -> dict:
    reply = _reply(value)
    assert reply.get("schema") == _SCHEMA, reply
    assert reply.get("ok") is True, reply.get("error")
    assert set(reply) == {"schema", "ok", "data"}
    return reply["data"]


async def _seed_prepared_video_input(db):
    actor, project, _, item_id, task_id = await _seed_video_task(db)
    identity = {"etag": "origin-etag", "byte_size": 128, "version_id": "origin-v1"}
    await db.execute(
        text(
            "UPDATE public.dataset_items SET media_source_generation=1,"
            "media_timetable_revision=0,media_object_identity=CAST(:identity AS jsonb),"
            "media_source_drifted=false,file_size=128 WHERE id=:item"
        ),
        {"identity": json.dumps(identity), "item": item_id},
    )
    selection = _selection(task_ids=[str(task_id)])
    job_id = await _seed_video_job(
        db, actor_id=actor, project_id=project.id, selection=selection
    )
    header = _video_data(
        await db.scalar(
            _CAPTURE,
            {
                "job": job_id,
                "actor": actor,
                "project": project.id,
                "selection": json.dumps(selection),
            },
        )
    )
    await db.execute(
        text(
            "UPDATE public.async_jobs SET payload=pg_catalog.jsonb_set(payload,"
            "'{accepted_video_selection_digest}',pg_catalog.to_jsonb(CAST(:digest AS text)),true) "
            "WHERE id=:job"
        ),
        {"digest": header["selection_digest"], "job": job_id},
    )
    page = _video_data(
        await db.scalar(
            _PAGE,
            {
                "job": job_id,
                "actor": actor,
                "project": project.id,
                "selection_digest": header["selection_digest"],
                "sealed_digest": None,
                "cursor": 0,
                "page_size": 10,
            },
        )
    )
    member = page["members"][0]
    prepared = _video_data(
        await db.scalar(
            _PREPARE,
            {
                "job": job_id,
                "actor": actor,
                "project": project.id,
                "selection_digest": header["selection_digest"],
                "ordinal": member["ordinal"],
                "task": task_id,
                "source_snapshot": member["source"]["source_snapshot"],
                "timetable_revision": member["source"]["timetable_revision"],
                "object_identity": json.dumps(member["source"]["object_identity"]),
                "terminal_error": None,
            },
        )
    )
    assert prepared["member"]["state"] == "preparing"
    input_id = prepared["member"]["input"]["input_id"]
    claim = _video_data(
        await db.scalar(
            _CLAIM_INPUT,
            {"worker": uuid.uuid4(), "input": input_id, "lease_seconds": 600},
        )
    )["claim"]
    assert claim is not None
    return actor, project, job_id, selection, header, input_id, claim


async def _ready_plan(db, count=4):
    (
        actor,
        project,
        job,
        selection,
        header,
        input_id,
        raw,
    ) = await _seed_prepared_video_input(db)
    plan = await _finish_video_plan(db, c.VideoInputClaim.model_validate(raw), count)
    await _call(
        db,
        "seal_accepted_video_manifest",
        c.SealVideoManifestRequest(
            job_id=job,
            actor_id=actor,
            project_id=project.id,
            selection_digest=header["selection_digest"],
        ),
    )
    return actor, project.id, plan


async def _finish_video_plan(db, claim, count):
    record = claim.input
    source = v.FrozenVideoInput(
        input_id=record.input_id,
        job_id=record.job_id,
        actor_id=record.actor_id,
        task=record.task,
        source=record.source,
        blob={
            "key": claim.blob_key,
            "version_id": "original-retained-v1",
            "etag": "retained-etag",
            "byte_size": 128,
            "sha256": "a" * 64,
        },
        video={
            "frame_count": count,
            "width": 640,
            "height": 360,
            "duration_ms": 1000,
            "video_stream": 0,
        },
        created_at=record.created_at,
    )
    entries = tuple(
        v.FrameTimeEntry(
            ordinal=i, frame_index=index, pts_ms=index * 10, is_keyframe=i == 1
        )
        for i, index in enumerate(range(0, count, record.sampling.step), start=1)
        if i <= record.sampling.max_frames
    )
    plan = v.FrozenFramePlan.from_entries(source, record.sampling, entries)
    lease = {
        "input_id": record.input_id,
        "generation": claim.generation,
        "lease_token": claim.lease_token,
    }
    await _call(
        db,
        "stage_accepted_video_times",
        c.StageVideoTimesRequest(**lease, cursor=0, entries=entries),
    )
    await _call(
        db, "finish_accepted_video_input", c.FinishVideoInputRequest(**lease, plan=plan)
    )
    return plan


async def _seed_tracker_job(db, *, status="queued", started_at=None, prompt=None):
    actor, project, _, item, task = await _seed_video_task(db)
    job = VideoTrackerJob(
        task_id=task,
        dataset_item_id=item,
        created_by=actor,
        status=status,
        model_key="mock_bbox",
        direction="forward",
        from_frame=0,
        to_frame=5,
        prompt=prompt
        if prompt is not None
        else {
            "text": "person",
            "seeds": [],
            "correction": {"routing": {"execution_backend_id": "local-a"}},
        },
        event_channel=f"tracker-input-test:{uuid.uuid4()}",
        started_at=started_at,
    )
    db.add(job)
    await db.flush()
    return actor, project, item, task, job


async def _seed_claimable_input(db, actor_id, project_id, item_id, task_id, job_id):
    request_digest = "a" * 64
    prompt_digest = "b" * 64
    scope = {
        "tracker_job_id": str(job_id),
        "origin_actor_id": str(actor_id),
        "request_digest": request_digest,
        "prompt_digest": prompt_digest,
        "task": {
            "task_id": str(task_id),
            "project_id": str(project_id),
            "dataset_item_id": str(item_id),
        },
    }
    await db.execute(
        text(
            "INSERT INTO public.video_tracker_input_scopes ("
            "tracker_job_id,input_id,task_id,project_id,origin_actor_id,"
            "request_digest,prompt_digest,scope) VALUES ("
            ":job,:input,:task,:project,:actor,:request,:prompt,CAST(:scope AS jsonb))"
        ),
        {
            "job": job_id,
            "input": uuid.uuid4(),
            "task": task_id,
            "project": project_id,
            "actor": actor_id,
            "request": request_digest,
            "prompt": prompt_digest,
            "scope": json.dumps(scope, separators=(",", ":")),
        },
    )
