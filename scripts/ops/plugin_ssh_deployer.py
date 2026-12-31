"""Fixed-action on-demand SSH deployer using Paramiko with strict host-key pinning."""

from __future__ import annotations

import base64
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
import hashlib
import inspect
import io
import ipaddress
import json
from pathlib import Path, PurePosixPath
import re
import shlex
import socket
import subprocess
from typing import Any, Literal
from urllib.parse import urlsplit

import paramiko

_HOST_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,253}$")
_USER_RE = re.compile(r"^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$")
_FINGERPRINT_RE = re.compile(r"^SHA256:[A-Za-z0-9+/]{43}$")
_GPU_UUID_RE = re.compile(
    r"^GPU-[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$"
)
_SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$")
_IMAGE_REF_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{1,511}$")
_PINNED_IMAGE_RE = re.compile(r"^[^@\s]+@sha256:[0-9a-f]{64}$")
_CONTAINER_ID_RE = re.compile(r"^[0-9a-f]{64}$")
_IMAGE_ID_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
PLUGIN_PREPARE_ASSETS_COMMAND_OCI_LABEL = "io.yoao.plugin.prepare-assets-command"
_ALLOWED_REMOTE_OPERATIONS = frozenset({"logs", "restart", "stop", "uninstall"})
_CONTAINER_LOCAL_HOSTNAME_MARKERS = frozenset(
    {"localhost", "rustfs", "minio", "api", "redis", "postgres", "host.docker.internal"}
)

RemoteManageOperation = Literal["logs", "restart", "stop", "uninstall"]


class SshDeployError(RuntimeError):
    pass


class SshHostKeyMismatchError(SshDeployError):
    def __init__(
        self,
        message: str,
        *,
        observed_fingerprint: str | None = None,
        expected_fingerprint: str | None = None,
    ) -> None:
        super().__init__(message)
        self.observed_fingerprint = observed_fingerprint
        self.expected_fingerprint = expected_fingerprint


class SshPreflightError(SshDeployError):
    pass


class SshTransferInterruptedError(SshDeployError):
    pass


class SshTargetIdentityMismatchError(SshDeployError):
    pass


class SshUncertainExitError(SshDeployError):
    pass


def normalize_cpu_arch(raw_arch: str | None) -> str:
    cleaned = (raw_arch or "").strip().lower()
    if cleaned in {"x86_64", "amd64", "x64"}:
        return "amd64"
    if cleaned in {"aarch64", "arm64", "armv8l", "armv8"}:
        return "arm64"
    return cleaned or "unknown"


@dataclass(frozen=True)
class RemoteHostFacts:
    arch: str
    docker_available: bool
    uv_available: bool
    free_disk_mb: int
    gpus: list[dict[str, Any]]
    port_in_use: bool
    existing_container_id: str | None = None
    existing_container_running: bool = False
    remote_has_image: bool = False
    remote_can_pull: bool = False
    os_name: str = "linux"
    host_boot_id: str | None = None
    nvidia_driver_version: str | None = None
    nvidia_container_runtime_available: bool = False
    remote_image_arch: str | None = None
    remote_image_id: str | None = None
    remote_image_digests: tuple[str, ...] = ()
    python_version: str | None = None

    @property
    def normalized_arch(self) -> str:
        return normalize_cpu_arch(self.arch)

    def gpu_driver(self, gpu_uuid: str) -> str:
        for gpu in self.gpus:
            if gpu["physical_gpu_uuid"] == gpu_uuid:
                driver = gpu.get("driver_version", self.nvidia_driver_version)
                if driver:
                    return driver
        raise SshPreflightError(
            f"无法核实物理卡 {gpu_uuid} 的驱动版本，拒绝使用旧资格报告"
        )

    def to_target_machine_spec(
        self,
        *,
        device: str = "cpu",
        execution_mode: str = "container",
    ) -> Any:
        from yoao.plugin_artifact_cache import TargetMachineSpec

        return TargetMachineSpec(
            os=self.os_name or "linux",
            arch=self.normalized_arch,
            device=device,
            python_version=self.python_version,
            execution_mode=execution_mode,
        ).normalized()


@dataclass(frozen=True)
class ImageTransferReport:
    strategy: Literal["reused_existing", "remote_pull", "ssh_push"]
    ssh_bytes_transferred: int
    verified_image_id: str | None
    verified_arch: str | None = None
    verified_digest: str | None = None
    image_target: str | None = None


@dataclass(frozen=True)
class RemoteUvPackageFacts:
    package_path: str
    manifest: Any
    lockfile_name: str
    lockfile_path: str
    lockfile_sha256: str
    entrypoint: list[str]
    entrypoint_sha256: str
    source_tree_sha256: str
    selected_extras: tuple[str, ...]
    system_dependencies: tuple[str, ...]
    python_requirement: str | None
    offline_bundle_sha256: str | None = None
    declared_execution_mode: str = "uv_venv"


@dataclass(frozen=True)
class ReachabilityProbeReport:
    platform_to_remote_ok: bool
    remote_to_platform_ok: bool
    failed_direction: Literal["platform_to_remote", "remote_to_platform", "both"] | None
    trial_ready: bool
    message: str
    return_target: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "platform_to_remote_ok": self.platform_to_remote_ok,
            "remote_to_platform_ok": self.remote_to_platform_ok,
            "failed_direction": self.failed_direction,
            "trial_ready": self.trial_ready,
            "message": self.message,
            "return_target": self.return_target,
        }


def compute_host_key_fingerprint(key: paramiko.PKey) -> str:
    digest = hashlib.sha256(key.asbytes()).digest()
    encoded = base64.b64encode(digest).decode("ascii").rstrip("=")
    return f"SHA256:{encoded}"


def validate_ssh_target(host: str, port: int, username: str) -> tuple[str, int, str]:
    cleaned_host = host.strip()
    cleaned_user = username.strip()
    if not _HOST_RE.fullmatch(cleaned_host):
        raise SshDeployError(f"无效的 SSH 目标主机：{host!r}")
    if isinstance(port, bool) or not isinstance(port, int) or not (1 <= port <= 65535):
        raise SshDeployError("SSH 端口必须为 1..65535 的整数")
    if not _USER_RE.fullmatch(cleaned_user):
        raise SshDeployError(f"无效的 SSH 用户名：{username!r}")
    return cleaned_host, port, cleaned_user


def validate_fingerprint(fingerprint: str) -> str:
    cleaned = fingerprint.strip()
    if not _FINGERPRINT_RE.fullmatch(cleaned):
        raise SshDeployError(
            "SSH 主机指纹必须为 SHA256:<43位Base64> 格式，请先获取并核对目标机指纹"
        )
    return cleaned


def probe_ssh_host_fingerprint(
    host: str, port: int = 22, *, timeout: float = 8.0
) -> dict[str, Any]:
    cleaned_host = host.strip()
    if not _HOST_RE.fullmatch(cleaned_host):
        raise SshDeployError(f"无效的 SSH 目标主机：{host!r}")
    if isinstance(port, bool) or not isinstance(port, int) or not (1 <= port <= 65535):
        raise SshDeployError("SSH 端口必须为 1..65535 的整数")
    sock = socket.create_connection((cleaned_host, port), timeout=timeout)
    transport = paramiko.Transport(sock)
    try:
        transport.start_client(timeout=timeout)
        key = transport.get_remote_server_key()
        if key is None:
            raise SshDeployError("目标主机未返回有效的 SSH 主机密钥")
        return {
            "host": cleaned_host,
            "port": port,
            "key_type": key.get_name(),
            "fingerprint": compute_host_key_fingerprint(key),
        }
    finally:
        transport.close()


class StrictPinnedHostKeyPolicy(paramiko.MissingHostKeyPolicy):
    def __init__(self, expected_fingerprint: str) -> None:
        self.expected_fingerprint = validate_fingerprint(expected_fingerprint)

    def missing_host_key(
        self, client: paramiko.SSHClient, hostname: str, key: paramiko.PKey
    ) -> None:
        observed = compute_host_key_fingerprint(key)
        if observed != self.expected_fingerprint:
            raise SshHostKeyMismatchError(
                f"目标主机 {hostname} 的 SSH 密钥指纹已变更（期望 {self.expected_fingerprint}，实际 {observed}），已拒绝连接",
                observed_fingerprint=observed,
                expected_fingerprint=self.expected_fingerprint,
            )


def _load_private_key_from_memory(
    private_key_pem: str, passphrase: str | None = None
) -> paramiko.PKey:
    last_exc: Exception | None = None
    for key_cls in (paramiko.Ed25519Key, paramiko.ECDSAKey, paramiko.RSAKey):
        try:
            return key_cls.from_private_key(
                io.StringIO(private_key_pem), password=passphrase or None
            )
        except Exception as exc:
            last_exc = exc
    raise SshDeployError(f"无法解析 SSH 私钥或口令错误：{last_exc}")


def connect_pinned_ssh(
    *,
    host: str,
    port: int,
    username: str,
    expected_fingerprint: str,
    auth_method: Literal["password", "private_key"],
    password: str | None = None,
    private_key: str | None = None,
    passphrase: str | None = None,
    timeout: float = 15.0,
) -> paramiko.SSHClient:
    cleaned_host, cleaned_port, cleaned_user = validate_ssh_target(host, port, username)
    policy = StrictPinnedHostKeyPolicy(expected_fingerprint)
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(policy)
    connect_kwargs: dict[str, Any] = {
        "hostname": cleaned_host,
        "port": cleaned_port,
        "username": cleaned_user,
        "timeout": timeout,
        "banner_timeout": timeout,
        "auth_timeout": timeout,
        "allow_agent": False,
        "look_for_keys": False,
    }
    if auth_method == "password":
        if not password:
            raise SshDeployError("密码认证必须提供临时密码")
        connect_kwargs["password"] = password
    elif auth_method == "private_key":
        if not private_key:
            raise SshDeployError("密钥认证必须提供私钥内容")
        connect_kwargs["pkey"] = _load_private_key_from_memory(private_key, passphrase)
    else:
        raise SshDeployError(f"不支持的 SSH 认证方式：{auth_method!r}")
    try:
        client.connect(**connect_kwargs)
    except SshHostKeyMismatchError:
        client.close()
        raise
    except Exception as exc:
        client.close()
        raise SshDeployError(f"SSH 连接或认证失败：{exc}") from None
    return client


def _exec_fixed(
    client: paramiko.SSHClient, cmd: str, *, timeout: float = 60.0
) -> tuple[int, str, str]:
    _stdin, stdout, stderr = client.exec_command(cmd, timeout=timeout)
    exit_code = stdout.channel.recv_exit_status()
    out = stdout.read().decode("utf-8", errors="replace")
    err = stderr.read().decode("utf-8", errors="replace")
    return exit_code, out, err


def _write_remote_private_file(
    client: paramiko.SSHClient,
    remote_path: str,
    content: bytes,
    *,
    mode: int = 0o600,
    timeout: float = 20.0,
) -> None:
    open_sftp = getattr(client, "open_sftp", None)
    if callable(open_sftp):
        sftp = open_sftp()
        try:
            with sftp.open(remote_path, "wb") as handle:
                handle.write(content)
            sftp.chmod(remote_path, mode)
            return
        finally:
            sftp.close()
    octal_mode = format(mode & 0o777, "04o")
    cmd = (
        f"umask 077 && cat > {shlex.quote(remote_path)} && "
        f"chmod {octal_mode} {shlex.quote(remote_path)}"
    )
    stdin, stdout, stderr = client.exec_command(cmd, timeout=timeout)
    try:
        stdin.write(content)
        stdin.flush()
        stdin.channel.shutdown_write()
    finally:
        stdin.close()
    rc = stdout.channel.recv_exit_status()
    if rc != 0:
        err = stderr.read().decode("utf-8", errors="replace").strip()
        raise SshDeployError(f"写入远端受保护文件失败：{err or rc}")


def _parse_remote_image_inspect_line(
    raw: str,
) -> tuple[str | None, str | None, str | None, tuple[str, ...]]:
    line = raw.strip()
    if not line:
        return None, None, None, ()
    if "|" not in line:
        img_id = line.splitlines()[0].strip()
        return img_id or None, None, None, ()
    parts = line.split("|", 3)
    img_id = parts[0].strip() or None
    img_arch = parts[1].strip() if len(parts) > 1 and parts[1].strip() else None
    img_os = parts[2].strip().lower() if len(parts) > 2 and parts[2].strip() else None
    digests: tuple[str, ...] = ()
    if len(parts) > 3 and parts[3].strip():
        try:
            parsed_digests = json.loads(parts[3].strip())
            if isinstance(parsed_digests, list):
                digests = tuple(
                    str(d).strip()
                    for d in parsed_digests
                    if isinstance(d, str) and str(d).strip()
                )
        except ValueError:
            pass
    return img_id, img_arch, img_os, digests


def probe_remote_platform(client: paramiko.SSHClient) -> tuple[str, str, str | None]:
    rc, uname_out, _ = _exec_fixed(client, "uname -sm", timeout=10)
    if rc != 0 or len(uname_out.split()) != 2:
        raise SshPreflightError("无法确认远端主机操作系统与 CPU 架构")
    os_name, arch = uname_out.split()
    py_rc, py_out, _ = _exec_fixed(
        client,
        "python3 -c 'import sys; print(f\"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}\")' 2>/dev/null || true",
        timeout=10,
    )
    return (
        os_name.lower(),
        arch,
        py_out.strip() if py_rc == 0 and py_out.strip() else None,
    )


def inspect_remote_host(
    client: paramiko.SSHClient,
    *,
    installation_id: str | None = None,
    target_port: int,
    image_ref: str | None = None,
    registry_host: str | None = None,
    expected_image_id: str | None = None,
) -> RemoteHostFacts:
    if installation_id is not None and not _SAFE_ID_RE.fullmatch(installation_id):
        raise SshDeployError("无效的安装标识")
    if (
        isinstance(target_port, bool)
        or not isinstance(target_port, int)
        or not (1 <= target_port <= 65535)
    ):
        raise SshDeployError("远端服务端口必须为 1..65535 的整数")

    os_name, arch, python_version = probe_remote_platform(client)

    brc, boot_out, _ = _exec_fixed(
        client, "cat /proc/sys/kernel/random/boot_id 2>/dev/null || true", timeout=10
    )
    host_boot_id = boot_out.strip() if brc == 0 and boot_out.strip() else None

    d_rc, d_out, _ = _exec_fixed(
        client,
        "docker info --format '{{.ServerVersion}}|{{json .Runtimes}}|{{.DefaultRuntime}}'",
        timeout=15,
    )
    docker_ok = d_rc == 0
    nvidia_runtime_ok = False
    if docker_ok:
        lowered_docker_info = d_out.lower()
        if "nvidia" in lowered_docker_info:
            nvidia_runtime_ok = True
        else:
            nrc, _, _ = _exec_fixed(
                client,
                "command -v nvidia-container-runtime || command -v nvidia-ctk",
                timeout=10,
            )
            nvidia_runtime_ok = nrc == 0

    u_rc, _, _ = _exec_fixed(
        client,
        'PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH" command -v uv',
        timeout=10,
    )
    uv_ok = u_rc == 0

    df_rc, df_out, _ = _exec_fixed(
        client, "df -Pm . | awk 'NR==2 {print $4}'", timeout=10
    )
    try:
        free_disk_mb = int(df_out.strip()) if df_rc == 0 and df_out.strip() else 0
    except ValueError:
        free_disk_mb = 0

    gpus: list[dict[str, Any]] = []
    driver_version: str | None = None
    g_rc, g_out, _ = _exec_fixed(
        client,
        "nvidia-smi --query-gpu=uuid,name,memory.total,driver_version --format=csv,noheader,nounits",
        timeout=10,
    )
    if g_rc == 0:
        for line in g_out.splitlines():
            parts = [p.strip() for p in line.split(",")]
            if len(parts) >= 3 and _GPU_UUID_RE.fullmatch(parts[0]):
                drv = parts[3] if len(parts) >= 4 and parts[3] else None
                if drv and driver_version is None:
                    driver_version = drv
                gpus.append(
                    {
                        "physical_gpu_uuid": parts[0],
                        "name": parts[1],
                        "memory_mb": int(parts[2]) if parts[2].isdigit() else 0,
                        "driver_version": drv,
                    }
                )

    port_probe_py = (
        "import socket, sys; "
        f"p={int(target_port)}; "
        "c=socket.socket(socket.AF_INET, socket.SOCK_STREAM); "
        "in_use=(c.connect_ex(('127.0.0.1', p)) == 0); c.close(); "
        "sys.exit(0 if in_use else 1)"
    )
    p_rc, _, _ = _exec_fixed(
        client,
        f"python3 -c {shlex.quote(port_probe_py)}",
        timeout=10,
    )
    port_in_use = p_rc == 0

    remote_has_image = False
    remote_can_pull = False
    remote_image_arch: str | None = None
    remote_image_id: str | None = None
    remote_image_digests: tuple[str, ...] = ()

    if docker_ok and image_ref and _IMAGE_REF_RE.fullmatch(image_ref.strip()):
        cleaned_ref = image_ref.strip()
        img_rc, img_out, _ = _exec_fixed(
            client,
            "docker image inspect --format '{{.Id}}|{{.Architecture}}|{{.Os}}|{{json .RepoDigests}}' "
            + shlex.quote(cleaned_ref),
            timeout=15,
        )
        if img_rc == 0:
            remote_image_id, remote_image_arch, _img_os, remote_image_digests = (
                _parse_remote_image_inspect_line(img_out)
            )
            remote_has_image = cleaned_ref in remote_image_digests
        if (
            not remote_has_image
            and expected_image_id
            and _IMAGE_ID_RE.fullmatch(expected_image_id.strip())
        ):
            clean_img_id = expected_image_id.strip()
            id_rc, id_out, _ = _exec_fixed(
                client,
                "docker image inspect --format '{{.Id}}|{{.Architecture}}|{{.Os}}|{{json .RepoDigests}}' "
                + shlex.quote(clean_img_id),
                timeout=15,
            )
            if id_rc == 0:
                (
                    found_id,
                    found_arch,
                    _found_os,
                    found_digests,
                ) = _parse_remote_image_inspect_line(id_out)
                if found_id == clean_img_id:
                    remote_image_id = found_id
                    remote_image_arch = found_arch
                    remote_image_digests = found_digests
                    remote_has_image = True
        if not remote_has_image and registry_host:
            reg_host = registry_host.strip()
            scheme = "http" if ":" in reg_host else "https"
            probe_url = f"{scheme}://{reg_host}/v2/"
            r_rc, _, _ = _exec_fixed(
                client,
                f"curl -fsS --max-time 5 -o /dev/null {shlex.quote(probe_url)}",
                timeout=10,
            )
            remote_can_pull = r_rc == 0

    return RemoteHostFacts(
        arch=arch,
        docker_available=docker_ok,
        uv_available=uv_ok,
        free_disk_mb=free_disk_mb,
        gpus=gpus,
        port_in_use=port_in_use,
        existing_container_id=None,
        existing_container_running=False,
        remote_has_image=remote_has_image,
        remote_can_pull=remote_can_pull,
        os_name=os_name,
        host_boot_id=host_boot_id,
        nvidia_driver_version=driver_version,
        nvidia_container_runtime_available=nvidia_runtime_ok,
        remote_image_arch=remote_image_arch,
        remote_image_id=remote_image_id,
        remote_image_digests=remote_image_digests,
        python_version=python_version,
    )


