"""Host-managed stdio NDJSON process execution and isolation for format adapters."""

from __future__ import annotations

import asyncio
import base64
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import uuid
from typing import Any, Literal

from pydantic import ValidationError

from yoao.contracts.inference.macos_sandbox import (
    probe_macos_sandbox as _probe_shared_macos_sandbox,
    reset_macos_sandbox_probe_cache as _reset_shared_macos_sandbox_cache,
    safe_macos_runtime_ro_paths,
    wrap_macos_strict_allowlist,
)
from yoao.contracts.inference.os_primitives import (
    apply_posix_rlimit,
    start_new_session_in_child,
    terminate_process_group,
)

from app.modules.labeling.format_adapter_contract import (
    DEFAULT_STDIO_TIMEOUT_SECONDS,
    FORMAT_ADAPTER_PROTOCOL_STDIO_V1,
    FormatAdapterExportMediaRef,
    FormatAdapterParsedItem,
    MAX_EXPORT_FILES,
    MAX_EXPORT_MEDIA_LAYOUT,
    MAX_EXPORT_TOTAL_BYTES,
    MAX_IMPORT_INPUT_BYTES,
    MAX_PARSED_ITEMS,
    MAX_STDIO_RECORD_BYTES,
    MAX_STDIO_STDERR_BYTES,
    validate_entrypoint,
    validate_safe_relative_path,
)
from app.services.format_adapter_artifacts import (
    FormatAdapterArtifactError,
    verify_installed_artifact,
)

IsolationBackendKind = Literal[
    "official_unshare_net",
    "official_macos_sandbox",
    "official_windows_appcontainer",
    "official_restricted_subprocess",
    "third_party_bwrap",
    "third_party_macos_sandbox",
    "third_party_windows_appcontainer",
    "third_party_runner_container",
    "unavailable",
]


class StdioFormatAdapterError(RuntimeError):
    def __init__(
        self,
        error_code: str,
        message: str,
        *,
        status_code: int = 502,
        stderr_excerpt: str | None = None,
    ) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.message = message
        self.status_code = status_code
        self.stderr_excerpt = stderr_excerpt


@dataclass(frozen=True)
class IsolationEnvironmentInfo:
    official_backend: IsolationBackendKind
    official_network_isolated: bool
    third_party_backend: IsolationBackendKind
    third_party_available: bool
    third_party_unavailable_reason: str | None = None
    runner_id: str | None = None

    def permissions_for_tier(
        self,
        *,
        source_tier: Literal["official", "third_party"],
        capabilities: Sequence[str],
    ) -> list[str]:
        perms = [
            "protocol:stdio-v1",
            "network:none",
            "package:read-only",
            "filesystem:job-io-only",
        ]
        if source_tier == "official":
            perms.append(f"isolation:{self.official_backend}")
        elif self.third_party_available:
            perms.append(f"isolation:{self.third_party_backend}")
        else:
            perms.append("isolation:unavailable")
        if "import" in capabilities:
            perms.append("format:import")
        if "export" in capabilities:
            perms.append("format:export")
        return perms


_PROBED_UNSHARE_NET: bool | None = None
_PROBED_BWRAP: bool | None = None
_PROBED_BWRAP_INCLUDE_PROC: bool = True
_PROBED_MACOS_SANDBOX: bool | None = None
_PROBED_WINDOWS_APPCONTAINER: bool | None = None


def reset_isolation_probe_cache() -> None:
    global _PROBED_UNSHARE_NET, _PROBED_BWRAP, _PROBED_BWRAP_INCLUDE_PROC
    global _PROBED_MACOS_SANDBOX, _PROBED_WINDOWS_APPCONTAINER
    _PROBED_UNSHARE_NET = None
    _PROBED_BWRAP = None
    _PROBED_BWRAP_INCLUDE_PROC = True
    _PROBED_MACOS_SANDBOX = None
    _PROBED_WINDOWS_APPCONTAINER = None
    _reset_shared_macos_sandbox_cache()


def _probe_unshare_net() -> bool:
    global _PROBED_UNSHARE_NET
    if _PROBED_UNSHARE_NET is not None:
        return _PROBED_UNSHARE_NET
    unshare = shutil.which("unshare")
    if not unshare:
        _PROBED_UNSHARE_NET = False
        return False
    try:
        proc = subprocess.run(
            [unshare, "-Urn", "/usr/bin/true"],
            capture_output=True,
            timeout=3,
            check=False,
        )
        if proc.returncode != 0:
            true_bin = shutil.which("true")
            if true_bin:
                proc = subprocess.run(
                    [unshare, "-Urn", true_bin],
                    capture_output=True,
                    timeout=3,
                    check=False,
                )
        _PROBED_UNSHARE_NET = proc.returncode == 0
    except Exception:
        _PROBED_UNSHARE_NET = False
    return _PROBED_UNSHARE_NET


def _bwrap_base_args(
    *,
    package_dir: Path,
    input_dir: Path,
    output_dir: Path,
    resolved_exe: Path,
    include_proc: bool | None = None,
) -> list[str]:
    bwrap = shutil.which("bwrap")
    if not bwrap:
        raise StdioFormatAdapterError(
            "format_adapter_isolation_unavailable",
            "宿主未安装 bubblewrap (bwrap) 沙箱。",
            status_code=503,
        )
    args: list[str] = [bwrap]
    for root_dir in ("/usr", "/lib", "/lib64", "/lib32", "/bin", "/etc/alternatives"):
        p = Path(root_dir)
        if p.is_symlink():
            target = os.readlink(root_dir)
            args.extend(["--symlink", target, root_dir])
        elif p.is_dir():
            args.extend(["--ro-bind", root_dir, root_dir])
    ld_cache = Path("/etc/ld.so.cache")
    if ld_cache.is_file() and not ld_cache.is_symlink():
        args.extend(["--ro-bind", str(ld_cache), str(ld_cache)])

    exe_str = str(resolved_exe)
    if not exe_str.startswith("/usr/"):
        bind_root = resolved_exe.parent.parent
        if bind_root.is_dir() and str(bind_root) not in {"/", "/home", "/root"}:
            args.extend(["--ro-bind", str(bind_root), str(bind_root)])
        else:
            args.extend(
                ["--ro-bind", str(resolved_exe.parent), str(resolved_exe.parent)]
            )

    use_proc = _PROBED_BWRAP_INCLUDE_PROC if include_proc is None else include_proc
    if use_proc:
        args.extend(["--proc", "/proc"])
    args.extend(
        [
            "--dev",
            "/dev",
            "--tmpfs",
            "/tmp",
            "--unshare-all",
            "--die-with-parent",
            "--new-session",
            "--ro-bind",
            str(package_dir),
            "/plugin",
            "--ro-bind",
            str(input_dir),
            "/work/input",
            "--bind",
            str(output_dir),
            "/work/output",
            "--chdir",
            "/plugin",
        ]
    )
    return args


def _probe_bwrap() -> bool:
    global _PROBED_BWRAP, _PROBED_BWRAP_INCLUDE_PROC
    if _PROBED_BWRAP is not None:
        return _PROBED_BWRAP
    if os.environ.get("YOAO_FORMAT_ADAPTER_DISABLE_BWRAP", "").strip().lower() in {
        "1",
        "true",
        "yes",
    }:
        _PROBED_BWRAP = False
        return False
    bwrap = shutil.which("bwrap")
    py = Path(os.path.realpath(sys.executable))
    if not bwrap or not py.is_file():
        _PROBED_BWRAP = False
        return False
    try:
        with tempfile.TemporaryDirectory(prefix="yoao-fa-bwrap-probe-") as tmp:
            tpath = Path(tmp)
            pkg = tpath / "pkg"
            inp = tpath / "in"
            out = tpath / "out"
            pkg.mkdir()
            inp.mkdir()
            out.mkdir()
            for candidate_proc in (True, False):
                cmd = _bwrap_base_args(
                    package_dir=pkg,
                    input_dir=inp,
                    output_dir=out,
                    resolved_exe=py,
                    include_proc=candidate_proc,
                ) + [str(py), "-S", "-c", "import os; assert os.getcwd() == '/plugin'"]
                proc = subprocess.run(cmd, capture_output=True, timeout=5, check=False)
                if proc.returncode == 0:
                    _PROBED_BWRAP_INCLUDE_PROC = candidate_proc
                    _PROBED_BWRAP = True
                    return True
            _PROBED_BWRAP = False
    except Exception:
        _PROBED_BWRAP = False
    return _PROBED_BWRAP


