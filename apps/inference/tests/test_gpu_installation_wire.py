from __future__ import annotations

import json as json_module
from uuid import uuid4

import httpx
import pytest

from yoao_inference.gpu.client import GPUAuthorityHTTPClient
from yoao_inference.gpu.contracts import GPUArbiterDispatchError, GPUArbiterErrorCode
from yoao_inference.pipeline_server import PipelineHttpServer
from yoao.contracts.inference.gpu import (
    GPU_ADMIN_INSTALLATION_ACTIVATE_PATH,
    GPU_ADMIN_INSTALLATION_QUIESCE_PATH,
    GPUInstallationActivationReply,
    GPUInstallationControlRequest,
    GPUInstallationQuiesceReply,
    GPUProcessLaunchIdentity,
)


class _Manager:
    def __init__(self, reply):
        self.reply = reply
        self.calls = []

    async def activate_installation(self, request):
        self.calls.append(("activate", request))
        return self.reply

    async def quiesce_installation(self, request):
        self.calls.append(("quiesce", request))
        return self.reply


class _Response:
    def __init__(self, status_code, content):
        self.status_code = status_code
        self.content = content
        self.headers = {}


class _Transport:
    def __init__(self, server, token="gpu-token"):
        self.server = server
        self.token = token
        self.calls = []

    async def post(self, url, *, json):
        path = url.removeprefix("http://authority")
        self.calls.append((path, json))
        status, body = await self.server._dispatch(
            "POST",
            path,
            {"authorization": f"Bearer {self.token}"},
            json_module.dumps(json).encode(),
        )
        return _Response(status, body)


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["activate", "quiesce"])
async def test_installation_routes_reject_invalid_authority_before_execution(operation):
    request = GPUInstallationControlRequest(
        registry_id=uuid4(),
        resource_id="gpu-1",
        endpoint="http://backend",
        boot_id="boot-1",
        operation_id=uuid4(),
        container_id="a" * 64,
        pool_ids=["pool-1", "pool-2"],
    )
    fields = dict(
        registry_id=request.registry_id,
        resource_id=request.resource_id,
        endpoint=request.endpoint,
        boot_id=request.boot_id,
        control_epoch="1",
        pool_ids=request.pool_ids,
    )
    if operation == "activate":
        reply = GPUInstallationActivationReply(**fields)
        path = GPU_ADMIN_INSTALLATION_ACTIVATE_PATH
    else:
        reply = GPUInstallationQuiesceReply(
            **fields,
            generation="1",
            operation_id=request.operation_id,
            container_id=request.container_id,
            unloaded=True,
        )
        path = GPU_ADMIN_INSTALLATION_QUIESCE_PATH
    manager = _Manager(reply)
    server = PipelineHttpServer(
        None, None, "control-token", gpu_manager=manager, gpu_control_token="gpu-token"
    )
    transport = _Transport(server)
    client = GPUAuthorityHTTPClient("http://authority", transport)

    await getattr(client, f"{operation}_installation")(request)

    status, _ = await server._dispatch(
        "POST",
        path,
        {"authorization": "Bearer wrong"},
        request.model_dump_json().encode(),
    )
    assert status == 401
    status, _ = await server._dispatch(
        "POST", path, {"authorization": "Bearer gpu-token"}, b"{}"
    )
    assert status == 400
    assert len(manager.calls) == 1


@pytest.mark.asyncio
async def test_installation_client_rejects_malformed_reply():
    request = GPUInstallationControlRequest(
        registry_id=uuid4(),
        resource_id="gpu-1",
        endpoint="http://backend",
        boot_id="boot-1",
        operation_id=uuid4(),
        container_id="a" * 64,
        pool_ids=["pool-1"],
    )

    class BadTransport:
        async def post(self, url, *, json):
            return _Response(200, b"{}")

    with pytest.raises(GPUArbiterDispatchError):
        await GPUAuthorityHTTPClient(
            "http://authority", BadTransport()
        ).activate_installation(request)


