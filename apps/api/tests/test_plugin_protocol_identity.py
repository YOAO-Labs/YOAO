"""Plugin protocol manifest validation and service inspection identity checks."""

from __future__ import annotations

import json
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI

from yoao.contracts.inference.plugin import (
    parse_inference_manifest,
    parse_oci_plugin_manifest,
)
from yoao.contracts.protocol_v2.routing_runtime import (
    RouteConfigurationError,
    install_backend_routing_controller,
)
from yoao.contracts.protocol_v2.version import PROTOCOL_VERSION
from app.services.plugin_installation_observation import inspect_inference_address


def _sample_health(challenge: str | None = None) -> dict:
    return {
        "ok": True,
        "ready": True,
        "model_version": "1.2.0",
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
            "pools": {
                "default": {
                    "resident": False,
                    "device": None,
                    "provider": None,
                }
            },
            "boot_id": "boot-w2-unit-001",
            "lifecycle_gate": "legacy",
            "control_epoch": None,
            "identity": None,
        },
    }


def _sample_setup() -> dict:
    return {
        "protocol_version": PROTOCOL_VERSION,
        "plugin_identity": {"plugin_id": "yoao.yolo", "version": "1.2.0"},
        "runtime_info": {"device": "cpu"},
        "pool_topology": {"default": {"cap": 1}},
        "models": [
            {
                "id": "yolo11n",
                "display_name": "YOLO11n",
                "task": "detect",
                "is_interactive": False,
                "supported_prompts": ["none"],
                "supported_inputs": ["full_image"],
                "supported_geometric_outputs": ["bbox"],
                "resource_profile": {"device": "cpu"},
            }
        ],
    }


def test_legacy_flat_manifest_and_legacy_route_env_rejected():
    flat_manifest = {
        "plugin_id": "yoao.yolo",
        "version": "1.0.0",
        "publisher": "YOAO",
        "license": "MIT",
        "capabilities": ["inference"],
        "models": [],
        "pools": {"default": {"cap": 1}},
        "resource": {"device": "cpu"},
    }
    with pytest.raises(ValueError, match="yoao-extension-manifest/v1"):
        parse_inference_manifest(flat_manifest)
    with pytest.raises(ValueError, match="yoao-extension-manifest/v1"):
        parse_oci_plugin_manifest(
            json.dumps(flat_manifest),
            artifact="ghcr.io/yoao/yolo@sha256:" + "a" * 64,
        )

    for legacy_env in (
        "ROUTE_CONTROL_TOKEN",
        "ROUTE_CONTROL_TOKEN_FILE",
        "YOAO_PLUGIN_AUTH_TOKEN_FILE",
        "AAP_ROUTE_CONTROL_TOKEN",
    ):
        app = FastAPI()
        with pytest.raises(RouteConfigurationError):
            install_backend_routing_controller(
                app,
                registry_id=uuid4(),
                environ={legacy_env: "legacy-value"},
            )


@pytest.mark.asyncio
async def test_inspect_same_service_with_and_without_auth_and_public_health_auth_setup(
    monkeypatch,
):
    from yoao.contracts.protocol_v2.lifecycle import GPU_HEALTH_CHALLENGE_HEADER

    def _mock_transport(require_setup_token: str | None):
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/health":
                ch = request.headers.get(GPU_HEALTH_CHALLENGE_HEADER)
                headers = {GPU_HEALTH_CHALLENGE_HEADER: ch} if ch else {}
                return httpx.Response(200, json=_sample_health(ch), headers=headers)
            if request.url.path == "/setup":
                if require_setup_token is not None:
                    auth = request.headers.get("authorization")
                    if auth != f"Bearer {require_setup_token}":
                        return httpx.Response(401, json={"detail": "unauthorized"})
                return httpx.Response(200, json=_sample_setup())
            return httpx.Response(404)

        return httpx.MockTransport(handler)

    monkeypatch.setattr(
        "yoao_inference.host_guard.build_pinned_http_transport",
        lambda **_kw: _mock_transport(None),
    )
    res_no_tok = await inspect_inference_address(
        raw_address="127.0.0.1:8003",
        auth_token=None,
        security_profile="default",
    )
    res_with_tok = await inspect_inference_address(
        raw_address="127.0.0.1:8003",
        auth_token="short-tok",
        security_profile="default",
    )
    assert res_no_tok["status"] == "ready"
    assert res_with_tok["status"] == "ready"
    assert res_no_tok["plugin_id"] == res_with_tok["plugin_id"] == "yoao.yolo"
    assert res_no_tok["version"] == res_with_tok["version"] == "1.2.0"
    assert res_no_tok["models"] == res_with_tok["models"]
    assert "registration_mode" not in res_no_tok

    monkeypatch.setattr(
        "yoao_inference.host_guard.build_pinned_http_transport",
        lambda **_kw: _mock_transport("expected-secret-token"),
    )
    res_auth_req = await inspect_inference_address(
        raw_address="127.0.0.1:8003",
        auth_token=None,
        security_profile="default",
    )
    assert res_auth_req["status"] == "auth_required"
    assert res_auth_req["status_code"] == 401

    res_auth_bad = await inspect_inference_address(
        raw_address="127.0.0.1:8003",
        auth_token="wrong-token",
        security_profile="default",
    )
    assert res_auth_bad["status"] == "auth_failed"
    assert res_auth_bad["status_code"] == 401

    res_auth_ok = await inspect_inference_address(
        raw_address="127.0.0.1:8003",
        auth_token="expected-secret-token",
        security_profile="default",
    )
    assert res_auth_ok["status"] == "ready"
    assert res_auth_ok["plugin_id"] == "yoao.yolo"
