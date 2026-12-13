from __future__ import annotations

import uuid

from sqlalchemy import select

from app.db.models.annotation import Annotation
from app.db.models.dataset import Dataset, DatasetItem, ProjectDataset, Scene
from app.db.models.scene_track import SceneTrack
from app.db.models.task import Task
from app.modules.assets_catalog.spatial_values import (
    SensorCalibration,
    calibration_digest,
)
from app.services.task_dataset_link import link_items
from tests.factory import create_project


def _headers(token: str, **extra: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}", **extra}


def _calibration(*, fx: float = 100.0) -> tuple[SensorCalibration, str]:
    cal = SensorCalibration.model_validate(
        {
            "extrinsic": [
                0,
                -1,
                0,
                0,
                0,
                0,
                -1,
                0,
                1,
                0,
                0,
                0,
                0,
                0,
                0,
                1,
            ],
            "intrinsic": [fx, 0, 100, 0, fx, 60, 0, 0, 1],
        }
    )
    return cal, calibration_digest(cal)


def _box_3d(center_x: float = 10.0) -> dict:
    return {
        "type": "box_3d",
        "center": [center_x, 0.0, 1.2],
        "size": [4.0, 2.0, 2.0],
        "rotation": [0.0, 0.0, 0.0],
        "convention_at_create": "iso_8855",
    }


_SIX_VECTOR_GEOMETRIES: list[tuple[str, str, dict]] = [
    ("bbox", "bbox", {"type": "bbox", "x": 0.1, "y": 0.2, "w": 0.25, "h": 0.3}),
    (
        "rotated_bbox",
        "rotated_bbox",
        {"type": "rotated_bbox", "cx": 0.4, "cy": 0.5, "w": 0.2, "h": 0.1, "angle": 30},
    ),
    (
        "polygon",
        "region",
        {"type": "polygon", "points": [[0.1, 0.1], [0.3, 0.1], [0.2, 0.3]]},
    ),
    (
        "multi_polygon",
        "region",
        {
            "type": "multi_polygon",
            "polygons": [
                {"type": "polygon", "points": [[0.1, 0.1], [0.2, 0.1], [0.15, 0.2]]},
                {"type": "polygon", "points": [[0.4, 0.4], [0.5, 0.4], [0.45, 0.5]]},
            ],
        },
    ),
    (
        "polyline",
        "polyline",
        {"type": "polyline", "points": [[0.1, 0.2], [0.4, 0.5], [0.7, 0.6]]},
    ),
    (
        "keypoint",
        "keypoint",
        {
            "type": "keypoint",
            "points": [{"x": 0.2, "y": 0.3, "v": 2}, {"x": 0.4, "y": 0.5, "v": 1}],
        },
    ),
]


async def _seed_multimodal_scene(
    db,
    *,
    owner_id: uuid.UUID,
    frame_count: int = 1,
    tool_bindings: dict | None = None,
):
    project = await create_project(db, owner_id=owner_id, type_key="lidar")
    project.data_type = "lidar"
    if tool_bindings is not None:
        normalized: dict = {}
        for unit, binding in tool_bindings.items():
            raw_classes = binding.get("classes", [])
            classes = [
                {"name": item} if isinstance(item, str) else item
                for item in raw_classes
            ]
            normalized[unit] = {
                "enabled": binding.get("enabled", True),
                **{k: v for k, v in binding.items() if k != "classes"},
                "classes": classes,
            }
        project.tool_bindings = normalized
    dataset = Dataset(
        display_id=f"DS-MMAPI-{uuid.uuid4().hex[:6]}",
        name=f"mmapi-{uuid.uuid4().hex[:6]}",
        data_type="point_cloud",
        created_by=owner_id,
        metadata_={"axis_convention": "iso_8855"},
    )
    db.add(dataset)
    await db.flush()
    db.add(ProjectDataset(project_id=project.id, dataset_id=dataset.id))
    scene = Scene(
        display_id=f"SCN-MMAPI-{uuid.uuid4().hex[:6]}",
        dataset_id=dataset.id,
        name=f"scene-{uuid.uuid4().hex[:6]}",
    )
    db.add(scene)
    await db.flush()

    cal, digest = _calibration()
    tasks: dict[int, Task] = {}
    cameras_front: dict[int, DatasetItem] = {}
    cameras_rear: dict[int, DatasetItem] = {}
    for frame in range(frame_count):
        lidar_item = DatasetItem(
            dataset_id=dataset.id,
            file_name=f"{frame:06d}.pcd",
            file_path=f"mmapi/{frame:06d}.pcd",
            file_type="point_cloud",
            content_hash=f"mmapi-hash-{uuid.uuid4().hex[:8]}",
            scene_id=scene.id,
            frame_index=frame,
        )
        front_item = DatasetItem(
            dataset_id=dataset.id,
            file_name=f"front_{frame:06d}.jpg",
            file_path=f"mmapi/front_{frame:06d}.jpg",
            file_type="image",
            width=200,
            height=120,
            scene_id=scene.id,
            frame_index=frame,
            metadata_={"calibration": cal.model_dump(mode="json")},
        )
        rear_item = DatasetItem(
            dataset_id=dataset.id,
            file_name=f"rear_{frame:06d}.jpg",
            file_path=f"mmapi/rear_{frame:06d}.jpg",
            file_type="image",
            width=200,
            height=120,
            scene_id=scene.id,
            frame_index=frame,
            metadata_={},
        )
        db.add_all([lidar_item, front_item, rear_item])
        await db.flush()
        task = Task(
            project_id=project.id,
            dataset_item_id=lidar_item.id,
            display_id=f"T-MMAPI-{uuid.uuid4().hex[:7]}",
            file_name=lidar_item.file_name,
            file_path=lidar_item.file_path,
            file_type="point_cloud",
            status="pending",
        )
        db.add(task)
        await db.flush()
        await link_items(
            db,
            task.id,
            [
                (lidar_item.id, "primary_lidar", "LiDAR"),
                (front_item.id, "camera_front", "Front Camera"),
                (rear_item.id, "camera_rear", "Rear Camera"),
            ],
        )
        tasks[frame] = task
        cameras_front[frame] = front_item
        cameras_rear[frame] = rear_item

    await db.commit()
    return project, scene, tasks, cameras_front, cameras_rear, digest


