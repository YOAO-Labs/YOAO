"""D2b personal edition workflow, route/Beat gating, lock fencing, and training selection tests.

These tests run without requiring a live PostgreSQL instance so they can verify
the assembly wiring, HTTP route/operation guards, personal completion contract,
double-window lock fencing, and training dataset selection rules in isolation.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from fastapi import APIRouter, FastAPI, HTTPException
from pydantic import ValidationError

from app.application.annotation_create import _AnnotationCreateSqlAdapter
from app.application.task_lifecycle import TaskLifecycleWorkflow
from app.application.task_workflow_errors import TaskWorkflowError
from app.assembly import (
    BUILTIN_MODULES,
    build_beat_schedule,
    is_team_edition,
    mount_api_v1_routers,
    validate_builtin_module_manifests,
)
from app.config import settings
from app.core.edition_guard import (
    parse_optional_expected_task_version,
    parse_optional_task_lock_token,
    require_team_edition,
)
from app.schemas.annotation import AnnotationCreate
from app.schemas.training_dataset import TrainingDatasetSelection
from app.services import training_datasets
from app.services.annotation_create_contract import (
    AnnotationCreateCommand,
    AnnotationCreateError,
)
from app.services.audit_origin_contract import AuditOriginContext
from app.services.task_lock import TaskLockTakenOverError
from app.services.training_dataset_bridge import TrainingDatasetError
from yoao_server_core.workspace.access import ProjectAccess


def _personal_settings():
    return settings.model_copy(update={"yoao_edition": "personal"})


def _team_settings():
    return settings.model_copy(update={"yoao_edition": "team"})


def _build_edition_app(edition: str) -> FastAPI:
    edition_settings = settings.model_copy(update={"yoao_edition": edition})
    api_router = APIRouter()
    mount_api_v1_routers(api_router, edition_settings)
    app = FastAPI()
    app.include_router(api_router, prefix="/api/v1")
    return app


def test_builtin_manifests_and_beat_schedule_gating():
    validate_builtin_module_manifests(BUILTIN_MODULES)

    team_cfg = _team_settings()
    personal_cfg = _personal_settings()
    assert is_team_edition(team_cfg) is True
    assert is_team_edition(personal_cfg) is False

    team_beats = set(build_beat_schedule(team_cfg).keys())
    personal_beats = set(build_beat_schedule(personal_cfg).keys())

    disabled_beats = {
        "process-deactivation-requests",
        "mark-inactive-offline",
        "refresh-user-perf-mv",
        "refresh-audit-bi-mv",
        "sync-to-duckdb",
        "reconcile-annotation-feedback",
    }
    assert disabled_beats <= team_beats
    assert personal_beats.isdisjoint(disabled_beats)

    required_personal_beats = {
        "purge-retired-avatars",
        "ensure-future-audit-partitions",
        "archive-old-audit-partitions",
        "purge-bug-attachments",
        "purge-guide-assets",
        "purge-soft-deleted-attachments",
        "purge-unreferenced-raster-masks",
        "recover-job-dispatches",
        "recover-pending-training-datasets",
        "purge-old-async-jobs",
        "purge-expired-export-artifacts",
    }
    assert required_personal_beats <= personal_beats


def test_router_assembly_unmounts_team_only_surfaces_in_personal_edition():
    team_router = APIRouter()
    mount_api_v1_routers(team_router, _team_settings())
    personal_router = APIRouter()
    mount_api_v1_routers(personal_router, _personal_settings())

    team_paths = {route.path for route in team_router.routes}
    personal_paths = {route.path for route in personal_router.routes}

    team_only_paths = {
        "/users",
        "/users/query",
        "/users/invite",
        "/groups",
        "/groups/query",
        "/invitations",
        "/auth/register",
        "/auth/invitations/accept",
        "/audit-logs",
        "/audit-logs/export",
        "/admin/analytics/{panel_name}",
        "/projects/{project_id}/performance/members",
        "/tasks/{task_id}/review/claim",
        "/tasks/{task_id}/review/approve",
        "/tasks/{task_id}/review/reject",
        "/dashboard/reviewer",
        "/dashboard/reviewer/batches",
        "/dashboard/me/recent-reviews",
    }
    assert team_only_paths <= team_paths
    assert personal_paths.isdisjoint(team_only_paths)

    kept_personal_paths = {
        "/auth/me",
        "/auth/me/preferences",
        "/auth/me/password",
        "/auth/local-session/exchange",
        "/me/api-keys",
        "/projects",
        "/tasks/{task_id}/submit",
        "/tasks/{task_id}/reopen",
        "/tasks/{task_id}/lock",
        "/tasks/{task_id}/lock/heartbeat",
        "/projects/{project_id}/training-datasets:preflight",
        "/projects/{project_id}/training-datasets",
    }
    assert kept_personal_paths <= personal_paths


@pytest.mark.asyncio
async def test_direct_http_calls_cannot_bypass_personal_edition_guards(monkeypatch):
    monkeypatch.setattr(settings, "yoao_edition", "personal")
    app = _build_edition_app("personal")
    uid = uuid.uuid4()
    bid = uuid.uuid4()

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        for method, path in [
            ("GET", "/api/v1/users"),
            ("GET", "/api/v1/groups"),
            ("GET", "/api/v1/invitations"),
            ("GET", "/api/v1/audit-logs"),
            ("GET", "/api/v1/admin/analytics/throughput_daily"),
            ("GET", f"/api/v1/projects/{uid}/performance/members"),
            ("POST", f"/api/v1/tasks/{uid}/review/claim"),
            ("POST", f"/api/v1/tasks/{uid}/review/approve"),
            ("POST", f"/api/v1/tasks/{uid}/review/reject"),
            ("GET", "/api/v1/dashboard/reviewer"),
            ("GET", "/api/v1/dashboard/reviewer/batches"),
        ]:
            resp = await client.request(method, path)
            assert resp.status_code == 404, (method, path, resp.status_code, resp.text)

        for method, path in [
            ("POST", "/api/v1/auth/register-open"),
            ("POST", "/api/v1/auth/forgot-password"),
            ("POST", "/api/v1/auth/reset-password"),
            ("POST", "/api/v1/auth/verify-email"),
            ("POST", "/api/v1/auth/send-verification-email"),
            ("POST", "/api/v1/auth/me/deactivation-request"),
            ("DELETE", "/api/v1/auth/me/deactivation-request"),
            ("GET", f"/api/v1/projects/{uid}/members"),
            ("POST", f"/api/v1/projects/{uid}/members"),
            ("POST", f"/api/v1/projects/{uid}/transfer"),
            ("GET", "/api/v1/dashboard/admin/people"),
            ("GET", "/api/v1/dashboard/admin/people/export"),
            ("GET", f"/api/v1/dashboard/admin/people/{uid}"),
            ("GET", "/api/v1/dashboard/me/performance"),
            ("POST", f"/api/v1/projects/{uid}/batches/{bid}/submit-review"),
            ("POST", f"/api/v1/projects/{uid}/batches/{bid}/reject"),
            ("POST", f"/api/v1/projects/{uid}/batches/bulk-approve"),
            ("POST", f"/api/v1/projects/{uid}/batches/bulk-reject"),
            ("POST", f"/api/v1/projects/{uid}/batches/distribute-batches"),
            ("GET", f"/api/v1/projects/{uid}/batches/{bid}/audit-logs"),
        ]:
            resp = await client.request(method, path, json={})
            assert resp.status_code == 403, (method, path, resp.status_code, resp.text)
            assert resp.json()["detail"]["reason"] == "team_edition_required"

        reg = await client.get("/api/v1/auth/registration-status")
        assert reg.status_code == 200
        assert reg.json() == {"open_registration_enabled": False}


def test_require_team_edition_and_header_parsers(monkeypatch):
    monkeypatch.setattr(settings, "yoao_edition", "team")
    require_team_edition()

    monkeypatch.setattr(settings, "yoao_edition", "personal")
    with pytest.raises(HTTPException) as exc:
        require_team_edition()
    assert exc.value.status_code == 403
    assert exc.value.detail["reason"] == "team_edition_required"

    valid_token = uuid.uuid4()
    req = SimpleNamespace(
        headers={
            "X-Task-Lock-Token": str(valid_token),
            "X-Task-Expected-Version": "3",
        }
    )
    assert parse_optional_task_lock_token(req) == valid_token
    assert parse_optional_expected_task_version(req) == 3

    bad_token_req = SimpleNamespace(headers={"X-Task-Lock-Token": "not-a-uuid"})
    with pytest.raises(HTTPException) as bad_tok:
        parse_optional_task_lock_token(bad_token_req)
    assert bad_tok.value.status_code == 400

    bad_ver_req = SimpleNamespace(headers={"X-Task-Expected-Version": "0"})
    with pytest.raises(HTTPException) as bad_ver:
        parse_optional_expected_task_version(bad_ver_req)
    assert bad_ver.value.status_code == 400


@pytest.mark.asyncio
async def test_personal_complete_never_forges_review_and_handles_duplicate_and_takeover():
    task_id = uuid.uuid4()
    project_id = uuid.uuid4()
    actor_id = uuid.uuid4()
    access = ProjectAccess(
        user_id=actor_id,
        platform_role="super_admin",
        project_id=project_id,
        access_kind="super_admin",
        project_role=None,
        membership_id=None,
        membership_version=None,
        capabilities=frozenset({"annotation.write", "project.manage"}),
        is_super_admin=True,
        is_owner=True,
        is_manager=True,
    )
    actor = SimpleNamespace(id=actor_id, name="Local User", role="super_admin")
    project = SimpleNamespace(id=project_id, completed_tasks=0)
    task = SimpleNamespace(
        id=task_id,
        project_id=project_id,
        batch_id=None,
        status="in_progress",
        assignee_id=actor_id,
        assigned_at=datetime.now(timezone.utc),
        submitted_at=None,
        submission_kind=None,
        reviewer_id=None,
        reviewer_is_override=False,
        reviewer_claimed_at=None,
        reviewed_at=None,
        review_outcome=None,
        reject_reason=None,
        reject_reason_type=None,
        skip_reason=None,
        skipped_at=None,
        review_round_id=None,
        review_contributor_ids=None,
        review_submitter_id=None,
        version=2,
        updated_at=None,
    )
    db = AsyncMock()
    db.scalar = AsyncMock(return_value=task_id)
    db.commit = AsyncMock()

    origin = AuditOriginContext(
        method="POST", path=f"/api/v1/tasks/{task_id}/submit", ip="127.0.0.1"
    )
    lock_service = MagicMock()
    lock_service.assert_write_allowed = AsyncMock()
    lock_service.release = AsyncMock(return_value=True)
    batch_service = MagicMock()
    batch_service._sync_project_counters = AsyncMock()
    batch_service.recalculate_counters = AsyncMock()

    def _fake_set_committed_value(obj, field, value):
        setattr(obj, field, value)

    with (
        patch(
            "app.application.task_lifecycle.lock_current_task_target",
            AsyncMock(return_value=(task, actor, project, access)),
        ),
        patch(
            "app.application.task_lifecycle.task_access.assert_task_visible",
            AsyncMock(),
        ),
        patch(
            "app.application.task_lifecycle.task_access.resolve_effective_task_assignee_id",
            AsyncMock(return_value=actor_id),
        ),
        patch(
            "app.application.task_lifecycle.TaskLockService", return_value=lock_service
        ),
        patch(
            "app.application.task_lifecycle.BatchService", return_value=batch_service
        ),
        patch("app.application.task_lifecycle.AuditService.log", AsyncMock()),
        patch(
            "app.application.task_lifecycle.set_committed_value",
            side_effect=_fake_set_committed_value,
        ),
    ):
        wf = TaskLifecycleWorkflow(db)
        first = await wf.complete_task_personal(
            task_id,
            actor_id=actor_id,
            access=access,
            origin=origin,
            expected_version=2,
        )
        assert first == {
            "status": "completed",
            "task_id": str(task_id),
            "already_completed": False,
            "version": 3,
        }
        assert task.status == "completed"
        assert task.submission_kind == "annotated"
        assert task.reviewer_id is None
        assert task.reviewed_at is None
        assert task.reviewer_claimed_at is None
        assert task.review_outcome is None
        assert task.review_round_id is None
        batch_service._sync_project_counters.assert_awaited_once_with(project_id)

        second = await wf.complete_task_personal(
            task_id,
            actor_id=actor_id,
            access=access,
            origin=origin,
            expected_version=2,
        )
        assert second == {
            "status": "completed",
            "task_id": str(task_id),
            "already_completed": True,
            "version": 3,
        }
        assert batch_service._sync_project_counters.await_count == 1

        lock_service.assert_write_allowed = AsyncMock(
            side_effect=TaskLockTakenOverError("taken over")
        )
        with pytest.raises(TaskWorkflowError) as conflict:
            await wf.complete_task_personal(
                task_id,
                actor_id=actor_id,
                access=access,
                origin=origin,
                lock_token=uuid.uuid4(),
            )
        assert conflict.value.status_code == 409
        assert conflict.value.detail["reason"] == "task_lock_taken_over"


@pytest.mark.asyncio
async def test_annotation_create_rejects_taken_over_lock_token():
    task_id = uuid.uuid4()
    actor_id = uuid.uuid4()
    task = SimpleNamespace(id=task_id)
    actor = SimpleNamespace(id=actor_id)
    db = AsyncMock()

    lock_service = MagicMock()
    lock_service.assert_write_allowed = AsyncMock(
        side_effect=TaskLockTakenOverError("taken over")
    )
    payload = AnnotationCreate(
        annotation_type="bbox",
        class_name="car",
        geometry={"type": "bbox", "x": 0.1, "y": 0.1, "w": 0.2, "h": 0.2},
    )
    command = AnnotationCreateCommand(
        task_id=task_id,
        actor_id=actor_id,
        data=payload,
        idempotency_key=None,
        audit_origin=AuditOriginContext(
            method="POST",
            path=f"/api/v1/tasks/{task_id}/annotations",
            ip="127.0.0.1",
        ),
        lock_token=uuid.uuid4(),
    )
    with patch(
        "app.application.annotation_create.TaskLockService", return_value=lock_service
    ):
        adapter = _AnnotationCreateSqlAdapter(db, task=task, actor=actor)
        with pytest.raises(AnnotationCreateError) as exc:
            await adapter.create(command)
    assert exc.value.status_code == 409
    assert exc.value.detail["reason"] == "task_lock_taken_over"


@pytest.mark.asyncio
async def test_personal_training_selection_rejects_reviewed_mode(monkeypatch):
    monkeypatch.setattr(settings, "yoao_edition", "personal")
    project = SimpleNamespace(id=uuid.uuid4(), data_type="image", tool_bindings={})
    with pytest.raises(TrainingDatasetError) as exc:
        await training_datasets._freeze_selection(
            AsyncMock(),
            project,
            TrainingDatasetSelection(mode="reviewed"),
            actor_id=uuid.uuid4(),
            authority=None,
        )
    assert exc.value.status_code == 422
    assert exc.value.code == "personal_confirmation_required"


def test_training_dataset_selection_negative_confirmation_contract():
    t1, t2, t3 = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    with pytest.raises(ValidationError):
        TrainingDatasetSelection(mode="manager_confirmed", task_ids=[])
    with pytest.raises(ValidationError):
        TrainingDatasetSelection(
            mode="manager_confirmed",
            task_ids=[t1, t2],
            confirmed_negative_ids=[t3],
        )
    valid = TrainingDatasetSelection(
        mode="manager_confirmed",
        task_ids=[t1, t2],
        confirmed_negative_ids=[t2],
    )
    assert valid.confirmed_negative_ids == [t2]
