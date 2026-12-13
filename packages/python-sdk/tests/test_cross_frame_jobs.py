"""Tests for cross-frame propagation SDK models, client, and CLI commands."""

from __future__ import annotations

import json
from uuid import uuid4

import httpx
import pytest
from pydantic import ValidationError
from typer.testing import CliRunner

from yoao import Client
from yoao.cli.main import app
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
