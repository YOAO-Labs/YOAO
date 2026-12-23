"""Directory video delivery outbox, schema-2 reference receipts, and playback concurrency leases."""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import subprocess
import uuid
from types import SimpleNamespace

import pytest
from sqlalchemy import select, text

from app.db.models.dataset import Dataset
from app.db.models.dataset_asset import DatasetAsset, StorageLocation
from app.db.models.dataset_source import (
    DatasetScanEntry,
    DatasetScanRun,
    DatasetSource,
    DatasetSourceRevision,
)
from app.db.models.project import Project
from app.db.models.task import Task
from app.services import filesystem_storage as fs
from app.services import storage_location as locations
from app.services import video_derivative_originals as v_orig
from app.services import video_derivatives as v_deriv


from contextlib import contextmanager
import tempfile


from app.application.dataset_task_creation import DatasetTaskCreationWorkflow
from app.workers.dataset_import_delivery import (
    _claim_directory_media_delivery,
    _deliver_directory_media_one,
)
from app.workers.media_dispatch import CeleryMediaJobDispatcher


from tests.multimodal_intake_fixtures import _make_mp4_bytes, _setup_fs_location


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
async def test_video_outbox_consumer_and_schema2_media_producer_e2e(
    db_session, super_admin, tmp_path, monkeypatch
):
    """P1 #1 + #2: Real _deliver_directory_media_one runs end-to-end against schema 2 reference video."""
    actor = super_admin[0]
    loc, anchor = await _setup_fs_location(db_session, tmp_path, monkeypatch, actor.id)

    mp4_bytes = _make_mp4_bytes("libx265")
    mp4_file = tmp_path / "clip.mp4"
    mp4_file.write_bytes(mp4_bytes)
    st = mp4_file.stat()
    directory = tmp_path.stat()
    sha = hashlib.sha256(mp4_bytes).hexdigest()

    ds = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-{uuid.uuid4().hex[:6]}",
        name=f"vid-delivery-{uuid.uuid4().hex[:6]}",
        data_type="video",
        created_by=actor.id,
    )
    src = DatasetSource(
        id=uuid.uuid4(),
        dataset_id=ds.id,
        location_id=loc.id,
        name="vid-src",
        ownership_mode="reference",
        cache_policy="preview",
        config={
            "relative_path": "",
            "node_id": "celery@scan-1",
            "recursive": True,
            "include_globs": ["*.[mM][pP]4"],
            "exclude_globs": [],
        },
        config_revision=1,
        root_identity=[directory.st_dev, directory.st_ino],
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
    digest = hashlib.sha256(b"clip.mp4").hexdigest()
    entry = DatasetScanEntry(
        run_id=scan.id,
        path_digest=digest,
        relative_path="clip.mp4",
        kind="file",
        state="observed",
        observed={
            "size": st.st_size,
            "mtime_ns": st.st_mtime_ns,
            "ctime_ns": st.st_ctime_ns,
        },
        verified_content={
            "sha256": sha,
            "size_bytes": len(mp4_bytes),
            "media_type": "video/mp4",
            "file_type": "video",
            "width": 64,
            "height": 64,
            "duration_seconds": 0.4,
            "fps": 10.0,
            "codec": "hevc",
            "container": "mp4",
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
    assert asset is not None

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

    delivery_id = await db_session.scalar(
        text(
            "SELECT yoao_assets_v1.queue_dataset_source_media_delivery("
            "CAST(:src AS uuid), CAST(:rev AS uuid), CAST(:item AS uuid), "
            "CAST(:asset AS uuid), 'video_metadata')"
        ),
        {"src": src.id, "rev": rev.id, "item": item_id, "asset": asset.id},
    )
    assert delivery_id is not None

    pinned = await v_orig.pin(db_session, "dataset_item", item_id)
    rec = v_orig.receipt(pinned)
    assert rec["schema"] == 2 and rec["ownership_mode"] == "reference"

    @contextmanager
    def _noop():
        yield

    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def _same_session(_db):
        yield db_session

    monkeypatch.setattr(v_orig, "_session", _same_session)
    sys_auth = await v_orig.delegated(
        db_session, v_orig.system_authorization("dataset_item", item_id, pinned)
    )
    from celery._state import pop_current_task, push_current_task
    from app.services.content_errors import ContentError
    from app.workers.media import generate_video_derivatives

    task = generate_video_derivatives._get_current_object()
    with monkeypatch.context() as worker:
        worker.setattr(locations, "api_node_id", lambda: "api:unprobed")
        push_current_task(task)
        task.push_request(hostname="celery@scan-1")
        try:
            async with v_orig.media(db_session, sys_auth, pinned) as stage:
                assert stage.sha256 == sha
                assert stage.size == len(mp4_bytes)
            task.request.hostname = "celery@unprobed"
            with pytest.raises(ContentError) as denied:
                async with v_orig.media(db_session, sys_auth, pinned):
                    pytest.fail("unprobed worker read a directory reference")
            assert denied.value.code == "worker_read_not_verified"
        finally:
            task.pop_request()
            pop_current_task()

    dispatched_output_ids: list[list[str]] = []
    from app.workers import media as media_worker

    monkeypatch.setattr(
        media_worker.generate_video_derivatives,
        "delay",
        lambda ids: (
            dispatched_output_ids.append(list(ids))
            or SimpleNamespace(id=f"celery-task-{len(dispatched_output_ids)}")
        ),
    )

    monkeypatch.setattr(db_session, "commit", db_session.flush)

    claimed = await _claim_directory_media_delivery(
        db_session, lease_token=uuid.uuid4(), lease_seconds=120
    )
    assert claimed is not None and claimed["delivery_id"] == str(delivery_id)

    outcome = await _deliver_directory_media_one(
        db_session, claimed, CeleryMediaJobDispatcher()
    )
    assert outcome == "delivered"
    assert len(dispatched_output_ids) == 1 and len(dispatched_output_ids[0]) == 1

    rows = (
        await db_session.execute(
            text(
                "SELECT kind, delivered_at IS NOT NULL AS done "
                "FROM public.dataset_source_media_deliveries "
                "WHERE dataset_item_id = CAST(:item AS uuid) ORDER BY kind"
            ),
            {"item": item_id},
        )
    ).all()
    assert [(r.kind, r.done) for r in rows] == [
        ("video_chunk_warmup", False),
        ("video_metadata", True),
    ]

    from app.services import original_binary, storage_access
    from app.services import video_derivative_objects as objects
    from app.services import video_derivative_storage as physical
    from app.services import video_derivatives as outputs
    from tests.factory import admitted_request
    from tests.test_video_derivative_api import _inventory

    project = Project(
        display_id="VP-" + uuid.uuid4().hex[:10],
        name="Reference playback",
        type_key="video-track",
        type_label="Video",
        data_type="video",
        owner_id=actor.id,
    )
    db_session.add(project)
    await db_session.flush()
    await DatasetTaskCreationWorkflow(db_session).link_project(
        ds.id, project.id, actor_id=actor.id
    )
    task_id = await db_session.scalar(
        select(Task.id).where(Task.project_id == project.id)
    )
    output = await objects.read_attempt(
        db_session, item_id, "metadata", uuid.UUID(dispatched_output_ids[0][0])
    )
    token = await objects.claim(db_session, output)
    result = {
        "schema": 1,
        "kind": "metadata",
        "video": {
            "width": 64,
            "height": 64,
            "fps": 10,
            "duration_ms": 400,
            "frame_count": 4,
            "codec": "hevc",
            "playback_codec": "h264",
            "playback_path": physical.resolve(output).key("playback.mp4"),
        },
        "frames": [],
    }
    playback_file = tmp_path / "playback.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-loglevel",
            "error",
            "-i",
            str(mp4_file),
            "-c:v",
            "libx264",
            str(playback_file),
        ],
        check=True,
    )
    playback_bytes = playback_file.read_bytes()
    inventory = _inventory(output, result, {"playback.mp4": playback_bytes})
    revision = await storage_access.check(db_session, loc.id)
    await outputs.publish(
        db_session, output, sys_auth, token, result, inventory, revision
    )
    original = await original_binary.authorize_original(
        db_session,
        original_binary.Resource("task", task_id=task_id),
        actor,
        request=admitted_request(actor, token=super_admin[1]),
    )
    item = await outputs.item_row(db_session, item_id)
    ready = await outputs.metadata(db_session, item, original.source)
    assert outputs.playback_identity(ready)["generation_id"] == output.id
    assert (
        outputs.playback_identity(ready)["sha256"]
        == hashlib.sha256(playback_bytes).hexdigest()
    )


def test_live_e2e_video_snapshot_release_slot_allows_concurrent_playback_leases():
    """Live E2E regression: releasing the video I/O concurrency slot after staging into a playback lease prevents 429 snapshot_capacity_exceeded while preserving disk quota accounting."""
    from app.services import content_snapshot as cs

    video_slot = cs._MODALITY_SLOTS["video"]
    assert video_slot.acquire(blocking=False) is True
    used_before = cs._stage_quota.used_bytes
    cs._stage_quota.reserve(2048)
    snap = cs.Snapshot(
        file=tempfile.TemporaryFile(mode="w+b"),
        sha256="0" * 64,
        size=2048,
        observation={"size": 2048},
        media_type="video/mp4",
        width=640,
        height=360,
        file_type="video",
        _slot=video_slot,
        _reserved_bytes=2048,
    )
    try:
        assert video_slot.acquire(blocking=False) is False
        snap.release_slot()
        snap.release_slot()
        assert cs._stage_quota.used_bytes == used_before + 2048
        assert video_slot.acquire(blocking=False) is True
        video_slot.release()
    finally:
        snap.close()
    assert cs._stage_quota.used_bytes == used_before
    assert video_slot.acquire(blocking=False) is True
    assert video_slot.acquire(blocking=False) is False
    video_slot.release()
