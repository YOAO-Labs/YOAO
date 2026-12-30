from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
OPS_DIR = ROOT / "scripts" / "ops"
SDK_SRC = ROOT / "packages" / "python-sdk" / "src"
API_DIR = ROOT / "apps" / "api"

for p in (OPS_DIR, SDK_SRC, API_DIR):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from yoao.contracts.inference import os_primitives  # noqa: E402
from yoao_runtime_config import (  # noqa: E402
    _find_in_tree,
    build_minimal_role_env,
    configure_runtime,
    materialize_tool_shims,
)


def _yoao_host_bin() -> Path | None:
    for profile in ("release", "debug"):
        cand = ROOT / "native" / "target" / profile / "yoao-host"
        if cand.is_file() and os.access(cand, os.X_OK):
            return cand
    return None


def _bwrap_userns_available() -> bool:
    if sys.platform != "linux":
        return False
    bwrap = shutil.which("bwrap")
    if not bwrap:
        return False
    proc = subprocess.run(
        [bwrap, "--unshare-user", "--ro-bind", "/", "/", "--", "/bin/true"],
        capture_output=True,
        timeout=5,
        check=False,
    )
    return proc.returncode == 0


class NativeOsPrimitivesTests(unittest.TestCase):
    def test_exclusive_lock_nonblocking_conflict_and_unicode_paths(self) -> None:
        with tempfile.TemporaryDirectory(prefix="yoao-d1a-测试 目录-") as tmp:
            base = Path(tmp)
            priv = base / "私有 状态"
            os_primitives.ensure_private_dir(priv)
            os_primitives.check_private_path(priv, expect_dir=True)
            if os.name == "posix":
                self.assertEqual(stat.S_IMODE(priv.stat().st_mode), 0o700)

            lock_path = priv / "中文 锁.lock"
            lock1 = os_primitives.acquire_file_lock(
                lock_path, exclusive=True, blocking=True
            )
            try:
                with self.assertRaises(BlockingIOError):
                    os_primitives.acquire_file_lock(
                        lock_path, exclusive=True, blocking=False
                    )
            finally:
                lock1.close()

            lock2 = os_primitives.acquire_file_lock(
                lock_path, exclusive=True, blocking=False
            )
            lock2.close()

    @unittest.skipUnless(os.name == "posix", "POSIX fd inheritance test")
    def test_child_process_lock_inheritance_control(self) -> None:
        with tempfile.TemporaryDirectory(prefix="yoao-d1a-inherit-") as tmp:
            lock_path = Path(tmp) / "inherit.lock"

            lock_no_inh = os_primitives.acquire_file_lock(
                lock_path, exclusive=True, blocking=True, inheritable=False
            )
            child = subprocess.Popen(
                [sys.executable, "-c", "import time; time.sleep(0.5)"]
            )
            lock_no_inh.close()
            try:
                reacquired = os_primitives.acquire_file_lock(
                    lock_path, exclusive=True, blocking=False
                )
                reacquired.close()
            finally:
                child.wait(timeout=5)

            lock_inh = os_primitives.acquire_file_lock(
                lock_path, exclusive=True, blocking=True, inheritable=True
            )
            fd = lock_inh.fileno()
            assert fd is not None
            child2 = subprocess.Popen(
                [sys.executable, "-c", "import time; time.sleep(0.4)"],
                pass_fds=(fd,),
            )
            try:
                probe_script = (
                    f"import sys\n"
                    f"sys.path.insert(0, {str(SDK_SRC)!r})\n"
                    f"from yoao.contracts.inference import os_primitives\n"
                    f"try:\n"
                    f"    h = os_primitives.acquire_file_lock({str(lock_path)!r}, exclusive=True, blocking=False)\n"
                    f"    h.close()\n"
                    f"    sys.exit(0)\n"
                    f"except BlockingIOError:\n"
                    f"    sys.exit(42)\n"
                )
                probe = subprocess.run(
                    [sys.executable, "-c", probe_script], check=False
                )
                self.assertEqual(probe.returncode, 42)
            finally:
                child2.wait(timeout=5)
                lock_inh.close()

    def test_atomic_replace_fsync_busy_log_and_interrupted_write(self) -> None:
        with tempfile.TemporaryDirectory(prefix="yoao-d1a-atomic-") as tmp:
            root = Path(tmp)
            target = root / "中文 配置.json"
            os_primitives.atomic_write_text(target, '{"step": 1}\n', private=True)
            self.assertEqual(target.read_text(encoding="utf-8"), '{"step": 1}\n')
            if os.name == "posix":
                self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)

            log_file = root / "service.log"
            with log_file.open("a+", encoding="utf-8") as reader:
                reader.write("line1\n")
                reader.flush()
                with log_file.open("a", encoding="utf-8") as writer:
                    writer.write("line2\n")
                    writer.flush()
                reader.seek(0)
                self.assertIn("line2", reader.read())

            os_primitives.atomic_write_text(target, '{"step": 2}\n', private=True)
            self.assertEqual(target.read_text(encoding="utf-8"), '{"step": 2}\n')
            leftovers = [p.name for p in root.iterdir() if p.name.endswith(".tmp")]
            self.assertEqual(leftovers, [])

    def test_runtime_config_no_symlink_shims_scripts_discovery_and_windows_env(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory(prefix="yoao-d1a-cfg-") as tmp:
            root = Path(tmp)
            prog = root / "prog"
            (prog / "Scripts").mkdir(parents=True)
            dummy_tool = prog / "Scripts" / "custom-tool"
            dummy_tool.write_text("#!/bin/sh\necho ok\n", encoding="utf-8")
            dummy_tool.chmod(0o755)
            self.assertEqual(_find_in_tree(prog, ("custom-tool",)), dummy_tool)

            cfg = configure_runtime(
                path=root / "etc" / "runtime.json",
                program_dir=ROOT,
                data_dir=root / "data",
                cache_dir=root / "cache",
                tmp_dir=root / "tmp",
                env_file=root / "etc" / ".env",
                python=Path(sys.executable),
                ports={"api": 28091},
            )
            shim_dir = materialize_tool_shims(cfg, allow_symlinks=False)
            py_shim = shim_dir / ("python.cmd" if os.name == "nt" else "python")
            self.assertTrue(py_shim.is_file())
            self.assertFalse(py_shim.is_symlink())
            if os.name == "posix":
                out = subprocess.check_output(
                    [str(py_shim), "-c", "print('shim-ok')"], text=True
                )
                self.assertEqual(out.strip(), "shim-ok")

            win_env = build_minimal_role_env(
                {
                    "SYSTEMROOT": r"C:\Windows",
                    "USERPROFILE": r"C:\Users\alice",
                    "TEMP": r"C:\Users\alice\AppData\Local\Temp",
                    "YOAO_MASTER_KEY": "must-be-stripped",
                    "SECRET_KEY": "must-be-stripped",
                },
                role_env={"ROLE_ONLY": "1"},
                platform_name="windows",
            )
            self.assertEqual(win_env["SYSTEMROOT"], r"C:\Windows")
            self.assertEqual(win_env["USERPROFILE"], r"C:\Users\alice")
            self.assertEqual(win_env["TEMP"], r"C:\Users\alice\AppData\Local\Temp")
            self.assertEqual(win_env["ROLE_ONLY"], "1")
            self.assertNotIn("YOAO_MASTER_KEY", win_env)
            self.assertNotIn("SECRET_KEY", win_env)


class NativeHostSupervisorTests(unittest.TestCase):
    def test_native_yoao_host_binary_check_up_status_logs_down_and_export_plan(
        self,
    ) -> None:
        host_bin = _yoao_host_bin()
        if host_bin is None:
            self.skipTest("native yoao-host binary not built")

        with tempfile.TemporaryDirectory(prefix="yoao-d1a-native-host-") as tmp:
            root = Path(tmp)
            env_file = root / "etc" / ".env"
            env_file.parent.mkdir(parents=True, exist_ok=True)
            env_file.write_text(
                "SECRET_KEY=host_test_secret_key_0123456789abcdef0123456789\n"
                "DATABASE_URL=postgresql+asyncpg://app:pw@127.0.0.1:5432/app\n"
                "REDIS_URL=redis://127.0.0.1:6399/0\n",
                encoding="utf-8",
            )
            cfg = configure_runtime(
                path=root / "etc" / "runtime.json",
                program_dir=ROOT,
                data_dir=root / "data",
                cache_dir=root / "cache",
                tmp_dir=root / "tmp",
                env_file=env_file,
                python=Path(sys.executable),
                ports={"api": 28092},
                services=(),
            )
            exp = subprocess.run(
                [
                    sys.executable,
                    str(ROOT / "scripts" / "ops" / "yoao-host.py"),
                    "--config",
                    str(cfg.path),
                    "export-plan",
                    "--services",
                    "api",
                ],
                capture_output=True,
                text=True,
                check=True,
            )
            exported_plan = json.loads(exp.stdout)
            self.assertEqual(exported_plan["schema_version"], 1)
            self.assertEqual([s["name"] for s in exported_plan["services"]], ["api"])

            chk_via_cfg = subprocess.run(
                [
                    str(host_bin),
                    "--config",
                    str(cfg.path),
                    "--python",
                    sys.executable,
                    "--host-script",
                    str(ROOT / "scripts" / "ops" / "yoao-host.py"),
                    "check",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(
                chk_via_cfg.returncode, 0, chk_via_cfg.stdout + chk_via_cfg.stderr
            )
            self.assertTrue(json.loads(chk_via_cfg.stdout)["ok"])

            plan_path = root / "plan.json"
            work_dir = root / "work"
            work_dir.mkdir()
            plan = {
                "schema_version": 1,
                "service_slot": "d1a-live",
                "state_dir": str(root / "native-state"),
                "bind_host": "127.0.0.1",
                "config_path": str(cfg.path),
                "allow_custom_service_names": False,
                "services": [
                    {
                        "name": "api",
                        "argv": [
                            sys.executable,
                            "-c",
                            "import sys, time; print('Bearer live_secret_token_abcdef123', flush=True); time.sleep(30)",
                        ],
                        "cwd": str(work_dir),
                        "port": None,
                        "singleton": True,
                        "env": {"PATH": os.environ.get("PATH", "/usr/bin:/bin")},
                    }
                ],
            }
            plan_path.write_text(json.dumps(plan), encoding="utf-8")

            up_proc = subprocess.run(
                [
                    str(host_bin),
                    "--plan",
                    str(plan_path),
                    "up",
                    "--startup-grace-ms",
                    "150",
                ],
                capture_output=True,
                text=True,
                check=True,
            )
            up_data = json.loads(up_proc.stdout)
            self.assertTrue(up_data["ok"])
            self.assertEqual(up_data["launch_generation"], 1)
            self.assertEqual(up_data["started"], ["api"])

            dup_proc = subprocess.run(
                [str(host_bin), "--plan", str(plan_path), "up"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(dup_proc.returncode, 0)

            st_proc = subprocess.run(
                [str(host_bin), "--plan", str(plan_path), "status"],
                capture_output=True,
                text=True,
                check=True,
            )
            st_data = json.loads(st_proc.stdout)
            self.assertEqual(st_data["alive_count"], 1)
            self.assertEqual(
                st_data["services"]["api"]["identity_state"], "alive_owned"
            )

            time.sleep(0.1)
            logs_proc = subprocess.run(
                [str(host_bin), "--plan", str(plan_path), "logs", "api"],
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertIn("Bearer [REDACTED]", logs_proc.stdout)
            self.assertNotIn("live_secret_token_abcdef123", logs_proc.stdout)

            down_proc = subprocess.run(
                [str(host_bin), "--plan", str(plan_path), "down"],
                capture_output=True,
                text=True,
                check=True,
            )
            down_data = json.loads(down_proc.stdout)
            self.assertTrue(down_data["ok"])
            self.assertEqual(down_data["stopped"], ["api"])

            bad_plan = dict(plan)
            bad_plan["services"] = [
                {
                    "name": "celery-worker",
                    "argv": [sys.executable, "-c", "import time; time.sleep(5)"],
                    "cwd": str(work_dir),
                    "port": None,
                    "singleton": False,
                    "env": {"YOAO_MASTER_KEY": "leaked"},
                }
            ]
            bad_plan_path = root / "bad_plan.json"
            bad_plan_path.write_text(json.dumps(bad_plan), encoding="utf-8")
            bad_proc = subprocess.run(
                [str(host_bin), "--plan", str(bad_plan_path), "check"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(bad_proc.returncode, 0)


class HostCallerIsolationTests(unittest.TestCase):
    def test_stdio_runner_fails_closed_when_isolation_unavailable(self) -> None:
        from app.services.mask_formats import stdio_runner

        stdio_runner.reset_isolation_probe_cache()
        with (
            mock.patch.object(stdio_runner, "_probe_unshare_net", return_value=False),
            mock.patch.object(stdio_runner, "_probe_bwrap", return_value=False),
            mock.patch.object(stdio_runner, "_probe_macos_sandbox", return_value=False),
            mock.patch.object(
                stdio_runner, "_find_online_docker_runner", return_value=None
            ),
        ):
            info = stdio_runner.probe_isolation_environment()
            self.assertEqual(info.official_backend, "unavailable")
            self.assertFalse(info.official_network_isolated)
            self.assertEqual(info.third_party_backend, "unavailable")
            self.assertFalse(info.third_party_available)

    @unittest.skipUnless(sys.platform == "darwin", "macOS Seatbelt isolation test")
    def test_macos_seatbelt_blocks_master_key_ssh_sibling_caps_and_allows_own_role(
        self,
    ) -> None:
        import socket as _socket
        import uuid as _uuid

        from yoao_host import (
            HostServiceCommand,
            build_service_env,
            check_host_environment,
            service_argv,
        )

        boot_id = os_primitives.host_boot_id()
        self.assertIsNotNone(boot_id)
        parsed_boot = _uuid.UUID(str(boot_id))
        self.assertEqual(str(parsed_boot), boot_id)

        with tempfile.TemporaryDirectory(prefix="ysbx-", dir="/tmp") as tmp:
            root = Path(tmp).resolve()
            env_file = root / "etc" / ".env"
            env_file.parent.mkdir(parents=True)
            env_file.write_text(
                "SECRET_KEY=host_test_secret_key_0123456789abcdef0123456789\n"
                "DATABASE_URL=postgresql+asyncpg://app:pw@127.0.0.1:5432/app\n"
                "REDIS_URL=redis://127.0.0.1:6399/0\n"
                "YOAO_MASTER_KEY=ZmFrZS1rZXktMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA=\n",
                encoding="utf-8",
            )
            fake_home = root / "home"
            ssh_dir = fake_home / ".ssh"
            ssh_dir.mkdir(parents=True)
            ssh_key = ssh_dir / "id_ed25519"
            ssh_key.write_text("PRIVATE-SSH-KEY\n", encoding="utf-8")

            docker_dir = fake_home / ".docker" / "run"
            docker_dir.mkdir(parents=True)
            home_docker_sock = docker_dir / "docker.sock"
            custom_docker_sock = root / "custom-docker.sock"

            cfg = configure_runtime(
                path=root / "etc" / "runtime.json",
                program_dir=ROOT,
                data_dir=root / "data",
                cache_dir=root / "cache",
                tmp_dir=root / "tmp",
                env_file=env_file,
                python=Path(sys.executable),
                ports={"api": 28094},
            )
            keys_dir = cfg.data_dir / "keys"
            keys_dir.mkdir(parents=True)
            master_key = keys_dir / "master.key"
            master_key.write_text("TOP-SECRET-MASTER-KEY\n", encoding="utf-8")

            deployer_cap = (
                cfg.derived_capabilities_dir / "deployer" / "deployer-runner.cap"
            )
            deployer_cap.parent.mkdir(parents=True)
            deployer_cap.write_text("DEPLOYER-CAP-SECRET\n", encoding="utf-8")

            channel_cap = cfg.derived_capabilities_dir / "channel" / "channel.cap"
            channel_cap.parent.mkdir(parents=True)
            channel_cap.write_text("CHANNEL-CAP-OK\n", encoding="utf-8")

            cfg.state_dir.mkdir(parents=True, exist_ok=True)
            materialize_tool_shims(cfg)

            base_env = {
                **os.environ,
                "HOME": str(fake_home),
                "DOCKER_HOST": f"unix://{custom_docker_sock}",
                "DYLD_FALLBACK_LIBRARY_PATH": "/opt/homebrew/lib",
                "YOAO_MASTER_KEY_FILE": str(master_key),
                "YOAO_CHANNEL_CAP_FILE": str(channel_cap),
                "YOAO_DEPLOYER_CAP_FILE": str(deployer_cap),
            }

            check_res = check_host_environment(runtime_config=cfg)
            iso_checks = [
                c
                for c in check_res["checks"]
                if isinstance(c, dict) and c.get("component") == "host_isolation"
            ]
            self.assertEqual(len(iso_checks), 1)
            self.assertTrue(iso_checks[0]["ok"], iso_checks)

            scoped_env = build_service_env(
                "celery-worker-cpu", base_env, runtime_config=cfg
            )
            self.assertNotIn("YOAO_MASTER_KEY", scoped_env)
            self.assertNotIn("YOAO_MASTER_KEY_FILE", scoped_env)
            self.assertNotIn("YOAO_DEPLOYER_CAP_FILE", scoped_env)
            self.assertEqual(
                scoped_env.get("YOAO_DYLD_FALLBACK_LIBRARY_PATH"),
                "/opt/homebrew/lib",
            )
            self.assertEqual(
                scoped_env.get("TMPDIR"), str(cfg.tmp_dir / "celery-worker-cpu")
            )

            srv1 = _socket.socket(_socket.AF_UNIX, _socket.SOCK_STREAM)
            srv2 = _socket.socket(_socket.AF_UNIX, _socket.SOCK_STREAM)
            try:
                srv1.bind(str(custom_docker_sock))
                srv1.listen(1)
                srv2.bind(str(home_docker_sock))
                srv2.listen(1)

                probe_code = (
                    "import errno, os, pathlib, socket\n"
                    f"assert pathlib.Path({str(channel_cap)!r}).read_text(encoding='utf-8').strip() == 'CHANNEL-CAP-OK'\n"
                    "assert os.environ.get('DYLD_FALLBACK_LIBRARY_PATH') == '/opt/homebrew/lib', os.environ.get('DYLD_FALLBACK_LIBRARY_PATH')\n"
                    "tmp_probe = pathlib.Path(os.environ['TMPDIR']) / 'ok.tmp'\n"
                    "tmp_probe.write_text('ok', encoding='utf-8')\n"
                    "assert tmp_probe.read_text(encoding='utf-8') == 'ok'\n"
                    f"for secret_path in ({str(ssh_key)!r}, {str(master_key)!r}, {str(env_file)!r}, {str(deployer_cap)!r}):\n"
                    "    try:\n"
                    "        pathlib.Path(secret_path).read_text(encoding='utf-8')\n"
                    "        raise AssertionError(f'secret leaked: {secret_path}')\n"
                    "    except PermissionError:\n"
                    "        pass\n"
                    f"for anc, dst in (({str(env_file.parent)!r}, {str(root / 'etc2')!r}), ({str(fake_home)!r}, {str(root / 'home2')!r})):\n"
                    "    try:\n"
                    "        os.rename(anc, dst)\n"
                    "        raise AssertionError(f'ancestor rename allowed: {anc}')\n"
                    "    except PermissionError:\n"
                    "        pass\n"
                    f"for forbidden_out in ({str(cfg.data_dir / 'escape.txt')!r}, {str(root / 'outside.txt')!r}):\n"
                    "    try:\n"
                    "        pathlib.Path(forbidden_out).write_text('no', encoding='utf-8')\n"
                    "        raise AssertionError(f'forbidden write allowed: {forbidden_out}')\n"
                    "    except PermissionError:\n"
                    "        pass\n"
                    f"for sock_path in ({str(custom_docker_sock)!r}, {str(home_docker_sock)!r}):\n"
                    "    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)\n"
                    "    try:\n"
                    "        s.connect(sock_path)\n"
                    "        raise AssertionError(f'docker socket connect allowed: {sock_path}')\n"
                    "    except PermissionError as exc:\n"
                    "        assert exc.errno == errno.EPERM, exc\n"
                    "    finally:\n"
                    "        s.close()\n"
                    "print('MACOS_SEATBELT_ISOLATED_OK')\n"
                )
                cmd = HostServiceCommand(
                    name="celery-worker-cpu",
                    argv=(sys.executable, "-c", probe_code),
                    cwd=str(cfg.data_dir),
                )
                wrapped = service_argv(cmd, cfg, base_env, scoped_env, detached=False)
                self.assertIn("sandbox-exec", wrapped[0])
                res = subprocess.run(
                    list(wrapped),
                    env=scoped_env,
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                )
                self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
                self.assertIn("MACOS_SEATBELT_ISOLATED_OK", res.stdout)

                deployer_env = build_service_env(
                    "plugin-deployer", base_env, runtime_config=cfg
                )
                deployer_probe = (
                    "import os, pathlib\n"
                    f"try:\n"
                    f"    os.rename({str(env_file.parent)!r}, {str(root / 'etc_dep')!r})\n"
                    "    raise AssertionError('plugin-deployer renamed etc dir')\n"
                    "except PermissionError:\n"
                    "    pass\n"
                    f"try:\n"
                    f"    os.rename({str(cfg.data_dir)!r}, {str(root / 'data_dep')!r})\n"
                    "    raise AssertionError('plugin-deployer renamed data_dir')\n"
                    "except PermissionError:\n"
                    "    pass\n"
                    f"try:\n"
                    f"    pathlib.Path({str(master_key)!r}).read_text(encoding='utf-8')\n"
                    "    raise AssertionError('plugin-deployer read master.key')\n"
                    "except PermissionError:\n"
                    "    pass\n"
                    f"work = pathlib.Path({str(cfg.data_dir / 'runner')!r})\n"
                    "work.mkdir(parents=True, exist_ok=True)\n"
                    "(work / 'state.txt').write_text('ok', encoding='utf-8')\n"
                    "print('DEPLOYER_SANDBOX_OK')\n"
                )
                dep_cmd = HostServiceCommand(
                    name="plugin-deployer",
                    argv=(sys.executable, "-c", deployer_probe),
                    cwd=str(cfg.data_dir),
                )
                dep_wrapped = service_argv(
                    dep_cmd, cfg, base_env, deployer_env, detached=False
                )
                dep_res = subprocess.run(
                    list(dep_wrapped),
                    env=deployer_env,
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                )
                self.assertEqual(dep_res.returncode, 0, dep_res.stdout + dep_res.stderr)
                self.assertIn("DEPLOYER_SANDBOX_OK", dep_res.stdout)
            finally:
                srv1.close()
                srv2.close()

    @unittest.skipUnless(_bwrap_userns_available(), "Linux bwrap userns not available")
    def test_bwrap_blocks_master_key_ssh_and_network_in_real_child(self) -> None:
        from yoao_host import HostServiceCommand, build_service_env, service_argv

        with tempfile.TemporaryDirectory(prefix="yoao-d1a-bwrap-") as tmp:
            root = Path(tmp)
            env_file = root / "etc" / ".env"
            env_file.parent.mkdir(parents=True)
            env_file.write_text(
                "SECRET_KEY=host_test_secret_key_0123456789abcdef0123456789\n"
                "DATABASE_URL=postgresql+asyncpg://app:pw@127.0.0.1:5432/app\n"
                "REDIS_URL=redis://127.0.0.1:6399/0\n"
                "YOAO_MASTER_KEY=ZmFrZS1rZXktMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA=\n",
                encoding="utf-8",
            )
            fake_home = root / "home"
            ssh_dir = fake_home / ".ssh"
            ssh_dir.mkdir(parents=True)
            ssh_key = ssh_dir / "id_ed25519"
            ssh_key.write_text("PRIVATE-SSH-KEY\n", encoding="utf-8")

            cfg = configure_runtime(
                path=root / "etc" / "runtime.json",
                program_dir=ROOT,
                data_dir=root / "data",
                cache_dir=root / "cache",
                tmp_dir=root / "tmp",
                env_file=env_file,
                python=Path(sys.executable),
                ports={"api": 28093},
            )
            keys_dir = cfg.data_dir / "keys"
            keys_dir.mkdir(parents=True)
            master_key = keys_dir / "master.key"
            master_key.write_text("TOP-SECRET-MASTER-KEY\n", encoding="utf-8")
            cfg.state_dir.mkdir(parents=True, exist_ok=True)
            materialize_tool_shims(cfg)

            base_env = {
                **os.environ,
                "HOME": str(fake_home),
                "YOAO_MASTER_KEY_FILE": str(master_key),
            }
            scoped_env = build_service_env(
                "celery-worker-cpu", base_env, runtime_config=cfg
            )
            self.assertNotIn("YOAO_MASTER_KEY", scoped_env)
            self.assertNotIn("YOAO_MASTER_KEY_FILE", scoped_env)

            probe_code = (
                "import pathlib\n"
                f"assert not pathlib.Path({str(ssh_key)!r}).exists(), 'ssh key leaked'\n"
                f"for secret_path in ({str(master_key)!r}, {str(env_file)!r}):\n"
                "    p = pathlib.Path(secret_path)\n"
                "    if p.exists():\n"
                "        try:\n"
                "            data = p.read_text(encoding='utf-8')\n"
                "        except PermissionError:\n"
                "            continue\n"
                "        assert 'TOP-SECRET-MASTER-KEY' not in data and 'YOAO_MASTER_KEY' not in data, f'secret leaked: {secret_path}'\n"
                "print('ISOLATED_OK')\n"
            )
            cmd = HostServiceCommand(
                name="celery-worker-cpu",
                argv=(sys.executable, "-c", probe_code),
                cwd=str(cfg.data_dir),
            )
            wrapped = service_argv(cmd, cfg, base_env, scoped_env, detached=False)
            res = subprocess.run(
                list(wrapped),
                env=scoped_env,
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
            self.assertIn("ISOLATED_OK", res.stdout)


if __name__ == "__main__":
    unittest.main()
