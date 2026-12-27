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
import sys
import time
from typing import Any
from uuid import UUID

from yoao.plugin_artifact_cache import (
    CleanupReport,
    DownloadOpener,
    MaterializedWeight,
    PluginArtifactCache,
    TargetArtifactSpec,
    TargetMachineSpec,
    UnsupportedTargetError,
    WeightArtifactSpec,
    python_version_satisfies,
    select_target_artifact,
)
from yoao_inference_contract.macos_sandbox import (
    safe_macos_runtime_ro_paths,
    wrap_macos_strict_allowlist,
)
from yoao_inference_contract.os_primitives import (
    build_minimal_role_env,
    host_boot_id as _native_host_boot_id,
    is_unix_root,
    is_valid_start_ticks as _is_valid_start_ticks,
    list_processes as _os_list_processes,
    process_cmdline as _os_process_cmdline,
    process_env_var as _os_process_env_var,
    process_identity as _os_process_identity,
    terminate_process_group,
)
from yoao_inference_contract.plugin import (
    InferenceExtensionManifestV1,
    MAX_PLUGIN_ICON_BYTES,
    PluginManifest,
    PluginProcessLaunchReceipt,
    PluginResourceBinding,
    validate_plugin_icon_path,
)

_SHELL_EXECUTABLES = frozenset({"sh", "bash", "dash", "ash", "zsh", "ksh", "fish"})
_LOCK_MARKER_FILENAME = ".yoao-lock-sha256"
_VENV_META_FILENAME = ".yoao-venv-meta.json"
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
    weights: tuple[WeightArtifactSpec, ...] = ()
    selected_target: TargetArtifactSpec | None = None
    python_requirement: str | None = None
    declared_execution_mode: str | None = None
    icon_path: Path | None = None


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


def _is_redirect(info: os.stat_result) -> bool:
    return stat.S_ISLNK(info.st_mode) or (
        os.name == "nt"
        and bool(info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)
    )


def validate_package_within_allowed_roots(
    package_dir: Path,
    allowed_roots: Sequence[str | Path],
) -> Path:
    """Validate package_dir is a non-symlink directory strictly inside non-empty allowed_roots."""
    normalized_inputs: list[Path] = []
    for raw in allowed_roots:
        if isinstance(raw, Path):
            text = str(raw).strip()
        elif isinstance(raw, str):
            text = raw.strip()
        else:
            continue
        if text:
            normalized_inputs.append(Path(text).expanduser())
    if not normalized_inputs:
        raise UvPluginError(
            "未配置受控插件包根目录 allowed_build_roots，禁止任意磁盘路径执行"
        )

    abs_dir = package_dir.expanduser().absolute()
    try:
        pkg_st = abs_dir.lstat()
    except OSError as exc:
        raise UvPluginError(f"插件包目录不存在：{abs_dir}") from exc
    if _is_redirect(pkg_st) or not stat.S_ISDIR(pkg_st.st_mode):
        raise UvPluginError(f"插件包路径必须为非符号链接目录：{abs_dir}")

    valid_roots: list[tuple[Path, Path]] = []
    for root_candidate in normalized_inputs:
        if root_candidate.root and root_candidate.parent == root_candidate:
            raise UvPluginError("受控插件包根目录禁止配置为文件系统根目录 /")
        if not root_candidate.is_absolute():
            raise UvPluginError(f"受控插件包根目录必须为绝对路径：{root_candidate}")
        if root_candidate.exists():
            try:
                rst = root_candidate.lstat()
            except OSError as exc:
                raise UvPluginError(
                    f"无法检查受控插件包根目录：{root_candidate}"
                ) from exc
            if _is_redirect(rst) or not stat.S_ISDIR(rst.st_mode):
                raise UvPluginError(
                    f"受控插件包根目录必须为真实目录（非符号链接）：{root_candidate}"
                )
        resolved_root = root_candidate.resolve()
        if resolved_root.parent == resolved_root:
            raise UvPluginError("受控插件包根目录解析后禁止为文件系统根目录 /")
        valid_roots.append((root_candidate.absolute(), resolved_root))

    resolved_pkg = abs_dir.resolve()
    for root_abs, resolved_root in valid_roots:
        if resolved_pkg != resolved_root and resolved_root not in resolved_pkg.parents:
            continue
        cursor = abs_dir
        symlink_escaped = False
        while True:
            try:
                cst = cursor.lstat()
            except OSError:
                symlink_escaped = True
                break
            if _is_redirect(cst):
                symlink_escaped = True
                break
            if cursor == root_abs or cursor.resolve() == resolved_root:
                break
            if cursor.parent == cursor:
                break
            cursor = cursor.parent
        if not symlink_escaped:
            return resolved_pkg

    roots_display = ", ".join(str(r[1]) for r in valid_roots)
    raise UvPluginError(
        f"插件包目录 {abs_dir} 不在受控包根目录白名单内（允许根目录：{roots_display}）"
    )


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
        if token.startswith("/") and not token.startswith(f"{resolved_root}/"):
            raise UvPluginError("uv_venv 启动入口路径禁止指向包目录之外的绝对路径")
        if ".." in Path(token).parts:
            raise UvPluginError("uv_venv 启动入口禁止包含父目录遍历 ..")
        if not token.startswith("-"):
            raw_target = package_dir / token
            if raw_target.exists() or raw_target.is_symlink():
                if raw_target.is_symlink():
                    raise UvPluginError(
                        f"uv_venv 启动入口禁止引用符号链接文件：{token}"
                    )
                resolved_target = raw_target.resolve()
                if (
                    resolved_target != resolved_root
                    and resolved_root not in resolved_target.parents
                ):
                    raise UvPluginError(f"uv_venv 启动入口文件超出包目录边界：{token}")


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


