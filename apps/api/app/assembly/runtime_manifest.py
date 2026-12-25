from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
import json
import os
from pathlib import Path
import sys
from typing import Any

from yoao_inference_contract.paths import YoaoPaths

_APP_SERVICES: tuple[str, ...] = (
    "api",
    "celery-beat",
    "celery-worker",
    "celery-worker-maintenance",
    "celery-worker-gpu",
    "celery-worker-cpu",
    "celery-worker-export",
    "celery-worker-image-pyramid",
    "celery-worker-gpu-control",
    "celery-worker-jobs-recovery",
    "inference",
    "storage-gateway",
    "media-probe",
    "media",
    "mask-store",
)

ROLE_CREDENTIALS: dict[str, tuple[str, tuple[str, ...]]] = {
    "YOAO_SCHEDULE_CAP_FILE": ("schedule/schedule.cap", ("celery-worker",)),
    "YOAO_NOTIFICATION_KEY_FILE": ("notification/notification.key", ("celery-worker",)),
    "YOAO_CHANNEL_CAP_FILE": (
        "channel/channel.cap",
        ("celery-worker-cpu", "celery-worker-gpu"),
    ),
    "YOAO_INFERENCE_KEY_FILE": ("inference/inference.key", ("inference",)),
    "YOAO_DEPLOYER_CAP_FILE": ("deployer/deployer-runner.cap", ("plugin-deployer",)),
}

PRIVILEGED_ENV_GRANTS: dict[str, tuple[str, ...]] = {
    **{key: services for key, (_, services) in ROLE_CREDENTIALS.items()},
    "SECRET_KEY": _APP_SERVICES,
    "DATABASE_URL": _APP_SERVICES,
    "REDIS_URL": _APP_SERVICES,
    "S3_ACCESS_KEY": _APP_SERVICES,
    "S3_SECRET_KEY": _APP_SERVICES,
    "MIGRATION_DATABASE_URL": ("migrate",),
    "CONNECTOR_ENCRYPTION_KEY": ("storage-gateway",),
    "ASSETS_SOURCE_CONNECTOR_ENCRYPTION_KEY": ("storage-gateway",),
    "ASSETS_SOURCE_SAVED_IO_DATABASE_URL": ("storage-gateway",),
    "INSIGHTS_REFRESH_DATABASE_URL": ("celery-worker-maintenance",),
    "JOBS_DISPATCH_DATABASE_URL": ("celery-worker-jobs-recovery",),
    "JOBS_PUBLICATION_DATABASE_URL": (
        "api",
        "celery-worker",
        "celery-worker-gpu",
        "celery-worker-cpu",
        "celery-worker-export",
        "celery-worker-jobs-recovery",
    ),
    "EXPORT_EXECUTION_DATABASE_URL": ("celery-worker-export",),
    "ASSETS_CELERY_IMAGE_DATABASE_URL": (
        "celery-worker",
        "celery-worker-gpu",
        "celery-worker-cpu",
        "celery-worker-image-pyramid",
    ),
    "ASSETS_CELERY_VIDEO_DATABASE_URL": (
        "celery-worker",
        "celery-worker-gpu",
        "celery-worker-cpu",
    ),
    "NOTIFICATION_CHANNEL_DELIVERY_DATABASE_URL": ("celery-worker",),
    "NOTIFICATION_PUBLICATION_TOKEN": ("api", "celery-worker", "celery-worker-export"),
    "NOTIFICATION_PUBLISH_API_TOKEN": ("api", "celery-worker", "celery-worker-export"),
    "YOAO_MASTER_KEY": ("api",),
    "LOCAL_SESSION_BOOTSTRAP_SECRET": ("api",),
    "IDENTITY_RECOVERY_MAIL_KEY": ("api",),
    "IDENTITY_RUNTIME_RECOVERY_MAIL_KEY": ("api",),
    "MEDIA_PROBE_TOKEN": ("api", "celery-worker", "media-probe"),
    "GPU_LIFECYCLE_SIGNING_KEYS_FILE": (
        "api",
        "celery-worker",
        "celery-worker-gpu",
        "celery-worker-gpu-control",
        "inference",
    ),
    "GPU_ARBITER_COLLECTOR_DATABASE_URL": ("celery-worker-gpu-control", "inference"),
    "PLUGIN_CATALOG_GITHUB_TOKEN": ("api",),
    "PLUGIN_DEPLOY_OPERATIONS_DIR": ("api", "plugin-deployer"),
    "PLUGIN_DEPLOYER_STATE_ROOT": ("plugin-deployer",),
    "PLUGIN_DEPLOYER_NODE_CREDENTIAL_FILE": ("plugin-deployer",),
    "PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS": ("plugin-deployer",),
    "PLUGIN_CONTROL_API_URL": (
        "celery-worker",
        "celery-worker-gpu",
        "celery-worker-cpu",
    ),
}


