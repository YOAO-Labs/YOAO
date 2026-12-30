from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
OPS_DIR = ROOT / "scripts" / "ops"
API_DIR = ROOT / "apps" / "api"
STORAGE_SRC = ROOT / "apps" / "storage-gateway" / "src"
INFERENCE_SRC = ROOT / "apps" / "inference" / "src"
SDK_SRC = ROOT / "packages" / "python-sdk" / "src"

for candidate in (OPS_DIR, API_DIR, STORAGE_SRC, INFERENCE_SRC, SDK_SRC):
    if str(candidate) not in sys.path:
        sys.path.insert(0, str(candidate))

from yoao_credentials import (  # noqa: E402
    CredentialInitError,
    backup_credentials,
    check_credentials,
    grants_plan,
    initialize_credentials,
    parse_env_file,
    resolve_offline_master_key,
    restore_credentials,
    rotate_credential,
)


class YoaoCredentialsInitTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name).resolve()
        self.env_file = self.root / ".env"
        self.secrets_dir = self.root / "secrets"
        self.master = self.root / "keys" / "master.key"
        env = patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        for name in (
            "YOAO_MASTER_KEY",
            "YOAO_MASTER_KEY_FILE",
            "YOAO_DATA_DIR",
            "YOAO_RUNTIME_CONFIG",
        ):
            os.environ.pop(name, None)

    def test_fresh_init_idempotent_zero_manual_keys_and_strict_permissions(
        self,
    ) -> None:
        for mount in (
            "keys",
            "control/backend-manager",
            "control/plugin-deployer",
            "capabilities/deployer",
            "analytics",
            "training",
        ):
            (self.root / mount).mkdir(parents=True)
        first = initialize_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            mode="compose",
            security_profile="strict",
            capabilities=(
                "core",
                "format",
                "notifications",
                "connectors",
                "storage_source",
                "gpu",
            ),
        )
        self.assertTrue(first["ok"], first["errors"])
        self.assertEqual(first["manual_internal_keys_required"], 0)
        self.assertEqual(first["unexpected_rotations"], 0)
        self.assertIn("yoao_master_key", first["created"])
        self.assertNotIn("notification_channel_key", first["created"])
        self.assertNotIn("inference_plugin_key", first["created"])
        self.assertNotIn("plugin_deployer_runner_token", first["created"])
        self.assertIn("connector_encryption_key", first["created"])
        self.assertIn("gpu_lifecycle_signing_keys", first["created"])

        self.assertEqual(stat.S_IMODE(self.secrets_dir.stat().st_mode), 0o700)
        env_map = parse_env_file(self.env_file)
        self.assertEqual(env_map["PLUGIN_SECURITY_PROFILE"], "strict")
        self.assertNotIn("PLUGIN_LAN_POLICY_ENABLED", env_map)
        self.assertEqual(
            env_map["ASSETS_SOURCE_CONNECTOR_ENCRYPTION_KEY_FILE"],
            env_map["CONNECTOR_ENCRYPTION_KEY_FILE"],
        )
        self.assertEqual(
            env_map["ASSETS_SOURCE_CLIENT_READ_TOKEN_FILE"],
            env_map["ASSETS_SOURCE_SAVED_IO_READ_TOKEN_FILE"],
        )
        self.assertEqual(
            env_map["NOTIFICATION_PUBLICATION_TOKEN_FILE"],
            env_map["NOTIFICATION_PUBLISH_API_TOKEN_FILE"],
        )

        self.assertEqual(Path(env_map["YOAO_DATA_DIR"]), self.root)
        self.assertFalse(env_map.get("YOAO_MASTER_KEY_FILE"))
        self.assertFalse((self.secrets_dir / "master.key").exists())
        self.assertEqual(stat.S_IMODE(self.master.stat().st_mode), 0o600)
        original_master = self.master.read_bytes()
        secret_values: dict[str, str] = {}
        for var in (
            "ASSETS_SOURCE_CONNECTOR_ENCRYPTION_KEY_FILE",
            "NOTIFICATION_PUBLICATION_TOKEN_FILE",
            "ASSETS_SOURCE_CLIENT_READ_TOKEN_FILE",
            "GPU_LIFECYCLE_SIGNING_KEYS_FILE",
        ):
            secret_path = Path(env_map[var])
            self.assertEqual(stat.S_IMODE(secret_path.stat().st_mode), 0o600)
            content = secret_path.read_text(encoding="utf-8").strip()
            self.assertNotEqual(content, env_map["SECRET_KEY"])
            secret_values[var] = content

        deployer_cap = self.root / "capabilities" / "deployer" / "deployer-runner.cap"
        self.assertTrue(deployer_cap.is_file())
        self.assertEqual(stat.S_IMODE(deployer_cap.stat().st_mode), 0o600)

        pub_path = self.secrets_dir / "gpu_lifecycle_verify_public_keys.json"
        self.assertTrue(pub_path.is_file())
        pub_keys = json.loads(pub_path.read_text(encoding="utf-8"))
        self.assertIn(env_map["GPU_LIFECYCLE_ACTIVE_SIGNING_KID"], pub_keys)

        second = initialize_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            mode="compose",
            security_profile="default",
            capabilities=(
                "core",
                "format",
                "notifications",
                "connectors",
                "storage_source",
                "gpu",
            ),
        )
        self.assertTrue(second["ok"])
        self.assertEqual(second["created"], [])
        self.assertEqual(second["unexpected_rotations"], 0)
        self.assertEqual(self.master.read_bytes(), original_master)
        env_after = parse_env_file(self.env_file)
        self.assertEqual(env_after["PLUGIN_SECURITY_PROFILE"], "strict")
        for var, expected in secret_values.items():
            self.assertEqual(
                Path(env_after[var]).read_text(encoding="utf-8").strip(), expected
            )

    def test_fresh_init_defaults_to_default_profile_and_only_strict_sets_env(
        self,
    ) -> None:
        fresh = initialize_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            mode="compose",
            capabilities=("core",),
        )
        self.assertTrue(fresh["ok"], fresh["errors"])
        fresh_env = parse_env_file(self.env_file)
        self.assertNotIn("PLUGIN_SECURITY_PROFILE", fresh_env)
        self.assertNotIn("PLUGIN_LAN_POLICY_ENABLED", fresh_env)
        self.assertTrue(self.master.is_file())

        strict_env_file = self.root / "strict.env"
        strict_secrets = self.root / "strict_secrets"
        strict_res = initialize_credentials(
            env_file=strict_env_file,
            secrets_dir=strict_secrets,
            mode="compose",
            security_profile="strict",
            capabilities=("core",),
        )
        self.assertTrue(strict_res["ok"], strict_res["errors"])
        strict_env = parse_env_file(strict_env_file)
        self.assertEqual(strict_env["PLUGIN_SECURITY_PROFILE"], "strict")
        self.assertNotIn("PLUGIN_LAN_POLICY_ENABLED", strict_env)

    def test_mutual_exclusion_and_existing_value_precedence(self) -> None:
        from yoao.contracts.inference.master_key import generate_master_key

        existing_key = generate_master_key()
        self.env_file.write_text(
            f"YOAO_MASTER_KEY={existing_key}\n",
            encoding="utf-8",
        )
        res = initialize_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            capabilities=("core", "notifications"),
        )
        self.assertTrue(res["ok"], res["errors"])
        self.assertIn("yoao_master_key", res["preserved"])
        env_map = parse_env_file(self.env_file)
        self.assertEqual(env_map["YOAO_MASTER_KEY"], existing_key)
        self.assertFalse(env_map.get("YOAO_MASTER_KEY_FILE"))

        conflict_file = self.secrets_dir / "conflict_key"
        conflict_file.write_text(existing_key + "\n", encoding="utf-8")
        conflict_file.chmod(0o600)
        self.env_file.write_text(
            f"YOAO_MASTER_KEY={existing_key}\nYOAO_MASTER_KEY_FILE={conflict_file}\n",
            encoding="utf-8",
        )
        check = check_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            capabilities=("core", "notifications"),
        )
        self.assertFalse(check["ok"])
        self.assertTrue(any("Mutual exclusion" in err for err in check["errors"]))
        with self.assertRaises(CredentialInitError):
            initialize_credentials(
                env_file=self.env_file,
                secrets_dir=self.secrets_dir,
                capabilities=("core", "notifications"),
            )

    def test_existing_data_missing_key_and_overly_permissive_mode_fail_closed(
        self,
    ) -> None:
        self.env_file.write_text(
            "DATABASE_URL=postgresql+asyncpg://u:p@localhost/db\n", encoding="utf-8"
        )
        with self.assertRaises(CredentialInitError) as ctx:
            initialize_credentials(
                env_file=self.env_file,
                secrets_dir=self.secrets_dir,
                capabilities=("core", "notifications"),
                existing_data=True,
            )
        self.assertIn("Restore", str(ctx.exception))

        initialize_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            capabilities=("core", "notifications"),
        )
        os.chmod(self.secrets_dir, 0o755)
        check_dir = check_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            capabilities=("core", "notifications"),
        )
        self.assertFalse(check_dir["ok"])
        self.assertTrue(any("chmod 700" in err for err in check_dir["errors"]))

        os.chmod(self.secrets_dir, 0o700)
        os.chmod(self.master, 0o644)
        check_file = check_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            capabilities=("core", "notifications"),
        )
        self.assertFalse(check_file["ok"])
        self.assertTrue(any("chmod 600" in err for err in check_file["errors"]))

    def test_init_reuses_compose_api_root_and_refuses_a_second_source(self) -> None:
        from yoao.contracts.inference.master_key import generate_master_key

        self.master.parent.mkdir(mode=0o700)
        original = generate_master_key()
        self.master.write_text(original + "\n")
        self.master.chmod(0o600)
        options = dict(env_file=self.env_file, secrets_dir=self.secrets_dir)
        report = initialize_credentials(**options, mode="compose")
        self.assertIn("yoao_master_key", report["preserved"])
        self.assertFalse((self.secrets_dir / "master.key").exists())
        self.assertEqual(self.master.read_text().strip(), original)
        bare_report = initialize_credentials(**options, mode="bare-metal")
        self.assertIn("yoao_master_key", bare_report["preserved"])
        self.assertEqual(self.master.read_text().strip(), original)
        self.assertFalse((self.root / "master.key").exists())
        with patch.dict(os.environ, YOAO_MASTER_KEY=generate_master_key()):
            with self.assertRaises(CredentialInitError):
                backup_credentials(**options, backup_dir=self.root / "conflict")
        self.assertFalse((self.root / "conflict").exists())

    def test_init_refuses_nonempty_data_missing_or_replaced_root(self) -> None:
        from yoao.contracts.inference.master_key import generate_master_key

        options = dict(env_file=self.env_file, secrets_dir=self.secrets_dir)
        prior = self.root / "postgres"
        prior.mkdir()
        (prior / "PG_VERSION").write_text("16")
        with self.assertRaises(CredentialInitError):
            initialize_credentials(**options)
        self.assertFalse(self.master.exists())
        self.assertFalse(self.env_file.exists())
        self.env_file.write_text(f"YOAO_DATA_DIR={self.root / 'new'}\n")
        initialize_credentials(**options)
        key = self.root / "new/keys/master.key"
        deployer = self.root / "new/capabilities/deployer/deployer-runner.cap"
        before = deployer.read_bytes()
        key.write_text(generate_master_key())
        wrong = key.read_bytes()
        with self.assertRaises(CredentialInitError):
            initialize_credentials(**options)
        self.assertFalse(check_credentials(**options)["ok"])
        self.assertEqual(key.read_bytes(), wrong)
        self.assertEqual(deployer.read_bytes(), before)
        key.unlink()
        with self.assertRaises(CredentialInitError):
            initialize_credentials(**options)
        self.assertFalse(key.exists())

    def test_concurrent_first_init_uses_one_host_root(self) -> None:
        from yoao.contracts.inference.master_key import (
            derive_capability_token,
            resolve_master_key_bytes,
        )

        def start(_):
            result = initialize_credentials(
                env_file=self.env_file, secrets_dir=self.secrets_dir, mode="bare-metal"
            )
            self.assertTrue(result["ok"], result["errors"])
            return (self.root / "keys" / "master.key").read_bytes()

        with ThreadPoolExecutor(max_workers=4) as pool:
            versions = list(pool.map(start, range(4)))
        self.assertEqual(len(set(versions)), 1)
        master = resolve_master_key_bytes(data_dir=self.root, environ={})
        self.assertEqual(
            (self.root / "capabilities/schedule/schedule.cap").read_text().strip(),
            derive_capability_token(master, "schedule"),
        )
        self.assertTrue(self.master.is_file())

    def test_external_roots_require_separate_recovery_and_are_not_archived(
        self,
    ) -> None:
        from yoao.contracts.inference.master_key import generate_master_key

        for source in ("YOAO_MASTER_KEY", "YOAO_MASTER_KEY_FILE"):
            with self.subTest(source=source):
                data = self.root / source
                secrets = data / "secrets"
                secrets.mkdir(parents=True, mode=0o700)
                env = data / "yoao.env"
                key = generate_master_key()
                external = secrets / "managed-elsewhere"
                if source.endswith("_FILE"):
                    external.write_text(key)
                    external.chmod(0o600)
                setting = str(external) if source.endswith("_FILE") else key
                env.write_text(f'{source}="{setting}"\n')
                initialize_credentials(env_file=env, secrets_dir=secrets)
                backup = data / "snapshot"
                backup_credentials(env_file=env, secrets_dir=secrets, backup_dir=backup)
                self.assertFalse((backup / "master.key").exists())
                for path in backup.rglob("*"):
                    if path.is_file():
                        self.assertNotIn(key.encode(), path.read_bytes())
                target = data / "recovered"
                restored_env = target / "yoao.env"
                options = dict(
                    env_file=restored_env,
                    secrets_dir=target / "secrets",
                    backup_dir=backup,
                )
                with self.assertRaises(CredentialInitError):
                    restore_credentials(**options)
                self.assertFalse(target.exists())
                target.mkdir()
                restored_env.write_text(f"YOAO_MASTER_KEY={generate_master_key()}\n")
                untouched = restored_env.read_bytes()
                with self.assertRaises(CredentialInitError):
                    restore_credentials(**options)
                self.assertEqual(restored_env.read_bytes(), untouched)
                self.assertFalse((target / "secrets").exists())
                restored_env.write_text(f"{source}={setting}\n")
                restore_credentials(**options)
                self.assertEqual(parse_env_file(restored_env)[source], setting)
                self.assertFalse((target / "keys/master.key").exists())
                self.assertEqual(
                    (
                        target / "capabilities/notification/notification.key"
                    ).read_bytes(),
                    (data / "capabilities/notification/notification.key").read_bytes(),
                )

    def test_cutover_uses_the_configured_compose_root_without_creating_one(
        self,
    ) -> None:
        from yoao.contracts.inference.master_key import (
            generate_master_key,
            resolve_master_key_bytes,
        )

        self.env_file.write_text("YOAO_DATA_DIR=state\n")
        options = dict(
            env_file=self.env_file,
            secrets_dir=None,
            runtime_config=None,
            mode=None,
            master_key_file=None,
        )
        with self.assertRaises(CredentialInitError):
            resolve_offline_master_key(**options, master_key=None)
        self.assertFalse((self.root / "state").exists())
        keys = self.root / "state/keys"
        keys.mkdir(parents=True)
        path = keys / "master.key"
        path.write_text(generate_master_key())
        path.chmod(0o600)
        expected = resolve_master_key_bytes(data_dir=self.root / "state", environ={})
        self.assertEqual(
            resolve_offline_master_key(**options, master_key=None), expected
        )
        with self.assertRaises(CredentialInitError):
            resolve_offline_master_key(**options, master_key=generate_master_key())
        self.assertFalse((self.root / "state/master.key").exists())

    def test_process_only_root_never_becomes_a_local_default(self) -> None:
        from yoao.contracts.inference.master_key import generate_master_key

        options = dict(env_file=self.env_file, secrets_dir=self.secrets_dir)
        material = generate_master_key()
        with patch.dict(os.environ, YOAO_MASTER_KEY=material):
            initialize_credentials(**options)
            self.assertNotIn(material, self.env_file.read_text())
            self.assertFalse(self.master.exists())
        with self.assertRaises(CredentialInitError):
            initialize_credentials(**options)
        self.assertFalse(self.master.exists())
        with patch.dict(os.environ, YOAO_MASTER_KEY=generate_master_key()):
            self.assertFalse(check_credentials(**options)["ok"])

    def test_desktop_init_keeps_one_private_root_across_restarts_and_restore(
        self,
    ) -> None:
        from yoao.contracts.inference.os_primitives import check_private_path
        from yoao_runtime_config import (
            ManagedInfraConfig,
            configure_runtime,
            ensure_runtime_dirs,
        )

        def configure(name: str):
            base = self.root / name
            cfg = configure_runtime(
                path=base / "runtime.json",
                program_dir=ROOT,
                data_dir=base / "数据 目录",
                cache_dir=base / "cache",
                tmp_dir=base / "tmp",
                python=Path(sys.executable),
                managed_infra=ManagedInfraConfig(enabled=True),
            )
            ensure_runtime_dirs(cfg)
            return cfg

        cfg = configure("初始 目录")
        first = initialize_credentials(runtime_config=cfg, allow_no_docker=True)
        self.assertTrue(first["ok"], first["errors"])
        self.assertNotIn("user_unit_path", first["host_runner"])
        key = cfg.data_dir / "keys" / "master.key"
        original = key.read_bytes()
        cap = cfg.deployer_cap_file.read_bytes()
        for path in (cfg.path, cfg.env_file, key, cfg.deployer_cap_file):
            check_private_path(path)
        second = initialize_credentials(runtime_config=cfg, allow_no_docker=True)
        self.assertEqual(second["created"], [])
        self.assertEqual(key.read_bytes(), original)
        self.assertEqual(cfg.deployer_cap_file.read_bytes(), cap)
        snapshot = self.root / "备份"
        backup_credentials(runtime_config=cfg, backup_dir=snapshot)
        restored = configure("恢复 目录")
        restore_credentials(runtime_config=restored, backup_dir=snapshot)
        report = check_credentials(runtime_config=restored, existing_data=True)
        self.assertTrue(report["ok"], report["errors"])
        self.assertEqual(
            (restored.data_dir / "keys" / "master.key").read_bytes(), original
        )
        self.assertEqual(restored.deployer_cap_file.read_bytes(), cap)
        self.assertTrue(restored.deployer_cap_file.is_relative_to(restored.data_dir))
        key.unlink()
        with self.assertRaisesRegex(CredentialInitError, "existing data"):
            initialize_credentials(runtime_config=cfg, allow_no_docker=True)
        self.assertFalse(key.exists())

    def test_cli_uses_host_config_for_init_snapshot_and_restore(self) -> None:
        from yoao_runtime_config import configure_runtime

        def runtime(name):
            base = self.root / name
            return configure_runtime(
                path=base / "runtime.json",
                program_dir=ROOT,
                data_dir=base / "state",
                cache_dir=base / "cache",
                tmp_dir=base / "tmp",
                python=Path(sys.executable),
            )

        def cli(command, cfg, *args):
            proc = subprocess.run(
                [
                    sys.executable,
                    str(OPS_DIR / "yoao-init.py"),
                    command,
                    "--config",
                    str(cfg.path),
                    "--json",
                    *args,
                ],
                capture_output=True,
                cwd=self.root,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stdout or proc.stderr)
            return json.loads(proc.stdout)

        first = runtime("first")
        second = runtime("second")
        report = cli("init", first)
        self.assertEqual(report["mode"], "bare-metal")
        source = first.data_dir / "keys" / "master.key"
        cap = Path(report["host_runner"]["deployer_cap_file"])
        dump = self.root / "database.sql"
        archive = self.root / "artifacts.tar"
        fingerprint = (
            (first.data_dir / "keys" / "master.key.fingerprint").read_text().strip()
        )
        dump.write_text(
            "COPY public.system_settings (key, value_json) FROM stdin;\n"
            f'master_key_fingerprint\t"{fingerprint}"\n'
            "\\.\n-- PostgreSQL database dump complete\n"
        )
        archive.write_bytes(b"plugin-artifacts")
        snapshot = [
            "--backup-dir",
            str(self.root / "snapshot"),
            "--database-dump",
            str(dump),
            "--artifacts-archive",
            str(archive),
        ]
        cli("backup", first, *snapshot)
        cli("restore", second, *snapshot)
        checked = cli("check", second, "--existing-data")
        self.assertTrue(checked["ok"])
        self.assertEqual(
            (second.data_dir / "keys" / "master.key").read_bytes(), source.read_bytes()
        )
        restored_cap = Path(checked["host_runner"]["deployer_cap_file"])
        self.assertTrue(restored_cap.is_relative_to(second.data_dir))
        self.assertEqual(restored_cap.read_bytes(), cap.read_bytes())
        self.assertFalse((self.root / "data").exists())
        self.assertFalse(self.env_file.exists())

    def test_snapshot_binds_dump_and_artifacts_before_cross_directory_restore(
        self,
    ) -> None:
        from yoao.contracts.inference.master_key import (
            compute_master_key_fingerprint,
            generate_master_key,
            resolve_master_key_bytes,
        )

        source = self.root / "source"
        options = dict(env_file=source / "yoao.env", secrets_dir=source / "secrets")
        initialize_credentials(**options, mode="bare-metal")
        master = resolve_master_key_bytes(data_dir=source, environ={})
        fp = compute_master_key_fingerprint(master)
        dump = self.root / "database.sql"
        archive = self.root / "artifacts.tar"
        archive.write_bytes(b"plugin-artifacts")
        backup = self.root / "snapshot"
        bundle = dict(backup_dir=backup, database_dump=dump, artifacts_archive=archive)

        def write_dump(fingerprint):
            dump.write_text(
                "COPY public.system_settings (value_type, key, value_json) FROM stdin;\n"
                f'str\tmaster_key_fingerprint\t"{fingerprint}"\n'
                "\\.\n-- PostgreSQL database dump complete\n"
            )

        write_dump("0" * 64)
        with self.assertRaises(CredentialInitError):
            backup_credentials(**options, **bundle)
        self.assertFalse(backup.exists())
        write_dump(fp)
        backup_credentials(**options, **bundle)
        target = self.root / "target"
        dest = dict(env_file=target / "app.env", secrets_dir=target / "secrets")
        with self.assertRaises(CredentialInitError):
            restore_credentials(**dest, backup_dir=backup)
        archive.write_bytes(b"different-artifacts")
        with self.assertRaises(CredentialInitError):
            restore_credentials(**dest, **bundle)
        self.assertFalse(target.exists())
        archive.write_bytes(b"plugin-artifacts")
        restore_credentials(**dest, **bundle)
        root = target / "keys" / "master.key"
        self.assertEqual(
            root.read_bytes(), (source / "keys" / "master.key").read_bytes()
        )
        self.assertEqual(stat.S_IMODE(root.stat().st_mode), 0o600)
        env = parse_env_file(dest["env_file"])
        self.assertEqual(Path(env["YOAO_DATA_DIR"]), target)
        connector = Path(env["ASSETS_SOURCE_CONNECTOR_ENCRYPTION_KEY_FILE"])
        self.assertEqual(connector.parent, dest["secrets_dir"])
        self.assertEqual(
            connector.read_bytes(), (source / "secrets" / connector.name).read_bytes()
        )
        self.assertTrue((target / "capabilities/inference/inference.key").exists())
        before = root.stat().st_ino
        restore_credentials(**dest, **bundle)
        self.assertEqual(root.stat().st_ino, before)
        root.write_text(generate_master_key())
        wrong = root.read_bytes()
        connector.write_bytes(b"untouched")
        with self.assertRaises(CredentialInitError):
            restore_credentials(**dest, **bundle)
        self.assertEqual(root.read_bytes(), wrong)
        self.assertEqual(connector.read_bytes(), b"untouched")

    def test_incomplete_or_redirected_snapshot_cannot_write_targets(self) -> None:
        options = dict(env_file=self.env_file, secrets_dir=self.secrets_dir)
        initialize_credentials(**options)
        backup = self.root / "snapshot"
        backup_credentials(**options, backup_dir=backup)
        manifest = backup / "manifest.json"
        original = manifest.read_bytes()
        target = self.root / "target"
        dest = dict(
            env_file=target / ".env", secrets_dir=target / "secrets", backup_dir=backup
        )
        for field in (
            "master.key",
            "env.backup",
            "secrets/assets_source_connector_encryption_key",
        ):
            with self.subTest(field=field):
                snapshot = json.loads(original)
                snapshot["files"]["../escape"] = snapshot["files"].pop(field)
                manifest.write_text(json.dumps(snapshot))
                with self.assertRaises(CredentialInitError):
                    restore_credentials(**dest)
                self.assertFalse(target.exists())
        snapshot = json.loads(original)
        snapshot["master_key_fingerprint"] = "f" * 64
        manifest.write_text(json.dumps(snapshot))
        with self.assertRaises(CredentialInitError):
            restore_credentials(**dest)
        self.assertFalse(target.exists())
        manifest.write_bytes(original)
        (backup / "master.key").unlink()
        with self.assertRaises(CredentialInitError):
            restore_credentials(**dest)
        self.assertFalse(target.exists())

    def test_backup_restore_and_two_phase_rotation_with_real_consumers(self) -> None:
        from yoao_inference.gpu.signing import GPUAdmissionTokenSigner
        from yoao_storage_gateway.connectors.crypto import (
            decrypt_secret,
            encrypt_secret,
            reencrypt_secret,
        )
        from yoao_storage_gateway_runtime.config import load_config

        initialize_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            capabilities=("core", "notifications", "connectors", "gpu"),
        )
        env_map = parse_env_file(self.env_file)
        master_path = self.master
        conn_path = Path(env_map["ASSETS_SOURCE_CONNECTOR_ENCRYPTION_KEY_FILE"])
        gpu_path = Path(env_map["GPU_LIFECYCLE_SIGNING_KEYS_FILE"])

        old_master_key = master_path.read_text(encoding="utf-8").strip()
        old_conn_key = conn_path.read_text(encoding="utf-8").strip()
        conn_ct = encrypt_secret({"access_key": "ak", "secret_key": "sk"}, old_conn_key)

        backup_dir = self.root / "backup-1"
        backup_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            backup_dir=backup_dir,
        )

        rotate_credential(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            spec_id="connector_encryption_key",
            phase="stage",
        )
        staged_conn_key = conn_path.read_text(encoding="utf-8").strip()
        sg_cfg = load_config(
            {
                "ASSETS_SOURCE_DATABASE_URL": "postgresql://u:p@localhost/db",
                "ASSETS_SOURCE_TOKEN": "a" * 32,
                "ASSETS_SOURCE_IMPORT_VERIFY_TOKEN": "b" * 32,
                "ASSETS_SOURCE_S3_ENDPOINT": "http://localhost:9000",
                "ASSETS_SOURCE_S3_PUBLIC_ENDPOINT": "http://localhost:9000",
                "ASSETS_SOURCE_S3_ACCESS_KEY": "ak",
                "ASSETS_SOURCE_S3_SECRET_KEY": "sk",
                "ASSETS_SOURCE_DATASETS_BUCKET": "datasets",
                "ASSETS_SOURCE_IMPORT_BUCKET": "import",
                "ASSETS_SOURCE_MEDIA_CACHE_BUCKET": "media-cache",
                "ASSETS_SOURCE_CONNECTOR_ENCRYPTION_KEY_FILE": str(conn_path),
            }
        )
        self.assertEqual(sg_cfg.connector_encryption_key, staged_conn_key)
        self.assertEqual(
            decrypt_secret(conn_ct, sg_cfg.connector_encryption_key),
            {"access_key": "ak", "secret_key": "sk"},
        )
        conn_ct_new = reencrypt_secret(conn_ct, sg_cfg.connector_encryption_key)
        rotate_credential(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            spec_id="connector_encryption_key",
            phase="finalize",
        )
        self.assertEqual(
            decrypt_secret(conn_ct_new, conn_path.read_text(encoding="utf-8").strip()),
            {"access_key": "ak", "secret_key": "sk"},
        )

        stage_gpu = rotate_credential(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            spec_id="gpu_lifecycle_signing_keys",
            phase="stage",
        )
        act_gpu = rotate_credential(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            spec_id="gpu_lifecycle_signing_keys",
            phase="activate",
        )
        self.assertEqual(act_gpu["active_kid"], stage_gpu["staged_kid"])
        signer = GPUAdmissionTokenSigner.from_file(
            str(gpu_path), str(act_gpu["active_kid"])
        )
        self.assertEqual(signer.active_kid, stage_gpu["staged_kid"])
        rotate_credential(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            spec_id="gpu_lifecycle_signing_keys",
            phase="finalize",
        )
        self.assertEqual(len(json.loads(gpu_path.read_text(encoding="utf-8"))), 1)

        restore_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            backup_dir=backup_dir,
        )
        self.assertEqual(
            master_path.read_text(encoding="utf-8").strip(), old_master_key
        )

    def test_grants_plan_and_cli_entrypoint(self) -> None:
        plan = grants_plan(capabilities=("core", "jobs", "gpu"))
        self.assertIn("infra/docker/pg-jobs-grants.sql", plan["grant_sql_files"])
        self.assertIn("infra/docker/pg-inference-grants.sql", plan["grant_sql_files"])

        proc = subprocess.run(
            [
                sys.executable,
                str(OPS_DIR / "yoao-init.py"),
                "init",
                "--env-file",
                str(self.env_file),
                "--secrets-dir",
                str(self.secrets_dir),
                "--mode",
                "bare-metal",
                "--capabilities",
                "core,format,notifications",
                "--json",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["mode"], "bare-metal")
        self.assertEqual(payload["manual_internal_keys_required"], 0)

        check_proc = subprocess.run(
            [
                sys.executable,
                str(OPS_DIR / "yoao-init.py"),
                "check",
                "--env-file",
                str(self.env_file),
                "--secrets-dir",
                str(self.secrets_dir),
                "--mode",
                "bare-metal",
                "--capabilities",
                "core,format,notifications",
                "--json",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(check_proc.returncode, 0, check_proc.stderr)
        check_payload = json.loads(check_proc.stdout)
        self.assertTrue(check_payload["ok"])

    def test_w2_cutover_reencrypts_verifies_reenters_idempotently_and_refuses_wrong_key(
        self,
    ) -> None:
        import importlib.util
        from cryptography.fernet import Fernet
        from sqlalchemy import create_engine, text
        from yoao.contracts.inference.plugin import (
            PluginInstallation,
            parse_inference_manifest,
        )
        from app.modules.notifications.channel_crypto import (
            decrypt_channel_config,
            decrypt_personal_secrets,
            encrypt_channel_config,
            encrypt_personal_secrets,
        )
        from yoao_inference.plugin_credential_crypto import (
            decrypt_plugin_token,
            encrypt_plugin_token,
        )
        from yoao.contracts.inference.master_key import (
            MasterKeyMismatchError,
            compute_master_key_fingerprint,
            derive_fernet_key,
            generate_master_key,
            resolve_master_key_bytes,
        )

        spec = importlib.util.spec_from_file_location(
            "yoao_init_cli", OPS_DIR / "yoao-init.py"
        )
        assert spec and spec.loader
        yoao_init_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(yoao_init_mod)

        legacy_inf_key = Fernet.generate_key().decode("ascii")
        legacy_notif_key = Fernet.generate_key().decode("ascii")
        unknown_key = Fernet.generate_key().decode("ascii")
        master_key_a = generate_master_key()
        master_key_b = generate_master_key()
        master_bytes_a = resolve_master_key_bytes(
            environ={"YOAO_MASTER_KEY": master_key_a}, auto_create=False
        )
        master_bytes_b = resolve_master_key_bytes(
            environ={"YOAO_MASTER_KEY": master_key_b}, auto_create=False
        )

        manifest = parse_inference_manifest(
            {
                "manifest_schema": "yoao-extension-manifest/v1",
                "extension_point": "inference",
                "plugin_id": "remote-ocr",
                "version": "1.0",
                "publisher": "Team",
                "license": "MIT",
                "protocol_version": "yoao-inference/v2",
                "capabilities": ["inference", "ocr"],
                "extension": {
                    "execution_mode": "direct",
                    "models": [
                        {
                            "id": "ocr",
                            "task": "ocr",
                            "is_interactive": False,
                            "supported_prompts": ["none"],
                            "supported_inputs": ["full_image"],
                            "supported_geometric_outputs": ["polygon"],
                        }
                    ],
                    "pools": {"ocr": {"cap": 1}},
                    "compute": {"device": "cpu", "gpu_memory_mb": 0},
                },
            }
        )
        installation = PluginInstallation(
            installation_id="25ed2397-8764-4798-a769-e311dceaa5b9",
            manifest=manifest,
            revision=1,
            status="active",
            execution_mode="direct",
            resource={"logical_device": "cpu"},
        )
        secret_plain = "legacy-plain-bearer-token-999"
        secret_enc = "legacy-enc-bearer-token-888"
        org_secret = {"app_id": "cli_w2", "app_secret": "org-top-secret-xyz"}
        user_secret = {"webhook_secret": "user-hook-secret-abc"}

        engine = create_engine("sqlite:///:memory:")
        with engine.begin() as conn:
            conn.execute(text("ATTACH DATABASE ':memory:' AS public"))
            conn.execute(text("ATTACH DATABASE ':memory:' AS yoao_notifications_v1"))
            conn.execute(
                text(
                    "CREATE TABLE public.system_settings ("
                    "key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT)"
                )
            )
            conn.execute(
                text(
                    "CREATE TABLE public.ml_backend_registry ("
                    "id TEXT PRIMARY KEY, auth_method TEXT, auth_token TEXT, "
                    "state TEXT, error_message TEXT, extra_params TEXT, updated_at TEXT)"
                )
            )
            conn.execute(
                text(
                    "CREATE TABLE yoao_notifications_v1.notification_channels ("
                    "id TEXT PRIMARY KEY, channel_id TEXT, status TEXT, "
                    "config_ciphertext TEXT, needs_reauth BOOLEAN, disabled_at TEXT, updated_at TEXT)"
                )
            )
            conn.execute(
                text(
                    "CREATE TABLE yoao_notifications_v1.user_notification_channel_bindings ("
                    "id TEXT PRIMARY KEY, secret_ciphertext TEXT, secret_hint TEXT, "
                    "verified_at TEXT, updated_at TEXT)"
                )
            )

            conn.execute(
                text(
                    "INSERT INTO public.ml_backend_registry "
                    "(id, auth_method, auth_token, state, error_message, extra_params) VALUES "
                    "('reg-plain', 'bearer', :plain_tok, 'connected', NULL, :plugin_extra), "
                    "('reg-enc', 'bearer', :enc_tok, 'connected', NULL, :plugin_extra), "
                    "('reg-bad', 'bearer', :bad_tok, 'connected', NULL, :plugin_extra), "
                    "('reg-none', 'none', NULL, 'connected', NULL, '{}'), "
                    "('reg-retired', 'bearer', 'retired-sha256:deadbeef', 'disconnected', NULL, '{}')"
                ),
                {
                    "plain_tok": secret_plain,
                    "enc_tok": encrypt_plugin_token(secret_enc, legacy_inf_key),
                    "bad_tok": encrypt_plugin_token(
                        "unrecoverable-secret", unknown_key
                    ),
                    "plugin_extra": json.dumps(
                        {"plugin": installation.model_dump(mode="json")}
                    ),
                },
            )
            conn.execute(
                text(
                    "INSERT INTO yoao_notifications_v1.notification_channels "
                    "(id, channel_id, status, config_ciphertext, needs_reauth) VALUES "
                    "('ch-ok', 'feishu_dm', 'active', :ok_ct, 0), "
                    "('ch-bad', 'dingtalk_dm', 'active', :bad_ct, 0)"
                ),
                {
                    "ok_ct": encrypt_channel_config(org_secret, legacy_notif_key),
                    "bad_ct": encrypt_channel_config(
                        {"app_secret": "lost"}, unknown_key
                    ),
                },
            )
            conn.execute(
                text(
                    "INSERT INTO yoao_notifications_v1.user_notification_channel_bindings "
                    "(id, secret_ciphertext, secret_hint, verified_at) VALUES "
                    "('b-ok', :ok_ct, 'hint-1', '2026-01-01T00:00:00Z'), "
                    "('b-bad', :bad_ct, 'hint-2', '2026-01-01T00:00:00Z')"
                ),
                {
                    "ok_ct": encrypt_personal_secrets(user_secret, legacy_notif_key),
                    "bad_ct": encrypt_personal_secrets(
                        {"webhook_secret": "lost"}, unknown_key
                    ),
                },
            )

            first = yoao_init_mod.run_w2_cutover_on_connection(
                conn,
                master_key_bytes=master_bytes_a,
                legacy_inference_key=legacy_inf_key,
                legacy_notification_key=legacy_notif_key,
            )
            serialized = json.dumps(first)
            for secret_val in (
                secret_plain,
                secret_enc,
                "org-top-secret-xyz",
                "user-hook-secret-abc",
            ):
                self.assertNotIn(secret_val, serialized)

            self.assertTrue(first["ok"])
            self.assertEqual(
                first["master_key_fingerprint"],
                compute_master_key_fingerprint(master_bytes_a),
            )
            self.assertEqual(first["ml_backend_registry"]["migrated"], 2)
            self.assertEqual(first["ml_backend_registry"]["verified_readback"], 2)
            self.assertEqual(first["ml_backend_registry"]["marked_needs_reauth"], 1)
            self.assertEqual(
                first["ml_backend_registry"]["marked_needs_reauth_ids"], ["reg-bad"]
            )
            self.assertEqual(first["notification_channels"]["migrated"], 1)
            self.assertEqual(first["notification_channels"]["marked_needs_reauth"], 1)
            self.assertEqual(
                first["notification_channels"]["marked_needs_reauth_ids"],
                ["dingtalk_dm"],
            )
            self.assertEqual(first["user_notification_channel_bindings"]["migrated"], 1)
            self.assertEqual(
                first["user_notification_channel_bindings"]["marked_needs_reauth"], 1
            )

            new_inf_key = derive_fernet_key(master_bytes_a, "inference_credentials")
            new_notif_key = derive_fernet_key(
                master_bytes_a, "notification_credentials"
            )
            row_plain = conn.execute(
                text(
                    "SELECT auth_token FROM public.ml_backend_registry WHERE id = 'reg-plain'"
                )
            ).scalar_one()
            row_enc = conn.execute(
                text(
                    "SELECT auth_token FROM public.ml_backend_registry WHERE id = 'reg-enc'"
                )
            ).scalar_one()
            row_bad = conn.execute(
                text(
                    "SELECT state, auth_token, extra_params FROM public.ml_backend_registry WHERE id = 'reg-bad'"
                )
            ).one()
            self.assertEqual(decrypt_plugin_token(row_plain, new_inf_key), secret_plain)
            self.assertEqual(decrypt_plugin_token(row_enc, new_inf_key), secret_enc)
            self.assertEqual(row_bad[0], "disconnected")
            self.assertIsNone(row_bad[1])
            bad_extra = json.loads(row_bad[2])
            self.assertNotIn("needs_reauth", bad_extra)
            reauth_inst = PluginInstallation.model_validate(bad_extra["plugin"])
            self.assertEqual(reauth_inst.status, "needs_reauth")
            self.assertEqual(reauth_inst.desired_state, "stopped")
            self.assertEqual(reauth_inst.installation_id, installation.installation_id)

            ch_ok = conn.execute(
                text(
                    "SELECT config_ciphertext FROM yoao_notifications_v1.notification_channels WHERE id = 'ch-ok'"
                )
            ).scalar_one()
            ch_bad = conn.execute(
                text(
                    "SELECT status, needs_reauth, config_ciphertext "
                    "FROM yoao_notifications_v1.notification_channels WHERE id = 'ch-bad'"
                )
            ).one()
            self.assertEqual(decrypt_channel_config(ch_ok, new_notif_key), org_secret)
            self.assertEqual(ch_bad[0], "disabled")
            self.assertTrue(bool(ch_bad[1]))
            self.assertIsNone(ch_bad[2])

            b_ok = conn.execute(
                text(
                    "SELECT secret_ciphertext FROM yoao_notifications_v1.user_notification_channel_bindings WHERE id = 'b-ok'"
                )
            ).scalar_one()
            b_bad = conn.execute(
                text(
                    "SELECT secret_ciphertext, secret_hint, verified_at "
                    "FROM yoao_notifications_v1.user_notification_channel_bindings WHERE id = 'b-bad'"
                )
            ).one()
            self.assertEqual(decrypt_personal_secrets(b_ok, new_notif_key), user_secret)
            self.assertEqual(b_bad, (None, None, None))

            bad_extra["plugin"]["needs_reauth"] = True
            conn.execute(
                text(
                    "UPDATE public.ml_backend_registry SET extra_params=:extra WHERE id='reg-bad'"
                ),
                {"extra": json.dumps(bad_extra)},
            )
            second = yoao_init_mod.run_w2_cutover_on_connection(
                conn,
                master_key_bytes=master_bytes_a,
            )
            self.assertTrue(second["ok"])
            self.assertEqual(second["ml_backend_registry"]["migrated"], 0)
            self.assertEqual(second["ml_backend_registry"]["already_migrated"], 2)
            self.assertEqual(second["ml_backend_registry"]["marked_needs_reauth"], 0)
            repaired = conn.execute(
                text(
                    "SELECT extra_params FROM public.ml_backend_registry WHERE id='reg-bad'"
                )
            ).scalar_one()
            self.assertEqual(
                PluginInstallation.model_validate(json.loads(repaired)["plugin"]),
                reauth_inst,
            )
            self.assertEqual(second["notification_channels"]["migrated"], 0)
            self.assertEqual(second["notification_channels"]["already_migrated"], 1)
            self.assertEqual(
                second["user_notification_channel_bindings"]["migrated"], 0
            )
            self.assertEqual(
                second["user_notification_channel_bindings"]["already_migrated"], 1
            )

            with self.assertRaises(MasterKeyMismatchError):
                yoao_init_mod.run_w2_cutover_on_connection(
                    conn,
                    master_key_bytes=master_bytes_b,
                )

            fp_after_refusal = json.loads(
                conn.execute(
                    text(
                        "SELECT value_json FROM public.system_settings WHERE key = 'master_key_fingerprint'"
                    )
                ).scalar_one()
            )
            self.assertEqual(
                fp_after_refusal, compute_master_key_fingerprint(master_bytes_a)
            )
            self.assertEqual(
                decrypt_plugin_token(
                    conn.execute(
                        text(
                            "SELECT auth_token FROM public.ml_backend_registry WHERE id = 'reg-enc'"
                        )
                    ).scalar_one(),
                    new_inf_key,
                ),
                secret_enc,
            )

        engine.dispose()

    def test_w2_cutover_rolls_back_on_error_and_ignores_runtime_legacy_env(
        self,
    ) -> None:
        import importlib.util
        from cryptography.fernet import Fernet
        from sqlalchemy import create_engine, text
        from yoao_inference.plugin_credential_crypto import encrypt_plugin_token
        from yoao.contracts.inference.master_key import (
            generate_master_key,
            resolve_master_key_bytes,
        )

        spec = importlib.util.spec_from_file_location(
            "yoao_init_cli_tx", OPS_DIR / "yoao-init.py"
        )
        assert spec and spec.loader
        yoao_init_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(yoao_init_mod)

        legacy_inf_key = Fernet.generate_key().decode("ascii")
        master_key = generate_master_key()
        master_bytes = resolve_master_key_bytes(
            environ={"YOAO_MASTER_KEY": master_key}, auto_create=False
        )
        original_ct = encrypt_plugin_token("rollback-secret-token", legacy_inf_key)

        db_path = self.root / "rollback.sqlite"
        engine = create_engine(f"sqlite:///{db_path}")
        with engine.begin() as conn:
            conn.execute(text("ATTACH DATABASE ':memory:' AS public"))
            conn.execute(text("ATTACH DATABASE ':memory:' AS yoao_notifications_v1"))
            conn.execute(
                text(
                    "CREATE TABLE public.system_settings ("
                    "key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT)"
                )
            )
            conn.execute(
                text(
                    "CREATE TABLE public.ml_backend_registry ("
                    "id TEXT PRIMARY KEY, auth_method TEXT, auth_token TEXT, "
                    "state TEXT, error_message TEXT, extra_params TEXT, updated_at TEXT)"
                )
            )
            conn.execute(
                text(
                    "INSERT INTO public.ml_backend_registry "
                    "(id, auth_method, auth_token, state, error_message, extra_params) VALUES "
                    "('reg-1', 'bearer', :ct, 'connected', NULL, '{}')"
                ),
                {"ct": original_ct},
            )
            with self.assertRaises(Exception):
                with conn.begin_nested():
                    yoao_init_mod.run_w2_cutover_on_connection(
                        conn,
                        master_key_bytes=master_bytes,
                        legacy_inference_key=legacy_inf_key,
                    )
            remaining_ct = conn.execute(
                text(
                    "SELECT auth_token FROM public.ml_backend_registry WHERE id = 'reg-1'"
                )
            ).scalar_one()
            self.assertEqual(remaining_ct, original_ct)
            fp_row = conn.execute(
                text(
                    "SELECT value_json FROM public.system_settings WHERE key = 'master_key_fingerprint'"
                )
            ).scalar_one_or_none()
            self.assertIsNone(fp_row)
        engine.dispose()

        prev_inf = os.environ.get("INFERENCE_PLUGIN_ENCRYPTION_KEY")
        prev_notif = os.environ.get("NOTIFICATION_CHANNEL_ENCRYPTION_KEY")
        os.environ["INFERENCE_PLUGIN_ENCRYPTION_KEY"] = legacy_inf_key
        os.environ["NOTIFICATION_CHANNEL_ENCRYPTION_KEY"] = legacy_inf_key
        try:
            resolved_inf = yoao_init_mod._resolve_optional_legacy_key(
                inline_value=None, file_path=None, label="legacy-inference-key"
            )
            resolved_notif = yoao_init_mod._resolve_optional_legacy_key(
                inline_value=None, file_path=None, label="legacy-notification-key"
            )
            self.assertIsNone(resolved_inf)
            self.assertIsNone(resolved_notif)
        finally:
            if prev_inf is None:
                os.environ.pop("INFERENCE_PLUGIN_ENCRYPTION_KEY", None)
            else:
                os.environ["INFERENCE_PLUGIN_ENCRYPTION_KEY"] = prev_inf
            if prev_notif is None:
                os.environ.pop("NOTIFICATION_CHANNEL_ENCRYPTION_KEY", None)
            else:
                os.environ["NOTIFICATION_CHANNEL_ENCRYPTION_KEY"] = prev_notif

    def test_relative_secrets_dir_writes_absolute_paths_readable_from_other_cwd(
        self,
    ) -> None:
        proc = subprocess.run(
            [
                sys.executable,
                str(OPS_DIR / "yoao-init.py"),
                "init",
                "--env-file",
                ".env",
                "--secrets-dir",
                "data/secrets",
                "--mode",
                "bare-metal",
                "--capabilities",
                "core,connectors",
                "--json",
            ],
            cwd=str(self.root),
            capture_output=True,
            text=True,
            check=True,
        )
        payload = json.loads(proc.stdout)
        self.assertTrue(payload["ok"])
        env_map = parse_env_file(self.root / ".env")
        file_vars = [k for k in env_map if k.endswith("_FILE") and env_map[k]]
        self.assertTrue(file_vars)
        other_cwd = self.root / "subdir"
        other_cwd.mkdir()
        for key in file_vars:
            val = Path(env_map[key])
            self.assertTrue(val.is_absolute(), f"{key} was relative: {val}")
            self.assertTrue(val.is_file(), f"{key} missing at {val}")

    def test_master_key_isolated_to_api_and_derived_deployer_capability_materialized(
        self,
    ) -> None:
        from yoao_host import build_host_service_plan, build_service_env
        from yoao.contracts.inference.master_key import (
            derive_capability_token,
            resolve_master_key_bytes,
        )
        from yoao_runtime_config import configure_runtime

        res = initialize_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            mode="bare-metal",
            capabilities=("core",),
        )
        self.assertTrue(res["ok"], res["errors"])
        self.assertIn("yoao_master_key", res["created"])
        env_map = parse_env_file(self.env_file)
        master_file = self.root / "keys" / "master.key"
        self.assertTrue(master_file.is_file())
        self.assertEqual(stat.S_IMODE(master_file.stat().st_mode), 0o600)

        cap_file = Path(res["host_runner"]["deployer_cap_file"])
        self.assertTrue(cap_file.is_file())
        self.assertEqual(stat.S_IMODE(cap_file.stat().st_mode), 0o600)
        master_bytes = resolve_master_key_bytes(environ=env_map, auto_create=False)
        self.assertEqual(
            cap_file.read_text(encoding="utf-8").strip(),
            derive_capability_token(master_bytes, "deployer_runner"),
        )

        api_env = build_service_env("api", env_map)
        deployer_env = build_service_env("plugin-deployer", env_map)
        worker_env = build_service_env("celery-worker", env_map)
        self.assertEqual(Path(api_env["YOAO_DATA_DIR"]), self.root)
        self.assertNotIn("YOAO_MASTER_KEY_FILE", deployer_env)
        self.assertNotIn("YOAO_MASTER_KEY_FILE", worker_env)

        cfg = configure_runtime(
            path=self.root / "etc" / "runtime.json",
            program_dir=ROOT,
            data_dir=self.root / "data",
            cache_dir=self.root / "cache",
            tmp_dir=self.root / "tmp",
            env_file=self.env_file,
            python=Path(sys.executable),
            ports={"api": 18210},
        )
        plan = build_host_service_plan(cfg, standalone_services=("plugin-deployer",))
        deployer_cmd = next(item for item in plan if item.name == "plugin-deployer")
        self.assertIn("plugin-deployer-runner.py", " ".join(deployer_cmd.argv))
        self.assertIn("http://127.0.0.1:18210", deployer_cmd.argv)

    def test_install_paired_node_identity_preserves_role_key_and_fails_closed(self):
        from uuid import uuid4

        from yoao_host import verify_plugin_deployer_preflight

        node = {"node_id": str(uuid4()), "deployment": "gpu-host", "token": "n" * 48}
        source = self.root / "paired.json"
        source.write_text(json.dumps(node))
        source.chmod(0o600)
        proc = subprocess.run(
            [
                sys.executable,
                str(OPS_DIR / "yoao-init.py"),
                "init",
                "--mode",
                "bare-metal",
                "--env-file",
                str(self.env_file),
                "--secrets-dir",
                str(self.root / "data" / "secrets"),
                "--node-credential-file",
                str(source),
                "--json",
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertNotIn(node["token"], proc.stdout + proc.stderr)
        source.unlink()
        env = parse_env_file(self.env_file)
        self.assertEqual(env["PLUGIN_DEPLOYER_DEPLOYMENT_NAME"], node["deployment"])
        installed = Path(env["PLUGIN_DEPLOYER_NODE_CREDENTIAL_FILE"])
        runner = json.loads(proc.stdout)["host_runner"]
        cap = Path(runner["deployer_cap_file"])
        for key in ("preflight_argv", "exec_argv"):
            argv = runner[key]
            self.assertEqual(
                argv[argv.index("--node-credential-file") + 1], str(installed)
            )
            self.assertEqual(
                argv[argv.index("--deployment-name") + 1], node["deployment"]
            )
        self.assertEqual(installed.parent, cap.parent)
        self.assertEqual(json.loads(installed.read_text()), node)
        self.assertEqual(stat.S_IMODE(installed.stat().st_mode), 0o600)
        self.assertTrue(cap.read_text().startswith("yoao_cap_deployer_runner_"))

        def preflight():
            return verify_plugin_deployer_preflight(
                env_map=env,
                require_non_root=False,
                require_docker=False,
                port_checker=lambda *_: True,
                which_fn=lambda name: f"/usr/bin/{name}",
            )

        self.assertTrue(preflight()["ok"])
        installed.unlink()
        self.assertIn("deployer_token", preflight()["failed_components"])
        del env["PLUGIN_DEPLOYER_NODE_CREDENTIAL_FILE"]
        self.assertTrue(preflight()["ok"])

    def test_p2a_init_renders_non_root_runner_units_and_compose_vs_bare_metal_defaults(
        self,
    ) -> None:
        compose_env = self.root / "compose.env"
        compose_secrets = self.root / "compose_secrets"
        res_compose = initialize_credentials(
            env_file=compose_env,
            secrets_dir=compose_secrets,
            mode="compose",
            capabilities=("core", "gpu"),
            program_dir=ROOT,
        )
        self.assertTrue(res_compose["ok"], res_compose["errors"])
        c_map = parse_env_file(compose_env)
        self.assertEqual(c_map["PLUGIN_DEPLOYER_ENDPOINT_HOST"], "host.docker.internal")
        self.assertEqual(c_map["PLUGIN_DEPLOYER_DOCKER_NETWORK"], "yoao-plugins")
        self.assertEqual(c_map["PLUGIN_DEPLOYER_API_URL"], "http://127.0.0.1:8080")
        c_state = Path(c_map["PLUGIN_DEPLOYER_STATE_ROOT"])

        lan_env = self.root / "lan_compose.env"
        lan_secrets = self.root / "lan_compose_secrets"
        lan_env.write_text("LAN_BIND_IP=192.168.10.25\n", encoding="utf-8")
        res_lan = initialize_credentials(
            env_file=lan_env,
            secrets_dir=lan_secrets,
            mode="compose",
            capabilities=("core",),
        )
        self.assertTrue(res_lan["ok"], res_lan["errors"])
        self.assertEqual(
            parse_env_file(lan_env)["PLUGIN_DEPLOYER_API_URL"],
            "http://127.0.0.1:18080",
        )
        self.assertTrue(c_state.is_dir())
        self.assertEqual(stat.S_IMODE(c_state.stat().st_mode), 0o700)
        self.assertTrue(Path(c_map["GPU_LIFECYCLE_VERIFY_PUBLIC_KEYS_FILE"]).is_file())

        sys_unit = Path(res_compose["host_runner"]["system_unit_path"])
        usr_unit = Path(res_compose["host_runner"]["user_unit_path"])
        self.assertTrue(sys_unit.is_file())
        self.assertTrue(usr_unit.is_file())
        sys_text = sys_unit.read_text(encoding="utf-8")
        self.assertNotIn("User=root", sys_text)
        self.assertIn("--preflight-only", sys_text)
        self.assertNotIn("@RUNNER_USER@", sys_text)

        chk = check_credentials(
            env_file=compose_env,
            secrets_dir=compose_secrets,
            mode="compose",
            capabilities=("core", "gpu"),
        )
        self.assertTrue(chk["ok"], chk["errors"])
        self.assertTrue(chk["host_runner"]["token_configured"])
        self.assertEqual(Path(chk["host_runner"]["state_root"]), c_state.resolve())

        with self.assertRaises(CredentialInitError):
            initialize_credentials(
                env_file=self.root / "root_bad.env",
                secrets_dir=self.root / "root_bad_secrets",
                mode="bare-metal",
                capabilities=("core",),
                runner_user="root",
            )

    def test_d0a_runtime_config_init_non_default_dirs_and_port_change_preserves_secrets(
        self,
    ) -> None:
        from yoao_runtime_config import (
            RuntimeConfigError,
            configure_runtime,
            with_ports,
        )

        with self.assertRaises(RuntimeConfigError):
            configure_runtime(
                path=self.root / "nested.json",
                program_dir=self.root / "prog",
                data_dir=self.root / "prog" / "data",
                cache_dir=self.root / "cache",
                tmp_dir=self.root / "tmp",
                python=Path(sys.executable),
            )

        prog_dir = self.root / "custom_prog"
        data_dir = self.root / "custom_data"
        cache_dir = self.root / "custom_cache"
        tmp_dir = self.root / "custom_tmp"
        tools_dir = self.root / "custom_tools"
        outside_cwd = self.root / "unrelated_cwd"
        for d in (prog_dir / "systemd", prog_dir / "bin", tools_dir, outside_cwd):
            d.mkdir(parents=True)
        py_wrapper = tools_dir / "python-runtime"
        py_wrapper.write_text(
            f'#!/bin/sh\nexec {sys.executable!r} "$@"\n', encoding="utf-8"
        )
        py_wrapper.chmod(0o755)
        for name in (
            "yoao-init.py",
            "yoao-host.py",
            "yoao_host.py",
            "yoao_credentials.py",
            "yoao_runtime_config.py",
            "plugin-deployer-runner.py",
        ):
            (prog_dir / "bin" / name).write_bytes((OPS_DIR / name).read_bytes())
        (prog_dir / "app" / "assembly").mkdir(parents=True)
        (prog_dir / "app" / "assembly" / "runtime_manifest.py").write_bytes(
            (API_DIR / "app" / "assembly" / "runtime_manifest.py").read_bytes()
        )
        (prog_dir / "systemd" / "yoao-plugin-deployer.service.in").write_bytes(
            (
                ROOT / "infra" / "systemd" / "yoao-plugin-deployer.service.in"
            ).read_bytes()
        )

        cfg_path = self.root / "etc" / "runtime.json"
        cfg = configure_runtime(
            path=cfg_path,
            program_dir=prog_dir,
            data_dir=data_dir,
            cache_dir=cache_dir,
            tmp_dir=tmp_dir,
            python=py_wrapper,
            bind_host="127.0.0.1",
            ports={"api": 18311},
            runner_allowed_ports="19100-19104",
        )

        init_proc = subprocess.run(
            [
                sys.executable,
                str(prog_dir / "bin" / "yoao-init.py"),
                "init",
                "--config",
                str(cfg_path),
                "--mode",
                "bare-metal",
                "--profile",
                "strict",
                "--allow-no-docker",
                "--capabilities",
                "core,format,inference",
                "--json",
            ],
            cwd=str(outside_cwd),
            capture_output=True,
            text=True,
            check=True,
        )
        init_doc = json.loads(init_proc.stdout)
        self.assertTrue(init_doc["ok"], init_doc)
        env_before = parse_env_file(cfg.env_file)
        self.assertEqual(env_before["PLUGIN_SECURITY_PROFILE"], "strict")
        self.assertNotIn("PLUGIN_LAN_POLICY_ENABLED", env_before)
        self.assertEqual(
            env_before["PLUGIN_DEPLOYER_API_URL"], "http://127.0.0.1:18311"
        )
        self.assertEqual(
            Path(env_before["PLUGIN_DEPLOYER_STATE_ROOT"]), cfg.runner_state_root
        )
        self.assertEqual(
            Path(env_before["PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS"]),
            cfg.runner_package_root,
        )
        master_before = (cfg.data_dir / "keys" / "master.key").read_bytes()
        cap_before = cfg.deployer_cap_file.read_text(encoding="utf-8").strip()
        unit_text = Path(init_doc["host_runner"]["user_unit_path"]).read_text(
            encoding="utf-8"
        )
        self.assertIn(f"YOAO_RUNTIME_CONFIG={cfg_path}", unit_text)
        self.assertNotIn("apps/api", unit_text)

        updated_cfg = with_ports(cfg, {"api": 18322})
        reinit = initialize_credentials(
            mode="bare-metal",
            security_profile="default",
            capabilities=("core", "format", "inference"),
            allow_no_docker=True,
            runtime_config=updated_cfg,
        )
        self.assertTrue(reinit["ok"], reinit["errors"])
        self.assertEqual(reinit["created"], [])
        env_after = parse_env_file(cfg.env_file)
        self.assertEqual(env_after["PLUGIN_SECURITY_PROFILE"], "strict")
        self.assertNotIn("PLUGIN_LAN_POLICY_ENABLED", env_after)
        self.assertEqual(env_after["PLUGIN_DEPLOYER_API_URL"], "http://127.0.0.1:18322")
        master_after = (updated_cfg.data_dir / "keys" / "master.key").read_bytes()
        cap_after = updated_cfg.deployer_cap_file.read_text(encoding="utf-8").strip()
        self.assertEqual(master_before, master_after)
        self.assertEqual(cap_before, cap_after)

    def test_r8_compose_init_without_program_dir_renders_units_and_reports_blockers(
        self,
    ) -> None:
        proc = subprocess.run(
            [
                sys.executable,
                str(OPS_DIR / "yoao-init.py"),
                "init",
                "--mode",
                "compose",
                "--env-file",
                str(self.env_file),
                "--secrets-dir",
                str(self.secrets_dir),
                "--allow-no-docker",
                "--json",
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        doc = json.loads(proc.stdout)
        self.assertTrue(doc["ok"], doc)
        hr = doc["host_runner"]
        self.assertTrue(hr["config_ready"])
        self.assertFalse(hr["service_installed"])
        self.assertFalse(hr["runner_online"])
        self.assertTrue(Path(hr["user_unit_path"]).is_file())
        self.assertTrue(Path(hr["system_unit_path"]).is_file())
        unit_text = Path(hr["user_unit_path"]).read_text(encoding="utf-8")
        self.assertIn(str(OPS_DIR / "plugin-deployer-runner.py"), unit_text)

        relocated = self.root / "relocated-yoao"
        (relocated / "infra" / "systemd").mkdir(parents=True)
        (relocated / "scripts" / "ops").mkdir(parents=True)
        (
            relocated / "infra" / "systemd" / "yoao-plugin-deployer.service.in"
        ).write_text(
            (ROOT / "infra" / "systemd" / "yoao-plugin-deployer.service.in").read_text(
                encoding="utf-8"
            ),
            encoding="utf-8",
        )
        (relocated / "apps" / "api" / "app" / "assembly").mkdir(parents=True)
        (
            relocated / "apps" / "api" / "app" / "assembly" / "runtime_manifest.py"
        ).write_text(
            (
                ROOT / "apps" / "api" / "app" / "assembly" / "runtime_manifest.py"
            ).read_text(encoding="utf-8"),
            encoding="utf-8",
        )
        (relocated / "scripts" / "ops" / "plugin-deployer-runner.py").write_text(
            "# stub\n", encoding="utf-8"
        )
        rel_env = self.root / "rel.env"
        rel_sec = self.root / "rel-secrets"
        rel_res = initialize_credentials(
            env_file=rel_env,
            secrets_dir=rel_sec,
            mode="compose",
            allow_no_docker=True,
            program_dir=relocated,
        )
        self.assertTrue(rel_res["ok"], rel_res)
        rel_unit = Path(rel_res["host_runner"]["user_unit_path"]).read_text(
            encoding="utf-8"
        )
        self.assertIn(
            str(relocated / "scripts" / "ops" / "plugin-deployer-runner.py"), rel_unit
        )

        fake_bin = self.root / "fake-bin"
        fake_bin.mkdir()
        fake_systemctl = fake_bin / "systemctl"
        fake_systemctl.write_text(
            "#!/bin/sh\necho 'Failed to connect to bus: No medium found' >&2\nexit 1\n",
            encoding="utf-8",
        )
        fake_systemctl.chmod(0o755)
        fake_home = self.root / "fake-home"
        fake_home.mkdir()
        env_with_fake = {
            **os.environ,
            "PATH": f"{fake_bin}:{os.environ.get('PATH', '')}",
            "HOME": str(fake_home),
        }
        fail_proc = subprocess.run(
            [
                sys.executable,
                str(OPS_DIR / "yoao-init.py"),
                "init",
                "--mode",
                "compose",
                "--env-file",
                str(self.env_file),
                "--secrets-dir",
                str(self.secrets_dir),
                "--allow-no-docker",
                "--enable-runner-service",
                "--json",
            ],
            env=env_with_fake,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(fail_proc.returncode, 0)
        fail_doc = json.loads(fail_proc.stdout)
        self.assertFalse(fail_doc["ok"])
        self.assertTrue(fail_doc["host_runner"]["config_ready"])
        self.assertFalse(fail_doc["host_runner"]["service_installed"])
        self.assertFalse(fail_doc["host_runner"]["runner_online"])
        self.assertTrue(fail_doc["runner_blockers"])
        self.assertIn("systemctl", fail_doc["runner_blockers"][0])

    def test_plugin_control_state_is_private_to_api(self) -> None:
        import yaml

        class ComposeLoader(yaml.SafeLoader):
            pass

        ComposeLoader.add_constructor("!reset", lambda _loader, _node: None)

        for compose_rel in (
            "docker-compose.lan-prod.yml",
            "docker-compose.prod.yml",
        ):
            compose_doc = yaml.load(
                (ROOT / compose_rel).read_text(encoding="utf-8"), Loader=ComposeLoader
            )
            self.assertIn("plugin_control_state", compose_doc.get("volumes") or {})
            services = compose_doc["services"]
            self.assertIn(
                "plugin_control_state:/var/lib/yoao/control/plugin-deployer",
                services["api"]["volumes"],
            )
            for svc_name, svc in services.items():
                vols = (svc or {}).get("volumes") or []
                vol_strs = [
                    v if isinstance(v, str) else f"{v.get('source')}:{v.get('target')}"
                    for v in vols
                ]
                if svc_name != "api":
                    self.assertFalse(
                        any("plugin_control_state:" in s for s in vol_strs),
                        f"{compose_rel}:{svc_name} must not mount plugin_control_state",
                    )
                self.assertFalse(
                    any("docker.sock" in s for s in vol_strs),
                    f"{compose_rel}:{svc_name} must never mount docker.sock",
                )
                if svc_name != "api":
                    env_block = (svc or {}).get("environment") or {}
                    self.assertEqual(env_block.get("YOAO_MASTER_KEY", ""), "")
                    self.assertEqual(env_block.get("YOAO_MASTER_KEY_FILE", ""), "")


if __name__ == "__main__":
    unittest.main()
