#!/usr/bin/env python3
"""Authorized Runner-side offline plugin bundle builder and chunked disk uploader."""

from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping, Sequence
import email.parser
import hashlib
from html.parser import HTMLParser
import ipaddress
import os
from pathlib import Path, PurePosixPath
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import tomllib
from typing import Any, Protocol
from urllib.parse import unquote, urljoin, urlsplit
import zipfile

import httpx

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
    candidate_uv_package_relpaths,
    normalize_oci_architecture,
    stream_hash_and_scan_file,
    validate_bundle_relpath,
    write_offline_bundle_tar_gz_to_path,
)
from yoao._plugin_uv import UvPluginError, validate_uv_package_source  # noqa: E402
from yoao.plugin_artifact_cache import (  # noqa: E402
    ArtifactAuthorizationError,
    ArtifactOfflineMissError,
    PluginArtifactCache,
    WeightArtifactSpec,
)

_SKIP_PACKAGE_DIRS = frozenset(
    {
        ".venv",
        "venv",
        ".git",
        "__pycache__",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        "wheels",
        "data",
    }
)
_PINNED_REQ_RE = re.compile(
    r"^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]+\])?\s*==\s*([A-Za-z0-9][A-Za-z0-9._!+-]*)$"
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
            src_fd = os.open(archive_path, os.O_RDONLY | os.O_NOFOLLOW)
            dst_fd = os.open(
                staged,
                os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW,
                0o600,
            )
            with os.fdopen(src_fd, "rb") as src, os.fdopen(dst_fd, "wb") as dst:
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
        import httpx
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
        def _chunk_stream() -> Iterator[bytes]:
            fd = os.open(archive_path, os.O_RDONLY | os.O_NOFOLLOW)
            with os.fdopen(fd, "rb") as handle:
                while True:
                    chunk = handle.read(STREAM_CHUNK_BYTES)
                    if not chunk:
                        break
                    yield chunk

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
                url, content=_chunk_stream(), headers=headers
            )
        else:
            with self._client() as client:
                resp = client.put(url, content=_chunk_stream(), headers=headers)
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
            tail = output.strip()[-400:]
            raise OfflineBundleError(f"{failure_label} 失败（exit={rc}）：{tail}")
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


def _stage_clean_uv_package_tree(
    source_pkg_dir: Path,
    dest_pkg_dir: Path,
    *,
    plugin_license: str,
    excluded_relpaths: frozenset[str] = frozenset(),
    cancel_check: Callable[[], bool],
) -> list[BundleDiskFileSpec]:
    specs: list[BundleDiskFileSpec] = []
    dest_pkg_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    for root_str, dirnames, filenames in os.walk(source_pkg_dir, followlinks=False):
        if cancel_check():
            raise BundleExportCancelledError("离线包导出已取消")
        cur_root = Path(root_str)
        kept_dirs: list[str] = []
        for dname in sorted(dirnames):
            if dname in _SKIP_PACKAGE_DIRS or dname.endswith(".egg-info"):
                continue
            dpath = cur_root / dname
            dst_stat = dpath.lstat()
            if stat.S_ISLNK(dst_stat.st_mode):
                raise OfflineBundleError(f"uv 插件包目录禁止包含符号链接：{dpath}")
            kept_dirs.append(dname)
        dirnames[:] = kept_dirs

        for fname in sorted(filenames):
            if fname.endswith((".pyc", ".pyo")) or fname.startswith(".yoao-"):
                continue
            fpath = cur_root / fname
            fst = fpath.lstat()
            if stat.S_ISLNK(fst.st_mode) or not stat.S_ISREG(fst.st_mode):
                raise OfflineBundleError(
                    f"uv 插件包成员必须为普通非符号链接文件：{fpath}"
                )
            rel_in_pkg = fpath.relative_to(source_pkg_dir).as_posix()
            if rel_in_pkg in excluded_relpaths:
                continue
            bundle_rel = validate_bundle_relpath(f"package/{rel_in_pkg}")
            staged_target = dest_pkg_dir / rel_in_pkg
            staged_target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            shutil.copy2(fpath, staged_target, follow_symlinks=False)
            mode = 0o755 if (fst.st_mode & 0o111) else 0o644
            specs.append(
                BundleDiskFileSpec(
                    bundle_path=bundle_rel,
                    source_path=staged_target,
                    license=plugin_license,
                    mode=mode,
                )
            )
    return specs