def _env_names(key: str) -> tuple[str, ...]:
    if (
        key.endswith(("_FILE", "_DIR", "_ROOT", "_ROOTS"))
        or key == "PLUGIN_CONTROL_API_URL"
    ):
        return (key,)
    return (key, f"{key}_FILE")


PRIVILEGED_ENV_KEYS: frozenset[str] = frozenset(
    name for key in PRIVILEGED_ENV_GRANTS for name in _env_names(key)
)


def service_privileged_env_keys(service_name: str) -> frozenset[str]:
    return frozenset(
        name
        for key, services in PRIVILEGED_ENV_GRANTS.items()
        if service_name in services
        for name in _env_names(key)
    )


def service_unset_env_keys(service_name: str) -> tuple[str, ...]:
    return tuple(
        sorted(PRIVILEGED_ENV_KEYS - service_privileged_env_keys(service_name))
    )


@dataclass(frozen=True)
class StandaloneServiceSpec:
    service_name: str
    argv_prefix: tuple[str, ...]
    passes_cli_bind: bool
    host_env: str | None
    port_env: str | None
    client_url_envs: tuple[str, ...]


STANDALONE_SERVICE_SPECS: dict[str, StandaloneServiceSpec] = {
    "storage-gateway": StandaloneServiceSpec(
        service_name="storage-gateway",
        argv_prefix=("-m", "yoao_storage_gateway_runtime"),
        passes_cli_bind=False,
        host_env="ASSETS_SOURCE_HOST",
        port_env="ASSETS_SOURCE_PORT",
        client_url_envs=("ASSETS_SOURCE_URL",),
    ),
    "inference": StandaloneServiceSpec(
        service_name="inference",
        argv_prefix=("-m", "yoao_inference"),
        passes_cli_bind=False,
        host_env="INFERENCE_HOST",
        port_env="INFERENCE_PORT",
        client_url_envs=(
            "INFERENCE_PIPELINES_URL",
            "INFERENCE_BACKEND_PROBE_URL",
            "INFERENCE_HEALTH_OBSERVATION_URL",
            "INFERENCE_REGISTRY_INGRESS_URL",
            "INFERENCE_ROUTING_URL",
            "INFERENCE_MODEL_EXECUTION_URL",
            "INFERENCE_BACKEND_CONTROL_URL",
            "INFERENCE_GPU_URL",
        ),
    ),
    "media-probe": StandaloneServiceSpec(
        service_name="media-probe",
        argv_prefix=("-m", "uvicorn", "yoao_media_probe.app:create_app", "--factory"),
        passes_cli_bind=True,
        host_env=None,
        port_env=None,
        client_url_envs=("MEDIA_PROBE_URL",),
    ),
    "media": StandaloneServiceSpec(
        service_name="media",
        argv_prefix=("-m", "yoao_media_runtime"),
        passes_cli_bind=False,
        host_env="ASSETS_MEDIA_HOST",
        port_env="ASSETS_MEDIA_PORT",
        client_url_envs=("ASSETS_MEDIA_URL",),
    ),
    "mask-store": StandaloneServiceSpec(
        service_name="mask-store",
        argv_prefix=("-m", "yoao_mask_store_runtime"),
        passes_cli_bind=False,
        host_env="MASK_CONTENT_HOST",
        port_env="MASK_CONTENT_PORT",
        client_url_envs=("ASSETS_MASK_CONTENT_URL",),
    ),
}


