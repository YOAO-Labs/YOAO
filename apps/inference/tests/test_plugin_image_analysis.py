"""Image analysis uses the model dispatch boundary, never the read-only RPC route."""

from __future__ import annotations

import asyncio
import json
import uuid
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from yoao.contracts.inference.backend_control import (
    BACKEND_CONTROL_PROTOCOL,
    BackendControlRequest,
    backend_control_reply_bytes,
    backend_control_request_bytes,
    decode_backend_control_reply,
)
from yoao.contracts.inference.backend_endpoint import (
    BackendEndpointBinding,
    make_backend_endpoint_subject,
)
from yoao.contracts.inference.master_key import (
    INFERENCE_KEY_FILE_ENV_VAR,
    generate_master_key,
)
from yoao.contracts.inference.plugin_assets import PluginAssetDescriptor
from yoao.contracts.inference.routing import (
    ROUTING_RESULT_PROTOCOL,
    RoutingResult,
    routing_command_sha256,
)
from yoao.contracts.plugin.ui import (
    PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
    PluginUiManifestV1,
)
from yoao.contracts.protocol_v2.lifecycle import (
    GPU_ADMISSION_TOKEN_HEADER,
    GPU_GENERATION_HEADER,
    AdmissionScope,
)
from yoao.contracts.protocol_v2.routing import ROUTE_ADMISSION_HEADER

from yoao_inference import backend_transport
from yoao_inference.backend_control_manager import BackendControlManager
from yoao_inference.backend_endpoint import BackendEndpointManager
from yoao_inference.gpu.backend_dispatch import BackendGPUDispatchContextFactory
from yoao_inference.gpu.contracts import GPUDispatchGrant, GPUDispatchOutcome
from yoao_inference.gpu.settings import (
    GPUArbiterMode,
    GPUAuthoritySettings,
    GPUResourceSettings,
)
from yoao_inference.owner_transport import RoutingBackendControlRequestContextFactory
from yoao_inference.plugin_credential_crypto import encrypt_plugin_token

SHA = "a" * 64
RESOURCE = "node/GPU-a"
CHANNEL = "http://127.0.0.1:18940/inference-inputs/AbCdEfGhIjKlMnOpQrStUv1234"


def _ui_manifest() -> PluginUiManifestV1:
    return PluginUiManifestV1.model_validate(
        {
            "panels": [
                {
                    "id": "heatmap-inspector",
                    "title": "Attribution Lens",
                    "renderer": "webview",
                    "contexts": ["annotate:image", "review:image"],
                    "methods": [],
                    "initial_method": None,
                    "sandbox": {
                        "entry": "panel.worker.js",
                        "sha256": SHA,
                        "size_bytes": 512,
                        "targets": ["web"],
                        "bridge_version": "1.1",
                        "required_capabilities": [
                            "image.analyze_read_only",
                            "overlay.heatmap_2d",
                        ],
                        "data_source": "backend_rpc",
                        "allowed_actions": ["analyze_image"],
                    },
                    "image_analysis": {
                        "protocol": PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
                        "method": "analyze_heatmap",
                        "output_types": ["heatmap_2d"],
                        "models": [
                            {
                                "model_id": "classifier-r50",
                                "output_types": ["heatmap_2d"],
                                "target_groups": [
                                    {
                                        "key": "target_class",
                                        "label": "类别",
                                        "required": True,
                                        "default": "cat",
                                        "options": [
                                            {"value": "cat", "label": "猫"},
                                            {"value": "dog", "label": "狗"},
                                        ],
                                    }
                                ],
                            }
                        ],
                    },
                }
            ],
            "rpc_methods": [
                {
                    "name": "analyze_heatmap",
                    "read_only": True,
                    "output_kind": "image_analysis_heatmap",
                    "analysis_protocol": PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
                    "timeout_ms": 15_000,
                }
            ],
        }
    )


def _payload(task_id):
    return {
        "protocol": PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
        "panel_id": "heatmap-inspector",
        "method": "analyze_heatmap",
        "context": "review:image",
        "task_id": task_id,
        "image": {
            "url": CHANNEL,
            "width": 400,
            "height": 200,
            "version": "b" * 64 + ":r1",
        },
        "model_id": "classifier-r50",
        "target": {"target_class": "cat"},
        "params": {},
    }


def _result(task_id):
    return {
        "protocol": PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
        "task_id": task_id,
        "image_version": "b" * 64 + ":r1",
        "model_id": "classifier-r50",
        "output_type": "heatmap_2d",
        "target": {"target_class": "cat"},
        "heatmap": {
            "width": 2,
            "height": 2,
            "encoding": "float_list",
            "values": [0.0, 0.25, 0.75, 1.0],
            "value_range": [0.0, 1.0],
            "transform": {
                "source_width": 400,
                "source_height": 200,
                "input_width": 224,
                "input_height": 224,
                "scale_x": 0.56,
                "scale_y": 0.56,
                "pad": {"left": 0, "top": 56, "right": 0, "bottom": 56},
            },
        },
    }


