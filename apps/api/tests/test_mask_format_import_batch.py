"""Batch-level single-parse reuse, cancel/resume, and package-swap tests for stdio format import."""

from __future__ import annotations

import hashlib
import json
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.application import mask_format_import as import_app
from app.application.mask_format_import import run_mask_format_import
from app.db.models.annotation import Annotation
from app.db.models.async_job import AsyncJob
from app.db.models.mask_format_import import MaskFormatImport
from app.db.models.project import Project
from app.db.models.task import Task
from app.db.models.user import User
from app.modules.labeling.format_adapter_contract import (
    FORMAT_ADAPTER_PROTOCOL_STDIO_V1,
    FormatAdapterParsedItem,
)
from app.modules.labeling.format_adapter_store_postgres import (
    FormatAdapterStorePostgresData,
)
from app.schemas.mask_format import MaskFormatPlan, MaskFormatPlanItem
from app.services.format_adapter_artifacts import (
    commit_immutable_artifact,
    compute_directory_source_digest,
)
from app.services.mask_formats.contracts import (
    FormatProjectContext,
    ImportExecutionParseKey,
    PreparedImportExecution,
    StagedObject,
    canonical_digest,
)
from app.services.mask_formats.dynamic_registry import resolve_format_adapter
from app.services.mask_formats.runtime import format_host
from app.services.mask_formats import stdio_adapter as stdio_adapter_mod
from tests.factory import create_project

pytestmark = pytest.mark.usefixtures("official_stdio_test_sandbox")


_STDIO_TEST_ADAPTER = """\
import json, os, pathlib, sys

meta = json.loads(sys.stdin.readline())
for line in sys.stdin:
    if line.strip() and json.loads(line)["type"] == "end":
        break
input_path = pathlib.Path(os.environ["YOAO_FORMAT_INPUT_DIR"]) / meta["input_handle"]
payload = json.loads(input_path.read_text(encoding="utf-8"))
if payload.get("fail_parse"):
    sys.stdout.write(json.dumps({"type": "error", "code": "adapter_parse_exploded", "message": "adapter parse exploded"}) + "\\n")
    sys.exit(1)
items = payload["items"]
for item in items:
    sys.stdout.write(json.dumps({"type": "item", "item": item}) + "\\n")
sys.stdout.write(json.dumps({"type": "end", "summary": {"item_count": len(items)}}) + "\\n")
"""