@dataclass(frozen=True)
class WorkerGroupSpec:
    service_name: str
    queues: tuple[str, ...]
    default_concurrency: int
    compact_concurrency: int
    prefetch_multiplier: int | None
    max_memory_per_child_kb: int | None
    isolated_reason: str

    @property
    def dedicated_credentials(self) -> tuple[str, ...]:
        baseline = service_privileged_env_keys("celery-beat")
        return tuple(sorted(service_privileged_env_keys(self.service_name) - baseline))


RUNTIME_WORKER_GROUPS: tuple[WorkerGroupSpec, ...] = (
    WorkerGroupSpec(
        service_name="celery-worker",
        queues=("default", "media", "cleanup", "audit"),
        default_concurrency=4,
        compact_concurrency=2,
        prefetch_multiplier=None,
        max_memory_per_child_kb=None,
        isolated_reason="General background, media, cleanup, audit, and notification sweep lane.",
    ),
    WorkerGroupSpec(
        service_name="celery-worker-maintenance",
        queues=("maintenance",),
        default_concurrency=1,
        compact_concurrency=1,
        prefetch_multiplier=1,
        max_memory_per_child_kb=None,
        isolated_reason="Database maintenance, partitions, and Insights refresh privilege boundary.",
    ),
    WorkerGroupSpec(
        service_name="celery-worker-gpu",
        queues=("ml", "gpu"),
        default_concurrency=1,
        compact_concurrency=1,
        prefetch_multiplier=None,
        max_memory_per_child_kb=None,
        isolated_reason="Low-concurrency GPU preannotation and video tracking lane.",
    ),
    WorkerGroupSpec(
        service_name="celery-worker-cpu",
        queues=("ml.cpu",),
        default_concurrency=4,
        compact_concurrency=2,
        prefetch_multiplier=None,
        max_memory_per_child_kb=None,
        isolated_reason="CPU-bound ML inference and active-learning lane.",
    ),
    WorkerGroupSpec(
        service_name="celery-worker-export",
        queues=("export",),
        default_concurrency=2,
        compact_concurrency=1,
        prefetch_multiplier=None,
        max_memory_per_child_kb=None,
        isolated_reason="Dedicated export execution-control LOGIN and format export boundary.",
    ),
    WorkerGroupSpec(
        service_name="celery-worker-image-pyramid",
        queues=("image-pyramid",),
        default_concurrency=1,
        compact_concurrency=1,
        prefetch_multiplier=1,
        max_memory_per_child_kb=1572864,
        isolated_reason="Memory-capped libvips tile pyramid generation lane.",
    ),
    WorkerGroupSpec(
        service_name="celery-worker-gpu-control",
        queues=("gpu.control",),
        default_concurrency=1,
        compact_concurrency=1,
        prefetch_multiplier=1,
        max_memory_per_child_kb=None,
        isolated_reason="Low-latency GPU arbiter control and repair lane.",
    ),
    WorkerGroupSpec(
        service_name="celery-worker-jobs-recovery",
        queues=("jobs.recovery",),
        default_concurrency=1,
        compact_concurrency=1,
        prefetch_multiplier=1,
        max_memory_per_child_kb=None,
        isolated_reason="Dedicated claim + publication LOGIN recovery consumer.",
    ),
)


def _merge_no_proxy(existing: str, hosts: tuple[str, ...]) -> str:
    merged: list[str] = [item.strip() for item in existing.split(",") if item.strip()]
    for host in hosts:
        cleaned = host.strip()
        if cleaned and cleaned not in merged:
            merged.append(cleaned)
    return ",".join(merged)


