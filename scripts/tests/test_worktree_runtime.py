"""Unit tests for worktree runtime CLI, destruction completeness, and logging."""

from __future__ import annotations

import logging
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "apps/api"))

import worktree_env as env  # noqa: E402
import worktree_resources as resources  # noqa: E402
import worktree_runtime as runtime  # noqa: E402


def _dummy_settings():
    from app.config import Settings

    return Settings(
        _env_file=None,
        environment="development",
        database_url="postgresql+asyncpg://app:pw@127.0.0.1:5432/annotation",
        migration_database_url="postgresql+asyncpg://mig:pw@127.0.0.1:5432/annotation",
        minio_endpoint="127.0.0.1:9000",
        minio_access_key="key",
        minio_secret_key="secret",
        minio_use_ssl=False,
    )


class WorktreeRuntimeTests(unittest.TestCase):
    def test_parse_arguments_supports_agent_commands_and_flags(self):
        status_opts = runtime.parse_arguments(["status", "--all", "--json"])
        self.assertEqual(status_opts.command, "status")
        self.assertTrue(status_opts.all)
        self.assertTrue(status_opts.json)

        up_opts = runtime.parse_arguments(
            [
                "up",
                "--mode",
                "dev",
                "--with-worker",
                "--detach",
                "--json",
                "--redis-backend",
                "native",
                "--ready-timeout",
                "45",
            ]
        )
        self.assertTrue(up_opts.detach)
        self.assertTrue(up_opts.with_worker)
        self.assertEqual(up_opts.redis_backend, "native")
        self.assertEqual(up_opts.ready_timeout, 45)

        logs_opts = runtime.parse_arguments(
            ["logs", "--mode", "e2e", "--service", "api", "--lines", "20", "--json"]
        )
        self.assertEqual(logs_opts.command, "logs")
        self.assertEqual(logs_opts.mode, "e2e")
        self.assertEqual(logs_opts.service, "api")
        self.assertEqual(logs_opts.lines, 20)

        cleanup_opts = runtime.parse_arguments(["cleanup-scenario", "--json"])
        self.assertEqual(cleanup_opts.command, "cleanup-scenario")
        self.assertEqual(cleanup_opts.mode, "e2e")

        test_opts = runtime.parse_arguments(
            ["exec", "--with-fixture-store", "--", "true"]
        )
        self.assertEqual(test_opts.mode, "test")
        self.assertTrue(test_opts.with_fixture_store)

    def test_finish_prepared_destruction_clears_all_role_credentials_and_dirs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            identity = env.load_identity(root, create=True)
            topo = env.topology(root, identity, "dev")
            backend = resources.LocalResources(topo, _dummy_settings(), code_root=ROOT)
            mode_dir = Path(topo["directory"])
            mode_dir.mkdir(
                mode_dir.stat().st_mode if mode_dir.exists() else 0o700,
                parents=True,
                exist_ok=True,
            )
            env.atomic_json(
                env.state_path(root, "dev", "resources.json"), backend.manifest
            )
            for purpose in resources._ALL_OWNED_ROLE_PURPOSES:
                env.atomic_json(backend._owned_role_path(purpose), {"dummy": True})
            env.atomic_json(backend._redis_process_path(), {"dummy": True})
            for sub in ("data", "tmp", "redis", "cache", "logs"):
                (mode_dir / sub).mkdir(exist_ok=True)
                (mode_dir / sub / "sample").write_text("x", encoding="utf-8")

            prepared = resources._WorktreeDestroyPreparation(backend, None, None)
            prepared.phase = "services_removed"
            prepared.storage = "buckets_removed"
            backend._destroy_preparation = prepared
            backend._finish_prepared_destruction(prepared)

            for purpose in resources._ALL_OWNED_ROLE_PURPOSES:
                self.assertFalse(backend._owned_role_path(purpose).exists(), purpose)
            for sub in ("data", "tmp", "redis", "cache", "logs"):
                self.assertFalse((mode_dir / sub).exists(), sub)
            self.assertFalse(backend._redis_process_path().exists())
            self.assertFalse(env.state_path(root, "dev", "resources.json").exists())

            reconstructed = resources.LocalResources(
                topo, _dummy_settings(), code_root=ROOT
            )
            self.assertEqual(reconstructed.resources["id"], identity["id"])

    def test_orphan_guard_rejects_every_owned_credential_and_redis_record(self):
        orphan_files = (
            *(
                f"{purpose}-credentials.json"
                for purpose in resources._ALL_OWNED_ROLE_PURPOSES
            ),
            "redis-process.json",
            "run.json",
            "services.json",
            "fixture-store-owner.json",
        )
        for filename in orphan_files:
            with (
                self.subTest(filename=filename),
                tempfile.TemporaryDirectory() as directory,
            ):
                root = Path(directory).resolve()
                topo = env.topology(root, env.load_identity(root, create=True), "dev")
                env.atomic_json(
                    env.state_path(root, "dev", filename), {"owner": topo["owner"]}
                )
                with self.assertRaisesRegex(
                    env.WorktreeError, "资源清单缺失但仍有归属状态"
                ):
                    resources.LocalResources(topo, _dummy_settings(), code_root=ROOT)

    def test_native_redis_info_and_stop_verify_process_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            topo = env.topology(root, env.load_identity(root, create=True), "dev")
            backend = resources.LocalResources(
                topo, _dummy_settings(), code_root=ROOT, redis_backend="native"
            )
            process = subprocess.Popen(
                [sys.executable, "-c", "import time; time.sleep(30)"]
            )
            try:
                handle = runtime.process_handle(process.pid, sys.executable)
                self.assertIsNotNone(handle)
                env.atomic_json(
                    backend._redis_process_path(),
                    {
                        "schema": 1,
                        "backend": "native",
                        "owner": topo["owner"],
                        "binary": str(Path(sys.executable).resolve()),
                        "port": 6399,
                        **handle,
                    },
                )
                info = backend.redis_info()
                self.assertEqual(info["backend"], "native")
                self.assertTrue(info["running"])
                self.assertEqual(info["port"], 6399)
                backend.stop_redis()
                stopped = backend.redis_info()
                self.assertFalse(stopped["running"])
                self.assertIsNone(stopped["port"])
            finally:
                if process.poll() is None:
                    process.terminate()
                process.wait(timeout=5)

    def test_diagnose_drops_http_metadata_and_deduplicates_session_children(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            topo = env.topology(root, env.load_identity(root, create=True), "dev")
            backend = resources.LocalResources(topo, _dummy_settings(), code_root=ROOT)
            backend.s3 = MagicMock()
            backend.s3.head_bucket.return_value = {}
            backend.s3.get_bucket_tagging.return_value = {
                "TagSet": [{"Key": resources.OWNER_TAG, "Value": topo["owner"]}]
            }
            backend.s3.get_bucket_versioning.return_value = {
                "Status": "Enabled",
                "ResponseMetadata": {"HTTPHeaders": {"server": "RustFS"}},
            }
            fake_pg = {
                "database": {"owner": topo["owner"], "sessions": 0},
                "runtime_role": None,
                "worker_roles": {
                    p: {"owner": topo["owner"], "sessions": 0}
                    for p in (
                        "jobs-dispatch",
                        "jobs-publication",
                        "assets-video",
                        "assets-image",
                    )
                },
            }
            fake_session = {
                "owner": topo["owner"],
                "pid": os.getpid(),
                "start_ticks": runtime._process_start_ticks(os.getpid()),
                "boot_id": runtime._boot_id(),
                "scope": str((ROOT / "scripts/worktree_runtime.py").resolve()),
                "command_hash": "abc",
                "children": [
                    {
                        "pid": 1,
                        "role": "supervisor",
                        "start_ticks": 0,
                        "boot_id": "x",
                        "scope": str(ROOT),
                        "command_hash": "y",
                    }
                ],
                "command": "up",
                "worker_requested": False,
            }
            with (
                patch.object(backend, "_inspect_postgres_batch", return_value=fake_pg),
                patch.object(
                    backend,
                    "redis_info",
                    return_value={
                        "owner": topo["owner"],
                        "running": True,
                        "port": 6379,
                        "backend": "native",
                    },
                ),
                patch.object(backend, "revisions", return_value=["0004"]),
                patch.object(backend, "verify_runtime_login", return_value=True),
                patch(
                    "worktree_resources.migration_graph",
                    return_value=(["0004"], ["0004"]),
                ),
                patch("worktree_runtime.session_record", return_value=fake_session),
                patch("worktree_runtime.process_matches", return_value=False),
                patch("redis.Redis") as redis_mock,
            ):
                redis_mock.return_value.__enter__.return_value.ping.return_value = True
                report = runtime.diagnose(backend)
            self.assertEqual(report["schema"], runtime.CLI_SCHEMA)
            self.assertEqual(
                report["checks"]["inputs_bucket_versioning"], {"Status": "Enabled"}
            )
            self.assertIn("worker_roles", report["checks"])
            self.assertNotIn("children", report["checks"]["session"])
            self.assertIn("next_actions", report)
            self.assertIn("logs", report)

    def test_error_envelope_redacts_secrets_and_carries_actions(self):
        error = env.WorktreeError(
            "failed postgresql+asyncpg://user:secret@127.0.0.1:5432/db",
            code="migration_failed",
            detail="password=topsecret",
            log_path="/tmp/alembic.log",
            next_actions=["pnpm dev:worktree -- logs --mode dev --service alembic"],
        )
        envelope = runtime.error_envelope(error, command="init", mode="dev")
        self.assertFalse(envelope["ok"])
        self.assertEqual(envelope["error"]["code"], "migration_failed")
        self.assertNotIn("secret", envelope["error"]["message"])
        self.assertNotIn("topsecret", envelope["error"]["detail"])
        self.assertEqual(envelope["error"]["log_path"], "/tmp/alembic.log")
        self.assertEqual(len(envelope["error"]["next_actions"]), 1)

    def test_setup_logging_clamps_botocore_even_in_debug_mode(self):
        from app.core.logging import setup_logging

        setup_logging("DEBUG")
        for name in (
            "botocore",
            "boto3",
            "s3transfer",
            "urllib3",
            "httpcore",
            "watchfiles",
        ):
            self.assertGreaterEqual(logging.getLogger(name).level, logging.WARNING)
        self.assertGreaterEqual(logging.getLogger("httpx").level, logging.INFO)


if __name__ == "__main__":
    unittest.main()