def _make_items(
    tag: str,
    count: int,
    *,
    class_name: str = "car",
    empty_annotations: bool = False,
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for idx in range(count):
        rows.append(
            {
                "media_path": f"{tag}_{idx:04d}.jpg",
                "width": 640,
                "height": 480,
                "annotations": []
                if empty_annotations
                else [
                    {
                        "class_name": class_name,
                        "tool_unit_id": "bbox",
                        "geometry": {
                            "type": "bbox",
                            "x": 0.1 + (idx % 5) * 0.05,
                            "y": 0.15,
                            "w": 0.2,
                            "h": 0.2,
                        },
                        "attributes": {"idx": idx},
                        "source_id": f"{tag}-src-{idx}",
                    }
                ],
                "mask_objects": {},
                "losses": [],
                "warnings": [],
            }
        )
    return rows


async def _register_stdio_adapter(
    db: AsyncSession,
    *,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    format_id: str,
    media_types: list[str] | None = None,
    adapter_version: str = "1.0.0",
    manifest_version: str = "1",
    script_extra: str = "",
) -> tuple[str, str, str]:
    artifacts_dir = tmp_path / "artifacts"
    artifacts_dir.mkdir(exist_ok=True)
    monkeypatch.setenv("FORMAT_ADAPTER_ARTIFACTS_DIR", str(artifacts_dir))
    src = tmp_path / f"pkg-{uuid.uuid4().hex[:8]}"
    src.mkdir()
    manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "format_adapter",
        "plugin_id": f"test.format.{format_id}",
        "version": adapter_version,
        "display_name": f"Test {format_id}",
        "publisher": "Test",
        "license": "MIT",
        "protocol_version": FORMAT_ADAPTER_PROTOCOL_STDIO_V1,
        "entrypoint": ["python3", "adapter.py"],
        "capabilities": ["import"],
        "extension": {
            "format_id": format_id,
            "adapter_version": adapter_version,
            "manifest_version": manifest_version,
            "media_types": media_types or ["image"],
            "import": {"accept": [".json"], "options": {}},
        },
    }
    (src / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    (src / "adapter.py").write_text(
        _STDIO_TEST_ADAPTER + script_extra, encoding="utf-8"
    )
    digest = compute_directory_source_digest(src)
    inst_id = uuid.uuid4()
    rel_path, _ = commit_immutable_artifact(
        src,
        installation_id=str(inst_id),
        expected_digest=digest,
        base_dir=artifacts_dir,
    )
    store = FormatAdapterStorePostgresData(db)
    rec = await store.register_plugin(
        {
            "installation_id": str(inst_id),
            "plugin_id": f"test.format.{format_id}",
            "format_id": format_id,
            "display_name": f"Test {format_id}",
            "description": "stdio batch test adapter",
            "homepage": None,
            "source_tier": "official",
            "status": "active",
            "protocol_version": FORMAT_ADAPTER_PROTOCOL_STDIO_V1,
            "adapter_version": adapter_version,
            "manifest_version": manifest_version,
            "media_types": media_types or ["image"],
            "capabilities": ["import"],
            "option_schema": {},
            "import_spec": {"accept": [".json"], "options": {}},
            "export_spec": None,
            "entrypoint": ["python3", "adapter.py"],
            "artifact_sha256": digest,
            "artifact_path": rel_path,
            "manifest": manifest,
        }
    )
    return str(rec.installation_id), digest, rel_path


class _ParseCounter:
    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.calls: list[dict[str, Any]] = []
        self.fail_next = False
        orig = stdio_adapter_mod.run_stdio_parse_import

        async def wrapped(**kwargs):
            self.calls.append(
                {
                    "format_id": kwargs["format_id"],
                    "media_type": kwargs["media_type"],
                    "mapping": dict(kwargs["mapping"]),
                    "options": dict(kwargs["options"]),
                }
            )
            if self.fail_next:
                raise RuntimeError("injected parse failure")
            return await orig(**kwargs)

        monkeypatch.setattr(stdio_adapter_mod, "run_stdio_parse_import", wrapped)

    def reset(self) -> None:
        self.calls.clear()


@pytest.fixture()
async def test_session_factory(test_engine):
    factory = async_sessionmaker(
        test_engine, class_=AsyncSession, expire_on_commit=False
    )
    try:
        yield factory
    finally:
        async with factory() as db:
            await db.execute(
                text(
                    "DELETE FROM public.mask_format_imports "
                    "WHERE format_id LIKE 'batch-fmt-%' OR format_id LIKE 'key-fmt-%'"
                )
            )
            await db.execute(
                text(
                    "DELETE FROM public.async_jobs "
                    "WHERE project_id IN ("
                    "  SELECT id FROM public.projects WHERE name LIKE 'StdioBatch %'"
                    ")"
                )
            )
            await db.execute(
                text(
                    "DELETE FROM public.annotations "
                    "WHERE task_id IN ("
                    "  SELECT t.id FROM public.tasks t "
                    "  JOIN public.projects p ON p.id = t.project_id "
                    "  WHERE p.name LIKE 'StdioBatch %'"
                    ")"
                )
            )
            await db.execute(
                text(
                    "DELETE FROM public.tasks "
                    "WHERE project_id IN ("
                    "  SELECT id FROM public.projects WHERE name LIKE 'StdioBatch %'"
                    ")"
                )
            )
            await db.execute(
                text("DELETE FROM public.projects WHERE name LIKE 'StdioBatch %'")
            )
            await db.execute(
                text(
                    "DELETE FROM public.users "
                    "WHERE email LIKE 'stdio-batch-%@example.com' "
                    "OR email LIKE 'key-%@example.com'"
                )
            )
            await db.execute(
                text(
                    "DELETE FROM yoao_labeling_v1.format_adapter_plugins "
                    "WHERE format_id LIKE 'batch-fmt-%' OR format_id LIKE 'key-fmt-%'"
                )
            )
            await db.commit()


async def _setup_batch(
    session_factory: async_sessionmaker[AsyncSession],
    *,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    item_count: int,
    mapping: dict[str, Any] | None = None,
    options: dict[str, Any] | None = None,
    empty_annotations: bool = False,
    pre_commit_count: int = 0,
    pre_cancel: bool = False,
) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, uuid.UUID, str, list[uuid.UUID]]:
    tag = uuid.uuid4().hex[:8]
    format_id = f"batch-fmt-{tag}"
    user_id = uuid.uuid4()
    mapping = dict(mapping or {})
    options = dict(options or {"overwrite": False})
    items = _make_items(tag, item_count, empty_annotations=empty_annotations)
    raw = json.dumps({"items": items}).encode("utf-8")
    staged_sha = hashlib.sha256(raw).hexdigest()
    staged_file = tmp_path / f"{tag}.json"
    staged_file.write_bytes(raw)

    @asynccontextmanager
    async def _fake_materialize(db, *, object_key, expected_sha256, staging_ref=None):
        del db, staging_ref
        assert expected_sha256 == staged_sha
        yield StagedObject(
            object_key=object_key,
            sha256=staged_sha,
            local_path=str(staged_file),
            size_bytes=len(raw),
        )

    monkeypatch.setattr(import_app, "materialize_staged_object", _fake_materialize)

    task_ids: list[uuid.UUID] = []
    async with session_factory() as db:
        db.add(
            User(
                id=user_id,
                email=f"stdio-batch-{tag}@example.com",
                name="StdioBatch",
                password_hash="!",
                role="super_admin",
                is_active=True,
            )
        )
        await db.flush()
        project = await create_project(
            db,
            owner_id=user_id,
            name=f"StdioBatch {tag}",
            classes=["car"],
        )
        project_id = project.id
        for idx in range(item_count):
            tid = uuid.uuid4()
            task_ids.append(tid)
            db.add(
                Task(
                    id=tid,
                    project_id=project_id,
                    display_id=f"T-{tag}-{idx:04d}",
                    file_name=f"{tag}_{idx:04d}.jpg",
                    file_path=f"datasets/{tag}/{tag}_{idx:04d}.jpg",
                    file_type="image",
                    status="pending",
                )
            )
        inst_id, artifact_sha, _ = await _register_stdio_adapter(
            db,
            tmp_path=tmp_path,
            monkeypatch=monkeypatch,
            format_id=format_id,
        )
        await db.commit()

    async with session_factory() as db:
        proj = await db.get(Project, project_id)
        assert proj is not None
        host, proj_ctx = format_host(db, proj)
        adapter = await resolve_format_adapter(db, format_id)
        staged = StagedObject(
            object_key=f"staged/{tag}.json",
            sha256=staged_sha,
            local_path=str(staged_file),
            size_bytes=len(raw),
        )
        plan = await adapter.preflight_import(
            host,
            project=proj_ctx,
            staged=staged,
            mapping=mapping,
            options=options,
        )

    batch_id = uuid.uuid4()
    job_id = uuid.uuid4()
    initial_items: dict[str, Any] = {}
    async with session_factory() as db:
        if pre_commit_count > 0:
            for idx in range(pre_commit_count):
                db.add(
                    Annotation(
                        id=uuid.uuid4(),
                        task_id=task_ids[idx],
                        class_name="car",
                        tool_unit_id="bbox",
                        geometry={
                            "type": "bbox",
                            "x": 0.1,
                            "y": 0.15,
                            "w": 0.2,
                            "h": 0.2,
                        },
                        source="manual",
                        attributes={
                            "_import_format": format_id,
                            "_import_source_id": f"{tag}-src-{idx}",
                        },
                        user_id=user_id,
                    )
                )
                initial_items[str(idx)] = {
                    "status": "committed",
                    "task_id": str(task_ids[idx]),
                    "annotations_created": 1,
                }
        db.add(
            AsyncJob(
                id=job_id,
                kind="mask_format_import",
                project_id=project_id,
                user_id=user_id,
                status="pending",
                progress_pct=0,
                payload={"batch_id": str(batch_id), "cancel_requested": pre_cancel},
            )
        )
        db.add(
            MaskFormatImport(
                id=batch_id,
                project_id=project_id,
                requested_by_id=user_id,
                async_job_id=job_id,
                format_id=format_id,
                status="pending",
                staged_object_key=f"staged/{tag}.json",
                staged_sha256=staged_sha,
                adapter_version="1.0.0",
                manifest_version="1",
                adapter_installation_id=uuid.UUID(inst_id),
                adapter_revision=1,
                adapter_artifact_sha256=artifact_sha,
                plan_digest=plan.plan_digest,
                mapping_digest=plan.mapping_digest,
                options_digest=plan.options_digest,
                plan_json=plan.model_dump(mode="json"),
                mapping_json=mapping,
                options_json=options,
                token_hash=hashlib.sha256(f"tok-{tag}".encode()).hexdigest(),
                receipt_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
                result_json={"items": initial_items},
            )
        )
        await db.commit()
    return batch_id, job_id, project_id, user_id, format_id, task_ids


