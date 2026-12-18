from __future__ import annotations

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import threading
from types import SimpleNamespace
from uuid import uuid4

from fastapi import FastAPI, HTTPException
import httpx
import pytest
from yoao_inference.gpu.settings import (
    GPUArbiterMode,
    GPUAuthoritySettings,
    parse_gpu_resources,
)
from yoao_inference.host_guard import InferenceHostDenied
from yoao_protocol_v2.lifecycle import GPU_HEALTH_CHALLENGE_HEADER
from yoao_protocol_v2.version import PROTOCOL_VERSION

from app.api.v1 import admin_ml_integrations
from app.db.enums import UserRole
from app.deps import get_current_user, get_db
from app.schemas.ml_backend import MLBackendRegistryUpdate
from app.services.plugin_installation_observation import inspect_inference_address


def _start_mock_server(handler_cls: type[BaseHTTPRequestHandler]):
    server = HTTPServer(("127.0.0.1", 0), handler_cls)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, port


def _compatible_setup(
    *, include_d1_identity: bool = False, device: str = "cpu"
) -> dict:
    payload: dict = {
        "protocol_version": PROTOCOL_VERSION,
        "runtime_info": {"device": device},
        "models": [
            {
                "id": "yolo11s",
                "display_name": "YOLO11s",
                "task": "detect",
                "is_interactive": False,
                "supported_prompts": ["none"],
                "supported_inputs": ["full_image"],
                "supported_geometric_outputs": ["bbox"],
                "resource_profile": {"device": "gpu" if device == "cuda" else "cpu"},
            }
        ],
    }
    if include_d1_identity:
        payload["plugin_identity"] = {"plugin_id": "demo.direct", "version": "1.2.3"}
        payload["pool_topology"] = {"default": {"cap": 1}}
        payload["managed_model_compatibility"] = [
            {
                "framework": "ultralytics",
                "format": "onnx",
                "runtime_device": device,
            }
        ]
        payload["managed_evaluation"] = True
    return payload


def _compatible_health(
    *,
    device: str = "cpu",
    gpu_uuid: str | None = None,
    include_d1_residency: bool = False,
) -> dict:
    payload: dict = {
        "ok": True,
        "ready": True,
        "model_version": "1.2.3",
        "compute": {
            "configured_device": device,
            "effective_device": device,
            "cpu_fallback_supported": False,
        },
    }
    if gpu_uuid is not None:
        payload["gpu_info"] = {
            "device_uuid": gpu_uuid,
            "name": "Mock GPU",
            "total_memory_mb": 24576,
        }
    if include_d1_residency:
        payload["pool_topology"] = {"default": {"cap": 1}}
        payload["residency"] = {
            "state": "unloaded",
            "gpu_loaded": False,
            "active_requests": 0,
            "builders": 0,
            "borrowers": 0,
            "draining": False,
            "evictable": False,
            "generation": None,
            "pools": {"default": {"resident": False, "device": None, "provider": None}},
            "boot_id": "boot-live-1",
            "lifecycle_gate": "legacy",
            "control_epoch": None,
            "identity": None,
        }
    return payload


@pytest.mark.asyncio
async def test_address_only_lan_inspect_discovers_unauthenticated_external_backend() -> (
    None
):
    hits: list[tuple[str, str | None]] = []

    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            hits.append((self.path.split("?", 1)[0], self.headers.get("Authorization")))
            if self.path.startswith("/health"):
                body = json.dumps(_compatible_health()).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/setup":
                body = json.dumps(_compatible_setup()).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def log_message(self, format: str, *args) -> None:
            return None

    server, port = _start_mock_server(_Handler)
    try:
        with pytest.raises(InferenceHostDenied):
            await inspect_inference_address(
                raw_address=f"127.0.0.1:{port}",
                effective_security_profile="strict",
            )
        assert hits == []

        result = await inspect_inference_address(
            raw_address=f"127.0.0.1:{port}",
            effective_security_profile="lan",
        )
        assert result["status"] == "ready"
        assert result["normalized_url"] == f"http://127.0.0.1:{port}"
        assert result["registration_mode"] == "external_backend"
        assert result["requires_auth"] is False
        assert result["strict_auth_required"] is False
        assert result["suggested_name"] == "YOLO11s"
        assert result["version"] == "1.2.3"
        assert result["device"] == "cpu"
        assert len(result["models"]) == 1
        assert result["models"][0]["id"] == "yolo11s"
        assert hits == [("/health", None), ("/setup", None)]
    finally:
        server.shutdown()
        server.server_close()


