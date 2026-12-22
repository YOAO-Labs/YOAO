from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest

from app.assembly.runtime_manifest import (
    PRIVILEGED_ENV_GRANTS,
    PRIVILEGED_ENV_KEYS,
    RUNTIME_WORKER_GROUPS,
    STANDALONE_SERVICE_SPECS,
    build_manifest_service_env,
    service_privileged_env_keys,
    service_unset_env_keys,
    verify_queue_route_coverage,
)

ROOT = Path(__file__).resolve().parents[3]
OPS_DIR = ROOT / "scripts" / "ops"
if str(OPS_DIR) not in sys.path:
    sys.path.insert(0, str(OPS_DIR))
QUEUE_ROUTES = ROOT / "apps" / "api" / "app" / "modules" / "jobs" / "queue_routes.json"


def test_queue_routes_are_fully_covered_by_eight_worker_groups() -> None:
    report = verify_queue_route_coverage(QUEUE_ROUTES)
    assert report["ok"] is True, report
    assert report["worker_group_count"] == 8
    assert report["uncovered_queues"] == []
    assert "jobs.recovery" in report["subscribed_queues"]
    assert "gpu.control" in report["subscribed_queues"]


def test_runtime_manifest_owns_single_privilege_source_and_consumes_runtime_config(
    tmp_path: Path,
) -> None:
    from yoao_runtime_config import ServiceDependencies, configure_runtime

    prog = tmp_path / "prog"
    data = tmp_path / "data"
    cache = tmp_path / "cache"
    tmp = tmp_path / "tmp"
    prog.mkdir()
    py_bin = Path(sys.executable)
    cfg = configure_runtime(
        path=tmp_path / "etc" / "runtime.json",
        program_dir=prog,
        data_dir=data,
        cache_dir=cache,
        tmp_dir=tmp,
        python=py_bin,
        bind_host="127.0.0.1",
        ports={"api": 18400, "inference": 18401, "media-probe": 18402},
        services=("plugin-deployer", "inference", "media-probe"),
        dependencies=ServiceDependencies(
            database_url="postgresql+asyncpg://app:pw@127.0.0.1:5432/yoao",
            redis_url="redis://127.0.0.1:6379/0",
            s3_endpoint="127.0.0.1:9000",
        ),
    )

    for group in RUNTIME_WORKER_GROUPS:
        expected = tuple(
            sorted(
                service_privileged_env_keys(group.service_name)
                - service_privileged_env_keys("celery-beat")
            )
        )
        assert group.dedicated_credentials == expected
        assert set(service_unset_env_keys(group.service_name)) | set(
            service_privileged_env_keys(group.service_name)
        ) == set(PRIVILEGED_ENV_KEYS)

    for spec in STANDALONE_SERVICE_SPECS.values():
        assert not any(tok.isdigit() for tok in spec.argv_prefix)

    all_secrets = {key: f"val-{key}" for key in PRIVILEGED_ENV_KEYS}
    all_secrets["PLUGIN_SECURITY_PROFILE"] = "strict"
    all_secrets["TRUSTED_INTERNAL_NETWORKS"] = "10.0.0.0/8"

    api_env = build_manifest_service_env("api", all_secrets, runtime_config=cfg)
    assert api_env["PLUGIN_DEPLOYER_API_URL"] == "http://127.0.0.1:18400"
    assert api_env["INFERENCE_PIPELINES_URL"] == "http://127.0.0.1:18401"
    assert api_env["MEDIA_PROBE_URL"] == "http://127.0.0.1:18402"
    assert api_env["XDG_CACHE_HOME"] == str(cache)
    assert api_env["TMPDIR"] == str(tmp)
    assert api_env["DUCKDB_PATH"] == str(data / "duckdb" / "analytics.duckdb")
    assert api_env["PLUGIN_SECURITY_PROFILE"] == "strict"
    assert api_env["TRUSTED_INTERNAL_NETWORKS"] == "10.0.0.0/8"
    assert api_env["YOAO_MASTER_KEY"] == "val-YOAO_MASTER_KEY"
    assert api_env["YOAO_MASTER_KEY_FILE"] == "val-YOAO_MASTER_KEY_FILE"
    assert "MIGRATION_DATABASE_URL" not in api_env
    assert "JOBS_DISPATCH_DATABASE_URL" not in api_env
    assert api_env["PLUGIN_DEPLOY_OPERATIONS_DIR"] == str(
        data / "plugin-deploy-operations"
    )
    assert "PLUGIN_CONTROL_API_URL" not in api_env
    for name in ["celery-beat", *(g.service_name for g in RUNTIME_WORKER_GROUPS)]:
        scoped = build_manifest_service_env(name, all_secrets, runtime_config=cfg)
        assert "YOAO_MASTER_KEY" not in scoped, name
        assert "YOAO_MASTER_KEY_FILE" not in scoped, name
        expected = {}
        if name in {"celery-worker", "celery-worker-gpu", "celery-worker-cpu"}:
            expected["PLUGIN_CONTROL_API_URL"] = "http://127.0.0.1:18400"
        assert {
            key: scoped[key]
            for key in PRIVILEGED_ENV_KEYS
            if key.startswith("PLUGIN_") and key in scoped
        } == expected, name

    runner_env = build_manifest_service_env(
        "plugin-deployer", all_secrets, runtime_config=cfg
    )
    assert set(runner_env) & set(PRIVILEGED_ENV_KEYS) == {
        "PLUGIN_DEPLOY_OPERATIONS_DIR",
        "PLUGIN_DEPLOYER_STATE_ROOT",
        "PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS",
    }
    assert "YOAO_MASTER_KEY" not in runner_env
    assert "YOAO_MASTER_KEY_FILE" not in runner_env
    assert "SECRET_KEY" not in runner_env
    assert "DATABASE_URL" not in runner_env
    assert "REDIS_URL" not in runner_env
    assert "MINIO_SECRET_KEY" not in runner_env
    assert len(PRIVILEGED_ENV_GRANTS) >= 20


