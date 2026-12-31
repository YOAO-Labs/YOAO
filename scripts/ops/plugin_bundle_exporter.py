#!/usr/bin/env python3
"""Authorized Runner-side offline plugin bundle builder and chunked disk uploader."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
import email.parser
import hashlib
import ipaddress
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import tomllib
from typing import Any, Protocol
from urllib.parse import unquote, urlsplit
import zipfile

import httpx
from packaging.markers import Marker
from packaging.requirements import Requirement
from packaging.tags import Tag, compatible_tags, cpython_tags
from packaging.utils import canonicalize_name, parse_wheel_filename

REPO_ROOT = Path(__file__).resolve().parents[2]
for _extra_path in (
    REPO_ROOT / "apps/api",
    REPO_ROOT / "packages/python-sdk/src",
    REPO_ROOT / "scripts/ops",
):
    if _extra_path.is_dir():
        _text = str(_extra_path)
        if _text not in sys.path:
            sys.path.insert(0, _text)

from app.services.plugin_deploy_operations import validate_digest_pinned_image  # noqa: E402
from app.services.plugin_offline_bundle import (  # noqa: E402
    BundleDiskFileSpec,
    BundleExportCancelledError,
    BundleWeightSpec,
    ExportJobPhase,
    OfflineBundleError,
    OfflineBundleExportStore,
    STREAM_CHUNK_BYTES,
    TargetArch,
    bundle_file_opener,
    candidate_uv_source_relpaths,
    iter_disk_file_chunks,
    normalize_oci_architecture,
    resolve_uv_source_metadata,
    stream_hash_and_scan_file,
    validate_bundle_relpath,
    write_offline_bundle_tar_gz_to_path,
)
from yoao._plugin_offline import verify_uv_weight_policy  # noqa: E402
from yoao._plugin_uv import (  # noqa: E402
    UvPluginError,
    GitPluginSource,
    materialize_git_source_snapshot,
    materialize_local_source_snapshot,
)
from yoao._plugin_uv_source import (  # noqa: E402
    PYPI_MIRROR_INDEX,
    configured_pip_index,
    wheel_download_urls,
)
from yoao.plugin_artifact_cache import (  # noqa: E402
    ArtifactAuthorizationError,
    ArtifactOfflineMissError,
    PluginArtifactCache,
    TargetMachineSpec,
    WeightArtifactSpec,
    python_version_satisfies,
)


class BundleExportTransport(Protocol):
    def claim_next(
        self, *, deployment: str, runner_id: str
    ) -> dict[str, Any] | None: ...

    def report_progress(
        self,
        export_id: str,
        *,
        deployment: str,
        runner_id: str,
        phase: ExportJobPhase,
        progress_percent: int,
        message: str | None = None,
    ) -> bool: ...

    def is_cancelled(self, export_id: str) -> bool: ...

    def upload_bundle(
        self,
        export_id: str,
        *,
        deployment: str,
        runner_id: str,
        archive_path: Path,
        sha256: str,
    ) -> dict[str, Any]: ...

    def report_failure(
        self,
        export_id: str,
        *,
        deployment: str,
        runner_id: str,
        error: str,
    ) -> None: ...


class LocalBundleExportTransport:
    """Disk-to-disk streaming transport when Runner shares the host operations directory."""

    def __init__(self, store: OfflineBundleExportStore) -> None:
        self.store = store

    def claim_next(self, *, deployment: str, runner_id: str) -> dict[str, Any] | None:
        return self.store.claim_next_job(deployment=deployment, runner_id=runner_id)

    def report_progress(
        self,
        export_id: str,
        *,
        deployment: str,
        runner_id: str,
        phase: ExportJobPhase,
        progress_percent: int,
        message: str | None = None,
    ) -> bool:
        job = self.store.record_progress(
            export_id,
            deployment=deployment,
            runner_id=runner_id,
            phase=phase,
            progress_percent=progress_percent,
            message=message,
        )
        return bool(job.get("cancel_requested") or job.get("status") == "cancelled")

    def is_cancelled(self, export_id: str) -> bool:
        return self.store.is_cancel_requested(export_id)

    def upload_bundle(
        self,
        export_id: str,
        *,
        deployment: str,
        runner_id: str,
        archive_path: Path,
        sha256: str,
    ) -> dict[str, Any]:
        staged = self.store.staging_path(export_id)
        try:
            with (
                open(archive_path, "rb", opener=bundle_file_opener) as src,
                open(staged, "wb", opener=bundle_file_opener) as dst,
            ):
                while True:
                    if self.store.is_cancel_requested(export_id):
                        raise BundleExportCancelledError("离线包导出已取消")
                    chunk = src.read(STREAM_CHUNK_BYTES)
                    if not chunk:
                        break
                    dst.write(chunk)
                dst.flush()
                os.fsync(dst.fileno())
        except Exception:
            staged.unlink(missing_ok=True)
            raise
        return self.store.complete_job_from_staged_file(
            export_id,
            deployment=deployment,
            runner_id=runner_id,
            staged_path=staged,
            expected_sha256=sha256,
        )

    def report_failure(
        self,
        export_id: str,
        *,
        deployment: str,
        runner_id: str,
        error: str,
    ) -> None:
        self.store.fail_job(
            export_id,
            deployment=deployment,
            runner_id=runner_id,
            error=error,
        )


class HttpBundleExportTransport:
    """Chunked HTTP streaming transport for host/remote Runners without shared filesystem."""

    def __init__(
        self,
        api_url: str,
        api_token: str,
        *,
        timeout: float = 120.0,
        http_client: Any = None,
    ) -> None:
        self.api_url = api_url.rstrip("/")
        self.api_token = api_token
        self.timeout = timeout
        self._external_client = http_client

    def _client(self) -> Any:
        if self._external_client is not None:
            return self._external_client
        from urllib.parse import urlparse

        host = (urlparse(self.api_url).hostname or "").strip().lower()
        use_env_proxy = host not in {"127.0.0.1", "localhost", "::1"}
        return httpx.Client(
            base_url=self.api_url,
            headers={"Authorization": f"Bearer {self.api_token}"},
            timeout=self.timeout,
            trust_env=use_env_proxy,
        )

    def _auth_headers(self, extra: Mapping[str, str] | None = None) -> dict[str, str]:
        headers = {"Authorization": f"Bearer {self.api_token}"}
        if extra:
            headers.update(extra)
        return headers

    def _post(self, path: str, body: Mapping[str, Any]) -> tuple[int, dict[str, Any]]:
        if self._external_client is not None:
            resp = self._external_client.post(
                path,
                json=dict(body),
                headers=self._auth_headers(),
            )
        else:
            with self._client() as client:
                resp = client.post(path, json=dict(body))
        data = resp.json() if resp.content else {}
        return resp.status_code, (dict(data) if isinstance(data, Mapping) else {})

    def claim_next(self, *, deployment: str, runner_id: str) -> dict[str, Any] | None:
        status_code, body = self._post(
            "/api/v1/admin/plugin-bundles/runners/claim",
            {"deployment": deployment, "runner_id": runner_id},
        )
        if status_code >= 400:
            raise OfflineBundleError(f"领取离线包导出任务失败（HTTP {status_code}）")
        job = body.get("job")
        return dict(job) if isinstance(job, Mapping) else None

    def report_progress(
        self,
        export_id: str,
        *,
        deployment: str,
        runner_id: str,
        phase: ExportJobPhase,
        progress_percent: int,
        message: str | None = None,
    ) -> bool:
        status_code, body = self._post(
            f"/api/v1/admin/plugin-bundles/runners/exports/{export_id}/progress",
            {
                "deployment": deployment,
                "runner_id": runner_id,
                "phase": phase,
                "progress_percent": progress_percent,
                "message": message,
            },
        )
        if status_code == 409:
            return True
        if status_code >= 400:
            raise OfflineBundleError(f"上报离线包导出进度失败（HTTP {status_code}）")
        return bool(body.get("cancel_requested") or body.get("status") == "cancelled")

    def is_cancelled(self, export_id: str) -> bool:
        if self._external_client is not None:
            resp = self._external_client.get(
                f"/api/v1/admin/plugin-bundles/runners/exports/{export_id}/cancel-state",
                headers=self._auth_headers(),
            )
        else:
            with self._client() as client:
                resp = client.get(
                    f"/api/v1/admin/plugin-bundles/runners/exports/{export_id}/cancel-state"
                )
        if resp.status_code == 409 or resp.status_code == 404:
            return True
        if resp.status_code >= 400:
            return False
        data = resp.json() if resp.content else {}
        return bool(isinstance(data, Mapping) and data.get("cancel_requested"))

    def upload_bundle(
        self,
        export_id: str,
        *,
        deployment: str,
        runner_id: str,
        archive_path: Path,
        sha256: str,
    ) -> dict[str, Any]:
        headers = self._auth_headers(
            {
                "Content-Type": "application/gzip",
                "X-Bundle-Deployment": deployment,
                "X-Bundle-Runner-Id": runner_id,
                "X-Bundle-SHA256": sha256,
            }
        )
        url = f"/api/v1/admin/plugin-bundles/runners/exports/{export_id}/upload"
        if self._external_client is not None:
            resp = self._external_client.put(
                url, content=iter_disk_file_chunks(archive_path), headers=headers
            )
        else:
            with self._client() as client:
                resp = client.put(
                    url, content=iter_disk_file_chunks(archive_path), headers=headers
                )
        if resp.status_code == 409:
            raise BundleExportCancelledError("离线包导出在上传期间已取消")
        if resp.status_code >= 400:
            raise OfflineBundleError(
                f"流式上传离线交付包失败（HTTP {resp.status_code}）: {resp.text[:300]}"
            )
        data = resp.json()
        return dict(data) if isinstance(data, Mapping) else {}

    def report_failure(
        self,
        export_id: str,
        *,
        deployment: str,
        runner_id: str,
        error: str,
    ) -> None:
        try:
            self._post(
                f"/api/v1/admin/plugin-bundles/runners/exports/{export_id}/fail",
                {
                    "deployment": deployment,
                    "runner_id": runner_id,
                    "error": error[:500],
                },
            )
        except Exception:
            pass


def _terminate_process_group(proc: subprocess.Popen[str]) -> None:
    try:
        pgid = os.getpgid(proc.pid)
    except OSError:
        pgid = None
    if pgid is not None and pgid > 1:
        try:
            os.killpg(pgid, signal.SIGTERM)
        except OSError:
            pass
    else:
        try:
            proc.terminate()
        except OSError:
            pass
    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            return
        time.sleep(0.05)
    if pgid is not None and pgid > 1:
        try:
            os.killpg(pgid, signal.SIGKILL)
        except OSError:
            pass
    try:
        proc.kill()
        proc.wait(timeout=1.0)
    except Exception:
        pass


class _CommandFailure(OfflineBundleError):
    def __init__(self, label: str, code: int, output: str) -> None:
        super().__init__(f"{label} 失败（exit={code}）：{output.strip()[-400:]}")
        self.code = code
        self.output = output


def _run_cancellable_command(
    argv: Sequence[str],
    *,
    cancel_check: Callable[[], bool],
    cwd: Path | None = None,
    env: Mapping[str, str] | None = None,
    timeout_seconds: float = 600.0,
    failure_label: str,
) -> str:
    if cancel_check():
        raise BundleExportCancelledError("离线包导出已取消")
    log_fd, log_tmp_raw = tempfile.mkstemp(prefix=".cmd-out-")
    log_tmp = Path(log_tmp_raw)
    try:
        with os.fdopen(log_fd, "w+", encoding="utf-8", errors="replace") as out_handle:
            proc = subprocess.Popen(
                list(argv),
                cwd=str(cwd) if cwd is not None else None,
                env=dict(env) if env is not None else None,
                stdin=subprocess.DEVNULL,
                stdout=out_handle,
                stderr=subprocess.STDOUT,
                text=True,
                start_new_session=True,
            )
            deadline = time.monotonic() + timeout_seconds
            while True:
                rc = proc.poll()
                if rc is not None:
                    break
                if cancel_check():
                    _terminate_process_group(proc)
                    raise BundleExportCancelledError("离线包导出已取消")
                if time.monotonic() >= deadline:
                    _terminate_process_group(proc)
                    raise OfflineBundleError(
                        f"{failure_label} 超时（>{timeout_seconds:.0f}s）"
                    )
                time.sleep(0.05)

            out_handle.seek(0)
            output = out_handle.read()
        if rc != 0:
            raise _CommandFailure(failure_label, rc, output)
        return output
    finally:
        log_tmp.unlink(missing_ok=True)


def _extract_wheel_license(wheel_path: Path, *, fallback: str) -> str:
    try:
        with zipfile.ZipFile(wheel_path, "r") as zf:
            for name in zf.namelist():
                if name.endswith(".dist-info/METADATA") and name.count("/") == 1:
                    raw = zf.read(name).decode("utf-8", errors="replace")
                    msg = email.parser.HeaderParser().parsestr(raw)
                    lic = (
                        msg.get("License-Expression") or msg.get("License") or ""
                    ).strip()
                    if lic and lic.upper() != "UNKNOWN" and "\n" not in lic:
                        return lic[:128]
                    for classifier in msg.get_all("Classifier") or []:
                        if classifier.startswith("License ::"):
                            seg = classifier.rsplit("::", 1)[-1].strip()
                            if seg:
                                return seg[:128]
    except (OSError, zipfile.BadZipFile):
        pass
    return fallback


def _export_container_image_archive(
    *,
    resolved_image: str,
    target_arch: TargetArch,
    allowed_image_hosts: Sequence[str],
    output_image_tar: Path,
    cancel_check: Callable[[], bool],
) -> None:
    pinned = validate_digest_pinned_image(resolved_image, allowed_image_hosts)
    if not shutil.which("docker"):
        raise OfflineBundleError(
            "当前部署节点未安装 docker 客户端，无法导出容器离线镜像归档"
        )

    need_pull = True
    try:
        inspected = _run_cancellable_command(
            [
                "docker",
                "--context",
                "default",
                "image",
                "inspect",
                "--format",
                "{{.Architecture}}",
                pinned,
            ],
            cancel_check=cancel_check,
            timeout_seconds=20.0,
            failure_label="检查本地缓存镜像架构",
        ).strip()
        if normalize_oci_architecture(inspected) == target_arch:
            need_pull = False
    except BundleExportCancelledError:
        raise
    except OfflineBundleError:
        need_pull = True

    if need_pull:
        _run_cancellable_command(
            [
                "docker",
                "--context",
                "default",
                "pull",
                "--platform",
                f"linux/{target_arch}",
                pinned,
            ],
            cancel_check=cancel_check,
            timeout_seconds=600.0,
            failure_label=f"拉取目标架构 linux/{target_arch} 容器镜像",
        )

    actual_raw_arch = _run_cancellable_command(
        [
            "docker",
            "--context",
            "default",
            "image",
            "inspect",
            "--format",
            "{{.Architecture}}",
            pinned,
        ],
        cancel_check=cancel_check,
        timeout_seconds=20.0,
        failure_label="核验导出镜像架构",
    ).strip()
    normalized_arch = normalize_oci_architecture(actual_raw_arch)
    if normalized_arch != target_arch:
        raise OfflineBundleError(
            f"容器镜像实际架构为 {actual_raw_arch!r}，与请求的目标架构 {target_arch!r} 不一致"
        )

    _run_cancellable_command(
        [
            "docker",
            "--context",
            "default",
            "save",
            "-o",
            str(output_image_tar),
            pinned,
        ],
        cancel_check=cancel_check,
        timeout_seconds=600.0,
        failure_label="流式导出容器镜像归档 image.tar",
    )
    if (
        not output_image_tar.is_file()
        or output_image_tar.is_symlink()
        or output_image_tar.stat().st_size <= 0
    ):
        raise OfflineBundleError("导出的 image.tar 为空或不是有效普通文件")


def _target_python(
    *,
    plan: Mapping[str, Any],
    env: Mapping[str, str],
    cancel_check: Callable[[], bool],
) -> tuple[str, str]:
    requested = plan.get("target_python_version")
    requirement = str(plan["python_requirement"])
    spec = requirement
    if requested:
        spec += f",=={requested}" + (".*" if requested.count(".") == 1 else "")
    interpreter = (
        _run_cancellable_command(
            [
                "uv",
                "python",
                "find",
                "--no-project",
                "--offline",
                "--no-python-downloads",
                spec,
            ],
            env=env,
            cancel_check=cancel_check,
            failure_label=f"查找满足 {spec} 的 Python 解释器",
        )
        .strip()
        .splitlines()[-1]
    )
    version = _run_cancellable_command(
        [
            interpreter,
            "-I",
            "-S",
            "-c",
            "import platform; print(platform.python_version())",
        ],
        env=env,
        cancel_check=cancel_check,
        failure_label="读取目标 Python 版本",
    ).strip()
    if not python_version_satisfies(version, spec):
        raise OfflineBundleError(f"Python {version} 不满足项目要求 {spec}")
    return interpreter, version


def _wheel_tags(machine: str, version: str) -> dict[Tag, int]:
    py = (3, int(version.split(".")[1]))
    platforms = [f"linux_{machine}"]
    tags = [
        *cpython_tags(py, abis=[f"cp3{py[1]}"], platforms=platforms),
        *compatible_tags(py, interpreter=f"cp3{py[1]}", platforms=platforms),
    ]
    return {tag: i for i, tag in enumerate(tags)}


def _is_private_url(raw_url: str) -> bool:
    host = (urlsplit(raw_url).hostname or "").strip().lower()
    if (
        not host
        or host in {"localhost", "127.0.0.1", "::1"}
        or host.endswith((".local", ".internal"))
    ):
        return True
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return False
    return addr.is_private or addr.is_loopback


class _WheelDownloadError(OfflineBundleError):
    """A transfer or digest failure, not a local write error or cancellation."""


class _MissingWheelError(OfflineBundleError):
    """No compatible, hash-pinned wheel was offered by the index."""


def _stream_fetch_wheel_to_disk(
    source_url_or_path: str,
    dest_file: Path,
    *,
    base_dir: Path,
    expected_sha256: str | None,
    cancel_check: Callable[[], bool],
    timeout: float = 120.0,
) -> str:
    parsed = urlsplit(source_url_or_path)
    hasher = hashlib.sha256()

    try:
        if parsed.scheme == "https":
            if not expected_sha256 or parsed.username or parsed.password:
                raise OfflineBundleError(
                    "离线 wheel 下载地址不得包含凭据且必须提供 SHA-256"
                )
            with httpx.Client(
                follow_redirects=True,
                timeout=timeout,
                trust_env=not _is_private_url(source_url_or_path),
            ) as client:
                with client.stream("GET", source_url_or_path) as resp:
                    if resp.status_code != 200:
                        raise _WheelDownloadError(
                            f"下载离线 wheel 失败（HTTP {resp.status_code}）：{source_url_or_path}"
                        )
                    with open(dest_file, "wb", opener=bundle_file_opener) as dst:
                        for chunk in resp.iter_bytes(chunk_size=STREAM_CHUNK_BYTES):
                            if cancel_check():
                                raise BundleExportCancelledError("离线包导出已取消")
                            if not chunk:
                                continue
                            hasher.update(chunk)
                            dst.write(chunk)
                        dst.flush()
                        os.fsync(dst.fileno())
        else:
            if parsed.scheme:
                raise OfflineBundleError(
                    "离线 wheel 只能从锁定的网络地址或受控目录读取"
                )
            local_src = (base_dir / source_url_or_path).resolve()
            if not local_src.is_relative_to(base_dir.resolve()):
                raise OfflineBundleError("离线 wheel 路径越出受控目录")
            lst = local_src.lstat()
            if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode):
                raise OfflineBundleError(
                    f"本地 wheel 必须为非符号链接普通文件：{local_src}"
                )
            with (
                open(local_src, "rb", opener=bundle_file_opener) as src,
                open(dest_file, "wb", opener=bundle_file_opener) as dst,
            ):
                while True:
                    if cancel_check():
                        raise BundleExportCancelledError("离线包导出已取消")
                    chunk = src.read(STREAM_CHUNK_BYTES)
                    if not chunk:
                        break
                    hasher.update(chunk)
                    dst.write(chunk)
                dst.flush()
                os.fsync(dst.fileno())

        actual_sha = hasher.hexdigest()
        if expected_sha256 and actual_sha != expected_sha256:
            raise _WheelDownloadError(
                f"下载的 wheel {dest_file.name} SHA-256 校验失败（实际 {actual_sha}）"
            )
        return actual_sha
    except Exception:
        dest_file.unlink(missing_ok=True)
        raise


def _build_requirements(
    package_dir: Path, lock: Mapping[str, Any]
) -> tuple[Mapping[str, Any], list[tuple[str, ...]]]:
    def read_project_file(path: Path) -> dict[str, Any]:
        path = path.resolve()
        if not path.is_relative_to(package_dir):
            raise OfflineBundleError("本地构建依赖越出源码快照")
        if not path.is_file():
            return {}
        with path.open("rb") as stream:
            return tomllib.load(stream)

    root_project = package_dir / "pyproject.toml"
    root = read_project_file(root_project)
    config = package_dir / "uv.toml"
    settings = (
        read_project_file(config)
        if config.is_file()
        else root.get("tool", {}).get("uv", {})
    )
    if settings.get("no-build-isolation"):
        return settings, []
    shared = {
        canonicalize_name(name)
        for name in settings.get("no-build-isolation-package", [])
    }
    extras = {
        canonicalize_name(name): deps
        for name, deps in settings.get("extra-build-dependencies", {}).items()
    }
    environments: set[tuple[str, ...]] = set()
    for package in lock["package"]:
        source = package["source"]
        path = source.get("editable", source.get("directory"))
        if path is None:
            continue
        name = canonicalize_name(package["name"])
        if name in shared:
            continue
        project = package_dir / path / "pyproject.toml"
        doc = root if project == root_project else read_project_file(project)
        requirements = set(
            doc.get("build-system", {}).get("requires", ["setuptools>=40.8.0"])
        )
        for dep in extras.get(name, ()):
            requirements.add(dep if isinstance(dep, str) else dep["requirement"])
        for spec in requirements:
            if Requirement(spec).url:
                raise OfflineBundleError(
                    f"离线构建依赖必须从受控索引或 wheel 目录解析：{spec}"
                )
        if requirements:
            environments.add(tuple(sorted(requirements)))
    return settings, sorted(environments)


_UV_INDEX_VARS = ("UV_INDEX", "UV_EXTRA_INDEX_URL", "UV_INDEX_URL", "UV_DEFAULT_INDEX")
_MIRROR_FILES = PYPI_MIRROR_INDEX.removesuffix("simple") + "packages/"
_INDEX_FAILURE = re.compile(
    r"No solution found|Failed to (?:fetch|download)|error sending request|"
    r"Hash mismatch|invalid (?:content-type|metadata)|HTTP (?:client|server) error",
    re.IGNORECASE,
)


def _export_uv_wheelhouse(
    *,
    package_dir: Path,
    plan: dict[str, Any],
    dest_wheels_dir: Path,
    wheel_search_dirs: Sequence[Path],
    cancel_check: Callable[[], bool],
) -> list[BundleDiskFileSpec]:
    if not shutil.which("uv"):
        raise OfflineBundleError("当前部署节点未安装 uv，无法导出 uv_venv 离线依赖包")
    dest_wheels_dir.mkdir(mode=0o700, parents=True)
    work_dir = dest_wheels_dir.parent
    env = {
        key: os.environ[key]
        for key in (
            "PATH",
            "HOME",
            "UV_PYTHON_INSTALL_DIR",
            "SSL_CERT_FILE",
            "HTTPS_PROXY",
            "HTTP_PROXY",
            "NO_PROXY",
            "UV_CACHE_DIR",
        )
        if key in os.environ
    }
    interpreter, version = _target_python(plan=plan, env=env, cancel_check=cancel_check)
    plan["target_python_version"] = version
    plan["runtime_prerequisites"]["python_runtime"]["target_python_version"] = version
    arch = plan["target_arch"]
    machine = "x86_64" if arch == "amd64" else "aarch64"
    lock = tomllib.loads((package_dir / "uv.lock").read_text(encoding="utf-8"))
    settings, builds = _build_requirements(package_dir, lock)
    pip_settings = settings.get("pip", {})
    strict = (
        plan.get("offline_export_only", False)
        or settings.get("offline")
        or settings.get("no-index")
        or pip_settings.get("no-index")
        or any(
            os.getenv(key, "").strip().lower() in {"1", "true", "yes", "on"}
            for key in ("UV_OFFLINE", "UV_NO_INDEX", "PIP_NO_INDEX")
        )
    )
    explicit_index = (
        any(os.getenv(key) for key in (*_UV_INDEX_VARS, "PIP_EXTRA_INDEX_URL"))
        or any(
            config.get(key)
            for config in (settings, pip_settings)
            for key in ("index-url", "extra-index-url", "default-index")
        )
        or any(not index.get("explicit") for index in settings.get("index", []))
    )
    index_url = None if strict or explicit_index else configured_pip_index()
    auto_mirror = not strict and not explicit_index and index_url is None
    candidates = [
        package_dir / "wheels" / arch,
        package_dir / "wheels",
        *wheel_search_dirs,
    ]
    local_dirs = [d.resolve() for d in candidates if d.is_dir() and not d.is_symlink()]
    links = [
        part for directory in local_dirs for part in ("--find-links", str(directory))
    ]
    tags = _wheel_tags(machine, version)
    manylinux = re.compile(rf"manylinux(?:1|2010|2014|_\d+_\d+)_{machine}")
    markers = {
        "python_full_version": version,
        "python_version": version.rsplit(".", 1)[0],
        "implementation_version": version,
        "implementation_name": "cpython",
        "platform_python_implementation": "CPython",
        "platform_machine": machine,
        "sys_platform": "linux",
        "platform_system": "Linux",
        "os_name": "posix",
    }
    specs: dict[str, BundleDiskFileSpec] = {}

    def select_wheel(
        package: Mapping[str, Any], *, build_dependency: bool
    ) -> tuple[str, str, str]:
        choices: list[tuple[int, str, str, str]] = []
        archive = package.get("archive")
        wheels = (archive,) if archive else package.get("wheels", ())
        for wheel in wheels:
            ref = wheel.get("url") or wheel.get("path")
            digest = wheel.get("hashes", {}).get("sha256", "")
            if not ref:
                continue
            parsed = urlsplit(ref)
            name = PurePosixPath(unquote(parsed.path)).name
            if archive and (parsed.scheme != "https" or not name.endswith(".whl")):
                continue
            if parsed.scheme == "file":
                local = Path(unquote(parsed.path))
                if (
                    not build_dependency
                    or local.parent not in local_dirs
                    or local.is_symlink()
                ):
                    raise OfflineBundleError(f"离线 wheel 不在受控目录中：{name}")
                ref = str(local)
            elif not digest:
                continue
            distribution, wheel_version, _, wheel_tags = parse_wheel_filename(name)
            if (
                distribution != canonicalize_name(package["name"])
                or str(wheel_version) != package["version"]
            ):
                continue
            ranks = []
            for tag in wheel_tags:
                if manylinux.fullmatch(tag.platform):
                    tag = Tag(tag.interpreter, tag.abi, f"linux_{machine}")
                if tag in tags:
                    ranks.append(tags[tag])
            if ranks:
                choices.append((min(ranks), name, ref, digest))
        if not choices:
            raise _MissingWheelError(
                f"{package['name']}=={package.get('version')} 缺少带 SHA-256 的 linux/{arch} Python {version} 兼容 wheel"
            )
        _, name, ref, digest = min(choices)
        return name, ref, digest

    def read_wheels(report: Path) -> list[tuple[str, str, str]]:
        doc = tomllib.loads(report.read_text(encoding="utf-8"))
        return [
            select_wheel(package, build_dependency=report != runtime)
            for package in doc.get("packages", [])
            if not package.get("marker") or Marker(package["marker"]).evaluate(markers)
        ]

    def collect_wheel(
        name: str,
        ref: str,
        digest: str,
        *,
        mirror: bool,
        build_dependency: bool = False,
    ) -> None:
        if name in specs:
            if digest and digest != specs[name].expected_sha256:
                raise OfflineBundleError(f"运行和构建依赖 wheel 摘要冲突：{name}")
            return
        dest = dest_wheels_dir / name
        for directory in local_dirs:
            local = directory / name
            if local.is_file() and not local.is_symlink():
                ref = str(local)
                break
        else:
            directory = package_dir
            if strict and urlsplit(ref).scheme:
                raise OfflineBundleError(
                    f"严格安全档禁止下载依赖，本地缺少 wheel：{name}"
                )
        urls = (ref,)
        if mirror and urlsplit(ref).scheme == "https":
            if build_dependency and ref.startswith(_MIRROR_FILES):
                origin = "https://files.pythonhosted.org/packages/" + ref.removeprefix(
                    _MIRROR_FILES
                )
                candidates = wheel_download_urls(origin)
                if candidates[0] == ref:
                    urls = candidates
            else:
                urls = wheel_download_urls(ref)
        for url in urls:
            if cancel_check():
                raise BundleExportCancelledError("离线包导出已取消")
            try:
                digest = _stream_fetch_wheel_to_disk(
                    url,
                    dest,
                    base_dir=directory,
                    expected_sha256=digest or None,
                    cancel_check=cancel_check,
                    timeout=15.0 if url != urls[-1] else 120.0,
                )
                break
            except (httpx.HTTPError, _WheelDownloadError):
                if url == urls[-1]:
                    raise
        specs[name] = BundleDiskFileSpec(
            bundle_path=f"wheels/{name}",
            source_path=dest,
            license=_extract_wheel_license(dest, fallback=plan["plugin_license"]),
            expected_sha256=digest,
        )

    runtime = work_dir / "pylock.runtime.toml"
    _run_cancellable_command(
        [
            "uv",
            "export",
            "--project",
            str(package_dir),
            "--locked",
            "--offline",
            "--no-build",
            "--no-dev",
            "--no-default-groups",
            "--no-emit-local",
            "--python",
            interpreter,
            *[arg for extra in plan["selected_extras"] for arg in ("--extra", extra)],
            "--format",
            "pylock.toml",
            "-o",
            str(runtime),
            "-q",
        ],
        cwd=package_dir,
        env=env,
        cancel_check=cancel_check,
        failure_label="从 uv.lock 导出锁定离线依赖清单",
    )
    for wheel in read_wheels(runtime):
        collect_wheel(*wheel, mirror=auto_mirror)

    if builds and not strict:
        env.update(
            {key: os.environ[key] for key in _UV_INDEX_VARS if key in os.environ}
        )
        if index_url and (
            os.getenv("YOAO_PIP_INDEX_URL") or os.getenv("PIP_INDEX_URL")
        ):
            env["UV_DEFAULT_INDEX"] = index_url
    for index, requirements in enumerate(builds):
        build = work_dir / f"pylock.build-{index}.toml"
        req_file = work_dir / f"build-{index}.in"
        req_file.write_text("\n".join(requirements) + "\n", encoding="utf-8")
        cmd = [
            "uv",
            "pip",
            "compile",
            "--no-build",
            "--python",
            interpreter,
            "--python-platform",
            f"{machine}-unknown-linux-gnu",
            "--format",
            "pylock.toml",
            *(["--offline", "--no-index"] if strict else []),
            *links,
            "-o",
            str(build),
            str(req_file),
            "-q",
        ]
        for mirror in (True, False) if auto_mirror else (False,):
            try:
                _run_cancellable_command(
                    cmd,
                    cwd=package_dir,
                    env={
                        **env,
                        "UV_DEFAULT_INDEX": PYPI_MIRROR_INDEX,
                        "UV_HTTP_RETRIES": "0",
                        "UV_HTTP_TIMEOUT": "15",
                    }
                    if mirror
                    else env,
                    cancel_check=cancel_check,
                    failure_label="解析离线构建依赖 " + ", ".join(requirements),
                )
                wheels = read_wheels(build)
                break
            except _CommandFailure as exc:
                if (
                    not mirror
                    or exc.code not in (1, 2)
                    or not _INDEX_FAILURE.search(exc.output)
                ):
                    raise
            except _MissingWheelError:
                if not mirror:
                    raise
                build.unlink()
        for wheel in wheels:
            collect_wheel(*wheel, mirror=mirror, build_dependency=True)
    return list(specs.values())


def _stage_uv_source(
    plan: dict[str, Any],
    *,
    dest: Path,
    allowed_build_roots: Sequence[str | Path],
    allowed_git_hosts: Sequence[str],
) -> Path:
    pinned = plan["source_tree_sha256"]
    explicit = plan.get("resolved_uv_source_path") or plan.get("explicit_uv_source_dir")
    relative_paths = plan.get("uv_source_candidates") or candidate_uv_source_relpaths(
        plan["plugin_id"],
        catalog_repo_path=plan.get("catalog_repo_path"),
    )
    checkout = Path(explicit) if explicit and Path(explicit).is_absolute() else None
    if checkout is None:
        for root in allowed_build_roots:
            for rel in relative_paths:
                candidate = Path(root) / validate_bundle_relpath(rel)
                if (candidate / "manifest.json").is_file():
                    checkout = candidate
                    break
            if checkout is not None:
                break
    try:
        if checkout is not None:
            materialize_local_source_snapshot(
                checkout,
                dest,
                allowed_roots=allowed_build_roots,
                expected_source_tree_sha256=pinned,
            )
            plan["source_origin"] = {
                "local_source": {
                    "path": plan["uv_source_dir"],
                    "source_tree_sha256": pinned,
                }
            }
            return checkout
        if plan.get("git_source") and not plan["offline_export_only"]:
            _, digest = materialize_git_source_snapshot(
                GitPluginSource(**plan["git_source"]),
                dest,
                allowed_git_hosts=allowed_git_hosts,
            )
            if digest != pinned:
                raise OfflineBundleError("Git 源码快照摘要与已同步目录不一致")
            plan["source_origin"] = {"git_source": plan["git_source"]}
            return dest
    except UvPluginError as exc:
        raise OfflineBundleError(str(exc)) from exc
    raise OfflineBundleError(
        "部署节点未找到已固定的受控源码目录，严格安全档禁止联网获取源码"
    )


def _locate_redistributable_weights(
    plan: Mapping[str, Any],
    *,
    weight_search_roots: Sequence[Path],
    explicit_weight_files: Mapping[str, Path] | None = None,
    artifact_cache: PluginArtifactCache | None = None,
    caller_auth_scopes: Sequence[str] = (),
    accepted_licenses: Sequence[str] = (),
) -> list[BundleWeightSpec]:
    resolved_weights: list[BundleWeightSpec] = []
    explicit_map = dict(explicit_weight_files or {})

    for entry in plan.get("redistributable_weights") or []:
        rel = validate_bundle_relpath(str(entry["path"]))
        found: Path | None = explicit_map.get(rel)
        entry_sha = entry.get("sha256")
        entry_license = str(
            entry.get("license") or plan.get("plugin_license") or "Apache-2.0"
        )
        entry_redistributable = bool(entry.get("redistributable", True))
        entry_auth_scope = (
            str(entry["auth_scope"]).strip()
            if isinstance(entry.get("auth_scope"), str) and entry["auth_scope"].strip()
            else None
        )
        if not entry_redistributable:
            raise OfflineBundleError(
                f"权重 {rel}（许可：{entry_license}）不可再分发，即使本地缓存存在相同摘要也禁止打包。"
            )
        access_spec = WeightArtifactSpec(
            id=str(entry.get("id") or rel),
            path=rel,
            sha256=(
                entry_sha.strip()
                if isinstance(entry_sha, str) and entry_sha.strip()
                else ("0" * 64)
            ),
            size_bytes=entry.get("size_bytes"),
            license=entry_license,
            redistributable=entry_redistributable,
            auth_scope=entry_auth_scope,
        )
        try:
            PluginArtifactCache.verify_weight_access(
                access_spec,
                caller_auth_scopes=caller_auth_scopes,
                accepted_licenses=accepted_licenses,
                require_redistribution=True,
                enforce_license_acceptance=True,
            )
        except ArtifactAuthorizationError as exc:
            raise OfflineBundleError(str(exc)) from exc

        if (
            found is None
            and artifact_cache is not None
            and isinstance(entry_sha, str)
            and entry_sha.strip()
        ):
            try:
                found = artifact_cache.resolve_cached_weight_for_bundle(
                    access_spec,
                    caller_auth_scopes=caller_auth_scopes,
                    accepted_licenses=accepted_licenses,
                )
            except ArtifactAuthorizationError as exc:
                raise OfflineBundleError(str(exc)) from exc
            except ArtifactOfflineMissError:
                found = None
        if found is None:
            for root in weight_search_roots:
                for candidate in (
                    root / rel,
                    root / "data" / rel,
                    root / str(plan["plugin_id"]) / rel,
                ):
                    if candidate.exists() or candidate.is_symlink():
                        cst = candidate.lstat()
                        if stat.S_ISLNK(cst.st_mode) or not stat.S_ISREG(cst.st_mode):
                            raise OfflineBundleError(
                                f"权重源文件禁止使用符号链接：{candidate}"
                            )
                        found = candidate
                        break
                if found is not None:
                    break
        if found is None:
            raise OfflineBundleError(
                f"部署节点未找到必需的可分发权重文件：{rel}（拒绝生成缺件离线包）"
            )
        resolved_weights.append(
            BundleWeightSpec(
                path=rel,
                sha256=entry_sha,
                size_bytes=entry.get("size_bytes"),
                license=entry_license,
                redistributable=True,
                auth_scope=entry_auth_scope,
                source_file=found,
            )
        )
    return resolved_weights


def execute_offline_bundle_export_job(
    job: Mapping[str, Any],
    *,
    transport: BundleExportTransport,
    deployment: str,
    runner_id: str,
    allowed_image_hosts: Sequence[str] = (),
    allowed_build_roots: Sequence[str | Path] = (),
    allowed_git_hosts: Sequence[str] = ("github.com",),
    state_root: Path | None = None,
    temp_root: Path | None = None,
    weight_search_roots: Sequence[Path] = (),
    wheel_search_dirs: Sequence[Path] = (),
    explicit_weight_files: Mapping[str, Path] | None = None,
    artifact_cache: PluginArtifactCache | None = None,
    caller_auth_scopes: Sequence[str] = (),
    accepted_licenses: Sequence[str] = (),
    container_image_exporter: Callable[
        [str, TargetArch, Path, Callable[[], bool]], None
    ]
    | None = None,
) -> dict[str, Any]:
    """Execute one Runner-claimed offline bundle export job with disk streaming and temp cleanup."""
    export_id = str(job["id"])
    plan = dict(job["resolved_plan"])
    execution_mode = str(plan["execution_mode"])
    target_arch: TargetArch = plan["target_arch"]
    device = str(plan["device"])
    plugin_license = str(plan.get("plugin_license") or "Apache-2.0")

    base_tmp = (
        temp_root
        if temp_root is not None
        else ((state_root / "tmp-exports") if state_root is not None else None)
    )
    if base_tmp is not None:
        base_tmp.mkdir(mode=0o700, parents=True, exist_ok=True)
    work_dir = Path(
        tempfile.mkdtemp(
            prefix=f"yoao-bundle-{export_id[:12]}-",
            dir=str(base_tmp) if base_tmp is not None else None,
        )
    )
    os.chmod(work_dir, 0o700)

    cancelled_latch = False

    def _check_cancelled() -> bool:
        nonlocal cancelled_latch
        if cancelled_latch:
            return True
        if transport.is_cancelled(export_id):
            cancelled_latch = True
        return cancelled_latch

    def _report(phase: ExportJobPhase, pct: int, msg: str) -> None:
        nonlocal cancelled_latch
        if _check_cancelled():
            raise BundleExportCancelledError("离线包导出已取消")
        if transport.report_progress(
            export_id,
            deployment=deployment,
            runner_id=runner_id,
            phase=phase,
            progress_percent=pct,
            message=msg,
        ):
            cancelled_latch = True
            raise BundleExportCancelledError("离线包导出已取消")

    try:
        _report(
            "validating",
            10,
            f"正在核验 {plan['plugin_id']}（{execution_mode} / linux/{target_arch} / {device}）制品与权重清单",
        )
        artifact_specs: list[BundleDiskFileSpec] = []
        search_roots = list(weight_search_roots)
        if state_root is not None:
            search_roots.append(state_root / "weights")
            search_roots.append(state_root)

        if execution_mode == "container":
            resolved_image = str(plan.get("resolved_image") or "").strip()
            if not resolved_image:
                raise OfflineBundleError("容器离线包缺少已锁定摘要的 resolved_image")
            _report(
                "exporting_artifacts",
                25,
                f"正在按目标架构 linux/{target_arch} 准备并流式导出镜像归档 image.tar",
            )
            image_tar_path = work_dir / "image.tar"
            if container_image_exporter is not None:
                container_image_exporter(
                    resolved_image, target_arch, image_tar_path, _check_cancelled
                )
            else:
                _export_container_image_archive(
                    resolved_image=resolved_image,
                    target_arch=target_arch,
                    allowed_image_hosts=allowed_image_hosts,
                    output_image_tar=image_tar_path,
                    cancel_check=_check_cancelled,
                )
            artifact_specs.append(
                BundleDiskFileSpec(
                    bundle_path="image.tar",
                    source_path=image_tar_path,
                    license=plugin_license,
                    mode=0o644,
                )
            )
        elif execution_mode == "uv_venv":
            source = work_dir / "package"
            checkout = _stage_uv_source(
                plan,
                dest=source,
                allowed_build_roots=allowed_build_roots,
                allowed_git_hosts=allowed_git_hosts,
            )
            meta = resolve_uv_source_metadata(
                source,
                allowed_roots=[work_dir],
                target=TargetMachineSpec(
                    os=plan["target_os"],
                    arch=target_arch,
                    device=device,
                    python_version=plan.get("target_python_version"),
                    execution_mode="uv_venv",
                ),
            )
            for key, field in (
                ("plugin_id", "plugin_id"),
                ("plugin_version", "version"),
                ("device", "device"),
                ("uv_entrypoint", "entrypoint"),
                ("uv_lockfile_sha256", "lockfile_sha256"),
                ("source_tree_sha256", "source_tree_sha256"),
                ("selected_extras", "selected_extras"),
                ("system_dependencies", "system_dependencies"),
                ("python_requirement", "python_requirement"),
            ):
                if plan.get(key) is not None and plan[key] != meta[field]:
                    raise OfflineBundleError(f"导出源码与已选目标不匹配：{key}")
            plan["python_requirement"] = meta["python_requirement"]
            plan["runtime_prerequisites"]["python_runtime"]["python"] = meta[
                "python_requirement"
            ]
            verify_uv_weight_policy(plan, (vars(weight) for weight in meta["weights"]))
            search_roots[:0] = [checkout / "data", checkout]
            _report("exporting_artifacts", 25, "正在归档已验证的源码快照与 uv.lock")
            for file in source.rglob("*"):
                if file.is_file():
                    artifact_specs.append(
                        BundleDiskFileSpec(
                            bundle_path=file.relative_to(work_dir).as_posix(),
                            source_path=file,
                            license=plugin_license,
                            mode=0o755 if file.stat().st_mode & 0o111 else 0o644,
                        )
                    )
            _report(
                "exporting_artifacts",
                45,
                f"正在准备 linux/{target_arch} 离线依赖与构建依赖",
            )
            wheel_dirs = list(wheel_search_dirs)
            if state_root is not None:
                wheel_dirs.extend(
                    [state_root / "wheels" / target_arch, state_root / "wheels"]
                )
            wheel_specs = _export_uv_wheelhouse(
                package_dir=source,
                plan=plan,
                dest_wheels_dir=work_dir / "wheels",
                wheel_search_dirs=wheel_dirs,
                cancel_check=_check_cancelled,
            )
            artifact_specs.extend(wheel_specs)
        else:
            raise OfflineBundleError(f"不支持的离线导出模式：{execution_mode}")

        effective_cache = artifact_cache
        if effective_cache is None and state_root is not None:
            default_cache_dir = state_root / "artifact-cache"
            if default_cache_dir.is_dir():
                effective_cache = PluginArtifactCache(default_cache_dir)

        effective_auth_scopes = (
            list(caller_auth_scopes)
            if caller_auth_scopes
            else [
                str(s) for s in (job.get("caller_auth_scopes") or []) if str(s).strip()
            ]
        )
        effective_accepted_licenses = (
            list(accepted_licenses)
            if accepted_licenses
            else [
                str(s) for s in (job.get("accepted_licenses") or []) if str(s).strip()
            ]
        )
        weight_specs = _locate_redistributable_weights(
            plan,
            weight_search_roots=search_roots,
            explicit_weight_files=explicit_weight_files,
            artifact_cache=effective_cache,
            caller_auth_scopes=effective_auth_scopes,
            accepted_licenses=effective_accepted_licenses,
        )

        _report("packaging", 60, "正在磁盘流式封装离线交付包并生成 SHA256SUMS")
        bundle_archive_path = work_dir / "bundle.tar.gz"
        write_offline_bundle_tar_gz_to_path(
            bundle_archive_path,
            plan=plan,
            artifact_files=artifact_specs,
            weight_files=weight_specs,
            acknowledge_restricted_weights=bool(
                job.get("acknowledge_restricted_weights", False)
            ),
            cancel_check=_check_cancelled,
            on_progress=lambda pct, msg: _report("packaging", pct, msg),
        )

        bundle_sha, _bundle_size = stream_hash_and_scan_file(
            bundle_archive_path,
            relpath_label="bundle.tar.gz",
            cancel_check=_check_cancelled,
            check_secrets=False,
        )
        _report("uploading", 95, "正在流式上传离线交付包至平台暂存区并执行完整性核验")
        completed = transport.upload_bundle(
            export_id,
            deployment=deployment,
            runner_id=runner_id,
            archive_path=bundle_archive_path,
            sha256=bundle_sha,
        )
        return completed
    except BundleExportCancelledError:
        raise
    except Exception as exc:
        transport.report_failure(
            export_id,
            deployment=deployment,
            runner_id=runner_id,
            error=str(exc),
        )
        raise
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


def poll_and_execute_bundle_export_once(runner: Any) -> dict[str, Any] | None:
    """Poll and execute one queued offline bundle export job using an active PluginDeployerRunner."""
    transport: BundleExportTransport
    runner_transport = getattr(runner, "transport", None)
    if (
        getattr(runner, "store", None) is not None
        and getattr(runner_transport, "transport_kind", "local") == "local"
    ):
        export_store = OfflineBundleExportStore(runner.store.directory)
        transport = LocalBundleExportTransport(export_store)
    else:
        api_url = (
            getattr(runner, "api_url", None)
            or getattr(runner_transport, "api_url", None)
            or ""
        )
        api_token = (
            getattr(runner, "api_token", None)
            or getattr(runner_transport, "api_token", None)
            or ""
        )
        http_client = getattr(runner_transport, "_external_client", None) or getattr(
            runner_transport, "http_client", None
        )
        if not api_url or (not api_token and http_client is None):
            return None
        transport = HttpBundleExportTransport(
            api_url,
            api_token,
            http_client=http_client,
        )

    claimed = transport.claim_next(
        deployment=runner.deployment,
        runner_id=runner.runner_id,
    )
    if claimed is None:
        return None
    try:
        return execute_offline_bundle_export_job(
            claimed,
            transport=transport,
            deployment=runner.deployment,
            runner_id=runner.runner_id,
            allowed_image_hosts=list(getattr(runner, "allowed_image_hosts", ()) or ()),
            allowed_build_roots=list(getattr(runner, "allowed_build_roots", ()) or ()),
            allowed_git_hosts=getattr(runner, "allowed_git_hosts", ("github.com",)),
            state_root=getattr(runner, "state_root", None),
            artifact_cache=getattr(runner, "artifact_cache", None),
            caller_auth_scopes=list(claimed.get("caller_auth_scopes") or ()),
            accepted_licenses=list(claimed.get("accepted_licenses") or ()),
        )
    except BundleExportCancelledError:
        return None
