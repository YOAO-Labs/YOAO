"""Control RPCs keep UUID/tuple JSON interoperability without relaxing the wire."""

from __future__ import annotations

import asyncio
import json
import uuid
from contextlib import asynccontextmanager

import httpx
import pytest

from yoao.contracts.inference import backend_control_client
from yoao.contracts.inference.backend_control import (
    BACKEND_CONTROL_PROTOCOL,
    BackendControlReply,
    BackendControlRequest,
    BackendRequestOnlyEndpoint,
    BackendRequestOnlyProbeRequest,
    backend_control_reply_bytes,
    backend_control_request_bytes,
    decode_backend_control_reply,
    decode_backend_control_request,
)
from yoao.contracts.inference.backend_control_client import (
    BackendControlHttpClient,
    BackendControlUnavailable,
    backend_control_transport_pool,
)
from yoao.contracts.inference.backend_endpoint import (
    BackendEndpointBinding,
    make_backend_endpoint_subject,
)


def _request():
    return BackendRequestOnlyProbeRequest(
        kind="request_only",
        schema=BACKEND_CONTROL_PROTOCOL,
        operation="environment_observation",
        request_id=uuid.uuid4(),
        endpoints=(
            BackendRequestOnlyEndpoint(url="https://one.example/base/"),
            BackendRequestOnlyEndpoint(url="https://two.example/"),
        ),
        timeout_seconds=2,
    )


def test_control_request_json_preserves_uuid_and_endpoint_array():
    request = _request()
    decoded = decode_backend_control_request(backend_control_request_bytes(request))
    assert decoded == request
    assert isinstance(decoded.request_id, uuid.UUID)
    assert isinstance(decoded.endpoints, tuple)


@pytest.mark.parametrize(
    "defect", ["read_subject", "wrong_scope", "unbound", "variants"]
)
def test_image_analysis_requires_bound_execution_and_exact_selection(defect):
    request_id = uuid.uuid4()
    registry_id = uuid.uuid4()
    binding = BackendEndpointBinding(
        kind="scope",
        scope_id=uuid.uuid4(),
        control_id=None,
        attempt_id=request_id,
        capability="c" * 64,
    )
    subject = make_backend_endpoint_subject(
        registry_id,
        request_id=request_id,
        purpose="execution",
        binding=binding,
        subject="v1.AAAA",
    )
    request = BackendControlRequest(
        kind="registered",
        schema=BACKEND_CONTROL_PROTOCOL,
        operation="plugin_image_analysis",
        request_id=request_id,
        registry_id=registry_id,
        endpoint_subject=subject,
        binding=binding,
        body={
            "method": "analyze",
            "panel_id": "inspector",
            "expected_revision": 1,
            "timeout_ms": 15000,
            "model_variants": {"size": "base"},
            "payload": {"model_id": "classifier"},
        },
    )
    wire = request.model_dump(mode="json", by_alias=True)
    if defect == "read_subject":
        wire["endpoint_subject"].update(purpose="backend_read", authority=None)
        wire["binding"] = None
    elif defect == "wrong_scope":
        wire["binding"]["scope_id"] = str(uuid.uuid4())
    elif defect == "unbound":
        wire["binding"] = None
    else:
        wire["body"]["model_variants"]["size"] = 1
    with pytest.raises(ValueError, match="invalid backend control request"):
        decode_backend_control_request(json.dumps(wire))


def test_control_reply_json_preserves_request_binding_and_observation_array():
    request = _request()
    reply = BackendControlReply(
        schema=BACKEND_CONTROL_PROTOCOL,
        request_id=request.request_id,
        result={"results": [{"url": "https://one.example/base/", "ok": True}]},
    )
    raw = backend_control_reply_bytes(reply)
    assert decode_backend_control_reply(request, raw) == reply
    with pytest.raises(ValueError):
        decode_backend_control_reply(_request(), raw)


@pytest.mark.parametrize("defect", ["duplicate_request", "nonfinite_timeout"])
def test_control_request_rejects_duplicate_or_nonfinite_json(defect):
    raw = backend_control_request_bytes(_request())
    if defect == "duplicate_request":
        raw = b'{"request_id":"duplicate",' + raw[1:]
    else:
        raw = raw.replace(b'"timeout_seconds":2', b'"timeout_seconds":NaN')
    with pytest.raises(ValueError):
        decode_backend_control_request(raw)


