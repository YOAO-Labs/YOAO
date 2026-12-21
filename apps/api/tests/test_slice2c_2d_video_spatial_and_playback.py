"""Slices 2C & 2D tests: video delivery outbox, reference video receipts/playback, multimodal compatibility, incremental scenes, and camera link auth."""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import subprocess
import uuid
from types import SimpleNamespace

import pytest
from sqlalchemy import select, text

from app.db.models.dataset import Dataset, DatasetItem
from app.db.models.dataset_asset import DatasetAsset, StorageLocation
from app.db.models.dataset_source import (
    DatasetScanEntry,
    DatasetScanRun,
    DatasetSource,
    DatasetSourceRevision,
)
from app.db.models.project import Project
from app.db.models.task import Task
from app.db.models.task_dataset_item_link import TaskDatasetItemLink
from app.services import filesystem_storage as fs
from app.services import storage_location as locations
from app.services import video_derivative_originals as v_orig
from app.services import video_derivatives as v_deriv
from yoao_storage_gateway.frame_layout import (
    PreparedDatasetItem,
    group_frames,
    source_ingest_logical_path,
)
from yoao_storage_gateway.scene_layout import plan_incremental_scenes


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


def test_video_playback_identity_exposes_non_imkh_transcoded_mp4(monkeypatch):
    fake_output = SimpleNamespace(
        id=uuid.uuid4(),
        result={"video": {"container": "matroska", "playback_path": "playback.mp4"}},
    )
    monkeypatch.setattr(
        v_deriv,
        "identity",
        lambda output, relative: {
            "output_id": output.id,
            "sha256": "a" * 64,
            "byte_size": 4096,
        },
    )
    ident = v_deriv.playback_identity(fake_output)
    assert ident is not None
    assert ident["generation_id"] == fake_output.id
    assert ident["sha256"] == "a" * 64
    assert ident["size_bytes"] == 4096


def test_media_runtime_bound_original_rejects_reference_keys():
    from yoao_media_runtime.storage import BoundMediaOriginal, MediaFailure

    fake_storage = SimpleNamespace(
        _client=None,
        datasets_bucket="datasets",
        _endpoint="http://minio:9000",
        _additional_original=None,
    )
    fake_permit = SimpleNamespace(
        object_key="__aap_reference__/00000000-0000-0000-0000-000000000000/" + "a" * 64,
        ownership="ordinary",
    )
    with pytest.raises(MediaFailure) as exc:
        BoundMediaOriginal(fake_storage, fake_permit)
    assert str(exc.value) == "reference_operation_not_supported"