async def _exec_track_command(client, *, task_id, token, body, key: str):
    preview = await client.post(
        f"/api/v1/tasks/{task_id}/scene-track-commands/preview",
        json=body,
        headers=_headers(token),
    )
    assert preview.status_code == 200, preview.text
    preview_json = preview.json()
    execute = await client.post(
        f"/api/v1/tasks/{task_id}/scene-track-commands/execute",
        json={
            **body,
            "snapshot_token": preview_json["snapshot_token"],
            "idempotency_key": key,
        },
        headers=_headers(token),
    )
    assert execute.status_code == 200, execute.text
    return execute.json()


async def test_lidar_project_2d_tool_bindings_and_all_six_camera_geometries(
    db_session, httpx_client, super_admin
):
    user, token = super_admin
    (
        project,
        _scene,
        tasks,
        cameras_front,
        cameras_rear,
        digest,
    ) = await _seed_multimodal_scene(db_session, owner_id=user.id, frame_count=1)
    task = tasks[0]

    patch_project = await httpx_client.patch(
        f"/api/v1/projects/{project.id}",
        json={
            "tool_bindings": {
                "lidar_box_3d": {"enabled": True, "classes": [{"name": "car"}]},
                "bbox": {
                    "enabled": True,
                    "classes": [{"name": "sign"}, {"name": "cone"}],
                },
                "rotated_bbox": {"enabled": True, "classes": [{"name": "sign"}]},
                "region": {
                    "enabled": True,
                    "classes": [{"name": "lane"}, {"name": "sign"}],
                },
                "polyline": {"enabled": True, "classes": [{"name": "lane"}]},
                "keypoint": {"enabled": True, "classes": [{"name": "pose"}]},
            }
        },
        headers=_headers(token),
    )
    assert patch_project.status_code == 200, patch_project.text
    saved_bindings = patch_project.json()["tool_bindings"]
    assert set(saved_bindings) >= {
        "lidar_box_3d",
        "bbox",
        "rotated_bbox",
        "region",
        "polyline",
        "keypoint",
    }

    class_for_unit = {
        "bbox": "sign",
        "rotated_bbox": "sign",
        "region": "lane",
        "polyline": "lane",
        "keypoint": "pose",
    }

    for ann_type, unit, geometry in _SIX_VECTOR_GEOMETRIES:
        res_cal = await httpx_client.post(
            f"/api/v1/tasks/{task.id}/annotations",
            json={
                "annotation_type": ann_type,
                "tool_unit_id": unit,
                "class_name": class_for_unit[unit],
                "geometry": geometry,
                "sensor_role": "camera_front",
                "sensor_visibility": "visible",
                "temporal_scope": "frame",
            },
            headers=_headers(token),
        )
        assert res_cal.status_code == 201, res_cal.text
        body_cal = res_cal.json()
        assert body_cal["sensor_role"] == "camera_front"
        assert body_cal["sensor_dataset_item_id"] == str(cameras_front[0].id)
        assert body_cal["sensor_visibility"] == "visible"
        assert body_cal["calibration_revision"] == 1
        assert body_cal["calibration_digest"] == digest
        assert body_cal["calibration_stale"] is False
        assert body_cal["scene_track_id"] is None
        assert body_cal["track_id"] is None

        res_uncal = await httpx_client.post(
            f"/api/v1/tasks/{task.id}/annotations",
            json={
                "annotation_type": ann_type,
                "tool_unit_id": unit,
                "class_name": class_for_unit[unit],
                "geometry": geometry,
                "sensor_role": "camera_rear",
                "sensor_visibility": "occluded",
            },
            headers=_headers(token),
        )
        assert res_uncal.status_code == 201, res_uncal.text
        body_uncal = res_uncal.json()
        assert body_uncal["sensor_role"] == "camera_rear"
        assert body_uncal["sensor_dataset_item_id"] == str(cameras_rear[0].id)
        assert body_uncal["sensor_visibility"] == "occluded"
        assert body_uncal["calibration_revision"] is None
        assert body_uncal["calibration_digest"] is None
        assert body_uncal["calibration_stale"] is None

    bad_role = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations",
        json={
            "annotation_type": "bbox",
            "tool_unit_id": "bbox",
            "class_name": "sign",
            "geometry": _SIX_VECTOR_GEOMETRIES[0][2],
            "sensor_role": "camera_missing",
        },
        headers=_headers(token),
    )
    assert bad_role.status_code == 422
    assert bad_role.json()["detail"]["reason"] == "camera_role_not_linked"

    bad_3d_on_camera = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations",
        json={
            "annotation_type": "box_3d",
            "tool_unit_id": "lidar_box_3d",
            "class_name": "car",
            "geometry": _box_3d(),
            "sensor_role": "camera_front",
        },
        headers=_headers(token),
    )
    assert bad_3d_on_camera.status_code == 422

    bad_polyline_track = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations",
        json={
            "annotation_type": "polyline",
            "tool_unit_id": "polyline",
            "class_name": "lane",
            "geometry": _SIX_VECTOR_GEOMETRIES[4][2],
            "sensor_role": "camera_front",
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    assert bad_polyline_track.status_code == 422

    bad_visibility_without_role = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations",
        json={
            "annotation_type": "bbox",
            "tool_unit_id": "bbox",
            "class_name": "sign",
            "geometry": _SIX_VECTOR_GEOMETRIES[0][2],
            "sensor_visibility": "visible",
        },
        headers=_headers(token),
    )
    assert bad_visibility_without_role.status_code == 422

    bad_class = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations",
        json={
            "annotation_type": "bbox",
            "tool_unit_id": "bbox",
            "class_name": "car",
            "geometry": _SIX_VECTOR_GEOMETRIES[0][2],
            "sensor_role": "camera_front",
        },
        headers=_headers(token),
    )
    assert bad_class.status_code == 422


