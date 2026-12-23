"""Multimodal registration tests: multimodal verification receipts, dual-mode registration, preview gating, and scan pagination."""

from __future__ import annotations

from dataclasses import replace
from datetime import datetime, timezone
import hashlib
import subprocess
import uuid

import pytest
from fastapi import HTTPException
from sqlalchemy import select, text

from app.application.dataset_reference_registration import (
    apply_reference,
    register_entry,
)
from app.db.models.dataset import Dataset, DatasetItem
from app.db.models.dataset_asset import DatasetAsset, StorageLocation
from app.db.models.dataset_source import (
    DatasetReference,
    DatasetScanEntry,
    DatasetScanRun,
    DatasetSource,
)
from app.services import dataset_references
from app.services import dataset_source_capabilities as caps
from app.services import directory_previews
from app.services import filesystem_storage as fs
from app.services import storage_location as locations
from tests.multimodal_intake_fixtures import _make_pcd_bytes, _setup_fs_location


def _sample_pcd_bytes() -> bytes:
    return (
        b"# .PCD v0.7\n"
        b"VERSION 0.7\n"
        b"FIELDS x y z intensity\n"
        b"SIZE 4 4 4 4\n"
        b"TYPE F F F F\n"
        b"COUNT 1 1 1 1\n"
        b"WIDTH 2\n"
        b"HEIGHT 1\n"
        b"VIEWPOINT 0 0 0 1 0 0 0\n"
        b"POINTS 2\n"
        b"DATA ascii\n"
        b"0.0 0.0 0.0 1.0\n"
        b"1.0 2.0 3.0 0.5\n"
    )


def _sample_mp4_bytes(tmp_path) -> bytes:
    out = tmp_path / "clip.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:s=64x64:d=0.4",
            "-r",
            "10",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            str(out),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return out.read_bytes()


def test_preview_eligibility_excludes_non_image_modalities():
    assert directory_previews.is_preview_eligible("preview", "image") is True
    assert directory_previews.is_preview_eligible("on_demand", "image") is True
    assert directory_previews.is_preview_eligible("none", "image") is False
    for non_image in ("video", "point_cloud", "calib", None):
        assert directory_previews.is_preview_eligible("preview", non_image) is False
        assert directory_previews.is_preview_eligible("on_demand", non_image) is False


def test_shared_registration_capability_gate_blocks_disabled_modalities(monkeypatch):
    class _Obj:
        def __init__(self, **kw):
            self.__dict__.update(kw)

    for dtype in ("image", "video", "point_cloud", "multimodal"):
        caps.require_registration_capability(
            _Obj(data_type=dtype, is_temporal=False),
            _Obj(ownership_mode="reference"),
            has_scenes=False,
        )
    with pytest.raises(HTTPException) as exc:
        caps.require_registration_capability(
            _Obj(data_type="other", is_temporal=False),
            _Obj(ownership_mode="reference"),
            has_scenes=False,
        )
    assert exc.value.status_code == 409

    monkeypatch.setitem(
        caps.MODALITY_CAPABILITIES,
        "video",
        replace(
            caps.MODALITY_CAPABILITIES["video"],
            registrable_reference=False,
            registrable_managed_copy=False,
        ),
    )
    for mode in ("reference", "managed_copy"):
        with pytest.raises(HTTPException) as exc:
            caps.require_registration_capability(
                _Obj(data_type="video", is_temporal=False),
                _Obj(ownership_mode=mode),
                has_scenes=False,
            )
        assert exc.value.status_code == 409
        assert exc.value.detail == {"code": "modality_registration_not_enabled"}