@pytest.mark.asyncio
async def test_gpu_capacity_rejection_preserves_retry_contract_over_http(
    unused_tcp_port,
):
    class CapacityLimitedManager:
        async def quiesce_installation(self, request):
            raise GPUArbiterDispatchError(
                GPUArbiterErrorCode.CAPACITY_UNAVAILABLE,
                message="GPU capacity remains occupied",
                retry_after_s=7,
            )

    request = GPUInstallationControlRequest(
        registry_id=uuid4(),
        resource_id="gpu-1",
        endpoint="http://backend",
        boot_id="boot-1",
        operation_id=uuid4(),
        container_id="a" * 64,
        pool_ids=["pool-1"],
    )
    server = PipelineHttpServer(
        None,
        None,
        "control-token",
        gpu_manager=CapacityLimitedManager(),
        gpu_control_token="gpu-token",
        host="127.0.0.1",
        port=unused_tcp_port,
    )
    listener = await server.start()
    port = listener.sockets[0].getsockname()[1]
    try:
        async with httpx.AsyncClient(trust_env=False) as client:
            response = await client.post(
                f"http://127.0.0.1:{port}{GPU_ADMIN_INSTALLATION_QUIESCE_PATH}",
                headers={"Authorization": "Bearer gpu-token"},
                json=request.model_dump(mode="json"),
            )
        assert response.status_code == 503
        failure = response.json()
        assert failure["error_code"] == "gpu_capacity_unavailable"
        assert failure["detail"]["message"] == "GPU capacity remains occupied"
        assert failure["headers"] == {"Retry-After": "7"}
        assert failure["retry_after_s"] == 7
    finally:
        await server.close()


def test_gpu_client_projects_typed_error_headers_case_insensitively():
    response = _Response(
        503,
        json_module.dumps(
            {
                "status_code": 503,
                "detail": {
                    "error_code": "gpu_capacity_unavailable",
                    "nested": {"a": 1},
                },
                "headers": {
                    "Retry-After": "7",
                    "X-Custom": "body",
                    "CoNtEnT-LeNgTh": "2",
                    "cONnection": "X-Body-Hop",
                    "x-body-hop": "private",
                },
                "error_code": "gpu_capacity_unavailable",
                "retry_after_s": 7,
            }
        ).encode(),
    )
    response.headers = {
        "retry-after": "3",
        "x-custom": "transport",
        "X-Other": "keep",
        "CONTENT-TYPE": "application/json",
        "Content-Encoding": "identity",
        "content-length": "123",
        "Transfer-Encoding": "chunked",
        "Connection": "close, X-Private",
        "x-PRIVATE": "secret",
        "Keep-Alive": "timeout=5",
        "Trailer": "x-end",
        "Upgrade": "h2c",
        "Proxy-Authenticate": "private",
    }
    with pytest.raises(GPUArbiterDispatchError) as caught:
        GPUAuthorityHTTPClient._raise_remote_error(response)
    error = caught.value
    assert error.status_code == 503
    assert error.error_code == "gpu_capacity_unavailable"
    assert error.retry_after_s == 7
    assert error.detail == {
        "error_code": "gpu_capacity_unavailable",
        "nested": {"a": 1},
    }
    assert {key.lower(): value for key, value in error.headers.items()} == {
        "retry-after": "7",
        "x-custom": "body",
        "x-other": "keep",
    }


