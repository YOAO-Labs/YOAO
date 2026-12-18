from __future__ import annotations

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import threading
import time
from uuid import uuid4

import pytest
from yoao_inference_contract.plugin import (
    ManagedModelCompatibility,
    RegisterDirectPluginRequest,
)
from yoao_protocol_v2.lifecycle import (
    GPU_HEALTH_CHALLENGE_HEADER,
    GPU_HEALTH_CHALLENGE_QUERY_PARAM,
)
from yoao_protocol_v2.version import PROTOCOL_VERSION

from app.services.plugin_installation_observation import (
    PluginObservationRejected,
    compute_observed_direct_capability_digest,
    derive_direct_plugin_observation,
    precheck_direct_plugin_endpoint,
)
from app.services.plugin_precheck_token import (
    PrecheckTokenError,
    compute_capability_digest,
    issue_precheck_observation_token,
    verify_precheck_observation_token,
)


def _mock_setup_payload(*, include_eval: bool = True) -> dict:
    return {
        "protocol_version": PROTOCOL_VERSION,
        "plugin_identity": {"plugin_id": "demo.direct", "version": "1.0.0"},
        "runtime_info": {"device": "cpu"},
        "models": [
            {
                "id": "yolo",
                "task": "detect",
                "is_interactive": False,
                "supported_prompts": ["none"],
                "supported_inputs": ["full_image"],
                "supported_geometric_outputs": ["bbox"],
                "resource_profile": {"device": "cpu"},
            }
        ],
        "pool_topology": {"default": {"cap": 1}},
        "managed_model_compatibility": [
            {
                "framework": "ultralytics",
                "format": "onnx",
                "runtime_device": "cpu",
            }
        ],
        "managed_evaluation": include_eval,
        "asset_manifest_sha256": None,
    }


def _mock_health_payload(*, boot_id: str = "boot-1") -> dict:
    return {
        "ready": True,
        "compute": {
            "configured_device": "cpu",
            "effective_device": "cpu",
            "cpu_fallback_supported": False,
        },
        "pool_topology": {"default": {"cap": 1}},
        "residency": {
            "state": "unloaded",
            "gpu_loaded": False,
            "active_requests": 0,
            "builders": 0,
            "borrowers": 0,
            "draining": False,
            "evictable": False,
            "generation": None,
            "pools": {"default": {"resident": False, "device": None, "provider": None}},
            "boot_id": boot_id,
            "lifecycle_gate": "legacy",
            "control_epoch": None,
            "identity": None,
        },
    }