@pytest.mark.asyncio
async def test_auth_required_and_auth_failed_never_fall_back_to_anonymous() -> None:
    expected_token = "direct-plugin-live-token-0123456789abcdef"
    observed_auth_headers: list[str | None] = []

    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            auth = self.headers.get("Authorization")
            observed_auth_headers.append(auth)
            if auth != f"Bearer {expected_token}":
                self.send_response(401)
                self.end_headers()
                return
            if self.path.startswith("/health"):
                body = json.dumps(_compatible_health(include_d1_residency=True)).encode(
                    "utf-8"
                )
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                challenge = self.headers.get(GPU_HEALTH_CHALLENGE_HEADER)
                if challenge:
                    self.send_header(GPU_HEALTH_CHALLENGE_HEADER, challenge)
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/setup":
                body = json.dumps(_compatible_setup(include_d1_identity=True)).encode(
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

    server, port = _start_mock_server(_Handler)
    try:
        unauth = await inspect_inference_address(
            raw_address=f"127.0.0.1:{port}",
            effective_security_profile="lan",
        )
        assert unauth["status"] == "auth_required"
        assert unauth["status_code"] == 401
        assert observed_auth_headers == [None]

        observed_auth_headers.clear()
        wrong = await inspect_inference_address(
            raw_address=f"127.0.0.1:{port}",
            auth_token="wrong-token-value",
            effective_security_profile="lan",
        )
        assert wrong["status"] == "auth_failed"
        assert wrong["status_code"] == 401
        assert observed_auth_headers == ["Bearer wrong-token-value"]

        ok = await inspect_inference_address(
            raw_address=f"127.0.0.1:{port}",
            auth_token=expected_token,
            effective_security_profile="lan",
        )
        assert ok["status"] == "ready"
        assert ok["registration_mode"] == "direct_plugin"
        assert ok["plugin_id"] == "demo.direct"
        assert ok["version"] == "1.2.3"
    finally:
        server.shutdown()
        server.server_close()


@pytest.mark.asyncio
async def test_incompatible_endpoint_reports_missing_capabilities_and_gpu_collision_blocks() -> (
    None
):
    mode = {"kind": "empty"}

    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path.startswith("/health"):
                if mode["kind"] == "empty":
                    body = json.dumps({"ok": True}).encode("utf-8")
                else:
                    body = json.dumps(
                        _compatible_health(
                            device="cuda",
                            gpu_uuid="GPU-11111111-2222-3333-4444-555555555555",
                        )
                    ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/setup":
                if mode["kind"] == "empty":
                    body = json.dumps({}).encode("utf-8")
                else:
                    body = json.dumps(_compatible_setup(device="cuda")).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def log_message(self, format: str, *args) -> None:
            return None

    server, port = _start_mock_server(_Handler)
    try:
        incompatible = await inspect_inference_address(
            raw_address=f"127.0.0.1:{port}",
            effective_security_profile="lan",
        )
        assert incompatible["status"] == "incompatible"
        assert len(incompatible["missing_capabilities"]) >= 1

        mode["kind"] = "gpu_collision"
        resources, errors = parse_gpu_resources(
            json.dumps(
                {
                    "node-1/GPU-11111111-2222-3333-4444-555555555555": {
                        "node_id": "node-1",
                        "physical_device_token": "GPU-11111111-2222-3333-4444-555555555555",
                        "allocatable_mb": 20000,
                    }
                }
            )
        )
        assert not errors
        gpu_cfg = GPUAuthoritySettings(
            gpu_arbiter_mode=GPUArbiterMode.ENFORCE,
            gpu_arbiter_resources=resources,
        )
        collision = await inspect_inference_address(
            raw_address=f"127.0.0.1:{port}",
            effective_security_profile="lan",
            gpu_config=gpu_cfg,
        )
        assert collision["status"] == "gpu_collision"
        assert collision["status_code"] == 409
    finally:
        server.shutdown()
        server.server_close()


@pytest.mark.asyncio
async def test_metadata_hard_blocked_in_lan_mode_and_url_rebind_rejected() -> None:
    for blocked in (
        "169.254.169.254:80",
        "100.100.100.200:80",
        "http://[fe80::1]:8080",
        "http://[::ffff:169.254.169.254]:8080",
    ):
        with pytest.raises(InferenceHostDenied):
            await inspect_inference_address(
                raw_address=blocked,
                effective_security_profile="lan",
            )
        with pytest.raises(ValueError):
            MLBackendRegistryUpdate(url=blocked)


@pytest.mark.asyncio
async def test_non_super_admin_cannot_access_probe_or_connect_routes() -> None:
    app = FastAPI()
    app.include_router(
        admin_ml_integrations.router, prefix="/api/v1/admin/ml-integrations"
    )

    async def _fake_db():
        yield SimpleNamespace()

    app.dependency_overrides[get_db] = _fake_db

    for role in (UserRole.PROJECT_ADMIN, UserRole.ANNOTATOR):
        app.dependency_overrides[get_current_user] = lambda r=role: SimpleNamespace(
            id=uuid4(), role=r
        )
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
        ) as client:
            for path, body in (
                (
                    "/api/v1/admin/ml-integrations/probe",
                    {"url": "http://127.0.0.1:9999"},
                ),
                (
                    "/api/v1/admin/ml-integrations/connect/inspect",
                    {"address": "127.0.0.1:9999"},
                ),
                (
                    "/api/v1/admin/ml-integrations/connect",
                    {"address": "127.0.0.1:9999"},
                ),
                (f"/api/v1/admin/ml-integrations/registry/{uuid4()}/disconnect", {}),
            ):
                resp = await client.post(path, json=body)
                assert resp.status_code == 403, (
                    f"{role} should get 403 on {path}, got {resp.status_code}"
                )


@pytest.mark.asyncio
async def test_connect_rejects_strict_anonymous_and_duplicate_url(monkeypatch) -> None:
    monkeypatch.setattr(
        admin_ml_integrations,
        "get_effective_inference_security_profile",
        lambda: "strict",
    )

    async def _allowlists(_db):
        return (["192.168.1.100"], [])

    async def _timeout(_db, _key):
        return 5.0

    async def _ready_inspect(**_kwargs):
        return {
            "status": "ready",
            "normalized_url": "http://192.168.1.100:8080",
            "latency_ms": 12,
            "status_code": 200,
            "message": None,
            "registration_mode": "external_backend",
            "requires_auth": False,
            "strict_auth_required": True,
            "effective_security_profile": "strict",
            "suggested_name": "yolo",
            "plugin_id": None,
            "version": "1.0.0",
            "device": "cpu",
            "logical_device": "cpu",
            "is_interactive": False,
            "models": [{"id": "yolo", "task": "detect"}],
            "capabilities": {"models": [{"id": "yolo", "task": "detect"}]},
            "managed_model_compatibility": [],
            "managed_evaluation_supported": False,
            "asset_manifest_sha256": None,
            "missing_capabilities": [],
        }

    monkeypatch.setattr(
        admin_ml_integrations, "get_inference_plugin_allowlists", _allowlists
    )
    monkeypatch.setattr(
        admin_ml_integrations.SystemSettingsService, "get", staticmethod(_timeout)
    )
    monkeypatch.setattr(
        admin_ml_integrations, "inspect_inference_address", _ready_inspect
    )

    req_obj = SimpleNamespace(client=None, headers={})
    admin = SimpleNamespace(id=uuid4(), role=UserRole.SUPER_ADMIN)

    with pytest.raises(HTTPException) as strict_exc:
        await admin_ml_integrations.connect_inference_service(
            admin_ml_integrations.InferenceConnectRequest(address="192.168.1.100:8080"),
            req_obj,
            db=SimpleNamespace(),
            admin=admin,
        )
    assert strict_exc.value.status_code == 422
    assert strict_exc.value.detail["error_code"] == "strict_mode_requires_auth"

    monkeypatch.setattr(
        admin_ml_integrations, "get_effective_inference_security_profile", lambda: "lan"
    )

    class _DupSvc:
        def __init__(self, _db):
            pass

        async def get_by_url(self, _url):
            return SimpleNamespace(id=uuid4(), name="existing-yolo")

    monkeypatch.setattr(admin_ml_integrations, "MLBackendService", _DupSvc)
    with pytest.raises(HTTPException) as dup_exc:
        await admin_ml_integrations.connect_inference_service(
            admin_ml_integrations.InferenceConnectRequest(address="192.168.1.100:8080"),
            req_obj,
            db=SimpleNamespace(),
            admin=admin,
        )
    assert dup_exc.value.status_code == 409
    assert dup_exc.value.detail["error_code"] == "ml_backend_url_conflict"
