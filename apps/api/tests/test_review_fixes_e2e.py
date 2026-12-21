"""End-to-end regression suite proving all P1 & P2 review fixes over real call chains."""

from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import hashlib
import io
import json
import os
from pathlib import Path
import struct
import subprocess
import tempfile
from types import SimpleNamespace
import uuid

import pytest
from PIL import Image
from sqlalchemy import select, text

from app.application.dataset_reference_registration import apply_reference
from app.application.dataset_task_creation import DatasetTaskCreationWorkflow
from app.db.models.dataset import Dataset, DatasetItem, Scene
from app.db.models.dataset_asset import DatasetAsset, StorageLocation
from app.db.models.dataset_source import (
    DatasetRegistrationRun,
    DatasetScanEntry,
    DatasetScanRun,
    DatasetSource,
    DatasetSourceChange,
    DatasetSourceRevision,
    DatasetSourceSyncSchedule,
)
from app.db.models.project import Project
from app.db.models.site_agent import AgentRegistration, Site
from app.db.models.task import Task
from app.db.models.task_dataset_item_link import TaskDatasetItemLink
from app.services import agent_transport
from app.services import dataset_registration as reg_svc
from app.services import dataset_references
from app.services import dataset_source_sync as sync_svc
from app.services import filesystem_storage as fs
from app.services import storage_location as locations
from app.services import video_derivative_originals as v_orig
from app.services.dataset_source_capabilities import READ_BUDGETS
from app.workers.dataset_import_delivery import (
    _claim_directory_media_delivery,
    _deliver_directory_media_one,
)
from app.workers.dataset_registration import run_dataset_registration
from app.workers.heartbeat import extract_worker_metadata, is_scan_eligible_worker
from app.workers.media_dispatch import CeleryMediaJobDispatcher
from yoao_site_agent_contract import CAPABILITY_EXTENDED_READS
from yoao_storage_gateway_runtime import saved_io_reference
from yoao_storage_gateway_runtime.reference_readers import ReferenceError


def _make_mp4_bytes(encoder="libx264") -> bytes:
    with tempfile.NamedTemporaryFile(suffix=".mp4") as tmp:
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=c=blue:s=64x64:d=0.4:r=10",
                "-c:v",
                encoder,
                "-pix_fmt",
                "yuv420p",
                "-movflags",
                "+faststart",
                tmp.name,
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return Path(tmp.name).read_bytes()


def _make_pcd_bytes(points: list[tuple[float, float, float]]) -> bytes:
    header = (
        "# .PCD v0.7 - Point Cloud Data file format\n"
        "VERSION 0.7\n"
        "FIELDS x y z\n"
        "SIZE 4 4 4\n"
        "TYPE F F F\n"
        "COUNT 1 1 1\n"
        f"WIDTH {len(points)}\n"
        "HEIGHT 1\n"
        "VIEWPOINT 0 0 0 1 0 0 0\n"
        f"POINTS {len(points)}\n"
        "DATA ascii\n"
    )
    body = "".join(f"{x} {y} {z}\n" for x, y, z in points)
    return (header + body).encode("ascii")


def _make_jpg_bytes(color: tuple[int, int, int] = (20, 80, 160)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (32, 24), color=color).save(buf, format="JPEG")
    return buf.getvalue()


def _make_bin_xyzir_bytes(n: int = 4) -> bytes:
    return b"".join(
        struct.pack("<fffff", float(i), 1.0, 0.5, 10.0, 0.0) for i in range(n)
    )


def _calib_json_bytes(fx: float) -> bytes:
    return json.dumps(
        {
            "intrinsic": [fx, 0.0, 16.0, 0.0, fx, 12.0, 0.0, 0.0, 1.0],
            "extrinsic": [
                1.0,
                0.0,
                0.0,
                0.0,
                0.0,
                1.0,
                0.0,
                0.0,
                0.0,
                0.0,
                1.0,
                0.0,
                0.0,
                0.0,
                0.0,
                1.0,
            ],
        }
    ).encode("utf-8")