def _probe_macos_sandbox() -> bool:
    global _PROBED_MACOS_SANDBOX
    if _PROBED_MACOS_SANDBOX is not None:
        return _PROBED_MACOS_SANDBOX
    if sys.platform != "darwin":
        _PROBED_MACOS_SANDBOX = False
        return False
    if os.environ.get(
        "YOAO_FORMAT_ADAPTER_DISABLE_MACOS_SANDBOX", ""
    ).strip().lower() in {"1", "true", "yes"}:
        _PROBED_MACOS_SANDBOX = False
        return False
    _PROBED_MACOS_SANDBOX = _probe_shared_macos_sandbox()
    return _PROBED_MACOS_SANDBOX


def _macos_sandbox_args(
    *,
    package_dir: Path,
    input_dir: Path,
    output_dir: Path,
    resolved_exe: Path,
    argv: list[str],
) -> list[str]:
    exe_name = resolved_exe.name.lower()
    is_python = exe_name.startswith("python") or resolved_exe == Path(
        os.path.realpath(sys.executable)
    )
    ro_paths: list[Path] = [
        package_dir,
        input_dir,
        *safe_macos_runtime_ro_paths(resolved_exe, include_sys_prefix=is_python),
    ]
    try:
        return wrap_macos_strict_allowlist(
            argv,
            read_only_paths=ro_paths,
            read_write_paths=[output_dir],
            network="none",
        )
    except RuntimeError as exc:
        raise StdioFormatAdapterError(
            "format_adapter_isolation_unavailable",
            f"macOS 沙箱隔离不可用：{exc}",
            status_code=503,
        ) from None


def _windows_base_python() -> tuple[Path, list[Path]] | None:
    if os.name != "nt":
        return None
    base_dir = Path(os.path.realpath(sys.base_prefix))
    candidate = base_dir / "python.exe"
    if candidate.is_file():
        return candidate, [base_dir]
    fallback = Path(os.path.realpath(sys.executable))
    if fallback.is_file():
        return fallback, [fallback.parent]
    return None


def _probe_windows_appcontainer() -> bool:
    global _PROBED_WINDOWS_APPCONTAINER
    if _PROBED_WINDOWS_APPCONTAINER is not None:
        return _PROBED_WINDOWS_APPCONTAINER
    if os.name != "nt":
        _PROBED_WINDOWS_APPCONTAINER = False
        return False
    if os.environ.get(
        "YOAO_FORMAT_ADAPTER_DISABLE_WINDOWS_APPCONTAINER", ""
    ).strip().lower() in {"1", "true", "yes"}:
        _PROBED_WINDOWS_APPCONTAINER = False
        return False
    base = _windows_base_python()
    if base is None:
        _PROBED_WINDOWS_APPCONTAINER = False
        return False
    try:
        import yoao_native

        probe_fn = getattr(yoao_native, "probe_windows_appcontainer", None)
        if probe_fn is None:
            _PROBED_WINDOWS_APPCONTAINER = False
            return False
        py_exe, runtime_dirs = base
        ok, _detail = probe_fn(py_exe, runtime_dirs)
        _PROBED_WINDOWS_APPCONTAINER = bool(ok)
    except Exception:
        _PROBED_WINDOWS_APPCONTAINER = False
    return _PROBED_WINDOWS_APPCONTAINER


def _find_online_docker_runner() -> tuple[str, str] | None:
    if os.environ.get("YOAO_FORMAT_ADAPTER_DISABLE_RUNNER", "").strip().lower() in {
        "1",
        "true",
        "yes",
    }:
        return None
    try:
        from app.services.plugin_deploy_operations import (
            PluginDeployJobStore,
            plugin_deploy_operations_directory,
        )

        store = PluginDeployJobStore(plugin_deploy_operations_directory())
        for node in store.online_nodes():
            if (
                node.get("docker_available")
                and node.get("deployment")
                and node.get("runner_id")
            ):
                return str(node["deployment"]), str(node["runner_id"])
    except Exception:
        return None
    return None


def probe_isolation_environment() -> IsolationEnvironmentInfo:
    unshare_ok = _probe_unshare_net()
    bwrap_ok = _probe_bwrap()
    macos_sbx_ok = _probe_macos_sandbox()
    win_ac_ok = _probe_windows_appcontainer()
    runner = _find_online_docker_runner()
    if unshare_ok:
        official_backend: IsolationBackendKind = "official_unshare_net"
        official_network_isolated = True
    elif bwrap_ok:
        official_backend = "third_party_bwrap"
        official_network_isolated = True
    elif macos_sbx_ok:
        official_backend = "official_macos_sandbox"
        official_network_isolated = True
    elif win_ac_ok:
        official_backend = "official_windows_appcontainer"
        official_network_isolated = True
    elif runner is not None:
        official_backend = "third_party_runner_container"
        official_network_isolated = True
    else:
        official_backend = "unavailable"
        official_network_isolated = False
    if runner is not None:
        _, runner_id = runner
        return IsolationEnvironmentInfo(
            official_backend=official_backend,
            official_network_isolated=official_network_isolated,
            third_party_backend="third_party_runner_container",
            third_party_available=True,
            runner_id=runner_id,
        )
    if bwrap_ok:
        return IsolationEnvironmentInfo(
            official_backend=official_backend,
            official_network_isolated=official_network_isolated,
            third_party_backend="third_party_bwrap",
            third_party_available=True,
        )
    if macos_sbx_ok:
        return IsolationEnvironmentInfo(
            official_backend=official_backend,
            official_network_isolated=official_network_isolated,
            third_party_backend="third_party_macos_sandbox",
            third_party_available=True,
        )
    if win_ac_ok:
        return IsolationEnvironmentInfo(
            official_backend=official_backend,
            official_network_isolated=official_network_isolated,
            third_party_backend="third_party_windows_appcontainer",
            third_party_available=True,
        )
    return IsolationEnvironmentInfo(
        official_backend=official_backend,
        official_network_isolated=official_network_isolated,
        third_party_backend="unavailable",
        third_party_available=False,
        third_party_unavailable_reason=(
            "格式插件需要受控无网隔离环境（unshare/bwrap/macOS 沙箱/Windows AppContainer 或在线宿主 Runner 容器均不可用），"
            "宿主已拒绝降级为裸进程执行。"
        ),
    )


def _resolve_entrypoint_executable(head: str) -> Path:
    if head in {"python", "python3"}:
        if os.name == "nt":
            base = _windows_base_python()
            if base is not None:
                return base[0]
        return Path(os.path.realpath(sys.executable))
    found = shutil.which(head)
    if not found:
        raise StdioFormatAdapterError(
            "format_adapter_runtime_missing",
            f"宿主缺少格式插件入口所需运行时：{head!r}",
            status_code=503,
        )
    return Path(os.path.realpath(found))


def _make_preexec_limits(*, cpu_seconds: int, memory_bytes: int):
    def _apply() -> None:
        start_new_session_in_child()
        apply_posix_rlimit("RLIMIT_CPU", cpu_seconds, cpu_seconds + 5)
        apply_posix_rlimit("RLIMIT_NOFILE", 256, 256)
        apply_posix_rlimit(
            "RLIMIT_FSIZE", MAX_EXPORT_TOTAL_BYTES, MAX_EXPORT_TOTAL_BYTES
        )
        if memory_bytes > 0:
            apply_posix_rlimit("RLIMIT_AS", memory_bytes, memory_bytes)

    return _apply


def _build_clean_env(
    *,
    package_dir: str,
    input_dir: str,
    output_dir: str,
    resolved_exe: Path,
    tmp_dir: str = "/tmp",
) -> dict[str, str]:
    path_parts = [str(resolved_exe.parent), "/usr/local/bin", "/usr/bin", "/bin"]
    dedup_path = ":".join(dict.fromkeys(path_parts))
    return {
        "PATH": dedup_path,
        "HOME": tmp_dir,
        "TMPDIR": tmp_dir,
        "LC_ALL": "C.UTF-8",
        "LANG": "C.UTF-8",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONUNBUFFERED": "1",
        "NODE_NO_WARNINGS": "1",
        "YOAO_FORMAT_PROTOCOL": FORMAT_ADAPTER_PROTOCOL_STDIO_V1,
        "YOAO_FORMAT_PACKAGE_DIR": package_dir,
        "YOAO_FORMAT_INPUT_DIR": input_dir,
        "YOAO_FORMAT_OUTPUT_DIR": output_dir,
    }


