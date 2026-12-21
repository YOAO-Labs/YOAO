"""Slice 2A acceptance tests: modality formats, byte-level inspectors, stage quotas,
agent capability negotiation, gateway budgets, and fenced lease renewal."""

from __future__ import annotations

import asyncio
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import hashlib
import io
import shutil
import struct
import subprocess
import tempfile
import uuid

import pytest
from yoao_site_agent_contract import (
    CAPABILITY_EXTENDED_READS,
    EXTENDED_MAX_CONTENT_BYTES,
    MAX_CONTENT_BYTES,
    ProtocolError,
    validate_command,
)
from yoao_storage_gateway.reference_protocol import ReferenceError
from yoao_storage_gateway_runtime import saved_io_reference

from app.db.models.async_job import AsyncJob
from app.db.models.dataset import Dataset
from app.db.models.dataset_asset import StorageLocation
from app.db.models.dataset_source import (
    DatasetRegistrationRun,
    DatasetScanRun,
    DatasetSource,
)
from app.db.models.site_agent import AgentCredential, AgentRegistration, Site
from app.services import agent_transport, content_snapshot as snapshots
from app.services import dataset_registration as reg_svc
from app.services import dataset_registration_data as reg_data
from app.services.dataset_source_capabilities import (
    READ_BUDGETS,
    ReadBudget,
    classify_extension,
    is_file_kind_allowed_for_dataset,
)
from app.services.storage_registry_data import get_location
from app.workers.dataset_registration import _run_with_lease_renewal


def _headers(user_fixture) -> dict[str, str]:
    return {"Authorization": f"Bearer {user_fixture[1]}"}


def _memory_factory(payload: bytes):
    @contextmanager
    def _open():
        yield io.BytesIO(payload), {"size": len(payload)}

    return _open


def _make_binary_pcd(point_count: int = 3) -> bytes:
    header = (
        "# .PCD v0.7 - Point Cloud Data file format\n"
        "VERSION 0.7\n"
        "FIELDS x y z intensity\n"
        "SIZE 4 4 4 4\n"
        "TYPE F F F F\n"
        "COUNT 1 1 1 1\n"
        f"WIDTH {point_count}\n"
        "HEIGHT 1\n"
        f"POINTS {point_count}\n"
        "DATA binary\n"
    ).encode("ascii")
    body = b"".join(
        struct.pack("<ffff", float(i), 0.0, 1.0, 0.5) for i in range(point_count)
    )
    return header + body


def _make_binary_ply(vertex_count: int = 2) -> bytes:
    header = (
        "ply\n"
        "format binary_little_endian 1.0\n"
        f"element vertex {vertex_count}\n"
        "property float x\n"
        "property float y\n"
        "property float z\n"
        "end_header\n"
    ).encode("ascii")
    body = b"".join(
        struct.pack("<fff", float(i), 1.0, 2.0) for i in range(vertex_count)
    )
    return header + body


def _make_las(point_count: int = 4, *, compressed: bool = False) -> bytes:
    header = bytearray(227)
    header[0:4] = b"LASF"
    header[24] = 1
    header[25] = 2
    struct.pack_into("<H", header, 94, 227)
    struct.pack_into("<I", header, 96, 227)
    header[104] = (0 | 0x80) if compressed else 0
    struct.pack_into("<H", header, 105, 20)
    struct.pack_into("<I", header, 107, point_count)
    body = b"\x00" * (point_count * 20)
    return bytes(header) + body