async def test_get_annotations_filtering_and_confirm_calibration(
    db_session, httpx_client, super_admin
):
    user, token = super_admin
    _project, _scene, tasks, _front, _rear, digest_v1 = await _seed_multimodal_scene(
        db_session,
        owner_id=user.id,
        frame_count=1,
        tool_bindings={
            "lidar_box_3d": {"classes": ["car"]},
            "bbox": {"classes": ["sign"]},
            "region": {"classes": ["lane"]},
        },
    )
    task = tasks[0]

    res_3d = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations",
        json={
            "annotation_type": "box_3d",
            "tool_unit_id": "lidar_box_3d",
            "class_name": "car",
            "geometry": _box_3d(),
        },
        headers=_headers(token),
    )
    assert res_3d.status_code == 201, res_3d.text
    ann_3d = res_3d.json()

    res_linked = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations",
        json={
            "annotation_type": "polygon",
            "tool_unit_id": "region",
            "class_name": "ignored_when_linked",
            "geometry": _SIX_VECTOR_GEOMETRIES[2][2],
            "sensor_role": "camera_front",
            "scene_track_id": ann_3d["scene_track_id"],
        },
        headers=_headers(token),
    )
    assert res_linked.status_code == 201, res_linked.text
    ann_linked = res_linked.json()
    assert ann_linked["class_name"] == "car"
    assert ann_linked["track_id"] == ann_3d["track_id"]
    assert ann_linked["scene_track_id"] == ann_3d["scene_track_id"]
    assert ann_linked["temporal_role"] == "sample"
    assert ann_linked["calibration_stale"] is False

    res_cam_front = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations",
        json={
            "annotation_type": "bbox",
            "tool_unit_id": "bbox",
            "class_name": "sign",
            "geometry": _SIX_VECTOR_GEOMETRIES[0][2],
            "sensor_role": "camera_front",
        },
        headers=_headers(token),
    )
    assert res_cam_front.status_code == 201, res_cam_front.text
    ann_front = res_cam_front.json()

    res_cam_rear = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations",
        json={
            "annotation_type": "polygon",
            "tool_unit_id": "region",
            "class_name": "lane",
            "geometry": _SIX_VECTOR_GEOMETRIES[2][2],
            "sensor_role": "camera_rear",
        },
        headers=_headers(token),
    )
    assert res_cam_rear.status_code == 201, res_cam_rear.text
    ann_rear = res_cam_rear.json()

    default_list = await httpx_client.get(
        f"/api/v1/tasks/{task.id}/annotations",
        headers=_headers(token),
    )
    assert default_list.status_code == 200
    assert [row["id"] for row in default_list.json()] == [ann_3d["id"]]
    assert default_list.json()[0]["calibration_stale"] is None

    all_list = await httpx_client.get(
        f"/api/v1/tasks/{task.id}/annotations",
        params={"include_camera_members": "true"},
        headers=_headers(token),
    )
    assert all_list.status_code == 200
    by_id = {row["id"]: row for row in all_list.json()}
    assert set(by_id) == {
        ann_3d["id"],
        ann_linked["id"],
        ann_front["id"],
        ann_rear["id"],
    }
    assert by_id[ann_3d["id"]]["calibration_stale"] is None
    assert by_id[ann_linked["id"]]["calibration_stale"] is False
    assert by_id[ann_front["id"]]["calibration_stale"] is False
    assert by_id[ann_rear["id"]]["calibration_stale"] is None

    front_only = await httpx_client.get(
        f"/api/v1/tasks/{task.id}/annotations",
        params={"sensor_role": "camera_front"},
        headers=_headers(token),
    )
    assert front_only.status_code == 200
    assert {row["id"] for row in front_only.json()} == {
        ann_linked["id"],
        ann_front["id"],
    }

    paged = await httpx_client.get(
        f"/api/v1/tasks/{task.id}/annotations/page",
        params={"sensor_role": "camera_front", "limit": 10},
        headers=_headers(token),
    )
    assert paged.status_code == 200
    assert {row["id"] for row in paged.json()["items"]} == {
        ann_linked["id"],
        ann_front["id"],
    }

    new_cal, digest_v2 = _calibration(fx=125.0)
    cal_patch = await httpx_client.patch(
        f"/api/v1/tasks/{task.id}/point-cloud/cameras/camera_front/calibration",
        json={
            "expected_revision": 1,
            "expected_digest": digest_v1,
            "calibration": new_cal.model_dump(mode="json"),
        },
        headers=_headers(token, **{"Idempotency-Key": str(uuid.uuid4())}),
    )
    assert cal_patch.status_code == 200, cal_patch.text
    assert cal_patch.json()["revision"] == 2
    assert cal_patch.json()["digest"] == digest_v2

    stale_list = await httpx_client.get(
        f"/api/v1/tasks/{task.id}/annotations",
        params={"sensor_role": "camera_front"},
        headers=_headers(token),
    )
    assert stale_list.status_code == 200
    assert all(row["calibration_stale"] is True for row in stale_list.json())

    confirm_res = await httpx_client.patch(
        f"/api/v1/tasks/{task.id}/annotations/{ann_front['id']}",
        json={"confirm_calibration": True},
        headers=_headers(token),
    )
    assert confirm_res.status_code == 200, confirm_res.text
    confirmed = confirm_res.json()
    assert confirmed["calibration_revision"] == 2
    assert confirmed["calibration_digest"] == digest_v2
    assert confirmed["calibration_stale"] is False
    assert confirmed["geometry"] == ann_front["geometry"]
    assert confirmed["version"] == ann_front["version"] + 1

    uncal_confirm = await httpx_client.patch(
        f"/api/v1/tasks/{task.id}/annotations/{ann_rear['id']}",
        json={"confirm_calibration": True},
        headers=_headers(token),
    )
    assert uncal_confirm.status_code == 422
    assert uncal_confirm.json()["detail"]["reason"] == "camera_calibration_missing"

    noop_confirm = await httpx_client.patch(
        f"/api/v1/tasks/{task.id}/annotations/{ann_front['id']}",
        json={"confirm_calibration": False},
        headers=_headers(token),
    )
    assert noop_confirm.status_code == 400


