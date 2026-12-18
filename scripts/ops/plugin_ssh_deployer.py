"""Fixed-action on-demand SSH deployer using Paramiko with strict host-key pinning."""

from __future__ import annotations

import base64
from collections.abc import Callable, Iterable
from dataclasses import dataclass
import hashlib
import io
import re
import shlex
import socket
import subprocess
from typing import Any, Literal

import paramiko

_HOST_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,253}$")
_USER_RE = re.compile(r"^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$")
_FINGERPRINT_RE = re.compile(r"^SHA256:[A-Za-z0-9+/]{43}$")
_GPU_UUID_RE = re.compile(
    r"^GPU-[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$"
)
_SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$")
_IMAGE_REF_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{1,511}$")


class SshDeployError(RuntimeError):
    pass


class SshHostKeyMismatchError(SshDeployError):
    pass


class SshTransferInterruptedError(SshDeployError):
    pass


@dataclass(frozen=True)
class RemoteHostFacts:
    arch: str
    docker_available: bool
    uv_available: bool
    free_disk_mb: int
    gpus: list[dict[str, Any]]
    port_in_use: bool
    existing_container_id: str | None
    existing_container_running: bool
    remote_has_image: bool
    remote_can_pull: bool


@dataclass(frozen=True)
class ImageTransferReport:
    strategy: Literal["reused_existing", "remote_pull", "ssh_push"]
    ssh_bytes_transferred: int
    verified_image_id: str | None


def compute_host_key_fingerprint(key: paramiko.PKey) -> str:
    digest = hashlib.sha256(key.asbytes()).digest()
    encoded = base64.b64encode(digest).decode("ascii").rstrip("=")
    return f"SHA256:{encoded}"


def validate_ssh_target(host: str, port: int, username: str) -> tuple[str, int, str]:
    cleaned_host = host.strip()
    cleaned_user = username.strip()
    if not _HOST_RE.fullmatch(cleaned_host):
        raise SshDeployError(f"无效的 SSH 目标主机：{host!r}")
    if not isinstance(port, int) or not (1 <= port <= 65535):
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
    if not isinstance(port, int) or not (1 <= port <= 65535):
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
                f"目标主机 {hostname} 的 SSH 密钥指纹已变更（期望 {self.expected_fingerprint}，实际 {observed}），已拒绝连接"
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


def inspect_remote_host(
    client: paramiko.SSHClient,
    *,
    installation_id: str,
    target_port: int,
    image_ref: str | None = None,
    registry_host: str | None = None,
) -> RemoteHostFacts:
    if not _SAFE_ID_RE.fullmatch(installation_id):
        raise SshDeployError("无效的安装标识")
    rc, arch_out, _ = _exec_fixed(client, "uname -m", timeout=10)
    arch = arch_out.strip() if rc == 0 else "unknown"

    d_rc, _, _ = _exec_fixed(
        client, "docker info --format '{{.ServerVersion}}'", timeout=15
    )
    docker_ok = d_rc == 0

    u_rc, _, _ = _exec_fixed(client, "command -v uv", timeout=10)
    uv_ok = u_rc == 0

    df_rc, df_out, _ = _exec_fixed(
        client, "df -Pm . | awk 'NR==2 {print $4}'", timeout=10
    )
    try:
        free_disk_mb = int(df_out.strip()) if df_rc == 0 and df_out.strip() else 0
    except ValueError:
        free_disk_mb = 0

    gpus: list[dict[str, Any]] = []
    g_rc, g_out, _ = _exec_fixed(
        client,
        "nvidia-smi --query-gpu=uuid,name,memory.total --format=csv,noheader,nounits",
        timeout=10,
    )
    if g_rc == 0:
        for line in g_out.splitlines():
            parts = [p.strip() for p in line.split(",")]
            if len(parts) >= 3 and _GPU_UUID_RE.fullmatch(parts[0]):
                gpus.append(
                    {
                        "physical_gpu_uuid": parts[0],
                        "name": parts[1],
                        "memory_mb": int(parts[2]) if parts[2].isdigit() else 0,
                    }
                )

    port_probe_py = (
        "import socket, sys; s=socket.socket(); "
        f"rc=s.connect_ex(('127.0.0.1', {int(target_port)})); "
        "s.close(); sys.exit(0 if rc==0 else 1)"
    )
    p_rc, _, _ = _exec_fixed(
        client,
        f"python3 -c {shlex.quote(port_probe_py)}",
        timeout=10,
    )
    port_in_use = p_rc == 0

    existing_container_id: str | None = None
    existing_running = False
    remote_has_image = False
    remote_can_pull = False

    if docker_ok:
        cname = f"yoao-plugin-{installation_id}"
        c_rc, c_out, _ = _exec_fixed(
            client,
            f"docker inspect --format '{{{{.Id}}}}|{{{{.State.Running}}}}' {shlex.quote(cname)}",
            timeout=15,
        )
        if c_rc == 0 and "|" in c_out.strip():
            cid, running = c_out.strip().split("|", 1)
            existing_container_id = cid.strip() or None
            existing_running = running.strip().lower() == "true"

        if image_ref and _IMAGE_REF_RE.fullmatch(image_ref.strip()):
            img_rc, _, _ = _exec_fixed(
                client,
                f"docker image inspect --format '{{{{.Id}}}}' {shlex.quote(image_ref.strip())}",
                timeout=15,
            )
            remote_has_image = img_rc == 0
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
        existing_container_id=existing_container_id,
        existing_container_running=existing_running,
        remote_has_image=remote_has_image,
        remote_can_pull=remote_can_pull,
    )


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