def _normalize_dist_name(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name.strip()).lower()


def _resolve_target_py_minor(python_requirement: str | None) -> int:
    if python_requirement:
        exact_match = re.search(r"==\s*3\.(\d+)", python_requirement)
        if exact_match:
            return int(exact_match.group(1))
    return sys.version_info.minor


def _score_wheel_filename(
    filename: str,
    *,
    expected_dist: str | None,
    expected_version: str | None,
    target_arch: TargetArch,
    target_py_minor: int,
) -> int:
    if not filename.endswith(".whl"):
        return 0
    stem = filename[:-4]
    parts = stem.split("-")
    if len(parts) not in {5, 6}:
        return 0
    dist_part = parts[0]
    ver_part = parts[1]
    py_tag = parts[-3].lower()
    abi_tag = parts[-2].lower()
    plat_tag = parts[-1].lower()

    if expected_dist is not None and _normalize_dist_name(
        dist_part
    ) != _normalize_dist_name(expected_dist):
        return 0
    if expected_version is not None and ver_part != expected_version:
        return 0

    plat_score = 0
    for plat in plat_tag.split("."):
        if plat == "any":
            plat_score = max(plat_score, 10)
        elif target_arch == "amd64" and (
            plat == "linux_x86_64"
            or (plat.startswith("manylinux") and plat.endswith("_x86_64"))
        ):
            plat_score = max(plat_score, 20)
        elif target_arch == "arm64" and (
            plat == "linux_aarch64"
            or (plat.startswith("manylinux") and plat.endswith("_aarch64"))
        ):
            plat_score = max(plat_score, 20)
    if plat_score == 0:
        return 0

    py_tags = py_tag.split(".")
    abi_tags = abi_tag.split(".")
    py_score = 0
    if f"cp3{target_py_minor}" in py_tags and f"cp3{target_py_minor}" in abi_tags:
        py_score = 10
    elif "abi3" in abi_tags and any(
        pt.startswith("cp3") and pt[3:].isdigit() and int(pt[3:]) <= target_py_minor
        for pt in py_tags
    ):
        py_score = 8
    elif "none" in abi_tags and any(
        pt in {"py3", "cp3", f"py3{target_py_minor}", f"cp3{target_py_minor}"}
        or (
            pt.startswith("py3") and pt[3:].isdigit() and int(pt[3:]) <= target_py_minor
        )
        for pt in py_tags
    ):
        py_score = 5

    if py_score == 0:
        return 0
    return plat_score + py_score


class _SimpleIndexParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.hrefs: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag.lower() != "a":
            return
        for key, val in attrs:
            if key.lower() == "href" and val:
                self.hrefs.append(val)


def _normalize_sha256_prefix(raw_hash: str) -> str:
    cleaned = raw_hash.strip().lower()
    if cleaned.startswith("sha256:"):
        cleaned = cleaned.split(":", 1)[1]
    return cleaned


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


