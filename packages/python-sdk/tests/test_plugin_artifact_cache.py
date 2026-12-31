from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import threading
import time
from types import SimpleNamespace

import pytest

from yoao.plugin_artifact_cache import (
    ArtifactAuthorizationError,
    ArtifactCacheError,
    ArtifactDownloadCancelledError,
    ArtifactIntegrityError,
    ArtifactOfflineMissError,
    ArtifactRedistributionDeniedError,
    DownloadStreamResponse,
    InsufficientDiskSpaceError,
    PluginArtifactCache,
    TargetArtifactSpec,
    TargetMachineSpec,
    UnsupportedTargetError,
    WeightArtifactSpec,
    python_version_satisfies,
    select_target_artifact,
)


class _RangeFileServer:
    """In-process HTTP server supporting Range requests and recording download calls."""

    def __init__(self, files: dict[str, bytes], *, chunk_delay: float = 0.0) -> None:
        self.files = dict(files)
        self.chunk_delay = chunk_delay
        self.requests: list[tuple[str, str | None]] = []
        self._lock = threading.Lock()
        outer = self

        class _Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                rng = self.headers.get("Range")
                with outer._lock:
                    outer.requests.append((self.path, rng))
                payload = outer.files.get(self.path)
                if payload is None:
                    self.send_response(404)
                    self.end_headers()
                    return
                start = 0
                status = 200
                if rng and rng.startswith("bytes="):
                    spec = rng.removeprefix("bytes=").split("-", 1)[0]
                    if spec.isdigit():
                        start = int(spec)
                        if start >= len(payload):
                            self.send_response(416)
                            self.end_headers()
                            return
                        status = 206
                body = payload[start:]
                self.send_response(status)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(body)))
                if status == 206:
                    self.send_header(
                        "Content-Range",
                        f"bytes {start}-{len(payload) - 1}/{len(payload)}",
                    )
                self.end_headers()
                step = 16 * 1024
                for idx in range(0, len(body), step):
                    if outer.chunk_delay:
                        time.sleep(outer.chunk_delay)
                    try:
                        self.wfile.write(body[idx : idx + step])
                        self.wfile.flush()
                    except BrokenPipeError:
                        return

            def log_message(self, *args: object) -> None:
                pass

        self._server = HTTPServer(("127.0.0.1", 0), _Handler)
        self.port = self._server.server_address[1]
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def __enter__(self) -> _RangeFileServer:
        self._thread.start()
        return self

    def __exit__(self, *args: object) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=3.0)


def test_target_artifact_selection_and_python_specifiers():
    assert python_version_satisfies("3.12.4", ">=3.11,<3.14") is True
    assert python_version_satisfies("3.10.12", ">=3.11,<3.14") is False
    assert python_version_satisfies("3.14.0", ">=3.11,<3.14") is False
    assert python_version_satisfies("3.11.9", "==3.11.*") is True

    matrix = [
        TargetArtifactSpec(
            os="linux",
            arch="amd64",
            device="cpu",
            execution_mode="uv_venv",
            python_version=">=3.11,<3.14",
            lockfile="uv.lock",
            entrypoint=("python", "main.py"),
        ),
        TargetArtifactSpec(
            os="linux",
            arch="amd64",
            device="cuda",
            execution_mode="container",
            python_version=">=3.11,<3.14",
            artifact="ghcr.io/yoao-labs/plugin-yolo:cuda",
        ),
    ]

    picked = select_target_artifact(
        matrix,
        TargetMachineSpec(
            os="Linux",
            arch="x86_64",
            device="cpu",
            python_version="3.12.3",
            execution_mode="uv_venv",
        ),
        plugin_id="yolo",
    )
    assert picked.arch == "amd64"
    assert picked.device == "cpu"

    with pytest.raises(UnsupportedTargetError) as arch_exc:
        select_target_artifact(
            matrix,
            TargetMachineSpec(
                os="linux",
                arch="aarch64",
                device="cpu",
                python_version="3.12.3",
                execution_mode="uv_venv",
            ),
            plugin_id="yolo",
        )
    assert arch_exc.value.error_code == "plugin_target_unsupported"
    assert arch_exc.value.reason == "unsupported_arch"
    assert len(arch_exc.value.supported_targets) == 2

    assert (
        select_target_artifact(
            matrix,
            TargetMachineSpec(python_version="3.10.9", execution_mode="uv_venv"),
            plugin_id="yolo",
        )
        == picked
    )
    with pytest.raises(UnsupportedTargetError) as py_exc:
        select_target_artifact(
            matrix,
            TargetMachineSpec(
                os="linux",
                arch="amd64",
                device="cuda",
                python_version="3.10.9",
                execution_mode="container",
            ),
            plugin_id="yolo",
        )
    assert py_exc.value.reason == "unsupported_python_version"

    with pytest.raises(UnsupportedTargetError) as os_exc:
        select_target_artifact(
            matrix,
            TargetMachineSpec(
                os="darwin", arch="arm64", device="cpu", execution_mode="container"
            ),
            plugin_id="yolo",
        )
    assert os_exc.value.reason == "unsupported_os"


