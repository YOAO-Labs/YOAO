from __future__ import annotations

from collections.abc import Mapping
from typing import Any, Literal
import uuid

from yoao.contracts.inference.plugin import (
    PluginInstallation,
    plugin_is_active,
    plugin_is_update_candidate,
)

from app.config import settings

Edition = Literal["team", "personal"]

_IMAGE_INPUTS = {"full_image", "image", "crop", "patch", "roi", "tile"}
_VIDEO_INPUTS = {"video", "video_frame", "video_clip", "frame", "frame_sequence"}
_POINT_CLOUD_INPUTS = {"point_cloud", "pointcloud", "lidar", "3d", "pcd"}
_IMAGE_TASKS = {
    "detect",
    "detection",
    "segment",
    "segmentation",
    "classify",
    "classification",
    "ocr",
    "pose",
    "keypoint",
    "obb",
    "polygon",
    "mask",
    "tracking",
    "video_tracking",
    "interactive_seg",
    "doc_layout",
}
_POINT_CLOUD_TASKS = {
    "3d_detect",
    "3d_detection",
    "3d_segment",
    "3d_segmentation",
    "point_cloud_detect",
    "point_cloud_segment",
    "lidar_detect",
    "cuboid",
}


def current_edition() -> Edition:
    value = (getattr(settings, "yoao_edition", "team") or "team").strip().lower()
    return "personal" if value == "personal" else "team"


def is_personal_edition() -> bool:
    return current_edition() == "personal"


def _plugin_meta(extra_params: Mapping[str, Any] | None) -> Mapping[str, Any] | None:
    if not isinstance(extra_params, Mapping):
        return None
    plugin = extra_params.get("plugin")
    return plugin if isinstance(plugin, Mapping) else None


def plugin_status(extra_params: Mapping[str, Any] | None) -> str | None:
    plugin = _plugin_meta(extra_params)
    if plugin is None:
        return None
    status = plugin.get("status")
    return (
        str(status).strip().lower()
        if isinstance(status, str) and status.strip()
        else None
    )


def is_plugin_service_approved(
    extra_params: Mapping[str, Any] | None,
    *,
    error_message: str | None = None,
    parsed_installation: PluginInstallation | None = None,
) -> bool:
    if (error_message or "").strip() == "w2_cutover_needs_reauth":
        return False
    if plugin_is_update_candidate(extra_params):
        return False
    if parsed_installation is not None:
        return parsed_installation.status == "active"
    return plugin_is_active(extra_params)


def _extract_models(
    *,
    health_meta: Mapping[str, Any] | None = None,
    extra_params: Mapping[str, Any] | None = None,
    manifest_models: list[Mapping[str, Any]]
    | tuple[Mapping[str, Any], ...]
    | None = None,
) -> list[Mapping[str, Any]]:
    if manifest_models:
        return [m for m in manifest_models if isinstance(m, Mapping)]
    if isinstance(health_meta, Mapping):
        caps = health_meta.get("capabilities")
        if isinstance(caps, Mapping) and isinstance(caps.get("models"), (list, tuple)):
            models = [m for m in caps["models"] if isinstance(m, Mapping)]
            if models:
                return models
    plugin = _plugin_meta(extra_params)
    if isinstance(plugin, Mapping):
        manifest = plugin.get("manifest")
        if isinstance(manifest, Mapping) and isinstance(
            manifest.get("models"), (list, tuple)
        ):
            models = [m for m in manifest["models"] if isinstance(m, Mapping)]
            if models:
                return models
    return []


def _normalize_modality_token(token: str) -> set[str]:
    norm = token.strip().lower()
    if norm in {"image", "images", "2d"} or norm in _IMAGE_INPUTS:
        return {"image", "video"}
    if norm in {"video", "videos"} or norm in _VIDEO_INPUTS:
        return {"video"}
    if norm in _POINT_CLOUD_INPUTS:
        return {"point_cloud"}
    return set()