@pytest.mark.asyncio
async def test_publish_directory_reference_multimodal_and_scan_cursor_projection(
    db_session, super_admin
):
    actor = super_admin[0]
    ds = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-{uuid.uuid4().hex[:6]}",
        name=f"pc-{uuid.uuid4().hex[:6]}",
        data_type="point_cloud",
        created_by=actor.id,
    )
    loc = StorageLocation(
        id=uuid.uuid4(),
        name=f"loc-{uuid.uuid4().hex[:6]}",
        kind="filesystem",
        config_revision=1,
        enabled=True,
        config={"root_handle": "local", "relative_path": "", "scope": "global"},
    )
    db_session.add_all([ds, loc])
    await db_session.flush()

    src = DatasetSource(
        id=uuid.uuid4(),
        dataset_id=ds.id,
        location_id=loc.id,
        name="pc-src",
        config_revision=1,
        enabled=True,
        ownership_mode="reference",
        cache_policy="preview",
        config={
            "relative_path": "",
            "node_id": "celery@scan-1",
            "recursive": True,
            "include_globs": ["*.[pP][cC][dD]"],
            "exclude_globs": [],
        },
    )
    db_session.add(src)
    await db_session.flush()

    pcd = _sample_pcd_bytes()
    sha = hashlib.sha256(pcd).hexdigest()
    digest = hashlib.sha256(b"lidar/0001.pcd").hexdigest()
    bad_digest = hashlib.sha256(b"frames/0001.png").hexdigest()
    bad_sha = hashlib.sha256(b"fake-png").hexdigest()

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
            "config": src.config,
            "anchor": {"kind": "filesystem", "root_handle": "local"},
        },
    )
    db_session.add(scan)
    await db_session.flush()

    pc_entry = DatasetScanEntry(
        run_id=scan.id,
        path_digest=digest,
        relative_path="lidar/0001.pcd",
        kind="file",
        state="observed",
        observed={"size": len(pcd), "mtime_ns": 1, "ctime_ns": 1},
        verified_content={
            "sha256": sha,
            "size_bytes": len(pcd),
            "file_type": "point_cloud",
            "media_type": "application/octet-stream",
            "point_cloud_format": "pcd",
            "point_count": 2,
            "point_fields": ["x", "y", "z", "intensity"],
            "verified_at": datetime.now(timezone.utc).isoformat(),
            "node_id": "celery@secret-internal-node",
            "observation": {"size": len(pcd)},
        },
    )
    mismatch_entry = DatasetScanEntry(
        run_id=scan.id,
        path_digest=bad_digest,
        relative_path="frames/0001.png",
        kind="file",
        state="observed",
        observed={"size": 8, "mtime_ns": 1, "ctime_ns": 1},
        verified_content={
            "sha256": bad_sha,
            "size_bytes": 8,
            "file_type": "image",
            "media_type": "image/png",
            "width": 1,
            "height": 1,
            "verified_at": datetime.now(timezone.utc).isoformat(),
            "observation": {"size": 8},
        },
    )
    db_session.add_all([pc_entry, mismatch_entry])
    await db_session.flush()

    bad_row = (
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
                "digest": bad_digest,
                "sha": bad_sha,
                "size": 8,
            },
        )
    ).one()
    assert bad_row.error_code == "dataset_modality_mismatch"
    assert bad_row.item_id is None

    ok_row = (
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
                "size": len(pcd),
            },
        )
    ).one()
    assert ok_row.error_code is None
    assert ok_row.created is True
    assert ok_row.item_id is not None

    replay_row = (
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
                "size": len(pcd),
            },
        )
    ).one()
    assert replay_row.error_code is None
    assert replay_row.created is False
    assert replay_row.item_id == ok_row.item_id

    item = await db_session.get(DatasetItem, ok_row.item_id)
    assert item is not None
    assert item.file_type == "point_cloud"
    assert item.file_path == f"__aap_reference__/{item.id}/{sha}"
    assert item.metadata_["storage_mode"] == "reference"
    assert item.metadata_["storage_relative_path"] == "lidar/0001.pcd"
    assert item.metadata_["media_type"] == "application/octet-stream"
    assert item.metadata_["point_cloud_format"] == "pcd"
    assert item.metadata_["point_count"] == 2

    asset = await db_session.scalar(
        select(DatasetAsset).where(DatasetAsset.dataset_item_id == item.id)
    )
    assert asset is not None
    assert asset.media_type == "point_cloud"
    assert asset.checksum_value == sha
    assert asset.verification_state == "verified"

    ref = await db_session.get(DatasetReference, item.id)
    assert ref is not None
    assert ref.source_id == src.id

    page = await db_session.scalar(
        text(
            "SELECT yoao_assets_v1.directory_scan_entry_page_cursor("
            "CAST(:actor AS uuid), CAST(:run AS uuid), 20, NULL, true)"
        ),
        {"actor": actor.id, "run": scan.id},
    )
    by_digest = {entry["path_digest"]: entry for entry in page["items"]}
    vc = by_digest[digest]["verified_content"]
    assert vc["file_type"] == "point_cloud"
    assert vc["media_type"] == "application/octet-stream"
    assert vc["point_cloud_format"] == "pcd"
    assert vc["point_count"] == 2
    assert vc["point_fields"] == ["x", "y", "z", "intensity"]
    assert "node_id" not in vc
    assert "observation" not in vc