@pytest.mark.parametrize(
    "body,status",
    [
        (b"not json", 503),
        (b'{"status_code":503,"detail":{},"error_code":""}', 503),
        (
            b'{"status_code":503,"detail":{},"error_code":"gpu_capacity_unavailable","extra":1}',
            503,
        ),
        (
            b'{"status_code":409,"detail":{},"error_code":"gpu_capacity_unavailable"}',
            503,
        ),
    ],
)
def test_gpu_client_rejects_malformed_or_mismatched_errors(body, status):
    response = _Response(status, body)
    response.headers = {"Retry-After": "99"}
    with pytest.raises(GPUArbiterDispatchError) as caught:
        GPUAuthorityHTTPClient._raise_remote_error(response)
    assert caught.value.error_code == GPUArbiterErrorCode.UNAVAILABLE.value
    assert caught.value.status_code == 503
    assert caught.value.headers == {}


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["activate", "quiesce"])
async def test_p2b_installation_wire_round_trips_typed_uv_process_identity_without_container_id(
    operation,
):
    proc_identity = GPUProcessLaunchIdentity(
        pid=24680,
        pgid=24680,
        start_ticks="123456789",
        launch_generation=2,
        python_executable="/srv/yoao/uv-1/venv/bin/python",
        venv_path="/srv/yoao/uv-1/venv",
        entrypoint=["python", "server.py", "--port", "18105"],
        lockfile_sha256="a" * 64,
        entrypoint_sha256="b" * 64,
    )
    request = GPUInstallationControlRequest(
        registry_id=uuid4(),
        resource_id="node-1/gpu-0",
        endpoint="http://127.0.0.1:18105",
        boot_id="boot-uv-2",
        operation_id=uuid4(),
        process_identity=proc_identity,
        pool_ids=["ocr"],
    )
    fields = dict(
        registry_id=request.registry_id,
        resource_id=request.resource_id,
        endpoint=request.endpoint,
        boot_id=request.boot_id,
        control_epoch="3",
        pool_ids=request.pool_ids,
    )
    if operation == "activate":
        reply = GPUInstallationActivationReply(**fields)
    else:
        reply = GPUInstallationQuiesceReply(
            **fields,
            generation="4",
            operation_id=request.operation_id,
            process_identity=proc_identity,
            unloaded=True,
        )
    manager = _Manager(reply)
    server = PipelineHttpServer(
        None, None, "control-token", gpu_manager=manager, gpu_control_token="gpu-token"
    )
    transport = _Transport(server)
    client = GPUAuthorityHTTPClient("http://authority", transport)

    result = await getattr(client, f"{operation}_installation")(request)
    assert len(manager.calls) == 1
    received_req = manager.calls[0][1]
    assert received_req.container_id is None
    assert received_req.process_identity == proc_identity
    if operation == "quiesce":
        assert result.container_id is None
        assert result.process_identity == proc_identity

    bad_payload = {
        **request.model_dump(mode="json"),
        "container_id": "proc:24680:123456789",
        "process_identity": None,
    }
    status, _ = await server._dispatch(
        "POST",
        GPU_ADMIN_INSTALLATION_ACTIVATE_PATH,
        {"authorization": "Bearer gpu-token"},
        json_module.dumps(bad_payload).encode(),
    )
    assert status == 400