def _stream_fetch_wheel_to_disk(
    source_url_or_path: str,
    dest_file: Path,
    *,
    base_dir: Path,
    expected_sha256s: Sequence[str],
    cancel_check: Callable[[], bool],
) -> None:
    expected_set = {
        _normalize_sha256_prefix(item)
        for item in expected_sha256s
        if item and _normalize_sha256_prefix(item)
    }
    parsed = urlsplit(source_url_or_path)
    hasher = hashlib.sha256()

    try:
        if parsed.scheme in {"http", "https"}:
            with httpx.Client(
                follow_redirects=True,
                timeout=120.0,
                trust_env=not _is_private_url(source_url_or_path),
            ) as client:
                with client.stream("GET", source_url_or_path) as resp:
                    if resp.status_code != 200:
                        raise OfflineBundleError(
                            f"下载离线 wheel 失败（HTTP {resp.status_code}）：{source_url_or_path}"
                        )
                    fd = os.open(
                        dest_file,
                        os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW,
                        0o600,
                    )
                    with os.fdopen(fd, "wb") as dst:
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
            local_raw = (
                unquote(parsed.path) if parsed.scheme == "file" else source_url_or_path
            )
            local_src = Path(local_raw)
            if not local_src.is_absolute():
                local_src = (base_dir / local_src).resolve()
            lst = local_src.lstat()
            if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode):
                raise OfflineBundleError(
                    f"本地 wheel 必须为非符号链接普通文件：{local_src}"
                )
            src_fd = os.open(local_src, os.O_RDONLY | os.O_NOFOLLOW)
            dst_fd = os.open(
                dest_file,
                os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW,
                0o600,
            )
            with os.fdopen(src_fd, "rb") as src, os.fdopen(dst_fd, "wb") as dst:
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
        if expected_set and actual_sha not in expected_set:
            raise OfflineBundleError(
                f"下载的 wheel {dest_file.name} SHA-256 校验失败（实际 {actual_sha}）"
            )
    except Exception:
        dest_file.unlink(missing_ok=True)
        raise


def _parse_exported_requirements_lines(
    raw_text: str,
) -> tuple[
    list[str],
    list[str],
    list[Path],
    list[tuple[str, str | None, str | None, list[str]]],
]:
    """Parse requirements lines into (index_urls, clean_offline_lines, find_links_dirs, req_entries)."""
    logical_lines: list[str] = []
    acc = ""
    for raw_line in raw_text.splitlines():
        stripped_comment = raw_line.split(" #", 1)[0].strip()
        if stripped_comment.startswith("#"):
            continue
        if stripped_comment.endswith("\\"):
            acc += stripped_comment[:-1].strip() + " "
        else:
            full = (acc + stripped_comment).strip()
            acc = ""
            if full:
                logical_lines.append(full)
    if acc.strip():
        logical_lines.append(acc.strip())

    index_urls: list[str] = []
    find_links_dirs: list[Path] = []
    clean_offline_lines: list[str] = []
    req_entries: list[tuple[str, str | None, str | None, list[str]]] = []

    for env_idx in (
        os.environ.get("UV_INDEX_URL"),
        os.environ.get("PIP_INDEX_URL"),
    ):
        if env_idx and env_idx.strip():
            index_urls.append(env_idx.strip())

    for env_fl in (
        os.environ.get("UV_FIND_LINKS"),
        os.environ.get("PIP_FIND_LINKS"),
    ):
        if env_fl and env_fl.strip():
            for part in env_fl.split():
                cand = Path(part.strip())
                if cand.is_dir():
                    find_links_dirs.append(cand)

    for line in logical_lines:
        tokens = shlex.split(line)
        if not tokens:
            continue
        head = tokens[0]
        if head in {"-i", "--index-url", "--extra-index-url"} and len(tokens) >= 2:
            index_urls.append(tokens[1])
            continue
        if head.startswith("--index-url=") or head.startswith("--extra-index-url="):
            index_urls.append(head.split("=", 1)[1])
            continue
        if head in {"-f", "--find-links"} and len(tokens) >= 2:
            target_fl = tokens[1]
            if target_fl.startswith(("http://", "https://")):
                index_urls.append(target_fl)
            else:
                find_links_dirs.append(Path(target_fl))
            continue
        if head.startswith("--find-links="):
            target_fl = head.split("=", 1)[1]
            if target_fl.startswith(("http://", "https://")):
                index_urls.append(target_fl)
            else:
                find_links_dirs.append(Path(target_fl))
            continue
        if head.startswith("-"):
            continue

        hashes: list[str] = []
        spec_parts: list[str] = []
        idx = 0
        while idx < len(tokens):
            tok = tokens[idx]
            if tok == "--hash" and idx + 1 < len(tokens):
                hashes.append(_normalize_sha256_prefix(tokens[idx + 1]))
                idx += 2
                continue
            if tok.startswith("--hash="):
                hashes.append(_normalize_sha256_prefix(tok.split("=", 1)[1]))
                idx += 1
                continue
            spec_parts.append(tok)
            idx += 1

        spec_str = " ".join(spec_parts).strip()
        if ";" in spec_str:
            req_core, marker = spec_str.split(";", 1)
            marker_low = marker.lower()
            if (
                "win32" in marker_low or "darwin" in marker_low
            ) and "linux" not in marker_low:
                continue
            spec_str = req_core.strip()
        if not spec_str:
            continue

        if spec_str.endswith(".whl") or ".whl#" in spec_str:
            url_no_frag, _, frag = spec_str.partition("#")
            if frag.startswith("sha256="):
                hashes.append(frag.split("=", 1)[1].strip().lower())
            whl_name = PurePosixPath(unquote(urlsplit(url_no_frag).path)).name
            clean_offline_lines.append(f"./{whl_name}")
            req_entries.append((whl_name, None, url_no_frag, hashes))
            continue

        matched_pin = _PINNED_REQ_RE.fullmatch(spec_str)
        if not matched_pin:
            raise OfflineBundleError(
                f"离线依赖锁文件必须精确固定版本号（name==version）：{spec_str!r}"
            )
        dist_name, dist_ver = matched_pin.group(1), matched_pin.group(2)
        clean_offline_lines.append(f"{dist_name}=={dist_ver}")
        req_entries.append((dist_name, dist_ver, None, hashes))

    if not index_urls:
        index_urls.append("https://pypi.org/simple")
    return index_urls, clean_offline_lines, find_links_dirs, req_entries


