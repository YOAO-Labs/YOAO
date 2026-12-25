"""Unit tests for worktree identity, redaction, and Settings isolation invariants."""

from __future__ import annotations

import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "apps/api"))

import worktree_env as env  # noqa: E402


class WorktreeEnvTests(unittest.TestCase):
    def test_identity_is_persistent_and_checkout_bound(self):
        with (
            tempfile.TemporaryDirectory() as first,
            tempfile.TemporaryDirectory() as second,
        ):
            first_root = Path(first).resolve()
            second_root = Path(second).resolve()
            identity = env.load_identity(first_root, create=True)
            self.assertEqual(env.load_identity(first_root), identity)
            dev_topology = env.topology(first_root, identity, "dev")
            test_topology = env.topology(first_root, identity, "test")
            e2e_topology = env.topology(first_root, identity, "e2e")
            self.assertEqual(
                len(
                    {
                        dev_topology["database"],
                        test_topology["database"],
                        e2e_topology["database"],
                    }
                ),
                3,
            )
            self.assertEqual(
                len(
                    {
                        dev_topology["redis_name"],
                        test_topology["redis_name"],
                        e2e_topology["redis_name"],
                    }
                ),
                3,
            )
            self.assertNotEqual(
                set(dev_topology["buckets"].values()),
                set(test_topology["buckets"].values()),
            )
            with self.assertRaises(env.WorktreeError):
                env.validate_identity(second_root, identity)

    def test_rejects_legacy_identity_and_symlinked_state(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            with self.assertRaises(env.WorktreeError):
                env.validate_identity(
                    root, {"schema": 1, "id": "a" * 16, "root": str(root)}
                )
            target = root / "elsewhere"
            target.mkdir()
            (root / ".worktree").symlink_to(target)
            with self.assertRaises(env.WorktreeError):
                env.state_path(root, "dev")

    def test_validate_launch_mode_rejects_dotenv_mode_marker(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            (root / ".env").write_text("YOAO_WORKTREE_MODE=dev\n", encoding="utf-8")
            with patch.dict(os.environ, {}, clear=False):
                os.environ.pop("YOAO_WORKTREE_MODE", None)
                with self.assertRaises(env.WorktreeError):
                    env.validate_launch_mode(root, "test")

    def test_redact_text_strips_credentials_and_sigv4_fragments(self):
        raw = (
            "postgresql+asyncpg://user:supersecret@127.0.0.1:5432/db "
            "redis://:redispass@127.0.0.1:6379/0 "
            "Authorization: Bearer abc123DEF456 "
            "Credential=minioadmin/20261225/us-east-1/s3/aws4_request, "
            "Signature=abcdef0123456789 "
            '{"password": "hidden", "ok": true}'
        )
        redacted = env.redact_text(raw)
        for leaked in (
            "supersecret",
            "redispass",
            "abc123DEF456",
            "minioadmin",
            "abcdef0123456789",
            "hidden",
        ):
            self.assertNotIn(leaked, redacted)
        self.assertIn("[REDACTED]", redacted)

    def test_append_private_log_writes_0600_redacted_entry(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            resources = env.topology(root, env.load_identity(root, create=True), "dev")
            path = env.append_private_log(
                resources,
                "alembic",
                "connect postgresql+asyncpg://u:p@127.0.0.1:5432/db",
            )
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            content = path.read_text(encoding="utf-8")
            self.assertNotIn(":p@", content)
            self.assertIn("[REDACTED]", content)

    def test_isolated_environment_filters_secrets_and_frontend_keeps_public_only(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            resources = env.topology(root, env.load_identity(root, create=True), "dev")
            inherited = {
                "PATH": "/usr/bin",
                "VITE_APP_NAME": "YOAO",
                "EXPORT_EXECUTION_DATABASE_URL": "postgresql+asyncpg://u:p@127.0.0.1/x",
                "PREANNOTATION_RESULTS_DATABASE_URL": "postgresql+asyncpg://u:p@127.0.0.1/y",
                "AUDIT_ARCHIVE_READ_S3_SECRET_ACCESS_KEY": "secret",
                "POINT_CLOUD_LOD_DIR": "/shared/lod",
                "SMTP_PASSWORD_FILE": "/shared/smtp",
            }
            isolated = env.isolated_environment(
                resources,
                code_root=ROOT,
                database_url="postgresql+asyncpg://app:pw@127.0.0.1:5432/annotation",
                migration_database_url="postgresql+asyncpg://mig:pw@127.0.0.1:5432/annotation",
                minio_endpoint="127.0.0.1:9000",
                redis_port=6389,
                inherited=inherited,
            )
            for key in (
                "EXPORT_EXECUTION_DATABASE_URL",
                "PREANNOTATION_RESULTS_DATABASE_URL",
                "AUDIT_ARCHIVE_READ_S3_SECRET_ACCESS_KEY",
                "MIGRATION_DATABASE_URL",
            ):
                if key == "MIGRATION_DATABASE_URL":
                    self.assertTrue(isolated[key].endswith(resources["database"]))
                else:
                    self.assertEqual(isolated[key], "")
            self.assertTrue(isolated["POINT_CLOUD_LOD_DIR"].startswith(str(root)))
            self.assertNotIn("SMTP_PORT", isolated)
            self.assertTrue(
                isolated["TEST_DATABASE_URL"].startswith("worktree-mode-required://")
            )
            app_env = env.application_environment(isolated)
            self.assertEqual(app_env["MIGRATION_DATABASE_URL"], "")
            self.assertEqual(app_env["TEST_DATABASE_URL"], "")
            web_env = env.frontend_environment(isolated)
            self.assertIn("VITE_APP_NAME", web_env)
            self.assertNotIn("DATABASE_URL", web_env)
            self.assertNotIn("SECRET_KEY", web_env)

    def test_settings_external_selectors_are_isolated_from_dotenv(self):
        from app.config import Settings

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            resources = env.topology(root, env.load_identity(root, create=True), "test")
            isolated = env.isolated_environment(
                resources,
                code_root=ROOT,
                database_url="postgresql+asyncpg://app:pw@127.0.0.1:5432/annotation",
                migration_database_url="postgresql+asyncpg://mig:pw@127.0.0.1:5432/annotation",
                minio_endpoint="127.0.0.1:9000",
                redis_port=6389,
                inherited={},
            )
            covered = {key.upper() for key in isolated}
            explicit_allowlist = {
                "AUDIT_ARCHIVE_READ_S3_REGION",
                "FRONTEND_BASE_URL",
                "MINIO_ACCESS_KEY",
                "MINIO_SECRET_KEY",
                "MINIO_USE_SSL",
                "PLUGIN_CATALOG_GITHUB_TOKEN",
                "SECRET_KEY",
                "SMTP_PORT",
                "TRAINING_API_URL",
                "TURNSTILE_SECRET_KEY",
                "TURNSTILE_SITE_KEY",
                "TURNSTILE_VERIFY_URL",
            }
            missing = []
            for field in Settings.model_fields:
                upper = field.upper()
                if upper in covered or upper in explicit_allowlist:
                    continue
                if (
                    upper.endswith(
                        (
                            "_DATABASE_URL",
                            "_DATABASE_URL_FILE",
                            "_TOKEN",
                            "_TOKEN_FILE",
                            "_KEY",
                            "_KEY_FILE",
                            "_URL",
                            "_PASSWORD",
                            "_PASSWORD_FILE",
                        )
                    )
                    or "_S3_" in upper
                    or upper
                    in {"POINT_CLOUD_LOD_DIR", "SMTP_PORT", "SMTP_USER", "SMTP_FROM"}
                ):
                    missing.append(upper)
            self.assertEqual(missing, [], f"Uncovered Settings selectors: {missing}")

    def test_isolated_environment_validates_cleanly_in_settings(self):
        from app.config import Settings

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            resources = env.topology(root, env.load_identity(root, create=True), "dev")
            isolated = env.isolated_environment(
                resources,
                code_root=ROOT,
                database_url="postgresql+asyncpg://app:pw@127.0.0.1:5432/annotation",
                migration_database_url="postgresql+asyncpg://mig:pw@127.0.0.1:5432/annotation",
                minio_endpoint="127.0.0.1:9000",
                redis_port=6389,
                inherited={"SMTP_PORT": "587"},
            )
            parsed = Settings(
                _env_file=None,
                **{
                    key.lower(): value
                    for key, value in isolated.items()
                    if key.lower() in Settings.model_fields
                },
            )
            self.assertFalse(parsed.smtp_configured)
            self.assertEqual(
                str(parsed.point_cloud_lod_dir),
                isolated["POINT_CLOUD_LOD_DIR"],
            )


if __name__ == "__main__":
    unittest.main()
