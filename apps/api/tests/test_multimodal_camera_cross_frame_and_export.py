"""End-to-end tests for multimodal 2D camera cross-frame propagation, interpolation, native JSON roundtrip, and coco-multicamera v2 export."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
import uuid
import zipfile

from pycocotools.coco import COCO
import pytest
from sqlalchemy import select

from app.db.models.annotation import Annotation
from app.db.models.async_job import AsyncJob
from app.db.models.dataset import Dataset, DatasetItem, ProjectDataset, Scene
from app.db.models.dataset_asset import DatasetAsset, DatasetAssetLocation
from app.db.models.scene_track import SceneTrack
from app.db.models.task import Task
from app.modules.assets_catalog.spatial_values import (
    SensorCalibration,
    calibration_digest,
)
from app.schemas.export import LidarExportOptions
from app.schemas.native_json import NativeJsonEnvelope
from app.services import storage_access
from app.services.annotations_import import import_native_json_annotations
from app.services.dataset_assets import LEGACY_LOCATION_ID, ensure_legacy_bindings
from app.services.exporting import lidar_inputs
from app.services.exporting.lidar import (
    LidarCameraExportCtx,
    build_kitti_lidar_frame,
)
from app.services.exporting.lidar_frozen import FrozenLidar
from app.services.exporting.lidar_preflight import preflight_lidar_export
from app.services.exporting.packaging import build_export_zip
from app.services.exporting.service import ExportService
from app.services.task_dataset_link import link_items
from app.workers.cross_frame_job import execute_cross_frame_job
from tests.factory import create_project
from tests.test_cross_frame_jobs import _create_actor, cf_client, cf_session

__all__ = ["cf_client", "cf_session"]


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


def _all_tool_bindings() -> dict:
    return {
        "lidar_box_3d": {"enabled": True, "classes": [{"name": "car"}]},
        "bbox": {"enabled": True, "classes": [{"name": "car"}, {"name": "sign"}]},
        "rotated_bbox": {
            "enabled": True,
            "classes": [{"name": "car"}, {"name": "sign"}],
        },
        "region": {"enabled": True, "classes": [{"name": "sign"}, {"name": "cone"}]},
        "polyline": {"enabled": True, "classes": [{"name": "lane"}]},
        "keypoint": {"enabled": True, "classes": [{"name": "person"}]},
    }


async def _register_item_original(
    db,
    item: DatasetItem,
    *,
    media_type: str,
    size_bytes: int = 256,
) -> None:
    await ensure_legacy_bindings(db)
    await storage_access.ensure(db, LEGACY_LOCATION_ID)
    digest = hashlib.sha256(f"{item.id}:{item.file_path}".encode()).hexdigest()
    orig_width, orig_height = item.width, item.height
    item.file_size = size_bytes
    item.content_hash = digest
    await db.flush()
    if orig_width is not None or orig_height is not None:
        from sqlalchemy import update as sa_update

        await db.execute(
            sa_update(DatasetItem)
            .where(DatasetItem.id == item.id)
            .values(width=orig_width, height=orig_height)
        )
        await db.flush()
    asset = await db.scalar(
        select(DatasetAsset).where(DatasetAsset.dataset_item_id == item.id)
    )
    if asset is None:
        asset = DatasetAsset(
            id=uuid.uuid4(),
            dataset_item_id=item.id,
            media_type=media_type,
        )
        db.add(asset)
    asset.verification_state = "verified"
    asset.checksum_algorithm = "sha256"
    asset.checksum_value = digest
    asset.size_bytes = size_bytes
    await db.flush()
    db.add(
        DatasetAssetLocation(
            asset_id=asset.id,
            location_id=LEGACY_LOCATION_ID,
            bucket="saved-multimodal-originals",
            object_key=item.file_path,
            role="managed_original",
            reference_state="present",
        )
    )
    await db.flush()


async def _seed_multimodal_scene(
    db,
    *,
    owner_id: uuid.UUID,
    frame_count: int = 3,
    front_frames: set[int] | None = None,
    rear_frames: set[int] | None = None,
    register_originals: bool = False,
    display_id_prefix: str | None = None,
    file_path_prefix: str | None = None,
    scene_name: str | None = None,
):
    project = await create_project(db, owner_id=owner_id, type_key="lidar")
    project.data_type = "lidar"
    project.tool_bindings = _all_tool_bindings()
    dataset = Dataset(
        display_id=f"DS-MM3-{uuid.uuid4().hex[:6]}",
        name=f"mm3-{uuid.uuid4().hex[:6]}",
        data_type="point_cloud",
        created_by=owner_id,
        metadata_={"axis_convention": "iso_8855"},
    )
    db.add(dataset)
    await db.flush()
    db.add(ProjectDataset(project_id=project.id, dataset_id=dataset.id))
    scene = Scene(
        display_id=f"SCN-MM3-{uuid.uuid4().hex[:6]}",
        dataset_id=dataset.id,
        name=scene_name or f"scene-mm3-{uuid.uuid4().hex[:6]}",
    )
    db.add(scene)
    await db.flush()

    cal, digest = _calibration()
    prefix = file_path_prefix or f"mm3-{uuid.uuid4().hex[:6]}"
    tasks: dict[int, Task] = {}
    cameras_front: dict[int, DatasetItem] = {}
    cameras_rear: dict[int, DatasetItem] = {}
    for frame in range(frame_count):
        lidar_item = DatasetItem(
            dataset_id=dataset.id,
            file_name=f"{frame:06d}.pcd",
            file_path=f"{prefix}/{frame:06d}.pcd",
            file_type="point_cloud",
            file_size=1024,
            content_hash=f"mm3-hash-{uuid.uuid4().hex[:8]}",
            scene_id=scene.id,
            frame_index=frame,
        )
        db.add(lidar_item)
        links_spec: list[tuple[uuid.UUID, str, str]] = []
        await db.flush()
        links_spec.append((lidar_item.id, "primary_lidar", "LiDAR"))
        if register_originals:
            await _register_item_original(db, lidar_item, media_type="point_cloud")

        if front_frames is None or frame in front_frames:
            front_item = DatasetItem(
                dataset_id=dataset.id,
                file_name=f"front_{frame:06d}.jpg",
                file_path=f"{prefix}/front_{frame:06d}.jpg",
                file_type="image",
                file_size=1024,
                width=200,
                height=120,
                scene_id=scene.id,
                frame_index=frame,
                metadata_={"calibration": cal.model_dump(mode="json")},
            )
            db.add(front_item)
            await db.flush()
            if register_originals:
                await _register_item_original(db, front_item, media_type="image")
            cameras_front[frame] = front_item
            links_spec.append((front_item.id, "camera_front", "Front Camera"))

        if rear_frames is None or frame in rear_frames:
            rear_item = DatasetItem(
                dataset_id=dataset.id,
                file_name=f"rear_{frame:06d}.jpg",
                file_path=f"{prefix}/rear_{frame:06d}.jpg",
                file_type="image",
                file_size=1024,
                width=200,
                height=120,
                scene_id=scene.id,
                frame_index=frame,
                metadata_={},
            )
            db.add(rear_item)
            await db.flush()
            if register_originals:
                await _register_item_original(db, rear_item, media_type="image")
            cameras_rear[frame] = rear_item
            links_spec.append((rear_item.id, "camera_rear", "Rear Camera"))

        display_id = (
            f"{display_id_prefix}-{frame:03d}"
            if display_id_prefix
            else f"T-MM3-{uuid.uuid4().hex[:7]}"
        )
        task = Task(
            project_id=project.id,
            dataset_item_id=lidar_item.id,
            display_id=display_id,
            file_name=lidar_item.file_name,
            file_path=lidar_item.file_path,
            file_type="point_cloud",
            status="pending",
        )
        db.add(task)
        await db.flush()
        await link_items(db, task.id, links_spec)
        tasks[frame] = task

    await db.commit()
    db.expunge_all()
    return project, scene, tasks, cameras_front, cameras_rear, cal, digest


class _FrozenLidarDelivery(FrozenLidar):
    def __init__(self, snapshot: dict):
        super().__init__(snapshot)
        self.expires_at = datetime.now(timezone.utc) + timedelta(hours=1)

    def entry(self, task_id: uuid.UUID, role: str) -> dict:
        item = self.links_by_task[task_id][role][1]
        return {
            "presigned_url": f"https://storage.example/{item.file_path}",
            "expires_at": self.expires_at.isoformat(),
            "sha256": item.content_hash or ("0" * 64),
            "size_bytes": item.file_size or 256,
        }


async def test_camera_single_propagate_and_batch_propagate_scopes(
    db_session, httpx_client, super_admin
):
    user, token = super_admin
    (
        _project,
        _scene,
        tasks,
        cameras_front,
        cameras_rear,
        _cal,
        digest,
    ) = await _seed_multimodal_scene(
        db_session,
        owner_id=user.id,
        frame_count=3,
        front_frames={0, 1, 2},
        rear_frames={0, 1},
    )

    box3d_resp = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "box_3d",
            "tool_unit_id": "lidar_box_3d",
            "geometry": _box_3d(10.0),
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    assert box3d_resp.status_code == 201, box3d_resp.text
    box3d = box3d_resp.json()

    linked_cam_resp = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "bbox",
            "tool_unit_id": "bbox",
            "geometry": {"type": "bbox", "x": 0.1, "y": 0.2, "w": 0.2, "h": 0.2},
            "sensor_role": "camera_front",
            "sensor_visibility": "visible",
            "scene_track_id": box3d["scene_track_id"],
        },
        headers=_headers(token),
    )
    assert linked_cam_resp.status_code == 201, linked_cam_resp.text
    linked_cam = linked_cam_resp.json()

    owned_front_resp = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "sign",
            "annotation_type": "bbox",
            "tool_unit_id": "bbox",
            "geometry": {"type": "bbox", "x": 0.5, "y": 0.1, "w": 0.15, "h": 0.2},
            "sensor_role": "camera_front",
            "sensor_visibility": "occluded",
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    assert owned_front_resp.status_code == 201, owned_front_resp.text
    owned_front = owned_front_resp.json()

    rear_rot_resp = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "sign",
            "annotation_type": "rotated_bbox",
            "tool_unit_id": "rotated_bbox",
            "geometry": {
                "type": "rotated_bbox",
                "cx": 0.4,
                "cy": 0.5,
                "w": 0.2,
                "h": 0.1,
                "angle": 25.0,
            },
            "sensor_role": "camera_rear",
            "sensor_visibility": "visible",
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    assert rear_rot_resp.status_code == 201, rear_rot_resp.text
    rear_rot = rear_rot_resp.json()

    mismatch_resp = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations/{owned_front['id']}/propagate-to-task",
        json={"target_task_id": str(tasks[1].id), "sensor_scope": "primary"},
        headers=_headers(token),
    )
    assert mismatch_resp.status_code == 422

    prop_owned = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations/{owned_front['id']}/propagate-to-task",
        json={
            "target_task_id": str(tasks[1].id),
            "sensor_scope": "camera",
            "sensor_role": "camera_front",
        },
        headers=_headers(token),
    )
    assert prop_owned.status_code == 201, prop_owned.text
    prop_owned_ann = prop_owned.json()["annotation"]
    assert prop_owned_ann["sensor_role"] == "camera_front"
    assert prop_owned_ann["sensor_dataset_item_id"] == str(cameras_front[1].id)
    assert prop_owned_ann["sensor_visibility"] == "occluded"
    assert prop_owned_ann["calibration_revision"] == 1
    assert prop_owned_ann["calibration_digest"] == digest
    assert prop_owned_ann["calibration_stale"] is False
    assert prop_owned_ann["scene_track_id"] == owned_front["scene_track_id"]
    assert prop_owned_ann["temporal_role"] == "derived"

    db_session.expire_all()
    src_owned_row = await db_session.get(Annotation, uuid.UUID(owned_front["id"]))
    assert src_owned_row is not None
    assert src_owned_row.temporal_role == "keyframe"
    owned_track = await db_session.get(
        SceneTrack, uuid.UUID(owned_front["scene_track_id"])
    )
    assert owned_track is not None
    assert owned_track.owner_sensor_role == "camera_front"

    prop_linked = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations/{linked_cam['id']}/propagate-to-task",
        json={
            "target_task_id": str(tasks[1].id),
            "sensor_scope": "camera",
            "sensor_role": "camera_front",
        },
        headers=_headers(token),
    )
    assert prop_linked.status_code == 201, prop_linked.text
    prop_linked_ann = prop_linked.json()["annotation"]
    assert prop_linked_ann["scene_track_id"] == box3d["scene_track_id"]
    assert prop_linked_ann["sensor_dataset_item_id"] == str(cameras_front[1].id)

    db_session.expire_all()
    src_linked_row = await db_session.get(Annotation, uuid.UUID(linked_cam["id"]))
    assert src_linked_row is not None
    assert src_linked_row.temporal_role == "sample"

    prop_rear = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations/{rear_rot['id']}/propagate-to-task",
        json={"target_task_id": str(tasks[1].id), "sensor_scope": "camera"},
        headers=_headers(token),
    )
    assert prop_rear.status_code == 201, prop_rear.text
    prop_rear_ann = prop_rear.json()["annotation"]
    assert prop_rear_ann["sensor_role"] == "camera_rear"
    assert prop_rear_ann["sensor_dataset_item_id"] == str(cameras_rear[1].id)
    assert prop_rear_ann["calibration_revision"] is None
    assert prop_rear_ann["calibration_digest"] is None

    prop_rear_missing = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations/{rear_rot['id']}/propagate-to-task",
        json={"target_task_id": str(tasks[2].id), "sensor_scope": "camera"},
        headers=_headers(token),
    )
    assert prop_rear_missing.status_code == 422

    batch_cam = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations/propagate-batch",
        json={
            "target_task_id": str(tasks[2].id),
            "sensor_scope": "camera",
            "sensor_role": "camera_front",
        },
        headers=_headers(token),
    )
    assert batch_cam.status_code == 201, batch_cam.text
    cam_items = batch_cam.json()["items"]
    assert len(cam_items) == 2
    assert {item["annotation"]["sensor_role"] for item in cam_items} == {"camera_front"}
    assert {item["annotation"]["sensor_dataset_item_id"] for item in cam_items} == {
        str(cameras_front[2].id)
    }

    frame2_primary = await httpx_client.get(
        f"/api/v1/tasks/{tasks[2].id}/annotations",
        headers=_headers(token),
    )
    assert frame2_primary.status_code == 200
    assert frame2_primary.json() == []

    batch_all = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations/propagate-batch",
        json={
            "target_task_id": str(tasks[2].id),
            "annotation_ids": [box3d["id"]],
            "sensor_scope": "all",
        },
        headers=_headers(token),
    )
    assert batch_all.status_code == 201, batch_all.text
    all_items = batch_all.json()["items"]
    assert len(all_items) == 1
    assert all_items[0]["annotation"]["annotation_type"] == "box_3d"
    assert all_items[0]["annotation"]["sensor_role"] is None


async def test_camera_interpolate_range_geometries_scopes_and_rejections(
    db_session, httpx_client, super_admin
):
    user, token = super_admin
    (
        _project,
        _scene,
        tasks,
        cameras_front,
        cameras_rear,
        _cal,
        digest,
    ) = await _seed_multimodal_scene(
        db_session,
        owner_id=user.id,
        frame_count=4,
        front_frames={0, 1, 3},
        rear_frames={0, 1, 2, 3},
    )

    front_0 = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "sign",
            "annotation_type": "bbox",
            "tool_unit_id": "bbox",
            "geometry": {"type": "bbox", "x": 0.1, "y": 0.2, "w": 0.2, "h": 0.2},
            "sensor_role": "camera_front",
            "sensor_visibility": "visible",
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    assert front_0.status_code == 201, front_0.text
    front_track = front_0.json()["track_id"]

    front_3 = await httpx_client.post(
        f"/api/v1/tasks/{tasks[3].id}/annotations",
        json={
            "class_name": "sign",
            "annotation_type": "bbox",
            "tool_unit_id": "bbox",
            "geometry": {"type": "bbox", "x": 0.4, "y": 0.5, "w": 0.2, "h": 0.2},
            "sensor_role": "camera_front",
            "sensor_visibility": "visible",
            "temporal_scope": "track",
            "track_id": front_track,
        },
        headers=_headers(token),
    )
    assert front_3.status_code == 201, front_3.text

    interp_front = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations/interpolate-range",
        json={
            "track_id": front_track,
            "to_task_id": str(tasks[3].id),
            "sensor_scope": "camera",
            "sensor_role": "camera_front",
        },
        headers=_headers(token),
    )
    assert interp_front.status_code == 201, interp_front.text
    body = interp_front.json()
    assert len(body["annotations"]) == 1
    assert body["skipped_frames"] == [2]
    mid_bbox = body["annotations"][0]
    assert mid_bbox["task_id"] == str(tasks[1].id)
    assert mid_bbox["source"] == "interpolated"
    assert mid_bbox["temporal_role"] == "derived"
    assert mid_bbox["sensor_role"] == "camera_front"
    assert mid_bbox["sensor_dataset_item_id"] == str(cameras_front[1].id)
    assert mid_bbox["calibration_revision"] == 1
    assert mid_bbox["calibration_digest"] == digest
    assert mid_bbox["geometry"]["x"] == pytest.approx(0.2, abs=1e-6)
    assert mid_bbox["geometry"]["y"] == pytest.approx(0.3, abs=1e-6)

    rot_0 = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "sign",
            "annotation_type": "rotated_bbox",
            "tool_unit_id": "rotated_bbox",
            "geometry": {
                "type": "rotated_bbox",
                "cx": 0.2,
                "cy": 0.5,
                "w": 0.2,
                "h": 0.1,
                "angle": 350.0,
            },
            "sensor_role": "camera_rear",
            "sensor_visibility": "visible",
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    assert rot_0.status_code == 201, rot_0.text
    rot_track = rot_0.json()["track_id"]
    rot_2 = await httpx_client.post(
        f"/api/v1/tasks/{tasks[2].id}/annotations",
        json={
            "class_name": "sign",
            "annotation_type": "rotated_bbox",
            "tool_unit_id": "rotated_bbox",
            "geometry": {
                "type": "rotated_bbox",
                "cx": 0.6,
                "cy": 0.5,
                "w": 0.2,
                "h": 0.1,
                "angle": 10.0,
            },
            "sensor_role": "camera_rear",
            "sensor_visibility": "visible",
            "temporal_scope": "track",
            "track_id": rot_track,
        },
        headers=_headers(token),
    )
    assert rot_2.status_code == 201, rot_2.text
    interp_rot = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations/interpolate-range",
        json={
            "track_id": rot_track,
            "to_task_id": str(tasks[2].id),
            "sensor_scope": "camera",
            "sensor_role": "camera_rear",
        },
        headers=_headers(token),
    )
    assert interp_rot.status_code == 201, interp_rot.text
    mid_rot = interp_rot.json()["annotations"][0]
    assert mid_rot["sensor_dataset_item_id"] == str(cameras_rear[1].id)
    assert mid_rot["calibration_revision"] is None
    assert mid_rot["calibration_digest"] is None
    assert mid_rot["geometry"]["cx"] == pytest.approx(0.4, abs=1e-6)
    assert (
        abs(mid_rot["geometry"]["angle"]) < 1e-6
        or abs(mid_rot["geometry"]["angle"] - 360.0) < 1e-6
    )

    kp_0 = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "person",
            "annotation_type": "keypoint",
            "tool_unit_id": "keypoint",
            "geometry": {
                "type": "keypoint",
                "points": [{"x": 0.2, "y": 0.2, "v": 2}, {"x": 0.4, "y": 0.4, "v": 2}],
            },
            "sensor_role": "camera_rear",
            "sensor_visibility": "visible",
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    assert kp_0.status_code == 201, kp_0.text
    kp_track = kp_0.json()["track_id"]
    kp_2 = await httpx_client.post(
        f"/api/v1/tasks/{tasks[2].id}/annotations",
        json={
            "class_name": "person",
            "annotation_type": "keypoint",
            "tool_unit_id": "keypoint",
            "geometry": {
                "type": "keypoint",
                "points": [{"x": 0.6, "y": 0.6, "v": 2}, {"x": 0.8, "y": 0.8, "v": 2}],
            },
            "sensor_role": "camera_rear",
            "sensor_visibility": "visible",
            "temporal_scope": "track",
            "track_id": kp_track,
        },
        headers=_headers(token),
    )
    assert kp_2.status_code == 201, kp_2.text
    interp_kp = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations/interpolate-range",
        json={
            "track_id": kp_track,
            "to_task_id": str(tasks[2].id),
            "sensor_scope": "camera",
            "sensor_role": "camera_rear",
        },
        headers=_headers(token),
    )
    assert interp_kp.status_code == 201, interp_kp.text
    assert interp_kp.json()["annotations"][0]["geometry"]["points"][0][
        "x"
    ] == pytest.approx(0.4, abs=1e-6)

    poly_0 = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "cone",
            "annotation_type": "polygon",
            "tool_unit_id": "region",
            "geometry": {
                "type": "polygon",
                "points": [[0.1, 0.1], [0.2, 0.1], [0.15, 0.2]],
            },
            "sensor_role": "camera_rear",
            "sensor_visibility": "visible",
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    assert poly_0.status_code == 201, poly_0.text
    poly_track = poly_0.json()["track_id"]
    poly_2 = await httpx_client.post(
        f"/api/v1/tasks/{tasks[2].id}/annotations",
        json={
            "class_name": "cone",
            "annotation_type": "polygon",
            "tool_unit_id": "region",
            "geometry": {
                "type": "polygon",
                "points": [[0.3, 0.3], [0.4, 0.3], [0.35, 0.4]],
            },
            "sensor_role": "camera_rear",
            "sensor_visibility": "visible",
            "temporal_scope": "track",
            "track_id": poly_track,
        },
        headers=_headers(token),
    )
    assert poly_2.status_code == 201, poly_2.text
    interp_poly = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations/interpolate-range",
        json={
            "track_id": poly_track,
            "to_task_id": str(tasks[2].id),
            "sensor_scope": "camera",
            "sensor_role": "camera_rear",
        },
        headers=_headers(token),
    )
    assert interp_poly.status_code == 422

    polyline_track_reject = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "lane",
            "annotation_type": "polyline",
            "tool_unit_id": "polyline",
            "geometry": {"type": "polyline", "points": [[0.1, 0.2], [0.5, 0.6]]},
            "sensor_role": "camera_rear",
            "sensor_visibility": "visible",
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    assert polyline_track_reject.status_code == 422

    box3d_0 = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "box_3d",
            "tool_unit_id": "lidar_box_3d",
            "geometry": _box_3d(10.0),
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    assert box3d_0.status_code == 201, box3d_0.text
    shared_track_id = box3d_0.json()["track_id"]
    shared_scene_track_id = box3d_0.json()["scene_track_id"]

    manual_mid_3d = await httpx_client.post(
        f"/api/v1/tasks/{tasks[1].id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "box_3d",
            "tool_unit_id": "lidar_box_3d",
            "geometry": _box_3d(99.0),
            "temporal_scope": "track",
            "track_id": shared_track_id,
        },
        headers=_headers(token),
    )
    assert manual_mid_3d.status_code == 201, manual_mid_3d.text
    manual_mid_3d_id = uuid.UUID(manual_mid_3d.json()["id"])

    box3d_3 = await httpx_client.post(
        f"/api/v1/tasks/{tasks[3].id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "box_3d",
            "tool_unit_id": "lidar_box_3d",
            "geometry": _box_3d(16.0),
            "temporal_scope": "track",
            "track_id": shared_track_id,
        },
        headers=_headers(token),
    )
    assert box3d_3.status_code == 201, box3d_3.text

    for frame_idx, x_val in ((0, 0.1), (3, 0.7)):
        resp = await httpx_client.post(
            f"/api/v1/tasks/{tasks[frame_idx].id}/annotations",
            json={
                "class_name": "car",
                "annotation_type": "bbox",
                "tool_unit_id": "bbox",
                "geometry": {"type": "bbox", "x": x_val, "y": 0.2, "w": 0.2, "h": 0.2},
                "sensor_role": "camera_front",
                "sensor_visibility": "visible",
                "scene_track_id": shared_scene_track_id,
            },
            headers=_headers(token),
        )
        assert resp.status_code == 201, resp.text

    interp_all = await httpx_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations/interpolate-range",
        json={
            "track_id": shared_track_id,
            "to_task_id": str(tasks[3].id),
            "sensor_scope": "all",
        },
        headers=_headers(token),
    )
    assert interp_all.status_code == 201, interp_all.text
    created = interp_all.json()["annotations"]
    created_3d = [ann for ann in created if ann["sensor_role"] is None]
    created_cam = [ann for ann in created if ann["sensor_role"] == "camera_front"]
    assert [ann["task_id"] for ann in created_3d] == [str(tasks[2].id)]
    assert [ann["task_id"] for ann in created_cam] == [str(tasks[1].id)]
    assert created_cam[0]["geometry"]["x"] == pytest.approx(0.3, abs=1e-6)

    db_session.expire_all()
    preserved_3d = await db_session.get(Annotation, manual_mid_3d_id)
    assert preserved_3d is not None
    assert preserved_3d.geometry["center"][0] == 99.0


async def test_camera_cross_frame_job_conflict_policies_and_isolation(
    cf_session,
    cf_client,
):
    session, _dispatched = cf_session
    user, auth_headers = await _create_actor(session)
    (
        _project,
        _scene,
        tasks,
        cameras_front,
        cameras_rear,
        _cal,
        digest,
    ) = await _seed_multimodal_scene(
        session,
        owner_id=user.id,
        frame_count=4,
        front_frames={0, 1, 2, 3},
        rear_frames={0, 1, 2},
    )

    box3d_0 = await cf_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "box_3d",
            "tool_unit_id": "lidar_box_3d",
            "geometry": _box_3d(10.0),
            "temporal_scope": "track",
        },
        headers=auth_headers,
    )
    assert box3d_0.status_code == 201, box3d_0.text
    track_3d_id = box3d_0.json()["track_id"]
    scene_track_3d_id = box3d_0.json()["scene_track_id"]

    linked_cam_0 = await cf_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "bbox",
            "tool_unit_id": "bbox",
            "geometry": {"type": "bbox", "x": 0.1, "y": 0.2, "w": 0.2, "h": 0.2},
            "sensor_role": "camera_front",
            "sensor_visibility": "visible",
            "scene_track_id": scene_track_3d_id,
        },
        headers=auth_headers,
    )
    assert linked_cam_0.status_code == 201, linked_cam_0.text

    owned_cam_0 = await cf_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "sign",
            "annotation_type": "bbox",
            "tool_unit_id": "bbox",
            "geometry": {"type": "bbox", "x": 0.5, "y": 0.1, "w": 0.15, "h": 0.15},
            "sensor_role": "camera_front",
            "sensor_visibility": "visible",
            "temporal_scope": "track",
        },
        headers=auth_headers,
    )
    assert owned_cam_0.status_code == 201, owned_cam_0.text

    rear_cam_0 = await cf_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations",
        json={
            "class_name": "sign",
            "annotation_type": "bbox",
            "tool_unit_id": "bbox",
            "geometry": {"type": "bbox", "x": 0.2, "y": 0.3, "w": 0.1, "h": 0.1},
            "sensor_role": "camera_rear",
            "sensor_visibility": "visible",
            "temporal_scope": "track",
        },
        headers=auth_headers,
    )
    assert rear_cam_0.status_code == 201, rear_cam_0.text

    manual_3d_f1 = await cf_client.post(
        f"/api/v1/tasks/{tasks[1].id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "box_3d",
            "tool_unit_id": "lidar_box_3d",
            "geometry": _box_3d(77.0),
            "temporal_scope": "track",
            "track_id": track_3d_id,
        },
        headers=auth_headers,
    )
    assert manual_3d_f1.status_code == 201, manual_3d_f1.text
    manual_3d_f1_id = uuid.UUID(manual_3d_f1.json()["id"])

    manual_linked_cam_f1 = await cf_client.post(
        f"/api/v1/tasks/{tasks[1].id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "bbox",
            "tool_unit_id": "bbox",
            "geometry": {"type": "bbox", "x": 0.4, "y": 0.4, "w": 0.2, "h": 0.2},
            "sensor_role": "camera_front",
            "sensor_visibility": "occluded",
            "scene_track_id": scene_track_3d_id,
        },
        headers=auth_headers,
    )
    assert manual_linked_cam_f1.status_code == 201, manual_linked_cam_f1.text
    manual_linked_cam_f1_id = uuid.UUID(manual_linked_cam_f1.json()["id"])

    prop_owned_f1 = await cf_client.post(
        f"/api/v1/tasks/{tasks[0].id}/annotations/{owned_cam_0.json()['id']}/propagate-to-task",
        json={
            "target_task_id": str(tasks[1].id),
            "sensor_scope": "camera",
            "sensor_role": "camera_front",
        },
        headers=auth_headers,
    )
    assert prop_owned_f1.status_code == 201, prop_owned_f1.text
    derived_owned_f1_id = uuid.UUID(prop_owned_f1.json()["annotation"]["id"])

    derived_row = await session.get(Annotation, derived_owned_f1_id)
    assert derived_row is not None
    derived_row.geometry = {"type": "bbox", "x": 0.05, "y": 0.05, "w": 0.1, "h": 0.1}
    await session.commit()

    async def _run_job(
        *,
        conflict_policy: str,
        sensor_scope: str,
        sensor_role: str | None = None,
        start_frame: int = 1,
        end_frame: int = 3,
    ) -> AsyncJob:
        payload = {
            "operation": "propagate",
            "scope": "all",
            "annotation_ids": [],
            "direction": "forward",
            "start_frame": start_frame,
            "end_frame": end_frame,
            "conflict_policy": conflict_policy,
            "sensor_scope": sensor_scope,
        }
        if sensor_role is not None:
            payload["sensor_role"] = sensor_role
        resp = await cf_client.post(
            f"/api/v1/tasks/{tasks[0].id}/cross-frame-jobs",
            json=payload,
            headers=auth_headers,
        )
        assert resp.status_code == 202, resp.text
        job_id = uuid.UUID(resp.json()["id"])
        await execute_cross_frame_job(session, job_id=job_id)
        session.expire_all()
        row = await session.get(AsyncJob, job_id)
        assert row is not None
        return row

    skip_job = await _run_job(
        conflict_policy="skip_existing",
        sensor_scope="camera",
        sensor_role="camera_front",
        start_frame=1,
        end_frame=2,
    )
    assert skip_job.status == "completed"
    f1_skip = next(f for f in skip_job.result["items"] if f["frame_index"] == 1)
    assert f1_skip["status"] == "skipped"
    assert f1_skip["reason"] == "all_tracks_exist"
    f2_skip = next(f for f in skip_job.result["items"] if f["frame_index"] == 2)
    assert f2_skip["status"] == "success"
    assert f2_skip["created_count"] == 2

    ow_derived_job = await _run_job(
        conflict_policy="overwrite_derived",
        sensor_scope="camera",
        sensor_role="camera_front",
        start_frame=1,
        end_frame=1,
    )
    assert ow_derived_job.status == "completed"
    f1_owd = ow_derived_job.result["items"][0]
    assert f1_owd["updated_count"] == 1
    assert f1_owd["skipped_count"] == 1

    session.expire_all()
    refreshed_derived = await session.get(Annotation, derived_owned_f1_id)
    refreshed_manual_cam = await session.get(Annotation, manual_linked_cam_f1_id)
    refreshed_manual_3d = await session.get(Annotation, manual_3d_f1_id)
    assert refreshed_derived is not None and refreshed_derived.geometry["x"] == 0.5
    assert refreshed_derived.sensor_dataset_item_id == cameras_front[1].id
    assert refreshed_derived.calibration_digest == digest
    assert (
        refreshed_manual_cam is not None and refreshed_manual_cam.geometry["x"] == 0.4
    )
    assert (
        refreshed_manual_3d is not None
        and refreshed_manual_3d.geometry["center"][0] == 77.0
    )

    ow_all_job = await _run_job(
        conflict_policy="overwrite",
        sensor_scope="camera",
        sensor_role="camera_front",
        start_frame=1,
        end_frame=1,
    )
    assert ow_all_job.status == "completed"
    f1_owa = ow_all_job.result["items"][0]
    assert f1_owa["updated_count"] == 2

    session.expire_all()
    refreshed_manual_cam = await session.get(Annotation, manual_linked_cam_f1_id)
    refreshed_manual_3d = await session.get(Annotation, manual_3d_f1_id)
    assert (
        refreshed_manual_cam is not None and refreshed_manual_cam.geometry["x"] == 0.1
    )
    assert (
        refreshed_manual_3d is not None
        and refreshed_manual_3d.geometry["center"][0] == 77.0
    )

    rear_job = await _run_job(
        conflict_policy="skip_existing",
        sensor_scope="camera",
        sensor_role="camera_rear",
        start_frame=1,
        end_frame=3,
    )
    assert rear_job.status == "completed"
    rear_by_frame = {item["frame_index"]: item for item in rear_job.result["items"]}
    assert rear_by_frame[1]["status"] == "success"
    assert rear_by_frame[2]["status"] == "success"
    assert rear_by_frame[3]["status"] == "skipped"
    assert rear_by_frame[3]["reason"] == "camera_role_not_linked"

    rear_f2_rows = list(
        (
            await session.scalars(
                select(Annotation).where(
                    Annotation.task_id == tasks[2].id,
                    Annotation.sensor_role == "camera_rear",
                    Annotation.is_active.is_(True),
                )
            )
        ).all()
    )
    assert len(rear_f2_rows) == 1
    assert rear_f2_rows[0].sensor_dataset_item_id == cameras_rear[2].id
    assert rear_f2_rows[0].calibration_revision is None
    assert rear_f2_rows[0].calibration_digest is None

    all_job = await _run_job(
        conflict_policy="skip_existing",
        sensor_scope="all",
        start_frame=3,
        end_frame=3,
    )
    assert all_job.status == "completed"
    f3_rows = list(
        (
            await session.scalars(
                select(Annotation).where(
                    Annotation.task_id == tasks[3].id,
                    Annotation.is_active.is_(True),
                )
            )
        ).all()
    )
    assert len([r for r in f3_rows if r.sensor_role is None]) == 1
    assert len([r for r in f3_rows if r.sensor_role == "camera_front"]) == 2
    assert len([r for r in f3_rows if r.sensor_role == "camera_rear"]) == 0


async def test_native_json_lossless_multimodal_camera_roundtrip(
    db_session, httpx_client, super_admin
):
    user, token = super_admin
    shared_prefix = f"roundtrip-{uuid.uuid4().hex[:6]}"
    shared_scene_name = f"scene-{shared_prefix}"
    (
        project_a,
        _scene_a,
        tasks_a,
        _front_a,
        _rear_a,
        _cal,
        digest,
    ) = await _seed_multimodal_scene(
        db_session,
        owner_id=user.id,
        frame_count=2,
        file_path_prefix=shared_prefix,
        scene_name=shared_scene_name,
    )
    (
        project_b,
        _scene_b,
        tasks_b,
        front_b,
        rear_b,
        _cal_b,
        _digest_b,
    ) = await _seed_multimodal_scene(
        db_session,
        owner_id=user.id,
        frame_count=2,
        file_path_prefix=shared_prefix,
        scene_name=shared_scene_name,
    )

    box3d = (
        await httpx_client.post(
            f"/api/v1/tasks/{tasks_a[0].id}/annotations",
            json={
                "class_name": "car",
                "annotation_type": "box_3d",
                "tool_unit_id": "lidar_box_3d",
                "geometry": _box_3d(12.0),
                "temporal_scope": "track",
            },
            headers=_headers(token),
        )
    ).json()

    linked_cam = await httpx_client.post(
        f"/api/v1/tasks/{tasks_a[0].id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "bbox",
            "tool_unit_id": "bbox",
            "geometry": {"type": "bbox", "x": 0.1, "y": 0.2, "w": 0.2, "h": 0.25},
            "sensor_role": "camera_front",
            "sensor_visibility": "occluded",
            "scene_track_id": box3d["scene_track_id"],
        },
        headers=_headers(token),
    )
    assert linked_cam.status_code == 201, linked_cam.text

    cam_track_0 = (
        await httpx_client.post(
            f"/api/v1/tasks/{tasks_a[0].id}/annotations",
            json={
                "class_name": "sign",
                "annotation_type": "bbox",
                "tool_unit_id": "bbox",
                "geometry": {"type": "bbox", "x": 0.5, "y": 0.1, "w": 0.15, "h": 0.15},
                "sensor_role": "camera_front",
                "sensor_visibility": "visible",
                "temporal_scope": "track",
            },
            headers=_headers(token),
        )
    ).json()
    cam_track_1 = await httpx_client.post(
        f"/api/v1/tasks/{tasks_a[1].id}/annotations",
        json={
            "class_name": "sign",
            "annotation_type": "bbox",
            "tool_unit_id": "bbox",
            "geometry": {"type": "bbox", "x": 0.55, "y": 0.12, "w": 0.15, "h": 0.15},
            "sensor_role": "camera_front",
            "sensor_visibility": "visible",
            "temporal_scope": "track",
            "track_id": cam_track_0["track_id"],
        },
        headers=_headers(token),
    )
    assert cam_track_1.status_code == 201, cam_track_1.text

    uncal_track = await httpx_client.post(
        f"/api/v1/tasks/{tasks_a[0].id}/annotations",
        json={
            "class_name": "sign",
            "annotation_type": "rotated_bbox",
            "tool_unit_id": "rotated_bbox",
            "geometry": {
                "type": "rotated_bbox",
                "cx": 0.4,
                "cy": 0.5,
                "w": 0.2,
                "h": 0.1,
                "angle": 15.0,
            },
            "sensor_role": "camera_rear",
            "sensor_visibility": "truncated",
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    assert uncal_track.status_code == 201, uncal_track.text

    standalone_payloads = [
        (
            "camera_front",
            "bbox",
            "bbox",
            "sign",
            {"type": "bbox", "x": 0.02, "y": 0.02, "w": 0.1, "h": 0.1},
        ),
        (
            "camera_front",
            "rotated_bbox",
            "rotated_bbox",
            "sign",
            {
                "type": "rotated_bbox",
                "cx": 0.7,
                "cy": 0.7,
                "w": 0.15,
                "h": 0.1,
                "angle": 45.0,
            },
        ),
        (
            "camera_front",
            "polygon",
            "region",
            "cone",
            {"type": "polygon", "points": [[0.1, 0.1], [0.25, 0.1], [0.2, 0.3]]},
        ),
        (
            "camera_front",
            "multi_polygon",
            "region",
            "cone",
            {
                "type": "multi_polygon",
                "polygons": [
                    {
                        "type": "polygon",
                        "points": [[0.1, 0.4], [0.2, 0.4], [0.15, 0.5]],
                    },
                    {
                        "type": "polygon",
                        "points": [[0.6, 0.4], [0.7, 0.4], [0.65, 0.5]],
                    },
                ],
            },
        ),
        (
            "camera_rear",
            "polyline",
            "polyline",
            "lane",
            {"type": "polyline", "points": [[0.1, 0.8], [0.5, 0.85], [0.9, 0.8]]},
        ),
        (
            "camera_rear",
            "keypoint",
            "keypoint",
            "person",
            {
                "type": "keypoint",
                "points": [{"x": 0.3, "y": 0.3, "v": 2}, {"x": 0.4, "y": 0.5, "v": 1}],
            },
        ),
    ]
    for role, ann_type, unit, cls_name, geom in standalone_payloads:
        resp = await httpx_client.post(
            f"/api/v1/tasks/{tasks_a[0].id}/annotations",
            json={
                "class_name": cls_name,
                "annotation_type": ann_type,
                "tool_unit_id": unit,
                "geometry": geom,
                "sensor_role": role,
                "sensor_visibility": "visible",
                "temporal_scope": "frame",
            },
            headers=_headers(token),
        )
        assert resp.status_code == 201, resp.text

    exported_text = await ExportService(db_session).export_native_json(project_a.id)
    exported_dict = json.loads(exported_text)
    envelope = NativeJsonEnvelope.model_validate(exported_dict)

    exported_tracks = {t.track_id: t for t in envelope.scene_tracks}
    assert exported_tracks[box3d["track_id"]].owner_sensor_role is None
    assert exported_tracks[cam_track_0["track_id"]].owner_sensor_role == "camera_front"
    assert (
        exported_tracks[uncal_track.json()["track_id"]].owner_sensor_role
        == "camera_rear"
    )

    for task_entry in exported_dict["tasks"]:
        task_entry["task_match"].pop("display_id", None)
    payload_bytes = json.dumps(exported_dict).encode()

    dry_run = await import_native_json_annotations(
        db_session,
        project_b.id,
        payload_bytes,
        operator_user_id=user.id,
        dry_run=True,
    )
    assert dry_run.errors == []
    assert dry_run.imported == 11

    imported = await import_native_json_annotations(
        db_session,
        project_b.id,
        payload_bytes,
        operator_user_id=user.id,
    )
    assert imported.errors == []
    assert imported.imported == 11

    overwritten = await import_native_json_annotations(
        db_session,
        project_b.id,
        payload_bytes,
        operator_user_id=user.id,
        overwrite=True,
    )
    assert overwritten.errors == []
    assert overwritten.imported == 11

    reexported = NativeJsonEnvelope.model_validate(
        json.loads(await ExportService(db_session).export_native_json(project_b.id))
    )

    def _signature(env: NativeJsonEnvelope):
        anns = sorted(
            (
                task.task_match.file_path or "",
                ann.class_name or "",
                (ann.geometry.get("type") if isinstance(ann.geometry, dict) else None)
                or "",
                ann.sensor_role or "",
                ann.sensor_visibility or "",
                ann.calibration_revision or 0,
                ann.calibration_digest or "",
                ann.track_id or "",
                json.dumps(ann.geometry, sort_keys=True),
            )
            for task in env.tasks
            for ann in task.annotations
        )
        tracks = sorted(
            (tr.track_id, tr.class_name, tr.owner_sensor_role or "")
            for tr in env.scene_tracks
        )
        return anns, tracks

    assert _signature(reexported) == _signature(envelope)

    imported_rows = list(
        (
            await db_session.scalars(
                select(Annotation).where(
                    Annotation.task_id == tasks_b[0].id,
                    Annotation.is_active.is_(True),
                )
            )
        ).all()
    )
    front_rows = [r for r in imported_rows if r.sensor_role == "camera_front"]
    rear_rows = [r for r in imported_rows if r.sensor_role == "camera_rear"]
    assert all(r.sensor_dataset_item_id == front_b[0].id for r in front_rows)
    assert all(r.calibration_digest == digest for r in front_rows)
    assert all(r.sensor_dataset_item_id == rear_b[0].id for r in rear_rows)
    assert all(
        r.calibration_revision is None and r.calibration_digest is None
        for r in rear_rows
    )


async def test_coco_multicamera_v2_preflight_export_and_kitti_isolation(
    db_session, httpx_client, super_admin
):
    user, token = super_admin
    (
        project,
        _scene,
        tasks,
        cameras_front,
        cameras_rear,
        cal,
        digest,
    ) = await _seed_multimodal_scene(
        db_session,
        owner_id=user.id,
        frame_count=1,
        register_originals=True,
    )
    task = tasks[0]

    box3d_resp = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "box_3d",
            "tool_unit_id": "lidar_box_3d",
            "geometry": _box_3d(10.0),
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    assert box3d_resp.status_code == 201, box3d_resp.text
    box3d = box3d_resp.json()

    linked_front_bbox = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations",
        json={
            "class_name": "car",
            "annotation_type": "bbox",
            "tool_unit_id": "bbox",
            "geometry": {"type": "bbox", "x": 0.1, "y": 0.2, "w": 0.25, "h": 0.3},
            "sensor_role": "camera_front",
            "sensor_visibility": "visible",
            "scene_track_id": box3d["scene_track_id"],
        },
        headers=_headers(token),
    )
    assert linked_front_bbox.status_code == 201, linked_front_bbox.text

    cam_owned_front_rot = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/annotations",
        json={
            "class_name": "sign",
            "annotation_type": "rotated_bbox",
            "tool_unit_id": "rotated_bbox",
            "geometry": {
                "type": "rotated_bbox",
                "cx": 0.5,
                "cy": 0.5,
                "w": 0.2,
                "h": 0.1,
                "angle": 30.0,
            },
            "sensor_role": "camera_front",
            "sensor_visibility": "visible",
            "temporal_scope": "track",
        },
        headers=_headers(token),
    )
    assert cam_owned_front_rot.status_code == 201, cam_owned_front_rot.text

    standalone_specs = [
        (
            "camera_front",
            "polygon",
            "region",
            "cone",
            {"type": "polygon", "points": [[0.1, 0.1], [0.3, 0.1], [0.2, 0.3]]},
        ),
        (
            "camera_front",
            "multi_polygon",
            "region",
            "cone",
            {
                "type": "multi_polygon",
                "polygons": [
                    {
                        "type": "polygon",
                        "points": [[0.1, 0.5], [0.2, 0.5], [0.15, 0.6]],
                    },
                    {
                        "type": "polygon",
                        "points": [[0.6, 0.5], [0.7, 0.5], [0.65, 0.6]],
                    },
                ],
            },
        ),
        (
            "camera_rear",
            "bbox",
            "bbox",
            "sign",
            {"type": "bbox", "x": 0.2, "y": 0.2, "w": 0.3, "h": 0.25},
        ),
        (
            "camera_rear",
            "polyline",
            "polyline",
            "lane",
            {"type": "polyline", "points": [[0.1, 0.7], [0.5, 0.8], [0.9, 0.7]]},
        ),
        (
            "camera_rear",
            "keypoint",
            "keypoint",
            "person",
            {
                "type": "keypoint",
                "points": [{"x": 0.2, "y": 0.3, "v": 2}, {"x": 0.4, "y": 0.5, "v": 1}],
            },
        ),
    ]
    for role, ann_type, unit, cls_name, geom in standalone_specs:
        resp = await httpx_client.post(
            f"/api/v1/tasks/{task.id}/annotations",
            json={
                "class_name": cls_name,
                "annotation_type": ann_type,
                "tool_unit_id": unit,
                "geometry": geom,
                "sensor_role": role,
                "sensor_visibility": "visible",
                "temporal_scope": "frame",
            },
            headers=_headers(token),
        )
        assert resp.status_code == 201, resp.text

    mc_preflight = await preflight_lidar_export(
        db_session,
        project_id=project.id,
        batch_id=None,
        targets=["coco-multicamera"],
        options=None,
    )
    assert mc_preflight.ready is True, mc_preflight.issues
    assert mc_preflight.issue_count == 0
    assert set(mc_preflight.camera_roles) == {"camera_front", "camera_rear"}

    kitti_preflight = await preflight_lidar_export(
        db_session,
        project_id=project.id,
        batch_id=None,
        targets=["kitti"],
        options=LidarExportOptions(kitti_camera_role="camera_front"),
    )
    assert kitti_preflight.ready is True, kitti_preflight.issues
    assert kitti_preflight.issue_count == 0

    collected = await lidar_inputs.collect(
        db_session,
        project.id,
        None,
        ["coco-multicamera"],
        {},
    )
    delivery = _FrozenLidarDelivery(collected.snapshot)

    zip_path, _file_count, _size_bytes = await build_export_zip(
        db_session,
        project.id,
        batch_id=None,
        targets=["coco-multicamera"],
        include_attributes=True,
        video_frame_mode="keyframes",
        lidar_media=delivery,
    )
    try:
        with zipfile.ZipFile(zip_path) as zf:
            coco_doc = json.loads(zf.read("annotations.json"))
            report = json.loads(zf.read("export_report.json"))
    finally:
        if os.path.exists(zip_path):
            os.unlink(zip_path)

    coco = COCO()
    coco.dataset = coco_doc
    coco.createIndex()
    assert len(coco.imgs) == 2
    assert len(coco.anns) == 7

    assert coco_doc["aap"]["contract"] == "multicamera-coco-v2"
    assert coco_doc["aap"]["derived_projection_fallback"] is False
    assert report["derived_projection_fallback"] is False
    assert report["derived_bbox_count"] == 0
    assert report["annotation_count"] == 7
    assert report["annotations_by_geometry_type"] == {
        "bbox": 2,
        "keypoint": 1,
        "multi_polygon": 1,
        "polygon": 1,
        "polyline": 1,
        "rotated_bbox": 1,
    }

    by_geom = {}
    for ann in coco_doc["annotations"]:
        by_geom.setdefault(ann["yoao_geometry_type"], []).append(ann)
    assert len(by_geom["polygon"][0]["segmentation"]) == 1
    assert by_geom["polygon"][0]["area"] > 0
    assert len(by_geom["multi_polygon"][0]["segmentation"]) == 2
    assert by_geom["keypoint"][0]["num_keypoints"] == 2
    assert len(by_geom["keypoint"][0]["keypoints"]) == 6
    assert by_geom["rotated_bbox"][0]["yoao_geometry"]["type"] == "rotated_bbox"
    assert by_geom["polyline"][0]["yoao_geometry"]["type"] == "polyline"

    rear_anns = [
        ann for ann in coco_doc["annotations"] if ann["sensor_role"] == "camera_rear"
    ]
    assert len(rear_anns) == 3
    assert all(ann["calibration_digest"] is None for ann in rear_anns)
    assert all(ann["relation_status"] == "uncalibrated" for ann in rear_anns)
    assert all(ann["scene_track_id"] is None for ann in rear_anns)

    front_3d_linked = [
        ann
        for ann in coco_doc["annotations"]
        if ann["sensor_role"] == "camera_front" and ann["yoao_geometry_type"] == "bbox"
    ]
    assert len(front_3d_linked) == 1
    assert front_3d_linked[0]["calibration_digest"] == digest
    assert front_3d_linked[0]["relation_status"] == "current"
    assert front_3d_linked[0]["scene_track_id"] == box3d["scene_track_id"]

    all_db_anns = list(
        (
            await db_session.scalars(
                select(Annotation).where(
                    Annotation.task_id == task.id, Annotation.is_active.is_(True)
                )
            )
        ).all()
    )
    primary_anns = [a for a in all_db_anns if a.sensor_role is None]
    camera_anns = [a for a in all_db_anns if a.sensor_role is not None]
    kitti_frame = build_kitti_lidar_frame(
        primary_anns,
        camera=LidarCameraExportCtx(
            role="camera_front",
            name="Front Camera",
            calibration=cal,
            width=200,
            height=120,
        ),
        axis_convention="iso_8855",
        camera_members=camera_anns,
    )
    assert kitti_frame.manual_bbox_count == 1
    assert kitti_frame.derived_bbox_count == 0
    assert len(kitti_frame.lines) == 1
    assert cameras_front[0].id is not None
    assert cameras_rear[0].id is not None
