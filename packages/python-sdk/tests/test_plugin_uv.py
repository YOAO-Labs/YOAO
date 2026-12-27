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

import pytest

from yoao._plugin_uv import (
    UvEntrypointDriftError,
    UvPluginError,
    UvProcessIdentityMismatch,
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
from yoao_inference_contract.backend_endpoint import BackendTerminalEndpointRequest
from yoao_inference_contract.gpu import (
    GPUInstallationControlRequest,
    GPUProcessLaunchIdentity,
)
from yoao_inference_contract.plugin import (
    PluginActivateRequest,
    PluginManifest,
    PluginProcessLaunchReceipt,
    PluginResourceBinding,
    PreparePluginInstallation,
)


def _write_valid_uv_package(pkg_dir: Path, *, device: str = "cpu") -> Path:
    pkg_dir.mkdir(parents=True, exist_ok=True)
    (pkg_dir / "server.py").write_text("print('ready')\n", encoding="utf-8")
    (pkg_dir / "requirements.lock").write_bytes(b"httpx==0.28.1\n")
    manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "inference",
        "protocol_version": "yoao-inference/v2",
        "plugin_id": "yoao.infer.uvdemo",
        "version": "1.0.0",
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
    assert validated.lockfile_sha256 == hashlib.sha256(b"httpx==0.28.1\n").hexdigest()

    with pytest.raises(UvPluginError, match="受信任的官方插件包"):
        validate_uv_package_source(pkg, source_tier="third_party")

    flat = _write_valid_uv_package(tmp_path / "flat")
    (flat / "manifest.json").write_text(validated.manifest.model_dump_json())
    with pytest.raises(UvPluginError, match="extension.execution_mode"):
        validate_uv_package_source(flat, source_tier="official")

    no_lock = _write_valid_uv_package(tmp_path / "no-lock")
    (no_lock / "requirements.lock").unlink()
    with pytest.raises(UvPluginError, match="锁定依赖文件"):
        validate_uv_package_source(no_lock, source_tier="official")

    shell_pkg = _write_valid_uv_package(tmp_path / "shell-pkg")
    raw = json.loads((shell_pkg / "manifest.json").read_text(encoding="utf-8"))
    raw["entrypoint"] = ["bash", "-c", "id"]
    (shell_pkg / "manifest.json").write_text(json.dumps(raw), encoding="utf-8")
    with pytest.raises(UvPluginError, match="shell"):
        validate_uv_package_source(shell_pkg, source_tier="official")


def _uv_sandbox_available() -> bool:
    if shutil.which("bwrap"):
        return True
    if sys.platform == "darwin":
        from yoao_inference_contract.macos_sandbox import probe_macos_sandbox

        return probe_macos_sandbox()
    return False


def _process_table_available() -> bool:
    return Path("/proc").is_dir() or sys.platform == "darwin"


@pytest.mark.skipif(
    not _uv_sandbox_available(),
    reason="requires Linux bubblewrap (bwrap) or macOS Seatbelt sandbox",
)
@pytest.mark.parametrize("auth_token", ["", "test"])
def test_spawn_uses_selected_package_relative_lockfile(
    tmp_path, monkeypatch, auth_token
):
    pkg = _write_valid_uv_package(tmp_path / "pkg")
    (pkg / "uv.lock").write_bytes(b"selected")
    path = pkg / "manifest.json"
    manifest = json.loads(path.read_text())
    manifest["entrypoint"] = ["python", "server.py", "--host", "0.0.0.0", "--port=1"]
    extension = manifest["extension"]
    extension.update(lockfile="missing.lock", lockfile_sha256="0" * 64)
    path.write_text(json.dumps(manifest))
    with pytest.raises(UvPluginError, match="缺少锁定"):
        validate_uv_package_source(pkg, source_tier="official")
    extension["lockfile"] = "uv.lock"
    path.write_text(json.dumps(manifest))
    with pytest.raises(UvPluginError, match="lockfile_sha256"):
        validate_uv_package_source(pkg, source_tier="official")
    extension["lockfile_sha256"] = hashlib.sha256(b"selected").hexdigest()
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
    monkeypatch.setenv("YOAO_PLUGIN_LOCKFILE", "requirements.lock")
    monkeypatch.setattr(os, "geteuid", lambda: 1000)
    processes = []

    def launch(*args, **kwargs):
        proc = subprocess.Popen(*args, **kwargs)
        processes.append(proc)
        return proc

    spawn_uv_plugin_process(
        installation_id=uuid4(),
        registry_id=uuid4(),
        package_dir=pkg,
        venv_dir=venv,
        state_dir=state,
        entrypoint=validated.manifest.entrypoint,
        lockfile_path=validated.lockfile_path,
        lockfile_sha256=validated.lockfile_sha256,
        entrypoint_sha256=validated.entrypoint_sha256,
        host_port=18105,
        auth_token=auth_token,
        resource=PluginResourceBinding(logical_device="cpu"),
        popen_fn=launch,
    )
    assert processes[0].wait(timeout=5) == 0
    assert (state / "logs/plugin.log").read_text().strip() == "selected"
    assert (state / "data/started").read_text() == "ready"


_VENV_INTERPRETER = Path("Scripts/python.exe" if os.name == "nt" else "bin/python")


def _stage_interpreter(target: Path) -> None:
    executable = target / _VENV_INTERPRETER
    executable.parent.mkdir(parents=True, exist_ok=True)
    executable.touch()


def test_ensure_isolated_venv_skips_rebuild_on_same_lock_and_isolates_failure(
    tmp_path, monkeypatch
):
    pkg = _write_valid_uv_package(tmp_path / "pkg")
    validated = validate_uv_package_source(pkg, source_tier="official")
    venv_dir = tmp_path / "state" / "venv"
    venv_dir.parent.mkdir(parents=True)

    calls: list[list[str]] = []

    def fake_run(cmd, **_kwargs):
        calls.append(list(cmd))
        if cmd[1] == "venv":
            _stage_interpreter(Path(cmd[-1]))
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    py1, rebuilt1 = ensure_isolated_venv(
        venv_dir,
        validated.package_dir,
        validated.lockfile_path,
        validated.lockfile_sha256,
        uv_bin="/usr/bin/uv",
        run_fn=fake_run,
    )
    assert rebuilt1 is True
    assert py1 == venv_dir / _VENV_INTERPRETER
    assert len(calls) == 2

    py2, rebuilt2 = ensure_isolated_venv(
        venv_dir,
        validated.package_dir,
        validated.lockfile_path,
        validated.lockfile_sha256,
        uv_bin="/usr/bin/uv",
        run_fn=fake_run,
    )
    assert rebuilt2 is False
    assert py2 == py1
    assert len(calls) == 2

    def failing_install(cmd, **_kwargs):
        if cmd[1] == "venv":
            _stage_interpreter(Path(cmd[-1]))
            return SimpleNamespace(returncode=0, stdout="", stderr="")
        return SimpleNamespace(returncode=1, stdout="", stderr="hash mismatch in lock")

    with pytest.raises(UvPluginError, match="安装锁定依赖失败"):
        ensure_isolated_venv(
            venv_dir,
            validated.package_dir,
            validated.lockfile_path,
            "f" * 64,
            uv_bin="/usr/bin/uv",
            run_fn=failing_install,
        )
    assert (venv_dir / ".yoao-lock-sha256").read_text(encoding="utf-8").strip() == (
        validated.lockfile_sha256
    )

    from yoao import _plugin_uv as plugin_uv_mod

    monkeypatch.setattr(plugin_uv_mod, "is_unix_root", lambda: True)
    with pytest.raises(UvPluginError, match="非 root"):
        ensure_isolated_venv(
            tmp_path / "state" / "venv-root",
            validated.package_dir,
            validated.lockfile_path,
            validated.lockfile_sha256,
            uv_bin="/usr/bin/uv",
            run_fn=fake_run,
        )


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

    with pytest.raises(UvPluginError, match="不在受控包根目录白名单"):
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


def test_p2b_no_fake_alive_clock_and_interpreter_preference_rebuild(
    tmp_path, monkeypatch
):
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
    monkeypatch.undo()

    pkg = _write_valid_uv_package(tmp_path / "pkg")
    validated = validate_uv_package_source(pkg, source_tier="official")
    venv_dir = tmp_path / "state" / "venv"
    venv_dir.parent.mkdir(parents=True)
    uv_calls: list[list[str]] = []

    def fake_run(cmd, **_kwargs):
        uv_calls.append(list(cmd))
        if cmd[1] == "venv":
            _stage_interpreter(Path(cmd[-1]))
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    _, rebuilt1 = ensure_isolated_venv(
        venv_dir,
        validated.package_dir,
        validated.lockfile_path,
        validated.lockfile_sha256,
        uv_bin="/usr/bin/uv",
        run_fn=fake_run,
    )
    assert rebuilt1 is True
    assert len(uv_calls) == 2

    _, rebuilt2 = ensure_isolated_venv(
        venv_dir,
        validated.package_dir,
        validated.lockfile_path,
        validated.lockfile_sha256,
        uv_bin="/usr/bin/uv",
        run_fn=fake_run,
    )
    assert rebuilt2 is False
    assert len(uv_calls) == 2

    monkeypatch.setattr(sys, "executable", str(tmp_path / "new-runner-python"))
    _, rebuilt3 = ensure_isolated_venv(
        venv_dir,
        validated.package_dir,
        validated.lockfile_path,
        validated.lockfile_sha256,
        uv_bin="/usr/bin/uv",
        run_fn=fake_run,
    )
    assert rebuilt3 is True
    assert len(uv_calls) == 4
    create = uv_calls[2]
    assert create[create.index("--python") + 1] == sys.executable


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
        DownloadStreamResponse,
        PluginArtifactCache,
        TargetMachineSpec,
        UnsupportedTargetError,
    )

    shared_bytes = b"RAPIDOCR-SHARED-DET-WEIGHT" * 512
    shared_sha = hashlib.sha256(shared_bytes).hexdigest()

    def _make_version_pkg(version: str) -> Path:
        pkg = _write_valid_uv_package(tmp_path / f"rapidocr-{version}")
        raw = json.loads((pkg / "manifest.json").read_text(encoding="utf-8"))
        raw["version"] = version
        raw["requires_python"] = ">=3.11,<3.14"
        raw["target_artifacts"] = [
            {
                "os": "linux",
                "arch": "amd64",
                "device": "cpu",
                "execution_mode": "uv_venv",
                "python_version": ">=3.11,<3.14",
                "lockfile": "requirements.lock",
                "entrypoint": ["python", "server.py", "--port", "18105"],
            }
        ]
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

    with pytest.raises(UnsupportedTargetError) as py_err:
        validate_uv_package_source(
            pkg_v1,
            source_tier="official",
            target=TargetMachineSpec(
                os="linux",
                arch="amd64",
                device="cpu",
                python_version="3.10.12",
                execution_mode="uv_venv",
            ),
        )
    assert py_err.value.reason == "unsupported_python_version"

    target_ok = TargetMachineSpec(
        os="linux",
        arch="amd64",
        device="cpu",
        python_version="3.12.4",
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
    from yoao_inference_contract.macos_sandbox import safe_macos_runtime_ro_paths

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
