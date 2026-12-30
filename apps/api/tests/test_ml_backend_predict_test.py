"""HTTP and PostgreSQL tests for ML backend predict-test validation, overrides, and resource cleanup."""

from __future__ import annotations

import uuid

import pytest
from yoao.contracts.inference.execution import ModelTaskResult

from app.db.models.ml_backend_registry import ProjectMLBackendPool
from app.services import video_frame_service
from tests.conftest import create_registry_with_pool
from tests.factory import create_project
from tests.inference_execution_test_ports import FakeModelExecutionPort
from tests.managed_image_inference_fixtures import (
    assert_inputs_retired,
    attach_managed,
    db_session as db_session,
    input_world as input_world,
    sync_world as sync_world,
)
from tests.test_video_frame_service import _make_video_task

pytestmark = pytest.mark.asyncio


async def _seed_backend(db, project, *, health_meta: dict | None = None):
    backend, pool = await create_registry_with_pool(
        db,
        name=f"predict-test-{uuid.uuid4().hex[:6]}",
        enabled_pool=True,
        health_meta=health_meta if health_meta is not None else {},
    )
    db.add(ProjectMLBackendPool(project_id=project.id, pool_id=pool.id, enabled=True))
    await db.flush()
    return backend, pool


def _url(project_id: uuid.UUID, backend_id: uuid.UUID, task_id: uuid.UUID) -> str:
    return (
        f"/api/v1/projects/{project_id}/ml-backends/{backend_id}/predict-test"
        f"?task_id={task_id}"
    )