def _assert_control_isolation(services: dict, *, private_volume: bool) -> None:
    api = services["api"]
    api_env = api["environment"]
    assert not api_env.get("PLUGIN_CONTROL_API_URL")
    assert not api_env.get("YOAO_DERIVED_CREDENTIAL_FILE")
    assert api_env.get("YOAO_DATA_DIR") == "/var/lib/yoao"
    state = "plugin_control_state"
    caps = "plugin_derived_capabilities"
    if private_volume:
        assert api_env["PLUGIN_DEPLOY_OPERATIONS_DIR"] == "/var/lib/yoao-plugin-control"
    else:
        assert api_env["PLUGIN_DEPLOY_OPERATIONS_DIR"] == "/existing-api-state"
    protected = {state, caps}
    master_key_mount = next(
        v for v in api["volumes"] if v["target"] == "/run/secrets/yoao_master_key"
    )
    assert master_key_mount["read_only"]
    project_dir = Path(master_key_mount["source"]).parent
    worker_cap_files = {
        "celery-worker": "/run/yoao-derived-capabilities/schedule.cap",
        "celery-worker-gpu": "/run/yoao-derived-capabilities/channel.cap",
        "celery-worker-cpu": "/run/yoao-derived-capabilities/channel.cap",
    }
    for name, service in services.items():
        env = service.get("environment", {})
        volumes = service.get("volumes", [])
        expected = {}
        if name == "api":
            if private_volume:
                expected[state] = ("/var/lib/yoao-plugin-control", False)
            expected[caps] = ("/var/lib/yoao/derived-capabilities", False)
        elif name in worker_cap_files:
            assert env.get("YOAO_DERIVED_CREDENTIAL_FILE") == worker_cap_files[name], (
                name
            )
            expected[caps] = ("/run/yoao-derived-capabilities", True)
        else:
            assert not env.get("YOAO_DERIVED_CREDENTIAL_FILE"), name
        assert {
            v["source"]: (v["target"], v.get("read_only", False))
            for v in volumes
            if v.get("source") in protected
        } == expected, name
        if not name.startswith("celery-"):
            continue
        assert not service.get("privileged")
        assert not service.get("volumes_from")
        for volume in volumes:
            assert volume.get("source") != master_key_mount["source"], name
            if volume.get("type") == "bind":
                source = Path(volume["source"])
                assert source not in {
                    project_dir,
                    project_dir / "data",
                    project_dir / "data/secrets",
                    project_dir / ".env.production",
                }, name
                if source.is_relative_to(project_dir / "apps/api"):
                    assert volume["read_only"], name
            assert volume["target"] not in {
                "/var/lib/yoao-plugin-control",
                "/run/secrets/yoao_master_key",
            }, name
            assert "docker.sock" not in str(volume), name
        for key in (
            "YOAO_MASTER_KEY",
            "YOAO_MASTER_KEY_FILE",
            "PLUGIN_DEPLOY_OPERATIONS_DIR",
            "PLUGIN_DEPLOYER_STATE_ROOT",
            "PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS",
            "PLUGIN_CATALOG_GITHUB_TOKEN",
        ):
            assert not env.get(key), (name, key)
        if name in worker_cap_files:
            assert env["PLUGIN_CONTROL_API_URL"] == "http://api:8000"
            command = service["command"]
            queues = command[command.index("-Q") + 1].split(",")
            assert {
                "celery-worker": "default",
                "celery-worker-gpu": "ml",
                "celery-worker-cpu": "ml.cpu",
            }[name] in queues
        else:
            assert not env.get("PLUGIN_CONTROL_API_URL"), name