def test_disk_space_precheck_blocks_download_before_network(tmp_path: Path):
    payload = b"x" * (128 * 1024)
    digest = hashlib.sha256(payload).hexdigest()
    called = {"count": 0}

    def fake_opener(url: str, offset: int) -> DownloadStreamResponse:
        called["count"] += 1
        return DownloadStreamResponse(status_code=200, chunks=iter([payload]))

    cache = PluginArtifactCache(
        tmp_path / "cache",
        statvfs_fn=lambda _p: SimpleNamespace(f_bavail=10, f_frsize=4096),
        disk_safety_margin_bytes=64 * 1024,
    )
    spec = WeightArtifactSpec(
        id="det.onnx",
        path="models/det.onnx",
        sha256=digest,
        size_bytes=len(payload),
        source_url="https://weights.example/det.onnx",
    )
    with pytest.raises(InsufficientDiskSpaceError):
        cache.ensure_weight(
            spec,
            owner_ref="inst-1",
            plugin_id="rapidocr",
            plugin_version="1.0.0",
            downloader=fake_opener,
        )
    assert called["count"] == 0
    assert not cache.blob_path(digest).exists()


def test_cancel_and_resume_chunked_download_and_reject_corruption(tmp_path: Path):
    payload = b"YOAO-WEIGHT-BLOCK-" * 4096
    digest = hashlib.sha256(payload).hexdigest()
    corrupt_payload = b"CORRUPTED" + payload[9:]

    with _RangeFileServer(
        {"/det.onnx": payload, "/corrupt.onnx": corrupt_payload}
    ) as srv:
        cache = PluginArtifactCache(
            tmp_path / "cache",
            disk_safety_margin_bytes=1024,
            chunk_size=16 * 1024,
        )

        corrupt_spec = WeightArtifactSpec(
            id="det.onnx",
            path="models/det.onnx",
            sha256=digest,
            size_bytes=len(payload),
            source_url=f"{srv.base_url}/corrupt.onnx",
        )
        with pytest.raises(ArtifactIntegrityError):
            cache.ensure_weight(
                corrupt_spec,
                owner_ref="inst-bad",
                plugin_id="rapidocr",
                plugin_version="1.0.0",
            )
        assert not cache.blob_path(digest).exists()
        assert not cache.part_path(digest).exists()

        good_spec = WeightArtifactSpec(
            id="det.onnx",
            path="models/det.onnx",
            sha256=digest,
            size_bytes=len(payload),
            source_url=f"{srv.base_url}/det.onnx",
        )
        checks = {"n": 0}

        def cancel_after_first_chunk() -> bool:
            checks["n"] += 1
            return checks["n"] >= 3

        with pytest.raises(ArtifactDownloadCancelledError):
            cache.ensure_weight(
                good_spec,
                owner_ref="inst-1",
                plugin_id="rapidocr",
                plugin_version="1.0.0",
                cancel_check=cancel_after_first_chunk,
            )
        assert not cache.blob_path(digest).exists()
        partial_bytes = cache.part_path(digest).stat().st_size
        assert 0 < partial_bytes < len(payload)

        resumed = cache.ensure_weight(
            good_spec,
            owner_ref="inst-1",
            plugin_id="rapidocr",
            plugin_version="1.0.0",
        )
        assert resumed.downloaded is True
        assert resumed.cache_hit is False
        assert resumed.resumed_from_bytes == partial_bytes
        assert resumed.blob_path.read_bytes() == payload
        assert not cache.part_path(digest).exists()
        assert any(
            path == "/det.onnx" and rng == f"bytes={partial_bytes}-"
            for path, rng in srv.requests
        )