def ensure_remote_image(
    client: paramiko.SSHClient,
    *,
    image_ref: str,
    facts: RemoteHostFacts,
    local_image_streamer: Callable[
        [str], Iterable[bytes]
    ] = _default_local_image_chunks,
) -> ImageTransferReport:
    cleaned_ref = image_ref.strip()
    if not _IMAGE_REF_RE.fullmatch(cleaned_ref):
        raise SshDeployError(f"无效的容器镜像引用：{image_ref!r}")

    if facts.remote_has_image:
        rc, out, _ = _exec_fixed(
            client,
            f"docker image inspect --format '{{{{.Id}}}}' {shlex.quote(cleaned_ref)}",
            timeout=15,
        )
        return ImageTransferReport(
            strategy="reused_existing",
            ssh_bytes_transferred=0,
            verified_image_id=out.strip() if rc == 0 else None,
        )

    if facts.remote_can_pull:
        rc, _out, err = _exec_fixed(
            client,
            f"docker pull {shlex.quote(cleaned_ref)}",
            timeout=600,
        )
        if rc == 0:
            irc, iout, _ = _exec_fixed(
                client,
                f"docker image inspect --format '{{{{.Id}}}}' {shlex.quote(cleaned_ref)}",
                timeout=15,
            )
            return ImageTransferReport(
                strategy="remote_pull",
                ssh_bytes_transferred=0,
                verified_image_id=iout.strip() if irc == 0 else None,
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
    load_err = stderr.read().decode("utf-8", errors="replace").strip()
    if exit_code != 0:
        raise SshTransferInterruptedError(
            f"远端 docker load 导入镜像失败：{load_err or exit_code}"
        )

    irc, iout, _ = _exec_fixed(
        client,
        f"docker image inspect --format '{{{{.Id}}}}' {shlex.quote(cleaned_ref)}",
        timeout=15,
    )
    if irc != 0 or not iout.strip():
        raise SshDeployError("推送镜像后未能核验远端镜像摘要")
    return ImageTransferReport(
        strategy="ssh_push",
        ssh_bytes_transferred=transferred,
        verified_image_id=iout.strip(),
    )


def deploy_remote_container(
    client: paramiko.SSHClient,
    *,
    installation_id: str,
    image_ref: str,
    host_port: int,
    container_port: int = 8000,
    gpu_uuid: str | None = None,
    auth_token: str | None = None,
    facts: RemoteHostFacts,
) -> dict[str, Any]:
    if not _SAFE_ID_RE.fullmatch(installation_id):
        raise SshDeployError("无效的安装标识")
    cname = f"yoao-plugin-{installation_id}"

    if facts.existing_container_id and facts.existing_container_running:
        return {
            "container_id": facts.existing_container_id,
            "container_name": cname,
            "adopted_existing": True,
        }

    if facts.existing_container_id and not facts.existing_container_running:
        rc, _, err = _exec_fixed(
            client, f"docker start {shlex.quote(cname)}", timeout=30
        )
        if rc != 0:
            raise SshDeployError(f"恢复已有远端容器失败：{err.strip() or rc}")
        return {
            "container_id": facts.existing_container_id,
            "container_name": cname,
            "adopted_existing": True,
        }

    if facts.port_in_use:
        raise SshDeployError(f"远端端口 {host_port} 已被其他进程占用，拒绝启动")

    data_dir = f"$HOME/.local/state/yoao-remote-plugins/{installation_id}/data"
    rc, dir_out, err = _exec_fixed(
        client, f"mkdir -p -m 0700 {data_dir} && realpath {data_dir}", timeout=15
    )
    if rc != 0 or not dir_out.strip():
        raise SshDeployError(f"创建远端数据目录失败：{err.strip() or rc}")
    abs_data_dir = dir_out.strip().splitlines()[-1]

    if auth_token:
        sftp = client.open_sftp()
        try:
            token_path = f"{abs_data_dir}/token"
            with sftp.open(token_path, "wb") as handle:
                handle.write(auth_token.encode("utf-8"))
            sftp.chmod(token_path, 0o600)
        finally:
            sftp.close()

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
        "--label",
        f"io.yoao.plugin.installation={installation_id}",
        "-p",
        f"{int(host_port)}:{int(container_port)}",
        "-e",
        "YOAO_PLUGIN_DATA_DIR=/var/lib/yoao-plugin",
        "-v",
        f"{abs_data_dir}:/var/lib/yoao-plugin",
    ]
    if auth_token:
        run_args.extend(
            ["-e", "YOAO_PLUGIN_AUTH_TOKEN_FILE=/var/lib/yoao-plugin/token"]
        )
    if gpu_uuid:
        if not _GPU_UUID_RE.fullmatch(gpu_uuid):
            raise SshDeployError("无效的远端 GPU UUID")
        run_args.extend(["--gpus", f"device={gpu_uuid}"])
    run_args.append(image_ref.strip())

    run_cmd = " ".join(shlex.quote(arg) for arg in run_args)
    rc, out, err = _exec_fixed(client, run_cmd, timeout=90)
    if rc != 0 or not out.strip():
        raise SshDeployError(f"远端启动容器失败：{err.strip() or rc}")
    return {
        "container_id": out.strip().splitlines()[-1],
        "container_name": cname,
        "adopted_existing": False,
    }


