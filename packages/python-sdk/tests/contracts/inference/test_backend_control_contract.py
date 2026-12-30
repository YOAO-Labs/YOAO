"""Control RPCs keep UUID/tuple JSON interoperability without relaxing the wire."""

from __future__ import annotations

import uuid

import httpx
import pytest

from yoao.contracts.inference import backend_control_client

from yoao.contracts.inference.backend_control import (
    BACKEND_CONTROL_PROTOCOL,
    BackendControlReply,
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


@pytest.mark.asyncio
async def test_control_pool_never_replays_owner_cookies_or_previous_credentials(
    monkeypatch,
):
    received = []

    async def handle(request):
        received.append(
            (request.headers["authorization"], request.headers.get("cookie"))
        )
        typed = decode_backend_control_request(await request.aread())
        reply = BackendControlReply(
            schema=BACKEND_CONTROL_PROTOCOL,
            request_id=typed.request_id,
            result={"ok": True},
        )
        return httpx.Response(
            200,
            headers={"content-type": "application/json", "set-cookie": "session=old"},
            stream=httpx.ByteStream(backend_control_reply_bytes(reply)),
        )

    monkeypatch.setattr(
        httpx, "AsyncHTTPTransport", lambda **_: httpx.MockTransport(handle)
    )
    for token in ("first", "second"):
        client = BackendControlHttpClient("https://inference.example", token)
        assert (await client.execute(_request())).result == {"ok": True}
    assert received == [("Bearer first", None), ("Bearer second", None)]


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