def build_manifest_service_env(
    service_name: str,
    base_env: Mapping[str, str],
    *,
    runtime_config: Any = None,
    launch_id: str | None = None,
) -> dict[str, str]:
    env = dict(base_env)
    if runtime_config is not None:
        if service_name == "plugin-deployer":
            env["YOAO_RUNTIME_CONFIG"] = str(runtime_config.path)
        env["YOAO_PYTHON_BIN"] = str(runtime_config.python)
        if runtime_config.uv is not None:
            env["YOAO_UV_BIN"] = str(runtime_config.uv)
        if runtime_config.ffmpeg is not None:
            env["YOAO_FFMPEG_BIN"] = str(runtime_config.ffmpeg)
        if runtime_config.ffprobe is not None:
            env["YOAO_FFPROBE_BIN"] = str(runtime_config.ffprobe)

        shim_dir = str(runtime_config.tool_shim_dir)
        existing_path = env.get("PATH", "")
        path_parts = [p for p in existing_path.split(os.pathsep) if p and p != shim_dir]
        env["PATH"] = os.pathsep.join([shim_dir, *path_parts])

        if runtime_config.python_paths:
            py_parts = [str(p) for p in runtime_config.python_paths]
            for item in env.get("PYTHONPATH", "").split(os.pathsep):
                if item and item not in py_parts:
                    py_parts.append(item)
            env["PYTHONPATH"] = os.pathsep.join(py_parts)

        paths = YoaoPaths(runtime_config.data_dir)
        env.setdefault("DUCKDB_PATH", str(paths.duckdb_file))
        env.setdefault(
            "ML_BACKEND_OPERATIONS_DIR",
            str(paths.backend_manager_ops_dir),
        )
        env["PLUGIN_DEPLOY_OPERATIONS_DIR"] = str(paths.plugin_deployer_ops_dir)
        env["PLUGIN_CONTROL_API_URL"] = runtime_config.api_url
        env["PLUGIN_DEPLOYER_STATE_ROOT"] = str(runtime_config.runner_state_root)
        env["PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS"] = str(
            runtime_config.runner_package_root
        )
        if sys.platform == "darwin" and service_name not in {"api", "plugin-deployer"}:
            worker_cache = runtime_config.cache_dir / service_name
            worker_tmp = runtime_config.tmp_dir / service_name
            env["XDG_CACHE_HOME"] = str(worker_cache)
            env["YOAO_CACHE_DIR"] = str(worker_cache)
            env["PYTHONPYCACHEPREFIX"] = str(worker_cache / "pycache")
            env["PLUGIN_CATALOG_CACHE_DIR"] = str(worker_cache / "plugin-catalog")
            env["UV_CACHE_DIR"] = str(worker_cache / "uv")
            env["TMPDIR"] = str(worker_tmp)
            env["TEMP"] = str(worker_tmp)
            env["TMP"] = str(worker_tmp)
        else:
            env["XDG_CACHE_HOME"] = str(runtime_config.cache_dir)
            env["YOAO_CACHE_DIR"] = str(runtime_config.cache_dir)
            env.setdefault(
                "PYTHONPYCACHEPREFIX", str(runtime_config.cache_dir / "pycache")
            )
            env.setdefault(
                "PLUGIN_CATALOG_CACHE_DIR",
                str(runtime_config.cache_dir / "plugin-catalog"),
            )
            env["UV_CACHE_DIR"] = str(runtime_config.cache_dir / "uv")
            env["TMPDIR"] = str(runtime_config.tmp_dir)
            env["TEMP"] = str(runtime_config.tmp_dir)
            env["TMP"] = str(runtime_config.tmp_dir)

        deps = runtime_config.dependencies
        if deps.database_url:
            env["DATABASE_URL"] = deps.database_url
        if deps.redis_url:
            env["REDIS_URL"] = deps.redis_url
        if deps.s3_endpoint:
            env["S3_ENDPOINT"] = deps.s3_endpoint
        for env_key, endpoint_val in deps.extra_endpoints.items():
            if endpoint_val:
                env[env_key] = endpoint_val

        env["PLUGIN_DEPLOYER_API_URL"] = runtime_config.api_url
        env["PLUGIN_DEPLOYER_ENDPOINT_HOST"] = runtime_config.connect_host
        env["PLUGIN_DEPLOYER_ALLOWED_PORTS"] = runtime_config.runner_allowed_ports
        bypass_hosts = ["127.0.0.1", "localhost", "::1", runtime_config.connect_host]
        if runtime_config.bind_host not in {"0.0.0.0", "::"}:
            bypass_hosts.append(runtime_config.bind_host)
        if ":" in runtime_config.connect_host:
            bypass_hosts.append(f"[{runtime_config.connect_host}]")
        no_proxy_val = _merge_no_proxy(
            env.get("NO_PROXY") or env.get("no_proxy", ""),
            tuple(bypass_hosts),
        )
        env["NO_PROXY"] = no_proxy_val
        env["no_proxy"] = no_proxy_val

        for svc_name in runtime_config.services:
            spec = STANDALONE_SERVICE_SPECS.get(svc_name)
            if spec is None or svc_name not in runtime_config.ports:
                continue
            if spec.host_env:
                env[spec.host_env] = runtime_config.bind_host
            if spec.port_env:
                env[spec.port_env] = str(runtime_config.ports[svc_name])
            svc_url = runtime_config.url_for(svc_name)
            for url_key in spec.client_url_envs:
                if url_key not in deps.extra_endpoints:
                    env[url_key] = svc_url

    allowed = service_privileged_env_keys(service_name)
    for key in tuple(env):
        name = key.upper()
        if (
            (name in PRIVILEGED_ENV_KEYS and (name not in allowed or key != name))
            or (
                name.startswith("YOAO_")
                and (key != name or name.endswith("_CREDENTIAL_FILE"))
            )
            or (name == "YOAO_RUNTIME_CONFIG" and service_name != "plugin-deployer")
            or (
                service_name != "plugin-deployer"
                and name.startswith(("DOCKER_", "SSH_"))
            )
            or (
                service_name not in {"api", "plugin-deployer"}
                and name.startswith("PLUGIN_DEPLOYER_")
            )
        ):
            del env[key]
    if runtime_config is not None:
        env["YOAO_DATA_DIR"] = str(runtime_config.data_dir)
        for key, (relative_path, _) in ROLE_CREDENTIALS.items():
            if key in allowed:
                env[key] = str(runtime_config.derived_capabilities_dir / relative_path)
    if service_name != "migrate":
        env["ALEMBIC_AUTO_UPGRADE"] = "false"
    env["YOAO_DISABLE_DOTENV"] = "1"
    env.pop("E2E_SEED_ENABLED", None)
    if sys.platform == "darwin":
        dyld_fallback = env.get("DYLD_FALLBACK_LIBRARY_PATH", "").strip()
        if dyld_fallback:
            env["YOAO_DYLD_FALLBACK_LIBRARY_PATH"] = dyld_fallback
    env["YOAO_SUPERVISOR_SERVICE"] = service_name
    if launch_id:
        env["YOAO_SUPERVISOR_LAUNCH_ID"] = launch_id
    return env