def validate_remote_host_preflight(
    facts: RemoteHostFacts,
    *,
    runtime_mode: Literal["container", "uv_venv"],
    target_port: int,
    expected_arch: str | None = None,
    min_free_disk_mb: int = 512,
    required_disk_mb: int | None = None,
    required_memory_mb: int | None = None,
    require_gpu: bool = False,
    gpu_uuid: str | None = None,
    requested_gpu_uuid: str | None = None,
    check_port_free: bool = True,
) -> str | None:
    if not facts.os_name or facts.os_name.lower() != "linux":
        raise SshPreflightError(
            f"远端主机操作系统 {facts.os_name!r} 不受支持（当前仅支持 Linux 节点）"
        )
    remote_arch = normalize_cpu_arch(facts.arch)
    if remote_arch not in {"amd64", "arm64"}:
        raise SshPreflightError(
            f"无法识别或不支持的远端 CPU 架构：{facts.arch!r}（仅支持 x86_64/amd64 或 aarch64/arm64）"
        )
    if expected_arch:
        artifact_arch = normalize_cpu_arch(expected_arch)
        if artifact_arch != "unknown" and artifact_arch != remote_arch:
            raise SshPreflightError(
                f"远端主机 CPU 架构不匹配（主机 {facts.arch}/{remote_arch}，制品 {expected_arch}/{artifact_arch}）"
            )
    effective_disk_mb = (
        int(required_disk_mb) if required_disk_mb is not None else int(min_free_disk_mb)
    )
    if facts.free_disk_mb < max(1, effective_disk_mb):
        raise SshPreflightError(
            f"远端主机可用磁盘空间不足（剩余 {facts.free_disk_mb} MB，至少需要 {effective_disk_mb} MB）"
        )
    if runtime_mode == "container" and not facts.docker_available:
        raise SshPreflightError(
            "远端主机未安装或未启动 Docker，可切换为受信任 uv 环境安装"
        )
    if runtime_mode == "uv_venv" and not facts.uv_available:
        raise SshPreflightError("远端主机未安装 uv，无法使用独立 uv 环境部署")
    if check_port_free and facts.port_in_use:
        raise SshPreflightError(
            f"远端端口 {target_port} 已被其他服务占用，拒绝启动或接管未知服务"
        )

    raw_gpu = requested_gpu_uuid if requested_gpu_uuid is not None else gpu_uuid
    cleaned_gpu = (
        raw_gpu.strip() if isinstance(raw_gpu, str) and raw_gpu.strip() else None
    )
    if cleaned_gpu and not _GPU_UUID_RE.fullmatch(cleaned_gpu):
        raise SshPreflightError(f"无效的远端 GPU UUID：{cleaned_gpu!r}")

    if require_gpu or cleaned_gpu is not None:
        if not facts.gpus:
            raise SshPreflightError(
                "远端主机未检测到可用 NVIDIA 驱动或 GPU，CUDA 插件不会静默回退到 CPU"
            )
        if runtime_mode == "container" and not facts.nvidia_container_runtime_available:
            raise SshPreflightError(
                "远端 Docker 未配置 NVIDIA Container Runtime（nvidia-container-toolkit），无法运行 GPU 容器"
            )
        known_uuids = [str(item.get("physical_gpu_uuid") or "") for item in facts.gpus]
        if cleaned_gpu is not None:
            if cleaned_gpu not in known_uuids:
                raise SshPreflightError(
                    f"远端主机未找到指定的物理 GPU {cleaned_gpu}（可用 GPU：{', '.join(known_uuids)}）"
                )
            return cleaned_gpu
        return known_uuids[0]
    _ = required_memory_mb
    return None