def deploy_remote_uv(
    client: paramiko.SSHClient,
    *,
    installation_id: str,
    package_path: str,
    host_port: int,
    gpu_uuid: str | None = None,
    facts: RemoteHostFacts,
) -> dict[str, Any]:
    if not facts.uv_available:
        raise SshDeployError("远端主机未安装 uv，无法使用独立 uv 环境部署")
    if not _SAFE_ID_RE.fullmatch(installation_id):
        raise SshDeployError("无效的安装标识")
    if not package_path.startswith("/") or ".." in package_path.split("/"):
        raise SshDeployError("远端 uv 插件包路径必须为安全绝对路径")

    state_rel = f"$HOME/.local/state/yoao-remote-plugins/{installation_id}"
    rc, state_out, err = _exec_fixed(
        client, f"mkdir -p -m 0700 {state_rel}/logs && realpath {state_rel}", timeout=15
    )
    if rc != 0 or not state_out.strip():
        raise SshDeployError(f"创建远端状态目录失败：{err.strip() or rc}")
    abs_state = state_out.strip().splitlines()[-1]

    pid_check_rc, pid_out, _ = _exec_fixed(
        client,
        f"test -f {shlex.quote(abs_state + '/pid')} && kill -0 $(cat {shlex.quote(abs_state + '/pid')}) 2>/dev/null && cat {shlex.quote(abs_state + '/pid')}",
        timeout=10,
    )
    if pid_check_rc == 0 and pid_out.strip().isdigit():
        return {"pid": int(pid_out.strip()), "adopted_existing": True}

    if facts.port_in_use:
        raise SshDeployError(f"远端端口 {host_port} 已被其他进程占用，拒绝启动")

    lock_rc, _, _ = _exec_fixed(
        client,
        f"test -f {shlex.quote(package_path + '/uv.lock')} || test -f {shlex.quote(package_path + '/requirements.lock')}",
        timeout=10,
    )
    if lock_rc != 0:
        raise SshDeployError("远端插件包缺少依赖锁文件（uv.lock 或 requirements.lock）")

    venv_dir = f"{abs_state}/venv"
    prep_cmd = (
        f"cd {shlex.quote(package_path)} && "
        f"test -x {shlex.quote(venv_dir + '/bin/python')} || "
        f"(uv venv --no-project {shlex.quote(venv_dir)} && "
        f"(test -f uv.lock && UV_PROJECT_ENVIRONMENT={shlex.quote(venv_dir)} uv sync --frozen --no-dev || "
        f"uv pip install --python {shlex.quote(venv_dir + '/bin/python')} -r requirements.lock))"
    )
    prc, _, perr = _exec_fixed(client, prep_cmd, timeout=600)
    if prc != 0:
        raise SshDeployError(f"远端创建 uv 环境失败：{perr.strip() or prc}")

    cuda_env = (
        f"CUDA_VISIBLE_DEVICES={shlex.quote(gpu_uuid)}"
        if gpu_uuid
        else "CUDA_VISIBLE_DEVICES=''"
    )
    launch_cmd = (
        f"cd {shlex.quote(package_path)} && "
        f"nohup env {cuda_env} YOAO_PLUGIN_PORT={int(host_port)} "
        f"{shlex.quote(venv_dir + '/bin/python')} -m server --host 0.0.0.0 --port {int(host_port)} "
        f"</dev/null >>{shlex.quote(abs_state + '/logs/plugin.log')} 2>&1 & echo $! > {shlex.quote(abs_state + '/pid')} && "
        f"cat {shlex.quote(abs_state + '/pid')}"
    )
    lrc, lout, lerr = _exec_fixed(client, launch_cmd, timeout=30)
    if lrc != 0 or not lout.strip().isdigit():
        raise SshDeployError(f"远端启动 uv 插件进程失败：{lerr.strip() or lrc}")
    return {"pid": int(lout.strip()), "adopted_existing": False}


