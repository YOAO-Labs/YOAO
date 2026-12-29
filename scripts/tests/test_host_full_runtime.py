from __future__ import annotations

import http.server
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
OPS_DIR = ROOT / "scripts" / "ops"
SDK_SRC = ROOT / "packages" / "python-sdk" / "src"
API_DIR = ROOT / "apps" / "api"

for p in (OPS_DIR, SDK_SRC, API_DIR):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from app.assembly import runtime_manifest  # noqa: E402
from yoao_host import (  # noqa: E402
    HostSupervisorError,
    build_host_service_plan,
    build_native_launch_plan,
    build_service_env,
    check_no_dev_defaults,
    verify_workspace_ownership,
)
from yoao_runtime_config import ManagedInfraConfig, configure_runtime  # noqa: E402


def _yoao_host_bin() -> Path | None:
    for profile in ("release", "debug"):
        cand = ROOT / "native" / "target" / profile / "yoao-host"
        if cand.is_file() and os.access(cand, os.X_OK):
            return cand
    return None


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _write_fake_bin(path: Path, body: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"#!{sys.executable}\n{body}\n", encoding="utf-8")
    path.chmod(0o755)
    return path


class RuntimeManifestSingleSourceTests(unittest.TestCase):
    def test_queue_beat_and_privilege_plan_derives_from_authoritative_sources(
        self,
    ) -> None:
        routes_path = API_DIR / "app" / "modules" / "jobs" / "queue_routes.json"
        for edition in ("personal", "team"):
            plan = runtime_manifest.export_subscription_and_privilege_plan(
                routes_path, edition=edition
            )
            self.assertTrue(plan["ok"], f"edition={edition} uncovered: {plan}")
            self.assertEqual(plan["uncovered_queues"], [])
            self.assertEqual(plan["beat_uncovered_queues"], [])
            self.assertEqual(
                plan["worker_group_count"], len(runtime_manifest.RUNTIME_WORKER_GROUPS)
            )
            self.assertGreater(len(plan["beat_schedule"]), 0)

            priv = plan["privilege_manifest"]
            self.assertIn("api", priv["allowed_services"])
            self.assertIn("celery-beat", priv["allowed_services"])
            self.assertIn("LOCAL_SESSION_BOOTSTRAP_SECRET", priv["privileged_env_keys"])
            self.assertIn(
                "LOCAL_SESSION_BOOTSTRAP_SECRET_FILE",
                priv["service_allowed_env"]["api"],
            )
            for svc in priv["allowed_services"]:
                if svc != "api":
                    self.assertNotIn(
                        "YOAO_MASTER_KEY", priv["service_allowed_env"][svc]
                    )
                    self.assertNotIn(
                        "LOCAL_SESSION_BOOTSTRAP_SECRET",
                        priv["service_allowed_env"][svc],
                    )
                if svc != "celery-worker-export":
                    self.assertNotIn(
                        "EXPORT_EXECUTION_DATABASE_URL",
                        priv["service_allowed_env"][svc],
                    )
                if svc != "celery-worker-jobs-recovery":
                    self.assertNotIn(
                        "JOBS_DISPATCH_DATABASE_URL",
                        priv["service_allowed_env"][svc],
                    )
                if svc != "celery-worker-maintenance":
                    self.assertNotIn(
                        "INSIGHTS_REFRESH_DATABASE_URL",
                        priv["service_allowed_env"][svc],
                    )
                if svc != "plugin-deployer":
                    self.assertNotIn(
                        "YOAO_DEPLOYER_CAP_FILE",
                        priv["service_allowed_env"][svc],
                    )

        personal_plan = runtime_manifest.export_subscription_and_privilege_plan(
            routes_path, edition="personal"
        )
        team_plan = runtime_manifest.export_subscription_and_privilege_plan(
            routes_path, edition="team"
        )
        self.assertLessEqual(
            len(personal_plan["beat_schedule"]), len(team_plan["beat_schedule"])
        )

    def test_negative_privilege_isolation_strips_cross_service_credentials(
        self,
    ) -> None:
        ambient = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "SECRET_KEY": "prod_random_secret_key_0123456789abcdef0123456789",
            "DATABASE_URL": "postgresql+asyncpg://yoao_app:strongpw@127.0.0.1:25432/yoao",
            "REDIS_URL": "redis://:strongredis@127.0.0.1:26379/0",
            "S3_ACCESS_KEY": "yoao_s3_access",
            "S3_SECRET_KEY": "yoao_s3_secret_strong",
            "YOAO_MASTER_KEY": "ZmFrZS1tYXN0ZXIta2V5LTAwMDAwMDAwMDAwMDAwMDA=",
            "LOCAL_SESSION_BOOTSTRAP_SECRET": "bootstrap-secret-value-only-for-api",
            "MIGRATION_DATABASE_URL": "postgresql://mig:pw@127.0.0.1:25432/yoao",
            "EXPORT_EXECUTION_DATABASE_URL": "postgresql://exp:pw@127.0.0.1:25432/yoao",
            "JOBS_DISPATCH_DATABASE_URL": "postgresql://jd:pw@127.0.0.1:25432/yoao",
            "JOBS_PUBLICATION_DATABASE_URL": "postgresql://jp:pw@127.0.0.1:25432/yoao",
            "ASSETS_CELERY_IMAGE_DATABASE_URL": "postgresql://im:pw@127.0.0.1:25432/yoao",
            "INSIGHTS_REFRESH_DATABASE_URL": "postgresql://ins:pw@127.0.0.1:25432/yoao",
            "YOAO_DEPLOYER_CAP_FILE": "/tmp/fake-deployer.cap",
        }
        recovery = build_service_env("celery-worker-jobs-recovery", ambient)
        self.assertEqual(
            {key for key in recovery if key.endswith("_DATABASE_URL")},
            {"JOBS_DISPATCH_DATABASE_URL", "JOBS_PUBLICATION_DATABASE_URL"},
        )
        image = build_service_env("celery-worker-image-pyramid", ambient)
        self.assertIn("ASSETS_CELERY_IMAGE_DATABASE_URL", image)
        self.assertNotIn("JOBS_PUBLICATION_DATABASE_URL", image)
        beat = build_service_env("celery-beat", ambient)
        self.assertFalse(any(key.endswith("_DATABASE_URL") for key in beat))
        worker_env = build_service_env("celery-worker", ambient)
        self.assertNotIn("YOAO_MASTER_KEY", worker_env)
        self.assertNotIn("LOCAL_SESSION_BOOTSTRAP_SECRET", worker_env)
        self.assertNotIn("MIGRATION_DATABASE_URL", worker_env)
        self.assertNotIn("EXPORT_EXECUTION_DATABASE_URL", worker_env)
        self.assertNotIn("JOBS_DISPATCH_DATABASE_URL", worker_env)
        self.assertNotIn("INSIGHTS_REFRESH_DATABASE_URL", worker_env)
        self.assertNotIn("YOAO_DEPLOYER_CAP_FILE", worker_env)

        export_env = build_service_env("celery-worker-export", ambient)
        self.assertIn("EXPORT_EXECUTION_DATABASE_URL", export_env)
        self.assertNotIn("JOBS_DISPATCH_DATABASE_URL", export_env)
        self.assertNotIn("YOAO_MASTER_KEY", export_env)

        api_env = build_service_env("api", ambient)
        self.assertIn("YOAO_MASTER_KEY", api_env)
        self.assertIn("LOCAL_SESSION_BOOTSTRAP_SECRET", api_env)
        self.assertNotIn("MIGRATION_DATABASE_URL", api_env)
        self.assertNotIn("EXPORT_EXECUTION_DATABASE_URL", api_env)

    def test_cli_export_subscriptions_matches_manifest(self) -> None:
        proc = subprocess.run(
            [
                sys.executable,
                str(OPS_DIR / "yoao-host.py"),
                "export-subscriptions",
                "--edition",
                "personal",
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        data = json.loads(proc.stdout)
        self.assertTrue(data["ok"])
        self.assertEqual(data["edition"], "personal")
        self.assertIn("privilege_manifest", data)
        self.assertIn("worker_queues", data)
        self.assertEqual(
            data["beat_schedule"]["check-and-apply-idle-plugin-updates"],
            {
                "task": "app.workers.plugin_updates.check_and_apply_idle_plugin_updates",
                "queue": "default",
            },
        )
        self.assertEqual(
            data["beat_schedule"]["recover-job-dispatches"]["queue"], "jobs.recovery"
        )


class HostLaunchPlanGuardrailTests(unittest.TestCase):
    def test_managed_queue_scope_and_worker_limits(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            cfg = configure_runtime(
                path=root / "runtime.json",
                program_dir=ROOT,
                data_dir=root / "data",
                cache_dir=root / "cache",
                tmp_dir=root / "tmp",
                python=Path(sys.executable),
                bind_host="127.0.0.1",
                ports={"api": 28080},
                services=(),
                managed_infra=ManagedInfraConfig(
                    enabled=True,
                    queue_port=26379,
                    queue_bin=root / "broker",
                    queue_dotnet_root=root / "dotnet",
                    windows_task_memory_kib=1_200_000,
                ),
            )
            base = {
                "REDIS_URL": "redis://:random%40password@127.0.0.1:26379/0",
                "POSTGRES_PASSWORD": "bootstrap-only",
                "YOAO_MANAGED_REDIS_PASSWORD": "bootstrap-only",
                "CELERY_BROKER_URL": "redis://unmanaged.invalid:6379/0",
                "Celery_Result_Backend": "redis://unmanaged.invalid:6379/1",
                "celery_worker_pool": "solo",
                "celery_custom_worker_pool": "ambient.invalid:Pool",
                "CELERY_CUSTOM_WORKER_POOL": "ambient.invalid:Pool",
                "CORS_ALLOW_ORIGINS": "https://unmanaged.invalid",
                "local_session_allowed_hosts": "unmanaged.invalid",
                "SECRET_KEY": "test-secret-from-private-env-file",
            }

            def export(url: str):
                return build_native_launch_plan(
                    cfg,
                    base_env={**base, "REDIS_URL": url},
                    include_init_steps=False,
                    selected_services={"api"},
                )

            for url in (
                "redis://127.0.0.1:26379/0",
                "redis://:pw@127.0.0.1:26378/0",
                "redis://:pw@external.invalid:26379/0",
                "redis://:pw@127.0.0.1:26379/1",
                "redis://:bad%0Aconfig@127.0.0.1:26379/0",
            ):
                with self.subTest(url=url), self.assertRaises(HostSupervisorError):
                    export(url)
            plan = export(base["REDIS_URL"])
            (queue,) = plan["infra_services"]
            self.assertEqual(queue["readiness_probe"]["password"], "random@password")
            self.assertNotIn("password", " ".join(queue["argv"]))
            self.assertFalse({"REDIS_URL", "SECRET_KEY"} & queue["env"].keys())
            (api,) = plan["services"]
            self.assertEqual(api["env"]["REDIS_URL"], base["REDIS_URL"])
            self.assertEqual(api["env"]["CORS_ALLOW_ORIGINS"], cfg.api_url)
            self.assertEqual(api["env"]["LOCAL_SESSION_ALLOWED_ORIGINS"], cfg.api_url)
            self.assertEqual(
                api["env"]["LOCAL_SESSION_ALLOWED_HOSTS"], "127.0.0.1:28080"
            )
            self.assertNotIn("local_session_allowed_hosts", api["env"])
            self.assertNotIn("CELERY_BROKER_URL", api["env"])
            for role in ("plugin-deployer", "migrate"):
                scoped = build_service_env(role, base, runtime_config=cfg)
                self.assertNotIn("POSTGRES_PASSWORD", scoped)
                self.assertNotIn("YOAO_MANAGED_REDIS_PASSWORD", scoped)
                self.assertNotIn("REDIS_URL", scoped)
                self.assertNotIn("CELERY_BROKER_URL", scoped)
                self.assertFalse([k for k in scoped if k.upper().startswith("CELERY_")])
            self.assertNotIn("CELERY_CUSTOM_WORKER_POOL", api["env"])
            for command in build_host_service_plan(cfg):
                env = build_service_env(command.name, base, runtime_config=cfg)
                if sys.platform == "win32" and command.name.startswith("celery-worker"):
                    self.assertIn("--pool=custom", command.argv)
                    self.assertEqual(
                        env["CELERY_CUSTOM_WORKER_POOL"],
                        "app.workers.windows_pool:TaskPool",
                    )
                    expected = (
                        1572864
                        if command.name == "celery-worker-image-pyramid"
                        else 1200000
                    )
                    self.assertIn(f"--max-memory-per-child={expected}", command.argv)
                else:
                    self.assertNotIn("--pool=custom", command.argv)
                    self.assertNotIn("CELERY_CUSTOM_WORKER_POOL", env)

    def test_rejects_dev_defaults_non_loopback_and_team_ownership(self) -> None:
        self.assertEqual(
            check_no_dev_defaults(
                {
                    "SECRET_KEY": "strong_random_secret_0123456789abcdef",
                    "S3_ACCESS_KEY": "yoao_personal_ak",
                    "S3_SECRET_KEY": "yoao_personal_sk_987654321",
                    "DATABASE_URL": "postgresql+asyncpg://yoao_app:randpw@127.0.0.1:25432/yoao",
                }
            ),
            [],
        )
        bad_violations = check_no_dev_defaults(
            {
                "SECRET_KEY": "dev-secret-change-in-production",
                "S3_ACCESS_KEY": "minioadmin",
                "S3_SECRET_KEY": "minioadmin",
                "DATABASE_URL": "postgresql+asyncpg://user:pass@127.0.0.1:5432/annotation",
                "BOOTSTRAP_ADMIN_PASSWORD": "123456",
            }
        )
        self.assertGreaterEqual(len(bad_violations), 4)

        with tempfile.TemporaryDirectory(prefix="yoao-d3b1-guard-") as tmp:
            root = Path(tmp)
            data_dir = root / "data"
            data_dir.mkdir(parents=True)
            marker = data_dir / ".yoao-workspace-owner.json"
            marker.write_text(json.dumps({"edition": "team"}), encoding="utf-8")
            ok, msg = verify_workspace_ownership(data_dir, "personal")
            self.assertFalse(ok)
            self.assertIn("team", msg)

            unowned_dir = root / "unowned"
            (unowned_dir / "infra" / "postgres").mkdir(parents=True)
            (unowned_dir / "infra" / "postgres" / "PG_VERSION").write_text(
                "16\n", encoding="utf-8"
            )
            ok2, msg2 = verify_workspace_ownership(unowned_dir, "personal")
            self.assertFalse(ok2)
            self.assertIn("PG_VERSION", msg2)

    def test_full_plan_builder_orders_infra_init_and_app_services(self) -> None:
        with tempfile.TemporaryDirectory(prefix="yoao-d3b1-plan-") as tmp:
            root = Path(tmp)
            pg_bin = _write_fake_bin(
                root / "bin" / "postgres", "import time; time.sleep(1)"
            )
            s3_bin = _write_fake_bin(
                root / "bin" / "rustfs", "import time; time.sleep(1)"
            )
            q_bin = _write_fake_bin(
                root / "bin" / "valkey-server", "import time; time.sleep(1)"
            )
            spa_dir = root / "spa"
            spa_dir.mkdir()
            (spa_dir / "index.html").write_text("<html></html>", encoding="utf-8")

            pg_port, s3_port, q_port, api_port, inf_port = (
                _free_port(),
                _free_port(),
                _free_port(),
                _free_port(),
                _free_port(),
            )
            env_file = root / "etc" / ".env"
            env_file.parent.mkdir(parents=True)
            env_file.write_text(
                f"SECRET_KEY=personal_strong_secret_key_0123456789abcdef0123456789\n"
                f"DATABASE_URL=postgresql+asyncpg://yoao_app:randpw123@127.0.0.1:{pg_port}/yoao\n"
                f"MIGRATION_DATABASE_URL=postgresql://yoao_mig:randpw456@127.0.0.1:{pg_port}/yoao\n"
                f"REDIS_URL=redis://:randredis@127.0.0.1:{q_port}/0\n"
                f"S3_ENDPOINT=127.0.0.1:{s3_port}\n"
                f"S3_ACCESS_KEY=yoao_personal_ak_01\n"
                f"S3_SECRET_KEY=yoao_personal_sk_01_strong\n",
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
                bind_host="127.0.0.1",
                ports={"api": api_port, "inference": inf_port},
                services=("inference", "plugin-deployer"),
                managed_infra=ManagedInfraConfig(
                    enabled=True,
                    edition="personal",
                    runtime_mode="desktop",
                    postgres_port=pg_port,
                    s3_port=s3_port,
                    queue_port=q_port,
                    postgres_bin_dir=pg_bin.parent,
                    s3_bin=s3_bin,
                    queue_bin=q_bin,
                    spa_dist_dir=spa_dir,
                    s3_proxy_prefix="/s3",
                ),
            )
            env_map = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "SECRET_KEY": "personal_strong_secret_key_0123456789abcdef0123456789",
                "DATABASE_URL": f"postgresql+asyncpg://yoao_app:randpw123@127.0.0.1:{pg_port}/yoao",
                "MIGRATION_DATABASE_URL": f"postgresql://yoao_mig:randpw456@127.0.0.1:{pg_port}/yoao",
                "REDIS_URL": f"redis://:randredis@127.0.0.1:{q_port}/0",
                "S3_ENDPOINT": f"127.0.0.1:{s3_port}",
                "S3_ACCESS_KEY": "yoao_personal_ak_01",
                "S3_SECRET_KEY": "yoao_personal_sk_01_strong",
            }
            real_which = shutil.which

            def fake_which(name: str, *args, **kwargs):
                if name == "bwrap":
                    return "/usr/bin/bwrap"
                return real_which(name, *args, **kwargs)

            with mock.patch("yoao_host.shutil.which", side_effect=fake_which):
                plan = build_native_launch_plan(cfg, base_env=env_map)
                self.assertTrue(plan["loopback_only"])
                self.assertEqual(
                    [s["name"] for s in plan["infra_services"]],
                    ["postgres", "object-storage", "queue"],
                )
                self.assertEqual(
                    [s["readiness_probe"]["kind"] for s in plan["infra_services"]],
                    ["postgres", "http", "redis"],
                )
                self.assertEqual(
                    [s["name"] for s in plan["init_steps"]],
                    [
                        "init-credentials",
                        "migrate",
                        "storage-check",
                        "personal-bootstrap",
                    ],
                )
                app_names = [s["name"] for s in plan["services"]]
                self.assertLess(app_names.index("inference"), app_names.index("api"))
                self.assertLess(
                    app_names.index("api"), app_names.index("celery-worker")
                )
                self.assertLess(app_names.index("api"), app_names.index("celery-beat"))
                self.assertLess(
                    app_names.index("api"), app_names.index("plugin-deployer")
                )
                api_entry = next(s for s in plan["services"] if s["name"] == "api")
                self.assertEqual(api_entry["env"]["YOAO_SPA_DIST_DIR"], str(spa_dir))
                self.assertEqual(api_entry["env"]["YOAO_S3_PROXY_PREFIX"], "/s3")
                self.assertEqual(api_entry["env"]["S3_PUBLIC_URL"], "/s3")

                bad_env = {
                    **env_map,
                    "S3_ACCESS_KEY": "minioadmin",
                    "S3_SECRET_KEY": "minioadmin",
                }
                with self.assertRaises(HostSupervisorError):
                    build_native_launch_plan(cfg, base_env=bad_env)
                for key, value in (
                    ("S3_ACCESS_KEY", ""),
                    ("S3_SECRET_KEY", "rustfsadmin"),
                    ("S3_ENDPOINT", f"external.invalid:{s3_port}"),
                    ("S3_USE_SSL", "true"),
                ):
                    with self.subTest(key=key), self.assertRaises(HostSupervisorError):
                        build_native_launch_plan(cfg, base_env={**env_map, key: value})

            if sys.platform == "linux":
                with mock.patch(
                    "yoao_host.shutil.which",
                    side_effect=lambda name, *args, **kwargs: (
                        None if name == "bwrap" else real_which(name, *args, **kwargs)
                    ),
                ):
                    with self.assertRaises(HostSupervisorError) as missing_bwrap:
                        build_native_launch_plan(cfg, base_env=env_map)
                    self.assertIn("host_isolation", str(missing_bwrap.exception))


class NativeHostLifecycleTests(unittest.TestCase):
    def test_native_full_runtime_from_empty_non_repo_dir_rollback_and_restart(
        self,
    ) -> None:
        host_bin = _yoao_host_bin()
        if host_bin is None:
            self.skipTest("native yoao-host binary not built")

        with tempfile.TemporaryDirectory(prefix="yoao-d3b1-live-") as tmp:
            root = Path(tmp).resolve()
            non_repo_cwd = root / "clean-empty-cwd"
            non_repo_cwd.mkdir()
            data_dir = root / "data"
            state_dir = data_dir / "host"
            data_dir.mkdir(parents=True)
            user_data = data_dir / "annotations.keep"
            user_data.write_text("user-owned-data\n", encoding="utf-8")

            pg_port = _free_port()
            s3_port = _free_port()
            q_port = _free_port()
            api_port = _free_port()
            order_log = root / "order.log"

            pg_script = _write_fake_bin(
                root / "bin" / "pg-sim",
                f"""
import socket
open({str(order_log)!r}, 'a').write('postgres\\n')
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(('127.0.0.1', {pg_port}))
s.listen(8)
while True:
    c, _ = s.accept()
    c.recv(8)
    c.sendall(b'N')
    c.close()
""",
            )
            s3_script = _write_fake_bin(
                root / "bin" / "s3-sim",
                f"""
import socket
open({str(order_log)!r}, 'a').write('object-storage\\n')
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(('127.0.0.1', {s3_port}))
s.listen(8)
while True:
    c, _ = s.accept()
    c.recv(256)
    c.sendall(b'HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\n\\r\\nok')
    c.close()
""",
            )
            q_script = _write_fake_bin(
                root / "bin" / "q-sim",
                f"""
import socket
open({str(order_log)!r}, 'a').write('queue\\n')
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(('127.0.0.1', {q_port}))
s.listen(8)
while True:
    c, _ = s.accept()
    c.recv(64)
    c.sendall(b'+PONG\\r\\n')
    c.close()
""",
            )
            api_script = _write_fake_bin(
                root / "bin" / "api-sim",
                f"""
import socket
open({str(order_log)!r}, 'a').write('api\\n')
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(('127.0.0.1', {api_port}))
s.listen(8)
while True:
    c, _ = s.accept()
    c.recv(256)
    c.sendall(b'HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\n\\r\\nok')
    c.close()
""",
            )
            worker_script = _write_fake_bin(
                root / "bin" / "worker-sim",
                f"""
import sys, time
with open({str(order_log)!r}, 'a') as f:
    f.write(sys.argv[1] + '\\n')
time.sleep(30)
""",
            )
            init_ok_script = _write_fake_bin(
                root / "bin" / "init-ok",
                f"""
import sys
open({str(order_log)!r}, 'a').write('init:' + sys.argv[1] + '\\n')
""",
            )
            init_fail_script = _write_fake_bin(
                root / "bin" / "init-fail",
                """
import sys
print("DATABASE_URL=postgresql://mig:super_secret_pw@127.0.0.1:25432/yoao", flush=True)
sys.exit(3)
""",
            )

            routes_path = API_DIR / "app" / "modules" / "jobs" / "queue_routes.json"
            sub_plan = runtime_manifest.export_subscription_and_privilege_plan(
                routes_path, edition="personal"
            )
            base_env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin")}
            plan = {
                "schema_version": 2,
                "service_slot": "d3b1-nonrepo",
                "state_dir": str(state_dir),
                "bind_host": "127.0.0.1",
                "allow_custom_service_names": False,
                "loopback_only": True,
                "data_ownership": {
                    "edition": "personal",
                    "data_dir": str(data_dir),
                    "marker_file": str(data_dir / ".yoao-workspace-owner.json"),
                    "reject_dev_defaults": True,
                },
                "privilege_manifest": sub_plan["privilege_manifest"],
                "infra_services": [
                    {
                        "name": "postgres",
                        "argv": [str(pg_script)],
                        "cwd": str(non_repo_cwd),
                        "port": pg_port,
                        "singleton": True,
                        "phase": "infra",
                        "depends_on": [],
                        "readiness_probe": {
                            "kind": "postgres",
                            "host": "127.0.0.1",
                            "port": pg_port,
                        },
                        "env": base_env,
                    },
                    {
                        "name": "object-storage",
                        "argv": [str(s3_script)],
                        "cwd": str(non_repo_cwd),
                        "port": s3_port,
                        "singleton": True,
                        "phase": "infra",
                        "depends_on": ["postgres"],
                        "readiness_probe": {
                            "kind": "http",
                            "host": "127.0.0.1",
                            "port": s3_port,
                            "path": "/health",
                            "expected_statuses": [200],
                        },
                        "env": base_env,
                    },
                    {
                        "name": "queue",
                        "argv": [str(q_script)],
                        "cwd": str(non_repo_cwd),
                        "port": q_port,
                        "singleton": True,
                        "phase": "infra",
                        "depends_on": ["object-storage"],
                        "readiness_probe": {
                            "kind": "redis",
                            "host": "127.0.0.1",
                            "port": q_port,
                        },
                        "env": base_env,
                    },
                ],
                "init_steps": [
                    {
                        "name": "init-credentials",
                        "argv": [str(init_ok_script), "credentials"],
                        "cwd": str(non_repo_cwd),
                        "env": base_env,
                    },
                    {
                        "name": "migrate",
                        "argv": [str(init_ok_script), "migrate"],
                        "cwd": str(non_repo_cwd),
                        "env": base_env,
                    },
                    {
                        "name": "personal-bootstrap",
                        "argv": [str(init_ok_script), "personal"],
                        "cwd": str(non_repo_cwd),
                        "env": base_env,
                    },
                ],
                "services": [
                    {
                        "name": "api",
                        "argv": [str(api_script)],
                        "cwd": str(non_repo_cwd),
                        "port": api_port,
                        "singleton": True,
                        "phase": "app",
                        "depends_on": ["queue"],
                        "readiness_probe": {
                            "kind": "http",
                            "host": "127.0.0.1",
                            "port": api_port,
                            "path": "/health",
                            "expected_statuses": [200],
                        },
                        "env": base_env,
                    },
                    {
                        "name": "celery-worker",
                        "argv": [str(worker_script), "celery-worker"],
                        "cwd": str(non_repo_cwd),
                        "port": None,
                        "singleton": False,
                        "phase": "app",
                        "depends_on": ["api"],
                        "env": base_env,
                    },
                    {
                        "name": "celery-beat",
                        "argv": [str(worker_script), "celery-beat"],
                        "cwd": str(non_repo_cwd),
                        "port": None,
                        "singleton": True,
                        "phase": "app",
                        "depends_on": ["api"],
                        "env": base_env,
                    },
                ],
            }

            fail_plan = json.loads(json.dumps(plan))
            fail_plan["init_steps"][1]["argv"] = [str(init_fail_script)]
            fail_plan_path = root / "fail-plan.json"
            fail_plan_path.write_text(json.dumps(fail_plan), encoding="utf-8")

            fail_up = subprocess.run(
                [str(host_bin), "--plan", str(fail_plan_path), "up"],
                cwd=str(non_repo_cwd),
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(fail_up.returncode, 0)
            self.assertTrue(user_data.is_file())
            diag_path = state_dir / "last-failure.json"
            self.assertTrue(diag_path.is_file())
            diag_raw = diag_path.read_text(encoding="utf-8")
            self.assertNotIn("super_secret_pw", diag_raw)
            diag = json.loads(diag_raw)
            self.assertEqual(diag["failed_phase"], "init")
            self.assertEqual(diag["failed_target"], "migrate")
            self.assertEqual(
                diag["rolled_back"], ["queue", "object-storage", "postgres"]
            )

            leaky_plan = json.loads(json.dumps(plan))
            leaky_plan["services"][1]["env"] = {
                **base_env,
                "EXPORT_EXECUTION_DATABASE_URL": "postgresql://exp:pw@127.0.0.1:25432/yoao",
            }
            leaky_plan_path = root / "leaky-plan.json"
            leaky_plan_path.write_text(json.dumps(leaky_plan), encoding="utf-8")
            leaky_chk = subprocess.run(
                [str(host_bin), "--plan", str(leaky_plan_path), "check"],
                cwd=str(non_repo_cwd),
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(leaky_chk.returncode, 0)

            order_log.unlink(missing_ok=True)
            plan_path = root / "plan.json"
            plan_path.write_text(json.dumps(plan), encoding="utf-8")

            try:
                up1 = subprocess.run(
                    [
                        str(host_bin),
                        "--plan",
                        str(plan_path),
                        "up",
                        "--startup-grace-ms",
                        "250",
                    ],
                    cwd=str(non_repo_cwd),
                    capture_output=True,
                    text=True,
                    check=True,
                )
                up1_data = json.loads(up1.stdout)
                self.assertTrue(up1_data["ok"])
                self.assertEqual(
                    up1_data["started"],
                    [
                        "postgres",
                        "object-storage",
                        "queue",
                        "api",
                        "celery-worker",
                        "celery-beat",
                    ],
                )
                self.assertEqual(
                    up1_data["init_steps_completed"],
                    ["init-credentials", "migrate", "personal-bootstrap"],
                )
                import time

                recorded: list[str] = []
                deadline = time.monotonic() + 3.0
                while time.monotonic() < deadline:
                    recorded = order_log.read_text(encoding="utf-8").splitlines()
                    if len(recorded) >= 9:
                        break
                    time.sleep(0.05)
                self.assertEqual(
                    recorded[:7],
                    [
                        "postgres",
                        "object-storage",
                        "queue",
                        "init:credentials",
                        "init:migrate",
                        "init:personal",
                        "api",
                    ],
                )
                self.assertEqual(set(recorded[7:]), {"celery-worker", "celery-beat"})

                dup = subprocess.run(
                    [str(host_bin), "--plan", str(plan_path), "up"],
                    cwd=str(non_repo_cwd),
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertNotEqual(dup.returncode, 0)

                down1 = subprocess.run(
                    [str(host_bin), "--plan", str(plan_path), "down"],
                    cwd=str(non_repo_cwd),
                    capture_output=True,
                    text=True,
                    check=True,
                )
                down1_data = json.loads(down1.stdout)
                self.assertTrue(down1_data["ok"])
                self.assertEqual(
                    down1_data["stopped_order"],
                    [
                        "celery-beat",
                        "celery-worker",
                        "api",
                        "queue",
                        "object-storage",
                        "postgres",
                    ],
                )

                up2 = subprocess.run(
                    [
                        str(host_bin),
                        "--plan",
                        str(plan_path),
                        "up",
                        "--startup-grace-ms",
                        "150",
                    ],
                    cwd=str(non_repo_cwd),
                    capture_output=True,
                    text=True,
                    check=True,
                )
                self.assertEqual(json.loads(up2.stdout)["launch_generation"], 2)
                down2 = subprocess.run(
                    [str(host_bin), "--plan", str(plan_path), "down"],
                    cwd=str(non_repo_cwd),
                    capture_output=True,
                    text=True,
                    check=True,
                )
                self.assertTrue(json.loads(down2.stdout)["ok"])
            finally:
                subprocess.run(
                    [str(host_bin), "--plan", str(plan_path), "down"],
                    cwd=str(non_repo_cwd),
                    capture_output=True,
                    text=True,
                    check=False,
                )

    def test_worker_crash_rolls_back_stack_and_port_contention_refuses_adoption(
        self,
    ) -> None:
        host_bin = _yoao_host_bin()
        if host_bin is None:
            self.skipTest("native yoao-host binary not built")

        with tempfile.TemporaryDirectory(prefix="yoao-d3b1-crash-") as tmp:
            root = Path(tmp).resolve()
            cwd = root / "empty"
            cwd.mkdir()
            data_dir = root / "data"
            state_dir = data_dir / "host"
            data_dir.mkdir(parents=True)
            base_env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin")}

            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as occupied:
                occupied.bind(("127.0.0.1", 0))
                occupied.listen(1)
                busy_port = int(occupied.getsockname()[1])

                pg_sim = _write_fake_bin(
                    root / "bin" / "pg-busy", "import time; time.sleep(10)"
                )
                busy_plan = {
                    "schema_version": 2,
                    "service_slot": "d3b1-busy",
                    "state_dir": str(state_dir),
                    "bind_host": "127.0.0.1",
                    "loopback_only": True,
                    "infra_services": [
                        {
                            "name": "postgres",
                            "argv": [str(pg_sim)],
                            "cwd": str(cwd),
                            "port": busy_port,
                            "singleton": True,
                            "phase": "infra",
                            "env": base_env,
                        }
                    ],
                    "init_steps": [],
                    "services": [],
                }
                busy_path = root / "busy.json"
                busy_path.write_text(json.dumps(busy_plan), encoding="utf-8")
                chk = subprocess.run(
                    [str(host_bin), "--plan", str(busy_path), "check"],
                    cwd=str(cwd),
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertNotEqual(chk.returncode, 0)
                up_busy = subprocess.run(
                    [str(host_bin), "--plan", str(busy_path), "up"],
                    cwd=str(cwd),
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertNotEqual(up_busy.returncode, 0)

            api_port = _free_port()
            api_sim = _write_fake_bin(
                root / "bin" / "api-ok",
                f"""
import socket
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(('127.0.0.1', {api_port}))
s.listen(4)
while True:
    c, _ = s.accept()
    c.recv(256)
    c.sendall(b'HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\n\\r\\nok')
    c.close()
""",
            )
            crash_plan = {
                "schema_version": 2,
                "service_slot": "d3b1-crash",
                "state_dir": str(state_dir),
                "bind_host": "127.0.0.1",
                "loopback_only": True,
                "infra_services": [],
                "init_steps": [],
                "services": [
                    {
                        "name": "api",
                        "argv": [str(api_sim)],
                        "cwd": str(cwd),
                        "port": api_port,
                        "singleton": True,
                        "phase": "app",
                        "readiness_probe": {
                            "kind": "http",
                            "host": "127.0.0.1",
                            "port": api_port,
                            "path": "/health",
                            "expected_statuses": [200],
                        },
                        "env": base_env,
                    },
                    {
                        "name": "celery-worker",
                        "argv": [
                            "/bin/sh",
                            "-c",
                            "echo 'Bearer crash_secret_token_000111222'; exit 1",
                        ],
                        "cwd": str(cwd),
                        "port": None,
                        "singleton": False,
                        "phase": "app",
                        "depends_on": ["api"],
                        "env": base_env,
                    },
                ],
            }
            crash_path = root / "crash.json"
            crash_path.write_text(json.dumps(crash_plan), encoding="utf-8")
            up_crash = subprocess.run(
                [
                    str(host_bin),
                    "--plan",
                    str(crash_path),
                    "up",
                    "--startup-grace-ms",
                    "400",
                ],
                cwd=str(cwd),
                capture_output=True,
                text=True,
                check=False,
            )
            if up_crash.returncode == 0:
                subprocess.run(
                    [str(host_bin), "--plan", str(crash_path), "down"],
                    cwd=str(cwd),
                    capture_output=True,
                    check=True,
                )
                self.fail("host accepted a worker that exited during startup")
            diag_raw = (state_dir / "last-failure.json").read_text(encoding="utf-8")
            self.assertNotIn("crash_secret_token_000111222", diag_raw)
            diag = json.loads(diag_raw)
            self.assertEqual(diag["failed_target"], "celery-worker")
            self.assertEqual(diag["rolled_back"], ["celery-worker", "api"])


class LoopbackGatewayProxyTests(unittest.TestCase):
    def test_unified_loopback_spa_and_s3_proxy_preserves_signed_host_and_raw_path(
        self,
    ) -> None:
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        from app.core.loopback_gateway import mount_loopback_gateway

        captured: list[dict[str, str]] = []

        class _MockS3Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                captured.append(
                    {
                        "path": self.path,
                        "host": self.headers.get("Host", ""),
                        "range": self.headers.get("Range", ""),
                    }
                )
                payload = b"0123456789"
                if self.headers.get("Range") == "bytes=2-5":
                    body = payload[2:6]
                    self.send_response(206)
                    self.send_header("Content-Range", "bytes 2-5/10")
                    self.send_header("Content-Length", str(len(body)))
                    self.send_header("ETag", '"etag-123"')
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(payload)))
                    self.send_header("ETag", '"etag-123"')
                    self.end_headers()
                    self.wfile.write(payload)

            def log_message(self, format: str, *args: object) -> None:
                return

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MockS3Handler)
        s3_port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory(prefix="yoao-d3b1-spa-") as tmp:
                spa_dir = Path(tmp) / "dist"
                (spa_dir / "assets").mkdir(parents=True)
                (spa_dir / "index.html").write_text(
                    "<!doctype html><div id='root'>YOAO SPA</div>", encoding="utf-8"
                )
                (spa_dir / "assets" / "app.js").write_text(
                    "console.log('ok');", encoding="utf-8"
                )

                app = FastAPI()

                @app.get("/api/v1/ping")
                async def _ping():
                    return {"pong": True}

                s3_host = f"127.0.0.1:{s3_port}"
                mount_loopback_gateway(
                    app,
                    s3_proxy_config=("/s3", f"http://{s3_host}", s3_host),
                    spa_dist_dir=spa_dir,
                )

                with TestClient(app) as client:
                    api_resp = client.get("/api/v1/ping")
                    self.assertEqual(api_resp.status_code, 200)
                    self.assertEqual(api_resp.json(), {"pong": True})

                    s3_resp = client.get(
                        "/s3/my-bucket/dir/hello%20world.png?X-Amz-Signature=deadbeef&X-Amz-Expires=600",
                        headers={"Range": "bytes=2-5"},
                    )
                    self.assertEqual(s3_resp.status_code, 206)
                    self.assertEqual(s3_resp.content, b"2345")
                    self.assertEqual(s3_resp.headers["content-range"], "bytes 2-5/10")
                    self.assertEqual(s3_resp.headers["etag"], '"etag-123"')
                    self.assertEqual(len(captured), 1)
                    self.assertEqual(captured[0]["host"], s3_host)
                    self.assertEqual(
                        captured[0]["path"],
                        "/my-bucket/dir/hello%20world.png?X-Amz-Signature=deadbeef&X-Amz-Expires=600",
                    )

                    trav = client.get("/s3/..%2Fsecret")
                    self.assertEqual(trav.status_code, 400)

                    asset_resp = client.get("/assets/app.js")
                    self.assertEqual(asset_resp.status_code, 200)
                    self.assertIn("console.log('ok');", asset_resp.text)

                    spa_resp = client.get("/projects/42/workbench")
                    self.assertEqual(spa_resp.status_code, 200)
                    self.assertIn("YOAO SPA", spa_resp.text)

                    missing_api = client.get("/api/v1/does-not-exist")
                    self.assertEqual(missing_api.status_code, 404)
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
