"""End-to-end D0b tests: per-target catalog matrix, unified resolver, shared weight cache, two real plugins."""

from __future__ import annotations

import hashlib
import importlib.util
import json
from pathlib import Path
import sys
import tarfile
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
import pytest

REPO_ROOT = Path(__file__).resolve().parents[3]
SCRIPTS_OPS = REPO_ROOT / "scripts/ops"
if str(SCRIPTS_OPS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_OPS))

from app.api.v1 import admin_plugin_bundles, admin_plugin_deployments  # noqa: E402
from app.api.v1.admin_plugin_bundles import router as bundles_router  # noqa: E402
from app.api.v1.admin_plugin_deployments import router as deployments_router  # noqa: E402
from app.db.enums import UserRole  # noqa: E402
from app.deps import get_current_user, get_db  # noqa: E402
from app.services.identity_contracts import IdentityActorFacts  # noqa: E402
from app.services.plugin_catalog_sync import (  # noqa: E402
    PluginCatalogCacheStore,
    get_builtin_official_catalog_item,
    get_official_catalog_item,
)
from app.services.plugin_deploy_operations import PluginDeployJobStore  # noqa: E402
from app.services.plugin_image_resolver import (  # noqa: E402
    NodeTargetPlatformStore,
    TargetUnsupportedImageError,
    resolve_oci_image_reference,
)
from app.services.plugin_offline_bundle import (  # noqa: E402
    OfflineBundleError,
    OfflineBundleExportStore,
    resolve_plugin_delivery_target,
    verify_offline_bundle_tar_gz_path,
)
from app.services.plugin_update_service import evaluate_installation_update_status  # noqa: E402
import plugin_bundle_exporter  # noqa: E402
from plugin_bundle_exporter import (  # noqa: E402
    LocalBundleExportTransport,
    execute_offline_bundle_export_job,
)
import plugin_ssh_deployer  # noqa: E402
from yoao._plugin_uv import (  # noqa: E402
    prepare_uv_package_weights,
    release_uv_package_weights,
    validate_uv_package_source,
)
from yoao.plugin_artifact_cache import (  # noqa: E402
    ArtifactRedistributionDeniedError,
    DownloadStreamResponse,
    PluginArtifactCache,
    WeightArtifactSpec,
)


