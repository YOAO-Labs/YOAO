"""DB-backed integration tests for 2D Image Scene tracks, propagation, interpolation, and jobs."""

from __future__ import annotations

import uuid

from sqlalchemy import select

from app.db.models.annotation import Annotation
from app.db.models.async_job import AsyncJob, AsyncJobKind
from app.db.models.dataset import Dataset, DatasetItem, Scene
from app.db.models.scene_track import SceneTrack
from app.db.models.task import Task
from app.workers.cross_frame_job import execute_cross_frame_job
from tests.factory import create_project
from tests.test_cross_frame_jobs import _create_actor, cf_client, cf_session  # noqa: F401
from tests.test_track_operations import _headers, _seed_scene as _seed_3d_scene


async def _seed_image_scene(db, *, owner_id, frame_count: int = 5):
    project = await create_project(
        db,
        owner_id=owner_id,
        type_key="detection",
        classes=["car", "person", "pedestrian", "ship", "building", "lane"],
    )
    project.data_type = "image"
    project.tool_bindings = None
    dataset = Dataset(
        display_id=f"DS-IMG2D-{uuid.uuid4().hex[:6]}",
        name=f"img-scene-{uuid.uuid4().hex[:6]}",
        data_type="image",
        created_by=owner_id,
    )
    db.add(dataset)
    await db.flush()
    scene = Scene(
        display_id=f"SCN-IMG2D-{uuid.uuid4().hex[:6]}",
        dataset_id=dataset.id,
        name=f"img-scene-{uuid.uuid4().hex[:6]}",
    )
    db.add(scene)
    await db.flush()
    tasks: dict[int, Task] = {}
    for frame_index in range(frame_count):
        item = DatasetItem(
            dataset_id=dataset.id,
            file_name=f"frame_{frame_index:04d}.jpg",
            file_path=f"img-scene/{frame_index:04d}.jpg",
            file_type="image",
            scene_id=scene.id,
            frame_index=frame_index,
        )
        db.add(item)
        await db.flush()
        task = Task(
            project_id=project.id,
            dataset_item_id=item.id,
            display_id=f"T-IMG2D-{uuid.uuid4().hex[:8]}",
            file_name=item.file_name,
            file_path=item.file_path,
            file_type="image",
            status="in_progress",
        )
        db.add(task)
        await db.flush()
        tasks[frame_index] = task
    return project, scene, tasks


def _bbox(x: float = 0.1, y: float = 0.2, w: float = 0.2, h: float = 0.3) -> dict:
    return {"type": "bbox", "x": x, "y": y, "w": w, "h": h}


def _rotated_bbox(angle: float, cx: float = 0.5) -> dict:
    return {
        "type": "rotated_bbox",
        "cx": cx,
        "cy": 0.5,
        "w": 0.2,
        "h": 0.1,
        "angle": angle,
    }


def _polygon(offset: float = 0.0) -> dict:
    return {
        "type": "polygon",
        "points": [
            [0.1 + offset, 0.1],
            [0.3 + offset, 0.1],
            [0.3 + offset, 0.3],
            [0.1 + offset, 0.3],
        ],
    }


def _keypoints(x0: float = 0.2, x1: float = 0.4) -> dict:
    return {
        "type": "keypoint",
        "points": [
            {"x": x0, "y": 0.2, "v": 2},
            {"x": x1, "y": 0.5, "v": 2},
        ],
    }


async def test_temporal_scope_and_sticky_track_in_2d_and_3d_scenes(
    db_session, httpx_client, super_admin
):
    user, token = super_admin
    _project, scene, tasks = await _seed_image_scene(
        db_session, owner_id=user.id, frame_count=3
    )

    frame_resp = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "bbox",
            "geometry": _bbox(0.1),
            "temporal_scope": "frame",
        },
        headers=_headers(token),
    )
    assert frame_resp.status_code == 201, frame_resp.text
    frame_body = frame_resp.json()
    assert frame_body["track_id"] is None
    assert frame_body["scene_track_id"] is None

    track_resp = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "bbox",
            "geometry": _bbox(0.2),
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    assert track_resp.status_code == 201, track_resp.text
    track_body = track_resp.json()
    assert track_body["track_id"]
    assert track_body["scene_track_id"]
    assert track_body["temporal_role"] == "keyframe"

    sticky_resp = await httpx_client.post(
        f"/api/v1/tasks/{tasks[1].id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "bbox",
            "geometry": _bbox(0.3),
            "temporal_scope": "track",
            "track_id": track_body["track_id"],
        },
        headers=_headers(token),
    )
    assert sticky_resp.status_code == 201, sticky_resp.text
    assert sticky_resp.json()["scene_track_id"] == track_body["scene_track_id"]

    dup_resp = await httpx_client.post(
        f"/api/v1/tasks/{tasks[1].id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "bbox",
            "geometry": _bbox(0.35),
            "temporal_scope": "track",
            "track_id": track_body["track_id"],
        },
        headers=_headers(token),
    )
    assert dup_resp.status_code == 409

    polyline_resp = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "lane",
            "annotation_type": "polyline",
            "geometry": {"type": "polyline", "points": [[0.1, 0.1], [0.4, 0.4]]},
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    assert polyline_resp.status_code == 422

    scene_tracks = (
        await db_session.scalars(
            select(SceneTrack).where(SceneTrack.scene_id == scene.id)
        )
    ).all()
    assert len(scene_tracks) == 1

    _p3d, _s3d, tasks_3d = await _seed_3d_scene(
        db_session, owner_id=user.id, frame_count=2
    )
    single_3d = await httpx_client.post(
        f"/api/v1/tasks/{tasks_3d[0].id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "box_3d",
            "geometry": {
                "type": "box_3d",
                "center": [1.0, 2.0, 0.5],
                "size": [4.0, 2.0, 1.5],
                "rotation": [0.0, 0.0, 0.0],
                "convention_at_create": "iso_8855",
            },
            "temporal_scope": "frame",
        },
        headers=_headers(token),
    )
    assert single_3d.status_code == 201, single_3d.text
    assert single_3d.json()["track_id"] is None
    assert single_3d.json()["scene_track_id"] is None


