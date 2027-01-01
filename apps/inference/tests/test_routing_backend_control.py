from __future__ import annotations

import asyncio
import base64
import json
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from yoao_inference.backend_endpoint import BackendEndpointSnapshot
from yoao_inference.backend_transport import BackendTransport, BackendTransportError
from yoao_inference.owner_transport import RoutingBackendControlRequestContextFactory
from yoao_inference.plugin_credential_crypto import encrypt_plugin_token
from yoao.contracts.inference.backend_control import (
    BACKEND_CONTROL_PROTOCOL,
    BackendControlRequest,
)
from yoao.contracts.inference.backend_endpoint import BackendEndpointSubject
from yoao.contracts.inference.master_key import (
    INFERENCE_KEY_FILE_ENV_VAR,
    generate_master_key,
)
from yoao.contracts.inference.routing import RoutingUnavailable
from yoao.contracts.protocol_v2.routing import (
    ROUTE_CONTROL_PATH,
    ROUTE_CONTROL_REPLY_PROTOCOL,
    ROUTE_STATUS_PATH,
)

from yoao_inference.routing_backend_control import (
    BackendRoutingControl,
    BackendRoutingControlUnavailable,
)

CONTROL_ID = "11111111-1111-4111-8111-111111111111"
REGISTRY_ID = "22222222-2222-4222-8222-222222222222"
NEW_EPOCH = "33333333-3333-4333-8333-333333333333"
INCARNATION = "44444444-4444-4444-8444-444444444444"
RESTARTED_INCARNATION = "55555555-5555-4555-8555-555555555555"
CHALLENGE = "a" * 64
SIGNING_KEY = base64.urlsafe_b64encode(b"k" * 32).rstrip(b"=").decode("ascii")


_INFERENCE_KEY = generate_master_key()


@pytest.fixture(autouse=True)
def _inference_key(tmp_path, monkeypatch):
    path = tmp_path / "inference.key"
    path.write_text(_INFERENCE_KEY, encoding="ascii")
    monkeypatch.setenv(INFERENCE_KEY_FILE_ENV_VAR, str(path))


def _context(**endpoint_overrides):
    endpoint = {
        "url": "https://backend.example.test/base/",
        "auth_method": "token",
        "auth_token": encrypt_plugin_token("registry-token", _INFERENCE_KEY),
    }
    endpoint.update(endpoint_overrides)
    return {
        "control_id": CONTROL_ID,
        "registry_id": REGISTRY_ID,
        "phase": "draining",
        "new_epoch": NEW_EPOCH,
        "challenge": CHALLENGE,
        "retired_epoch": None,
        "backend_incarnation": None,
        "endpoint": endpoint,
        "signing_key": SIGNING_KEY,
    }


def _reply(*, phase: str, active_requests: int) -> dict[str, object]:
    return {
        "schema": ROUTE_CONTROL_REPLY_PROTOCOL,
        "command_id": CONTROL_ID,
        "registry_id": REGISTRY_ID,
        "authority_epoch": NEW_EPOCH,
        "backend_incarnation": INCARNATION,
        "challenge": CHALLENGE,
        "phase": phase,
        "active_requests": active_requests,
    }


@pytest.mark.asyncio
async def test_active_drain_returns_progress_without_sending_bind():
    actions = []

    def respond(request: httpx.Request) -> httpx.Response:
        assert request.url.path == f"/base{ROUTE_CONTROL_PATH}"
        assert request.headers["authorization"] == "Bearer registry-token"
        command = json.loads(request.content)
        actions.append(command["action"])
        assert command["signing_key"] is None
        return httpx.Response(200, json=_reply(phase="draining", active_requests=2))

    control = BackendRoutingControl(
        transport_factory=lambda: httpx.MockTransport(respond)
    )
    reply = await control(_context())

    assert reply["phase"] == "draining"
    assert reply["active_requests"] == 2
    assert actions == ["drain"]


