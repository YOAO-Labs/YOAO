from __future__ import annotations

import base64
from collections.abc import Callable, Iterator
from contextlib import contextmanager
import hashlib
import io
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import threading
import time
from types import SimpleNamespace
from uuid import uuid4
import zipfile

from fastapi import FastAPI
import httpx
import pytest

REPO_ROOT = Path(__file__).resolve().parents[3]
SCRIPTS_OPS = REPO_ROOT / "scripts/ops"
if str(SCRIPTS_OPS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_OPS))

from app.api.v1 import admin_plugin_bundles  # noqa: E402
from app.api.v1.admin_plugin_bundles import router as bundles_router  # noqa: E402
from app.config import settings  # noqa: E402
from app.core.master_key import internal_capability_token  # noqa: E402
from app.db.enums import UserRole  # noqa: E402
from yoao.contracts.inference.master_key import generate_master_key  # noqa: E402
from app.deps import get_current_user, get_db  # noqa: E402
from app.services.identity_contracts import IdentityActorFacts  # noqa: E402
from app.services.plugin_deploy_operations import PluginDeployJobStore  # noqa: E402
from app.services.plugin_image_resolver import ImageResolveError  # noqa: E402
from app.services.plugin_offline_bundle import (  # noqa: E402
    BundleDiskFileSpec,
    BundleExportCancelledError,
    BundleWeightSpec,
    OfflineBundleError,
    OfflineBundleExportStore,
    build_manual_install_plan,
    iter_disk_file_chunks,
    resolve_oci_image_for_target,
    resolve_plugin_delivery_target,
    validate_bundle_relpath,
    verify_offline_bundle_tar_gz_path,
    write_offline_bundle_tar_gz_to_path,
)
from yoao._plugin_offline import verify_and_extract_offline_uv_source_bundle  # noqa: E402
from yoao._plugin_uv import compute_source_tree_sha256  # noqa: E402
from yoao.plugin_artifact_cache import (  # noqa: E402
    PluginArtifactCache,
    TargetMachineSpec,
    WeightArtifactSpec,
)
import plugin_bundle_exporter  # noqa: E402
from plugin_bundle_exporter import (  # noqa: E402
    HttpBundleExportTransport,
    LocalBundleExportTransport,
    execute_offline_bundle_export_job,
)


def _find_free_tcp_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _write_runner_heartbeat(
    deploy_store: PluginDeployJobStore,
    *,
    deployment: str = "local",
    runner_id: str = "runner-p3b",
    docker_available: bool = True,
    uv_available: bool = True,
    allowed_image_hosts: list[str] | None = None,
    allowed_build_roots: list[str] | None = None,
) -> None:
    modes: list[str] = []
    if docker_available:
        modes.append("container")
    if uv_available:
        modes.append("uv_venv")
    deploy_store.record_node_heartbeat(
        {
            "deployment": deployment,
            "runner_id": runner_id,
            "endpoint_host": "127.0.0.1",
            "hostname": "test-host",
            "transport": "http",
            "allowed_image_hosts": allowed_image_hosts or ["ghcr.io"],
            "docker_network": "yoao-plugins",
            "allowed_ports": [18100, 18101],
            "occupied_ports": [],
            "available_gpus": [],
            "owned_installations": [],
            "docker_available": docker_available,
            "uv_available": uv_available,
            "execution_modes": modes,
            "allowed_build_roots": allowed_build_roots or [],
        }
    )