def _kill_process_group(proc: asyncio.subprocess.Process) -> None:
    if proc.returncode is not None:
        return
    try:
        terminate_process_group(
            proc.pid, pgid=proc.pid, sig=getattr(signal, "SIGKILL", signal.SIGTERM)
        )
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


async def _read_bounded_stderr(stream: asyncio.StreamReader | None) -> str:
    if stream is None:
        return ""
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await stream.read(4096)
        if not chunk:
            break
        if total < MAX_STDIO_STDERR_BYTES:
            keep = chunk[: MAX_STDIO_STDERR_BYTES - total]
            chunks.append(keep)
            total += len(keep)
    return b"".join(chunks).decode("utf-8", errors="replace").strip()


async def _read_ndjson_line(stream: asyncio.StreamReader) -> bytes | None:
    """Read a single newline-delimited frame enforcing MAX_STDIO_RECORD_BYTES."""
    buf = bytearray()
    while True:
        try:
            chunk = await stream.readuntil(b"\n")
            buf.extend(chunk)
            if len(buf) > MAX_STDIO_RECORD_BYTES:
                raise StdioFormatAdapterError(
                    "format_adapter_budget_exceeded",
                    f"单条 stdio NDJSON 记录超过 {MAX_STDIO_RECORD_BYTES} 字节上限。",
                    status_code=422,
                )
            return bytes(buf)
        except asyncio.IncompleteReadError as exc:
            buf.extend(exc.partial)
            if len(buf) > MAX_STDIO_RECORD_BYTES:
                raise StdioFormatAdapterError(
                    "format_adapter_budget_exceeded",
                    f"单条 stdio NDJSON 记录超过 {MAX_STDIO_RECORD_BYTES} 字节上限。",
                    status_code=422,
                )
            if not buf:
                return None
            return bytes(buf)
        except asyncio.LimitOverrunError:
            raise StdioFormatAdapterError(
                "format_adapter_budget_exceeded",
                f"单条 stdio NDJSON 记录超过 {MAX_STDIO_RECORD_BYTES} 字节上限。",
                status_code=422,
            ) from None


def _parse_ndjson_frame(raw_line: bytes) -> dict[str, Any]:
    if len(raw_line) > MAX_STDIO_RECORD_BYTES:
        raise StdioFormatAdapterError(
            "format_adapter_budget_exceeded",
            f"单条 stdio NDJSON 记录超过 {MAX_STDIO_RECORD_BYTES} 字节上限。",
            status_code=422,
        )
    try:
        decoded = raw_line.decode("utf-8")
        obj = json.loads(decoded)
    except (UnicodeDecodeError, ValueError) as exc:
        raise StdioFormatAdapterError(
            "format_adapter_protocol_error",
            f"格式插件 stdout 输出非法 JSON：{exc}",
            status_code=502,
        ) from None
    if not isinstance(obj, dict) or not isinstance(obj.get("type"), str):
        raise StdioFormatAdapterError(
            "format_adapter_protocol_error",
            "格式插件 stdout 帧缺少字符串 type 字段。",
            status_code=502,
        )
    return obj


def _safe_output_handle_path(output_dir: Path, handle: str) -> Path:
    validate_safe_relative_path(handle)
    root = output_dir.resolve()
    candidate = root / PurePosixPath(handle)
    if candidate.is_symlink():
        raise StdioFormatAdapterError(
            "format_adapter_protocol_error",
            f"输出句柄禁止符号链接：{handle!r}",
            status_code=502,
        )
    resolved = candidate.resolve()
    if root not in resolved.parents or not resolved.is_file():
        raise StdioFormatAdapterError(
            "format_adapter_protocol_error",
            f"输出句柄路径越界或不存在：{handle!r}",
            status_code=502,
        )
    return resolved


def _build_windows_adapter_env(
    *,
    package_dir: str,
    input_dir: str,
    output_dir: str,
    resolved_exe: Path,
) -> dict[str, str]:
    sys_root = os.environ.get("SystemRoot") or r"C:\Windows"
    path_parts = [str(resolved_exe.parent), f"{sys_root}\\System32"]
    return {
        "PATH": os.pathsep.join(dict.fromkeys(path_parts)),
        "SYSTEMROOT": sys_root,
        "WINDIR": sys_root,
        "HOME": output_dir,
        "USERPROFILE": output_dir,
        "TEMP": output_dir,
        "TMP": output_dir,
        "TMPDIR": output_dir,
        "PYTHONUTF8": "1",
        "PYTHONIOENCODING": "utf-8",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONUNBUFFERED": "1",
        "NODE_NO_WARNINGS": "1",
        "YOAO_FORMAT_PROTOCOL": FORMAT_ADAPTER_PROTOCOL_STDIO_V1,
        "YOAO_FORMAT_PACKAGE_DIR": package_dir,
        "YOAO_FORMAT_INPUT_DIR": input_dir,
        "YOAO_FORMAT_OUTPUT_DIR": output_dir,
    }


def _prepare_windows_appcontainer_command(
    *,
    package_dir: Path,
    input_dir: Path,
    output_dir: Path,
    resolved_exe: Path,
    validated: list[str],
    is_node: bool,
    timeout_seconds: float,
) -> tuple[list[str], dict[str, str], Path]:
    real_pkg = Path(os.path.realpath(package_dir))
    real_in = Path(os.path.realpath(input_dir))
    real_out = Path(os.path.realpath(output_dir))
    real_exe = Path(os.path.realpath(resolved_exe))

    runtime_dirs: list[str] = []
    if validated[0] in {"python", "python3"}:
        base = _windows_base_python()
        if base is not None:
            runtime_dirs = [str(d) for d in base[1]]
    if not runtime_dirs:
        runtime_dirs = [str(real_exe.parent)]

    adapter_env = _build_windows_adapter_env(
        package_dir=str(real_pkg),
        input_dir=str(real_in),
        output_dir=str(real_out),
        resolved_exe=real_exe,
    )
    adapter_argv = [str(real_exe)]
    if validated[0] in {"python", "python3"}:
        adapter_argv.extend(["-IB", "-X", "utf8"])
    adapter_argv.extend(validated[1:])

    spec_path = real_out.parent / "win-ac-spec.json"
    spec_payload = {
        "executable": str(real_exe),
        "command_line": subprocess.list2cmdline(adapter_argv),
        "cwd": str(real_pkg),
        "read_only_dirs": [str(real_pkg), str(real_in)],
        "read_write_dirs": [str(real_out)],
        "runtime_dirs": runtime_dirs,
        "env": adapter_env,
        "timeout_ms": max(1_000, int(timeout_seconds * 1000)),
        "memory_limit_bytes": 0 if is_node else 1024 * 1024 * 1024,
    }
    spec_path.write_text(json.dumps(spec_payload, ensure_ascii=False), encoding="utf-8")
    launcher = Path(__file__).with_name("_win_appcontainer_launcher.py")
    launcher_env = dict(os.environ)
    launcher_env["PYTHONUTF8"] = "1"
    launcher_env["PYTHONUNBUFFERED"] = "1"
    return (
        [sys.executable, "-B", "-X", "utf8", str(launcher), str(spec_path)],
        launcher_env,
        real_pkg,
    )


def _read_bounded_stderr_sync(stream) -> str:
    if stream is None:
        return ""
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = stream.read(4096)
        if not chunk:
            break
        if total < MAX_STDIO_STDERR_BYTES:
            keep = chunk[: MAX_STDIO_STDERR_BYTES - total]
            chunks.append(keep)
            total += len(keep)
    return b"".join(chunks).decode("utf-8", errors="replace").strip()


