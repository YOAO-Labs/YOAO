"""Spatial frame layout, incremental scene planning, multi-sequence registration, and duplicate-file guards."""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import uuid
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app.db.models.dataset import Dataset, DatasetItem
from app.db.models.dataset_source import (
    DatasetScanEntry,
    DatasetScanRun,
    DatasetSource,
)
from app.db.models.project import Project
from app.db.models.task import Task
from app.db.models.task_dataset_item_link import TaskDatasetItemLink
from app.services import filesystem_storage as fs
from app.services import storage_location as locations
from yoao_storage_gateway.frame_layout import (
    PreparedDatasetItem,
    group_frames,
    source_ingest_logical_path,
)
from yoao_storage_gateway.scene_layout import plan_incremental_scenes


from datetime import timedelta
from pathlib import Path


from app.application.dataset_reference_registration import apply_reference
from app.application.dataset_task_creation import DatasetTaskCreationWorkflow
from app.db.models.dataset import Scene
from app.db.models.dataset_source import (
    DatasetRegistrationRun,
    DatasetSourceChange,
)
from app.services import dataset_registration as reg_svc
from app.services import dataset_source_sync as sync_svc


from tests.multimodal_intake_fixtures import (
    _calib_json_bytes,
    _make_jpg_bytes,
    _make_pcd_bytes,
    _setup_fs_location,
)


def test_frame_layout_reads_storage_relative_path_flat_pcd_and_txt_yaml_calib():
    assert (
        source_ingest_logical_path({"storage_relative_path": "scene_01/lidar/0001.pcd"})
        == "scene_01/lidar/0001.pcd"
    )
    assert (
        source_ingest_logical_path({"storage_relative_path": "../escape.pcd"}) is None
    )

    flat_items = [
        PreparedDatasetItem(
            id=uuid.uuid4(),
            file_name="0001.pcd",
            file_path="__aap_reference__/a/b",
            file_type="point_cloud",
            logical_path="0001.pcd",
        ),
        PreparedDatasetItem(
            id=uuid.uuid4(),
            file_name="0002.ply",
            file_path="__aap_reference__/c/d",
            file_type="point_cloud",
            logical_path="0002.ply",
        ),
    ]
    frames, calibs = group_frames(flat_items)
    assert set(frames.keys()) == {"0001", "0002"}
    assert frames["0001"].lidar is not None and frames["0002"].lidar is not None
    assert calibs == {}

    mm_items = [
        PreparedDatasetItem(
            id=uuid.uuid4(),
            file_name="0001.pcd",
            file_path="p1",
            file_type="point_cloud",
            logical_path="lidar/0001.pcd",
        ),
        PreparedDatasetItem(
            id=uuid.uuid4(),
            file_name="0001.png",
            file_path="c1",
            file_type="image",
            logical_path="camera/front/0001.png",
        ),
        PreparedDatasetItem(
            id=uuid.uuid4(),
            file_name="front.txt",
            file_path="cal1",
            file_type="calib",
            logical_path="calib/front.txt",
        ),
        PreparedDatasetItem(
            id=uuid.uuid4(),
            file_name="rear.yaml",
            file_path="cal2",
            file_type="calib",
            logical_path="calib/rear.yaml",
        ),
    ]
    mm_frames, mm_calibs = group_frames(mm_items)
    assert "0001" in mm_frames
    assert mm_frames["0001"].lidar is not None
    assert dict(mm_frames["0001"].cameras)["front"].file_name == "0001.png"
    assert set(mm_calibs.keys()) == {"front", "rear"}