def _download_wheels_from_uv_lock(
    *,
    uv_lock_path: Path,
    req_entries: Sequence[tuple[str, str | None, str | None, list[str]]],
    target_arch: TargetArch,
    target_py_minor: int,
    dest_wheels_dir: Path,
    cancel_check: Callable[[], bool],
) -> None:
    lock_doc = tomllib.loads(uv_lock_path.read_text(encoding="utf-8"))
    packages = lock_doc.get("package") or []
    by_name_ver: dict[tuple[str, str], Mapping[str, Any]] = {}
    for pkg in packages:
        if not isinstance(pkg, Mapping):
            continue
        pname = pkg.get("name")
        pver = pkg.get("version")
        if isinstance(pname, str) and isinstance(pver, str):
            by_name_ver[(_normalize_dist_name(pname), pver)] = pkg

    for dist_name, dist_ver, direct_url, req_hashes in req_entries:
        if direct_url is not None:
            _stream_fetch_wheel_to_disk(
                direct_url,
                dest_wheels_dir / dist_name,
                base_dir=uv_lock_path.parent,
                expected_sha256s=req_hashes,
                cancel_check=cancel_check,
            )
            continue
        assert dist_ver is not None
        pkg_entry = by_name_ver.get((_normalize_dist_name(dist_name), dist_ver))
        if pkg_entry is None:
            raise OfflineBundleError(
                f"uv.lock 中未找到已导出依赖项：{dist_name}=={dist_ver}"
            )
        best_score = 0
        best_wheel: Mapping[str, Any] | None = None
        best_filename = ""
        for whl in pkg_entry.get("wheels") or []:
            if not isinstance(whl, Mapping):
                continue
            raw_ref = str(whl.get("url") or whl.get("path") or "").strip()
            if not raw_ref:
                continue
            fname = PurePosixPath(unquote(urlsplit(raw_ref).path)).name
            score = _score_wheel_filename(
                fname,
                expected_dist=dist_name,
                expected_version=dist_ver,
                target_arch=target_arch,
                target_py_minor=target_py_minor,
            )
            if score > best_score:
                best_score = score
                best_wheel = whl
                best_filename = fname

        if best_wheel is None or not best_filename:
            raise OfflineBundleError(
                f"依赖 {dist_name}=={dist_ver} 在 uv.lock 中未提供目标架构 linux/{target_arch} 的兼容 wheel"
            )
        source_ref = str(best_wheel.get("url") or best_wheel.get("path"))
        expected_hashes = list(req_hashes)
        if isinstance(best_wheel.get("hash"), str):
            expected_hashes.append(_normalize_sha256_prefix(str(best_wheel["hash"])))
        _stream_fetch_wheel_to_disk(
            source_ref,
            dest_wheels_dir / best_filename,
            base_dir=uv_lock_path.parent,
            expected_sha256s=expected_hashes,
            cancel_check=cancel_check,
        )