@pytest.mark.skipif(
    shutil.which("docker") is None, reason="Docker Compose CLI required"
)
def test_compose_stacks_and_compact_overlay_match_manifest_and_keep_isolation(
    tmp_path,
) -> None:
    insights_file = tmp_path / "insights_refresh"
    insights_file.write_text("postgresql://insights:x@postgres/db\n", encoding="utf-8")
    env_prod = tmp_path / ".env.production"
    env_prod.write_text(
        "\n".join(
            [
                "ENVIRONMENT=production",
                "DATABASE_URL=postgresql+asyncpg://runtime:x@postgres/db",
                "REDIS_URL=redis://redis:6379/0",
                "MINIO_ENDPOINT=minio:9000",
                "MINIO_ACCESS_KEY=ak",
                "MINIO_SECRET_KEY=sk",
                'CORS_ALLOW_ORIGINS=["https://app.example.test"]',
                "AAP_IMAGE_TAG=fixture",
                "AAP_SHARED_NETWORK=fixture-shared",
                f"AAP_PRODUCTION_STATE_DIR={tmp_path}",
                "LAN_BIND_IP=127.0.0.1",
                "MINIO_TRAINING_BUCKET=training",
                "MINIO_INPUTS_BUCKET=accepted-inputs",
                f"INSIGHTS_REFRESH_DATABASE_URL_FILE={insights_file}",
                "YOAO_MASTER_KEY=test-master-key-value",
                f"YOAO_MASTER_KEY_FILE={tmp_path / 'master.key'}",
                "YOAO_DERIVED_CREDENTIAL_FILE=/unscoped-cap",
                "PLUGIN_DEPLOY_OPERATIONS_DIR=/existing-api-state",
                "PLUGIN_DEPLOYER_STATE_ROOT=/private-state",
                "PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS=/private-builds",
                "PLUGIN_CATALOG_GITHUB_TOKEN=private-catalog-token",
                "PLUGIN_CONTROL_API_URL=http://unscoped",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    for rel in (
        "docker-compose.yml",
        "docker-compose.prod.yml",
        "docker-compose.lan-prod.yml",
        "infra/compose/docker-compose.compact.yml",
        "infra/compose/docker-compose.plugin-deployer.yml",
    ):
        dest = tmp_path / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(ROOT / rel, dest)

    def render(files: list[str]) -> dict:
        cmd = [
            "docker",
            "compose",
            "--project-directory",
            str(tmp_path),
            "--env-file",
            str(env_prod),
        ]
        for file_name in files:
            cmd.extend(["-f", str(tmp_path / file_name)])
        cmd.extend(["config", "--format", "json"])
        res = subprocess.run(
            cmd,
            cwd=tmp_path,
            env={
                k: os.environ[k]
                for k in ("HOME", "PATH", "DOCKER_CONFIG")
                if k in os.environ
            },
            capture_output=True,
            text=True,
            check=False,
            timeout=30,
        )
        assert res.returncode == 0, res.stderr
        return json.loads(res.stdout)["services"]

    worker_names = {group.service_name for group in RUNTIME_WORKER_GROUPS}

    dev_services = render(["docker-compose.yml"])
    dev_default = {
        name for name, cfg in dev_services.items() if not cfg.get("profiles")
    }
    assert worker_names.issubset(dev_default)
    assert "celery-beat" in dev_default
    assert len(dev_default) == 13

    prod_services = render(["docker-compose.yml", "docker-compose.prod.yml"])
    prod_default = {
        name for name, cfg in prod_services.items() if not cfg.get("profiles")
    }
    assert worker_names.issubset(prod_default)
    assert "celery-beat" in prod_default
    assert len(prod_default) == 14

    lan_services = render(["docker-compose.lan-prod.yml"])
    lan_default = {
        name for name, cfg in lan_services.items() if not cfg.get("profiles")
    }
    assert worker_names.issubset(lan_default)
    assert "celery-beat" in lan_default
    assert len(lan_default) == 13
    _assert_control_isolation(prod_services, private_volume=False)
    _assert_control_isolation(lan_services, private_volume=True)
    for stack in (
        ["docker-compose.yml", "docker-compose.prod.yml"],
        ["docker-compose.lan-prod.yml"],
    ):
        deployed = render([*stack, "infra/compose/docker-compose.plugin-deployer.yml"])
        _assert_control_isolation(deployed, private_volume=True)

    compact_lan = render(
        ["docker-compose.lan-prod.yml", "infra/compose/docker-compose.compact.yml"]
    )
    _assert_control_isolation(compact_lan, private_volume=True)
    assert len([name for name in compact_lan if "beat" in name]) == 1
    assert "--concurrency=2" in " ".join(compact_lan["celery-worker"]["command"])
    assert "--concurrency=2" in " ".join(compact_lan["celery-worker-cpu"]["command"])
    assert "--concurrency=1" in " ".join(compact_lan["celery-worker-export"]["command"])
    assert "--max-memory-per-child=1572864" in " ".join(
        compact_lan["celery-worker-image-pyramid"]["command"]
    )
    assert "gpu.control" in " ".join(
        compact_lan["celery-worker-gpu-control"]["command"]
    )
    assert "jobs.recovery" in " ".join(
        compact_lan["celery-worker-jobs-recovery"]["command"]
    )
    for group in RUNTIME_WORKER_GROUPS:
        assert group.service_name in compact_lan