def _build_pure_python_wheel(
    out_dir: Path,
    *,
    dist_name: str = "offline_helper_dep",
    version: str = "0.2.1",
    banner: str = "wheel-installed-offline-v0.2.1",
    license_name: str = "BSD-3-Clause",
    module_source: str | None = None,
) -> tuple[Path, str]:
    out_dir.mkdir(parents=True, exist_ok=True)
    wheel_name = f"{dist_name}-{version}-py3-none-any.whl"
    wheel_path = out_dir / wheel_name
    dist_info = f"{dist_name}-{version}.dist-info"

    mod_bytes = (module_source or f'OFFLINE_DEP_BANNER = "{banner}"\n').encode("utf-8")
    metadata_bytes = (
        "Metadata-Version: 2.1\n"
        f"Name: {dist_name.replace('_', '-')}\n"
        f"Version: {version}\n"
        f"License: {license_name}\n\n"
    ).encode("utf-8")
    wheel_meta_bytes = (
        "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n\n"
    ).encode("utf-8")

    def _rec_line(rel: str, data: bytes) -> str:
        digest = (
            base64.urlsafe_b64encode(hashlib.sha256(data).digest()).decode().rstrip("=")
        )
        return f"{rel},sha256={digest},{len(data)}"

    record_lines = [
        _rec_line(f"{dist_name}.py", mod_bytes),
        _rec_line(f"{dist_info}/METADATA", metadata_bytes),
        _rec_line(f"{dist_info}/WHEEL", wheel_meta_bytes),
        f"{dist_info}/RECORD,,",
    ]
    record_bytes = ("\n".join(record_lines) + "\n").encode("utf-8")

    with zipfile.ZipFile(wheel_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(f"{dist_name}.py", mod_bytes)
        zf.writestr(f"{dist_info}/METADATA", metadata_bytes)
        zf.writestr(f"{dist_info}/WHEEL", wheel_meta_bytes)
        zf.writestr(f"{dist_info}/RECORD", record_bytes)

    sha = hashlib.sha256(wheel_path.read_bytes()).hexdigest()
    return wheel_path, sha


@contextmanager
def _serve_pep503_wheel_index(
    *wheels: tuple[Path, str],
    extra_files: dict[str, bytes] | None = None,
) -> Iterator[str]:
    pages = {}
    payloads = dict(extra_files or {})
    for wheel, digest in wheels:
        slug = wheel.name.split("-", 1)[0].replace("_", "-")
        pages[f"/simple/{slug}"] = (
            f'<!DOCTYPE html><html><body><a href="/files/{wheel.name}#sha256={digest}">'
            f"{wheel.name}</a></body></html>"
        ).encode("utf-8")
        payloads[f"/files/{wheel.name}"] = wheel.read_bytes()

    class _IndexHandler(BaseHTTPRequestHandler):
        def do_HEAD(self) -> None:
            self.do_GET()

        def do_GET(self) -> None:
            path = self.path.rstrip("/")
            if path in pages or path in payloads:
                content_type = (
                    "text/html; charset=utf-8"
                    if path in pages
                    else "application/octet-stream"
                )
                data = pages.get(path) or payloads[path]
                self.send_response(200)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(data)
                return
            self.send_response(404)
            self.end_headers()

        def log_message(self, *args: object) -> None:
            pass

    server = HTTPServer(("127.0.0.1", 0), _IndexHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3.0)


_OFFLINE_BACKEND = """
from pathlib import Path
from zipfile import ZipFile


def build_wheel(wheel_directory, config_settings=None, metadata_directory=None):
    output = 'yoao_rapidocr_fixture-1.2.0-py3-none-any.whl'
    info = 'yoao_rapidocr_fixture-1.2.0.dist-info/'
    with ZipFile(Path(wheel_directory) / output, 'w') as wheel:
        wheel.writestr('fixture_app.py', 'BUILT = True')
        wheel.writestr(info + 'WHEEL', 'Wheel-Version: 1.0\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')
        wheel.writestr(info + 'METADATA', 'Metadata-Version: 2.1\\nName: yoao-rapidocr-fixture\\nVersion: 1.2.0\\n')
        wheel.writestr(info + 'RECORD', ''.join(name + ',,\\n' for name in wheel.namelist() + [info + 'RECORD']))
    return output


build_editable = build_wheel
"""


def _lock_uv_fixture(
    pkg_dir: Path,
    index: str,
    monkeypatch: pytest.MonkeyPatch,
    *,
    build: bool = False,
    cpu_dependencies: tuple[str, ...] = (),
) -> None:
    project = pkg_dir / "pyproject.toml"
    cpu = ["offline-helper-dep==0.2.1", *cpu_dependencies]
    project.write_text(
        '[project]\nname = "yoao-rapidocr-fixture"\nversion = "1.2.0"\n'
        'requires-python = ">=3.11"\ndependencies = []\n'
        f"[project.optional-dependencies]\ncpu = {json.dumps(cpu)}\n"
        '[[tool.uv.index]]\nname = "fixture"\ndefault = true\n'
        f'url = "{index}/simple"\n'
        + (
            '[build-system]\nrequires = ["fixture-backend==0.2.1"]\nbuild-backend = "fixture_backend"\n'
            if build
            else ""
        ),
        encoding="utf-8",
    )
    for key in (
        "UV_INDEX",
        "UV_DEFAULT_INDEX",
        "UV_INDEX_URL",
        "UV_EXTRA_INDEX_URL",
        "UV_OFFLINE",
        "UV_NO_INDEX",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("UV_CACHE_DIR", str(pkg_dir.parent / "lock-cache"))
    subprocess.run(
        ["uv", "lock", "--no-python-downloads", "--no-build"],
        cwd=pkg_dir,
        check=True,
        capture_output=True,
        timeout=15,
    )
    for file in (project, pkg_dir / "uv.lock"):
        text = file.read_text(encoding="utf-8").replace(
            index, "https://fixtures.invalid"
        )
        file.write_text(text, encoding="utf-8")


def _create_official_uv_plugin_fixture(
    root_dir: Path,
    *,
    rel_dir: str = "rapidocr",
    plugin_id: str = "rapidocr",
    device: str = "cpu",
    require_helper_dep: bool = False,
) -> tuple[Path, Path, str]:
    pkg_dir = root_dir / rel_dir
    pkg_dir.mkdir(parents=True, exist_ok=True)

    dep_import_line = (
        "from offline_helper_dep import OFFLINE_DEP_BANNER\n"
        if require_helper_dep
        else "OFFLINE_DEP_BANNER = 'none'\n"
    )
    server_code = (
        "from http.server import BaseHTTPRequestHandler, HTTPServer\n"
        "import json, os, pathlib, sys\n"
        f"{dep_import_line}"
        "data_dir = pathlib.Path(os.environ['YOAO_PLUGIN_DATA_DIR'])\n"
        "port = int(os.environ['YOAO_PLUGIN_PORT'])\n"
        "loaded = sorted(p.relative_to(data_dir).as_posix() for p in data_dir.rglob('*') if p.is_file())\n"
        "class Handler(BaseHTTPRequestHandler):\n"
        "    def do_GET(self):\n"
        "        body = json.dumps({'status': 'ok', 'ready': True, 'device': os.environ.get('YOAO_PLUGIN_DEVICE'), 'dep_banner': OFFLINE_DEP_BANNER, 'loaded_weights': loaded}).encode()\n"
        "        self.send_response(200)\n"
        "        self.send_header('Content-Type', 'application/json')\n"
        "        self.send_header('Content-Length', str(len(body)))\n"
        "        self.end_headers()\n"
        "        self.wfile.write(body)\n"
        "    def log_message(self, *args):\n"
        "        pass\n"
        "HTTPServer(('127.0.0.1', port), Handler).serve_forever()\n"
    )
    (pkg_dir / "serve_custom_entry.py").write_text(server_code, encoding="utf-8")
    (pkg_dir / "serve_custom_entry.py").chmod(0o755)
    (pkg_dir / "cuda.py").write_text(
        "raise SystemExit('wrong device')\n", encoding="utf-8"
    )

    weight_bytes = b"redistributable-det-weights-payload-v2"
    weight_sha = hashlib.sha256(weight_bytes).hexdigest()
    weight_file = pkg_dir / "data" / "models" / "det.onnx"
    weight_file.parent.mkdir(parents=True, exist_ok=True)
    weight_file.write_bytes(weight_bytes)

    manifest_doc = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "inference",
        "plugin_id": plugin_id,
        "version": "1.2.0",
        "display_name": "RapidOCR Offline Fixture",
        "description": "Offline uv_venv test fixture",
        "publisher": "YOAO Labs",
        "license": "Apache-2.0",
        "homepage": "https://yoao-labs.github.io/YOAO-Docs/",
        "protocol_version": "yoao-inference/v2",
        "capabilities": ["inference", "ocr"],
        "entrypoint": ["python", "serve_custom_entry.py"],
        "resource": {
            "memory_mb": 512,
        },
        "extension": {
            "execution_mode": "uv_venv",
            "runtime_targets": [
                {
                    "execution_mode": "uv_venv",
                    "arch": arch,
                    "device": selected,
                    "entrypoint": [
                        "python",
                        "serve_custom_entry.py" if selected == "cpu" else "cuda.py",
                    ],
                    "gpu_memory_mb": 2048 if selected == "cuda" else 0,
                    "extras": ["cpu"] if selected == "cpu" else [],
                    "system_dependencies": ["libc"],
                }
                for arch in ("amd64", "arm64")
                for selected in ("cuda", "cpu")
            ],
            "compute": {
                "device": device,
                "gpu_memory_mb": 2048 if device == "cuda" else 0,
            },
            "models": [
                {
                    "id": "rapidocr-det",
                    "task": "ocr",
                    "is_interactive": False,
                    "supported_prompts": ["auto"],
                    "supported_inputs": ["image"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ],
            "pools": {"ocr": {"cap": 1}},
        },
    }
    (pkg_dir / "manifest.json").write_text(
        json.dumps(manifest_doc, indent=2),
        encoding="utf-8",
    )
    return pkg_dir, weight_file, weight_sha


@pytest.mark.asyncio
async def test_api_export_requires_docker_capable_runner_and_streams_archive_chunks(
    tmp_path: Path, monkeypatch
):
    ops_dir = tmp_path / "ops"
    deploy_store = PluginDeployJobStore(ops_dir)
    export_store = OfflineBundleExportStore(ops_dir)
    monkeypatch.setattr(
        admin_plugin_bundles, "get_plugin_deploy_store", lambda: deploy_store
    )
    monkeypatch.setattr(
        admin_plugin_bundles, "get_offline_bundle_export_store", lambda: export_store
    )

    app = FastAPI()
    app.include_router(bundles_router, prefix="/api/v1")
    admin_actor = IdentityActorFacts(
        id=uuid4(),
        name="bundle-admin",
        email="bundle-admin@test.local",
        role=UserRole.SUPER_ADMIN,
        is_active=True,
    )
    app.dependency_overrides[get_current_user] = lambda: admin_actor
    app.dependency_overrides[get_db] = lambda: SimpleNamespace()

    payload = {
        "plugin_id": "rapidocr",
        "execution_mode": "container",
        "device": "cpu",
        "target_arch": "amd64",
    }
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        no_runner = await client.post(
            "/api/v1/admin/plugin-bundles/exports", json=payload
        )
        assert no_runner.status_code == 503
        assert no_runner.json()["detail"]["error_code"] == "plugin_deployer_unavailable"

        _write_runner_heartbeat(
            deploy_store,
            deployment="uv-only-node",
            runner_id="runner-uv-only",
            docker_available=False,
            uv_available=True,
        )
        no_docker = await client.post(
            "/api/v1/admin/plugin-bundles/exports", json=payload
        )
        assert no_docker.status_code == 503
        assert (
            no_docker.json()["detail"]["error_code"]
            == "plugin_deployer_mode_unavailable"
        )

        targeted_no_docker = await client.post(
            "/api/v1/admin/plugin-bundles/exports",
            json={**payload, "deployment": "uv-only-node"},
        )
        assert targeted_no_docker.status_code == 422
        assert (
            targeted_no_docker.json()["detail"]["error_code"]
            == "plugin_deployer_mode_unsupported"
        )

    archive_path = tmp_path / "streamed-bundle.tar.gz"
    raw_bytes = b"yoao-offline-bundle-stream-" * 2048
    archive_path.write_bytes(raw_bytes)
    chunks = list(iter_disk_file_chunks(archive_path, chunk_size=4096))
    assert len(chunks) > 1
    assert all(len(chunk) <= 4096 for chunk in chunks)
    assert b"".join(chunks) == raw_bytes


@pytest.mark.asyncio
async def test_shared_target_resolution_pins_target_arch_and_never_swallows_errors(
    tmp_path: Path,
):
    amd64_digest = f"sha256:{'1' * 64}"
    arm64_digest = f"sha256:{'2' * 64}"
    amd64_cfg_digest = f"sha256:{'3' * 64}"
    arm64_cfg_digest = f"sha256:{'4' * 64}"

    embedded_manifest = json.dumps(
        {
            "plugin_id": "rapidocr",
            "version": "2.0.0",
            "license": "MIT",
            "device": "cpu",
            "entrypoint": ["python", "-m", "rapidocr_runtime.main"],
        }
    )

    def _handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.endswith("/manifests/cpu"):
            return httpx.Response(
                200,
                json={
                    "schemaVersion": 2,
                    "manifests": [
                        {
                            "digest": amd64_digest,
                            "platform": {"os": "linux", "architecture": "amd64"},
                        },
                        {
                            "digest": arm64_digest,
                            "platform": {"os": "linux", "architecture": "arm64"},
                        },
                    ],
                },
            )
        if path.endswith(f"/manifests/{amd64_digest}"):
            return httpx.Response(
                200,
                headers={"Docker-Content-Digest": amd64_digest},
                json={"config": {"digest": amd64_cfg_digest}},
            )
        if path.endswith(f"/manifests/{arm64_digest}"):
            return httpx.Response(
                200,
                headers={"Docker-Content-Digest": arm64_digest},
                json={"config": {"digest": arm64_cfg_digest}},
            )
        if path.endswith(f"/blobs/{amd64_cfg_digest}"):
            return httpx.Response(
                200,
                json={
                    "architecture": "amd64",
                    "config": {
                        "Labels": {"io.yoao.plugin.manifest": embedded_manifest}
                    },
                },
            )
        if path.endswith(f"/blobs/{arm64_cfg_digest}"):
            return httpx.Response(
                200,
                json={
                    "architecture": "arm64",
                    "config": {
                        "Labels": {"io.yoao.plugin.manifest": embedded_manifest}
                    },
                },
            )
        if path.endswith("/manifests/amd64-only"):
            return httpx.Response(
                200,
                json={
                    "schemaVersion": 2,
                    "manifests": [
                        {
                            "digest": amd64_digest,
                            "platform": {"os": "linux", "architecture": "amd64"},
                        }
                    ],
                },
            )
        return httpx.Response(404)

    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler)) as oci_client:
        res_arm = await resolve_oci_image_for_target(
            "ghcr.io/yoao-labs/rapidocr:cpu",
            target_arch="arm64",
            device="cpu",
            allowed_image_hosts=["ghcr.io"],
            http_client=oci_client,
        )
        assert res_arm["resolved_image"] == f"ghcr.io/yoao-labs/rapidocr@{arm64_digest}"
        assert res_arm["entrypoint"] == ["python", "-m", "rapidocr_runtime.main"]

        with pytest.raises(ImageResolveError, match="linux/arm64"):
            await resolve_oci_image_for_target(
                "ghcr.io/yoao-labs/rapidocr:amd64-only",
                target_arch="arm64",
                device="cpu",
                allowed_image_hosts=["ghcr.io"],
                http_client=oci_client,
            )

        with pytest.raises(ImageResolveError, match="运行设备"):
            await resolve_oci_image_for_target(
                "ghcr.io/yoao-labs/rapidocr:cpu",
                target_arch="amd64",
                device="cuda",
                allowed_image_hosts=["ghcr.io"],
                http_client=oci_client,
            )

        plan = await resolve_plugin_delivery_target(
            plugin_id="rapidocr",
            execution_mode="container",
            image_ref="ghcr.io/yoao-labs/rapidocr:cpu",
            device="cpu",
            target_arch="arm64",
            host_port=18108,
            online_nodes=[{"allowed_image_hosts": ["ghcr.io"]}],
            catalog_cache_dir=tmp_path / "empty-catalog",
            oci_http_client=oci_client,
        )
        assert plan["resolved_image"] == f"ghcr.io/yoao-labs/rapidocr@{arm64_digest}"
        assert f"ghcr.io/yoao-labs/rapidocr@{arm64_digest}" in plan["docker_command"]
        assert "rapidocr_runtime.main" in (plan["uv_command"] or "")
        assert "python -m server" not in (plan["uv_command"] or "")

    with pytest.raises(OfflineBundleError, match="@sha256"):
        build_manual_install_plan(
            plugin_id="rapidocr",
            image_ref="ghcr.io/yoao-labs/rapidocr:unpinned-tag",
            execution_mode="container",
        )

    with pytest.raises(OfflineBundleError, match="entrypoint"):
        build_manual_install_plan(
            plugin_id="rapidocr",
            execution_mode="uv_venv",
            uv_entrypoint=None,
        )


def _mutate_disk_tar(src_tar: Path, dst_tar: Path, mutator) -> Path:
    with tarfile.open(src_tar, "r:gz") as src, tarfile.open(dst_tar, "w:gz") as dst:
        for member in src:
            raw = src.extractfile(member).read() if member.isfile() else b""
            action = mutator(member, raw)
            if action is not None:
                new_member, new_raw = action
                new_member.size = len(new_raw)
                dst.addfile(new_member, fileobj=io.BytesIO(new_raw))
    return dst_tar


def test_disk_bundle_verifies_arch_missing_tampered_license_symlinks_escapes_and_secrets(
    tmp_path: Path,
):
    image_tar = tmp_path / "fake-image.tar"
    image_tar.write_bytes(b"oci-image-layer-bytes-v1" * 128)

    weight_bytes = b"redistributable-weights-v1"
    weight_sha = hashlib.sha256(weight_bytes).hexdigest()
    weight_file = tmp_path / "det.onnx"
    weight_file.write_bytes(weight_bytes)

    restricted_bytes = b"restricted-commercial-weights-payload"
    restricted_sha = hashlib.sha256(restricted_bytes).hexdigest()

    restricted = BundleWeightSpec(
        path="models/noncommercial.bin",
        sha256=restricted_sha,
        size_bytes=len(restricted_bytes),
        license="NonCommercial-1.0",
        redistributable=False,
        acquisition_instructions="Download after accepting NonCommercial-1.0 at vendor portal",
    )
    allowed = BundleWeightSpec(
        path="models/det.onnx",
        sha256=weight_sha,
        size_bytes=len(weight_bytes),
        license="Apache-2.0",
        redistributable=True,
        source_file=weight_file,
    )

    pinned_img = f"ghcr.io/yoao-labs/rapidocr@sha256:{'b' * 64}"
    plan = build_manual_install_plan(
        plugin_id="rapidocr",
        image_ref=pinned_img,
        execution_mode="container",
        device="cpu",
        target_arch="amd64",
        host_port=8005,
        weights=[allowed, restricted],
    )
    assert plan["complete"] is False
    assert plan["completeness_status"] == "incomplete_restricted_weights"

    out_bundle = tmp_path / "bundle.tar.gz"
    artifact_spec = BundleDiskFileSpec(
        bundle_path="image.tar",
        source_path=image_tar,
        license="Apache-2.0",
    )

    with pytest.raises(OfflineBundleError, match="受许可限制"):
        write_offline_bundle_tar_gz_to_path(
            out_bundle,
            plan=plan,
            artifact_files=[artifact_spec],
            weight_files=[allowed],
            acknowledge_restricted_weights=False,
        )
    assert not out_bundle.exists()

    with pytest.raises(OfflineBundleError, match="image.tar"):
        write_offline_bundle_tar_gz_to_path(
            out_bundle,
            plan=plan,
            artifact_files=[],
            weight_files=[allowed],
            acknowledge_restricted_weights=True,
        )

    manifest = write_offline_bundle_tar_gz_to_path(
        out_bundle,
        plan=plan,
        artifact_files=[artifact_spec],
        weight_files=[allowed],
        acknowledge_restricted_weights=True,
    )
    assert manifest["complete"] is False
    assert manifest["completeness_status"] == "incomplete_restricted_weights"
    assert manifest["contains_platform_secrets"] is False
    assert manifest["runtime_prerequisites"]["network_access_required"] is False
    assert any(
        f["path"] == "image.tar"
        and f["size_bytes"] == image_tar.stat().st_size
        and f["license"] == "Apache-2.0"
        for f in manifest["included_files"]
    )
    assert any(
        f["path"] == "data/models/det.onnx"
        and f["sha256"] == weight_sha
        and f["license"] == "Apache-2.0"
        for f in manifest["included_files"]
    )
    assert not any("noncommercial" in f["path"] for f in manifest["included_files"])

    verified = verify_offline_bundle_tar_gz_path(out_bundle, expected_arch="amd64")
    assert verified["plugin_id"] == "rapidocr"
    assert verified["complete"] is False

    with pytest.raises(OfflineBundleError, match="目标架构不匹配"):
        verify_offline_bundle_tar_gz_path(out_bundle, expected_arch="arm64")

    missing_tar = _mutate_disk_tar(
        out_bundle,
        tmp_path / "missing.tar.gz",
        lambda m, c: None if m.name == "image.tar" else (m, c),
    )
    with pytest.raises(OfflineBundleError, match="缺件"):
        verify_offline_bundle_tar_gz_path(missing_tar, expected_arch="amd64")

    tampered_tar = _mutate_disk_tar(
        out_bundle,
        tmp_path / "tampered.tar.gz",
        lambda m, c: (
            (m, c + b"\n# tampered\n") if m.name == "docker-compose.yml" else (m, c)
        ),
    )
    with pytest.raises(OfflineBundleError, match="篡改"):
        verify_offline_bundle_tar_gz_path(tampered_tar, expected_arch="amd64")

    def _lie_complete(m, c):
        if m.name == "bundle-manifest.json":
            doc = json.loads(c.decode("utf-8"))
            doc["complete"] = True
            doc["completeness_status"] = "complete"
            return m, json.dumps(doc).encode("utf-8")
        return m, c

    false_complete_tar = _mutate_disk_tar(
        out_bundle, tmp_path / "false-complete.tar.gz", _lie_complete
    )
    with pytest.raises(OfflineBundleError, match="严禁标记为完整包"):
        verify_offline_bundle_tar_gz_path(false_complete_tar, expected_arch="amd64")

    symlink_tar = tmp_path / "symlink.tar.gz"
    with tarfile.open(name=str(symlink_tar), mode="w:gz") as tar:
        sym = tarfile.TarInfo(name="evil-link")
        sym.type = tarfile.SYMTYPE
        sym.linkname = "/etc/passwd"
        tar.addfile(sym)
    with pytest.raises(OfflineBundleError, match="符号链接"):
        verify_offline_bundle_tar_gz_path(symlink_tar)

    for bad_path in ("../escape", "/etc/passwd", "a\\b", "foo/../bar", "~/secret"):
        with pytest.raises(OfflineBundleError):
            validate_bundle_relpath(bad_path)

    secret_file = tmp_path / "secret-note.txt"
    secret_file.write_text("PLUGIN_DEPLOYER_RUNNER_TOKEN=leak-123456", encoding="utf-8")
    with pytest.raises(OfflineBundleError, match="敏感平台凭据"):
        write_offline_bundle_tar_gz_to_path(
            tmp_path / "secret.tar.gz",
            plan=build_manual_install_plan(
                plugin_id="rapidocr",
                image_ref=pinned_img,
                execution_mode="container",
            ),
            artifact_files=[
                artifact_spec,
                BundleDiskFileSpec(
                    bundle_path="notes.txt",
                    source_path=secret_file,
                    license="Apache-2.0",
                ),
            ],
        )


@pytest.mark.asyncio
async def test_runner_http_container_export_cancellation_and_temp_cleanup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    ops_dir = tmp_path / "ops"
    runner_tmp = tmp_path / "runner-tmp"
    runner_tmp.mkdir()

    monkeypatch.setattr(settings, "plugin_deploy_operations_dir", str(ops_dir))
    monkeypatch.setenv("YOAO_MASTER_KEY", generate_master_key())
    runner_token = internal_capability_token("deployer_runner")

    app = FastAPI()
    app.include_router(bundles_router, prefix="/api/v1")

    async def fake_db():
        yield SimpleNamespace()

    app.dependency_overrides[get_db] = fake_db
    app.dependency_overrides[get_current_user] = lambda: IdentityActorFacts(
        id=uuid4(),
        name="admin",
        email="admin@example.com",
        role=UserRole.SUPER_ADMIN,
        is_active=True,
    )

    pinned_img = f"ghcr.io/yoao-labs/rapidocr@sha256:{'e' * 64}"
    weight_bytes = b"container-weight-bytes-1024"
    weight_sha = hashlib.sha256(weight_bytes).hexdigest()
    runner_weights_dir = tmp_path / "runner-weights"
    (runner_weights_dir / "models").mkdir(parents=True)
    (runner_weights_dir / "models" / "rec.onnx").write_bytes(weight_bytes)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        no_runner_resp = await client.post(
            "/api/v1/admin/plugin-bundles/exports",
            json={
                "plugin_id": "rapidocr",
                "execution_mode": "container",
                "image_ref": pinned_img,
                "target_arch": "arm64",
                "device": "cpu",
                "host_port": 8011,
            },
        )
        assert no_runner_resp.status_code == 503

        deploy_store = PluginDeployJobStore(ops_dir)
        _write_runner_heartbeat(
            deploy_store,
            deployment="local",
            runner_id="runner-p3b",
            docker_available=True,
            uv_available=True,
        )
        monkeypatch.setattr(
            admin_plugin_bundles,
            "resolve_plugin_delivery_target",
            lambda **kwargs: _async_return(
                build_manual_install_plan(
                    plugin_id=kwargs["plugin_id"],
                    image_ref=pinned_img,
                    execution_mode="container",
                    device=kwargs["device"],
                    target_arch=kwargs["target_arch"],
                    host_port=kwargs["host_port"],
                    weights=[
                        BundleWeightSpec(
                            path="models/rec.onnx",
                            sha256=weight_sha,
                            size_bytes=len(weight_bytes),
                            license="Apache-2.0",
                            redistributable=True,
                        )
                    ],
                )
            ),
        )

        create_resp = await client.post(
            "/api/v1/admin/plugin-bundles/exports",
            json={
                "plugin_id": "rapidocr",
                "execution_mode": "container",
                "image_ref": pinned_img,
                "target_arch": "arm64",
                "device": "cpu",
                "host_port": 8011,
            },
        )
        assert create_resp.status_code == 201
        created_job = create_resp.json()
        export_id = created_job["id"]

        export_store = OfflineBundleExportStore(ops_dir)
        local_transport = LocalBundleExportTransport(export_store)
        claimed = local_transport.claim_next(deployment="local", runner_id="runner-p3b")
        assert claimed is not None

        def _fake_container_exporter(
            resolved_img: str, arch: str, out_tar: Path, cancel_check
        ) -> None:
            assert resolved_img == pinned_img
            assert arch == "arm64"
            assert not cancel_check()
            out_tar.write_bytes(b"real-oci-arm64-image-archive-stream" * 512)

        completed = execute_offline_bundle_export_job(
            claimed,
            transport=local_transport,
            deployment="local",
            runner_id="runner-p3b",
            allowed_image_hosts=["ghcr.io"],
            temp_root=runner_tmp,
            weight_search_roots=[runner_weights_dir],
            container_image_exporter=_fake_container_exporter,
        )
        assert completed["status"] == "succeeded"
        assert list(runner_tmp.iterdir()) == []

        dl_resp = await client.get(
            f"/api/v1/admin/plugin-bundles/exports/{export_id}/download"
        )
        assert dl_resp.status_code == 200
        assert dl_resp.headers["content-type"] == "application/gzip"
        assert dl_resp.headers["x-yoao-offline-arch"] == "arm64"
        assert dl_resp.headers["x-yoao-offline-complete"] == "true"

        downloaded_tar = tmp_path / "downloaded-container.tar.gz"
        downloaded_tar.write_bytes(dl_resp.content)
        manifest = verify_offline_bundle_tar_gz_path(
            downloaded_tar, expected_arch="arm64"
        )
        assert manifest["complete"] is True
        assert any(f["path"] == "image.tar" for f in manifest["included_files"])
        assert any(
            f["path"] == "data/models/rec.onnx" for f in manifest["included_files"]
        )

        with tarfile.open(name=str(downloaded_tar), mode="r:gz") as tar:
            script_text = tar.extractfile("start-offline.sh").read().decode("utf-8")
        assert "docker load -i image.tar" in script_text
        assert "--pull never" in script_text
        assert "--pull=never" in script_text

        cancel_create = await client.post(
            "/api/v1/admin/plugin-bundles/exports",
            json={
                "plugin_id": "rapidocr",
                "execution_mode": "container",
                "image_ref": pinned_img,
                "target_arch": "amd64",
                "device": "cpu",
                "host_port": 8012,
            },
        )
        assert cancel_create.status_code == 201
        cancel_id = cancel_create.json()["id"]
        claimed_cancel = local_transport.claim_next(
            deployment="local", runner_id="runner-p3b"
        )
        assert claimed_cancel is not None

        staged_part = export_store.staging_path(cancel_id)
        staged_part.write_bytes(b"partial-unverified-bytes")
        assert staged_part.exists()

        def _cancelling_exporter(
            _img: str, _arch: str, out_tar: Path, cancel_check
        ) -> None:
            out_tar.write_bytes(b"large-temp-image-tar-before-cancel" * 1024)
            export_store.cancel_job(cancel_id)
            assert cancel_check() is True
            raise BundleExportCancelledError("cancelled during docker save")

        with pytest.raises(BundleExportCancelledError):
            execute_offline_bundle_export_job(
                claimed_cancel,
                transport=local_transport,
                deployment="local",
                runner_id="runner-p3b",
                allowed_image_hosts=["ghcr.io"],
                temp_root=runner_tmp,
                weight_search_roots=[runner_weights_dir],
                container_image_exporter=_cancelling_exporter,
            )

        assert list(runner_tmp.iterdir()) == []
        assert not staged_part.exists()
        assert list(export_store.staging_dir.iterdir()) == []
        cancelled_state = (
            await client.get(f"/api/v1/admin/plugin-bundles/exports/{cancel_id}")
        ).json()
        assert cancelled_state["status"] == "cancelled"

        from fastapi.testclient import TestClient

        with TestClient(app) as sync_client:
            http_job_resp = sync_client.post(
                "/api/v1/admin/plugin-bundles/exports",
                json={
                    "plugin_id": "rapidocr",
                    "execution_mode": "container",
                    "image_ref": pinned_img,
                    "target_arch": "arm64",
                    "device": "cpu",
                    "host_port": 8013,
                },
            )
            assert http_job_resp.status_code == 201
            http_transport = HttpBundleExportTransport(
                "http://testserver",
                runner_token,
                http_client=sync_client,
            )
            http_claimed = http_transport.claim_next(
                deployment="local", runner_id="runner-p3b"
            )
            assert http_claimed is not None
            http_completed = execute_offline_bundle_export_job(
                http_claimed,
                transport=http_transport,
                deployment="local",
                runner_id="runner-p3b",
                allowed_image_hosts=["ghcr.io"],
                temp_root=runner_tmp,
                weight_search_roots=[runner_weights_dir],
                container_image_exporter=_fake_container_exporter,
            )
            assert http_completed["status"] == "succeeded"
            assert list(runner_tmp.iterdir()) == []
            assert list(export_store.staging_dir.iterdir()) == []


async def _async_return(value):
    return value


@pytest.mark.asyncio
async def test_real_airgapped_uv_venv_bundle_verifies_restricted_weights_and_boots_offline(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    if not shutil.which("uv"):
        pytest.skip("uv CLI not installed in test environment")

    wheel_repo_dir = tmp_path / "upstream-wheel-repo"
    built_wheel_path, built_wheel_sha = _build_pure_python_wheel(
        wheel_repo_dir, module_source="from cpu_banner import OFFLINE_DEP_BANNER\n"
    )
    banner, banner_sha = _build_pure_python_wheel(
        wheel_repo_dir, dist_name="cpu_banner", version="0.2.1+cpu"
    )
    windows = _build_pure_python_wheel(wheel_repo_dir, dist_name="windows_only")

    build_root = tmp_path / "controlled-packages"
    pkg_dir, weight_file, weight_sha = _create_official_uv_plugin_fixture(
        build_root,
        require_helper_dep=True,
    )

    restricted_payload = b"restricted-licensed-ocr-cls-weights-v1"
    restricted_sha = hashlib.sha256(restricted_payload).hexdigest()

    runner_restricted_in_data = pkg_dir / "data" / "models" / "restricted-cls.bin"
    runner_restricted_in_data.parent.mkdir(parents=True, exist_ok=True)
    runner_restricted_in_data.write_bytes(restricted_payload)
    runner_restricted_in_pkg = pkg_dir / "models" / "restricted-cls.bin"
    runner_restricted_in_pkg.parent.mkdir(parents=True, exist_ok=True)
    runner_restricted_in_pkg.write_bytes(restricted_payload)

    asset = {
        "path": "models/restricted-cls.bin",
        "sha256": restricted_sha,
        "size_bytes": len(restricted_payload),
    }
    weight_plan = {
        "weights": [
            {
                **asset,
                "id": "cls",
                "license": "Custom-Restricted-1.0",
                "auth_scope": "license:cls",
                "redistributable": False,
                "source_url": "https://models.example/cls",
                "acquisition_instructions": "Obtain restricted-cls.bin under Custom-Restricted-1.0",
            }
        ],
        "selections": [
            {
                "model_id": "rapidocr-det",
                "variants": {},
                "asset_free": False,
                "assets": [asset],
            }
        ],
    }
    manifest_path = pkg_dir / "manifest.json"
    source = json.loads(manifest_path.read_text())
    extension = source["extension"]

    host_arch = "arm64" if os.uname().machine in {"aarch64", "arm64"} else "amd64"
    free_port = _find_free_tcp_port()

    backend = _build_pure_python_wheel(
        wheel_repo_dir,
        dist_name="fixture_backend",
        module_source=_OFFLINE_BACKEND,
    )
    with _serve_pep503_wheel_index(
        (built_wheel_path, built_wheel_sha), backend, (banner, banner_sha), windows
    ) as idx_base:
        _lock_uv_fixture(
            pkg_dir,
            idx_base,
            monkeypatch,
            build=True,
            cpu_dependencies=(
                f"cpu-banner @ {idx_base}/files/{banner.name} ; sys_platform == 'linux'",
                f"windows-only @ {idx_base}/files/{windows[0].name} ; sys_platform == 'win32'",
            ),
        )
        monkeypatch.setattr(settings, "plugin_security_profile", "strict")

        async def resolve(*weights):
            return await resolve_plugin_delivery_target(
                plugin_id="rapidocr",
                execution_mode="uv_venv",
                device="cpu",
                target_arch=host_arch,
                host_port=free_port,
                uv_source_dir="rapidocr",
                weights=weights,
                online_nodes=[
                    {
                        "deployment": "local",
                        "runner_id": "runner-uv",
                        "allowed_build_roots": [str(build_root)],
                        "uv_available": True,
                        "execution_modes": ["uv_venv"],
                    }
                ],
                catalog_cache_dir=tmp_path / "no-catalog",
            )

        selected = next(
            rt
            for rt in extension["runtime_targets"]
            if rt["arch"] == host_arch and rt["device"] == "cpu"
        )
        for owner in (extension, selected):
            extension.pop("weight_plan", None)
            owner["weight_plan"] = weight_plan
            manifest_path.write_text(json.dumps(source))
            inferred = await resolve()
            assert inferred["complete"] is False
            assert inferred["restricted_weights"][0]["auth_scope"] == "license:cls"
            with pytest.raises(OfflineBundleError, match="许可"):
                await resolve(BundleWeightSpec(**asset))

        plan = await resolve(
            BundleWeightSpec(
                path="models/det.onnx",
                sha256=weight_sha,
                size_bytes=weight_file.stat().st_size,
            )
        )

        assert plan["uv_entrypoint"] == ["python", "serve_custom_entry.py"]
        assert plan["selected_extras"] == ["cpu"]
        assert "--extra cpu" in plan["uv_command"]
        assert plan["system_dependencies"] == ["libc"]
        assert plan["source_tree_sha256"] == compute_source_tree_sha256(pkg_dir)
        assert "serve_custom_entry.py" in (plan["uv_command"] or "")
        assert "python -m server" not in (plan["uv_command"] or "")
        assert plan["complete"] is False
        assert plan["completeness_status"] == "incomplete_restricted_weights"

        ops_dir = tmp_path / "ops-uv"
        export_store = OfflineBundleExportStore(ops_dir)
        job = export_store.create_job(
            plan=plan,
            deployment="local",
            runner_id="runner-uv",
            acknowledge_restricted_weights=True,
        )
        transport = LocalBundleExportTransport(export_store)
        claimed = transport.claim_next(deployment="local", runner_id="runner-uv")
        assert claimed is not None

        runner_tmp = tmp_path / "runner-uv-tmp"
        runner_tmp.mkdir()
        completed = execute_offline_bundle_export_job(
            claimed,
            transport=transport,
            deployment="local",
            runner_id="runner-uv",
            allowed_build_roots=[build_root],
            wheel_search_dirs=[wheel_repo_dir],
            temp_root=runner_tmp,
        )
        assert completed["status"] == "succeeded"
        assert list(runner_tmp.iterdir()) == []

        export_store.create_job(
            plan=plan,
            deployment="local",
            runner_id="runner-uv",
            acknowledge_restricted_weights=True,
        )
        drifted = transport.claim_next(deployment="local", runner_id="runner-uv")
        entry = pkg_dir / "serve_custom_entry.py"
        original = entry.read_bytes()
        entry.write_bytes(original + b"# changed since preflight\n")
        with pytest.raises(OfflineBundleError, match="摘要"):
            execute_offline_bundle_export_job(
                drifted,
                transport=transport,
                deployment="local",
                runner_id="runner-uv",
                allowed_build_roots=[build_root],
                wheel_search_dirs=[wheel_repo_dir],
                temp_root=runner_tmp,
            )
        entry.write_bytes(original)

    banner.write_bytes(b"tampered wheel")
    with pytest.raises(OfflineBundleError, match="SHA-256 校验失败"):
        plugin_bundle_exporter._export_uv_wheelhouse(
            package_dir=pkg_dir,
            plan=plan,
            dest_wheels_dir=tmp_path / "bad-bundle" / "wheels",
            wheel_search_dirs=[wheel_repo_dir],
            cancel_check=lambda: False,
        )

    _, archive_path = export_store.archive_path_for_download(job["id"])
    verified = verify_offline_bundle_tar_gz_path(archive_path, expected_arch=host_arch)
    assert verified["execution_mode"] == "uv_venv"
    assert verified["complete"] is False

    included_paths = {entry["path"]: entry for entry in verified["included_files"]}
    assert "data/models/det.onnx" in included_paths
    assert "package/data/models/det.onnx" not in included_paths
    assert "package/models/det.onnx" not in included_paths
    assert not any("restricted-cls.bin" in p for p in included_paths)
    wheel_rel = f"wheels/{built_wheel_path.name}"
    assert wheel_rel in included_paths
    assert included_paths[wheel_rel]["sha256"] == built_wheel_sha
    assert included_paths[wheel_rel]["license"] == "BSD-3-Clause"
    assert included_paths[f"wheels/{banner.name}"]["sha256"] == banner_sha
    assert f"wheels/{windows[0].name}" not in included_paths

    assert included_paths[f"wheels/{backend[0].name}"]["sha256"] == backend[1]
    target = TargetMachineSpec(
        os="linux", arch=host_arch, device="cpu", execution_mode="uv_venv"
    )
    unpacked = tmp_path / "verified"
    snapshot = verify_and_extract_offline_uv_source_bundle(
        archive_path,
        unpacked,
        target=target,
        expected_archive_sha256=completed["archive_sha256"],
    )
    assert snapshot["selected_extras"] == ["cpu"]
    assert (
        verified["runtime_prerequisites"]["python_runtime"]["target_python_version"]
        == snapshot["target_python_version"]
    )
    assert snapshot["local_source"] == {
        "path": str(unpacked / "package"),
        "source_tree_sha256": compute_source_tree_sha256(pkg_dir),
        "offline_bundle_sha256": completed["archive_sha256"],
    }
    assert (unpacked / "package" / "serve_custom_entry.py").stat().st_mode & 0o111
    assert (Path(snapshot["wheels_dir"]) / backend[0].name).is_file()
    data_dir = tmp_path / "installation" / "data"
    weight = WeightArtifactSpec(id="det", path="models/det.onnx", sha256=weight_sha)
    PluginArtifactCache(tmp_path / "cold-cache").materialize_weights_for_owner(
        [weight],
        target_data_dir=data_dir,
        bundle_data_dir=unpacked / "data",
        owner_ref="installation:offline",
        plugin_id=snapshot["plugin_id"],
        plugin_version=snapshot["plugin_version"],
        offline=True,
    )
    assert (data_dir / weight.path).read_bytes() == weight_file.read_bytes()
    assert not (unpacked / "data" / "models" / "restricted-cls.bin").exists()
    with pytest.raises(OfflineBundleError, match="归档摘要"):
        verify_and_extract_offline_uv_source_bundle(
            archive_path,
            tmp_path / "replaced",
            target=target,
            expected_archive_sha256="0" * 64,
        )
    assert not (tmp_path / "replaced").exists()
    with pytest.raises(OfflineBundleError, match="设备"):
        verify_and_extract_offline_uv_source_bundle(
            archive_path,
            tmp_path / "cuda",
            target=TargetMachineSpec(arch=host_arch, device="cuda"),
        )
    assert not (tmp_path / "cuda").exists()
    with pytest.raises(OfflineBundleError, match="全新私有目录"):
        verify_and_extract_offline_uv_source_bundle(
            archive_path, unpacked, target=target
        )

    def flip_mode(member, raw):
        if member.name == "package/serve_custom_entry.py":
            member.mode = 0o644
        return member, raw

    changed = _mutate_disk_tar(
        archive_path, tmp_path / "mode-changed.tar.gz", flip_mode
    )
    with pytest.raises(OfflineBundleError, match="source_tree_sha256"):
        verify_and_extract_offline_uv_source_bundle(
            changed, tmp_path / "tampered", target=target
        )
    assert not (tmp_path / "tampered").exists()

    for key, invalid, message in (
        ("selected_extras", [], "extras"),
        ("uv_lockfile_sha256", "0" * 64, "uv.lock"),
        ("source_tree_sha256", None, "source_tree_sha256"),
        ("plugin_version", "9.0.0", "版本"),
        ("restricted_weights", [], "源码清单授权"),
        (
            "restricted_weights",
            [{**verified["restricted_weights"][0], "license": "Apache-2.0"}],
            "源码清单授权",
        ),
    ):
        forged = json.dumps({**verified, key: invalid}).encode()
        forged_digest = hashlib.sha256(forged).hexdigest()

        def forge(member, raw):
            if member.name == "bundle-manifest.json":
                raw = forged
            elif member.name == "SHA256SUMS":
                raw = forged_digest.encode() + raw[64:]
            return member, raw

        changed = _mutate_disk_tar(archive_path, tmp_path / f"{key}.tar.gz", forge)
        with pytest.raises(OfflineBundleError, match=message):
            verify_and_extract_offline_uv_source_bundle(
                changed, tmp_path / key, target=target
            )
        assert not (tmp_path / key).exists()

    airgapped_host_dir = tmp_path / "airgapped-target"
    airgapped_host_dir.mkdir()
    empty_uv_cache = tmp_path / "empty-uv-cache"
    empty_uv_cache.mkdir()

    with tarfile.open(name=str(archive_path), mode="r:gz") as tar:
        member_names = [m.name for m in tar.getmembers()]
        assert not any("restricted-cls.bin" in name for name in member_names)
        assert "package/data/models/det.onnx" not in member_names
        tar.extractall(path=airgapped_host_dir, filter="data")

    offline_env = {
        **os.environ,
        "UV_CACHE_DIR": str(empty_uv_cache),
        "UV_OFFLINE": "1",
        "UV_NO_INDEX": "1",
        "PIP_NO_INDEX": "1",
        "HTTP_PROXY": "http://127.0.0.1:1",
        "HTTPS_PROXY": "http://127.0.0.1:1",
        "NO_PROXY": "127.0.0.1,localhost",
    }

    missing_run = subprocess.run(
        ["bash", "start-offline.sh"],
        cwd=str(airgapped_host_dir),
        env=offline_env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert missing_run.returncode != 0
    assert "受限许可权重缺失" in missing_run.stderr

    restricted_target = airgapped_host_dir / "data" / "models" / "restricted-cls.bin"
    restricted_target.parent.mkdir(parents=True, exist_ok=True)
    restricted_target.write_bytes(b"wrong-bytes-with-same-len-padding!!!!!!")
    bad_sha_run = subprocess.run(
        ["bash", "start-offline.sh"],
        cwd=str(airgapped_host_dir),
        env=offline_env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert bad_sha_run.returncode != 0
    assert (
        "字节大小不匹配" in bad_sha_run.stderr
        or "SHA-256 摘要核验失败" in bad_sha_run.stderr
    )

    restricted_target.write_bytes(restricted_payload)
    started_pid: int | None = None
    try:
        ok_run = subprocess.run(
            ["bash", "start-offline.sh"],
            cwd=str(airgapped_host_dir),
            env=offline_env,
            capture_output=True,
            text=True,
            timeout=45,
            check=False,
        )
        assert ok_run.returncode == 0, f"stderr={ok_run.stderr}\nstdout={ok_run.stdout}"
        pid_file = airgapped_host_dir / ".yoao-offline.pid"
        assert pid_file.is_file()
        started_pid = int(pid_file.read_text(encoding="utf-8").strip())

        health_doc: dict | None = None
        deadline = time.monotonic() + 10.0
        async with httpx.AsyncClient(trust_env=False, timeout=1.5) as probe_client:
            while time.monotonic() < deadline:
                try:
                    r = await probe_client.get(f"http://127.0.0.1:{free_port}/health")
                    if r.status_code == 200:
                        health_doc = r.json()
                        break
                except httpx.HTTPError:
                    await _async_sleep(0.15)
        assert health_doc is not None
        assert health_doc["ready"] is True
        assert health_doc["device"] == "cpu"
        assert health_doc["dep_banner"] == "wheel-installed-offline-v0.2.1"
        assert "models/det.onnx" in health_doc["loaded_weights"]
        assert "models/restricted-cls.bin" in health_doc["loaded_weights"]
    finally:
        if started_pid is not None:
            try:
                os.kill(started_pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            for _ in range(20):
                try:
                    os.kill(started_pid, 0)
                    time.sleep(0.05)
                except ProcessLookupError:
                    break
            else:
                try:
                    os.kill(started_pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass


@pytest.mark.asyncio
async def test_uv_lock_wheel_download_and_split_api_runner_directory_lookup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    if not shutil.which("uv"):
        pytest.skip("uv CLI not installed in test environment")

    ops_dir = tmp_path / "ops-split"
    monkeypatch.setattr(settings, "plugin_deploy_operations_dir", str(ops_dir))
    monkeypatch.setenv("YOAO_MASTER_KEY", generate_master_key())
    runner_token = internal_capability_token("deployer_runner")

    catalog_dir = tmp_path / "catalog-cache"
    catalog_dir.mkdir()
    monkeypatch.setattr(settings, "plugin_catalog_cache_dir", str(catalog_dir))

    wheel_dir = tmp_path / "uv-lock-wheels"
    built_whl, built_sha = _build_pure_python_wheel(wheel_dir)

    host_runner_root = tmp_path / "host-runner-packages"
    pkg_dir, _weight_file, weight_sha = _create_official_uv_plugin_fixture(
        host_runner_root,
        rel_dir="rapidocr",
        plugin_id="yoao.rapidocr",
        require_helper_dep=True,
    )
    deploy_store = PluginDeployJobStore(ops_dir)
    unmounted_api_view_root = tmp_path / "unmounted-on-api-container"
    _write_runner_heartbeat(
        deploy_store,
        deployment="host-node",
        runner_id="runner-split",
        docker_available=False,
        uv_available=True,
        allowed_build_roots=[str(unmounted_api_view_root)],
    )

    app = FastAPI()
    app.include_router(bundles_router, prefix="/api/v1")

    async def fake_db():
        yield SimpleNamespace()

    app.dependency_overrides[get_db] = fake_db
    app.dependency_overrides[get_current_user] = lambda: IdentityActorFacts(
        id=uuid4(),
        name="admin",
        email="admin@example.com",
        role=UserRole.SUPER_ADMIN,
        is_active=True,
    )

    from fastapi.testclient import TestClient

    host_arch = "arm64" if os.uname().machine in {"aarch64", "arm64"} else "amd64"
    with _serve_pep503_wheel_index((built_whl, built_sha)) as idx_base:
        _lock_uv_fixture(pkg_dir, idx_base, monkeypatch)
        from app.services.plugin_catalog_sync import (
            PluginCatalogCacheStore,
            RemoteCatalogPluginItemOut,
            RemotePluginCatalogResponse,
        )

        commit = "b" * 40
        lock = hashlib.sha256((pkg_dir / "uv.lock").read_bytes()).hexdigest()
        tree = compute_source_tree_sha256(pkg_dir)
        item = RemoteCatalogPluginItemOut(
            catalog_id="yoao.rapidocr",
            category="inference",
            extension_point="inference",
            scope_tier="project",
            display_name="RapidOCR",
            version="1.2.0",
            publisher="YOAO Labs",
            license="Apache-2.0",
            summary="RapidOCR",
            capabilities=["inference", "ocr"],
            homepage="https://github.com/YOAO-Labs/YOAO-Plugins",
            source_url="https://github.com/YOAO-Labs/YOAO-Plugins",
            repo_path="plugins/inference/rapidocr",
            commit_sha=commit,
            content_hash="a" * 64,
            source_tree_sha256=tree,
            raw_manifest_json=(pkg_dir / "manifest.json").read_text(encoding="utf-8"),
            match_plugin_ids=["yoao.rapidocr", "rapidocr"],
            lockfile="uv.lock",
            lockfile_sha256=lock,
            python_version=">=3.11",
            target_artifacts=[
                {
                    "execution_mode": "uv_venv",
                    "arch": host_arch,
                    "device": "cpu",
                    "lockfile": "uv.lock",
                    "lockfile_sha256": lock,
                    "entrypoint": ["python", "serve_custom_entry.py"],
                    "extras": ["cpu"],
                    "system_dependencies": ["libc"],
                    "weights": [
                        {
                            "id": "det",
                            "path": "models/det.onnx",
                            "sha256": weight_sha,
                            "size_bytes": _weight_file.stat().st_size,
                            "license": "Apache-2.0",
                            "redistributable": True,
                        }
                    ],
                }
            ],
        )
        PluginCatalogCacheStore(catalog_dir)._write_atomic(
            RemotePluginCatalogResponse(
                source_repo="YOAO-Labs/YOAO-Plugins",
                ref="main",
                commit_sha=commit,
                items=[item],
            )
        )
        with TestClient(app) as sync_client:
            plan_resp = sync_client.post(
                "/api/v1/admin/plugin-bundles/manual-plan",
                json={
                    "plugin_id": "yoao.rapidocr",
                    "execution_mode": "uv_venv",
                    "device": "cpu",
                    "target_arch": host_arch,
                    "host_port": 18222,
                },
            )
            assert plan_resp.status_code == 200, plan_resp.text
            assert "serve_custom_entry.py" in (plan_resp.json()["uv_command"] or "")
            assert plan_resp.json()["source_tree_sha256"] == tree
            assert plan_resp.json()["selected_extras"] == ["cpu"]

            export_resp = sync_client.post(
                "/api/v1/admin/plugin-bundles/exports",
                json={
                    "plugin_id": "yoao.rapidocr",
                    "execution_mode": "uv_venv",
                    "device": "cpu",
                    "target_arch": host_arch,
                    "host_port": 18222,
                },
            )
            assert export_resp.status_code == 201, export_resp.text
            export_id = export_resp.json()["id"]

            fake_http_runner = SimpleNamespace(
                deployment="host-node",
                runner_id="runner-split",
                api_url="http://testserver",
                api_token=None,
                store=None,
                transport=SimpleNamespace(
                    transport_kind="http",
                    api_url="http://testserver",
                    api_token=runner_token,
                    _external_client=sync_client,
                ),
                allowed_image_hosts=[],
                allowed_build_roots=[str(host_runner_root)],
                state_root=tmp_path / "split-runner-state",
            )

            def respond(request: httpx.Request) -> httpx.Response:
                assert (
                    str(request.url)
                    == f"https://fixtures.invalid/files/{built_whl.name}"
                )
                return httpx.Response(200, content=built_whl.read_bytes())

            real_client = httpx.Client
            monkeypatch.setattr(
                plugin_bundle_exporter.httpx,
                "Client",
                lambda **kwargs: real_client(
                    transport=httpx.MockTransport(respond), **kwargs
                ),
            )
            done_job = plugin_bundle_exporter.poll_and_execute_bundle_export_once(
                fake_http_runner
            )
            assert done_job is not None
            assert done_job["id"] == export_id
            assert done_job["status"] == "succeeded"

            dl = sync_client.get(
                f"/api/v1/admin/plugin-bundles/exports/{export_id}/download"
            )
            assert dl.status_code == 200
            dl_tar = tmp_path / "split-uv.tar.gz"
            dl_tar.write_bytes(dl.content)
            verified_manifest = verify_offline_bundle_tar_gz_path(
                dl_tar, expected_arch=host_arch
            )
            by_path = {f["path"]: f for f in verified_manifest["included_files"]}
            assert f"wheels/{built_whl.name}" in by_path
            assert by_path[f"wheels/{built_whl.name}"]["sha256"] == built_sha
            assert by_path["data/models/det.onnx"]["sha256"] == weight_sha
            assert "package/data/models/det.onnx" not in by_path


async def _async_sleep(seconds: float) -> None:
    import asyncio

    await asyncio.sleep(seconds)


def test_container_exporter_rejects_image_arch_mismatch_and_start_script_runs_pull_never(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    fake_bin = tmp_path / "fake-bin"
    fake_bin.mkdir()
    docker_log = tmp_path / "docker-calls.log"

    fake_docker = fake_bin / "docker"
    fake_docker.write_text(
        "#!/usr/bin/env bash\n"
        f'printf "%s\\n" "$*" >> "{docker_log}"\n'
        'if [[ "$*" == *"image inspect"* ]]; then\n'
        '  echo "${FAKE_DOCKER_ARCH:-amd64}"\n'
        "  exit 0\n"
        "fi\n"
        'if [[ "$*" == *" pull "* ]]; then\n'
        "  exit 0\n"
        "fi\n"
        'if [[ "$*" == *" save -o "* ]]; then\n'
        "  while [[ $# -gt 0 ]]; do\n"
        '    if [[ "$1" == "-o" ]]; then shift; printf "fake-oci-tar-stream" > "$1"; exit 0; fi\n'
        "    shift\n"
        "  done\n"
        "fi\n"
        'if [[ "$*" == *"load -i"* ]]; then\n'
        '  echo "Loaded image: ghcr.io/yoao-labs/rapidocr:loaded"\n'
        "  exit 0\n"
        "fi\n"
        'if [[ "$*" == *"compose version"* ]]; then\n'
        "  exit 1\n"
        "fi\n"
        'if [[ "$*" == *"run -d"* ]]; then\n'
        '  echo "container-started-id-123"\n'
        "  exit 0\n"
        "fi\n"
        "exit 0\n",
        encoding="utf-8",
    )
    fake_docker.chmod(0o755)

    orig_path = os.environ.get("PATH", "")
    monkeypatch.setenv("PATH", f"{fake_bin}:{orig_path}")
    monkeypatch.setenv("FAKE_DOCKER_ARCH", "amd64")

    pinned_img = f"ghcr.io/yoao-labs/rapidocr@sha256:{'9' * 64}"
    with pytest.raises(
        OfflineBundleError, match="实际架构为 'amd64'.*目标架构 'arm64'"
    ):
        plugin_bundle_exporter._export_container_image_archive(
            resolved_image=pinned_img,
            target_arch="arm64",
            allowed_image_hosts=["ghcr.io"],
            output_image_tar=tmp_path / "should-not-exist.tar",
            cancel_check=lambda: False,
        )

    host_arch = "arm64" if os.uname().machine in {"aarch64", "arm64"} else "amd64"
    wrong_arch = "amd64" if host_arch == "arm64" else "arm64"
    monkeypatch.setenv("FAKE_DOCKER_ARCH", host_arch)

    exported_tar = tmp_path / "valid-image.tar"
    plugin_bundle_exporter._export_container_image_archive(
        resolved_image=pinned_img,
        target_arch=host_arch,
        allowed_image_hosts=["ghcr.io"],
        output_image_tar=exported_tar,
        cancel_check=lambda: False,
    )
    assert exported_tar.is_file() and exported_tar.stat().st_size > 0

    wrong_bundle = tmp_path / "wrong-arch.tar.gz"
    write_offline_bundle_tar_gz_to_path(
        wrong_bundle,
        plan=build_manual_install_plan(
            plugin_id="rapidocr",
            image_ref=pinned_img,
            execution_mode="container",
            target_arch=wrong_arch,
            host_port=18099,
        ),
        artifact_files=[
            BundleDiskFileSpec(
                bundle_path="image.tar",
                source_path=exported_tar,
                license="Apache-2.0",
            )
        ],
    )
    wrong_extract = tmp_path / "extract-wrong"
    wrong_extract.mkdir()
    with tarfile.open(name=str(wrong_bundle), mode="r:gz") as tar:
        tar.extractall(path=wrong_extract, filter="data")
    wrong_proc = subprocess.run(
        ["bash", "start-offline.sh"],
        cwd=str(wrong_extract),
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert wrong_proc.returncode != 0
    assert "架构不匹配" in wrong_proc.stderr

    ok_bundle = tmp_path / "ok-container.tar.gz"
    write_offline_bundle_tar_gz_to_path(
        ok_bundle,
        plan=build_manual_install_plan(
            plugin_id="rapidocr",
            image_ref=pinned_img,
            execution_mode="container",
            target_arch=host_arch,
            host_port=18099,
        ),
        artifact_files=[
            BundleDiskFileSpec(
                bundle_path="image.tar",
                source_path=exported_tar,
                license="Apache-2.0",
            )
        ],
    )
    ok_extract = tmp_path / "extract-ok"
    ok_extract.mkdir()
    with tarfile.open(name=str(ok_bundle), mode="r:gz") as tar:
        tar.extractall(path=ok_extract, filter="data")

    docker_log.write_text("", encoding="utf-8")
    ok_proc = subprocess.run(
        ["bash", "start-offline.sh"],
        cwd=str(ok_extract),
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert ok_proc.returncode == 0, ok_proc.stderr
    recorded_calls = docker_log.read_text(encoding="utf-8")
    assert "load -i image.tar" in recorded_calls
    assert "--pull=never" in recorded_calls
    assert " pull " not in recorded_calls


def test_runner_failure_and_poll_helper_clean_up_all_temp_files(tmp_path: Path):
    ops_dir = tmp_path / "ops-fail"
    runner_tmp = tmp_path / "runner-fail-tmp"
    runner_tmp.mkdir()
    export_store = OfflineBundleExportStore(ops_dir)
    pinned_img = f"ghcr.io/yoao-labs/rapidocr@sha256:{'7' * 64}"

    plan = build_manual_install_plan(
        plugin_id="rapidocr",
        image_ref=pinned_img,
        execution_mode="container",
        target_arch="amd64",
        weights=[
            BundleWeightSpec(
                path="models/missing-on-runner.onnx",
                sha256="8" * 64,
                size_bytes=512,
                license="Apache-2.0",
                redistributable=True,
            )
        ],
    )
    job = export_store.create_job(
        plan=plan,
        deployment="local",
        runner_id="runner-fail",
        acknowledge_restricted_weights=False,
    )
    transport = LocalBundleExportTransport(export_store)
    claimed = transport.claim_next(deployment="local", runner_id="runner-fail")
    assert claimed is not None

    with pytest.raises(OfflineBundleError, match="未找到必需的可分发权重文件"):
        execute_offline_bundle_export_job(
            claimed,
            transport=transport,
            deployment="local",
            runner_id="runner-fail",
            allowed_image_hosts=["ghcr.io"],
            temp_root=runner_tmp,
            container_image_exporter=lambda _i, _a, out_tar, _c: out_tar.write_bytes(
                b"temp-image-bytes" * 256
            ),
        )

    assert list(runner_tmp.iterdir()) == []
    assert list(export_store.staging_dir.iterdir()) == []
    assert list(export_store.archives_dir.iterdir()) == []
    failed_doc = export_store.get_job(job["id"])
    assert failed_doc["status"] == "failed"

    ok_job = export_store.create_job(
        plan=build_manual_install_plan(
            plugin_id="rapidocr",
            image_ref=pinned_img,
            execution_mode="container",
            target_arch="amd64",
        ),
        deployment="local",
        runner_id="runner-hook",
        acknowledge_restricted_weights=False,
    )
    fake_runner = SimpleNamespace(
        deployment="local",
        runner_id="runner-hook",
        store=SimpleNamespace(directory=ops_dir),
        transport=SimpleNamespace(transport_kind="local"),
        allowed_image_hosts=["ghcr.io"],
        allowed_build_roots=[],
        state_root=tmp_path / "runner-state",
    )
    orig_exporter = plugin_bundle_exporter._export_container_image_archive
    plugin_bundle_exporter._export_container_image_archive = lambda **kwargs: kwargs[
        "output_image_tar"
    ].write_bytes(b"oci-tar-bytes")
    try:
        hook_res = plugin_bundle_exporter.poll_and_execute_bundle_export_once(
            fake_runner
        )
    finally:
        plugin_bundle_exporter._export_container_image_archive = orig_exporter
    assert hook_res is not None
    assert hook_res["id"] == ok_job["id"]
    assert hook_res["status"] == "succeeded"


def test_container_weight_cache_bundle_enforces_authorization(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import importlib.util

    runner_spec = importlib.util.spec_from_file_location(
        "plugin_deployer_runner_r6",
        REPO_ROOT / "scripts/ops/plugin-deployer-runner.py",
    )
    assert runner_spec is not None and runner_spec.loader is not None
    runner_mod = importlib.util.module_from_spec(runner_spec)
    runner_spec.loader.exec_module(runner_mod)

    ops_dir = tmp_path / "ops"
    state_root = tmp_path / "state"
    state_root.mkdir(mode=0o700, exist_ok=True)
    store = PluginDeployJobStore(ops_dir)
    runner = runner_mod.PluginDeployerRunner(
        deployment="local",
        api_url="http://127.0.0.1:8000",
        store=store,
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18250],
        allowed_build_roots=[],
        runner_id="runner-r6",
    )
    reporter = runner_mod._JobProgressReporter(
        runner.transport,
        job={"id": "job-r6-1", "payload": {}},
        deployment="local",
        runner_id="runner-r6",
    )

    inst_a = str(uuid4())
    inst_b = str(uuid4())
    inst_dir = state_root / f"inst-{inst_a[:8]}"
    data_dir = inst_dir / "data"
    (data_dir / "models").mkdir(parents=True)
    w_public_bytes = b"public-weight-data" * 32
    w_public_sha = hashlib.sha256(w_public_bytes).hexdigest()
    (data_dir / "models" / "det.onnx").write_bytes(w_public_bytes)

    w_restricted_bytes = b"restricted-weight-data" * 32
    w_restricted_sha = hashlib.sha256(w_restricted_bytes).hexdigest()
    (data_dir / "models" / "pro.onnx").write_bytes(w_restricted_bytes)

    stray_bytes = b"secret-not-in-manifest"
    stray_sha = hashlib.sha256(stray_bytes).hexdigest()
    (data_dir / "models" / "stray.bin").write_bytes(stray_bytes)

    (data_dir / "pretrained-assets.json").write_text(
        json.dumps(
            {
                "weights": [
                    {
                        "id": "det",
                        "path": "models/det.onnx",
                        "sha256": w_public_sha,
                        "size_bytes": len(w_public_bytes),
                        "license": "Apache-2.0",
                        "redistributable": True,
                    },
                    {
                        "id": "pro",
                        "path": "models/pro.onnx",
                        "sha256": w_restricted_sha,
                        "size_bytes": len(w_restricted_bytes),
                        "license": "AGPL-3.0",
                        "redistributable": True,
                        "auth_scope": "enterprise:weights",
                    },
                ]
            }
        ),
        encoding="utf-8",
    )

    ingested_cnt = runner._ingest_container_manifest_weights_into_cache(
        inst_dir,
        installation_id=inst_a,
        payload={
            "caller_auth_scopes": ["enterprise:weights"],
            "accepted_licenses": ["AGPL-3.0"],
        },
        reporter=reporter,
    )
    assert ingested_cnt == 2
    assert runner.artifact_cache.ref_count(w_public_sha) == 1
    assert runner.artifact_cache.ref_count(w_restricted_sha) == 1
    assert runner.artifact_cache.ref_count(stray_sha) == 0

    runner._ingest_container_manifest_weights_into_cache(
        inst_dir,
        installation_id=inst_b,
        payload={
            "caller_auth_scopes": ["enterprise:weights"],
            "accepted_licenses": ["AGPL-3.0"],
        },
        reporter=reporter,
    )
    assert runner.artifact_cache.ref_count(w_public_sha) == 2

    export_store = OfflineBundleExportStore(ops_dir)
    pinned_img = f"ghcr.io/yoao-labs/rapidocr@sha256:{'a' * 64}"
    plan_public = build_manual_install_plan(
        plugin_id="rapidocr",
        image_ref=pinned_img,
        execution_mode="container",
        target_arch="amd64",
        weights=[
            BundleWeightSpec(
                path="models/det.onnx",
                sha256=w_public_sha,
                size_bytes=len(w_public_bytes),
                license="Apache-2.0",
                redistributable=True,
            )
        ],
    )
    pub_job = export_store.create_job(
        plan=plan_public,
        deployment="local",
        runner_id="runner-r6",
        acknowledge_restricted_weights=False,
    )
    monkeypatch.setattr(
        plugin_bundle_exporter,
        "_export_container_image_archive",
        lambda **kwargs: kwargs["output_image_tar"].write_bytes(b"oci-tar-bytes"),
    )
    pub_res = plugin_bundle_exporter.poll_and_execute_bundle_export_once(runner)
    assert (
        pub_res is not None
        and pub_res["id"] == pub_job["id"]
        and pub_res["status"] == "succeeded"
    )

    plan_restricted = build_manual_install_plan(
        plugin_id="rapidocr",
        image_ref=pinned_img,
        execution_mode="container",
        target_arch="amd64",
        weights=[
            BundleWeightSpec(
                path="models/pro.onnx",
                sha256=w_restricted_sha,
                size_bytes=len(w_restricted_bytes),
                license="AGPL-3.0",
                redistributable=True,
                auth_scope="enterprise:weights",
            )
        ],
    )
    res_job = export_store.create_job(
        plan=plan_restricted,
        deployment="local",
        runner_id="runner-r6",
        acknowledge_restricted_weights=False,
    )
    with pytest.raises(OfflineBundleError, match="授权范围|许可"):
        plugin_bundle_exporter.poll_and_execute_bundle_export_once(runner)
    assert export_store.get_job(res_job["id"])["status"] == "failed"

    c1 = runner.artifact_cache.release_owner_refs(f"installation:{inst_a}")
    assert w_public_sha in c1.retained_digests
    assert runner.artifact_cache.blob_path(w_public_sha).is_file()
    c2 = runner.artifact_cache.release_owner_refs(f"installation:{inst_b}")
    assert w_public_sha in c2.deleted_digests
    assert not runner.artifact_cache.blob_path(w_public_sha).exists()


@pytest.fixture
def public_wheel_project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    if not shutil.which("uv"):
        pytest.skip("uv CLI not installed in test environment")
    for key in (
        "YOAO_PIP_INDEX_URL",
        "YOAO_AUTO_PIP_MIRROR",
        "PIP_INDEX_URL",
        "PIP_EXTRA_INDEX_URL",
        "PIP_NO_INDEX",
        "UV_INDEX_URL",
        "UV_DEFAULT_INDEX",
        "UV_INDEX",
        "UV_EXTRA_INDEX_URL",
        "UV_OFFLINE",
        "UV_NO_INDEX",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("UV_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setenv("UV_PYTHON_DOWNLOADS", "never")
    monkeypatch.setenv("UV_HTTP_RETRIES", "0")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:1")
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    project = tmp_path / "plugin"
    project.mkdir()
    dep, sha = _build_pure_python_wheel(tmp_path)
    gpu, gpu_sha = _build_pure_python_wheel(
        tmp_path, dist_name="torchvision", version="0.2.1+cu128"
    )
    index = "https://download.pytorch.org/whl/cu128"
    (project / "pyproject.toml").write_text(
        '[project]\nname = "sample"\nversion = "1"\nrequires-python = ">=3.11"\n'
        'dependencies = ["offline-helper-dep", "torchvision"]\n'
        '[tool.uv.sources]\ntorchvision = { index = "cuda" }\n'
        f'[[tool.uv.index]]\nname = "cuda"\nurl = "{index}"\nexplicit = true\n'
    )
    (project / "uv.lock").write_text(
        'version = 1\nrevision = 3\nrequires-python = ">=3.11"\n'
        '[[package]]\nname = "sample"\nversion = "1"\nsource = { virtual = "." }\n'
        'dependencies = [{ name = "offline-helper-dep" }, { name = "torchvision" }]\n'
        '[package.metadata]\nrequires-dist = [{ name = "offline-helper-dep" }, '
        f'{{ name = "torchvision", index = "{index}" }}]\n'
        '[[package]]\nname = "offline-helper-dep"\nversion = "0.2.1"\n'
        'source = { registry = "https://pypi.org/simple" }\n'
        f'wheels = [{{ url = "https://files.pythonhosted.org/packages/{dep.name}", hash = "sha256:{sha}" }}]\n'
        '[[package]]\nname = "torchvision"\nversion = "0.2.1+cu128"\n'
        f'source = {{ registry = "{index}" }}\n'
        'wheels = [{ url = "https://download-r2.pytorch.org/whl/cu128/'
        f'{gpu.name.replace("+", "%2B")}", hash = "sha256:{gpu_sha}" }}]\n'
    )
    return project


def _export_test_project(
    project: Path, *, cancel_check: Callable[[], bool] = lambda: False
) -> list[BundleDiskFileSpec]:
    return plugin_bundle_exporter._export_uv_wheelhouse(
        package_dir=project,
        plan={
            "python_requirement": ">=3.11",
            "runtime_prerequisites": {"python_runtime": {}},
            "target_arch": "amd64",
            "selected_extras": [],
            "plugin_license": "MIT",
        },
        dest_wheels_dir=project.parent / "bundle" / "wheels",
        wheel_search_dirs=[],
        cancel_check=cancel_check,
    )


def test_export_uses_verified_mirrors_and_original_wheel_on_hash_failure(
    public_wheel_project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = public_wheel_project
    requests = []

    def respond(req: httpx.Request) -> httpx.Response:
        requests.append(str(req.url))
        if req.url.host == "mirrors.tuna.tsinghua.edu.cn":
            return httpx.Response(200, content=b"corrupt")
        wheel = project.parent / Path(req.url.path).name
        return httpx.Response(200, content=wheel.read_bytes())

    real_client = httpx.Client
    monkeypatch.setattr(
        plugin_bundle_exporter.httpx,
        "Client",
        lambda **kwargs: real_client(transport=httpx.MockTransport(respond), **kwargs),
    )
    wheels = _export_test_project(project)
    helper = "offline_helper_dep-0.2.1-py3-none-any.whl"
    assert requests == [
        f"https://mirrors.tuna.tsinghua.edu.cn/pypi/web/packages/{helper}",
        f"https://files.pythonhosted.org/packages/{helper}",
        "https://mirror.nju.edu.cn/pytorch/whl/cu128/torchvision-0.2.1%2Bcu128-py3-none-any.whl",
    ]
    assert {w.source_path.read_bytes() for w in wheels} == {
        w.read_bytes() for w in project.parent.glob("*.whl")
    }


@pytest.mark.parametrize("cancel", [True, False])
def test_export_never_retries_cancellation_or_keeps_a_corrupt_wheel(
    public_wheel_project: Path, monkeypatch: pytest.MonkeyPatch, cancel: bool
) -> None:
    requests = []

    def respond(req: httpx.Request) -> httpx.Response:
        requests.append(req.url.host)
        if len(requests) == 1:
            raise httpx.ReadTimeout("mirror unavailable")
        return httpx.Response(200, content=b"corrupt")

    real_client = httpx.Client
    monkeypatch.setattr(
        plugin_bundle_exporter.httpx,
        "Client",
        lambda **kwargs: real_client(transport=httpx.MockTransport(respond), **kwargs),
    )
    error = BundleExportCancelledError if cancel else OfflineBundleError
    with pytest.raises(error, match="取消" if cancel else "SHA-256"):
        _export_test_project(
            public_wheel_project, cancel_check=lambda: cancel and bool(requests)
        )
    assert requests == ["mirrors.tuna.tsinghua.edu.cn"] + (
        [] if cancel else ["files.pythonhosted.org"]
    )
    assert not list((public_wheel_project.parent / "bundle/wheels").iterdir())


@pytest.mark.parametrize("mode", ["missing", "corrupt", "disabled", "private", "uv"])
def test_online_export_build_index_and_wheel_fallback(
    public_wheel_project: Path, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    project = public_wheel_project
    mirror = "https://mirrors.tuna.tsinghua.edu.cn/pypi/web/simple"
    private = "https://private.invalid/simple"
    official = "https://pypi.org/simple"
    if mode in {"private", "uv"}:
        monkeypatch.setenv(
            "PIP_INDEX_URL" if mode == "private" else "UV_DEFAULT_INDEX", private
        )
    elif mode == "disabled":
        monkeypatch.setenv("YOAO_AUTO_PIP_MIRROR", "0")

    (project / "wheels").mkdir()
    for wheel in project.parent.glob("*.whl"):
        wheel.rename(project / "wheels" / wheel.name)
    backend, digest = _build_pure_python_wheel(project.parent, dist_name="backend")
    with (project / "pyproject.toml").open("a") as config:
        config.write(
            '[build-system]\nrequires = ["backend==0.2.1"]\nbuild-backend = "backend"\n'
        )
    lock = project / "uv.lock"
    lock.write_text(lock.read_text().replace("virtual", "editable"))
    indexes = []
    downloads = []
    run = plugin_bundle_exporter._run_cancellable_command

    def resolve(argv, **kwargs):
        if argv[1:3] != ["pip", "compile"]:
            return run(argv, **kwargs)
        env = kwargs["env"]
        index = env.get("UV_DEFAULT_INDEX") or env.get("UV_INDEX") or official
        indexes.append(index)
        path = "missing" if mode == "missing" and index == mirror else "simple"
        kwargs["env"] = {**env, "UV_DEFAULT_INDEX": f"{server}/{path}"}
        kwargs["env"].pop("UV_INDEX", None)
        result = run(argv, **kwargs)
        report = Path(argv[argv.index("-o") + 1])
        origin = (
            "https://files.pythonhosted.org/"
            if index == official
            else index.removesuffix("simple")
        )
        report.write_text(
            report.read_text().replace(f"{server}/files/", origin + "packages/")
        )
        return result

    def respond(req: httpx.Request) -> httpx.Response:
        downloads.append(req.url.host)
        if req.url.host == "mirrors.tuna.tsinghua.edu.cn":
            return httpx.Response(200, content=b"corrupt")
        return httpx.Response(200, content=backend.read_bytes())

    real_client = httpx.Client
    monkeypatch.setattr(plugin_bundle_exporter, "_run_cancellable_command", resolve)
    monkeypatch.setattr(
        plugin_bundle_exporter.httpx,
        "Client",
        lambda **kwargs: real_client(transport=httpx.MockTransport(respond), **kwargs),
    )
    with _serve_pep503_wheel_index((backend, digest)) as server:
        wheels = _export_test_project(project)
    assert {w.source_path.name: w.expected_sha256 for w in wheels}[
        backend.name
    ] == digest
    assert (
        indexes
        == {
            "missing": [mirror, official],
            "corrupt": [mirror],
            "disabled": [official],
            "private": [private],
            "uv": [private],
        }[mode]
    )
    if mode in {"private", "uv"}:
        assert downloads == ["private.invalid"]
    elif mode == "corrupt":
        assert downloads == ["mirrors.tuna.tsinghua.edu.cn", "files.pythonhosted.org"]
    else:
        assert downloads == ["files.pythonhosted.org"]


@pytest.mark.parametrize("bad_mirror", [False, True])
def test_online_manual_command_uses_uv_cache_and_preserves_lock(
    public_wheel_project: Path, bad_mirror: bool
) -> None:
    project = public_wheel_project
    lock = (project / "uv.lock").read_bytes()
    (project / "main.py").write_text(
        'import offline_helper_dep, torchvision\nprint("plugin started")\n'
    )
    plan = build_manual_install_plan(
        plugin_id="sample",
        execution_mode="uv_venv",
        uv_source_dir=project.name,
        uv_entrypoint=["python", "main.py"],
        uv_lockfile_sha256=hashlib.sha256(lock).hexdigest(),
    )
    gpu = next(project.parent.glob("torchvision*.whl"))
    dep = next(project.parent.glob("offline_helper_dep*.whl"))
    if bad_mirror:
        dep, _ = _build_pure_python_wheel(project.parent, banner="wrong digest")
    files = {
        f"/cu128/{gpu.name.replace('+', '%2B')}": gpu.read_bytes(),
        f"/files/{dep.name}": dep.read_bytes(),
    }
    with _serve_pep503_wheel_index(extra_files=files) as host:
        command = (
            plan["uv_command"]
            .replace("https://mirror.nju.edu.cn/pytorch/whl/", host + "/")
            .replace(
                "https://mirrors.tuna.tsinghua.edu.cn/pypi/web/packages/",
                host + "/files/",
            )
        )
        result = subprocess.run(
            ["sh", "-c", command],
            cwd=project.parent,
            capture_output=True,
            text=True,
            timeout=10,
        )
    assert (project / "uv.lock").read_bytes() == lock
    if bad_mirror:
        assert result.returncode != 0
        assert "Hash mismatch" in result.stderr
        assert "files.pythonhosted.org" in result.stderr
        assert "plugin started" not in result.stdout
    else:
        assert result.returncode == 0, result.stderr
        assert "plugin started" in result.stdout


def test_offline_wheelhouse_resolves_each_isolated_build(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    if not shutil.which("uv"):
        pytest.skip("uv CLI not installed in test environment")

    project = tmp_path / "project"
    upstream = tmp_path / "upstream"
    wheels = tmp_path / "bundle" / "wheels"
    monkeypatch.setenv("UV_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setenv("UV_PROJECT_ENVIRONMENT", str(tmp_path / "venv"))
    for directory, name, version in (
        (project, "root", "1"),
        (project / "child", "local-child", "2"),
        (project / "shared", "shared-child", None),
    ):
        directory.mkdir()
        module = name.replace("-", "_")
        backend = (
            _OFFLINE_BACKEND.replace("yoao_rapidocr_fixture", module)
            .replace("yoao-rapidocr-fixture", name)
            .replace("fixture_app", module)
        )
        metadata = f'[project]\nname = "{name}"\nversion = "1.2.0"\nrequires-python = ">=3.11"\n'
        if directory == project:
            metadata += (
                'dependencies = ["local-child", "shared-child"]\n'
                '[tool.uv]\nno-build-isolation-package = ["shared_child"]\n'
                '[tool.uv.sources]\nlocal-child = { path = "child" }\n'
                'shared-child = { path = "shared" }\n'
                '[tool.uv.extra-build-dependencies]\nroot = ["build-tool==1"]\n'
                'local_child = [{ requirement = "build-tool==2", match-runtime = false }]\n'
            )
        metadata += '[build-system]\nbuild-backend = "fixture_backend"\n'
        if version is None:
            metadata += 'requires = ["in-tree-backend"]\nbackend-path = ["."]\n'
            (directory / "fixture_backend.py").write_text(backend, encoding="utf-8")
        else:
            metadata += f'requires = ["fixture-backend=={version}"]\n'
            _build_pure_python_wheel(
                upstream,
                dist_name="fixture_backend",
                version=version,
                module_source="import build_tool\n" + backend,
            )
            _build_pure_python_wheel(upstream, dist_name="build_tool", version=version)
        (directory / "pyproject.toml").write_text(metadata, encoding="utf-8")

    offline = ["--offline", "--no-index", "--no-python-downloads"]
    subprocess.run(
        ["uv", "lock", *offline, "--no-build"], cwd=project, check=True, timeout=15
    )
    specs = plugin_bundle_exporter._export_uv_wheelhouse(
        package_dir=project,
        plan={
            "python_requirement": ">=3.11",
            "runtime_prerequisites": {"python_runtime": {}},
            "target_arch": "amd64",
            "offline_export_only": True,
            "selected_extras": [],
            "plugin_license": "MIT",
        },
        dest_wheels_dir=wheels,
        wheel_search_dirs=[upstream],
        cancel_check=lambda: False,
    )
    assert {spec.bundle_path for spec in specs} == {
        f"wheels/{name}-{version}-py3-none-any.whl"
        for name in ("fixture_backend", "build_tool")
        for version in ("1", "2")
    }
    subprocess.run(
        ["uv", "sync", *offline, "--locked", "--no-cache", "--find-links", str(wheels)],
        cwd=project,
        check=True,
        timeout=15,
    )
