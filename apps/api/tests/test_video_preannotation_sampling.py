"""Exercise frame admission, native manifest replay and worker preparation."""

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import UUID, uuid4

from yoao_media_video_inputs import digests, execution as c

from app.db.models.async_job import AsyncJob
from app.db.models.dataset import DatasetItem
from app.db.models.ml_backend_registry import ProjectMLBackendPool
from app.workers import tasks as worker
from tests.conftest import create_registry_with_pool
from tests.video_input_fixtures import _call, _finish_video_plan, _seed_video_task


async def test_frame_preannotation_freezes_each_videos_step(
    db_session, httpx_client, super_admin, monkeypatch
):
    db = db_session
    actor = super_admin[0].id
    project = None
    expected = {}
    for fps, step in [(30, 6), (60, 12), (None, 1), (12.5, 2)]:
        _, project, _, item_id, task_id = await _seed_video_task(
            db, owner_id=actor, project=project
        )
        item = await db.get(DatasetItem, item_id)
        item.metadata_ = {"video": {"fps": fps}}
        expected[task_id] = step
    project.data_type = "video"
    project.video_sampling = {"mode": "fps", "target_fps": 5}
    backend, pool = await create_registry_with_pool(
        db,
        enabled_pool=True,
        is_interactive=False,
        last_checked_at=datetime.now(timezone.utc),
        health_meta={"capabilities": {}},
    )
    db.add(ProjectMLBackendPool(project_id=project.id, pool_id=pool.id, enabled=True))
    project.ml_backend_pool_id = pool.id
    await db.flush()
    dispatch = Mock(side_effect=lambda **kw: SimpleNamespace(id=kw["task_id"]))
    monkeypatch.setattr(worker.batch_predict, "apply_async", dispatch)
    response = await httpx_client.post(
        f"/api/v1/projects/{project.id}/preannotate",
        headers={"Authorization": f"Bearer {super_admin[1]}"},
        json={
            "task_ids": [str(task_id) for task_id in expected],
            "pipeline_stages": [
                {
                    "stage": 0,
                    "ml_backend_id": str(backend.id),
                    "model_id": "detect",
                    "source": {"execution_unit": "frame"},
                }
            ],
        },
    )
    assert response.status_code == 200, response.text
    job = await db.get(AsyncJob, UUID(response.json()["job_id"]))
    scope = dict(job_id=job.id, actor_id=actor, project_id=project.id)
    digest = job.payload["accepted_video_selection_digest"]
    item.metadata_ = {"video": {"fps": 100}}
    project.video_sampling = {"mode": "step", "frame_step": 7}
    await db.flush()
    replay = await _call(
        db,
        "capture_accepted_video_manifest",
        c.CaptureVideoManifestRequest(
            **scope, selection=job.payload["accepted_video_selection"]
        ),
    )
    assert replay.selection_digest == digest
    page = await _call(
        db,
        "read_accepted_video_manifest_page",
        c.VideoManifestPageRequest(**scope, selection_digest=digest),
    )
    captures = (
        c.CapturedVideoMember(
            ordinal=m.ordinal,
            task=m.task,
            source=m.source,
            error=m.error,
            sampling_step=m.sampling_step,
        )
        for m in page.members
    )
    assert (
        digests.selection_digest(
            c.VideoManifestScope(**scope),
            replay.selection,
            len(expected),
            len(expected),
            captures,
        )
        == digest
    )
    steps = {}
    for member in page.members:
        source = member.source
        receipt = await _call(
            db,
            "prepare_accepted_video_member",
            c.ObserveVideoMemberRequest(
                **scope,
                selection_digest=digest,
                ordinal=member.ordinal,
                task_id=member.task.task_id,
                source_snapshot=source.source_snapshot,
                timetable_revision=source.timetable_revision,
                object_identity={
                    "etag": "origin-etag",
                    "byte_size": 128,
                    "version_id": "origin-v1",
                },
                terminal_error=None,
            ),
        )
        claimed = await _call(
            db,
            "claim_accepted_video_input",
            c.ClaimVideoInputRequest(
                worker_id=uuid4(), input_id=receipt.member.input.input_id
            ),
        )
        plan = await _finish_video_plan(db, claimed.claim, count=25)
        steps[member.task.task_id] = plan.sampling.step
    assert steps == expected
    sealed = await _call(
        db,
        "seal_accepted_video_manifest",
        c.SealVideoManifestRequest(**scope, selection_digest=digest),
    )
    assert sealed.ready_count == len(expected)
