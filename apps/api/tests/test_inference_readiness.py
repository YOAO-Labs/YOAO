"""Focused tests for inference readiness diagnostics and node GPU arbiter checks."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from botocore.exceptions import ClientError

from app.api.v1.admin_ml_integrations import _check_import_bucket_versioning
from app.services.plugin_image_resolver import inspect_node_readiness


def _fake_settings(*, mode: str, rollout: bool, gpu_mode: str = "enforce"):
    return SimpleNamespace(
        gpu_arbiter_mode=SimpleNamespace(value=mode),
        gpu_arbiter_rollout_enabled=rollout,
        gpu_arbiter_resources={
            "gpu-node-a/GPU-1": SimpleNamespace(
                node_id="gpu-node-a",
                mode=SimpleNamespace(value=gpu_mode),
                physical_device_token="GPU-1",
            )
        },
        inference_plugin_private_host_allowlist="",
        ml_backend_storage_host="http://127.0.0.1:9000",
        minio_endpoint="127.0.0.1:9000",
        minio_access_key="k",
        minio_secret_key="s",
        minio_secure=False,
        minio_import_bucket="import",
    )


def _sample_node() -> dict:
    return {
        "node_id": "gpu-node-a",
        "deployment": "gpu-node-a",
        "transport": "local",
        "online": True,
        "endpoint_host": "127.0.0.1",
        "allowed_ports": [18100, 18101],
        "occupied_ports": [],
        "available_gpus": [
            {
                "gpu_resource_id": "gpu-node-a/GPU-1",
                "physical_gpu_uuid": "GPU-1",
                "total_mb": 24576,
            }
        ],
    }


async def test_inspect_node_readiness_warns_when_gpu_arbiter_in_observe_mode(
    monkeypatch,
):
    fake_settings = _fake_settings(mode="observe", rollout=False, gpu_mode="observe")
    monkeypatch.setattr("app.services.plugin_image_resolver.settings", fake_settings)
    with (
        patch(
            "app.services.plugin_image_resolver.collect_active_registry_ports_by_host",
            new=AsyncMock(return_value={}),
        ),
        patch(
            "app.services.plugin_image_resolver.get_effective_plugin_allowlist",
            new=AsyncMock(return_value=[]),
        ),
    ):
        report = await inspect_node_readiness(MagicMock(), _sample_node())
    gpu_check = next(c for c in report["checks"] if c["key"] == "gpu_arbiter")
    assert gpu_check["status"] == "action_required"
    assert "仅监控" in gpu_check["message"]


async def test_inspect_node_readiness_ready_when_gpu_arbiter_enforced(monkeypatch):
    fake_settings = _fake_settings(mode="enforce", rollout=True, gpu_mode="enforce")
    monkeypatch.setattr("app.services.plugin_image_resolver.settings", fake_settings)
    with (
        patch(
            "app.services.plugin_image_resolver.collect_active_registry_ports_by_host",
            new=AsyncMock(return_value={}),
        ),
        patch(
            "app.services.plugin_image_resolver.get_effective_plugin_allowlist",
            new=AsyncMock(return_value=[]),
        ),
    ):
        report = await inspect_node_readiness(MagicMock(), _sample_node())
    gpu_check = next(c for c in report["checks"] if c["key"] == "gpu_arbiter")
    assert gpu_check["status"] == "ok"


def test_check_import_bucket_versioning_reports_enabled_and_access_denied():
    fake_client = MagicMock()
    fake_client.get_bucket_versioning.return_value = {"Status": "Enabled"}
    with patch("boto3.client", return_value=fake_client):
        ok_item = _check_import_bucket_versioning()
    assert ok_item.status == "ok"
    assert ok_item.key == "storage_inputs"

    fake_client.get_bucket_versioning.side_effect = ClientError(
        {"Error": {"Code": "AccessDenied", "Message": "Access Denied"}},
        "GetBucketVersioning",
    )
    with patch("boto3.client", return_value=fake_client):
        denied_item = _check_import_bucket_versioning()
    assert denied_item.status == "action_required"
    assert "GetBucketVersioning" in denied_item.message
