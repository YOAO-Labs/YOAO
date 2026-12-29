import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
PRODUCTION = {
    "ENVIRONMENT": "production",
    "DATABASE_URL": "postgresql+asyncpg://runtime:fixture@postgres/fixture",
    "REDIS_URL": "redis://redis:6379/0",
    "S3_ENDPOINT": "minio:9000",
    "S3_ACCESS_KEY": "fixture",
    "S3_SECRET_KEY": "fixture-secret",
    "CORS_ALLOW_ORIGINS": '["https://app.example.test"]',
}
JOBS_RECOVERY = "celery-worker-jobs-recovery"
JOBS_DISPATCH_FILE = "/run/secrets/jobs_dispatch_database_url"
JOBS_PUBLICATION_FILE = "/run/secrets/jobs_publication_database_url"
ALERT_CONFIG = "/etc/alertmanager/alertmanager.yml"
ALERT_PASSWORD = "/run/secrets/alertmanager_smtp_password"
INSIGHTS_REFRESH_KEY = "INSIGHTS_REFRESH_DATABASE_URL_FILE"
INSIGHTS_REFRESH_TARGET = "/run/secrets/insights_refresh_database_url"
SOURCE_SPOOL = "/var/lib/yoao/assets-source/spool"
SOURCE_URL = "http://assets-source:8767"
SOURCE_CONFIG = {
    "ASSETS_SOURCE_S3_ENDPOINT": "http://minio:9000",
    "ASSETS_SOURCE_S3_PUBLIC_ENDPOINT": "https://storage.example.test",
    "ASSETS_SOURCE_DATASETS_BUCKET": "fixture-datasets",
    "ASSETS_SOURCE_IMPORT_BUCKET": "fixture-import",
    "ASSETS_SOURCE_MEDIA_CACHE_BUCKET": "fixture-media-cache",
}
SOURCE_CLIENT_FILES = {
    "READ": "ASSETS_SOURCE_SAVED_IO_READ_TOKEN_FILE",
    "WRITE": "ASSETS_SOURCE_SAVED_IO_WRITE_TOKEN_FILE",
    "CLEANUP": "ASSETS_SOURCE_SAVED_IO_CLEANUP_TOKEN_FILE",
    "CONNECTIONS": "ASSETS_SOURCE_CONNECTIONS_TOKEN_FILE",
}
SOURCE_ONLY_SECRETS = (
    "ASSETS_SOURCE_DATABASE_URL",
    "ASSETS_SOURCE_TOKEN",
    "ASSETS_SOURCE_IMPORT_VERIFY_TOKEN",
    "ASSETS_SOURCE_SAVED_IO_DATABASE_URL",
    "ASSETS_SOURCE_SAVED_IO_CUTOVER_TOKEN",
    "ASSETS_SOURCE_CONNECTOR_ENCRYPTION_KEY",
    "ASSETS_SOURCE_NATIVE_PYRAMID_READER_TOKEN",
    "ASSETS_SOURCE_NATIVE_PYRAMID_WRITER_TOKEN",
    "ASSETS_SOURCE_NATIVE_PYRAMID_CLEANUP_TOKEN",
    "ASSETS_SOURCE_NATIVE_S3_ACCESS_KEY",
    "ASSETS_SOURCE_NATIVE_S3_SECRET_KEY",
    "ASSETS_SOURCE_S3_ACCESS_KEY",
    "ASSETS_SOURCE_S3_SECRET_KEY",
    "CONNECTOR_ENCRYPTION_KEY",
)
SOURCE_WORKER_SCOPES = {
    "api": {"READ", "WRITE", "CLEANUP", "CONNECTIONS"},
    "celery-worker": {"READ", "WRITE", "CLEANUP"},
    "celery-worker-cpu": {"READ", "WRITE", "CLEANUP"},
    "celery-worker-gpu": {"READ", "WRITE", "CLEANUP"},
    "celery-worker-export": {"READ", "WRITE", "CLEANUP"},
    "celery-worker-maintenance": {"READ", "WRITE"},
    "celery-worker-image-pyramid": {"READ", "WRITE"},
}


def source_secret_target(name):
    return f"/run/secrets/{name.removesuffix('_FILE').lower()}"