def test_incremental_scene_planning_appends_without_shifting_existing_frames():
    existing_scene_id = uuid.uuid4()
    new_lidar_id = uuid.uuid4()
    new_cam_id = uuid.uuid4()
    plan = plan_incremental_scenes(
        [
            PreparedDatasetItem(
                id=new_lidar_id,
                file_name="0005.pcd",
                file_path="x",
                file_type="point_cloud",
                logical_path="seq_a/lidar/0005.pcd",
                scene_id=None,
            ),
            PreparedDatasetItem(
                id=new_cam_id,
                file_name="0005.png",
                file_path="y",
                file_type="image",
                logical_path="seq_a/camera/front/0005.png",
                scene_id=None,
            ),
        ],
        existing_scenes={"seq_a": (existing_scene_id, 4)},
        dataset_name="road-mm",
        mode="auto",
    )
    assert plan.created_scenes == 0
    assert plan.assigned_items == 2
    by_id = {a.item_id: a for a in plan.assignments}
    assert by_id[new_lidar_id].scene_id == existing_scene_id
    assert by_id[new_lidar_id].frame_index == 5
    assert by_id[new_cam_id].scene_id == existing_scene_id
    assert by_id[new_cam_id].frame_index == 5


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("added", "unchanged", "automatic"),
    [
        (["lidar/2.pcd", "camera/front/2.jpg"], ["lidar/1.pcd"], True),
        (["seq_b/lidar/1.pcd", "seq_b/calib/front.json"], ["seq_a/lidar/1.pcd"], True),
        (["camera/front/1.jpg"], ["lidar/1.pcd"], False),
        (["camera/front/2.jpg"], [], False),
        (["lidar/2.pcd", "camera/front/2.jpg", "camera/front/2.png"], [], False),
        (["lidar/2.pcd", "points/2.pcd"], [], False),
        (["lidar/2.pcd", "calib/front.json", "calib/front.yaml"], [], False),
        (["lidar/2.pcd", "calib/front.json"], ["lidar/1.pcd"], False),
        (["lidar/2.pcd"], ["camera/front/2.jpg"], False),
    ],
)
async def test_spatial_auto_confirmation_requires_whole_new_frames(
    db_session, super_admin, tmp_path, monkeypatch, added, unchanged, automatic
):
    actor = super_admin[0]
    loc, _ = await _setup_fs_location(db_session, tmp_path, monkeypatch, actor.id)
    dataset = Dataset(
        display_id=f"DS-{uuid.uuid4().hex[:8]}",
        name="Frame review",
        data_type="multimodal",
        created_by=actor.id,
    )
    db_session.add(dataset)
    await db_session.flush()
    source = DatasetSource(
        dataset_id=dataset.id,
        location_id=loc.id,
        name="Frame source",
        ownership_mode="reference",
        cache_policy="none",
        config={},
        config_revision=1,
    )
    db_session.add(source)
    await db_session.flush()
    scan = DatasetScanRun(
        source_id=source.id,
        status="completed",
        phase="validating",
        complete=True,
        generation=1,
        counts={},
        completed_at=datetime.now(timezone.utc),
        snapshot={},
    )
    db_session.add(scan)
    await db_session.flush()
    run = DatasetRegistrationRun(
        scan_run_id=scan.id,
        source_id=source.id,
        status="completed",
        phase="preflight",
        comparison_complete=True,
        completed_at=datetime.now(timezone.utc),
        counts={"error_count": 0},
        snapshot={"sync_new_file_policy": "pure_additions"},
    )
    db_session.add(run)
    await db_session.flush()
    for kind, paths in [("added", added), ("unchanged", unchanged)]:
        for path in paths:
            db_session.add(
                DatasetSourceChange(
                    run_id=run.id,
                    kind=kind,
                    relative_path=path,
                    path_digest=hashlib.sha256(path.encode()).hexdigest(),
                )
            )
    await db_session.flush()
    schedule = SimpleNamespace(new_file_policy="pure_additions")
    assert await sync_svc.pure_additions(db_session, source, run, schedule) is automatic


