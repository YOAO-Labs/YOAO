from contextlib import asynccontextmanager
from types import SimpleNamespace
import uuid

from fastapi import HTTPException
import pytest

from app.api.v1 import ml_backends as ml_backends_api
from app.schemas.ml_backend import PredictTestRequest


class _FakeDb:
    def __init__(self) -> None:
        self.commits = 0

    async def commit(self) -> None:
        self.commits += 1


def _fake_execution(task_id: uuid.UUID, raw_shapes: list[dict]) -> SimpleNamespace:
    return SimpleNamespace(
        wall_time_ms=142,
        results=(
            SimpleNamespace(
                task_id=str(task_id),
                result=raw_shapes,
                score=0.91,
                inference_time_ms=88,
                model_version="yolo11s",
                cache_hit=True,
            ),
        ),
    )


def _patch_common(
    monkeypatch,
    *,
    task: SimpleNamespace,
    backend: SimpleNamespace,
    captured: dict,
    raw_shapes: list[dict],
) -> None:
    class _FakeService:
        def __init__(self, _db) -> None:
            pass

        async def get_registry(self, _backend_id):
            return backend

        async def is_enabled(self, _project_id, _backend_id) -> bool:
            return True

    async def _get_task(_db, _task_id, _project_id):
        return task

    async def _resolve_url(_db, _task) -> str:
        return "https://storage.local/sample.jpg"

    @asynccontextmanager
    async def _ref_image_op(*_args, **_kwargs):
        yield None

    async def _get_project(_db, *, actor_id, project_id):
        return SimpleNamespace(
            id=project_id,
            box_threshold=0.35,
            text_threshold=0.25,
        )

    async def _execute_op(_db, **kwargs):
        captured.update(kwargs)
        return _fake_execution(task.id, raw_shapes)

    monkeypatch.setattr(ml_backends_api, "MLBackendService", _FakeService)
    monkeypatch.setattr(ml_backends_api, "_get_task_in_project", _get_task)
    monkeypatch.setattr(ml_backends_api, "resolve_task_url", _resolve_url)
    monkeypatch.setattr(ml_backends_api, "reference_image_operation", _ref_image_op)
    monkeypatch.setattr(ml_backends_api, "get_workspace_project", _get_project)
    monkeypatch.setattr(ml_backends_api, "_execute_model_operation", _execute_op)


@pytest.mark.asyncio
async def test_predict_test_empty_body_keeps_context_none_and_normalizes_shapes(
    monkeypatch,
) -> None:
    project_id = uuid.uuid4()
    backend_id = uuid.uuid4()
    task_id = uuid.uuid4()
    task = SimpleNamespace(id=task_id, project_id=project_id, file_type="image")
    backend = SimpleNamespace(id=backend_id, health_meta={})
    captured: dict = {}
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
    _patch_common(
        monkeypatch,
        task=task,
        backend=backend,
        captured=captured,
        raw_shapes=raw_shapes,
    )

    response = await ml_backends_api.predict_test(
        project_id=project_id,
        backend_id=backend_id,
        task_id=task_id,
        request=SimpleNamespace(),
        payload=None,
        db=_FakeDb(),
        input_session_factory=object(),
        current_user=SimpleNamespace(id=uuid.uuid4()),
    )

    assert captured["context"] is None
    assert response.wall_time_ms == 142
    assert response.frame_index is None
    assert len(response.results) == 1
    item = response.results[0]
    assert item.task_id == str(task_id)
    assert item.score == 0.91
    assert item.inference_time_ms == 88
    assert item.model_version == "yolo11s"
    assert item.cache_hit is True
    assert item.result == raw_shapes
    assert len(item.normalized_items) == 1
    normalized = item.normalized_items[0]
    assert normalized["class_name"] == "car"
    assert normalized["confidence"] == pytest.approx(0.91)
    assert normalized["geometry"] == {
        "type": "bbox",
        "x": pytest.approx(0.1),
        "y": pytest.approx(0.2),
        "w": pytest.approx(0.3),
        "h": pytest.approx(0.4),
    }


@pytest.mark.asyncio
async def test_predict_test_passes_transient_overrides_into_context(
    monkeypatch,
) -> None:
    project_id = uuid.uuid4()
    backend_id = uuid.uuid4()
    task_id = uuid.uuid4()
    task = SimpleNamespace(id=task_id, project_id=project_id, file_type="image")
    backend = SimpleNamespace(
        id=backend_id,
        health_meta={
            "capabilities": {
                "models": [{"id": "yolo-detect", "task": "detect"}],
            }
        },
    )
    captured: dict = {}
    _patch_common(
        monkeypatch,
        task=task,
        backend=backend,
        captured=captured,
        raw_shapes=[],
    )

    payload = PredictTestRequest(
        model_id="yolo-detect",
        task="detect",
        model_variants={"size": "s"},
        params={"confidence": 0.42, "iou": 0.65},
        class_filter=[0, 2],
        box_threshold=0.42,
    )

    await ml_backends_api.predict_test(
        project_id=project_id,
        backend_id=backend_id,
        task_id=task_id,
        request=SimpleNamespace(),
        payload=payload,
        db=_FakeDb(),
        input_session_factory=object(),
        current_user=SimpleNamespace(id=uuid.uuid4()),
    )

    ctx = captured["context"]
    assert ctx is not None
    assert ctx["model_id"] == "yolo-detect"
    assert ctx["task"] == "detect"
    assert ctx["model_variants"] == {"size": "s"}
    assert ctx["params"] == {"confidence": 0.42, "iou": 0.65}
    assert ctx["classes"] == [0, 2]


