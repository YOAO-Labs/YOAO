"""Framework-neutral backend HTTP transport behavior."""

from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager
from dataclasses import dataclass
from types import SimpleNamespace

import httpx
import pytest
import yoao_inference.backend_transport as backend_transport
from yoao_inference.backend_transport import (
    BackendTransport,
    BackendTransportError,
    PredictionResult,
    bounded_stream_response,
    raise_for_backend_status,
)
from yoao_inference.plugin_credential_crypto import encrypt_plugin_token
from yoao.contracts.inference.master_key import (
    INFERENCE_KEY_FILE_ENV_VAR,
    generate_master_key,
)
from yoao.contracts.protocol_v2.lifecycle import AdmissionScope

_REAL_ASYNC_CLIENT = httpx.AsyncClient
_TEST_FERNET_KEY = generate_master_key()


@pytest.fixture(autouse=True)
def _set_inference_key(tmp_path, monkeypatch):
    path = tmp_path / "inference.key"
    path.write_text(_TEST_FERNET_KEY, encoding="ascii")
    monkeypatch.setenv(INFERENCE_KEY_FILE_ENV_VAR, str(path))


def _enc(plaintext: str) -> str:
    return encrypt_plugin_token(plaintext, _TEST_FERNET_KEY)


@dataclass
class _Options:
    ml_health_timeout: float = 2.0
    ml_predict_timeout: float = 7.0


class _Grant:
    generation = "17"
    admission_token = "signed-admission-token"

    def __init__(self, trace: list[tuple]) -> None:
        self.trace = trace
        self.has_response = False

    def report_response(self, status_code: int) -> None:
        self.has_response = True
        self.trace.append(("grant.response", status_code))

    def report_uncertain_if_missing(self, reason: str) -> None:
        if not self.has_response:
            self.trace.append(("grant.uncertain", reason))