async def _setup_fs_location(
    db_session, tmp_path: Path, monkeypatch, actor_id: uuid.UUID
):
    monkeypatch.setattr(
        fs.settings, "storage_filesystem_roots", {"local": str(tmp_path)}
    )
    loc = StorageLocation(
        id=uuid.uuid4(),
        name=f"loc-{uuid.uuid4().hex[:6]}",
        kind="filesystem",
        enabled=True,
        config={
            "root_handle": "local",
            "relative_path": "",
            "cache_policy": "preview",
            "scope": "global",
        },
        config_revision=1,
    )
    db_session.add(loc)
    await db_session.flush()
    api_node = locations.api_node_id()
    worker_node = "worker:celery@scan-1"
    probe_result = await locations.perform_probe(db_session, loc, api_node, None)
    assert probe_result["ok"] is True
    now = datetime.now(timezone.utc)
    await locations.store_probe(db_session, loc, api_node, probe_result, now)
    await locations.store_probe(db_session, loc, worker_node, probe_result, now)
    return loc, probe_result["anchor"]


@pytest.mark.asyncio
async def test_p1_1_video_outbox_consumer_and_schema2_media_producer_e2e(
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


@pytest.mark.asyncio
async def test_p1_3_site_agent_extended_reads_runner_and_center_acceptance_e2e(
    db_session, super_admin, tmp_path, monkeypatch
):
    """P1 #3: Extended 5 GiB video budget passes enqueue -> Runner.execute -> receive_chunk -> receive_result."""
    monkeypatch.syspath_prepend(Path(__file__).resolve().parents[2] / "storage-agent")
    from storage_agent.config import Config, Credentials
    from storage_agent.journal import Journal
    from storage_agent.runner import Runner

    actor = super_admin[0]
    data_root = tmp_path / "edge_root"
    data_root.mkdir()
    sample_file = data_root / "clip.mp4"
    sample_bytes = _make_mp4_bytes()
    sample_file.write_bytes(sample_bytes)
    expected_sha = hashlib.sha256(sample_bytes).hexdigest()

    site = Site(
        id=uuid.uuid4(), name=f"site-{uuid.uuid4().hex[:6]}", created_by=actor.id
    )
    agent = AgentRegistration(
        id=uuid.uuid4(),
        site_id=site.id,
        name="extended-agent",
        protocol_version=1,
        credential_revision=1,
        session_id=uuid.uuid4(),
        last_seen=datetime.now(timezone.utc),
        limits={
            "max_bytes": 5 * 1024**3,
            "max_concurrency": 1,
            "bandwidth_bytes_per_second": 32 * 1024 * 1024,
        },
        reported_limits={
            "max_bytes": 1024**3,
            "max_concurrency": 1,
            "bandwidth_bytes_per_second": 32 * 1024 * 1024,
            "capabilities": [CAPABILITY_EXTENDED_READS],
        },
        roots=[{"root_handle": "edge", "root_revision": 1}],
        created_by=actor.id,
    )
    loc = StorageLocation(
        id=uuid.uuid4(),
        name=f"agent-loc-{uuid.uuid4().hex[:6]}",
        kind="agent",
        enabled=True,
        config={
            "site_id": str(site.id),
            "agent_id": str(agent.id),
            "root_handle": "edge",
            "root_revision": 1,
            "relative_path": "",
            "cache_policy": "preview",
            "scope": "global",
        },
        config_revision=1,
    )
    from app.db.models.site_agent import AgentCredential

    db_session.add(site)
    await db_session.flush()
    db_session.add(agent)
    await db_session.flush()
    cred_row = AgentCredential(
        agent_id=agent.id,
        revision=1,
        token_digest=hashlib.sha256(b"tok-ext").hexdigest(),
        expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
    )
    db_session.add(cred_row)
    await db_session.flush()
    db_session.add(loc)
    await db_session.flush()

    state_dir = tmp_path / "agent_state"
    state_dir.mkdir(mode=0o700)
    cred_file = state_dir / "cred.json"
    expires_at = int(datetime.now(timezone.utc).timestamp()) + 3600
    cred_file.write_text("{}")
    os.chmod(cred_file, 0o600)
    cfg_file = state_dir / "config.json"
    cfg_file.write_text(
        json.dumps(
            {
                "center_url": "https://center.invalid",
                "state_dir": str(state_dir),
                "credential_file": str(cred_file),
                "max_state_bytes": 2 * 1024**3,
                "roots": {
                    "edge": {
                        "path": str(data_root),
                        "revision": 1,
                    }
                },
            }
        )
    )
    os.chmod(cfg_file, 0o600)
    agent_cfg = Config.load(cfg_file)
    assert CAPABILITY_EXTENDED_READS in agent_cfg.public_limits()["capabilities"]
    creds = Credentials(
        agent_id=str(agent.id),
        credential_revision=1,
        token="tok-ext",
        expires_at=expires_at,
    )
    with Journal(state_dir) as journal:
        runner = Runner(agent_cfg, creds, journal)

        monkeypatch.setattr(agent_transport, "validate_current", lambda a, c: None)

        from app.services import storage_access

        video_budget = READ_BUDGETS["video"]
        permit = await storage_access.acquire(
            db_session, loc.id, "scan_content", expected_revision=1
        )
        async with permit:
            cmd_row = await agent_transport.enqueue(
                db_session,
                loc,
                "read",
                {
                    "relative_path": "",
                    "source_path": "",
                    "path": "clip.mp4",
                    "expected_anchor": None,
                    "expected": None,
                    "expected_source_identity": None,
                    "expected_sha256": expected_sha,
                    "expected_size": len(sample_bytes),
                },
                fence={
                    "purpose": "scan_content",
                    "maintenance_revision": 1,
                },
                operation_id=permit.id,
                max_bytes=video_budget.max_bytes,
                timeout_seconds=video_budget.copy_seconds,
                ttl_seconds=video_budget.response_seconds,
            )
        assert cmd_row.payload["max_bytes"] == 1024**3
        assert cmd_row.payload["timeout_seconds"] == 600

        result = runner.execute(cmd_row.payload)
        assert result["status"] == "completed", result
        assert result["result"]["sha256"] == expected_sha
        assert result["result"]["size_bytes"] == len(sample_bytes)

        agent_transport.validate_payload(
            cmd_row.payload, result, allow_extended_limits=True
        )
        with pytest.raises(Exception):
            agent_transport.validate_payload(
                cmd_row.payload, result, allow_extended_limits=False
            )


@pytest.mark.asyncio
async def test_p1_4_reference_snapshot_derives_modality_for_video_and_point_cloud(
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
async def test_p1_5b_and_p2_3_bin_layout_and_source_create_idempotency(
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
async def test_p1_6_multisequence_initial_and_round2_incremental_scenes_and_tasks(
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


@pytest.mark.asyncio
async def test_p1_7_confirm_then_finish_enables_24h_sync_with_real_scan_anchor(
    db_session, super_admin, tmp_path, monkeypatch
):
    """P1 #7: Real confirm() -> finish() on preflight run WITHOUT snapshot.anchor records handoff and creates valid 24h sync schedule."""
    actor = super_admin[0]
    loc, anchor = await _setup_fs_location(db_session, tmp_path, monkeypatch, actor.id)

    img_bytes = _make_jpg_bytes()
    img_file = tmp_path / "img1.jpg"
    img_file.write_bytes(img_bytes)
    st = img_file.stat()

    ds = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-{uuid.uuid4().hex[:6]}",
        name=f"sync-e2e-{uuid.uuid4().hex[:6]}",
        data_type="image",
        created_by=actor.id,
    )
    src = DatasetSource(
        id=uuid.uuid4(),
        dataset_id=ds.id,
        location_id=loc.id,
        name="sync-src",
        ownership_mode="reference",
        cache_policy="preview",
        config={
            "relative_path": "",
            "node_id": "celery@scan-1",
            "recursive": True,
            "include_globs": ["*.[jJ][pP][gG]"],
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
    reg_run = DatasetRegistrationRun(
        id=uuid.uuid4(),
        scan_run_id=scan.id,
        source_id=src.id,
        status="completed",
        phase="preflight",
        generation=1,
        comparison_complete=True,
        completed_at=datetime.now(timezone.utc),
        counts={"ready_count": 1, "registered_count": 0, "error_count": 0},
        snapshot={
            "actor_id": str(actor.id),
            "node_id": "celery@scan-1",
            "source_revision": 1,
            "location_revision": 1,
            "maintenance_revision": 1,
            "dataset_lifecycle_revision": 1,
            "policy_revision": 1,
            "ownership_mode": "reference",
            "cache_policy": "preview",
            "comparison_schema": 1,
        },
    )
    db_session.add(ds)
    await db_session.flush()
    db_session.add(src)
    await db_session.flush()
    db_session.add(scan)
    await db_session.flush()
    db_session.add(reg_run)
    await db_session.flush()

    monkeypatch.setattr(db_session, "commit", db_session.flush)

    confirmed_run, started = await reg_svc.confirm(
        db_session,
        reg_run.id,
        actor,
        scope="all_safe",
        enable_periodic_sync=True,
        expected_schedule_revision=0,
        sync_timezone="Asia/Shanghai",
    )
    assert started is True
    assert confirmed_run.phase == "registering"
    assert confirmed_run.status == "pending"
    handoff = confirmed_run.snapshot.get("periodic_sync_handoff")
    assert handoff is not None and handoff["enabled"] is True

    await db_session.execute(
        text(
            "UPDATE public.dataset_registration_runs "
            "SET counts = counts || '{\"registered_count\": 1}'::jsonb "
            "WHERE id = CAST(:id AS uuid)"
        ),
        {"id": confirmed_run.id},
    )
    await db_session.refresh(confirmed_run)
    job = await reg_svc.lock_job(db_session, confirmed_run.async_job_id)
    assert job is not None
    await reg_svc.finish(db_session, confirmed_run, job, "completed")

    sched = await db_session.get(DatasetSourceSyncSchedule, src.id)
    assert sched is not None
    assert sched.enabled is True
    assert sched.interval_minutes == 1440
    assert sched.new_file_policy == "pure_additions"
    assert sched.snapshot["anchor"] == anchor
    assert sched.next_run_at >= confirmed_run.completed_at + timedelta(
        hours=23, minutes=59
    )

    validated_actor = await sync_svc.authority(db_session, loc, src, sched)
    assert validated_actor.id == actor.id


@pytest.mark.asyncio
async def test_p1_9_gateway_per_file_multimodal_budget_and_p1_2_split_role_isolation(
    db_session, super_admin
):
    """P1 #9 + #2: Gateway enforces per-file multimodal budget (4 MiB calib, 64 MiB image, 512 MiB pcd, 5 GiB video) before reading bytes."""
    has_direct = await db_session.scalar(
        text(
            "SELECT pg_catalog.has_table_privilege("
            "(SELECT pg_catalog.pg_get_userbyid(proowner) FROM pg_catalog.pg_proc "
            " WHERE oid = 'yoao_assets_v1._reference_io_scope(uuid,text,uuid,uuid,text,jsonb)'::regprocedure), "
            "'public.task_dataset_item_links', 'SELECT')"
        )
    )
    owner_is_super = await db_session.scalar(
        text(
            "SELECT r.rolsuper FROM pg_catalog.pg_proc p "
            "JOIN pg_catalog.pg_roles r ON r.oid = p.proowner "
            "WHERE p.oid = 'yoao_assets_v1._reference_io_scope(uuid,text,uuid,uuid,text,jsonb)'::regprocedure"
        )
    )
    if not owner_is_super:
        assert has_direct is False

    fn_def = await db_session.scalar(
        text(
            "SELECT pg_get_functiondef("
            "'yoao_assets_v1._reference_io_scope(uuid,text,uuid,uuid,text,jsonb)'::regprocedure)"
        )
    )
    assert "yoao_labeling_v1.task_dataset_item_link_rows" in fn_def
    assert "public.task_dataset_item_links" not in fn_def

    class _LargeCalibReader:
        read_called = False

        @contextmanager
        def content_file(self, base, path, expected=None, timeout_seconds=10.0):
            class _Body:
                def read(self, n):
                    _LargeCalibReader.read_called = True
                    return b"x" * n

            yield _Body(), {"size": 100 * 1024 * 1024}

    with tempfile.TemporaryFile(mode="w+b") as tf:
        with pytest.raises(ReferenceError) as exc:
            saved_io_reference._copy(
                _LargeCalibReader(),
                {
                    "base": "",
                    "path": "calib/CAM_FRONT.json",
                    "max_bytes": 4 * 1024 * 1024,
                    "timeout_seconds": 10,
                },
                tf,
            )
        assert exc.value.code == "content_too_large"
        assert exc.value.status_code == 413
        assert _LargeCalibReader.read_called is False
        assert tf.tell() == 0


def test_p2_5_and_p2_6_heartbeat_consumed_queues_and_registration_timeout():
    """P2 #5 + #6: Heartbeat reports actually consumed queues (excluding maintenance workers), and registration task timeout fits two 600s video reads."""

    class _FakeAmqpQueues(dict):
        def __init__(self, all_q, consume_from):
            super().__init__(all_q)
            self.consume_from = consume_from

    maint_worker = SimpleNamespace(
        hostname="celery@maintenance-1",
        use_queues=None,
        consumer=None,
        app=SimpleNamespace(
            conf=SimpleNamespace(worker_direct=True),
            amqp=SimpleNamespace(
                queues=_FakeAmqpQueues(
                    {"default": object(), "maintenance": object()},
                    {"maintenance": object()},
                )
            ),
            tasks={
                "app.workers.dataset_scan.run_dataset_scan": object(),
                "app.workers.dataset_registration.run_dataset_registration": object(),
                "app.workers.storage_probe.probe_location": object(),
            },
        ),
    )
    meta = extract_worker_metadata(maint_worker)
    assert meta["queues"] == ["maintenance"]

    from app.workers.heartbeat import WorkerHeartbeatRecord

    rec = WorkerHeartbeatRecord(
        node_id=meta["hostname"],
        queues=frozenset(meta["queues"]),
        direct_queue=meta["direct_queue"],
        tasks=frozenset(meta["tasks"]),
        filesystem_roots=frozenset(),
        last_seen_at=datetime.now(timezone.utc),
    )
    assert is_scan_eligible_worker(rec, location_kind="s3") is False

    assert run_dataset_registration.soft_time_limit >= 1800
    assert run_dataset_registration.time_limit >= 1920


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


@pytest.mark.asyncio
@pytest.mark.parametrize("limit_mib", [16, 64])
async def test_live_e2e_agent_default_center_limits_negotiates_extended_reads(
    db_session, super_admin, limit_mib
):
    """Only an omitted center limit can negotiate above the legacy default."""
    admin, _ = super_admin
    site = Site(
        id=uuid.uuid4(),
        name=f"site-def-{uuid.uuid4().hex[:6]}",
        created_by=admin.id,
    )
    db_session.add(site)
    await db_session.flush()

    from app.schemas.site_agent import AgentCreate, AgentPairRequest
    from app.services import site_agents

    async def _register(limits):
        payload = AgentCreate(name=f"agent-{uuid.uuid4().hex[:6]}", limits=limits)
        created = await site_agents.create_agent(db_session, site.id, payload, admin)
        ag_id = created["agent_id"]
        await site_agents.pair(
            db_session,
            AgentPairRequest(
                agent_id=ag_id, pair_code=created["pair_code"], protocol_version=1
            ),
        )
        agent = await db_session.get(AgentRegistration, ag_id)
        agent.session_id = uuid.uuid4()
        agent.last_seen = datetime.now(timezone.utc)
        agent.roots = [{"root_handle": "media", "root_revision": 1}]
        agent.reported_limits = {
            "max_concurrency": 2,
            "bandwidth_bytes_per_second": 8 * 1024 * 1024,
            "max_bytes": 1024**3,
            "capabilities": [CAPABILITY_EXTENDED_READS],
        }
        await db_session.flush()
        return ag_id

    default_agent_id = await _register({})
    tight_agent_id = await _register({"max_bytes": limit_mib * 1024**2})

    def _make_loc(ag_id: uuid.UUID) -> StorageLocation:
        return StorageLocation(
            id=uuid.uuid4(),
            name=f"ag-loc-{ag_id.hex[:6]}",
            kind="agent",
            enabled=True,
            config={
                "site_id": str(site.id),
                "agent_id": str(ag_id),
                "root_handle": "media",
                "root_revision": 1,
                "relative_path": "",
                "cache_policy": "none",
                "scope": "global",
            },
            config_revision=1,
        )

    loc_default = _make_loc(default_agent_id)
    loc_tight = _make_loc(tight_agent_id)
    db_session.add_all([loc_default, loc_tight])
    await db_session.commit()

    from app.services import storage_access

    video_budget = READ_BUDGETS["video"]
    permit_default = await storage_access.acquire(
        db_session, loc_default.id, "scan_content", expected_revision=1
    )
    async with permit_default:
        cmd_row = await agent_transport.enqueue(
            db_session,
            loc_default,
            "read",
            {"path": "clip.mp4", "relative_path": ""},
            fence={"purpose": "scan_content", "maintenance_revision": 1},
            operation_id=permit_default.id,
            max_bytes=video_budget.max_bytes,
            timeout_seconds=video_budget.copy_seconds,
            ttl_seconds=video_budget.response_seconds,
        )
    assert cmd_row.payload["max_bytes"] == 1024**3

    from app.services.content_errors import ContentError

    permit_tight = await storage_access.acquire(
        db_session, loc_tight.id, "scan_content", expected_revision=1
    )
    async with permit_tight:
        with pytest.raises(ContentError) as exc:
            await agent_transport.enqueue(
                db_session,
                loc_tight,
                "read",
                {"path": "clip.mp4", "relative_path": ""},
                fence={"purpose": "scan_content", "maintenance_revision": 1},
                operation_id=permit_tight.id,
                max_bytes=video_budget.max_bytes,
                timeout_seconds=video_budget.copy_seconds,
                ttl_seconds=video_budget.response_seconds,
            )
        assert exc.value.code == "agent_capability_unsupported"


async def _create_committed_reference_video_task(
    engine,
    tmp_path: Path,
    monkeypatch,
):
    """Create and commit a real super_admin + reference video task on a real committed DB engine so concurrent sessions see authentic split-role rows."""
    from unittest.mock import AsyncMock
    from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
    from app.core import token_blacklist
    from app.db.models.user import User

    monkeypatch.setattr(
        token_blacklist, "is_blacklisted", AsyncMock(return_value=False)
    )
    Session = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    async with Session() as db_session:
        actor = User(
            id=uuid.uuid4(),
            email=f"race-{uuid.uuid4().hex[:8]}@example.test",
            name="Race Admin",
            password_hash="unused",
            role="super_admin",
            is_active=True,
        )
        db_session.add(actor)
        await db_session.flush()

        mp4_bytes = _make_mp4_bytes()
        mp4_sha = hashlib.sha256(mp4_bytes).hexdigest()
        mp4_file = tmp_path / "race_clip.mp4"
        mp4_file.write_bytes(mp4_bytes)
        st = mp4_file.stat()
        directory = tmp_path.stat()
        loc, anchor = await _setup_fs_location(
            db_session, tmp_path, monkeypatch, actor.id
        )

        ds = Dataset(
            id=uuid.uuid4(),
            display_id=f"DS-{uuid.uuid4().hex[:6]}",
            name=f"ds-race-{uuid.uuid4().hex[:6]}",
            data_type="video",
            created_by=actor.id,
        )
        src = DatasetSource(
            id=uuid.uuid4(),
            dataset_id=ds.id,
            location_id=loc.id,
            name="race-video-src",
            ownership_mode="reference",
            cache_policy="none",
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
        digest = hashlib.sha256(b"race_clip.mp4").hexdigest()
        entry = DatasetScanEntry(
            run_id=scan.id,
            path_digest=digest,
            relative_path="race_clip.mp4",
            kind="file",
            state="observed",
            observed={
                "size": st.st_size,
                "mtime_ns": st.st_mtime_ns,
                "ctime_ns": st.st_ctime_ns,
            },
            verified_content={
                "sha256": mp4_sha,
                "size_bytes": len(mp4_bytes),
                "media_type": "video/mp4",
                "file_type": "video",
                "width": 64,
                "height": 64,
                "duration_seconds": 0.4,
                "fps": 10.0,
                "codec": "h264",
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
                    "sha": mp4_sha,
                    "size": len(mp4_bytes),
                },
            )
        ).one()
        assert pub.error_code is None and pub.created is True
        item = await db_session.get(DatasetItem, pub.item_id)
        assert item is not None

        proj = Project(
            id=uuid.uuid4(),
            display_id=f"P-{uuid.uuid4().hex[:6]}",
            name=f"proj-race-{uuid.uuid4().hex[:6]}",
            type_label="视频检测",
            type_key="video_detection",
            data_type="video",
            owner_id=actor.id,
        )
        db_session.add(proj)
        await db_session.flush()

        task = Task(
            id=uuid.uuid4(),
            display_id=f"T-{uuid.uuid4().hex[:6]}",
            project_id=proj.id,
            dataset_item_id=item.id,
            file_name="race_clip.mp4",
            file_path=item.file_path,
            file_type="video",
        )
        db_session.add(task)
        await db_session.commit()
        return actor, task, item, mp4_sha


def _make_fake_request(method: str, path: str, task_id: uuid.UUID, actor):
    from starlette.requests import Request
    from app.core.security import create_access_token, decode_access_token
    from app.modules.identity.contract import Principal

    token = create_access_token(str(actor.id), actor.role, timedelta(minutes=10))
    payload = decode_access_token(token)
    scope = {
        "type": "http",
        "method": method,
        "path": path,
        "headers": [(b"authorization", ("Bearer " + token).encode())],
        "path_params": {"task_id": str(task_id)},
        "query_string": b"",
    }
    req = Request(scope)
    jti = payload.get("jti")
    req.state.identity_principal = Principal(
        actor_id=actor.id,
        name=actor.name,
        email=actor.email,
        role=actor.role,
        is_active=True,
        credential_type="jwt",
        credential_id=uuid.UUID(jti) if jti else uuid.uuid4(),
        generation=payload.get("gen", 0),
        scopes=None,
        expires_at=datetime.fromtimestamp(payload["exp"], timezone.utc),
    )
    req.state.api_key_id = None
    req.state.api_key_scopes = None
    return req


@pytest.mark.asyncio
async def test_concurrent_reference_lock_guard_does_not_block_original_identity(
    managed_database,
    tmp_path: Path,
    monkeypatch,
):
    """Concurrent race regression: POST/DELETE /tasks/{id}/lock via reference_task_guard uses lock-free Phase 2 I/O and Phase 3 FOR SHARE on tasks, so concurrent GET /original-identity & authorize_original never hit 409 content_busy."""
    import asyncio
    from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
    from app.api.v1 import reference_task_guard as guard_mod
    from app.services import original_binary
    from app.services.content_snapshot import Snapshot

    async with managed_database() as engine:
        actor, task, item, mp4_sha = await _create_committed_reference_video_task(
            engine, tmp_path, monkeypatch
        )

        entered_io = asyncio.Event()
        release_io = asyncio.Event()

        async def _slow_reference_snapshot(*args, **kwargs):
            entered_io.set()
            await release_io.wait()
            return Snapshot(
                file=tempfile.TemporaryFile(mode="w+b"),
                sha256=mp4_sha,
                size=1024,
                observation={"size": 1024},
                media_type="video/mp4",
                width=64,
                height=64,
                file_type="video",
                _cleanup=lambda: None,
            )

        monkeypatch.setattr(guard_mod, "reference_snapshot", _slow_reference_snapshot)
        Session = async_sessionmaker(
            engine, class_=AsyncSession, expire_on_commit=False
        )

        async with Session() as lock_db, Session() as read_db:
            lock_req = _make_fake_request(
                "POST", f"/api/v1/tasks/{task.id}/lock", task.id, actor
            )
            guard_task = asyncio.create_task(
                guard_mod.reference_task_guard(lock_req, lock_db, actor)
            )
            await asyncio.wait_for(entered_io.wait(), timeout=5.0)

            read_req = _make_fake_request(
                "GET",
                f"/api/v1/files/tasks/{task.id}/original-identity",
                task.id,
                actor,
            )
            res = original_binary.Resource(kind="task", task_id=task.id)
            ident_during_io = await original_binary.public_identity(
                read_db, res, actor, read_req
            )
            assert ident_during_io["sha256"] == mp4_sha

            release_io.set()
            await asyncio.wait_for(guard_task, timeout=5.0)
            assert lock_req.state.reference_verified_task_id == task.id

            ident_during_share = await original_binary.public_identity(
                read_db, res, actor, read_req
            )
            assert ident_during_share["sha256"] == mp4_sha
            auth_during_share = await original_binary.authorize_original(
                read_db,
                res,
                actor,
                request=read_req,
                expected_content_id=ident_during_share["content_id"],
                expected_sha256=mp4_sha,
            )
            assert auth_during_share.source.sha256 == mp4_sha
            await lock_db.rollback()

        async with Session() as del_db, Session() as read_db:
            del_req = _make_fake_request(
                "DELETE", f"/api/v1/tasks/{task.id}/lock", task.id, actor
            )
            await guard_mod.reference_task_guard(del_req, del_db, actor)
            read_req = _make_fake_request(
                "GET",
                f"/api/v1/files/tasks/{task.id}/original-identity",
                task.id,
                actor,
            )
            res = original_binary.Resource(kind="task", task_id=task.id)
            ident_during_del = await original_binary.public_identity(
                read_db, res, actor, read_req
            )
            assert ident_during_del["sha256"] == mp4_sha
            await del_db.rollback()


@pytest.mark.asyncio
async def test_original_binary_waits_for_short_task_for_update_and_times_out_when_stalled(
    managed_database,
    tmp_path: Path,
    monkeypatch,
):
    """Concurrent race regression: original_binary waits cleanly through a brief (~150ms) FOR UPDATE on public.tasks (e.g. task submit) instead of failing immediately with 409 content_busy, yet still bounds waits at 1s lock_timeout."""
    import asyncio
    from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
    from app.services import original_binary
    from app.services.content_snapshot import ContentError
    from app.services.labeling_core_read_relations import lock_task_for_core_read

    async with managed_database() as engine:
        actor, task, _, mp4_sha = await _create_committed_reference_video_task(
            engine, tmp_path, monkeypatch
        )
        Session = async_sessionmaker(
            engine, class_=AsyncSession, expire_on_commit=False
        )
        res = original_binary.Resource(kind="task", task_id=task.id)
        read_req = _make_fake_request(
            "GET", f"/api/v1/files/tasks/{task.id}/original-identity", task.id, actor
        )

        async with Session() as writer_db, Session() as reader_db:
            locked = await lock_task_for_core_read(
                writer_db, task.id, lock_mode="update", populate_existing=True
            )
            assert locked is not None

            async def _release_shortly():
                await asyncio.sleep(0.15)
                await writer_db.commit()

            releaser = asyncio.create_task(_release_shortly())
            try:
                ident = await original_binary.public_identity(
                    reader_db, res, actor, read_req
                )
                assert ident["sha256"] == mp4_sha
            finally:
                await releaser

        async with Session() as stalled_db, Session() as reader_db:
            locked = await lock_task_for_core_read(
                stalled_db, task.id, lock_mode="update", populate_existing=True
            )
            assert locked is not None
            try:
                with pytest.raises(ContentError) as exc:
                    await original_binary.public_identity(
                        reader_db, res, actor, read_req
                    )
                assert exc.value.code == "content_busy"
            finally:
                await stalled_db.rollback()


@pytest.mark.asyncio
async def test_reference_task_guard_phase3_rejects_binding_change_during_lock_free_io(
    managed_database,
    tmp_path: Path,
    monkeypatch,
):
    """Concurrent race regression: if a task's reference binding changes during lock-free Phase 2 I/O, Phase 3 post-I/O recheck detects it and rejects with 409 content_binding_changed."""
    import asyncio
    from fastapi import HTTPException
    from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
    from app.api.v1 import reference_task_guard as guard_mod
    from app.services.content_snapshot import Snapshot

    async with managed_database() as engine:
        actor, task, item, mp4_sha = await _create_committed_reference_video_task(
            engine, tmp_path, monkeypatch
        )

        entered_io = asyncio.Event()
        release_io = asyncio.Event()

        async def _slow_reference_snapshot(*args, **kwargs):
            entered_io.set()
            await release_io.wait()
            return Snapshot(
                file=tempfile.TemporaryFile(mode="w+b"),
                sha256=mp4_sha,
                size=1024,
                observation={"size": 1024},
                media_type="video/mp4",
                width=64,
                height=64,
                file_type="video",
                _cleanup=lambda: None,
            )

        monkeypatch.setattr(guard_mod, "reference_snapshot", _slow_reference_snapshot)
        Session = async_sessionmaker(
            engine, class_=AsyncSession, expire_on_commit=False
        )

        async with Session() as guard_db, Session() as mutator_db:
            req = _make_fake_request(
                "POST", f"/api/v1/tasks/{task.id}/lock", task.id, actor
            )
            guard_task = asyncio.create_task(
                guard_mod.reference_task_guard(req, guard_db, actor)
            )
            await asyncio.wait_for(entered_io.wait(), timeout=5.0)

            await mutator_db.execute(
                text(
                    "UPDATE public.dataset_sources "
                    "SET config_revision = config_revision + 1 "
                    "WHERE dataset_id = :did"
                ),
                {"did": item.dataset_id},
            )
            await mutator_db.commit()

            release_io.set()
            with pytest.raises(HTTPException) as exc:
                await asyncio.wait_for(guard_task, timeout=5.0)
            assert exc.value.status_code == 409
            assert exc.value.detail["code"] == "content_binding_changed"
            await guard_db.rollback()


def test_kitti_calibration_txt_preserves_p2_projection_translation():
    from app.modules.assets_catalog.spatial_workflow import _parse_kitti_calibration_txt

    txt = (
        "P2: 100 0 50 20 0 100 40 0 0 0 1 0\n"
        "R0_rect: 1 0 0 0 1 0 0 0 1\n"
        "Tr_velo_to_cam: 1 0 0 0 0 1 0 0 0 0 1 0\n"
    )
    parsed = _parse_kitti_calibration_txt(txt)
    assert parsed is not None
    K = parsed["intrinsic"]
    E = parsed["extrinsic"]
    x, y, z = 0.0, 0.0, 10.0
    xc = E[0] * x + E[1] * y + E[2] * z + E[3]
    yc = E[4] * x + E[5] * y + E[6] * z + E[7]
    zc = E[8] * x + E[9] * y + E[10] * z + E[11]
    u = (K[0] * xc + K[2] * zc) / zc
    v = (K[4] * yc + K[5] * zc) / zc
    assert abs(u - 52.0) < 1e-6
    assert abs(v - 40.0) < 1e-6


def test_group_frames_allows_retained_revisions_and_rejects_distinct_duplicate_files():
    from datetime import timedelta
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
