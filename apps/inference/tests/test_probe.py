from __future__ import annotations

import uuid

import httpx
import pytest

from yoao.contracts.inference.capabilities import CapabilityLimits
from yoao.contracts.inference.master_key import (
    INFERENCE_KEY_FILE_ENV_VAR,
    generate_master_key,
)
from yoao_inference import (
    BackendSetupLocator,
    fetch_backend_setup,
    probe_backend_capabilities,
)
from yoao_inference.plugin_credential_crypto import encrypt_plugin_token

_TEST_FERNET_KEY = generate_master_key()


@pytest.fixture(autouse=True)
def _set_inference_key(tmp_path, monkeypatch):
    path = tmp_path / "inference.key"
    path.write_text(_TEST_FERNET_KEY, encoding="ascii")
    monkeypatch.setenv(INFERENCE_KEY_FILE_ENV_VAR, str(path))


class Response:
    status_code = 200

    def __init__(self, value):
        self.value = value

    def raise_for_status(self):
        return None

    def json(self):
        return self.value


class AsyncClient:
    calls = []
    init_options = []
    value = {"name": "backend", "supported_prompts": ["none"]}
    error = None

    def __init__(
        self,
        *,
        timeout,
        trust_env=False,
        follow_redirects=False,
        transport=None,
    ):
        self.timeout = timeout
        type(self).init_options.append(
            {
                "trust_env": trust_env,
                "follow_redirects": follow_redirects,
                "has_transport": transport is not None,
            }
        )
        if type(self).error is not None:
            raise type(self).error

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        return None

    async def get(self, url, *, headers):
        type(self).calls.append((url, headers, self.timeout))
        if type(self).error is not None:
            raise type(self).error
        return Response(type(self).value)


@pytest.fixture
def setup_client(monkeypatch):
    AsyncClient.calls = []
    AsyncClient.init_options = []
    AsyncClient.value = {"name": "backend", "supported_prompts": ["none"]}
    AsyncClient.error = None
    monkeypatch.setattr(httpx, "AsyncClient", AsyncClient)


def _locator():
    return BackendSetupLocator(
        id=uuid.uuid4(),
        url="http://backend/",
        auth_method="token",
        auth_token=encrypt_plugin_token("secret-token", _TEST_FERNET_KEY),
        extra_params={"max_concurrency": 3},
    )


@pytest.mark.asyncio
async def test_setup_probe_uses_current_url_auth_headers_and_timeout(setup_client):
    locator = _locator()
    setup = await fetch_backend_setup(locator, timeout=7.5)

    assert setup == AsyncClient.value
    assert AsyncClient.calls == [
        (
            "http://backend/setup",
            {
                "Content-Type": "application/json",
                "Authorization": "Bearer secret-token",
                "Cache-Control": "no-cache",
            },
            7.5,
        )
    ]


@pytest.mark.asyncio
async def test_setup_probe_omits_auth_for_non_token_methods(setup_client):
    locator = BackendSetupLocator(
        id=uuid.uuid4(),
        url="http://backend",
        auth_method="none",
        auth_token="unused",
    )
    await fetch_backend_setup(locator, timeout=3.0)
    assert AsyncClient.calls[0][1] == {
        "Content-Type": "application/json",
        "Cache-Control": "no-cache",
    }
    assert AsyncClient.init_options == [
        {"trust_env": False, "follow_redirects": False, "has_transport": True}
    ]


@pytest.mark.asyncio
async def test_setup_probe_fails_closed_when_token_auth_missing_credential(
    setup_client,
):
    for missing in (None, ""):
        locator = BackendSetupLocator(
            id=uuid.uuid4(),
            url="http://backend",
            auth_method="token",
            auth_token=missing,
        )
        with pytest.raises(ValueError, match="backend authentication token is missing"):
            await fetch_backend_setup(locator, timeout=3.0)
        assert await probe_backend_capabilities(locator, timeout=3.0) is None
    assert AsyncClient.calls == []


@pytest.mark.asyncio
async def test_probe_fails_open_for_constructor_network_and_normalization_errors(
    setup_client, monkeypatch
):
    locator = _locator()
    AsyncClient.error = RuntimeError("transport unavailable")
    assert await probe_backend_capabilities(locator, timeout=1.0) is None
    with pytest.raises(RuntimeError, match="transport unavailable"):
        await fetch_backend_setup(locator, timeout=1.0)

    AsyncClient.error = None
    AsyncClient.value = {
        "models": [{"id": "invalid", "supported_geometric_outputs": 12}]
    }
    assert await probe_backend_capabilities(locator, timeout=1.0) is None

    def bad_constructor(**_):
        raise RuntimeError("client construction failed")

    monkeypatch.setattr(httpx, "AsyncClient", bad_constructor)
    assert await probe_backend_capabilities(locator, timeout=1.0) is None


@pytest.mark.asyncio
async def test_probe_preserves_client_constructor_coercion_before_http(setup_client):
    locator = BackendSetupLocator(
        id=uuid.uuid4(),
        url="http://backend",
        auth_method="none",
        auth_token=None,
        extra_params={"max_concurrency": "invalid"},
    )

    assert await probe_backend_capabilities(locator, timeout=1.0) is None
    assert AsyncClient.calls == []

    assert await fetch_backend_setup(locator, timeout=1.0) == AsyncClient.value
    assert len(AsyncClient.calls) == 1


@pytest.mark.asyncio
async def test_probe_normalizes_capabilities_with_caller_limits(setup_client):
    AsyncClient.value = {
        "models": [
            {
                "id": "tracker",
                "task": "tracker",
                "supported_trackers": ["sam3_video"],
                "max_window_frames": 64,
            }
        ]
    }
    result = await probe_backend_capabilities(
        _locator(),
        timeout=2.0,
        limits=CapabilityLimits(
            video_tracker_window_size_frames=24,
            video_tracker_sam3_window_size_frames=8,
        ),
    )
    assert result["models"][0]["max_window_frames"] == 8
