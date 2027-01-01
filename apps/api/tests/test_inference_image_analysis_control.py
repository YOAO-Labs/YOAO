"""The production API control adapter must bind image analysis to an execution scope."""

import json
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from yoao.contracts.inference.backend_control import (
    BACKEND_CONTROL_PROTOCOL,
    BackendControlReply,
    backend_control_reply_bytes,
    decode_backend_control_request,
)
from yoao.contracts.inference.backend_control_client import (
    BackendControlHttpClient,
    BackendControlUnavailable,
)

from app.services import inference_control_context
from app.services.inference_backend_control import backend_control_service


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["ok", "revoked", "wrong_revision"])
async def test_analysis_reauthorizes_after_acquire_before_capture_and_dispatch(
    monkeypatch, outcome
):
    registry_id = uuid.uuid4()
    scope = SimpleNamespace(id=uuid.uuid4(), capability="c" * 64)
    events = []

    async def acquire(**kwargs):
        assert kwargs["registry_id"] == registry_id and kwargs["mode"] == "direct"
        events.append("acquire")
        return scope

    async def before_dispatch():
        events.append("authorize")
        if outcome == "revoked":
            raise PermissionError("revoked")

    async def capture(_sql, params):
        assert params["purpose"] == "execution"
        binding = json.loads(params["binding_json"])
        assert binding["scope_id"] == str(scope.id)
        assert binding["attempt_id"] == str(params["request_id"])
        events.append("capture")
        return {"status": "ok", "subject": "v1.AAAA"}

    async def commit():
        events.append("commit")

    def dispatch(http_request):
        events.append("dispatch")
        assert http_request.url.path == "/v1/backends/control"
        request = decode_backend_control_request(http_request.content)
        assert request.operation == "plugin_image_analysis"
        assert request.binding.scope_id == scope.id
        assert request.binding.capability == scope.capability
        assert request.body["model_variants"] == {"size": "small"}
        reply = BackendControlReply(
            schema=BACKEND_CONTROL_PROTOCOL,
            request_id=request.request_id,
            result={
                "installation_revision": 5 if outcome == "wrong_revision" else 4,
                "result": {"task_id": request.body["payload"]["task_id"]},
            },
        )
        return httpx.Response(
            200,
            headers={"Content-Type": "application/json"},
            stream=httpx.ByteStream(backend_control_reply_bytes(reply)),
        )

    close = AsyncMock()
    monkeypatch.setattr(
        inference_control_context,
        "RoutingAuthority",
        lambda: SimpleNamespace(acquire=acquire, close=close),
    )
    monkeypatch.setattr(
        inference_control_context,
        "backend_control_http_client",
        lambda: BackendControlHttpClient("https://inference.example", "token"),
    )
    monkeypatch.setattr(
        httpx, "AsyncHTTPTransport", lambda **_: httpx.MockTransport(dispatch)
    )
    service = backend_control_service(SimpleNamespace(scalar=capture, commit=commit))
    task_id = str(uuid.uuid4())
    call = service.plugin_image_analysis(
        registry_id,
        panel_id="heatmap-inspector",
        method="analyze_heatmap",
        expected_revision=4,
        timeout_ms=15000,
        payload={"task_id": task_id},
        model_variants={"size": "small"},
        before_dispatch=before_dispatch,
    )
    if outcome == "revoked":
        with pytest.raises(PermissionError, match="revoked"):
            await call
        assert events == ["acquire", "authorize"]
        close.assert_awaited_once_with(scope, "cancel")
        return
    if outcome == "wrong_revision":
        with pytest.raises(BackendControlUnavailable):
            await call
    else:
        result = await call
        assert result["result"]["task_id"] == task_id
        close.assert_awaited_once_with(scope, "success")
    assert events == ["acquire", "authorize", "capture", "commit", "dispatch"]