class AnalysisOwner:
    """In-memory ports for Native snapshots, route authority, GPU signer and HTTP."""

    def __init__(self, *, token):
        self.gpu = True
        self.token = token
        self.registry = uuid.uuid4()
        self.request_id = uuid.uuid4()
        self.binding = BackendEndpointBinding(
            kind="scope",
            scope_id=uuid.uuid4(),
            control_id=None,
            attempt_id=self.request_id,
            capability="d" * 64,
        )
        self.payload = _payload(str(uuid.uuid4()))
        self.result = _result(self.payload["task_id"])
        self.variants = {"size": "default"}
        self.grants = []
        self.requests = []
        self.actions = []
        self.settlements = []
        self.authorized = True
        self.scope_owner = "backend-control:plugin_image_analysis"
        self.enforce = True
        self.manager = SimpleNamespace(health_max_age_seconds=90)
        self.response_status = 200
        self.send_error = None

    async def open_subject(self, subject, registry_id, request_id, purpose, authority):
        assert subject == "v1.AAAA" and purpose == "execution"
        assert registry_id == self.registry and request_id == self.request_id
        selection = {"model_id": "classifier-r50", "variants": {"size": "default"}}
        descriptor = PluginAssetDescriptor(
            schema_version=1,
            plugin_id="yoao.analysis",
            plugin_version="1.0.0",
            asset_manifest_sha256=SHA,
            artifact=None,
            selections=[dict(selection, asset_free=True, assets=[])],
        )
        manifest = {
            "plugin_id": descriptor.plugin_id,
            "version": descriptor.plugin_version,
            "publisher": "YOAO",
            "license": "MIT",
            "execution_mode": "uv_venv",
            "entrypoint": ["python", "server.py"],
            "lockfile_sha256": SHA,
            "capabilities": ["inference"],
            "models": [
                {
                    "id": selection["model_id"],
                    "task": "classify",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image"],
                    "supported_geometric_outputs": [],
                }
            ],
            "pools": {"models": {"cap": 1}},
            "resource": {
                "device": "cuda" if self.gpu else "cpu",
                "memory_mb": 512,
                "gpu_memory_mb": 1024 if self.gpu else 0,
            },
            "asset_manifest_sha256": SHA,
            "ui": _ui_manifest().model_dump(mode="json"),
        }
        plugin = {
            "installation_id": str(registry_id),
            "execution_mode": "uv_venv",
            "status": "active",
            "revision": 2,
            "resource": {
                "gpu_resource_id": RESOURCE,
                "logical_device": "cuda:0",
                "physical_gpu_uuid": "GPU-a",
            }
            if self.gpu
            else {"logical_device": "cpu"},
            "manifest": manifest,
        }
        return json.dumps(
            {
                "schema": "aap-inference-backend-endpoint-snapshot/v1",
                "request_id": str(request_id),
                "registry_id": str(registry_id),
                "purpose": purpose,
                "authority": authority.model_dump(mode="json"),
                "endpoint_sha256": SHA,
                "url": "https://remote.example.test"
                if self.gpu
                else "http://127.0.0.1:9101",
                "auth_method": "token" if self.gpu else "none",
                "auth_token": self.token if self.gpu else None,
                "auth_revision": 1,
                "gpu_resource_id": RESOURCE if self.gpu else None,
                "vram_budget_mb": 1024 if self.gpu else None,
                "eviction_priority": 0,
                "extra_params": {
                    "plugin": plugin,
                    "plugin_lifecycle": {"activation": {"boot_id": "boot"}},
                },
                "plugin_asset_approval": {
                    "revision": 1,
                    "decision": {
                        "expected_revision": 0,
                        "expected_installation_revision": 2,
                        "descriptor": descriptor.model_dump(mode="json"),
                        "descriptor_sha256": descriptor.sha256(),
                        "approved": [selection],
                        "inventory": [],
                        "runtime_instance_id": "boot",
                    },
                },
            }
        )

    @asynccontextmanager
    async def transaction(self):
        yield self

    async def step(self, operation, args):
        if operation == "shadow_snapshot":
            return {"backends": []}
        assert operation == "rollout_read" and args == {"resource_id": RESOURCE}
        return {
            "snapshot": {
                "resource_id": RESOURCE,
                "state": "enforcing",
                "effective_mode": "enforce",
                "target_mode": "enforce",
                "transition_id": None,
                "last_transition_id": None,
                "blocker_reason": None,
                "revision": 1,
            }
        }

    @asynccontextmanager
    async def admit(self, request):
        assert request.request_id == self.request_id
        assert request.backend_id == str(self.registry)
        assert request.gpu_resource_id == RESOURCE
        assert request.scope == AdmissionScope.PREDICT
        grant = GPUDispatchGrant(generation="2", admission_token="admission")
        self.grants.append(grant)
        yield grant

    @asynccontextmanager
    async def transport_subject_issuer(self, **kwargs):
        assert kwargs["parent_id"] == self.binding.scope_id
        assert kwargs["attempt_id"] == self.request_id
        yield "transport-subject"

    def _reply(self, command, result):
        return RoutingResult(
            schema=ROUTING_RESULT_PROTOCOL,
            request_id=command.request_id,
            command_sha256=routing_command_sha256(command),
            operation=command.operation,
            state="committed",
            result=result,
        )

    async def begin_model(self, command, *, binding, **kwargs):
        assert command.body.path == "/plugin-image-analysis/analyze_heatmap"
        assert command.body.attempt_id == self.request_id
        assert binding["check_approval"] is True
        assert binding["model_variants"] == self.variants
        self.actions.append("prepare")
        return self._reply(
            command,
            {
                "attempt_id": self.request_id,
                "scope": {
                    "id": self.binding.scope_id,
                    "pool_id": None,
                    "registry_id": self.registry,
                    "project_id": None,
                    "mode": "direct",
                    "owner": self.scope_owner,
                    "operation": "backend_http",
                    "generation": None,
                    "config_revision": 1,
                    "eligibility_revision": 1,
                    "authority_epoch": uuid.uuid4(),
                    "state": "active",
                    "closed": False,
                    "heartbeat_deadline_ms": 1000,
                    "capability": self.binding.capability,
                },
                "headers": {"X-YOAO-Route-Admission": "route"} if self.gpu else {},
            },
        )

    async def model_dispatch(self, *, action, **kwargs):
        self.actions.append(action)
        return self.authorized or action == "not_sent"

    async def execute(self, command):
        assert command.operation == "settle"
        body = command.body
        self.settlements.append((body.kind, body.status_code))
        return self._reply(
            command,
            {
                "attempt_id": body.attempt_id,
                "state": body.kind,
                "status_code": body.status_code,
                "reason": body.reason,
            },
        )

    async def send(self, request):
        self.requests.append(request)
        if self.send_error is not None:
            raise self.send_error
        return httpx.Response(
            self.response_status,
            stream=httpx.ByteStream(json.dumps(self.result).encode()),
        )

    async def analyze(self):
        request = BackendControlRequest(
            kind="registered",
            schema=BACKEND_CONTROL_PROTOCOL,
            operation="plugin_image_analysis",
            request_id=self.request_id,
            registry_id=self.registry,
            endpoint_subject=make_backend_endpoint_subject(
                self.registry,
                request_id=self.request_id,
                purpose="execution",
                binding=self.binding,
                subject="v1.AAAA",
            ),
            binding=self.binding,
            body={
                "panel_id": "heatmap-inspector",
                "method": "analyze_heatmap",
                "expected_revision": 2,
                "timeout_ms": 10_000,
                "model_variants": self.variants,
                "payload": self.payload,
            },
        )
        mode = GPUArbiterMode.ENFORCE if self.enforce else GPUArbiterMode.OFF
        dispatch = BackendGPUDispatchContextFactory(
            self,
            config=GPUAuthoritySettings(
                gpu_arbiter_mode=mode,
                gpu_arbiter_resources={
                    RESOURCE: GPUResourceSettings(RESOURCE, "node", "GPU-a", 4096, mode)
                },
                gpu_arbiter_rollout_enabled=self.enforce,
            ),
            authority_dispatch_factory=self.admit,
        )
        owner = BackendControlManager(
            {
                purpose: BackendEndpointManager(self)
                for purpose in (
                    "setup",
                    "health_observation",
                    "catalog_fallback",
                    "stats",
                    "backend_read",
                    "lifecycle",
                    "execution",
                )
            },
            SimpleNamespace(plugin_security_profile="strict"),
            request_context_factory=RoutingBackendControlRequestContextFactory(self),
            dispatch_context_factory=dispatch,
            unregistered_smoke_dispatch=dispatch.unregistered_smoke_dispatch,
            stats_data=AsyncMock(),
        )
        try:
            reply = await owner.execute(backend_control_request_bytes(request))
            return decode_backend_control_reply(
                request, backend_control_reply_bytes(reply)
            )
        finally:
            await owner.close()