def _download_wheels_from_simple_or_find_links(
    *,
    base_dir: Path,
    index_urls: Sequence[str],
    find_links_dirs: Sequence[Path],
    req_entries: Sequence[tuple[str, str | None, str | None, list[str]]],
    target_arch: TargetArch,
    target_py_minor: int,
    dest_wheels_dir: Path,
    cancel_check: Callable[[], bool],
) -> None:
    resolved_fl_dirs = [
        (d if d.is_absolute() else (base_dir / d).resolve()) for d in find_links_dirs
    ]
    for dist_name, dist_ver, direct_url, req_hashes in req_entries:
        if cancel_check():
            raise BundleExportCancelledError("离线包导出已取消")
        if direct_url is not None:
            _stream_fetch_wheel_to_disk(
                direct_url,
                dest_wheels_dir / dist_name,
                base_dir=base_dir,
                expected_sha256s=req_hashes,
                cancel_check=cancel_check,
            )
            continue
        assert dist_ver is not None

        best_local: Path | None = None
        best_local_score = 0
        for fl_dir in resolved_fl_dirs:
            if not fl_dir.is_dir() or fl_dir.is_symlink():
                continue
            for cand_whl in sorted(fl_dir.glob("*.whl")):
                score = _score_wheel_filename(
                    cand_whl.name,
                    expected_dist=dist_name,
                    expected_version=dist_ver,
                    target_arch=target_arch,
                    target_py_minor=target_py_minor,
                )
                if score > best_local_score:
                    best_local_score = score
                    best_local = cand_whl

        if best_local is not None:
            _stream_fetch_wheel_to_disk(
                str(best_local),
                dest_wheels_dir / best_local.name,
                base_dir=base_dir,
                expected_sha256s=req_hashes,
                cancel_check=cancel_check,
            )
            continue

        norm_name = _normalize_dist_name(dist_name)
        best_remote_url: str | None = None
        best_remote_fname = ""
        best_remote_sha: str | None = None
        best_remote_score = 0

        for raw_idx_url in index_urls:
            page_url = f"{raw_idx_url.rstrip('/')}/{norm_name}/"
            with httpx.Client(
                follow_redirects=True,
                timeout=30.0,
                trust_env=not _is_private_url(page_url),
            ) as client:
                try:
                    resp = client.get(page_url)
                except httpx.HTTPError:
                    continue
            if resp.status_code != 200:
                continue
            parser = _SimpleIndexParser()
            parser.feed(resp.text)
            for href in parser.hrefs:
                full_url = urljoin(str(resp.url), href)
                url_no_frag, _, frag = full_url.partition("#")
                fname = PurePosixPath(unquote(urlsplit(url_no_frag).path)).name
                score = _score_wheel_filename(
                    fname,
                    expected_dist=dist_name,
                    expected_version=dist_ver,
                    target_arch=target_arch,
                    target_py_minor=target_py_minor,
                )
                if score > best_remote_score:
                    best_remote_score = score
                    best_remote_url = url_no_frag
                    best_remote_fname = fname
                    best_remote_sha = (
                        frag.split("=", 1)[1].strip().lower()
                        if frag.startswith("sha256=")
                        else None
                    )
            if best_remote_url is not None:
                break

        if best_remote_url is None or not best_remote_fname:
            raise OfflineBundleError(
                f"无法从软件源为 {dist_name}=={dist_ver} 解析目标架构 linux/{target_arch} 的离线 wheel"
            )
        expected_hashes = list(req_hashes)
        if best_remote_sha:
            expected_hashes.append(best_remote_sha)
        _stream_fetch_wheel_to_disk(
            best_remote_url,
            dest_wheels_dir / best_remote_fname,
            base_dir=base_dir,
            expected_sha256s=expected_hashes,
            cancel_check=cancel_check,
        )