def test_concurrent_download_dedup_cross_version_reuse_and_ref_counted_cleanup(
    tmp_path: Path,
):
    shared_body = b"SHARED-WEIGHT-V1-V2-" * 2048
    shared_sha = hashlib.sha256(shared_body).hexdigest()
    exclusive_body = b"EXCLUSIVE-V1-ONLY-" * 1024
    exclusive_sha = hashlib.sha256(exclusive_body).hexdigest()

    with _RangeFileServer(
        {"/shared.onnx": shared_body, "/exclusive.onnx": exclusive_body},
        chunk_delay=0.02,
    ) as srv:
        cache = PluginArtifactCache(
            tmp_path / "cache",
            disk_safety_margin_bytes=1024,
        )
        shared_spec = WeightArtifactSpec(
            id="shared.onnx",
            path="models/shared.onnx",
            sha256=shared_sha,
            size_bytes=len(shared_body),
            source_url=f"{srv.base_url}/shared.onnx",
            license="Apache-2.0",
            redistributable=True,
            auth_scope="public",
        )
        exclusive_spec = WeightArtifactSpec(
            id="exclusive.onnx",
            path="models/exclusive.onnx",
            sha256=exclusive_sha,
            size_bytes=len(exclusive_body),
            source_url=f"{srv.base_url}/exclusive.onnx",
            license="Apache-2.0",
            redistributable=True,
            auth_scope="public",
        )

        def _install(owner: str, version: str):
            return cache.ensure_weight(
                shared_spec,
                owner_ref=owner,
                plugin_id="rapidocr",
                plugin_version=version,
            )

        with ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(_install, "rapidocr@1.0.0:inst-a", "1.0.0")
            f2 = pool.submit(_install, "rapidocr@1.1.0:inst-b", "1.1.0")
            r1, r2 = f1.result(), f2.result()

        shared_http_calls = [r for r in srv.requests if r[0] == "/shared.onnx"]
        assert len(shared_http_calls) == 1
        assert {r1.downloaded, r2.downloaded} == {True, False}
        assert {r1.cache_hit, r2.cache_hit} == {True, False}
        assert cache.ref_count(shared_sha) == 2

        cache.ensure_weight(
            exclusive_spec,
            owner_ref="rapidocr@1.0.0:inst-a",
            plugin_id="rapidocr",
            plugin_version="1.0.0",
        )
        assert cache.ref_count(exclusive_sha) == 1

        report_v1 = cache.release_owner_refs("rapidocr@1.0.0:inst-a")
        assert exclusive_sha in report_v1.deleted_digests
        assert shared_sha in report_v1.retained_digests
        assert not cache.blob_path(exclusive_sha).exists()
        assert cache.blob_path(shared_sha).is_file()
        assert cache.ref_count(shared_sha) == 1

        report_v2 = cache.release_owner_refs("rapidocr@1.1.0:inst-b")
        assert shared_sha in report_v2.deleted_digests
        assert not cache.blob_path(shared_sha).exists()
        assert cache.ref_count(shared_sha) == 0


