from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time
from types import SimpleNamespace
from uuid import uuid4
import zipfile

import pytest

from yoao._plugin_uv import (
    UvEntrypointDriftError,
    UvPluginError,
    UvProcessIdentityMismatch,
    compute_source_tree_sha256,
    ensure_isolated_venv,
    find_process_group_members,
    find_process_tree_members,
    is_pid_alive,
    read_host_boot_id,
    read_proc_start_ticks,
    read_uv_plugin_logs,
    spawn_uv_plugin_process,
    stop_uv_plugin_process,
    uv_process_group_exited,
    validate_uv_package_source,
    verify_entrypoint_unchanged,
    verify_process_identity,
)
from yoao.contracts.inference.backend_endpoint import BackendTerminalEndpointRequest
from yoao.contracts.inference.gpu import (
    GPUInstallationControlRequest,
    GPUProcessLaunchIdentity,
)
from yoao.contracts.inference.plugin import (
    PluginActivateRequest,
    PluginManifest,
    PluginProcessLaunchReceipt,
    PluginResourceBinding,
    PreparePluginInstallation,
)


def _write_valid_uv_package(
    pkg_dir: Path, *, device: str = "cpu", version: str = "1.0.0"
) -> Path:
    pkg_dir.mkdir(parents=True, exist_ok=True)
    (pkg_dir / "server.py").write_text("print('ready')\n", encoding="utf-8")
    (pkg_dir / "pyproject.toml").write_text(
        f'[project]\nname = "demo"\nversion = "{version}"\nrequires-python = ">=3.10"\n'
    )
    (pkg_dir / "uv.lock").write_text(
        'version = 1\nrevision = 3\nrequires-python = ">=3.10"\n\n'
        f'[[package]]\nname = "demo"\nversion = "{version}"\nsource = {{ virtual = "." }}\n'
    )
    manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "inference",
        "protocol_version": "yoao-inference/v2",
        "plugin_id": "yoao.infer.uvdemo",
        "version": version,
        "display_name": "UV Demo",
        "publisher": "YOAO",
        "license": "Apache-2.0",
        "entrypoint": ["python", "server.py", "--port", "18105"],
        "capabilities": ["inference", "ocr"],
        "resource": {
            "memory_mb": 1024,
        },
        "extension": {
            "execution_mode": "uv_venv",
            "runtime_targets": [
                {
                    "os": "linux",
                    "arch": "amd64",
                    "device": device,
                    "execution_mode": "uv_venv",
                    "entrypoint": ["python", "server.py", "--port", "18105"],
                    "gpu_memory_mb": 2048 if device == "cuda" else 0,
                }
            ],
            "models": [
                {
                    "id": "demo-ocr",
                    "task": "ocr",
                    "is_interactive": False,
                    "supported_prompts": ["auto"],
                    "supported_inputs": ["image"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ],
            "pools": {"ocr": {"cap": 1}},
            "compute": {
                "device": device,
                "gpu_memory_mb": 2048 if device == "cuda" else 0,
            },
        },
    }
    (pkg_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return pkg_dir


def test_uv_package_validation_trust_lockfile_and_shell_rejection(tmp_path):
    pkg = _write_valid_uv_package(tmp_path / "pkg")
    validated = validate_uv_package_source(pkg, source_tier="official")
    assert validated.manifest.execution_mode == "uv_venv"
    assert validated.manifest.artifact is None
    assert (
        validated.lockfile_sha256
        == hashlib.sha256((pkg / "uv.lock").read_bytes()).hexdigest()
    )

    with pytest.raises(UvPluginError, match="受信任的官方"):
        validate_uv_package_source(pkg, source_tier="third_party")

    flat = _write_valid_uv_package(tmp_path / "flat")
    (flat / "manifest.json").write_text(validated.manifest.model_dump_json())
    with pytest.raises(UvPluginError, match="extension.execution_mode"):
        validate_uv_package_source(flat, source_tier="official")

    for filename in ("pyproject.toml", "uv.lock"):
        missing = _write_valid_uv_package(tmp_path / f"missing-{filename}")
        (missing / filename).unlink()
        with pytest.raises(UvPluginError, match=filename):
            validate_uv_package_source(missing, source_tier="official")

    shell_pkg = _write_valid_uv_package(tmp_path / "shell-pkg")
    raw = json.loads((shell_pkg / "manifest.json").read_text(encoding="utf-8"))
    raw["extension"]["runtime_targets"][0]["entrypoint"] = ["bash", "-c", "id"]
    (shell_pkg / "manifest.json").write_text(json.dumps(raw), encoding="utf-8")
    with pytest.raises(UvPluginError, match="shell"):
        validate_uv_package_source(shell_pkg, source_tier="official")


def _uv_sandbox_available() -> bool:
    if shutil.which("bwrap"):
        return True
    if sys.platform == "darwin":
        from yoao.contracts.inference.macos_sandbox import probe_macos_sandbox

        return probe_macos_sandbox()
    return False


def _process_table_available() -> bool:
    return Path("/proc").is_dir() or sys.platform == "darwin"


@pytest.mark.skipif(
    not _uv_sandbox_available(),
    reason="requires Linux bubblewrap (bwrap) or macOS Seatbelt sandbox",
)
@pytest.mark.parametrize("auth_token", ["", "test"])
@pytest.mark.parametrize("legacy", [False, True])
def test_spawn_uses_selected_package_relative_lockfile(
    tmp_path, monkeypatch, auth_token, legacy
):
    pkg = _write_valid_uv_package(tmp_path / "pkg")
    path = pkg / "manifest.json"
    manifest = json.loads(path.read_text())
    extension = manifest["extension"]
    extension["runtime_targets"][0]["asset_manifest_sha256"] = "d" * 64
    extension["runtime_targets"][0]["entrypoint"] = [
        "python",
        "server.py",
        "--host",
        "0.0.0.0",
        "--port=1",
    ]
    path.write_text(json.dumps(manifest))
    private = tmp_path / "deployer-runner.cap"
    private.write_text("runner-only")
    monkeypatch.setenv("YOAO_DEPLOYER_CAP_FILE", str(private))
    (pkg / "server.py").write_text(
        "from pathlib import Path\n"
        "import os, socket, sys\n"
        "assert sys.argv[1:] == ['--host', '127.0.0.1', '--port=18105']\n"
        "assert os.environ['YOAO_PLUGIN_EXECUTION_MODE'] == 'uv_venv'\n"
        "assert os.environ['YOAO_PLUGIN_HOST'] == '127.0.0.1'\n"
        "assert os.environ['YOAO_PLUGIN_ASSET_MANIFEST_SHA256'] == 'd' * 64\n"
        "assert os.environ['YOAO_PLUGIN_INSTALLATION_ID']\n"
        "assert 'YOAO_DEPLOYER_CAP_FILE' not in os.environ\n"
        f"priv = Path({str(private)!r})\n"
        "if sys.platform == 'darwin':\n"
        "    try:\n"
        "        priv.read_text()\n"
        "        raise AssertionError('private cap leaked on macOS')\n"
        "    except PermissionError:\n"
        "        pass\n"
        "    try:\n"
        "        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)\n"
        "        s.settimeout(0.5)\n"
        "        s.connect(('1.1.1.1', 80))\n"
        "        raise AssertionError('external network allowed on macOS')\n"
        "    except OSError:\n"
        "        pass\n"
        "else:\n"
        "    assert not priv.exists()\n"
        "assert not Path('/run/docker.sock').exists()\n"
        "Path(os.environ['YOAO_PLUGIN_DATA_DIR'], 'started').write_text('ready')\n"
        "key = os.environ.get('YOAO_PLUGIN_TOKEN_FILE')\n"
        f"assert (Path(key).read_text() if key else '') == {auth_token!r}\n"
        "print(Path(os.environ['YOAO_PLUGIN_LOCKFILE']).read_text())\n"
    )
    validated = validate_uv_package_source(pkg, source_tier="official")
    state = tmp_path / "state"
    venv = state / "venv"
    (venv / "bin").mkdir(parents=True)
    python = Path(sys.executable).resolve()
    if auth_token:
        alias = tmp_path / "uv" / "cpython-current"
        alias.parent.mkdir()
        alias.symlink_to(python.parent.parent, target_is_directory=True)
        python = alias / "bin" / python.name
    (venv / "bin/python").symlink_to(python)
    monkeypatch.setenv("YOAO_PLUGIN_LOCKFILE", "/outside-the-snapshot")
    monkeypatch.setattr(os, "geteuid", lambda: 1000)
    processes = []

    def launch(*args, **kwargs):
        proc = subprocess.Popen(*args, **kwargs)
        processes.append(proc)
        return proc

    lock = validated.lockfile_path
    if legacy:
        lock = lock.rename(pkg / "requirements.lock")
        (venv / ".yoao-lock-sha256").write_text(validated.lockfile_sha256)
    spawn_uv_plugin_process(
        installation_id=uuid4(),
        launch_generation=2 if legacy else 1,
        registry_id=uuid4(),
        package_dir=pkg,
        venv_dir=venv,
        state_dir=state,
        entrypoint=validated.manifest.entrypoint,
        lockfile_path=lock,
        lockfile_sha256=validated.lockfile_sha256,
        entrypoint_sha256=validated.entrypoint_sha256,
        host_port=18105,
        auth_token=auth_token,
        resource=PluginResourceBinding(logical_device="cpu"),
        manifest=validated.manifest,
        popen_fn=launch,
    )
    assert processes[0].wait(timeout=5) == 0
    assert (state / "logs/plugin.log").read_text().strip() == lock.read_text().strip()
    assert (state / "data/started").read_text() == "ready"


_VENV_INTERPRETER = Path("Scripts/python.exe" if os.name == "nt" else "bin/python")


@pytest.mark.skipif(not shutil.which("uv"), reason="requires uv")
def test_ensure_isolated_venv_skips_rebuild_on_same_lock_and_isolates_failure(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(os, "geteuid", lambda: 1000, raising=False)
    pkg = _write_valid_uv_package(tmp_path / "pkg")
    source = validate_uv_package_source(pkg, source_tier="official")
    venv = tmp_path / "state" / "venv"
    args = (venv, pkg, source.lockfile_path, source.lockfile_sha256)

    def install_with_python_alias(cmd, **kwargs):
        result = subprocess.run(cmd, **kwargs)
        if os.name == "posix" and cmd[1] == "sync" and result.returncode == 0:
            python = Path(kwargs["env"]["UV_PROJECT_ENVIRONMENT"]) / _VENV_INTERPRETER
            target = python.resolve(strict=True)
            alias = tmp_path / "cpython-current"
            alias.symlink_to(target.parent.parent, target_is_directory=True)
            home = alias / "bin"
            cfg = python.parent.parent / "pyvenv.cfg"
            settings = cfg.read_text().splitlines()
            cfg.write_text(
                "\n".join(
                    f"home = {home}" if s.startswith("home = ") else s for s in settings
                )
                + "\n"
            )
            python.unlink()
            python.symlink_to(home / target.name)
        return result

    py, rebuilt = ensure_isolated_venv(
        *args, offline=True, run_fn=install_with_python_alias
    )
    if os.name == "posix":
        (tmp_path / "cpython-current").unlink()
        assert (
            f"home = {py.resolve().parent}"
            in (venv / "pyvenv.cfg").read_text().splitlines()
        )
    assert rebuilt
    assert py == venv / _VENV_INTERPRETER
    actual = subprocess.check_output(
        [py, "-I", "-c", "import platform; print(platform.python_version())"], text=True
    ).strip()
    assert (
        json.loads((venv / ".yoao-venv-meta.json").read_text())["pyvenv_version"]
        == actual
    )
    monkeypatch.setattr(sys, "executable", str(tmp_path / "new-runner-python"))
    assert ensure_isolated_venv(*args, uv_bin="nonexistent") == (py, False)

    def failing_install(cmd, **kwargs):
        if cmd[1] == "venv":
            return subprocess.run(cmd, **kwargs)
        return SimpleNamespace(returncode=1, stdout="", stderr="hash mismatch in lock")

    with pytest.raises(UvPluginError, match="hash mismatch in lock"):
        ensure_isolated_venv(*args, run_fn=failing_install, offline=True, device="cuda")
    assert ensure_isolated_venv(*args, uv_bin="nonexistent") == (py, False)

    (pkg / "server.py").write_text("print('updated')\n")
    assert ensure_isolated_venv(*args, offline=True) == (py, True)
    with pytest.raises(UvPluginError, match="SHA-256"):
        ensure_isolated_venv(venv, pkg, source.lockfile_path, "f" * 64, offline=True)
    if os.name == "posix":
        monkeypatch.setattr(os, "geteuid", lambda: 0)
        with pytest.raises(UvPluginError, match="非 root"):
            ensure_isolated_venv(*args, offline=True)


def test_entrypoint_drift_detected(tmp_path):
    pkg = _write_valid_uv_package(tmp_path / "pkg")
    validated = validate_uv_package_source(pkg, source_tier="official")
    verify_entrypoint_unchanged(
        validated.package_dir,
        validated.manifest.entrypoint or [],
        validated.entrypoint_sha256,
    )
    (pkg / "server.py").write_text("print('tampered')\n", encoding="utf-8")
    with pytest.raises(UvEntrypointDriftError, match="漂移"):
        verify_entrypoint_unchanged(
            validated.package_dir,
            validated.manifest.entrypoint or [],
            validated.entrypoint_sha256,
        )


@pytest.mark.skipif(
    not _process_table_available(),
    reason="requires Linux /proc or macOS libproc process table",
)
def test_pid_reuse_protection_and_process_group_cleanup(tmp_path, monkeypatch):
    proc = subprocess.Popen(
        [
            sys.executable,
            "-c",
            (
                "import subprocess, sys, time; "
                "c = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']); "
                "time.sleep(60)"
            ),
        ],
        start_new_session=True,
    )
    try:
        pid = proc.pid
        pgid = os.getpgid(pid)
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            if len(find_process_group_members(pgid)) >= 2:
                break
            time.sleep(0.05)
        start_ticks = read_proc_start_ticks(pid)
        assert start_ticks is not None

        alive, reason = verify_process_identity(
            pid=pid,
            pgid=pgid,
            expected_start_ticks=start_ticks,
            expected_venv_path="",
        )
        assert alive is True and reason == "running"

        with pytest.raises(UvProcessIdentityMismatch, match="pid_reused"):
            stop_uv_plugin_process(
                pid=pid,
                pgid=pgid,
                expected_start_ticks="999999999999",
                expected_venv_path="",
            )
        assert read_proc_start_ticks(pid) == start_ticks

        assert (
            stop_uv_plugin_process(
                pid=pid,
                pgid=pgid,
                expected_start_ticks=start_ticks,
                expected_venv_path="",
                expected_host_boot_id="different-boot-id",
            )
            == "host_rebooted"
        )
        assert read_proc_start_ticks(pid) == start_ticks

        orig_killpg = os.killpg
        monkeypatch.setattr(
            os, "killpg", lambda *_a: (_ for _ in ()).throw(PermissionError("denied"))
        )
        with pytest.raises(UvPluginError, match="权限不足"):
            stop_uv_plugin_process(
                pid=pid,
                pgid=pgid,
                expected_start_ticks=start_ticks,
                expected_venv_path="",
            )
        monkeypatch.setattr(os, "killpg", orig_killpg)

        outcome = stop_uv_plugin_process(
            pid=pid,
            pgid=pgid,
            expected_start_ticks=start_ticks,
            expected_venv_path="",
            timeout=2.0,
        )
        assert outcome in {"stopped", "killed"}
        proc.wait(timeout=3)
        assert find_process_group_members(pgid) == []
    finally:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except OSError:
            pass
        try:
            proc.wait(timeout=2)
        except Exception:
            pass


@pytest.mark.skipif(not read_host_boot_id(), reason="requires Linux host boot identity")
def test_process_exit_requires_absent_leader_and_group_on_same_boot():
    boot = read_host_boot_id()
    with subprocess.Popen(
        [sys.executable, "-c", "import sys; sys.stdin.read()"],
        stdin=subprocess.PIPE,
        start_new_session=True,
    ) as proc:
        launch = PluginProcessLaunchReceipt(
            installation_id=uuid4(),
            registry_id=uuid4(),
            pid=proc.pid,
            pgid=proc.pid,
            start_ticks=read_proc_start_ticks(proc.pid),
            python_executable=sys.executable,
            venv_path=sys.prefix,
            entrypoint=["python", "server.py"],
            lockfile_sha256="a" * 64,
            entrypoint_sha256="b" * 64,
            resource=PluginResourceBinding(logical_device="cpu"),
        )
        assert not uv_process_group_exited(launch, boot)
        proc.communicate(timeout=5)
    assert not uv_process_group_exited(launch, str(uuid4()))
    assert not uv_process_group_exited(launch.model_copy(update={"pgid": None}), boot)
    assert uv_process_group_exited(launch, boot) is (os.name == "posix")


def test_uv_venv_contract_and_redacted_logs(tmp_path):
    pkg = _write_valid_uv_package(tmp_path / "pkg")
    validated = validate_uv_package_source(pkg, source_tier="official")
    inst_id = uuid4()
    prep = PreparePluginInstallation(
        installation_id=inst_id,
        name="uv-demo",
        url="http://127.0.0.1:18105",
        auth_token="a" * 40,
        manifest=validated.manifest,
        resource=PluginResourceBinding(logical_device="cpu"),
    )
    assert prep.manifest.execution_mode == "uv_venv"

    with pytest.raises(ValueError, match="must not declare an OCI artifact"):
        PluginManifest.model_validate(
            {
                **validated.manifest.model_dump(mode="json"),
                "artifact": f"ghcr.io/yoao/uv@sha256:{'a' * 64}",
            }
        )

    proc_receipt = PluginProcessLaunchReceipt(
        installation_id=inst_id,
        registry_id=inst_id,
        pid=12345,
        pgid=12345,
        start_ticks="987654",
        launch_generation=2,
        python_executable="/srv/venv/bin/python",
        venv_path="/srv/venv",
        entrypoint=list(validated.manifest.entrypoint or []),
        lockfile_sha256=validated.lockfile_sha256,
        entrypoint_sha256=validated.entrypoint_sha256,
        resource=PluginResourceBinding(logical_device="cpu"),
    )
    req = PluginActivateRequest(expected_revision=1, process_receipt=proc_receipt)
    assert req.process_receipt is not None
    assert req.receipt is None

    state_dir = tmp_path / "state"
    (state_dir / "logs").mkdir(parents=True)
    (state_dir / "logs" / "plugin.log").write_text(
        "ready\nBearer top-secret-token-value\nAUTH_TOKEN=my-secret-value\n",
        encoding="utf-8",
    )
    lines = read_uv_plugin_logs(state_dir, secret_tokens=["my-secret-value"])
    joined = "\n".join(lines)
    assert "top-secret-token-value" not in joined
    assert "my-secret-value" not in joined
    assert "[REDACTED]" in joined


def test_p2b_controlled_allowed_roots_never_allows_empty_or_outside(tmp_path):
    controlled_root = tmp_path / "controlled-packages"
    controlled_root.mkdir()
    inside_pkg = _write_valid_uv_package(controlled_root / "rapidocr")
    outside_pkg = _write_valid_uv_package(tmp_path / "outside-pkg")

    with pytest.raises(UvPluginError, match="allowed_build_roots"):
        validate_uv_package_source(inside_pkg, source_tier="official", allowed_roots=())

    with pytest.raises(UvPluginError, match="根目录 /"):
        validate_uv_package_source(
            inside_pkg, source_tier="official", allowed_roots=("/",)
        )

    with pytest.raises(UvPluginError, match="不在受控源码根目录白名单"):
        validate_uv_package_source(
            outside_pkg, source_tier="official", allowed_roots=(controlled_root,)
        )

    symlink_escape = controlled_root / "escape-link"
    if os.name == "nt":
        subprocess.run(
            ["cmd.exe", "/d", "/c", "mklink", "/J", symlink_escape, outside_pkg],
            check=True,
        )
    else:
        symlink_escape.symlink_to(outside_pkg)
    with pytest.raises(UvPluginError, match="非符号链接目录"):
        validate_uv_package_source(
            symlink_escape, source_tier="official", allowed_roots=(controlled_root,)
        )

    validated = validate_uv_package_source(
        inside_pkg, source_tier="official", allowed_roots=(controlled_root,)
    )
    assert validated.package_dir == inside_pkg.resolve()


def test_p2b_no_fake_alive_clock(monkeypatch):
    from yoao import _plugin_uv as plugin_uv_mod

    monkeypatch.setattr(
        plugin_uv_mod,
        "_os_process_identity",
        lambda pid: {
            "pid": pid,
            "pgid": None,
            "start_ticks": None,
            "exe_path": None,
            "launch_id": None,
            "alive": True,
        },
    )
    assert read_proc_start_ticks(os.getpid()) is None
    assert is_pid_alive(os.getpid()) is True


@pytest.mark.skipif(
    not _process_table_available(),
    reason="requires Linux /proc or macOS libproc process table",
)
def test_p2b_stale_generation_guard_and_zero_orphan_descendant_reap(tmp_path):
    child_pid_file = tmp_path / "escaped-child.pid"
    proc = subprocess.Popen(
        [
            sys.executable,
            "-c",
            (
                "import os, pathlib, subprocess, sys, time; "
                "c1 = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']); "
                "c2 = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'], start_new_session=True); "
                f"pathlib.Path({str(child_pid_file)!r}).write_text(f'{{c1.pid}},{{c2.pid}}'); "
                "time.sleep(60)"
            ),
        ],
        start_new_session=True,
    )
    escaped_pids: list[int] = []
    try:
        pid = proc.pid
        pgid = os.getpgid(pid)
        deadline = time.monotonic() + 4.0
        while time.monotonic() < deadline:
            if child_pid_file.is_file():
                raw = child_pid_file.read_text(encoding="utf-8").strip()
                if "," in raw:
                    escaped_pids = [int(x) for x in raw.split(",")]
                    break
            time.sleep(0.05)
        assert len(escaped_pids) == 2
        tree_before = find_process_tree_members(pid, pgid)
        for cpid in escaped_pids:
            assert cpid in tree_before

        start_ticks = read_proc_start_ticks(pid)
        with pytest.raises(UvProcessIdentityMismatch, match="stale_generation"):
            stop_uv_plugin_process(
                pid=pid,
                pgid=pgid,
                expected_start_ticks=start_ticks,
                expected_venv_path="",
                expected_launch_generation=1,
                active_launch_generation=2,
            )
        assert is_pid_alive(pid) is True
        for cpid in escaped_pids:
            assert is_pid_alive(cpid) is True

        outcome = stop_uv_plugin_process(
            pid=pid,
            pgid=pgid,
            expected_start_ticks=start_ticks,
            expected_venv_path="",
            expected_launch_generation=2,
            active_launch_generation=2,
            timeout=2.0,
        )
        assert outcome in {"stopped", "killed"}
        proc.wait(timeout=3)
        assert find_process_tree_members(pid, pgid) == []
        for cpid in escaped_pids:
            assert is_pid_alive(cpid) is False
    finally:
        for cpid in escaped_pids:
            try:
                os.kill(cpid, signal.SIGKILL)
            except OSError:
                pass
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except OSError:
            pass
        try:
            proc.wait(timeout=2)
        except Exception:
            pass


def test_p2b_typed_launch_identity_keeps_strict_64_hex_container_id():
    reg_id = uuid4()
    op_id = uuid4()
    with pytest.raises(ValueError):
        GPUInstallationControlRequest(
            registry_id=reg_id,
            resource_id="gpu-0",
            endpoint="http://127.0.0.1:18105",
            boot_id="boot-1",
            operation_id=op_id,
            container_id="proc:12345:987654",
            pool_ids=["ocr"],
        )

    with pytest.raises(ValueError, match="start_ticks"):
        GPUProcessLaunchIdentity(
            pid=123,
            pgid=123,
            start_ticks="alive",
            launch_generation=1,
            python_executable="/srv/venv/bin/python",
            venv_path="/srv/venv",
            entrypoint=["python", "server.py"],
            lockfile_sha256="a" * 64,
            entrypoint_sha256="b" * 64,
        )

    typed_proc = GPUProcessLaunchIdentity(
        pid=123,
        pgid=123,
        start_ticks="987654",
        launch_generation=2,
        python_executable="/srv/venv/bin/python",
        venv_path="/srv/venv",
        entrypoint=["python", "server.py"],
        lockfile_sha256="a" * 64,
        entrypoint_sha256="b" * 64,
    )
    with pytest.raises(ValueError, match="Specify exactly one"):
        GPUInstallationControlRequest(
            registry_id=reg_id,
            resource_id="gpu-0",
            endpoint="http://127.0.0.1:18105",
            boot_id="boot-1",
            operation_id=op_id,
            container_id="a" * 64,
            process_identity=typed_proc,
            pool_ids=["ocr"],
        )

    req = GPUInstallationControlRequest(
        registry_id=reg_id,
        resource_id="gpu-0",
        endpoint="http://127.0.0.1:18105",
        boot_id="boot-1",
        operation_id=op_id,
        process_identity=typed_proc,
        pool_ids=["ocr"],
    )
    native_dict = req.to_native_request_dict()
    assert "container_id" not in native_dict
    assert native_dict["process_identity"]["launch_generation"] == 2

    with pytest.raises(ValueError):
        BackendTerminalEndpointRequest(
            registry_id=reg_id,
            resource_id="gpu-0",
            endpoint="http://127.0.0.1:18105",
            boot_id="boot-1",
            operation_id=op_id,
            container_id="proc:123:987",
            pool_ids=["ocr"],
        )
    term_req = BackendTerminalEndpointRequest(
        registry_id=reg_id,
        resource_id="gpu-0",
        endpoint="http://127.0.0.1:18105",
        boot_id="boot-1",
        operation_id=op_id,
        process_identity=typed_proc,
        pool_ids=["ocr"],
    )
    assert term_req.container_id is None
    assert term_req.process_identity == typed_proc.model_dump(mode="python")


def test_uv_target_matrix_and_shared_weight_reuse_across_versions(tmp_path: Path):
    from yoao._plugin_uv import (
        prepare_uv_package_weights,
        release_uv_package_weights,
    )
    from yoao.plugin_artifact_cache import (
        ArtifactAuthorizationError,
        DownloadStreamResponse,
        PluginArtifactCache,
        TargetMachineSpec,
        UnsupportedTargetError,
    )

    shared_bytes = b"RAPIDOCR-SHARED-DET-WEIGHT" * 512
    shared_sha = hashlib.sha256(shared_bytes).hexdigest()

    def _make_version_pkg(version: str) -> Path:
        pkg = _write_valid_uv_package(tmp_path / f"rapidocr-{version}", version=version)
        raw = json.loads((pkg / "manifest.json").read_text(encoding="utf-8"))
        raw["weights"] = [
            {
                "id": "det.onnx",
                "path": "models/det.onnx",
                "sha256": shared_sha,
                "size_bytes": len(shared_bytes),
                "license": "Apache-2.0",
                "redistributable": True,
                "auth_scope": "public",
                "source_url": "https://weights.example/det.onnx",
            }
        ]
        (pkg / "manifest.json").write_text(json.dumps(raw), encoding="utf-8")
        return pkg

    pkg_v1 = _make_version_pkg("1.0.0")
    pkg_v2 = _make_version_pkg("1.1.0")

    with pytest.raises(UnsupportedTargetError) as arch_err:
        validate_uv_package_source(
            pkg_v1,
            source_tier="official",
            target=TargetMachineSpec(
                os="linux",
                arch="arm64",
                device="cpu",
                python_version="3.12.4",
                execution_mode="uv_venv",
            ),
        )
    assert arch_err.value.error_code == "plugin_target_unsupported"

    target_ok = TargetMachineSpec(
        os="linux",
        arch="amd64",
        device="cpu",
        python_version="3.9.12",
        execution_mode="uv_venv",
    )
    v1 = validate_uv_package_source(pkg_v1, source_tier="official", target=target_ok)
    v2 = validate_uv_package_source(pkg_v2, source_tier="official", target=target_ok)

    downloads = {"count": 0}

    def fake_dl(_url: str, _offset: int) -> DownloadStreamResponse:
        downloads["count"] += 1
        return DownloadStreamResponse(status_code=200, chunks=iter([shared_bytes]))

    cache = PluginArtifactCache(
        tmp_path / "shared-cache", disk_safety_margin_bytes=1024
    )
    m1 = prepare_uv_package_weights(
        v1,
        state_dir=tmp_path / "state-v1",
        owner_ref="rapidocr@1.0.0:inst-1",
        cache=cache,
        downloader=fake_dl,
    )
    restricted_path = pkg_v2 / "manifest.json"
    restricted = json.loads(restricted_path.read_text())
    restricted["weights"][0].update(license="NonCommercial-1.0", redistributable=False)
    restricted_path.write_text(json.dumps(restricted))
    unapproved = validate_uv_package_source(
        pkg_v2, source_tier="official", target=target_ok
    )
    with pytest.raises(ArtifactAuthorizationError, match="尚未获批准"):
        prepare_uv_package_weights(
            unapproved,
            state_dir=tmp_path / "unapproved",
            owner_ref="installation:unapproved",
            cache=cache,
            offline=True,
        )
    assert not (tmp_path / "unapproved" / "data" / "models" / "det.onnx").exists()
    assert cache.ref_count(shared_sha) == 1

    m2 = prepare_uv_package_weights(
        v2,
        state_dir=tmp_path / "state-v2",
        owner_ref="rapidocr@1.1.0:inst-2",
        cache=cache,
        downloader=fake_dl,
    )
    assert downloads["count"] == 1
    assert m1[0].downloaded is True
    assert m2[0].cache_hit is True and m2[0].downloaded is False
    assert (
        tmp_path / "state-v1" / "data" / "models" / "det.onnx"
    ).read_bytes() == shared_bytes
    assert (
        tmp_path / "state-v2" / "data" / "models" / "det.onnx"
    ).read_bytes() == shared_bytes

    report = release_uv_package_weights(cache, owner_ref="rapidocr@1.0.0:inst-1")
    assert shared_sha in report.retained_digests
    assert cache.blob_path(shared_sha).is_file()
    assert cache.ref_count(shared_sha) == 1


def test_verify_process_identity_accepts_framework_python_via_virtual_env(
    tmp_path, monkeypatch
):
    from yoao import _plugin_uv as plugin_uv_mod

    venv = tmp_path / "plugin-venv"
    venv.mkdir()
    monkeypatch.setattr(plugin_uv_mod, "read_host_boot_id", lambda: None)
    monkeypatch.setattr(plugin_uv_mod, "read_proc_start_ticks", lambda _pid: "12345678")
    monkeypatch.setattr(plugin_uv_mod, "is_pid_alive", lambda _pid: True)
    monkeypatch.setattr(
        plugin_uv_mod,
        "read_proc_cmdline",
        lambda _pid: [
            "/opt/homebrew/Cellar/python@3.12/3.12.9/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python",
            "-m",
            "plugin_entry",
        ],
    )
    monkeypatch.setattr(
        plugin_uv_mod,
        "_os_process_env_var",
        lambda _pid, key: str(venv) if key == "VIRTUAL_ENV" else None,
    )
    ok, reason = verify_process_identity(
        pid=os.getpid(),
        pgid=None,
        expected_start_ticks="12345678",
        expected_venv_path=str(venv),
    )
    assert (ok, reason) == (True, "running")

    monkeypatch.setattr(
        plugin_uv_mod,
        "_os_process_env_var",
        lambda _pid, key: (
            str(tmp_path / "other-venv") if key == "VIRTUAL_ENV" else None
        ),
    )
    ok_bad, reason_bad = verify_process_identity(
        pid=os.getpid(),
        pgid=None,
        expected_start_ticks="12345678",
        expected_venv_path=str(venv),
    )
    assert (ok_bad, reason_bad) == (False, "cmdline_mismatch")


def test_safe_macos_runtime_ro_paths_excludes_home_local_and_homebrew_var(tmp_path):
    from yoao.contracts.inference.macos_sandbox import safe_macos_runtime_ro_paths

    fake_home_bin = Path.home() / "bin" / "custom-tool"
    if os.name == "nt":
        with pytest.raises(ValueError, match="Unsafe resolved path"):
            safe_macos_runtime_ro_paths(fake_home_bin)
        return
    ro_home = [str(p) for p in safe_macos_runtime_ro_paths(fake_home_bin)]
    assert str(Path.home().resolve()) not in ro_home

    fake_local_bin = Path.home() / ".local" / "bin" / "custom-tool"
    ro_local = [str(p) for p in safe_macos_runtime_ro_paths(fake_local_bin)]
    assert str((Path.home() / ".local").resolve()) not in ro_local

    brew_py = Path("/opt/homebrew/opt/python@3.12/bin/python3.12")
    ro_brew = [str(p) for p in safe_macos_runtime_ro_paths(brew_py)]
    assert "/opt/homebrew" not in ro_brew
    assert "/opt/homebrew/var" not in ro_brew
    assert "/opt/homebrew/etc" not in ro_brew


def _write_source_uv_plugin(
    root: Path,
    *,
    version: str = "1.0.0",
    lock_version: str = "1.0.0",
    include_uv_target: bool = True,
    weight_model_id: str = "ocr-det",
    include_cpu_extra_in_lock: bool = True,
) -> Path:
    pkg = root / "rapidocr-src"
    pkg.mkdir(parents=True, exist_ok=True)
    (pkg / "main.py").write_text("app = None\n", encoding="utf-8")
    (pkg / "pyproject.toml").write_text(
        f"""[project]
name = "yoao-rapidocr-plugin"
version = "{version}"
requires-python = ">=3.10"
dependencies = ["fastapi>=0.110"]

[project.optional-dependencies]
cpu = ["onnxruntime==1.23.2"]
cuda = ["onnxruntime-gpu==1.23.2"]
""",
        encoding="utf-8",
    )
    opt_block = (
        '[package.optional-dependencies]\ncpu = [{ name = "onnxruntime" }]\n'
        if include_cpu_extra_in_lock
        else ""
    )
    (pkg / "uv.lock").write_text(
        f"""version = 1
requires-python = ">=3.10"

[[package]]
name = "yoao-rapidocr-plugin"
version = "{lock_version}"
source = {{ editable = "." }}
dependencies = [{{ name = "fastapi" }}]
{opt_block}
[[package]]
name = "fastapi"
version = "0.115.0"
source = {{ registry = "https://pypi.org/simple" }}
""",
        encoding="utf-8",
    )
    weight = {
        "id": "det.onnx",
        "path": "models/det.onnx",
        "size_bytes": 1234,
        "sha256": "1" * 64,
        "license": "Apache-2.0",
        "redistributable": True,
        "auth_scope": "public",
        "source_url": "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.9.0/onnx/det.onnx",
    }
    plan = {
        "weights": [weight],
        "selections": [
            {
                "model_id": weight_model_id,
                "variants": {"version": "PP-OCRv5"},
                "asset_free": False,
                "assets": [
                    {
                        "path": weight["path"],
                        "size_bytes": weight["size_bytes"],
                        "sha256": weight["sha256"],
                    }
                ],
            }
        ],
    }
    plan_sha = hashlib.sha256(
        json.dumps(plan, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    runtime_targets = [
        {
            "execution_mode": "container",
            "os": "linux",
            "arch": "amd64",
            "device": "cpu",
            "entrypoint": ["python3", "-m", "uvicorn", "main:app", "--port", "8005"],
            "gpu_memory_mb": 0,
        }
    ]
    if include_uv_target:
        runtime_targets.append(
            {
                "execution_mode": "uv_venv",
                "os": "linux",
                "arch": "amd64",
                "device": "cpu",
                "entrypoint": [
                    "python",
                    "-m",
                    "uvicorn",
                    "main:app",
                    "--host",
                    "0.0.0.0",
                ],
                "gpu_memory_mb": 0,
                "extras": ["cpu"],
                "system_dependencies": ["libglib2.0-0"],
                "asset_manifest_sha256": plan_sha,
            }
        )
    manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "inference",
        "plugin_id": "rapidocr",
        "version": version,
        "display_name": "RapidOCR",
        "publisher": "YOAO Official",
        "license": "Apache-2.0",
        "protocol_version": "yoao-inference/v2",
        "entrypoint": ["python3", "-m", "uvicorn", "main:app", "--port", "8005"],
        "capabilities": ["inference", "ocr"],
        "resource": {"memory_mb": 2048},
        "extension": {
            "execution_mode": "container",
            "models": [
                {
                    "id": "ocr-det",
                    "task": "detect",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image"],
                    "supported_geometric_outputs": ["polygon"],
                }
            ],
            "pools": {"engines": {"cap": 2}},
            "compute": {"device": "cpu", "gpu_memory_mb": 0},
            "asset_manifest_sha256": "2" * 64,
            "allowed_asset_sources": [],
            "managed_model_compatibility": [],
            "runtime_targets": runtime_targets,
            **({"weight_plan": plan} if include_uv_target else {}),
        },
    }
    (pkg / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return pkg


def test_source_manifest_runtime_targets_resolve_and_reject_mismatches(tmp_path):
    from yoao.plugin_artifact_cache import TargetMachineSpec, UnsupportedTargetError
    from yoao.contracts.inference.plugin import parse_inference_manifest

    pkg = _write_source_uv_plugin(tmp_path)
    validated = validate_uv_package_source(
        pkg,
        source_tier="official",
        allowed_roots=[tmp_path],
        target=TargetMachineSpec(
            os="linux",
            arch="amd64",
            device="cpu",
            python_version="3.12.11",
            execution_mode="uv_venv",
        ),
    )
    assert validated.manifest.version == "1.0.0"
    assert validated.manifest.execution_mode == "uv_venv"
    assert validated.manifest.entrypoint == [
        "python",
        "-m",
        "uvicorn",
        "main:app",
        "--host",
        "0.0.0.0",
    ]
    assert validated.manifest.resource.device == "cpu"
    assert validated.manifest.weight_plan is not None
    assert validated.selected_extras == ("cpu",)
    assert validated.system_dependencies == ("libglib2.0-0",)
    assert validated.python_requirement == ">=3.10"

    raw = json.loads((pkg / "manifest.json").read_text(encoding="utf-8"))
    container_manifest = parse_inference_manifest(
        raw, artifact="ghcr.io/yoao-labs/rapidocr@sha256:" + "a" * 64
    )
    assert container_manifest.execution_mode == "container"
    assert container_manifest.version == "1.0.0"

    with pytest.raises(UnsupportedTargetError):
        validate_uv_package_source(
            pkg,
            source_tier="official",
            allowed_roots=[tmp_path],
            target=TargetMachineSpec(
                os="linux",
                arch="amd64",
                device="cuda",
                python_version="3.12.11",
                execution_mode="uv_venv",
            ),
        )

    pkg_no_uv = _write_source_uv_plugin(tmp_path / "no-uv", include_uv_target=False)
    with pytest.raises(UnsupportedTargetError):
        validate_uv_package_source(
            pkg_no_uv,
            source_tier="official",
            allowed_roots=[tmp_path],
            target=TargetMachineSpec(
                os="linux",
                arch="amd64",
                device="cpu",
                python_version="3.12.11",
                execution_mode="uv_venv",
            ),
        )

    pkg_bad_wp = _write_source_uv_plugin(
        tmp_path / "bad-wp", weight_model_id="unknown-model"
    )
    with pytest.raises(UvPluginError, match="weight_plan"):
        validate_uv_package_source(
            pkg_bad_wp,
            source_tier="official",
            allowed_roots=[tmp_path],
            target=TargetMachineSpec(
                os="linux",
                arch="amd64",
                device="cpu",
                python_version="3.12.11",
                execution_mode="uv_venv",
            ),
        )

    pkg_stale = _write_source_uv_plugin(
        tmp_path / "stale-lock", version="1.0.0", lock_version="0.1.0"
    )
    with pytest.raises(UvPluginError, match="uv.lock 已过期"):
        validate_uv_package_source(
            pkg_stale,
            source_tier="official",
            allowed_roots=[tmp_path],
            target=TargetMachineSpec(
                os="linux",
                arch="amd64",
                device="cpu",
                python_version="3.12.11",
                execution_mode="uv_venv",
            ),
        )

    pkg_missing_extra = _write_source_uv_plugin(
        tmp_path / "missing-extra", include_cpu_extra_in_lock=False
    )
    with pytest.raises(UvPluginError, match="uv.lock 已过期"):
        validate_uv_package_source(
            pkg_missing_extra,
            source_tier="official",
            allowed_roots=[tmp_path],
            target=TargetMachineSpec(
                os="linux",
                arch="amd64",
                device="cpu",
                python_version="3.12.11",
                execution_mode="uv_venv",
            ),
        )


def test_local_source_snapshot_isolation_and_digest(tmp_path):
    from yoao._plugin_uv import materialize_local_source_snapshot

    allowed = tmp_path / "allowed"
    src = allowed / "my-plugin"
    src.mkdir(parents=True)
    (src / "main.py").write_text("print('v1')\n", encoding="utf-8")
    (src / ".git").mkdir()
    (src / ".git" / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    (src / "__pycache__").mkdir()
    (src / "__pycache__" / "main.cpython-312.pyc").write_bytes(b"\x00\x01")
    (src / "logs").mkdir()
    (src / "logs" / "run.log").write_text("ignored\n", encoding="utf-8")

    expected_sha = compute_source_tree_sha256(src)
    (src / "logs" / "run.log").write_text("changed\n", encoding="utf-8")
    assert compute_source_tree_sha256(src) == expected_sha

    snapshot_dir = tmp_path / "instances" / "inst-1" / "source"
    materialized, actual_sha = materialize_local_source_snapshot(
        src,
        snapshot_dir,
        allowed_roots=[allowed],
        expected_source_tree_sha256=expected_sha,
    )
    assert materialized == snapshot_dir
    assert actual_sha == expected_sha
    assert not (snapshot_dir / ".git").exists()
    assert not (snapshot_dir / "logs").exists()

    (src / "main.py").write_text("print('v2')\n", encoding="utf-8")
    assert compute_source_tree_sha256(src) != expected_sha
    shutil.rmtree(src)
    assert (snapshot_dir / "main.py").read_text(encoding="utf-8") == "print('v1')\n"
    assert compute_source_tree_sha256(snapshot_dir) == expected_sha

    src2 = allowed / "my-plugin-2"
    src2.mkdir(parents=True)
    (src2 / "main.py").write_text("print('other')\n", encoding="utf-8")
    with pytest.raises(UvPluginError, match="摘要不匹配"):
        materialize_local_source_snapshot(
            src2,
            tmp_path / "instances" / "inst-2" / "source",
            allowed_roots=[allowed],
            expected_source_tree_sha256=expected_sha,
        )


def test_git_source_snapshot_pins_commit_even_when_branch_moves(tmp_path):
    import subprocess as _sp
    from yoao._plugin_uv import (
        GitPluginSource,
        materialize_git_source_snapshot,
        validate_git_source,
    )

    with pytest.raises(UvPluginError, match="不在允许列表"):
        validate_git_source(
            GitPluginSource(
                repo="https://evil.example.com/a/b",
                ref="main",
                subdir="plugins/inference/rapidocr",
                commit_sha="a" * 40,
            ),
            allowed_git_hosts=("github.com",),
        )
    with pytest.raises(UvPluginError, match="凭据"):
        validate_git_source(
            GitPluginSource(
                repo="https://user:pass@github.com/a/b",
                ref="main",
                subdir="plugins/inference/rapidocr",
                commit_sha="a" * 40,
            ),
        )
    with pytest.raises(UvPluginError, match="相对子目录"):
        validate_git_source(
            GitPluginSource(
                repo="YOAO-Labs/YOAO-Plugins",
                ref="main",
                subdir="../escape",
                commit_sha="a" * 40,
            ),
        )

    origin = tmp_path / "origin"
    origin.mkdir()
    git_env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "Test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }
    _sp.run(["git", "init", "-b", "main", str(origin)], check=True, capture_output=True)
    plugin_sub = origin / "plugins" / "inference" / "demo"
    plugin_sub.mkdir(parents=True)
    (plugin_sub / "main.py").write_text("VERSION = 'commit-1'\n", encoding="utf-8")
    _sp.run(["git", "-C", str(origin), "add", "."], check=True, capture_output=True)
    _sp.run(
        ["git", "-C", str(origin), "commit", "-m", "c1"],
        check=True,
        env=git_env,
        capture_output=True,
    )
    commit1 = _sp.check_output(
        ["git", "-C", str(origin), "rev-parse", "HEAD"], text=True
    ).strip()

    (plugin_sub / "main.py").write_text("VERSION = 'commit-2'\n", encoding="utf-8")
    _sp.run(["git", "-C", str(origin), "add", "."], check=True, capture_output=True)
    _sp.run(
        ["git", "-C", str(origin), "commit", "-m", "c2"],
        check=True,
        env=git_env,
        capture_output=True,
    )

    with pytest.raises(UvPluginError, match="https"):
        validate_git_source(
            GitPluginSource(origin.as_uri(), "main", "plugins/inference/demo", commit1)
        )
    with pytest.raises(UvPluginError, match="允许列表"):
        validate_git_source(
            GitPluginSource("demo/repo", "main", "plugins/inference/demo", commit1),
            allowed_git_hosts=(),
        )

    def local_transport(cmd, *, env, **kwargs):
        if cmd[-1] == "https://github.com/demo/repo":
            cmd = [*cmd[:-1], origin.as_uri()]
        return subprocess.run(cmd, env={**env, "GIT_ALLOW_PROTOCOL": "file"}, **kwargs)

    snap_dir = tmp_path / "snap-c1"
    out_dir, tree_sha = materialize_git_source_snapshot(
        GitPluginSource("demo/repo", "main", "plugins/inference/demo", commit1),
        snap_dir,
        run_fn=local_transport,
    )
    assert out_dir == snap_dir
    assert len(tree_sha) == 64
    assert (snap_dir / "main.py").read_text(
        encoding="utf-8"
    ) == "VERSION = 'commit-1'\n"


@pytest.mark.skipif(os.name == "nt", reason="requires executable symlinks")
def test_ensure_isolated_venv_project_sync_extras_and_zero_rebuild_reuse(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(os, "geteuid", lambda: 1000)
    monkeypatch.setenv("UV_DEFAULT_INDEX", "https://host-index.invalid/simple")
    monkeypatch.setenv("DATABASE_URL", "postgresql://secret")
    monkeypatch.setenv("SSH_AUTH_SOCK", "/private/socket")
    pkg = _write_source_uv_plugin(tmp_path)
    lock_path = pkg / "uv.lock"
    lock_sha = hashlib.sha256(lock_path.read_bytes()).hexdigest()
    venv_dir = tmp_path / "inst" / ".venv"
    calls = []

    def fake_run(cmd, *, env, **kwargs):
        calls.append((cmd, env))
        if cmd[1] == "venv":
            python = Path(env["UV_PROJECT_ENVIRONMENT"]) / _VENV_INTERPRETER
            python.parent.mkdir(parents=True)
            python.symlink_to(Path(sys.executable).resolve())
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    def ensure(*, device="cpu", extras=("cpu",)):
        return ensure_isolated_venv(
            venv_dir,
            pkg,
            lock_path,
            lock_sha,
            uv_bin="uv",
            run_fn=fake_run,
            extras=extras,
            device=device,
            source_tree_sha256=compute_source_tree_sha256(pkg),
            uv_cache_dir=tmp_path / "uv-cache",
            pip_index_url="https://mirror.example/simple",
        )

    python, rebuilt = ensure()
    assert rebuilt
    assert python == venv_dir / _VENV_INTERPRETER
    cmd, env = calls[-1]
    assert cmd[1] == "sync"
    assert "--locked" in cmd and "--no-dev" in cmd
    assert cmd[cmd.index("--extra") + 1] == "cpu"
    assert (
        not {"UV_PYTHON", "UV_DEFAULT_INDEX", "SSH_AUTH_SOCK", "DATABASE_URL"}
        & env.keys()
    )
    assert env["UV_CACHE_DIR"] == str(tmp_path / "uv-cache")
    calls.clear()
    assert ensure() == (python, False)
    assert not calls
    assert ensure(extras=()) == (python, True)
    assert ensure(device="cuda", extras=()) == (python, True)
    python.unlink()
    assert ensure(device="cuda", extras=()) == (python, True)


@pytest.mark.parametrize(
    "declaration",
    [
        '[tool.uv.sources]\ndemo = [{path = "../outside"}]',
        '[build-system]\nrequires = ["dep @ file:///outside"]',
        '[build-system]\nbackend-path = ["../outside"]',
        '[tool.uv]\nfind-links = ["file:///outside"]',
        '[tool.uv.workspace]\nmembers = ["../outside/*"]',
        'dependencies = ["dep @ file:///outside"]',
        'dependencies = ["dep @ git+https://github.com/example/repo@main"]',
        'dependencies = ["dep @ git+file:///outside@' + "a" * 40 + '"]',
        'dependencies = ["dep @ git+https://user:token@github.com/team/repo@'
        + "a" * 40
        + '"]',
    ],
)
def test_dependency_sources_must_stay_inside_snapshot(tmp_path, declaration):
    pkg = _write_valid_uv_package(tmp_path / "pkg")
    with (pkg / "pyproject.toml").open("a") as project:
        project.write(declaration + "\n")
    with pytest.raises(UvPluginError):
        validate_uv_package_source(pkg, source_tier="official")


def test_cpu_target_cannot_select_cuda_extra(tmp_path):
    pkg = _write_source_uv_plugin(tmp_path)
    path = pkg / "manifest.json"
    manifest = json.loads(path.read_text())
    manifest["extension"]["runtime_targets"][1]["extras"] = ["cuda"]
    path.write_text(json.dumps(manifest))
    with pytest.raises(UvPluginError, match="目标设备 cpu"):
        validate_uv_package_source(pkg, source_tier="official")


@pytest.mark.skipif(os.name == "nt", reason="requires symlinks")
def test_dependency_sources_reject_symlink_ancestors(tmp_path):
    pkg = _write_valid_uv_package(tmp_path / "pkg")
    (pkg / "vendor").symlink_to(tmp_path, target_is_directory=True)
    with (pkg / "pyproject.toml").open("a") as project:
        project.write('[tool.uv.sources]\ndemo = {path = "vendor/lib"}\n')
    with pytest.raises(UvPluginError, match="符号链接"):
        validate_uv_package_source(pkg, source_tier="official")


def _tiny_wheel_project(tmp_path):
    pkg = _write_valid_uv_package(tmp_path / "pkg")
    wheels = tmp_path / "wheels"
    wheels.mkdir()
    version = ".".join(map(str, sys.version_info[:3]))
    (wheels / "metadata.json").write_text(
        json.dumps({"target_python_version": version})
    )
    wheel = wheels / "tinyexample-1.0.0-py3-none-any.whl"
    info = "tinyexample-1.0.0.dist-info"
    with zipfile.ZipFile(wheel, "w") as archive:
        archive.writestr("tinyexample.py", "answer = 42\n")
        archive.writestr(
            f"{info}/METADATA",
            "Metadata-Version: 2.1\nName: tinyexample\nVersion: 1.0.0\n",
        )
        archive.writestr(
            f"{info}/WHEEL",
            "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
        )
        archive.writestr(
            f"{info}/RECORD",
            f"tinyexample.py,,\n{info}/METADATA,,\n{info}/WHEEL,,\n{info}/RECORD,,\n",
        )
    wheel_hash = hashlib.sha256(wheel.read_bytes()).hexdigest()
    project = pkg / "pyproject.toml"
    lock = pkg / "uv.lock"
    with project.open("a") as stream:
        stream.write('dependencies = ["tinyexample==1.0.0"]\n')
    with lock.open("a") as stream:
        stream.write(
            'dependencies = [{ name = "tinyexample" }]\n'
            '[package.metadata]\nrequires-dist = [{ name = "tinyexample", specifier = "==1.0.0" }]\n'
            '[[package]]\nname = "tinyexample"\nversion = "1.0.0"\n'
            'source = { registry = "https://pypi.org/simple" }\n'
            f'wheels = [{{ url = "https://files.pythonhosted.org/{wheel.name}", hash = "sha256:{wheel_hash}" }}]\n'
        )
    return pkg, wheel


@pytest.mark.skipif(not shutil.which("uv"), reason="requires uv")
def test_native_uv_imports_locked_wheel_cold_and_rejects_constraint_drift(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(os, "geteuid", lambda: 1000, raising=False)
    pkg, wheel = _tiny_wheel_project(tmp_path)
    project, lock = pkg / "pyproject.toml", pkg / "uv.lock"
    args = (tmp_path / "venv", pkg, lock, hashlib.sha256(lock.read_bytes()).hexdigest())
    options = dict(
        offline=True, uv_cache_dir=tmp_path / "empty-cache", wheels_dir=wheel.parent
    )
    python, rebuilt = ensure_isolated_venv(*args, **options)
    assert rebuilt
    assert (
        subprocess.check_output(
            [python, "-I", "-c", "import tinyexample; print(tinyexample.answer)"],
            text=True,
        ).strip()
        == "42"
    )
    project.write_text(project.read_text().replace("tinyexample==", "tinyexample>="))
    with pytest.raises(UvPluginError):
        ensure_isolated_venv(*args, **options)
    assert hashlib.sha256(lock.read_bytes()).hexdigest() == args[-1]


def test_public_mirror_policy_keeps_private_sources_and_operator_overrides(monkeypatch):
    from yoao._plugin_uv_source import wheel_download_urls

    for key in ("YOAO_PIP_INDEX_URL", "PIP_INDEX_URL", "YOAO_AUTO_PIP_MIRROR"):
        monkeypatch.delenv(key, raising=False)
    cuda = "/whl/cu128/torch-2.7.1%2Bcu128-cp312-cp312-linux_x86_64.whl"
    for origin in ("download.pytorch.org", "download-r2.pytorch.org"):
        url = "https://" + origin + cuda
        assert wheel_download_urls(url) == (
            "https://mirror.nju.edu.cn/pytorch" + cuda,
            url,
        )
    pypi = "https://files.pythonhosted.org/packages/ab/demo.whl"
    assert wheel_download_urls(pypi) == (
        "https://mirrors.tuna.tsinghua.edu.cn/pypi/web/packages/ab/demo.whl",
        pypi,
    )
    for private in (pypi + "?signature=private", "https://internal.example" + cuda):
        assert wheel_download_urls(private) == (private,)
    monkeypatch.setenv("YOAO_PIP_INDEX_URL", "https://internal.example/simple")
    assert wheel_download_urls(pypi) == (pypi,)
    monkeypatch.delenv("YOAO_PIP_INDEX_URL")
    monkeypatch.setenv("YOAO_AUTO_PIP_MIRROR", "0")
    assert wheel_download_urls(url) == (url,)


@pytest.mark.skipif(
    not shutil.which("uv") or not shutil.which("openssl"),
    reason="requires uv and openssl",
)
@pytest.mark.parametrize(
    "scenario", ["hit", "missing", "corrupt", "both_corrupt", "disabled"]
)
def test_uv_mirror_fallback_obeys_locked_digest(tmp_path, monkeypatch, scenario):
    from http.server import BaseHTTPRequestHandler, HTTPServer
    import ssl
    from threading import Thread

    from yoao import _plugin_uv_source as source

    monkeypatch.setattr(os, "geteuid", lambda: 1000, raising=False)
    for key in ("YOAO_PIP_INDEX_URL", "PIP_INDEX_URL", "YOAO_AUTO_PIP_MIRROR"):
        monkeypatch.delenv(key, raising=False)
    if scenario == "disabled":
        monkeypatch.setenv("YOAO_AUTO_PIP_MIRROR", "0")
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    pkg, wheel = _tiny_wheel_project(tmp_path)
    tampered = tmp_path / wheel.name
    shutil.copyfile(wheel, tampered)
    with zipfile.ZipFile(tampered, "a") as archive:
        archive.writestr("unexpected.py", "answer = 0\n")
    requests = []

    class Server(BaseHTTPRequestHandler):
        def do_GET(self):
            site = self.path.split("/")[1]
            requests.append(site)
            if site == "mirror" and scenario == "missing":
                self.send_error(404)
                return
            data = wheel.read_bytes()
            if scenario == "both_corrupt" or (
                site == "mirror" and scenario == "corrupt"
            ):
                data = tampered.read_bytes()
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    ca, cert = tmp_path / "ca.crt", tmp_path / "tls.crt"
    for name, args in (
        ("ca", ["-addext", "basicConstraints=critical,CA:TRUE"]),
        (
            "tls",
            [
                "-CA",
                str(ca),
                "-CAkey",
                str(tmp_path / "ca.key"),
                "-addext",
                "subjectAltName=IP:127.0.0.1",
                "-addext",
                "basicConstraints=critical,CA:FALSE",
            ],
        ),
    ):
        subprocess.run(
            [
                "openssl",
                "req",
                "-new",
                "-x509",
                "-nodes",
                "-newkey",
                "ec",
                "-pkeyopt",
                "ec_paramgen_curve:P-256",
                "-days",
                "1",
                "-subj",
                f"/CN={name}",
                "-out",
                f"{name}.crt",
                "-keyout",
                f"{name}.key",
                *args,
            ],
            cwd=tmp_path,
            check=True,
            capture_output=True,
        )
    monkeypatch.setenv("SSL_CERT_FILE", str(ca))
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, tmp_path / "tls.key")
    with HTTPServer(("127.0.0.1", 0), Server) as server:
        server.socket = context.wrap_socket(server.socket, server_side=True)
        base = f"https://127.0.0.1:{server.server_port}"
        lock = pkg / "uv.lock"
        lock.write_text(
            lock.read_text().replace(
                "https://files.pythonhosted.org", base + "/official"
            )
        )
        monkeypatch.setattr(
            source, "_wheel_mirror", lambda url: url.replace("/official/", "/mirror/")
        )
        args = (
            tmp_path / "venv",
            pkg,
            lock,
            hashlib.sha256(lock.read_bytes()).hexdigest(),
        )
        thread = Thread(target=server.serve_forever, args=(0.01,))
        thread.start()
        try:
            if scenario == "both_corrupt":
                with pytest.raises(UvPluginError, match="(?i)hash"):
                    ensure_isolated_venv(*args, uv_cache_dir=tmp_path / "cache")
                assert not args[0].exists()
            else:
                python, _ = ensure_isolated_venv(*args, uv_cache_dir=tmp_path / "cache")
                assert (
                    subprocess.check_output(
                        [
                            python,
                            "-I",
                            "-c",
                            "import tinyexample; print(tinyexample.answer)",
                        ],
                        text=True,
                    ).strip()
                    == "42"
                )
        finally:
            server.shutdown()
            thread.join()
    assert hashlib.sha256(lock.read_bytes()).hexdigest() == args[-1]
    if scenario == "hit":
        assert requests == ["mirror"]
    elif scenario == "disabled":
        assert requests == ["official"]
    else:
        assert requests == ["mirror", "official"]