def _model_modalities(model: Mapping[str, Any]) -> set[str]:
    modalities: set[str] = set()
    raw_inputs = model.get("supported_inputs")
    if isinstance(raw_inputs, (list, tuple)):
        for item in raw_inputs:
            if not isinstance(item, str):
                continue
            token = item.strip().lower()
            if token in _IMAGE_INPUTS:
                modalities.update({"image", "video"})
            elif token in _VIDEO_INPUTS:
                modalities.add("video")
            elif token in _POINT_CLOUD_INPUTS:
                modalities.add("point_cloud")
    if not modalities:
        raw_modality = model.get("modality")
        if isinstance(raw_modality, str) and raw_modality.strip():
            modalities.update(_normalize_modality_token(raw_modality))
    if not modalities:
        task = str(model.get("task") or "").strip().lower()
        if task in _POINT_CLOUD_TASKS or task.startswith("3d"):
            modalities.add("point_cloud")
        elif task in _IMAGE_TASKS:
            modalities.update({"image", "video"})
    return modalities


def service_compatible_with_project(
    project_data_type: str | None,
    *,
    health_meta: Mapping[str, Any] | None = None,
    extra_params: Mapping[str, Any] | None = None,
    manifest_models: list[Mapping[str, Any]] | None = None,
) -> tuple[bool, str | None]:
    normalized_type = (project_data_type or "").strip().lower()
    if not normalized_type or normalized_type in {"multimodal", "mixed"}:
        return True, None
    models = _extract_models(
        health_meta=health_meta,
        extra_params=extra_params,
        manifest_models=manifest_models,
    )
    supported: set[str] = set()
    for model in models:
        supported.update(_model_modalities(model))
    if not supported and isinstance(health_meta, Mapping):
        caps = health_meta.get("capabilities")
        if isinstance(caps, Mapping) and isinstance(
            caps.get("modalities"), (list, tuple)
        ):
            for item in caps["modalities"]:
                if isinstance(item, str) and item.strip():
                    supported.update(_normalize_modality_token(item))
    if not supported:
        return True, None
    if normalized_type in {"image", "images", "2d"}:
        if "image" in supported:
            return True, None
        return False, "当前模型服务不支持图像项目模态"
    if normalized_type in {"video", "videos"}:
        if "video" in supported or "image" in supported:
            return True, None
        return False, "当前模型服务不支持视频项目模态"
    if normalized_type in {"point_cloud", "pointcloud", "lidar", "3d"}:
        if "point_cloud" in supported:
            return True, None
        return False, "当前模型服务不支持点云项目模态"
    return True, None


ACTIVE_REMOVAL_JOB_STATUSES = frozenset({"queued", "draining", "removing", "uncertain"})


async def active_removal_installation_ids(topology: Any) -> set[uuid.UUID]:
    try:
        jobs = await topology.list_plugin_removal_jobs()
    except Exception:
        return set()
    return {
        uuid.UUID(str(job["installation_id"]))
        for job in jobs
        if job.get("status") in ACTIVE_REMOVAL_JOB_STATUSES
        and job.get("installation_id")
    }


def is_registry_available_for_project(
    *,
    edition: Edition | None = None,
    association_enabled: bool | None,
    pool_enabled: bool = True,
    traffic_state: str | None = "active",
    project_data_type: str | None = None,
    health_meta: Mapping[str, Any] | None = None,
    extra_params: Mapping[str, Any] | None = None,
    error_message: str | None = None,
    has_active_removal: bool = False,
    parsed_installation: PluginInstallation | None = None,
) -> bool:
    if has_active_removal:
        return False
    if association_enabled is False:
        return False
    if not is_plugin_service_approved(
        extra_params,
        error_message=error_message,
        parsed_installation=parsed_installation,
    ):
        return False
    if not pool_enabled:
        return False
    if traffic_state is not None and traffic_state != "active":
        return False
    compatible, _ = service_compatible_with_project(
        project_data_type,
        health_meta=health_meta,
        extra_params=extra_params,
    )
    if not compatible:
        return False
    effective_edition = current_edition() if edition is None else edition
    if effective_edition == "personal":
        return True
    return association_enabled is True
