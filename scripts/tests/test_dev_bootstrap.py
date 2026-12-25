from __future__ import annotations

import importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location(
    "dev_bootstrap",
    Path(__file__).resolve().parents[1] / "dev-bootstrap.py",
)
BOOTSTRAP = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(BOOTSTRAP)


class DevBootstrapTests(unittest.TestCase):
    def test_default_mode_is_docker_free_host(self) -> None:
        args = BOOTSTRAP.build_parser().parse_args([])
        self.assertEqual(args.mode, "host")
        self.assertFalse(args.no_compact)
        self.assertFalse(args.skip_admin)
        self.assertIsNone(args.admin_email)
        self.assertIsNone(args.admin_password)
        self.assertIsNone(args.admin_name)

    def test_build_tool_env_prepends_infra_bin_and_lib_and_disables_corepack_prompt(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bin_dir = root / "bin"
            lib_dir = root / "lib"
            bin_dir.mkdir()
            lib_dir.mkdir()
            env = BOOTSTRAP.build_tool_env(
                {"PATH": "/usr/bin", "LD_LIBRARY_PATH": "/lib"},
                infra_bin_dir=bin_dir,
            )
            self.assertTrue(env["PATH"].startswith(str(bin_dir)))
            self.assertTrue(env["LD_LIBRARY_PATH"].startswith(str(lib_dir)))
            self.assertEqual(env["COREPACK_ENABLE_DOWNLOAD_PROMPT"], "0")

    def test_host_prerequisites_require_native_infra_without_docker(self) -> None:
        available = {
            "git": "/usr/bin/git",
            "node": "/usr/bin/node",
            "pnpm": "/usr/bin/pnpm",
            "uv": "/usr/bin/uv",
            "ffmpeg": "/usr/bin/ffmpeg",
            "bwrap": "/usr/bin/bwrap",
            "initdb": "/opt/pg/bin/initdb",
            "pg_ctl": "/opt/pg/bin/pg_ctl",
            "psql": "/opt/pg/bin/psql",
            "redis-server": "/opt/redis/bin/redis-server",
            "rustfs": "/opt/s3/bin/rustfs",
        }
        with (
            patch.object(
                BOOTSTRAP, "_which", side_effect=lambda name, _env: available.get(name)
            ),
            patch.object(
                BOOTSTRAP,
                "detect_libvips",
                return_value=(True, "/opt/lib/libvips.so.42"),
            ),
        ):
            report = BOOTSTRAP.check_prerequisites(mode="host", env={"PATH": ""})
        self.assertTrue(report["ok"])
        names = {item["name"] for item in report["checks"]}
        self.assertNotIn("docker-compose", names)
        self.assertIn("s3-server", names)
        self.assertIn("initdb", names)

    def test_host_prerequisites_report_missing_native_s3_server(self) -> None:
        available = {
            "git": "/usr/bin/git",
            "node": "/usr/bin/node",
            "pnpm": "/usr/bin/pnpm",
            "uv": "/usr/bin/uv",
            "ffmpeg": "/usr/bin/ffmpeg",
            "bwrap": "/usr/bin/bwrap",
            "initdb": "/opt/pg/bin/initdb",
            "pg_ctl": "/opt/pg/bin/pg_ctl",
            "psql": "/opt/pg/bin/psql",
            "redis-server": "/opt/redis/bin/redis-server",
        }
        with (
            patch.object(
                BOOTSTRAP, "_which", side_effect=lambda name, _env: available.get(name)
            ),
            patch.object(BOOTSTRAP, "detect_libvips", return_value=(False, "missing")),
        ):
            report = BOOTSTRAP.check_prerequisites(mode="host", env={"PATH": ""})
        self.assertFalse(report["ok"])
        s3_check = next(
            item for item in report["checks"] if item["name"] == "s3-server"
        )
        self.assertFalse(s3_check["ok"])
        self.assertTrue(s3_check["required"])

    def test_update_env_file_replaces_existing_and_appends_new_keys_with_0600(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            env_file = Path(tmp) / ".env"
            env_file.write_text("DATABASE_URL=old\nKEEP=1\n", encoding="utf-8")
            BOOTSTRAP.update_env_file(
                env_file,
                {
                    "DATABASE_URL": "new",
                    "SSH_KNOWN_HOSTS_FILE": "/home/user/.ssh/known_hosts",
                },
            )
            content = env_file.read_text(encoding="utf-8")
            self.assertIn("DATABASE_URL=new\n", content)
            self.assertIn("KEEP=1\n", content)
            self.assertIn("SSH_KNOWN_HOSTS_FILE=/home/user/.ssh/known_hosts\n", content)
            self.assertEqual(env_file.stat().st_mode & 0o777, 0o600)

    def test_ensure_default_admin_runs_bootstrap_admin_with_defaults_and_existing_skip(
        self,
    ) -> None:
        captured_calls: list[tuple[list[str], Path, dict[str, str]]] = []
        outputs = [
            "[bootstrap_admin] created super_admin admin\n",
            "[bootstrap_admin] user admin already exists, skip\n",
        ]

        def fake_run(cmd, *, cwd, env, capture_output, text, check):
            captured_calls.append((cmd, cwd, env))
            return subprocess.CompletedProcess(cmd, 0, stdout=outputs.pop(0), stderr="")

        with patch.object(BOOTSTRAP.subprocess, "run", side_effect=fake_run):
            first = BOOTSTRAP.ensure_default_admin(
                api_python=Path("/tmp/venv/bin/python"),
                database_url="postgresql+asyncpg://yoao_app:pw@127.0.0.1:5432/annotation",
                env={"PATH": "/usr/bin"},
            )
            second = BOOTSTRAP.ensure_default_admin(
                api_python=Path("/tmp/venv/bin/python"),
                database_url="postgresql+asyncpg://yoao_app:pw@127.0.0.1:5432/annotation",
                env={"PATH": "/usr/bin"},
            )

        self.assertEqual(first, {"status": "created", "email": "admin"})
        self.assertEqual(second, {"status": "existing", "email": "admin"})
        self.assertEqual(len(captured_calls), 2)
        cmd, cwd, proc_env = captured_calls[0]
        self.assertEqual(cmd, ["/tmp/venv/bin/python", "-m", "scripts.bootstrap_admin"])
        self.assertEqual(cwd, BOOTSTRAP.REPO_ROOT / "apps" / "api")
        self.assertEqual(
            proc_env["DATABASE_URL"],
            "postgresql+asyncpg://yoao_app:pw@127.0.0.1:5432/annotation",
        )
        self.assertEqual(proc_env["ADMIN_EMAIL"], "admin")
        self.assertEqual(proc_env["ADMIN_PASSWORD"], "123456")
        self.assertEqual(proc_env["ADMIN_NAME"], "超级管理员")

    def test_ensure_default_admin_respects_env_and_cli_overrides(self) -> None:
        captured_env: dict[str, str] = {}

        def fake_run(cmd, *, cwd, env, capture_output, text, check):
            captured_env.update(env)
            return subprocess.CompletedProcess(
                cmd,
                0,
                stdout="[bootstrap_admin] created super_admin ops@example.com\n",
                stderr="",
            )

        with patch.object(BOOTSTRAP.subprocess, "run", side_effect=fake_run):
            result = BOOTSTRAP.ensure_default_admin(
                api_python=Path("/tmp/venv/bin/python"),
                database_url="postgresql+asyncpg://yoao_app:pw@127.0.0.1:5432/annotation",
                env={
                    "ADMIN_EMAIL": "from-env@example.com",
                    "ADMIN_PASSWORD": "env-password",
                    "ADMIN_NAME": "Env Admin",
                },
                email="OPS@example.com",
            )

        self.assertEqual(result, {"status": "created", "email": "ops@example.com"})
        self.assertEqual(captured_env["ADMIN_EMAIL"], "ops@example.com")
        self.assertEqual(captured_env["ADMIN_PASSWORD"], "env-password")
        self.assertEqual(captured_env["ADMIN_NAME"], "Env Admin")

    def test_ensure_default_admin_refuses_weak_default_in_production(self) -> None:
        with self.assertRaises(RuntimeError):
            BOOTSTRAP.ensure_default_admin(
                api_python=Path("/tmp/venv/bin/python"),
                database_url="postgresql+asyncpg://yoao_app:pw@127.0.0.1:5432/annotation",
                env={"ENVIRONMENT": "production"},
            )

    def test_build_bootstrap_env_updates_sets_loopback_s3_hosts_in_host_mode(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            known_hosts = root / "known_hosts"
            known_hosts.write_text(
                "github.com ssh-ed25519 AAAAC3Nza\n", encoding="utf-8"
            )

            host_updates = BOOTSTRAP.build_bootstrap_env_updates(
                mode="host",
                data_dir=root / "data",
                pg_port=15432,
                redis_port=16379,
                s3_port=19000,
                api_port=18000,
                env={"LD_LIBRARY_PATH": "/opt/lib"},
                host_known_hosts=known_hosts,
            )
            self.assertEqual(host_updates["S3_ENDPOINT"], "127.0.0.1:19000")
            self.assertEqual(host_updates["ML_BACKEND_STORAGE_HOST"], "127.0.0.1:19000")
            self.assertEqual(host_updates["S3_PROXY_TARGET"], "http://127.0.0.1:19000")
            self.assertEqual(host_updates["LD_LIBRARY_PATH"], "/opt/lib")
            self.assertNotIn("SSH_KNOWN_HOSTS_FILE", host_updates)

            compose_updates = BOOTSTRAP.build_bootstrap_env_updates(
                mode="compose",
                data_dir=root / "data",
                pg_port=5432,
                redis_port=6379,
                s3_port=9000,
                api_port=8000,
                env={},
                host_known_hosts=known_hosts,
            )
            self.assertNotIn("ML_BACKEND_STORAGE_HOST", compose_updates)
            self.assertNotIn("S3_PROXY_TARGET", compose_updates)
            self.assertEqual(compose_updates["SSH_KNOWN_HOSTS_FILE"], str(known_hosts))

    def test_macos_dyld_fallback_library_path_propagates_and_detects_libvips(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bin_dir = root / "bin"
            lib_dir = root / "lib"
            bin_dir.mkdir()
            lib_dir.mkdir()
            fake_dylib = lib_dir / "libvips.42.dylib"
            fake_dylib.write_bytes(b"")

            with patch.object(BOOTSTRAP.sys, "platform", "darwin"):
                tool_env = BOOTSTRAP.build_tool_env(
                    {"PATH": "/usr/bin"},
                    infra_bin_dir=bin_dir,
                )
            self.assertIn(str(lib_dir), tool_env["DYLD_FALLBACK_LIBRARY_PATH"])
            ok, detail = BOOTSTRAP.detect_libvips(
                {"DYLD_FALLBACK_LIBRARY_PATH": str(lib_dir)}
            )
            self.assertTrue(ok)
            self.assertEqual(detail, str(fake_dylib))

            updates = BOOTSTRAP.build_bootstrap_env_updates(
                mode="host",
                data_dir=root / "data",
                pg_port=15432,
                redis_port=16379,
                s3_port=19000,
                api_port=18000,
                env={"DYLD_FALLBACK_LIBRARY_PATH": str(lib_dir)},
                host_known_hosts=root / "missing",
            )
            self.assertEqual(updates["DYLD_FALLBACK_LIBRARY_PATH"], str(lib_dir))


if __name__ == "__main__":
    unittest.main()