@pytest.mark.asyncio
async def test_precheck_uses_real_challenge_echo_and_allows_subset_approval() -> None:
    observed_challenges: list[tuple[str | None, str | None]] = []
    boot_state = {"boot_id": "boot-live-1", "echo_challenge": True}
    token_secret = "direct-plugin-live-token-0123456789abcdef"

    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.headers.get("Authorization") != f"Bearer {token_secret}":
                self.send_response(401)
                self.end_headers()
                return
            if self.path.startswith("/health"):
                hdr_c = self.headers.get(GPU_HEALTH_CHALLENGE_HEADER)
                q_c = None
                if "?" in self.path:
                    for pair in self.path.split("?", 1)[1].split("&"):
                        if pair.startswith(f"{GPU_HEALTH_CHALLENGE_QUERY_PARAM}="):
                            q_c = pair.split("=", 1)[1]
                observed_challenges.append((hdr_c, q_c))
                body = json.dumps(
                    _mock_health_payload(boot_id=boot_state["boot_id"])
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                if boot_state["echo_challenge"] and hdr_c:
                    self.send_header(GPU_HEALTH_CHALLENGE_HEADER, hdr_c)
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/setup":
                body = json.dumps(_mock_setup_payload(include_eval=True)).encode(
                    "utf-8"
                )
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def log_message(self, format: str, *args) -> None:
            return None

    server = HTTPServer(("127.0.0.1", 0), _Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    actor_id = uuid4()
    url = f"http://127.0.0.1:{port}"
    try:
        from yoao_inference.host_guard import InferenceHostDenied

        with pytest.raises(InferenceHostDenied):
            await precheck_direct_plugin_endpoint(
                normalized_url=url,
                auth_token=token_secret,
                private_host_allowlist=[],
                loopback_host_allowlist=[],
                actor_id=actor_id,
                project_id=None,
                policy_revision="pol-v1",
            )
        assert observed_challenges == []

        precheck = await precheck_direct_plugin_endpoint(
            normalized_url=url,
            auth_token=token_secret,
            private_host_allowlist=[],
            loopback_host_allowlist=["127.0.0.1"],
            actor_id=actor_id,
            project_id=None,
            policy_revision="pol-v1",
        )
        assert observed_challenges
        hdr_c, q_c = observed_challenges[-1]
        assert hdr_c is not None and hdr_c == q_c
        assert precheck["managed_evaluation_supported"] is True
        assert len(precheck["managed_model_compatibility"]) == 1

        subset_req = RegisterDirectPluginRequest(
            name="demo",
            url=url,
            auth_token=token_secret,
            approved_managed_model_compatibility=[],
            approved_managed_evaluation=False,
        )
        setup_live = _mock_setup_payload(include_eval=True)
        health_live = _mock_health_payload(boot_id="boot-live-1")
        challenge = "a" * 64
        health_live["_yoao_gpu_health_challenge_echo"] = challenge
        derived = derive_direct_plugin_observation(
            subset_req,
            endpoint=url,
            challenge=challenge,
            healthy=True,
            health=health_live,
            setup=setup_live,
        )
        full_digest, _, _, _ = compute_observed_direct_capability_digest(
            derived["manifest"], setup_live
        )
        assert full_digest == precheck["capability_digest"]
        assert "managed_evaluation" not in derived["manifest"]["capabilities"]
        assert derived["manifest"]["managed_model_compatibility"] == []

        from yoao_inference.plugin_credential_crypto import plugin_token_sha256

        claims = verify_precheck_observation_token(
            precheck["observation_token"],
            actor_id=actor_id,
            project_id=None,
            normalized_url=url,
            auth_token_sha256=plugin_token_sha256(token_secret),
            policy_revision="pol-v1",
            plugin_id="demo.direct",
            plugin_version="1.0.0",
            boot_id="boot-live-1",
            capability_digest=full_digest,
        )
        assert claims.boot_id == "boot-live-1"

        boot_state["echo_challenge"] = False
        with pytest.raises(PluginObservationRejected):
            await precheck_direct_plugin_endpoint(
                normalized_url=url,
                auth_token=token_secret,
                private_host_allowlist=[],
                loopback_host_allowlist=["127.0.0.1"],
                actor_id=actor_id,
                project_id=None,
                policy_revision="pol-v1",
            )
    finally:
        server.shutdown()
        server.server_close()


def test_precheck_observation_token_rejects_drift_and_expiry() -> None:
    actor = uuid4()
    now = int(time.time())
    cap = compute_capability_digest(
        device="cpu",
        models=[{"id": "yolo", "task": "detect"}],
        pools={"default": {"cap": 1}},
        managed_model_compatibility=[
            ManagedModelCompatibility(
                framework="ultralytics",
                format="onnx",
                runtime_device="cpu",
            ).model_dump(mode="json")
        ],
        managed_evaluation_supported=True,
        asset_manifest_sha256=None,
    )
    tok, _ = issue_precheck_observation_token(
        actor_id=actor,
        project_id=None,
        normalized_url="https://infer.internal:8000",
        auth_token_sha256="a" * 64,
        policy_revision="v1",
        plugin_id="demo.direct",
        plugin_version="1.0.0",
        boot_id="boot-1",
        capability_digest=cap,
        ttl_seconds=120,
        now=now,
        secret_key="test-secret-key",
    )
    for field, val in (
        ("normalized_url", "https://other.internal:8000"),
        ("boot_id", "boot-2"),
        ("policy_revision", "v2"),
        ("capability_digest", "f" * 64),
    ):
        kwargs = dict(
            actor_id=actor,
            project_id=None,
            normalized_url="https://infer.internal:8000",
            auth_token_sha256="a" * 64,
            policy_revision="v1",
            plugin_id="demo.direct",
            plugin_version="1.0.0",
            boot_id="boot-1",
            capability_digest=cap,
            now=now + 10,
            secret_key="test-secret-key",
        )
        kwargs[field] = val
        with pytest.raises(PrecheckTokenError) as exc:
            verify_precheck_observation_token(tok, **kwargs)
        assert field in exc.value.diff

    with pytest.raises(PrecheckTokenError, match="expired"):
        verify_precheck_observation_token(
            tok,
            actor_id=actor,
            project_id=None,
            normalized_url="https://infer.internal:8000",
            auth_token_sha256="a" * 64,
            policy_revision="v1",
            plugin_id="demo.direct",
            plugin_version="1.0.0",
            boot_id="boot-1",
            capability_digest=cap,
            now=now + 500,
            secret_key="test-secret-key",
        )