@pytest.mark.asyncio
async def test_predict_test_rejects_controlled_model_and_image_frame_index(
    monkeypatch,
) -> None:
    project_id = uuid.uuid4()
    backend_id = uuid.uuid4()
    task_id = uuid.uuid4()
    task = SimpleNamespace(id=task_id, project_id=project_id, file_type="image")
    backend = SimpleNamespace(id=backend_id, health_meta={})
    captured: dict = {}
    _patch_common(
        monkeypatch,
        task=task,
        backend=backend,
        captured=captured,
        raw_shapes=[],
    )

    with pytest.raises(HTTPException) as exc_controlled:
        await ml_backends_api.predict_test(
            project_id=project_id,
            backend_id=backend_id,
            task_id=task_id,
            request=SimpleNamespace(),
            payload=PredictTestRequest(frozen_model_ref={"model_id": "m-1"}),
            db=_FakeDb(),
            input_session_factory=object(),
            current_user=SimpleNamespace(id=uuid.uuid4()),
        )
    assert exc_controlled.value.status_code == 422

    with pytest.raises(HTTPException) as exc_frame:
        await ml_backends_api.predict_test(
            project_id=project_id,
            backend_id=backend_id,
            task_id=task_id,
            request=SimpleNamespace(),
            payload=PredictTestRequest(frame_index=0),
            db=_FakeDb(),
            input_session_factory=object(),
            current_user=SimpleNamespace(id=uuid.uuid4()),
        )
    assert exc_frame.value.status_code == 422
    assert captured == {}


@pytest.mark.asyncio
async def test_predict_test_video_frame_index_uses_single_frame_input(
    monkeypatch,
) -> None:
    from app.services import video_frame_service
    from app.services.prediction_inputs import IMAGE_KINDS

    project_id = uuid.uuid4()
    backend_id = uuid.uuid4()
    task_id = uuid.uuid4()
    task = SimpleNamespace(id=task_id, project_id=project_id, file_type="video")
    backend = SimpleNamespace(id=backend_id, health_meta={})
    captured: dict = {}
    uploaded: dict = {}
    _patch_common(
        monkeypatch,
        task=task,
        backend=backend,
        captured=captured,
        raw_shapes=[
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
        ],
    )

    async def _authorize(_db, _task, _actor, _request):
        return SimpleNamespace(task=_task)

    async def _get_frame_bytes(_db, _ctx, frame_index, *, width, format_):
        uploaded["requested_frame"] = (frame_index, width, format_)
        return b"\xff\xd8\xff\xd9"

    class _FakeInputs:
        async def upload_frame(self, _task, jpeg_bytes: bytes) -> str:
            uploaded["bytes"] = jpeg_bytes
            return "https://storage.local/tmp-frame-0.jpg"

        async def close(self) -> None:
            uploaded["closed"] = True

    @asynccontextmanager
    async def _prediction_inputs(*_args, owner_kind, **_kwargs):
        assert owner_kind in IMAGE_KINDS
        yield _FakeInputs()

    monkeypatch.setattr(video_frame_service, "authorize_context", _authorize)
    monkeypatch.setattr(video_frame_service, "get_frame_bytes", _get_frame_bytes)
    monkeypatch.setattr(ml_backends_api, "prediction_inputs", _prediction_inputs)

    response = await ml_backends_api.predict_test(
        project_id=project_id,
        backend_id=backend_id,
        task_id=task_id,
        request=SimpleNamespace(),
        payload=PredictTestRequest(
            frame_index=0,
            frame_width=1024,
            params={"confidence": 0.3},
        ),
        db=_FakeDb(),
        input_session_factory=object(),
        current_user=SimpleNamespace(id=uuid.uuid4()),
    )

    assert uploaded["requested_frame"] == (0, 1024, "jpeg")
    assert uploaded["bytes"] == b"\xff\xd8\xff\xd9"
    assert uploaded["closed"] is True
    assert captured["route_operation"] == "predict_test"
    assert captured["route_owner"] == f"api:predict-test:{task_id}"
    assert (
        captured["task_input"]["file_path"] == "https://storage.local/tmp-frame-0.jpg"
    )
    assert captured["context"]["params"] == {"confidence": 0.3}
    assert response.frame_index == 0
    assert response.results[0].normalized_items[0]["class_name"] == "person"