@pytest.mark.asyncio
@pytest.mark.parametrize("temporal", [True, False])
async def test_multisequence_initial_and_round2_incremental_scenes_and_tasks(
    db_session, super_admin, tmp_path, monkeypatch, temporal
):
    """P1 #6: Multi-sequence seq_a/seq_b never collide or cross-mix calibrations, and Round 2 auto-creates Tasks + camera links."""
    actor = super_admin[0]
    loc, anchor = await _setup_fs_location(db_session, tmp_path, monkeypatch, actor.id)

    files_round1 = {
        "seq_a/lidar/0001.pcd": ("point_cloud", _make_pcd_bytes([(1, 0, 0)])),
        "seq_a/camera/CAM_FRONT/0001.jpg": ("image", _make_jpg_bytes((10, 20, 30))),
        "seq_a/calib/camera/CAM_FRONT.json": ("calib", _calib_json_bytes(500.0)),
        "seq_b/lidar/0001.pcd": ("point_cloud", _make_pcd_bytes([(2, 0, 0)])),
        "seq_b/camera/CAM_FRONT/0001.jpg": ("image", _make_jpg_bytes((40, 50, 60))),
        "seq_b/calib/camera/CAM_FRONT.json": ("calib", _calib_json_bytes(900.0)),
    }
    for rel, (_, content) in files_round1.items():
        p = tmp_path / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(content)

    ds = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-{uuid.uuid4().hex[:6]}",
        name=f"mm-seq-{uuid.uuid4().hex[:6]}",
        data_type="multimodal",
        is_temporal=temporal,
        created_by=actor.id,
    )
    src = DatasetSource(
        id=uuid.uuid4(),
        dataset_id=ds.id,
        location_id=loc.id,
        name="mm-src",
        ownership_mode="reference",
        cache_policy="none",
        config={
            "relative_path": "",
            "node_id": "celery@scan-1",
            "recursive": True,
            "include_globs": ["*.[pP][cC][dD]", "*.[jJ][pP][gG]", "*.[jJ][sS][oO][nN]"],
            "exclude_globs": [],
        },
        config_revision=1,
    )
    scan1 = DatasetScanRun(
        id=uuid.uuid4(),
        source_id=src.id,
        status="completed",
        phase="validating",
        complete=True,
        generation=1,
        counts={},
        completed_at=datetime.now(timezone.utc),
        snapshot={
            "node_id": "celery@scan-1",
            "location_revision": 1,
            "source_revision": 1,
            "dataset_lifecycle_revision": 1,
            "anchor": anchor,
            "scan_host_id": fs.host_identity(),
            "config": src.config,
        },
    )
    proj = Project(
        id=uuid.uuid4(),
        display_id=f"PRJ-{uuid.uuid4().hex[:6]}",
        name=f"lidar-mm-{uuid.uuid4().hex[:6]}",
        type_label="3D点云",
        type_key="lidar_3d",
        data_type="lidar",
        scene_mode=temporal,
        owner_id=actor.id,
    )
    db_session.add_all([ds, proj])
    await db_session.flush()
    db_session.add(src)
    await db_session.flush()
    db_session.add(scan1)
    await db_session.flush()

    async def _register_files(scan_run, file_map):
        for rel, (ftype, content) in file_map.items():
            p = tmp_path / src.config["relative_path"] / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(content)
            st = p.stat()
            sha = hashlib.sha256(content).hexdigest()
            dig = hashlib.sha256(rel.encode()).hexdigest()
            ent = DatasetScanEntry(
                run_id=scan_run.id,
                path_digest=dig,
                relative_path=rel,
                kind="file",
                state="observed",
                observed={
                    "size": st.st_size,
                    "mtime_ns": st.st_mtime_ns,
                    "ctime_ns": st.st_ctime_ns,
                },
                verified_content={
                    "sha256": sha,
                    "size_bytes": len(content),
                    "media_type": "image/jpeg"
                    if ftype == "image"
                    else "application/json"
                    if ftype == "calib"
                    else "application/octet-stream",
                    "file_type": ftype,
                    "width": 32 if ftype == "image" else None,
                    "height": 24 if ftype == "image" else None,
                    "node_id": locations.api_node_id(),
                    "observation": {
                        "size": st.st_size,
                        "mtime_ns": st.st_mtime_ns,
                        "ctime_ns": st.st_ctime_ns,
                        "identity": [st.st_dev, st.st_ino],
                    },
                },
            )
            db_session.add(ent)
            await db_session.flush()
            await apply_reference(db_session, src, scan_run, ent, ds, actor)

    async def _finish(scan, count, errors=0):
        registration = DatasetRegistrationRun(
            id=uuid.uuid4(),
            scan_run_id=scan.id,
            source_id=scan.source_id,
            status="pending",
            phase="registering",
            generation=1,
            counts={"registered_count": count, "error_count": errors},
            snapshot={
                **scan.snapshot,
                "actor_id": str(actor.id),
                "ownership_mode": "reference",
            },
        )
        db_session.add(registration)
        await db_session.flush()
        await reg_svc.finish(db_session, registration, None, "completed")
        await db_session.flush()

    if temporal:
        from fastapi import HTTPException

        async with db_session.begin_nested() as attempt:
            camera = "seq_a/camera/CAM_FRONT/0001.jpg"
            await _register_files(scan1, {camera: files_round1[camera]})
            with pytest.raises(HTTPException) as invalid:
                await _finish(scan1, 1)
            assert invalid.value.detail["code"] == "temporal_scene_invalid"
            await attempt.rollback()

    await _register_files(scan1, files_round1)
    await _finish(scan1, len(files_round1))
    if temporal:
        initial = await db_session.scalars(
            select(Scene.name).where(Scene.dataset_id == ds.id)
        )
        assert set(initial) == {"seq_a", "seq_b"}

    link_res = await DatasetTaskCreationWorkflow(db_session).link_project(
        ds.id, proj.id, actor_id=actor.id
    )
    assert link_res.created_tasks == 2

    scenes = (
        await db_session.scalars(
            select(Scene).where(Scene.dataset_id == ds.id).order_by(Scene.name)
        )
    ).all()
    assert [s.name for s in scenes] == ["seq_a", "seq_b"]
    scene_by_name = {s.name: s for s in scenes}

    items_r1 = (
        await db_session.scalars(
            select(DatasetItem).where(DatasetItem.dataset_id == ds.id)
        )
    ).all()
    cam_a = next(
        i
        for i in items_r1
        if (i.metadata_ or {}).get("storage_relative_path")
        == "seq_a/camera/CAM_FRONT/0001.jpg"
    )
    cam_b = next(
        i
        for i in items_r1
        if (i.metadata_ or {}).get("storage_relative_path")
        == "seq_b/camera/CAM_FRONT/0001.jpg"
    )
    assert cam_a.scene_id == scene_by_name["seq_a"].id
    assert cam_b.scene_id == scene_by_name["seq_b"].id
    assert cam_a.metadata_["calibration"]["intrinsic"][0] == 500.0
    assert cam_b.metadata_["calibration"]["intrinsic"][0] == 900.0

    scan2 = DatasetScanRun(
        id=uuid.uuid4(),
        source_id=src.id,
        status="completed",
        phase="validating",
        complete=True,
        generation=2,
        counts={},
        completed_at=datetime.now(timezone.utc),
        snapshot=scan1.snapshot,
    )
    db_session.add(scan2)
    await db_session.flush()

    files_round2 = {
        "seq_a/lidar/0002.pcd": ("point_cloud", _make_pcd_bytes([(3, 0, 0)])),
        "seq_a/camera/CAM_FRONT/0002.jpg": ("image", _make_jpg_bytes((70, 80, 90))),
        "seq_a/camera/CAM_BACK/0002.jpg": ("image", _make_jpg_bytes((90, 80, 70))),
    }
    await _register_files(scan2, files_round2)

    async with db_session.begin_nested() as attempt:
        await _finish(scan2, len(files_round2), errors=1)
        assert (
            len(
                (
                    await db_session.scalars(
                        select(Task.id).where(Task.project_id == proj.id)
                    )
                ).all()
            )
            == 2
        )
        await attempt.rollback()
    await _finish(scan2, len(files_round2))

    tasks = (
        await db_session.scalars(select(Task).where(Task.project_id == proj.id))
    ).all()
    assert len(tasks) == 3

    items_r2 = (
        await db_session.scalars(
            select(DatasetItem).where(DatasetItem.dataset_id == ds.id)
        )
    ).all()
    lidar_2 = next(
        i
        for i in items_r2
        if (i.metadata_ or {}).get("storage_relative_path") == "seq_a/lidar/0002.pcd"
    )
    assert lidar_2.scene_id == scene_by_name["seq_a"].id
    assert lidar_2.frame_index == 1

    task_2 = next(t for t in tasks if t.dataset_item_id == lidar_2.id)
    links_2 = (
        await db_session.scalars(
            select(TaskDatasetItemLink).where(TaskDatasetItemLink.task_id == task_2.id)
        )
    ).all()
    link_roles = {link.role for link in links_2}
    assert "camera_CAM_BACK" in link_roles
    assert "camera_CAM_FRONT" in link_roles
    assert "primary_lidar" in link_roles

    src = DatasetSource(
        id=uuid.uuid4(),
        dataset_id=ds.id,
        location_id=loc.id,
        name="other-source",
        ownership_mode="reference",
        cache_policy="none",
        config={**src.config, "relative_path": "other"},
        config_revision=1,
    )
    db_session.add(src)
    await db_session.flush()
    other = DatasetScanRun(
        id=uuid.uuid4(),
        source_id=src.id,
        status="completed",
        phase="validating",
        complete=True,
        generation=1,
        counts={},
        completed_at=datetime.now(timezone.utc),
        snapshot={**scan1.snapshot, "config": src.config},
    )
    db_session.add(other)
    await db_session.flush()
    await _register_files(
        other,
        {
            "seq_a/lidar/0001.pcd": ("point_cloud", _make_pcd_bytes([(5, 0, 0)])),
            "seq_a/camera/CAM_FRONT/0001.jpg": ("image", _make_jpg_bytes((10, 55, 30))),
            "seq_a/calib/camera/CAM_FRONT.json": ("calib", _calib_json_bytes(700.0)),
        },
    )
    await _finish(other, 3)
    current = (
        await db_session.scalars(select(Task).where(Task.project_id == proj.id))
    ).all()
    previous = {task.id for task in tasks}
    assert len(current) == 4 and previous <= {task.id for task in current}
    (new_task,) = [task for task in current if task.id not in previous]
    new_camera = (
        await db_session.scalars(
            select(DatasetItem)
            .join(
                TaskDatasetItemLink,
                TaskDatasetItemLink.dataset_item_id == DatasetItem.id,
            )
            .where(
                TaskDatasetItemLink.task_id == new_task.id,
                TaskDatasetItemLink.role == "camera_CAM_FRONT",
            )
        )
    ).one()
    assert new_camera.scene_id not in {s.id for s in scenes}
    assert new_camera.frame_index == 0
    assert new_camera.metadata_["calibration"]["intrinsic"][0] == 700.0
    await db_session.refresh(cam_a)
    assert cam_a.metadata_["calibration"]["intrinsic"][0] == 500.0


