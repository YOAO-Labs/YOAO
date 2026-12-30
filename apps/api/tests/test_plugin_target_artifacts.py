"""Target resolution, source identity, container selection and shared model weights."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import shutil
import subprocess
import sys
import tarfile
from functools import partial
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import httpx
import pytest

from tests.plugin_catalog_fixtures import (
    inference_manifest_bytes,
    inference_source_files,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
SCRIPTS_OPS = REPO_ROOT / "scripts/ops"
if str(SCRIPTS_OPS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_OPS))

from app.api.v1 import admin_plugin_bundles, admin_plugin_deployments  # noqa: E402
from app.config import settings  # noqa: E402
from app.services.plugin_catalog_sync import (  # noqa: E402
    PluginCatalogCacheStore,
    get_official_catalog_item,
)
from app.services.plugin_deploy_operations import PluginDeployJobStore  # noqa: E402
from app.services.plugin_deployment_candidates import bind_install_source  # noqa: E402
from app.services.plugin_image_resolver import (  # noqa: E402
    ImageResolveError,
    NodeTargetPlatformStore,
    TargetUnsupportedImageError,
    resolve_oci_image_reference,
    resolve_official_candidate,
    resolve_plugin_target_artifact,
    resolve_ssh_install_candidates,
)
from app.services.plugin_offline_bundle import (  # noqa: E402
    BundleWeightSpec,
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
    compute_source_tree_sha256,
    prepare_uv_package_weights,
    release_uv_package_weights,
    validate_uv_package_source,
)
from yoao.plugin_artifact_cache import (  # noqa: E402
    ArtifactRedistributionDeniedError,
    DownloadStreamResponse,
    PluginArtifactCache,
    TargetMachineSpec,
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


@pytest.mark.asyncio
async def test_catalog_keeps_container_targets_and_license_changes_without_uv_fallback(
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
            _uv_target("arm64"),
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

    files_map: dict[str, bytes] = {
        "plugins/inference/rapidocr/manifest.json": inference_manifest_bytes(
            "rapidocr", "0.1.0"
        ),
        "plugins/inference/rapidocr/uv.lock": rapid_lock,
        "plugins/inference/rapidocr/catalog-artifacts.json": json.dumps(
            rapid_artifacts
        ).encode("utf-8"),
        "plugins/inference/yolo/manifest.json": inference_manifest_bytes(
            "yolo", "0.1.0"
        ),
        "plugins/inference/yolo/uv.lock": yolo_lock,
        "plugins/inference/yolo/catalog-artifacts.json": json.dumps(
            yolo_artifacts
        ).encode("utf-8"),
    }

    async def fake_json_fetcher(url: str):
        if "/commits/" in url:
            return 200, {"sha": "a" * 40, "commit": {"tree": {"sha": "tree123"}}}
        return 200, {
            "tree": [
                {"path": path, "type": "blob", "mode": "100644"} for path in files_map
            ]
        }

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
    assert [t.execution_mode for t in rapid.target_artifacts] == ["container"]
    assert rapid.target_artifacts[0].arch == "amd64"
    assert rapid.target_artifacts[0].lockfile_sha256 == rapid.lockfile_sha256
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

    del files_map["plugins/inference/rapidocr/catalog-artifacts.json"]
    await store.sync(
        repo="YOAO-Labs/YOAO-Plugins",
        ref="main",
        json_fetcher=fake_json_fetcher,
        bytes_fetcher=fake_bytes_fetcher,
    )
    incomplete = get_official_catalog_item(
        "rapidocr", catalog_cache_dir=store.cache_dir
    )
    assert incomplete is not None
    assert not incomplete.target_artifacts
    assert not incomplete.artifact
    assert incomplete.entrypoint == ["python", "-m", "plugin"]
    with pytest.raises(TargetUnsupportedImageError) as exc:
        await resolve_plugin_target_artifact(
            plugin_id="rapidocr",
            target=TargetMachineSpec(execution_mode="container"),
            catalog_cache_dir=store.cache_dir,
        )
    assert exc.value.reason == "no_target_artifacts_published"

    assert (
        get_official_catalog_item("rapidocr", catalog_cache_dir=tmp_path / "empty")
        is None
    )


def _uv_target(arch: str) -> dict:
    return {
        "os": "linux",
        "arch": arch,
        "device": "cpu",
        "execution_mode": "uv_venv",
        "entrypoint": ["python", "serve.py"],
    }


async def _publish_targets(cache_dir: Path, **plugins: list[dict]):
    files: dict[str, bytes] = {}
    for slug, targets in plugins.items():
        prefix = f"plugins/inference/{slug}"
        uv = [t for t in targets if t["execution_mode"] == "uv_venv"]
        containers = [t for t in targets if t["execution_mode"] == "container"]
        if uv:
            source = inference_source_files(
                slug,
                "2.0.0",
                uv,
                weights=[
                    {
                        "id": "model",
                        "path": "models/model.pt",
                        "size_bytes": 1234,
                        "license": "Apache-2.0",
                        "redistributable": True,
                        "auth_scope": "public",
                        "sha256": "d" * 64,
                        "source_url": "https://weights.example/model.pt",
                    }
                ],
            )
            files.update({f"{prefix}/{k}": v for k, v in source.items()})
        else:
            files[f"{prefix}/manifest.json"] = inference_manifest_bytes(slug, "2.0.0")
        if containers:
            files[f"{prefix}/catalog-artifacts.json"] = json.dumps(
                {"target_artifacts": containers}
            ).encode()

    async def fetch_json(url: str):
        if "/commits/" in url:
            return 200, {"sha": "1" * 40}
        return 200, {
            "tree": [{"type": "blob", "path": path, "mode": "100644"} for path in files]
        }

    async def fetch_bytes(url: str, _limit: int):
        name = url.split("/" + "1" * 40 + "/")[1]
        return 200, files[name]

    store = PluginCatalogCacheStore(cache_dir)
    await store.sync(json_fetcher=fetch_json, bytes_fetcher=fetch_bytes)
    return store.read()


@pytest.mark.asyncio
async def test_official_proofs_bind_one_release_to_exact_remote_machine(tmp_path: Path):
    x86 = _uv_target("amd64")
    arm = {
        **_uv_target("arm64"),
        "capabilities": ["inference", "ocr"],
        "extras": ["cpu"],
        "system_dependencies": ["libglib2.0-0"],
    }
    cuda = {**x86, "device": "cuda", "gpu_memory_mb": 2048, "extras": ["cuda"]}
    catalog = await _publish_targets(tmp_path, testocr=[x86, arm, cuda])
    entry = catalog.items[0]
    proof = await resolve_official_candidate(
        catalog=catalog,
        entry=entry,
        target=TargetMachineSpec(
            arch="aarch64", execution_mode="uv_venv", python_version="3.10"
        ),
        allowed_image_hosts=[],
    )
    assert proof.pop("supported_targets")[1]["arch"] == "arm64"
    assert proof == {
        "catalog_id": "testocr",
        "expected_plugin_ids": ["testocr"],
        "expected_version": "2.0.0",
        "expected_target_os": "linux",
        "expected_target_arch": "arm64",
        "expected_target_device": "cpu",
        "expected_execution_mode": "uv_venv",
        "expected_python_version": ">=3.11,<3.13",
        "expected_entrypoint": ["python", "serve.py"],
        "expected_git_source": {
            "repo": "YOAO-Labs/YOAO-Plugins",
            "ref": "main",
            "subdir": "plugins/inference/testocr",
            "commit_sha": "1" * 40,
        },
        "expected_lockfile_sha256": entry.lockfile_sha256,
        "expected_source_tree_sha256": entry.source_tree_sha256,
        "expected_extras": ["cpu"],
        "expected_system_dependencies": ["libglib2.0-0"],
        "permissions": ["inference", "ocr"],
        "source_repo": catalog.source_repo,
        "commit_sha": "1" * 40,
        "content_hash": entry.content_hash,
        "ui": None,
    }
    candidates = await resolve_ssh_install_candidates(
        catalog=catalog,
        entry=entry,
        device="cpu",
        execution_mode="uv_venv",
        allowed_image_hosts=[],
    )
    assert [c["expected_target_arch"] for c in candidates] == ["amd64", "arm64"]
    assert candidates[0]["expected_extras"] == []
    assert candidates[0]["permissions"] == ["inference", "detection"]
    assert candidates[1] == proof
    local = await resolve_official_candidate(
        catalog=catalog,
        entry=entry,
        target=TargetMachineSpec(execution_mode="uv_venv"),
        allowed_image_hosts=[],
    )
    local.pop("supported_targets")
    assert local == candidates[0]
    public = await resolve_plugin_target_artifact(
        plugin_id="testocr",
        target=TargetMachineSpec(arch="arm64", execution_mode="uv_venv"),
        catalog_cache_dir=tmp_path,
    )
    assert public["git_source"] == proof["expected_git_source"]
    assert public["source_tree_sha256"] == proof["expected_source_tree_sha256"]
    assert public["lockfile_sha256"] == proof["expected_lockfile_sha256"]
    assert public["extras"] == ["cpu"]
    assert public["system_dependencies"] == ["libglib2.0-0"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("entrypoint", None),
        ("lockfile_sha256", None),
        ("lockfile_sha256", "c" * 64),
        ("lockfile", None),
        ("lockfile", "../uv.lock"),
        ("source_tree_sha256", None),
        ("source_tree_sha256", "short"),
        ("repo_path", "plugins/inference/../other"),
    ],
)
async def test_incomplete_source_proof_fails_for_local_and_ssh(
    tmp_path: Path, key: str, value
):
    catalog = await _publish_targets(
        tmp_path, rapidocr=[_uv_target("amd64"), _uv_target("arm64")]
    )
    entry = catalog.items[0]
    if key in {"source_tree_sha256", "repo_path"}:
        setattr(entry, key, value)
    else:
        setattr(entry.target_artifacts[1], key, value)
    with pytest.raises(ImageResolveError):
        await resolve_official_candidate(
            catalog=catalog,
            entry=entry,
            target=TargetMachineSpec(arch="arm64", execution_mode="uv_venv"),
            allowed_image_hosts=[],
        )
    with pytest.raises(ImageResolveError):
        await resolve_ssh_install_candidates(
            catalog=catalog,
            entry=entry,
            device="cpu",
            execution_mode="uv_venv",
            allowed_image_hosts=[],
        )


@pytest.mark.asyncio
async def test_rejects_unbound_catalog_and_duplicate_source_targets(tmp_path: Path):
    target = _uv_target("amd64")
    catalog = await _publish_targets(tmp_path, testocr=[target])
    entry = catalog.items[0]
    args = {
        "entry": entry,
        "target": TargetMachineSpec(execution_mode="uv_venv", python_version="3.12"),
        "allowed_image_hosts": [],
    }
    for changes in (
        {"source_repo": "foreign/YOAO-Plugins"},
        {"commit_sha": "2" * 40},
        {"ref": "../escape"},
        {"ref": "2" * 40},
        {"items": [entry.model_copy(update={"version": "1.0.0"})]},
        {"items": [entry, entry.model_copy(update={"catalog_id": "other"})]},
    ):
        with pytest.raises(ImageResolveError):
            await resolve_official_candidate(
                catalog=catalog.model_copy(update=changes), **args
            )

    first = entry.target_artifacts[0]
    entry.target_artifacts.append(first.model_copy(update={"python_version": "<3.9"}))
    with pytest.raises(ImageResolveError):
        await resolve_official_candidate(catalog=catalog, **args)
    with pytest.raises(ImageResolveError):
        await resolve_ssh_install_candidates(
            catalog=catalog,
            entry=entry,
            device="cpu",
            execution_mode="uv_venv",
            allowed_image_hosts=[],
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("source", [None, "source-v2"])
async def test_legacy_cache_cannot_prove_runtime_targets(tmp_path: Path, source):
    catalog = await _publish_targets(tmp_path, rapidocr=[_uv_target("amd64")])
    store = PluginCatalogCacheStore(tmp_path)
    snapshot = catalog.model_dump()
    if source:
        snapshot["_target_artifacts_source"] = source
    store.snapshot_path.write_text(json.dumps(snapshot), encoding="utf-8")
    cached = store.read()
    assert not cached.items
    assert get_official_catalog_item("rapidocr", catalog_cache_dir=tmp_path) is None
    assert cached.warnings


@pytest.mark.asyncio
async def test_official_tag_pins_fresh_digest_and_rejects_wrong_image_metadata(
    tmp_path: Path,
):
    tag = "ghcr.io/yoao-labs/testocr:cpu"
    spec = {
        "os": "linux",
        "arch": "amd64",
        "device": "cpu",
        "execution_mode": "container",
        "entrypoint": ["python", "serve.py"],
        "artifact": tag,
    }
    catalog = await _publish_targets(tmp_path, testocr=[spec])
    with pytest.raises(TargetUnsupportedImageError):
        await resolve_official_candidate(
            catalog=catalog,
            entry=catalog.items[0],
            target=TargetMachineSpec(execution_mode="uv_venv", python_version="3.12"),
            allowed_image_hosts=[],
        )
    labels = {
        "plugin_id": "testocr",
        "version": "2.0.0",
        "models": ["ocr"],
        "capabilities": ["inference", "ocr"],
    }
    target = TargetMachineSpec(execution_mode="container")
    revision = 0
    offline = False

    def handler(request: httpx.Request):
        if offline:
            return httpx.Response(503)
        config = json.dumps(
            {
                "os": "linux",
                "architecture": "amd64",
                "config": {"Labels": {"io.yoao.plugin.manifest": json.dumps(labels)}},
            }
        ).encode()
        if "/blobs/" in request.url.path:
            return httpx.Response(200, content=config)
        return httpx.Response(
            200,
            json={
                "schemaVersion": 2,
                "config": {"digest": f"sha256:{hashlib.sha256(config).hexdigest()}"},
                "annotations": {"revision": str(revision)},
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        args = {
            "catalog": catalog,
            "entry": catalog.items[0],
            "target": target,
            "allowed_image_hosts": ["ghcr.io"],
            "http_client": client,
        }
        first = await resolve_official_candidate(**args)
        revision = 1
        second = await resolve_official_candidate(**args)
        assert first["image_ref"] == second["image_ref"] == tag
        assert first["expected_image"].startswith("ghcr.io/yoao-labs/testocr@sha256:")
        assert first["expected_image"] != second["expected_image"]
        assert second["models"] == ["ocr"]
        assert second["permissions"] == ["detection", "inference", "ocr"]
        labels["version"] = "3.0.0"
        with pytest.raises(ImageResolveError):
            await resolve_official_candidate(**args)
        labels.update(plugin_id="other", version="2.0.0")
        with pytest.raises(ImageResolveError):
            await resolve_official_candidate(**args)
        custom = await resolve_plugin_target_artifact(
            plugin_id="testocr",
            target=target,
            image_ref=tag,
            allowed_image_hosts=["ghcr.io"],
            catalog_cache_dir=tmp_path,
            http_client=client,
        )
        assert custom["plugin_id"] == "other"
        assert not custom.get("repo_path")
        offline = True
        with pytest.raises(ImageResolveError):
            await resolve_official_candidate(
                **args,
                cached_images=[
                    {
                        "repo_tag": tag,
                        "image": first["expected_image"],
                        "digest": first["expected_image"].split("@")[1],
                    }
                ],
            )


@pytest.mark.asyncio
async def test_install_binds_only_the_target_child_of_a_pinned_index(
    tmp_path: Path, monkeypatch
):
    repo = "ghcr.io/yoao-labs/testocr"
    registry = {}

    def publish(kind, **doc):
        response = httpx.Response(200, json=doc)
        digest = "sha256:" + hashlib.sha256(response.content).hexdigest()
        registry[f"/v2/yoao-labs/testocr/{kind}/{digest}"] = response
        return digest

    def manifest(arch, **extra):
        config = publish("blobs", os="linux", architecture=arch)
        return publish("manifests", config={"digest": config}, **extra)

    children = {arch: manifest(arch) for arch in ("amd64", "arm64")}
    unrelated = manifest("arm64", annotations={"revision": "other"})
    pin = publish(
        "manifests",
        manifests=[
            {"digest": digest, "platform": {"os": "linux", "architecture": arch}}
            for arch, digest in children.items()
        ],
    )
    artifact = f"{repo}@{pin}"
    monkeypatch.setattr(settings, "plugin_catalog_cache_dir", str(tmp_path))
    await _publish_targets(
        tmp_path,
        testocr=[
            {
                "os": "linux",
                "arch": arch,
                "device": "cpu",
                "execution_mode": "container",
                "entrypoint": ["python", "serve.py"],
                "artifact": artifact,
            }
            for arch in children
        ],
    )

    transport = httpx.MockTransport(lambda request: registry[request.url.path])
    monkeypatch.setattr(
        httpx, "AsyncClient", partial(httpx.AsyncClient, transport=transport)
    )

    async def bind(image, *, ssh=False):
        payload = {"catalog_id": "testocr", "image": image}
        node = {
            "allowed_image_hosts": ["ghcr.io"],
            "host_os": "linux",
            "host_arch": "arm64",
        }
        await bind_install_source(payload, mode="container", ssh=ssh, node=node)
        return payload

    arm = f"{repo}@{children['arm64']}"
    local = await bind(arm)
    assert local["catalog_verified_official"] is True
    assert local["image"] == local["catalog_expected_identity"]["expected_image"] == arm
    assert local["catalog_expected_identity"]["image_ref"] == artifact
    with pytest.raises(ImageResolveError):
        await bind(f"{repo}@{children['amd64']}")
    with pytest.raises(ImageResolveError):
        await bind(f"{repo}@{unrelated}")

    custom = await bind(f"ghcr.io/custom/testocr@{children['arm64']}")
    assert custom["catalog_verified_official"] is False
    assert custom["source_tier"] == "third_party"
    ssh = await bind(artifact, ssh=True)
    assert {
        proof["expected_image"] for proof in ssh["catalog_expected_identities"]
    } == {f"{repo}@{digest}" for digest in children.values()}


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


@pytest.mark.asyncio
async def test_local_deploy_and_offline_endpoints_reject_unsupported_target_without_source_dir_prompt(
    tmp_path: Path, monkeypatch, httpx_client, auth_headers
):
    cache_dir = tmp_path / "catalog"
    monkeypatch.setattr(settings, "plugin_catalog_cache_dir", str(cache_dir))
    catalog = await _publish_targets(
        cache_dir, yolo=[_uv_target("amd64")], rapidocr=[_uv_target("arm64")]
    )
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
            "allowed_git_hosts": ["github.com"],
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

    res_unsupported = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/resolve-target",
        headers=auth_headers,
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

    res_supported = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/resolve-target",
        headers=auth_headers,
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
    assert body["single_target_auto"] is True
    assert body["suggested_host_port"] == 18105
    rapidocr = next(item for item in catalog.items if item.catalog_id == "rapidocr")
    assert body["git_source"] == {
        "repo": "YOAO-Labs/YOAO-Plugins",
        "ref": "main",
        "subdir": "plugins/inference/rapidocr",
        "commit_sha": "1" * 40,
    }
    assert body["source_tree_sha256"] == rapidocr.source_tree_sha256
    assert body["lockfile_sha256"] == rapidocr.lockfile_sha256
    assert body["weights"][0]["sha256"] == "d" * 64

    res_darwin = await httpx_client.post(
        "/api/v1/admin/plugin-bundles/manual-plan",
        headers=auth_headers,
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
            "auth_method": "private_key",
            "ssh_private_key": "node-key",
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
            "remote_node_id": str(uuid4()),
            "ssh_host": "10.0.0.55",
            "ssh_port": 22,
            "ssh_username": "yoao",
            "expected_host_key_fingerprint": "SHA256:testfingerprint1234",
            "auth_method": "private_key",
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
    shared_weight = b"RAPIDOCR-SHARED-DET-WEIGHT-PAYLOAD-" * 1024
    shared_sha = hashlib.sha256(shared_weight).hexdigest()
    v1_only_weight = b"RAPIDOCR-V1-LEGACY-WEIGHT-" * 512
    v1_only_sha = hashlib.sha256(v1_only_weight).hexdigest()

    pkg_root = tmp_path / "official-plugins"
    pkg_root.mkdir()

    def write_source(rel: str, version: str, include_legacy: bool) -> Path:
        p = pkg_root / rel
        p.mkdir(parents=True)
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
        files = inference_source_files(
            "rapidocr", version, [_uv_target("amd64")], weights=weights
        )
        for name, data in files.items():
            (p / name).write_bytes(data)
        subprocess.run(
            ["uv", "lock", "--offline", "--no-python-downloads"], cwd=p, check=True
        )
        return p

    p_v1 = write_source("rapidocr-v1", "1.0.0", include_legacy=True)
    p_v2 = write_source("rapidocr-v2", "1.1.0", include_legacy=False)

    download_counts: dict[str, int] = {}

    def counting_downloader(url: str, _offset: int) -> DownloadStreamResponse:
        download_counts[url] = download_counts.get(url, 0) + 1
        data = shared_weight if url.endswith("det.onnx") else v1_only_weight
        return DownloadStreamResponse(status_code=200, chunks=iter([data]))

    state_root = tmp_path / "runner-state"
    cache = PluginArtifactCache(
        state_root / "artifact-cache", disk_safety_margin_bytes=1024
    )

    target = TargetMachineSpec(execution_mode="uv_venv")
    v1_pkg = validate_uv_package_source(
        p_v1, source_tier="official", allowed_roots=[pkg_root], target=target
    )
    v2_pkg = validate_uv_package_source(
        p_v2, source_tier="official", allowed_roots=[pkg_root], target=target
    )

    def selected_weights(source):
        assert source.manifest.weight_plan is not None
        assert not source.weights
        return [
            WeightArtifactSpec.from_mapping(w.model_dump())
            for w in source.manifest.weight_plan.weights
        ]

    v2_weights = selected_weights(v2_pkg)
    prepare_uv_package_weights(
        v1_pkg,
        weights=selected_weights(v1_pkg),
        state_dir=state_root / "inst-v1",
        owner_ref="rapidocr@1.0.0:inst-v1",
        cache=cache,
        downloader=counting_downloader,
    )
    prepare_uv_package_weights(
        v2_pkg,
        weights=v2_weights,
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
        weights=v2_weights,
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
        uv_source_dir="rapidocr-v2",
        weights=[
            BundleWeightSpec(
                path=w.path,
                sha256=w.sha256,
                size_bytes=w.size_bytes,
                license=w.license,
                redistributable=w.redistributable,
                auth_scope=w.auth_scope,
                source_url=w.source_url,
            )
            for w in v2_weights
        ],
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

    completed = execute_offline_bundle_export_job(
        claimed,
        transport=transport,
        deployment="local",
        runner_id="runner-1",
        allowed_build_roots=[str(pkg_root)],
        state_root=state_root,
        artifact_cache=cache,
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


def test_bundle_exporter_enforces_auth_scope_on_explicit_and_search_root_weights(
    tmp_path: Path,
):
    body = b"PRO-WEIGHT-EXPLICIT-PAYLOAD" * 128
    digest = hashlib.sha256(body).hexdigest()
    local_file = tmp_path / "models" / "pro.onnx"
    local_file.parent.mkdir(parents=True)
    local_file.write_bytes(body)

    plan = {
        "redistributable_weights": [
            {
                "id": "pro.onnx",
                "path": "models/pro.onnx",
                "sha256": digest,
                "size_bytes": len(body),
                "license": "Apache-2.0",
                "redistributable": True,
                "auth_scope": "entitlement:pro-tier",
            }
        ]
    }
    with pytest.raises(OfflineBundleError, match="权限"):
        plugin_bundle_exporter._locate_redistributable_weights(
            plan,
            weight_search_roots=[tmp_path],
            explicit_weight_files={"models/pro.onnx": local_file},
            artifact_cache=None,
            caller_auth_scopes=("public",),
        )
    resolved = plugin_bundle_exporter._locate_redistributable_weights(
        plan,
        weight_search_roots=[tmp_path],
        explicit_weight_files={"models/pro.onnx": local_file},
        artifact_cache=None,
        caller_auth_scopes=("entitlement:pro-tier",),
    )
    assert len(resolved) == 1
    assert resolved[0].source_file == local_file.resolve()


def test_local_uv_update_checks_target_then_switches_to_approved_snapshot(
    tmp_path: Path, monkeypatch
):
    runner_mod = _load_deployer_runner_module()
    store = PluginDeployJobStore(tmp_path / "ops")
    state_root = tmp_path / "state"
    source_root = tmp_path / "sources"

    def write_source(name: str, arch: str) -> dict:
        path = source_root / name
        path.mkdir(parents=True)
        files = inference_source_files("rapidocr", "1.0.0", [_uv_target(arch)])
        files["serve.py"] = f"print('{name}')\n".encode()
        for filename, body in files.items():
            (path / filename).write_bytes(body)
        return {
            "path": str(path),
            "source_tree_sha256": compute_source_tree_sha256(path),
        }

    old_source = write_source("original", "amd64")
    incompatible = write_source("wrong-target", "arm64")
    candidate = write_source("candidate", "amd64")
    old_id = str(uuid4())
    cand_id = str(uuid4())
    old_state = state_root / old_id
    old_state.mkdir(parents=True, mode=0o700)
    snapshot = shutil.copytree(old_source["path"], old_state / "source")
    (old_state / "venv").mkdir()
    old = validate_uv_package_source(
        snapshot,
        source_tier="third_party",
        allowed_roots=[old_state],
        allow_authorized_third_party=True,
        target=TargetMachineSpec(execution_mode="uv_venv"),
    )
    old_receipt = {
        "version": 1,
        "execution_mode": "uv_venv",
        "installation_id": old_id,
        "registry_id": str(uuid4()),
        "name": "rapidocr-uv",
        "phase": "active",
        "source_kind": "local_source",
        "source_tier": "third_party",
        "device": "cpu",
        "selected_extras": [],
        "local_source": old_source,
        "source_tree_sha256": old_source["source_tree_sha256"],
        "package_dir": str(snapshot),
        "venv_path": str(old_state / "venv"),
        "host_port": 18105,
        "lockfile_path": str(old.lockfile_path),
        "lockfile_sha256": old.lockfile_sha256,
        "entrypoint": old.manifest.entrypoint,
        "entrypoint_sha256": old.entrypoint_sha256,
        "resource": {"logical_device": "cpu"},
        "launch": {"pid": 999999, "venv_path": str(old_state / "venv")},
    }
    (old_state / "receipt.json").write_text(json.dumps(old_receipt), encoding="utf-8")

    fake_plugins = MagicMock()
    fake_plugins.prepare.return_value = SimpleNamespace(
        installation=SimpleNamespace(installation_id=cand_id, revision=1),
        registry_id=uuid4(),
    )
    fake_plugins.activate.return_value = SimpleNamespace(
        installation=SimpleNamespace(installation_id=cand_id, revision=2)
    )
    current_resp = SimpleNamespace(
        installation=SimpleNamespace(
            installation_id=old_id,
            revision=2,
            status="active",
            manifest=old.manifest,
        )
    )

    runner = runner_mod.PluginDeployerRunner(
        store=store,
        deployment="local",
        state_root=state_root,
        api_url="http://127.0.0.1:8000",
        docker_network="yoao-plugins",
        allowed_image_hosts=["ghcr.io"],
        allowed_ports=[18105, 18106],
        allowed_build_roots=[str(source_root)],
        api_client=SimpleNamespace(plugins=fake_plugins),
        runtime=MagicMock(),
        port_prober=lambda _ports: [18105],
        in_flight_checker=lambda _iid: {"in_flight_jobs": 0},
        fixed_sample_runner=lambda iid, prev=None: {
            "ok": True,
            "installation_id": iid,
            "liveness_ok": True,
            "fixed_sample_ok": True,
            "shape_count": 1,
        },
        cutover_executor=lambda prev, cand, retire: {
            "previous_installation_id": prev,
            "candidate_installation_id": cand,
            "migrated_project_ids": ["p1"],
            "replaced_primary_bindings": 1,
            "previous_retired": retire,
        },
    )
    runner.host_os = "linux"
    runner.host_arch = "amd64"
    runner.python_version = "3.12.3"

    def update(source):
        job_id = str(uuid4())
        payload = {
            "candidate_host_port": 18106,
            "candidate_installation_id": cand_id,
            "candidate_local_source": source,
            "approved_source_snapshot": True,
            "source_tier": "third_party",
            "catalog_verified_official": False,
            "catalog_expected_identity": {
                "expected_plugin_ids": ["rapidocr"],
                "expected_target_device": "cpu",
                "expected_execution_mode": "uv_venv",
            },
        }
        return runner._update_local_uv_plugin(
            job={"id": job_id, "payload": payload},
            job_id=job_id,
            normalized=old_id,
            old_state_dir=old_state,
            old_receipt=old_receipt,
            current_resp=current_resp,
            strategy="blue_green",
            defer_when_busy=True,
            reporter=MagicMock(),
        )

    with pytest.raises(runner_mod.DeployerRunnerError, match="不支持"):
        update(incompatible)
    assert fake_plugins.prepare.call_count == 0

    import yoao._plugin_uv as plugin_uv_mod

    monkeypatch.setattr(
        plugin_uv_mod,
        "ensure_isolated_venv",
        lambda venv_dir, *_a, **_kw: (venv_dir / "bin" / "python", True),
    )
    from yoao.contracts.inference.plugin import PluginProcessLaunchReceipt

    monkeypatch.setattr(
        plugin_uv_mod,
        "spawn_uv_plugin_process",
        lambda **kw: (
            PluginProcessLaunchReceipt(
                installation_id=kw["installation_id"],
                registry_id=kw["registry_id"],
                pid=424242,
                pgid=424242,
                start_ticks="100",
                venv_path=str(kw["venv_dir"]),
                python_executable=str(kw["venv_dir"] / "bin" / "python"),
                entrypoint=list(kw["entrypoint"]),
                lockfile_sha256=kw["lockfile_sha256"],
                entrypoint_sha256=kw["entrypoint_sha256"],
                launch_generation=1,
                resource=kw["resource"],
            ),
            "boot-1",
        ),
    )
    monkeypatch.setattr(runner, "_wait_local_http_ready", lambda *_a, **_kw: None)

    result = update(candidate)
    assert result["outcome"] == "succeeded"
    assert result["source_kind"] == "local_source"
    assert result["source_tree_sha256"] == candidate["source_tree_sha256"]
    assert result["local_source"] == candidate
    assert result["lockfile_sha256"] == old.lockfile_sha256
    assert result["active_installation_id"] == cand_id
    assert result["routing_switches"] == 1


def test_ssh_update_resolves_untagged_image_by_remote_arch_after_inspect_and_persists_platform(
    tmp_path: Path, monkeypatch
):
    runner_mod = _load_deployer_runner_module()
    store = PluginDeployJobStore(tmp_path / "ops")
    state_root = tmp_path / "state"
    call_order: list[str] = []
    resolve_calls: list[tuple[str, str | None, str | None, str | None]] = []

    arm64_v2 = f"ghcr.io/yoao-labs/plugin-rapidocr@sha256:{'c' * 64}"

    def fake_resolver(
        image_ref: str,
        *,
        target_os: str | None = None,
        target_arch: str | None = None,
        target_device: str | None = None,
    ):
        call_order.append("resolve")
        resolve_calls.append((image_ref, target_os, target_arch, target_device))
        return arm64_v2

    old_id = str(uuid4())
    old_dir = state_root / old_id
    old_dir.mkdir(parents=True)
    old_receipt = {
        "delivery_mode": "ssh",
        "execution_mode": "container",
        "installation_id": old_id,
        "name": "rapidocr-edge",
        "phase": "active",
        "host_port": 18105,
        "container_port": 8000,
        "image": f"ghcr.io/yoao-labs/plugin-rapidocr@sha256:{'a' * 64}",
        "resource": {"logical_device": "cpu"},
        "launch": {
            "container_id": "1" * 64,
            "image_id": f"sha256:{'2' * 64}",
        },
        "ssh_target": {
            "installation_id": old_id,
            "remote_node_id": str(uuid4()),
            "ssh_host": "10.0.0.55",
            "ssh_port": 22,
            "ssh_username": "yoao",
            "expected_host_key_fingerprint": "SHA256:testfingerprint1234",
            "auth_method": "private_key",
            "runtime_mode": "container",
            "host_port": 18105,
            "host_os": "linux",
            "host_arch": "arm64",
            "python_version": "3.12.2",
        },
    }
    (old_dir / "receipt.json").write_text(json.dumps(old_receipt), encoding="utf-8")

    runner = runner_mod.PluginDeployerRunner(
        store=store,
        deployment="relay-amd64",
        state_root=state_root,
        api_url="http://127.0.0.1:8000",
        docker_network="yoao-plugins",
        allowed_image_hosts=["ghcr.io"],
        allowed_ports=[18105, 18106],
        api_client=SimpleNamespace(plugins=MagicMock()),
        runtime=MagicMock(),
        image_resolver=fake_resolver,
        in_flight_checker=lambda _iid: {"in_flight_jobs": 0},
        ssh_credential_consumer=lambda cid, **_kw: {
            "auth_method": "private_key",
            "ssh_private_key": "node-key",
        },
        ssh_client_factory=lambda **_kw: MagicMock(),
    )
    runner.host_os = "linux"
    runner.host_arch = "amd64"
    runner.write_heartbeat()

    persisted_ssh = NodeTargetPlatformStore(store.directory).read_ssh_target_platform(
        old_id
    )
    assert persisted_ssh["host_os"] == "linux"
    assert persisted_ssh["host_arch"] == "arm64"
    assert persisted_ssh["python_version"] == "3.12.2"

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
        "plugin_ssh_deployer.verify_remote_instance_identity",
        lambda *_a, **_kw: {"ok": True},
    )

    def _fake_inspect(*_a, **_kw):
        call_order.append("inspect_remote_host")
        return remote_arm64_facts

    monkeypatch.setattr("plugin_ssh_deployer.inspect_remote_host", _fake_inspect)

    def _stop_after_resolve(_client, *, image_ref, facts, **_kw):
        assert image_ref == arm64_v2
        assert facts.normalized_arch == "arm64"
        raise RuntimeError("SENTINEL_SSH_UPDATE_RESOLVED")

    monkeypatch.setattr("plugin_ssh_deployer.ensure_remote_image", _stop_after_resolve)

    current_resp = SimpleNamespace(
        installation=SimpleNamespace(
            installation_id=old_id,
            revision=2,
            manifest=SimpleNamespace(
                display_name="RapidOCR",
                plugin_id="rapidocr",
                version="1.0.0",
                resource=SimpleNamespace(device="cpu"),
            ),
        )
    )
    with pytest.raises(
        runner_mod.DeployerRunnerError, match="SENTINEL_SSH_UPDATE_RESOLVED"
    ):
        runner._update_ssh_managed_plugin(
            job={
                "id": str(uuid4()),
                "payload": {
                    "remote_node_id": str(uuid4()),
                    "candidate_host_port": 18106,
                },
            },
            job_id=str(uuid4()),
            normalized=old_id,
            old_state_dir=old_dir,
            old_receipt=old_receipt,
            current_resp=current_resp,
            runtime_mode="container",
            candidate_image_raw="ghcr.io/yoao-labs/plugin-rapidocr:cpu",
            strategy="blue_green",
            defer_when_busy=True,
            reporter=MagicMock(),
        )

    assert call_order == ["inspect_remote_host", "resolve"]
    assert resolve_calls == [
        ("ghcr.io/yoao-labs/plugin-rapidocr:cpu", "linux", "arm64", "cpu")
    ]


@pytest.mark.asyncio
async def test_ssh_uv_deploy_rejects_incompatible_remote_target_machine(
    tmp_path: Path, monkeypatch
):
    runner_mod = _load_deployer_runner_module()
    store = PluginDeployJobStore(tmp_path / "ops")
    runner = runner_mod.PluginDeployerRunner(
        store=store,
        deployment="relay-amd64",
        state_root=tmp_path / "state",
        api_url="http://127.0.0.1:8000",
        docker_network="yoao-plugins",
        allowed_image_hosts=["ghcr.io"],
        allowed_ports=[18105],
        allowed_build_roots=["/opt/yoao"],
        api_client=SimpleNamespace(plugins=MagicMock()),
        runtime=MagicMock(),
        ssh_credential_consumer=lambda cid, **_kw: {
            "auth_method": "private_key",
            "ssh_private_key": "node-key",
        },
        ssh_client_factory=lambda **_kw: MagicMock(),
    )

    monkeypatch.setattr(
        plugin_ssh_deployer,
        "probe_remote_platform",
        lambda _client: ("linux", "aarch64", "3.12.2"),
    )
    catalog = await _publish_targets(tmp_path / "catalog", yolo=[_uv_target("amd64")])
    proofs = await resolve_ssh_install_candidates(
        catalog=catalog,
        entry=catalog.items[0],
        device="cpu",
        execution_mode="uv_venv",
        allowed_image_hosts=[],
    )

    job = {
        "id": str(uuid4()),
        "payload": {
            "remote_node_id": str(uuid4()),
            "ssh_host": "10.0.0.55",
            "ssh_port": 22,
            "ssh_username": "yoao",
            "expected_host_key_fingerprint": "SHA256:testfingerprint1234",
            "auth_method": "private_key",
            "runtime_mode": "uv_venv",
            "catalog_id": "yolo",
            "catalog_expected_identities": proofs,
            "catalog_verified_official": True,
            "git_source": proofs[0]["expected_git_source"],
            "host_port": 18105,
            "name": "yolo-edge-arm64",
            "source_tier": "official",
        },
    }
    with pytest.raises(runner_mod.DeployerRunnerError, match="远端|不支持"):
        runner._deploy_inference_ssh(job, MagicMock())


def test_local_container_deploy_passes_target_device_to_image_resolver(tmp_path: Path):
    runner_mod = _load_deployer_runner_module()
    store = PluginDeployJobStore(tmp_path / "ops")
    seen_calls: list[tuple[str, str | None]] = []

    def _fake_resolver(
        image_ref: str,
        *,
        target_os: str | None = None,
        target_arch: str | None = None,
        target_device: str | None = None,
    ) -> str:
        seen_calls.append((image_ref, target_device))
        raise RuntimeError("SENTINEL_DEVICE_CHECK")

    runner = runner_mod.PluginDeployerRunner(
        store=store,
        deployment="local",
        state_root=tmp_path / "state",
        api_url="http://127.0.0.1:8000",
        docker_network="yoao-plugins",
        allowed_image_hosts=["ghcr.io"],
        allowed_ports=[18105],
        available_gpus=[{"gpu_resource_id": "gpu-0", "physical_gpu_uuid": "GPU-1"}],
        api_client=SimpleNamespace(plugins=MagicMock()),
        runtime=MagicMock(),
        image_resolver=_fake_resolver,
    )
    with pytest.raises(RuntimeError, match="SENTINEL_DEVICE_CHECK"):
        runner._deploy_inference_container(
            {
                "id": str(uuid4()),
                "payload": {
                    "image": "ghcr.io/yoao-labs/plugin-yolo:cuda",
                    "host_port": 18105,
                    "cpus": 2,
                    "name": "yolo-gpu",
                    "gpu_resource_id": "gpu-0",
                    "physical_gpu_uuid": "GPU-1",
                },
            },
            MagicMock(),
        )
    assert seen_calls == [("ghcr.io/yoao-labs/plugin-yolo:cuda", "cuda")]
