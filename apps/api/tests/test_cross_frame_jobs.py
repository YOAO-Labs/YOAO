"""End-to-end backend tests for cross-frame propagation conflict_policy modes.

Covers M2B SQL boundaries (dataset birth/fence + cross_frame_write_command overwrites),
API creation & retry-failed policy propagation, Celery worker guardrails, redelivery
idempotency, AuditLog provenance, and terminal notification payloads.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
import uuid

import httpx
import pytest
import pytest_asyncio
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.db.models.annotation import Annotation
from app.db.models.annotation_comment import AnnotationComment
from app.db.models.async_job import AsyncJob
from app.db.models.audit_log import AuditLog
from app.db.models.dataset import Dataset, DatasetItem, Scene
from app.db.models.notification import Notification
from app.db.models.project_member import ProjectMember
from app.db.models.scene_track import SceneTrack
from app.db.models.task import Task
from app.db.models.task_lock import TaskLock
from app.db.models.user import User
from app.services.labeling_cross_frame_writes import (
    CrossFrameOverwriteSpec,
    LabelingCrossFrameWriteService,
)
from app.workers.cross_frame_job import execute_cross_frame_job
from tests.factory import create_project, make_user_dict


def _box3d(x: float = 1.0, y: float = 2.0, z: float = 3.0) -> dict:
    return {
        "type": "box_3d",
        "center": [x, y, z],
        "size": [4.0, 2.0, 1.5],
        "rotation": [0.0, 0.0, 0.25],
        "convention_at_create": "iso_8855",
    }


def _camera_bbox() -> dict:
    return {"type": "bbox", "x": 10.0, "y": 20.0, "width": 50.0, "height": 40.0}


@pytest_asyncio.fixture
async def cf_session(test_engine, monkeypatch):
    """Transactional session with savepoint commits for multi-commit worker tests."""
    conn = await test_engine.connect()
    trans = await conn.begin()
    maker = async_sessionmaker(
        conn,
        class_=AsyncSession,
        expire_on_commit=False,
        join_transaction_mode="create_savepoint",
    )
    session = maker()

    from app.modules.jobs import publication_postgres

    @asynccontextmanager
    async def borrowed_publication(_url, lease):
        assert await session.scalar(
            text(
                "SELECT pg_catalog.pg_try_advisory_xact_lock("
                "pg_catalog.hashtextextended('aap-jobs:publication:' || "
                "CAST(CAST(:intent AS uuid) AS text), 0))"
            ),
            {"intent": lease.intent_id},
        )
        args = {
            "intent": lease.intent_id,
            "job": lease.job_id,
            "execution": lease.execution_id,
            "generation": lease.generation,
            "token": lease.lease_token,
        }
        state = await session.scalar(
            text(
                "SELECT yoao_jobs_v1.begin_dispatch_publication("
                ":intent,:job,:execution,:generation,:token)"
            ),
            args,
        )
        assert state in {"entered", "settled"}
        yield session, args, state == "entered"

    async def settle_borrowed_publication(_connection, args):
        settled = await session.scalar(
            text(
                "SELECT yoao_jobs_v1.finish_dispatch_publication("
                ":intent,:job,:execution,:generation,:token)"
            ),
            args,
        )
        assert settled

    async def refuse_borrowed_publication(_connection, args):
        recorded = await session.scalar(
            text(
                "SELECT yoao_jobs_v1.refuse_dispatch_publication("
                ":intent,:job,:execution,:generation,:token)"
            ),
            args,
        )
        assert recorded

    monkeypatch.setattr(publication_postgres, "publication_database_url", lambda *_: "")
    monkeypatch.setattr(
        publication_postgres, "publication_session", borrowed_publication
    )
    monkeypatch.setattr(
        publication_postgres, "settle_publication", settle_borrowed_publication
    )
    monkeypatch.setattr(
        publication_postgres, "refuse_publication", refuse_borrowed_publication
    )

    from app.services import jobs_queue

    dispatched: list[tuple[str, str, list[str]]] = []

    def fake_dispatch(*, task_name: str, execution_id: str, args: list[str]):
        dispatched.append((task_name, execution_id, list(args)))

    monkeypatch.setattr(jobs_queue, "dispatch_job", fake_dispatch)

    try:
        yield session, dispatched
    finally:
        await session.close()
        await trans.rollback()
        await conn.close()


@pytest_asyncio.fixture
async def cf_client(app_module, cf_session):
    from app.deps import get_db

    session, _dispatched = cf_session

    async def _override():
        yield session

    app_module.dependency_overrides[get_db] = _override
    transport = httpx.ASGITransport(app=app_module)
    try:
        async with httpx.AsyncClient(
            transport=transport, base_url="http://test"
        ) as client:
            yield client
    finally:
        app_module.dependency_overrides.pop(get_db, None)


async def _create_actor(
    db: AsyncSession, *, role: str = "super_admin", suffix: str = "a"
):
    from app.core.security import create_access_token

    data = make_user_dict(
        role, f"cf-{suffix}-{uuid.uuid4().hex[:6]}@example.com", f"CF {suffix}"
    )
    user = User(**data)
    db.add(user)
    await db.flush()
    token = create_access_token(subject=str(user.id), role=user.role)
    return user, {"Authorization": f"Bearer {token}"}


async def _seed_lidar_scene(
    db: AsyncSession, *, owner: User, frame_count: int = 3
) -> tuple[uuid.UUID, Dataset, Scene, dict[int, Task], dict[int, DatasetItem]]:
    project = await create_project(db, owner_id=owner.id, type_key="lidar")
    project.data_type = "lidar"
    db.add(
        ProjectMember(
            project_id=project.id,
            user_id=owner.id,
            role="annotator",
        )
    )
    dataset = Dataset(
        display_id=f"DS-CF-{uuid.uuid4().hex[:8]}",
        name=f"cf-dataset-{uuid.uuid4().hex[:8]}",
        data_type="point_cloud",
        created_by=owner.id,
    )
    db.add(dataset)
    await db.flush()
    scene = Scene(
        display_id=f"SCN-CF-{uuid.uuid4().hex[:8]}",
        dataset_id=dataset.id,
        name=f"cf-scene-{uuid.uuid4().hex[:8]}",
    )
    db.add(scene)
    await db.flush()

    tasks: dict[int, Task] = {}
    camera_items: dict[int, DatasetItem] = {}
    for frame_index in range(frame_count):
        lidar_item = DatasetItem(
            dataset_id=dataset.id,
            file_name=f"{frame_index:06d}.pcd",
            file_path=f"cf/{frame_index:06d}.pcd",
            file_type="point_cloud",
            scene_id=scene.id,
            frame_index=frame_index,
        )
        cam_item = DatasetItem(
            dataset_id=dataset.id,
            file_name=f"{frame_index:06d}_cam.jpg",
            file_path=f"cf/{frame_index:06d}_cam.jpg",
            file_type="image",
            scene_id=scene.id,
            frame_index=frame_index,
        )
        db.add_all([lidar_item, cam_item])
        await db.flush()
        task = Task(
            project_id=project.id,
            dataset_item_id=lidar_item.id,
            display_id=f"T-CF-{uuid.uuid4().hex[:8]}",
            file_name=lidar_item.file_name,
            file_path=lidar_item.file_path,
            file_type="point_cloud",
            status="in_progress",
        )
        db.add(task)
        await db.flush()
        tasks[frame_index] = task
        camera_items[frame_index] = cam_item
    await db.commit()
    return project.id, dataset, scene, tasks, camera_items


def _make_box3d(
    *,
    task: Task,
    project_id: uuid.UUID,
    user_id: uuid.UUID,
    track_id: str | None,
    x: float,
    class_name: str = "car",
    temporal_role: str = "keyframe",
    source: str = "manual",
    confidence: float | None = None,
    is_locked: bool = False,
    was_cancelled: bool = False,
    ground_truth: bool = False,
    attributes: dict | None = None,
    attributes_meta: dict | None = None,
    scene_track_id: uuid.UUID | None = None,
) -> Annotation:
    return Annotation(
        id=uuid.uuid4(),
        task_id=task.id,
        project_id=project_id,
        user_id=user_id,
        source=source,
        annotation_type="box_3d",
        tool_unit_id="lidar_box_3d",
        class_name=class_name,
        geometry=_box3d(x),
        track_id=track_id,
        scene_track_id=scene_track_id,
        temporal_role=temporal_role,
        confidence=confidence,
        is_locked=is_locked,
        was_cancelled=was_cancelled,
        ground_truth=ground_truth,
        attributes=attributes if attributes is not None else {},
        attributes_meta=attributes_meta if attributes_meta is not None else {},
    )


@pytest.mark.asyncio
async def test_api_accepts_three_conflict_policies_and_records_birth_receipts(
    cf_session, cf_client
):
    db, dispatched = cf_session
    owner, headers = await _create_actor(db, suffix="birth")
    project_id, dataset, _scene, tasks, _cams = await _seed_lidar_scene(
        db, owner=owner, frame_count=3
    )
    src = _make_box3d(
        task=tasks[0],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-birth",
        x=5.0,
    )
    db.add(src)
    await db.commit()

    bad = await cf_client.post(
        f"/api/v1/tasks/{tasks[0].id}/cross-frame-jobs",
        headers=headers,
        json={
            "operation": "propagate",
            "scope": "all",
            "annotation_ids": [],
            "direction": "forward",
            "start_frame": 1,
            "end_frame": 2,
            "conflict_policy": "invalid_mode",
        },
    )
    assert bad.status_code == 422

    for policy in ("skip_existing", "overwrite_derived", "overwrite"):
        resp = await cf_client.post(
            f"/api/v1/tasks/{tasks[0].id}/cross-frame-jobs",
            headers=headers,
            json={
                "operation": "propagate",
                "scope": "all",
                "annotation_ids": [],
                "direction": "forward",
                "start_frame": 1,
                "end_frame": 2,
                "conflict_policy": policy,
            },
        )
        assert resp.status_code == 202, resp.text
        body = resp.json()
        assert body["payload"]["conflict_policy"] == policy
        job_id = uuid.UUID(body["id"])
        receipt_datasets = await db.scalar(
            text(
                "SELECT dataset_ids FROM yoao_jobs_v1.fixture_worker_job_datasets "
                "WHERE job_id = :job_id"
            ),
            {"job_id": job_id},
        )
        assert receipt_datasets == [dataset.id]

    assert len(dispatched) == 3


@pytest.mark.asyncio
async def test_skip_existing_ignores_cancelled_target_and_skips_active(
    cf_session, cf_client
):
    db, _dispatched = cf_session
    owner, headers = await _create_actor(db, suffix="skip")
    project_id, _ds, _scene, tasks, _cams = await _seed_lidar_scene(
        db, owner=owner, frame_count=3
    )
    src_existing = _make_box3d(
        task=tasks[0],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-exist",
        x=10.0,
    )
    src_cancelled = _make_box3d(
        task=tasks[0],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-cancel",
        x=20.0,
    )
    target_active = _make_box3d(
        task=tasks[1],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-exist",
        x=1.0,
        temporal_role="derived",
    )
    target_cancelled = _make_box3d(
        task=tasks[1],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-cancel",
        x=2.0,
        temporal_role="derived",
        was_cancelled=True,
    )
    db.add_all([src_existing, src_cancelled, target_active, target_cancelled])
    await db.commit()

    resp = await cf_client.post(
        f"/api/v1/tasks/{tasks[0].id}/cross-frame-jobs",
        headers=headers,
        json={
            "operation": "propagate",
            "scope": "all",
            "annotation_ids": [],
            "direction": "forward",
            "start_frame": 1,
            "end_frame": 1,
            "conflict_policy": "skip_existing",
        },
    )
    assert resp.status_code == 202
    job_id = uuid.UUID(resp.json()["id"])

    await execute_cross_frame_job(db, job_id=job_id)

    job = await db.get(AsyncJob, job_id)
    assert job is not None
    assert job.status == "completed"
    assert job.result["created_annotation_count"] == 1
    assert job.result["updated_annotation_count"] == 0
    assert job.result["items"][0]["status"] == "success"
    assert job.result["items"][0]["created_count"] == 1
    assert job.result["items"][0]["skipped_count"] == 1

    await db.refresh(target_active)
    assert target_active.geometry["center"][0] == 1.0
    created_rows = list(
        (
            await db.execute(
                select(Annotation).where(
                    Annotation.task_id == tasks[1].id,
                    Annotation.track_id == "trk-cancel",
                    Annotation.was_cancelled.is_(False),
                    Annotation.is_active.is_(True),
                )
            )
        ).scalars()
    )
    assert len(created_rows) == 1
    assert created_rows[0].geometry["center"][0] == 20.0


@pytest.mark.asyncio
async def test_overwrite_derived_updates_in_place_protects_keyframe_sample_locked_and_preserves_2d_comments(
    cf_session, cf_client
):
    db, _dispatched = cf_session
    owner, headers = await _create_actor(db, suffix="ovd")
    original_author, _ = await _create_actor(db, role="employee", suffix="orig")
    project_id, _ds, scene, tasks, cams = await _seed_lidar_scene(
        db, owner=owner, frame_count=3
    )

    scene_track = SceneTrack(
        project_id=project_id,
        scene_id=scene.id,
        track_id="trk-derived",
        class_name="car",
    )
    db.add(scene_track)
    await db.flush()

    src_derived = _make_box3d(
        task=tasks[0],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-derived",
        x=42.0,
        attributes={"occlusion": "none", "color": "red"},
        scene_track_id=scene_track.id,
    )
    src_empty_attr = _make_box3d(
        task=tasks[0],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-seed-attr",
        x=55.0,
        attributes={"occlusion": "partial"},
    )
    src_keyframe = _make_box3d(
        task=tasks[0],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-kf",
        x=66.0,
    )
    src_sample = _make_box3d(
        task=tasks[0],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-sample",
        x=77.0,
    )
    src_locked = _make_box3d(
        task=tasks[0],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-locked",
        x=88.0,
    )
    db.add_all([src_derived, src_empty_attr, src_keyframe, src_sample, src_locked])

    tgt_derived = _make_box3d(
        task=tasks[1],
        project_id=project_id,
        user_id=original_author.id,
        track_id="trk-derived",
        x=1.0,
        temporal_role="derived",
        source="interpolated",
        confidence=0.91,
        ground_truth=True,
        attributes={"occlusion": "heavy"},
        attributes_meta={"occlusion": {"source": "manual"}},
        scene_track_id=scene_track.id,
    )
    tgt_empty_attr = _make_box3d(
        task=tasks[1],
        project_id=project_id,
        user_id=original_author.id,
        track_id="trk-seed-attr",
        x=2.0,
        temporal_role="derived",
        attributes={},
    )
    tgt_keyframe = _make_box3d(
        task=tasks[1],
        project_id=project_id,
        user_id=original_author.id,
        track_id="trk-kf",
        x=3.0,
        temporal_role="keyframe",
    )
    tgt_sample = _make_box3d(
        task=tasks[1],
        project_id=project_id,
        user_id=original_author.id,
        track_id="trk-sample",
        x=4.0,
        temporal_role="sample",
    )
    tgt_locked = _make_box3d(
        task=tasks[1],
        project_id=project_id,
        user_id=original_author.id,
        track_id="trk-locked",
        x=5.0,
        temporal_role="derived",
        is_locked=True,
    )
    db.add_all([tgt_derived, tgt_empty_attr, tgt_keyframe, tgt_sample, tgt_locked])
    await db.flush()

    comment = AnnotationComment(
        annotation_id=tgt_derived.id,
        project_id=project_id,
        author_id=original_author.id,
        body="preserve this comment",
    )
    camera_member = Annotation(
        id=uuid.uuid4(),
        task_id=tasks[1].id,
        project_id=project_id,
        user_id=original_author.id,
        source="manual",
        annotation_type="bbox",
        tool_unit_id="bbox",
        class_name="car",
        geometry=_camera_bbox(),
        track_id="trk-derived",
        scene_track_id=scene_track.id,
        sensor_dataset_item_id=cams[1].id,
        sensor_role="camera_front",
        sensor_visibility="visible",
        calibration_revision=1,
        calibration_digest="a" * 64,
        temporal_role="keyframe",
    )
    db.add_all([comment, camera_member])

    f2_kf = _make_box3d(
        task=tasks[2],
        project_id=project_id,
        user_id=original_author.id,
        track_id="trk-kf",
        x=9.0,
        temporal_role="keyframe",
    )
    db.add(f2_kf)
    await db.commit()

    resp = await cf_client.post(
        f"/api/v1/tasks/{tasks[0].id}/cross-frame-jobs",
        headers=headers,
        json={
            "operation": "propagate",
            "scope": "all",
            "annotation_ids": [],
            "direction": "forward",
            "start_frame": 1,
            "end_frame": 1,
            "conflict_policy": "overwrite_derived",
        },
    )
    assert resp.status_code == 202
    job_id = uuid.UUID(resp.json()["id"])
    await execute_cross_frame_job(db, job_id=job_id)

    job = await db.get(AsyncJob, job_id)
    assert job is not None
    assert job.status == "completed"
    assert job.result["created_annotation_count"] == 0
    assert job.result["updated_annotation_count"] == 2
    assert job.result["locked_skipped_count"] == 1
    assert job.result["keyframe_skipped_count"] == 1
    assert job.result["sample_skipped_count"] == 1
    item = job.result["items"][0]
    assert item["status"] == "success"
    assert item["updated_count"] == 2
    assert item["skipped_count"] == 3

    await db.refresh(tgt_derived)
    assert tgt_derived.geometry["center"][0] == 42.0
    assert tgt_derived.version == 2
    assert tgt_derived.temporal_role == "derived"
    assert tgt_derived.source == "manual"
    assert tgt_derived.confidence is None
    assert tgt_derived.user_id == original_author.id
    assert tgt_derived.ground_truth is True
    assert tgt_derived.attributes == {"occlusion": "heavy"}
    assert tgt_derived.attributes_meta == {"occlusion": {"source": "manual"}}

    await db.refresh(tgt_empty_attr)
    assert tgt_empty_attr.geometry["center"][0] == 55.0
    assert tgt_empty_attr.attributes == {"occlusion": "partial"}

    for box, expected_x, expected_role in (
        (tgt_keyframe, 3.0, "keyframe"),
        (tgt_sample, 4.0, "sample"),
        (tgt_locked, 5.0, "derived"),
    ):
        await db.refresh(box)
        assert box.geometry["center"][0] == expected_x
        assert box.version == 1
        assert box.temporal_role == expected_role

    await db.refresh(comment)
    assert comment.is_active is True
    assert comment.annotation_id == tgt_derived.id
    await db.refresh(camera_member)
    assert camera_member.is_active is True
    assert camera_member.was_cancelled is False
    assert camera_member.geometry == _camera_bbox()

    notif = (
        await db.execute(select(Notification).where(Notification.target_id == job_id))
    ).scalar_one()
    assert notif.payload["conflict_policy"] == "overwrite_derived"
    assert notif.payload["updated_annotation_count"] == 2
    assert notif.payload["locked_skipped_count"] == 1
    assert notif.payload["keyframe_skipped_count"] == 1
    assert notif.payload["sample_skipped_count"] == 1

    resp2 = await cf_client.post(
        f"/api/v1/tasks/{tasks[0].id}/cross-frame-jobs",
        headers=headers,
        json={
            "operation": "propagate",
            "scope": "selected",
            "annotation_ids": [str(src_keyframe.id)],
            "direction": "forward",
            "start_frame": 2,
            "end_frame": 2,
            "conflict_policy": "overwrite_derived",
        },
    )
    assert resp2.status_code == 202
    job2_id = uuid.UUID(resp2.json()["id"])
    await execute_cross_frame_job(db, job_id=job2_id)
    job2 = await db.get(AsyncJob, job2_id)
    assert job2 is not None
    assert job2.status == "completed"
    assert job2.result["skipped_count"] == 1
    assert job2.result["items"][0]["status"] == "skipped"
    assert job2.result["items"][0]["reason"] == "all_tracks_protected"
    assert job2.result["items"][0]["keyframe_skipped_count"] == 1


@pytest.mark.asyncio
async def test_overwrite_mode_demotes_keyframe_and_sample_and_writes_audit_history(
    cf_session, cf_client
):
    db, _dispatched = cf_session
    owner, headers = await _create_actor(db, suffix="ova")
    project_id, _ds, _scene, tasks, _cams = await _seed_lidar_scene(
        db, owner=owner, frame_count=2
    )
    src_kf = _make_box3d(
        task=tasks[0], project_id=project_id, user_id=owner.id, track_id="trk-a", x=99.0
    )
    src_sm = _make_box3d(
        task=tasks[0],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-b",
        x=101.0,
    )
    src_lk = _make_box3d(
        task=tasks[0],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-c",
        x=102.0,
    )
    tgt_kf = _make_box3d(
        task=tasks[1],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-a",
        x=1.0,
        temporal_role="keyframe",
        confidence=0.88,
    )
    tgt_sm = _make_box3d(
        task=tasks[1],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-b",
        x=2.0,
        temporal_role="sample",
    )
    tgt_lk = _make_box3d(
        task=tasks[1],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-c",
        x=3.0,
        temporal_role="keyframe",
        is_locked=True,
    )
    db.add_all([src_kf, src_sm, src_lk, tgt_kf, tgt_sm, tgt_lk])
    await db.commit()

    resp = await cf_client.post(
        f"/api/v1/tasks/{tasks[0].id}/cross-frame-jobs",
        headers=headers,
        json={
            "operation": "propagate",
            "scope": "all",
            "annotation_ids": [],
            "direction": "forward",
            "start_frame": 1,
            "end_frame": 1,
            "conflict_policy": "overwrite",
        },
    )
    assert resp.status_code == 202
    job_id = uuid.UUID(resp.json()["id"])
    await execute_cross_frame_job(db, job_id=job_id)

    job = await db.get(AsyncJob, job_id)
    assert job is not None
    assert job.status == "completed"
    assert job.result["updated_annotation_count"] == 2
    assert job.result["locked_skipped_count"] == 1

    await db.refresh(tgt_kf)
    await db.refresh(tgt_sm)
    await db.refresh(tgt_lk)
    assert tgt_kf.geometry["center"][0] == 99.0
    assert tgt_kf.temporal_role == "derived"
    assert tgt_kf.confidence is None
    assert tgt_sm.geometry["center"][0] == 101.0
    assert tgt_sm.temporal_role == "derived"
    assert tgt_lk.geometry["center"][0] == 3.0
    assert tgt_lk.temporal_role == "keyframe"

    audits = list(
        (
            await db.execute(
                select(AuditLog).where(
                    AuditLog.target_type == "annotation",
                    AuditLog.target_id == str(tgt_kf.id),
                )
            )
        ).scalars()
    )
    assert len(audits) == 1
    assert audits[0].action == "annotation.update"
    assert audits[0].detail_json["cross_frame_job_id"] == str(job_id)
    assert audits[0].detail_json["conflict_policy"] == "overwrite"
    assert audits[0].detail_json["previous_temporal_role"] == "keyframe"
    assert audits[0].detail_json["overwritten"] is True

    history_resp = await cf_client.get(
        f"/api/v1/annotations/{tgt_kf.id}/history", headers=headers
    )
    assert history_resp.status_code == 200
    entries = history_resp.json()["entries"]
    assert any(
        e["action"] == "annotation.update"
        and (e.get("detail") or {}).get("cross_frame_job_id") == str(job_id)
        for e in entries
    )


@pytest.mark.asyncio
async def test_guardrails_duplicate_member_class_conflict_and_task_lock_retry_preserves_policy(
    cf_session, cf_client
):
    db, _dispatched = cf_session
    owner, headers = await _create_actor(db, suffix="guard")
    other_user, _ = await _create_actor(db, role="employee", suffix="other")
    project_id, _ds, _scene, tasks, _cams = await _seed_lidar_scene(
        db, owner=owner, frame_count=4
    )
    src = _make_box3d(
        task=tasks[0],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-g",
        x=30.0,
        class_name="car",
    )
    f1_dup_a = _make_box3d(
        task=tasks[1],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-g",
        x=1.0,
        temporal_role="derived",
    )
    f1_dup_b = _make_box3d(
        task=tasks[1],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-g",
        x=2.0,
        temporal_role="derived",
    )
    f2_wrong_class = _make_box3d(
        task=tasks[2],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-g",
        x=3.0,
        class_name="pedestrian",
        temporal_role="derived",
    )
    f3_target = _make_box3d(
        task=tasks[3],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-g",
        x=4.0,
        temporal_role="derived",
    )
    lock = TaskLock(
        task_id=tasks[3].id,
        user_id=other_user.id,
        expire_at=datetime.now(timezone.utc) + timedelta(minutes=5),
        unique_id=uuid.uuid4(),
    )
    db.add_all([src, f1_dup_a, f1_dup_b, f2_wrong_class, f3_target, lock])
    await db.commit()

    task0_id = tasks[0].id
    f1_dup_a_id = f1_dup_a.id
    f1_dup_b_id = f1_dup_b.id
    f2_wrong_class_id = f2_wrong_class.id
    f3_target_id = f3_target.id
    lock_id = lock.id

    resp = await cf_client.post(
        f"/api/v1/tasks/{task0_id}/cross-frame-jobs",
        headers=headers,
        json={
            "operation": "propagate",
            "scope": "all",
            "annotation_ids": [],
            "direction": "forward",
            "start_frame": 1,
            "end_frame": 3,
            "conflict_policy": "overwrite_derived",
        },
    )
    assert resp.status_code == 202
    job_id = uuid.UUID(resp.json()["id"])
    await execute_cross_frame_job(db, job_id=job_id)

    job = await db.get(AsyncJob, job_id)
    assert job is not None
    assert job.status == "failed"
    by_frame = {item["frame_index"]: item for item in job.result["items"]}
    assert by_frame[1]["status"] == "failed"
    assert by_frame[1]["reason"] == "duplicate_frame_member"
    assert by_frame[2]["status"] == "failed"
    assert by_frame[2]["reason"] == "track_class_conflict"
    assert by_frame[3]["status"] == "failed"
    assert by_frame[3]["reason"] == "target_task_locked_by_other"

    f1_dup_b_row = await db.get(Annotation, f1_dup_b_id)
    f2_wrong_class_row = await db.get(Annotation, f2_wrong_class_id)
    lock_row = await db.get(TaskLock, lock_id)
    assert f1_dup_b_row is not None
    assert f2_wrong_class_row is not None
    assert lock_row is not None
    f1_dup_b_row.is_active = False
    f2_wrong_class_row.class_name = "car"
    await db.delete(lock_row)
    await db.commit()

    retry_resp = await cf_client.post(
        f"/api/v1/tasks/{task0_id}/cross-frame-jobs/{job_id}/retry-failed",
        headers=headers,
    )
    assert retry_resp.status_code == 202, retry_resp.text
    retry_body = retry_resp.json()
    assert retry_body["payload"]["conflict_policy"] == "overwrite_derived"
    retry_job_id = uuid.UUID(retry_body["id"])

    await execute_cross_frame_job(db, job_id=retry_job_id)
    retry_job = await db.get(AsyncJob, retry_job_id)
    assert retry_job is not None
    assert retry_job.status == "completed"
    assert retry_job.result["updated_annotation_count"] == 3
    for ann_id in (f1_dup_a_id, f2_wrong_class_id, f3_target_id):
        box = await db.get(Annotation, ann_id, populate_existing=True)
        assert box is not None
        assert box.geometry["center"][0] == 30.0


@pytest.mark.asyncio
async def test_worker_redelivery_is_idempotent_after_frame_0_source_promotion(
    cf_session, cf_client
):
    db, _dispatched = cf_session
    owner, headers = await _create_actor(db, suffix="idem")
    project_id, _ds, _scene, tasks, _cams = await _seed_lidar_scene(
        db, owner=owner, frame_count=3
    )
    src = _make_box3d(
        task=tasks[0],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-idem",
        x=75.0,
        temporal_role="sample",
    )
    f1_target = _make_box3d(
        task=tasks[1],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-idem",
        x=1.0,
        temporal_role="derived",
    )
    f2_target = _make_box3d(
        task=tasks[2],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-idem",
        x=2.0,
        temporal_role="derived",
    )
    db.add_all([src, f1_target, f2_target])
    await db.commit()

    resp = await cf_client.post(
        f"/api/v1/tasks/{tasks[0].id}/cross-frame-jobs",
        headers=headers,
        json={
            "operation": "propagate",
            "scope": "all",
            "annotation_ids": [],
            "direction": "forward",
            "start_frame": 1,
            "end_frame": 2,
            "conflict_policy": "overwrite_derived",
        },
    )
    assert resp.status_code == 202
    job_id = uuid.UUID(resp.json()["id"])

    await execute_cross_frame_job(db, job_id=job_id)
    job = await db.get(AsyncJob, job_id)
    assert job is not None
    assert job.status == "completed"
    await db.refresh(src)
    await db.refresh(f1_target)
    await db.refresh(f2_target)
    assert src.version == 2
    assert f1_target.version == 2
    assert f2_target.version == 2

    f2_target.geometry = _box3d(2.0)
    f2_target.version = 1
    frame1_only = [item for item in job.result["items"] if item["frame_index"] == 1]
    job.status = "running"
    job.completed_at = None
    job.progress_pct = 50
    job.result = {
        **job.result,
        "items": frame1_only,
        "effective_source_versions": {str(src.id): src.version},
    }
    await db.commit()

    await execute_cross_frame_job(db, job_id=job_id)

    job = await db.get(AsyncJob, job_id)
    assert job is not None
    assert job.status == "completed"
    assert job.result["stale_count"] == 0
    assert job.result["success_count"] == 2
    await db.refresh(f1_target)
    await db.refresh(f2_target)
    assert f1_target.version == 2
    assert f2_target.version == 2
    assert f2_target.geometry["center"][0] == 75.0


@pytest.mark.asyncio
async def test_sql_overwrite_fences_and_orm_clean_session(cf_session):
    db, _dispatched = cf_session
    owner, _ = await _create_actor(db, suffix="sql")
    project_id, _ds, _scene, tasks, _cams = await _seed_lidar_scene(
        db, owner=owner, frame_count=2
    )
    src = _make_box3d(
        task=tasks[0],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-sql",
        x=50.0,
    )
    tgt = _make_box3d(
        task=tasks[1],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-sql",
        x=1.0,
        temporal_role="derived",
    )
    db.add_all([src, tgt])
    await db.commit()

    src_task_id = tasks[0].id
    tgt_task_id = tasks[1].id
    src_id = src.id
    tgt_id = tgt.id
    owner_id = owner.id

    loaded = await db.get(Annotation, tgt_id)
    assert loaded is not None

    svc = LabelingCrossFrameWriteService(db)
    with pytest.raises(Exception) as exc_ver:
        await svc._propagate_and_overwrite_batch(
            source_task_id=src_task_id,
            target_task_id=tgt_task_id,
            create_source_ids=[],
            overwrite_specs=[
                CrossFrameOverwriteSpec(
                    source_annotation_id=src_id,
                    target_annotation_id=tgt_id,
                    expected_version=99,
                    expected_temporal_role="derived",
                )
            ],
            user_id=owner_id,
        )
    assert (
        getattr(exc_ver.value, "detail", {}).get("reason")
        == "annotation_version_conflict"
    )
    await db.rollback()

    with pytest.raises(Exception) as exc_role:
        await svc._propagate_and_overwrite_batch(
            source_task_id=src_task_id,
            target_task_id=tgt_task_id,
            create_source_ids=[],
            overwrite_specs=[
                CrossFrameOverwriteSpec(
                    source_annotation_id=src_id,
                    target_annotation_id=tgt_id,
                    expected_version=1,
                    expected_temporal_role="keyframe",
                )
            ],
            user_id=owner_id,
        )
    assert (
        getattr(exc_role.value, "detail", {}).get("reason")
        == "annotation_version_conflict"
    )
    await db.rollback()

    tgt_row = await db.get(Annotation, tgt_id)
    assert tgt_row is not None
    tgt_row.is_locked = True
    await db.commit()
    with pytest.raises(Exception) as exc_lock:
        await svc._propagate_and_overwrite_batch(
            source_task_id=src_task_id,
            target_task_id=tgt_task_id,
            create_source_ids=[],
            overwrite_specs=[
                CrossFrameOverwriteSpec(
                    source_annotation_id=src_id,
                    target_annotation_id=tgt_id,
                    expected_version=1,
                    expected_temporal_role="derived",
                )
            ],
            user_id=owner_id,
        )
    assert getattr(exc_lock.value, "detail", {}).get("reason") == "annotation_locked"
    await db.rollback()
    tgt_row = await db.get(Annotation, tgt_id)
    assert tgt_row is not None
    tgt_row.is_locked = False
    await db.commit()

    loaded = await db.get(Annotation, tgt_id)
    assert loaded is not None
    res = await svc._propagate_and_overwrite_batch(
        source_task_id=src_task_id,
        target_task_id=tgt_task_id,
        create_source_ids=[],
        overwrite_specs=[
            CrossFrameOverwriteSpec(
                source_annotation_id=src_id,
                target_annotation_id=tgt_id,
                expected_version=1,
                expected_temporal_role="derived",
            )
        ],
        user_id=owner_id,
    )
    assert len(res.overwritten) == 1
    assert loaded not in db.dirty
    assert loaded.version == 2
    assert loaded.geometry["center"][0] == 50.0


@pytest.mark.asyncio
async def test_source_version_change_marks_remaining_frames_stale(
    cf_session, cf_client
):
    db, _dispatched = cf_session
    owner, headers = await _create_actor(db, suffix="stale")
    project_id, _ds, _scene, tasks, _cams = await _seed_lidar_scene(
        db, owner=owner, frame_count=3
    )
    src = _make_box3d(
        task=tasks[0],
        project_id=project_id,
        user_id=owner.id,
        track_id="trk-stale",
        x=10.0,
    )
    db.add(src)
    await db.commit()

    resp = await cf_client.post(
        f"/api/v1/tasks/{tasks[0].id}/cross-frame-jobs",
        headers=headers,
        json={
            "operation": "propagate",
            "scope": "all",
            "annotation_ids": [],
            "direction": "forward",
            "start_frame": 1,
            "end_frame": 2,
            "conflict_policy": "overwrite",
        },
    )
    assert resp.status_code == 202
    job_id = uuid.UUID(resp.json()["id"])

    src.version = 5
    await db.commit()

    await execute_cross_frame_job(db, job_id=job_id)
    job = await db.get(AsyncJob, job_id)
    assert job is not None
    assert job.status == "failed"
    assert job.result["stale_count"] == 2
    assert all(item["status"] == "stale" for item in job.result["items"])