def _read_ndjson_lines_sync(stream) -> Iterable[bytes]:
    while True:
        line = stream.readline(MAX_STDIO_RECORD_BYTES + 2)
        if not line:
            break
        if len(line) > MAX_STDIO_RECORD_BYTES:
            raise StdioFormatAdapterError(
                "format_adapter_budget_exceeded",
                f"单条 stdio NDJSON 记录超过 {MAX_STDIO_RECORD_BYTES} 字节上限。",
                status_code=422,
            )
        yield line


def _run_windows_popen_parse_import(
    *,
    cmd: list[str],
    env: dict[str, str],
    cwd: Path,
    stdin_payload: str,
    timeout_seconds: float,
) -> list[FormatAdapterParsedItem]:
    import threading

    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=str(cwd),
        env=env,
        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP,
    )
    assert (
        proc.stdin is not None and proc.stdout is not None and proc.stderr is not None
    )
    stderr_box: list[str] = [""]

    def _drain_err() -> None:
        stderr_box[0] = _read_bounded_stderr_sync(proc.stderr)

    err_thread = threading.Thread(target=_drain_err, daemon=True)
    err_thread.start()

    def _feed_in() -> None:
        try:
            proc.stdin.write(stdin_payload.encode("utf-8"))
            proc.stdin.flush()
        except OSError:
            pass
        finally:
            try:
                proc.stdin.close()
            except OSError:
                pass

    in_thread = threading.Thread(target=_feed_in, daemon=True)
    in_thread.start()

    try:
        items = _parse_import_stdout_lines(_read_ndjson_lines_sync(proc.stdout))
        try:
            rc = proc.wait(timeout=max(5.0, timeout_seconds + 5.0))
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
            err_thread.join(timeout=2.0)
            raise StdioFormatAdapterError(
                "format_adapter_timeout",
                f"格式插件解析超时（>{int(timeout_seconds)}s），已终止子进程。",
                status_code=504,
                stderr_excerpt=stderr_box[0],
            ) from None
        in_thread.join(timeout=2.0)
        err_thread.join(timeout=2.0)
        if rc == 124:
            raise StdioFormatAdapterError(
                "format_adapter_timeout",
                f"格式插件解析超时（>{int(timeout_seconds)}s），已终止子进程。",
                status_code=504,
                stderr_excerpt=stderr_box[0],
            )
        if rc != 0:
            raise StdioFormatAdapterError(
                "format_adapter_process_failed",
                f"格式插件进程异常退出（exit={rc}）：{stderr_box[0][:400]}",
                status_code=502,
                stderr_excerpt=stderr_box[0],
            )
        return items
    except StdioFormatAdapterError:
        if proc.poll() is None:
            try:
                proc.wait(timeout=2.0)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        err_thread.join(timeout=2.0)
        if proc.returncode == 124:
            raise StdioFormatAdapterError(
                "format_adapter_timeout",
                f"格式插件解析超时（>{int(timeout_seconds)}s），已终止子进程。",
                status_code=504,
                stderr_excerpt=stderr_box[0],
            ) from None
        raise
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def _run_windows_popen_render_export(
    *,
    cmd: list[str],
    env: dict[str, str],
    cwd: Path,
    stdin_lines: list[str],
    assembler: _ExportStreamAssembler,
    temp_root: Path,
    timeout_seconds: float,
) -> StagedExportOutput:
    import threading

    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=str(cwd),
        env=env,
        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP,
    )
    assert (
        proc.stdin is not None and proc.stdout is not None and proc.stderr is not None
    )
    stderr_box: list[str] = [""]

    def _drain_err() -> None:
        stderr_box[0] = _read_bounded_stderr_sync(proc.stderr)

    err_thread = threading.Thread(target=_drain_err, daemon=True)
    err_thread.start()

    def _feed_in() -> None:
        try:
            for line in stdin_lines:
                proc.stdin.write(line.encode("utf-8"))
            proc.stdin.flush()
        except OSError:
            pass
        finally:
            try:
                proc.stdin.close()
            except OSError:
                pass

    in_thread = threading.Thread(target=_feed_in, daemon=True)
    in_thread.start()

    try:
        for raw_line in _read_ndjson_lines_sync(proc.stdout):
            if not raw_line.strip():
                continue
            assembler.consume_frame(_parse_ndjson_frame(raw_line))
        try:
            rc = proc.wait(timeout=max(5.0, timeout_seconds + 5.0))
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
            err_thread.join(timeout=2.0)
            raise StdioFormatAdapterError(
                "format_adapter_timeout",
                f"格式插件导出超时（>{int(timeout_seconds)}s），已终止子进程并丢弃未完成导出。",
                status_code=504,
                stderr_excerpt=stderr_box[0],
            ) from None
        in_thread.join(timeout=2.0)
        err_thread.join(timeout=2.0)
        if rc == 124:
            raise StdioFormatAdapterError(
                "format_adapter_timeout",
                f"格式插件导出超时（>{int(timeout_seconds)}s），已终止子进程并丢弃未完成导出。",
                status_code=504,
                stderr_excerpt=stderr_box[0],
            )
        if rc != 0:
            raise StdioFormatAdapterError(
                "format_adapter_process_failed",
                f"格式插件导出进程异常退出（exit={rc}）：{stderr_box[0][:400]}",
                status_code=502,
                stderr_excerpt=stderr_box[0],
            )
        return assembler.finalize(temp_root)
    except StdioFormatAdapterError:
        if proc.poll() is None:
            try:
                proc.wait(timeout=2.0)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        err_thread.join(timeout=2.0)
        if proc.returncode == 124:
            raise StdioFormatAdapterError(
                "format_adapter_timeout",
                f"格式插件导出超时（>{int(timeout_seconds)}s），已终止子进程并丢弃未完成导出。",
                status_code=504,
                stderr_excerpt=stderr_box[0],
            ) from None
        raise
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def _prepare_command_and_env(
    *,
    source_tier: Literal["official", "third_party"],
    package_dir: Path,
    input_dir: Path,
    output_dir: Path,
    entrypoint: Sequence[str],
    timeout_seconds: float = DEFAULT_STDIO_TIMEOUT_SECONDS,
) -> tuple[list[str], dict[str, str], Path, bool]:
    validated = validate_entrypoint(list(entrypoint))
    resolved_exe = _resolve_entrypoint_executable(validated[0])
    is_node = validated[0].lower().startswith("node")
    env_info = probe_isolation_environment()

    if source_tier == "official":
        if env_info.official_backend == "official_unshare_net":
            unshare = shutil.which("unshare")
            if unshare:
                env = _build_clean_env(
                    package_dir=str(package_dir),
                    input_dir=str(input_dir),
                    output_dir=str(output_dir),
                    resolved_exe=resolved_exe,
                )
                return (
                    [unshare, "-Urn", str(resolved_exe), *validated[1:]],
                    env,
                    package_dir,
                    is_node,
                )
        if env_info.official_backend == "third_party_bwrap":
            env = _build_clean_env(
                package_dir="/plugin",
                input_dir="/work/input",
                output_dir="/work/output",
                resolved_exe=resolved_exe,
            )
            bwrap_cmd = _bwrap_base_args(
                package_dir=package_dir,
                input_dir=input_dir,
                output_dir=output_dir,
                resolved_exe=resolved_exe,
            ) + [str(resolved_exe), *validated[1:]]
            return bwrap_cmd, env, package_dir, is_node
        if env_info.official_backend == "official_macos_sandbox":
            real_pkg = package_dir.resolve()
            real_in = input_dir.resolve()
            real_out = output_dir.resolve()
            env = _build_clean_env(
                package_dir=str(real_pkg),
                input_dir=str(real_in),
                output_dir=str(real_out),
                resolved_exe=resolved_exe,
                tmp_dir=str(real_out),
            )
            sbx_cmd = _macos_sandbox_args(
                package_dir=real_pkg,
                input_dir=real_in,
                output_dir=real_out,
                resolved_exe=resolved_exe,
                argv=[str(resolved_exe), *validated[1:]],
            )
            return sbx_cmd, env, real_pkg, is_node
        if env_info.official_backend == "official_windows_appcontainer":
            cmd, env, cwd = _prepare_windows_appcontainer_command(
                package_dir=package_dir,
                input_dir=input_dir,
                output_dir=output_dir,
                resolved_exe=resolved_exe,
                validated=validated,
                is_node=is_node,
                timeout_seconds=timeout_seconds,
            )
            return cmd, env, cwd, is_node
        raise StdioFormatAdapterError(
            "format_adapter_isolation_unavailable",
            "官方格式插件需要无网隔离环境（unshare/bwrap/macOS 沙箱/Windows AppContainer 或宿主 Runner 均不可用），拒绝裸进程执行。",
            status_code=503,
        )

    if not env_info.third_party_available:
        raise StdioFormatAdapterError(
            "format_adapter_isolation_unavailable",
            env_info.third_party_unavailable_reason
            or "第三方格式插件隔离执行环境不可用。",
            status_code=503,
        )
    if env_info.third_party_backend == "third_party_bwrap":
        env = _build_clean_env(
            package_dir="/plugin",
            input_dir="/work/input",
            output_dir="/work/output",
            resolved_exe=resolved_exe,
        )
        bwrap_cmd = _bwrap_base_args(
            package_dir=package_dir,
            input_dir=input_dir,
            output_dir=output_dir,
            resolved_exe=resolved_exe,
        ) + [str(resolved_exe), *validated[1:]]
        return bwrap_cmd, env, package_dir, is_node
    if env_info.third_party_backend == "third_party_macos_sandbox":
        real_pkg = package_dir.resolve()
        real_in = input_dir.resolve()
        real_out = output_dir.resolve()
        env = _build_clean_env(
            package_dir=str(real_pkg),
            input_dir=str(real_in),
            output_dir=str(real_out),
            resolved_exe=resolved_exe,
            tmp_dir=str(real_out),
        )
        sbx_cmd = _macos_sandbox_args(
            package_dir=real_pkg,
            input_dir=real_in,
            output_dir=real_out,
            resolved_exe=resolved_exe,
            argv=[str(resolved_exe), *validated[1:]],
        )
        return sbx_cmd, env, real_pkg, is_node
    if env_info.third_party_backend == "third_party_windows_appcontainer":
        cmd, env, cwd = _prepare_windows_appcontainer_command(
            package_dir=package_dir,
            input_dir=input_dir,
            output_dir=output_dir,
            resolved_exe=resolved_exe,
            validated=validated,
            is_node=is_node,
            timeout_seconds=timeout_seconds,
        )
        return cmd, env, cwd, is_node

    raise StdioFormatAdapterError(
        "format_adapter_isolation_unavailable",
        "第三方格式插件需经由在线宿主 Runner 容器执行。",
        status_code=503,
    )