def project_uv_manifest(
    raw_manifest: Mapping[str, Any],
    selected_target: TargetArtifactSpec | None,
    lockfile_sha256: str,
) -> PluginManifest:
    metadata = {
        "requires_python",
        "python_version",
        "target_artifacts",
        "weights",
        "assets",
    }
    payload = {k: v for k, v in raw_manifest.items() if k not in metadata}
    extension = payload.get("extension")
    if not isinstance(extension, Mapping) or "execution_mode" not in extension:
        raise ValueError("inference manifest requires extension.execution_mode")
    if extension.get("lockfile_sha256") not in (None, lockfile_sha256):
        raise ValueError(
            "extension.lockfile_sha256 does not match the installed lockfile"
        )
    payload["extension"] = {
        key: value
        for key, value in extension.items()
        if key not in metadata and key not in {"lockfile", "lockfile_sha256"}
    }
    layered = InferenceExtensionManifestV1.model_validate(payload)
    if layered.extension.execution_mode != "uv_venv":
        raise ValueError("inference manifest must declare uv_venv execution mode")
    payload = layered._projected_fields()
    if selected_target is not None and selected_target.entrypoint:
        payload["entrypoint"] = list(selected_target.entrypoint)
    payload["execution_mode"] = "uv_venv"
    payload["lockfile_sha256"] = lockfile_sha256
    manifest = PluginManifest.model_validate(payload)
    if manifest.weight_plan is not None and _extract_uv_manifest_weights(
        raw_manifest, selected_target
    ):
        raise UvPluginError("按需权重清单不能同时指定安装时下载的权重")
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
        if stat.S_ISLNK(st.st_mode):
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
) -> ValidatedUvPackage:
    if source_tier != "official":
        raise UvPluginError(
            "uv 独立环境仅隔离依赖而不隔离不可信代码，仅允许安装受信任的官方插件包"
        )
    abs_dir = package_dir.expanduser().absolute()
    try:
        st = abs_dir.lstat()
    except OSError as exc:
        raise UvPluginError(f"插件包目录不存在：{abs_dir}") from exc
    if _is_redirect(st) or not stat.S_ISDIR(st.st_mode):
        raise UvPluginError(f"插件包路径必须为非符号链接目录：{abs_dir}")
    if allowed_roots is not None:
        validate_package_within_allowed_roots(abs_dir, allowed_roots)

    candidate = abs_dir / "manifest.json"
    if not (candidate.exists() or candidate.is_symlink()):
        raise UvPluginError("插件包缺少清单文件（需要 manifest.json）")
    mst = candidate.lstat()
    if stat.S_ISLNK(mst.st_mode) or not stat.S_ISREG(mst.st_mode):
        raise UvPluginError(f"插件清单文件必须为普通文件：{candidate}")
    manifest_path = candidate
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

    extension = (
        raw_manifest.get("extension")
        if isinstance(raw_manifest.get("extension"), Mapping)
        else {}
    )
    plugin_id_hint = str(raw_manifest.get("plugin_id") or "").strip()
    raw_targets = raw_manifest.get("target_artifacts") or extension.get(
        "target_artifacts"
    )
    python_req_raw = (
        raw_manifest.get("requires_python")
        or raw_manifest.get("python_version")
        or extension.get("requires_python")
        or extension.get("python_version")
    )
    python_requirement = (
        str(python_req_raw).strip()
        if isinstance(python_req_raw, str) and python_req_raw.strip()
        else None
    )

    selected_target: TargetArtifactSpec | None = None
    if target is not None:
        effective_target = TargetMachineSpec(
            os=target.os,
            arch=target.arch,
            device=target.device,
            python_version=target.python_version,
            execution_mode=target.execution_mode or "uv_venv",
        ).normalized()
        if (
            isinstance(raw_targets, Sequence)
            and not isinstance(raw_targets, (str, bytes))
            and raw_targets
        ):
            selected_target = select_target_artifact(
                raw_targets,
                effective_target,
                plugin_id=plugin_id_hint,
            )
            if selected_target.python_version:
                python_requirement = selected_target.python_version
        elif python_requirement and not python_version_satisfies(
            effective_target.python_version, python_requirement
        ):
            raise UnsupportedTargetError(
                f"插件 {plugin_id_hint} 要求目标机 Python {python_requirement}，当前目标机为 {effective_target.python_version}。",
                plugin_id=plugin_id_hint,
                target=effective_target,
                supported_targets=[
                    {
                        "os": effective_target.os,
                        "arch": effective_target.arch,
                        "device": effective_target.device,
                        "execution_mode": "uv_venv",
                        "python_version": python_requirement,
                    }
                ],
                reason="unsupported_python_version",
            )

    declared_lock = extension.get("lockfile")
    if selected_target is not None and selected_target.lockfile:
        if declared_lock is not None and declared_lock != selected_target.lockfile:
            raise UvPluginError("目标锁文件与插件包声明不一致")
        declared_lock = selected_target.lockfile
    if declared_lock is not None and (
        not isinstance(declared_lock, str)
        or not declared_lock
        or Path(declared_lock).is_absolute()
        or ".." in Path(declared_lock).parts
    ):
        raise UvPluginError("依赖锁文件路径必须在插件包目录内")
    lockfile_candidates = (
        (declared_lock,) if declared_lock else ("uv.lock", "requirements.lock")
    )

    lockfile_path: Path | None = None
    for candidate_name in lockfile_candidates:
        candidate = (abs_dir / candidate_name).absolute()
        if candidate.exists() or candidate.is_symlink():
            cst = candidate.lstat()
            if stat.S_ISLNK(cst.st_mode) or not stat.S_ISREG(cst.st_mode):
                raise UvPluginError(f"依赖锁文件必须为普通文件：{candidate}")
            resolved_lock = candidate.resolve()
            resolved_pkg = abs_dir.resolve()
            if (
                resolved_lock != resolved_pkg
                and resolved_pkg not in resolved_lock.parents
            ):
                raise UvPluginError(f"依赖锁文件超出包目录边界：{candidate_name}")
            lockfile_path = candidate
            break
    if lockfile_path is None:
        raise UvPluginError(
            "插件包缺少锁定依赖文件（需要 uv.lock 或 requirements.lock）"
        )
    lockfile_sha256 = hashlib.sha256(lockfile_path.read_bytes()).hexdigest()
    if (
        selected_target is not None
        and selected_target.lockfile_sha256
        and selected_target.lockfile_sha256 != lockfile_sha256
    ):
        raise UvPluginError(
            f"目标依赖锁文件 {lockfile_path.name} SHA-256 与目录发布摘要不匹配"
            f"（期望 {selected_target.lockfile_sha256[:12]}，实际 {lockfile_sha256[:12]}）"
        )

    try:
        manifest = project_uv_manifest(raw_manifest, selected_target, lockfile_sha256)
    except ValueError as exc:
        raise UvPluginError(f"uv_venv 插件清单校验失败：{exc}") from exc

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
        declared_execution_mode=extension["execution_mode"],
        icon_path=icon_path,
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
    if os.name == "nt":
        return venv_dir / "Scripts" / "python.exe"
    return venv_dir / "bin" / "python"