def _export_uv_wheelhouse(
    *,
    package_dir: Path,
    lockfile_path: Path,
    target_arch: TargetArch,
    dest_wheels_dir: Path,
    plugin_license: str,
    python_requirement: str | None = None,
    wheel_search_dirs: Sequence[Path],
    cancel_check: Callable[[], bool],
) -> list[BundleDiskFileSpec]:
    dest_wheels_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    uv_bin = shutil.which("uv")
    if not uv_bin:
        raise OfflineBundleError("当前部署节点未安装 uv，无法导出 uv_venv 离线依赖包")

    clean_env = {
        k: v
        for k, v in os.environ.items()
        if k not in {"PYTHONPATH", "PYTHONHOME", "VIRTUAL_ENV", "CONDA_PREFIX"}
    }

    for candidate_dir in (
        package_dir / "wheels" / target_arch,
        package_dir / "wheels",
        *wheel_search_dirs,
    ):
        if not candidate_dir.is_dir() or candidate_dir.is_symlink():
            continue
        found_wheels = sorted(candidate_dir.glob("*.whl"))
        if found_wheels:
            for whl in found_wheels:
                wst = whl.lstat()
                if stat.S_ISLNK(wst.st_mode) or not stat.S_ISREG(wst.st_mode):
                    raise OfflineBundleError(f"离线轮子文件禁止为符号链接：{whl}")
                shutil.copy2(whl, dest_wheels_dir / whl.name, follow_symlinks=False)
            req_offline = candidate_dir / "requirements.offline.txt"
            if req_offline.is_file() and not req_offline.is_symlink():
                shutil.copy2(
                    req_offline,
                    dest_wheels_dir / "requirements.offline.txt",
                    follow_symlinks=False,
                )
            break

    pyproject_path = package_dir / "pyproject.toml"
    has_build_system = False
    pyproj_requires_python: str | None = None
    if pyproject_path.is_file() and not pyproject_path.is_symlink():
        try:
            pyproj = tomllib.loads(pyproject_path.read_text(encoding="utf-8"))
            has_build_system = isinstance(pyproj.get("build-system"), Mapping)
            raw_req_py = (pyproj.get("project") or {}).get("requires-python")
            if isinstance(raw_req_py, str) and raw_req_py.strip():
                pyproj_requires_python = raw_req_py.strip()
        except (OSError, ValueError):
            pass

    target_py_minor = _resolve_target_py_minor(
        python_requirement or pyproj_requires_python
    )

    if not list(dest_wheels_dir.glob("*.whl")):
        req_export_path = dest_wheels_dir / "requirements.offline.txt"
        if lockfile_path.name == "uv.lock" and pyproject_path.is_file():
            raw_exported = dest_wheels_dir / ".uv-exported.txt"
            _run_cancellable_command(
                [
                    uv_bin,
                    "export",
                    "--frozen",
                    "--no-dev",
                    "--no-emit-project",
                    "--no-hashes",
                    "--format",
                    "requirements.txt",
                    "--project",
                    str(package_dir),
                    "-o",
                    str(raw_exported),
                ],
                cancel_check=cancel_check,
                cwd=package_dir,
                env=clean_env,
                timeout_seconds=120.0,
                failure_label="从 uv.lock 导出锁定离线依赖清单",
            )
            exported_text = raw_exported.read_text(encoding="utf-8")
            raw_exported.unlink(missing_ok=True)
            _idx_urls, clean_lines, _fl_dirs, req_entries = (
                _parse_exported_requirements_lines(exported_text)
            )
            if req_entries:
                _download_wheels_from_uv_lock(
                    uv_lock_path=lockfile_path,
                    req_entries=req_entries,
                    target_arch=target_arch,
                    target_py_minor=target_py_minor,
                    dest_wheels_dir=dest_wheels_dir,
                    cancel_check=cancel_check,
                )
        else:
            lock_text = lockfile_path.read_text(encoding="utf-8")
            idx_urls, clean_lines, fl_dirs, req_entries = (
                _parse_exported_requirements_lines(lock_text)
            )
            if req_entries:
                _download_wheels_from_simple_or_find_links(
                    base_dir=lockfile_path.parent,
                    index_urls=idx_urls,
                    find_links_dirs=fl_dirs,
                    req_entries=req_entries,
                    target_arch=target_arch,
                    target_py_minor=target_py_minor,
                    dest_wheels_dir=dest_wheels_dir,
                    cancel_check=cancel_check,
                )

        if has_build_system:
            before_wheels = {p.name for p in dest_wheels_dir.glob("*.whl")}
            _run_cancellable_command(
                [
                    uv_bin,
                    "build",
                    "--wheel",
                    "--no-build-isolation",
                    "--out-dir",
                    str(dest_wheels_dir),
                    str(package_dir),
                ],
                cancel_check=cancel_check,
                cwd=package_dir,
                env=clean_env,
                timeout_seconds=180.0,
                failure_label="构建插件本地离线 wheel",
            )
            built_wheels = sorted(
                p.name
                for p in dest_wheels_dir.glob("*.whl")
                if p.name not in before_wheels
            )
            for whl_name in built_wheels:
                clean_lines.append(f"./{whl_name}")

        if clean_lines:
            req_export_path.write_text(
                "\n".join(clean_lines) + "\n",
                encoding="utf-8",
            )
        else:
            req_export_path.write_text(
                "# Verified zero external wheel dependencies for offline uv_venv startup\n",
                encoding="utf-8",
            )

    specs: list[BundleDiskFileSpec] = []
    for item in sorted(dest_wheels_dir.iterdir()):
        ist = item.lstat()
        if stat.S_ISLNK(ist.st_mode) or not stat.S_ISREG(ist.st_mode):
            raise OfflineBundleError(f"离线 wheelhouse 成员必须为普通文件：{item}")
        lic = (
            _extract_wheel_license(item, fallback=plugin_license)
            if item.suffix == ".whl"
            else plugin_license
        )
        specs.append(
            BundleDiskFileSpec(
                bundle_path=validate_bundle_relpath(f"wheels/{item.name}"),
                source_path=item,
                license=lic,
                mode=0o644,
            )
        )
    if not specs:
        raise OfflineBundleError("导出 uv_venv 离线依赖失败：wheels/ 目录为空")
    return specs