def manage_remote_instance(
    client: paramiko.SSHClient,
    *,
    installation_id: str,
    runtime_mode: Literal["container", "uv_venv"],
    operation: Literal["logs", "restart", "stop", "uninstall"],
    tail: int = 120,
) -> dict[str, Any]:
    if not _SAFE_ID_RE.fullmatch(installation_id):
        raise SshDeployError("无效的安装标识")
    cname = f"yoao-plugin-{installation_id}"
    if runtime_mode == "container":
        if operation == "logs":
            rc, out, err = _exec_fixed(
                client,
                f"docker logs --tail {int(tail)} {shlex.quote(cname)}",
                timeout=20,
            )
            if rc != 0:
                raise SshDeployError(f"读取远端容器日志失败：{err.strip() or rc}")
            lines = [ln for ln in (out + "\n" + err).splitlines() if ln.strip()]
            return {"operation": "logs", "lines": lines[-tail:]}
        if operation == "restart":
            rc, _, err = _exec_fixed(
                client, f"docker restart {shlex.quote(cname)}", timeout=60
            )
            if rc != 0:
                raise SshDeployError(f"重启远端容器失败：{err.strip() or rc}")
            return {"operation": "restart", "ok": True}
        if operation == "stop":
            rc, _, err = _exec_fixed(
                client, f"docker stop -t 10 {shlex.quote(cname)}", timeout=60
            )
            if rc != 0:
                raise SshDeployError(f"停止远端容器失败：{err.strip() or rc}")
            return {"operation": "stop", "ok": True}
        rc, _, err = _exec_fixed(
            client, f"docker rm -f {shlex.quote(cname)}", timeout=60
        )
        if rc != 0:
            raise SshDeployError(f"卸载远端容器失败：{err.strip() or rc}")
        return {"operation": "uninstall", "ok": True}

    state_rel = f"$HOME/.local/state/yoao-remote-plugins/{installation_id}"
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
    if operation in {"stop", "uninstall"}:
        _exec_fixed(
            client,
            f"test -f {state_rel}/pid && kill -TERM $(cat {state_rel}/pid) 2>/dev/null || true",
            timeout=20,
        )
        if operation == "uninstall":
            _exec_fixed(client, f"rm -rf {state_rel}", timeout=20)
        return {"operation": operation, "ok": True}
    raise SshDeployError(f"远端 uv 实例暂不支持的操作：{operation}")