def test_gated_node_weights_never_download_and_require_verified_local_bytes(tmp_path):
    cache = PluginArtifactCache(tmp_path / "cache")
    spec = WeightArtifactSpec(
        id="sam3.pt",
        path="models/sam3.pt",
        sha256=hashlib.sha256(b"valid").hexdigest(),
        size_bytes=5,
        auth_scope="gated:huggingface",
        license="SAM License",
        redistributable=False,
        source_url="https://huggingface.co/facebook/sam3/blob/main/sam3.pt",
    )

    def materialize(owner, licenses):
        return cache.materialize_weights_for_owner(
            [spec],
            target_data_dir=tmp_path / owner,
            owner_ref=f"installation:{owner}",
            plugin_id="sam3",
            plugin_version="1",
            caller_auth_scopes=[spec.auth_scope],
            accepted_licenses=licenses,
            enforce_license_acceptance=True,
            downloader=lambda *a, **kw: pytest.fail(
                "gated file must never be downloaded"
            ),
        )

    with pytest.raises(ArtifactOfflineMissError):
        materialize("one", [spec.license])
    dest = tmp_path / "one" / spec.path
    dest.parent.mkdir()
    dest.write_bytes(b"wrong")
    with pytest.raises(ArtifactIntegrityError):
        materialize("one", [spec.license])
    dest.write_bytes(b"valid")
    assert not materialize("one", [spec.license])[0].downloaded
    with pytest.raises(ArtifactAuthorizationError):
        materialize("two", [])
    assert materialize("two", [spec.license])[0].cache_hit
    assert (tmp_path / "two" / spec.path).read_bytes() == b"valid"


def test_cold_bundle_weights_require_consent_and_verified_content(tmp_path: Path):
    cache = PluginArtifactCache(tmp_path / "cache")
    bundled = tmp_path / "bundle" / "models" / "model.pt"
    bundled.parent.mkdir(parents=True)
    data = tmp_path / "instance" / "data"
    digest = hashlib.sha256(b"valid").hexdigest()
    spec = WeightArtifactSpec(
        id="detection", path="models/model.pt", sha256=digest, auth_scope="licensed"
    )

    def materialize(*scopes):
        return cache.materialize_weights_for_owner(
            [spec],
            target_data_dir=data,
            bundle_data_dir=tmp_path / "bundle",
            owner_ref="installation:one",
            plugin_id="detection",
            plugin_version="1",
            caller_auth_scopes=scopes,
            offline=True,
        )

    bundled.write_bytes(b"corrupt")
    with pytest.raises(ArtifactAuthorizationError):
        materialize()
    with pytest.raises(ArtifactIntegrityError):
        materialize("licensed")
    assert not (data / spec.path).exists()
    bundled.write_bytes(b"valid")
    [weight] = materialize("licensed")
    assert not weight.downloaded and not weight.cache_hit
    assert (data / spec.path).read_bytes() == b"valid"
    bundled.unlink()
    assert materialize("licensed")[0].cache_hit
    with pytest.raises(ArtifactAuthorizationError):
        materialize()


def test_weight_materialization_rejects_symlink_to_another_installed_file(
    tmp_path: Path,
):
    cache = PluginArtifactCache(tmp_path / "cache")
    data = tmp_path / "data"
    (data / "models").mkdir(parents=True)
    token = data / "token"
    token.write_bytes(b"private")
    (data / "models" / "model.pt").symlink_to(token)
    spec = WeightArtifactSpec(id="detection", path="models/model.pt", sha256="a" * 64)
    with pytest.raises(ArtifactCacheError, match="符号链接"):
        cache.materialize_weights_for_owner(
            [spec],
            target_data_dir=data,
            owner_ref="installation:one",
            plugin_id="detection",
            plugin_version="1",
            offline=True,
        )
    assert token.read_bytes() == b"private"


