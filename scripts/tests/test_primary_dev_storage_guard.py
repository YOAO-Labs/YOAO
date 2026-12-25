"""Comprehensive isolated tests for primary development storage guard (Gates A, B, C, D)."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

OPS_DIR = Path(__file__).resolve().parents[1] / "ops"


def _load_ops_module(module_name: str, filename: str):
    existing = sys.modules.get(module_name)
    if existing is not None:
        return existing
    spec = importlib.util.spec_from_file_location(module_name, OPS_DIR / filename)
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


db_probe = _load_ops_module("primary_dev_db_probe", "primary_dev_db_probe.py")
guard = _load_ops_module("primary_dev_storage_guard", "primary_dev_storage_guard.py")
dev_restart = _load_ops_module("dev_restart_under_test", "development-restart.py")


def _db_snapshot(
    *,
    database_name: str = "annotation",
    endpoint: str = "172.17.0.1:9000",
    use_ssl: bool = False,
    enabled: bool = True,
    config_revision: int = 1,
    gate_state: str = "active",
    active_migrations: int = 0,
    ok: bool = True,
    error_code: str | None = None,
) -> dict:
    if not ok:
        return {"ok": False, "error_code": error_code or "database_unavailable"}
    scheme = "https" if use_ssl else "http"
    purposes = (
        "annotations",
        "audit-archive",
        "avatars",
        "bug-reports",
        "datasets",
        "export",
        "import",
        "media-cache",
        "training",
    )
    return {
        "ok": True,
        "database_name": database_name,
        "legacy_location": {
            "location_id": guard.LEGACY_LOCATION_ID,
            "kind": "s3",
            "enabled": enabled,
            "config_revision": config_revision,
            "endpoint": endpoint,
            "use_ssl": use_ssl,
            "endpoint_url": f"{scheme}://{endpoint}",
            "connection_id": None,
        },
        "gate": {"state": gate_state, "revision": 1},
        "purpose_bindings": {
            p: {
                "purpose": p,
                "location_id": guard.LEGACY_LOCATION_ID,
                "bucket": p,
                "generation": 1,
            }
            for p in purposes
        },
        "location_count": 1,
        "non_legacy_location_ids": [],
        "active_migrations": active_migrations,
        "errors": [],
    }


class _FixtureEnv:
    """Self-contained temporary checkout, runtime dir, systemd user dir, and mock containers."""

    def __init__(self, root: Path):
        self.root = root
        self.project_dir = root / "checkout"
        self.state_dir = root / "state" / "development-restart"
        self.runtime_dir = root / "state" / "development-runtime"
        self.systemd_dir = root / "systemd-user"
        self.home_dir = root / "home"
        for d in (
            self.project_dir / "infra" / "compose",
            self.project_dir / "apps" / "api",
            self.project_dir / "apps" / "storage-gateway",
            self.project_dir / "apps" / "web",
            self.state_dir,
            self.runtime_dir / "assets-source",
            self.runtime_dir / "inference",
            self.systemd_dir / "yoao-development-api.service.d",
            self.systemd_dir / "yoao-development-web.service.d",
            self.systemd_dir / "yoao-development-assets-source.service.d",
            self.home_dir,
        ):
            d.mkdir(parents=True, exist_ok=True)

        (self.project_dir / "docker-compose.yml").write_text("services: {}\n")
        (
            self.project_dir
            / "infra"
            / "compose"
            / "docker-compose.inference-workers-development.yml"
        ).write_text("services: {}\n")
        (self.project_dir / ".env").write_text(
            "DATABASE_URL=postgresql+asyncpg://user:pass@127.0.0.1:5432/annotation\n"
            "MINIO_PUBLIC_URL=/minio\n"
            "ML_BACKEND_STORAGE_HOST=172.26.1.23:9000\n"
        )
        (self.runtime_dir / "infra.env").write_text(
            "DAILY_MINIO_SERVER_USER=rootuser\nDAILY_MINIO_SERVER_PASSWORD=secretpass\n"
        )
        (self.runtime_dir / "infra.yml").write_text(
            "services:\n"
            "  postgres:\n"
            "    image: postgres:16\n"
            "  redis:\n"
            "    image: redis:7\n"
            "  minio:\n"
            "    image: minio/minio\n"
            "  mailpit:\n"
            "    image: axllent/mailpit\n"
        )
        (self.runtime_dir / "api.env").write_text(
            "MINIO_ACCESS_KEY=secret-ak\n"
            "MINIO_SECRET_KEY=secret-sk\n"
            "MINIO_ENDPOINT=172.17.0.1:9000\n"
            "MINIO_USE_SSL=false\n"
            "MINIO_PUBLIC_URL=/minio\n"
            "ML_BACKEND_STORAGE_HOST=172.26.1.23:9000\n"
        )
        (self.runtime_dir / "workers.env").write_text(
            "MINIO_ENDPOINT_DOCKER=172.17.0.1:9000\n"
            "MINIO_USE_SSL=false\n"
            "MINIO_PUBLIC_URL=/minio\n"
            "ML_BACKEND_STORAGE_HOST=172.26.1.23:9000\n"
            "JOBS_DISPATCH_DATABASE_URL_FILE=/tmp/dispatch\n"
        )
        (self.runtime_dir / "assets-source" / "server.env").write_text(
            "ASSETS_SOURCE_TOKEN_FILE=/tmp/gw-token\n"
            "ASSETS_SOURCE_S3_ENDPOINT=http://172.17.0.1:9000\n"
            "ASSETS_SOURCE_S3_PUBLIC_ENDPOINT=http://172.17.0.1:9000\n"
        )

        (self.systemd_dir / "yoao-development-api.service").write_text(
            "[Service]\n"
            f"WorkingDirectory={self.project_dir}/apps/api\n"
            "ExecStart=/usr/bin/python3 -m uvicorn app.main:app --reload\n"
        )
        (
            self.systemd_dir / "yoao-development-api.service.d" / "zz-daily.conf"
        ).write_text(f"[Service]\nEnvironmentFile={self.runtime_dir}/api.env\n")
        (self.systemd_dir / "yoao-development-assets-source.service").write_text(
            "[Service]\n"
            f"WorkingDirectory={self.project_dir}/apps/storage-gateway\n"
            "ExecStart=/usr/bin/python3 -m yoao_storage_gateway_runtime\n"
            f"EnvironmentFile={self.runtime_dir}/assets-source/server.env\n"
        )
        (self.systemd_dir / "yoao-development-web.service").write_text(
            "[Service]\n"
            f"WorkingDirectory={self.project_dir}/apps/web\n"
            "ExecStart=/usr/bin/node vite.js preview --port 3000\n"
        )
        (
            self.systemd_dir / "yoao-development-web.service.d" / "zz-daily.conf"
        ).write_text(
            "[Service]\nEnvironment=MINIO_PROXY_TARGET=http://172.17.0.1:9000\n"
        )
        (
            self.systemd_dir / "yoao-development-web.service.d" / "zzzz-vite-hmr.conf"
        ).write_text(
            "[Service]\n"
            "ExecStart=\n"
            "ExecStart=/usr/bin/pnpm run dev --host 0.0.0.0 --port 3000 --strictPort\n"
        )

        self.manifest = guard.default_deployment_manifest(
            project_dir=self.project_dir,
            runtime_dir=self.runtime_dir,
            systemd_user_dir=self.systemd_dir,
        )
        guard.install_bridge_socket_units(self.manifest)

        self.containers = self._make_containers()
        self.running_systemd_env = {
            101: {
                "MINIO_ENDPOINT": "172.17.0.1:9000",
                "MINIO_USE_SSL": "false",
                "MINIO_PUBLIC_URL": "/minio",
                "ML_BACKEND_STORAGE_HOST": "172.26.1.23:9000",
            },
            102: {
                "ASSETS_SOURCE_S3_ENDPOINT": "http://172.17.0.1:9000",
                "ASSETS_SOURCE_S3_PUBLIC_ENDPOINT": "http://172.17.0.1:9000",
            },
            103: {
                "MINIO_PROXY_TARGET": "http://172.17.0.1:9000",
            },
        }

    def _make_containers(self, *, restart_policy: str = "unless-stopped") -> list[dict]:
        containers: list[dict] = []
        for svc in ("postgres", "redis", "minio"):
            containers.append(
                {
                    "Id": f"id-{svc}",
                    "State": {
                        "Status": "running",
                        "Health": {"Status": "healthy"},
                        "StartedAt": "2026-12-22T03:30:00Z",
                    },
                    "HostConfig": {"RestartPolicy": {"Name": restart_policy}},
                    "Config": {
                        "Env": [],
                        "Labels": {
                            "com.docker.compose.project": "ai-annotation-platform",
                            "com.docker.compose.project.working_dir": str(
                                self.project_dir.resolve()
                            ),
                            "com.docker.compose.project.config_files": f"{self.project_dir.resolve()}/docker-compose.yml",
                            "com.docker.compose.service": svc,
                            "com.docker.compose.oneoff": "False",
                        },
                    },
                }
            )
        for svc in dev_restart.WORKERS:
            env = ["ALEMBIC_AUTO_UPGRADE=false"]
            cfg_files = f"{self.project_dir.resolve()}/docker-compose.yml"
            cmd = ["celery"]
            if svc == dev_restart.RECOVERY_WORKER:
                cmd = list(dev_restart.RECOVERY_COMMAND)
                env += [
                    "JOBS_DISPATCH_DATABASE_URL_FILE=/run/secrets/jobs_dispatch_database_url",
                    "JOBS_PUBLICATION_DATABASE_URL_FILE=/run/secrets/jobs_publication_database_url",
                ]
            else:
                env += [
                    "MINIO_ENDPOINT=172.17.0.1:9000",
                    "MINIO_USE_SSL=false",
                    "MINIO_PUBLIC_URL=/minio",
                    "ML_BACKEND_STORAGE_HOST=172.26.1.23:9000",
                ]
            if svc in (
                "celery-worker",
                "celery-worker-gpu",
                "celery-worker-cpu",
                "celery-worker-gpu-control",
            ):
                cfg_files += f",{self.project_dir.resolve()}/infra/compose/docker-compose.inference-workers-development.yml"
            containers.append(
                {
                    "Id": f"id-{svc}",
                    "State": {
                        "Status": "running",
                        "Health": {"Status": "healthy"},
                        "StartedAt": "2026-12-22T03:30:00Z",
                    },
                    "HostConfig": {"RestartPolicy": {"Name": restart_policy}},
                    "Config": {
                        "Cmd": cmd,
                        "Env": env,
                        "Labels": {
                            "com.docker.compose.project": "ai-annotation-platform",
                            "com.docker.compose.project.working_dir": str(
                                self.project_dir.resolve()
                            ),
                            "com.docker.compose.project.config_files": cfg_files,
                            "com.docker.compose.service": svc,
                            "com.docker.compose.oneoff": "False",
                        },
                    },
                }
            )
        return containers

    def compose_config_runner(
        self, group: guard.ComposeGroupSpec, _env: dict[str, str]
    ) -> dict:
        merged, _ = guard._merge_env_files(group.env_files, group.required_env_vars)
        services = {}
        for svc in group.services:
            if svc == dev_restart.RECOVERY_WORKER or svc in (
                "postgres",
                "redis",
                "minio",
                "mailpit",
            ):
                services[svc] = {"environment": {}}
            else:
                services[svc] = {
                    "environment": {
                        "MINIO_ENDPOINT": merged.get(
                            "MINIO_ENDPOINT_DOCKER", "minio:9000"
                        ),
                        "MINIO_USE_SSL": merged.get("MINIO_USE_SSL", "false"),
                        "MINIO_PUBLIC_URL": merged.get("MINIO_PUBLIC_URL", ""),
                        "ML_BACKEND_STORAGE_HOST": merged.get(
                            "ML_BACKEND_STORAGE_HOST", ""
                        ),
                    }
                }
        return {"services": services}

    def systemd_show(self, unit: str) -> dict[str, str]:
        pids = {
            "yoao-development-api.service": "101",
            "yoao-development-assets-source.service": "102",
            "yoao-development-web.service": "103",
        }
        return {
            "LoadState": "loaded",
            "ActiveState": "active",
            "SubState": "running",
            "MainPID": pids.get(unit, "0"),
            "ControlGroup": "",
        }

    def run_diag(self, *, db_snapshot=None, **overrides) -> guard.DiagnosticReport:
        kwargs = {
            "requested_project_dir": self.project_dir,
            "db_snapshot": db_snapshot if db_snapshot is not None else _db_snapshot(),
            "containers": self.containers,
            "systemd_show": self.systemd_show,
            "proc_env_reader": lambda pid: self.running_systemd_env.get(pid),
            "leaf_pid_finder": lambda _u, pid, _cg: pid,
            "compose_config_runner": self.compose_config_runner,
            "linger_reader": lambda: "yes",
            "socket_state_reader": lambda _u: {
                "UnitFileState": "enabled",
                "ActiveState": "active",
            },
            "local_ips_reader": lambda: {"172.17.0.1", "172.26.1.23"},
            "listeners_reader": lambda: {
                "172.17.0.1:9000": ["systemd-socket-proxyd", "systemd"],
                "172.26.1.23:9000": ["systemd-socket-proxyd", "systemd"],
                "172.26.1.23:8000": ["systemd-socket-proxyd", "systemd"],
                "172.26.1.23:5050": ["systemd-socket-proxyd", "systemd"],
            },
            "http_probe": lambda _url: (True, 200, ""),
            "home": self.home_dir,
        }
        kwargs.update(overrides)
        return guard.run_full_diagnostic(self.manifest, **kwargs)


class GateAReadOnlyDiagnosticTests(unittest.TestCase):
    def test_clean_environment_passes_without_mutating_files(self):
        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            before = {
                p: p.read_bytes() for p in fx.runtime_dir.rglob("*") if p.is_file()
            }
            report = fx.run_diag()
            self.assertTrue(report.ok, [f.to_dict() for f in report.findings])
            self.assertEqual(
                report.consumers["systemd"]["yoao-development-web.service"]["mode"],
                "vite-hmr",
            )
            after = {
                p: p.read_bytes() for p in fx.runtime_dir.rglob("*") if p.is_file()
            }
            self.assertEqual(before, after)

    def test_detects_each_consumer_drift_precisely_without_restarting(self):
        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            (fx.runtime_dir / "assets-source" / "server.env").write_text(
                "ASSETS_SOURCE_TOKEN_FILE=/tmp/gw-token\n"
                "ASSETS_SOURCE_S3_ENDPOINT=http://127.0.0.1:9000\n"
                "ASSETS_SOURCE_S3_PUBLIC_ENDPOINT=http://127.0.0.1:9000\n"
            )
            fx.running_systemd_env[102]["ASSETS_SOURCE_S3_ENDPOINT"] = (
                "http://127.0.0.1:9000"
            )
            (fx.runtime_dir / "api.env").write_text(
                "MINIO_ENDPOINT=172.17.0.1:9000\n"
                "MINIO_USE_SSL=true\n"
                "MINIO_PUBLIC_URL=/minio\n"
                "ML_BACKEND_STORAGE_HOST=172.26.1.23:9000\n"
            )
            (
                fx.systemd_dir / "yoao-development-web.service.d" / "zz-daily.conf"
            ).write_text(
                "[Service]\nEnvironment=MINIO_PROXY_TARGET=http://127.0.0.1:9000\n"
            )
            for c in fx.containers:
                if c["Id"] == "id-celery-worker-export":
                    c["Config"]["Env"] = [
                        "ALEMBIC_AUTO_UPGRADE=false",
                        "MINIO_ENDPOINT=minio:9000",
                        "MINIO_USE_SSL=false",
                        "MINIO_PUBLIC_URL=/minio",
                        "ML_BACKEND_STORAGE_HOST=172.26.1.23:9000",
                    ]
            (fx.runtime_dir / "workers.env").write_text(
                "MINIO_ENDPOINT_DOCKER=172.17.0.1:9000\n"
                "MINIO_USE_SSL=false\n"
                "MINIO_PUBLIC_URL=/minio\n"
                "ML_BACKEND_STORAGE_HOST=127.0.0.1:9000\n"
            )

            report = fx.run_diag()
            self.assertFalse(report.ok)
            self.assertIn("identity_drift", report.blocking_categories)
            keys = {(f.service, f.field, f.category) for f in report.findings}
            self.assertIn(
                (
                    "yoao-development-assets-source.service",
                    "ASSETS_SOURCE_S3_ENDPOINT",
                    "identity_drift",
                ),
                keys,
            )
            self.assertIn(
                ("yoao-development-api.service", "MINIO_USE_SSL", "identity_drift"),
                keys,
            )
            self.assertIn(
                (
                    "yoao-development-web.service",
                    "MINIO_PROXY_TARGET",
                    "identity_drift",
                ),
                keys,
            )
            self.assertIn(
                ("celery-worker-export", "MINIO_ENDPOINT", "identity_drift"), keys
            )
            self.assertIn(
                ("celery-worker", "ML_BACKEND_STORAGE_HOST", "identity_drift"), keys
            )

            gw_finding = next(
                f
                for f in report.findings
                if f.service == "yoao-development-assets-source.service"
                and f.field == "ASSETS_SOURCE_S3_ENDPOINT"
            )
            self.assertTrue(gw_finding.source_file.endswith("assets-source/server.env"))
            serialized = json.dumps(report.to_dict())
            self.assertNotIn("secret-ak", serialized)
            self.assertNotIn("secret-sk", serialized)
            self.assertNotIn("secretpass", serialized)

    def test_detects_hidden_root_dotenv_drift_while_api_is_still_running_healthy(self):
        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            (fx.runtime_dir / "api.env").write_text(
                "MINIO_ENDPOINT=172.17.0.1:9000\n"
                "MINIO_USE_SSL=false\n"
                "MINIO_PUBLIC_URL=/minio\n"
            )
            (fx.project_dir / ".env").write_text(
                "DATABASE_URL=postgresql+asyncpg://user:pass@127.0.0.1:5432/annotation\n"
                "MINIO_PUBLIC_URL=/minio\n"
                "ML_BACKEND_STORAGE_HOST=127.0.0.1:9000\n"
            )
            report = fx.run_diag()
            drift = [
                f
                for f in report.findings
                if f.service == "yoao-development-api.service"
                and f.field == "ML_BACKEND_STORAGE_HOST"
            ]
            self.assertEqual(len(drift), 1)
            self.assertEqual(drift[0].category, "identity_drift")
            self.assertEqual(drift[0].candidate, "127.0.0.1:9000")
            self.assertEqual(drift[0].running, "172.26.1.23:9000")
            self.assertTrue(drift[0].source_file.endswith("/.env"))

    def test_recovery_worker_must_not_inherit_storage_vars(self):
        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            for c in fx.containers:
                if c["Id"] == f"id-{dev_restart.RECOVERY_WORKER}":
                    c["Config"]["Env"].append("MINIO_ENDPOINT=172.17.0.1:9000")
            report = fx.run_diag()
            self.assertTrue(
                any(
                    f.service == dev_restart.RECOVERY_WORKER
                    and f.field == "MINIO_ENDPOINT"
                    and f.category == "identity_drift"
                    for f in report.findings
                )
            )

    def test_scope_mismatch_and_unapproved_db_endpoint_refused(self):
        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            report = fx.run_diag(
                requested_project_dir=Path(td) / "other-worktree",
                db_snapshot=_db_snapshot(
                    database_name="other_db", endpoint="10.9.9.9:9000"
                ),
            )
            cats = {(f.category, f.field) for f in report.findings}
            self.assertIn(("scope_mismatch", "project_dir"), cats)
            self.assertIn(("scope_mismatch", "database_name"), cats)
            self.assertIn(("scope_mismatch", "allowed_storage_endpoints"), cats)

    def test_db_probe_snapshot_detects_maintenance_and_active_migration(self):
        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            ident_mod = db_probe._load_storage_identity(
                Path(__file__).resolve().parents[2]
            )
            snap = db_probe.evaluate_storage_snapshot(
                ident_mod,
                database_name="annotation",
                locations=[
                    {
                        "id": guard.LEGACY_LOCATION_ID,
                        "kind": "s3",
                        "enabled": True,
                        "config_revision": 1,
                        "config": {"endpoint": "172.17.0.1:9000", "use_ssl": False},
                        "connection_id": None,
                    }
                ],
                bindings=[
                    {
                        "purpose": p,
                        "location_id": guard.LEGACY_LOCATION_ID,
                        "bucket": p,
                        "generation": 1,
                    }
                    for p in ident_mod.REQUIRED_STORAGE_PURPOSES
                ],
                gate={"state": "maintenance", "revision": 2},
                active_migrations=1,
            )
            self.assertFalse(snap["ok"])
            codes = {e["code"] for e in snap["errors"]}
            self.assertIn("storage_maintenance_active", codes)
            self.assertIn("storage_migration_in_progress", codes)
            report = fx.run_diag(db_snapshot=snap)
            self.assertIn("dependency_unavailable", report.blocking_categories)

    def test_db_probe_never_imports_app_config_in_clean_subprocess_and_tolerates_preloaded_in_process(
        self,
    ):
        repo_root = Path(__file__).resolve().parents[2]
        probe_path = OPS_DIR / "primary_dev_db_probe.py"
        clean_check = subprocess.run(
            [
                sys.executable,
                "-c",
                (
                    "import importlib.util, pathlib, sys; "
                    f"spec = importlib.util.spec_from_file_location('probe', {str(probe_path)!r}); "
                    "mod = importlib.util.module_from_spec(spec); "
                    "spec.loader.exec_module(mod); "
                    f"ident = mod._load_storage_identity(pathlib.Path({str(repo_root)!r})); "
                    "assert 'app.config' not in sys.modules; "
                    "assert ident.LEGACY_LOCATION_ID"
                ),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(clean_check.returncode, 0, clean_check.stderr)

        with tempfile.TemporaryDirectory() as td:
            missing_url_file = Path(td) / "missing.env"
            cli_proc = subprocess.run(
                [
                    sys.executable,
                    str(probe_path),
                    "--project-dir",
                    str(repo_root),
                    "--database-url-file",
                    str(missing_url_file),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(cli_proc.returncode, 2)
            payload = json.loads(cli_proc.stdout)
            self.assertFalse(payload["ok"])
            self.assertEqual(payload["error_code"], "database_url_missing")

        with patch.dict(sys.modules, {"app.config": object()}):
            ident = db_probe._load_storage_identity(repo_root)
            self.assertEqual(str(ident.LEGACY_LOCATION_ID), guard.LEGACY_LOCATION_ID)


class GateBProtectionRepairAndIdempotencyTests(unittest.TestCase):
    def test_normal_update_refuses_on_candidate_drift_and_preserves_healthy_services(
        self,
    ):
        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            (fx.runtime_dir / "assets-source" / "server.env").write_text(
                "ASSETS_SOURCE_S3_ENDPOINT=http://127.0.0.1:9000\n"
                "ASSETS_SOURCE_S3_PUBLIC_ENDPOINT=http://127.0.0.1:9000\n"
            )
            manifest_path = fx.runtime_dir / "deployment-manifest.json"
            manifest_path.write_text(json.dumps(fx.manifest.to_dict()))
            args = argparse.Namespace(
                project_dir=fx.project_dir,
                state_dir=fx.state_dir,
                manifest=manifest_path,
                check=False,
            )
            drifted_report = fx.run_diag()
            self.assertTrue(drifted_report.blocks_normal_update())

            def fake_docker(*a, **kw):
                if a[0] == "ps":
                    return " ".join(c["Id"] for c in fx.containers)
                if a[0] == "inspect":
                    return json.dumps(fx.containers)
                raise AssertionError(f"Should not execute mutating docker call: {a}")

            with (
                patch.object(dev_restart, "docker", fake_docker),
                patch.object(dev_restart, "command") as mock_cmd,
                patch.object(
                    dev_restart, "_run_storage_diagnostic", return_value=drifted_report
                ),
            ):
                with self.assertRaisesRegex(RuntimeError, "Normal restart refused"):
                    dev_restart.run(args)
                mock_cmd.assert_not_called()
            receipts = list((fx.state_dir / "receipts").glob("*-normal-restart.json"))
            self.assertEqual(len(receipts), 1)
            self.assertEqual(json.loads(receipts[0].read_text())["outcome"], "blocked")

    def test_explicit_repair_publishes_generation_cleans_duplicates_and_preserves_secrets_and_repo_dotenv(
        self,
    ):
        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            repo_dotenv_before = (fx.project_dir / ".env").read_text()
            (
                fx.systemd_dir / "yoao-development-api.service.d" / "storage.conf"
            ).write_text("[Service]\nEnvironment=MINIO_ENDPOINT=127.0.0.1:9000\n")
            (
                fx.systemd_dir / "yoao-development-web.service.d" / "storage.conf"
            ).write_text(
                "[Service]\nEnvironment=MINIO_PROXY_TARGET=http://127.0.0.1:9000\n"
            )
            (fx.runtime_dir / "assets-source" / "server.env").write_text(
                "ASSETS_SOURCE_TOKEN_FILE=/tmp/gw-token\n"
                "ASSETS_SOURCE_S3_ENDPOINT=http://127.0.0.1:9000\n"
                "ASSETS_SOURCE_S3_PUBLIC_ENDPOINT=http://127.0.0.1:9000\n"
            )
            expected, base_findings = guard.derive_expected_storage_config(
                fx.manifest, _db_snapshot(), requested_project_dir=fx.project_dir
            )
            self.assertEqual(base_findings, [])

            t1 = datetime(2026, 12, 22, 4, 0, 0, tzinfo=timezone.utc)
            gen1 = guard.publish_storage_config_generation(
                fx.manifest, expected, now=t1
            )
            (fx.manifest.generations_dir / ".gen-stale-crash").mkdir()
            gen2 = guard.publish_storage_config_generation(
                fx.manifest, expected, now=t1
            )
            self.assertEqual(gen1["generation_id"], gen2["generation_id"])

            self.assertEqual((fx.project_dir / ".env").read_text(), repo_dotenv_before)
            self.assertIn(
                "MINIO_ACCESS_KEY=secret-ak", (fx.runtime_dir / "api.env").read_text()
            )
            self.assertIn(
                "MINIO_SECRET_KEY=secret-sk", (fx.runtime_dir / "api.env").read_text()
            )
            self.assertNotIn(
                "MINIO_ENDPOINT=", (fx.runtime_dir / "api.env").read_text()
            )
            self.assertIn(
                "ASSETS_SOURCE_TOKEN_FILE=/tmp/gw-token",
                (fx.runtime_dir / "assets-source" / "server.env").read_text(),
            )
            self.assertNotIn(
                "ASSETS_SOURCE_S3_ENDPOINT=",
                (fx.runtime_dir / "assets-source" / "server.env").read_text(),
            )
            self.assertFalse(
                (
                    fx.systemd_dir / "yoao-development-api.service.d" / "storage.conf"
                ).exists()
            )
            self.assertFalse(
                (
                    fx.systemd_dir / "yoao-development-web.service.d" / "storage.conf"
                ).exists()
            )
            for unit in fx.manifest.managed_units:
                dropin = fx.systemd_dir / f"{unit}.d" / guard.STORAGE_GUARD_DROPIN_NAME
                self.assertTrue(dropin.is_file())
                content = dropin.read_text()
                self.assertIn("ExecStartPre=/usr/bin/test -s ", content)
                self.assertIn("EnvironmentFile=", content)
            gw_cand = guard.parse_systemd_unit_candidate(
                fx.systemd_dir,
                "yoao-development-assets-source.service",
                project_dir=fx.project_dir,
            )
            self.assertEqual(
                gw_cand.effective_env["ASSETS_SOURCE_S3_ENDPOINT"].value,
                "http://172.17.0.1:9000",
            )
            self.assertEqual(gw_cand.duplicate_storage_sources, {})

    def test_rollback_refuses_when_db_identity_changed_or_generation_corrupted(self):
        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            exp1, _ = guard.derive_expected_storage_config(
                fx.manifest, _db_snapshot(), requested_project_dir=fx.project_dir
            )
            gen1 = guard.publish_storage_config_generation(
                fx.manifest,
                exp1,
                now=datetime(2026, 12, 22, 4, 0, 0, tzinfo=timezone.utc),
            )
            gen2 = guard.publish_storage_config_generation(
                fx.manifest,
                exp1,
                now=datetime(2026, 12, 22, 5, 0, 0, tzinfo=timezone.utc),
            )
            self.assertNotEqual(gen1["generation_id"], gen2["generation_id"])
            rolled = guard.rollback_storage_config_generation(
                fx.manifest, exp1, gen1["generation_id"]
            )
            self.assertEqual(rolled["generation_id"], gen1["generation_id"])

            (
                fx.manifest.generations_dir / gen2["generation_id"] / "api.storage.env"
            ).write_text("TAMPERED=1\n")
            with self.assertRaisesRegex(RuntimeError, "corrupted"):
                guard.rollback_storage_config_generation(
                    fx.manifest, exp1, gen2["generation_id"]
                )

            fx_new_manifest = guard.default_deployment_manifest(
                project_dir=fx.project_dir,
                runtime_dir=fx.runtime_dir,
                systemd_user_dir=fx.systemd_dir,
                allowed_storage_endpoints=("172.17.0.1:9000", "172.17.0.2:9000"),
            )
            exp_changed, _ = guard.derive_expected_storage_config(
                fx_new_manifest,
                _db_snapshot(endpoint="172.17.0.2:9000"),
                requested_project_dir=fx.project_dir,
            )
            with self.assertRaisesRegex(RuntimeError, "no longer matches"):
                guard.rollback_storage_config_generation(
                    fx_new_manifest, exp_changed, gen1["generation_id"]
                )

    def test_missing_compose_interpolation_dir_blocks_diagnostic_and_recreate(self):
        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            (fx.runtime_dir / "inference").rmdir()
            report = fx.run_diag()
            self.assertTrue(
                any(
                    f.category == "dependency_unavailable"
                    and f.field == "INFERENCE_DEVELOPMENT_CLIENTS_DIR"
                    for f in report.findings
                )
            )
            with self.assertRaisesRegex(
                RuntimeError, "INFERENCE_DEVELOPMENT_CLIENTS_DIR"
            ):
                dev_restart._recreate_worker_groups(fx.manifest)

    def test_recreate_worker_groups_never_recreates_shared_infra(self):
        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            calls = []

            def fake_docker(*args, **kwargs):
                calls.append((args, kwargs))
                return ""

            with patch.object(dev_restart, "docker", fake_docker):
                dev_restart._recreate_worker_groups(fx.manifest)
            self.assertEqual(len(calls), 2)
            all_services_recreated = []
            for args, kwargs in calls:
                self.assertIn("--force-recreate", args)
                self.assertIn("--no-deps", args)
                idx = args.index("--force-recreate")
                all_services_recreated.extend(args[idx + 1 :])
            self.assertNotIn("minio", all_services_recreated)
            self.assertNotIn("postgres", all_services_recreated)
            self.assertNotIn("redis", all_services_recreated)
            self.assertEqual(set(all_services_recreated), set(dev_restart.WORKERS))

    def test_install_host_guard_writes_wrapper_version_sockets_and_infra_restart(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            state_dir = root / "state" / "development-restart"
            runtime_dir = root / "state" / "development-runtime"
            systemd_dir = root / "systemd"
            lib_dir = root / "lib"
            bin_dir = root / "bin"
            runtime_dir.mkdir(parents=True)
            (runtime_dir / "infra.yml").write_text(
                "services:\n"
                "  postgres:\n"
                "    image: postgres:16\n"
                "  minio:\n"
                "    image: minio/minio\n"
            )
            args = argparse.Namespace(
                project_dir=Path(__file__).resolve().parents[2],
                state_dir=state_dir,
                runtime_dir=runtime_dir,
                systemd_user_dir=systemd_dir,
                install_lib_dir=lib_dir,
                install_bin_dir=bin_dir,
                manifest=None,
                force_manifest=False,
                no_systemd_reload=True,
                install_host_guard=True,
            )
            dev_restart.run(args)
            self.assertTrue((bin_dir / "ai-annotation-platform-dev-restart").is_file())
            self.assertTrue((lib_dir / "guard-version.json").is_file())
            self.assertTrue((runtime_dir / "deployment-manifest.json").is_file())
            self.assertIn(
                'restart: "unless-stopped"', (runtime_dir / "infra.yml").read_text()
            )
            self.assertIn(
                "FreeBind=yes",
                (systemd_dir / "yoao-daily-storage-bridge.socket").read_text(),
            )
            self.assertIn(
                "FreeBind=yes",
                (systemd_dir / "yoao-lan-api-bridge.socket").read_text(),
            )


class GateCColdBootAndChannelsTests(unittest.TestCase):
    def test_detects_linger_off_and_restart_policy_no(self):
        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            fx.containers = fx._make_containers(restart_policy="no")
            report = fx.run_diag(linger_reader=lambda: "no")
            fields = {(f.service, f.field, f.category) for f in report.findings}
            self.assertIn(("systemd-user", "Linger", "dependency_unavailable"), fields)
            self.assertIn(
                ("postgres", "RestartPolicy", "dependency_unavailable"), fields
            )
            self.assertIn(("minio", "RestartPolicy", "dependency_unavailable"), fields)
            self.assertIn(
                ("celery-worker", "RestartPolicy", "dependency_unavailable"), fields
            )

    def test_two_step_readiness_catches_unassigned_ip_and_proxyd_backend_false_positive(
        self,
    ):
        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            http_called = []
            report_no_ip = fx.run_diag(
                local_ips_reader=lambda: {"127.0.0.1"},
                http_probe=lambda url: (http_called.append(url) or True, 200, ""),
            )
            self.assertEqual(http_called, [])
            self.assertTrue(
                any(
                    f.service == "yoao-daily-storage-bridge.socket"
                    and f.field == "local_ip"
                    and f.category == "dependency_unavailable"
                    for f in report_no_ip.findings
                )
            )
            report_backend_down = fx.run_diag(
                http_probe=lambda url: (
                    (False, None, "ConnectionResetError")
                    if "172.17.0.1:9000" in url
                    else (True, 200, "")
                ),
            )
            self.assertTrue(
                any(
                    f.service == "yoao-daily-storage-bridge.socket"
                    and f.field == "backend_http_health"
                    and f.category == "dependency_unavailable"
                    for f in report_backend_down.findings
                )
            )

    def test_port_conflict_widened_bind_and_user_disabled_unit_halt_safely(self):
        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            report_conflict = fx.run_diag(
                listeners_reader=lambda: {"172.17.0.1:9000": ["rogue-server"]}
            )
            self.assertTrue(
                any(
                    f.service == "yoao-daily-storage-bridge.socket"
                    and f.field == "port_conflict"
                    for f in report_conflict.findings
                )
            )
            report_disabled = fx.run_diag(
                socket_state_reader=lambda u: {
                    "UnitFileState": "disabled"
                    if u == "yoao-daily-storage-bridge.socket"
                    else "enabled",
                    "ActiveState": "inactive",
                }
            )
            self.assertTrue(
                any(
                    f.service == "yoao-daily-storage-bridge.socket"
                    and f.field == "UnitFileState"
                    for f in report_disabled.findings
                )
            )
            (fx.systemd_dir / "yoao-daily-storage-bridge.socket").write_text(
                "[Socket]\nListenStream=0.0.0.0:9000\nFreeBind=yes\n"
            )
            report_wide = fx.run_diag()
            self.assertTrue(
                any(
                    f.service == "yoao-daily-storage-bridge.socket"
                    and f.field == "ListenStream"
                    and f.category == "identity_drift"
                    for f in report_wide.findings
                )
            )

    def test_optional_lan_bridge_failure_does_not_block_primary_storage(self):
        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            report = fx.run_diag(local_ips_reader=lambda: {"172.17.0.1"})
            self.assertTrue(report.ok, [f.to_dict() for f in report.findings])
            self.assertFalse(
                report.channels["sockets"]["yoao-lan-storage-bridge.socket"][
                    "ip_assigned"
                ]
            )


class GateDStockVerificationTests(unittest.TestCase):
    def _make_manifest_with_sample(self, fx: _FixtureEnv, *, key_mode: int = 0o600):
        key_file = fx.runtime_dir / "verify-readonly.key"
        key_file.write_text("yoao_ro_test_key_12345\n")
        os.chmod(key_file, key_mode)
        orig_bytes = b"stock-original-image-bytes"
        thumb_bytes = b"webp-thumbnail-bytes"
        sample_legacy = guard.VerificationSampleSpec(
            name="legacy-null-ref",
            task_id="11111111-1111-1111-1111-111111111111",
            content_id="22222222-2222-2222-2222-222222222222",
            sha256=hashlib.sha256(orig_bytes).hexdigest(),
            size_bytes=len(orig_bytes),
            has_storage_ref=False,
            browser_proxy_mode="thumbnail",
            browser_expected_sha256=hashlib.sha256(thumb_bytes).hexdigest(),
            browser_expected_size_bytes=len(thumb_bytes),
        )
        manifest = guard.default_deployment_manifest(
            project_dir=fx.project_dir,
            runtime_dir=fx.runtime_dir,
            systemd_user_dir=fx.systemd_dir,
            verification_samples=(sample_legacy,),
            read_only_api_key_file=key_file,
        )
        return manifest, sample_legacy, orig_bytes, thumb_bytes

    def _make_stock_http_fetch(
        self,
        sample,
        orig_bytes: bytes,
        thumb_bytes: bytes,
        *,
        expected_auth: str | None = None,
        original_body: bytes | None = None,
        proxy_response: tuple[int, dict, bytes] | None = None,
        predict_response: tuple[int, dict, bytes] | None = None,
    ):
        def fake_fetch(url, headers=None, method="GET", body=None, timeout=15.0):
            if url.endswith("/health"):
                return 200, {}, b'{"status":"ok"}'
            if url.endswith("/original-identity"):
                if expected_auth is not None:
                    self.assertEqual(headers["Authorization"], expected_auth)
                return (
                    200,
                    {},
                    json.dumps(
                        {
                            "content_id": sample.content_id,
                            "sha256": sample.sha256,
                            "size_bytes": sample.size_bytes,
                        }
                    ).encode(),
                )
            if "/original?" in url:
                return (
                    200,
                    {},
                    orig_bytes if original_body is None else original_body,
                )
            if url.endswith(f"/api/v1/tasks/{sample.task_id}"):
                return (
                    200,
                    {},
                    json.dumps(
                        {
                            "thumbnail_url": "/minio/media-cache/thumb.webp?X-Amz-Signature=abc"
                        }
                    ).encode(),
                )
            if url.startswith("http://127.0.0.1:3000/minio/"):
                if proxy_response is not None:
                    return proxy_response
                return 200, {}, thumb_bytes
            if url.endswith("/predict-test") and predict_response is not None:
                return predict_response
            raise AssertionError(f"Unexpected URL: {url}")

        return fake_fetch

    def test_stock_readback_passes_end_to_end_including_browser_proxy_and_workers(self):
        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            manifest, sample, orig_bytes, thumb_bytes = self._make_manifest_with_sample(
                fx
            )
            expected, _ = guard.derive_expected_storage_config(
                manifest, _db_snapshot(), requested_project_dir=fx.project_dir
            )

            results, findings = guard.verify_stock_data_readback(
                manifest,
                expected,
                http_fetch=self._make_stock_http_fetch(
                    sample,
                    orig_bytes,
                    thumb_bytes,
                    expected_auth="Bearer yoao_ro_test_key_12345",
                ),
                worker_probe_runner=lambda _cid: (True, "ok"),
                worker_containers=fx.containers,
                active_generation={"published_at": "2026-12-22T03:00:00Z"},
            )
            self.assertEqual(findings, [])
            self.assertTrue(results["samples"][0]["original_ok"])
            self.assertTrue(results["samples"][0]["browser_proxy_ok"])
            self.assertEqual(len(results["workers"]), 6)

    def test_classifies_bad_digest_expired_key_proxy_signature_mismatch_and_stale_workers(
        self,
    ):
        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            manifest, sample, orig_bytes, thumb_bytes = self._make_manifest_with_sample(
                fx
            )
            expected, _ = guard.derive_expected_storage_config(
                manifest, _db_snapshot(), requested_project_dir=fx.project_dir
            )

            _, findings_401 = guard.verify_stock_data_readback(
                manifest,
                expected,
                http_fetch=lambda url, **kw: (
                    (200, {}, b"{}") if url.endswith("/health") else (401, {}, b"")
                ),
            )
            self.assertEqual({f.category for f in findings_401}, {"unverified"})

            _, findings_bad = guard.verify_stock_data_readback(
                manifest,
                expected,
                http_fetch=self._make_stock_http_fetch(
                    sample,
                    orig_bytes,
                    thumb_bytes,
                    original_body=b"corrupted-bytes",
                    proxy_response=(
                        403,
                        {},
                        b"<Error><Code>SignatureDoesNotMatch</Code></Error>",
                    ),
                ),
            )
            cats = {(f.category, f.field) for f in findings_bad}
            self.assertIn(
                ("content_mismatch", f"sample:{sample.name}:original_bytes"), cats
            )
            self.assertIn(("identity_drift", "MINIO_PROXY_TARGET"), cats)

            manifest_broad, _, _, _ = self._make_manifest_with_sample(
                fx, key_mode=0o644
            )
            _, findings_perm = guard.verify_stock_data_readback(
                manifest_broad,
                expected,
                http_fetch=lambda url, **kw: (200, {}, b"{}"),
            )
            self.assertTrue(
                any(
                    f.category == "unverified"
                    and f.field == "read_only_api_key_permissions"
                    for f in findings_perm
                )
            )

            _, findings_stale = guard.verify_stock_data_readback(
                manifest,
                expected,
                http_fetch=self._make_stock_http_fetch(sample, orig_bytes, thumb_bytes),
                worker_containers=fx.containers,
                active_generation={"published_at": "2026-12-22T05:00:00Z"},
            )
            self.assertTrue(
                any(
                    f.category == "identity_drift"
                    and f.field == "StartedAt"
                    and f.service == "celery-worker"
                    for f in findings_stale
                )
            )

    def test_ml_probe_failure_is_reported_separately_without_failing_primary_samples(
        self,
    ):
        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            manifest, sample, orig_bytes, thumb_bytes = self._make_manifest_with_sample(
                fx
            )
            manifest = guard.DeploymentManifest(
                **{
                    **manifest.__dict__,
                    "ml_probe": {
                        "enabled": True,
                        "project_id": "proj-1",
                        "backend_id": "backend-1",
                        "task_id": sample.task_id,
                        "prompt": "person",
                    },
                }
            )
            expected, _ = guard.derive_expected_storage_config(
                manifest, _db_snapshot(), requested_project_dir=fx.project_dir
            )

            results, findings = guard.verify_stock_data_readback(
                manifest,
                expected,
                http_fetch=self._make_stock_http_fetch(
                    sample,
                    orig_bytes,
                    thumb_bytes,
                    predict_response=(
                        503,
                        {},
                        json.dumps(
                            {"detail": {"code": "gpu_admission_denied"}}
                        ).encode(),
                    ),
                ),
            )
            self.assertTrue(results["samples"][0]["original_ok"])
            self.assertTrue(results["samples"][0]["browser_proxy_ok"])
            self.assertFalse(results["ml_probe"]["ok"])
            self.assertEqual(results["ml_probe"]["code"], "gpu_admission_denied")
            self.assertEqual(len(findings), 1)
            self.assertEqual(findings[0].service, "ml-probe")
            self.assertEqual(findings[0].category, "dependency_unavailable")

    def test_concurrent_restart_lock_skips_without_mutating(self):
        import fcntl

        with tempfile.TemporaryDirectory() as td:
            fx = _FixtureEnv(Path(td))
            args = argparse.Namespace(
                project_dir=fx.project_dir,
                state_dir=fx.state_dir,
                check=False,
            )
            with (fx.state_dir / "restart.lock").open("w") as held:
                fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
                with patch.object(dev_restart, "docker") as mock_docker:
                    dev_restart.run(args)
                    mock_docker.assert_not_called()

    def test_worker_readonly_probe_script_enforces_endpoint_and_runs_head_bucket(self):
        script = guard.build_worker_readonly_probe_script(
            "http://172.17.0.1:9000/", bucket="annotations"
        )
        harness = (
            "import sys, types\n"
            "actual_ep = sys.argv[1]\n"
            "calls = []\n"
            "class _Client:\n"
            "    meta = types.SimpleNamespace(endpoint_url=actual_ep)\n"
            "    def head_bucket(self, *, Bucket):\n"
            "        calls.append(Bucket)\n"
            "storage_mod = types.ModuleType('app.services.storage')\n"
            "storage_mod.storage_service = types.SimpleNamespace(client=_Client())\n"
            "sys.modules['app'] = types.ModuleType('app')\n"
            "sys.modules['app.services'] = types.ModuleType('app.services')\n"
            "sys.modules['app.services.storage'] = storage_mod\n"
            f"exec({script!r}, {{}})\n"
            "assert calls == ['annotations'], calls\n"
        )
        ok_proc = subprocess.run(
            [sys.executable, "-c", harness, "http://172.17.0.1:9000/"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(ok_proc.returncode, 0, ok_proc.stderr)
        self.assertEqual(ok_proc.stdout.strip(), "ok")

        mismatch_proc = subprocess.run(
            [sys.executable, "-c", harness, "http://127.0.0.1:9000"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(mismatch_proc.returncode, 2)
        self.assertIn(
            "endpoint_mismatch:http://127.0.0.1:9000!=http://172.17.0.1:9000",
            mismatch_proc.stdout,
        )


if __name__ == "__main__":
    unittest.main()