@pytest.mark.asyncio
async def test_100_items_parses_once_in_worker_and_commits_all_annotations(
    test_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    counter = _ParseCounter(monkeypatch)
    batch_id, job_id, project_id, _user_id, _format_id, _task_ids = await _setup_batch(
        test_session_factory,
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        item_count=100,
        mapping={"vehicle": "car"},
    )
    assert len(counter.calls) == 1
    assert counter.calls[0]["mapping"] == {"vehicle": "car"}
    counter.reset()

    await run_mask_format_import(
        str(batch_id), "celery-100", session_factory=test_session_factory
    )
    assert len(counter.calls) == 1

    async with test_session_factory() as db:
        batch = await db.get(MaskFormatImport, batch_id)
        job = await db.get(AsyncJob, job_id)
        ann_count = (
            await db.execute(
                select(func.count(Annotation.id))
                .join(Task)
                .where(Task.project_id == project_id)
            )
        ).scalar_one()
    assert batch is not None and batch.status == "completed"
    assert job is not None and job.status == "completed"
    assert ann_count == 100


@pytest.mark.asyncio
async def test_parse_failure_aborts_batch_without_retrying_per_item(
    test_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    counter = _ParseCounter(monkeypatch)
    (
        batch_id,
        _job_id,
        _project_id,
        _user_id,
        _format_id,
        _task_ids,
    ) = await _setup_batch(
        test_session_factory,
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        item_count=10,
    )
    counter.reset()
    counter.fail_next = True

    with pytest.raises(RuntimeError, match="format_adapter_parse_failed"):
        await run_mask_format_import(
            str(batch_id), "celery-parse-fail", session_factory=test_session_factory
        )
    assert len(counter.calls) == 1


@pytest.mark.asyncio
async def test_pre_cancelled_batch_skips_parse_completely(
    test_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    counter = _ParseCounter(monkeypatch)
    (
        batch_id,
        _job_id,
        _project_id,
        _user_id,
        _format_id,
        _task_ids,
    ) = await _setup_batch(
        test_session_factory,
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        item_count=5,
        pre_cancel=True,
    )
    counter.reset()
    await run_mask_format_import(
        str(batch_id), "celery-pre-cancel", session_factory=test_session_factory
    )
    assert len(counter.calls) == 0


@pytest.mark.asyncio
async def test_same_version_package_swap_aborts_in_flight_batch(
    test_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    counter = _ParseCounter(monkeypatch)
    batch_id, _job_id, project_id, _user_id, format_id, _task_ids = await _setup_batch(
        test_session_factory,
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        item_count=8,
    )
    orig_progress = import_app.async_job_svc.update_progress
    swapped = False

    async def _swap_same_version_after_2(db, job_id_arg, pct):
        nonlocal swapped
        await orig_progress(db, job_id_arg, pct)
        if not swapped and pct >= 25:
            swapped = True
            async with test_session_factory() as admin_db:
                await admin_db.execute(
                    text(
                        "UPDATE yoao_labeling_v1.format_adapter_plugins "
                        "SET artifact_sha256 = :sha, revision = revision + 1 "
                        "WHERE format_id = :fid"
                    ),
                    {"sha": f"sha256:{'b' * 64}", "fid": format_id},
                )
                await admin_db.commit()

    monkeypatch.setattr(
        import_app.async_job_svc, "update_progress", _swap_same_version_after_2
    )
    counter.reset()
    with pytest.raises(RuntimeError, match="format_adapter_installation_changed"):
        await run_mask_format_import(
            str(batch_id), "celery-swap", session_factory=test_session_factory
        )
    assert swapped is True
    assert len(counter.calls) == 1
    async with test_session_factory() as db:
        batch = await db.get(MaskFormatImport, batch_id)
        ann_count = (
            await db.execute(
                select(func.count(Annotation.id))
                .join(Task)
                .where(Task.project_id == project_id)
            )
        ).scalar_one()
    assert batch is not None and batch.status == "failed"
    assert ann_count == 2


@pytest.mark.asyncio
async def test_resume_after_interruption_parses_once_and_does_not_duplicate_committed_items(
    test_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    counter = _ParseCounter(monkeypatch)
    batch_id, _job_id, project_id, _user_id, _format_id, _task_ids = await _setup_batch(
        test_session_factory,
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        item_count=20,
        pre_commit_count=10,
    )
    counter.reset()
    await run_mask_format_import(
        str(batch_id), "celery-resume", session_factory=test_session_factory
    )
    assert len(counter.calls) == 1

    async with test_session_factory() as db:
        batch = await db.get(MaskFormatImport, batch_id)
        ann_count = (
            await db.execute(
                select(func.count(Annotation.id))
                .join(Task)
                .where(Task.project_id == project_id)
            )
        ).scalar_one()
    assert batch is not None and batch.status == "completed"
    assert ann_count == 20


@pytest.mark.asyncio
async def test_prepared_execution_rejects_mismatched_context_key(
    test_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tag = uuid.uuid4().hex[:8]
    format_id = f"key-fmt-{tag}"
    user_id = uuid.uuid4()
    async with test_session_factory() as db:
        db.add(
            User(
                id=user_id,
                email=f"key-{tag}@example.com",
                name="KeyCheck",
                password_hash="!",
                role="super_admin",
                is_active=True,
            )
        )
        await db.flush()
        await _register_stdio_adapter(
            db,
            tmp_path=tmp_path,
            monkeypatch=monkeypatch,
            format_id=format_id,
            media_types=["image", "video"],
        )
        await db.commit()
        adapter = await resolve_format_adapter(db, format_id)

    batch_id = uuid.uuid4()
    staged_file = tmp_path / f"{tag}.json"
    staged_file.write_bytes(b"{}")
    staged = StagedObject(
        object_key=f"staged/{tag}.json",
        sha256="a" * 64,
        local_path=str(staged_file),
        size_bytes=2,
    )
    ident = adapter.execution_identity()
    wrong_key = ImportExecutionParseKey(
        batch_id=batch_id,
        staged_sha256="a" * 64,
        format_id=format_id,
        protocol_version=FORMAT_ADAPTER_PROTOCOL_STDIO_V1,
        adapter_version="1.0.0",
        manifest_version="1",
        media_type="video",
        mapping_digest=canonical_digest({"a": "b"}),
        options_digest=canonical_digest({}),
        installation_id=ident.installation_id,
        installation_revision=ident.installation_revision,
        artifact_sha256=ident.artifact_sha256,
    )
    prepared = PreparedImportExecution(
        key=wrong_key,
        items=(FormatAdapterParsedItem(media_path="frame.jpg", annotations=[]),),
    )
    plan = MaskFormatPlan(
        format_id=format_id,
        direction="import",
        adapter_version="1.0.0",
        manifest_version="1",
        media_type="image",
        staged_object_key=staged.object_key,
        staged_sha256=staged.sha256,
        mapping_digest=canonical_digest({}),
        options_digest=canonical_digest({}),
        plan_digest="b" * 64,
        items=[
            MaskFormatPlanItem(
                item_id="c" * 64,
                task_id=uuid.uuid4(),
                media_path="frame.jpg",
                source_index=0,
                loss_class="lossless",
                estimated_objects=1,
                estimated_files=1,
                estimated_bytes=128,
            )
        ],
        loss_class="lossless",
        estimated_objects=1,
        estimated_files=1,
        estimated_bytes=128,
    )
    with pytest.raises(ValueError, match="format_adapter_execution_context_mismatch"):
        await adapter.execute_import_item(
            None,  # type: ignore[arg-type]
            project=FormatProjectContext(project_id=uuid.uuid4(), data_type="image"),
            staged=staged,
            plan=plan,
            item_index=0,
            operator_user_id=user_id,
            mapping={},
            options={},
            prepared_execution=prepared,
            batch_id=batch_id,
        )