def _default_local_image_chunks(image_ref: str) -> Iterable[bytes]:
    proc = subprocess.Popen(
        ["docker", "--context", "default", "save", image_ref],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    assert proc.stdout is not None and proc.stderr is not None
    try:
        while True:
            chunk = proc.stdout.read(262144)
            if not chunk:
                break
            yield chunk
        rc = proc.wait(timeout=30)
        if rc != 0:
            err = proc.stderr.read().decode("utf-8", errors="replace").strip()
            raise SshTransferInterruptedError(
                f"本机 docker save 导出镜像失败：{err or rc}"
            )
    finally:
        proc.stdout.close()
        proc.stderr.close()


def _verify_remote_image_identity(
    client: paramiko.SSHClient,
    *,
    image_target: str,
    pinned_ref: str,
    remote_host_arch: str,
    expected_arch: str | None,
    expected_image_id: str | None,
    require_repo_digest: bool,
) -> tuple[str | None, str | None]:
    rc, out, _ = _exec_fixed(
        client,
        "docker image inspect --format '{{.Id}}|{{.Architecture}}|{{.Os}}|{{json .RepoDigests}}' "
        + shlex.quote(image_target),
        timeout=15,
    )
    if rc != 0 or not out.strip():
        return None, None
    img_id, img_arch, img_os, repo_digests = _parse_remote_image_inspect_line(out)
    if img_os != "linux":
        raise SshDeployError(f"远端镜像操作系统 {img_os!r} 与 Linux 主机不匹配")
    if not _IMAGE_ID_RE.fullmatch(img_id or ""):
        raise SshDeployError("无法核实远端镜像 ID")
    img_norm = normalize_cpu_arch(img_arch)
    if img_norm == "unknown" or img_norm != normalize_cpu_arch(remote_host_arch):
        raise SshDeployError(
            f"远端镜像架构（{img_arch}）与远端主机架构（{remote_host_arch}）不匹配"
        )
    if expected_arch and normalize_cpu_arch(expected_arch) != img_norm:
        raise SshDeployError(
            f"远端镜像实际架构（{img_arch}）与期望架构（{expected_arch}）不一致"
        )
    if expected_image_id and img_id != expected_image_id:
        raise SshDeployError(
            f"远端镜像 ID 校验失败（期望 {expected_image_id}，实际 {img_id}）"
        )
    if (
        require_repo_digest or not expected_image_id
    ) and pinned_ref not in repo_digests:
        raise SshDeployError(
            f"远端镜像摘要与锁定引用 {pinned_ref} 不匹配（实际 RepoDigests={list(repo_digests)}）"
        )
    return img_id, img_arch


def ensure_remote_image(
    client: paramiko.SSHClient,
    *,
    image_ref: str,
    facts: RemoteHostFacts,
    expected_arch: str | None = None,
    expected_image_id: str | None = None,
    local_image_streamer: Callable[
        [str], Iterable[bytes]
    ] = _default_local_image_chunks,
) -> ImageTransferReport:
    cleaned_ref = image_ref.strip()
    if not _IMAGE_REF_RE.fullmatch(cleaned_ref) or not _PINNED_IMAGE_RE.fullmatch(
        cleaned_ref
    ):
        raise SshDeployError(
            f"SSH 容器部署必须使用固定 @sha256 摘要的镜像引用：{image_ref!r}"
        )
    expected_digest = "sha256:" + cleaned_ref.split("@sha256:", 1)[1].lower()
    if expected_arch:
        host_norm = normalize_cpu_arch(facts.arch)
        exp_norm = normalize_cpu_arch(expected_arch)
        if (
            host_norm in {"amd64", "arm64"}
            and exp_norm != "unknown"
            and host_norm != exp_norm
        ):
            raise SshDeployError(
                f"远端主机架构（{facts.arch}）与目标镜像架构（{expected_arch}）不匹配，已拒绝传输"
            )

    if facts.remote_has_image:
        img_id, img_arch = _verify_remote_image_identity(
            client,
            image_target=cleaned_ref,
            pinned_ref=cleaned_ref,
            remote_host_arch=facts.arch,
            expected_arch=expected_arch,
            expected_image_id=expected_image_id,
            require_repo_digest=True,
        )
        reused_target = cleaned_ref
        if (
            img_id is None
            and expected_image_id
            and _IMAGE_ID_RE.fullmatch(expected_image_id.strip())
        ):
            clean_img_id = expected_image_id.strip()
            img_id, img_arch = _verify_remote_image_identity(
                client,
                image_target=clean_img_id,
                pinned_ref=cleaned_ref,
                remote_host_arch=facts.arch,
                expected_arch=expected_arch,
                expected_image_id=clean_img_id,
                require_repo_digest=False,
            )
            reused_target = clean_img_id
        if img_id is not None:
            return ImageTransferReport(
                strategy="reused_existing",
                ssh_bytes_transferred=0,
                verified_image_id=img_id,
                verified_arch=img_arch,
                verified_digest=expected_digest,
                image_target=reused_target,
            )

    if facts.remote_can_pull:
        rc, _out, _err = _exec_fixed(
            client,
            f"docker pull {shlex.quote(cleaned_ref)}",
            timeout=600,
        )
        if rc == 0:
            img_id, img_arch = _verify_remote_image_identity(
                client,
                image_target=cleaned_ref,
                pinned_ref=cleaned_ref,
                remote_host_arch=facts.arch,
                expected_arch=expected_arch,
                expected_image_id=expected_image_id,
                require_repo_digest=True,
            )
            if img_id is not None:
                return ImageTransferReport(
                    strategy="remote_pull",
                    ssh_bytes_transferred=0,
                    verified_image_id=img_id,
                    verified_arch=img_arch,
                    verified_digest=expected_digest,
                    image_target=cleaned_ref,
                )

    stdin, stdout, stderr = client.exec_command("docker load", timeout=600)
    transferred = 0
    try:
        for chunk in local_image_streamer(cleaned_ref):
            if not chunk:
                continue
            stdin.write(chunk)
            transferred += len(chunk)
        stdin.flush()
        stdin.channel.shutdown_write()
    except Exception as exc:
        stdin.close()
        raise SshTransferInterruptedError(f"经 SSH 推送镜像传输中断：{exc}") from None

    exit_code = stdout.channel.recv_exit_status()
    load_out = stdout.read().decode("utf-8", errors="replace").strip()
    load_err = stderr.read().decode("utf-8", errors="replace").strip()
    if exit_code != 0:
        raise SshTransferInterruptedError(
            f"远端 docker load 导入镜像失败：{load_err or exit_code}"
        )

    loaded_target = cleaned_ref
    for line in load_out.splitlines():
        if "Loaded image ID:" in line:
            cand = line.split("Loaded image ID:", 1)[1].strip()
            if _IMAGE_ID_RE.fullmatch(cand):
                loaded_target = cand
                break

    img_id, img_arch = _verify_remote_image_identity(
        client,
        image_target=loaded_target,
        pinned_ref=cleaned_ref,
        remote_host_arch=facts.arch,
        expected_arch=expected_arch,
        expected_image_id=expected_image_id,
        require_repo_digest=False,
    )
    if img_id is None and expected_image_id:
        loaded_target = expected_image_id
        img_id, img_arch = _verify_remote_image_identity(
            client,
            image_target=expected_image_id,
            pinned_ref=cleaned_ref,
            remote_host_arch=facts.arch,
            expected_arch=expected_arch,
            expected_image_id=expected_image_id,
            require_repo_digest=False,
        )
    if img_id is None:
        raise SshDeployError("推送镜像后未能核验远端镜像摘要")
    return ImageTransferReport(
        strategy="ssh_push",
        ssh_bytes_transferred=transferred,
        verified_image_id=img_id,
        verified_arch=img_arch,
        verified_digest=expected_digest,
        image_target=loaded_target,
    )


def inspect_remote_plugin_image(
    client: paramiko.SSHClient,
    *,
    image_target: str,
    pinned_artifact: str,
) -> dict[str, Any]:
    from yoao.contracts.inference.plugin import (
        PLUGIN_MANIFEST_OCI_LABEL,
        PLUGIN_QUALIFICATION_COMMAND_OCI_LABEL,
        parse_oci_plugin_manifest,
        parse_oci_qualification_command,
    )

    rc, out, err = _exec_fixed(
        client,
        f"docker image inspect {shlex.quote(image_target.strip())}",
        timeout=20,
    )
    if rc != 0 or not out.strip():
        raise SshDeployError(f"无法读取远端容器镜像元数据：{err.strip() or rc}")
    try:
        docs = json.loads(out)
    except ValueError as exc:
        raise SshDeployError(f"远端容器镜像 inspect JSON 非法：{exc}") from exc
    if not isinstance(docs, list) or not docs or not isinstance(docs[0], Mapping):
        raise SshDeployError("远端容器镜像 inspect 返回为空")
    doc = docs[0]
    image_id = str(doc.get("Id") or "").strip()
    if not _IMAGE_ID_RE.fullmatch(image_id):
        raise SshDeployError(f"远端容器镜像缺少合法的不可变 Image ID：{image_id!r}")
    arch = str(doc.get("Architecture") or "").strip() or None
    cfg = doc.get("Config") if isinstance(doc.get("Config"), Mapping) else {}
    labels = cfg.get("Labels") if isinstance(cfg.get("Labels"), Mapping) else {}
    raw_manifest = labels.get(PLUGIN_MANIFEST_OCI_LABEL)
    if not isinstance(raw_manifest, str) or not raw_manifest.strip():
        raise SshDeployError(
            f"远端镜像缺少必需的 {PLUGIN_MANIFEST_OCI_LABEL} 插件清单标签"
        )
    try:
        manifest = parse_oci_plugin_manifest(raw_manifest, artifact=pinned_artifact)
    except Exception as exc:
        raise SshDeployError(f"远端镜像插件清单校验失败：{exc}") from exc

    qual_cmd: list[str] | None = None
    raw_qual = labels.get(PLUGIN_QUALIFICATION_COMMAND_OCI_LABEL)
    if isinstance(raw_qual, str) and raw_qual.strip():
        try:
            qual_cmd = list(parse_oci_qualification_command(raw_qual))
        except Exception as exc:
            raise SshDeployError(f"远端镜像 GPU 资格命令标签非法：{exc}") from exc

    prepare_cmd: list[str] | None = None
    raw_prepare = labels.get(PLUGIN_PREPARE_ASSETS_COMMAND_OCI_LABEL)
    if raw_prepare is not None:
        try:
            prepare_cmd = list(parse_oci_qualification_command(raw_prepare))
        except Exception as exc:
            msg = str(exc).replace(
                PLUGIN_QUALIFICATION_COMMAND_OCI_LABEL,
                PLUGIN_PREPARE_ASSETS_COMMAND_OCI_LABEL,
            )
            raise SshDeployError(f"远端镜像资产准备命令标签非法：{msg}") from exc

    return {
        "image_id": image_id,
        "architecture": arch,
        "os": doc.get("Os"),
        "manifest": manifest,
        "qualification_command": qual_cmd,
        "prepare_assets_command": prepare_cmd,
    }


def _managed_model_compatibility_json(manifest: Any) -> str:
    return json.dumps(
        [
            item.model_dump(mode="json") if hasattr(item, "model_dump") else item
            for item in getattr(manifest, "managed_model_compatibility", None) or ()
        ],
        separators=(",", ":"),
    )


def _build_remote_container_env(
    *,
    registry_id: str | None,
    installation_id: str,
    logical_device: str,
    cpus: float,
    gpu_resource_id: str | None,
    gpu_uuid: str | None,
    has_gpu_keyring: bool,
    manifest: Any | None,
    image_hosts: Sequence[str],
    has_auth_token: bool,
    image_ref: str | None = None,
    image_id: str | None = None,
    qualification_sha256: str | None = None,
) -> dict[str, str]:
    data_target = "/var/lib/yoao-plugin"
    threads = str(max(1, int(cpus)))
    env: dict[str, str] = {
        "YOAO_PLUGIN_DATA_DIR": data_target,
        "YOAO_PLUGIN_INSTALLATION_ID": installation_id,
        "YOAO_PLUGIN_DEVICE": logical_device,
        "OMP_NUM_THREADS": threads,
        "MKL_NUM_THREADS": threads,
        "OPENBLAS_NUM_THREADS": threads,
    }
    if image_ref:
        env["YOAO_PLUGIN_OCI_ARTIFACT"] = image_ref
    if image_id:
        env["YOAO_PLUGIN_IMAGE_ID"] = image_id
    if has_auth_token:
        env["YOAO_PLUGIN_TOKEN_FILE"] = f"{data_target}/token"
    if registry_id:
        env["YOAO_PLUGIN_REGISTRY_ID"] = registry_id
        env["ROUTE_REGISTRY_ID"] = registry_id
    if gpu_uuid:
        env["YOAO_PLUGIN_GPU_UUID"] = gpu_uuid
        if gpu_resource_id:
            env["YOAO_PLUGIN_GPU_RESOURCE_ID"] = gpu_resource_id
        if has_gpu_keyring:
            env["YOAO_PLUGIN_GPU_KEYRING_FILE"] = f"{data_target}/gpu-keyring.json"
        if qualification_sha256:
            env["YOAO_PLUGIN_QUALIFICATION_FILE"] = (
                "/var/lib/yoao-plugin-qualification/report.json"
            )
            env["YOAO_PLUGIN_QUALIFICATION_SHA256"] = qualification_sha256
    else:
        env["NVIDIA_VISIBLE_DEVICES"] = "void"
        env["CUDA_VISIBLE_DEVICES"] = ""
    if image_hosts:
        env["YOAO_PLUGIN_IMAGE_HOSTS"] = ",".join(image_hosts)
    if manifest is not None:
        plugin_id = getattr(manifest, "plugin_id", None)
        version = getattr(manifest, "version", None)
        asset_sha = getattr(manifest, "asset_manifest_sha256", None)
        allowed_assets = getattr(manifest, "allowed_asset_sources", None) or []
        if plugin_id:
            env["YOAO_PLUGIN_ID"] = str(plugin_id)
        if version:
            env["YOAO_PLUGIN_VERSION"] = str(version)
        if asset_sha:
            env["YOAO_PLUGIN_ASSET_MANIFEST_SHA256"] = str(asset_sha)
        env["YOAO_PLUGIN_ASSET_ORIGINS"] = ",".join(str(x) for x in allowed_assets)
        env["YOAO_PLUGIN_MANAGED_MODEL_COMPATIBILITY"] = (
            _managed_model_compatibility_json(manifest)
        )
    return env


def run_remote_qualification(
    client: paramiko.SSHClient,
    *,
    installation_id: str,
    registry_id: str,
    image_ref: str,
    image_target: str | None = None,
    image_id: str,
    qualification_command: Sequence[str],
    gpu_uuid: str,
    gpu_resource_id: str,
    manifest: Any,
    cpus: float = 2.0,
    memory_mb: int | None = None,
) -> dict[str, Any]:
    """Run isolated remote GPU lifecycle qualification per the existing YOAO protocol."""
    import secrets as _secrets
    from yoao.contracts.lifecycle import validate_managed_lifecycle_evidence

    def _canonical_bytes(payload: Mapping[str, Any]) -> bytes:
        return json.dumps(
            dict(payload),
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=True,
            allow_nan=False,
        ).encode("utf-8")

    if not _SAFE_ID_RE.fullmatch(installation_id):
        raise SshDeployError("无效的安装标识")
    if not _PINNED_IMAGE_RE.fullmatch(image_ref.strip()):
        raise SshDeployError(
            f"远端资格测试必须使用锁定 @sha256 的镜像引用：{image_ref!r}"
        )
    if not _IMAGE_ID_RE.fullmatch(image_id.strip()):
        raise SshDeployError(f"远端资格测试缺少合法镜像 ID：{image_id!r}")
    if not _GPU_UUID_RE.fullmatch(gpu_uuid.strip()):
        raise SshDeployError(f"远端资格测试缺少合法物理 GPU UUID：{gpu_uuid!r}")
    if not gpu_resource_id or not gpu_resource_id.strip():
        raise SshDeployError("远端资格测试缺少预留 GPU 资源标识 gpu_resource_id")
    cmd_parts = [
        str(part) for part in qualification_command if isinstance(part, str) and part
    ]
    if not cmd_parts:
        raise SshDeployError(
            "远端 CUDA 镜像未声明 io.yoao.plugin.qualification-command，禁止跳过资格测试或降级为 CPU"
        )

    state_rel = f"$HOME/.local/share/yoao/plugins/instances/{installation_id}"
    rc, dir_out, err = _exec_fixed(
        client,
        f"mkdir -p -m 0700 {state_rel}/data && realpath {state_rel}",
        timeout=15,
    )
    if rc != 0 or not dir_out.strip():
        raise SshDeployError(f"创建远端资格测试状态目录失败：{err.strip() or rc}")
    abs_state_dir = dir_out.strip().splitlines()[-1].strip()
    abs_data_dir = f"{abs_state_dir}/data"
    work_dir = f"{abs_state_dir}/.qualify-{_secrets.token_hex(6)}"
    output_dir = f"{work_dir}/output"
    context_file = f"{work_dir}/context.json"
    env_file = f"{work_dir}/qualify.env"
    report_file = f"{output_dir}/report.json"

    mk_rc, _, mk_err = _exec_fixed(
        client,
        f"mkdir -p -m 0700 {shlex.quote(output_dir)} && chmod 0700 {shlex.quote(work_dir)}",
        timeout=15,
    )
    if mk_rc != 0:
        raise SshDeployError(f"创建远端资格测试临时目录失败：{mk_err.strip() or mk_rc}")

    pools_raw = getattr(manifest, "pools", None) or {}
    pools_payload = {
        name: (
            pool.model_dump(mode="json") if hasattr(pool, "model_dump") else dict(pool)
        )
        for name, pool in pools_raw.items()
    }
    plugin_id = str(getattr(manifest, "plugin_id", ""))
    plugin_version = str(getattr(manifest, "version", ""))
    asset_sha = str(getattr(manifest, "asset_manifest_sha256", "") or "")
    data_target = "/var/lib/yoao-plugin"
    ctx_target = "/var/lib/yoao-qualification/context.json"
    out_dir_target = "/var/lib/yoao-qualification/output"
    out_file_target = f"{out_dir_target}/report.json"

    context_payload = {
        "schema_version": 1,
        "plugin_id": plugin_id,
        "plugin_version": plugin_version,
        "artifact": image_ref.strip(),
        "image_id": image_id.strip(),
        "registry_id": str(registry_id),
        "gpu_resource_id": gpu_resource_id.strip(),
        "physical_gpu_uuid": gpu_uuid.strip(),
        "logical_device": "cuda:0",
        "asset_manifest_sha256": asset_sha,
        "pools": pools_payload,
        "data_dir": data_target,
        "output_file": out_file_target,
        "fixture_file": None,
        "model_approval_ref": None,
        "fixture_approval_ref": None,
    }
    env_map = {
        "YOAO_PLUGIN_ID": plugin_id,
        "YOAO_PLUGIN_VERSION": plugin_version,
        "YOAO_PLUGIN_OCI_ARTIFACT": image_ref.strip(),
        "YOAO_PLUGIN_IMAGE_ID": image_id.strip(),
        "YOAO_PLUGIN_REGISTRY_ID": str(registry_id),
        "YOAO_PLUGIN_GPU_RESOURCE_ID": gpu_resource_id.strip(),
        "YOAO_PLUGIN_GPU_UUID": gpu_uuid.strip(),
        "YOAO_PLUGIN_DEVICE": "cuda:0",
        "YOAO_PLUGIN_ASSET_MANIFEST_SHA256": asset_sha,
        "YOAO_PLUGIN_POOLS_JSON": json.dumps(
            pools_payload, sort_keys=True, separators=(",", ":")
        ),
        "YOAO_PLUGIN_DATA_DIR": data_target,
        "YOAO_QUALIFICATION_CONTEXT_FILE": ctx_target,
        "YOAO_QUALIFICATION_OUTPUT_FILE": out_file_target,
        "VALIDATION_IMAGE_ID": image_id.strip(),
        "VALIDATION_GPU_UUID": gpu_uuid.strip(),
    }
    if any(
        not isinstance(val, str) or any(ch in val for ch in "\n\r\x00")
        for val in env_map.values()
    ):
        raise SshDeployError("远端资格测试环境变量包含非法控制字符")

    try:
        _write_remote_private_file(
            client,
            context_file,
            json.dumps(context_payload, sort_keys=True, separators=(",", ":")).encode(
                "utf-8"
            ),
            mode=0o600,
        )
        _write_remote_private_file(
            client,
            env_file,
            "".join(f"{k}={v}\n" for k, v in sorted(env_map.items())).encode("utf-8"),
            mode=0o600,
        )

        id_rc, id_out, _ = _exec_fixed(client, "id -u && id -g", timeout=10)
        remote_user_spec: str | None = None
        if id_rc == 0:
            id_lines = [line.strip() for line in id_out.splitlines() if line.strip()]
            if len(id_lines) >= 2 and id_lines[0].isdigit() and id_lines[1].isdigit():
                remote_user_spec = f"{id_lines[0]}:{id_lines[1]}"

        run_args = [
            "docker",
            "run",
            "--rm",
            "--network",
            "none",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges:true",
            "--gpus",
            f"device={gpu_uuid.strip()}",
            "--cpus",
            str(float(cpus)),
        ]
        if remote_user_spec:
            run_args.extend(["--user", remote_user_spec])
        if memory_mb is not None and int(memory_mb) > 0:
            run_args.extend(["--memory", f"{int(memory_mb)}m"])
        run_args.extend(
            [
                "--env-file",
                env_file,
                "-v",
                f"{context_file}:{ctx_target}:ro",
                "-v",
                f"{output_dir}:{out_dir_target}:rw",
                "-v",
                f"{abs_data_dir}:{data_target}:ro",
                "--entrypoint",
                cmd_parts[0],
                (image_target or image_ref).strip(),
                *cmd_parts[1:],
            ]
        )
        q_rc, q_out, q_err = _exec_fixed(
            client,
            " ".join(shlex.quote(arg) for arg in run_args),
            timeout=600,
        )
        if q_rc != 0:
            raise SshDeployError(
                f"远端隔离 GPU 生命周期资格测试失败（exit={q_rc}）：{(q_err or q_out).strip()[:400]}"
            )

        read_rc, read_out, read_err = _exec_fixed(
            client,
            f"test -f {shlex.quote(report_file)} && test ! -L {shlex.quote(report_file)} && cat {shlex.quote(report_file)}",
            timeout=20,
        )
        if read_rc != 0 or not read_out.strip():
            raise SshDeployError(
                f"远端资格测试未输出合法报告 output/report.json：{read_err.strip() or read_rc}"
            )
        try:
            report = json.loads(read_out)
        except ValueError as exc:
            raise SshDeployError(f"远端资格测试报告不是合法 JSON：{exc}") from None
        if not isinstance(report, dict):
            raise SshDeployError("远端资格测试报告必须为 JSON 对象")

        try:
            validated_report = validate_managed_lifecycle_evidence(report)
        except (TypeError, ValueError) as exc:
            raise SshDeployError(
                f"远端 GPU 生命周期资格报告未通过协议校验：{exc}"
            ) from None
        if not validated_report.get("passed"):
            raise SshDeployError("远端 GPU 生命周期资格测试报告 passed != true")

        dep_obj = validated_report.get("deployment")
        gpu_obj = validated_report.get("gpu")
        rt_obj = (
            dep_obj.get("runtime_versions") if isinstance(dep_obj, Mapping) else None
        )
        topo_obj = (
            dep_obj.get("pool_topology") if isinstance(dep_obj, Mapping) else None
        )
        if (
            not isinstance(dep_obj, Mapping)
            or str(dep_obj.get("image_id") or "") != image_id.strip()
        ):
            raise SshDeployError(
                f"远端资格报告 image_id（{dep_obj.get('image_id') if isinstance(dep_obj, Mapping) else None}）与实际镜像（{image_id}）不匹配"
            )
        if (
            not isinstance(gpu_obj, Mapping)
            or str(gpu_obj.get("uuid") or "") != gpu_uuid.strip()
        ):
            raise SshDeployError("远端资格报告 GPU UUID 与预留物理卡不匹配")
        if not isinstance(rt_obj, Mapping) or not isinstance(topo_obj, Mapping):
            raise SshDeployError(
                "远端资格报告缺少 deployment.runtime_versions 或 pool_topology 身份绑定"
            )
        if (
            str(validated_report.get("backend_name") or "") != plugin_id
            or str(rt_obj.get("plugin_id") or "") != plugin_id
            or str(rt_obj.get("plugin_version") or "") != plugin_version
            or str(rt_obj.get("artifact") or "") != image_ref.strip()
            or str(rt_obj.get("registry_id") or "") != str(registry_id)
            or str(rt_obj.get("gpu_resource_id") or "") != gpu_resource_id.strip()
            or str(topo_obj.get("registry_id") or "") != str(registry_id)
            or str(topo_obj.get("gpu_resource_id") or "") != gpu_resource_id.strip()
        ):
            raise SshDeployError("远端资格报告与插件、镜像或预留登记身份不匹配")

        canonical_raw = _canonical_bytes(validated_report)
        digest = hashlib.sha256(canonical_raw).hexdigest()
        persisted_path = f"{abs_state_dir}/qualification.json"
        _write_remote_private_file(client, persisted_path, canonical_raw, mode=0o600)
        return {
            "report": validated_report,
            "sha256": digest,
            "image_id": image_id.strip(),
            "gpu_uuid": gpu_uuid.strip(),
            "registry_id": str(registry_id),
            "artifact": image_ref.strip(),
            "remote_qualification_path": persisted_path,
        }
    finally:
        _exec_fixed(client, f"rm -rf {shlex.quote(work_dir)}", timeout=20)


def remove_remote_instance_state(
    client: paramiko.SSHClient,
    *,
    installation_id: str,
) -> None:
    if not _SAFE_ID_RE.fullmatch(installation_id):
        raise SshDeployError("无效的安装标识")
    state_rel = f"$HOME/.local/share/yoao/plugins/instances/{installation_id}"
    _exec_fixed(client, f"rm -rf {state_rel}", timeout=20)


def run_remote_prepare_assets(
    client: paramiko.SSHClient,
    *,
    installation_id: str,
    image_ref: str,
    image_target: str | None = None,
    image_id: str,
    prepare_assets_command: Sequence[str],
    manifest: Any,
    registry_id: str | None = None,
    gpu_resource_id: str | None = None,
    gpu_uuid: str | None = None,
    cpus: float = 2.0,
    memory_mb: int | None = None,
    image_hosts: Sequence[str] = (),
    timeout: int = 900,
) -> dict[str, Any]:
    """Run the image-declared non-shell prepare-assets command in a one-shot remote container."""
    import secrets as _secrets
    from yoao.contracts.inference.plugin import (
        PLUGIN_QUALIFICATION_COMMAND_OCI_LABEL,
        validate_oci_qualification_command,
    )

    if not _SAFE_ID_RE.fullmatch(installation_id):
        raise SshDeployError("无效的安装标识")
    if not _PINNED_IMAGE_RE.fullmatch(image_ref.strip()):
        raise SshDeployError(
            f"远端资产准备必须使用锁定 @sha256 的镜像引用：{image_ref!r}"
        )
    if not _IMAGE_ID_RE.fullmatch(image_id.strip()):
        raise SshDeployError(f"远端资产准备缺少合法镜像 ID：{image_id!r}")
    try:
        cmd_parts = list(validate_oci_qualification_command(prepare_assets_command))
    except ValueError as exc:
        msg = str(exc).replace(
            PLUGIN_QUALIFICATION_COMMAND_OCI_LABEL,
            PLUGIN_PREPARE_ASSETS_COMMAND_OCI_LABEL,
        )
        raise SshDeployError(f"远端资产准备命令非法：{msg}") from None

    effective_target = (image_target or image_ref).strip()
    if (
        not effective_target
        or effective_target.startswith("-")
        or any(ch.isspace() or ch == "\x00" for ch in effective_target)
    ):
        raise SshDeployError(f"远端资产准备镜像目标非法：{effective_target!r}")

    state_rel = f"$HOME/.local/share/yoao/plugins/instances/{installation_id}"
    rc, dir_out, err = _exec_fixed(
        client,
        f"mkdir -p -m 0700 {state_rel}/data && realpath {state_rel}",
        timeout=15,
    )
    if rc != 0 or not dir_out.strip():
        raise SshDeployError(f"创建远端资产准备状态目录失败：{err.strip() or rc}")
    abs_state_dir = dir_out.strip().splitlines()[-1].strip()
    abs_data_dir = f"{abs_state_dir}/data"
    work_dir = f"{abs_state_dir}/.prepare-assets-{_secrets.token_hex(6)}"
    env_file = f"{work_dir}/prepare.env"

    mk_rc, _, mk_err = _exec_fixed(
        client,
        f"mkdir -p -m 0700 {shlex.quote(work_dir)}",
        timeout=15,
    )
    if mk_rc != 0:
        raise SshDeployError(f"创建远端资产准备临时目录失败：{mk_err.strip() or mk_rc}")

    logical_device = "cuda:0" if gpu_uuid else "cpu"
    env_map = _build_remote_container_env(
        registry_id=registry_id,
        installation_id=installation_id,
        logical_device=logical_device,
        cpus=cpus,
        gpu_resource_id=gpu_resource_id,
        gpu_uuid=gpu_uuid,
        has_gpu_keyring=False,
        manifest=manifest,
        image_hosts=image_hosts,
        has_auth_token=False,
        image_ref=image_ref.strip(),
        image_id=image_id.strip(),
        qualification_sha256=None,
    )
    if any(
        not isinstance(val, str) or any(ch in val for ch in "\n\r\x00")
        for val in env_map.values()
    ):
        raise SshDeployError("远端资产准备环境变量包含非法控制字符")

    try:
        _write_remote_private_file(
            client,
            env_file,
            "".join(f"{k}={v}\n" for k, v in sorted(env_map.items())).encode("utf-8"),
            mode=0o600,
        )

        id_rc, id_out, _ = _exec_fixed(client, "id -u && id -g", timeout=10)
        remote_user_spec: str | None = None
        if id_rc == 0:
            id_lines = [line.strip() for line in id_out.splitlines() if line.strip()]
            if len(id_lines) >= 2 and id_lines[0].isdigit() and id_lines[1].isdigit():
                remote_user_spec = f"{id_lines[0]}:{id_lines[1]}"

        run_args = [
            "docker",
            "run",
            "--rm",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges:true",
            "--cpus",
            str(float(cpus)),
        ]
        if remote_user_spec:
            run_args.extend(["--user", remote_user_spec])
        if memory_mb is not None and int(memory_mb) > 0:
            run_args.extend(["--memory", f"{int(memory_mb)}m"])
        run_args.extend(
            [
                "--env-file",
                env_file,
                "-v",
                f"{abs_data_dir}:/var/lib/yoao-plugin:rw",
                "--entrypoint",
                cmd_parts[0],
                effective_target,
                *cmd_parts[1:],
            ]
        )
        p_rc, p_out, p_err = _exec_fixed(
            client,
            " ".join(shlex.quote(arg) for arg in run_args),
            timeout=timeout,
        )
        if p_rc != 0:
            raise SshDeployError(
                f"远端模型资产准备失败（exit={p_rc}）：{(p_err or p_out).strip()[:400]}"
            )
        return {
            "command": cmd_parts,
            "data_dir": abs_data_dir,
            "output": (p_out or p_err).strip()[:1000],
        }
    finally:
        _exec_fixed(client, f"rm -rf {shlex.quote(work_dir)}", timeout=20)


def inspect_remote_official_assets(
    client: paramiko.SSHClient,
    *,
    installation_id: str,
    manifest: Any,
    pinned_image: str,
) -> tuple[Any, list[Any]] | None:
    """Verify remote official asset descriptor/inventory files and return (descriptor, inventory)."""
    from yoao.contracts.inference.plugin_assets import (
        PluginAsset,
        PluginAssetDescriptor,
        PluginAssetSelection,
    )

    expected_sha = getattr(manifest, "asset_manifest_sha256", None)
    if not expected_sha:
        return None
    if not _SAFE_ID_RE.fullmatch(installation_id):
        raise SshDeployError("无效的安装标识")

    state_rel = f"$HOME/.local/share/yoao/plugins/instances/{installation_id}"
    inspect_py = (
        "import hashlib, json, os, sys\n"
        "from pathlib import Path\n"
        "data_dir = Path(os.path.expanduser(sys.argv[1]))\n"
        "if not data_dir.is_dir():\n"
        "    print(json.dumps({'found': False}))\n"
        "    sys.exit(0)\n"
        "root_real = os.path.realpath(data_dir)\n"
        "def safe_file(rel):\n"
        "    if not isinstance(rel, str) or not rel.strip() or rel.startswith('/') or '\\x00' in rel:\n"
        "        return None\n"
        "    p = Path(rel)\n"
        "    if p.is_absolute() or '..' in p.parts:\n"
        "        return None\n"
        "    cand = data_dir / p\n"
        "    if cand.is_symlink() or not cand.is_file():\n"
        "        return None\n"
        "    real = os.path.realpath(cand)\n"
        "    if real != root_real and not real.startswith(root_real + os.sep):\n"
        "        return None\n"
        "    return cand\n"
        "def hash_file(path):\n"
        "    h = hashlib.sha256()\n"
        "    size = 0\n"
        "    with path.open('rb') as fh:\n"
        "        for chunk in iter(lambda: fh.read(1024 * 1024), b''):\n"
        "            h.update(chunk)\n"
        "            size += len(chunk)\n"
        "    return h.hexdigest(), size\n"
        "chosen = None\n"
        "for name in ('asset-descriptor.json', 'assets-descriptor.json', 'assets.json'):\n"
        "    f = safe_file(name)\n"
        "    if f is not None:\n"
        "        chosen = (name, f)\n"
        "        break\n"
        "if chosen is None:\n"
        "    print(json.dumps({'found': False}))\n"
        "    sys.exit(0)\n"
        "name, fpath = chosen\n"
        "raw_bytes = fpath.read_bytes()\n"
        "raw_sha = hashlib.sha256(raw_bytes).hexdigest()\n"
        "raw_data = json.loads(raw_bytes.decode('utf-8'))\n"
        "measured = {}\n"
        "if isinstance(raw_data, dict) and raw_data.get('schema_version') == 1:\n"
        "    for sel in raw_data.get('selections') or []:\n"
        "        for asset in (sel.get('assets') or []) if isinstance(sel, dict) else []:\n"
        "            rel = str(asset.get('path') or '').strip() if isinstance(asset, dict) else ''\n"
        "            if not rel or rel in measured:\n"
        "                continue\n"
        "            target = safe_file(rel)\n"
        "            if target is None:\n"
        "                measured[rel] = {'missing': True}\n"
        "            else:\n"
        "                sha, sz = hash_file(target)\n"
        "                measured[rel] = {'missing': False, 'path': rel, 'sha256': sha, 'size_bytes': sz}\n"
        "elif name == 'assets.json' and isinstance(raw_data, dict) and isinstance(raw_data.get('files'), list):\n"
        "    for entry in raw_data['files']:\n"
        "        if not isinstance(entry, dict):\n"
        "            continue\n"
        "        rel_raw = str(entry.get('path') or '').strip()\n"
        "        if not rel_raw or rel_raw in measured:\n"
        "            continue\n"
        "        rel_used = rel_raw\n"
        "        target = safe_file(rel_raw)\n"
        "        if target is None:\n"
        "            prefixed = f'models/{rel_raw}'\n"
        "            target = safe_file(prefixed)\n"
        "            if target is not None:\n"
        "                rel_used = prefixed\n"
        "        if target is None:\n"
        "            measured[rel_raw] = {'missing': True}\n"
        "        else:\n"
        "            sha, sz = hash_file(target)\n"
        "            measured[rel_raw] = {'missing': False, 'path': rel_used, 'sha256': sha, 'size_bytes': sz}\n"
        "print(json.dumps({'found': True, 'candidate': name, 'raw_sha256': raw_sha, 'raw_data': raw_data, 'files': measured}))\n"
    )
    rc, out, err = _exec_fixed(
        client,
        f"python3 -c {shlex.quote(inspect_py)} {shlex.quote(f'~/.local/share/yoao/plugins/instances/{installation_id}/data')}",
        timeout=120,
    )
    if rc != 0 or not out.strip():
        raise SshDeployError(
            f"读取远端官方插件权重清单失败：{err.strip() or rc}（{state_rel}）"
        )
    try:
        doc = json.loads(out.strip().splitlines()[-1])
    except ValueError as exc:
        raise SshDeployError(f"远端官方插件权重清单输出非法：{exc}") from None
    if not isinstance(doc, Mapping) or not doc.get("found"):
        return None

    candidate_name = str(doc.get("candidate") or "")
    raw_sha = str(doc.get("raw_sha256") or "").strip().lower()
    raw_data = doc.get("raw_data")
    files_map = doc.get("files") if isinstance(doc.get("files"), Mapping) else {}

    if isinstance(raw_data, Mapping) and raw_data.get("schema_version") == 1:
        parsed = PluginAssetDescriptor.model_validate(raw_data)
        if parsed.asset_manifest_sha256 != expected_sha:
            raise SshDeployError(
                "远端官方插件权重描述符摘要与镜像清单声明不一致，已阻止自动批准"
            )
        inv_by_path: dict[str, PluginAsset] = {}
        for sel in parsed.selections:
            for asset in sel.assets:
                info = files_map.get(asset.path)
                if not isinstance(info, Mapping) or info.get("missing"):
                    raise SshDeployError(f"远端官方插件权重文件缺失：{asset.path}")
                actual_sha = str(info.get("sha256") or "").lower()
                if actual_sha != asset.sha256.lower():
                    raise SshDeployError(
                        f"远端官方插件权重文件摘要不匹配：{asset.path}"
                    )
                inv_by_path[asset.path] = PluginAsset(
                    path=asset.path,
                    sha256=actual_sha,
                    size_bytes=int(info.get("size_bytes") or asset.size_bytes),
                )
        return parsed, [inv_by_path[p] for p in sorted(inv_by_path)]

    if (
        candidate_name == "assets.json"
        and isinstance(raw_data, Mapping)
        and isinstance(raw_data.get("files"), list)
    ):
        if raw_sha != str(expected_sha).strip().lower():
            raise SshDeployError(
                f"远端官方插件权重清单校验失败：期望 {str(expected_sha)[:12]}，实际 {raw_sha[:12]}"
            )
        measured_assets: list[PluginAsset] = []
        inv_by_path = {}
        for entry in raw_data["files"]:
            if not isinstance(entry, Mapping):
                continue
            rel_raw = str(entry.get("path") or "").strip()
            file_sha = str(entry.get("sha256") or "").strip().lower()
            if not rel_raw or not file_sha:
                continue
            info = files_map.get(rel_raw)
            if not isinstance(info, Mapping) or info.get("missing"):
                raise SshDeployError(f"远端官方插件权重文件缺失：{rel_raw}")
            actual_sha = str(info.get("sha256") or "").lower()
            resolved_path = str(info.get("path") or rel_raw)
            if actual_sha != file_sha:
                raise SshDeployError(f"远端官方插件权重文件摘要不匹配：{resolved_path}")
            asset_obj = PluginAsset(
                path=resolved_path,
                sha256=file_sha,
                size_bytes=int(info.get("size_bytes") or 0),
            )
            measured_assets.append(asset_obj)
            inv_by_path[resolved_path] = asset_obj
        selections = [
            PluginAssetSelection(
                model_id=model.id,
                variants={},
                asset_free=not measured_assets,
                assets=measured_assets,
            )
            for model in (getattr(manifest, "models", None) or ())
        ]
        descriptor = PluginAssetDescriptor(
            schema_version=1,
            plugin_id=manifest.plugin_id,
            plugin_version=manifest.version,
            artifact=pinned_image,
            asset_manifest_sha256=expected_sha,
            selections=selections,
        )
        return descriptor, [inv_by_path[p] for p in sorted(inv_by_path)]

    return None


def deploy_remote_container(
    client: paramiko.SSHClient,
    *,
    installation_id: str,
    image_ref: str,
    host_port: int,
    container_port: int = 8000,
    gpu_uuid: str | None = None,
    gpu_resource_id: str | None = None,
    gpu_verify_keyring: Mapping[str, str] | None = None,
    auth_token: str | None = None,
    registry_id: str | None = None,
    job_id: str | None = None,
    image_target: str | None = None,
    expected_image_id: str | None = None,
    manifest: Any | None = None,
    cpus: float = 2.0,
    memory_mb: int | None = None,
    image_hosts: Sequence[str] = (),
    qualification_sha256: str | None = None,
    qualification_report: Mapping[str, Any] | None = None,
    facts: RemoteHostFacts,
) -> dict[str, Any]:
    if not _SAFE_ID_RE.fullmatch(installation_id):
        raise SshDeployError("无效的安装标识")
    if not _PINNED_IMAGE_RE.fullmatch(image_ref.strip()):
        raise SshDeployError(f"容器部署必须使用锁定 @sha256 的镜像引用：{image_ref!r}")
    if facts.existing_container_id or facts.port_in_use:
        if facts.port_in_use:
            raise SshDeployError(f"远端端口 {host_port} 已被其他进程占用，拒绝启动")
        raise SshDeployError("检测到同名残留或非受管容器，拒绝盲目接管")

    cname = f"yoao-plugin-{installation_id}"
    exists_rc, exists_out, _ = _exec_fixed(
        client,
        f"docker inspect --format '{{{{.Id}}}}' {shlex.quote(cname)}",
        timeout=15,
    )
    if exists_rc == 0 and exists_out.strip():
        raise SshDeployError(
            f"远端已存在同名容器 {cname}（{exists_out.strip()[:12]}），拒绝在未经对账情况下接管"
        )

    state_rel = f"$HOME/.local/share/yoao/plugins/instances/{installation_id}"
    rc, dir_out, err = _exec_fixed(
        client,
        f"mkdir -p -m 0700 {state_rel}/data && realpath {state_rel}",
        timeout=15,
    )
    if rc != 0 or not dir_out.strip():
        raise SshDeployError(f"创建远端数据目录失败：{err.strip() or rc}")
    abs_state_dir = dir_out.strip().splitlines()[-1]
    abs_data_dir = f"{abs_state_dir}/data"

    if auth_token:
        _write_remote_private_file(
            client, f"{abs_data_dir}/token", auth_token.encode("utf-8"), mode=0o600
        )

    has_keyring = bool(gpu_uuid and gpu_verify_keyring)
    if has_keyring and gpu_verify_keyring is not None:
        _write_remote_private_file(
            client,
            f"{abs_data_dir}/gpu-keyring.json",
            json.dumps(dict(gpu_verify_keyring), sort_keys=True).encode("utf-8"),
            mode=0o600,
        )

    abs_qual_path: str | None = None
    if gpu_uuid:
        if not qualification_sha256 or not isinstance(qualification_report, Mapping):
            raise SshDeployError(
                "远端 CUDA 容器缺少已校验的 GPU 生命周期资格报告，禁止跳过验证或降级为 CPU"
            )
        if qualification_report["gpu"]["driver_version"] != facts.gpu_driver(gpu_uuid):
            raise SshDeployError("远端 GPU 驱动已变化，请重新执行资格测试")
        canonical_q = json.dumps(
            dict(qualification_report),
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=True,
            allow_nan=False,
        ).encode("utf-8")
        if hashlib.sha256(canonical_q).hexdigest() != qualification_sha256:
            raise SshDeployError("远端 CUDA 容器资格报告摘要校验不匹配")
        abs_qual_path = f"{abs_state_dir}/qualification.json"
        _write_remote_private_file(
            client,
            abs_qual_path,
            canonical_q,
            mode=0o600,
        )

    logical_device = "cuda:0" if gpu_uuid else "cpu"
    env_map = _build_remote_container_env(
        registry_id=registry_id,
        installation_id=installation_id,
        logical_device=logical_device,
        cpus=cpus,
        gpu_resource_id=gpu_resource_id,
        gpu_uuid=gpu_uuid,
        has_gpu_keyring=has_keyring,
        manifest=manifest,
        image_hosts=image_hosts,
        has_auth_token=bool(auth_token),
        image_ref=image_ref.strip(),
        image_id=expected_image_id,
        qualification_sha256=qualification_sha256 if gpu_uuid else None,
    )
    env_content = "".join(f"{k}={v}\n" for k, v in sorted(env_map.items()))
    env_file_path = f"{abs_state_dir}/container.env"
    _write_remote_private_file(
        client, env_file_path, env_content.encode("utf-8"), mode=0o600
    )

    id_rc, id_out, _ = _exec_fixed(client, "id -u && id -g", timeout=10)
    remote_user_spec: str | None = None
    if id_rc == 0:
        id_lines = [line.strip() for line in id_out.splitlines() if line.strip()]
        if len(id_lines) >= 2 and id_lines[0].isdigit() and id_lines[1].isdigit():
            remote_user_spec = f"{id_lines[0]}:{id_lines[1]}"

    run_args = [
        "docker",
        "run",
        "-d",
        "--name",
        cname,
        "--restart",
        "unless-stopped",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges:true",
        "--cpus",
        str(float(cpus)),
        "--label",
        f"io.yoao.plugin.installation={installation_id}",
    ]
    if remote_user_spec:
        run_args.extend(["--user", remote_user_spec])
    if memory_mb is not None and int(memory_mb) > 0:
        run_args.extend(["--memory", f"{int(memory_mb)}m"])
    if registry_id:
        run_args.extend(["--label", f"io.yoao.plugin.registry={registry_id}"])
    if job_id:
        run_args.extend(["--label", f"io.yoao.plugin.deploy_job={job_id}"])
    run_args.extend(
        [
            "--env-file",
            env_file_path,
            "-p",
            f"{int(host_port)}:{int(container_port)}",
            "-v",
            f"{abs_data_dir}:/var/lib/yoao-plugin",
        ]
    )
    if gpu_uuid:
        if not _GPU_UUID_RE.fullmatch(gpu_uuid):
            raise SshDeployError("无效的远端 GPU UUID")
        run_args.extend(["--gpus", f"device={gpu_uuid}"])
        if abs_qual_path:
            run_args.extend(
                [
                    "-v",
                    f"{abs_qual_path}:/var/lib/yoao-plugin-qualification/report.json:ro",
                ]
            )
    chosen_image = (image_target or image_ref).strip()
    run_args.append(chosen_image)
    entrypoint = getattr(manifest, "entrypoint", None) if manifest is not None else None
    if isinstance(entrypoint, list) and entrypoint:
        pass

    run_cmd = " ".join(shlex.quote(arg) for arg in run_args)
    rc, out, err = _exec_fixed(client, run_cmd, timeout=90)
    if rc != 0 or not out.strip():
        raise SshDeployError(f"远端启动容器失败：{err.strip() or rc}")
    raw_cid = out.strip().splitlines()[-1].strip().lower()

    insp_rc, insp_out, _ = _exec_fixed(
        client,
        f"docker inspect --format '{{{{.Id}}}}|{{{{.Image}}}}|{{{{.State.Running}}}}|{{{{.State.StartedAt}}}}' {shlex.quote(cname)}",
        timeout=15,
    )
    container_id = raw_cid
    verified_img_id = expected_image_id
    started_at: str | None = None
    if insp_rc == 0 and "|" in insp_out.strip():
        parts = insp_out.strip().split("|", 3)
        if parts[0].strip():
            container_id = parts[0].strip().lower()
        if len(parts) > 1 and parts[1].strip():
            verified_img_id = parts[1].strip()
        running_flag = parts[2].strip().lower() == "true" if len(parts) > 2 else True
        started_at = parts[3].strip() if len(parts) > 3 and parts[3].strip() else None
        if not running_flag:
            _exec_fixed(client, f"docker rm -f {shlex.quote(cname)}", timeout=20)
            raise SshDeployError("远端容器启动后立即退出，未通过运行态校验")

    if not _CONTAINER_ID_RE.fullmatch(container_id):
        _exec_fixed(client, f"docker rm -f {shlex.quote(cname)}", timeout=20)
        raise SshDeployError(f"远端容器未返回合法的 64 位容器 ID：{container_id!r}")
    if expected_image_id and verified_img_id and verified_img_id != expected_image_id:
        _exec_fixed(client, f"docker rm -f {shlex.quote(cname)}", timeout=20)
        raise SshDeployError(
            f"远端运行容器镜像摘要（{verified_img_id}）与已核验制品（{expected_image_id}）不一致"
        )
    if verified_img_id and not _IMAGE_ID_RE.fullmatch(verified_img_id):
        _exec_fixed(client, f"docker rm -f {shlex.quote(cname)}", timeout=20)
        raise SshDeployError(f"远端容器镜像 ID 格式非法：{verified_img_id!r}")

    launch_meta = {
        "runtime_mode": "container",
        "job_id": job_id,
        "installation_id": installation_id,
        "registry_id": registry_id,
        "container_id": container_id,
        "container_name": cname,
        "image_id": verified_img_id,
        "artifact": image_ref.strip(),
        "host_port": int(host_port),
        "container_port": int(container_port),
        "gpu_uuid": gpu_uuid,
        "gpu_resource_id": gpu_resource_id,
        "qualification_sha256": qualification_sha256 if gpu_uuid else None,
        "started_at": started_at,
        "host_boot_id": facts.host_boot_id,
    }
    _write_remote_private_file(
        client,
        f"{abs_state_dir}/launch-meta.json",
        json.dumps(launch_meta, ensure_ascii=False, sort_keys=True).encode("utf-8"),
        mode=0o600,
    )
    return {
        "container_id": container_id,
        "image_id": verified_img_id,
        "container_name": cname,
        "started_at": started_at,
        "host_boot_id": facts.host_boot_id,
        "adopted_existing": False,
    }


def missing_uv_system_dependencies(dependencies: Sequence[str]) -> list[str]:
    import re
    import shutil
    import subprocess

    def installed(name: str) -> bool:
        cuda = re.fullmatch(r"cuda-(driver|toolkit)>=(\d+)\.(\d+)", name)
        if cuda:
            driver = cuda[1] == "driver"
            cmd = ["nvidia-smi"] if driver else ["nvcc", "--version"]
            if not shutil.which(cmd[0]):
                return False
            result = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
            version = re.search(
                r"CUDA Version:\s*(\d+)\.(\d+)"
                if driver
                else r"release\s+(\d+)\.(\d+)",
                result.stdout,
            )
            return (
                result.returncode == 0
                and version is not None
                and (int(version[1]), int(version[2])) >= (int(cuda[2]), int(cuda[3]))
            )
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._+:-]*", name):
            return False
        if shutil.which(name) or (name == "ninja-build" and shutil.which("ninja")):
            return True
        if name.startswith("lib"):
            from ctypes.util import find_library

            if find_library(name[3:]):
                return True
        if shutil.which("dpkg-query"):
            for package in (name, name + "t64"):
                result = subprocess.run(
                    ["dpkg-query", "-W", "-f=${Status}", "--", package],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                if result.returncode == 0 and result.stdout.endswith(" ok installed"):
                    return True
        elif shutil.which("rpm"):
            return (
                subprocess.run(
                    ["rpm", "-q", "--", name], capture_output=True, timeout=10
                ).returncode
                == 0
            )
        return False

    return [name for name in dependencies if not installed(name)]


_REMOTE_UV_BOOTSTRAP = """
from __future__ import annotations
import json, os, sys, types
from pathlib import Path

def load_module(name, size):
    module = sys.modules[name] = types.ModuleType(name)
    exec(compile(sys.stdin.buffer.read(size), name, 'exec'), module.__dict__)
    return module

spec = json.loads(sys.stdin.buffer.readline())
os.umask(0o077)
home = Path.home().resolve()
os.environ['PATH'] = f"{home}/.local/bin:{home}/.cargo/bin:/usr/local/bin:/usr/local/cuda/bin:" + os.defpath
sdk = load_module('_plugin_uv_source', spec['sdk_size']) if spec['sdk_size'] else None
bundle = load_module('_plugin_offline', spec['bundle_size']) if spec['bundle_size'] else None
root = home / '.local/share/yoao/plugins/instances'
if root.resolve() != root:
    sys.exit('unsafe_instance_root')
state = root / spec['installation_id'] if spec.get('installation_id') else None
if state is not None and state.resolve() != state:
    sys.exit('unsafe_instance_path')
"""


def _remote_uv_action(
    client: paramiko.SSHClient,
    action: Callable[..., dict[str, Any]],
    spec: dict[str, Any],
    *,
    timeout: int = 120,
) -> dict[str, Any]:
    """Send only trusted, stdlib-only helpers and one fixed operation to the node."""
    if "installation_id" in spec and not _SAFE_ID_RE.fullmatch(spec["installation_id"]):
        raise SshDeployError("无效的安装标识")
    sdk = bundle = b""
    if action is not _remove_snapshot:
        from yoao import _plugin_uv_source

        sdk = Path(_plugin_uv_source.__file__).read_bytes()
    if spec.get("offline"):
        from yoao import _plugin_offline

        bundle = Path(_plugin_offline.__file__).read_bytes()
    program = (
        _REMOTE_UV_BOOTSTRAP
        + (
            inspect.getsource(missing_uv_system_dependencies)
            if action is _remote_source
            else ""
        )
        + inspect.getsource(action)
        + f"\nprint(json.dumps({action.__name__}(spec, root, state, sdk, bundle)))"
    )
    command = "python3"
    if sdk:
        command = (
            'python=$(PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH" '
            "uv python find --system --no-project --no-config --offline "
            "--no-python-downloads '>=3.11') || exit 31; exec \"$python\""
        )
    stdin, stdout, stderr = client.exec_command(
        command + " " + shlex.join(["-I", "-B", "-c", program]), timeout=timeout
    )
    try:
        header = dict(spec, sdk_size=len(sdk), bundle_size=len(bundle))
        stdin.write(json.dumps(header).encode() + b"\n")
        stdin.write(sdk)
        stdin.write(bundle)
        stdin.flush()
        stdin.channel.shutdown_write()
    finally:
        stdin.close()
    out = stdout.read()
    err = stderr.read().decode("utf-8", errors="replace").strip()
    rc = stdout.channel.recv_exit_status()
    if rc != 0:
        if rc == 31:
            raise SshPreflightError(
                f"远端 uv 未找到 Python 3.11 或更高版本：{err[-500:]}"
            )
        raise SshDeployError(f"远端 uv 操作失败：{err[-800:] or rc}")
    try:
        result = json.loads(out)
    except ValueError as exc:
        raise SshDeployError("远端 uv 操作未返回有效回执") from exc
    if not isinstance(result, dict):
        raise SshDeployError("远端 uv 操作未返回有效回执")
    return result


def _remove_snapshot(spec, root, state, sdk, bundle):
    import shutil

    if state.exists():
        if (
            not (state / "snapshot.json").is_file()
            or (state / "launch-meta.json").exists()
            or (state / "pid").exists()
        ):
            raise ValueError("拒绝清理未确认归属或已启动的实例")
        shutil.rmtree(state)
    return {}


def remove_remote_uv_snapshot(
    client: paramiko.SSHClient, *, installation_id: str
) -> None:
    """Discard an unlaunched reservation, never an installed process or its data."""
    _remote_uv_action(client, _remove_snapshot, {"installation_id": installation_id})


def _remote_source(spec, root, state, sdk, bundle):
    import hashlib
    import json
    from pathlib import Path
    import tempfile

    def local_path():
        src = Path(spec["path"])
        roots = [Path(item) for item in spec["allowed_build_roots"]]
        if not roots or not any(
            p.is_absolute()
            and p != p.parent
            and p.resolve() == p
            and (src == p or p in src.parents)
            for p in roots
        ):
            raise ValueError("源码不在受控目录 allowed_build_roots 内")
        if src.resolve(strict=True) != src or src == root or src in root.parents:
            raise ValueError("源码路径包含符号链接或覆盖实例根目录")
        return src

    def extract(src, dest):
        if not src.is_file():
            raise ValueError("离线源码包必须是受控目录下的普通文件")
        return bundle.extract_offline_uv_source(
            src,
            dest,
            target=spec["target"],
            expected_archive_sha256=spec.get("offline_bundle_sha256"),
        )

    def inspect_source(src, offline_sha=None, expected=None):
        if not src.is_dir() or src.resolve() != src:
            raise ValueError("源码快照目录不存在或包含符号链接")
        digest = sdk.compute_source_tree_sha256(src)
        if expected is not None and digest != expected:
            raise ValueError("source_tree_sha256 不匹配，源码快照已变更")
        for name in ("manifest.json", "pyproject.toml", "uv.lock"):
            if not (src / name).is_file():
                raise ValueError(f"源码快照缺少 {name}")
        doc = json.loads((src / "manifest.json").read_bytes())
        target = spec["target"]
        matches = [
            item
            for item in doc["extension"].get("runtime_targets", [])
            if all(
                item.get(k, "linux" if k == "os" else None) == v
                for k, v in target.items()
            )
        ]
        if len(matches) != 1:
            raise ValueError(f"源码清单未唯一声明运行目标：{target}")
        selected = matches[0]
        ep = selected["entrypoint"]
        sdk._validate_entrypoint_argv(src, ep)
        lock = src / "uv.lock"
        requirement = sdk.validate_uv_lockfile_freshness(
            src,
            lock,
            required_extras=selected.get("extras", ()),
            expected_version=doc["version"],
        )
        missing = missing_uv_system_dependencies(
            selected.get("system_dependencies", ())
        )
        if missing:
            raise ValueError("目标机缺少系统依赖：" + ", ".join(missing))
        return {
            "source_tree_sha256": digest,
            "offline_bundle_sha256": offline_sha,
            "manifest": doc,
            "entrypoint": ep,
            "entrypoint_sha256": sdk._compute_entrypoint_sha256(src, ep),
            "lockfile_sha256": hashlib.sha256(lock.read_bytes()).hexdigest(),
            "python_requirement": requirement,
        }

    if "snapshot" in spec:
        src = Path(spec["snapshot"])
        if src.name != "source" or src.parent.parent != root or src.resolve() != src:
            raise ValueError("只能检查实例私有源码快照")
        record = json.loads((src.parent / "snapshot.json").read_bytes())
        return inspect_source(
            src, record["offline_bundle_sha256"], record["source_tree_sha256"]
        )

    src = None if "git_source" in spec else local_path()
    if state is None:
        if not spec["offline"]:
            return inspect_source(src, expected=spec.get("source_tree_sha256"))
        with tempfile.TemporaryDirectory() as tmp:
            info = extract(src, Path(tmp))["local_source"]
            return inspect_source(
                Path(info["path"]),
                info["offline_bundle_sha256"],
                info["source_tree_sha256"],
            )

    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if state.exists():
        raise ValueError("远端安装标识已被占用，拒绝覆盖实例")
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        staging = Path(tmp) / "instance"
        staging.mkdir(mode=0o700)
        dest = staging / "source"
        record = {"offline_bundle_sha256": None}
        if src is None:
            _, digest = sdk.materialize_git_source_snapshot(
                sdk.GitPluginSource(**spec["git_source"]),
                dest,
                allowed_git_hosts=spec["allowed_git_hosts"],
            )
        elif spec["offline"]:
            info = extract(src, Path(tmp) / "bundle")
            Path(info["local_source"]["path"]).rename(dest)
            Path(info["wheels_dir"]).rename(staging / "wheels")
            data = Path(tmp) / "bundle" / "data"
            if data.is_dir():
                (staging / "offline").mkdir(mode=0o700)
                data.rename(staging / "offline" / "data")
            digest = sdk.compute_source_tree_sha256(dest)
            if digest != spec["source_tree_sha256"]:
                raise ValueError("离线源码快照 source_tree_sha256 不匹配")
            record["offline_bundle_sha256"] = info["local_source"][
                "offline_bundle_sha256"
            ]
            record["wheels"] = {
                item["path"].removeprefix("wheels/"): item["sha256"]
                for item in info["manifest"]["included_files"]
                if item["path"].startswith("wheels/")
            }
        else:
            _, digest = sdk.materialize_local_source_snapshot(
                src,
                dest,
                allowed_roots=spec["allowed_build_roots"],
                expected_source_tree_sha256=spec["source_tree_sha256"],
            )
        record["source_tree_sha256"] = digest
        (staging / "snapshot.json").write_text(json.dumps(record))
        staging.rename(state)
    return {"snapshot_dir": str(state / "source"), "source_tree_sha256": digest}


def _uv_target(target: Any) -> dict[str, str]:
    normalized = target.normalized()
    if normalized.execution_mode not in (None, "uv_venv"):
        raise SshPreflightError("远端源码必须选择 uv_venv 运行目标")
    return {
        "os": normalized.os,
        "arch": normalized.arch,
        "device": normalized.device,
        "execution_mode": "uv_venv",
    }


def _local_source_spec(
    local_source: Mapping[str, Any],
    allowed_build_roots: Sequence[str],
    *,
    preview: bool,
) -> dict[str, Any]:
    raw_path = local_source.get("path")
    if (
        not isinstance(raw_path, str)
        or not raw_path
        or any(c in raw_path for c in "\0\\\r\n")
    ):
        raise SshDeployError("远端源码路径无效")
    path = PurePosixPath(raw_path)
    if not path.is_absolute() or path == path.parent or ".." in path.parts:
        raise SshDeployError("远端源码路径必须为非根绝对路径且不含 ..")
    if not allowed_build_roots:
        raise SshDeployError("远端未配置受控源码目录 allowed_build_roots")
    spec: dict[str, Any] = {
        "path": str(path),
        "allowed_build_roots": [str(root) for root in allowed_build_roots],
        "offline": local_source.get("offline_bundle") is True
        or "offline_bundle_sha256" in local_source,
    }
    for key in ("source_tree_sha256", "offline_bundle_sha256"):
        if key == "offline_bundle_sha256" and not spec["offline"]:
            continue
        if preview and key not in local_source:
            continue
        digest = local_source.get(key)
        if not isinstance(digest, str) or not re.fullmatch("[0-9a-f]{64}", digest):
            raise SshDeployError(f"远端受控源码缺少有效的 {key}")
        spec[key] = digest
    return spec


def stage_remote_uv_source_snapshot(
    client: paramiko.SSHClient,
    *,
    installation_id: str,
    git_source: Mapping[str, Any] | None = None,
    local_source: Mapping[str, Any] | None = None,
    allowed_build_roots: Sequence[str] = (),
    allowed_git_hosts: Sequence[str] = ("github.com",),
    target: Any = None,
) -> tuple[str, str]:
    """Stage a pinned, already authorized source under a fresh installation ID."""
    from yoao._plugin_uv_source import (
        GitPluginSource,
        UvPluginError,
        validate_git_source,
    )

    if (git_source is None) == (local_source is None):
        raise SshDeployError("远端 uv 快照必须在 git_source 与 local_source 中二选一")
    if git_source is not None:
        source = {
            key: str(git_source.get(key) or "")
            for key in ("repo", "ref", "subdir", "commit_sha")
        }
        try:
            validate_git_source(
                GitPluginSource(**source), allowed_git_hosts=allowed_git_hosts
            )
        except UvPluginError as exc:
            raise SshDeployError(str(exc)) from None
        spec = {"git_source": source, "allowed_git_hosts": list(allowed_git_hosts)}
    else:
        assert local_source is not None
        spec = _local_source_spec(local_source, allowed_build_roots, preview=False)
        if spec["offline"]:
            if target is None:
                raise SshPreflightError("离线导入必须指定运行目标")
            spec["target"] = _uv_target(target)
    result = _remote_uv_action(
        client, _remote_source, dict(spec, installation_id=installation_id), timeout=900
    )
    return result["snapshot_dir"], result["source_tree_sha256"]


def _inspect_uv_source(
    client: paramiko.SSHClient, path: str, spec: dict[str, Any], target: Any
) -> RemoteUvPackageFacts:
    from yoao._plugin_uv import UvPluginError, project_uv_manifest
    from yoao.plugin_artifact_cache import (
        TargetMachineSpec,
        UnsupportedTargetError,
        select_target_artifact,
    )

    spec["target"] = _uv_target(target)
    parsed = _remote_uv_action(client, _remote_source, spec)
    doc = parsed["manifest"]
    lock_sha = parsed["lockfile_sha256"]
    try:
        machine = TargetMachineSpec(**spec["target"])
        selected = select_target_artifact(
            doc["extension"]["runtime_targets"], machine, plugin_id=doc["plugin_id"]
        )
        manifest = project_uv_manifest(doc, selected, lock_sha, target_machine=machine)
    except (UnsupportedTargetError, UvPluginError, ValueError, KeyError) as exc:
        raise SshPreflightError(f"远端 uv_venv 源码清单校验失败：{exc}") from None
    if manifest.entrypoint != parsed["entrypoint"]:
        raise SshPreflightError("远端 uv 运行目标的入口与清单不一致")
    return RemoteUvPackageFacts(
        package_path=path,
        manifest=manifest,
        lockfile_name="uv.lock",
        lockfile_path=f"{path}/uv.lock",
        lockfile_sha256=lock_sha,
        entrypoint=parsed["entrypoint"],
        entrypoint_sha256=parsed["entrypoint_sha256"],
        source_tree_sha256=parsed["source_tree_sha256"],
        selected_extras=selected.extras,
        system_dependencies=selected.system_dependencies,
        python_requirement=parsed["python_requirement"],
        offline_bundle_sha256=parsed["offline_bundle_sha256"],
    )


def inspect_remote_uv_local_source(
    client: paramiko.SSHClient,
    *,
    local_source: Mapping[str, Any],
    allowed_build_roots: Sequence[str],
    target: Any,
) -> RemoteUvPackageFacts:
    """Preview controlled inputs without executing source or reserving an instance."""
    spec = _local_source_spec(local_source, allowed_build_roots, preview=True)
    return _inspect_uv_source(client, spec["path"], spec, target)


def inspect_remote_uv_package(
    client: paramiko.SSHClient,
    *,
    package_path: str,
    source_tier: str = "official",
    target: Any,
) -> RemoteUvPackageFacts:
    if source_tier not in {"official", "third_party"}:
        raise SshDeployError("无效的源码信任级别")
    return _inspect_uv_source(client, package_path, {"snapshot": package_path}, target)


_REMOTE_UV_CACHE_LAUNCH = """
import json, subprocess, sys
from pathlib import Path

request = sys.stdin.buffer.readline()
program = sys.stdin.buffer.read()
root = Path.home().resolve() / '.local/share/yoao/plugins'
state = root / 'instances' / sys.argv[1]
cache = root / 'weights'
venv = state / 'venv'
data = state / 'data'
if any(path.resolve() != path for path in (state, venv / 'bin', data, cache)):
    sys.exit(10)
if json.loads(request) is None:
    index = cache / 'index.json'
    owner = 'installation:' + state.name
    if not index.exists() or owner not in json.loads(index.read_bytes())['refs']:
        sys.exit(0)
elif not data.is_dir():
    sys.exit(10)
python = venv / 'bin/python'
if not python.is_file() or not (venv / 'pyvenv.cfg').is_file():
    sys.exit(10)
result = subprocess.run([python, '-I', '-B', '-c', program, str(state)], input=request)
sys.exit(result.returncode)
"""

_REMOTE_UV_CACHE_ACTION = b"""
state = Path(sys.argv[1])
owner = 'installation:' + state.name
cache = PluginArtifactCache(state.parent.parent / 'weights')
request = json.load(sys.stdin)
if request is None:
    cache.release_owner_refs(owner)
else:
    weights = [WeightArtifactSpec.from_mapping(item) for item in request.pop('weights')]
    data = state / 'data'
    if any(not weight.path.startswith('models/') for weight in weights):
        sys.exit(10)
    try:
        files = cache.materialize_weights_for_owner(
            weights, target_data_dir=data, owner_ref=owner,
            bundle_data_dir=state / 'offline' / 'data',
            enforce_license_acceptance=True, **request,
        )
    except ArtifactAuthorizationError:
        sys.exit(11)
    except ArtifactIntegrityError:
        sys.exit(12)
    except InsufficientDiskSpaceError:
        sys.exit(13)
    except ArtifactOfflineMissError:
        sys.exit(15)
    except (ArtifactCacheError, httpx.HTTPError):
        sys.exit(14)
    print(sum(file.cache_hit for file in files))
"""


def _remote_uv_cache(
    client: paramiko.SSHClient, installation_id: str, request: dict[str, Any] | None
) -> int:
    from yoao import plugin_artifact_cache

    if not _SAFE_ID_RE.fullmatch(installation_id):
        raise SshDeployError("无效的安装标识")
    command = shlex.join(
        ["python3", "-I", "-c", _REMOTE_UV_CACHE_LAUNCH, installation_id]
    )
    stdin, stdout, _stderr = client.exec_command(command, timeout=1800)
    try:
        stdin.write(json.dumps(request).encode("utf-8") + b"\n")
        stdin.write(Path(plugin_artifact_cache.__file__).read_bytes())
        stdin.write(_REMOTE_UV_CACHE_ACTION)
        stdin.flush()
        stdin.channel.shutdown_write()
    finally:
        stdin.close()
    out = stdout.read().strip()
    rc = stdout.channel.recv_exit_status()
    if rc != 0:
        reason = {
            10: "安装目录或独立 uv 环境缺失或不安全",
            11: "未获访问授权或许可确认",
            12: "权重大小或 SHA-256 校验失败",
            13: "可用磁盘空间不足",
            14: "权重下载或缓存失败",
            15: "缺少已授权的本地权重，请按文件明细在节点上准备权重",
        }.get(rc, f"退出码 {rc}")
        raise SshDeployError(f"远端 uv 权重缓存操作失败：{reason}")
    if request is None:
        return 0
    hits = int(out) if out.isdigit() else -1
    if not 0 <= hits <= len(request["weights"]):
        raise SshDeployError("远端 uv 权重缓存回执无效")
    return hits


def prepare_remote_uv_weights(
    client: paramiko.SSHClient,
    *,
    installation_id: str,
    plugin_id: str,
    plugin_version: str,
    weights: list[dict],
    caller_auth_scopes: list[str],
    accepted_licenses: list[str],
    offline: bool = False,
) -> int:
    """Materialize an authorized selection on the SSH target and count cache hits."""
    return _remote_uv_cache(
        client,
        installation_id,
        {
            "plugin_id": plugin_id,
            "plugin_version": plugin_version,
            "weights": weights,
            "caller_auth_scopes": caller_auth_scopes,
            "accepted_licenses": accepted_licenses,
            "offline": offline,
        },
    )


def _remote_uv_process(spec, root, state, sdk, bundle):
    import hashlib
    import json
    import os
    from pathlib import Path
    import signal
    import subprocess

    def file_digest(path):
        if not path.is_file() or path.is_symlink():
            raise ValueError(f"文件缺失或存在符号链接：{path.name}")
        with path.open("rb") as file:
            return hashlib.file_digest(file, "sha256").hexdigest()

    def write_private(path, content):
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            file.write(content)

    if os.geteuid() == 0:
        raise ValueError("uv_venv 插件必须以非 root 受限用户身份运行")
    meta = spec["identity"]
    package = Path(meta["package_path"])
    data = state / "data"
    logs = state / "logs"
    venv = state / "venv"
    python = sdk.venv_python_path(venv)
    launch_path = state / "launch-meta.json"
    if any(
        path.resolve() != path
        for path in (package, data, logs, venv / "bin", launch_path)
    ):
        raise ValueError("实例目录中存在符号链接")
    entrypoint = meta["entrypoint"]
    sdk._validate_entrypoint_argv(package, entrypoint)
    if sdk._compute_entrypoint_sha256(package, entrypoint) != meta["entrypoint_sha256"]:
        raise ValueError("启动入口已漂移，拒绝启动")
    tree = meta.get("source_tree_sha256")
    if tree:
        if package != state / "source":
            raise ValueError("源码快照不属于当前安装实例")
        lock = package / "uv.lock"
        snapshot = json.loads((state / "snapshot.json").read_bytes())
        if (
            snapshot["source_tree_sha256"] != tree
            or snapshot["offline_bundle_sha256"] != meta.get("offline_bundle_sha256")
            or sdk.compute_source_tree_sha256(package) != tree
        ):
            raise ValueError("源码快照摘要已变更，拒绝构建")
    else:
        previous = json.loads(launch_path.read_bytes())
        if (
            previous.get("source_tree_sha256")
            or (state / "snapshot.json").exists()
            or previous.get("runtime_mode") != "uv_venv"
            or previous.get("venv_path") != str(venv)
            or previous.get("python_executable") != str(python)
            or not os.access(python, os.X_OK)
            or not (venv / "pyvenv.cfg").is_file()
            or (venv / "pyvenv.cfg").is_symlink()
            or (venv / ".yoao-lock-sha256").read_text().strip()
            != meta["lockfile_sha256"]
            or any(
                previous.get(key) != meta[key]
                for key in (
                    "installation_id",
                    "package_path",
                    "entrypoint",
                    "entrypoint_sha256",
                    "lockfile_sha256",
                )
            )
        ):
            raise ValueError("无法核实旧版实例的启动身份或虚拟环境，拒绝重建")
        lock = Path(previous["lockfile_path"])
        if lock.parent != package or not lock.name.endswith(".lock"):
            raise ValueError("旧版实例的锁文件不在已安装目录内")
    if file_digest(lock) != meta["lockfile_sha256"]:
        raise ValueError("依赖锁文件摘要已变更，拒绝启动")
    if spec.get("verify_only"):
        sdk._build_command_for_venv(
            python, venv, entrypoint, host_port=previous["host_port"], host="0.0.0.0"
        )
        return {}

    rebuilt = False
    if tree:
        wheels = None
        if snapshot["offline_bundle_sha256"]:
            wheels = state / "wheels"
            if (
                wheels.resolve() != wheels
                or {p.name for p in wheels.iterdir()} != snapshot["wheels"].keys()
                or any(
                    file_digest(wheels / name) != digest
                    for name, digest in snapshot["wheels"].items()
                )
            ):
                raise ValueError("离线依赖文件已变更，拒绝启动")
        cache = (
            root.parent / "uv-cache" / "official"
            if meta["source_tier"] == "official" and wheels is None
            else state / "uv-cache"
        )
        if cache.resolve() != cache:
            raise ValueError("不安全的 uv 缓存目录")
        python, rebuilt = sdk.ensure_isolated_venv(
            venv,
            package,
            lock,
            meta["lockfile_sha256"],
            extras=meta["selected_extras"],
            device=meta["device"],
            source_tree_sha256=tree,
            uv_cache_dir=cache,
            offline=meta["offline"],
            wheels_dir=wheels,
            pip_index_url=spec.get("pip_index_url"),
        )
        if rebuilt and sdk.compute_source_tree_sha256(package) != tree:
            raise ValueError("同步依赖后源码快照已变更，拒绝启动")

    for line in (venv / "pyvenv.cfg").read_text().splitlines():
        key, _, value = line.partition("=")
        if key.strip() in ("version_info", "version") and value.strip():
            version = value.strip()
            break
    else:
        raise ValueError("无法核实远端虚拟环境的 Python 版本")
    data.mkdir(mode=0o700, exist_ok=True)
    logs.mkdir(mode=0o700, exist_ok=True)
    env = spec["env"]
    env.update(
        PATH=f"{venv}/bin:/usr/local/bin:/usr/bin:/bin",
        HOME=str(data),
        TMPDIR=str(data),
        VIRTUAL_ENV=str(venv),
        YOAO_PLUGIN_DATA_DIR=str(data),
        YOAO_PLUGIN_LOCKFILE=lock.name,
    )
    if spec["auth_token"]:
        write_private(data / "token", spec["auth_token"])
        env["YOAO_PLUGIN_TOKEN_FILE"] = str(data / "token")
    if spec["gpu_verify_keyring"]:
        keyring = data / "gpu-keyring.json"
        write_private(keyring, json.dumps(spec["gpu_verify_keyring"]))
        env["YOAO_GPU_VERIFY_KEYRING_FILE"] = str(keyring)
        env["YOAO_PLUGIN_GPU_KEYRING_FILE"] = str(keyring)

    argv = sdk._build_command_for_venv(
        python, venv, entrypoint, host_port=meta["host_port"], host="0.0.0.0"
    )
    argv = sdk.linux_sandbox_uv_command(
        argv, package, venv, data, gpu=bool(meta["gpu_uuid"])
    )
    with (logs / "plugin.log").open("ab") as log:
        proc = subprocess.Popen(
            argv,
            cwd=package,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            close_fds=True,
        )
    try:
        pid = proc.pid
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        if fields[0] == "Z" or proc.poll() is not None:
            raise ValueError("插件进程在启动时退出")
        meta.update(
            pid=pid,
            pgid=os.getpgid(pid),
            start_ticks=fields[19],
            host_boot_id=Path("/proc/sys/kernel/random/boot_id").read_text().strip(),
            python_executable=str(python),
            python_version=version,
            venv_path=str(venv),
            lockfile_path=str(lock),
        )
        if meta["gpu_uuid"]:
            meta["sandbox_pid"] = sdk.linux_sandbox_pid(pid, fields[19], python)
        write_private(state / "pid", f"{pid}\n")
        pending = state / ".launch-meta.json"
        write_private(pending, json.dumps(meta))
        pending.replace(launch_path)
    except Exception:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait()
        raise
    del meta["package_path"], meta["lockfile_path"]
    return dict(meta, rebuilt_venv=rebuilt, adopted_existing=False)


def _legacy_identity(
    installation_id: str, receipt: Mapping[str, Any]
) -> dict[str, Any]:
    identity = {
        key: receipt.get(key)
        for key in (
            "package_path",
            "entrypoint",
            "entrypoint_sha256",
            "lockfile_sha256",
        )
    }
    if receipt.get("source_tree_sha256") or not all(identity.values()):
        raise SshTargetIdentityMismatchError("旧版 uv 实例缺少已核实的入口或依赖锁信息")
    return dict(identity, installation_id=installation_id)


def inspect_remote_legacy_uv(
    client: paramiko.SSHClient, *, installation_id: str, receipt: Mapping[str, Any]
) -> None:
    """Check that rollback can reuse the installed environment before draining it."""
    _remote_uv_action(
        client,
        _remote_uv_process,
        {
            "installation_id": installation_id,
            "identity": _legacy_identity(installation_id, receipt),
            "verify_only": True,
        },
    )


def _launch_remote_uv(
    client: paramiko.SSHClient,
    *,
    identity: dict[str, Any],
    manifest: Any,
    host_port: int,
    gpu_uuid: str | None,
    gpu_resource_id: str | None,
    gpu_verify_keyring: Mapping[str, str] | None,
    auth_token: str | None,
    registry_id: str | None,
    job_id: str | None,
    launch_generation: int,
) -> dict[str, Any]:
    installation_id = identity["installation_id"]
    env = {
        "PYTHONNOUSERSITE": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
        "YOAO_PLUGIN_INSTALLATION_ID": installation_id,
        "YOAO_PLUGIN_DEVICE": "cuda:0" if gpu_uuid else "cpu",
        "YOAO_PLUGIN_HOST": "0.0.0.0",
        "YOAO_PLUGIN_PORT": str(host_port),
        "YOAO_PLUGIN_EXECUTION_MODE": "uv_venv",
        "YOAO_PLUGIN_ID": manifest.plugin_id,
        "YOAO_PLUGIN_VERSION": manifest.version,
        "YOAO_PLUGIN_MANAGED_MODEL_COMPATIBILITY": _managed_model_compatibility_json(
            manifest
        ),
    }
    if manifest.asset_manifest_sha256:
        env["YOAO_PLUGIN_ASSET_MANIFEST_SHA256"] = manifest.asset_manifest_sha256
    if registry_id:
        env["YOAO_PLUGIN_REGISTRY_ID"] = registry_id
        env["ROUTE_REGISTRY_ID"] = registry_id
    if gpu_uuid:
        env.update(
            CUDA_VISIBLE_DEVICES=gpu_uuid,
            YOAO_PHYSICAL_GPU_UUID=gpu_uuid,
            YOAO_PLUGIN_GPU_UUID=gpu_uuid,
        )
        if gpu_resource_id:
            env["YOAO_GPU_RESOURCE_ID"] = gpu_resource_id
            env["YOAO_PLUGIN_GPU_RESOURCE_ID"] = gpu_resource_id
    else:
        env.update(NVIDIA_VISIBLE_DEVICES="void", CUDA_VISIBLE_DEVICES="")

    identity.update(
        runtime_mode="uv_venv",
        job_id=job_id,
        registry_id=registry_id,
        host_port=int(host_port),
        gpu_uuid=gpu_uuid,
        gpu_resource_id=gpu_resource_id,
        launch_generation=launch_generation,
    )
    from yoao._plugin_uv_source import configured_pip_index

    return _remote_uv_action(
        client,
        _remote_uv_process,
        {
            "installation_id": installation_id,
            "identity": identity,
            "env": env,
            "pip_index_url": None
            if identity.get("offline")
            else configured_pip_index(),
            "auth_token": auth_token,
            "gpu_verify_keyring": dict(gpu_verify_keyring)
            if gpu_uuid and gpu_verify_keyring
            else None,
        },
        timeout=900,
    )


def deploy_remote_uv(
    client: paramiko.SSHClient,
    *,
    installation_id: str,
    package_path: str,
    host_port: int,
    gpu_uuid: str | None = None,
    gpu_resource_id: str | None = None,
    gpu_verify_keyring: Mapping[str, str] | None = None,
    auth_token: str | None = None,
    registry_id: str | None = None,
    job_id: str | None = None,
    uv_package: RemoteUvPackageFacts | None = None,
    launch_generation: int = 1,
    source_tier: str = "official",
    offline: bool = False,
    facts: RemoteHostFacts,
) -> dict[str, Any]:
    if not facts.uv_available:
        raise SshDeployError("远端主机未安装 uv，无法使用独立 uv 环境部署")
    if not _SAFE_ID_RE.fullmatch(installation_id):
        raise SshDeployError("无效的安装标识")
    if launch_generation < 1:
        raise SshDeployError("launch_generation 必须为正整数")
    if facts.port_in_use:
        raise SshDeployError(f"远端端口 {host_port} 已被其他进程占用，拒绝启动")
    device = "cuda" if gpu_uuid else "cpu"
    pkg = inspect_remote_uv_package(
        client,
        package_path=package_path,
        source_tier=source_tier,
        target=facts.to_target_machine_spec(device=device, execution_mode="uv_venv"),
    )
    if uv_package is not None and pkg != uv_package:
        raise SshDeployError("远端 uv 源码快照、依赖锁、入口或运行目标已变更，拒绝启动")
    identity = {
        "installation_id": installation_id,
        "package_path": package_path,
        "lockfile_sha256": pkg.lockfile_sha256,
        "entrypoint": pkg.entrypoint,
        "entrypoint_sha256": pkg.entrypoint_sha256,
        "source_tree_sha256": pkg.source_tree_sha256,
        "selected_extras": list(pkg.selected_extras),
        "device": device,
        "source_tier": source_tier,
        "offline": offline or pkg.offline_bundle_sha256 is not None,
    }
    if pkg.offline_bundle_sha256:
        identity["offline_bundle_sha256"] = pkg.offline_bundle_sha256
    return _launch_remote_uv(
        client,
        identity=identity,
        manifest=pkg.manifest,
        host_port=host_port,
        gpu_uuid=gpu_uuid,
        gpu_resource_id=gpu_resource_id,
        gpu_verify_keyring=gpu_verify_keyring,
        auth_token=auth_token,
        registry_id=registry_id,
        job_id=job_id,
        launch_generation=launch_generation,
    )


def _verify_or_stop_remote_uv_process(
    client: paramiko.SSHClient,
    *,
    installation_id: str,
    pid: int,
    pgid: int | None,
    expected_start_ticks: str | None,
    expected_venv_path: str,
    expected_host_boot_id: str | None = None,
    expected_launch_generation: int | None = None,
    active_launch_generation: int | None = None,
    stop: bool,
) -> dict[str, Any]:
    if (
        expected_launch_generation is not None
        and active_launch_generation is not None
        and int(expected_launch_generation) != int(active_launch_generation)
    ):
        raise SshTargetIdentityMismatchError(
            f"拒绝过期代次操作（期望 generation={expected_launch_generation}，当前 active={active_launch_generation}）"
        )
    spec = {
        "pid": int(pid),
        "pgid": int(pgid) if pgid is not None else None,
        "expected_start_ticks": expected_start_ticks,
        "expected_venv_path": expected_venv_path,
        "expected_host_boot_id": expected_host_boot_id,
        "installation_id": installation_id,
        "stop": bool(stop),
    }
    guard_py = (
        "import json, os, signal, sys, time\n"
        "s = json.loads(sys.argv[1])\n"
        "pid = int(s['pid'])\n"
        "pgid = s.get('pgid')\n"
        "exp_ticks = s.get('expected_start_ticks')\n"
        "exp_venv = s.get('expected_venv_path') or ''\n"
        "exp_boot = s.get('expected_host_boot_id')\n"
        "do_stop = bool(s.get('stop'))\n"
        "cur_boot = None\n"
        "if os.path.isfile('/proc/sys/kernel/random/boot_id'):\n"
        "    cur_boot = open('/proc/sys/kernel/random/boot_id', 'r', encoding='utf-8').read().strip() or None\n"
        "if exp_boot and cur_boot and exp_boot != cur_boot:\n"
        "    print(json.dumps({'status': 'host_rebooted', 'alive': False}))\n"
        "    sys.exit(0)\n"
        "def read_ticks(p):\n"
        "    sp = f'/proc/{p}/stat'\n"
        "    if not os.path.isfile(sp): return None\n"
        "    try:\n"
        "        t = open(sp, 'r', encoding='utf-8').read()\n"
        "        rp = t.rfind(')')\n"
        "        f = t[rp + 2:].split() if rp != -1 else []\n"
        "        if not f or f[0] == 'Z': return None\n"
        "        return f[19] if len(f) > 19 and f[19].isdigit() else None\n"
        "    except OSError:\n"
        "        return None\n"
        "def scan_tree(root_pid, target_pgid):\n"
        "    if not os.path.isdir('/proc'): return []\n"
        "    rows = []\n"
        "    by_ppid = {}\n"
        "    active = set()\n"
        "    seeds = set()\n"
        "    for name in os.listdir('/proc'):\n"
        "        if not name.isdigit(): continue\n"
        "        p = int(name)\n"
        "        try:\n"
        "            t = open(f'/proc/{p}/stat', 'r', encoding='utf-8').read()\n"
        "            rp = t.rfind(')')\n"
        "            f = t[rp + 2:].split() if rp != -1 else []\n"
        "            if len(f) > 2 and f[0] != 'Z':\n"
        "                pp, grp = int(f[1]), int(f[2])\n"
        "                active.add(p)\n"
        "                by_ppid.setdefault(pp, []).append(p)\n"
        "                if target_pgid and grp == target_pgid:\n"
        "                    seeds.add(p)\n"
        "        except (OSError, ValueError):\n"
        "            continue\n"
        "    if root_pid in active: seeds.add(root_pid)\n"
        "    seen = set()\n"
        "    q = list(seeds)\n"
        "    while q:\n"
        "        c = q.pop()\n"
        "        if c in seen: continue\n"
        "        seen.add(c)\n"
        "        for ch in by_ppid.get(c, ()):\n"
        "            if ch not in seen: q.append(ch)\n"
        "    return sorted(x for x in seen if x in active)\n"
        "has_proc = os.path.isdir('/proc')\n"
        "if has_proc:\n"
        "    if not exp_ticks or not str(exp_ticks).isdigit():\n"
        "        sys.exit('mismatch:missing_start_ticks')\n"
        "    act_ticks = read_ticks(pid)\n"
        "    if act_ticks is None:\n"
        "        rem = scan_tree(-1, pgid) if pgid else []\n"
        "        if not rem:\n"
        "            print(json.dumps({'status': 'exited', 'alive': False}))\n"
        "            sys.exit(0)\n"
        "    elif act_ticks != str(exp_ticks):\n"
        "        sys.exit(f'mismatch:pid_reused:{act_ticks}!={exp_ticks}')\n"
        "    else:\n"
        "        if pgid is not None:\n"
        "            try:\n"
        "                if os.getpgid(pid) != int(pgid):\n"
        "                    sys.exit('mismatch:pgid_mismatch')\n"
        "            except ProcessLookupError:\n"
        "                pass\n"
        "        cp = f'/proc/{pid}/cmdline'\n"
        "        if os.path.isfile(cp) and exp_venv:\n"
        "            raw_cmd = open(cp, 'rb').read().decode('utf-8', errors='replace').replace('\\x00', ' ').strip()\n"
        "            if raw_cmd and exp_venv not in raw_cmd:\n"
        "                sys.exit('mismatch:cmdline_mismatch')\n"
        "else:\n"
        "    try:\n"
        "        os.kill(pid, 0)\n"
        "    except ProcessLookupError:\n"
        "        print(json.dumps({'status': 'exited', 'alive': False}))\n"
        "        sys.exit(0)\n"
        "if not do_stop:\n"
        "    print(json.dumps({'status': 'running', 'alive': True}))\n"
        "    sys.exit(0)\n"
        "tracked = set(scan_tree(pid, pgid))\n"
        "if pgid:\n"
        "    try: os.killpg(int(pgid), signal.SIGTERM)\n"
        "    except ProcessLookupError: pass\n"
        "else:\n"
        "    try: os.kill(pid, signal.SIGTERM)\n"
        "    except ProcessLookupError: pass\n"
        "for mp in list(tracked):\n"
        "    try: os.kill(mp, signal.SIGTERM)\n"
        "    except OSError: pass\n"
        "dl = time.monotonic() + 8.0\n"
        "while time.monotonic() < dl:\n"
        "    cur = scan_tree(pid, pgid)\n"
        "    tracked.update(cur)\n"
        "    if not cur and (read_ticks(pid) != str(exp_ticks) if has_proc else True):\n"
        "        print(json.dumps({'status': 'stopped', 'alive': False}))\n"
        "        sys.exit(0)\n"
        "    time.sleep(0.05)\n"
        "if pgid:\n"
        "    try: os.killpg(int(pgid), signal.SIGKILL)\n"
        "    except ProcessLookupError: pass\n"
        "for mp in list(tracked):\n"
        "    try: os.kill(mp, signal.SIGKILL)\n"
        "    except OSError: pass\n"
        "dl2 = time.monotonic() + 3.0\n"
        "while time.monotonic() < dl2:\n"
        "    cur = scan_tree(pid, pgid)\n"
        "    if not cur and (read_ticks(pid) != str(exp_ticks) if has_proc else True):\n"
        "        print(json.dumps({'status': 'killed', 'alive': False}))\n"
        "        sys.exit(0)\n"
        "    time.sleep(0.05)\n"
        "sys.exit('uncertain:lingering_processes')\n"
    )
    rc, out, err = _exec_fixed(
        client,
        f"python3 -c {shlex.quote(guard_py)} {shlex.quote(json.dumps(spec))}",
        timeout=25,
    )
    if rc != 0 or not out.strip():
        detail = (err or out).strip()
        if "mismatch:" in detail:
            raise SshTargetIdentityMismatchError(
                f"远端受管 uv 进程身份核验失败（{detail}），目标可能已重启替换或 PID 被复用，拒绝误杀无关进程"
            )
        raise SshUncertainExitError(
            f"无法确认远端 uv 进程组已安全退出（{detail or rc}），已保留 requires_inspection"
        )
    try:
        return dict(json.loads(out.strip().splitlines()[-1]))
    except ValueError as exc:
        raise SshUncertainExitError(f"解析远端进程状态回执失败：{exc}") from exc


def _remote_sandbox_identity(spec, root, state, sdk, bundle):
    return {
        "sandbox_pid": sdk.linux_sandbox_pid(
            spec["pid"], spec["start_ticks"], state / "venv/bin/python"
        )
    }


def reconcile_remote_launch(
    client: paramiko.SSHClient,
    *,
    job_id: str,
    installation_id: str,
    registry_id: str,
    runtime_mode: Literal["container", "uv_venv"],
    expected_artifact: str | None = None,
    expected_lockfile_sha256: str | None = None,
    expected_entrypoint: Sequence[str] | None = None,
) -> dict[str, Any]:
    if not _SAFE_ID_RE.fullmatch(installation_id) or not job_id.strip():
        raise SshDeployError("对账必须提供有效的 job_id 与 installation_id")

    state_rel = f"$HOME/.local/share/yoao/plugins/instances/{installation_id}"
    if runtime_mode == "uv_venv":
        state_rel = f'"{state_rel}"'
    meta_rc, meta_out, _ = _exec_fixed(
        client, f"cat {state_rel}/launch-meta.json 2>/dev/null", timeout=10
    )
    meta: dict[str, Any] = {}
    if meta_rc == 0 and meta_out.strip():
        try:
            loaded = json.loads(meta_out)
            if isinstance(loaded, dict):
                meta = loaded
        except ValueError:
            meta = {}

    if runtime_mode == "container":
        cname = f"yoao-plugin-{installation_id}"
        rc, out, _ = _exec_fixed(
            client,
            "docker inspect --format "
            "'{{.Id}}|{{.Image}}|{{.State.Running}}|"
            '{{index .Config.Labels "io.yoao.plugin.deploy_job"}}|'
            '{{index .Config.Labels "io.yoao.plugin.installation"}}|'
            '{{index .Config.Labels "io.yoao.plugin.registry"}}|{{.State.StartedAt}}\' '
            + shlex.quote(cname),
            timeout=15,
        )
        if rc != 0 or "|" not in out.strip():
            raise SshTargetIdentityMismatchError(
                "远端未找到与该安装标识绑定的受管容器，无法补录丢失回执"
            )
        parts = out.strip().split("|", 6)
        cid = parts[0].strip().lower()
        img_id = parts[1].strip() if len(parts) > 1 else ""
        running = parts[2].strip().lower() == "true" if len(parts) > 2 else False
        lbl_job = parts[3].strip() if len(parts) > 3 else ""
        lbl_inst = parts[4].strip() if len(parts) > 4 else ""
        lbl_reg = parts[5].strip() if len(parts) > 5 else ""
        started_at = parts[6].strip() if len(parts) > 6 else None

        if (
            not _CONTAINER_ID_RE.fullmatch(cid)
            or not _IMAGE_ID_RE.fullmatch(img_id)
            or lbl_job != job_id
            or lbl_inst != installation_id
            or lbl_reg != registry_id
        ):
            raise SshTargetIdentityMismatchError(
                "拒绝接管：远端容器缺少与本次部署作业匹配的 (job_id, installation_id, container_id) 标签证据；同名或同地址不足以接管"
            )
        if meta and (
            meta.get("job_id") != job_id
            or meta.get("installation_id") != installation_id
            or meta.get("container_id") != cid
            or (meta.get("started_at") and meta["started_at"] != started_at)
        ):
            raise SshTargetIdentityMismatchError(
                "拒绝接管：远端 launch-meta.json 与运行容器身份不一致"
            )
        if (
            expected_artifact
            and meta.get("artifact")
            and meta["artifact"] != expected_artifact
        ):
            raise SshTargetIdentityMismatchError(
                "拒绝接管：远端容器记录的制品摘要与预留清单不一致"
            )
        if not running:
            raise SshDeployError("远端对账容器当前未处于运行态，请核查日志后再处理")
        qual_sha = meta.get("qualification_sha256")
        qual_report: dict[str, Any] | None = None
        if isinstance(qual_sha, str) and qual_sha.strip():
            q_rc, q_out, _ = _exec_fixed(
                client,
                f"test -f {state_rel}/qualification.json && test ! -L {state_rel}/qualification.json && cat {state_rel}/qualification.json",
                timeout=15,
            )
            if q_rc == 0 and q_out.strip():
                try:
                    loaded_q = json.loads(q_out)
                    if isinstance(loaded_q, dict):
                        canon = json.dumps(
                            loaded_q,
                            sort_keys=True,
                            separators=(",", ":"),
                            ensure_ascii=True,
                            allow_nan=False,
                        ).encode("utf-8")
                        if hashlib.sha256(canon).hexdigest() == qual_sha.strip():
                            qual_report = loaded_q
                except ValueError:
                    qual_report = None
        return {
            "verified": True,
            "runtime_mode": "container",
            "job_id": job_id,
            "installation_id": installation_id,
            "registry_id": registry_id,
            "container_id": cid,
            "image_id": img_id,
            "started_at": started_at,
            "artifact": expected_artifact or meta.get("artifact"),
            "qualification_sha256": qual_sha if isinstance(qual_sha, str) else None,
            "qualification_report": qual_report,
        }

    if (
        not meta
        or meta.get("runtime_mode") != "uv_venv"
        or meta.get("job_id") != job_id
        or meta.get("installation_id") != installation_id
        or meta.get("registry_id") != registry_id
    ):
        raise SshTargetIdentityMismatchError(
            "拒绝接管：远端缺少与本次作业匹配的 (job_id, installation_id) uv 启动身份记录；同端口或同进程名不足以接管"
        )
    if (
        expected_lockfile_sha256
        and meta.get("lockfile_sha256") != expected_lockfile_sha256
    ):
        raise SshTargetIdentityMismatchError(
            "拒绝接管：远端 uv 锁文件摘要与预留清单不一致"
        )
    if expected_entrypoint is not None and list(meta.get("entrypoint") or []) != list(
        expected_entrypoint
    ):
        raise SshTargetIdentityMismatchError(
            "拒绝接管：远端 uv 启动入口与预留清单不一致"
        )

    if not all(
        meta.get(key)
        for key in ("pid", "pgid", "start_ticks", "launch_generation", "host_boot_id")
    ):
        raise SshTargetIdentityMismatchError(
            "远端 uv 启动身份不完整，无法核实进程组、时钟和代次"
        )
    pid = int(meta["pid"])
    pgid = int(meta["pgid"]) if meta.get("pgid") is not None else None
    start_ticks = (
        str(meta["start_ticks"]) if meta.get("start_ticks") is not None else None
    )
    venv_path = str(meta["venv_path"])
    status_doc = _verify_or_stop_remote_uv_process(
        client,
        installation_id=installation_id,
        pid=pid,
        pgid=pgid,
        expected_start_ticks=start_ticks,
        expected_venv_path=venv_path,
        expected_host_boot_id=meta.get("host_boot_id"),
        expected_launch_generation=int(meta.get("launch_generation") or 1),
        active_launch_generation=int(meta.get("launch_generation") or 1),
        stop=False,
    )
    if not status_doc.get("alive"):
        raise SshDeployError(
            f"远端受管 uv 进程已退出（status={status_doc.get('status')}），无法作为运行中实例补录激活"
        )
    namespace = {}
    if meta.get("gpu_uuid"):
        namespace = _remote_uv_action(
            client,
            _remote_sandbox_identity,
            {
                "installation_id": installation_id,
                "pid": pid,
                "start_ticks": start_ticks,
            },
        )
    return {
        **namespace,
        "verified": True,
        "runtime_mode": "uv_venv",
        "job_id": job_id,
        "installation_id": installation_id,
        "registry_id": registry_id,
        "pid": pid,
        "pgid": pgid,
        "start_ticks": start_ticks,
        "launch_generation": int(meta["launch_generation"]),
        "host_boot_id": meta["host_boot_id"],
        "python_executable": str(meta["python_executable"]),
        "python_version": meta.get("python_version"),
        "venv_path": venv_path,
        **{
            key: meta[key]
            for key in (
                "source_tree_sha256",
                "selected_extras",
                "device",
                "source_tier",
            )
            if key in meta
        },
        "entrypoint": list(meta["entrypoint"]),
        "lockfile_sha256": str(meta["lockfile_sha256"]),
        "entrypoint_sha256": str(meta["entrypoint_sha256"]),
    }


def _is_loopback_or_container_only_host(host: str) -> bool:
    cleaned = host.strip().lower().strip("[]")
    if not cleaned:
        return True
    if cleaned in _CONTAINER_LOCAL_HOSTNAME_MARKERS or cleaned.endswith(".localhost"):
        return True
    try:
        addr = ipaddress.ip_address(cleaned)
        if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
            addr = addr.ipv4_mapped
        return bool(addr.is_loopback or addr.is_unspecified)
    except ValueError:
        return "." not in cleaned


def probe_remote_return_path(
    client: paramiko.SSHClient,
    *,
    ssh_host: str,
    return_url: str | None,
) -> tuple[bool, str | None, str]:
    if not return_url or not return_url.strip():
        return True, None, "未指定额外数据回程探测地址"
    raw = return_url.strip()
    target = raw if "://" in raw else f"http://{raw}"
    parsed = urlsplit(target)
    return_host = (parsed.hostname or "").strip()
    return_port = parsed.port or (443 if parsed.scheme == "https" else 80)
    normalized_target = f"{return_host}:{return_port}"
    ssh_is_local = _is_loopback_or_container_only_host(ssh_host)
    if not ssh_is_local and _is_loopback_or_container_only_host(return_host):
        return (
            False,
            normalized_target,
            f"平台输入回程地址 {normalized_target} 指向本机回环或内部容器域名，远端主机 {ssh_host} 无法回连读取样本",
        )
    probe_py = (
        "import socket, sys; "
        f"s=socket.socket(); s.settimeout(4.0); "
        f"rc=s.connect_ex(({return_host!r}, {int(return_port)})); "
        "s.close(); sys.exit(0 if rc==0 else 1)"
    )
    rc, _, _ = _exec_fixed(client, f"python3 -c {shlex.quote(probe_py)}", timeout=10)
    if rc != 0:
        return (
            False,
            normalized_target,
            f"远端主机 {ssh_host} 无法连接平台数据回程地址 {normalized_target}（TCP 探测失败）",
        )
    return True, normalized_target, f"远端到平台数据回程 {normalized_target} 可达"


def build_reachability_report(
    *,
    endpoint_url: str,
    platform_to_remote_ok: bool,
    platform_to_remote_error: str | None = None,
    remote_to_platform_ok: bool = True,
    remote_to_platform_detail: str | None = None,
    return_target: str | None = None,
) -> ReachabilityProbeReport:
    if not platform_to_remote_ok and not remote_to_platform_ok:
        return ReachabilityProbeReport(
            platform_to_remote_ok=False,
            remote_to_platform_ok=False,
            failed_direction="both",
            trial_ready=False,
            return_target=return_target,
            message=(
                f"双向网络探测均失败（failed_direction=both）：平台无法访问远端 {endpoint_url}"
                f"（{platform_to_remote_error or '连接失败'}），且远端到平台数据回程不可达"
                f"（{remote_to_platform_detail or '回程连接失败'}）"
            ),
        )
    if not platform_to_remote_ok:
        return ReachabilityProbeReport(
            platform_to_remote_ok=False,
            remote_to_platform_ok=True,
            failed_direction="platform_to_remote",
            trial_ready=False,
            return_target=return_target,
            message=(
                f"平台到远端推理服务不可达（failed_direction=platform_to_remote）："
                f"无法从平台访问 {endpoint_url}（{platform_to_remote_error or '连接超时或被拒绝'}）"
            ),
        )
    if not remote_to_platform_ok:
        return ReachabilityProbeReport(
            platform_to_remote_ok=True,
            remote_to_platform_ok=False,
            failed_direction="remote_to_platform",
            trial_ready=False,
            return_target=return_target,
            message=(
                f"远端到平台数据回程不可达（failed_direction=remote_to_platform）："
                f"{remote_to_platform_detail or '远端无法读取平台输入样本'}，不能直接试跑"
            ),
        )
    return ReachabilityProbeReport(
        platform_to_remote_ok=True,
        remote_to_platform_ok=True,
        failed_direction=None,
        trial_ready=True,
        return_target=return_target,
        message="平台到远端服务与数据回程双向可达，可直接试跑",
    )


def _inspect_remote_container_identity(
    client: paramiko.SSHClient,
    *,
    installation_id: str,
    expected_container_id: str | None,
) -> tuple[bool, str | None, str | None, bool]:
    cname = f"yoao-plugin-{installation_id}"
    rc, out, inspect_error = _exec_fixed(
        client,
        "docker inspect --format "
        "'{{.Id}}|{{.Image}}|{{.State.Running}}|{{index .Config.Labels \"io.yoao.plugin.installation\"}}' "
        + shlex.quote(cname),
        timeout=15,
    )
    if rc != 0:
        if "no such" in inspect_error.lower():
            return False, None, None, False
        raise SshUncertainExitError("无法核实远端容器是否存在")
    line = out.strip()
    if line.count("|") != 3:
        raise SshTargetIdentityMismatchError("远端容器身份不完整，拒绝操作")
    parts = line.split("|", 3)
    actual_cid = parts[0].strip().lower() or None
    actual_img = parts[1].strip() if len(parts) > 1 and parts[1].strip() else None
    running = parts[2].strip().lower() == "true" if len(parts) > 2 else False
    lbl_inst = parts[3].strip() if len(parts) > 3 else ""
    if not _CONTAINER_ID_RE.fullmatch(actual_cid or "") or lbl_inst != installation_id:
        raise SshTargetIdentityMismatchError("远端容器 ID 或安装标签不匹配，拒绝操作")
    if expected_container_id:
        exp = expected_container_id.strip().lower()
        if actual_cid != exp:
            raise SshTargetIdentityMismatchError(
                f"远端容器身份已被替换（期望 container_id={exp[:12]}，实际 {(actual_cid or 'unknown')[:12]}），拒绝操作非受管容器"
            )
    return True, actual_cid, actual_img, running


_INSTALL_PAIRED_KEY_SCRIPT = """\
import base64, json, os, sys, tempfile
from pathlib import Path

doc = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
line = doc["restricted_line"]
comment = doc["key_comment"]
ssh_dir = Path.home() / ".ssh"
ssh_dir.mkdir(parents=True, exist_ok=True)
os.chmod(ssh_dir, 0o700)
auth_path = ssh_dir / "authorized_keys"
if auth_path.is_symlink():
    raise SystemExit("authorized_keys must not be a symlink")
existing = (
    auth_path.read_text(encoding="utf-8").splitlines()
    if auth_path.exists()
    else []
)
kept = [item for item in existing if comment not in item]
kept.append(line)
fd, tmp_name = tempfile.mkstemp(dir=ssh_dir, prefix=".authorized_keys.")
try:
    os.chmod(tmp_name, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write("\\n".join(kept) + "\\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp_name, auth_path)
    os.chmod(auth_path, 0o600)
finally:
    if os.path.exists(tmp_name):
        os.unlink(tmp_name)
"""

_REMOVE_PAIRED_KEY_SCRIPT = """\
import base64, json, os, sys, tempfile
from pathlib import Path

doc = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
comment = doc["key_comment"]
ssh_dir = Path.home() / ".ssh"
auth_path = ssh_dir / "authorized_keys"
if not auth_path.exists():
    print(json.dumps({"removed": False, "remaining": 0}))
    raise SystemExit(0)
if auth_path.is_symlink():
    raise SystemExit("authorized_keys must not be a symlink")
existing = auth_path.read_text(encoding="utf-8").splitlines()
kept = [item for item in existing if comment not in item]
removed_count = len(existing) - len(kept)
if removed_count > 0:
    fd, tmp_name = tempfile.mkstemp(dir=ssh_dir, prefix=".authorized_keys.")
    try:
        os.chmod(tmp_name, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            if kept:
                handle.write("\\n".join(kept) + "\\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, auth_path)
        os.chmod(auth_path, 0o600)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
reread = auth_path.read_text(encoding="utf-8").splitlines()
remaining = sum(1 for item in reread if comment in item)
print(json.dumps({"removed": removed_count > 0 and remaining == 0, "remaining": remaining}))
"""

_PRESIGNED_PROBE_SCRIPT = """\
import hashlib, json, sys, urllib.error, urllib.request

cfg = json.loads(sys.stdin.readline())
url = cfg["url"]
expected = cfg["expected_sha256"]
timeout = float(cfg["timeout"])
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
req = urllib.request.Request(url, method="GET")
try:
    with opener.open(req, timeout=timeout) as resp:
        status = int(getattr(resp, "status", 200))
        hasher = hashlib.sha256()
        while True:
            chunk = resp.read(65536)
            if not chunk:
                break
            hasher.update(chunk)
        observed = hasher.hexdigest()
        if status != 200:
            out = {"ok": False, "status_code": status, "detail": f"http_{status}"}
        elif observed != expected:
            out = {"ok": False, "status_code": status, "detail": f"sha256_mismatch:{observed}"}
        else:
            out = {"ok": True, "status_code": status, "detail": "ok"}
except urllib.error.HTTPError as err:
    out = {"ok": False, "status_code": int(err.code), "detail": f"http_{err.code}"}
except Exception as exc:
    out = {"ok": False, "status_code": None, "detail": str(exc)}
print(json.dumps(out))
"""


def _validate_single_line_token(value: str, label: str) -> str:
    cleaned = value.strip()
    if not cleaned or any(ch in cleaned for ch in ("\n", "\r", "\x00")):
        raise SshDeployError(f"无效的{label}")
    return cleaned


def _build_b64_python_command(script: str, payload: Mapping[str, Any]) -> str:
    b64_script = base64.b64encode(script.encode("utf-8")).decode("ascii")
    b64_payload = base64.b64encode(
        json.dumps(payload, ensure_ascii=True).encode("utf-8")
    ).decode("ascii")
    runner = f"import base64; exec(base64.b64decode({b64_script!r}).decode('utf-8'))"
    return shlex.join(["python3", "-I", "-c", runner, b64_payload])


def install_paired_public_key(
    client: paramiko.SSHClient,
    *,
    restricted_line: str,
    key_comment: str,
) -> None:
    cleaned_line = _validate_single_line_token(restricted_line, "受限公钥行")
    cleaned_comment = _validate_single_line_token(key_comment, "配对公钥标识")
    cmd = _build_b64_python_command(
        _INSTALL_PAIRED_KEY_SCRIPT,
        {"restricted_line": cleaned_line, "key_comment": cleaned_comment},
    )
    rc, _out, err = _exec_fixed(client, cmd, timeout=20.0)
    if rc != 0:
        raise SshDeployError(f"安装远端节点配对公钥失败：{err.strip() or rc}")


def remove_paired_public_key(
    client: paramiko.SSHClient,
    *,
    key_comment: str,
) -> dict[str, Any]:
    cleaned_comment = _validate_single_line_token(key_comment, "配对公钥标识")
    cmd = _build_b64_python_command(
        _REMOVE_PAIRED_KEY_SCRIPT,
        {"key_comment": cleaned_comment},
    )
    rc, out, err = _exec_fixed(client, cmd, timeout=20.0)
    if rc != 0:
        raise SshDeployError(f"清理远端节点配对公钥失败：{err.strip() or rc}")
    lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
    if not lines:
        raise SshDeployError("清理远端节点配对公钥返回为空")
    try:
        parsed = json.loads(lines[-1])
    except ValueError as exc:
        raise SshDeployError(f"清理远端节点配对公钥返回非法 JSON：{exc}") from None
    if not isinstance(parsed, Mapping):
        raise SshDeployError("清理远端节点配对公钥返回格式异常")
    remaining = int(parsed.get("remaining", 0))
    removed = bool(parsed.get("removed", False)) and remaining == 0
    return {"removed": removed, "remaining": remaining}


def probe_consumer_presigned_url(
    client: paramiko.SSHClient,
    *,
    presigned_url: str,
    expected_sha256: str,
    runtime_mode: str,
    container_id: str | None = None,
    timeout: float = 8.0,
) -> dict[str, Any]:
    cleaned_url = _validate_single_line_token(presigned_url, "预签名探测地址")
    if not (cleaned_url.startswith("http://") or cleaned_url.startswith("https://")):
        raise SshDeployError("预签名探测地址必须为 http:// 或 https:// URL")
    cleaned_sha = expected_sha256.strip().lower()
    if not re.fullmatch(r"[0-9a-f]{64}", cleaned_sha):
        raise SshDeployError("预签名探测摘要必须为 64 位小写十六进制 SHA-256")
    effective_timeout = max(1.0, float(timeout))
    if runtime_mode == "container" and container_id:
        cleaned_cid = container_id.strip().lower()
        if not _CONTAINER_ID_RE.fullmatch(cleaned_cid):
            raise SshDeployError("无效的远端容器标识")
        namespace: Literal["container", "host"] = "container"
        cmd = [
            "docker",
            "exec",
            "-i",
            cleaned_cid,
            "python3",
            "-I",
            "-c",
            _PRESIGNED_PROBE_SCRIPT,
        ]
    else:
        namespace = "host"
        cmd = ["python3", "-I", "-c", _PRESIGNED_PROBE_SCRIPT]
    stdin, stdout, stderr = client.exec_command(
        shlex.join(cmd), timeout=effective_timeout + 5.0
    )
    payload = (
        json.dumps(
            {
                "url": cleaned_url,
                "expected_sha256": cleaned_sha,
                "timeout": effective_timeout,
            },
            ensure_ascii=True,
        ).encode("utf-8")
        + b"\n"
    )
    try:
        stdin.write(payload)
        stdin.flush()
        stdin.channel.shutdown_write()
    finally:
        stdin.close()
    rc = stdout.channel.recv_exit_status()
    out = stdout.read().decode("utf-8", errors="replace")
    err = stderr.read().decode("utf-8", errors="replace")
    lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
    if rc == 0 and lines:
        try:
            parsed = json.loads(lines[-1])
            if isinstance(parsed, Mapping):
                raw_status = parsed.get("status_code")
                status_code = (
                    int(raw_status)
                    if isinstance(raw_status, int) and not isinstance(raw_status, bool)
                    else None
                )
                return {
                    "ok": bool(parsed.get("ok")),
                    "namespace": namespace,
                    "status_code": status_code,
                    "detail": str(parsed.get("detail") or ""),
                }
        except ValueError:
            pass
    return {
        "ok": False,
        "namespace": namespace,
        "status_code": None,
        "detail": err.strip() or out.strip() or f"exit_{rc}",
    }


def _remove_remote_uv_state(
    client: paramiko.SSHClient, installation_id: str, state_rel: str
) -> None:
    _remote_uv_cache(client, installation_id, None)
    rc, _, err = _exec_fixed(client, f"rm -rf {state_rel}", timeout=20)
    if rc != 0:
        raise SshUncertainExitError(
            f"清理远端 uv 实例状态目录失败：{err.strip() or rc}"
        )


def _resolve_remote_uv_proc_meta(
    client: paramiko.SSHClient,
    *,
    state_rel: str,
    expected_process: Mapping[str, Any] | None,
) -> dict[str, Any]:
    proc_meta: dict[str, Any] = dict(expected_process) if expected_process else {}
    if not proc_meta:
        mrc, mout, _ = _exec_fixed(
            client, f"cat {state_rel}/launch-meta.json 2>/dev/null", timeout=10
        )
        if mrc == 0 and mout.strip():
            try:
                loaded_meta = json.loads(mout)
                if isinstance(loaded_meta, dict):
                    proc_meta = loaded_meta
            except ValueError:
                proc_meta = {}
    return proc_meta


def verify_remote_instance_identity(
    client: paramiko.SSHClient,
    *,
    installation_id: str,
    runtime_mode: Literal["container", "uv_venv"],
    expected_container_id: str | None = None,
    expected_image_id: str | None = None,
    expected_process: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    if not _SAFE_ID_RE.fullmatch(installation_id):
        raise SshDeployError("无效的安装标识")
    if runtime_mode == "container":
        exists, actual_cid, actual_img, running = _inspect_remote_container_identity(
            client,
            installation_id=installation_id,
            expected_container_id=expected_container_id,
        )
        if not exists or not running:
            raise SshDeployError("远端受管容器不存在或未运行，身份核验未通过")
        if expected_image_id and actual_img and actual_img != expected_image_id:
            raise SshTargetIdentityMismatchError("远端运行容器镜像摘要与受管记录不一致")
        return {
            "ok": True,
            "verified_container_id": actual_cid,
            "verified_image_id": actual_img,
        }
    state_rel = f'"$HOME/.local/share/yoao/plugins/instances/{installation_id}"'
    proc_meta = _resolve_remote_uv_proc_meta(
        client, state_rel=state_rel, expected_process=expected_process
    )
    if not proc_meta or not proc_meta.get("pid"):
        raise SshTargetIdentityMismatchError(
            "缺少远端受管 uv 进程的启动身份证据（PID/start_ticks/launch_generation），拒绝盲目操作"
        )
    pid = int(proc_meta["pid"])
    pgid = int(proc_meta["pgid"]) if proc_meta.get("pgid") is not None else None
    start_ticks = (
        str(proc_meta["start_ticks"])
        if proc_meta.get("start_ticks") is not None
        else None
    )
    venv_path = str(proc_meta.get("venv_path") or "")
    host_boot_id = (
        str(proc_meta["host_boot_id"])
        if proc_meta.get("host_boot_id") is not None
        else None
    )
    active_gen = int(proc_meta.get("launch_generation") or 1)
    expected_gen = int(proc_meta.get("expected_launch_generation") or active_gen)
    status_doc = _verify_or_stop_remote_uv_process(
        client,
        installation_id=installation_id,
        pid=pid,
        pgid=pgid,
        expected_start_ticks=start_ticks,
        expected_venv_path=venv_path,
        expected_host_boot_id=host_boot_id,
        expected_launch_generation=expected_gen,
        active_launch_generation=active_gen,
        stop=False,
    )
    if not status_doc.get("alive"):
        raise SshDeployError(
            f"远端受管 uv 进程当前未运行（{status_doc.get('status')}）"
        )
    return {
        "ok": True,
        "pid": pid,
        "pgid": pgid,
        "launch_generation": active_gen,
    }


def manage_remote_instance(
    client: paramiko.SSHClient,
    *,
    installation_id: str,
    runtime_mode: Literal["container", "uv_venv"],
    operation: RemoteManageOperation,
    tail: int = 120,
    expected_container_id: str | None = None,
    expected_image_id: str | None = None,
    expected_process: Mapping[str, Any] | None = None,
    restart_spec: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    if not _SAFE_ID_RE.fullmatch(installation_id):
        raise SshDeployError("无效的安装标识")
    if operation not in _ALLOWED_REMOTE_OPERATIONS:
        raise SshDeployError(f"禁止未授权的远端管理动作：{operation!r}")

    state_rel = f"$HOME/.local/share/yoao/plugins/instances/{installation_id}"
    cname = f"yoao-plugin-{installation_id}"

    if runtime_mode == "container":
        exists, actual_cid, actual_img, running = _inspect_remote_container_identity(
            client,
            installation_id=installation_id,
            expected_container_id=expected_container_id,
        )
        if operation == "logs":
            if not exists and expected_container_id:
                raise SshDeployError("远端受管容器不存在，无法读取日志")
            target_ref = actual_cid or cname
            rc, out, err = _exec_fixed(
                client,
                f"docker logs --tail {int(tail)} {shlex.quote(target_ref)}",
                timeout=20,
            )
            if rc != 0:
                raise SshDeployError(f"读取远端容器日志失败：{err.strip() or rc}")
            lines = [ln for ln in (out + "\n" + err).splitlines() if ln.strip()]
            return {"operation": "logs", "lines": lines[-tail:]}

        if operation == "stop":
            if exists:
                target_ref = actual_cid or cname
                rc, _, err = _exec_fixed(
                    client, f"docker rm -f {shlex.quote(target_ref)}", timeout=60
                )
                if rc != 0:
                    raise SshUncertainExitError(
                        f"停止远端容器失败：{err.strip() or rc}"
                    )
                still_exists, _, _, _ = _inspect_remote_container_identity(
                    client,
                    installation_id=installation_id,
                    expected_container_id=None,
                )
                if still_exists:
                    raise SshUncertainExitError(
                        "远端容器删除命令返回后容器仍存在，保留待核查状态"
                    )
            return {"operation": "stop", "ok": True, "verified_dead": True}

        if operation == "uninstall":
            if exists:
                target_ref = actual_cid or cname
                rc, _, err = _exec_fixed(
                    client, f"docker rm -f {shlex.quote(target_ref)}", timeout=60
                )
                if rc != 0:
                    raise SshUncertainExitError(
                        f"卸载远端容器失败：{err.strip() or rc}"
                    )
                still_exists, _, _, _ = _inspect_remote_container_identity(
                    client,
                    installation_id=installation_id,
                    expected_container_id=None,
                )
                if still_exists:
                    raise SshUncertainExitError("远端容器卸载后仍残留，保留待核查状态")
            _exec_fixed(client, f"rm -rf {state_rel}", timeout=20)
            return {"operation": "uninstall", "ok": True, "verified_dead": True}

        if restart_spec is None:
            if not exists:
                raise SshDeployError("远端受管容器不存在且缺少重启规格参数")
            rc, _, err = _exec_fixed(
                client,
                f"docker restart {shlex.quote(actual_cid or cname)}",
                timeout=60,
            )
            if rc != 0:
                raise SshDeployError(f"重启远端容器失败：{err.strip() or rc}")
            return {"operation": "restart", "ok": True, "container_id": actual_cid}

        if exists:
            target_ref = actual_cid or cname
            rc, _, err = _exec_fixed(
                client, f"docker rm -f {shlex.quote(target_ref)}", timeout=60
            )
            if rc != 0:
                raise SshUncertainExitError(
                    f"重启前停止旧远端容器失败：{err.strip() or rc}"
                )
            still_exists, _, _, _ = _inspect_remote_container_identity(
                client, installation_id=installation_id, expected_container_id=None
            )
            if still_exists:
                raise SshUncertainExitError("重启前旧远端容器仍未退出，中止拉起新容器")

        host_port = int(restart_spec["host_port"])
        image_ref = str(restart_spec["image_ref"])
        facts = inspect_remote_host(
            client,
            installation_id=installation_id,
            target_port=host_port,
            image_ref=image_ref,
        )
        launched = deploy_remote_container(
            client,
            installation_id=installation_id,
            image_ref=image_ref,
            image_target=str(restart_spec.get("image_target") or image_ref),
            expected_image_id=expected_image_id,
            host_port=host_port,
            container_port=int(restart_spec.get("container_port") or 8000),
            gpu_uuid=restart_spec.get("gpu_uuid"),
            gpu_resource_id=restart_spec.get("gpu_resource_id"),
            gpu_verify_keyring=restart_spec.get("gpu_verify_keyring"),
            auth_token=restart_spec.get("auth_token"),
            registry_id=restart_spec.get("registry_id"),
            job_id=restart_spec.get("job_id"),
            manifest=restart_spec.get("manifest"),
            cpus=float(restart_spec.get("cpus") or 2.0),
            memory_mb=restart_spec.get("memory_mb"),
            image_hosts=list(restart_spec.get("image_hosts") or ()),
            qualification_sha256=restart_spec.get("qualification_sha256"),
            qualification_report=restart_spec.get("qualification_report"),
            facts=facts,
        )
        return {"operation": "restart", "ok": True, **launched}

    state_rel = f'"{state_rel}"'
    if operation == "logs":
        rc, out, err = _exec_fixed(
            client, f"tail -n {int(tail)} {state_rel}/logs/plugin.log", timeout=15
        )
        if rc != 0:
            raise SshDeployError(f"读取远端 uv 日志失败：{err.strip() or rc}")
        return {
            "operation": "logs",
            "lines": [ln for ln in out.splitlines() if ln.strip()],
        }

    proc_meta = _resolve_remote_uv_proc_meta(
        client, state_rel=state_rel, expected_process=expected_process
    )

    if not proc_meta or not proc_meta.get("pid"):
        if operation == "uninstall" and not expected_process:
            chk_rc, chk_out, _ = _exec_fixed(
                client,
                f"if test -e {state_rel}/launch-meta.json || test -e {state_rel}/pid; "
                "then echo PRESENT; else echo CLEAN; fi",
                timeout=15,
            )
            if chk_rc == 0 and chk_out.strip() == "CLEAN":
                _remove_remote_uv_state(client, installation_id, state_rel)
                return {"operation": "uninstall", "ok": True, "verified_dead": True}
        raise SshTargetIdentityMismatchError(
            "缺少远端受管 uv 进程的启动身份证据（PID/start_ticks/launch_generation），拒绝盲目发送信号"
        )

    pid = int(proc_meta["pid"])
    pgid = int(proc_meta["pgid"]) if proc_meta.get("pgid") is not None else None
    start_ticks = (
        str(proc_meta["start_ticks"])
        if proc_meta.get("start_ticks") is not None
        else None
    )
    venv_path = str(proc_meta.get("venv_path") or "")
    host_boot_id = (
        str(proc_meta["host_boot_id"])
        if proc_meta.get("host_boot_id") is not None
        else None
    )
    active_gen = int(proc_meta.get("launch_generation") or 1)
    expected_gen = int(
        (
            restart_spec.get("expected_launch_generation")
            if restart_spec
            and restart_spec.get("expected_launch_generation") is not None
            else proc_meta.get("expected_launch_generation")
        )
        or active_gen
    )

    if operation in {"stop", "uninstall"}:
        stop_doc = _verify_or_stop_remote_uv_process(
            client,
            installation_id=installation_id,
            pid=pid,
            pgid=pgid,
            expected_start_ticks=start_ticks,
            expected_venv_path=venv_path,
            expected_host_boot_id=host_boot_id,
            expected_launch_generation=expected_gen,
            active_launch_generation=active_gen,
            stop=True,
        )
        if operation == "uninstall":
            _remove_remote_uv_state(client, installation_id, state_rel)
        return {
            "operation": operation,
            "ok": True,
            "verified_dead": True,
            "stop_outcome": stop_doc.get("status"),
        }

    spec_src = {**proc_meta, **(restart_spec or {})}
    package_path = str(spec_src.get("package_path") or "")
    approved_manifest = spec_src.get("manifest")
    host_port = int(spec_src["host_port"])
    device = "cuda" if spec_src.get("gpu_uuid") else "cpu"
    pkg = None
    if spec_src.get("source_tree_sha256"):
        from yoao.plugin_artifact_cache import TargetMachineSpec

        os_name, arch, _ = probe_remote_platform(client)
        pkg = inspect_remote_uv_package(
            client,
            package_path=package_path,
            source_tier=spec_src.get("source_tier"),
            target=TargetMachineSpec(
                os=os_name, arch=arch, device=device, execution_mode="uv_venv"
            ),
        )
        offline_sha = (spec_src.get("local_source") or {}).get("offline_bundle_sha256")
        if (
            pkg.source_tree_sha256 != spec_src["source_tree_sha256"]
            or pkg.lockfile_sha256 != spec_src.get("lockfile_sha256")
            or pkg.entrypoint_sha256 != spec_src.get("entrypoint_sha256")
            or list(pkg.selected_extras) != spec_src.get("selected_extras")
            or device != spec_src.get("device")
            or pkg.offline_bundle_sha256
            != (offline_sha or spec_src.get("offline_bundle_sha256"))
            or (approved_manifest is not None and approved_manifest != pkg.manifest)
        ):
            raise SshTargetIdentityMismatchError(
                "远端 uv 源码、依赖锁、入口或设备已漂移，拒绝重启"
            )
    else:
        if not approved_manifest or approved_manifest.entrypoint != spec_src.get(
            "entrypoint"
        ):
            raise SshTargetIdentityMismatchError("旧版实例缺少已确认的运行清单")
        inspect_remote_legacy_uv(
            client, installation_id=installation_id, receipt=spec_src
        )

    _verify_or_stop_remote_uv_process(
        client,
        installation_id=installation_id,
        pid=pid,
        pgid=pgid,
        expected_start_ticks=start_ticks,
        expected_venv_path=venv_path,
        expected_host_boot_id=host_boot_id,
        expected_launch_generation=expected_gen,
        active_launch_generation=active_gen,
        stop=True,
    )
    facts = inspect_remote_host(
        client, installation_id=installation_id, target_port=host_port
    )
    launch = {
        "host_port": host_port,
        "gpu_uuid": spec_src.get("gpu_uuid"),
        "gpu_resource_id": spec_src.get("gpu_resource_id"),
        "gpu_verify_keyring": spec_src.get("gpu_verify_keyring"),
        "auth_token": spec_src.get("auth_token"),
        "registry_id": spec_src.get("registry_id"),
        "job_id": spec_src.get("job_id"),
        "launch_generation": active_gen + 1,
    }
    if pkg is not None:
        relaunched = deploy_remote_uv(
            client,
            installation_id=installation_id,
            package_path=package_path,
            uv_package=pkg,
            source_tier=spec_src["source_tier"],
            offline=bool(spec_src.get("offline")),
            facts=facts,
            **launch,
        )
    else:
        if facts.port_in_use:
            raise SshDeployError(f"远端端口 {host_port} 已被其他进程占用，拒绝启动")
        relaunched = _launch_remote_uv(
            client,
            identity=_legacy_identity(installation_id, spec_src),
            manifest=approved_manifest,
            **launch,
        )
    return {"operation": "restart", "ok": True, **relaunched}


def _normalize_executor_api_url(api_base_url: str) -> str:
    cleaned = api_base_url.strip().rstrip("/")
    if not (cleaned.startswith("http://") or cleaned.startswith("https://")):
        raise SshDeployError("训练节点访问平台 API 地址须为 http:// 或 https:// URL")
    for suffix in ("/api/v1/internal/training", "/api/v1"):
        if cleaned.endswith(suffix):
            cleaned = cleaned[: -len(suffix)].rstrip("/")
            break
    return f"{cleaned}/api/v1/internal/training"


def _training_channel_api_url(port: int) -> str:
    if not isinstance(port, int) or not 1024 <= port <= 65535:
        raise SshDeployError("受限训练通道端口必须在 1024..65535 之间")
    return f"http://127.0.0.1:{port}/api/v1/internal/training"


def _sync_remote_training_api_url(
    client: paramiko.SSHClient, *, node_id: str, slot_ids: Sequence[str], api_url: str
) -> None:
    if (
        not _SAFE_ID_RE.fullmatch(node_id)
        or not slot_ids
        or any(not _SAFE_ID_RE.fullmatch(sid) for sid in slot_ids)
    ):
        raise SshDeployError("缺少有效的训练节点或槽位标识")
    script = """\
import os, stat, sys, tempfile
from pathlib import Path

node, url, *slots = sys.argv[1:]
root = Path.home() / ".local" / "share" / "yoao" / "training" / "slots" / node
updates = []
for slot in slots:
    path = root / (node + "-" + slot + ".env")
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise SystemExit("unsafe slot environment: " + slot)
    lines = path.read_text(encoding="utf-8").splitlines()
    keys = [i for i, line in enumerate(lines) if line.startswith("TRAINING_API_URL=")]
    if len(keys) != 1 or "TRAINING_NODE_ID=" + node not in lines:
        raise SystemExit("unexpected slot environment: " + slot)
    i = keys[0]
    if lines[i] != "TRAINING_API_URL=" + url:
        if not any(line.startswith("TRAINING_DIRECT_API_URL=") for line in lines):
            lines.append("TRAINING_DIRECT_API_URL=" + lines[i].split("=", 1)[1])
        lines[i] = "TRAINING_API_URL=" + url
        updates.append((path, lines))
for path, lines in updates:
    fd, name = tempfile.mkstemp(dir=root, prefix=".slot-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write("\\n".join(lines) + "\\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)
"""
    rc, _, err = _exec_fixed(
        client, shlex.join(["python3", "-c", script, node_id, api_url, *slot_ids])
    )
    if rc != 0:
        raise SshDeployError(f"同步远端训练槽位控制地址失败：{err.strip() or rc}")


def sync_remote_training_channel(
    client: paramiko.SSHClient,
    *,
    node_id: str,
    slot_ids: list[str],
    control_channel_port: int,
) -> None:
    _sync_remote_training_api_url(
        client,
        node_id=node_id,
        slot_ids=slot_ids,
        api_url=_training_channel_api_url(control_channel_port),
    )


def probe_remote_training_gpus(client: paramiko.SSHClient) -> list[dict[str, Any]]:
    rc, out, _ = _exec_fixed(
        client,
        "nvidia-smi --query-gpu=uuid,name --format=csv,noheader 2>/dev/null || true",
        timeout=10,
    )
    if rc != 0 or not out.strip():
        return []
    gpus: list[dict[str, Any]] = []
    seen: set[str] = set()
    for line in out.splitlines():
        parts = [p.strip() for p in line.split(",")]
        if not parts or not parts[0]:
            continue
        uuid_val = parts[0]
        if _GPU_UUID_RE.fullmatch(uuid_val) and uuid_val not in seen:
            seen.add(uuid_val)
            gpus.append(
                {
                    "physical_gpu_uuid": uuid_val,
                    "name": parts[1] if len(parts) > 1 and parts[1] else None,
                }
            )
    return gpus


def provision_remote_training_node(
    client: paramiko.SSHClient,
    *,
    node_id: str,
    api_base_url: str,
    issued_slots: list[dict[str, Any]],
    installed_slot_ids: Sequence[str] = (),
    control_channel_port: int | None = None,
    unit_template_text: str | None = None,
    state_root: str = "/var/lib/yoao/training/state",
    repo_root: str = "/opt/yoao",
    executor_python: str = "/opt/yoao/apps/training-executor/.venv/bin/python",
    on_slot_installed: Callable[[str, str], None] | None = None,
) -> dict[str, Any]:
    if not _SAFE_ID_RE.fullmatch(node_id):
        raise SshDeployError("无效的训练节点标识")
    for slot in issued_slots:
        if not _SAFE_ID_RE.fullmatch(str(slot["slot_id"])):
            raise SshDeployError(f"无效的训练槽位标识：{slot['slot_id']!r}")
    preview_count = sum(1 for s in issued_slots if s.get("purpose") == "preview")
    if preview_count > 1:
        raise SshDeployError("单个训练节点最多只能启动一个 CPU 预览监督器")

    direct_api_url = _normalize_executor_api_url(api_base_url)
    executor_api_url = (
        _training_channel_api_url(control_channel_port)
        if control_channel_port is not None
        else direct_api_url
    )
    if installed_slot_ids:
        _sync_remote_training_api_url(
            client,
            node_id=node_id,
            slot_ids=installed_slot_ids,
            api_url=executor_api_url,
        )
    installed_units_by_slot = {
        sid: f"yoao-training-executor@{node_id}-{sid}.service"
        for sid in installed_slot_ids
    }
    skipped_existing = list(installed_units_by_slot.values())
    configured_units: list[str] = []
    report = {
        "node_id": node_id,
        "configured_units": configured_units,
        "skipped_existing": skipped_existing,
        "installed_units_by_slot": installed_units_by_slot,
        "uses_docker_bridge": False,
    }
    if not issued_slots:
        return report

    env_dir_rel = f"$HOME/.local/share/yoao/training/slots/{node_id}"
    rc, env_out, err = _exec_fixed(
        client,
        f"mkdir -p -m 0700 {env_dir_rel} $HOME/.config/systemd/user && realpath {env_dir_rel} $HOME/.config/systemd/user",
        timeout=15,
    )
    if rc != 0 or not env_out.strip():
        raise SshDeployError(f"创建远端训练节点配置目录失败：{err.strip() or rc}")
    import os

    resolved_lines = [
        line.strip() for line in env_out.strip().splitlines() if line.strip()
    ]
    if len(resolved_lines) < 2:
        raise SshDeployError("无法解析远端训练节点目录与 systemd 用户目录")
    abs_env_dir = resolved_lines[-2]
    abs_user_systemd_dir = resolved_lines[-1]

    effective_repo_root = repo_root
    effective_executor_python = executor_python
    if (
        repo_root == "/opt/yoao"
        and executor_python == "/opt/yoao/apps/training-executor/.venv/bin/python"
    ):
        env_override_root = os.environ.get("TRAINING_NODE_REMOTE_REPO_ROOT", "").strip()
        probe_candidates: list[str] = []
        if env_override_root:
            probe_candidates.append(shlex.quote(env_override_root))
        probe_candidates.extend(
            [
                shlex.quote("/opt/yoao"),
                '"$HOME/.local/share/yoao"',
                '"$HOME/yoao"',
            ]
        )
        probe_cmd = (
            "for cand in "
            + " ".join(probe_candidates)
            + '; do if [ -x "$cand/apps/training-executor/.venv/bin/python" ]; then realpath "$cand"; break; fi; done'
        )
        probe_rc, probe_out, _ = _exec_fixed(client, probe_cmd, timeout=10)
        if probe_rc == 0 and probe_out.strip():
            found_root = probe_out.strip().splitlines()[-1].strip()
            if found_root.startswith("/"):
                effective_repo_root = found_root.rstrip("/")
                effective_executor_python = (
                    f"{effective_repo_root}/apps/training-executor/.venv/bin/python"
                )

    sftp = client.open_sftp()
    try:
        if unit_template_text:
            rendered_unit = (
                unit_template_text.replace(
                    "@REPO_ROOT@", effective_repo_root.rstrip("/")
                )
                .replace("@STATE_ROOT@", state_root.rstrip("/"))
                .replace("@SLOT_ENV_DIR@", abs_env_dir.rstrip("/"))
                .replace("@TRAINING_EXECUTOR_PYTHON@", effective_executor_python)
                .replace("WantedBy=multi-user.target", "WantedBy=default.target")
            )
            for slot in issued_slots:
                slot_id = str(slot["slot_id"])
                unit_path = f"{abs_user_systemd_dir}/yoao-training-executor@{node_id}-{slot_id}.service"
                with sftp.open(unit_path, "wb") as unit_handle:
                    unit_handle.write(rendered_unit.encode("utf-8"))
                sftp.chmod(unit_path, 0o644)
            reload_rc, _, reload_err = _exec_fixed(
                client, "systemctl --user daemon-reload", timeout=15
            )
            if reload_rc != 0:
                raise SshDeployError(
                    f"重载远端训练服务配置失败：{reload_err.strip() or reload_rc}"
                )

        for slot in issued_slots:
            slot_id = str(slot["slot_id"])
            purpose = str(slot["purpose"])
            state_dir = str(slot["state_dir"])
            token = str(slot["token"])
            gpu_uuid = (
                str(slot["physical_gpu_uuid"]).strip()
                if slot.get("physical_gpu_uuid")
                else None
            )
            rotate = bool(slot.get("rotate_credentials", False))
            if purpose not in {"training", "preview"}:
                raise SshDeployError(f"无效的训练槽位用途：{purpose!r}")
            if (
                purpose == "training"
                and gpu_uuid
                and not _GPU_UUID_RE.fullmatch(gpu_uuid)
            ):
                raise SshDeployError(f"无效的物理 GPU UUID：{gpu_uuid!r}")

            instance = f"{node_id}-{slot_id}"
            unit_name = f"yoao-training-executor@{instance}.service"
            token_path = f"{abs_env_dir}/{instance}.token"
            env_path = f"{abs_env_dir}/{instance}.env"

            chk_rc, _, _ = _exec_fixed(
                client,
                f"systemctl --user is-active --quiet {shlex.quote(unit_name)}",
                timeout=10,
            )
            if chk_rc == 0 and not rotate:
                _sync_remote_training_api_url(
                    client,
                    node_id=node_id,
                    slot_ids=[slot_id],
                    api_url=executor_api_url,
                )
                skipped_existing.append(unit_name)
                installed_units_by_slot[slot_id] = unit_name
                if on_slot_installed is not None:
                    on_slot_installed(slot_id, unit_name)
                continue

            mk_rc, _, mk_err = _exec_fixed(
                client, f"mkdir -p -m 0700 {shlex.quote(state_dir)}", timeout=15
            )
            if mk_rc != 0:
                raise SshDeployError(
                    f"创建远端槽位独立状态目录 {state_dir} 失败：{mk_err.strip() or mk_rc}"
                )

            with sftp.open(token_path, "wb") as tok_handle:
                tok_handle.write((token.strip() + "\n").encode("utf-8"))
            sftp.chmod(token_path, 0o600)

            device_kind = "gpu" if (purpose == "training" and gpu_uuid) else "cpu"
            env_lines = [
                f"TRAINING_API_URL={executor_api_url}",
                f"TRAINING_DIRECT_API_URL={direct_api_url}",
                f"TRAINING_NODE_ID={node_id}",
                f"TRAINING_EXECUTOR_ROLE={purpose}",
                f"TRAINING_DEVICE_KIND={device_kind}",
            ]
            if purpose == "training":
                if device_kind == "gpu" and gpu_uuid:
                    env_lines.append(f"TRAINING_GPU_UUID={gpu_uuid}")
                else:
                    raw_cpu_slot = slot.get("cpu_slot")
                    if raw_cpu_slot is None:
                        raw_cpu_slot = (
                            int(slot_id.split("-", 1)[1])
                            if slot_id.startswith("cpu-") and slot_id[4:].isdigit()
                            else 0
                        )
                    env_lines.append(f"TRAINING_CPU_SLOT={int(raw_cpu_slot)}")
            env_lines.extend(
                [
                    "TRAINING_ENABLE_EMBEDDED_PREVIEW=0",
                    f"TRAINING_STATE_DIR={state_dir}",
                    f"TRAINING_EXECUTOR_TOKEN_FILE={token_path}",
                ]
            )
            with sftp.open(env_path, "wb") as handle:
                handle.write(("\n".join(env_lines) + "\n").encode("utf-8"))
            sftp.chmod(env_path, 0o600)

            start_cmd = (
                f"systemctl --user enable {shlex.quote(unit_name)} && systemctl --user restart {shlex.quote(unit_name)}"
                if rotate
                else f"systemctl --user enable --now {shlex.quote(unit_name)}"
            )
            enable_rc, _, enable_err = _exec_fixed(client, start_cmd, timeout=30)
            if enable_rc != 0:
                raise SshDeployError(
                    f"启动远端训练监督器 {unit_name} 失败：{enable_err.strip() or enable_rc}"
                )
            configured_units.append(unit_name)
            installed_units_by_slot[slot_id] = unit_name
            if on_slot_installed is not None:
                on_slot_installed(slot_id, unit_name)
    finally:
        sftp.close()

    return report