@pytest.mark.asyncio
async def test_zero_active_drain_sends_one_bind_with_private_key():
    commands = []

    def respond(request: httpx.Request) -> httpx.Response:
        command = json.loads(request.content)
        commands.append(command)
        if command["action"] == "drain":
            return httpx.Response(200, json=_reply(phase="drained", active_requests=0))
        return httpx.Response(200, json=_reply(phase="bound", active_requests=0))

    control = BackendRoutingControl(
        transport_factory=lambda: httpx.MockTransport(respond)
    )
    reply = await control(_context())

    assert reply["phase"] == "bound"
    assert [command["action"] for command in commands] == ["drain", "bind"]
    assert commands[0]["signing_key"] is None
    assert commands[1]["signing_key"] == SIGNING_KEY


@pytest.mark.asyncio
async def test_ambiguous_drain_is_not_retried():
    calls = 0

    def lose_reply(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        raise httpx.ReadTimeout("ambiguous response")

    control = BackendRoutingControl(
        transport_factory=lambda: httpx.MockTransport(lose_reply)
    )

    with pytest.raises(BackendRoutingControlUnavailable):
        await control(_context())

    assert calls == 1


@pytest.mark.asyncio
async def test_duplicate_reply_fields_are_rejected():
    calls = 0

    def duplicate_reply(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        body = json.dumps(_reply(phase="drained", active_requests=0))
        body = body.replace('"schema":', '"schema":"duplicate","schema":', 1)
        return httpx.Response(200, content=body)

    control = BackendRoutingControl(
        transport_factory=lambda: httpx.MockTransport(duplicate_reply)
    )

    with pytest.raises(BackendRoutingControlUnavailable):
        await control(_context())

    assert calls == 1


@pytest.mark.asyncio
async def test_non_token_endpoint_fails_before_http():
    calls = 0

    def unexpected_request(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(500)

    control = BackendRoutingControl(
        transport_factory=lambda: httpx.MockTransport(unexpected_request)
    )
    context = _context(auth_method="none", auth_token=None)

    with pytest.raises(BackendRoutingControlUnavailable):
        await control(context)

    assert calls == 0


@pytest.mark.asyncio
async def test_endpoint_userinfo_is_rejected_before_http():
    calls = 0

    def unexpected_request(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(500)

    control = BackendRoutingControl(
        transport_factory=lambda: httpx.MockTransport(unexpected_request)
    )

    with pytest.raises(BackendRoutingControlUnavailable):
        await control(_context(url="https://user:password@backend.example.test"))

    assert calls == 0


@pytest.mark.asyncio
async def test_authenticated_status_get_is_bound_to_frozen_incarnation():
    def respond(request: httpx.Request) -> httpx.Response:
        assert request.method == "GET"
        assert request.url.path == f"/base{ROUTE_STATUS_PATH}"
        assert request.url.query == b""
        assert request.headers["authorization"] == "Bearer registry-token"
        assert request.headers["accept-encoding"] == "identity"
        assert request.content == b""
        return httpx.Response(200, json=_reply(phase="bound", active_requests=0))

    context = _context()
    context["backend_incarnation"] = INCARNATION
    control = BackendRoutingControl(
        transport_factory=lambda: httpx.MockTransport(respond)
    )

    reply = await control.status(context)

    assert reply["backend_incarnation"] == INCARNATION
    assert reply["registry_id"] == REGISTRY_ID


@pytest.mark.asyncio
async def test_status_rejects_a_different_frozen_incarnation():
    def respond(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                **_reply(phase="bound", active_requests=0),
                "backend_incarnation": RESTARTED_INCARNATION,
            },
        )

    context = _context()
    context["backend_incarnation"] = INCARNATION
    control = BackendRoutingControl(
        transport_factory=lambda: httpx.MockTransport(respond)
    )

    with pytest.raises(BackendRoutingControlUnavailable):
        await control.status(context)


@pytest.mark.parametrize(
    ("url", "method", "accepted"),
    [
        ("https://backend.example.test/base%20path/setup", "GET", True),
        ("https://other.example.test/base%20path/setup", "GET", False),
        ("https://backend.example.test/setup", "GET", False),
        ("https://backend.example.test/base%20path/setup?extra=1", "GET", False),
        ("https://backend.example.test/base%20path/setup", "POST", False),
    ],
)
def test_registered_control_target_preserves_exact_encoded_base_path(
    url, method, accepted
):
    from yoao_inference.owner_transport import _matches_backend_control_target

    assert (
        _matches_backend_control_target(
            httpx.Request(method, url),
            ("GET", "/setup", None),
            base_url="https://backend.example.test/base%20path/",
        )
        is accepted
    )


@pytest.fixture
def routed_ui_transport():
    request_id = uuid4()
    registry_id = uuid4()
    request = BackendControlRequest(
        kind="registered",
        schema=BACKEND_CONTROL_PROTOCOL,
        operation="plugin_ui_rpc",
        request_id=request_id,
        registry_id=registry_id,
        endpoint_subject=BackendEndpointSubject(
            schema="aap-inference-backend-endpoint/v1",
            request_id=request_id,
            registry_id=registry_id,
            purpose="backend_read",
            authority=None,
            subject="v1.AAAA",
        ),
        binding=None,
        body={
            "method": "inspect",
            "panel_id": "qc",
            "expected_revision": 1,
            "timeout_ms": 1000,
            "payload": {},
        },
    )
    backend = SimpleNamespace(
        url="https://backend.example.test/base%20path/",
        auth_method="token",
        auth_token=encrypt_plugin_token("registry-token", _INFERENCE_KEY),
    )
    endpoint = BackendEndpointSnapshot(
        registry_id=registry_id,
        request_id=request_id,
        purpose="backend_read",
        authority=None,
        endpoint_sha256="a" * 64,
        url=backend.url,
        auth_method=backend.auth_method,
        auth_token=backend.auth_token,
        gpu_resource_id=None,
        vram_budget_mb=None,
        eviction_priority=0,
        extra_params=None,
    )
    return BackendTransport(
        backend,
        options=SimpleNamespace(),
        dispatch_context=None,
        observe=None,
        request_context=RoutingBackendControlRequestContextFactory(object())(
            request, endpoint, None
        ),
    )


@pytest.mark.asyncio
async def test_ui_rpc_reuses_transport_without_forwarding_plugin_cookies(
    routed_ui_transport,
):
    def respond(request: httpx.Request) -> httpx.Response:
        assert request.url.raw_path == b"/base%20path/plugin-rpc/inspect"
        assert request.method == "POST"
        assert request.headers["authorization"] == "Bearer registry-token"
        assert request.headers.get("cookie") is None
        assert json.loads(request.content) == {"context": "annotate:image"}
        return httpx.Response(
            200,
            content=b"{}",
            headers={
                "Set-Cookie": "plugin-secret=abc; Path=/",
                "X-YOAO-Plugin-Duration-Ms": "0",
            },
        )

    async with httpx.MockTransport(respond) as transport:
        for _ in range(2):
            assert await routed_ui_transport.plugin_ui_rpc(
                "inspect",
                {"context": "annotate:image"},
                timeout_seconds=1,
                pinned_transport=transport,
            ) == (b"{}", 0.0)
        with pytest.raises(RoutingUnavailable):
            await routed_ui_transport.plugin_ui_rpc(
                "different_method", {}, timeout_seconds=1, pinned_transport=transport
            )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("response_case", "error_status", "reason"),
    [
        ("overflow", 502, "plugin_rpc_response_too_large"),
        ("upstream_timeout", 504, "plugin_rpc_timeout"),
    ],
)
async def test_ui_rpc_closes_failed_response(
    routed_ui_transport, response_case, error_status, reason
):
    closed = asyncio.Event()

    class ResponseStream(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"1234"
            if response_case == "upstream_timeout":
                await asyncio.Future()
            yield b"5"

        async def aclose(self):
            closed.set()

    async with httpx.MockTransport(
        lambda _: httpx.Response(200, stream=ResponseStream())
    ) as transport:
        with pytest.raises(BackendTransportError) as error:
            await routed_ui_transport.plugin_ui_rpc(
                "inspect",
                {},
                timeout_seconds=0.05,
                max_bytes=4,
                pinned_transport=transport,
            )
        assert error.value.status_code == error_status
        assert error.value.detail == {"reason": reason}
        assert closed.is_set()