@pytest.mark.asyncio
async def test_capabilities_endpoint_exposes_authoritative_matrix(
    httpx_client, super_admin
):
    resp = await httpx_client.get(
        "/api/v1/dataset-sources/capabilities", headers=_headers(super_admin)
    )
    assert resp.status_code == 200
    body = resp.json()
    by_type = {m["data_type"]: m for m in body["modalities"]}

    img = by_type["image"]
    assert img["max_bytes"] == 64 * 1024 * 1024
    img_exts = {ext for fmt in img["formats"] for ext in fmt["extensions"]}
    assert img_exts == {".jpg", ".jpeg", ".png", ".webp"}
    assert img["registrable"] == {"reference": True, "managed_copy": True}

    vid = by_type["video"]
    assert vid["max_bytes"] == 5 * 1024 * 1024 * 1024
    assert {ext for fmt in vid["formats"] for ext in fmt["extensions"]} == {
        ".mp4",
        ".mov",
        ".mkv",
        ".avi",
        ".webm",
    }
    assert vid["registrable"] == {"reference": True, "managed_copy": True}

    pc = by_type["point_cloud"]
    assert pc["max_bytes"] == 512 * 1024 * 1024
    bin_fmt = next(f for f in pc["formats"] if f["id"] == "bin")
    assert bin_fmt["requires_explicit_layout"] is True

    assert by_type["other"]["mount_supported"] is False
    assert by_type["other"]["formats"] == []

    assert classify_extension("lidar/0001.PCD") == "point_cloud"
    assert classify_extension("clips/a.MP4") == "video"
    assert classify_extension("calib/cam0.yaml") == "calib"
    assert not is_file_kind_allowed_for_dataset("image", "video")
    assert is_file_kind_allowed_for_dataset("point_cloud", "calib")
    assert not is_file_kind_allowed_for_dataset("other", "image")


@pytest.mark.asyncio
async def test_point_cloud_and_calib_byte_level_inspectors():
    pc_budget = READ_BUDGETS["point_cloud"]

    pcd = _make_binary_pcd(5)
    snap = await snapshots.capture(
        _memory_factory(pcd),
        budget=pc_budget,
        modality="point_cloud",
        filename="lidar/0001.pcd",
    )
    try:
        pub = snap.public()
        assert pub["file_type"] == "point_cloud"
        assert pub["point_cloud_format"] == "pcd"
        assert pub["point_count"] == 5
        assert pub["point_fields"] == ["x", "y", "z", "intensity"]
        assert pub["width"] is None and pub["height"] is None
    finally:
        snap.close()

    with pytest.raises(snapshots.ContentError) as exc:
        await snapshots.capture(
            _memory_factory(pcd[:-4]),
            budget=pc_budget,
            modality="point_cloud",
            filename="lidar/bad.pcd",
        )
    assert exc.value.code == "invalid_point_cloud"

    ply = _make_binary_ply(4)
    snap = await snapshots.capture(
        _memory_factory(ply),
        budget=pc_budget,
        modality="point_cloud",
        filename="scan.ply",
    )
    try:
        assert snap.public()["point_cloud_format"] == "ply"
        assert snap.public()["point_count"] == 4
    finally:
        snap.close()

    for ext, compressed in ((".las", False), (".laz", True)):
        las = _make_las(6, compressed=compressed)
        snap = await snapshots.capture(
            _memory_factory(las),
            budget=pc_budget,
            modality="point_cloud",
            filename=f"tile{ext}",
        )
        try:
            assert snap.public()["point_cloud_format"] == (
                "laz" if compressed else "las"
            )
            assert snap.public()["point_count"] == 6
        finally:
            snap.close()

    bin_bytes = b"\x00" * (16 * 10)
    with pytest.raises(snapshots.ContentError) as exc:
        await snapshots.capture(
            _memory_factory(bin_bytes),
            budget=pc_budget,
            modality="point_cloud",
            filename="0001.bin",
        )
    assert exc.value.code == "point_cloud_layout_required"

    snap = await snapshots.capture(
        _memory_factory(bin_bytes),
        budget=pc_budget,
        modality="point_cloud",
        filename="0001.bin",
        bin_layout="xyzi_f32",
        axis_convention="iso_8855",
    )
    try:
        assert snap.public()["point_cloud_format"] == "bin"
        assert snap.public()["point_count"] == 10
    finally:
        snap.close()

    with pytest.raises(snapshots.ContentError) as exc:
        await snapshots.capture(
            _memory_factory(bin_bytes + b"\x00"),
            budget=pc_budget,
            modality="point_cloud",
            filename="0001.bin",
            bin_layout="xyzi_f32",
            axis_convention="iso_8855",
        )
    assert exc.value.code == "invalid_point_cloud"

    for fname, body, expected_fmt in (
        ("calib/c.json", b'{"fx": 1000.0, "fy": 1000.0}', "json"),
        ("calib/c.yaml", b"fx: 1000.0\nfy: 1000.0\n", "yaml"),
        ("calib/c.txt", b"P2: 721.5 0 609.5 44.8\nTr_velo_to_cam: 1 0 0 0\n", "txt"),
    ):
        snap = await snapshots.capture(
            _memory_factory(body),
            budget=READ_BUDGETS["calib"],
            modality="calib",
            filename=fname,
        )
        try:
            assert snap.public()["file_type"] == "calib"
            assert snap.public()["calib_format"] == expected_fmt
        finally:
            snap.close()

    with pytest.raises(snapshots.ContentError) as exc:
        await snapshots.capture(
            _memory_factory(b"just a random readme document"),
            budget=READ_BUDGETS["calib"],
            modality="calib",
            filename="calib/readme.txt",
        )
    assert exc.value.code == "invalid_calibration"