async def test_predict_test_empty_body_keeps_context_none_and_normalizes_shapes(
    httpx_client, db_session, super_admin, sync_world, monkeypatch
) -> None:
    actor, token = super_admin
    project = await create_project(db_session, owner_id=actor.id)
    backend, pool = await _seed_backend(db_session, project)
    managed = await attach_managed(db_session, project, actor)
    project_id, backend_id, task_id, pool_id = (
        project.id,
        backend.id,
        managed.task.id,
        pool.id,
    )
    await db_session.commit()

    raw_shapes = [
        {
            "type": "rectanglelabels",
            "coordinate_units": "percent",
            "value": {
                "x": 10.0,
                "y": 20.0,
                "width": 30.0,
                "height": 40.0,
                "rectanglelabels": ["car"],
            },
            "score": 0.91,
        }
    ]
    captured: list = []

    def _infer(operation, task_input):
        captured.append((operation, task_input))
        return ModelTaskResult(
            task_id=str(task_input["id"]),
            result=tuple(raw_shapes),
            score=0.91,
            inference_time_ms=88,
            model_version="yolo11s",
            cache_hit=True,
        )

    monkeypatch.setattr(
        "app.api.v1.ml_backends.model_execution_port",
        lambda _db: FakeModelExecutionPort(_infer, pool_id=pool_id),
    )

    resp = await httpx_client.post(
        _url(project_id, backend_id, task_id),
        headers={"Authorization": f"Bearer {token}"},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()

    assert len(captured) == 1
    operation, task_input = captured[0]
    assert operation.context is None
    assert operation.route_operation == "predict_test"
    assert operation.route_owner == f"api:predict-test:{task_id}"
    assert task_input["id"] == str(task_id)
    assert "prediction-inputs/" in task_input["file_path"]

    assert body["frame_index"] is None
    assert len(body["results"]) == 1
    item = body["results"][0]
    assert item["task_id"] == str(task_id)
    assert item["score"] == pytest.approx(0.91)
    assert item["inference_time_ms"] == 88
    assert item["model_version"] == "yolo11s"
    assert item["cache_hit"] is True
    assert item["result"] == raw_shapes
    assert len(item["normalized_items"]) == 1
    normalized = item["normalized_items"][0]
    assert normalized["class_name"] == "car"
    assert normalized["confidence"] == pytest.approx(0.91)
    assert normalized["geometry"] == {
        "type": "bbox",
        "x": pytest.approx(0.1),
        "y": pytest.approx(0.2),
        "w": pytest.approx(0.3),
        "h": pytest.approx(0.4),
    }

    assert sync_world.inputs.puts
    await assert_inputs_retired(sync_world, task_id, monkeypatch)


async def test_predict_test_passes_transient_overrides_into_context(
    httpx_client, db_session, super_admin, sync_world, monkeypatch
) -> None:
    actor, token = super_admin
    project = await create_project(db_session, owner_id=actor.id)
    backend, pool = await _seed_backend(
        db_session,
        project,
        health_meta={
            "capabilities": {
                "models": [{"id": "yolo-detect", "task": "detect"}],
            }
        },
    )
    managed = await attach_managed(db_session, project, actor)
    project_id, backend_id, task_id, pool_id = (
        project.id,
        backend.id,
        managed.task.id,
        pool.id,
    )
    await db_session.commit()

    captured: list = []

    def _infer(operation, _task_input):
        captured.append(operation)
        return []

    monkeypatch.setattr(
        "app.api.v1.ml_backends.model_execution_port",
        lambda _db: FakeModelExecutionPort(_infer, pool_id=pool_id),
    )

    resp = await httpx_client.post(
        _url(project_id, backend_id, task_id),
        headers={"Authorization": f"Bearer {token}"},
        json={
            "model_id": "yolo-detect",
            "task": "detect",
            "model_variants": {"size": "s"},
            "params": {"confidence": 0.42, "iou": 0.65},
            "class_filter": [0, 2],
            "box_threshold": 0.42,
        },
    )
    assert resp.status_code == 200, resp.text
    assert len(captured) == 1
    ctx = captured[0].context
    assert ctx is not None
    assert ctx["model_id"] == "yolo-detect"
    assert ctx["task"] == "detect"
    assert ctx["model_variants"] == {"size": "s"}
    assert ctx["params"] == {"confidence": 0.42, "iou": 0.65}
    assert list(ctx["classes"]) == [0, 2]
    await assert_inputs_retired(sync_world, task_id, monkeypatch)


async def test_predict_test_rejects_controlled_model_and_image_frame_index(
    httpx_client, db_session, super_admin, sync_world, monkeypatch
) -> None:
    actor, token = super_admin
    project = await create_project(db_session, owner_id=actor.id)
    backend, pool = await _seed_backend(db_session, project)
    managed = await attach_managed(db_session, project, actor)
    project_id, backend_id, task_id, pool_id = (
        project.id,
        backend.id,
        managed.task.id,
        pool.id,
    )
    await db_session.commit()

    called = []
    monkeypatch.setattr(
        "app.api.v1.ml_backends.model_execution_port",
        lambda _db: FakeModelExecutionPort(
            lambda op, _ti: called.append(op) or [], pool_id=pool_id
        ),
    )

    headers = {"Authorization": f"Bearer {token}"}
    controlled = await httpx_client.post(
        _url(project_id, backend_id, task_id),
        headers=headers,
        json={"frozen_model_ref": {"model_id": "m-1"}},
    )
    assert controlled.status_code == 422

    image_frame = await httpx_client.post(
        _url(project_id, backend_id, task_id),
        headers=headers,
        json={"frame_index": 0},
    )
    assert image_frame.status_code == 422
    assert called == []
    assert not sync_world.inputs.objects


async def test_predict_test_video_frame_index_uses_single_frame_input(
    httpx_client, db_session, super_admin, sync_world, monkeypatch
) -> None:
    actor, token = super_admin
    task, _item = await _make_video_task(db_session, actor.id)
    project_id, task_id = task.project_id, task.id
    backend, pool = await _seed_backend(
        db_session,
        type("_ProjectRef", (), {"id": project_id})(),
    )
    backend_id, pool_id = backend.id, pool.id
    await db_session.commit()

    requested_frames: list = []
    captured: list = []

    async def _fake_get_frame_bytes(_db, _ctx, frame_index, *, width, format_):
        requested_frames.append((frame_index, width, format_))
        return b"\xff\xd8\xff\xd9"

    def _infer(operation, task_input):
        captured.append((operation, task_input))
        return [
            {
                "type": "rectanglelabels",
                "value": {
                    "x": 0.2,
                    "y": 0.3,
                    "width": 0.1,
                    "height": 0.2,
                    "rectanglelabels": ["person"],
                },
                "score": 0.85,
            }
        ]

    monkeypatch.setattr(video_frame_service, "get_frame_bytes", _fake_get_frame_bytes)
    monkeypatch.setattr(
        "app.api.v1.ml_backends.model_execution_port",
        lambda _db: FakeModelExecutionPort(_infer, pool_id=pool_id),
    )

    resp = await httpx_client.post(
        _url(project_id, backend_id, task_id),
        headers={"Authorization": f"Bearer {token}"},
        json={
            "frame_index": 0,
            "frame_width": 1024,
            "params": {"confidence": 0.3},
        },
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()

    assert requested_frames == [(0, 1024, "jpeg")]
    assert len(captured) == 1
    operation, task_input = captured[0]
    assert operation.route_operation == "predict_test"
    assert operation.route_owner == f"api:predict-test:{task_id}"
    assert "prediction-inputs/" in task_input["file_path"]
    assert operation.context is not None
    assert operation.context["params"] == {"confidence": 0.3}
    assert body["frame_index"] == 0
    assert body["results"][0]["normalized_items"][0]["class_name"] == "person"

    assert sync_world.inputs.puts
    await assert_inputs_retired(sync_world, task_id, monkeypatch)
