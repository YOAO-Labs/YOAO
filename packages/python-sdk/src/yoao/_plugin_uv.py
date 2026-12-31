"""Isolated uv virtual-environment inference plugin lifecycle and OS process guards."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys
import time
from typing import Any
from uuid import UUID

from yoao._plugin_uv_source import (
    GitPluginSource as GitPluginSource,
    UvPluginError,
    _build_command_for_venv,
    _compute_entrypoint_sha256,
    _is_redirect,
    _regular_file,
    _source_root,
    _validate_device_extras,
    _validate_entrypoint_argv,
    compute_source_tree_sha256 as compute_source_tree_sha256,
    ensure_isolated_venv as ensure_isolated_venv,
    is_source_tree_input as is_source_tree_input,
    linux_sandbox_uv_command,
    materialize_git_source_snapshot as materialize_git_source_snapshot,
    materialize_local_source_snapshot as materialize_local_source_snapshot,
    sandbox_python,
    update_source_tree_digest as update_source_tree_digest,
    validate_git_location as validate_git_location,
    validate_git_source as validate_git_source,
    validate_package_within_allowed_roots,
    validate_uv_lockfile_freshness,
    venv_python_path,
)
from yoao.plugin_artifact_cache import (
    CleanupReport,
    DownloadOpener,
    MaterializedWeight,
    PluginArtifactCache,
    TargetArtifactSpec,
    TargetMachineSpec,
    WeightArtifactSpec,
    select_target_artifact,
)
from yoao.contracts.inference.macos_sandbox import (
    safe_macos_runtime_ro_paths,
    wrap_macos_strict_allowlist,
)
from yoao.contracts.inference.os_primitives import (
    host_boot_id as _native_host_boot_id,
    is_unix_root,
    is_valid_start_ticks as _is_valid_start_ticks,
    list_processes as _os_list_processes,
    process_cmdline as _os_process_cmdline,
    process_env_var as _os_process_env_var,
    process_identity as _os_process_identity,
    terminate_process_group,
)
from yoao.contracts.inference.plugin import (
    InferenceExtensionManifestV1,
    PluginManifest,
    PluginProcessLaunchReceipt,
    PluginResourceBinding,
)
from yoao.contracts.plugin.assets import (
    MAX_PLUGIN_ICON_BYTES,
    validate_plugin_icon_path,
)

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
    weights: tuple[WeightArtifactSpec, ...] = ()
    selected_target: TargetArtifactSpec | None = None
    python_requirement: str | None = None
    declared_execution_mode: str | None = None
    icon_path: Path | None = None
    selected_extras: tuple[str, ...] = ()
    system_dependencies: tuple[str, ...] = ()


@dataclass(frozen=True)
class UvProcessIdentity:
    pid: int
    pgid: int | None
    start_ticks: str | None
    host_boot_id: str | None
    python_executable: str
    venv_path: str
    launch_generation: int = 1


def read_host_boot_id() -> str | None:
    return _native_host_boot_id()


def _reap_zombie_child(pid: int) -> None:
    if os.name != "posix" or pid < 1:
        return
    try:
        os.waitpid(pid, os.WNOHANG)
    except (ChildProcessError, PermissionError, OSError):
        pass


def read_proc_start_ticks(pid: int) -> str | None:
    """Read process creation timestamp/start ticks cross-platform; return None when unavailable."""
    if pid < 1:
        return None
    _reap_zombie_child(pid)
    ident = _os_process_identity(pid)
    if not ident.get("alive"):
        return None
    ticks = ident.get("start_ticks")
    return str(ticks) if ticks is not None and str(ticks) else None


def is_pid_alive(pid: int) -> bool:
    """Check whether pid currently refers to a live, non-zombie OS process."""
    if pid < 1:
        return False
    _reap_zombie_child(pid)
    return bool(_os_process_identity(pid).get("alive"))


def read_proc_cmdline(pid: int) -> list[str]:
    if pid < 1:
        return []
    return _os_process_cmdline(pid)


def _scan_proc_table() -> list[tuple[int, int, int]]:
    """Return active (pid, ppid, pgrp) tuples cross-platform excluding zombies."""
    return _os_list_processes()


def find_process_group_members(pgid: int) -> list[int]:
    if pgid < 1:
        return []
    return sorted(pid for pid, _ppid, pgrp in _scan_proc_table() if pgrp == pgid)


def find_process_tree_members(root_pid: int, pgid: int | None = None) -> list[int]:
    """Find all live processes in pgid plus transitive descendants of root_pid/pgid."""
    rows = _scan_proc_table()
    if not rows:
        if root_pid >= 1 and not Path("/proc").is_dir() and is_pid_alive(root_pid):
            return [root_pid]
        return []
    children_by_ppid: dict[int, list[int]] = {}
    active_pids: set[int] = set()
    seeds: set[int] = set()
    for pid, ppid, pgrp in rows:
        active_pids.add(pid)
        children_by_ppid.setdefault(ppid, []).append(pid)
        if pgid is not None and pgid >= 1 and pgrp == pgid:
            seeds.add(pid)
    if root_pid >= 1:
        if root_pid in active_pids:
            seeds.add(root_pid)
        for direct_child in children_by_ppid.get(root_pid, ()):
            seeds.add(direct_child)
    visited: set[int] = set()
    queue = list(seeds)
    while queue:
        cur = queue.pop()
        if cur in visited:
            continue
        visited.add(cur)
        for child in children_by_ppid.get(cur, ()):
            if child not in visited:
                queue.append(child)
    return sorted(pid for pid in visited if pid in active_pids)


def _check_non_root_runtime() -> None:
    if is_unix_root():
        raise UvPluginError("uv_venv 插件必须以非 root 受限用户身份运行")


def _extract_uv_manifest_weights(
    raw_manifest: Mapping[str, Any],
    selected_target: TargetArtifactSpec | None = None,
) -> tuple[WeightArtifactSpec, ...]:
    if selected_target is not None and selected_target.weights:
        return selected_target.weights
    extension = (
        raw_manifest.get("extension")
        if isinstance(raw_manifest.get("extension"), Mapping)
        else {}
    )
    assets_obj = (
        raw_manifest.get("assets")
        if isinstance(raw_manifest.get("assets"), Mapping)
        else {}
    )
    raw_weights = (
        raw_manifest.get("weights")
        or extension.get("weights")
        or assets_obj.get("weights")
        or assets_obj.get("files")
        or ()
    )
    parsed: list[WeightArtifactSpec] = []
    if isinstance(raw_weights, Sequence) and not isinstance(raw_weights, (str, bytes)):
        for item in raw_weights:
            if isinstance(item, Mapping) and item.get("sha256"):
                parsed.append(WeightArtifactSpec.from_mapping(item))
    return tuple(parsed)


def _project_uv_runtime(
    raw_manifest: Mapping[str, Any],
    lockfile_sha256: str,
    target_machine: TargetMachineSpec | None,
) -> tuple[PluginManifest, TargetArtifactSpec]:
    extension = raw_manifest.get("extension")
    if not isinstance(extension, Mapping) or "execution_mode" not in extension:
        raise ValueError("inference manifest requires extension.execution_mode")
    payload = {k: v for k, v in raw_manifest.items() if k not in {"weights", "assets"}}
    payload["extension"] = {k: v for k, v in extension.items() if k != "weights"}
    layered = InferenceExtensionManifestV1.model_validate(payload)
    targets = [
        rt.model_dump(mode="json")
        for rt in layered.extension.runtime_targets
        if rt.execution_mode == "uv_venv"
    ]
    if target_machine is None:
        if len(targets) != 1:
            raise ValueError("specify a single uv_venv runtime_targets entry")
        selected = TargetArtifactSpec.from_mapping(targets[0])
    else:
        if target_machine.execution_mode not in {None, "uv_venv"}:
            raise ValueError("target execution mode must be uv_venv")
        selected = select_target_artifact(
            targets, target_machine, plugin_id=layered.plugin_id
        )
    _validate_device_extras(selected.device, selected.extras)
    manifest = layered.resolve_runtime_manifest(
        execution_mode="uv_venv",
        os=selected.os,
        arch=selected.arch,
        device=selected.device,
        lockfile_sha256=lockfile_sha256,
    )
    if manifest.weight_plan is not None and _extract_uv_manifest_weights(raw_manifest):
        raise UvPluginError("按需权重清单不能同时指定安装时下载的权重")
    return manifest, selected


def project_uv_manifest(
    raw_manifest: Mapping[str, Any],
    selected_target: TargetArtifactSpec | None,
    lockfile_sha256: str,
    *,
    target_machine: TargetMachineSpec | None = None,
) -> PluginManifest:
    if selected_target is not None:
        target_machine = TargetMachineSpec(
            os=selected_target.os,
            arch=selected_target.arch,
            device=selected_target.device,
            execution_mode=selected_target.execution_mode,
        )
    manifest, _ = _project_uv_runtime(raw_manifest, lockfile_sha256, target_machine)
    return manifest


def _validate_uv_package_icon_file(package_dir: Path, icon_rel: str) -> Path:
    """Validate that a declared manifest.icon exists inside package_dir without symlink escape."""
    canonical = validate_plugin_icon_path(icon_rel)
    assert canonical is not None
    resolved_root = package_dir.resolve()
    cursor = package_dir
    for part in canonical.split("/"):
        cursor = cursor / part
        try:
            st = cursor.lstat()
        except OSError as exc:
            raise UvPluginError(f"插件包缺少清单声明的图标文件：{canonical}") from exc
        if _is_redirect(st):
            raise UvPluginError(f"插件图标路径禁止包含符号链接：{canonical}")
    if not stat.S_ISREG(st.st_mode):
        raise UvPluginError(f"插件图标必须为普通文件：{canonical}")
    resolved_icon = cursor.resolve()
    if resolved_icon != resolved_root and resolved_root not in resolved_icon.parents:
        raise UvPluginError(f"插件图标超出包目录边界：{canonical}")
    if st.st_size < 1 or st.st_size > MAX_PLUGIN_ICON_BYTES:
        raise UvPluginError(
            f"插件图标体积 {st.st_size}B 超出 1..{MAX_PLUGIN_ICON_BYTES}B 限制：{canonical}"
        )
    return resolved_icon


def validate_uv_package_source(
    package_dir: Path,
    *,
    source_tier: str,
    allowed_roots: Sequence[str | Path] | None = None,
    target: TargetMachineSpec | None = None,
    allow_authorized_third_party: bool = False,
) -> ValidatedUvPackage:
    if source_tier != "official" and not allow_authorized_third_party:
        raise UvPluginError(
            "uv 独立环境仅隔离依赖而不隔离不可信代码，仅允许安装受信任的官方或管理员授权源码"
        )
    abs_dir = (
        validate_package_within_allowed_roots(package_dir, allowed_roots)
        if allowed_roots is not None
        else _source_root(package_dir)
    )
    manifest_path = abs_dir / "manifest.json"
    _regular_file(manifest_path)
    try:
        raw_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise UvPluginError(f"无法解析插件清单 JSON：{exc}") from exc
    if not isinstance(raw_manifest, dict):
        raise UvPluginError("插件清单必须为 JSON 对象")
    if raw_manifest.get("manifest_schema") != "yoao-extension-manifest/v1":
        raise UvPluginError(
            "插件清单必须声明 manifest_schema='yoao-extension-manifest/v1'"
        )
    lockfile_path = abs_dir / "uv.lock"
    _regular_file(lockfile_path)
    lockfile_sha256 = hashlib.sha256(lockfile_path.read_bytes()).hexdigest()
    try:
        manifest, selected_target = _project_uv_runtime(
            raw_manifest, lockfile_sha256, target
        )
    except ValueError as exc:
        raise UvPluginError(f"uv_venv 插件清单校验失败：{exc}") from exc
    python_requirement = validate_uv_lockfile_freshness(
        abs_dir,
        lockfile_path,
        required_extras=selected_target.extras,
        expected_version=manifest.version,
    )

    assert manifest.entrypoint is not None
    _validate_entrypoint_argv(abs_dir, manifest.entrypoint)
    entrypoint_sha256 = _compute_entrypoint_sha256(abs_dir, manifest.entrypoint)
    icon_path: Path | None = None
    if manifest.icon is not None:
        icon_path = _validate_uv_package_icon_file(abs_dir, manifest.icon)
    weights = _extract_uv_manifest_weights(raw_manifest, selected_target)
    return ValidatedUvPackage(
        package_dir=abs_dir,
        manifest=manifest,
        lockfile_path=lockfile_path,
        lockfile_sha256=lockfile_sha256,
        entrypoint_sha256=entrypoint_sha256,
        weights=weights,
        selected_target=selected_target,
        python_requirement=python_requirement,
        declared_execution_mode=manifest.execution_mode,
        icon_path=icon_path,
        selected_extras=selected_target.extras,
        system_dependencies=selected_target.system_dependencies,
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


def _sandbox_uv_command(
    argv: list[str], package: Path, venv: Path, data: Path, *, gpu: bool
) -> list[str]:
    if sys.platform != "darwin":
        return linux_sandbox_uv_command(argv, package, venv, data, gpu=gpu)
    python = sandbox_python(package, venv, data)
    ro_paths = [package, venv]
    if not python.is_relative_to(venv):
        ro_paths.extend(safe_macos_runtime_ro_paths(python))
    try:
        return wrap_macos_strict_allowlist(
            argv,
            read_only_paths=ro_paths,
            read_write_paths=[data],
            network="loopback",
            allow_gpu=gpu,
        )
    except RuntimeError as exc:
        raise UvPluginError(
            f"本机 uv 插件需要 macOS Seatbelt 沙箱隔离部署凭据：{exc}"
        ) from None


def spawn_uv_plugin_process(
    *,
    installation_id: UUID,
    registry_id: UUID,
    package_dir: Path,
    venv_dir: Path,
    state_dir: Path,
    entrypoint: Sequence[str],
    lockfile_path: Path,
    lockfile_sha256: str,
    entrypoint_sha256: str,
    host_port: int,
    auth_token: str,
    resource: PluginResourceBinding,
    gpu_verify_keyring: Mapping[str, str] | None = None,
    launch_generation: int = 1,
    plugin_id: str | None = None,
    plugin_version: str | None = None,
    manifest: PluginManifest | None = None,
    source_tree_sha256: str | None = None,
    popen_fn: Any = subprocess.Popen,
) -> tuple[PluginProcessLaunchReceipt, str | None]:
    _check_non_root_runtime()
    if os.name == "nt":
        raise UvPluginError("本机 uv 插件缺少 Windows 凭据隔离，拒绝启动")
    if launch_generation < 1:
        raise UvPluginError("launch_generation 必须为正整数")
    verify_entrypoint_unchanged(package_dir, entrypoint, entrypoint_sha256)
    if lockfile_path != package_dir / "uv.lock":
        marker = venv_dir / ".yoao-lock-sha256"
        if (
            launch_generation <= 1
            or lockfile_path.parent != package_dir
            or lockfile_path.suffix != ".lock"
            or venv_dir.parent != state_dir
            or not marker.is_file()
            or marker.is_symlink()
            or marker.read_text(encoding="utf-8").strip() != lockfile_sha256
        ):
            raise UvPluginError("无法核实存量实例的锁文件与原虚拟环境")
    _regular_file(lockfile_path)
    if hashlib.sha256(lockfile_path.read_bytes()).hexdigest() != lockfile_sha256:
        raise UvPluginError("依赖锁文件 SHA-256 校验失败")
    py_exe = venv_python_path(venv_dir)
    if not py_exe.is_file():
        raise UvPluginError(f"独立虚拟环境缺少 Python 解释器：{py_exe}")

    data_dir = state_dir / "data"
    logs_dir = state_dir / "logs"
    data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    logs_dir.mkdir(mode=0o700, parents=True, exist_ok=True)

    env: dict[str, str] = {
        "PATH": f"{venv_dir / 'bin'}:/usr/local/bin:/usr/bin:/bin",
        "HOME": str(data_dir),
        "TMPDIR": str(data_dir),
        "VIRTUAL_ENV": str(venv_dir),
        "PYTHONNOUSERSITE": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
        "YOAO_PLUGIN_DATA_DIR": str(data_dir),
        "YOAO_PLUGIN_DEVICE": resource.logical_device,
        "YOAO_PLUGIN_REGISTRY_ID": str(registry_id),
        "ROUTE_REGISTRY_ID": str(registry_id),
        "YOAO_PLUGIN_INSTALLATION_ID": str(installation_id),
        "YOAO_PLUGIN_EXECUTION_MODE": "uv_venv",
        "YOAO_PLUGIN_LOCKFILE": lockfile_path.relative_to(package_dir).as_posix(),
        "YOAO_PLUGIN_HOST": "127.0.0.1",
        "YOAO_PLUGIN_PORT": str(host_port),
    }
    if auth_token:
        token_file = data_dir / "token"
        fd = os.open(
            token_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600
        )
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(auth_token)
        env["YOAO_PLUGIN_TOKEN_FILE"] = str(token_file)
    if manifest is not None and manifest.asset_manifest_sha256:
        env["YOAO_PLUGIN_ASSET_MANIFEST_SHA256"] = manifest.asset_manifest_sha256
        env["YOAO_PLUGIN_MANAGED_MODEL_COMPATIBILITY"] = json.dumps(
            [m.model_dump(mode="json") for m in manifest.managed_model_compatibility]
        )
    if plugin_id:
        env["YOAO_PLUGIN_ID"] = plugin_id
    if plugin_version:
        env["YOAO_PLUGIN_VERSION"] = plugin_version
    if resource.physical_gpu_uuid:
        env["CUDA_VISIBLE_DEVICES"] = resource.physical_gpu_uuid
        env["YOAO_GPU_RESOURCE_ID"] = resource.gpu_resource_id or ""
        env["YOAO_PLUGIN_GPU_RESOURCE_ID"] = resource.gpu_resource_id or ""
        env["YOAO_PHYSICAL_GPU_UUID"] = resource.physical_gpu_uuid
        env["YOAO_PLUGIN_GPU_UUID"] = resource.physical_gpu_uuid
        if gpu_verify_keyring:
            kr_path = data_dir / "gpu-keyring.json"
            kfd = os.open(
                kr_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600
            )
            with os.fdopen(kfd, "w", encoding="utf-8") as kh:
                json.dump(dict(gpu_verify_keyring), kh)
            env["YOAO_GPU_VERIFY_KEYRING_FILE"] = str(kr_path)
            env["YOAO_PLUGIN_GPU_KEYRING_FILE"] = str(kr_path)
    else:
        env["NVIDIA_VISIBLE_DEVICES"] = "void"
        env["CUDA_VISIBLE_DEVICES"] = ""

    argv = _build_command_for_venv(py_exe, venv_dir, entrypoint, host_port=host_port)
    argv = _sandbox_uv_command(
        argv, package_dir, venv_dir, data_dir, gpu=bool(resource.physical_gpu_uuid)
    )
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
    pgid: int | None
    try:
        pgid = os.getpgid(pid)
    except OSError:
        pgid = None

    start_ticks = read_proc_start_ticks(pid)
    if Path("/proc").is_dir() or sys.platform == "darwin":
        if start_ticks is None:
            raise UvPluginError("uv_venv 插件进程启动后立即退出，无法记录进程身份")
    elif not is_pid_alive(pid):
        raise UvPluginError("uv_venv 插件进程启动后立即退出，无法记录进程身份")

    receipt = PluginProcessLaunchReceipt(
        installation_id=installation_id,
        registry_id=registry_id,
        pid=pid,
        pgid=pgid,
        start_ticks=start_ticks,
        launch_generation=launch_generation,
        python_executable=str(py_exe),
        venv_path=str(venv_dir),
        entrypoint=list(entrypoint),
        lockfile_sha256=lockfile_sha256,
        entrypoint_sha256=entrypoint_sha256,
        source_tree_sha256=source_tree_sha256,
        resource=resource,
    )
    return receipt, read_host_boot_id()


def verify_process_identity(
    *,
    pid: int,
    pgid: int | None,
    expected_start_ticks: str | None,
    expected_venv_path: str,
    expected_host_boot_id: str | None = None,
    expected_launch_generation: int | None = None,
    active_launch_generation: int | None = None,
) -> tuple[bool, str]:
    if (
        expected_launch_generation is not None
        and active_launch_generation is not None
        and expected_launch_generation != active_launch_generation
    ):
        return False, "stale_generation"
    current_boot = read_host_boot_id()
    if expected_host_boot_id and current_boot and expected_host_boot_id != current_boot:
        return False, "host_rebooted"
    if not _is_valid_start_ticks(expected_start_ticks):
        return False, "missing_start_ticks"
    actual_ticks = read_proc_start_ticks(pid)
    if actual_ticks is None:
        return False, "identity_unavailable" if os.name == "nt" else "exited"
    if actual_ticks != expected_start_ticks:
        return False, "pid_reused"
    if pgid is not None:
        if os.name != "posix":
            return False, "pgid_mismatch"
        try:
            actual_pgid = os.getpgid(pid)
        except ProcessLookupError:
            return False, "exited"
        except PermissionError:
            return False, "permission_denied"
        if actual_pgid != pgid:
            return False, "pgid_mismatch"
    cmdline = read_proc_cmdline(pid)
    if os.name == "nt" and not cmdline and expected_venv_path:
        return False, "identity_unavailable"
    if cmdline and expected_venv_path:
        joined = " ".join(cmdline)
        if expected_venv_path not in joined:
            if not _process_env_matches_venv(pid, expected_venv_path):
                return False, "cmdline_mismatch"
    return True, "running"


def _process_env_matches_venv(pid: int, expected_venv_path: str) -> bool:
    """Fallback for macOS Framework Python launchers that rewrite argv[0] on re-exec."""
    try:
        expected_real = Path(os.path.realpath(expected_venv_path))
    except OSError:
        expected_real = Path(expected_venv_path)
    venv_env = _os_process_env_var(pid, "VIRTUAL_ENV")
    if venv_env:
        try:
            if Path(os.path.realpath(venv_env)) == expected_real:
                return True
        except OSError:
            if venv_env == expected_venv_path:
                return True
    launcher_env = _os_process_env_var(pid, "__PYVENV_LAUNCHER__")
    if launcher_env:
        try:
            if Path(os.path.realpath(launcher_env)).is_relative_to(expected_real):
                return True
        except (OSError, ValueError):
            if launcher_env.startswith(expected_venv_path):
                return True
    return False


def uv_process_group_exited(
    launch: PluginProcessLaunchReceipt, host_boot_id: str | None
) -> bool:
    if (
        os.name != "posix"
        or not host_boot_id
        or read_host_boot_id() != host_boot_id
        or launch.pid <= 1
        or launch.pgid != launch.pid
        or not launch.start_ticks
    ):
        return False
    _reap_zombie_child(launch.pid)
    for probe in (os.kill, os.killpg):
        try:
            probe(launch.pid, 0)
        except ProcessLookupError:
            continue
        except PermissionError:
            return False
        return False
    return True


def _leader_matches_expected(pid: int, expected_start_ticks: str | None) -> bool:
    if Path("/proc").is_dir() or sys.platform == "darwin":
        return (
            expected_start_ticks is not None
            and read_proc_start_ticks(pid) == expected_start_ticks
        )
    return is_pid_alive(pid)


def stop_uv_plugin_process(
    *,
    pid: int,
    pgid: int | None,
    expected_start_ticks: str | None,
    expected_venv_path: str,
    expected_host_boot_id: str | None = None,
    expected_launch_generation: int | None = None,
    active_launch_generation: int | None = None,
    timeout: float = 10.0,
) -> str:
    if os.name == "nt":
        raise UvProcessIdentityMismatch(
            "缺少 Windows Job 归属证明，禁止按 PID 终止插件"
        )
    alive, reason = verify_process_identity(
        pid=pid,
        pgid=pgid,
        expected_start_ticks=expected_start_ticks,
        expected_venv_path=expected_venv_path,
        expected_host_boot_id=expected_host_boot_id,
        expected_launch_generation=expected_launch_generation,
        active_launch_generation=active_launch_generation,
    )
    if not alive:
        if reason == "host_rebooted":
            return "host_rebooted"
        if reason == "exited":
            lingering_group = (
                find_process_group_members(pgid)
                if pgid is not None and pgid >= 1
                else []
            )
            if not lingering_group:
                return "exited"
        else:
            raise UvProcessIdentityMismatch(
                f"受管进程身份核验失败（{reason}），已拒绝向 PID={pid}/PGID={pgid} 发送信号以免误杀无关程序"
            )

    tracked_pids = set(find_process_tree_members(pid, pgid))
    killpg = getattr(os, "killpg", None)
    if pgid is not None and pgid >= 1 and killpg is not None:
        try:
            killpg(pgid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        except PermissionError as exc:
            raise UvPluginError(f"权限不足，无法终止进程组 PGID={pgid}") from exc
    else:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            return "exited"
        except PermissionError as exc:
            raise UvPluginError(f"权限不足，无法终止进程 PID={pid}") from exc

    for member_pid in list(tracked_pids):
        if member_pid == pid and pgid is not None:
            continue
        try:
            member_pgid = os.getpgid(member_pid)
        except OSError:
            continue
        if pgid is None or member_pgid != pgid:
            try:
                os.kill(member_pid, signal.SIGTERM)
            except OSError:
                pass

    deadline = time.monotonic() + max(timeout, 0.2)
    while time.monotonic() < deadline:
        for member_pid in (pid, *tracked_pids):
            _reap_zombie_child(member_pid)
        current_tree = find_process_tree_members(pid, pgid)
        tracked_pids.update(current_tree)
        still_tracked = [p for p in tracked_pids if is_pid_alive(p)]
        if (
            not current_tree
            and not still_tracked
            and not _leader_matches_expected(pid, expected_start_ticks)
        ):
            return "stopped"
        time.sleep(0.05)

    tracked_pids.update(find_process_tree_members(pid, pgid))
    kill_sig = getattr(signal, "SIGKILL", signal.SIGTERM)
    if pgid is not None and pgid >= 1 and killpg is not None:
        try:
            killpg(pgid, kill_sig)
        except ProcessLookupError:
            pass
        except PermissionError as exc:
            raise UvPluginError(
                f"权限不足，无法强制结束残留进程组 PGID={pgid}"
            ) from exc
    elif pgid is not None and pgid >= 1:
        terminate_process_group(pid, pgid=pgid, sig=kill_sig)
    for member_pid in list(tracked_pids):
        if is_pid_alive(member_pid):
            try:
                os.kill(member_pid, kill_sig)
            except ProcessLookupError:
                pass
            except PermissionError as exc:
                raise UvPluginError(
                    f"权限不足，无法强制结束残留子进程 PID={member_pid}"
                ) from exc

    kill_deadline = time.monotonic() + 3.0
    while time.monotonic() < kill_deadline:
        for member_pid in (pid, *tracked_pids):
            _reap_zombie_child(member_pid)
        current_tree = find_process_tree_members(pid, pgid)
        still_tracked = [p for p in tracked_pids if is_pid_alive(p)]
        if (
            not current_tree
            and not still_tracked
            and not _leader_matches_expected(pid, expected_start_ticks)
        ):
            return "killed"
        time.sleep(0.05)

    lingering = sorted(
        {
            *find_process_tree_members(pid, pgid),
            *(p for p in tracked_pids if is_pid_alive(p)),
        }
    )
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


def prepare_uv_package_weights(
    validated: ValidatedUvPackage,
    *,
    state_dir: Path,
    owner_ref: str,
    cache: PluginArtifactCache,
    weights: Sequence[WeightArtifactSpec] | None = None,
    caller_auth_scopes: Sequence[str] = (),
    accepted_licenses: Sequence[str] = (),
    downloader: DownloadOpener | None = None,
    cancel_check: Any = None,
    offline: bool = False,
) -> list[MaterializedWeight]:
    """Ensure and materialize verified shared weights for a uv_venv plugin installation."""
    effective_weights = tuple(weights) if weights is not None else validated.weights
    if not effective_weights:
        return []
    return cache.materialize_weights_for_owner(
        effective_weights,
        target_data_dir=state_dir / "data",
        bundle_data_dir=state_dir / "offline" / "data" if offline else None,
        owner_ref=owner_ref,
        plugin_id=validated.manifest.plugin_id,
        plugin_version=validated.manifest.version,
        caller_auth_scopes=caller_auth_scopes,
        accepted_licenses=accepted_licenses,
        downloader=downloader,
        cancel_check=cancel_check,
        enforce_license_acceptance=True,
        offline=offline,
    )


def release_uv_package_weights(
    cache: PluginArtifactCache,
    *,
    owner_ref: str,
    gc: bool = True,
) -> CleanupReport:
    """Release weight ref-counts owned by a retired uv_venv installation without deleting in-use weights."""
    return cache.release_owner_refs(owner_ref, gc=gc)