@asynccontextmanager
async def _control_owner(*, stall=False):
    requests = asyncio.Queue()
    connections = {}

    async def handle(reader, writer):
        disconnected = asyncio.Event()
        try:
            while await reader.readline():
                raw_headers = await reader.readuntil(b"\r\n\r\n")
                headers = httpx.Headers(
                    tuple(line.split(b": ", 1))
                    for line in raw_headers[:-4].split(b"\r\n")
                )
                typed = decode_backend_control_request(
                    await reader.readexactly(int(headers["content-length"]))
                )
                requests.put_nowait((headers, disconnected))
                if stall:
                    await reader.read()
                    return
                reply = backend_control_reply_bytes(
                    BackendControlReply(
                        schema=BACKEND_CONTROL_PROTOCOL,
                        request_id=typed.request_id,
                        result={"ok": True},
                    )
                )
                writer.write(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                    b"Set-Cookie: session=old; Path=/\r\n"
                    + f"Content-Length: {len(reply)}\r\n\r\n".encode()
                    + reply
                )
                await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()
            disconnected.set()

    def accept(reader, writer):
        connections[writer] = asyncio.create_task(handle(reader, writer))

    async with await asyncio.start_server(accept, "127.0.0.1", 0) as server:
        try:
            port = server.sockets[0].getsockname()[1]
            yield f"http://127.0.0.1:{port}", requests
        finally:
            for writer in connections:
                writer.close()
            await asyncio.gather(*connections.values())


@pytest.mark.asyncio
async def test_control_pool_reuses_connection_without_replaying_credentials():
    async with _control_owner() as (url, requests):
        started = asyncio.Event()

        async def execute_requests():
            await started.wait()
            for token in ("first", "second"):
                client = BackendControlHttpClient(url, token)
                assert (await client.execute(_request())).result == {"ok": True}

        background = asyncio.create_task(execute_requests())
        async with backend_control_transport_pool():
            started.set()
            await asyncio.wait_for(background, 2)
            first, first_disconnected = requests.get_nowait()
            second, second_disconnected = requests.get_nowait()
            assert first_disconnected is second_disconnected
            assert not first_disconnected.is_set()
            assert [first["authorization"], second["authorization"]] == [
                "Bearer first",
                "Bearer second",
            ]
            assert "cookie" not in first
            assert "cookie" not in second
        await asyncio.wait_for(first_disconnected.wait(), 2)


def test_control_closes_unmanaged_connections_before_disposable_loops_exit():
    async def run_requests():
        async with _control_owner() as (url, requests):
            client = BackendControlHttpClient(url, "token")
            for _ in range(2):
                assert (await client.execute(_request())).result == {"ok": True}
                _, disconnected = requests.get_nowait()
                await asyncio.wait_for(disconnected.wait(), 2)

    for _ in range(2):
        asyncio.run(run_requests())


@pytest.mark.asyncio
@pytest.mark.parametrize("timeout_seconds", [None, 0.25], ids=["cancel", "timeout"])
async def test_control_closes_unmanaged_connections_on_interruption(timeout_seconds):
    async with _control_owner(stall=True) as (url, requests):
        client = BackendControlHttpClient(url, "token", timeout_seconds=timeout_seconds)
        call = asyncio.create_task(client.execute(_request()))
        try:
            _, disconnected = await asyncio.wait_for(requests.get(), 2)
            if timeout_seconds is None:
                call.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await call
            else:
                with pytest.raises(BackendControlUnavailable):
                    await asyncio.wait_for(call, 2)
            await asyncio.wait_for(disconnected.wait(), 2)
        finally:
            if not call.done():
                call.cancel()
                await asyncio.gather(call, return_exceptions=True)


@pytest.mark.asyncio
async def test_control_rejects_oversized_stream_before_reading_the_rest(monkeypatch):
    class OversizedBody(httpx.AsyncByteStream):
        closed = False

        async def __aiter__(self):
            yield b"1234"
            yield b"5"
            pytest.fail("continued reading past the reply limit")

        async def aclose(self):
            self.closed = True

    body = OversizedBody()
    response = httpx.Response(
        200, headers={"content-type": "application/json"}, stream=body
    )
    monkeypatch.setattr(backend_control_client, "BACKEND_CONTROL_REPLY_MAX_BYTES", 4)
    monkeypatch.setattr(
        httpx, "AsyncHTTPTransport", lambda **_: httpx.MockTransport(lambda _: response)
    )
    with pytest.raises(BackendControlUnavailable):
        await BackendControlHttpClient("https://inference.example", "token").execute(
            _request()
        )
    assert body.closed
