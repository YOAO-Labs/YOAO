from __future__ import annotations

import hashlib
import uuid

import numpy as np
import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError

from app.application.quality_execution import execute_point_cloud_quality
from app.db.models.annotation import Annotation
from app.db.models.dataset import Dataset, DatasetItem, ProjectDataset, Scene
from app.db.models.dataset_asset import DatasetAsset, DatasetAssetLocation
from app.db.models.point_cloud_quality import (
    PointCloudQualityIssue,
    PointCloudQualityRun,
)
from app.db.models.scene_track import SceneTrack, SceneTrackInterval
from app.db.models.task import Task
from app.modules.assets_catalog.spatial_values import (
    SensorCalibration,
    calibration_digest,
)
from app.schemas.point_cloud_quality import PointCloudQualityRunRequest
from app.services.dataset_assets import LEGACY_LOCATION_ID, ensure_legacy_bindings
from app.services.labeling_annotation_statistics import update_annotation_statistics
from app.services.labeling_core_read_relations import scene_track_row
from app.services.labeling_spatial_quality import spatial_quality_data
from app.services.point_cloud_quality.service import create_quality_run
from app.services.task_dataset_link import link_items
from tests.factory import create_project
from tests.sample_evaluation_original_fixtures import Objects
from tests.test_original_binary import request as credentials_request


class _PointCloudObjects(Objects):
    def metadata(self, bucket, key):
        return {
            **super().metadata(bucket, key),
            "ContentType": "application/octet-stream",
        }


@pytest.fixture
def original_objects(monkeypatch):
    provider = _PointCloudObjects().install(monkeypatch)
    yield provider
    assert all(body.closed for body in provider.bodies)


def _pcd_bytes(points: np.ndarray) -> bytes:
    points = np.asarray(points, dtype=np.float32).reshape(-1, 3)
    header = (
        "VERSION .7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nCOUNT 1 1 1\n"
        f"WIDTH {len(points)}\nHEIGHT 1\nVIEWPOINT 0 0 0 1 0 0 0\n"
        f"POINTS {len(points)}\nDATA ascii\n"
    )
    rows = "".join(" ".join(f"{value:.9g}" for value in row) + "\n" for row in points)
    return (header + rows).encode("ascii")


def _box_3d(center_x: float = 10.0) -> dict:
    return {
        "type": "box_3d",
        "center": [center_x, 0.0, 1.2],
        "size": [4.0, 2.0, 2.0],
        "rotation": [0.0, 0.0, 0.0],
        "convention_at_create": "iso_8855",
    }


def _camera_calibration() -> tuple[SensorCalibration, str]:
    calibration = SensorCalibration.model_validate(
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
            "intrinsic": [100, 0, 100, 0, 100, 60, 0, 0, 1],
        }
    )
    return calibration, calibration_digest(calibration)