def _normalize_executor_api_url(api_base_url: str) -> str:
    cleaned = api_base_url.strip().rstrip("/")
    if not (cleaned.startswith("http://") or cleaned.startswith("https://")):
        raise SshDeployError("训练节点访问平台 API 地址须为 http:// 或 https:// URL")
    for suffix in ("/api/v1/internal/training", "/api/v1"):
        if cleaned.endswith(suffix):
            cleaned = cleaned[: -len(suffix)].rstrip("/")
            break
    return f"{cleaned}/api/v1/internal/training"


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
    unit_template_text: str | None = None,
    state_root: str = "/var/lib/yoao-training-executor",
    repo_root: str = "/opt/yoao",
    executor_python: str = "/opt/yoao/apps/training-executor/.venv/bin/python",
    on_slot_installed: Callable[[str, str], None] | None = None,
) -> dict[str, Any]:
    if not _SAFE_ID_RE.fullmatch(node_id):
        raise SshDeployError("无效的训练节点标识")
    preview_count = sum(1 for s in issued_slots if s.get("purpose") == "preview")
    if preview_count > 1:
        raise SshDeployError("单个训练节点最多只能启动一个 CPU 预览监督器")

    executor_api_url = _normalize_executor_api_url(api_base_url)
    env_dir_rel = f"$HOME/.config/yoao-training-slots/{node_id}"
    rc, env_out, err = _exec_fixed(
        client,
        f"mkdir -p -m 0700 {env_dir_rel} $HOME/.config/systemd/user && realpath {env_dir_rel}",
        timeout=15,
    )
    if rc != 0 or not env_out.strip():
        raise SshDeployError(f"创建远端训练节点配置目录失败：{err.strip() or rc}")
    import posixpath

    abs_env_dir = env_out.strip().splitlines()[-1]
    abs_user_systemd_dir = posixpath.join(
        posixpath.dirname(posixpath.dirname(abs_env_dir)), "systemd", "user"
    )

    configured_units: list[str] = []
    skipped_existing: list[str] = []
    installed_units_by_slot: dict[str, str] = {}
    sftp = client.open_sftp()
    try:
        if unit_template_text:
            rendered_unit = (
                unit_template_text.replace("@REPO_ROOT@", repo_root.rstrip("/"))
                .replace("@STATE_ROOT@", state_root.rstrip("/"))
                .replace("@SLOT_ENV_DIR@", abs_env_dir.rstrip("/"))
                .replace("@TRAINING_EXECUTOR_PYTHON@", executor_python)
            )
            unit_path = f"{abs_user_systemd_dir}/yoao-training-executor@.service"
            with sftp.open(unit_path, "wb") as unit_handle:
                unit_handle.write(rendered_unit.encode("utf-8"))
            sftp.chmod(unit_path, 0o644)
            _exec_fixed(client, "systemctl --user daemon-reload", timeout=15)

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
            if not _SAFE_ID_RE.fullmatch(slot_id):
                raise SshDeployError(f"无效的训练槽位标识：{slot_id!r}")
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

    return {
        "node_id": node_id,
        "configured_units": configured_units,
        "skipped_existing": skipped_existing,
        "installed_units_by_slot": installed_units_by_slot,
        "uses_docker_bridge": False,
    }
