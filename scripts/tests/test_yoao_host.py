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

    def test_systemd_worker_template_and_migrate_semantics(self) -> None:
        unit_text = (
            ROOT / "infra" / "systemd" / "yoao-host-worker@.service.in"
        ).read_text(encoding="utf-8")
        self.assertIn("yoao-host.py", unit_text)
        self.assertIn("run-worker %i", unit_text)
        self.assertNotIn("-Q %i", unit_text)

        import json as _json
        import subprocess as _sub
        import tempfile as _tempfile

        with _tempfile.TemporaryDirectory() as tmp:
            env_file = Path(tmp) / ".env"
            env_file.write_text(
                "MIGRATION_DATABASE_URL=postgresql+asyncpg://mig:pw@127.0.0.1/db\n",
                encoding="utf-8",
            )
            for svc, expected_q in (
                ("celery-worker-cpu", "ml.cpu"),
                ("celery-worker-gpu-control", "gpu.control"),
                ("celery-worker-jobs-recovery", "jobs.recovery"),
            ):
                res = _sub.run(
                    [
                        sys.executable,
                        str(ROOT / "scripts" / "ops" / "yoao-host.py"),
                        "--env-file",
                        str(env_file),
                        "run-worker",
                        svc,
                        "--dry-run",
                    ],
                    capture_output=True,
                    text=True,
                    check=True,
                )
                payload = _json.loads(res.stdout)
                self.assertIn(expected_q, payload["argv"])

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