@pytest.mark.asyncio
async def test_multimodal_managed_copy_preserves_distinct_sensor_paths_with_identical_bytes(
    db_session, super_admin, tmp_path, monkeypatch
):
    """Identical bytes under two different sensor paths must NOT deduplicate in multimodal datasets."""
    from PIL import Image
    import io
    from app.services import filesystem_storage as fs
    from app.services import storage_location as locations

    monkeypatch.setitem(
        caps.MODALITY_CAPABILITIES,
        "multimodal",
        replace(
            caps.MODALITY_CAPABILITIES["multimodal"],
            registrable_managed_copy=True,
        ),
    )

    root_dir = tmp_path / "mm-root"
    (root_dir / "camera" / "front").mkdir(parents=True)
    (root_dir / "camera" / "rear").mkdir(parents=True)
    buf = io.BytesIO()
    Image.new("RGB", (16, 16), (10, 20, 30)).save(buf, format="PNG")
    png_bytes = buf.getvalue()
    (root_dir / "camera" / "front" / "0001.png").write_bytes(png_bytes)
    (root_dir / "camera" / "rear" / "0001.png").write_bytes(png_bytes)

    monkeypatch.setattr(fs.settings, "storage_filesystem_roots", {"mm": str(root_dir)})

    actor = super_admin[0]
    ds = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-{uuid.uuid4().hex[:6]}",
        name=f"mm-{uuid.uuid4().hex[:6]}",
        data_type="multimodal",
        created_by=actor.id,
    )
    loc = StorageLocation(
        id=uuid.uuid4(),
        name=f"mm-loc-{uuid.uuid4().hex[:6]}",
        kind="filesystem",
        config_revision=1,
        enabled=True,
        config={"root_handle": "mm", "relative_path": "", "scope": "global"},
    )
    db_session.add_all([ds, loc])
    await db_session.flush()

    probe_result = fs.probe_directory(loc.config, sample_file="camera/front/0001.png")
    assert probe_result["ok"] is True
    await locations.store_probe(
        db_session,
        loc,
        locations.api_node_id(),
        probe_result,
        datetime.now(timezone.utc),
    )
    await locations.store_probe(
        db_session,
        loc,
        "worker:celery@scan-1",
        probe_result,
        datetime.now(timezone.utc),
    )

    src = DatasetSource(
        id=uuid.uuid4(),
        dataset_id=ds.id,
        location_id=loc.id,
        name="mm-src",
        config_revision=1,
        enabled=True,
        ownership_mode="managed_copy",
        cache_policy="none",
        config={
            "relative_path": "",
            "node_id": "celery@scan-1",
            "recursive": True,
            "include_globs": ["*.[pP][nN][gG]"],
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
            "anchor": probe_result["anchor"],
            "scan_host_id": fs.host_identity(),
        },
    )
    db_session.add(scan)
    await db_session.flush()

    entries = []
    for rel in ("camera/front/0001.png", "camera/rear/0001.png"):
        stat_info = (root_dir / rel).stat()
        d = hashlib.sha256(rel.encode()).hexdigest()
        entries.append(
            (
                rel,
                d,
                DatasetScanEntry(
                    run_id=scan.id,
                    path_digest=d,
                    relative_path=rel,
                    kind="file",
                    state="observed",
                    observed={
                        "size": stat_info.st_size,
                        "mtime_ns": stat_info.st_mtime_ns,
                        "ctime_ns": stat_info.st_ctime_ns,
                        "identity": [stat_info.st_dev, stat_info.st_ino],
                    },
                ),
            )
        )
    db_session.add_all([e for _, _, e in entries])
    await db_session.commit()

    res_front = await register_entry(
        db_session, scan.id, entries[0][1], actor, node_id="worker:celery@scan-1"
    )
    res_rear = await register_entry(
        db_session, scan.id, entries[1][1], actor, node_id="worker:celery@scan-1"
    )
    assert res_front["created"] is True
    assert res_rear["created"] is True
    assert res_front["item_id"] != res_rear["item_id"]

    front_item = await db_session.get(DatasetItem, res_front["item_id"])
    rear_item = await db_session.get(DatasetItem, res_rear["item_id"])
    assert front_item is not None and rear_item is not None
    assert front_item.metadata_["storage_relative_path"] == "camera/front/0001.png"
    assert rear_item.metadata_["storage_relative_path"] == "camera/rear/0001.png"
    assert front_item.metadata_["storage_source_id"] == str(src.id)
    assert rear_item.metadata_["storage_source_id"] == str(src.id)


