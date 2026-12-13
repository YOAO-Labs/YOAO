"""Tests for cross-frame propagation SDK models, client, and CLI commands."""

from __future__ import annotations

import json
from uuid import uuid4

import httpx
import pytest
from pydantic import ValidationError
from typer.testing import CliRunner

from yoao import (
    Client,
    InterpolateRangeRequest,
    PropagateBatchRequest,
    PropagateRequest,
)
from yoao.cli.main import app
from yoao.scene_track_models import SceneTimelineTrackSummary, SceneTrackDetail
from yoao.task_workflow_models import CrossFrameJobCreateRequest

from .conftest import API, BASE

runner = CliRunner()
ENV = {
    "YOAO_BASE_URL": BASE,
    "YOAO_API_KEY": "ak_test",
    "COLUMNS": "120",
    "NO_COLOR": "1",
    "TERM": "dumb",
}


def _job_payload(
    job_id: str,
    conflict_policy: str = "skip_existing",
    kind: str = "point_cloud_cross_frame",
) -> dict:
    return {
        "id": job_id,
        "kind": kind,
        "project_id": str(uuid4()),
        "user_id": str(uuid4()),
        "status": "pending",
        "progress_pct": 0,
        "payload": {
            "conflict_policy": conflict_policy,
            "start_frame": 1,
            "end_frame": 5,
            "direction": "forward",
            "scope": "all",
        },
        "result": {},
        "created_at": "2026-12-12T00:00:00Z",
        "updated_at": "2026-12-12T00:00:00Z",
    }


def test_cross_frame_request_accepts_three_conflict_policies_and_rejects_unknown():
    default_req = CrossFrameJobCreateRequest(
        scope="all", direction="forward", start_frame=1, end_frame=5
    )
    assert default_req.conflict_policy == "skip_existing"

    for policy in ("skip_existing", "overwrite_derived", "overwrite"):
        req = CrossFrameJobCreateRequest(
            scope="all",
            direction="forward",
            start_frame=1,
            end_frame=5,
            conflict_policy=policy,
        )
        assert req.conflict_policy == policy

    with pytest.raises(ValidationError):
        CrossFrameJobCreateRequest(
            scope="all",
            direction="forward",
            start_frame=1,
            end_frame=5,
            conflict_policy="force_replace",  # type: ignore[arg-type]
        )


def test_cross_frame_client_create_and_retry_failed(respx_mock):
    task_id = str(uuid4())
    job_id = str(uuid4())
    retry_id = str(uuid4())

    create_route = respx_mock.post(f"{API}/tasks/{task_id}/cross-frame-jobs").mock(
        return_value=httpx.Response(202, json=_job_payload(job_id, "overwrite_derived"))
    )
    retry_route = respx_mock.post(
        f"{API}/tasks/{task_id}/cross-frame-jobs/{job_id}/retry-failed"
    ).mock(
        return_value=httpx.Response(
            202, json=_job_payload(retry_id, "overwrite_derived")
        )
    )

    with Client(base_url=BASE, api_key="ak_test") as client:
        req = CrossFrameJobCreateRequest(
            scope="all",
            direction="forward",
            start_frame=1,
            end_frame=5,
            conflict_policy="overwrite_derived",
        )
        job = client.cross_frame_jobs.create(task_id, req)
        assert str(job.id) == job_id
        assert json.loads(create_route.calls.last.request.content) == {
            "scope": "all",
            "direction": "forward",
            "start_frame": 1,
            "end_frame": 5,
            "conflict_policy": "overwrite_derived",
        }

        retried = client.cross_frame_jobs.retry_failed(task_id, job_id)
        assert str(retried.id) == retry_id
        assert retry_route.called


def test_cli_cross_frame_create_respects_destructive_confirmation(tmp_path, respx_mock):
    task_id = str(uuid4())
    job_id = str(uuid4())
    body_file = tmp_path / "body.json"
    body_file.write_text(
        json.dumps(
            {
                "scope": "all",
                "direction": "forward",
                "start_frame": 1,
                "end_frame": 3,
                "conflict_policy": "overwrite",
            }
        ),
        encoding="utf-8",
    )
    route = respx_mock.post(f"{API}/tasks/{task_id}/cross-frame-jobs").mock(
        return_value=httpx.Response(202, json=_job_payload(job_id, "overwrite"))
    )

    declined = runner.invoke(
        app,
        ["cross-frame-jobs", "create", task_id, "--body", str(body_file)],
        input="n\n",
        env=ENV,
    )
    assert declined.exit_code != 0
    assert "conflict_policy='overwrite'" in declined.output
    assert not route.called

    confirmed = runner.invoke(
        app,
        [
            "cross-frame-jobs",
            "create",
            task_id,
            "--body",
            str(body_file),
            "--yes",
            "--json",
        ],
        env=ENV,
    )
    assert confirmed.exit_code == 0, confirmed.output
    assert route.called
    assert (
        json.loads(route.calls.last.request.content)["conflict_policy"] == "overwrite"
    )
    assert json.loads(confirmed.output)["id"] == job_id