def test_authorization_and_license_change_isolation_on_cache_hit(tmp_path: Path):
    body = b"RESTRICTED-MODEL-WEIGHT-PAYLOAD" * 512
    digest = hashlib.sha256(body).hexdigest()

    cache = PluginArtifactCache(tmp_path / "cache", disk_safety_margin_bytes=1024)
    authorized_spec = WeightArtifactSpec(
        id="sam3-hq.pt",
        path="models/sam3-hq.pt",
        sha256=digest,
        size_bytes=len(body),
        license="Apache-2.0",
        redistributable=True,
        auth_scope="entitlement:sam3-pro",
        source_url="https://weights.example/sam3-hq.pt",
    )

    res = cache.ensure_weight(
        authorized_spec,
        owner_ref="inst-authorized",
        plugin_id="sam3",
        plugin_version="1.0.0",
        caller_auth_scopes=("entitlement:sam3-pro",),
        downloader=lambda _u, _o: DownloadStreamResponse(
            status_code=200, chunks=iter([body])
        ),
    )
    assert res.downloaded is True
    assert cache.blob_path(digest).is_file()

    with pytest.raises(ArtifactAuthorizationError) as auth_err:
        cache.ensure_weight(
            authorized_spec,
            owner_ref="inst-unauthorized",
            plugin_id="other-plugin",
            plugin_version="1.0.0",
            caller_auth_scopes=("public",),
            offline=True,
        )
    assert auth_err.value.error_code == "artifact_authorization_denied"
    assert cache.ref_count(digest) == 1

    bundle_blob = cache.resolve_cached_weight_for_bundle(
        authorized_spec,
        caller_auth_scopes=("entitlement:sam3-pro",),
    )
    assert bundle_blob == cache.blob_path(digest)

    restricted_after_change = WeightArtifactSpec(
        id="sam3-hq.pt",
        path="models/sam3-hq.pt",
        sha256=digest,
        size_bytes=len(body),
        license="NonCommercial-1.0",
        redistributable=False,
        auth_scope="entitlement:sam3-pro",
        source_url="https://weights.example/sam3-hq.pt",
    )
    with pytest.raises(ArtifactRedistributionDeniedError):
        cache.resolve_cached_weight_for_bundle(
            restricted_after_change,
            caller_auth_scopes=("entitlement:sam3-pro",),
        )

    missing_spec = WeightArtifactSpec(
        id="missing.onnx",
        path="models/missing.onnx",
        sha256="a" * 64,
        size_bytes=128,
        license="Apache-2.0",
        redistributable=True,
        auth_scope="public",
    )
    with pytest.raises(ArtifactOfflineMissError):
        cache.ensure_weight(
            missing_spec,
            owner_ref="inst-offline",
            plugin_id="rapidocr",
            plugin_version="1.0.0",
            offline=True,
        )


def test_loopback_download_bypasses_ambient_http_proxy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    body = b"LOOPBACK-PROXY-BYPASS-PAYLOAD" * 256
    digest = hashlib.sha256(body).hexdigest()
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("http_proxy", "http://127.0.0.1:9")
    monkeypatch.setenv("https_proxy", "http://127.0.0.1:9")

    with _RangeFileServer({"/weights/proxy.onnx": body}) as srv:
        cache = PluginArtifactCache(tmp_path / "cache", disk_safety_margin_bytes=1024)
        spec = WeightArtifactSpec(
            id="proxy.onnx",
            path="models/proxy.onnx",
            sha256=digest,
            size_bytes=len(body),
            license="Apache-2.0",
            redistributable=True,
            source_url=f"{srv.base_url}/weights/proxy.onnx",
        )
        res = cache.ensure_weight(
            spec,
            owner_ref="inst-proxy",
            plugin_id="rapidocr",
            plugin_version="1.0.0",
        )
        assert res.downloaded is True
        assert res.blob_path.read_bytes() == body