def test_group_frames_allows_retained_revisions_and_rejects_distinct_duplicate_files():
    from yoao_storage_gateway.frame_layout import (
        FrameConflict,
        PreparedDatasetItem,
        group_frames,
    )

    t0 = datetime(2026, 12, 21, 0, 0, 0, tzinfo=timezone.utc)
    t1 = t0 + timedelta(seconds=10)
    src_id = str(uuid.uuid4())
    v1 = PreparedDatasetItem(
        id=uuid.uuid4(),
        file_name="0001.pcd",
        file_path="seq_a/lidar/0001.pcd",
        file_type="point_cloud",
        logical_path="seq_a/lidar/0001.pcd",
        source_id=src_id,
        created_at=t0,
    )
    v2 = PreparedDatasetItem(
        id=uuid.uuid4(),
        file_name="0001.pcd",
        file_path="seq_a/lidar/0001.pcd",
        file_type="point_cloud",
        logical_path="seq_a/lidar/0001.pcd",
        source_id=src_id,
        created_at=t1,
    )
    frames, _ = group_frames([v1, v2])
    assert frames["0001"].lidar is not None
    assert frames["0001"].lidar.id == v2.id

    other_ext = PreparedDatasetItem(
        id=uuid.uuid4(),
        file_name="0001.ply",
        file_path="seq_a/lidar/0001.ply",
        file_type="point_cloud",
        logical_path="seq_a/lidar/0001.ply",
        source_id=src_id,
        created_at=t1,
    )
    with pytest.raises(FrameConflict, match="duplicate lidar"):
        group_frames([v1, other_ext])