async def test_2d_scene_track_lifecycle_commands_and_revert(
    db_session, httpx_client, super_admin
):
    user, token = super_admin
    _project, _scene, tasks = await _seed_image_scene(
        db_session, owner_id=user.id, frame_count=4
    )
    first = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "pedestrian",
            "annotation_type": "polygon",
            "geometry": _polygon(0.0),
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    assert first.status_code == 201, first.text
    track_id = first.json()["track_id"]

    for frame in (1, 2, 3):
        resp = await httpx_client.post(
            f"/api/v1/tasks/{tasks[frame].id}/annotations",
            json={
                "class_name": "pedestrian",
                "annotation_type": "polygon",
                "geometry": _polygon(frame * 0.05),
                "temporal_scope": "track",
                "track_id": track_id,
            },
            headers=_headers(token),
        )
        assert resp.status_code == 201, resp.text

    preview = await httpx_client.post(
        f"/api/v1/tasks/{tasks[1].id}/scene-track-commands/preview",
        json={"kind": "split", "track_id": track_id, "frame_index": 1},
        headers=_headers(token),
    )
    assert preview.status_code == 200, preview.text
    preview_data = preview.json()
    assert preview_data["affected_members"]["frames"] == [2, 3]

    executed = await httpx_client.post(
        f"/api/v1/tasks/{tasks[1].id}/scene-track-commands/execute",
        json={
            "kind": "split",
            "track_id": track_id,
            "frame_index": 1,
            "snapshot_token": preview_data["snapshot_token"],
            "idempotency_key": f"split-2d-{uuid.uuid4().hex}",
        },
        headers=_headers(token),
    )
    assert executed.status_code == 200, executed.text
    op_id = executed.json()["operation_id"]

    reverted = await httpx_client.post(
        f"/api/v1/tasks/{tasks[1].id}/scene-track-commands/{op_id}/revert",
        json={"idempotency_key": f"revert-2d-{uuid.uuid4().hex}"},
        headers=_headers(token),
    )
    assert reverted.status_code == 200, reverted.text