async def _run_via_host_runner(
    *,
    deployment: str,
    runner_id: str,
    installation_id: str,
    artifact_path: str,
    artifact_sha256: str,
    entrypoint: Sequence[str],
    operation: Literal["parse_import", "render_export"],
    input_dir: Path,
    output_dir: Path,
    stdin_lines: Iterable[str],
    timeout_seconds: float,
) -> Path:
    """Delegate third-party ephemeral container execution to the host Deployer Runner."""
    import uuid as _uuid

    from app.services.plugin_deploy_operations import (
        PluginDeployJobStore,
        plugin_deploy_operations_directory,
    )

    ops_root = plugin_deploy_operations_directory().resolve()
    runs_root = ops_root / "format-adapter-runs"
    runs_root.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(runs_root, 0o700)
    except OSError:
        pass

    run_name = f"run-{_uuid.uuid4().hex}"
    run_root = runs_root / run_name
    staged_input = run_root / "input"
    staged_output = run_root / "output"
    staged_stdin = run_root / "runner_stdin.ndjson"
    staged_stdout = run_root / "runner_stdout.ndjson"
    run_root.mkdir(mode=0o700)
    staged_input.mkdir(mode=0o700)
    staged_output.mkdir(mode=0o700)

    local_stdout = output_dir.parent / "runner_stdout.ndjson"

    try:
        for src in sorted(input_dir.iterdir()):
            if src.is_symlink() or not src.is_file():
                continue
            dst = staged_input / src.name
            shutil.copy2(src, dst)
            try:
                os.chmod(dst, 0o444)
            except OSError:
                pass
        with staged_stdin.open("w", encoding="utf-8") as fh:
            for line in stdin_lines:
                fh.write(line)

        store = PluginDeployJobStore(ops_root)
        job = store.reserve(
            action="run_format_adapter_stdio",
            payload={
                "installation_id": installation_id,
                "artifact_path": artifact_path,
                "artifact_sha256": artifact_sha256,
                "entrypoint": list(entrypoint),
                "operation": operation,
                "run_dir": f"format-adapter-runs/{run_name}",
                "timeout_seconds": int(max(5, min(timeout_seconds, 600))),
            },
            requested_by_id="format-adapter-host",
            requested_by_role="super_admin",
            expected_deployment=deployment,
            expected_runner_id=runner_id,
        )
        job_id = str(job["id"])
        store.publish(job_id)
        deadline = time.monotonic() + timeout_seconds + 15.0
        try:
            while True:
                try:
                    current = store.read(f"{job_id}.json")
                except FileNotFoundError:
                    raise StdioFormatAdapterError(
                        "format_adapter_process_failed",
                        "宿主 Runner 格式执行作业丢失。",
                        status_code=502,
                    ) from None
                status = current.get("status")
                if status == "succeeded":
                    if not staged_stdout.is_file():
                        raise StdioFormatAdapterError(
                            "format_adapter_protocol_error",
                            "宿主 Runner 未生成 stdout 输出文件。",
                            status_code=502,
                        )
                    for current_dir, dirs, files in os.walk(
                        staged_output, followlinks=False
                    ):
                        rel_dir = Path(current_dir).relative_to(staged_output)
                        for dirname in list(dirs):
                            if (Path(current_dir) / dirname).is_symlink():
                                dirs.remove(dirname)
                                continue
                            (output_dir / rel_dir / dirname).mkdir(
                                parents=True, exist_ok=True
                            )
                        for fname in files:
                            src_file = Path(current_dir) / fname
                            if src_file.is_symlink() or not src_file.is_file():
                                continue
                            dst_file = output_dir / rel_dir / fname
                            dst_file.parent.mkdir(parents=True, exist_ok=True)
                            shutil.copy2(src_file, dst_file)
                    shutil.copy2(staged_stdout, local_stdout)
                    return local_stdout
                if status in {"failed", "interrupted"}:
                    err_msg = str(current.get("error") or "宿主 Runner 容器执行失败")
                    raise StdioFormatAdapterError(
                        "format_adapter_process_failed",
                        err_msg,
                        status_code=502,
                    )
                if time.monotonic() >= deadline:
                    raise StdioFormatAdapterError(
                        "format_adapter_timeout",
                        f"第三方格式插件容器执行超时（>{int(timeout_seconds)}s）。",
                        status_code=504,
                    )
                await asyncio.sleep(0.1)
        except asyncio.CancelledError:
            try:
                store.abort_reservation(job_id)
            except Exception:
                pass
            raise
    finally:
        _rmtree_force(run_root)


def _rmtree_force(path: Path) -> None:
    def _on_exc(func, target, _exc):
        try:
            os.chmod(target, 0o700)
            func(target)
        except OSError:
            pass

    if not path.exists():
        return
    try:
        shutil.rmtree(path, onexc=_on_exc)
    except TypeError:
        shutil.rmtree(path, onerror=_on_exc)
    except OSError:
        shutil.rmtree(path, ignore_errors=True)