_VECTOR_2D_GEOMETRIES: list[tuple[str, str, dict]] = [
    ("bbox", "bbox", {"type": "bbox", "x": 0.1, "y": 0.2, "w": 0.25, "h": 0.3}),
    (
        "rotated_bbox",
        "rotated_bbox",
        {"type": "rotated_bbox", "cx": 0.4, "cy": 0.5, "w": 0.2, "h": 0.1, "angle": 45},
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
    task_status: str = "pending",
    original_objects=None,
    points: np.ndarray | None = None,
):
    if original_objects is not None:
        await ensure_legacy_bindings(db)
        raw = _pcd_bytes(
            np.zeros((32, 3), dtype=np.float32) if points is None else points
        )
        sha256 = hashlib.sha256(raw).hexdigest()
    else:
        raw = sha256 = None

    project = await create_project(db, owner_id=owner_id, type_key="lidar")
    project.data_type = "lidar"
    dataset = Dataset(
        display_id=f"DS-MM2D-{uuid.uuid4().hex[:6]}",
        name=f"mm2d-{uuid.uuid4().hex[:6]}",
        data_type="point_cloud",
        created_by=owner_id,
        metadata_={"axis_convention": "iso_8855"},
    )
    db.add(dataset)
    await db.flush()
    db.add(ProjectDataset(project_id=project.id, dataset_id=dataset.id))
    scene = Scene(
        display_id=f"SCN-MM2D-{uuid.uuid4().hex[:6]}",
        dataset_id=dataset.id,
        name=f"scene-{uuid.uuid4().hex[:6]}",
    )
    db.add(scene)
    await db.flush()

    calibration, digest = _camera_calibration()
    tasks: dict[int, Task] = {}
    for frame in range(frame_count):
        item = DatasetItem(
            dataset_id=dataset.id,
            file_name=f"{frame:06d}.pcd",
            file_path=f"mm2d/{frame:06d}.pcd",
            file_type="point_cloud",
            content_hash=sha256 if raw is not None else f"mm2d-hash-{frame}",
            file_size=len(raw) if raw is not None else None,
            scene_id=scene.id,
            frame_index=frame,
        )
        db.add(item)
        await db.flush()
        if raw is not None:
            asset = DatasetAsset(
                id=uuid.uuid4(),
                dataset_item_id=item.id,
                media_type="point_cloud",
                verification_state="verified",
                checksum_algorithm="sha256",
                checksum_value=sha256,
                size_bytes=len(raw),
            )
            db.add(asset)
            await db.flush()
            replica = DatasetAssetLocation(
                asset_id=asset.id,
                location_id=LEGACY_LOCATION_ID,
                bucket="saved-mm2d-originals",
                object_key=item.file_path,
                role="managed_original",
                reference_state="present",
            )
            db.add(replica)
            original_objects.put(replica.bucket, replica.object_key, raw)
        task = Task(
            project_id=project.id,
            dataset_item_id=item.id,
            display_id=f"T-MM2D-{uuid.uuid4().hex[:7]}",
            file_name=item.file_name,
            file_path=item.file_path,
            file_type="point_cloud",
            status=task_status,
        )
        db.add(task)
        await db.flush()
        tasks[frame] = task

    camera_front = DatasetItem(
        dataset_id=dataset.id,
        file_name="front.jpg",
        file_path="mm2d/front.jpg",
        file_type="image",
        width=200,
        height=120,
        scene_id=scene.id,
        frame_index=0,
        metadata_={"calibration": calibration.model_dump(mode="json")},
    )
    camera_rear = DatasetItem(
        dataset_id=dataset.id,
        file_name="rear.jpg",
        file_path="mm2d/rear.jpg",
        file_type="image",
        width=200,
        height=120,
        scene_id=scene.id,
        frame_index=0,
        metadata_={},
    )
    db.add_all([camera_front, camera_rear])
    await db.flush()
    await link_items(
        db,
        tasks[0].id,
        [
            (camera_front.id, "camera_front", "CAM_FRONT"),
            (camera_rear.id, "camera_rear", "CAM_REAR"),
        ],
    )
    return project, scene, tasks, camera_front, camera_rear, digest


def _camera_annotation(
    *,
    task_id: uuid.UUID,
    project_id: uuid.UUID,
    user_id: uuid.UUID,
    camera_item_id: uuid.UUID,
    sensor_role: str = "camera_front",
    annotation_type: str = "bbox",
    tool_unit_id: str = "bbox",
    geometry: dict | None = None,
    scene_track_id: uuid.UUID | None = None,
    track_id: str | None = None,
    calibration_revision: int | None = 1,
    calibration_digest_value: str | None = None,
    is_active: bool = True,
    was_cancelled: bool = False,
) -> Annotation:
    return Annotation(
        task_id=task_id,
        project_id=project_id,
        user_id=user_id,
        source="manual",
        annotation_type=annotation_type,
        tool_unit_id=tool_unit_id,
        class_name="car",
        geometry=geometry
        if geometry is not None
        else {"type": "bbox", "x": 0.1, "y": 0.1, "w": 0.2, "h": 0.2},
        scene_track_id=scene_track_id,
        track_id=track_id,
        temporal_role="sample",
        sensor_dataset_item_id=camera_item_id,
        sensor_role=sensor_role,
        sensor_visibility="visible",
        calibration_revision=calibration_revision,
        calibration_digest=calibration_digest_value,
        is_active=is_active,
        was_cancelled=was_cancelled,
    )


async def test_all_six_2d_vector_geometries_standalone_and_tracked(
    db_session, super_admin
):
    user, _token = super_admin
    (
        project,
        scene,
        tasks,
        camera_front,
        _camera_rear,
        digest,
    ) = await _seed_multimodal_scene(db_session, owner_id=user.id)
    task = tasks[0]
    track = SceneTrack(
        project_id=project.id,
        scene_id=scene.id,
        track_id="trk-3d-1",
        class_name="car",
        presence_mode="inferred",
        revision=1,
        created_by=user.id,
    )
    db_session.add(track)
    await db_session.flush()

    standalone_rows: list[Annotation] = []
    tracked_rows: list[Annotation] = []
    for annotation_type, tool_unit_id, geometry in _VECTOR_2D_GEOMETRIES:
        standalone = _camera_annotation(
            task_id=task.id,
            project_id=project.id,
            user_id=user.id,
            camera_item_id=camera_front.id,
            annotation_type=annotation_type,
            tool_unit_id=tool_unit_id,
            geometry=geometry,
            scene_track_id=None,
            track_id=None,
            calibration_revision=1,
            calibration_digest_value=digest,
        )
        tracked = _camera_annotation(
            task_id=task.id,
            project_id=project.id,
            user_id=user.id,
            camera_item_id=camera_front.id,
            annotation_type=annotation_type,
            tool_unit_id=tool_unit_id,
            geometry=geometry,
            scene_track_id=track.id,
            track_id=track.track_id,
            calibration_revision=1,
            calibration_digest_value=digest,
        )
        standalone_rows.append(standalone)
        tracked_rows.append(tracked)
    db_session.add_all([*standalone_rows, *tracked_rows])
    await db_session.flush()

    assert len(standalone_rows) == 6
    assert len(tracked_rows) == 6

    for bad_type, bad_geometry in (
        ("box_3d", _box_3d()),
        ("bbox", {"type": "polygon", "points": [[0.1, 0.1], [0.2, 0.1], [0.2, 0.2]]}),
        ("bbox", {}),
    ):
        with pytest.raises(IntegrityError):
            async with db_session.begin_nested():
                db_session.add(
                    _camera_annotation(
                        task_id=task.id,
                        project_id=project.id,
                        user_id=user.id,
                        camera_item_id=camera_front.id,
                        annotation_type=bad_type,
                        tool_unit_id="bbox",
                        geometry=bad_geometry,
                        calibration_revision=None,
                        calibration_digest_value=None,
                    )
                )
                await db_session.flush()


async def test_calibration_and_owner_sensor_role_constraints(db_session, super_admin):
    user, _token = super_admin
    (
        project,
        scene,
        tasks,
        _camera_front,
        camera_rear,
        digest,
    ) = await _seed_multimodal_scene(db_session, owner_id=user.id)
    task = tasks[0]

    uncalibrated = _camera_annotation(
        task_id=task.id,
        project_id=project.id,
        user_id=user.id,
        camera_item_id=camera_rear.id,
        sensor_role="camera_rear",
        calibration_revision=None,
        calibration_digest_value=None,
    )
    db_session.add(uncalibrated)
    await db_session.flush()
    assert uncalibrated.calibration_revision is None
    assert uncalibrated.calibration_digest is None

    for bad_revision, bad_digest in (
        (1, None),
        (None, digest),
        (0, digest),
        (1, "deadbeef"),
    ):
        with pytest.raises(IntegrityError):
            async with db_session.begin_nested():
                db_session.add(
                    _camera_annotation(
                        task_id=task.id,
                        project_id=project.id,
                        user_id=user.id,
                        camera_item_id=camera_rear.id,
                        sensor_role="camera_rear",
                        calibration_revision=bad_revision,
                        calibration_digest_value=bad_digest,
                    )
                )
                await db_session.flush()

    camera_track = SceneTrack(
        project_id=project.id,
        scene_id=scene.id,
        track_id="cam-track-ok",
        owner_sensor_role="camera_rear",
        class_name="car",
        presence_mode="inferred",
        revision=1,
        created_by=user.id,
    )
    db_session.add(camera_track)
    await db_session.flush()
    assert camera_track.owner_sensor_role == "camera_rear"

    core_read_role = await db_session.scalar(
        select(scene_track_row.owner_sensor_role).where(
            scene_track_row.id == camera_track.id
        )
    )
    assert core_read_role == "camera_rear"

    locked_role = await db_session.scalar(
        text(
            "SELECT owner_sensor_role "
            "FROM yoao_labeling_v1.lock_scene_track_rows_for_core_read("
            "CAST(:ids AS uuid[]), 1)"
        ),
        {"ids": [camera_track.id]},
    )
    assert locked_role == "camera_rear"

    for invalid_role in ("lidar", "primary_lidar", "cam_front", ""):
        with pytest.raises(IntegrityError):
            async with db_session.begin_nested():
                db_session.add(
                    SceneTrack(
                        project_id=project.id,
                        scene_id=scene.id,
                        track_id=f"bad-role-{uuid.uuid4().hex[:6]}",
                        owner_sensor_role=invalid_role,
                        class_name="car",
                        presence_mode="inferred",
                        revision=1,
                        created_by=user.id,
                    )
                )
                await db_session.flush()


async def test_four_column_camera_member_unique_index(db_session, super_admin):
    user, _token = super_admin
    (
        project,
        scene,
        tasks,
        camera_front,
        _camera_rear,
        digest,
    ) = await _seed_multimodal_scene(db_session, owner_id=user.id)
    task = tasks[0]
    track = SceneTrack(
        project_id=project.id,
        scene_id=scene.id,
        track_id="trk-uniq-1",
        class_name="car",
        presence_mode="inferred",
        revision=1,
        created_by=user.id,
    )
    db_session.add(track)
    await db_session.flush()

    active_bbox = _camera_annotation(
        task_id=task.id,
        project_id=project.id,
        user_id=user.id,
        camera_item_id=camera_front.id,
        annotation_type="bbox",
        tool_unit_id="lidar_box_3d",
        geometry={"type": "bbox", "x": 0.1, "y": 0.1, "w": 0.2, "h": 0.2},
        scene_track_id=track.id,
        track_id=track.track_id,
        calibration_revision=1,
        calibration_digest_value=digest,
    )
    active_polygon = _camera_annotation(
        task_id=task.id,
        project_id=project.id,
        user_id=user.id,
        camera_item_id=camera_front.id,
        annotation_type="polygon",
        tool_unit_id="region",
        geometry={"type": "polygon", "points": [[0.1, 0.1], [0.3, 0.1], [0.2, 0.3]]},
        scene_track_id=track.id,
        track_id=track.track_id,
        calibration_revision=1,
        calibration_digest_value=digest,
    )
    db_session.add_all([active_bbox, active_polygon])
    await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                _camera_annotation(
                    task_id=task.id,
                    project_id=project.id,
                    user_id=user.id,
                    camera_item_id=camera_front.id,
                    annotation_type="bbox",
                    tool_unit_id="lidar_box_3d",
                    geometry={"type": "bbox", "x": 0.2, "y": 0.2, "w": 0.2, "h": 0.2},
                    scene_track_id=track.id,
                    track_id=track.track_id,
                    calibration_revision=1,
                    calibration_digest_value=digest,
                )
            )
            await db_session.flush()

    active_bbox.is_active = False
    await db_session.flush()
    replacement_bbox = _camera_annotation(
        task_id=task.id,
        project_id=project.id,
        user_id=user.id,
        camera_item_id=camera_front.id,
        annotation_type="bbox",
        tool_unit_id="lidar_box_3d",
        geometry={"type": "bbox", "x": 0.2, "y": 0.2, "w": 0.2, "h": 0.2},
        scene_track_id=track.id,
        track_id=track.track_id,
        calibration_revision=1,
        calibration_digest_value=digest,
    )
    db_session.add(replacement_bbox)
    await db_session.flush()

    standalone_first = _camera_annotation(
        task_id=task.id,
        project_id=project.id,
        user_id=user.id,
        camera_item_id=camera_front.id,
        annotation_type="bbox",
        calibration_revision=None,
        calibration_digest_value=None,
    )
    standalone_second = _camera_annotation(
        task_id=task.id,
        project_id=project.id,
        user_id=user.id,
        camera_item_id=camera_front.id,
        annotation_type="bbox",
        calibration_revision=None,
        calibration_digest_value=None,
    )
    db_session.add_all([standalone_first, standalone_second])
    await db_session.flush()