async def test_patch_camera_annotations_and_reclassify_guards(
    db_session, httpx_client, super_admin
):
    user, token = super_admin
    _project, _scene, tasks, _front, _rear, _digest = await _seed_multimodal_scene(
        db_session,
        owner_id=user.id,
        frame_count=1,
        tool_bindings={
            "lidar_box_3d": {"classes": ["car", "truck"]},
            "bbox": {"classes": ["sign", "cone"]},
            "region": {"classes": ["lane", "curb"]},
        },
    )
    task = tasks[0]

    ann_3d = (
        await httpx_client.post(
            f"/api/v1/tasks/{task.id}/annotations",
            json={
                "annotation_type": "box_3d",
                "tool_unit_id": "lidar_box_3d",
                "class_name": "car",
                "geometry": _box_3d(),
            },
            headers=_headers(token),
        )
    ).json()

    linked = (
        await httpx_client.post(
            f"/api/v1/tasks/{task.id}/annotations",
            json={
                "annotation_type": "bbox",
                "tool_unit_id": "bbox",
                "class_name": "car",
                "geometry": _SIX_VECTOR_GEOMETRIES[0][2],
                "sensor_role": "camera_front",
                "scene_track_id": ann_3d["scene_track_id"],
            },
            headers=_headers(token),
        )
    ).json()

    reclassify_linked = await httpx_client.patch(
        f"/api/v1/tasks/{task.id}/annotations/{linked['id']}",
        json={"class_name": "truck"},
        headers=_headers(token),
    )
    assert reclassify_linked.status_code == 409
    assert (
        reclassify_linked.json()["detail"]["reason"]
        == "camera_member_reclassify_via_3d_track"
    )

    track_before = await db_session.get(SceneTrack, uuid.UUID(ann_3d["scene_track_id"]))
    assert track_before is not None
    rev_before = track_before.revision

    patch_linked = await httpx_client.patch(
        f"/api/v1/tasks/{task.id}/annotations/{linked['id']}",
        json={
            "geometry": {"type": "bbox", "x": 0.15, "y": 0.25, "w": 0.2, "h": 0.2},
            "sensor_visibility": "truncated",
        },
        headers=_headers(token),
    )
    assert patch_linked.status_code == 200, patch_linked.text
    patched_linked = patch_linked.json()
    assert patched_linked["sensor_visibility"] == "truncated"
    assert patched_linked["temporal_role"] == "sample"
    await db_session.refresh(track_before)
    assert track_before.revision == rev_before + 1

    cam_track_ann = (
        await httpx_client.post(
            f"/api/v1/tasks/{task.id}/annotations",
            json={
                "annotation_type": "polygon",
                "tool_unit_id": "region",
                "class_name": "lane",
                "geometry": _SIX_VECTOR_GEOMETRIES[2][2],
                "sensor_role": "camera_front",
                "temporal_scope": "track",
                "track_id": "cam-poly-1",
            },
            headers=_headers(token),
        )
    ).json()
    assert cam_track_ann["scene_track_id"] is not None

    reclassify_cam_track = await httpx_client.patch(
        f"/api/v1/tasks/{task.id}/annotations/{cam_track_ann['id']}",
        json={"class_name": "curb"},
        headers=_headers(token),
    )
    assert reclassify_cam_track.status_code == 200, reclassify_cam_track.text
    assert reclassify_cam_track.json()["class_name"] == "curb"

    cam_track_row = await db_session.get(
        SceneTrack, uuid.UUID(cam_track_ann["scene_track_id"])
    )
    assert cam_track_row is not None
    await db_session.refresh(cam_track_row)
    assert cam_track_row.class_name == "curb"
    assert cam_track_row.owner_sensor_role == "camera_front"

    poly_to_multi = await httpx_client.patch(
        f"/api/v1/tasks/{task.id}/annotations/{cam_track_ann['id']}",
        json={"geometry": _SIX_VECTOR_GEOMETRIES[3][2]},
        headers=_headers(
            token, **{"If-Match": f'W/"{reclassify_cam_track.json()["version"]}"'}
        ),
    )
    assert poly_to_multi.status_code == 200, poly_to_multi.text
    assert poly_to_multi.json()["annotation_type"] == "multi_polygon"

    stale_etag = await httpx_client.patch(
        f"/api/v1/tasks/{task.id}/annotations/{cam_track_ann['id']}",
        json={"sensor_visibility": "occluded"},
        headers=_headers(token, **{"If-Match": 'W/"1"'}),
    )
    assert stale_etag.status_code == 409
    assert stale_etag.json()["detail"]["reason"] == "version_mismatch"