def _parse_import_stdout_lines(
    raw_lines: Iterable[bytes],
    *,
    stderr_excerpt: str = "",
) -> list[FormatAdapterParsedItem]:
    items: list[FormatAdapterParsedItem] = []
    saw_end = False
    for raw_line in raw_lines:
        if not raw_line.strip():
            continue
        if saw_end:
            raise StdioFormatAdapterError(
                "format_adapter_protocol_error",
                "格式插件在 end 标记之后继续输出了多余数据。",
                status_code=502,
                stderr_excerpt=stderr_excerpt,
            )
        frame = _parse_ndjson_frame(raw_line)
        ftype = frame["type"]
        if ftype == "item":
            if len(items) >= MAX_PARSED_ITEMS:
                raise StdioFormatAdapterError(
                    "format_adapter_budget_exceeded",
                    f"解析条目数量超过上限（最多 {MAX_PARSED_ITEMS} 条）。",
                    status_code=422,
                    stderr_excerpt=stderr_excerpt,
                )
            raw_item = frame.get("item")
            if not isinstance(raw_item, dict):
                raise StdioFormatAdapterError(
                    "format_adapter_protocol_error",
                    "item 帧缺少对象字段 item。",
                    status_code=502,
                    stderr_excerpt=stderr_excerpt,
                )
            try:
                items.append(FormatAdapterParsedItem.model_validate(raw_item))
            except ValidationError as exc:
                raise StdioFormatAdapterError(
                    "format_adapter_protocol_error",
                    f"解析条目校验失败：{exc}",
                    status_code=502,
                    stderr_excerpt=stderr_excerpt,
                ) from None
        elif ftype == "end":
            saw_end = True
        elif ftype == "error":
            code = str(frame.get("code") or "adapter_error")
            msg = str(frame.get("message") or "格式插件报告解析错误")
            raise StdioFormatAdapterError(
                code,
                msg,
                status_code=422,
                stderr_excerpt=stderr_excerpt,
            )
        else:
            raise StdioFormatAdapterError(
                "format_adapter_protocol_error",
                f"未知的导入输出帧类型：{ftype!r}",
                status_code=502,
                stderr_excerpt=stderr_excerpt,
            )
    if not saw_end:
        raise StdioFormatAdapterError(
            "format_adapter_protocol_error",
            "格式插件输出缺少 end 结束标记，已拒绝采纳不完整结果。",
            status_code=502,
            stderr_excerpt=stderr_excerpt,
        )
    return items


@dataclass
class StagedExportOutput:
    """Verified, complete export files staged on disk before atomic sink emission."""

    temp_root: Path
    files: list[tuple[str, Path]]
    media_refs: list[FormatAdapterExportMediaRef]

    def cleanup(self) -> None:
        _rmtree_force(self.temp_root)


class _ExportStreamAssembler:
    """Validates and stages exported files on disk until `end` + exit 0 is confirmed."""

    def __init__(self, *, staged_dir: Path, output_dir: Path) -> None:
        self._staged_dir = staged_dir
        self._output_dir = output_dir
        self._total_bytes = 0
        self._files: list[tuple[str, Path]] = []
        self._media_refs: list[FormatAdapterExportMediaRef] = []
        self._seen_paths: set[str] = set()
        self._seen_dirs: set[str] = set()
        self._seen_media_task_ids: set[str] = set()
        self._open_chunks: dict[str, tuple[int, Path, Any]] = {}
        self.saw_end = False

    def _register_path(self, rel_path: str) -> str:
        try:
            validated = validate_safe_relative_path(rel_path)
        except ValueError as exc:
            raise StdioFormatAdapterError(
                "format_adapter_protocol_error", str(exc), status_code=502
            ) from None
        if (
            len(self._files) + len(self._open_chunks) + len(self._media_refs)
            >= MAX_EXPORT_FILES
        ):
            raise StdioFormatAdapterError(
                "format_adapter_budget_exceeded",
                f"导出文件数量超过上限（最多 {MAX_EXPORT_FILES} 个）。",
                status_code=422,
            )
        folded = validated.casefold()
        parts = folded.split("/")
        parents = {"/".join(parts[:i]) for i in range(1, len(parts))}
        if (
            folded in self._seen_paths
            or folded in self._seen_dirs
            or not self._seen_paths.isdisjoint(parents)
        ):
            raise StdioFormatAdapterError(
                "format_adapter_protocol_error",
                f"导出路径冲突或重复：{validated!r}",
                status_code=502,
            )
        self._seen_paths.add(folded)
        self._seen_dirs.update(parents)
        return validated

    def _account_bytes(self, count: int) -> None:
        self._total_bytes += count
        if self._total_bytes > MAX_EXPORT_TOTAL_BYTES:
            raise StdioFormatAdapterError(
                "format_adapter_budget_exceeded",
                f"导出总字节数超过上限（{MAX_EXPORT_TOTAL_BYTES} 字节）。",
                status_code=422,
            )

    def _new_staged_file(self) -> Path:
        return self._staged_dir / f"f_{uuid.uuid4().hex}"

    def consume_frame(self, frame: dict[str, Any], *, stderr_excerpt: str = "") -> None:
        if self.saw_end:
            raise StdioFormatAdapterError(
                "format_adapter_protocol_error",
                "格式插件在 end 标记之后继续输出了多余数据。",
                status_code=502,
                stderr_excerpt=stderr_excerpt,
            )
        ftype = frame["type"]
        if ftype == "file":
            path = self._register_path(str(frame.get("path") or ""))
            encoding = frame.get("encoding", "utf-8")
            content = frame.get("content")
            if not isinstance(content, str):
                raise StdioFormatAdapterError(
                    "format_adapter_protocol_error",
                    f"file 帧 {path!r} 缺少字符串 content。",
                    status_code=502,
                )
            if encoding == "utf-8":
                raw = content.encode("utf-8")
            elif encoding == "base64":
                try:
                    raw = base64.b64decode(content.encode("ascii"), validate=True)
                except Exception:
                    raise StdioFormatAdapterError(
                        "format_adapter_protocol_error",
                        f"file 帧 {path!r} base64 解码失败。",
                        status_code=502,
                    ) from None
            else:
                raise StdioFormatAdapterError(
                    "format_adapter_protocol_error",
                    f"不支持的 file 编码：{encoding!r}",
                    status_code=502,
                )
            self._account_bytes(len(raw))
            dst = self._new_staged_file()
            dst.write_bytes(raw)
            self._files.append((path, dst))
        elif ftype == "file_chunk":
            raw_path = str(frame.get("path") or "")
            seq = frame.get("seq")
            eof = frame.get("eof")
            encoding = frame.get("encoding", "base64")
            data = frame.get("data")
            if (
                type(seq) is not int
                or seq < 0
                or type(eof) is not bool
                or not isinstance(data, str)
            ):
                raise StdioFormatAdapterError(
                    "format_adapter_protocol_error",
                    "file_chunk 帧字段无效。",
                    status_code=502,
                )
            if raw_path not in self._open_chunks:
                if seq != 0:
                    raise StdioFormatAdapterError(
                        "format_adapter_protocol_error",
                        f"file_chunk {raw_path!r} 首个分块 seq 必须为 0。",
                        status_code=502,
                    )
                validated = self._register_path(raw_path)
                dst = self._new_staged_file()
                fh = dst.open("wb")
                self._open_chunks[validated] = (0, dst, fh)
                key = validated
            else:
                expected_seq, dst, fh = self._open_chunks[raw_path]
                if seq != expected_seq:
                    raise StdioFormatAdapterError(
                        "format_adapter_protocol_error",
                        f"file_chunk {raw_path!r} 分块序号不连续（期望 {expected_seq}，收到 {seq}）。",
                        status_code=502,
                    )
                key = raw_path
            if encoding == "base64":
                try:
                    raw = base64.b64decode(data.encode("ascii"), validate=True)
                except Exception:
                    raise StdioFormatAdapterError(
                        "format_adapter_protocol_error",
                        f"file_chunk {key!r} base64 解码失败。",
                        status_code=502,
                    ) from None
            elif encoding == "utf-8":
                raw = data.encode("utf-8")
            else:
                raise StdioFormatAdapterError(
                    "format_adapter_protocol_error",
                    f"不支持的 file_chunk 编码：{encoding!r}",
                    status_code=502,
                )
            self._account_bytes(len(raw))
            _, dst, fh = self._open_chunks[key]
            fh.write(raw)
            if eof:
                fh.close()
                del self._open_chunks[key]
                self._files.append((key, dst))
            else:
                self._open_chunks[key] = (seq + 1, dst, fh)
        elif ftype == "file_handle":
            path = self._register_path(str(frame.get("path") or ""))
            handle = str(frame.get("handle") or "")
            src_file = _safe_output_handle_path(self._output_dir, handle)
            size = src_file.stat().st_size
            self._account_bytes(size)
            dst = self._new_staged_file()
            shutil.copy2(src_file, dst, follow_symlinks=False)
            self._files.append((path, dst))
        elif ftype == "media_ref":
            if len(self._media_refs) >= MAX_EXPORT_MEDIA_LAYOUT:
                raise StdioFormatAdapterError(
                    "format_adapter_budget_exceeded",
                    f"导出媒体引用数量超过上限（最多 {MAX_EXPORT_MEDIA_LAYOUT} 条）。",
                    status_code=422,
                )
            try:
                ref = FormatAdapterExportMediaRef.model_validate(
                    {
                        "task_id": frame.get("task_id"),
                        "path": frame.get("export_path"),
                    }
                )
            except ValidationError as exc:
                raise StdioFormatAdapterError(
                    "format_adapter_protocol_error",
                    f"media_ref 校验失败：{exc}",
                    status_code=502,
                ) from None
            if ref.task_id in self._seen_media_task_ids:
                raise StdioFormatAdapterError(
                    "format_adapter_protocol_error",
                    f"重复的 media_ref task_id：{ref.task_id}",
                    status_code=502,
                )
            self._register_path(ref.path)
            self._seen_media_task_ids.add(ref.task_id)
            self._media_refs.append(ref)
        elif ftype == "end":
            if self._open_chunks:
                raise StdioFormatAdapterError(
                    "format_adapter_protocol_error",
                    "导出结束时仍存在未闭合的分块文件，已拒绝发布残缺导出。",
                    status_code=502,
                )
            self.saw_end = True
        elif ftype == "error":
            code = str(frame.get("code") or "adapter_error")
            msg = str(frame.get("message") or "格式插件报告导出错误")
            raise StdioFormatAdapterError(
                code,
                msg,
                status_code=422,
                stderr_excerpt=stderr_excerpt,
            )
        else:
            raise StdioFormatAdapterError(
                "format_adapter_protocol_error",
                f"未知的导出输出帧类型：{ftype!r}",
                status_code=502,
            )

    def close_open_handles(self) -> None:
        for _, _, fh in list(self._open_chunks.values()):
            try:
                fh.close()
            except Exception:
                pass
        self._open_chunks.clear()

    def finalize(self, temp_root: Path) -> StagedExportOutput:
        if not self.saw_end or self._open_chunks:
            self.close_open_handles()
            raise StdioFormatAdapterError(
                "format_adapter_protocol_error",
                "格式插件输出缺少 end 结束标记或分块未完成，已拒绝发布残缺导出。",
                status_code=502,
            )
        return StagedExportOutput(
            temp_root=temp_root,
            files=self._files,
            media_refs=self._media_refs,
        )