async def test_2d_propagate_batch_and_interpolate_range(
    db_session, httpx_client, super_admin
):
    user, token = super_admin
    _project, _scene, tasks = await _seed_image_scene(
        db_session, owner_id=user.id, frame_count=4
    )

    bbox_0 = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "bbox",
            "geometry": _bbox(0.1, 0.2, 0.2, 0.2),
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    assert bbox_0.status_code == 201
    bbox_track = bbox_0.json()["track_id"]

    await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "lane",
            "annotation_type": "polyline",
            "geometry": {"type": "polyline", "points": [[0.1, 0.1], [0.5, 0.5]]},
        },
        headers=_headers(token),
    )

    batch_resp = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations/propagate-batch",
        json={"target_task_id": str(tasks[1].id)},
        headers=_headers(token),
    )
    assert batch_resp.status_code == 201, batch_resp.text
    batch_items = batch_resp.json()["items"]
    assert len(batch_items) == 1
    assert batch_items[0]["annotation"]["geometry"]["type"] == "bbox"

    bbox_3 = await httpx_client.post(
        f"/api/v1/tasks/{tasks[3].id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "bbox",
            "geometry": _bbox(0.4, 0.5, 0.2, 0.2),
            "temporal_scope": "track",
            "track_id": bbox_track,
        },
        headers=_headers(token),
    )
    assert bbox_3.status_code == 201

    interp_bbox = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations/interpolate-range",
        json={"track_id": bbox_track, "to_task_id": str(tasks[3].id)},
        headers=_headers(token),
    )
    assert interp_bbox.status_code in (200, 201), interp_bbox.text
    interp_data = interp_bbox.json()
    assert len(interp_data["annotations"]) == 1
    assert interp_data["skipped_frames"] == [1]
    assert abs(interp_data["annotations"][0]["geometry"]["x"] - 0.3) < 1e-6

    rot_0 = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "ship",
            "annotation_type": "rotated_bbox",
            "geometry": _rotated_bbox(350.0, cx=0.2),
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    rot_track = rot_0.json()["track_id"]
    await httpx_client.post(
        f"/api/v1/tasks/{tasks[2].id}/annotations",
        json={
            "class_name": "ship",
            "annotation_type": "rotated_bbox",
            "geometry": _rotated_bbox(10.0, cx=0.6),
            "temporal_scope": "track",
            "track_id": rot_track,
        },
        headers=_headers(token),
    )
    interp_rot = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations/interpolate-range",
        json={"track_id": rot_track, "to_task_id": str(tasks[2].id)},
        headers=_headers(token),
    )
    assert interp_rot.status_code in (200, 201), interp_rot.text
    mid_rot = interp_rot.json()["annotations"][0]["geometry"]
    assert abs(mid_rot["angle"] - 0.0) < 1e-6 or abs(mid_rot["angle"] - 360.0) < 1e-6

    kp_0 = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "person",
            "annotation_type": "keypoint",
            "geometry": _keypoints(0.2, 0.4),
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    kp_track = kp_0.json()["track_id"]
    await httpx_client.post(
        f"/api/v1/tasks/{tasks[2].id}/annotations",
        json={
            "class_name": "person",
            "annotation_type": "keypoint",
            "geometry": _keypoints(0.6, 0.8),
            "temporal_scope": "track",
            "track_id": kp_track,
        },
        headers=_headers(token),
    )
    interp_kp = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations/interpolate-range",
        json={"track_id": kp_track, "to_task_id": str(tasks[2].id)},
        headers=_headers(token),
    )
    assert interp_kp.status_code in (200, 201), interp_kp.text
    assert (
        abs(interp_kp.json()["annotations"][0]["geometry"]["points"][0]["x"] - 0.4)
        < 1e-6
    )

    poly_0 = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "building",
            "annotation_type": "polygon",
            "geometry": _polygon(0.0),
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    poly_track = poly_0.json()["track_id"]
    await httpx_client.post(
        f"/api/v1/tasks/{tasks[2].id}/annotations",
        json={
            "class_name": "building",
            "annotation_type": "polygon",
            "geometry": _polygon(0.2),
            "temporal_scope": "track",
            "track_id": poly_track,
        },
        headers=_headers(token),
    )
    interp_poly = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations/interpolate-range",
        json={"track_id": poly_track, "to_task_id": str(tasks[2].id)},
        headers=_headers(token),
    )
    assert interp_poly.status_code == 422


async def test_2d_scene_cross_frame_async_job_kind_and_worker_execution(
    cf_session,  # noqa: F811
    cf_client,  # noqa: F811
):
    session, dispatched = cf_session
    user, auth_headers = await _create_actor(session)
    project, _scene, tasks = await _seed_image_scene(
        session, owner_id=user.id, frame_count=3
    )

    src = Annotation(
        task_id=tasks[0].id,
        project_id=project.id,
        user_id=user.id,
        source="manual",
        annotation_type="bbox",
        class_name="car",
        geometry=_bbox(0.15, 0.25, 0.2, 0.2),
        is_active=True,
    )
    session.add(src)
    await session.flush()
    await session.commit()

    create_resp = await cf_client.post(
        f"/api/v1/tasks/{tasks[0].id}/cross-frame-jobs",
        json={
            "operation": "propagate",
            "scope": "all",
            "annotation_ids": [],
            "direction": "forward",
            "start_frame": 1,
            "end_frame": 2,
            "conflict_policy": "skip_existing",
        },
        headers=auth_headers,
    )
    assert create_resp.status_code == 202, create_resp.text
    created = create_resp.json()
    assert created["kind"] == AsyncJobKind.SCENE_CROSS_FRAME.value
    assert len(dispatched) == 1

    job_id = uuid.UUID(created["id"])
    await execute_cross_frame_job(session, job_id=job_id)

    job_row = await session.get(AsyncJob, job_id)
    assert job_row is not None
    assert job_row.status == "completed"
    assert job_row.result["success_count"] == 2

    frame2_anns = (
        await session.scalars(
            select(Annotation).where(
                Annotation.task_id == tasks[2].id, Annotation.is_active.is_(True)
            )
        )
    ).all()
    assert len(frame2_anns) == 1
    assert frame2_anns[0].geometry["type"] == "bbox"
    assert frame2_anns[0].track_id is not None