async def test_link_unlink_scene_track_cas_and_task_stats(
    db_session, httpx_client, super_admin
):
    user, token = super_admin
    _project, _scene, tasks, _front, _rear, _digest = await _seed_multimodal_scene(
        db_session,
        owner_id=user.id,
        frame_count=1,
        tool_bindings={
            "lidar_box_3d": {"classes": ["car"]},
            "bbox": {"classes": ["sign"]},
            "region": {"classes": ["lane"]},
        },
    )
    task = tasks[0]

    ann_3d = (
        await httpx_client.post(
            f"/api/v1/tasks/{task.id}/annotations",
            json={
                "annotation_type": "box_3d",
                "tool_unit_id": "lidar_box_3d",
                "class_name": "car",
                "geometry": _box_3d(),
            },
            headers=_headers(token),
        )
    ).json()

    standalone = (
        await httpx_client.post(
            f"/api/v1/tasks/{task.id}/annotations",
            json={
                "annotation_type": "bbox",
                "tool_unit_id": "bbox",
                "class_name": "sign",
                "geometry": _SIX_VECTOR_GEOMETRIES[0][2],
                "sensor_role": "camera_front",
            },
            headers=_headers(token),
        )
    ).json()

    await db_session.refresh(task)
    assert task.total_annotations == 2

    track_3d = await db_session.get(SceneTrack, uuid.UUID(ann_3d["scene_track_id"]))
    assert track_3d is not None
    await db_session.refresh(track_3d)
    rev_initial = track_3d.revision

    bad_ver = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations/{standalone['id']}/link-track",
        json={
            "target_scene_track_id": ann_3d["scene_track_id"],
            "expected_version": 99,
            "expected_track_revision": rev_initial,
        },
        headers=_headers(token),
    )
    assert bad_ver.status_code == 409
    assert bad_ver.json()["detail"]["reason"] == "version_mismatch"

    bad_rev = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations/{standalone['id']}/link-track",
        json={
            "target_scene_track_id": ann_3d["scene_track_id"],
            "expected_version": standalone["version"],
            "expected_track_revision": rev_initial + 10,
        },
        headers=_headers(token),
    )
    assert bad_rev.status_code == 409
    assert bad_rev.json()["detail"]["reason"] == "track_revision_mismatch"

    link_res = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations/{standalone['id']}/link-track",
        json={
            "target_scene_track_id": ann_3d["scene_track_id"],
            "expected_version": standalone["version"],
            "expected_track_revision": rev_initial,
        },
        headers=_headers(token),
    )
    assert link_res.status_code == 200, link_res.text
    linked = link_res.json()
    assert linked["scene_track_id"] == ann_3d["scene_track_id"]
    assert linked["track_id"] == ann_3d["track_id"]
    assert linked["class_name"] == "car"
    assert linked["temporal_role"] == "sample"
    assert linked["version"] == standalone["version"] + 1
    assert linked["calibration_stale"] is False

    await db_session.refresh(track_3d)
    assert track_3d.revision == rev_initial + 1
    await db_session.refresh(task)
    assert task.total_annotations == 1

    second_bbox = (
        await httpx_client.post(
            f"/api/v1/tasks/{task.id}/annotations",
            json={
                "annotation_type": "bbox",
                "tool_unit_id": "bbox",
                "class_name": "sign",
                "geometry": {"type": "bbox", "x": 0.5, "y": 0.5, "w": 0.2, "h": 0.2},
                "sensor_role": "camera_front",
            },
            headers=_headers(token),
        )
    ).json()
    dup_link = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations/{second_bbox['id']}/link-track",
        json={
            "target_scene_track_id": ann_3d["scene_track_id"],
            "expected_version": second_bbox["version"],
            "expected_track_revision": track_3d.revision,
        },
        headers=_headers(token),
    )
    assert dup_link.status_code == 409
    assert dup_link.json()["detail"]["reason"] == "camera_member_duplicate"

    cam_owned_track = (
        await httpx_client.post(
            f"/api/v1/tasks/{task.id}/annotations",
            json={
                "annotation_type": "polygon",
                "tool_unit_id": "region",
                "class_name": "lane",
                "geometry": _SIX_VECTOR_GEOMETRIES[2][2],
                "sensor_role": "camera_front",
                "temporal_scope": "track",
            },
            headers=_headers(token),
        )
    ).json()
    not_primary = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations/{second_bbox['id']}/link-track",
        json={
            "target_scene_track_id": cam_owned_track["scene_track_id"],
            "expected_version": second_bbox["version"],
        },
        headers=_headers(token),
    )
    assert not_primary.status_code == 409
    assert not_primary.json()["detail"]["reason"] == "target_track_not_primary"

    link_3d_self = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations/{ann_3d['id']}/link-track",
        json={
            "target_scene_track_id": None,
            "expected_version": ann_3d["version"],
        },
        headers=_headers(token),
    )
    assert link_3d_self.status_code == 422
    assert (
        link_3d_self.json()["detail"]["reason"]
        == "link_track_requires_camera_annotation"
    )

    unlink_bad_rev = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations/{linked['id']}/link-track",
        json={
            "target_scene_track_id": None,
            "expected_version": linked["version"],
            "expected_track_revision": rev_initial,
        },
        headers=_headers(token),
    )
    assert unlink_bad_rev.status_code == 409
    assert unlink_bad_rev.json()["detail"]["reason"] == "track_revision_mismatch"

    unlink_res = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations/{linked['id']}/link-track",
        json={
            "target_scene_track_id": None,
            "expected_version": linked["version"],
            "expected_track_revision": track_3d.revision,
        },
        headers=_headers(token),
    )
    assert unlink_res.status_code == 200, unlink_res.text
    unlinked = unlink_res.json()
    assert unlinked["scene_track_id"] is None
    assert unlinked["track_id"] is None
    assert unlinked["temporal_role"] == "sample"
    assert unlinked["version"] == linked["version"] + 1
    await db_session.refresh(track_3d)
    assert track_3d.revision == rev_initial + 2
    await db_session.refresh(task)
    assert task.total_annotations == 4


