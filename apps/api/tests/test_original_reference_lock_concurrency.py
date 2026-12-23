"""Concurrent reference task-lock guard and original-binary playback lock-wait regressions."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
from pathlib import Path
import tempfile
import uuid

import pytest
from sqlalchemy import text

from app.db.models.dataset import Dataset, DatasetItem
from app.db.models.dataset_source import (
    DatasetScanEntry,
    DatasetScanRun,
    DatasetSource,
)
from app.db.models.project import Project
from app.db.models.task import Task
from app.services import filesystem_storage as fs
from app.services import storage_location as locations


from tests.multimodal_intake_fixtures import _make_mp4_bytes, _setup_fs_location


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
async def test_reference_task_guard_rejects_binding_change_during_lock_free_io(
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
