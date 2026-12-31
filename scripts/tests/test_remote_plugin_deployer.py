from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
from typing import Any

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
OPS_DIR = REPO_ROOT / "scripts/ops"
SDK_DIR = REPO_ROOT / "packages/python-sdk"
REMOTE_RUNNER_FILES = (
    "plugin-deployer-runner.py",
    "yoao_runtime_config.py",
    "yoao_credentials.py",
    "yoao_host.py",
    "plugin_image_recipes.py",
    "plugin_ssh_deployer.py",
    "plugin_source_inspection.py",
    "plugin_data_channel.py",
    "training_data_channel.py",
    "plugin_bundle_exporter.py",
)


def _load_runner_module():
    spec = importlib.util.spec_from_file_location(
        "plugin_deployer_runner_test_mod",
        OPS_DIR / "plugin-deployer-runner.py",
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_cold_heartbeat_reports_only_local_container_reboot_evidence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from types import SimpleNamespace
    from uuid import uuid4

    import httpx

    mod = _load_runner_module()
    from yoao.container_runtime import ContainerStateInfo, LocalDockerRuntime
    from yoao.errors import SDKError

    previous_boot = str(uuid4())
    current_boot = str(uuid4())
    node_id = str(uuid4())
    local_id = str(uuid4())
    stopped_id = str(uuid4())
    for inst_id, cid, mode in (
        (local_id, "a" * 64, "local"),
        (str(uuid4()), "b" * 64, "ssh"),
        (str(uuid4()), "c" * 64, "local"),
        (stopped_id, "d" * 64, "local"),
    ):
        state = tmp_path / inst_id
        state.mkdir(mode=0o700)
        (state / "receipt.json").write_text(
            json.dumps(
                {
                    "installation_id": inst_id,
                    "delivery_mode": mode,
                    "host_boot_id": previous_boot,
                    "launch": {"container_id": cid},
                }
            )
        )

    def inspect_container(self, *, container_id):
        if container_id == "c" * 64:
            raise SDKError("Docker inspection failed")
        if container_id == "d" * 64:
            return SimpleNamespace(
                container_id=container_id,
                image_id=None,
                state=ContainerStateInfo(
                    running=False,
                    restarting=False,
                    paused=False,
                    dead=False,
                    started_at="2026-12-21T10:00:00Z",
                    finished_at="2026-12-21T10:01:00Z",
                ),
            )
        return None

    def inspect_pids(cmd, *, timeout, **kwargs):
        assert cmd[:4] == ["docker", "--context", "default", "inspect"]
        raise subprocess.TimeoutExpired(cmd, timeout)

    monkeypatch.setattr(LocalDockerRuntime, "inspect_container", inspect_container)
    monkeypatch.setattr(subprocess, "run", inspect_pids)
    requests: list[httpx.Request] = []

    def accept(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"ok": True})

    url = "http://127.0.0.1:8000"
    with httpx.Client(base_url=url, transport=httpx.MockTransport(accept)) as client:
        runner = mod.PluginDeployerRunner(
            deployment="gpu-host",
            node_id=node_id,
            api_url=url,
            state_root=tmp_path,
            allowed_image_hosts=["ghcr.io"],
            docker_network="yoao-plugins",
            allowed_ports=[18100],
            transport=mod.HttpApiJobTransport(url, "n" * 48, http_client=client),
            docker_prober=lambda: True,
            port_prober=lambda _: [],
            catalog_prober=lambda _: [],
            registry_info_prober=lambda: [],
            host_boot_id_provider=lambda: current_boot,
        )
        runner.write_heartbeat(recover=True)

    body = json.loads(requests[0].content)
    assert body["node_id"] == node_id
    assert body["runner_session_id"] == body["runner_id"]
    assert body["recover"] is True
    observed = {item["installation_id"]: item for item in body["observed_containers"]}
    assert observed.keys() == {local_id, stopped_id}
    assert observed[stopped_id]["status"] == "exited"
    assert observed[stopped_id]["has_live_pids"] is True
    observation = observed[local_id]
    assert observation["status"] == "missing"
    assert observation["recorded_host_boot_id"] == previous_boot
    assert observation["current_host_boot_id"] == current_boot
    assert observation["host_boot_changed"] is True