@pytest.mark.asyncio
async def test_reference_snapshot_derives_modality_for_video_and_point_cloud(
    db_session, super_admin, tmp_path, monkeypatch
):
    """P1 #4: reference_snapshot() with default args (as called by reference_task_guard) succeeds on video & point_cloud."""
    actor = super_admin[0]
    loc, anchor = await _setup_fs_location(db_session, tmp_path, monkeypatch, actor.id)

    pcd_bytes = _make_pcd_bytes([(1.0, 2.0, 3.0), (4.0, 5.0, 6.0)])
    pcd_file = tmp_path / "frame0.pcd"
    pcd_file.write_bytes(pcd_bytes)
    st = pcd_file.stat()
    sha = hashlib.sha256(pcd_bytes).hexdigest()

    ds = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-{uuid.uuid4().hex[:6]}",
        name=f"pc-guard-{uuid.uuid4().hex[:6]}",
        data_type="point_cloud",
        created_by=actor.id,
    )
    src = DatasetSource(
        id=uuid.uuid4(),
        dataset_id=ds.id,
        location_id=loc.id,
        name="pc-src",
        ownership_mode="reference",
        cache_policy="none",
        config={
            "relative_path": "",
            "node_id": "celery@scan-1",
            "recursive": True,
            "include_globs": ["*.[pP][cC][dD]"],
            "exclude_globs": [],
        },
        config_revision=1,
        root_identity=[st.st_dev, st.st_ino],
    )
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
            "anchor": anchor,
            "scan_host_id": fs.host_identity(),
            "config": src.config,
        },
    )
    digest = hashlib.sha256(b"frame0.pcd").hexdigest()
    entry = DatasetScanEntry(
        run_id=scan.id,
        path_digest=digest,
        relative_path="frame0.pcd",
        kind="file",
        state="observed",
        observed={
            "size": st.st_size,
            "mtime_ns": st.st_mtime_ns,
            "ctime_ns": st.st_ctime_ns,
        },
        verified_content={
            "sha256": sha,
            "size_bytes": len(pcd_bytes),
            "media_type": "application/octet-stream",
            "file_type": "point_cloud",
            "point_cloud_format": "pcd",
            "point_count": 2,
            "point_fields": ["x", "y", "z"],
            "node_id": locations.api_node_id(),
            "observation": {
                "size": st.st_size,
                "mtime_ns": st.st_mtime_ns,
                "ctime_ns": st.st_ctime_ns,
                "identity": [st.st_dev, st.st_ino],
            },
        },
    )
    db_session.add(ds)
    await db_session.flush()
    db_session.add(src)
    await db_session.flush()
    db_session.add(scan)
    await db_session.flush()
    db_session.add(entry)
    await db_session.flush()

    res = await apply_reference(db_session, src, scan, entry, ds, actor)
    item_id = res["item_id"]

    snap = await dataset_references.reference_snapshot(
        db_session,
        item_id,
        actor,
        expected_sha256=sha,
        scope="tasks:write",
    )
    try:
        assert snap.sha256 == sha
        assert snap.file_type == "point_cloud"
        assert snap.point_cloud_format == "pcd"
        assert snap.point_count == 2
    finally:
        snap.close()


@pytest.mark.asyncio
async def test_bin_layout_and_source_create_idempotency(
    httpx_client, db_session, super_admin, tmp_path, monkeypatch
):
    """P1 #5b + P2 #3: POST /dataset-sources persists bin_layout and deduplicates retries via Idempotency-Key."""
    actor, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    loc, _ = await _setup_fs_location(db_session, tmp_path, monkeypatch, actor.id)
    ds = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-{uuid.uuid4().hex[:6]}",
        name=f"bin-ds-{uuid.uuid4().hex[:6]}",
        data_type="point_cloud",
        metadata_={"axis_convention": "iso_8855"},
        created_by=actor.id,
    )
    db_session.add(ds)
    await db_session.flush()

    idem_key = f"src-create-{uuid.uuid4()}"
    body = {
        "dataset_id": str(ds.id),
        "location_id": str(loc.id),
        "name": "bin-source",
        "relative_path": "",
        "node_id": "celery@scan-1",
        "recursive": True,
        "include_globs": ["*.[bB][iI][nN]"],
        "exclude_globs": [],
        "ownership_mode": "reference",
        "cache_policy": "none",
        "bin_layout": "xyzir_f32",
    }
    r1 = await httpx_client.post(
        "/api/v1/dataset-sources",
        json=body,
        headers={**headers, "Idempotency-Key": idem_key},
    )
    assert r1.status_code == 201, r1.text
    d1 = r1.json()
    assert d1["bin_layout"] == "xyzir_f32"

    r2 = await httpx_client.post(
        "/api/v1/dataset-sources",
        json=body,
        headers={**headers, "Idempotency-Key": idem_key},
    )
    assert r2.status_code == 201, r2.text
    assert r2.json()["id"] == d1["id"]

    r3 = await httpx_client.post(
        "/api/v1/dataset-sources",
        json={**body, "name": "different-name"},
        headers={**headers, "Idempotency-Key": idem_key},
    )
    assert r3.status_code == 409
    assert r3.json()["detail"]["code"] == "dataset_source_idempotency_conflict"
