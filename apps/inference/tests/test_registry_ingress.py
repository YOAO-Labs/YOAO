"""The retired environment sync routes cannot register inference backends."""

import pytest

from yoao_inference.pipeline_server import PipelineHttpServer


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path", ["/v1/registry/env-sync", "/v1/registry/env-sync-status"]
)
async def test_environment_registry_routes_are_unavailable(path):
    server = PipelineHttpServer(None, None, "control-token")
    status, _ = await server._dispatch(
        "POST", path, {"authorization": "Bearer control-token"}, b"{}"
    )
    assert status == 404