def _backend(**overrides):
    values = {
        "url": "http://backend.test/",
        "auth_method": "token",
        "auth_token": _enc("secret-token"),
        "id": "backend-1",
        "gpu_resource_id": None,
        "vram_budget_mb": None,
        "extra_params": {"max_concurrency": 2},
        "health_meta": {
            "capabilities": {
                "task_contract_revision": 1,
                "models": [{"id": "sam3", "task": "segment"}],
            }
        },
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def _transport(backend=None, *, options=None, trace=None):
    trace = trace if trace is not None else []
    options = options if options is not None else _Options()

    @asynccontextmanager
    async def dispatch_context(operation, scope):
        trace.append(("dispatch.enter", operation, scope))
        grant = _Grant(trace)
        try:
            yield grant
        except BaseException:
            grant.report_uncertain_if_missing("request_aborted")
            trace.append(("dispatch.exit_error", operation))
            raise
        else:
            grant.report_uncertain_if_missing("response_not_reported")
            trace.append(("dispatch.exit", operation))

    def observe(backend_id, outcome, seconds):
        trace.append(("observe", backend_id, outcome, seconds))

    return (
        BackendTransport(
            backend or _backend(),
            options=options,
            dispatch_context=dispatch_context,
            observe=observe,
        ),
        trace,
        options,
    )


def _install_mock_transport(monkeypatch, handler):
    timeouts = []

    def make_client(*args, **kwargs):
        timeouts.append(kwargs.get("timeout"))
        return _REAL_ASYNC_CLIENT(
            *args,
            transport=httpx.MockTransport(handler),
            **kwargs,
        )

    monkeypatch.setattr(backend_transport.httpx, "AsyncClient", make_client)
    return timeouts


@pytest.mark.asyncio
async def test_predict_uses_mock_http_dispatch_headers_result_and_live_timeouts(
    monkeypatch,
):
    trace = []
    requests = []

    async def handler(request):
        requests.append(request)
        trace.append(("http", request.method, request.url.path))
        if request.url.path == "/predict":
            return httpx.Response(
                200,
                json={
                    "results": [
                        {
                            "task": "task-9",
                            "result": [{"label": "car"}],
                            "score": 0.75,
                            "model_version": "model-4",
                            "inference_time_ms": 31,
                            "meta": {"tokens": 8},
                        }
                    ]
                },
            )
        return httpx.Response(200, json={"healthy": True})

    timeouts = _install_mock_transport(monkeypatch, handler)
    transport, trace, options = _transport(trace=trace)
    results = await transport.predict(
        [{"id": "task-9"}],
        {"model_id": "sam3", "task": "segmentation"},
    )

    assert len(results) == 1
    assert isinstance(results[0], PredictionResult)
    assert results[0].task_id == "task-9"
    assert results[0].result == [{"label": "car"}]
    assert results[0].score == 0.75
    assert results[0].model_version == "model-4"
    assert results[0].inference_time_ms == 31
    assert results[0].meta == {"tokens": 8}
    predict_request = requests[0]
    assert predict_request.headers["authorization"] == "Bearer secret-token"
    assert predict_request.headers[backend_transport.GPU_GENERATION_HEADER] == "17"
    assert (
        predict_request.headers[backend_transport.GPU_ADMISSION_TOKEN_HEADER]
        == "signed-admission-token"
    )
    assert json.loads(predict_request.content) == {
        "tasks": [{"id": "task-9"}],
        "context": {"model_id": "sam3", "task": "segment"},
    }
    assert trace[:4] == [
        ("dispatch.enter", "predict", AdmissionScope.PREDICT),
        ("http", "POST", "/predict"),
        ("grant.response", 200),
        ("dispatch.exit", "predict"),
    ]
    assert trace[-1][0:3] == ("observe", "backend-1", "success")
    assert trace[-1][3] >= 0
    assert timeouts == [7.0]

    options.ml_health_timeout = 13.5
    assert await transport.health() is True
    assert timeouts == [7.0, 13.5]
    assert requests[1].headers["authorization"] == "Bearer secret-token"
    assert backend_transport.get_semaphore("backend-1", 2) is transport._semaphore


@pytest.mark.asyncio
@pytest.mark.parametrize("auth_method", ["none", "token"])
async def test_direct_prediction_is_bound_to_the_activated_process(
    monkeypatch, auth_method
):
    requests = []

    async def handler(request):
        requests.append(request)
        return httpx.Response(200, json={"results": []})

    _install_mock_transport(monkeypatch, handler)
    backend = _backend(
        auth_method=auth_method,
        extra_params={
            "plugin": {
                "execution_mode": "direct",
                "installation_id": "backend-1",
                "status": "active",
            },
            "plugin_lifecycle": {
                "activation": {"endpoint": "http://backend.test", "boot_id": "boot-1"}
            },
        },
    )
    backend.health_meta["residency"] = {"boot_id": "boot-1"}
    transport, _, _ = _transport(backend)
    await transport.predict([{"id": "task-9"}])
    assert requests[0].headers["X-YOAO-Direct-Boot-ID"] == "boot-1"
    assert ("authorization" in requests[0].headers) == (auth_method == "token")

    backend.health_meta["residency"]["boot_id"] = "boot-2"
    with pytest.raises(BackendTransportError) as rejected:
        await transport.predict([{"id": "task-9"}])
    assert rejected.value.status_code == 409
    assert len(requests) == 1


@pytest.mark.asyncio
async def test_drained_backend_uses_updated_concurrency_in_the_same_worker():
    for limit in (2, 1, 3):
        semaphore = backend_transport.get_semaphore("reconfigured", limit)
        for _ in range(limit):
            assert not semaphore.locked()
            await semaphore.acquire()
        assert backend_transport.get_semaphore("reconfigured", limit).locked()
        for _ in range(limit):
            semaphore.release()


@pytest.mark.asyncio
async def test_dispatch_reports_response_before_backend_error_and_observes_error(
    monkeypatch,
):
    trace = []

    async def handler(request):
        trace.append(("http", request.method, request.url.path))
        return httpx.Response(503, json={"detail": "temporarily unavailable"})

    _install_mock_transport(monkeypatch, handler)
    transport, trace, _ = _transport(trace=trace)

    with pytest.raises(httpx.HTTPStatusError):
        await transport.predict([{"id": "task-1"}])

    assert trace[:4] == [
        ("dispatch.enter", "predict", AdmissionScope.PREDICT),
        ("http", "POST", "/predict"),
        ("grant.response", 503),
        ("dispatch.exit_error", "predict"),
    ]
    assert trace[-1][0:3] == ("observe", "backend-1", "error")


@pytest.mark.asyncio
async def test_dispatch_marks_cancelled_request_uncertain_without_observing(
    monkeypatch,
):
    trace = []

    async def handler(request):
        trace.append(("http", request.method, request.url.path))
        raise asyncio.CancelledError

    _install_mock_transport(monkeypatch, handler)
    transport, trace, _ = _transport(trace=trace)

    with pytest.raises(asyncio.CancelledError):
        await transport.predict([{"id": "task-1"}])

    assert trace == [
        ("dispatch.enter", "predict", AdmissionScope.PREDICT),
        ("http", "POST", "/predict"),
        ("grant.uncertain", "request_aborted"),
        ("dispatch.exit_error", "predict"),
    ]


@pytest.mark.asyncio
async def test_health_challenge_fallback_and_response_echo(monkeypatch):
    requests = []
    challenge = "ab" * 32

    async def fallback_handler(request):
        requests.append(request)
        if len(requests) == 1:
            return httpx.Response(422)
        return httpx.Response(
            200,
            json={
                "gpu_info": {"name": "gpu"},
                "host": {"name": "worker"},
                backend_transport.GPU_HEALTH_CHALLENGE_ECHO_MARKER: challenge,
                "unselected": "ignored",
            },
            headers={backend_transport.GPU_HEALTH_CHALLENGE_HEADER: challenge},
        )

    _install_mock_transport(monkeypatch, fallback_handler)
    transport, _, _ = _transport()
    healthy, meta = await transport.health_meta(gpu_health_challenge=challenge)

    assert healthy is True
    assert meta == {"gpu_info": {"name": "gpu"}, "host": {"name": "worker"}}
    assert len(requests) == 2
    first, fallback = requests
    assert (
        first.url.params[backend_transport.GPU_HEALTH_CHALLENGE_QUERY_PARAM]
        == challenge
    )
    assert first.headers.get_list(backend_transport.GPU_HEALTH_CHALLENGE_HEADER) == [
        challenge
    ]
    assert first.headers["cache-control"] == "no-cache"
    assert (
        fallback.url.params.get(backend_transport.GPU_HEALTH_CHALLENGE_QUERY_PARAM)
        is None
    )
    assert (
        fallback.headers.get_list(backend_transport.GPU_HEALTH_CHALLENGE_HEADER) == []
    )
    assert fallback.headers["authorization"] == "Bearer secret-token"

    echo_requests = []

    async def echo_handler(request):
        echo_requests.append(request)
        return httpx.Response(
            200,
            json={"gpu_info": {"name": "gpu"}},
            headers={backend_transport.GPU_HEALTH_CHALLENGE_HEADER: challenge},
        )

    _install_mock_transport(monkeypatch, echo_handler)
    echoed, echo_meta = await transport.health_meta(gpu_health_challenge=challenge)
    assert echoed is True
    assert echo_meta == {
        "gpu_info": {"name": "gpu"},
        backend_transport.GPU_HEALTH_CHALLENGE_ECHO_MARKER: challenge,
    }
    assert len(echo_requests) == 1


@pytest.mark.asyncio
async def test_bounded_reply_error_shape_and_upstream_retry_header():
    statuses = []

    def public_error(*, status_code, detail, headers=None):
        statuses.append(status_code)
        return BackendTransportError(status_code, detail, headers)

    oversized = httpx.Response(
        200,
        headers={"content-length": "12"},
        content=b"ignored body",
    )
    with pytest.raises(BackendTransportError) as limit_error:
        await bounded_stream_response(
            oversized,
            max_bytes=8,
            reason="evaluation_response_too_large",
            error_factory=public_error,
        )
    assert limit_error.value.status_code == 413
    assert limit_error.value.detail == {
        "reason": "evaluation_response_too_large",
        "message": "ML backend response exceeds the byte budget",
        "max_bytes": 8,
        "declared_bytes": 12,
    }

    upstream = httpx.Response(
        503,
        json={
            "detail": {
                "reason": "model_busy",
                "message": "queue full",
                "model_id": "sam3",
                "private_path": "/srv/model",
            }
        },
        headers={"Retry-After": "4"},
    )
    with pytest.raises(BackendTransportError) as upstream_error:
        raise_for_backend_status(upstream, error_factory=public_error)
    assert upstream_error.value.status_code == 503
    assert upstream_error.value.headers == {"Retry-After": "4"}
    assert upstream_error.value.detail == {
        "reason": "model_busy",
        "message": "queue full",
        "model_id": "sam3",
    }
    assert statuses == [413, 503]


@pytest.mark.asyncio
async def test_generation_transition_is_restricted_and_reports_response(monkeypatch):
    requests = []
    trace = []

    async def handler(request):
        requests.append(request)
        return httpx.Response(200, json={"ok": True})

    _install_mock_transport(monkeypatch, handler)
    transport, trace, _ = _transport(trace=trace)
    grant = _Grant(trace)

    response = await transport._managed_generation_transition("/drain", grant)
    assert response.status_code == 200
    assert len(requests) == 1
    request = requests[0]
    assert request.url.path == "/drain"
    assert request.headers[backend_transport.GPU_GENERATION_HEADER] == "17"
    assert (
        request.headers[backend_transport.GPU_ADMISSION_TOKEN_HEADER]
        == "signed-admission-token"
    )
    assert json.loads(request.content) == {"generation": "17"}
    assert trace == [("grant.response", 200)]

    with pytest.raises(ValueError, match="managed GPU transition endpoint is invalid"):
        await transport._managed_generation_transition("/reload", grant)
    assert len(requests) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("upstream_status", [401, 403])
async def test_upstream_auth_errors_map_to_502_service_auth_error_and_missing_token_never_downgrades(
    monkeypatch, upstream_status
):
    requests = []

    async def auth_reject_handler(request):
        requests.append(request)
        return httpx.Response(upstream_status, json={"detail": "bad plugin token"})

    _install_mock_transport(monkeypatch, auth_reject_handler)
    transport, trace, _ = _transport(
        _backend(
            auth_method="token",
            auth_token=_enc("wrong-plugin-token"),
            extra_params={"max_concurrency": 2},
        )
    )

    for call in (
        lambda: transport.predict([{"id": "task-1"}]),
        lambda: transport.setup(),
        lambda: transport.reload(),
        lambda: transport.unload(),
        lambda: transport.warmup({"sample": 1}),
    ):
        with pytest.raises(BackendTransportError) as auth_err:
            await call()
        assert auth_err.value.status_code == 502
        assert auth_err.value.detail["error_code"] == "inference_auth_failed"
        assert auth_err.value.detail["reason"] == "backend_auth_failed"
        assert auth_err.value.detail["upstream_status_code"] == upstream_status

    assert all(
        req.headers.get("authorization") == "Bearer wrong-plugin-token"
        for req in requests
    )
    assert any(item[:2] == ("grant.response", upstream_status) for item in trace)

    requests.clear()
    for missing_token in (None, "", "   "):
        broken_transport, _, _ = _transport(
            _backend(
                auth_method="token",
                auth_token=missing_token,
                extra_params={"connection_mode": "external_backend"},
            )
        )
        with pytest.raises(BackendTransportError) as missing_err:
            await broken_transport.predict([{"id": "task-1"}])
        assert missing_err.value.status_code == 502
        assert missing_err.value.detail["error_code"] == "inference_auth_failed"
        assert missing_err.value.detail["reason"] == "backend_auth_missing"
        with pytest.raises(BackendTransportError) as health_missing_err:
            await broken_transport.health_meta()
        assert health_missing_err.value.status_code == 502
        assert health_missing_err.value.detail["reason"] == "backend_auth_missing"
    assert requests == []


def test_host_guard_and_runtime_pinning_enforce_default_strict_and_ipv6_mapped_blocks():
    from yoao_inference.host_guard import (
        InferenceAllowlistInvalid,
        InferenceHostDenied,
        resolve_inference_security_profile,
        resolve_pinned_inference_ips,
    )

    assert resolve_inference_security_profile("default") == "default"
    assert resolve_inference_security_profile("strict") == "strict"
    with pytest.raises(InferenceAllowlistInvalid):
        resolve_inference_security_profile("lan")

    assert resolve_pinned_inference_ips(
        "http://127.0.0.1:9100", security_profile="default"
    ) == ("127.0.0.1", ["127.0.0.1"])
    assert resolve_pinned_inference_ips(
        "http://192.168.1.50:8080", security_profile="default"
    ) == ("192.168.1.50", ["192.168.1.50"])

    with pytest.raises(InferenceHostDenied):
        resolve_pinned_inference_ips(
            "http://192.168.1.50:8080", security_profile="strict"
        )
    trusted_networks = ["192.168.1.0/24"]
    assert resolve_pinned_inference_ips(
        "http://192.168.1.50:8080",
        security_profile="strict",
        trusted_internal_networks=trusted_networks,
    ) == ("192.168.1.50", ["192.168.1.50"])
    trusted_networks[0] = "192.168.2.0/24"
    with pytest.raises(InferenceHostDenied):
        resolve_pinned_inference_ips(
            "http://192.168.1.50:8080",
            security_profile="strict",
            trusted_internal_networks=trusted_networks,
        )

    with pytest.raises(InferenceHostDenied):
        resolve_pinned_inference_ips(
            "http://public.example.com:8080",
            security_profile="default",
            resolver=lambda _h: ["93.184.216.34"],
        )
    assert resolve_pinned_inference_ips(
        "https://public.example.com:8443",
        security_profile="default",
        resolver=lambda _h: ["93.184.216.34"],
    ) == ("public.example.com", ["93.184.216.34"])

    with pytest.raises(InferenceHostDenied):
        resolve_pinned_inference_ips(
            "https://mixed.example.com",
            security_profile="default",
            resolver=lambda _h: ["93.184.216.34", "10.0.0.5"],
        )

    for dangerous_url in (
        "http://169.254.169.254:80",
        "http://100.100.100.200:80",
        "http://100.64.0.1:8080",
        "http://[fe80::1]:8080",
        "http://[::ffff:169.254.169.254]:8080",
        "http://[::ffff:0:169.254.169.254]:8080",
        "http://[64:ff9b::a9fe:a9fe]:8080",
        "http://[64:ff9b:1::a9fe:a9fe]:8080",
        "http://[2002:a9fe:a9fe::1]:8080",
        "http://[::ffff:127.0.0.1]:8080",
        "http://[64:ff9b::7f00:1]:8080",
        "http://[2002:c0a8:0101::1]:8080",
    ):
        with pytest.raises(InferenceHostDenied):
            resolve_pinned_inference_ips(
                dangerous_url,
                security_profile="default",
            )
