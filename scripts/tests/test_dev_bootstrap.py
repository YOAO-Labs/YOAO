from __future__ import annotations

import importlib.util
from pathlib import Path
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


if __name__ == "__main__":
    unittest.main()