def test_poll_once_skips_bundle_export_when_app_package_absent(tmp_path: Path) -> None:
    install_dir = tmp_path / "standalone"
    install_dir.mkdir()
    for name in REMOTE_RUNNER_FILES:
        shutil.copy2(OPS_DIR / name, install_dir / name)

    probe = f"""
import importlib.abc, importlib.util, json, pathlib, sys

class _HideApp(importlib.abc.MetaPathFinder):
    def __init__(self, orig):
        self._orig = orig
    def find_spec(self, fullname, path, target=None):
        if fullname == "app" or fullname.startswith("app."):
            return None
        for finder in self._orig:
            if hasattr(finder, "find_spec"):
                spec = finder.find_spec(fullname, path, target)
                if spec is not None:
                    return spec
        return None

sys.meta_path[:] = [_HideApp(list(sys.meta_path))]
sys.path = [str(pathlib.Path({str(install_dir)!r})), str(pathlib.Path({str(SDK_DIR / "src")!r}))] + [
    p for p in sys.path if p != str(pathlib.Path({str(REPO_ROOT / "apps/api")!r})) and p != str(pathlib.Path({str(OPS_DIR)!r}))
]
spec = importlib.util.spec_from_file_location(
    "standalone_runner", pathlib.Path({str(install_dir / "plugin-deployer-runner.py")!r})
)
mod = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)

class FakeHttpTransport:
    transport_kind = "http"
    def report_heartbeat(self, payload, *, recover=False, acknowledge_jobs=()):
        return {{"ok": True}}
    def claim_next_job(self, *, deployment, runner_id):
        return None
    def list_pending_inspection_jobs(self, *, deployment):
        return []

runner = mod.PluginDeployerRunner(
    deployment="remote-node",
    api_url="http://127.0.0.1:8000",
    state_root=pathlib.Path({str(tmp_path / "state")!r}),
    allowed_image_hosts=["127.0.0.1:5050"],
    docker_network="yoao-plugins",
    allowed_ports=[18100],
    transport=FakeHttpTransport(),
    docker_prober=lambda: False,
    uv_prober=lambda: True,
    port_prober=lambda _: [],
)
first = runner.poll_once()
second = runner.poll_once()
print(json.dumps({{"first": first, "second": second}}))
"""
    env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    proc = subprocess.run(
        [sys.executable, "-c", probe],
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert "No module named 'app'" not in proc.stderr
    assert proc.stdout.strip().endswith('{"first": null, "second": null}')


def test_poll_once_propagates_unrelated_module_not_found(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mod = _load_runner_module()

    class FakeHttpTransport:
        transport_kind = "http"

        def report_heartbeat(self, payload, *, recover=False, acknowledge_jobs=()):
            return {"ok": True}

        def claim_next_job(self, *, deployment, runner_id):
            return None

        def list_pending_inspection_jobs(self, *, deployment):
            return []

    runner = mod.PluginDeployerRunner(
        deployment="remote-node",
        api_url="http://127.0.0.1:8000",
        state_root=tmp_path / "state",
        allowed_image_hosts=["127.0.0.1:5050"],
        docker_network="yoao-plugins",
        allowed_ports=[18100],
        transport=FakeHttpTransport(),
        docker_prober=lambda: False,
        uv_prober=lambda: True,
        port_prober=lambda _: [],
    )

    real_import = __import__

    def fake_import(name, globals=None, locals=None, fromlist=(), level=0):
        if name == "plugin_bundle_exporter":
            raise ModuleNotFoundError(
                "No module named 'missing_dep'", name="missing_dep"
            )
        return real_import(name, globals, locals, fromlist, level)

    monkeypatch.setattr("builtins.__import__", fake_import)
    with pytest.raises(ModuleNotFoundError, match="missing_dep"):
        runner.poll_once()


@pytest.mark.skipif(sys.platform != "linux", reason="Linux systemd bootstrap")
def test_bootstrapped_runner_preflight_without_api_package(tmp_path: Path) -> None:
    source = tmp_path / "standalone" / "ops"
    manifest = "app/assembly/runtime_manifest.py"
    (source / manifest).parent.mkdir(parents=True)
    shutil.copy2(REPO_ROOT / "apps/api" / manifest, source / manifest)
    for name in (*REMOTE_RUNNER_FILES, "bootstrap-remote-deployer.sh"):
        shutil.copy2(OPS_DIR / name, source / name)

    install_dir = tmp_path / "install"
    bin_dir = install_dir / "venv/bin"
    bin_dir.mkdir(parents=True)
    python = bin_dir / "python"
    python.write_text(f'#!/bin/sh\nexec {shlex.quote(sys.executable)} "$@"\n')
    python.chmod(0o755)
    uv = bin_dir / "uv"
    uv.write_text(
        """#!/bin/sh
echo "$UV_DEFAULT_INDEX $*" >> "$HOME/uv-attempts"
if [ "$UV_DEFAULT_INDEX" != "https://pypi.org/simple" ]; then
    echo "Failed to fetch: $UV_DEFAULT_INDEX/yoao-sdk/" >&2
    exit 1
fi
"""
    )
    uv.chmod(0o755)
    for tool in ("docker", "systemctl", "loginctl", "nvidia-smi"):
        (bin_dir / tool).symlink_to("/bin/true")
    token = tmp_path / "token"
    token.write_text("test-credential-for-remote-runner", encoding="utf-8")
    env = {
        "HOME": str(tmp_path),
        "USER": "runner",
        "PATH": f"{bin_dir}:{os.defpath}",
    }
    args = [
        "--deployment-name",
        "gpu-node-1",
        "--api-url",
        "http://127.0.0.1:8000",
        "--endpoint-host",
        "10.0.0.1",
        "--token-file",
        str(token),
        "--allowed-image-hosts",
        "ghcr.io",
    ]
    command = [
        "bash",
        str(source / "bootstrap-remote-deployer.sh"),
        "--install-dir",
        str(install_dir),
        *args,
    ]
    missing = subprocess.run(
        command, cwd=tmp_path, env=env, capture_output=True, text=True, timeout=10
    )
    assert missing.returncode != 0
    assert "requires --sdk-wheel-or-dir" in missing.stderr
    assert not (install_dir / "plugin-deployer-runner.py").exists()
    assert not (tmp_path / ".config/systemd/user/yoao-plugin-deployer.service").exists()

    bootstrap = subprocess.run(
        [*command, "--sdk-wheel-or-dir", str(SDK_DIR)],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert bootstrap.returncode == 0, bootstrap.stderr
    attempts = (tmp_path / "uv-attempts").read_text().splitlines()
    mirror, official = (attempt.split(" ", 1) for attempt in attempts)
    assert mirror[0] == "https://mirrors.tuna.tsinghua.edu.cn/pypi/web/simple"
    assert official[0] == "https://pypi.org/simple"
    assert mirror[1] == official[1]
    assert str(SDK_DIR) in official[1] and "yoao-sdk[protocol]" in official[1]
    assert token.stat().st_mode & 0o777 == 0o600

    probe = f"""
import importlib.machinery, os, runpy, sys
class InstalledAppOnly:
    def find_spec(self, fullname, path, target=None):
        if fullname == "app":
            spec = importlib.machinery.PathFinder.find_spec(fullname, [{str(install_dir)!r}])
            if spec is None:
                raise ModuleNotFoundError("app", name=fullname)
            return spec

sys.meta_path.insert(0, InstalledAppOnly())
sys.path.insert(0, {str(install_dir)!r})
import plugin_image_recipes, plugin_source_inspection, plugin_ssh_deployer, training_data_channel
assert importlib.machinery.PathFinder.find_spec("plugin_bundle_exporter", [{str(install_dir)!r}])
sys.argv.pop(0)
try:
    runpy.run_path(sys.argv[0], run_name="__main__")
finally:
    assert "MIGRATION_DATABASE_URL" not in os.environ
"""
    proc = subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            probe,
            str(install_dir / "plugin-deployer-runner.py"),
            "--preflight-only",
            "--allow-no-docker",
            "--transport",
            "http",
            *args,
        ],
        cwd=tmp_path,
        env={**env, "MIGRATION_DATABASE_URL": "not-for-the-runner"},
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    assert proc.stdout, proc.stderr
    report = json.loads(proc.stdout)
    checks = {item["component"]: item["ok"] for item in report["checks"]}
    assert checks["deployer_token"] and checks["deployer_state_root"], report
    assert set(report["failed_components"]) <= {"runner_non_root", "allowed_ports"}
    assert proc.returncode == (0 if report["ok"] else 1), proc.stderr


def _make_subprocess_ssh_client(
    *,
    env: dict[str, str],
    strip_docker_exec_cid: str | None = None,
    recorded_cmds: list[str] | None = None,
):
    import io

    class _FakeChannel:
        def __init__(self, proc: subprocess.Popen[bytes]) -> None:
            self._proc = proc
            self.closed_write = False

        def shutdown_write(self) -> None:
            self.closed_write = True
            if self._proc.stdin is not None and not self._proc.stdin.closed:
                self._proc.stdin.close()

        def recv_exit_status(self) -> int:
            return int(self._proc.wait(timeout=15))

        def settimeout(self, _timeout: float | None) -> None:
            return None

    class _FakeStream:
        def __init__(self, stream: Any, channel: _FakeChannel) -> None:
            self._stream = stream
            self.channel = channel

        def read(self, size: int = -1) -> bytes:
            return self._stream.read(size)

        def write(self, data: bytes) -> int:
            return self._stream.write(data)

        def flush(self) -> None:
            self._stream.flush()

        def close(self) -> None:
            if not self._stream.closed:
                self._stream.close()

    class _SubprocessSshClient:
        def __init__(self) -> None:
            self.procs: list[subprocess.Popen[bytes]] = []
            self.closed = False

        def exec_command(self, cmd: str, timeout: float = 15.0):
            if recorded_cmds is not None:
                recorded_cmds.append(cmd)
            actual_cmd = cmd
            if strip_docker_exec_cid is not None:
                tokens = shlex.split(cmd)
                assert tokens[:4] == [
                    "docker",
                    "exec",
                    "-i",
                    strip_docker_exec_cid,
                ], tokens[:4]
                actual_cmd = shlex.join(tokens[4:])
            proc = subprocess.Popen(
                ["bash", "-lc", actual_cmd],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
            )
            self.procs.append(proc)
            chan = _FakeChannel(proc)
            assert (
                proc.stdin is not None
                and proc.stdout is not None
                and proc.stderr is not None
            )
            return (
                _FakeStream(proc.stdin, chan),
                _FakeStream(proc.stdout, chan),
                _FakeStream(proc.stderr, chan),
            )

        def close(self) -> None:
            self.closed = True
            for proc in self.procs:
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.kill()

    _ = io
    return _SubprocessSshClient()


def test_install_and_remove_paired_public_key_atomic_and_injection_safe(
    tmp_path: Path,
) -> None:
    sys.path.insert(0, str(OPS_DIR))
    import plugin_ssh_deployer

    fake_home = tmp_path / "home"
    fake_home.mkdir()
    ssh_dir = fake_home / ".ssh"
    ssh_dir.mkdir(mode=0o755)
    auth_keys = ssh_dir / "authorized_keys"
    other_line = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIotherkey user@other"
    auth_keys.write_text(other_line + "\n", encoding="utf-8")

    pwned_marker = tmp_path / "pwned"
    env = {"HOME": str(fake_home), "PATH": os.environ.get("PATH", "")}
    client = _make_subprocess_ssh_client(env=env)
    comment = f"yoao-node-1 '$(touch {pwned_marker})'"
    first_line = (
        f"restrict,port-forwarding ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIfirst {comment}"
    )
    second_line = f"restrict,port-forwarding ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIsecond {comment}"

    try:
        plugin_ssh_deployer.install_paired_public_key(
            client, restricted_line=first_line, key_comment=comment
        )
        assert not pwned_marker.exists()
        assert (ssh_dir.stat().st_mode & 0o777) == 0o700
        assert (auth_keys.stat().st_mode & 0o777) == 0o600
        lines = auth_keys.read_text(encoding="utf-8").splitlines()
        assert lines == [other_line, first_line]

        plugin_ssh_deployer.install_paired_public_key(
            client, restricted_line=second_line, key_comment=comment
        )
        lines = auth_keys.read_text(encoding="utf-8").splitlines()
        assert lines == [other_line, second_line]

        removed = plugin_ssh_deployer.remove_paired_public_key(
            client, key_comment=comment
        )
        assert removed == {"removed": True, "remaining": 0}
        assert auth_keys.read_text(encoding="utf-8").splitlines() == [other_line]

        removed_again = plugin_ssh_deployer.remove_paired_public_key(
            client, key_comment=comment
        )
        assert removed_again == {"removed": False, "remaining": 0}

        with pytest.raises(plugin_ssh_deployer.SshDeployError):
            plugin_ssh_deployer.install_paired_public_key(
                client, restricted_line="line1\nline2", key_comment="yoao-node-1"
            )
    finally:
        client.close()


def test_probe_consumer_presigned_url_host_and_container_namespaces() -> None:
    import hashlib
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import threading

    sys.path.insert(0, str(OPS_DIR))
    import plugin_ssh_deployer

    good_body = b"yoao-presigned-probe-payload-bytes"
    good_sha = hashlib.sha256(good_body).hexdigest()

    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path == "/good":
                self.send_response(200)
                self.send_header("Content-Length", str(len(good_body)))
                self.end_headers()
                self.wfile.write(good_body)
            elif self.path == "/tampered":
                body = b"tampered-bytes"
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            else:
                self.send_response(403)
                self.send_header("Content-Length", "0")
                self.end_headers()

        def log_message(self, _fmt: str, *_args: Any) -> None:
            return None

    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    env = {
        "PATH": os.environ.get("PATH", ""),
        "HTTP_PROXY": "http://127.0.0.1:1",
        "HTTPS_PROXY": "http://127.0.0.1:1",
    }
    cid = "a" * 64
    host_client = _make_subprocess_ssh_client(env=env)
    container_cmds: list[str] = []
    container_client = _make_subprocess_ssh_client(
        env=env, strip_docker_exec_cid=cid, recorded_cmds=container_cmds
    )

    try:
        res_ok = plugin_ssh_deployer.probe_consumer_presigned_url(
            host_client,
            presigned_url=f"http://127.0.0.1:{port}/good",
            expected_sha256=good_sha,
            runtime_mode="uv_venv",
        )
        assert res_ok == {
            "ok": True,
            "namespace": "host",
            "status_code": 200,
            "detail": "ok",
        }

        res_mismatch = plugin_ssh_deployer.probe_consumer_presigned_url(
            host_client,
            presigned_url=f"http://127.0.0.1:{port}/tampered",
            expected_sha256=good_sha,
            runtime_mode="uv_venv",
        )
        assert res_mismatch["ok"] is False
        assert res_mismatch["namespace"] == "host"
        assert res_mismatch["status_code"] == 200
        assert res_mismatch["detail"].startswith("sha256_mismatch:")

        res_403 = plugin_ssh_deployer.probe_consumer_presigned_url(
            host_client,
            presigned_url=f"http://127.0.0.1:{port}/denied",
            expected_sha256=good_sha,
            runtime_mode="uv_venv",
        )
        assert res_403 == {
            "ok": False,
            "namespace": "host",
            "status_code": 403,
            "detail": "http_403",
        }

        res_container_ok = plugin_ssh_deployer.probe_consumer_presigned_url(
            container_client,
            presigned_url=f"http://127.0.0.1:{port}/good",
            expected_sha256=good_sha,
            runtime_mode="container",
            container_id=cid,
        )
        assert res_container_ok == {
            "ok": True,
            "namespace": "container",
            "status_code": 200,
            "detail": "ok",
        }
        assert container_cmds and f"docker exec -i {cid}" in container_cmds[0]

        res_container_403 = plugin_ssh_deployer.probe_consumer_presigned_url(
            container_client,
            presigned_url=f"http://127.0.0.1:{port}/denied",
            expected_sha256=good_sha,
            runtime_mode="container",
            container_id=cid,
        )
        assert res_container_403 == {
            "ok": False,
            "namespace": "container",
            "status_code": 403,
            "detail": "http_403",
        }

        with pytest.raises(plugin_ssh_deployer.SshDeployError):
            plugin_ssh_deployer.probe_consumer_presigned_url(
                container_client,
                presigned_url=f"http://127.0.0.1:{port}/good",
                expected_sha256=good_sha,
                runtime_mode="container",
                container_id="invalid;id",
            )
    finally:
        host_client.close()
        container_client.close()
        server.shutdown()
        server.server_close()


def test_reauth_preflight_removed_from_ssh_deployer() -> None:
    sys.path.insert(0, str(OPS_DIR))
    import plugin_ssh_deployer

    assert "reauth_preflight" not in plugin_ssh_deployer._ALLOWED_REMOTE_OPERATIONS
    with pytest.raises(plugin_ssh_deployer.SshDeployError):
        plugin_ssh_deployer.manage_remote_instance(
            object(),
            installation_id="inst-1",
            runtime_mode="container",
            operation="reauth_preflight",
        )


def test_data_and_training_channel_sessions_ephemeral_port_zero() -> None:
    import hashlib
    import io
    import json
    import socket
    import time

    sys.path.insert(0, str(OPS_DIR))
    from plugin_data_channel import (
        RestrictedSshDataChannelSession,
        UpstreamInputFetchResult,
    )
    from training_data_channel import RestrictedSshTrainingChannelSession

    class _FakeTransport:
        def __init__(self, allocated_port: int) -> None:
            self.allocated_port = allocated_port
            self.active = True
            self.requested: list[tuple[str, int]] = []
            self.cancelled: list[tuple[str, int]] = []

        def is_active(self) -> bool:
            return self.active

        def set_keepalive(self, _interval: int) -> None:
            return None

        def request_port_forward(self, address: str, port: int) -> int:
            self.requested.append((address, port))
            return self.allocated_port

        def cancel_port_forward(self, address: str, port: int) -> None:
            self.cancelled.append((address, port))

        def accept(self, timeout: float = 1.0):
            time.sleep(min(timeout, 0.05))
            return None

    class _HostFakeClient:
        def __init__(self, allocated_port: int) -> None:
            self.transport = _FakeTransport(allocated_port)
            self.probe_stdin_payloads: list[bytes] = []

        def get_transport(self):
            return self.transport

        def exec_command(self, _cmd: str, timeout: float = 15.0):
            buf = io.BytesIO()

            class _Chan:
                def shutdown_write(self_chan) -> None:
                    self.probe_stdin_payloads.append(buf.getvalue())

                def recv_exit_status(self_chan) -> int:
                    return 0

            chan = _Chan()

            class _In:
                channel = chan

                def write(self_in, data: bytes) -> int:
                    return buf.write(data)

                def flush(self_in) -> None:
                    return None

            class _Out:
                channel = chan

                def read(self_out, _size: int = -1) -> bytes:
                    return b"probe-ok"

            return _In(), _Out(), _Out()

        def close(self) -> None:
            self.transport.active = False

    host_client = _HostFakeClient(44123)
    data_session = RestrictedSshDataChannelSession(
        client=host_client,
        channel_epoch=1,
        remote_bind_port=0,
        expires_at_monotonic=time.monotonic() + 30.0,
    )
    data_session.start(
        lambda _tok: UpstreamInputFetchResult(200, "application/octet-stream", b"x"),
        container_id=None,
    )
    assert data_session.bound_port == 44123
    assert host_client.transport.requested == [("127.0.0.1", 0)]
    data_session.probe("probe_token_123456", hashlib.sha256(b"probe-ok").hexdigest())
    probe_args = json.loads(host_client.probe_stdin_payloads[0].decode("utf-8"))
    assert probe_args[0] == 44123
    data_session.stop(reason="test_done")
    assert host_client.transport.cancelled == [("127.0.0.1", 44123)]

    train_client = _HostFakeClient(45234)
    train_session = RestrictedSshTrainingChannelSession(
        client=train_client,
        channel_epoch=1,
        remote_bind_port=0,
        expires_at_monotonic=time.monotonic() + 30.0,
    )
    train_session.start(api_base_url="http://127.0.0.1:8000", slot_purposes={})
    assert train_session.bound_port == 45234
    assert train_client.transport.requested == [("127.0.0.1", 0)]
    train_session.stop(reason="test_done")
    assert train_client.transport.cancelled == [("127.0.0.1", 45234)]

    cid = "b" * 64
    env = {"PATH": os.environ.get("PATH", "")}

    class _ContainerSshClient:
        def __init__(self) -> None:
            self._inner = _make_subprocess_ssh_client(
                env=env, strip_docker_exec_cid=cid
            )
            self._transport = _FakeTransport(0)

        def get_transport(self):
            return self._transport

        def exec_command(self, cmd: str, timeout: float = 15.0):
            stdin, stdout, stderr = self._inner.exec_command(cmd, timeout=timeout)
            stdin.channel.sendall = lambda data: (
                stdin.write(data),
                stdin.flush(),
            )
            return stdin, stdout, stderr

        def close(self) -> None:
            self._transport.active = False
            self._inner.close()

    container_client = _ContainerSshClient()
    container_session = RestrictedSshDataChannelSession(
        client=container_client,
        channel_epoch=2,
        remote_bind_port=0,
        expires_at_monotonic=time.monotonic() + 30.0,
    )
    try:
        container_session.start(
            lambda tok: UpstreamInputFetchResult(
                200, "application/octet-stream", f"granted:{tok}".encode("ascii")
            ),
            container_id=cid,
        )
        assert 1 <= container_session.bound_port <= 65535
        with socket.create_connection(
            ("127.0.0.1", container_session.bound_port), timeout=5.0
        ) as sock:
            sock.sendall(
                b"GET /inference-inputs/valid_token_123456 HTTP/1.1\r\n"
                b"Host: 127.0.0.1\r\n\r\n"
            )
            resp = b""
            while True:
                chunk = sock.recv(4096)
                if not chunk:
                    break
                resp += chunk
        assert resp.startswith(b"HTTP/1.1 200 OK\r\n")
        assert resp.endswith(b"\r\n\r\ngranted:valid_token_123456")
    finally:
        container_session.close(reason="test_done")


def test_host_key_mismatch_exposes_observed_fingerprint_and_runner_reports(
    tmp_path: Path,
) -> None:
    import paramiko

    sys.path.insert(0, str(OPS_DIR))
    import plugin_ssh_deployer

    mod = _load_runner_module()
    key = paramiko.RSAKey.generate(2048)
    observed_fp = plugin_ssh_deployer.compute_host_key_fingerprint(key)
    expected_fp = "SHA256:" + ("A" * 43)
    assert observed_fp != expected_fp

    policy = plugin_ssh_deployer.StrictPinnedHostKeyPolicy(expected_fp)
    with pytest.raises(plugin_ssh_deployer.SshHostKeyMismatchError) as exc_info:
        policy.missing_host_key(paramiko.SSHClient(), "10.0.0.9", key)
    assert exc_info.value.observed_fingerprint == observed_fp
    assert exc_info.value.expected_fingerprint == expected_fp

    posted: list[tuple[str, dict[str, Any]]] = []

    class _FakeTransport:
        transport_kind = "http"

        def post_runner_api(
            self, path: str, body: dict[str, Any], *, timeout: float | None = None
        ) -> dict[str, Any]:
            posted.append((path, dict(body)))
            if path.endswith("/paired-node-credentials"):
                return {
                    "remote_node_id": body["remote_node_id"],
                    "ssh_host": "10.0.0.9",
                    "ssh_port": 22,
                    "ssh_username": "ubuntu",
                    "expected_host_key_fingerprint": expected_fp,
                    "auth_method": "private_key",
                    "ssh_private_key": "PRIVATE-KEY-MATERIAL",
                    "key_generation": 1,
                }
            return {"ok": True}

        def report_heartbeat(self, payload, *, recover=False, acknowledge_jobs=()):
            return {"ok": True}

        def claim_next_job(self, *, deployment, runner_id):
            return None

        def report_progress(self, job, **kwargs):
            job.update({k: v for k, v in kwargs.items() if v is not None})
            return job

        def list_pending_inspection_jobs(self, *, deployment):
            return []

    def _raise_mismatch(**_kwargs):
        raise plugin_ssh_deployer.SshHostKeyMismatchError(
            f"host key changed to {observed_fp}",
            observed_fingerprint=observed_fp,
            expected_fingerprint=expected_fp,
        )

    runner = mod.PluginDeployerRunner(
        deployment="remote-node",
        api_url="http://127.0.0.1:8000",
        api_token="deployer-secret-token",
        state_root=tmp_path / "state",
        allowed_image_hosts=["127.0.0.1:5050"],
        docker_network="yoao-plugins",
        allowed_ports=[18100],
        transport=_FakeTransport(),
        docker_prober=lambda: False,
        uv_prober=lambda: True,
        port_prober=lambda _: [],
        ssh_client_factory=_raise_mismatch,
    )

    job = {
        "id": "job-mismatch-1",
        "action": "probe_inference_return_path",
        "status": "running",
        "phase": "validating",
        "payload": {
            "remote_node_id": "node-abc",
            "presigned_url": "http://127.0.0.1:9000/probe",
            "expected_sha256": "0" * 64,
            "runtime_mode": "uv_venv",
        },
    }
    finished = runner.run_job(job)
    assert finished["status"] == "failed"

    paths = [p for p, _ in posted]
    assert "/api/v1/admin/plugin-deployments/runners/paired-node-credentials" in paths
    assert (
        "/api/v1/admin/plugin-deployments/runners/paired-node-fingerprint-mismatch"
        in paths
    )
    mismatch_body = next(
        b for p, b in posted if p.endswith("/paired-node-fingerprint-mismatch")
    )
    assert mismatch_body == {
        "job_id": "job-mismatch-1",
        "deployment": "remote-node",
        "runner_id": runner.runner_id,
        "remote_node_id": "node-abc",
        "observed_fingerprint": observed_fp,
    }

    ctrl = mod._InstallationControlClient(
        api_url="http://127.0.0.1:8000", api_token="deployer-secret-token"
    )
    with ctrl._client() as http_client:
        assert http_client.headers["X-Plugin-Deployer-Token"] == "deployer-secret-token"
        assert http_client.headers["Authorization"] == "Bearer deployer-secret-token"


def test_runner_open_data_channel_direct_presigned_and_ephemeral_port(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from datetime import UTC, datetime, timedelta
    import json
    import uuid

    sys.path.insert(0, str(OPS_DIR))
    import plugin_ssh_deployer

    mod = _load_runner_module()
    inst_id = str(uuid.uuid4())
    reg_id = str(uuid.uuid4())
    expected_fp = "SHA256:" + ("B" * 43)

    state_root = tmp_path / "state"
    inst_dir = state_root / inst_id
    inst_dir.mkdir(parents=True)
    receipt = {
        "delivery_mode": "ssh",
        "execution_mode": "uv_venv",
        "phase": "active",
        "installation_id": inst_id,
        "registry_id": reg_id,
        "host_port": 18100,
        "ssh_target": {
            "installation_id": inst_id,
            "remote_node_id": "node-paired-1",
            "ssh_host": "10.0.0.10",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": expected_fp,
            "auth_method": "private_key",
            "runtime_mode": "uv_venv",
            "host_port": 18100,
        },
    }
    (inst_dir / "receipt.json").write_text(json.dumps(receipt), encoding="utf-8")

    posted: list[tuple[str, dict[str, Any]]] = []

    class _FakeTransport:
        transport_kind = "http"

        def post_runner_api(
            self, path: str, body: dict[str, Any], *, timeout: float | None = None
        ) -> dict[str, Any]:
            posted.append((path, dict(body)))
            if path.endswith("/paired-node-credentials"):
                return {
                    "remote_node_id": "node-paired-1",
                    "ssh_host": "10.0.0.10",
                    "ssh_port": 22,
                    "ssh_username": "ubuntu",
                    "expected_host_key_fingerprint": expected_fp,
                    "auth_method": "private_key",
                    "ssh_private_key": "PRIVATE-KEY",
                    "key_generation": 2,
                }
            return {"ok": True}

        def report_heartbeat(self, payload, *, recover=False, acknowledge_jobs=()):
            return {"ok": True}

        def claim_next_job(self, *, deployment, runner_id):
            return None

        def report_progress(self, job, **kwargs):
            job.update({k: v for k, v in kwargs.items() if v is not None})
            return job

        def list_pending_inspection_jobs(self, *, deployment):
            return []

    class _DummySshClient:
        def __init__(self) -> None:
            self.closed = False

        def close(self) -> None:
            self.closed = True

    clients_opened: list[_DummySshClient] = []

    def _fake_ssh_factory(**_kwargs):
        c = _DummySshClient()
        clients_opened.append(c)
        return c

    runner = mod.PluginDeployerRunner(
        deployment="remote-node",
        api_url="http://127.0.0.1:8000",
        api_token="runner-token",
        state_root=state_root,
        allowed_image_hosts=["127.0.0.1:5050"],
        docker_network="yoao-plugins",
        allowed_ports=[18100],
        transport=_FakeTransport(),
        docker_prober=lambda: False,
        uv_prober=lambda: True,
        port_prober=lambda _: [],
        ssh_client_factory=_fake_ssh_factory,
    )

    ssh_targets = runner.discover_owned_ssh_targets()
    assert len(ssh_targets) == 1
    assert ssh_targets[0]["remote_node_id"] == "node-paired-1"

    monkeypatch.setattr(
        plugin_ssh_deployer,
        "probe_consumer_presigned_url",
        lambda *_a, **_kw: {
            "ok": True,
            "namespace": "host",
            "status_code": 200,
            "detail": "ok",
        },
    )

    expires_at = (datetime.now(UTC) + timedelta(minutes=5)).isoformat()
    direct_job = {
        "id": "job-direct-1",
        "action": "open_inference_data_channel",
        "status": "running",
        "phase": "preparing",
        "payload": {
            "installation_id": inst_id,
            "registry_id": reg_id,
            "remote_node_id": "node-paired-1",
            "execution_mode": "uv_venv",
            "channel_epoch": 1,
            "expires_at": expires_at,
            "ttl_seconds": 300,
            "presigned_probe_url": "http://10.0.0.1:9000/bucket/probe?sig=1",
            "presigned_probe_sha256": "c" * 64,
        },
    }
    direct_res = runner.run_job(direct_job)
    assert direct_res["status"] == "succeeded"
    assert direct_res["result"]["direct_presigned_verified"] is True
    assert direct_res["result"]["tunnel_opened"] is False
    assert not runner._data_channels
    assert clients_opened[-1].closed is True

    class _FakeSession:
        def __init__(
            self, *, client, channel_epoch, remote_bind_port, expires_at_monotonic
        ):
            self.client = client
            self.channel_epoch = channel_epoch
            self.remote_bind_port = remote_bind_port
            self.bound_port = 0
            self.expires_at_monotonic = expires_at_monotonic
            self.closed = __import__("threading").Event()
            self.close_reason = ""

        @property
        def is_active(self) -> bool:
            return not self.closed.is_set()

        def start(self, _fetcher, *, container_id=None) -> None:
            assert self.remote_bind_port == 0
            self.bound_port = 49152

        def probe(self, _token, _digest, *, container_id=None) -> None:
            assert self.bound_port == 49152

        def close(self, *, reason: str) -> None:
            self.close_reason = reason
            self.closed.set()
            self.client.close()

    import plugin_data_channel

    monkeypatch.setattr(
        plugin_data_channel, "RestrictedSshDataChannelSession", _FakeSession
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "probe_consumer_presigned_url",
        lambda *_a, **_kw: {
            "ok": False,
            "namespace": "host",
            "status_code": None,
            "detail": "connection_refused",
        },
    )

    tunnel_job = {
        "id": "job-tunnel-2",
        "action": "open_inference_data_channel",
        "status": "running",
        "phase": "preparing",
        "payload": {
            "installation_id": inst_id,
            "registry_id": reg_id,
            "remote_node_id": "node-paired-1",
            "execution_mode": "uv_venv",
            "channel_epoch": 2,
            "expires_at": expires_at,
            "ttl_seconds": 300,
            "probe_token": "probe_abcdefghij1234",
            "probe_sha256": "d" * 64,
            "presigned_probe_url": "http://10.0.0.1:9000/bucket/probe?sig=1",
            "presigned_probe_sha256": "c" * 64,
        },
    }
    try:
        tunnel_res = runner.run_job(tunnel_job)
        assert tunnel_res["status"] == "succeeded"
        assert tunnel_res["result"]["remote_bind_port"] == 49152
        channel_posts = [
            b
            for p, b in posted
            if p == "/api/v1/admin/plugin-deployments/runners/channel-state"
            and b.get("state") == "connected"
        ]
        assert channel_posts
        assert channel_posts[-1]["remote_bind_port"] == 49152
    finally:
        runner.close_all_data_channels(reason="test_cleanup")
