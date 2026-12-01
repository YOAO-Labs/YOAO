"""Regression tests for ISM-11 executor: cross-boot preview recovery via /recover endpoint."""

from __future__ import annotations

import threading
import uuid

import httpx

from training_executor.preview_worker import PreviewSupervisor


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
            self.resource_id = "cpu/preview"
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