@pytest.mark.asyncio
async def test_video_inspector_and_stage_quota_enforcement():
    tiny_budget = ReadBudget(
        file_kind="point_cloud",
        max_bytes=1024,
        copy_seconds=5,
        wait_seconds=10,
        response_seconds=10,
        lease_seconds=60,
        lease_renew_interval_seconds=20,
        concurrency_slots=2,
        max_process_stage_bytes=2048,
    )
    before_used = snapshots._stage_quota.used_bytes
    with pytest.raises(snapshots.ContentError) as exc:
        await snapshots.capture(
            _memory_factory(b"x" * 1025),
            budget=tiny_budget,
            modality="point_cloud",
            filename="big.pcd",
        )
    assert exc.value.code == "content_too_large"
    assert snapshots._stage_quota.used_bytes == before_used

    if shutil.which("ffmpeg") and shutil.which("ffprobe"):
        with tempfile.NamedTemporaryFile(suffix=".mp4") as tmp:
            subprocess.run(
                [
                    "ffmpeg",
                    "-y",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=c=blue:s=64x48:d=0.4",
                    "-r",
                    "10",
                    "-c:v",
                    "libx264",
                    "-pix_fmt",
                    "yuv420p",
                    tmp.name,
                ],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            video_bytes = open(tmp.name, "rb").read()
        snap = await snapshots.capture(
            _memory_factory(video_bytes),
            budget=READ_BUDGETS["video"],
            modality="video",
            filename="clip.mp4",
        )
        try:
            pub = snap.public()
            assert pub["file_type"] == "video"
            assert pub["width"] == 64
            assert pub["height"] == 48
            assert pub["codec"] == "h264"
            assert pub["container"] == "mp4"
            assert pub["duration_seconds"] is not None and pub["duration_seconds"] > 0
            assert pub["fps"] is not None and pub["fps"] > 0
        finally:
            snap.close()
        assert snapshots._stage_quota.used_bytes == before_used

    with pytest.raises(snapshots.ContentError) as exc:
        await snapshots.capture(
            _memory_factory(b"not a real video file"),
            budget=READ_BUDGETS["video"],
            modality="video",
            filename="fake.mp4",
        )
    assert exc.value.code == "invalid_video"
    assert snapshots._stage_quota.used_bytes == before_used


def test_site_agent_contract_and_gateway_budget_defaults():
    base_cmd = {
        "protocol_version": 1,
        "command_id": str(uuid.uuid4()),
        "agent_id": str(uuid.uuid4()),
        "credential_revision": 1,
        "root_handle": "edge",
        "root_revision": 1,
        "operation": "read",
        "arguments": {"path": "clip.mp4", "expected_size": 100 * 1024 * 1024},
        "issued_at": 1_700_000_000,
        "expires_at": 1_700_000_300,
        "max_bytes": 128 * 1024 * 1024,
        "timeout_seconds": 120,
        "fence": {
            "location_id": str(uuid.uuid4()),
            "location_revision": 1,
            "maintenance_revision": 1,
            "purpose": "scan_content",
        },
    }
    with pytest.raises(ProtocolError):
        validate_command(base_cmd)
    validated = validate_command(base_cmd, allow_extended_limits=True)
    assert validated["max_bytes"] == 128 * 1024 * 1024
    assert validated["timeout_seconds"] == 120

    class _FakeReader:
        def __init__(self, payload: bytes):
            self._payload = payload

        @contextmanager
        def content_file(self, base, path, expected=None, timeout_seconds=10.0):
            yield io.BytesIO(self._payload), {"size": len(self._payload)}

    with tempfile.TemporaryFile(mode="w+b") as tf:
        with pytest.raises(ReferenceError) as exc:
            saved_io_reference._copy(
                _FakeReader(b"a" * 2048),
                {"base": "", "path": "a.bin", "max_bytes": 1024, "timeout_seconds": 5},
                tf,
            )
        assert exc.value.code == "content_too_large"
        res = saved_io_reference._copy(
            _FakeReader(b"a" * 2048),
            {"base": "", "path": "a.bin", "max_bytes": 2048, "timeout_seconds": 5},
            tf,
        )
        assert res["size"] == 2048
        assert res["sha256"] == hashlib.sha256(b"a" * 2048).hexdigest()


@pytest.mark.asyncio
async def test_agent_capability_negotiation_rejects_legacy_agent_before_enqueue(
    db_session, super_admin
):
    actor = super_admin[0]
    site = Site(
        id=uuid.uuid4(), name=f"site-{uuid.uuid4().hex[:6]}", created_by=actor.id
    )
    legacy_agent = AgentRegistration(
        id=uuid.uuid4(),
        site_id=site.id,
        name="legacy-v1",
        protocol_version=1,
        credential_revision=1,
        last_seen=datetime.now(timezone.utc),
        limits={
            "max_bytes": MAX_CONTENT_BYTES,
            "max_concurrency": 1,
            "bandwidth_bytes_per_second": 8 * 1024 * 1024,
        },
        reported_limits={
            "max_bytes": MAX_CONTENT_BYTES,
            "max_concurrency": 1,
            "bandwidth_bytes_per_second": 8 * 1024 * 1024,
        },
        roots=[{"root_handle": "edge", "root_revision": 1}],
        created_by=actor.id,
    )
    modern_agent = AgentRegistration(
        id=uuid.uuid4(),
        site_id=site.id,
        name="modern-ext",
        protocol_version=1,
        credential_revision=1,
        last_seen=datetime.now(timezone.utc),
        limits={
            "max_bytes": EXTENDED_MAX_CONTENT_BYTES,
            "max_concurrency": 1,
            "bandwidth_bytes_per_second": 32 * 1024 * 1024,
            "capabilities": [CAPABILITY_EXTENDED_READS],
        },
        reported_limits={
            "max_bytes": 512 * 1024 * 1024,
            "max_concurrency": 1,
            "bandwidth_bytes_per_second": 32 * 1024 * 1024,
            "capabilities": [CAPABILITY_EXTENDED_READS],
        },
        roots=[{"root_handle": "edge", "root_revision": 1}],
        created_by=actor.id,
    )
    db_session.add(site)
    await db_session.flush()
    db_session.add_all([legacy_agent, modern_agent])
    await db_session.flush()
    for ag in (legacy_agent, modern_agent):
        db_session.add(
            AgentCredential(
                agent_id=ag.id,
                revision=1,
                token_digest=uuid.uuid4().hex * 2,
                expires_at=datetime.now(timezone.utc) + timedelta(days=10),
            )
        )
    legacy_loc = StorageLocation(
        id=uuid.uuid4(),
        name="legacy-agent-loc",
        kind="agent",
        config_revision=1,
        enabled=True,
        config={
            "site_id": str(site.id),
            "agent_id": str(legacy_agent.id),
            "root_handle": "edge",
            "root_revision": 1,
            "relative_path": "",
            "scope": "global",
            "use_user_ids": [],
        },
    )
    modern_loc = StorageLocation(
        id=uuid.uuid4(),
        name="modern-agent-loc",
        kind="agent",
        config_revision=1,
        enabled=True,
        config={
            "site_id": str(site.id),
            "agent_id": str(modern_agent.id),
            "root_handle": "edge",
            "root_revision": 1,
            "relative_path": "",
            "scope": "global",
            "use_user_ids": [],
        },
    )
    db_session.add_all([legacy_loc, modern_loc])
    await db_session.flush()

    legacy_facts = await get_location(db_session, legacy_loc.id)
    with pytest.raises(snapshots.ContentError) as exc:
        await agent_transport.enqueue(
            db_session,
            legacy_facts,
            "read",
            {"path": "big.pcd", "expected_size": 100 * 1024 * 1024},
            fence={"purpose": "scan_content", "maintenance_revision": 1},
            operation_id=uuid.uuid4(),
            max_bytes=512 * 1024 * 1024,
            timeout_seconds=90,
            ttl_seconds=180,
        )
    assert exc.value.code == "agent_capability_unsupported"

    modern_facts = await get_location(db_session, modern_loc.id)
    with pytest.raises(snapshots.ContentError) as exc:
        await agent_transport.enqueue(
            db_session,
            modern_facts,
            "read",
            {"path": "huge.mp4", "expected_size": 600 * 1024 * 1024},
            fence={"purpose": "scan_content", "maintenance_revision": 1},
            operation_id=uuid.uuid4(),
            max_bytes=512 * 1024 * 1024,
            timeout_seconds=90,
            ttl_seconds=180,
        )
    assert exc.value.code == "content_too_large"


@pytest.mark.asyncio
async def test_fenced_registration_lease_renewal_and_cancel_on_lost_lease(
    db_session, super_admin, monkeypatch
):
    actor = super_admin[0]
    ds = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-{uuid.uuid4().hex[:6]}",
        name=f"ds-{uuid.uuid4().hex[:6]}",
        data_type="image",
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
        name="src",
        config_revision=1,
        enabled=True,
        ownership_mode="reference",
        cache_policy="preview",
        config={
            "relative_path": "",
            "node_id": "celery@scan-1",
            "recursive": True,
            "include_globs": ["*.png"],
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
        },
    )
    job = AsyncJob(
        id=uuid.uuid4(),
        kind="dataset_registration",
        status="running",
        user_id=actor.id,
        celery_task_id="task-fence-1",
        started_at=datetime.now(timezone.utc),
        payload={},
    )
    db_session.add_all([scan, job])
    await db_session.flush()
    lease_token = uuid.uuid4()
    run = DatasetRegistrationRun(
        id=uuid.uuid4(),
        scan_run_id=scan.id,
        source_id=src.id,
        async_job_id=job.id,
        status="running",
        phase="preflight",
        generation=1,
        lease_token=lease_token,
        lease_expires_at=datetime.now(timezone.utc) + timedelta(seconds=30),
        counts={},
        snapshot={
            "actor_id": str(actor.id),
            "node_id": "celery@scan-1",
            "source_revision": 1,
            "ownership_mode": "reference",
            "cache_policy": "preview",
        },
    )
    db_session.add(run)
    await db_session.flush()
    job.payload = {"registration_id": str(run.id)}
    await db_session.flush()

    before_exp = run.lease_expires_at
    ok = await reg_data.renew_lease(
        db_session, run.id, job.id, "task-fence-1", (1, lease_token), lease_seconds=120
    )
    assert ok is True
    await db_session.refresh(run)
    assert run.lease_expires_at > before_exp + timedelta(seconds=60)

    assert (
        await reg_data.renew_lease(
            db_session,
            run.id,
            job.id,
            "task-fence-1",
            (1, uuid.uuid4()),
            lease_seconds=120,
        )
        is False
    )
    assert (
        await reg_data.renew_lease(
            db_session,
            run.id,
            job.id,
            "task-fence-1",
            (2, lease_token),
            lease_seconds=120,
        )
        is False
    )

    cancelled_in_work = asyncio.Event()

    async def slow_read():
        try:
            await asyncio.sleep(5)
        except asyncio.CancelledError:
            cancelled_in_work.set()
            raise

    class _DummyCtx:
        async def __aenter__(self):
            return object()

        async def __aexit__(self, *args):
            return False

    monkeypatch.setattr(
        "app.workers.dataset_registration.async_sessionmaker",
        lambda engine, expire_on_commit=False: lambda: _DummyCtx(),
    )

    async def _fail_renew(*args, **kwargs):
        return False

    monkeypatch.setattr(reg_data, "renew_lease", _fail_renew)
    with pytest.raises(reg_svc.LostRegistrationLease):
        await _run_with_lease_renewal(
            object(),
            run.id,
            job.id,
            "task-fence-1",
            (1, lease_token),
            slow_read(),
            renew_interval_seconds=0.05,
        )
    assert cancelled_in_work.is_set()
