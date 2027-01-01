"""Unit tests for worktree runtime CLI, destruction completeness, and logging."""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

from botocore.exceptions import ClientError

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
        s3_endpoint="127.0.0.1:9000",
        s3_access_key="key",
        s3_secret_key="secret",
        s3_use_ssl=False,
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

    def test_manual_inference_requires_an_isolated_environment_and_health_worker(self):
        for args in (
            ["up", "--mode", "dev", "--with-worker"],
            ["up", "--mode", "test", "--with-worker"],
            ["up", "--mode", "e2e"],
            ["init", "--mode", "e2e"],
        ):
            with (
                self.subTest(args=args),
                self.assertRaisesRegex(runtime.WorktreeError, "--with-inference"),
            ):
                runtime.parse_arguments([*args, "--with-inference"])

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

    def test_prepare_does_not_recreate_inputs_bucket_already_created_during_upgrade(
        self,
    ):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            topo = env.topology(root, env.load_identity(root, create=True), "test")
            backend = resources.LocalResources(topo, _dummy_settings(), code_root=ROOT)
            created_buckets = []
            tags = {}
            versioning = {}

            def head_bucket(Bucket):
                if Bucket not in tags:
                    raise ClientError(
                        {"Error": {"Code": "404", "Message": "Not Found"}},
                        "HeadBucket",
                    )
                return {}

            def create_bucket(Bucket):
                if Bucket in tags:
                    raise ClientError(
                        {
                            "Error": {
                                "Code": "BucketAlreadyOwnedByYou",
                                "Message": "Already owned",
                            }
                        },
                        "CreateBucket",
                    )
                created_buckets.append(Bucket)
                tags[Bucket] = []

            def put_bucket_tagging(Bucket, Tagging):
                tags[Bucket] = Tagging["TagSet"]

            def get_bucket_tagging(Bucket):
                return {"TagSet": tags.get(Bucket, [])}

            def get_bucket_versioning(Bucket):
                return {"Status": versioning.get(Bucket)}

            def put_bucket_versioning(Bucket, VersioningConfiguration):
                versioning[Bucket] = VersioningConfiguration["Status"]

            fake_s3 = MagicMock()
            fake_s3.head_bucket.side_effect = head_bucket
            fake_s3.create_bucket.side_effect = create_bucket
            fake_s3.put_bucket_tagging.side_effect = put_bucket_tagging
            fake_s3.get_bucket_tagging.side_effect = get_bucket_tagging
            fake_s3.get_bucket_versioning.side_effect = get_bucket_versioning
            fake_s3.put_bucket_versioning.side_effect = put_bucket_versioning
            backend.s3 = fake_s3

            fake_pg = {
                "database": None,
                "runtime_role": None,
                "worker_roles": {
                    p: None
                    for p in (
                        "jobs-dispatch",
                        "jobs-publication",
                        "assets-video",
                        "assets-image",
                    )
                },
            }

            async def fake_prepare_pg(*_args):
                return None

            with (
                patch(
                    "worktree_resources.migration_graph",
                    return_value=(["0004"], ["0004"]),
                ),
                patch.object(backend, "_inspect_postgres_batch", return_value=fake_pg),
                patch.object(backend, "_prepare_postgres_batch", fake_prepare_pg),
                patch.object(backend, "_validate_roles_for_create"),
                patch.object(backend, "redis_info", return_value=None),
                patch.object(backend, "start_redis"),
                patch.object(backend, "environment", return_value={}),
                patch.object(backend, "revisions", return_value=["0004"]),
                patch.object(backend, "_finalize_database_grants", fake_prepare_pg),
                patch("worktree_resources.subprocess.run") as run_mock,
            ):
                run_mock.return_value = MagicMock(returncode=0, stdout="", stderr="")
                backend.prepare(skip_migrations=False, with_fixture_store=False)

            expected = set(topo["buckets"].values())
            self.assertEqual(set(created_buckets), expected)
            self.assertEqual(len(created_buckets), len(expected))

    def test_native_redis_info_ignores_unavailable_docker_daemon_for_fresh_and_native_modes(
        self,
    ):
        docker_error = env.WorktreeError(
            "docker failed", code="docker_failed", detail="cannot connect"
        )
        with (
            patch(
                "worktree_resources._find_native_redis_binary",
                return_value="/usr/bin/redis-server",
            ),
            patch("worktree_resources.shutil.which", return_value="/usr/bin/docker"),
            patch("worktree_resources.docker", side_effect=docker_error),
        ):
            for mode, redis_backend in (("dev", "native"), ("dev", "auto")):
                with (
                    self.subTest(case="fresh", mode=mode, backend=redis_backend),
                    tempfile.TemporaryDirectory() as directory,
                ):
                    root = Path(directory).resolve()
                    topo = env.topology(
                        root, env.load_identity(root, create=True), mode
                    )
                    backend = resources.LocalResources(
                        topo,
                        _dummy_settings(),
                        code_root=ROOT,
                        redis_backend=redis_backend,
                    )
                    self.assertIsNone(backend.redis_info())

            with (
                self.subTest(case="existing_manifest_without_native_record"),
                tempfile.TemporaryDirectory() as directory,
            ):
                root = Path(directory).resolve()
                topo = env.topology(root, env.load_identity(root, create=True), "dev")
                probe = resources.LocalResources(
                    topo, _dummy_settings(), code_root=ROOT, redis_backend="native"
                )
                env.atomic_json(
                    env.state_path(root, "dev", "resources.json"), probe.manifest
                )
                existing = resources.LocalResources(
                    topo, _dummy_settings(), code_root=ROOT, redis_backend="native"
                )
                with self.assertRaises(env.WorktreeError) as ctx:
                    existing.redis_info()
                self.assertEqual(ctx.exception.code, "docker_failed")

            for mode, redis_backend in (("e2e", "auto"), ("dev", "docker")):
                with (
                    self.subTest(
                        case="requires_docker", mode=mode, backend=redis_backend
                    ),
                    tempfile.TemporaryDirectory() as directory,
                ):
                    root = Path(directory).resolve()
                    topo = env.topology(
                        root, env.load_identity(root, create=True), mode
                    )
                    backend = resources.LocalResources(
                        topo,
                        _dummy_settings(),
                        code_root=ROOT,
                        redis_backend=redis_backend,
                    )
                    with self.assertRaises(env.WorktreeError) as ctx:
                        backend.redis_info()
                    self.assertEqual(ctx.exception.code, "docker_failed")

    def test_cli_invalid_arguments_emit_json_error_envelope_and_preserve_help(self):
        script = str(ROOT / "scripts/worktree_runtime.py")
        for args, expected_command, expected_mode in (
            (["--", "up", "--mode", "invalid", "--json"], "up", "invalid"),
            (["logs", "--lines", "0", "--json"], "logs", None),
        ):
            with self.subTest(args=args):
                result = subprocess.run(
                    [sys.executable, script, *args],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(result.returncode, 2)
                self.assertEqual(result.stderr, "")
                payload = json.loads(result.stdout)
                self.assertEqual(payload["schema"], runtime.CLI_SCHEMA)
                self.assertFalse(payload["ok"])
                self.assertEqual(payload["command"], expected_command)
                self.assertEqual(payload["mode"], expected_mode)
                self.assertEqual(payload["error"]["code"], "invalid_arguments")

        help_result = subprocess.run(
            [sys.executable, script, "--help"],
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(help_result.returncode, 0)
        self.assertIn("usage:", help_result.stdout)

    def test_status_and_diagnose_report_orphaned_children_when_owner_exited(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            identity = env.load_identity(root, create=True)
            topo = env.topology(root, identity, "dev")
            backend = resources.LocalResources(topo, _dummy_settings(), code_root=ROOT)
            env.atomic_json(
                env.state_path(root, "dev", "resources.json"), backend.manifest
            )
            owner_scope = str((ROOT / "scripts/worktree_runtime.py").resolve())
            child_record = {
                "pid": 424242,
                "role": "supervisor",
                "start_ticks": 123,
                "boot_id": runtime._boot_id(),
                "scope": str(ROOT),
                "command_hash": "child-hash",
            }
            fake_session = {
                "owner": topo["owner"],
                "pid": 111111,
                "start_ticks": 1,
                "boot_id": runtime._boot_id(),
                "scope": owner_scope,
                "command_hash": "owner-hash",
                "command": "up",
                "worker_requested": False,
                "children": [child_record],
            }
            env.atomic_json(env.state_path(root, "dev", "run.json"), fake_session)

            def fake_matches(record, scope):
                return record.get("pid") == 424242 and scope == str(root)

            with patch("worktree_runtime.process_matches", side_effect=fake_matches):
                status = runtime.status_report(root, identity, "dev")
            self.assertFalse(status["running"])
            self.assertEqual(status["state"], "orphaned")
            self.assertFalse(status["healthy"])
            self.assertIsNotNone(status["error"])
            self.assertEqual(len(status["processes"]), 1)
            self.assertTrue(status["processes"][0]["alive"])
            self.assertTrue(
                any("doctor" in action for action in status["next_actions"])
            )
            self.assertTrue(any("stop" in action for action in status["next_actions"]))
            self.assertFalse(any(" up " in action for action in status["next_actions"]))

            backend.s3 = MagicMock()
            backend.s3.head_bucket.return_value = {}
            backend.s3.get_bucket_tagging.return_value = {
                "TagSet": [{"Key": resources.OWNER_TAG, "Value": topo["owner"]}]
            }
            backend.s3.get_bucket_versioning.return_value = {"Status": "Enabled"}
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

            def fake_diag_matches(record, scope):
                return record.get("pid") == 424242 and scope == str(backend.code_root)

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
                patch(
                    "worktree_runtime.process_matches", side_effect=fake_diag_matches
                ),
                patch("redis.Redis") as redis_mock,
            ):
                redis_mock.return_value.__enter__.return_value.ping.return_value = True
                report = runtime.diagnose(backend)
            self.assertFalse(report["healthy"])
            self.assertEqual(report["state"], "orphaned")
            self.assertTrue(
                any(child["alive"] for child in report.get("processes", []))
            )


if __name__ == "__main__":
    unittest.main()