async def test_delete_camera_non_cascading_and_3d_cascading_only_linked(
    db_session, httpx_client, super_admin
):
    user, token = super_admin
    _project, _scene, tasks, _front, _rear, _digest = await _seed_multimodal_scene(
        db_session,
        owner_id=user.id,
        frame_count=1,
        tool_bindings={
            "lidar_box_3d": {"classes": ["car"]},
            "bbox": {"classes": ["sign"]},
            "region": {"classes": ["lane"]},
        },
    )
    task = tasks[0]

    ann_3d = (
        await httpx_client.post(
            f"/api/v1/tasks/{task.id}/annotations",
            json={
                "annotation_type": "box_3d",
                "tool_unit_id": "lidar_box_3d",
                "class_name": "car",
                "geometry": _box_3d(),
            },
            headers=_headers(token),
        )
    ).json()
    linked_bbox = (
        await httpx_client.post(
            f"/api/v1/tasks/{task.id}/annotations",
            json={
                "annotation_type": "bbox",
                "tool_unit_id": "bbox",
                "class_name": "car",
                "geometry": _SIX_VECTOR_GEOMETRIES[0][2],
                "sensor_role": "camera_front",
                "scene_track_id": ann_3d["scene_track_id"],
            },
            headers=_headers(token),
        )
    ).json()
    linked_poly = (
        await httpx_client.post(
            f"/api/v1/tasks/{task.id}/annotations",
            json={
                "annotation_type": "polygon",
                "tool_unit_id": "region",
                "class_name": "car",
                "geometry": _SIX_VECTOR_GEOMETRIES[2][2],
                "sensor_role": "camera_front",
                "scene_track_id": ann_3d["scene_track_id"],
            },
            headers=_headers(token),
        )
    ).json()
    standalone = (
        await httpx_client.post(
            f"/api/v1/tasks/{task.id}/annotations",
            json={
                "annotation_type": "bbox",
                "tool_unit_id": "bbox",
                "class_name": "sign",
                "geometry": _SIX_VECTOR_GEOMETRIES[0][2],
                "sensor_role": "camera_front",
            },
            headers=_headers(token),
        )
    ).json()

    del_cam = await httpx_client.delete(
        f"/api/v1/tasks/{task.id}/annotations/{linked_bbox['id']}",
        headers=_headers(token),
    )
    assert del_cam.status_code == 204
    remaining = await httpx_client.get(
        f"/api/v1/tasks/{task.id}/annotations",
        params={"include_camera_members": "true"},
        headers=_headers(token),
    )
    assert {row["id"] for row in remaining.json()} == {
        ann_3d["id"],
        linked_poly["id"],
        standalone["id"],
    }

    del_3d = await httpx_client.delete(
        f"/api/v1/tasks/{task.id}/annotations/{ann_3d['id']}",
        headers=_headers(token),
    )
    assert del_3d.status_code == 204
    after_3d_del = await httpx_client.get(
        f"/api/v1/tasks/{task.id}/annotations",
        params={"include_camera_members": "true"},
        headers=_headers(token),
    )
    assert [row["id"] for row in after_3d_del.json()] == [standalone["id"]]
    await db_session.refresh(task)
    assert task.total_annotations == 1


