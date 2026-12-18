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
)


class YoaoHostSupervisorTests(unittest.TestCase):
    def test_service_plan_shares_g08_manifest_and_strips_cross_domain_privileges(
        self,
    ) -> None:
        default_plan = build_host_service_plan(compact=False)
        compact_plan = build_host_service_plan(compact=True)
        names = [item.name for item in default_plan]
        self.assertEqual(names.count("celery-beat"), 1)
        self.assertEqual(len(default_plan), 10)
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


if __name__ == "__main__":
    unittest.main()