@unittest.skipUnless(shutil.which("docker"), "Docker Compose CLI is required")
class ComposeMailTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        for name in (
            "docker-compose.yml",
            "docker-compose.prod.yml",
            "docker-compose.lan-prod.yml",
            "infra/compose/docker-compose.assets-source.yml",
            "infra/compose/docker-compose.identity.yml",
            "infra/compose/docker-compose.notifications-publisher.yml",
            "infra/compose/docker-compose.assets-cleanup.yml",
            "infra/compose/docker-compose.audit.yml",
            "infra/compose/docker-compose.inference.yml",
            "infra/compose/docker-compose.plugin-deployer.yml",
        ):
            destination = self.root / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(ROOT / name, destination)
        alert_config_dir = Path("infra/alertmanager")
        shutil.copytree(ROOT / alert_config_dir, self.root / alert_config_dir)
        self.insights_refresh = self.root / "insights-refresh-database-url"
        self.insights_refresh.write_text(
            "postgresql://insights_refresh:fixture-file@postgres/fixture\n",
            encoding="utf-8",
        )
        self.insights_refresh.chmod(0o400)

    def config(
        self,
        *,
        production=None,
        lan=False,
        profile=None,
        variables=None,
        source=False,
        overlays=(),
        compose_file=None,
    ):
        values = {**(production or {}), **(variables or {})}
        if lan:
            values = {
                "YOAO_IMAGE_TAG": "fixture",
                "YOAO_SHARED_NETWORK": "fixture-shared",
                "YOAO_PRODUCTION_STATE_DIR": str(self.root),
                "LAN_BIND_IP": "127.0.0.1",
                "S3_TRAINING_BUCKET": "fixture-training",
                "S3_INPUTS_BUCKET": "fixture-inputs",
                INSIGHTS_REFRESH_KEY: str(self.insights_refresh),
                **values,
            }
        env_file = self.root / (
            ".env.production" if production is not None or lan else ".env.development"
        )
        env_file.write_text(
            "".join(f"{name}={value}\n" for name, value in values.items()),
            encoding="utf-8",
        )
        command = [
            "docker",
            "compose",
            "--project-directory",
            str(self.root),
            "--project-name",
            "compose-mail-regression",
            "--env-file",
            str(env_file),
            "-f",
            compose_file
            or ("docker-compose.lan-prod.yml" if lan else "docker-compose.yml"),
        ]
        if production is not None and not lan:
            command.extend(["-f", "docker-compose.prod.yml"])
        if source:
            command.extend(["-f", "infra/compose/docker-compose.assets-source.yml"])
        for overlay in overlays:
            command.extend(["-f", overlay])
        if profile is not None:
            command.extend(["--profile", profile])
        result = subprocess.run(
            [*command, "config", "--format", "json"],
            cwd=self.root,
            env={
                k: os.environ[k]
                for k in ("HOME", "PATH", "DOCKER_CONFIG")
                if k in os.environ
            },
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)["services"]

    def assert_read_only_bind(self, service, target, source):
        mounts = [volume for volume in service["volumes"] if volume["target"] == target]
        self.assertEqual(len(mounts), 1)
        self.assertEqual(mounts[0]["type"], "bind")
        self.assertEqual(mounts[0]["source"], str(source))
        self.assertIs(mounts[0]["read_only"], True)
        self.assertIs(mounts[0].get("bind", {}).get("create_host_path", False), False)

    def assert_source_server(self, source, files, spool, roots, network):
        env = source["environment"]
        for key, path in files.items():
            target = source_secret_target(key)
            self.assertEqual(env[key], target)
            self.assert_read_only_bind(source, target, path)
        self.assertEqual(
            env["ASSETS_SOURCE_TOKEN_FILE"],
            "/run/secrets/assets_source_token",
        )
        for key, value in {
            "STORAGE_SFTP_ROOTS": roots,
            "ASSETS_SOURCE_ANNOTATIONS_BUCKET": "fixture-annotations",
            "ASSETS_SOURCE_SAVED_IO_MAX_UPLOAD_BYTES": "68719476736",
            "ASSETS_SOURCE_SAVED_IO_SPOOL_DIR": SOURCE_SPOOL,
        }.items():
            self.assertEqual(env[key], value)
        mounts = [v for v in source["volumes"] if v["target"] == SOURCE_SPOOL]
        self.assertEqual(len(mounts), 1)
        self.assertEqual(mounts[0]["type"], "bind")
        self.assertEqual(mounts[0]["source"], str(spool))
        self.assertFalse(mounts[0].get("read_only"))
        self.assertIs(mounts[0].get("bind", {}).get("create_host_path", False), False)
        self.assertTrue(source["read_only"])
        self.assertFalse(source.get("ports"))
        self.assertEqual(set(source["networks"]), {network})

    def test_source_files_are_opt_in_and_scoped_to_actual_consumers(self):
        server_options = (
            "ASSETS_SOURCE_CONNECTOR_ENCRYPTION_KEY_FILE",
            "ASSETS_SOURCE_SAVED_IO_DATABASE_URL_FILE",
            "ASSETS_SOURCE_SAVED_IO_CUTOVER_TOKEN_FILE",
        )
        server_files = {
            key: self.root / key.lower()
            for key in (*server_options, *SOURCE_CLIENT_FILES.values())
        }
        client_files = {
            scope: self.root / f"client-{scope.lower()}"
            for scope in SOURCE_CLIENT_FILES
        }
        for key, path in server_files.items():
            path.write_text(f"fixture-file-contents-{key}\n", encoding="utf-8")
            path.chmod(0o400)
        for scope, path in client_files.items():
            path.write_bytes(server_files[SOURCE_CLIENT_FILES[scope]].read_bytes())
            path.chmod(0o400)
        spool = self.root / "source-spool"
        spool.mkdir(mode=0o700)
        direct = {
            *SOURCE_ONLY_SECRETS,
            *(name.removesuffix("_FILE") for name in SOURCE_CLIENT_FILES.values()),
        }
        inherited = {
            **dict.fromkeys(direct, "fixture-inline-secret"),
            **{
                f"{key}_FILE": str(self.root / "owner-only")
                for key in SOURCE_ONLY_SECRETS
            },
            **{key: str(path) for key, path in server_files.items()},
            "ASSETS_SOURCE_SAVED_IO_SPOOL_DIR": str(spool),
        }
        private_env = {
            *direct,
            *(f"{key}_FILE" for key in SOURCE_ONLY_SECRETS),
            *(f"ASSETS_SOURCE_CLIENT_{scope}_TOKEN_FILE" for scope in client_files),
            "ASSETS_SOURCE_SAVED_IO_SPOOL_DIR",
        }
        roots = '{"fixture":{"host":"sftp.example.test","port":22}}'

        for production, lan in ((None, False), (PRODUCTION, False), (PRODUCTION, True)):
            for selected in (False, True):
                with self.subTest(
                    production=production is not None, lan=lan, selected=selected
                ):
                    variables = inherited
                    if selected:
                        variables = {
                            **variables,
                            **SOURCE_CONFIG,
                            **{
                                f"ASSETS_SOURCE_CLIENT_{scope}_TOKEN_FILE": str(path)
                                for scope, path in client_files.items()
                            },
                            "ASSETS_SOURCE_URL": SOURCE_URL,
                            "ASSETS_SOURCE_NETWORK": "shared" if lan else "default",
                            "ASSETS_SOURCE_ANNOTATIONS_BUCKET": "fixture-annotations",
                            "STORAGE_SFTP_ROOTS": roots,
                            "ASSETS_SOURCE_CONNECTOR_ENCRYPTION_KEY": "",
                        }
                    services = self.config(
                        production=production,
                        lan=lan,
                        profile="maintenance" if lan else None,
                        variables=variables,
                        source=selected,
                    )
                    source = services.pop("assets-source", None)
                    if selected:
                        self.assertIsNotNone(source)
                        self.assert_source_server(
                            source,
                            server_files,
                            spool,
                            roots,
                            "shared" if lan else "default",
                        )
                    else:
                        self.assertIsNone(source)

                    expected_workers = SOURCE_WORKER_SCOPES.keys() - {"api"}
                    self.assertLessEqual(expected_workers, services.keys())
                    self.assertEqual("api" in services, production is not None or lan)

                    for name, service in services.items():
                        env = service.get("environment", {})
                        scopes = SOURCE_WORKER_SCOPES.get(name, set())
                        self.assertEqual(
                            env.get("ASSETS_SOURCE_URL") or "",
                            SOURCE_URL if selected and scopes else "",
                            name,
                        )
                        volumes = service.get("volumes", [])
                        targets = {v["target"] for v in volumes}
                        sources = {v.get("source") for v in volumes}
                        self.assertTrue(
                            sources.isdisjoint(map(str, server_files.values())), name
                        )
                        self.assertNotIn(SOURCE_SPOOL, targets, name)
                        self.assertTrue(
                            targets.isdisjoint(
                                map(source_secret_target, SOURCE_ONLY_SECRETS)
                            ),
                            name,
                        )
                        self.assertFalse(any(env.get(key) for key in private_env), name)
                        for scope, key in SOURCE_CLIENT_FILES.items():
                            target = source_secret_target(key)
                            if scope in scopes:
                                self.assertEqual(
                                    env.get(key) or "",
                                    target if selected else "",
                                    (name, key),
                                )
                                self.assert_read_only_bind(
                                    service,
                                    target,
                                    client_files[scope] if selected else "/dev/null",
                                )
                            else:
                                self.assertFalse(env.get(key), (name, key))
                                self.assertNotIn(target, targets, name)
                    self.assertNotIn("fixture-inline-secret", json.dumps(services))
                    self.assertNotIn("fixture-file-contents", json.dumps(services))

    def test_legacy_source_overlay_needs_no_saved_io_credentials_or_scratch(self):
        services = self.config(
            compose_file="infra/compose/docker-compose.assets-source.yml",
            variables=SOURCE_CONFIG,
        )
        self.assertEqual(set(services), {"assets-source"})
        source = services["assets-source"]
        env = source["environment"]
        for key in (
            *SOURCE_CLIENT_FILES.values(),
            "ASSETS_SOURCE_SAVED_IO_DATABASE_URL_FILE",
            "ASSETS_SOURCE_SAVED_IO_CUTOVER_TOKEN_FILE",
        ):
            self.assertFalse(env.get(key), key)
            self.assert_read_only_bind(source, source_secret_target(key), "/dev/null")
        self.assertFalse(env.get("ASSETS_SOURCE_SAVED_IO_SPOOL_DIR"))

    def test_mail_and_cleanup_outboxes_have_isolated_consumers(self):
        overlays = (
            "infra/compose/docker-compose.identity.yml",
            "infra/compose/docker-compose.assets-cleanup.yml",
        )
        mail_files = {
            "IDENTITY_RUNTIME_MAIL_V2_DATABASE_URL_FILE",
            "IDENTITY_RUNTIME_MAIL_SETTINGS_DATABASE_URL_FILE",
            "IDENTITY_RUNTIME_RECOVERY_MAIL_KEY_FILE",
        }
        variables = {
            **{key: str(self.root / key.lower()) for key in mail_files},
            "ASSET_CLEANUP_BUCKET": "fixture-assets",
            "ASSET_CLEANUP_S3_ENDPOINT": "http://minio:9000",
        }
        consumers = {
            "identity-mail-v2": (
                "app.modules.identity_runtime.mail_worker_v2",
                "8171/ready",
                "IDENTITY_MAIL_V2_",
                {
                    "identity_mail_v2_database_url",
                    "identity_mail_settings_database_url",
                    "identity_recovery_mail_key",
                    "identity_mail_smtp_password",
                },
            ),
            "assets-cleanup": (
                "app.modules.assets_cleanup",
                "8765/health/ready",
                "ASSET_CLEANUP_",
                {
                    "cleanup_database_url",
                    "cleanup_s3_access_key",
                    "cleanup_s3_secret_key",
                    "cleanup_native_storage_token",
                },
            ),
        }
        for production, lan in ((None, False), (PRODUCTION, False), (PRODUCTION, True)):
            with self.subTest(production=bool(production), lan=lan):
                network = "shared" if lan else "default"
                services = self.config(
                    production=production,
                    lan=lan,
                    variables={
                        **variables,
                        "IDENTITY_MAIL_NETWORK": network,
                        "ASSETS_SOURCE_NETWORK": network,
                    },
                    overlays=overlays,
                )
                for name, (module, health, prefix, secrets) in consumers.items():
                    service = services[name]
                    self.assertEqual(service["entrypoint"], ["python", "-m", module])
                    self.assertEqual(
                        service["build"]["dockerfile"], "infra/docker/Dockerfile.api"
                    )
                    if lan:
                        self.assertEqual(service["image"], services["api"]["image"])
                    self.assertIn(health, service["healthcheck"]["test"][-1])
                    self.assertEqual(set(service["networks"]), {network})
                    self.assertTrue(service["read_only"])
                    self.assertTrue(
                        all(key.startswith(prefix) for key in service["environment"])
                    )
                    self.assertEqual(
                        {secret["source"] for secret in service["secrets"]}, secrets
                    )

    def test_audit_maintenance_has_only_its_own_credentials(self):
        options = {
            "variables": {"AUDIT_MAINTENANCE_DATABASE_URL_FILE": "/dev/null"},
            "overlays": ("infra/compose/docker-compose.audit.yml",),
        }
        self.assertNotIn("audit-maintenance", self.config(**options))
        service = self.config(profile="maintenance", **options)["audit-maintenance"]
        self.assertEqual(service["entrypoint"], ["yoao-audit-maintenance"])
        self.assertEqual(service["command"], ["ensure-partitions"])
        self.assertEqual(service["build"]["dockerfile"], "infra/docker/Dockerfile.api")
        self.assertTrue(service["read_only"])
        self.assertNotEqual(service["user"].split(":")[0], "0")
        self.assertTrue(
            all(key.startswith("AUDIT_MAINTENANCE_") for key in service["environment"])
        )
        self.assertEqual(
            {secret["source"] for secret in service["secrets"]},
            {
                "audit_maintenance_database_url",
                "audit_archive_access_key_id",
                "audit_archive_secret_access_key",
            },
        )

    def test_development_mailpit_and_monitoring_route(self):
        self.assertIn("mailpit", self.config())
        services = self.config(profile="monitoring")
        self.assertEqual(
            {p["target"] for p in services["mailpit"]["ports"]}, {1025, 8025}
        )
        source = self.root / "infra/alertmanager/alertmanager.yml"
        volumes = services["alertmanager"]["volumes"]
        self.assertEqual(
            next(v["source"] for v in volumes if v["target"] == ALERT_CONFIG),
            str(source),
        )
        self.assertIn(
            'smtp_smarthost: "mailpit:1025"', source.read_text(encoding="utf-8")
        )

    def test_default_production_excludes_mailpit_and_monitoring(self):
        services = self.config(production=PRODUCTION)
        self.assertNotIn("mailpit", services)
        self.assertNotIn("alertmanager", services)
        self.assertNotIn("SMTP_HOST", services["api"]["environment"])
        self.assertFalse(services["api"]["environment"]["SMTP_PASSWORD_FILE"])
        for name in ("postgres", "redis", "rustfs"):
            with self.subTest(service=name):
                self.assertFalse(services[name].get("ports"))
        for name, port in (("api", "8080"), ("web", "8088")):
            self.assertEqual(
                [(p["host_ip"], str(p["published"])) for p in services[name]["ports"]],
                [("127.0.0.1", port)],
            )

    def test_production_monitoring_is_notification_free_by_default(self):
        services = self.config(production=PRODUCTION, profile="*")
        self.assertNotIn("mailpit", services)
        source = self.root / "infra/alertmanager/alertmanager.production.yml"
        alertmanager = services["alertmanager"]
        self.assert_read_only_bind(alertmanager, ALERT_CONFIG, source)
        self.assertNotIn("extra_hosts", alertmanager)
        config = source.read_text(encoding="utf-8")
        self.assertIn("receiver: no-notifications", config)
        self.assertNotIn("email_configs:", config)
        self.assertNotIn("smtp_", config)

    def test_production_optional_mail_files_are_read_only_and_scoped(self):
        app_password = self.root / "app-password"
        alert_config = self.root / "alert-config.yml"
        alert_password = self.root / "alert-password"
        for path in (app_password, alert_config, alert_password):
            path.write_text("fixture-only", encoding="utf-8")
        services = self.config(
            production={
                **PRODUCTION,
                "SMTP_HOST": "smtp.example.test",
                "SMTP_PORT": "587",
                "SMTP_FROM": "robot@example.test",
                "SMTP_USER": "fixture",
                "SMTP_PASSWORD_FILE": str(app_password),
                "ALERTMANAGER_CONFIG_FILE": str(alert_config),
                "ALERTMANAGER_SMTP_PASSWORD_FILE": str(alert_password),
            },
            profile="monitoring",
        )
        api = services["api"]
        self.assertEqual(api["environment"]["SMTP_HOST"], "smtp.example.test")
        for name, service in services.items():
            if name == "api" or name.startswith("celery-"):
                with self.subTest(service=name):
                    self.assertFalse(
                        service.get("environment", {}).get("SMTP_PASSWORD_FILE")
                    )
                    self.assertFalse(
                        service.get("environment", {}).get("SMTP_PASSWORD")
                    )
                    self.assertNotIn(
                        str(app_password),
                        [v.get("source") for v in service.get("volumes", [])],
                    )
        self.assert_read_only_bind(services["alertmanager"], ALERT_CONFIG, alert_config)
        self.assert_read_only_bind(
            services["alertmanager"], ALERT_PASSWORD, alert_password
        )
        self.assertNotIn("fixture-only", json.dumps(services))

    def test_insights_refresh_file_is_available_only_to_maintenance(self):
        for production, lan in ((None, False), (PRODUCTION, False), (PRODUCTION, True)):
            with self.subTest(production=production is not None, lan=lan):
                services = self.config(
                    production=production,
                    lan=lan,
                    profile="maintenance" if lan else None,
                    variables={
                        "INSIGHTS_REFRESH_DATABASE_URL": "fixture-inline-refresh-secret",
                        INSIGHTS_REFRESH_KEY: str(self.insights_refresh),
                    },
                )
                self.assertNotIn("fixture-inline-refresh-secret", json.dumps(services))
                self.assertNotIn("fixture-file@postgres", json.dumps(services))
                for name, service in services.items():
                    env = service.get("environment", {})
                    self.assertFalse(env.get("INSIGHTS_REFRESH_DATABASE_URL"), name)
                    if name == "celery-worker-maintenance":
                        self.assertEqual(
                            env[INSIGHTS_REFRESH_KEY], INSIGHTS_REFRESH_TARGET
                        )
                        self.assert_read_only_bind(
                            service, INSIGHTS_REFRESH_TARGET, self.insights_refresh
                        )
                    else:
                        self.assertFalse(env.get(INSIGHTS_REFRESH_KEY), name)
                        for mount in service.get("volumes", []):
                            self.assertNotEqual(
                                mount.get("source"), str(self.insights_refresh), name
                            )
                            self.assertNotEqual(
                                mount["target"], INSIGHTS_REFRESH_TARGET, name
                            )

    def test_insights_refresh_file_is_required_for_lan_only(self):
        with self.assertRaisesRegex(AssertionError, INSIGHTS_REFRESH_KEY):
            self.config(
                production=PRODUCTION,
                lan=True,
                variables={
                    INSIGHTS_REFRESH_KEY: "",
                    "INSIGHTS_REFRESH_DATABASE_URL": "not-a-file",
                },
            )
        for production in (None, PRODUCTION):
            with self.subTest(production=production is not None):
                services = self.config(production=production)
                worker = services["celery-worker-maintenance"]
                self.assertFalse(worker["environment"][INSIGHTS_REFRESH_KEY])
                self.assert_read_only_bind(worker, INSIGHTS_REFRESH_TARGET, "/dev/null")

    def test_recovery_is_a_default_bare_worker_using_the_actual_broker(self):
        for deployment, production, lan in (
            ("base", None, False),
            ("prod", PRODUCTION, False),
            (
                "lan",
                {**PRODUCTION, "REDIS_URL": "redis://redis-production:6379/0"},
                True,
            ),
        ):
            with self.subTest(deployment=deployment):
                services = self.config(production=production, lan=lan)
                recovery = services[JOBS_RECOVERY]
                beat = services["celery-beat"]
                self.assertFalse(recovery.get("profiles"))
                self.assertFalse(recovery.get("env_file"))
                self.assertIn("healthcheck", recovery)
                self.assertEqual(
                    beat["depends_on"][JOBS_RECOVERY]["condition"], "service_healthy"
                )
                self.assertEqual(
                    recovery["command"],
                    [
                        "/bin/sh",
                        "-ec",
                        "python -m app.workers.jobs_dispatch; "
                        "exec celery -A app.workers.celery_app worker -l info "
                        "-Q jobs.recovery --concurrency=1 --prefetch-multiplier=1",
                    ],
                )
                expected_env = {
                    "ALEMBIC_AUTO_UPGRADE": "false",
                    "CELERY_BROKER_URL": "",
                    "JOBS_DISPATCH_DATABASE_URL": "",
                    "JOBS_DISPATCH_DATABASE_URL_FILE": "",
                    "JOBS_PUBLICATION_DATABASE_URL": "",
                    "JOBS_PUBLICATION_DATABASE_URL_FILE": "",
                    "REDIS_URL": beat["environment"]["REDIS_URL"],
                }
                if not lan:
                    expected_env["OPENBLAS_NUM_THREADS"] = "1"
                self.assertEqual(recovery["environment"], expected_env)
                self.assert_read_only_bind(recovery, JOBS_DISPATCH_FILE, "/dev/null")
                self.assert_read_only_bind(recovery, JOBS_PUBLICATION_FILE, "/dev/null")
                if lan:
                    self.assertEqual(recovery["image"], "yoao-production-api:fixture")
                    self.assertEqual(
                        set(recovery["networks"]), {"production", "shared"}
                    )
                    self.assertNotIn("build", recovery)
                    maintenance = services["celery-worker-maintenance"]["environment"]
                    self.assertEqual(
                        maintenance["DATABASE_URL"], production["DATABASE_URL"]
                    )
                    self.assertFalse(maintenance["MIGRATION_DATABASE_URL"])
                else:
                    self.assertEqual(
                        recovery["build"]["dockerfile"], "infra/docker/Dockerfile.api"
                    )

    def test_direct_recovery_dsns_and_broker_are_not_shared(self):
        dispatch = "postgresql+asyncpg://dispatch:fixture@postgres/fixture"
        publication = "postgresql+asyncpg://publication:fixture@postgres/fixture"
        broker = "redis://broker.example.test:6379/0"
        services = self.config(
            production={
                **PRODUCTION,
                "JOBS_DISPATCH_DATABASE_URL": dispatch,
                "JOBS_PUBLICATION_DATABASE_URL": publication,
                "CELERY_BROKER_URL": broker,
            }
        )
        recovery = services[JOBS_RECOVERY]
        self.assertEqual(
            recovery["environment"]["JOBS_DISPATCH_DATABASE_URL"], dispatch
        )
        self.assertEqual(
            recovery["environment"]["JOBS_PUBLICATION_DATABASE_URL"], publication
        )
        self.assertFalse(recovery["environment"]["JOBS_DISPATCH_DATABASE_URL_FILE"])
        self.assertFalse(recovery["environment"]["JOBS_PUBLICATION_DATABASE_URL_FILE"])
        self.assert_read_only_bind(recovery, JOBS_DISPATCH_FILE, "/dev/null")
        self.assert_read_only_bind(recovery, JOBS_PUBLICATION_FILE, "/dev/null")
        for name, service in services.items():
            if name != JOBS_RECOVERY:
                self.assertFalse(
                    service.get("environment", {}).get("JOBS_DISPATCH_DATABASE_URL")
                )
        for name in ("api", "celery-worker", "celery-beat", JOBS_RECOVERY):
            self.assertEqual(services[name]["environment"]["CELERY_BROKER_URL"], broker)

    def test_local_assets_workers_get_only_the_credentials_for_their_lane(self):
        video = "ASSETS_CELERY_VIDEO_DATABASE_URL_FILE"
        image = "ASSETS_CELERY_IMAGE_DATABASE_URL_FILE"
        media_workers = {"celery-worker", "celery-worker-cpu", "celery-worker-gpu"}
        owners = {
            video: media_workers,
            image: {*media_workers, "celery-worker-image-pyramid"},
        }
        sources = {key: self.root / key.lower() for key in owners}
        for source in sources.values():
            source.write_text("fixture-only", encoding="utf-8")

        for production, lan in ((None, False), (PRODUCTION, False), (PRODUCTION, True)):
            for active, video_mode, image_mode in (
                (video, "celery", "split"),
                (image, "split", "celery"),
            ):
                with self.subTest(lan=lan, video=video_mode, image=image_mode):
                    services = self.config(
                        production=production,
                        lan=lan,
                        variables={
                            "ASSETS_VIDEO_EXECUTOR": video_mode,
                            "ASSETS_IMAGE_EXECUTOR": image_mode,
                            active: str(sources[active]),
                        },
                    )
                    for name, service in services.items():
                        env = service.get("environment", {})
                        for key, allowed in owners.items():
                            target = f"/run/secrets/{key.removesuffix('_FILE').lower()}"
                            if name in allowed and key == active:
                                self.assertEqual(env[key], target, (name, key))
                                self.assert_read_only_bind(
                                    service, target, sources[key]
                                )
                            else:
                                self.assertFalse(env.get(key), (name, key))
                                if name in allowed:
                                    self.assert_read_only_bind(
                                        service, target, "/dev/null"
                                    )
                                else:
                                    mounts = service.get("volumes", [])
                                    self.assertNotIn(
                                        target, [v["target"] for v in mounts]
                                    )

    def test_notifications_overlay_moves_publication_to_one_private_consumer(self):
        base = self.config(production=PRODUCTION, lan=True)
        self.assertNotIn("notifications-publisher", base)
        self.assertFalse(
            base["celery-beat"]["environment"].get("NOTIFICATION_PUBLICATION_URL")
        )

        secrets = {
            key: self.root / key.lower()
            for key in (
                "NOTIFICATION_PUBLISH_API_TOKEN_FILE",
                "NOTIFICATION_SUBSCRIBE_REDIS_URL_FILE",
                "NOTIFICATION_PUBLISH_DATABASE_URL_FILE",
                "NOTIFICATION_PUBLISH_REDIS_URL_FILE",
            )
        }
        for path in secrets.values():
            path.write_text("fixture-only", encoding="utf-8")
        services = self.config(
            production=PRODUCTION,
            lan=True,
            variables=secrets,
            overlays=("infra/compose/docker-compose.notifications-publisher.yml",),
        )
        publisher = services["notifications-publisher"]
        self.assertEqual(publisher["image"], services["api"]["image"])
        self.assertEqual(
            publisher["build"]["dockerfile"], "infra/docker/Dockerfile.api"
        )
        self.assertEqual(publisher["command"], ["yoao-notifications-publisher"])
        self.assertEqual(publisher["user"], "10004:10004")
        self.assertTrue(publisher["read_only"])
        self.assertFalse(publisher.get("ports"))
        self.assertEqual(publisher["cap_drop"], ["ALL"])
        self.assertEqual(publisher["environment"]["ALEMBIC_AUTO_UPGRADE"], "false")
        self.assertNotIn("DATABASE_URL", publisher["environment"])
        self.assertNotIn("REDIS_URL", publisher["environment"])
        self.assertEqual(
            {secret["source"] for secret in publisher["secrets"]},
            {
                "notification_publish_database_url",
                "notification_publish_redis_url",
                "notification_publication_token",
            },
        )
        url = "http://notifications-publisher:8181"
        self.assertEqual(
            services["celery-beat"]["environment"]["NOTIFICATION_PUBLICATION_URL"], url
        )
        token_target = "/run/secrets/notification_publication_token"
        for name in ("api", "celery-worker", "celery-worker-export"):
            service = services[name]
            self.assertEqual(
                service["environment"]["NOTIFICATION_PUBLICATION_URL"], url
            )
            self.assertEqual(
                service["environment"]["NOTIFICATION_PUBLICATION_TOKEN_FILE"],
                token_target,
            )
            self.assert_read_only_bind(
                service, token_target, secrets["NOTIFICATION_PUBLISH_API_TOKEN_FILE"]
            )
        subscribe_key = "NOTIFICATION_SUBSCRIBE_REDIS_URL_FILE"
        self.assert_read_only_bind(
            services["api"],
            services["api"]["environment"][subscribe_key],
            secrets[subscribe_key],
        )
        worker = services["celery-worker"]
        for key in (
            "NOTIFICATION_PUBLISH_DATABASE_URL_FILE",
            "NOTIFICATION_PUBLISH_REDIS_URL_FILE",
        ):
            self.assertFalse(worker["environment"][key])
            self.assert_read_only_bind(worker, source_secret_target(key), "/dev/null")

    def test_production_capability_files_are_scoped_to_their_hosts(self):
        files = {
            "JOBS_DISPATCH_DATABASE_URL_FILE": (JOBS_DISPATCH_FILE, {JOBS_RECOVERY}),
            "JOBS_PUBLICATION_DATABASE_URL_FILE": (
                JOBS_PUBLICATION_FILE,
                {
                    "api",
                    "celery-worker",
                    "celery-worker-gpu",
                    "celery-worker-cpu",
                    "celery-worker-export",
                    JOBS_RECOVERY,
                },
            ),
            "NOTIFICATION_PUBLICATION_TOKEN_FILE": (
                "/run/secrets/notification_publication_token",
                {"api", "celery-worker", "celery-worker-export"},
            ),
            "NOTIFICATION_SUBSCRIBE_REDIS_URL_FILE": (
                "/run/secrets/notification_subscribe_redis_url",
                {"api"},
            ),
            "NOTIFICATION_PUBLISH_DATABASE_URL_FILE": (
                "/run/secrets/notification_publish_database_url",
                {"celery-worker"},
            ),
            "NOTIFICATION_PUBLISH_REDIS_URL_FILE": (
                "/run/secrets/notification_publish_redis_url",
                {"celery-worker"},
            ),
            "IDENTITY_EMBEDDED_SIGNING_SECRET_FILE": (
                "/run/secrets/identity_embedded_signing_secret",
                {"api"},
            ),
            "IDENTITY_RECOVERY_MAIL_KEY_FILE": (
                "/run/secrets/identity_recovery_mail_key",
                {"api"},
            ),
            "ASSETS_MEDIA_NATIVE_IMAGE_STORAGE_TOKEN_FILE": (
                "/run/secrets/assets_media_native_image_storage_token",
                {"api", "celery-worker"},
            ),
        }
        private_only = (
            "ASSETS_MEDIA_WORKER_DATABASE_URL_FILE",
            "ASSETS_IMAGES_DATABASE_URL_FILE",
            "JOBS_DISPATCH_RELAY_DATABASE_URL_FILE",
            "NOTIFICATION_PUBLISH_API_TOKEN_FILE",
            "NOTIFICATION_SOCKET_URL",
            "IDENTITY_RUNTIME_NOTIFICATION_PUBLISH_REDIS_URL_FILE",
            "IDENTITY_RUNTIME_SIGNING_SECRET_FILE",
            "IDENTITY_MAIL_V2_DATABASE_URL_FILE",
            "IDENTITY_MAIL_V2_SMTP_PASSWORD",
            "ASSETS_SOURCE_NATIVE_PYRAMID_CLEANUP_TOKEN_FILE",
            "ASSETS_IMAGES_NATIVE_STORAGE_TOKEN_FILE",
            "LABELING_RUNTIME_VIDEO_WRITER_DATABASE_URL_FILE",
        )
        publication_url = "http://notifications-publisher:8181"
        reader_url = "http://assets-source:8767"
        values = {
            **PRODUCTION,
            **dict.fromkeys(private_only, "owner-only"),
            "NOTIFICATION_PUBLICATION_URL": publication_url,
            "ASSETS_MEDIA_NATIVE_IMAGE_STORAGE_URL": reader_url,
            "ASSETS_VIDEO_EXECUTOR": "split",
            "ASSETS_IMAGE_EXECUTOR": "split",
        }
        sources = {}
        for key in files:
            source = self.root / key.lower()
            source.write_text("fixture-only", encoding="utf-8")
            sources[key] = source
            values[key] = str(source)

        for lan in (False, True):
            with self.subTest(lan=lan):
                services = self.config(
                    production=values, lan=lan, profile="maintenance" if lan else None
                )
                for name, service in services.items():
                    env = service.get("environment", {})
                    for key, (target, owners) in files.items():
                        if name in owners:
                            self.assertEqual(env[key], target, (name, key))
                            self.assert_read_only_bind(service, target, sources[key])
                        else:
                            self.assertFalse(env.get(key), (name, key))
                            self.assertNotIn(
                                target,
                                [v.get("target") for v in service.get("volumes", [])],
                            )
                    if name == "api" or (
                        name.startswith("celery-") and name != JOBS_RECOVERY
                    ):
                        self.assertEqual(env["ASSETS_VIDEO_EXECUTOR"], "split")
                        self.assertEqual(env["ASSETS_IMAGE_EXECUTOR"], "split")
                    self.assertFalse(any(env.get(key) for key in private_only), name)
                    if name in {
                        "api",
                        "celery-worker",
                        "celery-worker-export",
                        "celery-beat",
                    }:
                        self.assertEqual(
                            env["NOTIFICATION_PUBLICATION_URL"], publication_url
                        )
                    else:
                        self.assertFalse(env.get("NOTIFICATION_PUBLICATION_URL"))
                    if name in {"api", "celery-worker"}:
                        self.assertEqual(
                            env["ASSETS_MEDIA_NATIVE_IMAGE_STORAGE_URL"], reader_url
                        )
                    else:
                        self.assertFalse(
                            env.get("ASSETS_MEDIA_NATIVE_IMAGE_STORAGE_URL")
                        )
                self.assertNotIn("fixture-only", json.dumps(services))

    def test_master_key_is_scoped_only_to_api_and_derived_capabilities_are_scoped(
        self,
    ):
        master_file = self.root / "master.key"
        master_file.write_text("master-secret-fixture\n", encoding="utf-8")
        values = {
            **PRODUCTION,
            "YOAO_MASTER_KEY_FILE": str(master_file),
        }
        expected_derived = {
            "celery-worker": {"YOAO_SCHEDULE_CAP_FILE", "YOAO_NOTIFICATION_KEY_FILE"},
            "celery-worker-gpu": {"YOAO_CHANNEL_CAP_FILE"},
            "celery-worker-cpu": {"YOAO_CHANNEL_CAP_FILE"},
        }
        for lan in (False, True):
            with self.subTest(lan=lan):
                services = self.config(production=values, lan=lan)
                for name, service in services.items():
                    env = service.get("environment", {})
                    targets = [v.get("target") for v in service.get("volumes", [])]
                    if name == "api":
                        self.assertEqual(
                            env.get("YOAO_MASTER_KEY_FILE"),
                            "/run/secrets/yoao_master_key",
                        )
                        self.assert_read_only_bind(
                            service, "/run/secrets/yoao_master_key", master_file
                        )
                    else:
                        self.assertFalse(env.get("YOAO_MASTER_KEY"), name)
                        self.assertFalse(env.get("YOAO_MASTER_KEY_FILE"), name)
                        self.assertNotIn("/run/secrets/yoao_master_key", targets, name)
                    granted = {
                        key
                        for key, value in env.items()
                        if key.startswith("YOAO_")
                        and key != "YOAO_MASTER_KEY_FILE"
                        and key.endswith(("_CAP_FILE", "_KEY_FILE"))
                        and value
                    }
                    self.assertEqual(granted, expected_derived.get(name, set()), name)

    def test_inference_and_plugin_deployer_overlays_wire_w2_credentials_only(self):
        inf_vars = {
            "PLUGIN_SECURITY_PROFILE": "strict",
            "TRUSTED_INTERNAL_NETWORKS": "10.0.0.0/8",
            **{
                key: "/dev/null"
                for key in (
                    "INFERENCE_RUNTIME_PIPELINES_DATABASE_URL_FILE",
                    "INFERENCE_RUNTIME_CONTROL_TOKEN_FILE",
                    "INFERENCE_RUNTIME_BACKEND_PROBE_DATABASE_URL_FILE",
                    "INFERENCE_RUNTIME_BACKEND_PROBE_CONTROL_TOKEN_FILE",
                    "INFERENCE_RUNTIME_HEALTH_OBSERVATION_DATABASE_URL_FILE",
                    "INFERENCE_RUNTIME_HEALTH_OBSERVATION_TOKEN_FILE",
                    "INFERENCE_RUNTIME_HEALTH_DATA_DATABASE_URL_FILE",
                    "INFERENCE_RUNTIME_ROUTING_DATABASE_URL_FILE",
                    "INFERENCE_RUNTIME_ROUTING_TOKEN_FILE",
                    "INFERENCE_RUNTIME_MODEL_EXECUTION_TOKEN_FILE",
                    "INFERENCE_RUNTIME_BACKEND_CONTROL_TOKEN_FILE",
                    "INFERENCE_RUNTIME_GPU_TOKEN_FILE",
                    "INFERENCE_RUNTIME_BACKEND_STATS_DATABASE_URL_FILE",
                    "INFERENCE_RUNTIME_GPU_DATABASE_URL_FILE",
                    "INFERENCE_RUNTIME_GPU_REDIS_URL_FILE",
                    "INFERENCE_RUNTIME_GPU_SIGNING_KEYS_FILE",
                    "INFERENCE_RUNTIME_GPU_COLLECTOR_DATABASE_URL_FILE",
                    "INFERENCE_RUNTIME_BACKEND_ENDPOINT_SETUP_DATABASE_URL_FILE",
                    "INFERENCE_RUNTIME_BACKEND_ENDPOINT_HEALTH_OBSERVATION_DATABASE_URL_FILE",
                    "INFERENCE_RUNTIME_BACKEND_ENDPOINT_CATALOG_FALLBACK_DATABASE_URL_FILE",
                    "INFERENCE_RUNTIME_BACKEND_ENDPOINT_STATS_DATABASE_URL_FILE",
                    "INFERENCE_RUNTIME_BACKEND_ENDPOINT_BACKEND_READ_DATABASE_URL_FILE",
                    "INFERENCE_RUNTIME_BACKEND_ENDPOINT_LIFECYCLE_DATABASE_URL_FILE",
                    "INFERENCE_RUNTIME_BACKEND_ENDPOINT_EXECUTION_DATABASE_URL_FILE",
                    "INFERENCE_RUNTIME_GPU_ENDPOINT_HEALTH_OBSERVATION_DATABASE_URL_FILE",
                    "INFERENCE_RUNTIME_GPU_ENDPOINT_GPU_CONTROL_DATABASE_URL_FILE",
                )
            },
        }
        inf_services = self.config(
            compose_file="infra/compose/docker-compose.inference.yml",
            variables=inf_vars,
        )
        inf = inf_services["inference"]
        self.assertEqual(
            inf["environment"]["YOAO_INFERENCE_KEY_FILE"],
            "/run/yoao/inference/inference.key",
        )
        self.assertEqual(inf["environment"]["PLUGIN_SECURITY_PROFILE"], "strict")
        self.assertEqual(inf["environment"]["TRUSTED_INTERNAL_NETWORKS"], "10.0.0.0/8")
        self.assertNotIn("YOAO_MASTER_KEY", inf["environment"])
        self.assertNotIn("YOAO_MASTER_KEY_FILE", inf["environment"])
        issued = next(v for v in inf["volumes"] if v["target"] == "/run/yoao/inference")
        self.assertTrue(issued["read_only"])
        self.assertEqual(issued["type"], "volume")

        master_file = self.root / "master.key"
        master_file.write_text("master-key-fixture\n", encoding="utf-8")
        deployer_services = self.config(
            production={**PRODUCTION, "YOAO_MASTER_KEY_FILE": str(master_file)},
            overlays=("infra/compose/docker-compose.plugin-deployer.yml",),
        )
        self.assertEqual(
            deployer_services["api"]["environment"]["YOAO_MASTER_KEY_FILE"],
            "/run/secrets/yoao_master_key",
        )
        self.assert_read_only_bind(
            deployer_services["api"], "/run/secrets/yoao_master_key", master_file
        )
        self.assertIn(
            issued["source"],
            [
                v["source"]
                for v in deployer_services["api"]["volumes"]
                if v["target"] == "/var/lib/yoao/capabilities/inference"
            ],
        )
        for name, svc in deployer_services.items():
            if name != "api":
                self.assertFalse(
                    svc.get("environment", {}).get("YOAO_MASTER_KEY"), name
                )
                self.assertFalse(
                    svc.get("environment", {}).get("YOAO_MASTER_KEY_FILE"), name
                )

    def test_format_adapter_artifacts_and_sandbox_isolation_are_scoped_to_consumers(
        self,
    ):
        artifacts_target = "/var/lib/yoao/format-adapter-artifacts"
        consumers = {"api", "celery-worker", "celery-worker-export"}
        for lan in (False, True):
            with self.subTest(lan=lan):
                services = self.config(production=PRODUCTION, lan=lan)
                for name, service in services.items():
                    env = service.get("environment", {})
                    volumes = service.get("volumes", [])
                    security_opt = set(service.get("security_opt", []))
                    self.assertFalse(service.get("privileged"), name)
                    self.assertNotIn("SYS_ADMIN", set(service.get("cap_add", [])), name)
                    for vol in volumes:
                        self.assertNotIn(
                            "docker.sock", str(vol.get("source", "")), name
                        )
                    control_mounts = [
                        v
                        for v in volumes
                        if v.get("target") == "/var/lib/yoao/control/plugin-deployer"
                    ]
                    if name == "api":
                        self.assertEqual(len(control_mounts), 1)
                    else:
                        self.assertEqual(control_mounts, [], name)

                    artifact_mounts = [
                        v for v in volumes if v.get("target") == artifacts_target
                    ]
                    if name in consumers:
                        self.assertEqual(
                            env.get("FORMAT_ADAPTER_ARTIFACTS_DIR"),
                            artifacts_target,
                            name,
                        )
                        self.assertEqual(len(artifact_mounts), 1, name)
                        self.assertEqual(artifact_mounts[0]["type"], "volume", name)
                        if name == "api":
                            self.assertFalse(artifact_mounts[0].get("read_only"), name)
                        else:
                            self.assertIs(
                                artifact_mounts[0].get("read_only"), True, name
                            )
                        self.assertIn("seccomp:unconfined", security_opt, name)
                        self.assertIn("apparmor:unconfined", security_opt, name)
                    else:
                        self.assertFalse(env.get("FORMAT_ADAPTER_ARTIFACTS_DIR"), name)
                        self.assertEqual(artifact_mounts, [], name)
                        self.assertNotIn("seccomp:unconfined", security_opt, name)
                        self.assertNotIn("apparmor:unconfined", security_opt, name)


if __name__ == "__main__":
    unittest.main()
