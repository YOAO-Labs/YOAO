from __future__ import annotations

import json
import os
from pathlib import Path
import platform
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
OPS_DIR = ROOT / "scripts" / "ops"
FS_SRC = ROOT / "packages" / "filesystem-read" / "src"
for candidate in (OPS_DIR, FS_SRC):
    if str(candidate) not in sys.path:
        sys.path.insert(0, str(candidate))

from yoao_credentials import parse_env_file  # noqa: E402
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
    render_host_systemd_units,
    verify_plugin_deployer_preflight,
)
from yoao_runtime_config import (  # noqa: E402
    allocate_port,
    configure_runtime,
    extract_config_arg,
    load_runtime_config,
    with_ports,
)


def _bwrap_userns_available() -> bool:
    if sys.platform != "linux":
        return False
    bwrap = shutil.which("bwrap")
    if not bwrap:
        return False
    try:
        probe = subprocess.run(
            [bwrap, "--unshare-user", "--ro-bind", "/", "/", "--", "/bin/true"],
            capture_output=True,
            timeout=5,
            check=False,
        )
        return probe.returncode == 0
    except OSError:
        return False


class YoaoHostSupervisorTests(unittest.TestCase):
    def test_worker_uses_source_sdk_instead_of_a_stale_wheel_build(self) -> None:
        from yoao_runtime_config import discover_python_paths

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            package = root / "packages" / "python-sdk"
            for directory in ("build/lib", "src"):
                sdk = package / directory / "yoao"
                sdk.mkdir(parents=True)
                (sdk / "_plugin_uv.py").touch()
            self.assertEqual(discover_python_paths(root), (package / "src",))

    def test_service_plan_shares_g08_manifest_and_strips_cross_domain_privileges(
        self,
    ) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            cfg = configure_runtime(
                path=base / "etc" / "runtime.json",
                program_dir=ROOT,
                data_dir=base / "data",
                cache_dir=base / "cache",
                tmp_dir=base / "tmp",
                python=Path(sys.executable),
                ports={"api": 18090},
            )
            default_plan = build_host_service_plan(cfg, compact=False)
            compact_plan = build_host_service_plan(cfg, compact=True)
            no_deployer_plan = build_host_service_plan(
                cfg, include_plugin_deployer=False
            )
            dedup_plan = build_host_service_plan(
                cfg, standalone_services=("plugin-deployer",)
            )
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
            "YOAO_MASTER_KEY": "master-secret",
            "EXPORT_EXECUTION_DATABASE_URL": "postgresql://export:pw@127.0.0.1/db",
            "JOBS_DISPATCH_DATABASE_URL": "postgresql://dispatch:pw@127.0.0.1/db",
            "E2E_SEED_ENABLED": "true",
        }
        api_env = build_service_env("api", dirty_env)
        self.assertNotIn("MIGRATION_DATABASE_URL", api_env)
        self.assertNotIn("EXPORT_EXECUTION_DATABASE_URL", api_env)
        self.assertNotIn("JOBS_DISPATCH_DATABASE_URL", api_env)
        self.assertNotIn("E2E_SEED_ENABLED", api_env)
        self.assertIn("YOAO_MASTER_KEY", api_env)
        self.assertEqual(api_env["ALEMBIC_AUTO_UPGRADE"], "false")

        beat_env = build_service_env("celery-beat", dirty_env)
        self.assertNotIn("YOAO_MASTER_KEY", beat_env)

        gpu_env = build_service_env("celery-worker-gpu", dirty_env)
        self.assertNotIn("YOAO_MASTER_KEY", gpu_env)
        self.assertNotIn("EXPORT_EXECUTION_DATABASE_URL", gpu_env)

    def test_host_filters_inherited_selectors_and_binds_each_role(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = configure_runtime(
                path=root / "etc/runtime.json",
                program_dir=ROOT,
                data_dir=root / "data",
                cache_dir=root / "cache",
                tmp_dir=root / "tmp",
                python=Path(sys.executable),
                services=("plugin-deployer", "inference", "media", "mask-store"),
            )
            files = {
                "YOAO_SCHEDULE_CAP_FILE": "schedule/schedule.cap",
                "YOAO_NOTIFICATION_KEY_FILE": "notification/notification.key",
                "YOAO_CHANNEL_CAP_FILE": "channel/channel.cap",
                "YOAO_INFERENCE_KEY_FILE": "inference/inference.key",
                "YOAO_DEPLOYER_CAP_FILE": "deployer/deployer-runner.cap",
            }
            expected = {
                "celery-worker": {
                    "YOAO_SCHEDULE_CAP_FILE",
                    "YOAO_NOTIFICATION_KEY_FILE",
                },
                "celery-worker-cpu": {"YOAO_CHANNEL_CAP_FILE"},
                "celery-worker-gpu": {"YOAO_CHANNEL_CAP_FILE"},
                "inference": {"YOAO_INFERENCE_KEY_FILE"},
                "plugin-deployer": {"YOAO_DEPLOYER_CAP_FILE"},
            }
            inherited = {
                **dict.fromkeys(files, "/untrusted"),
                "YOAO_DATA_DIR": "/untrusted",
                "YOAO_MASTER_KEY_FILE": "/external",
                "yoao_master_key": "inherited",
                "YOAO_SUPERVISOR_SERVICE": "api",
                "YOAO_RUNTIME_CONFIG": "/untrusted",
                "DOCKER_HOST": "unix:///run/docker.sock",
                "SSH_AUTH_SOCK": "/run/agent",
            }
            services = [cmd.name for cmd in build_host_service_plan(cfg)]
            for name in ["migrate", *services]:
                with self.subTest(service=name):
                    env = build_service_env(name, inherited, runtime_config=cfg)
                    self.assertEqual(env["YOAO_SUPERVISOR_SERVICE"], name)
                    self.assertEqual(env["YOAO_DATA_DIR"], str(cfg.data_dir))
                    self.assertEqual("YOAO_MASTER_KEY_FILE" in env, name == "api")
                    self.assertNotIn("yoao_master_key", env)
                    if name != "plugin-deployer":
                        self.assertNotIn("YOAO_RUNTIME_CONFIG", env)
                        self.assertNotIn("DOCKER_HOST", env)
                        self.assertNotIn("SSH_AUTH_SOCK", env)
                    self.assertEqual(
                        {k: env[k] for k in files.keys() & env.keys()},
                        {
                            k: str(cfg.data_dir / "capabilities" / files[k])
                            for k in expected.get(name, ())
                        },
                    )

    @unittest.skipUnless(_bwrap_userns_available(), "Linux bubblewrap with userns")
    def test_host_same_uid_cli_and_foreground_mount_isolation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data = root / "data"
            home = root / "home"
            probe = root / "probe"
            cfg = configure_runtime(
                path=root / "etc/runtime.json",
                program_dir=ROOT,
                data_dir=data,
                cache_dir=root / "cache",
                tmp_dir=root / "tmp",
                env_file=root / "etc/host.env",
                python=probe,
                services=("inference", "plugin-deployer"),
            )
            roles = {
                "schedule": "schedule/schedule.cap",
                "notification": "notification/notification.key",
                "channel": "channel/channel.cap",
                "inference": "inference/inference.key",
                "deployer": "deployer/deployer-runner.cap",
            }
            protected = {
                **{
                    name: cfg.derived_capabilities_dir / path
                    for name, path in roles.items()
                },
                "root": data / "keys/master.key",
                "external": root / "etc/external.key",
                "environment": cfg.env_file,
                "ssh": home / ".ssh/id_test",
                "runner": cfg.runner_state_root / "private",
                "queue": data / "control/plugin-deployer/job",
                "training": data / "training/slots/node/private.token",
                "infra": data / "infra/postgres/private",
            }
            for path in protected.values():
                path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                path.write_text("private", encoding="utf-8")
                path.chmod(0o600)
            cfg.env_file.write_text(
                f"YOAO_MASTER_KEY_FILE={protected['external']}\n"
                f"YOAO_DEPLOYER_CAP_FILE={protected['deployer']}\n",
                encoding="utf-8",
            )
            (data / "media").mkdir()
            files = {k: str(v) for k, v in protected.items()}
            probe.write_text(
                f"#!{sys.executable} -S\n"
                "import json, os, sys, time\n"
                "from pathlib import Path\n"
                f"files = {files!r}\n"
                "role = os.environ['YOAO_SUPERVISOR_SERVICE']\n"
                "readable = []\n"
                "for name, path in files.items():\n"
                "    if role == 'plugin-deployer' and name in {'ssh', 'queue', 'runner'}: continue\n"
                "    try: Path(path).read_bytes()\n"
                "    except (FileNotFoundError, PermissionError): continue\n"
                "    readable.append(name)\n"
                "if role != 'plugin-deployer':\n"
                "    try: Path(files['queue']).write_text('modified')\n"
                "    except OSError: pass\n"
                "    else: raise SystemExit('queue writable')\n"
                "if role == 'celery-beat':\n"
                "    Path(sys.argv[sys.argv.index('--schedule') + 1]).write_text('beat')\n"
                f"elif Path({str(cfg.beat_schedule)!r}).exists():\n"
                "    raise SystemExit('Beat schedule exposed')\n"
                "report = json.dumps([role, sorted(readable)])\n"
                "if '--hold' in sys.argv:\n"
                "    Path('media/report').write_text(report)\n"
                "    time.sleep(60)\n"
                "else: print(report)\n",
                encoding="utf-8",
            )
            probe.chmod(0o700)
            env = {**os.environ, "HOME": str(home), "YOAO_SUPERVISOR_SERVICE": "api"}
            host_cli = [
                sys.executable,
                str(OPS_DIR / "yoao-host.py"),
                "--config",
                str(cfg.path),
            ]
            missing_bwrap = subprocess.run(
                [*host_cli, "run-worker", "default"],
                capture_output=True,
                text=True,
                env={**env, "PATH": str(home)},
                timeout=10,
            )
            self.assertNotEqual(missing_bwrap.returncode, 0)
            self.assertIn("host_isolation", missing_bwrap.stderr)

            for command, role, expected in (
                (
                    ("run-worker", "default"),
                    "celery-worker",
                    ["notification", "schedule"],
                ),
                (("run-worker", "gpu"), "celery-worker-gpu", ["channel"]),
                (("run-service", "celery-beat"), "celery-beat", []),
                (("run-service", "inference"), "inference", ["inference"]),
                (("run-service", "plugin-deployer"), "plugin-deployer", ["deployer"]),
            ):
                with self.subTest(role=role):
                    result = subprocess.run(
                        [*host_cli, *command],
                        capture_output=True,
                        text=True,
                        env=env,
                        timeout=10,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(json.loads(result.stdout), [role, expected])
                    if role == "celery-beat":
                        self.assertEqual(cfg.beat_schedule.read_text(), "beat")

            sup = HostSupervisor.from_runtime_config(cfg)
            try:
                sup.up(
                    [
                        HostServiceCommand(
                            "celery-worker-cpu", (str(probe), "--hold"), str(data)
                        )
                    ],
                    base_env={**env, **parse_env_file(cfg.env_file)},
                    runtime_config=cfg,
                )
                self.assertEqual(
                    json.loads((data / "media/report").read_text(encoding="utf-8")),
                    ["celery-worker-cpu", ["channel"]],
                )
            finally:
                sup.down(timeout_seconds=2)
            self.assertEqual(protected["queue"].read_text(encoding="utf-8"), "private")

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
            tmp_root = Path(tmp)
            env_file = tmp_root / "etc" / ".env"
            env_file.parent.mkdir(parents=True, exist_ok=True)
            env_file.write_text(
                "SECRET_KEY=host_test_secret_key_0123456789abcdef0123456789\n"
                "DATABASE_URL=postgresql+asyncpg://app:pw@127.0.0.1:5432/app\n"
                "REDIS_URL=redis://127.0.0.1:6399/0\n"
                "MIGRATION_DATABASE_URL=postgresql+asyncpg://mig:pw@127.0.0.1:5432/app\n"
                "INSIGHTS_REFRESH_DATABASE_URL=postgresql+asyncpg://ins:pw@127.0.0.1:5432/app\n"
                "YOAO_MASTER_KEY=ZmFrZS1rZXktMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA=\n",
                encoding="utf-8",
            )
            cfg = configure_runtime(
                path=tmp_root / "etc" / "runtime.json",
                program_dir=ROOT,
                data_dir=tmp_root / "data",
                cache_dir=tmp_root / "cache",
                tmp_dir=tmp_root / "tmp",
                env_file=env_file,
                python=Path(sys.executable),
                ports={"api": 18095},
            )
            seen_services: set[str] = set()
            for inst in instances:
                res = _sub.run(
                    [
                        sys.executable,
                        str(ROOT / "scripts" / "ops" / "yoao-host.py"),
                        "--config",
                        str(cfg.path),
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

            if _bwrap_userns_available():
                real_proc = _sub.Popen(
                    [
                        sys.executable,
                        str(ROOT / "scripts" / "ops" / "yoao-host.py"),
                        "--config",
                        str(cfg.path),
                        "run-worker",
                        "cpu",
                    ],
                    stdout=_sub.PIPE,
                    stderr=_sub.STDOUT,
                    text=True,
                )
                try:
                    deadline = _time.monotonic() + 25.0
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
                            real_proc.wait(timeout=5)
                    if real_proc.stdout is not None:
                        real_proc.stdout.close()

            api_python = sys.executable
            beat_env = build_service_env(
                "celery-beat",
                {
                    "PATH": os.environ.get("PATH", ""),
                    "SECRET_KEY": "host_test_secret_key_0123456789abcdef0123456789",
                    "DATABASE_URL": "postgresql+asyncpg://app:pw@127.0.0.1:5432/app",
                    "MIGRATION_DATABASE_URL": "postgresql+asyncpg://mig:pw@127.0.0.1:5432/app",
                    "INSIGHTS_REFRESH_DATABASE_URL": "postgresql+asyncpg://ins:pw@127.0.0.1:5432/app",
                    "YOAO_MASTER_KEY": "ZmFrZS1rZXktMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA=",
                },
            )
            self.assertEqual(beat_env.get("YOAO_DISABLE_DOTENV"), "1")
            check_code = (
                "import json, sys; from app.config import Settings; "
                "s = Settings(_env_file=sys.argv[1]); "
                "print(json.dumps({"
                "'migration_database_url': s.migration_database_url, "
                "'insights_refresh_database_url': s.insights_refresh_database_url, "
                "'yoao_master_key': s.yoao_master_key"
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
            self.assertFalse(loaded["yoao_master_key"])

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
            self.assertTrue(control["yoao_master_key"])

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
                continue
            for svc_name, svc_cfg in services.items():
                if not svc_name.startswith("celery-"):
                    continue
                env_cfg = svc_cfg.get("environment") or {}
                if svc_name == "celery-worker-jobs-recovery":
                    self.assertFalse(
                        svc_cfg.get("env_file"),
                        f"{compose_rel}:{svc_name} must remain bare without env_file",
                    )
                    self.assertNotIn("YOAO_MASTER_KEY", env_cfg)
                    self.assertNotIn("YOAO_MASTER_KEY_FILE", env_cfg)
                    continue
                self.assertEqual(
                    env_cfg.get("YOAO_MASTER_KEY"),
                    "",
                    f"{compose_rel}:{svc_name} missing YOAO_MASTER_KEY strip",
                )
                self.assertEqual(
                    env_cfg.get("YOAO_MASTER_KEY_FILE"),
                    "",
                    f"{compose_rel}:{svc_name} missing YOAO_MASTER_KEY_FILE strip",
                )

        with _tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            tok_file = root / "deployer-runner.cap"
            tok_file.write_text(
                "yoao_cap_deployer_runner_0123456789abcdef\n", encoding="utf-8"
            )
            os.chmod(tok_file, 0o600)
            master_file = root / "master.key"
            master_file.write_text(
                "ZmFrZS1tYXN0ZXIta2V5LTAxMjM0NTY3ODlhYmNkZWY=\n", encoding="utf-8"
            )
            os.chmod(master_file, 0o600)
            state_root = root / "deployer-state"
            state_root.mkdir(mode=0o700)

            base_env = {
                "PATH": os.environ.get("PATH", ""),
                "SECRET_KEY": "host_test_secret_key_0123456789abcdef0123456789",
                "DATABASE_URL": "postgresql+asyncpg://app:pw@127.0.0.1:5432/app",
                "YOAO_MASTER_KEY": "ZmFrZS1tYXN0ZXIta2V5LTAxMjM0NTY3ODlhYmNkZWY=",
                "YOAO_MASTER_KEY_FILE": str(master_file),
                "PLUGIN_DEPLOYER_STATE_ROOT": str(state_root),
                "PLUGIN_DEPLOYER_DOCKER_NETWORK": "yoao-plugins",
                "PLUGIN_DEPLOYER_ALLOWED_PORTS": "18190-18191",
            }
            api_scoped = build_service_env("api", base_env)
            self.assertIn("YOAO_MASTER_KEY", api_scoped)
            self.assertIn("YOAO_MASTER_KEY_FILE", api_scoped)

            non_api_services = [
                "plugin-deployer",
                "celery-beat",
                "migrate",
                "storage-gateway",
                "media-probe",
                "media",
                "mask-store",
                *(g.service_name for g in RUNTIME_WORKER_GROUPS),
            ]
            for svc in non_api_services:
                scoped = build_service_env(svc, base_env)
                self.assertNotIn("YOAO_MASTER_KEY", scoped, svc)
                self.assertNotIn("YOAO_MASTER_KEY_FILE", scoped, svc)

            env_file = root / ".env"
            env_file.write_text(
                "SECRET_KEY=host_test_secret_key_0123456789abcdef0123456789\n"
                "DATABASE_URL=postgresql+asyncpg://app:pw@127.0.0.1:5432/app\n"
                f"YOAO_MASTER_KEY_FILE={master_file}\n",
                encoding="utf-8",
            )
            api_python = sys.executable
            probe_code = (
                "import json, sys; from app.config import Settings; "
                "s = Settings(_env_file=sys.argv[1]); "
                "print(json.dumps({'master_key_file': s.yoao_master_key_file}))"
            )
            worker_env = build_service_env(
                "celery-worker-gpu",
                {
                    "PATH": os.environ.get("PATH", ""),
                    "SECRET_KEY": "host_test_secret_key_0123456789abcdef0123456789",
                    "DATABASE_URL": "postgresql+asyncpg://app:pw@127.0.0.1:5432/app",
                    "YOAO_MASTER_KEY_FILE": str(master_file),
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
                _json.loads(w_probe.stdout.strip().splitlines()[-1])["master_key_file"]
            )

            valid_env = {
                "YOAO_DEPLOYER_CAP_FILE": str(tok_file),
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

            missing_cap_proc = _sub.run(
                [
                    sys.executable,
                    str(ROOT / "scripts" / "ops" / "plugin-deployer-runner.py"),
                    "--preflight-only",
                    "--allow-no-docker",
                    "--token-file",
                    str(root / "nonexistent.cap"),
                    "--state-root",
                    str(state_root),
                    "--allowed-ports",
                    "18190-18191",
                ],
                env={"PATH": os.environ.get("PATH", "")},
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(missing_cap_proc.returncode, 1)
            missing_doc = _json.loads(missing_cap_proc.stdout)
            self.assertFalse(missing_doc["ok"])
            self.assertIn("deployer_token", missing_doc["failed_components"])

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
            expected_pkg_root = str(
                (secrets_dir.parent / "plugins" / "packages").resolve()
            )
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

    @unittest.skipUnless(_bwrap_userns_available(), "Linux bubblewrap with userns")
    def test_d0a_non_repo_flat_bundle_restart_repairing_and_systemd_render(
        self,
    ) -> None:
        import json as _json
        import shutil as _shutil
        import subprocess as _sub
        import tempfile as _tempfile
        import time as _time
        import urllib.request as _urlreq

        with _tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            prog_dir = base / "opt_yoao"
            data_dir = base / "var_data"
            cache_dir = base / "var_cache"
            tmp_dir = base / "var_tmp"
            tools_dir = base / "custom_tools"
            outside_cwd = base / "empty_cwd"
            for d in (
                prog_dir / "bin",
                prog_dir / "systemd",
                prog_dir / "lib" / "app" / "assembly",
                tools_dir,
                outside_cwd,
            ):
                d.mkdir(parents=True)
            _shutil.copytree(
                ROOT / "packages" / "filesystem-read" / "src" / "yoao_filesystem_read",
                prog_dir / "lib" / "yoao_filesystem_read",
            )
            py_wrapper = tools_dir / "python-custom"
            py_wrapper.write_text(
                f'#!/bin/sh\nexec {sys.executable!r} "$@"\n', encoding="utf-8"
            )
            py_wrapper.chmod(0o755)

            for name in (
                "yoao-host.py",
                "yoao-init.py",
                "yoao_host.py",
                "yoao_credentials.py",
                "yoao_runtime_config.py",
            ):
                (prog_dir / "bin" / name).write_bytes((OPS_DIR / name).read_bytes())

            (prog_dir / "bin" / "plugin-deployer-runner.py").write_text(
                "from __future__ import annotations\n"
                "import json, os, sys, time, urllib.request\n"
                "from pathlib import Path\n"
                "sys.path.insert(0, str(Path(__file__).resolve().parent))\n"
                "from yoao_runtime_config import bootstrap_runner_imports, bootstrap_runner_runtime\n"
                "bootstrap_runner_imports(Path(__file__))\n"
                "runtime_cfg, argv = bootstrap_runner_runtime(Path(__file__), sys.argv[1:])\n"
                "if '--preflight-only' in (argv or []):\n"
                "    from yoao_host import verify_plugin_deployer_preflight\n"
                "    pf = verify_plugin_deployer_preflight(env_map=os.environ, require_docker=False, runtime_config=runtime_cfg)\n"
                "    print(json.dumps(pf))\n"
                "    raise SystemExit(0 if pf['ok'] else 1)\n"
                "tok = Path(os.environ['YOAO_DEPLOYER_CAP_FILE']).read_text().strip()\n"
                "pair_file = Path(os.environ['PLUGIN_DEPLOYER_STATE_ROOT']) / 'paired.json'\n"
                "while True:\n"
                "    try:\n"
                "        req = urllib.request.Request(\n"
                "            os.environ['PLUGIN_DEPLOYER_API_URL'] + '/pair',\n"
                "            headers={'Authorization': f'Bearer {tok}'},\n"
                "        )\n"
                "        with urllib.request.urlopen(req, timeout=1.0) as resp:\n"
                "            doc = json.loads(resp.read().decode())\n"
                "            if doc.get('paired'):\n"
                "                pair_file.write_text(json.dumps({\n"
                "                    'api_url': os.environ['PLUGIN_DEPLOYER_API_URL'],\n"
                "                    'api_port': doc['port'],\n"
                "                    'uv_resolved': os.path.realpath(os.path.join(os.environ['PATH'].split(os.pathsep)[0], 'uv')),\n"
                "                    'cache_dir': os.environ['XDG_CACHE_HOME'],\n"
                "                    'tmp_dir': os.environ['TMPDIR'],\n"
                "                    'no_proxy': os.environ.get('NO_PROXY', ''),\n"
                "                }))\n"
                "    except Exception:\n"
                "        pass\n"
                "    time.sleep(0.05)\n",
                encoding="utf-8",
            )
            (prog_dir / "lib" / "app" / "__init__.py").write_text("", encoding="utf-8")
            (prog_dir / "lib" / "app" / "assembly" / "__init__.py").write_text(
                "", encoding="utf-8"
            )
            (prog_dir / "lib" / "app" / "assembly" / "runtime_manifest.py").write_bytes(
                (
                    ROOT / "apps" / "api" / "app" / "assembly" / "runtime_manifest.py"
                ).read_bytes()
            )
            for unit_file in (
                "yoao-host-api.service.in",
                "yoao-host-beat.service.in",
                "yoao-host-worker@.service.in",
                "yoao-plugin-deployer.service.in",
                "yoao-host.target",
            ):
                (prog_dir / "systemd" / unit_file).write_bytes(
                    (ROOT / "infra" / "systemd" / unit_file).read_bytes()
                )

            for tool_name in ("uv-custom", "ffmpeg-custom", "ffprobe-custom"):
                tool_bin = tools_dir / tool_name
                tool_bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
                tool_bin.chmod(0o755)
            real_uv = _shutil.which("uv") or str(tools_dir / "uv-custom")
            uv_target = tools_dir / "uv-custom"
            if real_uv != str(uv_target):
                uv_target.unlink()
                uv_target.symlink_to(real_uv)

            port_a = allocate_port("127.0.0.1", set())
            port_b = allocate_port("127.0.0.1", {port_a})
            runner_port = allocate_port("127.0.0.1", {port_a, port_b})
            runner_port_spec = f"{runner_port}-{runner_port + 4}"
            cfg_path = base / "etc" / "yoao-runtime.json"

            prog_snapshot_before = sorted(
                str(p.relative_to(prog_dir)) for p in prog_dir.rglob("*")
            )

            cli_env = {
                **os.environ,
                "PYTHONPYCACHEPREFIX": str(cache_dir / "pycache"),
            }

            _sub.run(
                [
                    str(py_wrapper),
                    str(prog_dir / "bin" / "yoao-host.py"),
                    "configure",
                    "--config",
                    str(cfg_path),
                    "--program-dir",
                    str(prog_dir),
                    "--data-dir",
                    str(data_dir),
                    "--cache-dir",
                    str(cache_dir),
                    "--tmp-dir",
                    str(tmp_dir),
                    "--python",
                    str(py_wrapper),
                    "--uv",
                    str(uv_target),
                    "--ffmpeg",
                    str(tools_dir / "ffmpeg-custom"),
                    "--ffprobe",
                    str(tools_dir / "ffprobe-custom"),
                    "--bind-host",
                    "127.0.0.1",
                    "--port",
                    f"api={port_a}",
                    "--runner-ports",
                    runner_port_spec,
                    "--database-url",
                    "postgresql+asyncpg://app:pw@127.0.0.1:5432/yoao",
                    "--redis-url",
                    "redis://127.0.0.1:6379/0",
                    "--s3-endpoint",
                    "127.0.0.1:9000",
                ],
                cwd=str(outside_cwd),
                env=cli_env,
                capture_output=True,
                text=True,
                check=True,
            )

            _sub.run(
                [
                    str(py_wrapper),
                    str(prog_dir / "bin" / "yoao-init.py"),
                    "init",
                    "--config",
                    str(cfg_path),
                    "--mode",
                    "bare-metal",
                    "--allow-no-docker",
                    "--capabilities",
                    "core",
                    "--json",
                ],
                cwd=str(outside_cwd),
                env=cli_env,
                capture_output=True,
                text=True,
                check=True,
            )

            chk_proc = _sub.run(
                [
                    str(py_wrapper),
                    str(prog_dir / "bin" / "yoao-host.py"),
                    "--config",
                    str(cfg_path),
                    "check",
                ],
                cwd=str(outside_cwd),
                env=cli_env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(
                chk_proc.returncode, 0, f"{chk_proc.stdout}\n{chk_proc.stderr}"
            )
            chk_doc = _json.loads(chk_proc.stdout)
            self.assertTrue(chk_doc["ok"], chk_doc)
            self.assertEqual(chk_doc["docker_invocations"], 0)

            cfg_a = load_runtime_config(cfg_path)
            rendered = render_host_systemd_units(cfg_a)
            for unit_path_str in rendered["units"].values():
                unit_content = Path(unit_path_str).read_text(encoding="utf-8")
                self.assertNotIn(
                    "@", [c for c in unit_content if "@DATA_DIR@" in unit_content]
                )
                self.assertNotIn("apps/api", unit_content)
                self.assertNotIn(".venv/bin/python", unit_content)

            api_stub_code = (
                "import http.server, json, os, pathlib, sys\n"
                "from yoao_inference_contract.master_key import derive_capability_token, resolve_master_key_bytes\n"
                "port = int(sys.argv[1])\n"
                "tok = derive_capability_token(resolve_master_key_bytes(auto_create=False), 'deployer_runner')\n"
                "marker = pathlib.Path(os.environ['DUCKDB_PATH']).parent / 'persisted.txt'\n"
                "marker.parent.mkdir(parents=True, exist_ok=True)\n"
                "if not marker.exists(): marker.write_text('dataset-1')\n"
                "class H(http.server.BaseHTTPRequestHandler):\n"
                "    def log_message(self, *a): pass\n"
                "    def do_GET(self):\n"
                "        ok = self.headers.get('Authorization') == f'Bearer {tok}'\n"
                "        self.send_response(200 if ok else 401)\n"
                "        self.end_headers()\n"
                "        self.wfile.write(json.dumps({'paired': ok, 'port': port, 'data': marker.read_text()}).encode())\n"
                "http.server.HTTPServer((os.environ.get('BIND_HOST', '127.0.0.1'), port), H).serve_forever()\n"
            )

            def _commands_for(c):
                return [
                    HostServiceCommand(
                        name="api",
                        argv=(str(c.python), "-c", api_stub_code, str(c.ports["api"])),
                        cwd=str(c.data_dir),
                        port=c.ports["api"],
                        singleton=True,
                    ),
                    HostServiceCommand(
                        name="celery-beat",
                        argv=(str(c.python), "-c", "import time; time.sleep(60)"),
                        cwd=str(c.data_dir),
                        singleton=True,
                    ),
                    HostServiceCommand(
                        name="celery-worker",
                        argv=(str(c.python), "-c", "import time; time.sleep(60)"),
                        cwd=str(c.data_dir),
                    ),
                    HostServiceCommand(
                        name="plugin-deployer",
                        argv=(
                            str(c.python),
                            str(c.resolve_runner_script()),
                            "--transport",
                            "http",
                        ),
                        cwd=str(c.data_dir),
                        singleton=True,
                    ),
                ]

            sup = HostSupervisor.from_runtime_config(cfg_a)
            env_a = {
                **os.environ,
                **parse_env_file(cfg_a.env_file),
                "HTTP_PROXY": "http://127.0.0.1:9",
                "http_proxy": "http://127.0.0.1:9",
                "HTTPS_PROXY": "http://127.0.0.1:9",
                "https_proxy": "http://127.0.0.1:9",
            }
            env_a.pop("NO_PROXY", None)
            env_a.pop("no_proxy", None)
            try:
                up_a = sup.up(
                    _commands_for(cfg_a), base_env=env_a, runtime_config=cfg_a
                )
                self.assertTrue(up_a["ok"])
                self.assertEqual(up_a["beat_count"], 1)
                self.assertEqual(up_a["runner_count"], 1)

                pair_file = cfg_a.runner_state_root / "paired.json"
                deadline = _time.monotonic() + 5.0
                while _time.monotonic() < deadline and not pair_file.is_file():
                    _time.sleep(0.05)
                self.assertTrue(
                    pair_file.is_file(), "Runner did not pair on initial port"
                )
                pair_a = _json.loads(pair_file.read_text(encoding="utf-8"))
                self.assertEqual(pair_a["api_port"], port_a)
                self.assertEqual(pair_a["cache_dir"], str(cache_dir))
                self.assertEqual(pair_a["tmp_dir"], str(tmp_dir))
                self.assertEqual(
                    pair_a["uv_resolved"], os.path.realpath(str(uv_target))
                )
                self.assertIn("127.0.0.1", pair_a["no_proxy"].split(","))

                cfg_b = with_ports(cfg_a, {"api": port_b})
                rst = sup.restart(
                    _commands_for(cfg_b),
                    base_env=env_a,
                    runtime_config=cfg_b,
                    timeout_seconds=5.0,
                )
                self.assertTrue(rst["ok"])
                self.assertEqual(rst["beat_count"], 1)
                self.assertEqual(rst["runner_count"], 1)

                deadline = _time.monotonic() + 5.0
                pair_b = {}
                while _time.monotonic() < deadline:
                    if pair_file.is_file():
                        pair_b = _json.loads(pair_file.read_text(encoding="utf-8"))
                        if pair_b.get("api_port") == port_b:
                            break
                    _time.sleep(0.05)
                self.assertEqual(pair_b.get("api_port"), port_b)
                self.assertEqual(pair_b.get("api_url"), f"http://127.0.0.1:{port_b}")

                tok = cfg_b.deployer_cap_file.read_text(encoding="utf-8").strip()
                req = _urlreq.Request(
                    f"http://127.0.0.1:{port_b}/pair",
                    headers={"Authorization": f"Bearer {tok}"},
                )
                opener = _urlreq.build_opener(_urlreq.ProxyHandler({}))
                with opener.open(req, timeout=2.0) as resp:
                    api_doc = _json.loads(resp.read().decode("utf-8"))
                self.assertEqual(api_doc["data"], "dataset-1")

                prog_snapshot_after = sorted(
                    str(p.relative_to(prog_dir)) for p in prog_dir.rglob("*")
                )
                self.assertEqual(prog_snapshot_before, prog_snapshot_after)
                self.assertEqual(list(outside_cwd.iterdir()), [])
            finally:
                down_res = sup.down(timeout_seconds=5.0)
                self.assertTrue(down_res["ok"])
                self.assertEqual(down_res["leftover_owned_processes"], [])
                self.assertEqual(down_res["leftover_descendant_pids"], [])

    def test_d0a_duplicate_start_early_exit_descendant_cleanup_and_identity_reclaim(
        self,
    ) -> None:
        import json as _json
        import subprocess as _sub
        import tempfile as _tempfile
        import time as _time
        from yoao_host import _process_start_ticks

        with _tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            sup = HostSupervisor(state_dir=base / "state")

            with self.assertRaises(HostSupervisorError) as dup_runner:
                sup.up(
                    [
                        HostServiceCommand(
                            name="plugin-deployer",
                            argv=(sys.executable, "-c", "import time; time.sleep(30)"),
                            cwd=tmp,
                            singleton=True,
                        ),
                        HostServiceCommand(
                            name="plugin-deployer-2",
                            argv=(
                                sys.executable,
                                "-c",
                                "import time; time.sleep(30)",
                                "plugin-deployer-runner.py",
                            ),
                            cwd=tmp,
                        ),
                    ],
                    base_env=os.environ,
                )
            self.assertEqual(dup_runner.exception.component, "plugin-deployer")

            child_pid_file = base / "early_grandchild.pid"
            forking_code = (
                "import os, subprocess, sys, time\n"
                "p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
                f"open({str(child_pid_file)!r}, 'w').write(str(p.pid))\n"
                "time.sleep(60)\n"
            )
            with self.assertRaises(HostSupervisorError) as early_err:
                sup.up(
                    [
                        HostServiceCommand(
                            name="celery-worker",
                            argv=(sys.executable, "-c", forking_code),
                            cwd=tmp,
                        ),
                        HostServiceCommand(
                            name="api",
                            argv=(
                                sys.executable,
                                "-c",
                                "import sys, time; time.sleep(0.05); sys.exit(2)",
                            ),
                            cwd=tmp,
                        ),
                    ],
                    base_env=os.environ,
                    startup_grace_seconds=0.35,
                )
            self.assertEqual(early_err.exception.component, "api")
            self.assertEqual(sup.status()["alive_count"], 0)
            if child_pid_file.is_file():
                grandchild_pid = int(child_pid_file.read_text(encoding="utf-8").strip())
                self.assertIsNone(_process_start_ticks(grandchild_pid))

            live_res = sup.up(
                [
                    HostServiceCommand(
                        name="celery-beat",
                        argv=(sys.executable, "-c", "import time; time.sleep(60)"),
                        cwd=tmp,
                        singleton=True,
                    ),
                    HostServiceCommand(
                        name="plugin-deployer",
                        argv=(sys.executable, "-c", "import time; time.sleep(60)"),
                        cwd=tmp,
                        singleton=True,
                    ),
                ],
                base_env=os.environ,
            )
            beat_pid = sup.status()["services"]["celery-beat"]["pid"]
            runner_pid = sup.status()["services"]["plugin-deployer"]["pid"]

            with self.assertRaises(HostSupervisorError):
                sup.up(
                    [
                        HostServiceCommand(
                            name="celery-beat",
                            argv=(sys.executable, "-c", "import time; time.sleep(60)"),
                            cwd=tmp,
                            singleton=True,
                        ),
                        HostServiceCommand(
                            name="plugin-deployer",
                            argv=(sys.executable, "-c", "import time; time.sleep(60)"),
                            cwd=tmp,
                            singleton=True,
                        ),
                    ],
                    base_env=os.environ,
                )
            st_after_dup = sup.status()
            self.assertEqual(st_after_dup["alive_count"], 2)
            self.assertEqual(st_after_dup["services"]["celery-beat"]["pid"], beat_pid)
            self.assertEqual(
                st_after_dup["services"]["plugin-deployer"]["pid"], runner_pid
            )

            unrelated = _sub.Popen(
                [sys.executable, "-c", "import time; time.sleep(60)"],
                start_new_session=True,
            )
            try:
                unrelated_ticks = _process_start_ticks(unrelated.pid) or "99999"
                state_path = base / "state" / "state.json"
                state_doc = _json.loads(state_path.read_text(encoding="utf-8"))
                state_doc["processes"]["foreign-wrong-ticks"] = {
                    "name": "foreign-wrong-ticks",
                    "pid": unrelated.pid,
                    "pgid": os.getpgid(unrelated.pid),
                    "start_ticks": "1",
                    "argv": [],
                    "log_path": "",
                    "port": None,
                    "launch_id": live_res["launch_id"],
                }
                state_doc["processes"]["foreign-wrong-launch"] = {
                    "name": "foreign-wrong-launch",
                    "pid": unrelated.pid,
                    "pgid": os.getpgid(unrelated.pid),
                    "start_ticks": unrelated_ticks,
                    "argv": [],
                    "log_path": "",
                    "port": None,
                    "launch_id": "different-launch-id",
                }
                state_path.write_text(_json.dumps(state_doc), encoding="utf-8")

                empty_ticks_rec = ManagedProcessRecord(
                    name="empty-ticks",
                    pid=unrelated.pid,
                    pgid=os.getpgid(unrelated.pid),
                    start_ticks="",
                    argv=[],
                    log_path="",
                    launch_id=live_res["launch_id"],
                )
                if platform.system().lower() == "linux":
                    self.assertFalse(is_owned_process_alive(empty_ticks_rec))

                down_res = sup.down(timeout_seconds=5.0)
                self.assertTrue(down_res["ok"])
                self.assertEqual(down_res["leftover_owned_processes"], [])
                self.assertEqual(down_res["leftover_descendant_pids"], [])
                self.assertIsNone(
                    unrelated.poll(),
                    "Unrelated process with mismatched identity must never be killed",
                )
            finally:
                unrelated.terminate()
                unrelated.wait(timeout=5)

            crash_child_file = base / "supervise_grandchild.pid"
            crash_fork_code = (
                "import subprocess, sys, time\n"
                "p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
                f"open({str(crash_child_file)!r}, 'w').write(str(p.pid))\n"
                "time.sleep(60)\n"
            )
            sup.up(
                [
                    HostServiceCommand(
                        name="celery-worker",
                        argv=(sys.executable, "-c", crash_fork_code),
                        cwd=tmp,
                    ),
                    HostServiceCommand(
                        name="api",
                        argv=(
                            sys.executable,
                            "-c",
                            "import sys, time; time.sleep(0.45); sys.exit(1)",
                        ),
                        cwd=tmp,
                    ),
                ],
                base_env=os.environ,
                startup_grace_seconds=0.15,
            )
            with self.assertRaises(HostSupervisorError) as sup_err:
                sup.supervise(poll_interval=0.05, max_duration=3.0)
            self.assertEqual(sup_err.exception.component, "api")
            self.assertEqual(sup.status()["alive_count"], 0)
            _time.sleep(0.05)
            if crash_child_file.is_file():
                sup_grandchild = int(
                    crash_child_file.read_text(encoding="utf-8").strip()
                )
                self.assertIsNone(_process_start_ticks(sup_grandchild))

    def test_d0a_minimal_credentials_single_manifest_source_and_permission_invariance(
        self,
    ) -> None:
        import yoao_host as _yh
        from app.assembly.runtime_manifest import (
            PRIVILEGED_ENV_KEYS,
            RUNTIME_WORKER_GROUPS,
            service_privileged_env_keys,
        )

        self.assertFalse(hasattr(_yh, "_SERVICE_ALLOWED_PRIVILEGE_KEYS"))
        self.assertFalse(hasattr(_yh, "_SENSITIVE_PRIVILEGE_KEYS"))
        self.assertFalse(hasattr(_yh, "ROOT"))

        full_env = {k: f"secret-{k}" for k in PRIVILEGED_ENV_KEYS}
        full_env["PLUGIN_SECURITY_PROFILE"] = "strict"

        all_services = [
            "api",
            "celery-beat",
            "plugin-deployer",
            "migrate",
            "inference",
            "storage-gateway",
            "media-probe",
            "media",
            "mask-store",
            *(g.service_name for g in RUNTIME_WORKER_GROUPS),
        ]
        for svc in all_services:
            scoped = build_service_env(svc, full_env)
            present_priv = set(scoped) & set(PRIVILEGED_ENV_KEYS)
            self.assertEqual(present_priv, set(service_privileged_env_keys(svc)), svc)
            self.assertEqual(scoped["PLUGIN_SECURITY_PROFILE"], "strict")

        extracted, rest = extract_config_arg(["--config", "/tmp/rt.json", "--once"])
        self.assertEqual(extracted, "/tmp/rt.json")
        self.assertEqual(rest, ["--once"])

        import subprocess as _sub
        import tempfile as _tempfile
        from yoao_runtime_config import discover_python_paths

        discovered_roots = discover_python_paths(ROOT)
        with _tempfile.TemporaryDirectory() as non_repo_cwd:
            probe_code = (
                "import sys\n"
                "from pathlib import Path\n"
                f"runner = Path({str(ROOT / 'scripts/ops/plugin-deployer-runner.py')!r})\n"
                "sys.path.insert(0, str(runner.parent))\n"
                "from yoao_runtime_config import bootstrap_runner_imports, bootstrap_runner_runtime\n"
                "bootstrap_runner_imports(runner)\n"
                "cfg, rem = bootstrap_runner_runtime(runner, ['--once'])\n"
                "assert cfg is None and rem == ['--once']\n"
                "import app.assembly.runtime_manifest, yoao, yoao_inference, yoao_media_probe, yoao_media_runtime, yoao_mask_store_runtime, yoao_storage_gateway_runtime\n"
                "print('COMPOSE_FALLBACK_OK')\n"
            )
            probe_res = _sub.run(
                [sys.executable, "-c", probe_code],
                cwd=non_repo_cwd,
                env={
                    "PATH": os.environ.get("PATH", ""),
                    "YOAO_RUNTIME_CONFIG": "",
                },
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertIn("COMPOSE_FALLBACK_OK", probe_res.stdout)
            self.assertGreaterEqual(len(discovered_roots), 8)


if __name__ == "__main__":
    unittest.main()
