"""Regression tests for ISM-11 & P5a executor: cross-boot preview recovery and stale receipt retirement."""

from __future__ import annotations

import threading
import uuid

import httpx
import pytest

from training_executor.preview_worker import PreviewSupervisor
from training_executor.worker import Supervisor


def test_cross_boot_preview_finish_4xx_falls_back_to_recover_endpoint(tmp_path):
    old_boot = str(uuid.uuid4())
    new_boot = str(uuid.uuid4())
    preview_id = str(uuid.uuid4())

    calls: list[tuple[str, dict]] = []

    class DummySupervisor(PreviewSupervisor):
        def __init__(self):
            self.boot = new_boot
            self.state = tmp_path
            self.executor_id = "exec-1"
            self.resource = "node-1/augmentation-preview/cpu-0"
            self.publication_blocked = False
            self.stop_reason = None
            self.stop_training = threading.Event()
            self.shutdown = threading.Event()

        def save(self, _journal):
            return None

        def endpoint(self, journal, action):
            return f"/api/v1/internal/training/previews/{journal['assignment']['preview_id']}/{action}"

        def fence(self, journal):
            return {
                "executor_id": self.executor_id,
                "boot_id": journal["claim"]["boot_id"],
                "lease_token": journal["assignment"]["lease_token"],
            }

        def finish_body(self, journal):
            return {
                **self.fence(journal),
                "process_exited": True,
                "status": journal["outcome"],
                "error_message": journal.get("error"),
            }

        def api(self, path, payload):
            calls.append((path, payload))
            if path.endswith("/finish"):
                req = httpx.Request("POST", f"http://api{path}")
                resp = httpx.Response(409, request=req)
                raise httpx.HTTPStatusError("conflict", request=req, response=resp)
            return {"recovered": True}

    sup = DummySupervisor()
    journal = {
        "assignment": {
            "preview_id": preview_id,
            "lease_token": "tok-123",
            "input_digest": "a" * 64,
        },
        "claim": {
            "boot_id": old_boot,
            "claim_id": str(uuid.uuid4()),
        },
        "outcome": "failed",
        "error": "executor crashed before finish",
    }

    ok = sup.publish(journal, tmp_path)
    assert ok is True
    assert sup.publication_blocked is False
    assert [path for path, _ in calls] == [
        f"/api/v1/internal/training/previews/{preview_id}/finish",
        f"/api/v1/internal/training/previews/{preview_id}/recover",
    ]
    recover_payload = calls[1][1]
    assert recover_payload["boot_id"] == old_boot
    assert recover_payload["recovery_boot_id"] == new_boot
    assert recover_payload["exclusive_resource_confirmed"] is True
    assert recover_payload["process_exited"] is True
    assert recover_payload["status"] == "failed"


def test_late_stale_preview_receipt_retires_cleanly_without_blocking(
    monkeypatch: pytest.MonkeyPatch, tmp_path
):
    token_file = tmp_path / "preview.token"
    secret_token = "yoao_tn_preview_secret_" + "s" * 32
    token_file.write_text(secret_token + "\n", encoding="utf-8")
    token_file.chmod(0o600)

    monkeypatch.setenv("TRAINING_NODE_ID", "ssh-node-2")
    monkeypatch.setenv("TRAINING_EXECUTOR_ROLE", "preview")
    monkeypatch.setenv("TRAINING_DEVICE_KIND", "cpu")
    monkeypatch.setenv("TRAINING_STATE_DIR", str(tmp_path / "preview-state"))
    monkeypatch.setenv("TRAINING_EXECUTOR_TOKEN_FILE", str(token_file))
    monkeypatch.setenv(
        "TRAINING_API_URL", "http://127.0.0.1:8000/api/v1/internal/training"
    )

    seen_paths: list[str] = []

    def _handler(request: httpx.Request) -> httpx.Response:
        seen_paths.append(request.url.path)
        assert request.headers["X-Training-Executor-Token"] == secret_token
        return httpx.Response(
            409,
            json={
                "detail": {
                    "code": "stale_preview",
                    "message": "CPU 预览租约已变化，拒绝迟到回报",
                }
            },
        )

    base = Supervisor(container_runtime=None, role="preview")
    try:
        preview_sup = PreviewSupervisor(base)
        preview_sup.client.close()
        preview_sup.client = httpx.Client(
            base_url="http://127.0.0.1:8000/api/v1/internal/training/",
            headers={"X-Training-Executor-Token": secret_token},
            transport=httpx.MockTransport(_handler),
        )
        try:
            assert preview_sup.resource == "ssh-node-2/augmentation-preview/cpu-0"
            preview_id = str(uuid.uuid4())
            journal = {
                "assignment": {
                    "preview_id": preview_id,
                    "lease_token": "tok-old",
                    "input_digest": "b" * 64,
                },
                "claim": {
                    "executor_id": preview_sup.executor_id,
                    "boot_id": str(uuid.uuid4()),
                    "claim_id": str(uuid.uuid4()),
                },
                "outcome": "failed",
                "error": "late receipt after lease bump",
            }
            assert preview_sup.publish(journal, tmp_path) is True
            assert preview_sup.publication_blocked is False
            assert seen_paths == [
                f"/api/v1/internal/training/previews/{preview_id}/finish"
            ]
        finally:
            preview_sup.client.close()
    finally:
        base.close()