def _read_pyvenv_fingerprint(target_dir: Path) -> dict[str, str | None]:
    py_exe = venv_python_path(target_dir)
    base_python = str(py_exe.resolve()) if py_exe.is_symlink() else "<embedded>"
    pyvenv_home: str | None = None
    pyvenv_version: str | None = None
    cfg_path = target_dir / "pyvenv.cfg"
    if cfg_path.is_file() and not cfg_path.is_symlink():
        try:
            for line in cfg_path.read_text(encoding="utf-8").splitlines():
                if "=" not in line:
                    continue
                k, v = line.split("=", 1)
                key = k.strip().lower()
                val = v.strip()
                if key == "home":
                    pyvenv_home = val
                elif key in {"version_info", "version"} and pyvenv_version is None:
                    pyvenv_version = val
        except OSError:
            pass
    return {
        "base_python": base_python,
        "pyvenv_home": pyvenv_home,
        "pyvenv_version": pyvenv_version,
    }


def _can_reuse_existing_venv(
    venv_dir: Path,
    *,
    lockfile_sha256: str,
    interpreter: str,
) -> bool:
    if not venv_dir.is_dir() or _is_redirect(venv_dir.lstat()):
        return False
    py_exe = venv_python_path(venv_dir)
    if not py_exe.is_file():
        return False
    marker = venv_dir / _LOCK_MARKER_FILENAME
    if not marker.is_file() or marker.is_symlink():
        return False
    try:
        if marker.read_text(encoding="utf-8").strip() != lockfile_sha256:
            return False
    except OSError:
        return False

    current_fp = _read_pyvenv_fingerprint(venv_dir)
    if current_fp["pyvenv_home"] and not Path(current_fp["pyvenv_home"]).is_dir():
        return False

    meta_path = venv_dir / _VENV_META_FILENAME
    if not meta_path.is_file() or meta_path.is_symlink():
        return False
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return meta == {
        "lockfile_sha256": lockfile_sha256,
        "interpreter": interpreter,
        "version": list(sys.version_info[:3]),
        **current_fp,
    }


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
    interpreter = str(Path(sys.executable).resolve())
    py_exe = venv_python_path(venv_dir)
    if _can_reuse_existing_venv(
        venv_dir,
        lockfile_sha256=lockfile_sha256,
        interpreter=interpreter,
    ):
        return py_exe, False

    resolved_uv = uv_bin or shutil.which("uv")
    if not resolved_uv:
        raise UvPluginError("当前主机未安装 uv，无法创建独立 Python 虚拟环境")

    staging_dir = venv_dir.parent / f".{venv_dir.name}.staging-{os.getpid()}"
    if staging_dir.exists():
        shutil.rmtree(staging_dir, ignore_errors=True)
    clean_env = build_minimal_role_env(
        os.environ,
        {"UV_PROJECT_ENVIRONMENT": str(staging_dir), "UV_PYTHON": interpreter},
        allow_keys=(
            "XDG_CACHE_HOME",
            "XDG_DATA_HOME",
            "UV_CACHE_DIR",
            "UV_PYTHON_INSTALL_DIR",
            "UV_OFFLINE",
            "UV_NO_INDEX",
            "UV_FIND_LINKS",
            "UV_INDEX_URL",
            "UV_DEFAULT_INDEX",
            "HTTPS_PROXY",
            "HTTP_PROXY",
        ),
    )
    venv_cmd = [
        resolved_uv,
        "venv",
        "--no-project",
        "--relocatable",
        "--python",
        interpreter,
        str(staging_dir),
    ]

    try:
        create_proc = run_fn(
            venv_cmd,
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
        if not staging_python.is_file():
            raise UvPluginError(f"独立虚拟环境缺少 Python 解释器：{staging_python}")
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

        fp = _read_pyvenv_fingerprint(staging_dir)
        (staging_dir / _LOCK_MARKER_FILENAME).write_text(
            lockfile_sha256 + "\n", encoding="utf-8"
        )
        (staging_dir / _VENV_META_FILENAME).write_text(
            json.dumps(
                {
                    "lockfile_sha256": lockfile_sha256,
                    "interpreter": interpreter,
                    "version": list(sys.version_info[:3]),
                    **fp,
                },
                sort_keys=True,
            )
            + "\n",
            encoding="utf-8",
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
    overrides = {"--host": "127.0.0.1", "--port": str(host_port)}
    seen = set()
    for i, arg in enumerate(argv):
        flag, separator, _ = arg.partition("=")
        if flag not in overrides:
            continue
        if separator:
            argv[i] = f"{flag}={overrides[flag]}"
        elif i + 1 < len(argv) and not argv[i + 1].startswith("-"):
            argv[i + 1] = overrides[flag]
        else:
            raise UvPluginError(f"{flag} 缺少参数")
        seen.add(flag)
    if "--port" not in seen:
        argv.extend(["--port", str(host_port)])
    if "--host" not in seen and (first == "uvicorn" or rest[:2] == ["-m", "uvicorn"]):
        argv.extend(["--host", "127.0.0.1"])
    return argv


def _sandbox_uv_command(
    argv: list[str], package: Path, venv: Path, data: Path, *, gpu: bool
) -> list[str]:
    for directory in (package, venv, data):
        if (
            directory.is_symlink()
            or not directory.is_absolute()
            or directory == Path("/")
        ):
            raise UvPluginError("uv 插件需要独立的绝对路径目录")

    executable = venv_python_path(venv)
    python = executable.resolve(strict=True)
    if not python.is_relative_to("/usr") and not python.is_relative_to(venv):
        if python.parent.name != "bin" or python.parent.parent == Path("/"):
            raise UvPluginError("uv 插件解释器缺少独立的运行目录")
    if executable.is_symlink():
        target = executable.readlink()
        if target.is_absolute() and target.parent != python.parent:
            alias = target.parent.parent
            if alias.resolve(strict=True) != python.parent.parent:
                raise UvPluginError("uv 插件解释器链接不属于其 Python 安装目录")

    if sys.platform == "darwin":
        ro_paths: list[Path] = [package, venv]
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

    bwrap = shutil.which("bwrap")
    if not bwrap:
        raise UvPluginError("本机 uv 插件需要 bubblewrap 隔离部署凭据，未找到 bwrap")
    command = [
        bwrap,
        "--unshare-user",
        "--unshare-pid",
        "--unshare-ipc",
        "--cap-drop",
        "ALL",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
    ]
    for system_path in ("/usr", "/bin", "/lib", "/lib64", "/etc/alternatives"):
        path = Path(system_path)
        if path.is_symlink():
            command.extend(["--symlink", os.readlink(path), system_path])
        elif path.is_dir():
            command.extend(["--ro-bind", system_path, system_path])
    for path in (
        "/etc/ld.so.cache",
        "/etc/hosts",
        "/etc/resolv.conf",
        "/etc/ssl/certs",
    ):
        command.extend(["--ro-bind-try", path, path])
    if gpu:
        command.extend(["--ro-bind", "/sys", "/sys"])
        for device in Path("/dev").glob("nvidia*"):
            command.extend(["--dev-bind", str(device), str(device)])
    if not python.is_relative_to("/usr") and not python.is_relative_to(venv):
        prefix = str(python.parent.parent)
        command.extend(["--ro-bind", prefix, prefix])
    if executable.is_symlink():
        target = executable.readlink()
        if target.is_absolute() and target.parent != python.parent:
            alias = target.parent.parent
            command.extend(["--symlink", str(python.parent.parent), str(alias)])
    for directory in (package, venv, data):
        command.extend(
            [
                "--bind" if directory == data else "--ro-bind",
                str(directory),
                str(directory),
            ]
        )
    return [*command, "--chdir", str(package), "--", *argv]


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
    popen_fn: Any = subprocess.Popen,
) -> tuple[PluginProcessLaunchReceipt, str | None]:
    _check_non_root_runtime()
    if os.name == "nt":
        raise UvPluginError("本机 uv 插件缺少 Windows 凭据隔离，拒绝启动")
    if launch_generation < 1:
        raise UvPluginError("launch_generation 必须为正整数")
    verify_entrypoint_unchanged(package_dir, entrypoint, entrypoint_sha256)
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
    if manifest is not None and getattr(manifest, "weight_plan", None) is not None:
        env["YOAO_PLUGIN_ASSET_MANIFEST_SHA256"] = str(manifest.asset_manifest_sha256)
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
    enforce_license_acceptance: bool = False,
    offline: bool = False,
) -> list[MaterializedWeight]:
    """Ensure and materialize verified shared weights for a uv_venv plugin installation."""
    effective_weights = tuple(weights) if weights is not None else validated.weights
    if not effective_weights:
        return []
    return cache.materialize_weights_for_owner(
        effective_weights,
        target_data_dir=state_dir / "data",
        owner_ref=owner_ref,
        plugin_id=validated.manifest.plugin_id,
        plugin_version=validated.manifest.version,
        caller_auth_scopes=caller_auth_scopes,
        accepted_licenses=accepted_licenses,
        downloader=downloader,
        cancel_check=cancel_check,
        enforce_license_acceptance=enforce_license_acceptance,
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