async def run_stdio_parse_import(
    *,
    source_tier: Literal["official", "third_party"],
    installation_id: str,
    artifact_path: str,
    artifact_sha256: str,
    entrypoint: Sequence[str],
    format_id: str,
    media_type: str,
    staged_local_path: Path,
    staged_sha256: str,
    mapping: Mapping[str, Any],
    options: Mapping[str, Any],
    timeout_seconds: float = DEFAULT_STDIO_TIMEOUT_SECONDS,
    artifacts_base_dir: Path | None = None,
) -> list[FormatAdapterParsedItem]:
    try:
        package_dir = verify_installed_artifact(
            artifact_path,
            expected_digest=artifact_sha256,
            base_dir=artifacts_base_dir,
        )
    except FormatAdapterArtifactError as exc:
        raise StdioFormatAdapterError(
            exc.error_code, exc.message, status_code=exc.status_code
        ) from None

    input_size = staged_local_path.stat().st_size
    if input_size > MAX_IMPORT_INPUT_BYTES:
        raise StdioFormatAdapterError(
            "resource_budget_exceeded:max_external_import_bytes",
            f"导入文件体积超过上限（{MAX_IMPORT_INPUT_BYTES} 字节）。",
            status_code=422,
        )

    suffix = staged_local_path.suffix if staged_local_path.suffix else ".dat"
    safe_suffix = (
        suffix if len(suffix) <= 16 and suffix.replace(".", "").isalnum() else ".dat"
    )
    input_handle = f"input{safe_suffix}"

    with tempfile.TemporaryDirectory(prefix="yoao-fa-imp-") as tmp_str:
        tmp_root = Path(tmp_str)
        input_dir = tmp_root / "input"
        output_dir = tmp_root / "output"
        if os.name == "nt":
            input_dir.mkdir()
            output_dir.mkdir()
        else:
            os.chmod(tmp_root, 0o700)
            input_dir.mkdir(mode=0o700)
            output_dir.mkdir(mode=0o700)
        dest_input = input_dir / input_handle
        shutil.copy2(staged_local_path, dest_input)
        if os.name != "nt":
            try:
                os.chmod(dest_input, 0o444)
            except OSError:
                pass

        meta_frame = {
            "type": "meta",
            "protocol_version": FORMAT_ADAPTER_PROTOCOL_STDIO_V1,
            "operation": "parse_import",
            "format_id": format_id,
            "media_type": media_type,
            "staged_sha256": staged_sha256,
            "input_handle": input_handle,
            "input_size_bytes": input_size,
            "mapping": dict(mapping),
            "options": dict(options),
        }
        stdin_payload = (
            json.dumps(meta_frame, ensure_ascii=False, separators=(",", ":"))
            + "\n"
            + '{"type":"end"}\n'
        )

        runner = (
            _find_online_docker_runner()
            if (
                source_tier == "third_party"
                or probe_isolation_environment().official_backend
                == "third_party_runner_container"
            )
            else None
        )
        if runner is not None:
            deployment, runner_id = runner
            stdout_path = await _run_via_host_runner(
                deployment=deployment,
                runner_id=runner_id,
                installation_id=installation_id,
                artifact_path=artifact_path,
                artifact_sha256=artifact_sha256,
                entrypoint=entrypoint,
                operation="parse_import",
                input_dir=input_dir,
                output_dir=output_dir,
                stdin_lines=[stdin_payload],
                timeout_seconds=timeout_seconds,
            )
            with stdout_path.open("rb") as fh:
                return _parse_import_stdout_lines(fh)

        cmd, env, cwd, is_node = _prepare_command_and_env(
            source_tier=source_tier,
            package_dir=package_dir,
            input_dir=input_dir,
            output_dir=output_dir,
            entrypoint=entrypoint,
            timeout_seconds=timeout_seconds,
        )
        if os.name == "nt":
            return await asyncio.to_thread(
                _run_windows_popen_parse_import,
                cmd=cmd,
                env=env,
                cwd=cwd,
                stdin_payload=stdin_payload,
                timeout_seconds=timeout_seconds,
            )
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=str(cwd),
            env=env,
            limit=MAX_STDIO_RECORD_BYTES + 64,
            preexec_fn=_make_preexec_limits(
                cpu_seconds=int(max(10, timeout_seconds)),
                memory_bytes=0 if is_node else 1024 * 1024 * 1024,
            ),
        )
        stderr_task = asyncio.create_task(_read_bounded_stderr(proc.stderr))
        try:
            assert proc.stdin is not None and proc.stdout is not None
            proc.stdin.write(stdin_payload.encode("utf-8"))
            await proc.stdin.drain()
            proc.stdin.close()

            async def _consume() -> list[FormatAdapterParsedItem]:
                items: list[FormatAdapterParsedItem] = []
                saw_end = False
                while True:
                    raw_line = await _read_ndjson_line(proc.stdout)
                    if raw_line is None:
                        break
                    if not raw_line.strip():
                        continue
                    if saw_end:
                        raise StdioFormatAdapterError(
                            "format_adapter_protocol_error",
                            "格式插件在 end 标记之后继续输出了多余数据。",
                            status_code=502,
                        )
                    frame = _parse_ndjson_frame(raw_line)
                    ftype = frame["type"]
                    if ftype == "item":
                        if len(items) >= MAX_PARSED_ITEMS:
                            raise StdioFormatAdapterError(
                                "format_adapter_budget_exceeded",
                                f"解析条目数量超过上限（最多 {MAX_PARSED_ITEMS} 条）。",
                                status_code=422,
                            )
                        raw_item = frame.get("item")
                        if not isinstance(raw_item, dict):
                            raise StdioFormatAdapterError(
                                "format_adapter_protocol_error",
                                "item 帧缺少对象字段 item。",
                                status_code=502,
                            )
                        try:
                            items.append(
                                FormatAdapterParsedItem.model_validate(raw_item)
                            )
                        except ValidationError as exc:
                            raise StdioFormatAdapterError(
                                "format_adapter_protocol_error",
                                f"解析条目校验失败：{exc}",
                                status_code=502,
                            ) from None
                    elif ftype == "end":
                        saw_end = True
                    elif ftype == "error":
                        raise StdioFormatAdapterError(
                            str(frame.get("code") or "adapter_error"),
                            str(frame.get("message") or "格式插件报告解析错误"),
                            status_code=422,
                        )
                    else:
                        raise StdioFormatAdapterError(
                            "format_adapter_protocol_error",
                            f"未知的导入输出帧类型：{ftype!r}",
                            status_code=502,
                        )
                rc = await proc.wait()
                stderr_text = await stderr_task
                if rc != 0:
                    raise StdioFormatAdapterError(
                        "format_adapter_process_failed",
                        f"格式插件进程异常退出（exit={rc}）：{stderr_text[:400]}",
                        status_code=502,
                        stderr_excerpt=stderr_text,
                    )
                if not saw_end:
                    raise StdioFormatAdapterError(
                        "format_adapter_protocol_error",
                        "格式插件输出缺少 end 结束标记，已拒绝采纳不完整结果。",
                        status_code=502,
                        stderr_excerpt=stderr_text,
                    )
                return items

            return await asyncio.wait_for(_consume(), timeout=timeout_seconds)
        except asyncio.TimeoutError:
            _kill_process_group(proc)
            await proc.wait()
            stderr_text = await stderr_task
            raise StdioFormatAdapterError(
                "format_adapter_timeout",
                f"格式插件解析超时（>{int(timeout_seconds)}s），已终止子进程。",
                status_code=504,
                stderr_excerpt=stderr_text,
            ) from None
        except asyncio.CancelledError:
            _kill_process_group(proc)
            try:
                await proc.wait()
            except Exception:
                pass
            stderr_task.cancel()
            raise
        except StdioFormatAdapterError:
            _kill_process_group(proc)
            try:
                await proc.wait()
            except Exception:
                pass
            if not stderr_task.done():
                stderr_task.cancel()
            raise
        finally:
            _kill_process_group(proc)