@pytest.mark.asyncio
async def test_uv_venv_activation_identity_compares_frozen_tuple_entrypoint_with_json_list() -> (
    None
):
    from types import SimpleNamespace
    import uuid
    from yoao_inference.gpu.installation_activation import activate_gpu_installation
    from yoao.contracts.inference.execution import freeze_json

    inst_id = uuid.uuid4()
    proc_identity = GPUProcessLaunchIdentity(
        pid=24680,
        pgid=24680,
        start_ticks="123456789",
        launch_generation=1,
        python_executable="/var/lib/yoao/uv/venv/bin/python",
        venv_path="/var/lib/yoao/uv/venv",
        entrypoint=["python", "server.py"],
        lockfile_sha256="a" * 64,
        entrypoint_sha256="b" * 64,
    )
    launch_doc = freeze_json(
        {
            "installation_id": str(inst_id),
            "registry_id": str(inst_id),
            "resource": {"gpu_resource_id": "node-1/GPU-1", "logical_device": "cuda:0"},
            **proc_identity.model_dump(mode="json"),
        }
    )
    extra = freeze_json(
        {
            "plugin": {
                "installation_id": str(inst_id),
                "status": "prepared",
                "revision": 2,
                "execution_mode": "uv_venv",
                "resource": {
                    "gpu_resource_id": "node-1/GPU-1",
                    "logical_device": "cuda:0",
                },
                "manifest": {
                    "execution_mode": "uv_venv",
                    "entrypoint": ["python", "server.py"],
                    "lockfile_sha256": "a" * 64,
                },
            },
            "plugin_lifecycle": {
                "launch": launch_doc,
                "stopped": [],
            },
        }
    )

    class _EndpointSource:
        async def open_owned(self, *args, **kwargs):
            return SimpleNamespace(
                registry_id=inst_id,
                url="http://127.0.0.1:39648",
                gpu_resource_id="node-1/GPU-1",
                extra_params=extra,
            )

    class _SentinelTransport:
        async def health_meta(self, *args, **kwargs):
            raise RuntimeError("reached_post_identity_stage")

    req = GPUInstallationControlRequest(
        registry_id=inst_id,
        resource_id="node-1/GPU-1",
        endpoint="http://127.0.0.1:39648",
        boot_id="boot-1",
        operation_id=uuid.uuid4(),
        pool_ids=["pool-1"],
        process_identity=proc_identity,
    )
    with pytest.raises(RuntimeError, match="reached_post_identity_stage"):
        await activate_gpu_installation(
            req,
            data=None,
            signer_factory=lambda *a, **k: None,
            endpoint_source=_EndpointSource(),
            backend_transport=_SentinelTransport(),
            readiness_demoter=None,
        )


@pytest.mark.asyncio
async def test_offline_terminate_wire_route_and_unloaded_false_contract():
    from pydantic import ValidationError
    from yoao.contracts.inference.gpu import (
        GPU_ADMIN_INSTALLATION_OFFLINE_TERMINATE_PATH,
        GPUInstallationOfflineTerminateReply,
        GPUInstallationOfflineTerminateRequest,
    )

    prev_boot = uuid4()
    curr_boot = uuid4()
    req = GPUInstallationOfflineTerminateRequest(
        registry_id=uuid4(),
        resource_id="gpu-1",
        endpoint="http://127.0.0.1:18102",
        boot_id="plugin-boot-old",
        operation_id=uuid4(),
        container_id="a" * 64,
        pool_ids=["models"],
        termination_kind="host_reboot",
        owner_node_id=uuid4(),
        previous_host_boot_id=prev_boot,
        current_host_boot_id=curr_boot,
        container_running=False,
    )
    reply = GPUInstallationOfflineTerminateReply(
        registry_id=req.registry_id,
        resource_id=req.resource_id,
        endpoint=req.endpoint,
        boot_id=req.boot_id,
        control_epoch="1",
        pool_ids=req.pool_ids,
        generation="2",
        operation_id=req.operation_id,
        container_id=req.container_id,
        termination_kind="host_reboot",
        unloaded=False,
        offline_terminated=True,
    )
    with pytest.raises(ValidationError):
        GPUInstallationOfflineTerminateReply.model_validate(
            {**reply.model_dump(mode="json"), "unloaded": True}
        )
    with pytest.raises(ValidationError):
        GPUInstallationOfflineTerminateRequest(
            **{
                **req.model_dump(mode="python"),
                "current_host_boot_id": prev_boot,
            }
        )

    class _OfflineManager(_Manager):
        async def offline_terminate_installation(self, request):
            self.calls.append(("offline_terminate", request))
            return self.reply

    manager = _OfflineManager(reply)
    server = PipelineHttpServer(
        None, None, "control-token", gpu_manager=manager, gpu_control_token="gpu-token"
    )
    transport = _Transport(server)
    client = GPUAuthorityHTTPClient("http://authority", transport)
    got = await client.offline_terminate_installation(req)
    assert got.unloaded is False
    assert got.offline_terminated is True
    assert got.termination_kind == "host_reboot"
    assert transport.calls[-1][0] == GPU_ADMIN_INSTALLATION_OFFLINE_TERMINATE_PATH
    assert len(manager.calls) == 1