def test_cross_frame_and_annotation_operation_requests_validate_sensor_scope():
    target_id = uuid4()

    req = CrossFrameJobCreateRequest(
        scope="all",
        direction="forward",
        start_frame=1,
        end_frame=4,
        sensor_scope="camera",
        sensor_role="camera_front",
    )
    assert req.sensor_scope == "camera"
    assert req.sensor_role == "camera_front"

    for model_cls, base_kwargs in (
        (
            CrossFrameJobCreateRequest,
            {"scope": "all", "direction": "forward", "start_frame": 1, "end_frame": 2},
        ),
        (PropagateRequest, {"target_task_id": target_id}),
        (PropagateBatchRequest, {"target_task_id": target_id}),
        (InterpolateRangeRequest, {"track_id": "trk-1", "to_task_id": target_id}),
    ):
        with pytest.raises(ValidationError):
            model_cls(
                **base_kwargs,
                sensor_scope="primary",
                sensor_role="camera_front",
            )
        with pytest.raises(ValidationError):
            model_cls(
                **base_kwargs,
                sensor_scope="camera",
                sensor_role="lidar_top",
            )


def test_camera_annotation_and_cross_frame_sdk_methods(respx_mock):
    task_id = str(uuid4())
    target_task_id = str(uuid4())
    ann_id = str(uuid4())
    track_id = str(uuid4())
    item_id = str(uuid4())
    job_id = str(uuid4())

    camera_ann_json = {
        "id": ann_id,
        "task_id": task_id,
        "source": "manual",
        "annotation_type": "bbox",
        "tool_unit_id": "bbox",
        "class_name": "car",
        "geometry": {"type": "bbox", "x": 0.1, "y": 0.2, "w": 0.3, "h": 0.4},
        "track_id": "trk-cam-1",
        "scene_track_id": track_id,
        "sensor_dataset_item_id": item_id,
        "sensor_role": "camera_front",
        "sensor_visibility": "visible",
        "calibration_revision": 2,
        "calibration_digest": "a" * 64,
        "calibration_stale": False,
        "temporal_role": "keyframe",
        "is_active": True,
        "version": 2,
        "created_at": "2026-12-13T00:00:00Z",
    }

    list_route = respx_mock.get(f"{API}/tasks/{task_id}/annotations").mock(
        return_value=httpx.Response(200, json=[camera_ann_json])
    )
    page_route = respx_mock.get(f"{API}/tasks/{task_id}/annotations/page").mock(
        return_value=httpx.Response(
            200, json={"items": [camera_ann_json], "next_cursor": None}
        )
    )
    create_route = respx_mock.post(f"{API}/tasks/{task_id}/annotations").mock(
        return_value=httpx.Response(201, json=camera_ann_json)
    )
    update_route = respx_mock.patch(f"{API}/tasks/{task_id}/annotations/{ann_id}").mock(
        return_value=httpx.Response(200, json=camera_ann_json)
    )
    link_route = respx_mock.post(
        f"{API}/tasks/{task_id}/annotations/{ann_id}/link-track"
    ).mock(return_value=httpx.Response(200, json=camera_ann_json))
    prop_route = respx_mock.post(
        f"{API}/tasks/{task_id}/annotations/{ann_id}/propagate-to-task"
    ).mock(
        return_value=httpx.Response(
            201, json={"annotation": camera_ann_json, "motion_compensated": False}
        )
    )
    batch_route = respx_mock.post(
        f"{API}/tasks/{task_id}/annotations/propagate-batch"
    ).mock(
        return_value=httpx.Response(
            201,
            json={
                "items": [
                    {"source_annotation_id": ann_id, "annotation": camera_ann_json}
                ],
                "motion_compensated": False,
            },
        )
    )
    interp_route = respx_mock.post(
        f"{API}/tasks/{task_id}/annotations/interpolate-range"
    ).mock(
        return_value=httpx.Response(
            201,
            json={
                "annotations": [camera_ann_json],
                "motion_compensated": False,
                "skipped_frames": [],
            },
        )
    )
    job_route = respx_mock.post(f"{API}/tasks/{task_id}/cross-frame-jobs").mock(
        return_value=httpx.Response(202, json=_job_payload(job_id))
    )

    with Client(base_url=BASE, api_key="ak_test") as client:
        listed = client.annotations.list(
            task_id, sensor_role="camera_front", include_camera_members=True
        )
        assert len(listed) == 1
        assert listed[0].sensor_role == "camera_front"
        assert listed[0].sensor_visibility == "visible"
        assert str(listed[0].scene_track_id) == track_id
        assert listed[0].calibration_stale is False
        assert list_route.calls.last.request.url.params["sensor_role"] == "camera_front"
        assert (
            list_route.calls.last.request.url.params["include_camera_members"] == "true"
        )

        page = client.task_context.annotations_page(
            task_id, sensor_role="camera_front", include_camera_members=False
        )
        assert len(page.items) == 1
        assert page_route.calls.last.request.url.params["sensor_role"] == "camera_front"
        assert (
            page_route.calls.last.request.url.params["include_camera_members"]
            == "false"
        )

        client.annotations.create(
            task_id,
            "bbox",
            {"type": "bbox", "x": 0.1, "y": 0.2, "w": 0.3, "h": 0.4},
            class_name="car",
            sensor_role="camera_front",
            sensor_visibility="visible",
            scene_track_id=track_id,
        )
        assert json.loads(create_route.calls.last.request.content) == {
            "annotation_type": "bbox",
            "geometry": {"type": "bbox", "x": 0.1, "y": 0.2, "w": 0.3, "h": 0.4},
            "class_name": "car",
            "sensor_role": "camera_front",
            "sensor_visibility": "visible",
            "scene_track_id": track_id,
        }

        client.annotations.update(
            task_id,
            ann_id,
            sensor_visibility="occluded",
            confirm_calibration=True,
            if_match=2,
        )
        assert json.loads(update_route.calls.last.request.content) == {
            "sensor_visibility": "occluded",
            "confirm_calibration": True,
        }
        assert update_route.calls.last.request.headers["If-Match"] == "2"

        client.annotations.link_track(
            task_id,
            ann_id,
            expected_version=2,
            target_scene_track_id=track_id,
            expected_track_revision=1,
        )
        assert json.loads(link_route.calls.last.request.content) == {
            "target_scene_track_id": track_id,
            "expected_version": 2,
            "expected_track_revision": 1,
        }

        client.annotations.link_track(task_id, ann_id, expected_version=3)
        assert json.loads(link_route.calls.last.request.content) == {
            "target_scene_track_id": None,
            "expected_version": 3,
        }

        client.annotation_operations.propagate_to_task(
            task_id,
            ann_id,
            PropagateRequest(
                target_task_id=target_task_id,
                sensor_scope="camera",
                sensor_role="camera_front",
            ),
        )
        assert json.loads(prop_route.calls.last.request.content) == {
            "target_task_id": target_task_id,
            "sensor_scope": "camera",
            "sensor_role": "camera_front",
        }

        client.annotation_operations.propagate_batch(
            task_id,
            PropagateBatchRequest(
                target_task_id=target_task_id,
                sensor_scope="all",
            ),
        )
        assert json.loads(batch_route.calls.last.request.content) == {
            "target_task_id": target_task_id,
            "sensor_scope": "all",
        }

        client.annotation_operations.interpolate_range(
            task_id,
            InterpolateRangeRequest(
                track_id="trk-cam-1",
                to_task_id=target_task_id,
                sensor_scope="camera",
                sensor_role="camera_front",
            ),
        )
        assert json.loads(interp_route.calls.last.request.content) == {
            "track_id": "trk-cam-1",
            "to_task_id": target_task_id,
            "sensor_scope": "camera",
            "sensor_role": "camera_front",
        }

        client.cross_frame_jobs.create(
            task_id,
            CrossFrameJobCreateRequest(
                scope="all",
                direction="forward",
                start_frame=1,
                end_frame=5,
                sensor_scope="camera",
                sensor_role="camera_front",
            ),
        )
        assert json.loads(job_route.calls.last.request.content) == {
            "scope": "all",
            "direction": "forward",
            "start_frame": 1,
            "end_frame": 5,
            "sensor_scope": "camera",
            "sensor_role": "camera_front",
        }

    summary = SceneTimelineTrackSummary.model_validate(
        {
            "track_id": "trk-cam-1",
            "class_name": "car",
            "owner_sensor_role": "camera_front",
        }
    )
    assert summary.owner_sensor_role == "camera_front"

    detail = SceneTrackDetail.model_validate(
        {
            "id": track_id,
            "project_id": str(uuid4()),
            "scene_id": str(uuid4()),
            "track_id": "trk-cam-1",
            "class_name": "car",
            "owner_sensor_role": "camera_front",
            "presence_mode": "inferred",
            "revision": 1,
            "current_frame": 0,
            "members": {"total": 1},
        }
    )
    assert detail.owner_sensor_role == "camera_front"
