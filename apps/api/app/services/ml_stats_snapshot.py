"""Project one endpoint's observed health into the administrator stats stream."""

from __future__ import annotations

import json
import logging
import re
from functools import lru_cache
from typing import Any
from uuid import UUID

from yoao_inference.gpu.resource import validate_physical_device_token
from yoao_inference.gpu.settings import parse_gpu_resources
from yoao.contracts.inference.backend_control import BackendStatsSnapshot

log = logging.getLogger(__name__)
_STATS_KEYS = (
    "gpu_info",
    "host",
    "cache",
    "model_version",
    "loaded",
    "idle_unload_seconds",
    "last_request_age_seconds",
    "pool",
    "video_pool",
    "compute",
    "residency",
)


@lru_cache(maxsize=1)
def stats_node_index(
    resources_json: str, backend_nodes_json: str
) -> dict[str, set[str]]:
    """Index registry UUIDs and observed GPU-/MIG- tokens, never device indices."""
    resources, errors = parse_gpu_resources(resources_json)
    if errors:
        log.warning("Cannot identify stats nodes: invalid GPU_ARBITER_RESOURCES_JSON")
        return {}
    nodes: dict[str, set[str]] = {}
    for resource in resources.values():
        token = resource.physical_device_token
        if token.startswith(("GPU-", "MIG-")):
            nodes.setdefault(token.lower(), set()).add(resource.node_id)
    try:
        pairs = json.loads(backend_nodes_json.strip() or "{}", object_pairs_hook=tuple)
        if not isinstance(pairs, tuple):
            raise ValueError("expected a JSON object")
        for backend_id, node_id in pairs:
            if not isinstance(node_id, str) or not re.fullmatch(
                r"[^\s/,]{1,255}", node_id
            ):
                raise ValueError("invalid node ID")
            nodes.setdefault(str(UUID(backend_id)), set()).add(node_id)
    except ValueError as exc:
        log.warning(
            "Cannot identify stats nodes: invalid ML_STATS_BACKEND_NODES_JSON: %s", exc
        )
        return {}
    return nodes


def _observed_uuid(value: object, selector: str | None) -> str | None:
    if not isinstance(value, str) or not value.startswith(("GPU-", "MIG-")):
        return None
    if selector is not None and value.lower() == selector:
        return None
    try:
        return validate_physical_device_token(value)
    except ValueError:
        return None


def _project_gpu(gpu: dict[str, Any]) -> bool:
    """Keep measured UUIDs; board temperature and power are not slice metrics."""
    raw_total = gpu.get("total_memory_mb")
    if (
        gpu.get("memory_total_mb") is None
        and isinstance(raw_total, (int, float))
        and not isinstance(raw_total, bool)
    ):
        gpu["memory_total_mb"] = raw_total
    raw_device = gpu.pop("device_uuid", None)
    raw_mig = gpu.pop("mig_uuid", None)
    selector = gpu.get("physical_device_token")
    slice_report = raw_mig is not None or any(
        isinstance(value, str) and value.startswith("MIG-")
        for value in (raw_device, selector)
    )
    if slice_report:
        gpu.pop("gpu_power_watts", None)
        gpu.pop("gpu_temperature_celsius", None)

    source = gpu.get("uuid_source")
    if source not in (None, "observed"):
        gpu.pop("uuid_source")
        return False
    legacy_selector = (
        selector.lower() if source is None and isinstance(selector, str) else None
    )
    device = _observed_uuid(raw_device, legacy_selector)
    mig = _observed_uuid(raw_mig, legacy_selector)
    if mig and not mig.startswith("MIG-"):
        return True
    if device and device.startswith("MIG-"):
        if mig and mig.lower() != device.lower():
            return True
        mig, device = device, None
    if slice_report and not mig:
        return False
    if device and mig and mig.startswith("MIG-GPU-") and "/" in mig:
        parent = mig.removeprefix("MIG-").partition("/")[0]
        if parent.lower() != device.lower():
            return True
    if device:
        gpu["device_uuid"] = device
    if mig:
        gpu["mig_uuid"] = mig
    return False


def stats_payload(
    snapshot: BackendStatsSnapshot, node_index: dict[str, set[str]]
) -> dict[str, Any]:
    payload = snapshot.model_dump(mode="json")
    meta = payload.pop("meta")
    if meta:
        payload.update((key, meta[key]) for key in _STATS_KEYS if key in meta)
    gpu = payload.get("gpu_info")
    payload["node_id"] = None
    if isinstance(gpu, dict) and _project_gpu(gpu):
        payload["node_identity_conflict"] = True
        return payload
    if not node_index:
        return payload
    nodes = set(node_index.get(payload["backend_id"], ()))
    for binding in payload["bindings"]:
        nodes.update(node_index.get(binding["backend_id"], ()))
    if isinstance(gpu, dict):
        for key in ("device_uuid", "mig_uuid"):
            if token := gpu.get(key):
                nodes.update(node_index.get(token.lower(), ()))
    if len(nodes) > 1:
        payload["node_identity_conflict"] = True
    elif nodes:
        payload["node_id"] = nodes.pop()
    return payload
