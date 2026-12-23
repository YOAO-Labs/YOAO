"""Multimodal dataset project association and camera link access control."""

from __future__ import annotations

import uuid

import pytest
from sqlalchemy import text

from app.db.models.dataset import Dataset, DatasetItem
from app.db.models.project import Project
from app.db.models.task import Task
from app.db.models.task_dataset_item_link import TaskDatasetItemLink


@pytest.mark.asyncio
async def test_multimodal_associate_project_and_camera_link_access(
    db_session, super_admin
):
    actor = super_admin[0]
    lidar_proj = Project(
        id=uuid.uuid4(),
        display_id=f"PRJ-{uuid.uuid4().hex[:6]}",
        name=f"lidar-p-{uuid.uuid4().hex[:6]}",
        type_label="3D 点云",
        type_key="lidar_3d",
        data_type="lidar",
        scene_mode=False,
        owner_id=actor.id,
    )
    mm_ds = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-{uuid.uuid4().hex[:6]}",
        name=f"mm-p-{uuid.uuid4().hex[:6]}",
        data_type="multimodal",
        created_by=actor.id,
    )
    mm_video_only = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-{uuid.uuid4().hex[:6]}",
        name=f"mm-v-{uuid.uuid4().hex[:6]}",
        data_type="multimodal",
        created_by=actor.id,
    )
    db_session.add_all([lidar_proj, mm_ds, mm_video_only])
    await db_session.flush()

    lidar_item = DatasetItem(
        id=uuid.uuid4(),
        dataset_id=mm_ds.id,
        file_name="0001.pcd",
        file_path="lidar/0001.pcd",
        file_type="point_cloud",
        file_size=128,
    )
    cam_item = DatasetItem(
        id=uuid.uuid4(),
        dataset_id=mm_ds.id,
        file_name="0001.png",
        file_path="camera/front/0001.png",
        file_type="image",
        file_size=64,
    )
    vid_item = DatasetItem(
        id=uuid.uuid4(),
        dataset_id=mm_video_only.id,
        file_name="clip.mp4",
        file_path="video/clip.mp4",
        file_type="video",
        file_size=256,
    )
    db_session.add_all([lidar_item, cam_item, vid_item])
    await db_session.flush()

    res_ok = await db_session.scalar(
        text(
            "SELECT yoao_assets_v1.associate_project("
            "CAST(:actor AS uuid), CAST(:ds AS uuid), CAST(:proj AS uuid))"
        ),
        {"actor": actor.id, "ds": mm_ds.id, "proj": lidar_proj.id},
    )
    assert res_ok["ok"] is True

    res_bad = await db_session.scalar(
        text(
            "SELECT yoao_assets_v1.associate_project("
            "CAST(:actor AS uuid), CAST(:ds AS uuid), CAST(:proj AS uuid))"
        ),
        {"actor": actor.id, "ds": mm_video_only.id, "proj": lidar_proj.id},
    )
    assert res_bad["ok"] is False
    assert res_bad["error"]["code"] == "media_kind_mismatch"

    task = Task(
        id=uuid.uuid4(),
        display_id=f"T-{uuid.uuid4().hex[:6]}",
        project_id=lidar_proj.id,
        dataset_item_id=lidar_item.id,
        file_name=lidar_item.file_name,
        file_path=lidar_item.file_path,
        file_type="point_cloud",
        status="pending",
    )
    db_session.add(task)
    await db_session.flush()
    link = TaskDatasetItemLink(
        id=uuid.uuid4(),
        task_id=task.id,
        dataset_item_id=cam_item.id,
        role="camera_front",
    )
    db_session.add(link)
    await db_session.flush()

    cam_access = await db_session.scalar(
        text(
            "SELECT yoao_labeling_v1.read_media_task_access("
            "CAST(:actor AS uuid), CAST(:task AS uuid), CAST(:item AS uuid))"
        ),
        {"actor": actor.id, "task": task.id, "item": cam_item.id},
    )
    assert cam_access["ok"] is True

    denied_access = await db_session.scalar(
        text(
            "SELECT yoao_labeling_v1.read_media_task_access("
            "CAST(:actor AS uuid), CAST(:task AS uuid), CAST(:item AS uuid))"
        ),
        {"actor": actor.id, "task": task.id, "item": vid_item.id},
    )
    assert denied_access["ok"] is False