async def run_stdio_render_export(
    *,
    source_tier: Literal["official", "third_party"],
    installation_id: str,
    artifact_path: str,
    artifact_sha256: str,
    entrypoint: Sequence[str],
    format_id: str,
    media_type: str,
    options: Mapping[str, Any],
    tasks: Iterable[Mapping[str, Any]],
    timeout_seconds: float = DEFAULT_STDIO_TIMEOUT_SECONDS,
    artifacts_base_dir: Path | None = None,
) -> StagedExportOutput:
    """Run export in stdio adapter and stage verified files on disk.

    Caller MUST call ``result.cleanup()`` in a ``finally`` block.
    """
    try:
        package_dir = verify_installed_artifact(
            artifact_path,
            expected_digest=artifact_sha256,
            base_dir=artifacts_base_dir,
        )
    except FormatAdapterArtifactError as exc:
        raise StdioFormatAdapterError(
            exc.error_code, exc.message, status_code=exc.status_code
        ) from None

    temp_root = Path(tempfile.mkdtemp(prefix="yoao-fa-exp-"))
    input_dir = temp_root / "input"
    output_dir = temp_root / "output"
    staged_dir = temp_root / "staged"
    if os.name == "nt":
        input_dir.mkdir()
        output_dir.mkdir()
        staged_dir.mkdir()
    else:
        os.chmod(temp_root, 0o700)
        input_dir.mkdir(mode=0o700)
        output_dir.mkdir(mode=0o700)
        staged_dir.mkdir(mode=0o700)
    assembler = _ExportStreamAssembler(staged_dir=staged_dir, output_dir=output_dir)

    meta_frame = {
        "type": "meta",
        "protocol_version": FORMAT_ADAPTER_PROTOCOL_STDIO_V1,
        "operation": "render_export",
        "format_id": format_id,
        "media_type": media_type,
        "options": dict(options),
    }

    def _iter_stdin_lines() -> Iterable[str]:
        yield json.dumps(meta_frame, ensure_ascii=False, separators=(",", ":")) + "\n"
        for task in tasks:
            yield (
                json.dumps(
                    {"type": "task", "task": dict(task)},
                    ensure_ascii=False,
                    separators=(",", ":"),
                )
                + "\n"
            )
        yield '{"type":"end"}\n'

    try:
        runner = (
            _find_online_docker_runner()
            if (
                source_tier == "third_party"
                or probe_isolation_environment().official_backend
                == "third_party_runner_container"
            )
            else None
        )
        if runner is not None:
            deployment, runner_id = runner
            stdout_path = await _run_via_host_runner(
                deployment=deployment,
                runner_id=runner_id,
                installation_id=installation_id,
                artifact_path=artifact_path,
                artifact_sha256=artifact_sha256,
                entrypoint=entrypoint,
                operation="render_export",
                input_dir=input_dir,
                output_dir=output_dir,
                stdin_lines=_iter_stdin_lines(),
                timeout_seconds=timeout_seconds,
            )
            with stdout_path.open("rb") as fh:
                for raw_line in fh:
                    if not raw_line.strip():
                        continue
                    assembler.consume_frame(_parse_ndjson_frame(raw_line))
            return assembler.finalize(temp_root)

        cmd, env, cwd, is_node = _prepare_command_and_env(
            source_tier=source_tier,
            package_dir=package_dir,
            input_dir=input_dir,
            output_dir=output_dir,
            entrypoint=entrypoint,
            timeout_seconds=timeout_seconds,
        )
        if os.name == "nt":
            return await asyncio.to_thread(
                _run_windows_popen_render_export,
                cmd=cmd,
                env=env,
                cwd=cwd,
                stdin_lines=list(_iter_stdin_lines()),
                assembler=assembler,
                temp_root=temp_root,
                timeout_seconds=timeout_seconds,
            )
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=str(cwd),
            env=env,
            limit=MAX_STDIO_RECORD_BYTES + 64,
            preexec_fn=_make_preexec_limits(
                cpu_seconds=int(max(10, timeout_seconds)),
                memory_bytes=0 if is_node else 1024 * 1024 * 1024,
            ),
        )
        stderr_task = asyncio.create_task(_read_bounded_stderr(proc.stderr))

        async def _feed_stdin() -> None:
            assert proc.stdin is not None
            try:
                for line in _iter_stdin_lines():
                    proc.stdin.write(line.encode("utf-8"))
                    await proc.stdin.drain()
            except (BrokenPipeError, ConnectionResetError):
                pass
            finally:
                try:
                    proc.stdin.close()
                except Exception:
                    pass

        async def _consume_stdout() -> None:
            assert proc.stdout is not None
            while True:
                raw_line = await _read_ndjson_line(proc.stdout)
                if raw_line is None:
                    break
                if not raw_line.strip():
                    continue
                assembler.consume_frame(_parse_ndjson_frame(raw_line))

        try:

            async def _run_both() -> StagedExportOutput:
                feed_task = asyncio.create_task(_feed_stdin())
                try:
                    await _consume_stdout()
                finally:
                    if not feed_task.done():
                        feed_task.cancel()
                        try:
                            await feed_task
                        except (asyncio.CancelledError, Exception):
                            pass
                rc = await proc.wait()
                stderr_text = await stderr_task
                if rc != 0:
                    raise StdioFormatAdapterError(
                        "format_adapter_process_failed",
                        f"格式插件导出进程异常退出（exit={rc}）：{stderr_text[:400]}",
                        status_code=502,
                        stderr_excerpt=stderr_text,
                    )
                return assembler.finalize(temp_root)

            return await asyncio.wait_for(_run_both(), timeout=timeout_seconds)
        except asyncio.TimeoutError:
            _kill_process_group(proc)
            await proc.wait()
            stderr_text = await stderr_task
            raise StdioFormatAdapterError(
                "format_adapter_timeout",
                f"格式插件导出超时（>{int(timeout_seconds)}s），已终止子进程并丢弃未完成导出。",
                status_code=504,
                stderr_excerpt=stderr_text,
            ) from None
        except asyncio.CancelledError:
            _kill_process_group(proc)
            try:
                await proc.wait()
            except Exception:
                pass
            stderr_task.cancel()
            raise
        finally:
            _kill_process_group(proc)
    except BaseException:
        assembler.close_open_handles()
        _rmtree_force(temp_root)
        raise