def _resolve_runner_uv_package_dir(
    plan: Mapping[str, Any],
    *,
    allowed_build_roots: Sequence[str | Path],
) -> Path:
    resolved_abs = plan.get("resolved_uv_source_path")
    if isinstance(resolved_abs, str) and resolved_abs.strip():
        abs_candidate = Path(resolved_abs.strip())
        if abs_candidate.is_absolute() and abs_candidate.is_dir():
            return abs_candidate

    explicit_dir = plan.get("explicit_uv_package_dir")
    if isinstance(explicit_dir, str) and explicit_dir.strip():
        raw_explicit = Path(explicit_dir.strip())
        if raw_explicit.is_absolute():
            return raw_explicit
        rel_explicit = validate_bundle_relpath(explicit_dir)
        for root in allowed_build_roots:
            cand = Path(root) / rel_explicit
            if cand.is_dir():
                return cand
        if allowed_build_roots:
            return Path(allowed_build_roots[0]) / rel_explicit

    plugin_id = str(plan["plugin_id"])
    raw_candidates = plan.get("uv_package_candidates")
    candidates: list[str] = []
    if isinstance(raw_candidates, list):
        for item in raw_candidates:
            if isinstance(item, str) and item.strip():
                candidates.append(validate_bundle_relpath(item))
    for fallback_rel in candidate_uv_package_relpaths(
        plugin_id,
        explicit_uv_package_dir=(
            str(explicit_dir) if isinstance(explicit_dir, str) else None
        ),
        catalog_repo_path=(
            str(plan["catalog_repo_path"])
            if isinstance(plan.get("catalog_repo_path"), str)
            else None
        ),
    ):
        if fallback_rel not in candidates:
            candidates.append(fallback_rel)
    if isinstance(plan.get("uv_package_dir"), str) and plan["uv_package_dir"].strip():
        rel_plan_dir = validate_bundle_relpath(str(plan["uv_package_dir"]))
        if rel_plan_dir not in candidates:
            candidates.append(rel_plan_dir)

    for root in allowed_build_roots:
        for rel_cand in candidates:
            probe = Path(root) / rel_cand
            if (probe / "yoao-plugin.json").is_file() or (
                probe / "plugin-manifest.json"
            ).is_file():
                return probe

    for root in allowed_build_roots:
        for rel_cand in candidates:
            probe = Path(root) / rel_cand
            if probe.is_dir():
                return probe

    if allowed_build_roots and candidates:
        return Path(allowed_build_roots[0]) / candidates[0]
    raise OfflineBundleError("uv_venv 离线包缺少受控插件包路径")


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
    wheelhouse_exporter: Callable[
        [Path, Path, TargetArch, Path, Callable[[], bool]], list[BundleDiskFileSpec]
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
            candidate_pkg = _resolve_runner_uv_package_dir(
                plan,
                allowed_build_roots=allowed_build_roots,
            )
            try:
                validated_uv = validate_uv_package_source(
                    candidate_pkg,
                    source_tier="official",
                    allowed_roots=allowed_build_roots,
                )
            except UvPluginError as exc:
                raise OfflineBundleError(str(exc)) from exc

            if (
                validated_uv.manifest.resource.device in {"cpu", "cuda"}
                and validated_uv.manifest.resource.device != device
            ):
                raise OfflineBundleError(
                    f"uv 插件包声明设备为 {validated_uv.manifest.resource.device}，与请求设备 {device} 不一致"
                )
            assert validated_uv.manifest.entrypoint is not None
            plan["uv_entrypoint"] = list(validated_uv.manifest.entrypoint)
            plan["uv_lockfile_name"] = validated_uv.lockfile_path.name
            plan["uv_lockfile_sha256"] = validated_uv.lockfile_sha256
            search_roots.insert(0, validated_uv.package_dir / "data")
            search_roots.insert(0, validated_uv.package_dir)

            excluded_pkg_relpaths: set[str] = set()
            for w_group in (
                plan.get("redistributable_weights") or [],
                plan.get("restricted_weights") or [],
            ):
                for w_item in w_group:
                    if isinstance(w_item, Mapping) and w_item.get("path"):
                        w_rel = validate_bundle_relpath(str(w_item["path"]))
                        excluded_pkg_relpaths.add(w_rel)
                        excluded_pkg_relpaths.add(f"data/{w_rel}")

            _report(
                "exporting_artifacts",
                25,
                f"正在归档已核验的 uv 插件包与锁文件（{validated_uv.lockfile_path.name}）",
            )
            pkg_specs = _stage_clean_uv_package_tree(
                validated_uv.package_dir,
                work_dir / "package",
                plugin_license=plugin_license,
                excluded_relpaths=frozenset(excluded_pkg_relpaths),
                cancel_check=_check_cancelled,
            )
            artifact_specs.extend(pkg_specs)

            _report(
                "exporting_artifacts",
                45,
                f"正在为目标架构 linux/{target_arch} 准备离线 wheelhouse（wheels/）",
            )
            if wheelhouse_exporter is not None:
                wheel_specs = wheelhouse_exporter(
                    validated_uv.package_dir,
                    validated_uv.lockfile_path,
                    target_arch,
                    work_dir / "wheels",
                    _check_cancelled,
                )
            else:
                wheel_specs = _export_uv_wheelhouse(
                    package_dir=validated_uv.package_dir,
                    lockfile_path=validated_uv.lockfile_path,
                    target_arch=target_arch,
                    dest_wheels_dir=work_dir / "wheels",
                    plugin_license=plugin_license,
                    python_requirement=(
                        str(plan["python_requirement"])
                        if plan.get("python_requirement")
                        else None
                    ),
                    wheel_search_dirs=wheel_search_dirs,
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
            state_root=getattr(runner, "state_root", None),
            artifact_cache=getattr(runner, "artifact_cache", None),
            caller_auth_scopes=list(claimed.get("caller_auth_scopes") or ()),
            accepted_licenses=list(claimed.get("accepted_licenses") or ()),
        )
    except BundleExportCancelledError:
        return None