async def test_camera_owned_2d_scene_track_lifecycle_and_scope_merge_guard(
    db_session, httpx_client, super_admin
):
    user, token = super_admin
    (
        _project,
        _scene,
        tasks,
        cameras_front,
        _cameras_rear,
        _digest,
    ) = await _seed_multimodal_scene(
        db_session,
        owner_id=user.id,
        frame_count=5,
        tool_bindings={
            "lidar_box_3d": {"classes": ["car"]},
            "bbox": {"classes": ["car", "sign"]},
        },
    )

    cam_rows = []
    for frame in (0, 1, 2):
        res = await httpx_client.post(
            f"/api/v1/tasks/{tasks[frame].id}/annotations",
            json={
                "annotation_type": "bbox",
                "tool_unit_id": "bbox",
                "class_name": "car",
                "geometry": {
                    "type": "bbox",
                    "x": 0.1 + frame * 0.05,
                    "y": 0.2,
                    "w": 0.2,
                    "h": 0.2,
                },
                "sensor_role": "camera_front",
                "temporal_scope": "track",
                "track_id": "cam-track-1",
            },
            headers=_headers(token),
        )
        assert res.status_code == 201, res.text
        cam_rows.append(res.json())

    detail = await httpx_client.get(
        f"/api/v1/tasks/{tasks[1].id}/scene-tracks/cam-track-1",
        headers=_headers(token),
    )
    assert detail.status_code == 200, detail.text
    assert detail.json()["owner_sensor_role"] == "camera_front"
    assert detail.json()["members"]["total"] == 3

    split_result = await _exec_track_command(
        httpx_client,
        task_id=tasks[1].id,
        token=token,
        body={"kind": "split", "track_id": "cam-track-1", "frame_index": 1},
        key="cam-2d-split-op",
    )
    created_track_id = split_result["created_track_id"]
    assert created_track_id
    tail_track = (
        await db_session.execute(
            select(SceneTrack).where(SceneTrack.track_id == created_track_id)
        )
    ).scalar_one()
    assert tail_track.owner_sensor_role == "camera_front"

    revert_split = await httpx_client.post(
        f"/api/v1/tasks/{tasks[1].id}/scene-track-commands/{split_result['operation_id']}/revert",
        json={"idempotency_key": "cam-2d-split-revert"},
        headers=_headers(token),
    )
    assert revert_split.status_code == 200, revert_split.text

    absent_result = await _exec_track_command(
        httpx_client,
        task_id=tasks[1].id,
        token=token,
        body={
            "kind": "mark_absent",
            "track_id": "cam-track-1",
            "frame_index": 1,
            "resume_frame": 2,
            "confirm_member_deactivation": True,
        },
        key="cam-2d-absent-op",
    )
    assert absent_result["status"] == "committed"

    resume_result = await _exec_track_command(
        httpx_client,
        task_id=tasks[1].id,
        token=token,
        body={
            "kind": "resume",
            "track_id": "cam-track-1",
            "resume_frame": 1,
            "source_annotation_id": cam_rows[0]["id"],
        },
        key="cam-2d-resume-op",
    )
    assert resume_result["status"] == "committed"
    resumed_list = await httpx_client.get(
        f"/api/v1/tasks/{tasks[1].id}/annotations",
        params={"sensor_role": "camera_front"},
        headers=_headers(token),
    )
    assert resumed_list.status_code == 200
    resumed_rows = [
        row for row in resumed_list.json() if row["track_id"] == "cam-track-1"
    ]
    assert len(resumed_rows) == 1
    assert resumed_rows[0]["sensor_role"] == "camera_front"
    assert resumed_rows[0]["sensor_dataset_item_id"] == str(cameras_front[1].id)
    assert resumed_rows[0]["calibration_revision"] == 1

    term_result = await _exec_track_command(
        httpx_client,
        task_id=tasks[1].id,
        token=token,
        body={
            "kind": "terminate",
            "track_id": "cam-track-1",
            "frame_index": 1,
            "confirm_member_deactivation": True,
        },
        key="cam-2d-terminate-op",
    )
    assert term_result["status"] == "committed"
    revert_term = await httpx_client.post(
        f"/api/v1/tasks/{tasks[1].id}/scene-track-commands/{term_result['operation_id']}/revert",
        json={"idempotency_key": "cam-2d-terminate-revert"},
        headers=_headers(token),
    )
    assert revert_term.status_code == 200, revert_term.text

    cam_track_2 = await httpx_client.post(
        f"/api/v1/tasks/{tasks[4].id}/annotations",
        json={
            "annotation_type": "bbox",
            "tool_unit_id": "bbox",
            "class_name": "car",
            "geometry": _SIX_VECTOR_GEOMETRIES[0][2],
            "sensor_role": "camera_front",
            "temporal_scope": "track",
            "track_id": "cam-track-2",
        },
        headers=_headers(token),
    )
    assert cam_track_2.status_code == 201, cam_track_2.text

    merge_same = await _exec_track_command(
        httpx_client,
        task_id=tasks[0].id,
        token=token,
        body={
            "kind": "merge",
            "track_id": "cam-track-1",
            "secondary_track_id": "cam-track-2",
        },
        key="cam-2d-merge-same-scope",
    )
    assert merge_same["status"] == "committed"

    lidar_3d = await httpx_client.post(
        f"/api/v1/tasks/{tasks[3].id}/annotations",
        json={
            "annotation_type": "box_3d",
            "tool_unit_id": "lidar_box_3d",
            "class_name": "car",
            "geometry": _box_3d(),
            "track_id": "lidar-track-3d",
        },
        headers=_headers(token),
    )
    assert lidar_3d.status_code == 201, lidar_3d.text

    cam_rear_track = await httpx_client.post(
        f"/api/v1/tasks/{tasks[3].id}/annotations",
        json={
            "annotation_type": "bbox",
            "tool_unit_id": "bbox",
            "class_name": "car",
            "geometry": _SIX_VECTOR_GEOMETRIES[0][2],
            "sensor_role": "camera_rear",
            "temporal_scope": "track",
            "track_id": "cam-rear-track",
        },
        headers=_headers(token),
    )
    assert cam_rear_track.status_code == 201, cam_rear_track.text

    cross_3d = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/scene-track-commands/preview",
        json={
            "kind": "merge",
            "track_id": "cam-track-1",
            "secondary_track_id": "lidar-track-3d",
        },
        headers=_headers(token),
    )
    assert cross_3d.status_code == 409
    assert cross_3d.json()["detail"]["reason"] == "track_sensor_scope_conflict"

    cross_cam = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/scene-track-commands/preview",
        json={
            "kind": "merge",
            "track_id": "cam-track-1",
            "secondary_track_id": "cam-rear-track",
        },
        headers=_headers(token),
    )
    assert cross_cam.status_code == 409
    assert cross_cam.json()["detail"]["reason"] == "track_sensor_scope_conflict"


