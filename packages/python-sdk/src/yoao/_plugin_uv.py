"""Isolated uv virtual-environment inference plugin lifecycle and OS process guards."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import time
from typing import Any
from uuid import UUID

from yoao_inference_contract.plugin import (
    PluginImageManifest,
    PluginManifest,
    PluginProcessLaunchReceipt,
    PluginResourceBinding,
)

_SHELL_EXECUTABLES = frozenset({"sh", "bash", "dash", "ash", "zsh", "ksh", "fish"})
_LOCK_MARKER_FILENAME = ".yoao-lock-sha256"
_LOG_REDACT_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE), r"\1[REDACTED]"),
    (re.compile(r"(postgresql(?:\+\w+)?://[^:\s]+:)[^@\s]+(@)"), r"\1[REDACTED]\2"),
    (re.compile(r"(redis://:?)[^@\s]+(@)"), r"\1[REDACTED]\2"),
    (
        re.compile(
            r"((?:AUTH_TOKEN|API_KEY|SECRET_KEY|PASSWORD)\s*=\s*)[^\s\"']+",
            re.IGNORECASE,
        ),
        r"\1[REDACTED]",
    ),
)


class UvPluginError(RuntimeError):
    pass


class UvProcessIdentityMismatch(UvPluginError):
    pass


class UvEntrypointDriftError(UvPluginError):
    pass


@dataclass(frozen=True)
class ValidatedUvPackage:
    package_dir: Path
    manifest: PluginManifest
    lockfile_path: Path
    lockfile_sha256: str
    entrypoint_sha256: str


@dataclass(frozen=True)
class UvProcessIdentity:
    pid: int
    pgid: int
    start_ticks: str
    host_boot_id: str | None
    python_executable: str
    venv_path: str


def read_host_boot_id() -> str | None:
    boot_id_path = Path("/proc/sys/kernel/random/boot_id")
    if not boot_id_path.is_file():
        return None
    try:
        text = boot_id_path.read_text(encoding="utf-8").strip()
        return text or None
    except OSError:
        return None


def read_proc_start_ticks(pid: int) -> str | None:
    if pid < 1:
        return None
    try:
        os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        pass
    except PermissionError:
        pass
    stat_path = Path(f"/proc/{pid}/stat")
    if stat_path.is_file():
        try:
            content = stat_path.read_text(encoding="utf-8")
            rparen = content.rfind(")")
            if rparen == -1:
                return None
            fields = content[rparen + 2 :].split()
            if not fields or fields[0] == "Z":
                return None
            if len(fields) > 19:
                return fields[19]
        except OSError:
            return None
    try:
        os.kill(pid, 0)
        return "alive"
    except ProcessLookupError:
        return None
    except PermissionError:
        return "alive"


def read_proc_cmdline(pid: int) -> list[str]:
    cmdline_path = Path(f"/proc/{pid}/cmdline")
    if not cmdline_path.is_file():
        return []
    try:
        raw = cmdline_path.read_bytes()
        return [
            part.decode("utf-8", errors="replace")
            for part in raw.split(b"\x00")
            if part
        ]
    except OSError:
        return []


def find_process_group_members(pgid: int) -> list[int]:
    if pgid < 1:
        return []
    proc_root = Path("/proc")
    if not proc_root.is_dir():
        return []
    members: list[int] = []
    for entry in proc_root.iterdir():
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        try:
            content = (entry / "stat").read_text(encoding="utf-8")
            rparen = content.rfind(")")
            if rparen == -1:
                continue
            fields = content[rparen + 2 :].split()
            if len(fields) > 2 and fields[0] != "Z" and int(fields[2]) == pgid:
                members.append(pid)
        except (OSError, ValueError):
            continue
    return members


def _check_non_root_runtime() -> None:
    if os.geteuid() == 0:
        raise UvPluginError("uv_venv 插件必须以非 root 受限用户身份运行")


def _compute_entrypoint_sha256(package_dir: Path, entrypoint: Sequence[str]) -> str:
    hasher = hashlib.sha256()
    hasher.update(json.dumps(list(entrypoint), separators=(",", ":")).encode("utf-8"))
    resolved_root = package_dir.resolve()
    for token in entrypoint:
        if token.startswith("-"):
            continue
        candidate = (resolved_root / token).resolve()
        if candidate.is_file() and (
            candidate == resolved_root or resolved_root in candidate.parents
        ):
            hasher.update(b"\x00")
            hasher.update(str(candidate.relative_to(resolved_root)).encode("utf-8"))
            hasher.update(b"\x00")
            hasher.update(candidate.read_bytes())
    return hasher.hexdigest()


def _validate_entrypoint_argv(package_dir: Path, entrypoint: Sequence[str]) -> None:
    if not entrypoint:
        raise UvPluginError("uv_venv 插件必须声明非空启动入口 entrypoint")
    exe = Path(entrypoint[0]).name.lower()
    if exe in _SHELL_EXECUTABLES:
        raise UvPluginError(f"uv_venv 启动入口禁止使用 shell：{entrypoint[0]}")
    if any(arg in {"-c", "-e", "--eval"} for arg in entrypoint[1:]):
        raise UvPluginError("uv_venv 启动入口禁止内联脚本执行参数")
    resolved_root = package_dir.resolve()
    for token in entrypoint:
        if "\x00" in token or "\n" in token or "\r" in token:
            raise UvPluginError("uv_venv 启动入口包含非法控制字符")
        if token.startswith("/") and not token.startswith(str(resolved_root)):
            raise UvPluginError("uv_venv 启动入口路径禁止指向包目录之外的绝对路径")
        if ".." in Path(token).parts:
            raise UvPluginError("uv_venv 启动入口禁止包含父目录遍历 ..")


def validate_uv_package_source(
    package_dir: Path,
    *,
    source_tier: str,
) -> ValidatedUvPackage:
    if source_tier != "official":
        raise UvPluginError(
            "uv 独立环境仅隔离依赖而不隔离不可信代码，仅允许安装受信任的官方插件包"
        )
    abs_dir = package_dir.absolute()
    try:
        st = abs_dir.lstat()
    except OSError as exc:
        raise UvPluginError(f"插件包目录不存在：{abs_dir}") from exc
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise UvPluginError(f"插件包路径必须为非符号链接目录：{abs_dir}")

    lockfile_path: Path | None = None
    for candidate_name in ("uv.lock", "requirements.lock"):
        candidate = abs_dir / candidate_name
        if candidate.exists():
            cst = candidate.lstat()
            if stat.S_ISLNK(cst.st_mode) or not stat.S_ISREG(cst.st_mode):
                raise UvPluginError(f"依赖锁文件必须为普通文件：{candidate}")
            lockfile_path = candidate
            break
    if lockfile_path is None:
        raise UvPluginError(
            "插件包缺少锁定依赖文件（需要 uv.lock 或 requirements.lock）"
        )
    lockfile_sha256 = hashlib.sha256(lockfile_path.read_bytes()).hexdigest()

    manifest_path: Path | None = None
    for candidate_name in ("yoao-plugin.json", "plugin-manifest.json"):
        candidate = abs_dir / candidate_name
        if candidate.is_file() and not candidate.is_symlink():
            manifest_path = candidate
            break
    if manifest_path is None:
        raise UvPluginError("插件包缺少清单文件（需要 yoao-plugin.json）")
    try:
        raw_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise UvPluginError(f"无法解析插件清单 JSON：{exc}") from exc
    if not isinstance(raw_manifest, dict):
        raise UvPluginError("插件清单必须为 JSON 对象")

    manifest_payload = {
        **raw_manifest,
        "execution_mode": "uv_venv",
        "lockfile_sha256": lockfile_sha256,
    }
    manifest_payload.pop("artifact", None)
    try:
        image_manifest = PluginImageManifest.model_validate(manifest_payload)
        manifest = PluginManifest.model_validate(
            {**image_manifest.model_dump(mode="python"), "artifact": None}
        )
    except Exception as exc:
        raise UvPluginError(f"uv_venv 插件清单校验失败：{exc}") from exc

    assert manifest.entrypoint is not None
    _validate_entrypoint_argv(abs_dir, manifest.entrypoint)
    entrypoint_sha256 = _compute_entrypoint_sha256(abs_dir, manifest.entrypoint)
    return ValidatedUvPackage(
        package_dir=abs_dir,
        manifest=manifest,
        lockfile_path=lockfile_path,
        lockfile_sha256=lockfile_sha256,
        entrypoint_sha256=entrypoint_sha256,
    )


def verify_entrypoint_unchanged(
    package_dir: Path,
    entrypoint: Sequence[str],
    expected_sha256: str,
) -> None:
    _validate_entrypoint_argv(package_dir, entrypoint)
    actual = _compute_entrypoint_sha256(package_dir, entrypoint)
    if actual != expected_sha256:
        raise UvEntrypointDriftError(
            f"uv_venv 启动入口已漂移（期望 {expected_sha256[:12]}，实际 {actual[:12]}），拒绝启动"
        )


def venv_python_path(venv_dir: Path) -> Path:
    return venv_dir / "bin" / "python"


def ensure_isolated_venv(
    venv_dir: Path,
    package_dir: Path,
    lockfile_path: Path,
    lockfile_sha256: str,
    *,
    uv_bin: str | None = None,
    run_fn: Any = subprocess.run,
) -> tuple[Path, bool]:
    _check_non_root_runtime()
    marker = venv_dir / _LOCK_MARKER_FILENAME
    py_exe = venv_python_path(venv_dir)
    if (
        venv_dir.is_dir()
        and py_exe.is_file()
        and marker.is_file()
        and marker.read_text(encoding="utf-8").strip() == lockfile_sha256
    ):
        return py_exe, False

    resolved_uv = uv_bin or shutil.which("uv")
    if not resolved_uv:
        raise UvPluginError("当前主机未安装 uv，无法创建独立 Python 虚拟环境")

    staging_dir = venv_dir.parent / f".{venv_dir.name}.staging-{os.getpid()}"
    if staging_dir.exists():
        shutil.rmtree(staging_dir, ignore_errors=True)
    clean_env = {
        k: v
        for k, v in os.environ.items()
        if k not in {"PYTHONPATH", "PYTHONHOME", "VIRTUAL_ENV", "CONDA_PREFIX"}
    }
    clean_env["UV_PROJECT_ENVIRONMENT"] = str(staging_dir)

    try:
        create_proc = run_fn(
            [resolved_uv, "venv", "--no-project", str(staging_dir)],
            capture_output=True,
            text=True,
            env=clean_env,
            timeout=120,
            check=False,
        )
        if create_proc.returncode != 0:
            raise UvPluginError(
                f"创建独立 uv 虚拟环境失败：{(create_proc.stderr or create_proc.stdout or '').strip()[-300:]}"
            )

        staging_python = venv_python_path(staging_dir)
        if (
            lockfile_path.name == "uv.lock"
            and (package_dir / "pyproject.toml").is_file()
        ):
            install_cmd = [
                resolved_uv,
                "sync",
                "--frozen",
                "--no-dev",
                "--project",
                str(package_dir),
            ]
        else:
            install_cmd = [
                resolved_uv,
                "pip",
                "install",
                "--python",
                str(staging_python),
                "-r",
                str(lockfile_path),
            ]
        install_proc = run_fn(
            install_cmd,
            cwd=str(package_dir),
            capture_output=True,
            text=True,
            env=clean_env,
            timeout=600,
            check=False,
        )
        if install_proc.returncode != 0:
            raise UvPluginError(
                f"安装锁定依赖失败：{(install_proc.stderr or install_proc.stdout or '').strip()[-400:]}"
            )

        (staging_dir / _LOCK_MARKER_FILENAME).write_text(
            lockfile_sha256 + "\n", encoding="utf-8"
        )
        if venv_dir.exists():
            backup_dir = venv_dir.parent / f".{venv_dir.name}.old-{os.getpid()}"
            if backup_dir.exists():
                shutil.rmtree(backup_dir, ignore_errors=True)
            os.replace(venv_dir, backup_dir)
            try:
                os.replace(staging_dir, venv_dir)
            except OSError:
                os.replace(backup_dir, venv_dir)
                raise
            shutil.rmtree(backup_dir, ignore_errors=True)
        else:
            os.replace(staging_dir, venv_dir)
    except Exception:
        shutil.rmtree(staging_dir, ignore_errors=True)
        raise

    return venv_python_path(venv_dir), True


def _build_command_for_venv(
    py_exe: Path,
    venv_dir: Path,
    entrypoint: Sequence[str],
    *,
    host_port: int,
) -> list[str]:
    first = entrypoint[0]
    rest = list(entrypoint[1:])
    if first in {"python", "python3"}:
        argv = [str(py_exe), *rest]
    else:
        venv_bin = venv_dir / "bin" / first
        argv = [str(venv_bin) if venv_bin.is_file() else first, *rest]
    if "--port" not in argv:
        argv.extend(["--port", str(host_port)])
    return argv


def spawn_uv_plugin_process(
    *,
    installation_id: UUID,
    registry_id: UUID,
    package_dir: Path,
    venv_dir: Path,
    state_dir: Path,
    entrypoint: Sequence[str],
    lockfile_sha256: str,
    entrypoint_sha256: str,
    host_port: int,
    auth_token: str,
    resource: PluginResourceBinding,
    gpu_verify_keyring: Mapping[str, str] | None = None,
    popen_fn: Any = subprocess.Popen,
) -> tuple[PluginProcessLaunchReceipt, str | None]:
    _check_non_root_runtime()
    verify_entrypoint_unchanged(package_dir, entrypoint, entrypoint_sha256)
    py_exe = venv_python_path(venv_dir)
    if not py_exe.is_file():
        raise UvPluginError(f"独立虚拟环境缺少 Python 解释器：{py_exe}")

    data_dir = state_dir / "data"
    logs_dir = state_dir / "logs"
    data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    logs_dir.mkdir(mode=0o700, parents=True, exist_ok=True)

    token_file = data_dir / "token"
    fd = os.open(token_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(auth_token)

    env: dict[str, str] = {
        "PATH": f"{venv_dir / 'bin'}:/usr/local/bin:/usr/bin:/bin",
        "HOME": str(data_dir),
        "VIRTUAL_ENV": str(venv_dir),
        "PYTHONNOUSERSITE": "1",
        "YOAO_PLUGIN_DATA_DIR": str(data_dir),
        "YOAO_PLUGIN_AUTH_TOKEN_FILE": str(token_file),
        "YOAO_PLUGIN_REGISTRY_ID": str(registry_id),
        "YOAO_PLUGIN_INSTALLATION_ID": str(installation_id),
        "YOAO_PLUGIN_HOST": "127.0.0.1",
        "YOAO_PLUGIN_PORT": str(host_port),
    }
    if resource.physical_gpu_uuid:
        env["CUDA_VISIBLE_DEVICES"] = resource.physical_gpu_uuid
        env["YOAO_GPU_RESOURCE_ID"] = resource.gpu_resource_id or ""
        env["YOAO_PHYSICAL_GPU_UUID"] = resource.physical_gpu_uuid
        if gpu_verify_keyring:
            kr_path = data_dir / "gpu-keyring.json"
            kfd = os.open(kr_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(kfd, "w", encoding="utf-8") as kh:
                json.dump(dict(gpu_verify_keyring), kh)
            env["YOAO_GPU_VERIFY_KEYRING_FILE"] = str(kr_path)
    else:
        env["CUDA_VISIBLE_DEVICES"] = ""

    argv = _build_command_for_venv(py_exe, venv_dir, entrypoint, host_port=host_port)
    log_path = logs_dir / "plugin.log"
    log_fd = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    try:
        log_handle = os.fdopen(log_fd, "ab")
    except Exception:
        os.close(log_fd)
        raise

    try:
        proc = popen_fn(
            argv,
            cwd=str(package_dir),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log_handle,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            close_fds=True,
        )
    finally:
        log_handle.close()

    pid = int(proc.pid)
    try:
        pgid = os.getpgid(pid)
    except OSError:
        pgid = pid
    start_ticks = read_proc_start_ticks(pid)
    if not start_ticks:
        raise UvPluginError("uv_venv 插件进程启动后立即退出，无法记录进程身份")

    receipt = PluginProcessLaunchReceipt(
        installation_id=installation_id,
        registry_id=registry_id,
        pid=pid,
        pgid=pgid,
        start_ticks=start_ticks,
        python_executable=str(py_exe),
        venv_path=str(venv_dir),
        lockfile_sha256=lockfile_sha256,
        entrypoint_sha256=entrypoint_sha256,
        resource=resource,
    )
    return receipt, read_host_boot_id()


def verify_process_identity(
    *,
    pid: int,
    pgid: int,
    expected_start_ticks: str,
    expected_venv_path: str,
    expected_host_boot_id: str | None = None,
) -> tuple[bool, str]:
    current_boot = read_host_boot_id()
    if expected_host_boot_id and current_boot and expected_host_boot_id != current_boot:
        return False, "host_rebooted"
    actual_ticks = read_proc_start_ticks(pid)
    if actual_ticks is None:
        return False, "exited"
    if expected_start_ticks != "alive" and actual_ticks != expected_start_ticks:
        return False, "pid_reused"
    try:
        actual_pgid = os.getpgid(pid)
    except ProcessLookupError:
        return False, "exited"
    except PermissionError:
        return False, "permission_denied"
    if actual_pgid != pgid:
        return False, "pgid_mismatch"
    cmdline = read_proc_cmdline(pid)
    if cmdline and expected_venv_path:
        joined = " ".join(cmdline)
        if expected_venv_path not in joined:
            return False, "cmdline_mismatch"
    return True, "running"


def stop_uv_plugin_process(
    *,
    pid: int,
    pgid: int,
    expected_start_ticks: str,
    expected_venv_path: str,
    expected_host_boot_id: str | None = None,
    timeout: float = 10.0,
) -> str:
    alive, reason = verify_process_identity(
        pid=pid,
        pgid=pgid,
        expected_start_ticks=expected_start_ticks,
        expected_venv_path=expected_venv_path,
        expected_host_boot_id=expected_host_boot_id,
    )
    if not alive:
        if reason in {"exited", "host_rebooted"}:
            return reason
        raise UvProcessIdentityMismatch(
            f"受管进程身份核验失败（{reason}），已拒绝向 PID={pid}/PGID={pgid} 发送信号以免误杀无关程序"
        )

    try:
        os.killpg(pgid, signal.SIGTERM)
    except ProcessLookupError:
        return "exited"
    except PermissionError as exc:
        raise UvPluginError(f"权限不足，无法终止进程组 PGID={pgid}") from exc

    deadline = time.monotonic() + max(timeout, 0.2)
    while time.monotonic() < deadline:
        remaining = find_process_group_members(pgid)
        if not remaining and read_proc_start_ticks(pid) != expected_start_ticks:
            return "stopped"
        time.sleep(0.1)

    try:
        os.killpg(pgid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    except PermissionError as exc:
        raise UvPluginError(f"权限不足，无法强制结束残留进程组 PGID={pgid}") from exc

    kill_deadline = time.monotonic() + 3.0
    while time.monotonic() < kill_deadline:
        remaining = find_process_group_members(pgid)
        if not remaining and read_proc_start_ticks(pid) != expected_start_ticks:
            return "killed"
        time.sleep(0.1)

    lingering = find_process_group_members(pgid)
    if lingering:
        raise UvPluginError(
            f"进程组 PGID={pgid} 仍有残留子进程 {lingering}，请人工核查"
        )
    return "killed"


def read_uv_plugin_logs(
    state_dir: Path,
    *,
    tail: int = 120,
    secret_tokens: Sequence[str] = (),
) -> list[str]:
    log_path = state_dir / "logs" / "plugin.log"
    if not log_path.is_file():
        return []
    lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
    result: list[str] = []
    for line in lines[-tail:]:
        if not line.strip():
            continue
        cleaned = line
        for token in secret_tokens:
            if token and len(token) >= 6:
                cleaned = cleaned.replace(token, "[REDACTED]")
        for pattern, repl in _LOG_REDACT_PATTERNS:
            cleaned = pattern.sub(repl, cleaned)
        result.append(cleaned)
    return result
