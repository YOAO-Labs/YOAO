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
from yoao.contracts.protocol_v2.lifecycle import GPU_HEALTH_CHALLENGE_HEADER
from yoao.contracts.protocol_v2.version import PROTOCOL_VERSION

from app.api.v1 import admin_ml_integrations
from app.db.enums import UserRole
from app.deps import get_current_user, get_db
from app.schemas.ml_backend import MLBackendRegistryUpdate
from tests.plugin_catalog_fixtures import active_plugin_extra_params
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
async def test_address_only_inspect_discovers_unauthenticated_plugin() -> None:
    hits: list[tuple[str, str | None]] = []

    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            hits.append((self.path.split("?", 1)[0], self.headers.get("Authorization")))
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
        with pytest.raises(InferenceHostDenied):
            await inspect_inference_address(
                raw_address=f"127.0.0.1:{port}",
                security_profile="strict",
            )
        for invalid in ("", "   ", "secret\nheader", "口令"):
            rejected = await inspect_inference_address(
                raw_address=f"127.0.0.1:{port}",
                auth_token=invalid,
                security_profile="default",
            )
            assert rejected["status"] == "auth_failed"
        assert hits == []

        result = await inspect_inference_address(
            raw_address=f"127.0.0.1:{port}",
            security_profile="default",
        )
        assert result["status"] == "ready"
        assert result["normalized_url"] == f"http://127.0.0.1:{port}"
        assert "registration_mode" not in result
        assert result["security_profile"] == "default"
        assert result["requires_auth"] is False
        assert result["strict_auth_required"] is False
        assert result["plugin_id"] == "demo.direct"
        assert result["suggested_name"] == "demo.direct"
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
            security_profile="default",
        )
        assert unauth["status"] == "auth_required"
        assert unauth["status_code"] == 401
        assert observed_auth_headers == [None]

        observed_auth_headers.clear()
        wrong = await inspect_inference_address(
            raw_address=f"127.0.0.1:{port}",
            auth_token="wrong-token-value",
            security_profile="default",
        )
        assert wrong["status"] == "auth_failed"
        assert wrong["status_code"] == 401
        assert observed_auth_headers == ["Bearer wrong-token-value"]

        ok = await inspect_inference_address(
            raw_address=f"127.0.0.1:{port}",
            auth_token=expected_token,
            security_profile="default",
        )
        assert ok["status"] == "ready"
        assert "registration_mode" not in ok
        assert ok["requires_auth"] is True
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
                            include_d1_residency=True,
                        )
                    ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                challenge = self.headers.get(GPU_HEALTH_CHALLENGE_HEADER)
                if challenge and mode["kind"] != "empty":
                    self.send_header(GPU_HEALTH_CHALLENGE_HEADER, challenge)
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/setup":
                if mode["kind"] == "empty":
                    body = json.dumps({}).encode("utf-8")
                else:
                    body = json.dumps(
                        _compatible_setup(include_d1_identity=True, device="cuda")
                    ).encode("utf-8")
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
            security_profile="default",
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
            security_profile="default",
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
                security_profile="default",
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
        "get_inference_security_profile",
        lambda: "strict",
    )
    monkeypatch.setattr(
        admin_ml_integrations,
        "get_trusted_internal_networks",
        lambda: ("192.168.1.100",),
    )

    async def _timeout(_db, _key):
        return 5.0

    async def _ready_inspect(**_kwargs):
        return {
            "status": "ready",
            "normalized_url": "http://192.168.1.100:8080",
            "latency_ms": 12,
            "status_code": 200,
            "message": None,
            "requires_auth": False,
            "strict_auth_required": True,
            "security_profile": "strict",
            "suggested_name": "yolo",
            "plugin_id": "demo.direct",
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
        admin_ml_integrations, "get_inference_security_profile", lambda: "default"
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
    assert dup_exc.value.detail["resumable"] is False
    assert dup_exc.value.detail["next_step"] is None


@pytest.mark.asyncio
async def test_connection_identity_excludes_credentials_and_rejects_unverified_official(
    monkeypatch,
) -> None:
    good_token = "direct-plugin-live-token-0123456789abcdef"
    installation = uuid4()
    observed = {"plugin_id": "demo.direct", "version": "1.2.3"}
    plugin = {
        "installation_id": str(installation),
        "execution_mode": "direct",
        "manifest": observed,
    }
    for method in ("none", "token"):
        existing = SimpleNamespace(auth_method=method, extra_params={"plugin": plugin})
        assert admin_ml_integrations._static_target_identity_matches(
            existing=existing, inspected=observed
        ) == (True, installation)
        assert admin_ml_integrations._static_target_identity_matches(
            existing=existing,
            inspected={**observed, "version": "2.0"},
        ) == (False, None)

    monkeypatch.setattr(
        admin_ml_integrations,
        "get_inference_security_profile",
        lambda: "default",
    )
    monkeypatch.setattr(
        admin_ml_integrations,
        "get_trusted_internal_networks",
        lambda: (),
    )

    async def _timeout(_db, _key):
        return 5.0

    async def _ready_direct_inspect(**_kwargs):
        return {
            "status": "ready",
            "normalized_url": "http://192.168.1.100:8080",
            "latency_ms": 8,
            "status_code": 200,
            "message": None,
            "requires_auth": True,
            "strict_auth_required": False,
            "security_profile": "default",
            "suggested_name": "demo-direct",
            "plugin_id": "demo.direct",
            "version": "1.2.3",
            "device": "cpu",
            "logical_device": "cpu",
            "is_interactive": False,
            "models": [{"id": "yolo11s", "task": "detect"}],
            "capabilities": {"models": [{"id": "yolo11s", "task": "detect"}]},
            "managed_model_compatibility": [],
            "managed_evaluation_supported": False,
            "asset_manifest_sha256": None,
            "missing_capabilities": [],
        }

    monkeypatch.setattr(
        admin_ml_integrations.SystemSettingsService, "get", staticmethod(_timeout)
    )
    monkeypatch.setattr(
        admin_ml_integrations, "inspect_inference_address", _ready_direct_inspect
    )

    with pytest.raises(HTTPException) as official_exc:
        await admin_ml_integrations.connect_inference_service(
            admin_ml_integrations.InferenceConnectRequest(
                address="192.168.1.100:8080",
                auth_token=good_token,
                source_tier="official",
            ),
            SimpleNamespace(client=None, headers={}),
            db=SimpleNamespace(),
            admin=SimpleNamespace(id=uuid4(), role=UserRole.SUPER_ADMIN),
        )
    assert official_exc.value.status_code == 422
    assert official_exc.value.detail["error_code"] == "unverified_official_source_tier"


@pytest.mark.asyncio
@pytest.mark.parametrize("upstream_status", [401, 403])
async def test_connect_upstream_401_and_403_return_422_service_auth_error_never_401(
    monkeypatch, upstream_status: int
) -> None:
    expected_token = "service-bearer-token-0123456789abcdef"
    observed_auth_headers: list[str | None] = []

    class _AuthHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            auth = self.headers.get("Authorization")
            observed_auth_headers.append(auth)
            if auth != f"Bearer {expected_token}":
                self.send_response(upstream_status)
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

    monkeypatch.setattr(
        admin_ml_integrations,
        "get_inference_security_profile",
        lambda: "default",
    )
    monkeypatch.setattr(
        admin_ml_integrations,
        "get_trusted_internal_networks",
        lambda: (),
    )

    async def _timeout(_db, _key):
        return 5.0

    monkeypatch.setattr(
        admin_ml_integrations.SystemSettingsService, "get", staticmethod(_timeout)
    )

    server, port = _start_mock_server(_AuthHandler)
    req_obj = SimpleNamespace(client=None, headers={})
    admin = SimpleNamespace(id=uuid4(), role=UserRole.SUPER_ADMIN)
    try:
        with pytest.raises(HTTPException) as missing_exc:
            await admin_ml_integrations.connect_inference_service(
                admin_ml_integrations.InferenceConnectRequest(
                    address=f"127.0.0.1:{port}"
                ),
                req_obj,
                db=SimpleNamespace(),
                admin=admin,
            )
        assert missing_exc.value.status_code == 422
        assert missing_exc.value.detail["error_code"] == "inference_auth_required"
        assert missing_exc.value.detail["upstream_status_code"] == upstream_status
        assert observed_auth_headers == [None]

        observed_auth_headers.clear()
        with pytest.raises(HTTPException) as wrong_exc:
            await admin_ml_integrations.connect_inference_service(
                admin_ml_integrations.InferenceConnectRequest(
                    address=f"127.0.0.1:{port}",
                    auth_token="wrong-plugin-token",
                ),
                req_obj,
                db=SimpleNamespace(),
                admin=admin,
            )
        assert wrong_exc.value.status_code == 422
        assert wrong_exc.value.detail["error_code"] == "inference_auth_failed"
        assert wrong_exc.value.detail["upstream_status_code"] == upstream_status
        assert observed_auth_headers == ["Bearer wrong-plugin-token"]

        observed_auth_headers.clear()
        inspected = await inspect_inference_address(
            raw_address=f"127.0.0.1:{port}",
            auth_token=expected_token,
            security_profile="default",
        )
        assert inspected["status"] == "ready"
        assert observed_auth_headers == [
            f"Bearer {expected_token}",
            f"Bearer {expected_token}",
        ]
    finally:
        server.shutdown()
        server.server_close()


@pytest.mark.asyncio
async def test_redirect_bypass_ipv6_mapped_and_container_loopback_vs_host_diagnostics(
    monkeypatch,
) -> None:
    import socket
    import yoao_inference.host_guard as host_guard

    redirect_hits = []

    class _RedirectHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            redirect_hits.append(self.path.split("?", 1)[0])
            self.send_response(302)
            self.send_header("Location", "http://169.254.169.254/latest/meta-data/")
            self.end_headers()

        def log_message(self, format: str, *args) -> None:
            return None

    server, port = _start_mock_server(_RedirectHandler)
    try:
        with pytest.raises(InferenceHostDenied):
            await inspect_inference_address(
                raw_address=f"127.0.0.1:{port}",
                security_profile="default",
            )
        assert len(redirect_hits) == 1
    finally:
        server.shutdown()
        server.server_close()

    for dangerous in (
        "http://[::ffff:0:169.254.169.254]:8080",
        "http://[64:ff9b::a9fe:a9fe]:8080",
        "http://[2002:a9fe:a9fe::1]:8080",
    ):
        with pytest.raises(InferenceHostDenied):
            await inspect_inference_address(
                raw_address=dangerous,
                security_profile="default",
            )
        with pytest.raises(ValueError):
            MLBackendRegistryUpdate(url=dangerous)

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    closed_port = sock.getsockname()[1]
    sock.close()

    monkeypatch.setattr(host_guard, "is_running_in_container", lambda: True)
    in_container = await inspect_inference_address(
        raw_address=f"127.0.0.1:{closed_port}",
        security_profile="default",
        timeout_seconds=1.0,
    )
    assert in_container["status"] == "unreachable"
    assert "容器" in (in_container["message"] or "")
    assert "宿主机" in (in_container["message"] or "")

    monkeypatch.setattr(host_guard, "is_running_in_container", lambda: False)
    on_host = await inspect_inference_address(
        raw_address=f"127.0.0.1:{closed_port}",
        security_profile="default",
        timeout_seconds=1.0,
    )
    assert on_host["status"] == "unreachable"
    assert "容器" not in (on_host["message"] or "")


@pytest.mark.asyncio
async def test_db_connect_binds_project_pool_recovers_partial_failure_deduplicates_retry_and_blocks_rebind(
    httpx_client,
    db_session,
    super_admin,
    project_admin,
    monkeypatch,
) -> None:
    from sqlalchemy import func, select
    from app.config import settings
    from app.db.models.ml_backend_pool import MLBackendServicePool
    from app.db.models.ml_backend_registry import (
        MLBackendRegistry,
        ProjectMLBackendPool,
    )
    from app.deps import PLUGIN_DEPLOYER_ROLE, get_current_user
    from app.main import app
    from tests.factory import create_project

    admin_user, admin_token = super_admin
    pm_user, _pm_token = project_admin
    project = await create_project(db_session, owner_id=admin_user.id)
    other_project = await create_project(db_session, owner_id=pm_user.id)

    setup = {**_compatible_setup(include_d1_identity=True), "registry_id": str(uuid4())}
    from app.services import (
        inference_health_observation,
        plugin_installation_observation,
    )
    from yoao_inference.backend_transport import GPU_HEALTH_CHALLENGE_ECHO_MARKER
    from yoao.contracts.protocol_v2.lifecycle import GPU_HEALTH_CHALLENGE_QUERY_PARAM

    monkeypatch.setattr(settings, "plugin_security_profile", "default")
    monkeypatch.setattr(settings, "inference_health_observation_url", None)

    expected_token = "external-bearer-secret-0123456789abcdef"

    class _LiveExternalHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.headers.get("Authorization") != f"Bearer {expected_token}":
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
                body = json.dumps(setup).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def log_message(self, format: str, *args) -> None:
            return None

    class _LiveLocalHealthObservationClient:
        def __init__(self, _db, backend) -> None:
            self._url = getattr(backend, "url", None) or normalized_url
            self._setup_payload: dict | None = None

        async def health_meta(self, *, gpu_health_challenge: str | None = None):
            headers = {"Authorization": f"Bearer {expected_token}"}
            params = {}
            if gpu_health_challenge:
                headers[GPU_HEALTH_CHALLENGE_HEADER] = gpu_health_challenge
                params[GPU_HEALTH_CHALLENGE_QUERY_PARAM] = gpu_health_challenge
            async with httpx.AsyncClient(trust_env=False) as client:
                h_resp = await client.get(
                    f"{self._url}/health", params=params, headers=headers
                )
                if h_resp.status_code != 200:
                    return False, None
                health = h_resp.json()
                echoed = h_resp.headers.get(GPU_HEALTH_CHALLENGE_HEADER)
                if gpu_health_challenge and echoed == gpu_health_challenge:
                    health = {**health, GPU_HEALTH_CHALLENGE_ECHO_MARKER: echoed}
                s_resp = await client.get(
                    f"{self._url}/setup",
                    headers={"Authorization": f"Bearer {expected_token}"},
                )
                self._setup_payload = (
                    s_resp.json() if s_resp.status_code == 200 else None
                )
                return True, health

        async def setup(self):
            if self._setup_payload is None:
                raise RuntimeError("setup unavailable")
            return self._setup_payload

    monkeypatch.setattr(
        inference_health_observation,
        "HealthObservationClient",
        _LiveLocalHealthObservationClient,
    )
    monkeypatch.setattr(
        plugin_installation_observation,
        "HealthObservationClient",
        _LiveLocalHealthObservationClient,
    )
    server, port = _start_mock_server(_LiveExternalHandler)
    normalized_url = f"http://127.0.0.1:{port}"
    auth_headers = {"Authorization": f"Bearer {admin_token}"}
    try:
        auth = {"auth_token": expected_token}
        for path, data in (
            ("connect", {"address": normalized_url}),
            ("plugins/direct", {"url": normalized_url, "name": "unbound"}),
        ):
            rejected = await httpx_client.post(
                f"/api/v1/admin/ml-integrations/{path}",
                headers=auth_headers,
                json={**data, **auth},
            )
            assert rejected.status_code == 422, rejected.text
            assert "已绑定" in rejected.json()["detail"]["message"]
        assert (
            await db_session.scalar(
                select(MLBackendRegistry.id).where(
                    MLBackendRegistry.url == normalized_url
                )
            )
            is None
        )
        del setup["registry_id"]

        async def reject_activation(*args, **kwargs):
            raise ValueError("activation conflict")

        with monkeypatch.context() as fault:
            from app.services.inference_topology_data import InferenceTopologyData

            fault.setattr(
                InferenceTopologyData, "command_plugin_installation", reject_activation
            )
            failed = await httpx_client.post(
                "/api/v1/admin/ml-integrations/connect",
                headers=auth_headers,
                json={"address": normalized_url, **auth},
            )
            assert failed.status_code == 409, failed.text
        assert (
            await db_session.scalar(
                select(MLBackendRegistry.id).where(
                    MLBackendRegistry.url == normalized_url
                )
            )
            is None
        )

        missing_proj = await httpx_client.post(
            "/api/v1/admin/ml-integrations/connect",
            headers=auth_headers,
            json={
                "address": f"127.0.0.1:{port}",
                "auth_token": expected_token,
                "project_id": str(uuid4()),
            },
        )
        assert missing_proj.status_code == 404, missing_proj.text
        count_after_404 = await db_session.scalar(
            select(func.count())
            .select_from(MLBackendRegistry)
            .where(MLBackendRegistry.url == normalized_url)
        )
        assert count_after_404 == 0

        app.dependency_overrides[get_current_user] = lambda: SimpleNamespace(
            id=pm_user.id, role=UserRole.PROJECT_ADMIN
        )
        try:
            denied_resp = await httpx_client.post(
                "/api/v1/admin/ml-integrations/connect",
                json={
                    "address": f"127.0.0.1:{port}",
                    "auth_token": expected_token,
                    "project_id": str(project.id),
                },
            )
            assert denied_resp.status_code == 403
        finally:
            app.dependency_overrides.pop(get_current_user, None)

        from app.db.models.project_member import ProjectMember

        non_manager_admin = SimpleNamespace(id=pm_user.id, role=UserRole.PROJECT_ADMIN)
        with pytest.raises(HTTPException) as non_member_exc:
            await admin_ml_integrations._verify_project_bind_access(
                db_session, non_manager_admin, project.id
            )
        assert non_member_exc.value.status_code == 404

        db_session.add(
            ProjectMember(
                project_id=project.id,
                user_id=pm_user.id,
                role="annotator",
            )
        )
        await db_session.flush()
        with pytest.raises(HTTPException) as perm_exc:
            await admin_ml_integrations._verify_project_bind_access(
                db_session, non_manager_admin, project.id
            )
        assert perm_exc.value.status_code == 403
        await admin_ml_integrations._verify_project_bind_access(
            db_session,
            SimpleNamespace(id=uuid4(), role=PLUGIN_DEPLOYER_ROLE),
            other_project.id,
        )

        real_set_pool_enabled = admin_ml_integrations.MLBackendService.set_pool_enabled
        fail_once = {"should_fail": True}

        async def _flaky_set_pool_enabled(
            self, project_id, pool_id, enabled, **overrides
        ):
            if fail_once["should_fail"]:
                fail_once["should_fail"] = False
                raise RuntimeError("simulated transient bind failure")
            return await real_set_pool_enabled(
                self, project_id, pool_id, enabled, **overrides
            )

        monkeypatch.setattr(
            admin_ml_integrations.MLBackendService,
            "set_pool_enabled",
            _flaky_set_pool_enabled,
        )

        partial_resp = await httpx_client.post(
            "/api/v1/admin/ml-integrations/connect",
            headers=auth_headers,
            json={
                "address": f"127.0.0.1:{port}",
                "auth_token": expected_token,
                "project_id": str(project.id),
            },
        )
        assert partial_resp.status_code == 201, partial_resp.text
        partial_body = partial_resp.json()
        assert partial_body["project_enabled"] is False
        assert partial_body["reused_existing"] is False
        assert partial_body["next_step"] == "bind_project"
        assert "simulated transient bind failure" in (partial_body["bind_error"] or "")
        reg_id = partial_body["registry_id"]
        pool_id = partial_body["pool_id"]
        assert reg_id and pool_id

        inspect_resp = await httpx_client.post(
            "/api/v1/admin/ml-integrations/connect/inspect",
            headers=auth_headers,
            json={"address": f"127.0.0.1:{port}", "auth_token": expected_token},
        )
        assert inspect_resp.status_code == 200, inspect_resp.text
        inspect_body = inspect_resp.json()
        assert inspect_body["existing_backend_id"] == reg_id
        assert inspect_body["existing_pool_id"] == pool_id
        assert inspect_body["existing_pool_enabled"] is True
        assert inspect_body["existing_resumable"] is True

        retry_resp = await httpx_client.post(
            "/api/v1/admin/ml-integrations/connect",
            headers=auth_headers,
            json={
                "address": f"127.0.0.1:{port}",
                "auth_token": expected_token,
                "project_id": str(project.id),
            },
        )
        assert retry_resp.status_code == 201, retry_resp.text
        retry_body = retry_resp.json()
        assert retry_body["registry_id"] == reg_id
        assert retry_body["pool_id"] == pool_id
        assert retry_body["reused_existing"] is True
        assert retry_body["project_enabled"] is True
        assert retry_body["next_step"] == "ready"
        assert retry_body["bind_error"] is None

        total_rows = await db_session.scalar(
            select(func.count())
            .select_from(MLBackendRegistry)
            .where(MLBackendRegistry.url == normalized_url)
        )
        assert total_rows == 1
        assoc = (
            await db_session.execute(
                select(ProjectMLBackendPool).where(
                    ProjectMLBackendPool.project_id == project.id,
                    ProjectMLBackendPool.pool_id == pool_id,
                )
            )
        ).scalar_one()
        assert assoc.enabled is True
        pool_row = await db_session.get(MLBackendServicePool, pool_id)
        assert pool_row is not None and pool_row.enabled is True

        conflict_resp = await httpx_client.post(
            "/api/v1/admin/ml-integrations/connect",
            headers=auth_headers,
            json={
                "address": f"127.0.0.1:{port}",
                "name": "conflicting-different-service-name",
                "auth_token": expected_token,
                "project_id": str(other_project.id),
            },
        )
        assert conflict_resp.status_code == 409, conflict_resp.text
        conflict_detail = conflict_resp.json()["detail"]
        assert conflict_detail["error_code"] == "ml_backend_url_conflict"
        assert conflict_detail["existing_registry_id"] == reg_id
        assert conflict_detail["existing_pool_id"] == pool_id
        assert conflict_detail["resumable"] is True
        assert conflict_detail["next_step"] == "bind_project"

        resume_other_resp = await httpx_client.post(
            "/api/v1/admin/ml-integrations/connect",
            headers=auth_headers,
            json={
                "address": f"127.0.0.1:{port}",
                "name": "conflicting-different-service-name",
                "auth_token": expected_token,
                "project_id": str(other_project.id),
                "resume_registry_id": reg_id,
            },
        )
        assert resume_other_resp.status_code == 201, resume_other_resp.text
        assert resume_other_resp.json()["reused_existing"] is True
        assert resume_other_resp.json()["project_enabled"] is True

        monkeypatch.setattr(settings, "plugin_security_profile", "strict")
        rebind_resp = await httpx_client.put(
            f"/api/v1/admin/ml-integrations/registry/{reg_id}",
            headers=auth_headers,
            json={"url": f"http://127.0.0.1:{port + 1}"},
        )
        assert rebind_resp.status_code == 422, rebind_resp.text
        assert (
            rebind_resp.json()["detail"]["error_code"]
            == "plugin_installation_host_denied"
        )

        downgrade_resp = await httpx_client.put(
            f"/api/v1/admin/ml-integrations/registry/{reg_id}",
            headers=auth_headers,
            json={"auth_method": "none"},
        )
        assert downgrade_resp.status_code == 422, downgrade_resp.text
        assert (
            downgrade_resp.json()["detail"]["error_code"] == "strict_mode_requires_auth"
        )

        disconnect_resp = await httpx_client.post(
            f"/api/v1/admin/ml-integrations/registry/{reg_id}/disconnect",
            headers=auth_headers,
            json={},
        )
        assert disconnect_resp.status_code == 409, disconnect_resp.text
        assert (
            disconnect_resp.json()["detail"]["error_code"]
            == "plugin_installation_owner_required"
        )

        pool_row.enabled = False
        await db_session.flush()

        monkeypatch.setattr(settings, "plugin_security_profile", "default")
        disabled_pool_conflict = await httpx_client.post(
            "/api/v1/admin/ml-integrations/connect",
            headers=auth_headers,
            json={
                "address": f"127.0.0.1:{port}",
                "name": "another-conflicting-name",
                "auth_token": expected_token,
                "project_id": str(other_project.id),
            },
        )
        assert disabled_pool_conflict.status_code == 409, disabled_pool_conflict.text
        disabled_detail = disabled_pool_conflict.json()["detail"]
        assert disabled_detail["error_code"] == "ml_backend_url_conflict"
        assert disabled_detail["resumable"] is True
        assert disabled_detail["next_step"] == "check_health_then_bind"

        official_resp = await httpx_client.post(
            "/api/v1/admin/ml-integrations/connect",
            headers=auth_headers,
            json={
                "address": f"127.0.0.1:{port}",
                "auth_token": expected_token,
                "source_tier": "official",
            },
        )
        assert official_resp.status_code == 422, official_resp.text
        assert (
            official_resp.json()["detail"]["error_code"]
            == "unverified_official_source_tier"
        )

        async with httpx.AsyncClient() as probe_alive:
            still_up = await probe_alive.get(
                f"{normalized_url}/health",
                headers={"Authorization": f"Bearer {expected_token}"},
            )
            assert still_up.status_code == 200
    finally:
        server.shutdown()
        server.server_close()


@pytest.mark.asyncio
async def test_db_enforce_routing_and_quiescence_sql_across_anonymous_bearer_and_direct_plugin(
    db_session,
    super_admin,
) -> None:
    """Direct and external services never receive managed route authority."""
    from datetime import UTC, datetime
    import hashlib
    from sqlalchemy import text
    from yoao_inference.pool_capability import (
        canonicalize_capability,
        capability_fingerprint,
    )
    from yoao.contracts.inference.routing import (
        ROUTING_DATA_PROTOCOL,
        ROUTING_QUIESCENCE_RESULT_PROTOCOL,
        decode_routing_quiescence_result,
        make_routing_quiescence_request,
    )
    from yoao.contracts.protocol_v2.routing import ROUTE_ADMISSION_HEADER
    from app.db.models.ml_backend_pool import (
        MLBackendPoolMember,
        MLBackendServicePool,
    )
    from app.db.models.ml_backend_registry import (
        MLBackendRegistry,
        ProjectMLBackendPool,
    )
    from tests.factory import create_project

    admin_user, _ = super_admin
    project = await create_project(db_session, owner_id=admin_user.id)
    caps = canonicalize_capability({"models": [{"id": "yolo11s", "task": "detect"}]})
    fp = capability_fingerprint(caps)

    async def _step(action: str, arguments: dict) -> dict:
        raw = await db_session.scalar(
            text(
                "SELECT yoao_inference_routing_v1.routing_step("
                "CAST(:action AS text), CAST(:arguments AS text))"
            ),
            {
                "action": action,
                "arguments": json.dumps(
                    arguments,
                    ensure_ascii=False,
                    allow_nan=False,
                    sort_keys=True,
                    separators=(",", ":"),
                ),
            },
        )
        return json.loads(raw) if isinstance(raw, (str, bytes)) else dict(raw)

    async def _query_quiescence(reg_id):
        req = make_routing_quiescence_request(reg_id)
        facts = await _step("quiescence", {"registry_id": str(reg_id)})
        assert facts["schema"] == ROUTING_DATA_PROTOCOL
        base = {
            "schema": ROUTING_QUIESCENCE_RESULT_PROTOCOL,
            "request_id": str(req.request_id),
            "registry_id": str(reg_id),
            "status": facts["status"],
        }
        if facts["status"] == "ok":
            payload = {
                **base,
                "reason": None,
                "control_id": facts["control_id"],
                "topology": facts["topology"],
                "active_scopes": facts["active_scopes"],
                "uncertain_scopes": facts["uncertain_scopes"],
                "continuity": facts["continuity"],
            }
        else:
            payload = {
                **base,
                "reason": facts["reason"],
                "control_id": facts.get("control_id"),
                "topology": None,
                "active_scopes": None,
                "uncertain_scopes": None,
                "continuity": None,
            }
        return decode_routing_quiescence_result(req, payload)

    async def _seed_backend_with_pool(
        *,
        name: str,
        auth_method: str,
        auth_token: str | None,
        extra_params: dict,
    ):
        reg = MLBackendRegistry(
            id=uuid4(),
            name=name,
            url=f"http://127.0.0.1:{50000 + len(name) * 7 + uuid4().int % 8000}",
            state="connected",
            is_interactive=False,
            auth_method=auth_method,
            auth_token=auth_token,
            auth_revision=0,
            extra_params=extra_params,
            health_meta={"capabilities": caps},
            source="manual",
            last_checked_at=datetime.now(UTC),
        )
        db_session.add(reg)
        await db_session.flush()
        pool = MLBackendServicePool(
            id=uuid4(),
            name=f"pool-{name}",
            enabled=True,
            routing_policy="smooth_weighted_round_robin",
            legacy_instance_id=reg.id,
            routing_generation=1,
            capability_snapshot=caps,
            capability_fingerprint=fp,
        )
        db_session.add(pool)
        await db_session.flush()
        member = MLBackendPoolMember(
            id=uuid4(),
            pool_id=pool.id,
            registry_id=reg.id,
            traffic_state="active",
            weight=1,
        )
        db_session.add(member)
        db_session.add(
            ProjectMLBackendPool(project_id=project.id, pool_id=pool.id, enabled=True)
        )
        await db_session.flush()
        return reg, pool, member

    async def _reserve_and_begin(pool, reg, *, owner: str):
        snap = await _step(
            "admission_snapshot",
            {
                "pool_id": str(pool.id),
                "registry_id": None,
                "project_id": str(project.id),
                "mode": "enforce",
                "required_instance_id": None,
                "health_max_age_seconds": 90,
            },
        )
        assert snap["status"] == "ok", snap
        scope_id = uuid4()
        cmd_sha = hashlib.sha256(f"{owner}:{scope_id}".encode("utf-8")).hexdigest()
        reserved = await _step(
            "reserve_scope",
            {
                "snapshot": snap["snapshot"],
                "candidate_ids": [str(reg.id)],
                "scope_id": str(scope_id),
                "command_sha256": cmd_sha,
                "owner": owner,
                "operation": "predict",
                "ttl_ms": 120_000,
            },
        )
        assert reserved["status"] == "ok", reserved
        scope = reserved["scope"]
        attempt_id = uuid4()
        captured = await _step(
            "capture_transport_subject",
            {
                "parent_kind": "scope",
                "parent_id": scope["id"],
                "capability": scope["capability"],
                "attempt_id": str(attempt_id),
                "transport_identity": {
                    "url": reg.url,
                    "auth_method": reg.auth_method,
                    "auth_token": reg.auth_token,
                    "gpu_resource_id": None,
                    "extra_params": reg.extra_params,
                },
            },
        )
        assert captured["status"] == "ok", captured
        opened = await _step(
            "open_transport_subject",
            {
                "parent_kind": "scope",
                "parent_id": scope["id"],
                "attempt_id": str(attempt_id),
                "subject": captured["subject"],
            },
        )
        assert opened["status"] == "ok", opened
        begun = await _step(
            "begin_attempt",
            {
                "scope_id": scope["id"],
                "capability": scope["capability"],
                "attempt_id": str(attempt_id),
                "method": "POST",
                "path": "/predict",
                "transport_identity": opened["transport_identity"],
            },
        )
        return scope, attempt_id, begun

    for label, auth_method, auth_token in (
        ("anon-ext", "none", None),
        ("bearer-ext", "token", "plain-external-bearer-token-0123456789"),
        ("anon-direct", "none", None),
        ("bearer-direct", "token", "native-secret"),
    ):
        reg, pool, member = await _seed_backend_with_pool(
            name=label,
            auth_method=auth_method,
            auth_token=auth_token,
            extra_params={"connection_mode": "external_backend", "max_concurrency": 2},
        )
        if label.endswith("-direct"):
            reg.extra_params = {
                "plugin": {
                    "execution_mode": "direct",
                    "status": "active",
                    "installation_id": str(reg.id),
                    "manifest": {
                        "plugin_id": "demo.direct",
                        "version": "1.0",
                        "execution_mode": "direct",
                        "protocol_version": "yoao-inference/v2",
                    },
                    "resource": {"logical_device": "cpu"},
                },
                "plugin_lifecycle": {
                    "activation": {
                        "endpoint": reg.url,
                        "boot_id": "native-1",
                        "control_epoch": None,
                    }
                },
            }
            reg.health_meta = {
                "capabilities": caps,
                "residency": {"boot_id": "native-1"},
            }
            await db_session.flush()
            control = await _step(
                "prepare_epoch",
                {"control_id": str(uuid4()), "registry_id": str(reg.id)},
            )
            assert (
                control["status"] == "rejected"
                and control["reason"] == "backend_not_ready"
            )
        scope, attempt_id, begun = await _reserve_and_begin(
            pool, reg, owner=f"test:{label}"
        )
        assert begun["status"] == "ok", (label, begun)
        assert begun["headers"] == {}, "plain external must never forge control proof"

        q_active = await _query_quiescence(reg.id)
        assert q_active.status == "rejected"
        assert q_active.reason == "member_not_draining"

        member.traffic_state = "draining"
        await db_session.flush()
        q_inflight = await _query_quiescence(reg.id)
        assert q_inflight.status == "rejected"
        assert q_inflight.reason == "member_not_quiescent"

        settled = await _step(
            "settle_attempt",
            {
                "scope_id": scope["id"],
                "capability": scope["capability"],
                "attempt_id": str(attempt_id),
                "kind": "response",
                "status_code": 200,
                "reason": None,
            },
        )
        assert settled["status"] == "ok", settled
        closed = await _step(
            "close_scope",
            {
                "scope_id": scope["id"],
                "capability": scope["capability"],
                "outcome": "success",
            },
        )
        assert closed["status"] == "ok", closed

        q_drained = await _query_quiescence(reg.id)
        assert q_drained.status == "ok"
        assert q_drained.continuity == "unverified"
        assert q_drained.active_scopes == 0
        assert q_drained.uncertain_scopes == 0

        member.traffic_state = "active"
        await db_session.flush()
        unbegun_snap = await _step(
            "admission_snapshot",
            {
                "pool_id": str(pool.id),
                "registry_id": None,
                "project_id": str(project.id),
                "mode": "enforce",
                "required_instance_id": None,
                "health_max_age_seconds": 90,
            },
        )
        pending_scope_id = uuid4()
        pending_reserved = await _step(
            "reserve_scope",
            {
                "snapshot": unbegun_snap["snapshot"],
                "candidate_ids": [str(reg.id)],
                "scope_id": str(pending_scope_id),
                "command_sha256": hashlib.sha256(
                    f"pending:{pending_scope_id}".encode("utf-8")
                ).hexdigest(),
                "owner": f"test:pending:{label}",
                "operation": "predict",
                "ttl_ms": 120_000,
            },
        )
        assert pending_reserved["status"] == "ok"
        member.traffic_state = "draining"
        await db_session.flush()
        q_pending = await _query_quiescence(reg.id)
        assert q_pending.status == "rejected"
        assert q_pending.reason == "member_not_quiescent"
        await _step(
            "close_scope",
            {
                "scope_id": pending_reserved["scope"]["id"],
                "capability": pending_reserved["scope"]["capability"],
                "outcome": "cancel",
            },
        )
        q_after_cancel = await _query_quiescence(reg.id)
        assert q_after_cancel.status == "ok"
        assert q_after_cancel.continuity == "unverified"

    managed_token = "managed-plugin-control-token-0123456789abcdef"
    managed_reg, managed_pool, managed_member = await _seed_backend_with_pool(
        name="managed-ctrl",
        auth_method="token",
        auth_token=managed_token,
        extra_params={
            "plugin": {
                "installation_id": str(uuid4()),
                "execution_mode": "uv_venv",
                "status": "active",
            }
        },
    )

    pre_scope, _pre_attempt, pre_begin = await _reserve_and_begin(
        managed_pool, managed_reg, owner="test:managed-pre"
    )
    assert pre_begin["status"] == "rejected"
    assert pre_begin["reason"] == "continuity_unverified"
    await _step(
        "close_scope",
        {
            "scope_id": pre_scope["id"],
            "capability": pre_scope["capability"],
            "outcome": "cancel",
        },
    )

    managed_member.traffic_state = "draining"
    await db_session.flush()
    q_unbound = await _query_quiescence(managed_reg.id)
    assert q_unbound.status == "rejected"
    assert q_unbound.reason == "continuity_unverified"
    managed_member.traffic_state = "active"
    await db_session.flush()

    control_id = uuid4()
    prepared = await _step(
        "prepare_epoch",
        {"control_id": str(control_id), "registry_id": str(managed_reg.id)},
    )
    assert prepared["status"] == "ok", prepared
    finished = await _step(
        "finish_epoch",
        {
            "control_id": str(control_id),
            "reply": {
                "schema": "aap-backend-route-control-reply/v1",
                "command_id": str(control_id),
                "registry_id": str(managed_reg.id),
                "authority_epoch": prepared["new_epoch"],
                "backend_incarnation": str(uuid4()),
                "challenge": prepared["challenge"],
                "phase": "bound",
                "active_requests": 0,
            },
        },
    )
    assert finished["status"] == "ok", finished

    post_scope, post_attempt, post_begin = await _reserve_and_begin(
        managed_pool, managed_reg, owner="test:managed-post"
    )
    assert post_begin["status"] == "ok", post_begin
    assert ROUTE_ADMISSION_HEADER in {k.lower() for k in post_begin["headers"]}

    managed_member.traffic_state = "draining"
    await db_session.flush()
    q_managed_inflight = await _query_quiescence(managed_reg.id)
    assert q_managed_inflight.status == "rejected"
    assert q_managed_inflight.reason == "member_not_quiescent"

    await _step(
        "settle_attempt",
        {
            "scope_id": post_scope["id"],
            "capability": post_scope["capability"],
            "attempt_id": str(post_attempt),
            "kind": "response",
            "status_code": 200,
            "reason": None,
        },
    )
    await _step(
        "close_scope",
        {
            "scope_id": post_scope["id"],
            "capability": post_scope["capability"],
            "outcome": "success",
        },
    )
    q_managed_drained = await _query_quiescence(managed_reg.id)
    assert q_managed_drained.status == "ok"
    assert q_managed_drained.continuity == "ready"
    assert q_managed_drained.active_scopes == 0
    assert q_managed_drained.uncertain_scopes == 0


@pytest.mark.asyncio
async def test_direct_connect_probe_failure_never_resumable_and_asset_manifest_mismatch_classified(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """R9: Failed live probe must never be overridden to resumable=True; asset_manifest_sha256/device drift classified as identity_mismatch; live-verified name difference classified as name_conflict."""
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, MagicMock

    from fastapi import HTTPException

    from app.api.v1 import admin_ml_integrations as integrations_api

    inst_id = uuid4()
    reg_id = uuid4()
    pool_id = uuid4()
    token = "direct-secret-token"
    asset_sha_v1 = "a" * 64
    asset_sha_v2 = "b" * 64

    existing_reg = SimpleNamespace(
        id=reg_id,
        name="ExistingDirectOCR",
        url="http://10.0.0.50:8080",
        auth_method="token",
        state="connected",
        extra_params={
            "plugin": {
                "installation_id": str(inst_id),
                "execution_mode": "direct",
                "manifest": {
                    "plugin_id": "rapidocr",
                    "version": "1.0.0",
                    "execution_mode": "direct",
                    "asset_manifest_sha256": asset_sha_v1,
                    "resource": {"device": "cpu"},
                    "models": [{"id": "ocr-v4"}],
                },
            },
        },
    )
    existing_pool = SimpleNamespace(id=pool_id, enabled=True)
    existing_inst = SimpleNamespace(
        registry_id=reg_id,
        installation=SimpleNamespace(installation_id=inst_id, status="active"),
    )

    fake_db = MagicMock()
    fake_db.scalar = AsyncMock(return_value=None)
    fake_db.commit = AsyncMock()
    fake_db.rollback = AsyncMock()

    fake_topology = SimpleNamespace(
        pool_for_registry=AsyncMock(return_value=existing_pool),
        get_plugin_installation=AsyncMock(return_value=existing_inst),
    )

    inspected_base = {
        "status": "ready",
        "normalized_url": "http://10.0.0.50:8080",
        "plugin_id": "rapidocr",
        "version": "1.0.0",
        "device": "cpu",
        "asset_manifest_sha256": asset_sha_v1,
        "models": [{"id": "ocr-v4"}],
        "suggested_name": "DifferentNameOCR",
    }

    monkeypatch.setattr(
        integrations_api,
        "InferenceTopologyData",
        lambda _db: fake_topology,
    )
    monkeypatch.setattr(
        integrations_api,
        "MLBackendService",
        lambda _db: SimpleNamespace(get_by_url=AsyncMock(return_value=existing_reg)),
    )
    monkeypatch.setattr(
        integrations_api,
        "get_inference_security_profile",
        lambda: "default",
    )
    monkeypatch.setattr(
        integrations_api,
        "get_trusted_internal_networks",
        lambda: (),
    )
    monkeypatch.setattr(
        integrations_api.SystemSettingsService,
        "get",
        AsyncMock(return_value=10.0),
    )
    monkeypatch.setattr(
        integrations_api,
        "inspect_inference_address",
        AsyncMock(return_value=dict(inspected_base)),
    )

    admin_actor = SimpleNamespace(
        id=uuid4(),
        role="super_admin",
        username="admin",
        is_active=True,
    )

    monkeypatch.setattr(
        "app.services.plugin_installation_observation.probe_plugin_installation",
        AsyncMock(return_value=SimpleNamespace(healthy=False, matches_manifest=False)),
    )
    with pytest.raises(HTTPException) as exc_probe:
        await integrations_api.connect_inference_service(
            integrations_api.InferenceConnectRequest(
                address="http://10.0.0.50:8080",
                auth_token=token,
                name="ExistingDirectOCR",
            ),
            request=MagicMock(),
            db=fake_db,
            admin=admin_actor,
        )
    assert exc_probe.value.status_code == 409
    assert exc_probe.value.detail["resumable"] is False
    assert exc_probe.value.detail["conflict_reason"] == "probe_mismatch"

    monkeypatch.setattr(
        integrations_api,
        "inspect_inference_address",
        AsyncMock(
            return_value={
                **inspected_base,
                "asset_manifest_sha256": asset_sha_v2,
            }
        ),
    )
    with pytest.raises(HTTPException) as exc_asset:
        await integrations_api.connect_inference_service(
            integrations_api.InferenceConnectRequest(
                address="http://10.0.0.50:8080",
                auth_token=token,
                name="ExistingDirectOCR",
            ),
            request=MagicMock(),
            db=fake_db,
            admin=admin_actor,
        )
    assert exc_asset.value.status_code == 409
    assert exc_asset.value.detail["resumable"] is False
    assert exc_asset.value.detail["conflict_reason"] == "identity_mismatch"

    monkeypatch.setattr(
        integrations_api,
        "inspect_inference_address",
        AsyncMock(return_value=dict(inspected_base)),
    )
    monkeypatch.setattr(
        "app.services.plugin_installation_observation.probe_plugin_installation",
        AsyncMock(return_value=SimpleNamespace(healthy=True, matches_manifest=True)),
    )
    with pytest.raises(HTTPException) as exc_name:
        await integrations_api.connect_inference_service(
            integrations_api.InferenceConnectRequest(
                address="http://10.0.0.50:8080",
                auth_token=token,
                name="DifferentNameOCR",
            ),
            request=MagicMock(),
            db=fake_db,
            admin=admin_actor,
        )
    assert exc_name.value.status_code == 409
    assert exc_name.value.detail["resumable"] is True
    assert exc_name.value.detail["conflict_reason"] == "name_conflict"


@pytest.mark.asyncio
async def test_personal_direct_connect_uses_plugin_lifecycle_and_legacy_disconnect_drains(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Personal-edition direct connect does not batch-bind projects; disconnect immediately revokes availability."""
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, MagicMock

    from app.api.v1 import admin_ml_integrations as integrations_api
    from app.config import settings
    from app.services.inference_project_availability import (
        is_registry_available_for_project,
    )

    reg_id = uuid4()
    pool_id = uuid4()
    inst_id = uuid4()
    set_pool_calls: list = []

    class _RecordingMLBackendService:
        def __init__(self, _db):
            pass

        async def get_by_url(self, _url):
            return None

        async def set_pool_enabled(self, *args, **kwargs):
            set_pool_calls.append((args, kwargs))

    pool_state = SimpleNamespace(
        id=pool_id,
        enabled=True,
        legacy_instance_id=reg_id,
    )
    member_state = SimpleNamespace(registry_id=reg_id, traffic_state="active")
    reg_facts = SimpleNamespace(
        id=reg_id,
        name="PersonalYOLO",
        url="http://127.0.0.1:18123",
        state="connected",
        extra_params=active_plugin_extra_params(),
        health_meta={
            "capabilities": {
                "models": [
                    {
                        "id": "yolo11s",
                        "task": "detect",
                        "supported_inputs": ["full_image"],
                    }
                ]
            }
        },
        error_message=None,
    )

    class _FakeTopology:
        def __init__(self, _db):
            pass

        async def pool_for_registry(self, _rid):
            return pool_state

        async def registry_facts(self, _rid):
            return reg_facts

        async def pool_members(self, _pid):
            return [member_state]

        async def drain_member(self, _pid, _rid):
            member_state.traffic_state = "draining"
            return member_state

        async def patch_pool(self, _pid, patch):
            if "enabled" in patch:
                pool_state.enabled = bool(patch["enabled"])
            return pool_state

    async def _fake_register_observed_direct(direct_req, evidence, request, db, admin):
        return SimpleNamespace(
            registry_id=reg_id,
            installation=SimpleNamespace(installation_id=inst_id),
        )

    monkeypatch.setattr(settings, "yoao_edition", "personal")
    monkeypatch.setattr(settings, "yoao_runtime", "desktop")
    monkeypatch.setattr(
        integrations_api, "get_inference_security_profile", lambda: "default"
    )
    monkeypatch.setattr(integrations_api, "get_trusted_internal_networks", lambda: ())
    monkeypatch.setattr(
        integrations_api.SystemSettingsService, "get", AsyncMock(return_value=10.0)
    )
    monkeypatch.setattr(
        integrations_api,
        "inspect_inference_address",
        AsyncMock(
            return_value={
                "status": "ready",
                "normalized_url": "http://127.0.0.1:18123",
                "suggested_name": "PersonalYOLO",
                "version": "1.2.3",
                "device": "cpu",
                "models": [{"id": "yolo11s", "task": "detect"}],
                "is_interactive": False,
                "evidence": {
                    "endpoint": "http://127.0.0.1:18123",
                    "boot_id": "boot-personal-1",
                    "manifest": {"display_name": "PersonalYOLO"},
                    "resource": {"logical_device": "cpu"},
                },
            }
        ),
    )
    monkeypatch.setattr(
        "app.api.v1.admin_plugin_installations.register_observed_direct",
        _fake_register_observed_direct,
    )
    monkeypatch.setattr(
        "app.api.v1.admin_plugin_installations.require_ready_direct",
        lambda *_a, **_kw: None,
    )
    monkeypatch.setattr(
        integrations_api, "MLBackendService", _RecordingMLBackendService
    )
    monkeypatch.setattr(integrations_api, "InferenceTopologyData", _FakeTopology)
    monkeypatch.setattr(integrations_api.AuditService, "log", AsyncMock())

    fake_db = MagicMock()
    fake_db.commit = AsyncMock()
    admin_actor = SimpleNamespace(
        id=uuid4(),
        role=UserRole.SUPER_ADMIN,
        email="local@yoao.personal",
        name="本地用户",
    )

    resp = await integrations_api.connect_inference_service(
        integrations_api.InferenceConnectRequest(address="127.0.0.1:18123"),
        request=MagicMock(),
        db=fake_db,
        admin=admin_actor,
    )
    assert resp.registry_id == reg_id
    assert resp.pool_id == pool_id
    assert resp.project_id is None
    assert resp.project_enabled is False
    assert set_pool_calls == []

    assert (
        is_registry_available_for_project(
            association_enabled=None,
            pool_enabled=pool_state.enabled,
            traffic_state=member_state.traffic_state,
            project_data_type="image",
            health_meta=reg_facts.health_meta,
            extra_params=reg_facts.extra_params,
            error_message=reg_facts.error_message,
        )
        is True
    )
    assert (
        is_registry_available_for_project(
            association_enabled=None,
            pool_enabled=pool_state.enabled,
            traffic_state=member_state.traffic_state,
            project_data_type="point_cloud",
            health_meta=reg_facts.health_meta,
            extra_params=reg_facts.extra_params,
            error_message=reg_facts.error_message,
        )
        is False
    )

    with pytest.raises(HTTPException) as exc:
        await integrations_api.disconnect_registry(
            reg_id, request=MagicMock(), db=fake_db, admin=admin_actor
        )
    assert exc.value.detail["error_code"] == "plugin_installation_owner_required"
    assert member_state.traffic_state == "active"

    reg_facts.extra_params = None
    disc = await integrations_api.disconnect_registry(
        reg_id, request=MagicMock(), db=fake_db, admin=admin_actor
    )
    assert disc.disconnected is True
    assert disc.traffic_state == "draining"
    assert disc.pool_enabled is False
    assert (
        is_registry_available_for_project(
            association_enabled=None,
            pool_enabled=pool_state.enabled,
            traffic_state=member_state.traffic_state,
            project_data_type="image",
            health_meta=reg_facts.health_meta,
            extra_params=reg_facts.extra_params,
            error_message=reg_facts.error_message,
        )
        is False
    )


def test_legacy_registration_paths_are_absent():
    from app.main import app

    paths = app.openapi()["paths"]
    assert "/api/v1/admin/ml-integrations/runtime-hints" not in paths
    for path in (
        "/api/v1/admin/ml-integrations/registry",
        "/api/v1/projects/{project_id}/ml-backends",
    ):
        assert "post" not in paths.get(path, {})
    assert "post" in paths["/api/v1/admin/ml-integrations/connect"]


@pytest.mark.asyncio
async def test_observation_and_catalog_only_use_active_plugins(monkeypatch):
    from unittest.mock import AsyncMock
    from yoao.contracts.inference.topology import freeze_json
    from app.services.capability_instances import load_capability_instances
    from app.services.inference_topology_data import InferenceTopologyData

    legacy, plugin = [
        SimpleNamespace(
            id=uuid4(),
            name=name,
            url=f"http://{name}.test",
            source="manual",
            extra_params=freeze_json(extra),
            error_message=None,
            state="connected",
            health_meta=freeze_json({"capabilities": {"models": [{"id": name}]}}),
        )
        for name, extra in (("legacy", None), ("plugin", active_plugin_extra_params()))
    ]
    monkeypatch.setattr(
        InferenceTopologyData,
        "registry_catalog",
        AsyncMock(return_value=[legacy, plugin]),
    )
    control = AsyncMock()
    control.health_meta.return_value = (True, {"ok": True})
    control.setup.return_value = SimpleNamespace(setup={})
    monkeypatch.setattr(
        admin_ml_integrations, "backend_control_service", lambda db: control
    )
    db = AsyncMock()
    observed = await admin_ml_integrations.observe_backends(db=db)
    assert [target.url for target in observed.targets] == [plugin.url]
    control.health_meta.assert_awaited_once_with(plugin.id)
    control.setup.assert_awaited_once_with(plugin.id)
    instances = await load_capability_instances(
        db, operation_context_factory=AsyncMock()
    )
    assert [entry["models"][0]["id"] for entry in instances] == ["plugin"]
    with pytest.raises(HTTPException) as exc:
        await admin_ml_integrations.smoke_test_backend(
            admin_ml_integrations.SmokeTestRequest(url=legacy.url), request=None, db=db
        )
    assert exc.value.status_code == 409
