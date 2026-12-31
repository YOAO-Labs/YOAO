"""平台已知 backend 实例的能力清单 (与项目级注册解耦).

「协议能力目录」需要回答两个问题:
1. 「平台支持哪些 AI 标注能力?」 → 协议层 (capability_registry.py + /protocol 端点)。
2. 「现在跑着哪些 model 可用?」 → 实例层 (本模块 + /instances 端点)。

只展示已激活的推理插件，优先读取能力快照，缺失时按注册 ID 探测 /setup。

输出字段裁剪: 只暴露 backend_id / state / source / display_name / infra / models[], 不暴露 url /
gpu_info / cache / pool 等运维敏感信息, 让普通用户安全消费。
"""

from __future__ import annotations

import logging

from yoao_inference import extract_capabilities
from yoao.contracts.inference.topology import to_record
from sqlalchemy.ext.asyncio import AsyncSession

from app.services.inference_backend_control import (
    BackendControlOperationContextFactory,
    BackendControlService,
)
from app.services.inference_limits import capability_limits_from_settings
from app.services.inference_topology_data import InferenceTopologyData
from app.services.inference_project_availability import is_plugin_service_approved

logger = logging.getLogger(__name__)


def _shape_models(caps: dict | None) -> list[dict]:
    """从 extract_capabilities 返回值取 models[], 字段裁剪到能力相关。

    透传 supported_variants、variant_combinations 和 model_family，
    支撑前端模型市场列表按主 variant 轴展开「具体模型」行 (yolo 的 series×size
    受 MODEL_MATRIX 约束, 必须用 variant_combinations 严格列举合法组合)。
    """
    if not caps:
        return []
    out: list[dict] = []
    for m in caps.get("models") or []:
        if not isinstance(m, dict):
            continue
        out.append(
            {
                "id": m.get("id", ""),
                "display_name": m.get("display_name") or m.get("id", ""),
                "task": m.get("task", "unknown"),
                "model_family": m.get("model_family"),
                "infra": m.get("infra"),
                "is_interactive": bool(m.get("is_interactive")),
                "supported_prompts": list(m.get("supported_prompts") or []),
                "supported_inputs": list(m.get("supported_inputs") or []),
                "default_input_type": m.get("default_input_type"),
                "resource_profile": dict(m.get("resource_profile") or {}),
                "supported_geometric_outputs": list(
                    m.get("supported_geometric_outputs") or []
                ),
                "supported_trackers": list(m.get("supported_trackers") or []),
                "text_driven_trackers": list(m.get("text_driven_trackers") or []),
                "max_window_frames": m.get("max_window_frames"),
                "output_attribute_types": list(m.get("output_attribute_types") or []),
                "output_attribute_schema": list(m.get("output_attribute_schema") or []),
                "classes": list(m.get("classes") or []),
                "modality": m.get("modality"),
                "supported_variants": list(m.get("supported_variants") or []),
                "variant_combinations": list(m.get("variant_combinations") or []),
                "variants_shared_across_tasks": bool(
                    m.get("variants_shared_across_tasks", False)
                ),
                "default_variants": dict(m.get("default_variants") or {}),
                "composition": m.get("composition") or "atom",
            }
        )
    return out


async def load_capability_instances(
    db: AsyncSession,
    *,
    operation_context_factory: BackendControlOperationContextFactory,
) -> list[dict]:
    """Build the public capability catalog from sanitized facts and owner setup."""
    control = BackendControlService(
        db, operation_context_factory=operation_context_factory
    )
    backends = await InferenceTopologyData(db).registry_catalog()
    if not backends:
        return []

    instances: list[dict] = []
    for backend in backends:
        if backend.state == "disconnected" or not is_plugin_service_approved(
            backend.extra_params, error_message=backend.error_message
        ):
            continue
        health_meta = to_record(backend.health_meta)
        caps = (
            health_meta.get("capabilities") if isinstance(health_meta, dict) else None
        )
        if not _shape_models(caps):
            setup_result = await control.setup(backend.id)
            setup = setup_result.setup
            caps = (
                extract_capabilities(setup, limits=capability_limits_from_settings())
                if setup
                else None
            )
        models = _shape_models(caps)
        if not models:
            logger.debug(
                "instances: skip backend %s (no models in snapshot or live probe)",
                backend.name,
            )
            continue
        instances.append(
            {
                "backend_id": str(backend.id),
                "state": backend.state,
                "source": backend.source,
                "name": backend.name,
                "infra": (caps or {}).get("infra") or "unknown",
                "warmup_endpoint": bool((caps or {}).get("warmup_endpoint", False)),
                "models": models,
                "tracker_options": (caps or {}).get("tracker_options", []),
            }
        )
    return instances