async def test_annotation_statistics_counts_standalone_and_camera_tracks_without_double_counting_3d_members(
    db_session, super_admin
):
    user, _token = super_admin
    (
        project,
        scene,
        tasks,
        camera_front,
        _camera_rear,
        digest,
    ) = await _seed_multimodal_scene(
        db_session, owner_id=user.id, task_status="pending"
    )
    task = tasks[0]

    standalone_2d = _camera_annotation(
        task_id=task.id,
        project_id=project.id,
        user_id=user.id,
        camera_item_id=camera_front.id,
        annotation_type="bbox",
        calibration_revision=None,
        calibration_digest_value=None,
    )
    db_session.add(standalone_2d)
    await db_session.flush()

    await update_annotation_statistics(
        db_session, task.id, trigger_batch_transitions=False
    )
    total, is_labeled, status = (
        await db_session.execute(
            select(Task.total_annotations, Task.is_labeled, Task.status).where(
                Task.id == task.id
            )
        )
    ).one()
    assert (total, is_labeled, status) == (1, True, "in_progress")

    camera_track = SceneTrack(
        project_id=project.id,
        scene_id=scene.id,
        track_id="cam-2d-1",
        owner_sensor_role="camera_front",
        class_name="car",
        presence_mode="inferred",
        revision=1,
        created_by=user.id,
    )
    db_session.add(camera_track)
    await db_session.flush()

    camera_track_member = _camera_annotation(
        task_id=task.id,
        project_id=project.id,
        user_id=user.id,
        camera_item_id=camera_front.id,
        annotation_type="bbox",
        scene_track_id=camera_track.id,
        track_id=camera_track.track_id,
        calibration_revision=1,
        calibration_digest_value=digest,
    )
    db_session.add(camera_track_member)
    await db_session.flush()

    await update_annotation_statistics(
        db_session, task.id, trigger_batch_transitions=False
    )
    total, is_labeled, status = (
        await db_session.execute(
            select(Task.total_annotations, Task.is_labeled, Task.status).where(
                Task.id == task.id
            )
        )
    ).one()
    assert (total, is_labeled, status) == (2, True, "in_progress")

    track_3d = SceneTrack(
        project_id=project.id,
        scene_id=scene.id,
        track_id="box-3d-1",
        owner_sensor_role=None,
        class_name="car",
        presence_mode="inferred",
        revision=1,
        created_by=user.id,
    )
    db_session.add(track_3d)
    await db_session.flush()

    box_3d_row = Annotation(
        task_id=task.id,
        project_id=project.id,
        user_id=user.id,
        source="manual",
        annotation_type="box_3d",
        tool_unit_id="lidar_box_3d",
        class_name="car",
        geometry=_box_3d(10.0),
        scene_track_id=track_3d.id,
        track_id=track_3d.track_id,
        temporal_role="keyframe",
    )
    linked_camera_bbox = _camera_annotation(
        task_id=task.id,
        project_id=project.id,
        user_id=user.id,
        camera_item_id=camera_front.id,
        annotation_type="bbox",
        tool_unit_id="lidar_box_3d",
        scene_track_id=track_3d.id,
        track_id=track_3d.track_id,
        calibration_revision=1,
        calibration_digest_value=digest,
    )
    linked_camera_polygon = _camera_annotation(
        task_id=task.id,
        project_id=project.id,
        user_id=user.id,
        camera_item_id=camera_front.id,
        annotation_type="polygon",
        tool_unit_id="region",
        geometry={"type": "polygon", "points": [[0.1, 0.1], [0.2, 0.1], [0.2, 0.2]]},
        scene_track_id=track_3d.id,
        track_id=track_3d.track_id,
        calibration_revision=1,
        calibration_digest_value=digest,
    )
    db_session.add_all([box_3d_row, linked_camera_bbox, linked_camera_polygon])
    await db_session.flush()

    await update_annotation_statistics(
        db_session, task.id, trigger_batch_transitions=False
    )
    total, is_labeled, status = (
        await db_session.execute(
            select(Task.total_annotations, Task.is_labeled, Task.status).where(
                Task.id == task.id
            )
        )
    ).one()
    assert (total, is_labeled, status) == (3, True, "in_progress")

    standalone_2d.is_active = False
    camera_track_member.is_active = False
    box_3d_row.is_active = False
    await db_session.flush()

    await update_annotation_statistics(
        db_session, task.id, trigger_batch_transitions=False
    )
    total, is_labeled, status = (
        await db_session.execute(
            select(Task.total_annotations, Task.is_labeled, Task.status).where(
                Task.id == task.id
            )
        )
    ).one()
    assert (total, is_labeled, status) == (0, False, "pending")


