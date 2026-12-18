from __future__ import annotations

import os
from pathlib import Path
import platform
import socket
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
OPS_DIR = ROOT / "scripts" / "ops"
FS_SRC = ROOT / "packages" / "filesystem-read" / "src"
for candidate in (OPS_DIR, FS_SRC):
    if str(candidate) not in sys.path:
        sys.path.insert(0, str(candidate))

from yoao_host import (  # noqa: E402
    HostServiceCommand,
    HostSupervisor,
    HostSupervisorError,
    ManagedProcessRecord,
    build_host_service_plan,
    build_service_env,
    check_host_environment,
    is_owned_process_alive,
    redact_log_text,
    verify_plugin_deployer_preflight,
)


class YoaoHostSupervisorTests(unittest.TestCase):
    def test_service_plan_shares_g08_manifest_and_strips_cross_domain_privileges(
        self,
    ) -> None:
        default_plan = build_host_service_plan(compact=False)
        compact_plan = build_host_service_plan(compact=True)
        no_deployer_plan = build_host_service_plan(include_plugin_deployer=False)
        dedup_plan = build_host_service_plan(standalone_services=("plugin-deployer",))
        names = [item.name for item in default_plan]
        self.assertEqual(names.count("celery-beat"), 1)
        self.assertEqual(names.count("plugin-deployer"), 1)
        self.assertEqual(len(default_plan), 11)
        self.assertEqual(len(no_deployer_plan), 10)
        self.assertEqual([item.name for item in dedup_plan].count("plugin-deployer"), 1)
        self.assertNotIn("training-executor", names)

        worker_default = next(i for i in default_plan if i.name == "celery-worker")
        worker_compact = next(i for i in compact_plan if i.name == "celery-worker")
        self.assertIn("--concurrency=4", worker_default.argv)
        self.assertIn("--concurrency=2", worker_compact.argv)

        dirty_env = {
            "DATABASE_URL": "postgresql+asyncpg://app:pw@127.0.0.1/db",
            "MIGRATION_DATABASE_URL": "postgresql+asyncpg://owner:pw@127.0.0.1/db",
            "FORMAT_ADAPTER_ENCRYPTION_KEY": "fmt-secret",
            "NOTIFICATION_CHANNEL_ENCRYPTION_KEY": "notif-secret",
            "INFERENCE_PLUGIN_ENCRYPTION_KEY": "inf-secret",
            "EXPORT_EXECUTION_DATABASE_URL": "postgresql://export:pw@127.0.0.1/db",
            "JOBS_DISPATCH_DATABASE_URL": "postgresql://dispatch:pw@127.0.0.1/db",
            "E2E_SEED_ENABLED": "true",
        }
        api_env = build_service_env("api", dirty_env)
        self.assertNotIn("MIGRATION_DATABASE_URL", api_env)
        self.assertNotIn("EXPORT_EXECUTION_DATABASE_URL", api_env)
        self.assertNotIn("JOBS_DISPATCH_DATABASE_URL", api_env)
        self.assertNotIn("E2E_SEED_ENABLED", api_env)
        self.assertEqual(api_env["ALEMBIC_AUTO_UPGRADE"], "false")

        beat_env = build_service_env("celery-beat", dirty_env)
        self.assertNotIn("FORMAT_ADAPTER_ENCRYPTION_KEY", beat_env)
        self.assertNotIn("NOTIFICATION_CHANNEL_ENCRYPTION_KEY", beat_env)
        self.assertNotIn("INFERENCE_PLUGIN_ENCRYPTION_KEY", beat_env)

        gpu_env = build_service_env("celery-worker-gpu", dirty_env)
        self.assertNotIn("FORMAT_ADAPTER_ENCRYPTION_KEY", gpu_env)
        self.assertNotIn("EXPORT_EXECUTION_DATABASE_URL", gpu_env)
        self.assertIn("INFERENCE_PLUGIN_ENCRYPTION_KEY", gpu_env)

    def test_live_up_duplicate_block_port_conflict_redacted_logs_and_clean_down(
        self,
    ) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / "host-state"
            sup = HostSupervisor(state_dir=state_dir)

            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as blocker:
                blocker.bind(("127.0.0.1", 0))
                busy_port = blocker.getsockname()[1]
                blocker.listen(1)
                with self.assertRaises(HostSupervisorError) as port_err:
                    sup.up(
                        [
                            HostServiceCommand(
                                name="api",
                                argv=(
                                    sys.executable,
                                    "-c",
                                    "import time; time.sleep(30)",
                                ),
                                cwd=tmp,
                                port=busy_port,
                            )
                        ],
                        base_env=os.environ,
                    )
                self.assertEqual(port_err.exception.component, "api")

            with self.assertRaises(HostSupervisorError) as dup_beat:
                sup.up(
                    [
                        HostServiceCommand(
                            name="celery-beat",
                            argv=(sys.executable, "-c", "import time; time.sleep(30)"),
                            cwd=tmp,
                            singleton=True,
                        ),
                        HostServiceCommand(
                            name="celery-beat-2",
                            argv=(sys.executable, "-c", "import time; time.sleep(30)"),
                            cwd=tmp,
                            singleton=True,
                        ),
                    ],
                    base_env=os.environ,
                )
            self.assertEqual(dup_beat.exception.component, "celery-beat")

            start_res = sup.up(
                [
                    HostServiceCommand(
                        name="api",
                        argv=(
                            sys.executable,
                            "-c",
                            "import sys, time; print('Authorization: Bearer supersecret1234567890', flush=True); time.sleep(30)",
                        ),
                        cwd=tmp,
                    ),
                    HostServiceCommand(
                        name="celery-beat",
                        argv=(sys.executable, "-c", "import time; time.sleep(30)"),
                        cwd=tmp,
                        singleton=True,
                    ),
                ],
                base_env=os.environ,
            )
            self.assertTrue(start_res["ok"])
            self.assertEqual(start_res["docker_invocations"], 0)
            self.assertEqual(start_res["beat_count"], 1)

            with self.assertRaises(HostSupervisorError):
                sup.up(
                    [
                        HostServiceCommand(
                            name="api",
                            argv=(sys.executable, "-c", "import time; time.sleep(5)"),
                            cwd=tmp,
                        )
                    ],
                    base_env=os.environ,
                )

            st = sup.status()
            self.assertEqual(st["alive_count"], 2)
            logs = sup.logs("api")
            self.assertIn("[REDACTED]", logs)
            self.assertNotIn("supersecret1234567890", logs)

            down_res = sup.down(timeout_seconds=5.0)
            self.assertTrue(down_res["ok"])
            self.assertEqual(down_res["leftover_owned_processes"], [])
            self.assertEqual(down_res["docker_invocations"], 0)

            stale_rec = ManagedProcessRecord(
                name="external",
                pid=os.getpid(),
                pgid=os.getpgrp(),
                start_ticks="wrong-ticks-99999999",
                argv=[],
                log_path="",
            )
            if platform.system().lower() == "linux":
                self.assertFalse(is_owned_process_alive(stale_rec))

    def test_check_environment_and_linux_openat2_safe_open(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env_file = root / ".env"
            secrets_dir = root / "secrets"
            secrets_dir.mkdir(mode=0o700)
            env_file.write_text(
                "DATABASE_URL=postgresql+asyncpg://u:p@127.0.0.1:5432/yoao\n"
                "REDIS_URL=redis://127.0.0.1:6379/0\n"
                "MINIO_ENDPOINT=127.0.0.1:9000\n",
                encoding="utf-8",
            )
            report = check_host_environment(
                env_file=env_file,
                secrets_dir=secrets_dir,
                api_port=0,
            )
            self.assertEqual(report["docker_invocations"], 0)
            self.assertTrue(report["ok"], report)

            if platform.system().lower() == "linux":
                from yoao_filesystem_read.roots import (
                    FilesystemStorageError,
                    _open_beneath,
                )

                safe_root = root / "storage-root"
                safe_root.mkdir()
                real_file = safe_root / "sample.bin"
                real_file.write_bytes(b"immutable-source-bytes")
                outside = root / "outside.bin"
                outside.write_bytes(b"secret-outside")
                symlink = safe_root / "escape.bin"
                symlink.symlink_to(outside)

                dir_fd = os.open(str(safe_root), os.O_RDONLY | os.O_DIRECTORY)
                try:
                    fd = _open_beneath(dir_fd, "sample.bin", directory=False)
                    with os.fdopen(fd, "rb") as stream:
                        self.assertEqual(stream.read(), b"immutable-source-bytes")
                    with self.assertRaises(FilesystemStorageError):
                        _open_beneath(dir_fd, "escape.bin", directory=False)
                    with self.assertRaises(FilesystemStorageError):
                        _open_beneath(dir_fd, "../outside.bin", directory=False)
                finally:
                    os.close(dir_fd)

        self.assertIn(
            "[REDACTED]",
            redact_log_text("postgresql+asyncpg://admin:topsecret@127.0.0.1/db"),
        )

    def test_systemd_worker_target_instances_real_exec_and_dotenv_isolation(
        self,
    ) -> None:
        import json as _json
        import re as _re
        import signal as _signal
        import subprocess as _sub
        import tempfile as _tempfile
        import time as _time

        unit_text = (
            ROOT / "infra" / "systemd" / "yoao-host-worker@.service.in"
        ).read_text(encoding="utf-8")
        self.assertIn("yoao-host.py", unit_text)
        self.assertIn("run-worker %i", unit_text)
        self.assertIn("YOAO_DISABLE_DOTENV=1", unit_text)
        self.assertNotIn("-Q %i", unit_text)

        for unit_name in ("yoao-host-api.service.in", "yoao-host-beat.service.in"):
            text = (ROOT / "infra" / "systemd" / unit_name).read_text(encoding="utf-8")
            self.assertIn("YOAO_DISABLE_DOTENV=1", text)

        from app.assembly.runtime_manifest import RUNTIME_WORKER_GROUPS

        target_text = (ROOT / "infra" / "systemd" / "yoao-host.target").read_text(
            encoding="utf-8"
        )
        instances = _re.findall(
            r"yoao-host-worker@([A-Za-z0-9_-]+)\.service", target_text
        )
        self.assertEqual(len(instances), len(RUNTIME_WORKER_GROUPS))

        expected_queues_by_service = {
            g.service_name: ",".join(g.queues) for g in RUNTIME_WORKER_GROUPS
        }

        with _tempfile.TemporaryDirectory() as tmp:
            env_file = Path(tmp) / ".env"
            env_file.write_text(
                "SECRET_KEY=host_test_secret_key_0123456789abcdef0123456789\n"
                "DATABASE_URL=postgresql+asyncpg://app:pw@127.0.0.1:5432/app\n"
                "REDIS_URL=redis://127.0.0.1:6399/0\n"
                "MIGRATION_DATABASE_URL=postgresql+asyncpg://mig:pw@127.0.0.1:5432/app\n"
                "INSIGHTS_REFRESH_DATABASE_URL=postgresql+asyncpg://ins:pw@127.0.0.1:5432/app\n"
                "INFERENCE_PLUGIN_ENCRYPTION_KEY=ZmFrZS1rZXktMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA=\n",
                encoding="utf-8",
            )
            seen_services: set[str] = set()
            for inst in instances:
                res = _sub.run(
                    [
                        sys.executable,
                        str(ROOT / "scripts" / "ops" / "yoao-host.py"),
                        "--env-file",
                        str(env_file),
                        "run-worker",
                        inst,
                        "--dry-run",
                    ],
                    capture_output=True,
                    text=True,
                    check=True,
                )
                payload = _json.loads(res.stdout)
                svc = payload["service"]
                seen_services.add(svc)
                self.assertIn(expected_queues_by_service[svc], payload["argv"])
            self.assertEqual(seen_services, set(expected_queues_by_service))

            real_proc = _sub.Popen(
                [
                    sys.executable,
                    str(ROOT / "scripts" / "ops" / "yoao-host.py"),
                    "--env-file",
                    str(env_file),
                    "run-worker",
                    "cpu",
                ],
                stdout=_sub.PIPE,
                stderr=_sub.STDOUT,
                text=True,
            )
            try:
                deadline = _time.monotonic() + 8.0
                captured_lines: list[str] = []
                saw_queue = False
                while _time.monotonic() < deadline:
                    line = real_proc.stdout.readline() if real_proc.stdout else ""
                    if not line:
                        if real_proc.poll() is not None:
                            break
                        _time.sleep(0.05)
                        continue
                    captured_lines.append(line)
                    if "ml.cpu" in line:
                        saw_queue = True
                        break
                output_text = "".join(captured_lines)
                self.assertNotIn("Unknown worker group", output_text)
                self.assertTrue(
                    saw_queue,
                    f"Real celery worker for systemd instance 'cpu' did not subscribe to ml.cpu:\n{output_text}",
                )
            finally:
                if real_proc.poll() is None:
                    real_proc.send_signal(_signal.SIGTERM)
                    try:
                        real_proc.wait(timeout=5)
                    except _sub.TimeoutExpired:
                        real_proc.kill()

            api_python = ROOT / "apps" / "api" / ".venv" / "bin" / "python"
            beat_env = build_service_env(
                "celery-beat",
                {
                    "PATH": os.environ.get("PATH", ""),
                    "SECRET_KEY": "host_test_secret_key_0123456789abcdef0123456789",
                    "DATABASE_URL": "postgresql+asyncpg://app:pw@127.0.0.1:5432/app",
                    "MIGRATION_DATABASE_URL": "postgresql+asyncpg://mig:pw@127.0.0.1:5432/app",
                    "INSIGHTS_REFRESH_DATABASE_URL": "postgresql+asyncpg://ins:pw@127.0.0.1:5432/app",
                    "INFERENCE_PLUGIN_ENCRYPTION_KEY": "ZmFrZS1rZXktMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA=",
                },
            )
            self.assertEqual(beat_env.get("YOAO_DISABLE_DOTENV"), "1")
            check_code = (
                "import json, sys; from app.config import Settings; "
                "s = Settings(_env_file=sys.argv[1]); "
                "print(json.dumps({"
                "'migration_database_url': s.migration_database_url, "
                "'insights_refresh_database_url': s.insights_refresh_database_url, "
                "'inference_plugin_encryption_key': s.inference_plugin_encryption_key, "
                "'format_adapter_encryption_key': s.format_adapter_encryption_key"
                "}))"
            )
            dotenv_probe = _sub.run(
                [str(api_python), "-c", check_code, str(env_file)],
                cwd=str(ROOT / "apps" / "api"),
                env=beat_env,
                capture_output=True,
                text=True,
                check=True,
            )
            loaded = _json.loads(dotenv_probe.stdout.strip().splitlines()[-1])
            self.assertFalse(loaded["migration_database_url"])
            self.assertFalse(loaded["insights_refresh_database_url"])
            self.assertFalse(loaded["inference_plugin_encryption_key"])
            self.assertFalse(loaded["format_adapter_encryption_key"])

            unscoped_env = {
                k: v for k, v in beat_env.items() if k != "YOAO_DISABLE_DOTENV"
            }
            control_probe = _sub.run(
                [str(api_python), "-c", check_code, str(env_file)],
                cwd=str(ROOT / "apps" / "api"),
                env=unscoped_env,
                capture_output=True,
                text=True,
                check=True,
            )
            control = _json.loads(control_probe.stdout.strip().splitlines()[-1])
            self.assertTrue(control["migration_database_url"])
            self.assertTrue(control["inference_plugin_encryption_key"])

            mig_res = _sub.run(
                [
                    sys.executable,
                    str(ROOT / "scripts" / "ops" / "yoao-host.py"),
                    "--env-file",
                    str(env_file),
                    "migrate",
                    "--dry-run",
                ],
                capture_output=True,
                text=True,
                check=True,
            )
            mig_payload = _json.loads(mig_res.stdout)
            self.assertIs(mig_payload["alembic_only"], True)
            self.assertIs(mig_payload["grants_applied"], False)

    def test_p2a_deployer_preflight_compose_systemd_and_worker_token_isolation(
        self,
    ) -> None:
        import json as _json
        import subprocess as _sub
        import tempfile as _tempfile
        import yaml as _yaml
        from app.assembly.runtime_manifest import RUNTIME_WORKER_GROUPS

        target_text = (ROOT / "infra" / "systemd" / "yoao-host.target").read_text(
            encoding="utf-8"
        )
        self.assertIn("yoao-plugin-deployer.service", target_text)

        deployer_unit = (
            ROOT / "infra" / "systemd" / "yoao-plugin-deployer.service.in"
        ).read_text(encoding="utf-8")
        self.assertIn("User=@RUNNER_USER@", deployer_unit)
        self.assertIn("Group=@RUNNER_GROUP@", deployer_unit)
        self.assertIn("--preflight-only", deployer_unit)
        self.assertNotIn("--api-url http://127.0.0.1:8000", deployer_unit)

        class _ComposeLoader(_yaml.SafeLoader):
            pass

        _ComposeLoader.add_constructor("!reset", lambda _loader, _node: None)

        for compose_rel in (
            "docker-compose.lan-prod.yml",
            "docker-compose.prod.yml",
            "infra/compose/docker-compose.plugin-deployer.yml",
        ):
            raw_text = (ROOT / compose_rel).read_text(encoding="utf-8")
            self.assertNotIn("/var/run/docker.sock", raw_text, compose_rel)
            doc = _yaml.load(raw_text, Loader=_ComposeLoader)
            services = doc.get("services") or {}
            if compose_rel == "infra/compose/docker-compose.plugin-deployer.yml":
                self.assertNotIn("plugin-deployer", services)
                self.assertIn("x-yoao-host-plugin-deployer", doc)
            for svc_name, svc_cfg in services.items():
                if not svc_name.startswith("celery-"):
                    continue
                env_cfg = svc_cfg.get("environment") or {}
                if svc_name == "celery-worker-jobs-recovery":
                    self.assertFalse(
                        svc_cfg.get("env_file"),
                        f"{compose_rel}:{svc_name} must remain bare without env_file",
                    )
                    self.assertNotIn("PLUGIN_DEPLOYER_RUNNER_TOKEN", env_cfg)
                    self.assertNotIn("PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE", env_cfg)
                    continue
                self.assertEqual(
                    env_cfg.get("PLUGIN_DEPLOYER_RUNNER_TOKEN"),
                    "",
                    f"{compose_rel}:{svc_name} missing PLUGIN_DEPLOYER_RUNNER_TOKEN strip",
                )
                self.assertEqual(
                    env_cfg.get("PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE"),
                    "",
                    f"{compose_rel}:{svc_name} missing PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE strip",
                )

        with _tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tok_file = root / "plugin_deployer_runner_token"
            tok_file.write_text(
                "scoped-runner-token-0123456789abcdef\n", encoding="utf-8"
            )
            os.chmod(tok_file, 0o600)
            state_root = root / "deployer-state"
            state_root.mkdir(mode=0o700)

            base_env = {
                "PATH": os.environ.get("PATH", ""),
                "SECRET_KEY": "host_test_secret_key_0123456789abcdef0123456789",
                "DATABASE_URL": "postgresql+asyncpg://app:pw@127.0.0.1:5432/app",
                "PLUGIN_DEPLOYER_RUNNER_TOKEN": "inline-runner-secret-0123456789",
                "PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE": str(tok_file),
                "PLUGIN_DEPLOYER_STATE_ROOT": str(state_root),
                "PLUGIN_DEPLOYER_DOCKER_NETWORK": "yoao-plugins",
                "PLUGIN_DEPLOYER_ALLOWED_PORTS": "18190-18191",
            }
            for svc in ("api", "plugin-deployer"):
                scoped = build_service_env(svc, base_env)
                self.assertIn("PLUGIN_DEPLOYER_RUNNER_TOKEN", scoped)
                self.assertIn("PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE", scoped)

            non_deployer_services = [
                "celery-beat",
                "migrate",
                "storage-gateway",
                "media-probe",
                "media",
                "mask-store",
                *(g.service_name for g in RUNTIME_WORKER_GROUPS),
            ]
            for svc in non_deployer_services:
                scoped = build_service_env(svc, base_env)
                self.assertNotIn("PLUGIN_DEPLOYER_RUNNER_TOKEN", scoped, svc)
                self.assertNotIn("PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE", scoped, svc)

            env_file = root / ".env"
            env_file.write_text(
                "SECRET_KEY=host_test_secret_key_0123456789abcdef0123456789\n"
                "DATABASE_URL=postgresql+asyncpg://app:pw@127.0.0.1:5432/app\n"
                f"PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE={tok_file}\n",
                encoding="utf-8",
            )
            api_python = ROOT / "apps" / "api" / ".venv" / "bin" / "python"
            probe_code = (
                "import json, sys; from app.config import Settings; "
                "s = Settings(_env_file=sys.argv[1]); "
                "print(json.dumps({'token': s.plugin_deployer_runner_token}))"
            )
            worker_env = build_service_env(
                "celery-worker-gpu",
                {
                    "PATH": os.environ.get("PATH", ""),
                    "SECRET_KEY": "host_test_secret_key_0123456789abcdef0123456789",
                    "DATABASE_URL": "postgresql+asyncpg://app:pw@127.0.0.1:5432/app",
                    "PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE": str(tok_file),
                },
            )
            w_probe = _sub.run(
                [str(api_python), "-c", probe_code, str(env_file)],
                cwd=str(ROOT / "apps" / "api"),
                env=worker_env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertFalse(
                _json.loads(w_probe.stdout.strip().splitlines()[-1])["token"]
            )

            valid_env = {
                "PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE": str(tok_file),
                "PLUGIN_DEPLOYER_STATE_ROOT": str(state_root),
                "PLUGIN_DEPLOYER_DOCKER_NETWORK": "yoao-plugins",
                "PLUGIN_DEPLOYER_ALLOWED_PORTS": "18190-18191",
            }
            root_fail = verify_plugin_deployer_preflight(
                env_map=valid_env,
                require_non_root=True,
                require_docker=False,
                euid=0,
                port_checker=lambda _h, _p: True,
            )
            self.assertFalse(root_fail["ok"])
            self.assertIn("runner_non_root", root_fail["failed_components"])

            host_net_fail = verify_plugin_deployer_preflight(
                env_map={**valid_env, "PLUGIN_DEPLOYER_DOCKER_NETWORK": "host"},
                require_non_root=True,
                require_docker=False,
                euid=1000,
                port_checker=lambda _h, _p: True,
            )
            self.assertFalse(host_net_fail["ok"])
            self.assertIn("docker_network_name", host_net_fail["failed_components"])

            busy_ports_fail = verify_plugin_deployer_preflight(
                env_map=valid_env,
                require_non_root=True,
                require_docker=False,
                euid=1000,
                port_checker=lambda _h, _p: False,
            )
            self.assertFalse(busy_ports_fail["ok"])
            self.assertIn("allowed_ports", busy_ports_fail["failed_components"])

            docker_calls: list[list[str]] = []
            network_created = {"done": False}

            def fake_run(cmd: list[str], timeout: float):
                docker_calls.append(list(cmd))
                if "info" in cmd:
                    return _sub.CompletedProcess(cmd, 0, stdout="27.5.1\n", stderr="")
                if "network" in cmd and "inspect" in cmd:
                    if not network_created["done"]:
                        return _sub.CompletedProcess(
                            cmd, 1, stdout="", stderr="not found"
                        )
                    return _sub.CompletedProcess(cmd, 0, stdout="bridge\n", stderr="")
                if "network" in cmd and "create" in cmd:
                    network_created["done"] = True
                    return _sub.CompletedProcess(cmd, 0, stdout="net-123\n", stderr="")
                raise AssertionError(f"Unexpected docker command: {cmd}")

            docker_ok = verify_plugin_deployer_preflight(
                env_map=valid_env,
                require_non_root=True,
                require_docker=True,
                ensure_network=True,
                euid=1000,
                which_fn=lambda name: "/usr/bin/docker" if name == "docker" else None,
                run_cmd=fake_run,
                port_checker=lambda _h, _p: True,
            )
            self.assertTrue(docker_ok["ok"], docker_ok)
            self.assertTrue(network_created["done"])
            self.assertEqual(docker_ok["docker_invocations"], 4)

            mutual_excl_proc = _sub.run(
                [
                    sys.executable,
                    str(ROOT / "scripts" / "ops" / "plugin-deployer-runner.py"),
                    "--preflight-only",
                    "--allow-no-docker",
                    "--token-file",
                    str(tok_file),
                    "--state-root",
                    str(state_root),
                    "--allowed-ports",
                    "18190-18191",
                ],
                env={
                    "PATH": os.environ.get("PATH", ""),
                    "PLUGIN_DEPLOYER_RUNNER_TOKEN": "inline-conflict-token-0123456789",
                    "PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE": str(tok_file),
                },
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(mutual_excl_proc.returncode, 1)
            mutual_doc = _json.loads(mutual_excl_proc.stdout)
            self.assertFalse(mutual_doc["ok"])
            self.assertIn("deployer_token", mutual_doc["failed_components"])

    def test_p2b_docker_free_init_controlled_package_roots_and_preflight(self) -> None:
        import tempfile as _tempfile
        from yoao_credentials import (
            CredentialInitError,
            initialize_credentials,
            parse_env_file,
        )
        from yoao_host import _process_start_ticks

        with _tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env_file = root / ".env"
            secrets_dir = root / "runtime" / "secrets"

            init_res = initialize_credentials(
                env_file=env_file,
                secrets_dir=secrets_dir,
                mode="bare-metal",
                capabilities=("core", "inference"),
                allow_no_docker=True,
            )
            self.assertTrue(init_res["ok"], init_res)
            env_map = parse_env_file(env_file)
            expected_pkg_root = str((secrets_dir.parent / "plugin-packages").resolve())
            self.assertEqual(
                env_map.get("PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS"), expected_pkg_root
            )
            self.assertEqual(env_map.get("PLUGIN_DEPLOYER_ALLOW_NO_DOCKER"), "true")
            self.assertTrue(Path(expected_pkg_root).is_dir())
            self.assertEqual(
                init_res["host_runner"]["allowed_build_roots"], [expected_pkg_root]
            )

            preflight_ok = verify_plugin_deployer_preflight(
                env_map=env_map,
                require_non_root=True,
                require_docker=False,
                ensure_network=False,
                euid=1000,
                which_fn=lambda name: "/usr/bin/uv" if name == "uv" else None,
                port_checker=lambda _h, _p: True,
            )
            self.assertTrue(preflight_ok["ok"], preflight_ok)
            self.assertEqual(preflight_ok["docker_invocations"], 0)

            preflight_no_uv = verify_plugin_deployer_preflight(
                env_map=env_map,
                require_non_root=True,
                require_docker=False,
                ensure_network=False,
                euid=1000,
                which_fn=lambda _name: None,
                port_checker=lambda _h, _p: True,
            )
            self.assertFalse(preflight_no_uv["ok"])
            self.assertIn("uv_cli", preflight_no_uv["failed_components"])

            preflight_root_slash = verify_plugin_deployer_preflight(
                env_map={**env_map, "PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS": "/"},
                require_non_root=True,
                require_docker=False,
                ensure_network=False,
                euid=1000,
                which_fn=lambda name: "/usr/bin/uv" if name == "uv" else None,
                port_checker=lambda _h, _p: True,
            )
            self.assertFalse(preflight_root_slash["ok"])
            self.assertIn(
                "allowed_build_roots", preflight_root_slash["failed_components"]
            )

            bad_env = root / ".env.root"
            bad_env.write_text(
                "PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS=/\n", encoding="utf-8"
            )
            with self.assertRaises(CredentialInitError):
                initialize_credentials(
                    env_file=bad_env,
                    secrets_dir=root / "bad-secrets",
                    mode="bare-metal",
                    capabilities=("core",),
                )

            self.assertNotEqual(_process_start_ticks(os.getpid()), "alive")


if __name__ == "__main__":
    unittest.main()