@pytest.mark.asyncio
async def test_sync_incremental_spatial_tasks_succeeds_when_source_owner_does_not_manage_linked_project(
    db_session,
    super_admin,
    project_admin,
    tmp_path: Path,
    monkeypatch,
):
    """Codex P2 #7: dataset/source owner registering new frames must not fail when super_admin linked the dataset to another owner's LiDAR project."""
    from app.application.dataset_reference_registration import (
        sync_incremental_spatial_tasks,
    )

    admin_user, _ = super_admin
    pm_user, _ = project_admin
    loc, _ = await _setup_fs_location(db_session, tmp_path, monkeypatch, admin_user.id)

    ds = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-{uuid.uuid4().hex[:6]}",
        name=f"xowner-ds-{uuid.uuid4().hex[:6]}",
        data_type="multimodal",
        is_temporal=False,
        created_by=pm_user.id,
        metadata_={"axis_convention": "iso_8855"},
    )
    proj = Project(
        id=uuid.uuid4(),
        name=f"xowner-proj-{uuid.uuid4().hex[:6]}",
        display_id=f"PRJ-{uuid.uuid4().hex[:6]}",
        type_label="3D点云",
        type_key="lidar_3d",
        data_type="lidar",
        scene_mode=False,
        owner_id=admin_user.id,
    )
    db_session.add_all([ds, proj])
    await db_session.flush()

    await DatasetTaskCreationWorkflow(db_session).link_project(
        ds.id, proj.id, actor_id=admin_user.id
    )

    src = DatasetSource(
        id=uuid.uuid4(),
        dataset_id=ds.id,
        location_id=loc.id,
        name="xowner-src",
        ownership_mode="reference",
        cache_policy="none",
        config={"relative_path": "", "node_id": "celery@xowner", "recursive": True},
        config_revision=1,
    )
    db_session.add(src)
    await db_session.flush()

    pcd_bytes = _make_pcd_bytes([(1, 2, 3)])
    item = DatasetItem(
        id=uuid.uuid4(),
        dataset_id=ds.id,
        file_name="0001.pcd",
        file_path="seq_a/lidar/0001.pcd",
        file_type="point_cloud",
        file_size=len(pcd_bytes),
        metadata_={
            "storage_source_id": str(src.id),
            "storage_relative_path": "seq_a/lidar/0001.pcd",
        },
    )
    db_session.add(item)
    await db_session.flush()

    created = await sync_incremental_spatial_tasks(
        db_session, ds.id, pm_user.id, uuid.uuid4()
    )
    assert created == 1
    tasks = (
        await db_session.scalars(select(Task).where(Task.project_id == proj.id))
    ).all()
    assert len(tasks) == 1
    assert tasks[0].dataset_item_id == item.id