@pytest.fixture
def owner(monkeypatch, tmp_path):
    key = generate_master_key()
    key_file = tmp_path / "inference.key"
    key_file.write_text(key, encoding="ascii")
    monkeypatch.setenv(INFERENCE_KEY_FILE_ENV_VAR, str(key_file))
    dispatch = AnalysisOwner(token=encrypt_plugin_token("registry-token", key))
    monkeypatch.setattr(
        backend_transport,
        "build_pinned_http_transport",
        lambda **kwargs: httpx.MockTransport(dispatch.send),
    )
    return dispatch


@pytest.mark.asyncio
@pytest.mark.parametrize("gpu", [True, False])
async def test_analysis_routes_one_workload_and_returns_bound_heatmap(owner, gpu):
    owner.gpu = owner.enforce = gpu
    reply = await owner.analyze()
    assert reply.error is None
    assert reply.result["installation_revision"] == 2
    assert reply.result["stats"]["max"] == 1.0
    assert reply.result["stats"]["nonzero_fraction"] == 0.75
    assert reply.result["result"]["task_id"] == owner.payload["task_id"]
    assert owner.actions == ["prepare", "start"]
    assert owner.settlements == [("response", 200)]
    (request,) = owner.requests
    assert request.method == "POST"
    assert request.url.path == "/plugin-image-analysis/analyze_heatmap"
    assert json.loads(request.content) == owner.payload
    if gpu:
        assert request.headers["authorization"] == "Bearer registry-token"
        assert request.headers[ROUTE_ADMISSION_HEADER] == "route"
        assert request.headers[GPU_GENERATION_HEADER] == "2"
        assert request.headers[GPU_ADMISSION_TOKEN_HEADER] == "admission"
        (grant,) = owner.grants
        assert grant.outcome == GPUDispatchOutcome("response_received", 200)
    else:
        assert GPU_GENERATION_HEADER not in request.headers
        assert GPU_ADMISSION_TOKEN_HEADER not in request.headers
        assert ROUTE_ADMISSION_HEADER not in request.headers
        assert not owner.grants


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("failure", "status"),
    [
        ("loopback", 422),
        ("channel_escape", 422),
        ("payload_variants", 422),
        ("model", 409),
        ("variants", 409),
        ("gpu_off", 503),
    ],
)
async def test_analysis_denies_untrusted_input_before_workload(owner, failure, status):
    if failure == "loopback":
        owner.payload["image"]["url"] = "http://127.0.0.1:9000/private.png"
    elif failure == "channel_escape":
        owner.payload["image"]["url"] = CHANNEL + "/../../admin"
    elif failure == "payload_variants":
        owner.payload["model_variants"] = {"size": "unapproved"}
    elif failure == "model":
        owner.payload["model_id"] = "unknown-model"
    elif failure == "variants":
        owner.variants = {"size": "unapproved"}
    else:
        owner.enforce = False
    reply = await owner.analyze()
    assert reply.error is not None
    assert reply.error.status_code == status
    assert not owner.requests and not owner.grants and not owner.actions