async def test_spatial_quality_and_execution_isolate_2d_camera_annotations_and_tracks(
    db_session, super_admin, original_objects
):
    user, _token = super_admin
    (
        project,
        scene,
        tasks,
        camera_front,
        camera_rear,
        digest,
    ) = await _seed_multimodal_scene(
        db_session,
        owner_id=user.id,
        frame_count=3,
        task_status="in_progress",
        original_objects=original_objects,
        points=np.asarray([(100.0, 0.0, 0.0)], dtype=np.float32),
    )
    task = tasks[0]

    track_3d = SceneTrack(
        project_id=project.id,
        scene_id=scene.id,
        track_id="car-3d-1",
        owner_sensor_role=None,
        class_name="car",
        presence_mode="explicit",
        revision=2,
        created_by=user.id,
    )
    camera_track = SceneTrack(
        project_id=project.id,
        scene_id=scene.id,
        track_id="car-cam-2d-1",
        owner_sensor_role="camera_front",
        class_name="car",
        presence_mode="explicit",
        revision=1,
        created_by=user.id,
    )
    db_session.add_all([track_3d, camera_track])
    await db_session.flush()

    db_session.add_all(
        [
            SceneTrackInterval(
                scene_track_id=track_3d.id,
                start_frame=0,
                end_frame=2,
                source="manual",
                version=2,
                created_by=user.id,
            ),
            SceneTrackInterval(
                scene_track_id=camera_track.id,
                start_frame=0,
                end_frame=2,
                source="manual",
                version=1,
                created_by=user.id,
            ),
        ]
    )

    box_frame_0 = Annotation(
        task_id=tasks[0].id,
        project_id=project.id,
        user_id=user.id,
        source="manual",
        annotation_type="box_3d",
        tool_unit_id="lidar_box_3d",
        class_name="car",
        geometry=_box_3d(10.0),
        track_id=track_3d.track_id,
        scene_track_id=track_3d.id,
        temporal_role="keyframe",
    )
    box_frame_2 = Annotation(
        task_id=tasks[2].id,
        project_id=project.id,
        user_id=user.id,
        source="manual",
        annotation_type="box_3d",
        tool_unit_id="lidar_box_3d",
        class_name="car",
        geometry=_box_3d(20.0),
        track_id=track_3d.track_id,
        scene_track_id=track_3d.id,
        temporal_role="keyframe",
    )
    linked_bbox = _camera_annotation(
        task_id=task.id,
        project_id=project.id,
        user_id=user.id,
        camera_item_id=camera_front.id,
        sensor_role="camera_front",
        annotation_type="bbox",
        tool_unit_id="lidar_box_3d",
        geometry={"type": "bbox", "x": 0.0, "y": 0.0, "w": 0.1, "h": 0.1},
        scene_track_id=track_3d.id,
        track_id=track_3d.track_id,
        calibration_revision=1,
        calibration_digest_value=digest,
    )
    linked_polygon = _camera_annotation(
        task_id=task.id,
        project_id=project.id,
        user_id=user.id,
        camera_item_id=camera_front.id,
        sensor_role="camera_front",
        annotation_type="polygon",
        tool_unit_id="region",
        geometry={"type": "polygon", "points": [[0.1, 0.1], [0.25, 0.1], [0.2, 0.25]]},
        scene_track_id=track_3d.id,
        track_id=track_3d.track_id,
        calibration_revision=1,
        calibration_digest_value=digest,
    )
    standalone_uncalibrated_bbox = _camera_annotation(
        task_id=task.id,
        project_id=project.id,
        user_id=user.id,
        camera_item_id=camera_rear.id,
        sensor_role="camera_rear",
        annotation_type="bbox",
        tool_unit_id="bbox",
        geometry={"type": "bbox", "x": 0.2, "y": 0.2, "w": 0.2, "h": 0.2},
        scene_track_id=None,
        track_id=None,
        calibration_revision=None,
        calibration_digest_value=None,
    )
    camera_track_bbox = _camera_annotation(
        task_id=task.id,
        project_id=project.id,
        user_id=user.id,
        camera_item_id=camera_front.id,
        sensor_role="camera_front",
        annotation_type="bbox",
        tool_unit_id="bbox",
        geometry={"type": "bbox", "x": 0.4, "y": 0.4, "w": 0.15, "h": 0.15},
        scene_track_id=camera_track.id,
        track_id=camera_track.track_id,
        calibration_revision=1,
        calibration_digest_value=digest,
    )
    db_session.add_all(
        [
            box_frame_0,
            box_frame_2,
            linked_bbox,
            linked_polygon,
            standalone_uncalibrated_bbox,
            camera_track_bbox,
        ]
    )
    await db_session.flush()

    details = await spatial_quality_data(
        db_session,
        "read_point_details",
        project_id=project.id,
        task_ids=[row.id for row in tasks.values()],
        scene_ids=[scene.id],
        track_ids=[],
        annotation_ids=[],
        annotation_scope="all",
    )
    assert [row["id"] for row in details["camera_annotations"]] == [str(linked_bbox.id)]
    assert [row["id"] for row in details["tracks"]] == [str(track_3d.id)]
    assert {row["scene_track_id"] for row in details["intervals"]} == {str(track_3d.id)}

    run, job, created = await create_quality_run(
        db_session,
        project=project,
        actor_id=user.id,
        request=PointCloudQualityRunRequest(scope="project"),
        http_request=credentials_request(user),
    )
    assert created is True and job is not None

    await execute_point_cloud_quality(
        db_session, run_id=run.id, celery_task_id=job.celery_task_id
    )

    persisted_run = await db_session.get(
        PointCloudQualityRun, run.id, populate_existing=True
    )
    assert persisted_run is not None
    assert persisted_run.status == "completed", persisted_run.error_message

    issues = (
        await db_session.scalars(
            select(PointCloudQualityIssue).where(
                PointCloudQualityIssue.project_id == project.id
            )
        )
    ).all()
    projection_issues = [
        issue for issue in issues if issue.code == "projection_residual"
    ]
    assert len(projection_issues) == 1
    assert projection_issues[0].locator["camera"] == "camera_front"
    assert str(linked_bbox.id) in projection_issues[0].source_versions

    track_gap_tracks = {
        issue.scene_track_id for issue in issues if issue.code == "track_gap"
    }
    assert track_3d.id in track_gap_tracks
    assert camera_track.id not in {issue.scene_track_id for issue in issues}

    excluded_ids = {
        linked_polygon.id,
        standalone_uncalibrated_bbox.id,
        camera_track_bbox.id,
    }
    for issue in issues:
        assert excluded_ids.isdisjoint(set(issue.related_annotation_ids or []))
        assert {str(value) for value in excluded_ids}.isdisjoint(
            set((issue.source_versions or {}).keys())
        )
