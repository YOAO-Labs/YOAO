from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
from typing import Literal

DeployStack = Literal["dev", "prod", "lan-prod", "bare-metal"]


@dataclass(frozen=True)
class WorkerGroupSpec:
    service_name: str
    queues: tuple[str, ...]
    default_concurrency: int
    compact_concurrency: int
    prefetch_multiplier: int | None
    max_memory_per_child_kb: int | None
    dedicated_credentials: tuple[str, ...]
    isolated_reason: str


@dataclass(frozen=True)
class StackInventorySpec:
    stack: DeployStack
    compose_files: tuple[str, ...]
    resident_services: tuple[str, ...]
    external_dependencies: tuple[str, ...]
    optional_overlays: tuple[str, ...]


RUNTIME_WORKER_GROUPS: tuple[WorkerGroupSpec, ...] = (
    WorkerGroupSpec(
        service_name="celery-worker",
        queues=("default", "media", "cleanup", "audit"),
        default_concurrency=4,
        compact_concurrency=2,
        prefetch_multiplier=None,
        max_memory_per_child_kb=None,
        dedicated_credentials=(
            "FORMAT_ADAPTER_ENCRYPTION_KEY_FILE",
            "NOTIFICATION_CHANNEL_ENCRYPTION_KEY_FILE",
            "INFERENCE_PLUGIN_ENCRYPTION_KEY_FILE",
            "JOBS_PUBLICATION_DATABASE_URL_FILE",
        ),
        isolated_reason="General background, media, cleanup, audit, and notification sweep lane.",
    ),
    WorkerGroupSpec(
        service_name="celery-worker-maintenance",
        queues=("maintenance",),
        default_concurrency=1,
        compact_concurrency=1,
        prefetch_multiplier=1,
        max_memory_per_child_kb=None,
        dedicated_credentials=("INSIGHTS_REFRESH_DATABASE_URL_FILE",),
        isolated_reason="Database maintenance, partitions, and Insights refresh privilege boundary.",
    ),
    WorkerGroupSpec(
        service_name="celery-worker-gpu",
        queues=("ml", "gpu"),
        default_concurrency=1,
        compact_concurrency=1,
        prefetch_multiplier=None,
        max_memory_per_child_kb=None,
        dedicated_credentials=(
            "INFERENCE_PLUGIN_ENCRYPTION_KEY_FILE",
            "JOBS_PUBLICATION_DATABASE_URL_FILE",
        ),
        isolated_reason="Low-concurrency GPU preannotation and video tracking lane.",
    ),
    WorkerGroupSpec(
        service_name="celery-worker-cpu",
        queues=("ml.cpu",),
        default_concurrency=4,
        compact_concurrency=2,
        prefetch_multiplier=None,
        max_memory_per_child_kb=None,
        dedicated_credentials=(
            "INFERENCE_PLUGIN_ENCRYPTION_KEY_FILE",
            "JOBS_PUBLICATION_DATABASE_URL_FILE",
        ),
        isolated_reason="CPU-bound ML inference and active-learning lane.",
    ),
    WorkerGroupSpec(
        service_name="celery-worker-export",
        queues=("export",),
        default_concurrency=2,
        compact_concurrency=1,
        prefetch_multiplier=None,
        max_memory_per_child_kb=None,
        dedicated_credentials=(
            "EXPORT_EXECUTION_DATABASE_URL_FILE",
            "FORMAT_ADAPTER_ENCRYPTION_KEY_FILE",
            "JOBS_PUBLICATION_DATABASE_URL_FILE",
        ),
        isolated_reason="Dedicated export execution-control LOGIN and format export boundary.",
    ),
    WorkerGroupSpec(
        service_name="celery-worker-image-pyramid",
        queues=("image-pyramid",),
        default_concurrency=1,
        compact_concurrency=1,
        prefetch_multiplier=1,
        max_memory_per_child_kb=1572864,
        dedicated_credentials=("ASSETS_CELERY_IMAGE_DATABASE_URL_FILE",),
        isolated_reason="Memory-capped libvips tile pyramid generation lane.",
    ),
    WorkerGroupSpec(
        service_name="celery-worker-gpu-control",
        queues=("gpu.control",),
        default_concurrency=1,
        compact_concurrency=1,
        prefetch_multiplier=1,
        max_memory_per_child_kb=None,
        dedicated_credentials=(
            "GPU_LIFECYCLE_SIGNING_KEYS_FILE",
            "GPU_ARBITER_COLLECTOR_DATABASE_URL_FILE",
            "INFERENCE_PLUGIN_ENCRYPTION_KEY_FILE",
        ),
        isolated_reason="Low-latency GPU arbiter control and repair lane.",
    ),
    WorkerGroupSpec(
        service_name="celery-worker-jobs-recovery",
        queues=("jobs.recovery",),
        default_concurrency=1,
        compact_concurrency=1,
        prefetch_multiplier=1,
        max_memory_per_child_kb=None,
        dedicated_credentials=(
            "JOBS_DISPATCH_DATABASE_URL_FILE",
            "JOBS_PUBLICATION_DATABASE_URL_FILE",
        ),
        isolated_reason="Dedicated claim + publication LOGIN recovery consumer.",
    ),
)

_WORKER_SERVICES = tuple(group.service_name for group in RUNTIME_WORKER_GROUPS)

STACK_INVENTORIES: dict[DeployStack, StackInventorySpec] = {
    "dev": StackInventorySpec(
        stack="dev",
        compose_files=("docker-compose.yml",),
        resident_services=(
            "postgres",
            "redis",
            "minio",
            "mailpit",
            "celery-beat",
            *_WORKER_SERVICES,
        ),
        external_dependencies=(),
        optional_overlays=(
            "infra/compose/docker-compose.compact.yml",
            "infra/compose/docker-compose.inference.yml",
            "infra/compose/docker-compose.training.yml",
        ),
    ),
    "prod": StackInventorySpec(
        stack="prod",
        compose_files=("docker-compose.yml", "docker-compose.prod.yml"),
        resident_services=(
            "postgres",
            "redis",
            "minio",
            "api",
            "web",
            "celery-beat",
            *_WORKER_SERVICES,
        ),
        external_dependencies=(),
        optional_overlays=(
            "infra/compose/docker-compose.compact.yml",
            "infra/compose/docker-compose.inference.yml",
            "infra/compose/docker-compose.training.yml",
        ),
    ),
    "lan-prod": StackInventorySpec(
        stack="lan-prod",
        compose_files=("docker-compose.lan-prod.yml",),
        resident_services=(
            "api",
            "web",
            "gateway",
            "redis-production",
            "celery-beat",
            *_WORKER_SERVICES,
        ),
        external_dependencies=("postgresql", "object_storage"),
        optional_overlays=(
            "infra/compose/docker-compose.compact.yml",
            "infra/compose/docker-compose.inference.yml",
            "infra/compose/docker-compose.training.yml",
        ),
    ),
    "bare-metal": StackInventorySpec(
        stack="bare-metal",
        compose_files=(),
        resident_services=(
            "api",
            "web-gateway",
            "celery-beat",
            *_WORKER_SERVICES,
        ),
        external_dependencies=("postgresql", "redis", "object_storage"),
        optional_overlays=(),
    ),
}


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
