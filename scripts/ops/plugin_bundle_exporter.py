#!/usr/bin/env python3
"""Authorized Runner-side offline plugin bundle builder and chunked disk uploader.

Integration wiring note for ``integrator-3`` in ``scripts/ops/plugin-deployer-runner.py``
(inside ``PluginDeployerRunner.poll_once`` right after ``if claimed is None:``):

    if claimed is None:
        from plugin_bundle_exporter import poll_and_execute_bundle_export_once
        return poll_and_execute_bundle_export_once(self)
"""

from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping, Sequence
import email.parser
import os
from pathlib import Path
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import tomllib
from typing import Any, Protocol
import zipfile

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
    normalize_oci_architecture,
    stream_hash_and_scan_file,
    validate_bundle_relpath,
    write_offline_bundle_tar_gz_to_path,
)
from yoao._plugin_uv import UvPluginError, validate_uv_package_source  # noqa: E402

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
    }
)
_PIP_PLATFORM_BY_ARCH: dict[TargetArch, tuple[str, ...]] = {
    "amd64": ("manylinux2014_x86_64", "manylinux_2_28_x86_64", "linux_x86_64"),
    "arm64": ("manylinux2014_aarch64", "manylinux_2_28_aarch64", "linux_aarch64"),
}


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

        return httpx.Client(
            base_url=self.api_url,
            headers={"Authorization": f"Bearer {self.api_token}"},
            timeout=self.timeout,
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


def _export_uv_wheelhouse(
    *,
    package_dir: Path,
    lockfile_path: Path,
    target_arch: TargetArch,
    dest_wheels_dir: Path,
    plugin_license: str,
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
    project_deps: list[str] = []
    if pyproject_path.is_file() and not pyproject_path.is_symlink():
        try:
            pyproj = tomllib.loads(pyproject_path.read_text(encoding="utf-8"))
            has_build_system = isinstance(pyproj.get("build-system"), Mapping)
            raw_deps = (pyproj.get("project") or {}).get("dependencies") or []
            if isinstance(raw_deps, list):
                project_deps = [str(d).strip() for d in raw_deps if str(d).strip()]
        except (OSError, ValueError):
            pass

    if not list(dest_wheels_dir.glob("*.whl")):
        req_export_path = dest_wheels_dir / "requirements.offline.txt"
        if lockfile_path.name == "uv.lock" and pyproject_path.is_file():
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
                    str(req_export_path),
                ],
                cancel_check=cancel_check,
                cwd=package_dir,
                env=clean_env,
                timeout_seconds=120.0,
                failure_label="从 uv.lock 导出锁定离线依赖清单",
            )
        else:
            shutil.copy2(lockfile_path, req_export_path, follow_symlinks=False)

        req_lines = [
            line.strip()
            for line in req_export_path.read_text(encoding="utf-8").splitlines()
            if line.strip() and not line.strip().startswith("#")
        ]
        if req_lines or project_deps:
            pip_cmd = [
                sys.executable,
                "-m",
                "pip",
                "download",
                "--only-binary=:all:",
                "--dest",
                str(dest_wheels_dir),
                "-r",
                str(req_export_path),
            ]
            for plat in _PIP_PLATFORM_BY_ARCH[target_arch]:
                pip_cmd.extend(["--platform", plat])
            _run_cancellable_command(
                pip_cmd,
                cancel_check=cancel_check,
                cwd=package_dir,
                env=clean_env,
                timeout_seconds=600.0,
                failure_label=f"下载目标架构 {target_arch} 离线 wheelhouse",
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
            if built_wheels:
                with req_export_path.open("a", encoding="utf-8") as req_fh:
                    for whl_name in built_wheels:
                        req_fh.write(f"./{whl_name}\n")
        elif not req_lines and not list(dest_wheels_dir.glob("*.whl")):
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


def _locate_redistributable_weights(
    plan: Mapping[str, Any],
    *,
    weight_search_roots: Sequence[Path],
    explicit_weight_files: Mapping[str, Path] | None = None,
) -> list[BundleWeightSpec]:
    resolved_weights: list[BundleWeightSpec] = []
    explicit_map = dict(explicit_weight_files or {})

    for entry in plan.get("redistributable_weights") or []:
        rel = validate_bundle_relpath(str(entry["path"]))
        found: Path | None = explicit_map.get(rel)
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
                sha256=entry.get("sha256"),
                size_bytes=entry.get("size_bytes"),
                license=str(
                    entry.get("license") or plan.get("plugin_license") or "Apache-2.0"
                ),
                redistributable=True,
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
            raw_source = plan.get("resolved_uv_source_path") or plan.get(
                "uv_package_dir"
            )
            if not raw_source:
                raise OfflineBundleError("uv_venv 离线包缺少受控插件包路径")
            candidate_pkg = Path(str(raw_source))
            if not candidate_pkg.is_absolute():
                for root in allowed_build_roots:
                    probe = Path(root) / candidate_pkg
                    if probe.is_dir():
                        candidate_pkg = probe
                        break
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

            _report(
                "exporting_artifacts",
                25,
                f"正在归档已核验的 uv 插件包与锁文件（{validated_uv.lockfile_path.name}）",
            )
            pkg_specs = _stage_clean_uv_package_tree(
                validated_uv.package_dir,
                work_dir / "package",
                plugin_license=plugin_license,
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
                    wheel_search_dirs=wheel_search_dirs,
                    cancel_check=_check_cancelled,
                )
            artifact_specs.extend(wheel_specs)
        else:
            raise OfflineBundleError(f"不支持的离线导出模式：{execution_mode}")

        weight_specs = _locate_redistributable_weights(
            plan,
            weight_search_roots=search_roots,
            explicit_weight_files=explicit_weight_files,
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
    if (
        getattr(runner, "store", None) is not None
        and getattr(getattr(runner, "transport", None), "transport_kind", "local")
        == "local"
    ):
        export_store = OfflineBundleExportStore(runner.store.directory)
        transport = LocalBundleExportTransport(export_store)
    else:
        api_token = getattr(runner, "api_token", None) or ""
        if not api_token:
            return None
        transport = HttpBundleExportTransport(runner.api_url, api_token)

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
        )
    except BundleExportCancelledError:
        return None