def test_416_retry_and_disk_precheck_close_streams_and_reject_double_416(
    tmp_path: Path,
):
    body = b"DOUBLE-416-PAYLOAD" * 128
    digest = hashlib.sha256(body).hexdigest()
    cache = PluginArtifactCache(tmp_path / "cache", disk_safety_margin_bytes=1024)
    part_path = cache.part_path(digest)
    part_path.parent.mkdir(parents=True, exist_ok=True)
    part_path.write_bytes(b"stale-oversized-part" * 50)

    closed_count = 0

    def _always_416(_url: str, _offset: int) -> DownloadStreamResponse:
        def _close() -> None:
            nonlocal closed_count
            closed_count += 1

        return DownloadStreamResponse(
            status_code=416,
            chunks=iter(()),
            close=_close,
        )

    spec = WeightArtifactSpec(
        id="double416.onnx",
        path="models/double416.onnx",
        sha256=digest,
        size_bytes=len(body),
        license="Apache-2.0",
        redistributable=True,
        source_url="https://weights.example/double416.onnx",
    )
    with pytest.raises(ArtifactCacheError) as err:
        cache.ensure_weight(
            spec,
            owner_ref="inst-416",
            plugin_id="rapidocr",
            plugin_version="1.0.0",
            downloader=_always_416,
        )
    assert err.value.error_code == "plugin_artifact_cache_error"
    assert "416" in str(err.value)
    assert closed_count == 2

    disk_closed = 0

    def _low_disk_opener(_url: str, _offset: int) -> DownloadStreamResponse:
        def _close() -> None:
            nonlocal disk_closed
            disk_closed += 1

        return DownloadStreamResponse(
            status_code=200,
            content_length=10_000_000,
            chunks=iter([body]),
            close=_close,
        )

    tight_cache = PluginArtifactCache(
        tmp_path / "tight-cache",
        disk_safety_margin_bytes=1024,
        statvfs_fn=lambda _p: SimpleNamespace(f_bavail=2, f_frsize=4096),
    )
    unsized_spec = WeightArtifactSpec(
        id="unsized.onnx",
        path="models/unsized.onnx",
        sha256=digest,
        size_bytes=None,
        license="Apache-2.0",
        redistributable=True,
        source_url="https://weights.example/unsized.onnx",
    )
    with pytest.raises(InsufficientDiskSpaceError):
        tight_cache.ensure_weight(
            unsized_spec,
            owner_ref="inst-tight",
            plugin_id="rapidocr",
            plugin_version="1.0.0",
            downloader=_low_disk_opener,
        )
    assert disk_closed == 1


def test_bundle_weight_resolution_enforces_accepted_licenses(tmp_path: Path):
    body = b"LICENSE-CHECK-WEIGHT" * 128
    digest = hashlib.sha256(body).hexdigest()
    cache = PluginArtifactCache(tmp_path / "cache", disk_safety_margin_bytes=1024)
    spec = WeightArtifactSpec(
        id="licensed.onnx",
        path="models/licensed.onnx",
        sha256=digest,
        size_bytes=len(body),
        license="Apache-2.0",
        redistributable=True,
        auth_scope="public",
        source_url="https://weights.example/licensed.onnx",
    )
    cache.ensure_weight(
        spec,
        owner_ref="inst-lic",
        plugin_id="rapidocr",
        plugin_version="1.0.0",
        downloader=lambda _u, _o: DownloadStreamResponse(
            status_code=200, chunks=iter([body])
        ),
    )
    with pytest.raises(ArtifactAuthorizationError) as lic_err:
        cache.resolve_cached_weight_for_bundle(
            spec,
            caller_auth_scopes=("public",),
            accepted_licenses=("MIT",),
        )
    assert lic_err.value.error_code == "artifact_authorization_denied"
    assert "许可协议" in str(lic_err.value)
    assert cache.resolve_cached_weight_for_bundle(
        spec,
        caller_auth_scopes=("public",),
        accepted_licenses=("Apache-2.0",),
    ) == cache.blob_path(digest)


def test_plugin_artifact_cache_runs_standalone_without_contract_package(
    tmp_path: Path,
) -> None:
    import os

    if os.name != "posix":
        pytest.skip("Standalone SSH cache execution targets POSIX remote hosts")

    import subprocess
    import venv

    import httpx
    from yoao import plugin_artifact_cache

    env = tmp_path / "remote-venv"
    venv.EnvBuilder(symlinks=True).create(env)
    site = next(env.glob("lib/python*/site-packages"))
    (site / "httpx.pth").write_text(f"{Path(httpx.__file__).parents[1]}\n")

    source = Path(plugin_artifact_cache.__file__).read_bytes()
    probe = (
        b"\n"
        b"cache = PluginArtifactCache(Path(sys.argv[1]))\n"
        b"with cache._lock_index():\n"
        b"    cache.release_owner_refs('installation:standalone-test')\n"
        b"print('STANDALONE_OK')\n"
    )
    res = subprocess.run(
        [
            str(env / "bin/python"),
            "-I",
            "-B",
            "-c",
            source + probe,
            str(tmp_path / "weights"),
        ],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert res.returncode == 0, res.stderr
    assert "STANDALONE_OK" in res.stdout
