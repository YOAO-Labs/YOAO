from __future__ import annotations

import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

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
    restore_credentials,
    rotate_credential,
)


class YoaoCredentialsInitTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.env_file = self.root / ".env"
        self.secrets_dir = self.root / "secrets"

    def test_fresh_init_idempotent_zero_manual_keys_and_strict_permissions(
        self,
    ) -> None:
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
        self.assertIn("format_adapter_key", first["created"])
        self.assertIn("notification_channel_key", first["created"])
        self.assertIn("connector_encryption_key", first["created"])
        self.assertIn("gpu_lifecycle_signing_keys", first["created"])

        self.assertEqual(stat.S_IMODE(self.secrets_dir.stat().st_mode), 0o700)
        env_map = parse_env_file(self.env_file)
        self.assertEqual(env_map["PLUGIN_SECURITY_PROFILE"], "strict")
        self.assertEqual(env_map["PLUGIN_LAN_POLICY_ENABLED"], "false")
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

        secret_values: dict[str, str] = {}
        for var in (
            "FORMAT_ADAPTER_ENCRYPTION_KEY_FILE",
            "NOTIFICATION_CHANNEL_ENCRYPTION_KEY_FILE",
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

        pub_path = self.secrets_dir / "gpu_lifecycle_verify_public_keys.json"
        self.assertTrue(pub_path.is_file())
        pub_keys = json.loads(pub_path.read_text(encoding="utf-8"))
        self.assertIn(env_map["GPU_LIFECYCLE_ACTIVE_SIGNING_KID"], pub_keys)

        second = initialize_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            mode="compose",
            security_profile="lan",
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
        env_after = parse_env_file(self.env_file)
        self.assertEqual(env_after["PLUGIN_SECURITY_PROFILE"], "strict")
        for var, expected in secret_values.items():
            self.assertEqual(
                Path(env_after[var]).read_text(encoding="utf-8").strip(), expected
            )

    def test_fresh_init_defaults_to_lan_and_legacy_lan_upgrade_preserves_strict(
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
        self.assertEqual(fresh_env["PLUGIN_SECURITY_PROFILE"], "lan")
        self.assertEqual(fresh_env["PLUGIN_LAN_POLICY_ENABLED"], "true")

        legacy_env_file = self.root / "legacy.env"
        legacy_secrets = self.root / "legacy_secrets"
        legacy_env_file.write_text("PLUGIN_SECURITY_PROFILE=lan\n", encoding="utf-8")
        upgraded = initialize_credentials(
            env_file=legacy_env_file,
            secrets_dir=legacy_secrets,
            mode="compose",
            capabilities=("core",),
        )
        self.assertTrue(upgraded["ok"], upgraded["errors"])
        upgraded_env = parse_env_file(legacy_env_file)
        self.assertEqual(upgraded_env["PLUGIN_SECURITY_PROFILE"], "lan")
        self.assertEqual(upgraded_env["PLUGIN_LAN_POLICY_ENABLED"], "false")

    def test_mutual_exclusion_and_existing_value_precedence(self) -> None:
        from cryptography.fernet import Fernet

        existing_key = Fernet.generate_key().decode("ascii")
        self.env_file.write_text(
            f"FORMAT_ADAPTER_ENCRYPTION_KEY={existing_key}\n",
            encoding="utf-8",
        )
        res = initialize_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            capabilities=("core", "format"),
        )
        self.assertTrue(res["ok"], res["errors"])
        self.assertIn("format_adapter_key", res["preserved"])
        env_map = parse_env_file(self.env_file)
        self.assertEqual(env_map["FORMAT_ADAPTER_ENCRYPTION_KEY"], existing_key)
        self.assertFalse(env_map.get("FORMAT_ADAPTER_ENCRYPTION_KEY_FILE"))

        conflict_file = self.secrets_dir / "conflict_key"
        conflict_file.write_text(existing_key + "\n", encoding="utf-8")
        conflict_file.chmod(0o600)
        self.env_file.write_text(
            f"FORMAT_ADAPTER_ENCRYPTION_KEY={existing_key}\n"
            f"FORMAT_ADAPTER_ENCRYPTION_KEY_FILE={conflict_file}\n",
            encoding="utf-8",
        )
        check = check_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            capabilities=("core", "format"),
        )
        self.assertFalse(check["ok"])
        self.assertTrue(any("Mutual exclusion" in err for err in check["errors"]))
        with self.assertRaises(CredentialInitError):
            initialize_credentials(
                env_file=self.env_file,
                secrets_dir=self.secrets_dir,
                capabilities=("core", "format"),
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
                capabilities=("core", "format"),
                existing_data=True,
            )
        self.assertIn("Restore", str(ctx.exception))

        initialize_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            capabilities=("core", "format"),
        )
        os.chmod(self.secrets_dir, 0o755)
        check_dir = check_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            capabilities=("core", "format"),
        )
        self.assertFalse(check_dir["ok"])
        self.assertTrue(any("chmod 700" in err for err in check_dir["errors"]))

        os.chmod(self.secrets_dir, 0o700)
        key_file = Path(
            parse_env_file(self.env_file)["FORMAT_ADAPTER_ENCRYPTION_KEY_FILE"]
        )
        os.chmod(key_file, 0o644)
        check_file = check_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            capabilities=("core", "format"),
        )
        self.assertFalse(check_file["ok"])
        self.assertTrue(any("chmod 600" in err for err in check_file["errors"]))

    def test_backup_restore_and_two_phase_rotation_with_real_consumers(self) -> None:
        from app.modules.labeling.format_adapter_security import (
            decrypt_adapter_token,
            encrypt_adapter_token,
            reencrypt_adapter_token,
        )
        from app.modules.notifications.channel_crypto import (
            decrypt_channel_token,
            encrypt_channel_token,
            reencrypt_channel_token,
        )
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
            capabilities=("core", "format", "notifications", "connectors", "gpu"),
        )
        env_map = parse_env_file(self.env_file)
        fmt_path = Path(env_map["FORMAT_ADAPTER_ENCRYPTION_KEY_FILE"])
        notif_path = Path(env_map["NOTIFICATION_CHANNEL_ENCRYPTION_KEY_FILE"])
        conn_path = Path(env_map["ASSETS_SOURCE_CONNECTOR_ENCRYPTION_KEY_FILE"])
        gpu_path = Path(env_map["GPU_LIFECYCLE_SIGNING_KEYS_FILE"])

        old_fmt_key = fmt_path.read_text(encoding="utf-8").strip()
        old_notif_key = notif_path.read_text(encoding="utf-8").strip()
        old_conn_key = conn_path.read_text(encoding="utf-8").strip()

        fmt_ct = encrypt_adapter_token("fmt-bearer-secret-1234567890", old_fmt_key)
        notif_ct = encrypt_channel_token(
            "notif-bearer-secret-1234567890", old_notif_key
        )
        conn_ct = encrypt_secret({"access_key": "ak", "secret_key": "sk"}, old_conn_key)

        backup_dir = self.root / "backup-1"
        backup_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            backup_dir=backup_dir,
        )

        stage_fmt = rotate_credential(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            spec_id="format_adapter_key",
            phase="stage",
        )
        self.assertEqual(stage_fmt["active_key_count"], 2)
        staged_fmt_key = fmt_path.read_text(encoding="utf-8").strip()
        self.assertEqual(
            decrypt_adapter_token(fmt_ct, staged_fmt_key),
            "fmt-bearer-secret-1234567890",
        )
        fmt_ct_new = reencrypt_adapter_token(fmt_ct, staged_fmt_key)
        rotate_credential(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            spec_id="format_adapter_key",
            phase="finalize",
        )
        final_fmt_key = fmt_path.read_text(encoding="utf-8").strip()
        self.assertEqual(
            decrypt_adapter_token(fmt_ct_new, final_fmt_key),
            "fmt-bearer-secret-1234567890",
        )
        with self.assertRaises(Exception):
            decrypt_adapter_token(fmt_ct, final_fmt_key)

        rotate_credential(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            spec_id="notification_channel_key",
            phase="stage",
        )
        staged_notif_key = notif_path.read_text(encoding="utf-8").strip()
        self.assertEqual(
            decrypt_channel_token(notif_ct, staged_notif_key),
            "notif-bearer-secret-1234567890",
        )
        notif_ct_new = reencrypt_channel_token(notif_ct, staged_notif_key)
        rotate_credential(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            spec_id="notification_channel_key",
            phase="finalize",
        )
        self.assertEqual(
            decrypt_channel_token(
                notif_ct_new, notif_path.read_text(encoding="utf-8").strip()
            ),
            "notif-bearer-secret-1234567890",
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
        self.assertEqual(fmt_path.read_text(encoding="utf-8").strip(), old_fmt_key)
        self.assertEqual(
            decrypt_adapter_token(fmt_ct, old_fmt_key), "fmt-bearer-secret-1234567890"
        )

    def test_grants_plan_and_cli_entrypoint(self) -> None:
        plan = grants_plan(capabilities=("core", "jobs", "gpu"))
        self.assertIn("infra/docker/jobs-grants.sql", plan["grant_sql_files"])
        self.assertIn("infra/docker/inference-grants.sql", plan["grant_sql_files"])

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

    def test_training_lease_signing_keys_support_two_phase_versioned_rotation(
        self,
    ) -> None:
        from app.services.training_lease_tokens import (
            issue_versioned_lease_token,
            verify_versioned_lease_token,
        )

        init_res = initialize_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            capabilities=("core", "training"),
        )
        self.assertTrue(init_res["ok"])
        env_map = parse_env_file(self.env_file)
        lease_path = Path(env_map["TRAINING_LEASE_SIGNING_KEY_FILE"])
        v1_keyring = lease_path.read_text(encoding="utf-8").strip()
        self.assertTrue(v1_keyring.startswith("v1:"))

        in_flight_token = issue_versioned_lease_token(
            domain="training",
            resource_id="node-1/GPU-0",
            subject_id="att-1",
            claim_id="claim-1",
            fence_token=1,
            keyring_raw=v1_keyring,
        )

        staged = rotate_credential(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            spec_id="training_lease_signing_key",
            phase="stage",
        )
        self.assertEqual(staged["phase"], "stage")
        self.assertEqual(staged["active_version"], "v2")
        self.assertEqual(staged["retained_versions"], ["v2", "v1"])
        staged_keyring = lease_path.read_text(encoding="utf-8").strip()
        self.assertEqual(
            verify_versioned_lease_token(
                in_flight_token,
                domain="training",
                resource_id="node-1/GPU-0",
                subject_id="att-1",
                claim_id="claim-1",
                fence_token=1,
                keyring_raw=staged_keyring,
            ),
            "v1",
        )

        finalized = rotate_credential(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            spec_id="training_lease_signing_key",
            phase="finalize",
        )
        self.assertEqual(finalized["phase"], "finalize")
        self.assertEqual(finalized["active_version"], "v2")
        self.assertEqual(finalized["retired_versions"], ["v1"])
        final_keyring = lease_path.read_text(encoding="utf-8").strip()
        self.assertTrue(final_keyring.startswith("v2:"))
        self.assertNotIn("v1:", final_keyring)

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
                "core,training",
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

    def test_plugin_deployer_runner_token_created_and_isolated_to_api_and_deployer(
        self,
    ) -> None:
        from yoao_host import build_host_service_plan, build_service_env
        from yoao_runtime_config import configure_runtime

        res = initialize_credentials(
            env_file=self.env_file,
            secrets_dir=self.secrets_dir,
            mode="bare-metal",
            capabilities=("core",),
        )
        self.assertTrue(res["ok"], res["errors"])
        self.assertIn("plugin_deployer_runner_token", res["created"])
        env_map = parse_env_file(self.env_file)
        token_file = Path(env_map["PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE"])
        self.assertTrue(token_file.is_file())
        self.assertEqual(stat.S_IMODE(token_file.stat().st_mode), 0o600)

        api_env = build_service_env("api", env_map)
        deployer_env = build_service_env("plugin-deployer", env_map)
        worker_env = build_service_env("celery-worker", env_map)
        self.assertIn("PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE", api_env)
        self.assertIn("PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE", deployer_env)
        self.assertNotIn("PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE", worker_env)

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
        self.assertEqual(env_before["PLUGIN_LAN_POLICY_ENABLED"], "false")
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
        token_before = (
            Path(env_before["PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE"])
            .read_text(encoding="utf-8")
            .strip()
        )
        unit_text = Path(init_doc["host_runner"]["user_unit_path"]).read_text(
            encoding="utf-8"
        )
        self.assertIn(f"YOAO_RUNTIME_CONFIG={cfg_path}", unit_text)
        self.assertNotIn("apps/api", unit_text)

        updated_cfg = with_ports(cfg, {"api": 18322})
        reinit = initialize_credentials(
            mode="bare-metal",
            security_profile="lan",
            capabilities=("core", "format", "inference"),
            allow_no_docker=True,
            runtime_config=updated_cfg,
        )
        self.assertTrue(reinit["ok"], reinit["errors"])
        self.assertEqual(reinit["created"], [])
        env_after = parse_env_file(cfg.env_file)
        self.assertEqual(env_after["PLUGIN_SECURITY_PROFILE"], "strict")
        self.assertEqual(env_after["PLUGIN_LAN_POLICY_ENABLED"], "false")
        self.assertEqual(env_after["PLUGIN_DEPLOYER_API_URL"], "http://127.0.0.1:18322")
        token_after = (
            Path(env_after["PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE"])
            .read_text(encoding="utf-8")
            .strip()
        )
        self.assertEqual(token_before, token_after)

    def test_r8_compose_init_without_program_dir_renders_units_reports_blockers_and_compose_shares_policy_state(
        self,
    ) -> None:
        """R8: Default compose init without --program-dir renders systemd units from inferred program_dir, distinguishes config_ready/service_installed/runner_online, reports systemctl failure blockers, and Compose shares plugin control state without exposing runner tokens to workers."""
        import yaml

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

        for compose_rel in (
            "docker-compose.lan-prod.yml",
            "infra/compose/docker-compose.plugin-deployer.yml",
        ):
            compose_doc = yaml.safe_load(
                (ROOT / compose_rel).read_text(encoding="utf-8")
            )
            self.assertIn("plugin_control_state", compose_doc.get("volumes") or {})
            services = compose_doc["services"]
            for svc_name in (
                "api",
                "celery-worker",
                "celery-worker-maintenance",
                "celery-worker-gpu",
                "celery-worker-cpu",
                "celery-beat",
            ):
                svc = services[svc_name]
                vols = svc.get("volumes") or []
                vol_strs = [
                    v if isinstance(v, str) else f"{v.get('source')}:{v.get('target')}"
                    for v in vols
                ]
                self.assertTrue(
                    any(
                        "plugin_control_state:/var/lib/yoao-plugin-control" in s
                        for s in vol_strs
                    ),
                    f"{compose_rel}:{svc_name} missing shared plugin_control_state mount",
                )
                self.assertFalse(
                    any("docker.sock" in s for s in vol_strs),
                    f"{compose_rel}:{svc_name} must never mount docker.sock",
                )
                if svc_name != "api":
                    env_block = svc.get("environment") or {}
                    self.assertEqual(
                        env_block.get("PLUGIN_DEPLOYER_RUNNER_TOKEN", ""), ""
                    )
                    self.assertEqual(
                        env_block.get("PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE", ""), ""
                    )


if __name__ == "__main__":
    unittest.main()