async def test_scene_timeline_separated_counts_and_legacy_camera_members_coexistence(
    db_session, httpx_client, super_admin
):
    user, token = super_admin
    _project, _scene, tasks, _front, _rear, _digest = await _seed_multimodal_scene(
        db_session,
        owner_id=user.id,
        frame_count=3,
        tool_bindings={
            "lidar_box_3d": {"classes": ["car"]},
            "bbox": {"classes": ["sign"]},
            "region": {"classes": ["lane"]},
            "polyline": {"classes": ["lane"]},
        },
    )

    box0 = (
        await httpx_client.post(
            f"/api/v1/tasks/{tasks[0].id}/annotations",
            json={
                "annotation_type": "box_3d",
                "tool_unit_id": "lidar_box_3d",
                "class_name": "car",
                "geometry": _box_3d(10.0),
                "track_id": "trk-lidar",
            },
            headers=_headers(token),
        )
    ).json()
    box2 = (
        await httpx_client.post(
            f"/api/v1/tasks/{tasks[2].id}/annotations",
            json={
                "annotation_type": "box_3d",
                "tool_unit_id": "lidar_box_3d",
                "class_name": "car",
                "geometry": _box_3d(12.0),
                "track_id": "trk-lidar",
            },
            headers=_headers(token),
        )
    ).json()
    assert box0["scene_track_id"] == box2["scene_track_id"]

    linked_cam0 = (
        await httpx_client.post(
            f"/api/v1/tasks/{tasks[0].id}/annotations",
            json={
                "annotation_type": "bbox",
                "tool_unit_id": "bbox",
                "class_name": "car",
                "geometry": _SIX_VECTOR_GEOMETRIES[0][2],
                "sensor_role": "camera_front",
                "scene_track_id": box0["scene_track_id"],
            },
            headers=_headers(token),
        )
    ).json()
    await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "annotation_type": "polygon",
            "tool_unit_id": "region",
            "class_name": "lane",
            "geometry": _SIX_VECTOR_GEOMETRIES[2][2],
            "sensor_role": "camera_front",
        },
        headers=_headers(token),
    )
    await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "annotation_type": "polyline",
            "tool_unit_id": "polyline",
            "class_name": "lane",
            "geometry": _SIX_VECTOR_GEOMETRIES[4][2],
            "sensor_role": "camera_rear",
        },
        headers=_headers(token),
    )

    for frame in (1, 2):
        cam_res = await httpx_client.post(
            f"/api/v1/tasks/{tasks[frame].id}/annotations",
            json={
                "annotation_type": "bbox",
                "tool_unit_id": "bbox",
                "class_name": "sign",
                "geometry": _SIX_VECTOR_GEOMETRIES[0][2],
                "sensor_role": "camera_front",
                "temporal_scope": "track",
                "track_id": "trk-cam-front",
            },
            headers=_headers(token),
        )
        assert cam_res.status_code == 201, cam_res.text

    timeline = await httpx_client.get(
        f"/api/v1/tasks/{tasks[0].id}/scene-timeline",
        params={"start_frame": 0, "end_frame": 2, "include_tracks": "true"},
        headers=_headers(token),
    )
    assert timeline.status_code == 200, timeline.text
    body = timeline.json()
    frames = {row["frame_index"]: row for row in body["frames"]}
    assert frames[0]["annotation_count"] == 1
    assert frames[0]["class_counts"] == {"car": 1}
    assert frames[0]["camera_annotation_counts"] == {
        "camera_front": 2,
        "camera_rear": 1,
    }
    assert frames[1]["annotation_count"] == 0
    assert frames[1]["class_counts"] == {}
    assert frames[1]["camera_annotation_counts"] == {"camera_front": 1}
    assert frames[2]["annotation_count"] == 1
    assert frames[2]["class_counts"] == {"car": 1}
    assert frames[2]["camera_annotation_counts"] == {"camera_front": 1}

    tracks_by_id = {row["track_id"]: row for row in body["tracks"]}
    assert tracks_by_id["trk-lidar"] == {
        "track_id": "trk-lidar",
        "class_name": "car",
        "owner_sensor_role": None,
        "spans": [
            {"start_frame": 0, "end_frame": 0},
            {"start_frame": 2, "end_frame": 2},
        ],
        "keyframes": [0, 2],
    }
    assert tracks_by_id["trk-cam-front"] == {
        "track_id": "trk-cam-front",
        "class_name": "sign",
        "owner_sensor_role": "camera_front",
        "spans": [{"start_frame": 1, "end_frame": 2}],
        "keyframes": [1, 2],
    }

    legacy = await httpx_client.get(
        f"/api/v1/tasks/{tasks[0].id}/point-cloud/camera-members",
        headers=_headers(token),
    )
    assert legacy.status_code == 200, legacy.text
    assert [row["id"] for row in legacy.json()["items"]] == [linked_cam0["id"]]
    assert (
        await db_session.scalar(
            select(Annotation.id).where(Annotation.id == uuid.UUID(linked_cam0["id"]))
        )
    ) is not None