def _load_deployer_runner_module():
    path = REPO_ROOT / "scripts/ops/plugin-deployer-runner.py"
    spec = importlib.util.spec_from_file_location("plugin_deployer_runner_d0b", path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules["plugin_deployer_runner_d0b"] = mod
    spec.loader.exec_module(mod)
    return mod


def _make_admin_app(*routers) -> FastAPI:
    app = FastAPI()
    for router in routers:
        app.include_router(router, prefix="/api/v1")

    admin_id = uuid4()

    async def _fake_user() -> IdentityActorFacts:
        return IdentityActorFacts(
            id=admin_id,
            name="super",
            email="super@example.com",
            role=UserRole.SUPER_ADMIN,
            is_active=True,
        )

    class _FakeDB:
        async def commit(self):
            return None

        async def rollback(self):
            return None

    async def _fake_db():
        yield _FakeDB()

    app.dependency_overrides[get_current_user] = _fake_user
    app.dependency_overrides[get_db] = _fake_db
    return app


@pytest.mark.asyncio
async def test_catalog_sync_publishes_two_real_plugins_target_matrices_and_detects_license_change(
    tmp_path: Path,
):
    rapid_det_sha = "4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae"
    yolo_w_sha = "f59b3d833e2ff32e194b5bb8e08d211dc7c5bdf144b90d2c8412c47ccfc83b36"
    rapid_lock = b"version = 1\n# rapidocr lock\n"
    yolo_lock = b"version = 1\n# yolo lock\n"

    rapid_artifacts = {
        "python_version": ">=3.10",
        "entrypoint": ["python", "-m", "uvicorn", "main:app", "--host", "0.0.0.0"],
        "weights": [
            {
                "id": "v5/det/ch_PP-OCRv5_mobile_det.onnx",
                "path": "models/v5/det/ch_PP-OCRv5_mobile_det.onnx",
                "size_bytes": 4819576,
                "sha256": rapid_det_sha,
                "license": "Apache-2.0",
                "redistributable": True,
                "auth_scope": "public",
                "source_url": "https://weights.example/rapidocr/det.onnx",
            }
        ],
        "target_artifacts": [
            {
                "os": "linux",
                "arch": "amd64",
                "device": "cpu",
                "execution_mode": "container",
                "python_version": ">=3.10",
                "artifact": f"ghcr.io/yoao-labs/plugin-rapidocr@sha256:{'1' * 64}",
                "lockfile": "uv.lock",
                "entrypoint": [
                    "python",
                    "-m",
                    "uvicorn",
                    "main:app",
                    "--host",
                    "0.0.0.0",
                ],
            },
            {
                "os": "linux",
                "arch": "arm64",
                "device": "cpu",
                "execution_mode": "uv_venv",
                "python_version": ">=3.10",
                "lockfile": "uv.lock",
                "entrypoint": [
                    "python",
                    "-m",
                    "uvicorn",
                    "main:app",
                    "--host",
                    "0.0.0.0",
                ],
            },
        ],
    }

    yolo_artifacts = {
        "python_version": ">=3.11,<3.14",
        "entrypoint": ["python", "-m", "uvicorn", "main:app", "--host", "0.0.0.0"],
        "weights": [
            {
                "id": "yolov8n.pt",
                "path": "models/yolov8n.pt",
                "size_bytes": 6549796,
                "sha256": yolo_w_sha,
                "license": "AGPL-3.0-only",
                "redistributable": False,
                "auth_scope": "license:agpl-3.0",
                "source_url": "https://weights.example/yolo/yolov8n.pt",
            }
        ],
        "target_artifacts": [
            {
                "os": "linux",
                "arch": "amd64",
                "device": "cuda",
                "execution_mode": "container",
                "python_version": ">=3.11,<3.14",
                "artifact": f"ghcr.io/yoao-labs/plugin-yolo@sha256:{'2' * 64}",
                "lockfile": "uv.lock",
                "entrypoint": [
                    "python",
                    "-m",
                    "uvicorn",
                    "main:app",
                    "--host",
                    "0.0.0.0",
                ],
            }
        ],
    }

    tree_entries = [
        {"type": "blob", "path": "plugins/inference/rapidocr/pyproject.toml"},
        {"type": "blob", "path": "plugins/inference/rapidocr/uv.lock"},
        {"type": "blob", "path": "plugins/inference/rapidocr/catalog-artifacts.json"},
        {"type": "blob", "path": "plugins/inference/yolo/pyproject.toml"},
        {"type": "blob", "path": "plugins/inference/yolo/uv.lock"},
        {"type": "blob", "path": "plugins/inference/yolo/catalog-artifacts.json"},
    ]

    files_map: dict[str, bytes] = {
        "plugins/inference/rapidocr/pyproject.toml": (
            b'[project]\nname = "yoao-rapidocr-plugin"\nversion = "0.1.0"\n'
            b'requires-python = ">=3.10"\ndescription = "RapidOCR OCR plugin"\n'
        ),
        "plugins/inference/rapidocr/uv.lock": rapid_lock,
        "plugins/inference/rapidocr/catalog-artifacts.json": json.dumps(
            rapid_artifacts
        ).encode("utf-8"),
        "plugins/inference/yolo/pyproject.toml": (
            b'[project]\nname = "yoao-yolo-plugin"\nversion = "0.1.0"\n'
            b'requires-python = ">=3.11,<3.14"\nlicense = "AGPL-3.0-only"\n'
            b'description = "YOLO detection plugin"\n'
        ),
        "plugins/inference/yolo/uv.lock": yolo_lock,
        "plugins/inference/yolo/catalog-artifacts.json": json.dumps(
            yolo_artifacts
        ).encode("utf-8"),
    }

    async def fake_json_fetcher(url: str):
        if "/commits/" in url:
            return 200, {"sha": "abc123", "commit": {"tree": {"sha": "tree123"}}}
        return 200, {"sha": "tree123", "truncated": False, "tree": tree_entries}

    async def fake_bytes_fetcher(url: str, _max_bytes: int):
        for rel, body in files_map.items():
            if url.endswith(rel):
                return 200, body
        return 404, b""

    store = PluginCatalogCacheStore(tmp_path / "catalog-cache")
    synced1 = await store.sync(
        repo="YOAO-Labs/YOAO-Plugins",
        ref="main",
        json_fetcher=fake_json_fetcher,
        bytes_fetcher=fake_bytes_fetcher,
    )
    assert synced1.added_ids == ["rapidocr", "yolo"]
    by_id = {item.catalog_id: item for item in synced1.items}

    rapid = by_id["rapidocr"]
    assert rapid.python_version == ">=3.10"
    assert rapid.lockfile == "uv.lock"
    assert rapid.lockfile_sha256 == hashlib.sha256(rapid_lock).hexdigest()
    assert len(rapid.target_artifacts) == 2
    assert rapid.target_artifacts[1].arch == "arm64"
    assert (
        rapid.target_artifacts[1].lockfile_sha256
        == hashlib.sha256(rapid_lock).hexdigest()
    )
    assert rapid.weights[0].sha256 == rapid_det_sha
    assert rapid.weights[0].redistributable is True

    yolo = by_id["yolo"]
    assert yolo.python_version == ">=3.11,<3.14"
    assert yolo.weights[0].sha256 == yolo_w_sha
    assert yolo.weights[0].redistributable is False
    assert yolo.weights[0].auth_scope == "license:agpl-3.0"

    cached_yolo = get_official_catalog_item(
        "yolo", catalog_cache_dir=tmp_path / "catalog-cache"
    )
    assert cached_yolo is not None
    assert cached_yolo.target_artifacts[0].device == "cuda"

    rapid_artifacts["weights"][0]["redistributable"] = False
    rapid_artifacts["weights"][0]["license"] = "NonCommercial-1.0"
    files_map["plugins/inference/rapidocr/catalog-artifacts.json"] = json.dumps(
        rapid_artifacts
    ).encode("utf-8")
    synced2 = await store.sync(
        repo="YOAO-Labs/YOAO-Plugins",
        ref="main",
        json_fetcher=fake_json_fetcher,
        bytes_fetcher=fake_bytes_fetcher,
    )
    assert synced2.updated_ids == ["rapidocr"]
    assert synced2.unchanged_count == 1
    updated_rapid = get_official_catalog_item(
        "rapidocr", catalog_cache_dir=tmp_path / "catalog-cache"
    )
    assert updated_rapid is not None
    assert updated_rapid.weights[0].redistributable is False

    assert get_builtin_official_catalog_item("rapidocr") is not None
    assert get_builtin_official_catalog_item("yolo") is not None


@pytest.mark.asyncio
async def test_oci_image_resolver_picks_target_arch_never_hardcodes_amd64():
    amd64_digest = f"sha256:{'a' * 64}"
    arm64_digest = f"sha256:{'b' * 64}"
    amd64_cfg = f"sha256:{'c' * 64}"
    arm64_cfg = f"sha256:{'d' * 64}"

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.endswith("/manifests/multi"):
            return httpx.Response(
                200,
                json={
                    "manifests": [
                        {
                            "digest": amd64_digest,
                            "platform": {"os": "linux", "architecture": "amd64"},
                        },
                        {
                            "digest": arm64_digest,
                            "platform": {"os": "linux", "architecture": "arm64"},
                        },
                    ]
                },
            )
        if path.endswith(f"/manifests/{amd64_digest}"):
            return httpx.Response(200, json={"config": {"digest": amd64_cfg}})
        if path.endswith(f"/manifests/{arm64_digest}"):
            return httpx.Response(200, json={"config": {"digest": arm64_cfg}})
        if path.endswith(f"/blobs/{amd64_cfg}"):
            return httpx.Response(
                200,
                json={
                    "os": "linux",
                    "architecture": "amd64",
                    "config": {
                        "Labels": {
                            "io.yoao.plugin.manifest": json.dumps(
                                {
                                    "plugin_id": "rapidocr",
                                    "version": "1.0.0",
                                    "device": "cpu",
                                }
                            )
                        }
                    },
                },
            )
        if path.endswith(f"/blobs/{arm64_cfg}"):
            return httpx.Response(
                200,
                json={
                    "os": "linux",
                    "architecture": "arm64",
                    "config": {
                        "Labels": {
                            "io.yoao.plugin.manifest": json.dumps(
                                {
                                    "plugin_id": "rapidocr",
                                    "version": "1.0.0",
                                    "device": "cpu",
                                }
                            )
                        }
                    },
                },
            )
        return httpx.Response(404)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        arm_res = await resolve_oci_image_reference(
            "ghcr.io/yoao-labs/plugin-rapidocr:multi",
            allowed_image_hosts=["ghcr.io"],
            target_os="linux",
            target_arch="arm64",
            target_device="cpu",
            http_client=client,
        )
        assert arm_res["digest"] == arm64_digest
        assert arm_res["target_arch"] == "arm64"

        amd_res = await resolve_oci_image_reference(
            "ghcr.io/yoao-labs/plugin-rapidocr:multi",
            allowed_image_hosts=["ghcr.io"],
            target_os="linux",
            target_arch="amd64",
            target_device="cpu",
            http_client=client,
        )
        assert amd_res["digest"] == amd64_digest
        assert amd_res["target_arch"] == "amd64"

        with pytest.raises(TargetUnsupportedImageError) as os_err:
            await resolve_oci_image_reference(
                "ghcr.io/yoao-labs/plugin-rapidocr:multi",
                allowed_image_hosts=["ghcr.io"],
                target_os="darwin",
                target_arch="arm64",
                target_device="cpu",
                http_client=client,
            )
        assert os_err.value.error_code == "plugin_target_unsupported"
        assert len(os_err.value.supported_targets) == 2

        with pytest.raises(TargetUnsupportedImageError) as dev_err:
            await resolve_oci_image_reference(
                "ghcr.io/yoao-labs/plugin-rapidocr:multi",
                allowed_image_hosts=["ghcr.io"],
                target_os="linux",
                target_arch="arm64",
                target_device="cuda",
                http_client=client,
            )
        assert dev_err.value.reason == "unsupported_device"


def test_local_deploy_and_offline_endpoints_reject_unsupported_target_without_source_dir_prompt(
    tmp_path: Path, monkeypatch
):
    store = PluginDeployJobStore(tmp_path / "ops")
    store.record_node_heartbeat(
        {
            "deployment": "edge-arm64",
            "runner_id": "runner-arm64",
            "endpoint_host": "10.0.0.20",
            "hostname": "jetson-edge",
            "host_os": "linux",
            "host_arch": "arm64",
            "python_version": "3.12.3",
            "transport": "http",
            "allowed_image_hosts": ["ghcr.io"],
            "docker_network": "yoao-plugins",
            "allowed_ports": [18105],
            "occupied_ports": [],
            "available_gpus": [],
            "owned_installations": [],
            "docker_available": True,
            "uv_available": True,
            "execution_modes": ["container", "uv_venv"],
            "allowed_build_roots": [str(tmp_path / "plugins")],
        }
    )
    NodeTargetPlatformStore(store.directory).write(
        "edge-arm64",
        host_os="linux",
        host_arch="arm64",
        python_version="3.12.3",
    )
    monkeypatch.setattr(
        admin_plugin_deployments, "get_plugin_deploy_store", lambda: store
    )
    monkeypatch.setattr(admin_plugin_bundles, "get_plugin_deploy_store", lambda: store)

    app = _make_admin_app(deployments_router, bundles_router)
    client = TestClient(app)

    res_unsupported = client.post(
        "/api/v1/admin/plugin-deployments/resolve-target",
        json={
            "plugin_id": "yolo",
            "deployment": "edge-arm64",
            "execution_mode": "uv_venv",
            "device": "cpu",
        },
    )
    assert res_unsupported.status_code == 422
    detail = res_unsupported.json()["detail"]
    assert detail["error_code"] == "plugin_target_unsupported"
    assert detail["target"]["arch"] == "arm64"
    assert len(detail["supported_targets"]) >= 1
    assert "源码目录" not in detail["message"]

    res_supported = client.post(
        "/api/v1/admin/plugin-deployments/resolve-target",
        json={
            "plugin_id": "rapidocr",
            "deployment": "edge-arm64",
            "execution_mode": "uv_venv",
            "device": "cpu",
        },
    )
    assert res_supported.status_code == 200
    body = res_supported.json()
    assert body["plugin_id"] == "rapidocr"
    assert body["target"]["arch"] == "arm64"
    assert len(body["weights"]) >= 1

    res_darwin = client.post(
        "/api/v1/admin/plugin-bundles/manual-plan",
        json={
            "plugin_id": "rapidocr",
            "execution_mode": "uv_venv",
            "device": "cpu",
            "target_os": "darwin",
            "target_arch": "arm64",
            "host_port": 8005,
        },
    )
    assert res_darwin.status_code == 422
    darwin_detail = res_darwin.json()["detail"]
    assert darwin_detail["error_code"] == "plugin_target_unsupported"
    assert darwin_detail["reason"] == "unsupported_os"


def test_ssh_deploy_resolves_image_by_remote_target_arch_not_relay_host(
    tmp_path: Path, monkeypatch
):
    runner_mod = _load_deployer_runner_module()
    store = PluginDeployJobStore(tmp_path / "ops")
    observed_resolve_calls: list[tuple[str, str | None, str | None]] = []

    arm64_pinned = f"ghcr.io/yoao-labs/plugin-rapidocr@sha256:{'e' * 64}"

    def fake_resolver(
        image_ref: str, *, target_os: str | None = None, target_arch: str | None = None
    ):
        observed_resolve_calls.append((image_ref, target_os, target_arch))
        return arm64_pinned

    fake_api = SimpleNamespace(plugins=MagicMock())
    runner = runner_mod.PluginDeployerRunner(
        store=store,
        deployment="relay-amd64",
        state_root=tmp_path / "state",
        api_url="http://127.0.0.1:8000",
        docker_network="yoao-plugins",
        allowed_image_hosts=["ghcr.io"],
        allowed_ports=[18105],
        api_client=fake_api,
        runtime=MagicMock(),
        image_resolver=fake_resolver,
        ssh_credential_consumer=lambda cid, **_kw: {
            "auth_method": "password",
            "password": "ephemeral-pass",
        },
        ssh_client_factory=lambda **_kw: MagicMock(),
    )
    runner.host_os = "linux"
    runner.host_arch = "amd64"

    remote_arm64_facts = plugin_ssh_deployer.RemoteHostFacts(
        arch="aarch64",
        os_name="linux",
        python_version="3.12.2",
        docker_available=True,
        uv_available=True,
        free_disk_mb=4096,
        gpus=[],
        port_in_use=False,
        remote_has_image=True,
        remote_can_pull=True,
    )

    monkeypatch.setattr(
        "plugin_ssh_deployer.inspect_remote_host",
        lambda *_a, **_kw: remote_arm64_facts,
    )

    def stop_after_resolve(_client, *, image_ref, facts, **_kw):
        assert image_ref == arm64_pinned
        assert facts.normalized_arch == "arm64"
        raise RuntimeError("SENTINEL_AFTER_TARGET_RESOLVE")

    monkeypatch.setattr("plugin_ssh_deployer.ensure_remote_image", stop_after_resolve)

    reporter = MagicMock()
    job = {
        "id": str(uuid4()),
        "payload": {
            "ephemeral_credential_id": str(uuid4()),
            "ssh_host": "10.0.0.55",
            "ssh_port": 22,
            "ssh_username": "yoao",
            "expected_host_key_fingerprint": "SHA256:testfingerprint1234",
            "auth_method": "password",
            "runtime_mode": "container",
            "image": "ghcr.io/yoao-labs/plugin-rapidocr:cpu",
            "host_port": 18105,
            "name": "rapidocr-edge",
            "source_tier": "official",
        },
    }
    with pytest.raises(RuntimeError, match="SENTINEL_AFTER_TARGET_RESOLVE"):
        runner._deploy_inference_ssh(job, reporter)

    assert observed_resolve_calls == [
        ("ghcr.io/yoao-labs/plugin-rapidocr:cpu", "linux", "arm64")
    ]


@pytest.mark.asyncio
async def test_two_compatible_versions_share_weights_offline_restart_and_complete_bundle_export(
    tmp_path: Path,
):
    """D0b acceptance: empty cache -> install v1 & v2 sharing weights (1 download) -> retire v1 -> offline restart & complete bundle export -> license flip blocks redistribution."""
    shared_weight = b"RAPIDOCR-SHARED-DET-WEIGHT-PAYLOAD-" * 1024
    shared_sha = hashlib.sha256(shared_weight).hexdigest()
    v1_only_weight = b"RAPIDOCR-V1-LEGACY-WEIGHT-" * 512
    v1_only_sha = hashlib.sha256(v1_only_weight).hexdigest()

    pkg_root = tmp_path / "official-plugins"
    pkg_root.mkdir()

    def _create_rapidocr_pkg(rel: str, version: str, include_legacy: bool) -> Path:
        p = pkg_root / rel
        p.mkdir(parents=True)
        (p / "server.py").write_text("print('rapidocr ready')\n", encoding="utf-8")
        (p / "requirements.lock").write_text(
            "offline-helper==0.1.0\n", encoding="utf-8"
        )
        weights = [
            {
                "id": "det.onnx",
                "path": "models/v5/det/ch_PP-OCRv5_mobile_det.onnx",
                "sha256": shared_sha,
                "size_bytes": len(shared_weight),
                "license": "Apache-2.0",
                "redistributable": True,
                "auth_scope": "public",
                "source_url": "https://weights.example/det.onnx",
            }
        ]
        if include_legacy:
            weights.append(
                {
                    "id": "legacy.onnx",
                    "path": "models/v4/legacy.onnx",
                    "sha256": v1_only_sha,
                    "size_bytes": len(v1_only_weight),
                    "license": "Apache-2.0",
                    "redistributable": True,
                    "auth_scope": "public",
                    "source_url": "https://weights.example/legacy.onnx",
                }
            )
        manifest = {
            "plugin_id": "rapidocr",
            "version": version,
            "publisher": "YOAO Official",
            "license": "Apache-2.0",
            "execution_mode": "uv_venv",
            "entrypoint": ["python", "server.py"],
            "requires_python": ">=3.10",
            "capabilities": ["inference", "ocr"],
            "models": [
                {
                    "id": "ocr-det",
                    "task": "ocr",
                    "is_interactive": False,
                    "supported_prompts": ["auto"],
                    "supported_inputs": ["image"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ],
            "pools": {"ocr": {"cap": 1}},
            "resource": {"device": "cpu", "memory_mb": 512, "gpu_memory_mb": 0},
            "weights": weights,
        }
        (p / "yoao-plugin.json").write_text(json.dumps(manifest), encoding="utf-8")
        return p

    p_v1 = _create_rapidocr_pkg("rapidocr-v1", "1.0.0", include_legacy=True)
    p_v2 = _create_rapidocr_pkg("rapidocr-v2", "1.1.0", include_legacy=False)

    download_counts: dict[str, int] = {}

    def counting_downloader(url: str, _offset: int) -> DownloadStreamResponse:
        download_counts[url] = download_counts.get(url, 0) + 1
        data = shared_weight if url.endswith("det.onnx") else v1_only_weight
        return DownloadStreamResponse(status_code=200, chunks=iter([data]))

    state_root = tmp_path / "runner-state"
    cache = PluginArtifactCache(
        state_root / "artifact-cache", disk_safety_margin_bytes=1024
    )

    v1_pkg = validate_uv_package_source(
        p_v1, source_tier="official", allowed_roots=[pkg_root]
    )
    v2_pkg = validate_uv_package_source(
        p_v2, source_tier="official", allowed_roots=[pkg_root]
    )

    prepare_uv_package_weights(
        v1_pkg,
        state_dir=state_root / "inst-v1",
        owner_ref="rapidocr@1.0.0:inst-v1",
        cache=cache,
        downloader=counting_downloader,
    )
    prepare_uv_package_weights(
        v2_pkg,
        state_dir=state_root / "inst-v2",
        owner_ref="rapidocr@1.1.0:inst-v2",
        cache=cache,
        downloader=counting_downloader,
    )
    assert download_counts["https://weights.example/det.onnx"] == 1
    assert download_counts["https://weights.example/legacy.onnx"] == 1

    cleanup = release_uv_package_weights(cache, owner_ref="rapidocr@1.0.0:inst-v1")
    assert v1_only_sha in cleanup.deleted_digests
    assert shared_sha in cleanup.retained_digests
    assert cache.blob_path(shared_sha).is_file()
    assert not cache.blob_path(v1_only_sha).exists()

    restarted = prepare_uv_package_weights(
        v2_pkg,
        state_dir=state_root / "inst-v2-restarted",
        owner_ref="rapidocr@1.1.0:inst-v2",
        cache=cache,
        offline=True,
    )
    assert len(restarted) == 1
    assert restarted[0].cache_hit is True
    assert restarted[0].downloaded is False
    assert restarted[0].destination_path.read_bytes() == shared_weight

    plan = await resolve_plugin_delivery_target(
        plugin_id="rapidocr",
        execution_mode="uv_venv",
        device="cpu",
        target_os="linux",
        target_arch="amd64",
        uv_package_dir="rapidocr-v2",
        online_nodes=[{"allowed_build_roots": [str(pkg_root)]}],
        catalog_cache_dir=tmp_path / "empty-catalog-cache",
    )
    export_store = OfflineBundleExportStore(tmp_path / "bundle-ops")
    export_store.create_job(
        plan=plan,
        deployment="local",
        runner_id="runner-1",
        acknowledge_restricted_weights=False,
        requested_by_id=str(uuid4()),
    )
    transport = LocalBundleExportTransport(export_store)
    claimed = transport.claim_next(deployment="local", runner_id="runner-1")
    assert claimed is not None

    dummy_wheel = tmp_path / "offline_helper-0.1.0-py3-none-any.whl"
    dummy_wheel.write_bytes(b"wheel-bytes")

    def fake_wheelhouse(_pkg, _lock, _arch, dest_wheels: Path, _cancel):
        dest_wheels.mkdir(parents=True, exist_ok=True)
        out = dest_wheels / dummy_wheel.name
        out.write_bytes(dummy_wheel.read_bytes())
        return [
            plugin_bundle_exporter.BundleDiskFileSpec(
                bundle_path=f"wheels/{dummy_wheel.name}",
                source_path=out,
                license="MIT",
            )
        ]

    completed = execute_offline_bundle_export_job(
        claimed,
        transport=transport,
        deployment="local",
        runner_id="runner-1",
        allowed_build_roots=[pkg_root],
        state_root=state_root,
        artifact_cache=cache,
        wheelhouse_exporter=fake_wheelhouse,
    )
    assert completed["status"] == "succeeded"
    assert completed["complete"] is True
    _job_snap, archive_path = export_store.archive_path_for_download(completed["id"])
    verified = verify_offline_bundle_tar_gz_path(archive_path, expected_arch="amd64")
    assert verified["complete"] is True
    with tarfile.open(archive_path, "r:gz") as tf:
        names = set(tf.getnames())
    assert "data/models/v5/det/ch_PP-OCRv5_mobile_det.onnx" in names

    restricted_spec = WeightArtifactSpec(
        id="det.onnx",
        path="models/v5/det/ch_PP-OCRv5_mobile_det.onnx",
        sha256=shared_sha,
        size_bytes=len(shared_weight),
        license="NonCommercial-1.0",
        redistributable=False,
        auth_scope="public",
    )
    with pytest.raises(ArtifactRedistributionDeniedError):
        cache.resolve_cached_weight_for_bundle(restricted_spec)

    flipped_plan = {
        **plan,
        "redistributable_weights": [
            {
                "path": "models/v5/det/ch_PP-OCRv5_mobile_det.onnx",
                "sha256": shared_sha,
                "size_bytes": len(shared_weight),
                "license": "NonCommercial-1.0",
                "redistributable": False,
            }
        ],
    }
    with pytest.raises(OfflineBundleError, match="不可再分发"):
        plugin_bundle_exporter._locate_redistributable_weights(
            flipped_plan,
            weight_search_roots=[],
            artifact_cache=cache,
        )


def test_update_evaluation_blocks_unsupported_target_machine():
    ev = evaluate_installation_update_status(
        installation_id=str(uuid4()),
        plugin_id="yolo",
        execution_mode="container",
        policy="auto_compatible_idle",
        installed_version="1.0.0",
        installed_artifact=f"ghcr.io/yoao-labs/plugin-yolo@sha256:{'1' * 64}",
        upstream_version="1.1.0",
        upstream_artifact=f"ghcr.io/yoao-labs/plugin-yolo@sha256:{'2' * 64}",
        target_supported=False,
        target_unsupported_reason="插件 yolo 不支持目标架构 linux/arm64",
        supported_targets=[{"os": "linux", "arch": "amd64", "device": "cuda"}],
    )
    assert ev.target_supported is False
    assert ev.can_platform_update is False
    assert ev.can_auto_execute is False
    assert ev.candidate_artifact is None
    assert any("linux/arm64" in reason for reason in ev.blocked_reasons)