def verify_queue_route_coverage(queue_routes_path: Path) -> dict[str, object]:
    payload = json.loads(queue_routes_path.read_text(encoding="utf-8"))
    routed_queues = {
        str(spec["queue"])
        for spec in payload.get("task_routes", {}).values()
        if isinstance(spec, dict) and spec.get("queue")
    }
    routed_queues.add(str(payload.get("task_default_queue", "default")))
    subscribed_queues = {
        queue for group in RUNTIME_WORKER_GROUPS for queue in group.queues
    }
    uncovered = sorted(routed_queues - subscribed_queues)
    return {
        "ok": len(uncovered) == 0,
        "routed_queues": sorted(routed_queues),
        "subscribed_queues": sorted(subscribed_queues),
        "uncovered_queues": uncovered,
        "worker_group_count": len(RUNTIME_WORKER_GROUPS),
    }


def export_subscription_and_privilege_plan(
    queue_routes_path: Path,
    *,
    settings_obj: Any = None,
    edition: str | None = None,
) -> dict[str, object]:
    payload = json.loads(queue_routes_path.read_text(encoding="utf-8"))
    task_routes = payload.get("task_routes", {})
    default_queue = str(payload.get("task_default_queue", "default"))
    routed_queues = {
        str(spec["queue"])
        for spec in task_routes.values()
        if isinstance(spec, dict) and spec.get("queue")
    }
    routed_queues.add(default_queue)
    worker_queues = {
        group.service_name: list(group.queues) for group in RUNTIME_WORKER_GROUPS
    }
    subscribed_queues = {
        queue for group in RUNTIME_WORKER_GROUPS for queue in group.queues
    }
    uncovered_queues = sorted(routed_queues - subscribed_queues)

    beat_schedule_summary: dict[str, dict[str, str]] = {}
    beat_queues: set[str] = set()
    try:
        from app.assembly.builders import build_beat_schedule

        effective_settings = settings_obj
        if effective_settings is None:
            from types import SimpleNamespace

            from app.config import settings as default_settings

            if edition is not None and edition != getattr(
                default_settings, "yoao_edition", "team"
            ):
                attrs = {
                    field_name: getattr(default_settings, field_name)
                    for field_name in type(default_settings).model_fields
                }
                attrs["yoao_edition"] = edition
                effective_settings = SimpleNamespace(**attrs)
            else:
                effective_settings = default_settings
        raw_schedule = build_beat_schedule(effective_settings)
        for name, entry in sorted(raw_schedule.items()):
            task_name = str(entry.get("task", ""))
            options = entry.get("options") or {}
            explicit_q = options.get("queue") if isinstance(options, Mapping) else None
            route_entry = task_routes.get(task_name)
            routed_q = (
                route_entry.get("queue") if isinstance(route_entry, Mapping) else None
            )
            queue_name = str(explicit_q or routed_q or default_queue)
            beat_schedule_summary[name] = {"task": task_name, "queue": queue_name}
            beat_queues.add(queue_name)
    except Exception:
        beat_schedule_summary = {}
        beat_queues = set()

    beat_uncovered_queues = sorted(beat_queues - subscribed_queues)
    allowed_services = sorted(
        {
            "api",
            "celery-beat",
            "plugin-deployer",
            *(g.service_name for g in RUNTIME_WORKER_GROUPS),
            *STANDALONE_SERVICE_SPECS.keys(),
        }
    )
    service_allowed_env = {
        svc: sorted(service_privileged_env_keys(svc)) for svc in allowed_services
    }
    restricted_db_roles = {
        svc: sorted(
            key
            for key in service_privileged_env_keys(svc)
            if key.endswith(("_DATABASE_URL", "_DATABASE_URL_FILE"))
        )
        for svc in allowed_services
    }
    role_credentials = {
        env_var: {"relative_path": rel, "services": list(svcs)}
        for env_var, (rel, svcs) in sorted(ROLE_CREDENTIALS.items())
    }
    return {
        "ok": len(uncovered_queues) == 0 and len(beat_uncovered_queues) == 0,
        "edition": edition
        or (getattr(settings_obj, "yoao_edition", None) if settings_obj else None),
        "worker_group_count": len(RUNTIME_WORKER_GROUPS),
        "worker_queues": worker_queues,
        "routed_queues": sorted(routed_queues),
        "subscribed_queues": sorted(subscribed_queues),
        "uncovered_queues": uncovered_queues,
        "beat_schedule": beat_schedule_summary,
        "beat_uncovered_queues": beat_uncovered_queues,
        "privilege_manifest": {
            "allowed_services": allowed_services,
            "privileged_env_keys": sorted(PRIVILEGED_ENV_KEYS),
            "service_allowed_env": service_allowed_env,
        },
        "restricted_db_roles": restricted_db_roles,
        "role_credentials": role_credentials,
    }