@pytest.mark.asyncio
@pytest.mark.parametrize("denial", ["revoked", "wrong_scope"])
async def test_denied_after_admission_settles_not_sent(owner, denial):
    if denial == "wrong_scope":
        owner.scope_owner = "backend-control:warmup"
    else:
        owner.authorized = False
    reply = await owner.analyze()
    assert reply.error.code == "model_dispatch_denied"
    assert owner.actions == (
        ["prepare", "not_sent"]
        if denial == "wrong_scope"
        else ["prepare", "start", "not_sent"]
    )
    assert not owner.requests and not owner.settlements
    (grant,) = owner.grants
    assert grant.outcome == GPUDispatchOutcome("not_sent")


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["timeout", "cancel"])
async def test_incomplete_analysis_is_uncertain_without_replay(owner, failure):
    if failure == "timeout":
        owner.send_error = httpx.ReadTimeout("lost")
        reply = await owner.analyze()
        assert reply.error.status_code == 504
    else:
        owner.send_error = asyncio.CancelledError()
        with pytest.raises(asyncio.CancelledError):
            await owner.analyze()
    assert len(owner.requests) == 1
    assert owner.settlements == [("uncertain", None)]
    (grant,) = owner.grants
    assert grant.outcome == GPUDispatchOutcome("uncertain", reason="request_aborted")


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [200, 503])
async def test_invalid_or_failed_response_is_settled_but_never_returned(owner, status):
    owner.result["task_id"] = str(uuid.uuid4())
    owner.response_status = status
    reply = await owner.analyze()
    assert reply.result is None
    assert reply.error.status_code == 502
    assert reply.error.code == (
        "invalid_plugin_image_analysis_result"
        if status == 200
        else "plugin_rpc_upstream_error"
    )
    assert owner.settlements == [("response", status)]
    (grant,) = owner.grants
    assert grant.outcome == GPUDispatchOutcome("response_received", status)