@pytest.mark.asyncio
async def test_directory_video_delivery_outbox_and_schema2_reference_receipt(
    db_session, super_admin, tmp_path, monkeypatch
):
    actor = super_admin[0]
    root_dir = tmp_path / "vid-root"
    root_dir.mkdir()
    mp4_path = root_dir / "sample.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=green:s=64x64:d=0.3",
            "-r",
            "10",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            str(mp4_path),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    mp4_bytes = mp4_path.read_bytes()
    sha = hashlib.sha256(mp4_bytes).hexdigest()
    monkeypatch.setattr(fs.settings, "storage_filesystem_roots", {"vid": str(root_dir)})

    ds = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-{uuid.uuid4().hex[:6]}",
        name=f"vid-{uuid.uuid4().hex[:6]}",
        data_type="video",
        created_by=actor.id,
    )
    loc = StorageLocation(
        id=uuid.uuid4(),
        name=f"vid-loc-{uuid.uuid4().hex[:6]}",
        kind="filesystem",
        config_revision=1,
        enabled=True,
        config={"root_handle": "vid", "relative_path": "", "scope": "global"},
    )
    db_session.add_all([ds, loc])
    await db_session.flush()

    probe_res = fs.probe_directory(loc.config, sample_file="sample.mp4")
    await locations.store_probe(
        db_session, loc, locations.api_node_id(), probe_res, datetime.now(timezone.utc)
    )

    src = DatasetSource(
        id=uuid.uuid4(),
        dataset_id=ds.id,
        location_id=loc.id,
        name="vid-src",
        config_revision=1,
        enabled=True,
        ownership_mode="reference",
        cache_policy="none",
        config={
            "relative_path": "",
            "node_id": "celery@scan-1",
            "recursive": True,
            "include_globs": ["*.[mM][pP]4"],
            "exclude_globs": [],
        },
    )
    db_session.add(src)
    await db_session.flush()

    scan = DatasetScanRun(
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
            "maintenance_revision": 1,
            "config": src.config,
            "anchor": probe_res["anchor"],
            "scan_host_id": fs.host_identity(),
        },
    )
    db_session.add(scan)
    await db_session.flush()

    digest = hashlib.sha256(b"sample.mp4").hexdigest()
    st = mp4_path.stat()
    entry = DatasetScanEntry(
        run_id=scan.id,
        path_digest=digest,
        relative_path="sample.mp4",
        kind="file",
        state="observed",
        observed={
            "size": st.st_size,
            "mtime_ns": st.st_mtime_ns,
            "ctime_ns": st.st_ctime_ns,
            "identity": [st.st_dev, st.st_ino],
        },
        verified_content={
            "sha256": sha,
            "size_bytes": len(mp4_bytes),
            "file_type": "video",
            "media_type": "video/mp4",
            "width": 64,
            "height": 64,
            "duration_seconds": 0.3,
            "fps": 10.0,
            "codec": "h264",
            "container": "mp4",
            "verified_at": datetime.now(timezone.utc).isoformat(),
            "observation": {
                "size": st.st_size,
                "mtime_ns": st.st_mtime_ns,
                "ctime_ns": st.st_ctime_ns,
                "identity": [st.st_dev, st.st_ino],
            },
        },
    )
    db_session.add(entry)
    await db_session.flush()

    pub = (
        await db_session.execute(
            text(
                "SELECT * FROM yoao_assets_v1.publish_directory_reference("
                "CAST(:actor AS uuid), CAST(:source AS uuid), CAST(:run AS uuid), "
                ":digest, :sha, CAST(:size AS bigint))"
            ),
            {
                "actor": actor.id,
                "source": src.id,
                "run": scan.id,
                "digest": digest,
                "sha": sha,
                "size": len(mp4_bytes),
            },
        )
    ).one()
    assert pub.error_code is None and pub.created is True
    item_id = pub.item_id
    asset = await db_session.scalar(
        select(DatasetAsset).where(DatasetAsset.dataset_item_id == item_id)
    )
    assert asset is not None and asset.media_type == "video"

    rev = DatasetSourceRevision(
        id=uuid.uuid4(),
        source_id=src.id,
        path_digest=digest,
        revision_number=1,
        acceptance_order=1,
        run_id=scan.id,
        dataset_item_id=item_id,
        item_id_at_accept=item_id,
        asset_id=asset.id,
        asset_id_at_accept=asset.id,
        content_sha256=sha,
        ownership_mode="reference",
        owns_item=True,
        accepted_by_id=actor.id,
        accepted_at=datetime.now(timezone.utc),
    )
    db_session.add(rev)
    await db_session.flush()

    d1 = await db_session.scalar(
        text(
            "SELECT yoao_assets_v1.queue_dataset_source_media_delivery("
            "CAST(:src AS uuid), CAST(:rev AS uuid), CAST(:item AS uuid), "
            "CAST(:asset AS uuid), 'video_metadata')"
        ),
        {"src": src.id, "rev": rev.id, "item": item_id, "asset": asset.id},
    )
    d2 = await db_session.scalar(
        text(
            "SELECT yoao_assets_v1.queue_dataset_source_media_delivery("
            "CAST(:src AS uuid), CAST(:rev AS uuid), CAST(:item AS uuid), "
            "CAST(:asset AS uuid), 'video_metadata')"
        ),
        {"src": src.id, "rev": rev.id, "item": item_id, "asset": asset.id},
    )
    assert d1 is not None and d1 == d2

    lease_token = uuid.uuid4()
    claimed = await db_session.scalar(
        text(
            "SELECT yoao_assets_v1.claim_dataset_source_media_delivery("
            "CAST(:token AS uuid), 120)"
        ),
        {"token": lease_token},
    )
    assert claimed is not None
    assert claimed["delivery_id"] == str(d1)
    assert claimed["kind"] == "video_metadata"

    completed = await db_session.scalar(
        text(
            "SELECT yoao_assets_v1.complete_dataset_source_media_delivery("
            "CAST(:id AS uuid), CAST(:token AS uuid))"
        ),
        {"id": d1, "token": lease_token},
    )
    assert completed is True

    pinned = await v_orig.pin(db_session, "dataset_item", item_id)
    rec = v_orig.receipt(pinned)
    assert rec["schema"] == 2
    assert rec["ownership_mode"] == "reference"
    assert rec["sha256"] == sha
    assert v_orig.validate_receipt(rec) == rec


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
