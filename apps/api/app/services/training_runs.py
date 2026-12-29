"""One durable training state machine, projected into transient AsyncJobs."""

from __future__ import annotations

from app.services import training_storage_io as storage_io

from yoao.contracts.task import normalize_task
import hashlib
import hmac
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import HTTPException
from yoao.contracts.training.validation import CANONICAL
from yoao.contracts.training.dataset import DETECTION, SEGMENTATION
from yoao.contracts.training.observability import failure_receipt, redact_text
from yoao.contracts.training.input_membership import (
    contract_for as input_contract_for,
    declared_contract as input_contract,
    verify_receipt as verify_input_receipt,
)

from app.config import settings
from app.schemas.training_run import (
    ExecutorFence,
    ExecutorFinish,
    ExecutorRecovery,
    TrainingRunCreate,
)
from app.services import jobs_lifecycle_data as jobs
from app.services.async_job_notify import notify_job_terminal
from app.services.storage import storage_service as storage
from app.services import training_dataset_storage
from app.services import training_run_storage
from app.services.training_artifacts import (
    verify_saved_artifact as verify_artifact,
    verify_saved_summary as verify_summary,
)
from app.services.training_run_storage import (
    artifact_key as artifact_key,
    attempt_storage_owner as attempt_storage_owner,
    storage_owner as storage_owner,
)
from app.services import training_claims as claims
from app.services import training_dataset_data as datasets
from app.services import training_run_data as data
from app.services.identity_contracts import IdentityActorFacts
from app.services.project_write_guard import lock_project_manager
from app.services.training_authority_contract import TrainingAuthorityPort
from app.services.training_dataset_bridge import (
    TrainingDatasetError,
    content_digest,
    contract_of,
)
from app.services.training_adapters import (
    configured_resource_slots,
    plugin_image_digest,
    plugin_parameter_schema_payload,
    plugin_requires_gpu,
    resolve_catalog,
    resolve_plugin_configuration_for_schema,
    resource_id,
    select_resource_slot,
    training_executor_configured,
)
from app.services.trainer_plugins_data import TrainerPluginsPostgresData
from yoao.contracts.training.trainer_plugin import (
    TRAINER_PROTOCOL_VERSION,
    TrainReceiptV1,
)
from app.services import training_initialization as initialization
from app.services import training_recipes as recipes
from app.services.learning_context import LearningActorContext
from app.services.system_settings_service import SystemSettingsService

ACTIVE = {
    "queued",
    "preparing",
    "training",
    "evaluating",
    "uploading",
    "cancelling",
    "lost",
}
TERMINAL = {"succeeded", "failed", "cancelled"}
SCOPES = frozenset({"datasets:read", "datasets:write", "annotations:read"})


def now():
    return datetime.now(timezone.utc)


_gpu_training_handoff_coordinator: Any = None


def get_gpu_training_handoff_coordinator() -> Any:
    return _gpu_training_handoff_coordinator


def set_gpu_training_handoff_coordinator(coordinator: Any) -> None:
    global _gpu_training_handoff_coordinator
    _gpu_training_handoff_coordinator = coordinator


def _is_accelerator_resource_id(res_id: str | None) -> bool:
    if not isinstance(res_id, str) or "/" not in res_id:
        return False
    token = res_id.partition("/")[2]
    return token.startswith(("GPU-", "MIG-", "mps:", "mps-", "index:"))


async def _preempt_inference_for_training(
    db,
    *,
    resource_id: str,
    device_kind: str,
    attempt_id: uuid.UUID,
    lease_token: str,
) -> int | None:
    coordinator = _gpu_training_handoff_coordinator
    if coordinator is None or device_kind not in {"gpu", "mps"}:
        return None
    lease_ttl = await _lease_ttl_seconds(db)
    outcome = await coordinator.preempt_for_training(
        resource_id,
        training_attempt_id=str(attempt_id),
        lease_token=lease_token,
        lease_ttl_seconds=lease_ttl,
    )
    if outcome.status in {"granted", "already_granted"}:
        return outcome.handoff_generation
    if outcome.status == "external_conflict":
        raise HTTPException(
            status_code=409,
            detail={
                "code": "external_device_conflict",
                "message": outcome.message,
                "resource_id": outcome.resource_id,
                "operator_action_required": True,
                "conflicts": [
                    {
                        "kind": conflict.conflict_kind,
                        "subject": conflict.subject,
                        "message": conflict.message,
                        "pid": conflict.pid,
                    }
                    for conflict in outcome.external_conflicts
                ],
            },
        )
    if outcome.status == "exit_unverified":
        raise HTTPException(
            status_code=409,
            detail={
                "code": "training_exit_unverified",
                "message": outcome.message,
                "resource_id": outcome.resource_id,
                "operator_action_required": True,
            },
        )
    if outcome.status in {
        "unload_failed",
        "drain_timeout",
        "reclaim_unverified",
        "mps_pressure_blocked",
    }:
        raise HTTPException(
            status_code=409,
            detail={
                "code": f"gpu_handoff_{outcome.status}",
                "message": outcome.message,
                "resource_id": outcome.resource_id,
                "failed_backend_ids": list(outcome.failed_backend_ids),
            },
        )
    return None


async def _release_inference_after_training(
    *,
    resource_id: str | None,
    attempt_id: uuid.UUID,
    process_exited: bool,
    reason: str,
    handoff_generation: int | None = None,
) -> Any:
    coordinator = _gpu_training_handoff_coordinator
    if coordinator is None or not _is_accelerator_resource_id(resource_id):
        return None
    assert resource_id is not None
    from yoao_inference.gpu.training_handoff import TrainingExitProof

    state = coordinator.get_state(resource_id)
    generation = (
        handoff_generation
        if handoff_generation is not None
        else state.handoff_generation
    )
    if generation <= 0:
        return None
    proof = TrainingExitProof(
        proven=bool(process_exited),
        reason=reason,
        attempt_id=str(attempt_id),
        handoff_generation=generation,
        verification_state="exited_or_reused" if process_exited else "unverified",
    )
    return await coordinator.release_training_handoff(
        resource_id,
        training_attempt_id=str(attempt_id),
        handoff_generation=generation,
        exit_proof=proof,
    )


async def stage_run_deletion(db, run: data.RunFacts) -> None:
    await data.delete_run(db, run.project_id, run.id)


async def load_run(db, project_id, run_id, *, lock=False):
    run = await data.get_run(db, project_id, run_id, lock=lock)
    if run is None:
        raise HTTPException(status_code=404, detail="训练实验不存在")
    return run


def annotate_readiness(result, runtime, *, online, slot_runtimes=None):
    """Project exact model/node readiness without treating one sibling as ready."""
    if slot_runtimes is None:
        effective_slots = (
            [
                {
                    "resource_id": resource_id(),
                    "device_kind": "gpu"
                    if settings.training_gpu_uuid.startswith("GPU-")
                    else "cpu",
                    "gpu_uuid": settings.training_gpu_uuid or None,
                    "online": bool(online),
                    "runtime": runtime or {},
                }
            ]
            if online
            else []
        )
        any_online = bool(online)
    else:
        effective_slots = [slot for slot in slot_runtimes if slot.get("online")]
        any_online = bool(effective_slots)

    for item in result["items"]:
        for base in item["base_models"]:
            candidate = {
                "adapter_revision": 3,
                "trainer_protocol": item.get("protocol_version")
                or TRAINER_PROTOCOL_VERSION,
                "framework": item["framework"],
                "framework_version": item["version"],
                "image_digest": item.get("image_digest"),
                "trainer_plugin": {
                    "plugin_id": item.get("plugin_id"),
                    "execution_mode": item.get("execution_mode"),
                    "requires_gpu": bool(item.get("requires_gpu", True)),
                },
                "base_model": base,
            }
            ready = (
                any(
                    runtime_compatible(candidate, slot.get("runtime") or {})
                    for slot in effective_slots
                )
                if any_online
                else None
            )
            base_sha = base.get("sha256")
            missing_asset = bool(
                any_online
                and base_sha
                and not any(
                    base_sha in (slot.get("runtime") or {}).get("base_asset_sha256", [])
                    for slot in effective_slots
                )
            )
            base["compatible"] = ready
            base["unavailable_reason"] = (
                "训练节点离线"
                if not any_online
                else "该节点尚未准备此基础模型权重"
                if missing_asset
                else "该节点未启用兼容的训练插件执行环境"
                if not ready
                else None
            )
        for schema in item["parameter_schemas"]:
            schema["compatible"] = (
                any(
                    base["compatible"]
                    for base in item["base_models"]
                    if base["task"] == schema["task"]
                    and base["model_family"] == schema["model_family"]
                )
                if any_online
                else None
            )
        item["compatible"] = (
            any(base["compatible"] for base in item["base_models"])
            if any_online
            else None
        )
    return result


async def build_catalog_response(db, *, include_policy_digests: bool = False) -> dict:
    result = await resolve_catalog(db)
    slots = configured_resource_slots()
    leases_by_id: dict[str, data.GpuLeaseFacts] = {}
    if db is not None and hasattr(db, "execute"):
        leases = await data.list_leases(db)
        leases_by_id = {lease.resource_id: lease for lease in leases}
    cutoff = now() - timedelta(seconds=30)
    resource_slots = []
    slot_runtimes = []
    for slot in slots:
        lease = leases_by_id.get(slot["resource_id"])
        slot_online = bool(lease and lease.last_seen_at and lease.last_seen_at > cutoff)
        slot_busy = bool(lease and lease.attempt_id)
        rt = lease.runtime if lease and isinstance(lease.runtime, dict) else {}
        configured_dev = (
            rt.get("configured_device")
            if isinstance(rt.get("configured_device"), str)
            else ("cuda" if slot["device_kind"] == "gpu" else slot["device_kind"])
        )
        effective_dev = (
            rt.get("effective_device")
            if slot_online and isinstance(rt.get("effective_device"), str)
            else None
        )
        available_devs = (
            [
                str(d)
                for d in rt["available_devices"]
                if isinstance(d, str) and d.strip()
            ]
            if slot_online and isinstance(rt.get("available_devices"), list)
            else []
        )
        unified_mem = (
            rt.get("unified_memory_mb")
            if slot_online and type(rt.get("unified_memory_mb")) is int
            else None
        )
        resource_slots.append(
            {
                "resource_id": slot["resource_id"],
                "device_kind": slot["device_kind"],
                "configured_device": configured_dev,
                "effective_device": effective_dev,
                "available_devices": available_devs,
                "unified_memory_mb": unified_mem,
                "gpu_uuid": slot["gpu_uuid"],
                "online": slot_online,
                "busy": slot_busy,
                "executor_id": lease.executor_id if lease else None,
                "last_seen_at": lease.last_seen_at if lease else None,
            }
        )
        slot_runtimes.append(
            {
                **slot,
                "online": slot_online,
                "runtime": lease.runtime if lease else {},
            }
        )
    primary_id = resource_id()
    primary_lease = leases_by_id.get(primary_id)
    primary_slot_online = any(
        slot["resource_id"] == primary_id and slot["online"] for slot in resource_slots
    )
    if primary_lease is None or not primary_slot_online:
        online_slot = next((slot for slot in resource_slots if slot["online"]), None)
        if online_slot is not None:
            primary_lease = leases_by_id.get(online_slot["resource_id"])
    online = any(slot["online"] for slot in resource_slots)
    online_slots = [slot for slot in resource_slots if slot["online"]]
    if len(online_slots) > 1:
        busy = all(slot["busy"] for slot in online_slots)
    elif len(online_slots) == 1:
        busy = online_slots[0]["busy"]
    else:
        busy = bool(primary_lease and primary_lease.attempt_id)
    annotate_readiness(
        result,
        primary_lease.runtime if primary_lease else {},
        online=online,
        slot_runtimes=slot_runtimes,
    )
    payload = {
        **result,
        "online": online,
        "busy": busy,
        "executor_id": primary_lease.executor_id if primary_lease else None,
        "last_seen_at": primary_lease.last_seen_at if primary_lease else None,
        "resource_slots": resource_slots,
    }
    if include_policy_digests:
        primary_runtime = primary_lease.runtime if primary_lease else {}
        payload["initialization_policy_digest"] = primary_runtime.get(
            "initialization_policy_digest"
        )
        payload["native_budget_policy_digest"] = primary_runtime.get(
            "native_budget_policy_digest"
        )
    return payload


async def observe_all_lost(db) -> None:
    if not training_executor_configured():
        return
    for slot in configured_resource_slots():
        lease = await lock_resource(db, slot["resource_id"])
        await observe_lost(db, lease)
    await db.commit()


def input_runtime_compatible(config, runtime):
    try:
        from yoao.contracts.training.initialization import saved_prefix_compatible

        inputs = input_contract(config)
        return saved_prefix_compatible(config, runtime) and (
            inputs is None
            or runtime.get("input_receipt_policy_digest") == inputs["policy_digest"]
        )
    except (ValueError, KeyError, TypeError):
        return False


def runtime_compatible(config, runtime):
    if not input_runtime_compatible(config, runtime):
        return False
    if config.get("study_budget"):
        from yoao.contracts.training.budget import POLICY_DIGEST

        if (
            config["study_budget"].get("policy_digest") != POLICY_DIGEST
            or runtime.get("native_budget_policy_digest") != POLICY_DIGEST
        ):
            return False
    if (
        config.get("adapter_revision") != 3
        and config.get("trainer_protocol") != TRAINER_PROTOCOL_VERSION
    ):
        return False
    if runtime.get("executor_protocol") != 3:
        return False
    protocols = runtime.get("trainer_protocols", [])
    if not isinstance(protocols, list) or TRAINER_PROTOCOL_VERSION not in protocols:
        return False
    plugin = config.get("trainer_plugin") or {}
    execution_mode = plugin.get("execution_mode")
    modes = runtime.get("execution_modes", [])
    if not isinstance(modes, list) or execution_mode not in modes:
        return False
    if execution_mode == "local_process":
        from app.services.trainer_plugins import local_artifact_identity_matches

        plugin_id = plugin.get("plugin_id")
        approved = plugin.get("approved_artifact")
        discovered = runtime.get("discovered_local_plugins")
        if not isinstance(plugin_id, str) or not isinstance(discovered, list):
            return False
        runtime_node_id = str(runtime.get("node_id") or "").strip() or None
        if isinstance(approved, dict):
            if not any(
                isinstance(entry, dict)
                and local_artifact_identity_matches(
                    approved, entry, node_id=runtime_node_id
                )
                for entry in discovered
            ):
                return False
        elif not any(
            isinstance(entry, dict) and entry.get("plugin_id") == plugin_id
            for entry in discovered
        ):
            return False
    frozen_device = (
        str(
            plugin.get("device")
            or plugin.get("target_device")
            or config.get("device")
            or ""
        )
        .strip()
        .lower()
    )
    runtime_kind = str(runtime.get("device_kind") or "").strip().lower()
    if frozen_device == "mps":
        if (
            runtime_kind != "mps"
            or runtime.get("gpu_uuid") is not None
            or not isinstance(runtime.get("mps_device_id"), str)
            or not runtime["mps_device_id"].startswith("mps")
        ):
            return False
    elif frozen_device in {"cuda", "gpu"}:
        gpu_uuid = runtime.get("gpu_uuid")
        if (
            runtime_kind == "mps"
            or not isinstance(gpu_uuid, str)
            or not gpu_uuid.startswith("GPU-")
        ):
            return False
    elif frozen_device == "cpu":
        if runtime_kind not in {"", "cpu"} or runtime.get("gpu_uuid") is not None:
            return False
    elif plugin.get("requires_gpu", True):
        if runtime_kind == "mps":
            supported_devices = plugin.get("supported_devices")
            if (
                not isinstance(supported_devices, list)
                or "mps" not in supported_devices
                or runtime.get("gpu_uuid") is not None
            ):
                return False
        else:
            gpu_uuid = runtime.get("gpu_uuid")
            if not isinstance(gpu_uuid, str) or not gpu_uuid.startswith("GPU-"):
                return False
    base_sha = (config.get("base_model") or {}).get("sha256")
    if base_sha and base_sha not in runtime.get("base_asset_sha256", []):
        return False
    return True


async def authority(
    training_authority: TrainingAuthorityPort,
    *,
    project_id,
    actor_id,
    api_key_id,
) -> None:
    """Preserve executor-facing HTTP error projection without owning SQL access."""
    try:
        await training_authority.assert_authority(
            project_id=project_id,
            actor_id=actor_id,
            api_key_id=api_key_id,
            required_scopes=SCOPES,
        )
    except TrainingDatasetError as exc:
        raise HTTPException(
            status_code=403, detail={"code": exc.code, "message": str(exc)}
        ) from exc


async def _frozen_plugin_config(
    db, project_id, body: TrainingRunCreate, plugin, *, observe_members=True
):
    if not training_executor_configured():
        raise HTTPException(status_code=409, detail="训练执行器尚未配置，请联系管理员")
    requires_gpu = plugin_requires_gpu(plugin)
    slot = select_resource_slot(requires_gpu=requires_gpu)
    if slot is None:
        raise HTTPException(status_code=409, detail="没有满足训练器资源需求的执行槽位")
    caps = plugin.capabilities_snapshot
    arch = next(
        (
            item
            for item in caps.get("architectures", [])
            if item["id"] == body.base_model
        ),
        None,
    )
    if arch is None:
        raise HTTPException(status_code=422, detail="训练器或基础权重不在受控目录中")
    base_sha = arch.get("base_asset_sha256")
    if base_sha:
        cutoff = now() - timedelta(seconds=30)
        leases = {lease.resource_id: lease for lease in await data.list_leases(db)}
        eligible_slots = [
            candidate
            for candidate in configured_resource_slots()
            if (candidate["device_kind"] == "gpu" if requires_gpu else True)
        ]
        if not requires_gpu:
            eligible_slots.sort(
                key=lambda candidate: 0 if candidate["device_kind"] == "cpu" else 1
            )
        prepared_slot = next(
            (
                candidate
                for candidate in eligible_slots
                if (
                    (lease := leases.get(candidate["resource_id"])) is not None
                    and lease.last_seen_at
                    and lease.last_seen_at > cutoff
                    and base_sha in lease.runtime.get("base_asset_sha256", [])
                )
            ),
            None,
        )
        if prepared_slot is None:
            raise HTTPException(
                status_code=409, detail="该训练节点尚未准备并校验所选基础模型权重"
            )
        slot = prepared_slot
    if not await datasets.hold_version(db, body.dataset_id, project_id):
        raise HTTPException(status_code=404, detail="训练数据版本不存在")
    dataset = await datasets.read_version(db, body.dataset_id, project_id=project_id)
    if dataset is None:
        raise HTTPException(status_code=404, detail="训练数据版本不存在")
    if dataset.status != "ready" or not dataset.package_sha256:
        raise HTTPException(status_code=409, detail="训练数据版本尚未就绪")
    try:
        contract = contract_of(dataset.manifest)
    except (TrainingDatasetError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    try:
        dataset_task = normalize_task(contract["task"])
    except ValueError:
        dataset_task = str(contract["task"])
    if body.task is not None and body.task != dataset_task:
        raise HTTPException(status_code=422, detail="显式训练任务与数据版本不匹配")
    supported_tasks = set(caps.get("supported_tasks", []))
    arch_tasks = set(arch.get("tasks", []))
    if dataset_task not in supported_tasks or dataset_task not in arch_tasks:
        raise HTTPException(
            status_code=422, detail="训练数据任务与基础模型或训练器能力不匹配"
        )
    supported_contracts = list(caps.get("supported_dataset_contracts", []))
    candidate_contracts: list[str] = []
    if contract.get("bridge"):
        candidate_contracts.append(str(contract["bridge"]))
    elif contract.get("format", "ultralytics-yolo") == "ultralytics-yolo":
        if dataset_task == DETECTION:
            candidate_contracts.append("ultralytics-bbox-1")
        elif dataset_task == SEGMENTATION:
            candidate_contracts.append("ultralytics-simple-polygon-1")
    if contract.get("format"):
        candidate_contracts.append(str(contract["format"]))
    matched_dataset_contract = next(
        (item for item in candidate_contracts if item in supported_contracts), None
    )
    if matched_dataset_contract is None:
        raise HTTPException(status_code=422, detail="训练器不支持该训练数据集契约")

    parameters = body.parameters.model_dump()
    configuration_block = None
    fixed_opts: dict = {}
    if dataset_task == SEGMENTATION and body.configuration is None:
        raise HTTPException(
            status_code=422, detail="实例分割训练需要提交完整的参数配置"
        )
    if body.configuration is not None:
        expected_schema = plugin_parameter_schema_payload(
            plugin,
            base_model=arch["id"],
            task=dataset_task,
            model_family=arch["family"],
        )
        try:
            configuration_block = resolve_plugin_configuration_for_schema(
                expected_schema,
                body.configuration.model_dump(),
                data_contract=contract,
            )
        except (KeyError, TypeError, ValueError) as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        effective_values = configuration_block["effective_values"]
        for key in CANONICAL:
            if key in effective_values and effective_values[key] is not None:
                parameters[key] = effective_values[key]
        fixed_opts = {
            key: value
            for key, value in effective_values.items()
            if configuration_block["origins"][key].split(":", 1)[0] == "platform"
        }

    image_digest = plugin_image_digest(plugin)
    framework_version = str(caps.get("framework_version") or plugin.version)
    config = {
        "task": dataset_task,
        "media_type": "image",
        "format": contract.get("format", "ultralytics-yolo"),
        "dataset_contract": matched_dataset_contract,
        "adapter_revision": 3,
        "trainer_protocol": TRAINER_PROTOCOL_VERSION,
        "framework": plugin.framework_id,
        "framework_version": framework_version,
        "image_digest": image_digest,
        "trainer_plugin": {
            "plugin_id": plugin.plugin_id,
            "version": plugin.version,
            "execution_mode": plugin.execution_mode,
            "artifact": plugin.artifact,
            **(
                {"approved_artifact": dict(plugin.approved_artifact)}
                if plugin.execution_mode == "local_process"
                and isinstance(plugin.approved_artifact, dict)
                else {}
            ),
            "entrypoint": list(plugin.entrypoint),
            "resource": dict(plugin.resource),
            "capabilities": list(plugin.capabilities),
            "capabilities_digest": plugin.capabilities_digest,
            "requires_gpu": requires_gpu,
            **(
                {"serving_compatibility": list(caps["serving_compatibility"])}
                if caps.get("serving_compatibility")
                else {}
            ),
        },
        "base_model": {
            "id": arch["id"],
            "family": arch["family"],
            "sha256": base_sha,
            "filename": arch.get("base_asset_filename"),
        },
        "dataset_id": str(dataset.id),
        "dataset_sha256": dataset.package_sha256,
        "dataset_digest": dataset.manifest["content_digest"],
        "validation_digest": (
            dataset.manifest["validation_digest"]
            if observe_members
            else dataset.manifest.get("validation_digest")
        ),
        "classes": dataset.manifest["classes"],
        "parameters": parameters,
        "resource_id": slot["resource_id"],
        "fixed_options": fixed_opts,
    }
    if dataset_task == SEGMENTATION or contract.get("schema", 1) >= 3:
        config["data_contract"] = contract
    if configuration_block is not None:
        config["configuration"] = configuration_block
    if body.initialization is not None and body.initialization.kind != "catalog":
        if configuration_block is not None and not configuration_block[
            "effective_values"
        ].get("pretrained", True):
            raise HTTPException(
                status_code=422, detail="从零训练不能同时选择项目模型权重"
            )
        pin = await initialization.resolve(
            db,
            project_id,
            body.initialization,
            plugin.framework_id,
            arch["id"],
            config["classes"],
            framework_version=framework_version,
            expected_task=dataset_task,
        )
        if pin is not None:
            config["initialization"] = pin
    try:
        inputs = input_contract_for(dataset.manifest) if observe_members else None
    except (ValueError, KeyError, TypeError) as exc:
        raise HTTPException(status_code=422, detail="训练数据成员清单无效") from exc
    if inputs is not None:
        config["input_contract"] = inputs
    return config, dataset


async def frozen_inputs(
    db, project_id, body: TrainingRunCreate, *, observe_members=True
):
    if not training_executor_configured():
        raise HTTPException(status_code=409, detail="训练执行器尚未配置，请联系管理员")
    enabled_plugin = None
    if db is not None and hasattr(db, "scalar") and hasattr(db, "execute"):
        enabled_plugin = await TrainerPluginsPostgresData(db).get_enabled_by_framework(
            body.framework
        )
    if enabled_plugin is None:
        raise HTTPException(status_code=422, detail="训练器或基础权重不在受控目录中")
    return await _frozen_plugin_config(
        db, project_id, body, enabled_plugin, observe_members=observe_members
    )


async def frozen_config(
    db, project_id, body: TrainingRunCreate, *, observe_members=True
):
    config, _ = await frozen_inputs(
        db, project_id, body, observe_members=observe_members
    )
    return config


async def allocate_storage(db, run):
    """Only explicit new-run creation calls this before its first attempt."""
    try:
        if run.storage_ref is not None:
            return training_run_storage.resolve(run).ref
        ref = await training_run_storage.allocate(db, run)
        await data.pin_storage(db, run.id, ref)
        return ref
    except TrainingDatasetError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"code": exc.code, "message": str(exc)},
        ) from None


async def new_attempt(db, run, *, resume_from=None):
    storage_owner(run)
    attempt_id = uuid.uuid4()
    job = await jobs.create_job(
        db,
        kind="training_run",
        user_id=run.creator_id,
        project_id=run.project_id,
        payload={
            "run_id": str(run.id),
            "attempt_id": str(attempt_id),
            "name": run.name,
        },
    )
    attempt = await data.enqueue_attempt(
        db, run.id, attempt_id, job.id, previous=resume_from
    )
    run.current_attempt_id = attempt.id
    run.async_job_id = job.id
    run.status = "queued"
    run.metrics = {}
    run.error_message = None
    run.completed_at = None
    return attempt


async def lock_resource(db, identity=None):
    return await data.get_lease(db, identity or resource_id(), lock=True)


async def mark_terminal(db, run, attempt, status, error=None, *, failure=None):
    accounting = attempt.native_accounting
    if (
        attempt.native_budget
        and attempt.resource_id is None
        and attempt.native_accounting is None
    ):
        from yoao.contracts.training.budget import receipt

        accounting = receipt(attempt.native_budget, "not_started", seconds=0.0)
    error = redact_text(error, ())[:1000] if error else error
    at = now()
    await data.finish_queued_attempt(
        db, run.id, attempt.id, status, at, error, accounting, failure
    )
    attempt.native_accounting = accounting
    if failure is not None:
        attempt.failure = failure
    await _terminal_job(db, run, attempt, status, at, error)


async def _terminal_job(db, run, attempt, status, at, error):
    attempt.status = run.status = status
    attempt.completed_at = run.completed_at = at
    attempt.error_message = run.error_message = error
    if status == "succeeded":
        await jobs.mark_complete(
            db,
            run.async_job_id,
            result={"run_id": str(run.id), "attempt_id": str(attempt.id)},
        )
    elif status == "cancelled":
        await jobs.mark_cancelled(db, run.async_job_id)
    else:
        await jobs.mark_failed(db, run.async_job_id, error=error or "训练失败")
    await notify_job_terminal(db, job_id=run.async_job_id)


async def observe_lost(db, lease, *, run=None, attempt=None):
    if not lease.attempt_id:
        return
    if run is None or attempt is None:
        preliminary = await data.get_attempt(db, lease.attempt_id)
        if preliminary is None:
            return
        run = await data.executor_run(db, preliminary.run_id, lock=True)
        attempt = await data.get_attempt(db, lease.attempt_id, lock=True)
    heartbeat_timeout = await SystemSettingsService.get(
        db, "training_heartbeat_timeout_seconds"
    )
    cutoff = now() - timedelta(seconds=heartbeat_timeout)
    if (
        run
        and attempt
        and attempt.status in ACTIVE - {"lost", "cancelling"}
        and attempt.heartbeat_at
        and attempt.heartbeat_at < cutoff
    ):
        if run.current_attempt_id == attempt.id:
            attempt.status = run.status = "lost"
            run.error_message = "执行器心跳失联；GPU 租约保留，等待确认旧进程退出"
            attempt.failure = failure_receipt(
                "execution_lost",
                "execution",
                run.config_digest,
                run.error_message,
                source="platform",
            )
            await data.lose_attempt(
                db, run.id, attempt.id, cutoff, run.error_message, attempt.failure
            )
            await jobs.update_progress(
                db, run.async_job_id, 0, extra_payload={"execution_lost": True}
            )


async def fenced(db, attempt_id, fence: ExecutorFence, *, allow_terminal=False):
    preliminary = await data.get_attempt(db, attempt_id)
    if preliminary is None or not preliminary.resource_id:
        raise HTTPException(status_code=404, detail="执行尝试不存在")
    lease = await lock_resource(db, preliminary.resource_id)
    run = await data.executor_run(db, preliminary.run_id, lock=True)
    attempt = await data.get_attempt(db, attempt_id, lock=True)
    if (
        run is None
        or attempt is None
        or run.current_attempt_id != attempt.id
        or not await data.attempt_matches(db, attempt.id, fence)
        or (attempt.status in TERMINAL and not allow_terminal)
        or (
            attempt.status not in TERMINAL
            and (
                lease.attempt_id != attempt.id
                or not claims.matches_lease(lease, attempt)
            )
        )
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "code": "stale_attempt",
                "message": "执行尝试或租约已变化，拒绝迟到回报",
            },
        )
    return lease, run, attempt


def internal_download(key, *, bucket=None, audience="internal", transport=None):
    transport = storage if transport is None else transport
    return storage_io.sign_download(
        transport,
        key,
        bucket=transport.training_bucket if bucket is None else bucket,
        expires_in=600,
        align=False,
        audience=audience,
    )


def claim_token(
    attempt,
    claim_id,
    *,
    resource_id: str | None = None,
    fence_epoch: int | None = None,
):
    from app.services.training_lease_tokens import issue_lease_token

    resolved_resource = str(
        resource_id
        if resource_id is not None
        else (getattr(attempt, "resource_id", "") or "")
    )
    resolved_fence = (
        int(fence_epoch)
        if fence_epoch is not None
        else int(getattr(attempt, "lease_fence_epoch", 0) or 0)
    )
    return issue_lease_token(
        domain="training",
        resource_id=resolved_resource,
        subject_id=str(attempt.id),
        claim_id=str(claim_id),
        fence_token=resolved_fence,
    )


async def _lease_ttl_seconds(db) -> int:
    if db is not None and hasattr(db, "scalar"):
        try:
            raw = await SystemSettingsService.get(
                db, "training_heartbeat_timeout_seconds"
            )
            return max(5, min(int(raw), 300))
        except Exception:
            pass
    return 45


async def assignment(
    db,
    run,
    attempt,
    proof: ExecutorFence,
    *,
    replay: bool,
    training_authority: TrainingAuthorityPort,
):
    from app.services import training_remote_channel as remote_channel

    run_owner = attempt_storage_owner(run, attempt)
    dataset = await datasets.read_version_facts(
        db, run.dataset_id, project_id=run.project_id
    )
    try:
        if dataset is None or dataset.project_id != run.project_id:
            raise TrainingDatasetError(
                "training_storage_dataset_mismatch",
                "冻结训练版本不属于当前项目",
                status_code=409,
            )
        owner = training_dataset_storage.resolve(dataset)
        owner.contains(dataset.package_key)
    except TrainingDatasetError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"code": exc.code, "message": str(exc)},
        ) from None
    lease_ttl = await _lease_ttl_seconds(db)
    issued_at = attempt.started_at or now()
    result = {
        "run_id": str(run.id),
        "attempt_id": str(attempt.id),
        "lease_token": proof.lease_token,
        "lease_ttl_seconds": lease_ttl,
        "lease_expires_at": (issued_at + timedelta(seconds=lease_ttl)).isoformat(),
        "config": run.config,
        "config_digest": run.config_digest,
        "resume": None,
    }
    if attempt.native_budget:
        result["native_budget"] = attempt.native_budget
    if attempt.resume_from_id:
        parent = await data.get_attempt(db, attempt.resume_from_id)
        if parent is None or parent.run_id != run.id:
            raise HTTPException(status_code=409, detail="恢复来源不属于该训练实验")
        checkpoint = next(
            (
                item
                for item in parent.artifacts.values()
                if item["role"] == "checkpoint"
            ),
            None,
        )
        if checkpoint is None:
            raise HTTPException(status_code=409, detail="恢复来源缺少已核验检查点")
        attempt_storage_owner(run, parent, checkpoint["key"])
        result["resume"] = {**checkpoint}
    elif run.config.get("initialization"):
        pin = run.config["initialization"]
        source_owner = await initialization.source_storage_owner(db, pin)
        try:
            training_run_storage.expect_attempt(
                source_owner, pin["attempt_id"], pin["artifact"]["key"]
            )
        except TrainingDatasetError as exc:
            raise HTTPException(
                status_code=exc.status_code,
                detail={"code": exc.code, "message": str(exc)},
            ) from None
        result["initialization"] = {
            **pin["artifact"],
            "source_digest": pin["source_digest"],
        }
    fence_epoch = int(getattr(attempt, "lease_fence_epoch", 0) or 0)
    dataset_resolution = remote_channel.resolve_resource_transport(
        attempt.resource_id,
        owner_endpoint_url=owner.ref.get("endpoint_url"),
    )
    remote_channel.ensure_transport_reachable(dataset_resolution)
    sync_dataset = dataset
    if (
        dataset_resolution.mode != "colocated"
        and (
            "samples" not in (dataset.manifest or {})
            or "samples" not in (dataset.snapshot or {})
        )
        and db is not None
        and hasattr(db, "execute")
    ):
        loaded_full = await datasets.read_version(
            db, run.dataset_id, project_id=run.project_id
        )
        if loaded_full is not None:
            sync_dataset = loaded_full
    run_resolution = None
    if result["resume"] is not None:
        run_resolution = remote_channel.resolve_resource_transport(
            attempt.resource_id,
            owner_endpoint_url=run_owner.ref.get("endpoint_url"),
        )
        remote_channel.ensure_transport_reachable(run_resolution)
    init_resolution = None
    if "initialization" in result:
        init_resolution = remote_channel.resolve_resource_transport(
            attempt.resource_id,
            owner_endpoint_url=source_owner.ref.get("endpoint_url"),
        )
        remote_channel.ensure_transport_reachable(init_resolution)

    async def fail_unissued(exc):
        _, locked_run, current = await fenced(db, attempt.id, proof)
        if (
            locked_run.async_job_id != run.async_job_id
            or not await claims.unissued_assignment(
                db,
                attempt,
                current,
                run.async_job_id,
                run_id=run.id,
                attempt_id=attempt.id,
            )
        ):
            return
        accounting = None
        if current.native_budget:
            from yoao.contracts.training.budget import receipt

            accounting = receipt(current.native_budget, "not_started", seconds=0.0)
        failure = failure_receipt(
            "preparation_failed",
            "preparing",
            locked_run.config_digest,
            f"训练材料签发或通道分发失败：{exc}",
            source="platform",
            exception_type=type(exc).__name__,
            secrets=(proof.lease_token,),
        )
        await finish(
            db,
            current.id,
            ExecutorFinish(
                **proof.model_dump(),
                status="failed",
                process_exited=True,
                error_message=failure["diagnostic"],
                failure=failure,
                native_accounting=accounting,
            ),
            training_authority=training_authority,
        )

    async with claims.material_dispatch(
        db, run.async_job_id, replay=replay, fail_unissued=fail_unissued
    ):
        result["dataset_url"] = await remote_channel.sign_executor_download_url(
            db,
            resolution=dataset_resolution,
            purpose="training",
            project_id=run.project_id,
            subject_id=attempt.id,
            lease_fence_epoch=fence_epoch,
            owner=owner,
            owner_purpose="training-dataset",
            owner_id=dataset.id,
            artifact_name="dataset.zip",
            object_key=dataset.package_key,
            sha256=dataset.package_sha256,
            size_bytes=dataset.size_bytes,
            expires_in=600,
            colocated_signer=lambda transport: internal_download(
                dataset.package_key, bucket=owner.bucket, transport=transport
            ),
        )
        ownership, sync_manifest = await remote_channel.build_dataset_sync_descriptor(
            db,
            run=run,
            attempt=attempt,
            dataset=sync_dataset,
            owner=owner,
            resolution=dataset_resolution,
            lease_fence_epoch=fence_epoch,
            colocated_signer=lambda key, transport: internal_download(
                key, bucket=owner.bucket, transport=transport
            ),
        )
        result["dataset_ownership"] = ownership
        if sync_manifest is not None:
            result["dataset_sync"] = sync_manifest
        if result["resume"] is not None and run_resolution is not None:
            result["resume"]["url"] = await remote_channel.sign_executor_download_url(
                db,
                resolution=run_resolution,
                purpose="training",
                project_id=run.project_id,
                subject_id=attempt.id,
                lease_fence_epoch=fence_epoch,
                owner=run_owner,
                owner_purpose="training-run",
                owner_id=run.id,
                artifact_name=checkpoint.get("name") or "resume.pt",
                object_key=checkpoint["key"],
                sha256=checkpoint["sha256"],
                size_bytes=checkpoint.get("size_bytes"),
                expires_in=600,
                colocated_signer=lambda transport: internal_download(
                    checkpoint["key"], bucket=run_owner.bucket, transport=transport
                ),
            )
        elif "initialization" in result and init_resolution is not None:
            source_run_id = uuid.UUID(str(pin["run_id"]))
            result["initialization"][
                "url"
            ] = await remote_channel.sign_executor_download_url(
                db,
                resolution=init_resolution,
                purpose="training",
                project_id=run.project_id,
                subject_id=attempt.id,
                lease_fence_epoch=fence_epoch,
                owner=source_owner,
                owner_purpose="training-run",
                owner_id=source_run_id,
                artifact_name="initialization.pt",
                object_key=pin["artifact"]["key"],
                sha256=pin["artifact"]["sha256"],
                size_bytes=pin["artifact"]["size_bytes"],
                expires_in=600,
                colocated_signer=lambda transport: internal_download(
                    pin["artifact"]["key"],
                    bucket=source_owner.bucket,
                    transport=transport,
                ),
            )
    await fenced(db, attempt.id, proof)
    return result


async def claim(db, body, *, training_authority: TrainingAuthorityPort):
    from app.services.training_node_registry import TrainingNodeRegistry

    slots = {
        slot["resource_id"]: slot
        for slot in configured_resource_slots(include_draining=True)
    }
    slot = slots.get(body.resource_id)
    if (
        not training_executor_configured(include_draining=True)
        or slot is None
        or (
            slot["device_kind"] == "gpu"
            and (
                not isinstance(body.runtime.get("gpu_uuid"), str)
                or not body.runtime["gpu_uuid"].startswith("GPU-")
                or body.runtime.get("gpu_uuid") != slot["gpu_uuid"]
            )
        )
        or (
            slot["device_kind"] == "mps"
            and (
                body.runtime.get("device_kind") != "mps"
                or body.runtime.get("gpu_uuid") is not None
            )
        )
        or (
            slot["device_kind"] == "cpu"
            and (
                body.runtime.get("gpu_uuid") is not None
                or body.runtime.get("device_kind") not in {None, "cpu"}
            )
        )
    ):
        raise HTTPException(status_code=409, detail="执行器物理资源与配置不一致")
    lease = await lock_resource(db, body.resource_id)
    await observe_lost(db, lease)
    if lease.attempt_id:
        attempt = await data.get_attempt(db, lease.attempt_id)
        if (
            attempt.executor_id == body.executor_id
            and attempt.boot_id == body.boot_id
            and attempt.claim_id == body.claim_id
        ):
            replay_fence = (
                attempt.lease_fence_epoch
                if attempt.lease_fence_epoch is not None
                else int(lease.fence_epoch or 0)
            )
            proof = ExecutorFence(
                executor_id=body.executor_id,
                boot_id=body.boot_id,
                lease_token=claim_token(
                    attempt,
                    body.claim_id,
                    resource_id=attempt.resource_id or body.resource_id,
                    fence_epoch=replay_fence,
                ),
            )
            if not await data.attempt_matches(db, attempt.id, proof):
                raise HTTPException(
                    status_code=409, detail="训练租约签名不匹配，请先协调旧租约"
                )
            _, run, attempt = await fenced(db, attempt.id, proof)
            if not input_runtime_compatible(run.config, body.runtime):
                raise HTTPException(
                    status_code=409, detail="执行器不支持冻结的训练输入合同"
                )
            await claims.record_replay(db, run.async_job_id)
            return await assignment(
                db,
                run,
                attempt,
                proof,
                replay=True,
                training_authority=training_authority,
            )
        return None
    await data.observe_executor(db, body, now())
    if (
        body.recover_only
        or slot.get("draining")
        or TrainingNodeRegistry().is_resource_draining(body.resource_id)
    ):
        return None
    if db is not None and hasattr(db, "scalar"):
        running_trials = await TrainerPluginsPostgresData(db).claim_trial_job(
            {
                "resource_id": body.resource_id,
                "executor_id": body.executor_id,
                "boot_id": str(body.boot_id),
                "claim_id": str(body.claim_id),
                "lease_token_sha256": "0" * 64,
                "recover_only": True,
                "execution_modes": [],
                "discovered_local_plugins": [],
            }
        )
        if running_trials.get("busy") or running_trials.get("job") is not None:
            return None
    candidates = await data.gpu_queue(db)
    for run in candidates:
        config = run.config
        is_plugin_v3 = (
            config.get("adapter_revision") == 3
            or config.get("trainer_protocol") == TRAINER_PROTOCOL_VERSION
        )
        if not is_plugin_v3:
            continue
        plugin_cfg = config.get("trainer_plugin") or {}
        if plugin_cfg.get("requires_gpu", True) and slot["device_kind"] not in {
            "gpu",
            "mps",
        }:
            continue
        if not runtime_compatible(config, body.runtime):
            continue
        attempt = await data.get_attempt(db, run.current_attempt_id)
        if attempt is None or attempt.run_id != run.id:
            raise HTTPException(status_code=409, detail="执行尝试不属于当前训练实验")
        if db is not None and hasattr(db, "scalar"):
            from app.services.trainer_plugins import (
                verify_local_plugin_matches_runtime,
                verify_record_qualification_evidence,
            )

            plugin_id = plugin_cfg.get("plugin_id")
            current_plugin = (
                await TrainerPluginsPostgresData(db).get_plugin(plugin_id)
                if isinstance(plugin_id, str) and plugin_id
                else None
            )
            qualification_ok = False
            if current_plugin is not None:
                try:
                    verify_record_qualification_evidence(current_plugin)
                    qualification_ok = True
                except ValueError:
                    qualification_ok = False
            if (
                current_plugin is None
                or current_plugin.status != "enabled"
                or not qualification_ok
                or current_plugin.capabilities_digest
                != plugin_cfg.get("capabilities_digest")
                or current_plugin.artifact != plugin_cfg.get("artifact")
                or (
                    current_plugin.execution_mode == "local_process"
                    and current_plugin.approved_artifact
                    != plugin_cfg.get("approved_artifact")
                )
            ):
                await mark_terminal(
                    db,
                    run,
                    attempt,
                    "cancelled",
                    "训练器插件已停用、退役或定义已变更，取消排队作业",
                )
                continue
            if not verify_local_plugin_matches_runtime(
                current_plugin,
                body.runtime if isinstance(body.runtime, dict) else None,
                resource_id=body.resource_id,
            ):
                continue
        try:
            attempt_storage_owner(run, attempt)
        except HTTPException as exc:
            if exc.status_code != 409:
                raise
            await mark_terminal(
                db, run, attempt, "failed", "训练产物存储归属不可用，请核验后重试"
            )
            continue
        try:
            await authority(
                training_authority,
                project_id=run.project_id,
                actor_id=run.creator_id,
                api_key_id=run.authorization.get("api_key_id"),
            )
        except HTTPException as exc:
            if exc.status_code != 403:
                raise
            await mark_terminal(db, run, attempt, "failed", "训练启动权限已撤销")
            continue
        if not await claims.policy_claim_allowed(db, run):
            await mark_terminal(
                db, run, attempt, "cancelled", "自动策略已关闭、变化或项目已停用"
            )
            continue
        if run.study_id:
            from yoao.contracts.training.budget import validate_budget

            if not await claims.study_claim_allowed(db, run):
                await mark_terminal(
                    db, run, attempt, "cancelled", "参数搜索已停止或项目已停用"
                )
                continue
            try:
                validate_budget(attempt.native_budget, attempt.id, run.config_digest)
                previous = await data.list_attempts(db, run.id)
                from yoao.contracts.training.budget import validate_receipt

                consumed = 0.0
                for prior in previous:
                    if prior.id == attempt.id:
                        continue
                    if (
                        prior.native_accounting is None
                        and prior.resource_id is None
                        and prior.status in TERMINAL
                    ):
                        continue
                    validate_receipt(prior.native_accounting, prior.native_budget)
                    if prior.native_accounting["state"] == "unknown":
                        raise ValueError("Previous native time is unknown")
                    consumed += prior.native_accounting["native_seconds"]
                if (
                    consumed + attempt.native_budget["allowance_seconds"]
                    > config["study_budget"]["max_native_seconds"] + 1e-6
                ):
                    raise ValueError("Attempt allowance exceeds cumulative child limit")
            except (ValueError, KeyError, TypeError, AttributeError):
                await mark_terminal(
                    db,
                    run,
                    attempt,
                    "failed",
                    "试验预算或先前执行计时无法核实，拒绝启动",
                )
                continue
        if config.get("initialization"):
            try:
                from yoao.contracts.training.initialization import validate_pin

                pin = validate_pin(config["initialization"])
                if run.initialization_model_id != initialization.model_id(pin) or pin[
                    "project_id"
                ] != str(run.project_id):
                    raise ValueError("初始化来源引用与冻结配置不符")
                if not attempt.resume_from_id:
                    await initialization.validate_accepted(
                        db,
                        run.project_id,
                        pin,
                        config["framework"],
                        config["base_model"]["id"],
                        config["classes"],
                    )
            except (HTTPException, ValueError, KeyError, TypeError) as exc:
                reason = str(exc.detail) if isinstance(exc, HTTPException) else str(exc)
                error = "初始化来源校验失败：" + reason[:400]
                diagnostic = redact_text(error, ())
                await mark_terminal(
                    db,
                    run,
                    attempt,
                    "failed",
                    error,
                    failure=failure_receipt(
                        "input_mismatch",
                        "preparing",
                        run.config_digest,
                        diagnostic,
                        source="platform",
                    ),
                )
                continue
        from app.services import training_remote_channel as remote_channel

        claim_run_owner = attempt_storage_owner(run, attempt)
        remote_channel.ensure_transport_reachable(
            remote_channel.resolve_resource_transport(
                body.resource_id,
                owner_endpoint_url=claim_run_owner.ref.get("endpoint_url"),
            )
        )
        next_fence_epoch = int(lease.fence_epoch or 0) + 1
        attempt.claim_id = body.claim_id
        attempt.resource_id = body.resource_id
        attempt.lease_fence_epoch = next_fence_epoch
        token = claim_token(
            attempt,
            body.claim_id,
            resource_id=body.resource_id,
            fence_epoch=next_fence_epoch,
        )
        if _gpu_training_handoff_coordinator is not None and slot["device_kind"] in {
            "gpu",
            "mps",
        }:
            handoff_gen = await _preempt_inference_for_training(
                db,
                resource_id=body.resource_id,
                device_kind=slot["device_kind"],
                attempt_id=attempt.id,
                lease_token=token,
            )
            if handoff_gen is None:
                return None
        attempt.executor_id = body.executor_id
        attempt.boot_id = body.boot_id
        at = now()
        await data.claim_attempt(db, run.id, attempt.id, body, token, at)
        attempt.runtime = body.runtime
        attempt.started_at = attempt.heartbeat_at = at
        attempt.status = run.status = "preparing"
        lease.attempt_id = attempt.id
        lease.fence_epoch = next_fence_epoch
        await jobs.mark_running(db, run.async_job_id)
        return await assignment(
            db,
            run,
            attempt,
            ExecutorFence(
                executor_id=body.executor_id, boot_id=body.boot_id, lease_token=token
            ),
            replay=False,
            training_authority=training_authority,
        )
    return None


async def heartbeat(db, attempt_id, body, *, training_authority: TrainingAuthorityPort):
    lease, run, attempt = await fenced(db, attempt_id, body)
    await observe_lost(db, lease, run=run, attempt=attempt)
    lost = attempt.status == "lost"
    try:
        await authority(
            training_authority,
            project_id=run.project_id,
            actor_id=run.creator_id,
            api_key_id=run.authorization.get("api_key_id"),
        )
    except HTTPException as exc:
        if exc.status_code != 403:
            raise
        if not lost:
            run.status = attempt.status = "cancelling"
            run.error_message = "训练权限已撤销，正在停止执行"
            attempt.failure = failure_receipt(
                "authority_lost",
                "execution",
                run.config_digest,
                run.error_message,
                source="platform",
            )
        else:
            run.error_message = (
                "执行器心跳失联且训练权限已撤销，等待恢复或管理员带围栏强制释放"
            )
    attempt.heartbeat_at = now()
    metrics = None
    for event in body.events:
        outcome = await data.record_event(
            db,
            attempt.id,
            body,
            event.sequence,
            event.kind,
            event.model_dump(exclude={"sequence", "kind"}),
        )
        if outcome == "replay":
            continue
        if outcome == "conflict":
            raise HTTPException(status_code=409, detail="同一事件序号不能用于不同内容")
        if outcome == "gap":
            raise HTTPException(status_code=409, detail="事件序号不连续")
        if outcome == "epoch_bounds":
            raise HTTPException(status_code=422, detail="训练轮次超出冻结配置")
        if outcome != "accepted":
            data._stale()
        if run.status not in {"cancelling", "lost"}:
            run.status = attempt.status = (
                "training" if event.kind == "epoch" else event.kind
            )
        if event.kind == "epoch":
            metrics = {
                "epoch": event.epoch,
                "values": event.metrics,
                "validation_digest": run.config["validation_digest"],
            }
            total_epochs = max(
                1, int((run.config.get("parameters") or {}).get("epochs") or 1)
            )
            await jobs.update_progress(
                db,
                run.async_job_id,
                min(95, int(event.epoch / total_epochs * 95)),
            )
    await data.heartbeat_attempt(db, run, attempt, body, metrics=metrics)
    return {
        "stop": lost or run.status == "cancelling",
        "reason": "heartbeat_expired" if lost else run.error_message,
        "lease_ttl_seconds": await _lease_ttl_seconds(db),
    }


async def authorize_upload(db, attempt_id, body):
    from app.services import training_remote_channel as remote_channel

    lease, run, attempt = await fenced(db, attempt_id, body)
    owner = attempt_storage_owner(run, attempt)
    if len({item.name for item in body.artifacts}) != len(body.artifacts):
        raise HTTPException(status_code=422, detail="产物名称不能重复")
    inventory = {item.name: item.model_dump() for item in body.artifacts}
    if sum(item["size_bytes"] for item in inventory.values()) > 4 * 1024**3:
        raise HTTPException(status_code=422, detail="单次产物超过大小限制")
    if attempt.upload_inventory and attempt.upload_inventory != inventory:
        raise HTTPException(status_code=409, detail="已授权产物不能改写")
    resolution = remote_channel.resolve_resource_transport(
        attempt.resource_id,
        owner_endpoint_url=owner.ref.get("endpoint_url"),
    )
    remote_channel.ensure_transport_reachable(resolution)
    await data.authorize_attempt_upload(db, run.id, attempt.id, body, inventory)
    if run.status not in {"lost", "cancelling"}:
        run.status = attempt.status = "uploading"
        await jobs.update_progress(
            db, run.async_job_id, 95, extra_payload={"stage": "uploading"}
        )
    fence_epoch = int(attempt.lease_fence_epoch or lease.fence_epoch or 0)
    entries = [
        {
            "name": name,
            "key": artifact_key(owner, attempt.id, name),
            "sha256": spec["sha256"],
            "size_bytes": spec["size_bytes"],
            "metadata": {"sha256": spec["sha256"], "attempt-id": str(attempt.id)},
        }
        for name, spec in inventory.items()
    ]
    await db.commit()
    return await remote_channel.sign_executor_upload_urls(
        db,
        resolution=resolution,
        purpose="training",
        project_id=run.project_id,
        subject_id=attempt.id,
        lease_fence_epoch=fence_epoch,
        boot_id=body.boot_id,
        owner=owner,
        owner_purpose="training-run",
        owner_id=run.id,
        entries=entries,
        expires_in=600,
    )


async def authorize_checkpoint_upload(db, attempt_id, body):
    from app.services import training_remote_channel as remote_channel

    lease, run, attempt = await fenced(db, attempt_id, body)
    owner = attempt_storage_owner(run, attempt)
    if len(body.artifacts) != 1 or body.artifacts[0].role != "checkpoint":
        raise HTTPException(
            status_code=422, detail="渐进式检查点上传每次仅允许提交单个 checkpoint 产物"
        )
    spec = body.artifacts[0].model_dump()
    key = artifact_key(owner, attempt.id, spec["name"])
    resolution = remote_channel.resolve_resource_transport(
        attempt.resource_id,
        owner_endpoint_url=owner.ref.get("endpoint_url"),
    )
    remote_channel.ensure_transport_reachable(resolution)
    fence_epoch = int(attempt.lease_fence_epoch or lease.fence_epoch or 0)
    remote_channel.get_training_channel_store().record_attempt_checkpoint(
        attempt.id, spec
    )
    await db.commit()
    return await remote_channel.sign_executor_upload_urls(
        db,
        resolution=resolution,
        purpose="training",
        project_id=run.project_id,
        subject_id=attempt.id,
        lease_fence_epoch=fence_epoch,
        boot_id=body.boot_id,
        owner=owner,
        owner_purpose="training-run",
        owner_id=run.id,
        entries=[
            {
                "name": spec["name"],
                "key": key,
                "sha256": spec["sha256"],
                "size_bytes": spec["size_bytes"],
                "metadata": {"sha256": spec["sha256"], "attempt-id": str(attempt.id)},
            }
        ],
        expires_in=600,
    )


def _upload_urls(transport, owner, attempt, inventory):
    result = {}
    for name, spec in inventory.items():
        key = artifact_key(owner, attempt.id, name)
        metadata = {"sha256": spec["sha256"], "attempt-id": str(attempt.id)}
        result[name] = storage_io.sign_upload(
            transport,
            owner.bucket,
            key,
            size=spec["size_bytes"],
            metadata=metadata,
            expires_in=600,
        )
    return result


def verify_trainer_receipt_artifact(run, attempt, artifacts, *, transport=None):
    spec = artifacts.get("result.json")
    if not spec or spec.get("role") != "config":
        raise ValueError(
            "v3 success requires result.json trainer receipt with role=config"
        )
    from app.services.training_artifacts import read_json_artifact

    owner = attempt_storage_owner(run, attempt, spec["key"])
    raw = read_json_artifact(spec, attempt.id, bucket=owner.bucket, transport=transport)
    receipt = TrainReceiptV1.model_validate(raw)
    if receipt.status != "succeeded":
        raise ValueError("Trainer receipt status must be succeeded")
    if not receipt.artifacts:
        raise ValueError("Trainer receipt must attest produced artifacts")
    attested_roles: set[str] = set()
    for item in receipt.artifacts:
        if item.role == "input_membership":
            if item.filename != "input-membership.json":
                raise ValueError(
                    "input_membership artifact must be named input-membership.json"
                )
            continue
        if item.filename == "input-membership.json":
            raise ValueError("input-membership.json must use role='input_membership'")
        expected_role = "config" if item.role == "extra" else item.role
        uploaded = artifacts.get(item.filename)
        if (
            uploaded is None
            or uploaded.get("role") != expected_role
            or uploaded.get("sha256") != item.sha256
            or uploaded.get("size_bytes") != item.size_bytes
        ):
            raise ValueError(f"Trainer receipt artifact mismatch: {item.filename}")
        attested_roles.add(expected_role)
    if not {"weights", "checkpoint", "metrics"} <= attested_roles:
        raise ValueError("Trainer receipt must attest weights, checkpoint, and metrics")
    if (
        receipt.serving_compatibility is not None
        and receipt.serving_compatibility.framework != run.config["framework"]
    ):
        raise ValueError("Trainer receipt serving_compatibility framework mismatch")
    if isinstance(getattr(run, "config", None), dict) and run.config.get(
        "initialization"
    ):
        from yoao.contracts.training.initialization import verify_evidence

        if getattr(run, "initialization_model_id", None) != initialization.model_id(
            run.config["initialization"]
        ):
            raise ValueError("Native initialization model reference mismatch")
        native_spec = artifacts.get("native-config.json")
        if native_spec and native_spec.get("role") == "config":
            native_blob = read_json_artifact(
                native_spec, attempt.id, bucket=owner.bucket, transport=transport
            )
            verify_evidence(
                run.config,
                native_blob.get("evidence", {}).get("initialization"),
                resumed=bool(getattr(attempt, "resume_from_id", None)),
            )


def verify_input_artifact(run, attempt, artifacts, *, transport=None):
    """Verify actual native admission through the existing saved-owner manifest."""
    if input_contract(run.config) is None:
        return
    spec = artifacts.get("manifest.json")
    if not spec or spec["role"] != "manifest":
        raise ValueError("Successful training requires its execution manifest")
    from app.services.training_artifacts import read_json_artifact

    owner = attempt_storage_owner(run, attempt, spec["key"])
    manifest = read_json_artifact(
        spec, attempt.id, bucket=owner.bucket, transport=transport
    )
    if (
        manifest.get("run_id") != str(run.id)
        or manifest.get("attempt_id") != str(attempt.id)
        or manifest.get("config_digest") != run.config_digest
        or content_digest(manifest.get("config")) != run.config_digest
    ):
        raise ValueError("Execution manifest differs from its frozen attempt")
    verify_input_receipt(
        manifest.get("input_membership"), run.config, run.id, attempt.id
    )


async def finish(db, attempt_id, body, *, training_authority: TrainingAuthorityPort):
    lease, run, attempt = await fenced(db, attempt_id, body, allow_terminal=True)
    request_digest = content_digest(body.request_payload())
    if attempt.status in TERMINAL:
        if attempt.finish_request_digest != request_digest:
            raise HTTPException(status_code=409, detail="已结束的执行不能改写终态")
        return attempt
    if lease.attempt_id != attempt.id:
        raise HTTPException(status_code=409, detail="GPU 租约已变化")
    if body.failure and body.failure.config_digest != run.config_digest:
        raise HTTPException(status_code=422, detail="故障诊断与冻结配置不符")
    if attempt.native_budget:
        from yoao.contracts.training.budget import validate_receipt

        try:
            validate_receipt(body.native_accounting, attempt.native_budget)
            if (
                body.status == "succeeded"
                and body.native_accounting["state"] != "exact"
            ):
                raise ValueError("Successful native execution needs exact accounting")
        except (ValueError, KeyError, TypeError, AttributeError) as exc:
            raise HTTPException(
                status_code=422, detail="原生计算时间回执缺失或与冻结预算不符"
            ) from exc
    elif body.native_accounting is not None:
        raise HTTPException(status_code=422, detail="未预留预算的执行不能提交计时账本")
    status = "cancelled" if run.status == "cancelling" else body.status
    if status == "succeeded":
        await authority(
            training_authority,
            project_id=run.project_id,
            actor_id=run.creator_id,
            api_key_id=run.authorization.get("api_key_id"),
        )
    if attempt.run_id != run.id:
        raise HTTPException(status_code=409, detail="执行尝试不属于当前训练实验")
    owner = None
    if status == "succeeded" or getattr(run, "storage_ref", None) is not None:
        try:
            owner = attempt_storage_owner(run, attempt)
        except HTTPException as exc:
            if status == "succeeded" or exc.status_code != 409:
                raise
    artifacts = {}
    inventory = dict(attempt.upload_inventory) if owner else {}
    saved_ref = owner.ref if owner else None
    if owner and inventory:
        await db.commit()
    for name, spec in inventory.items():
        try:
            key = artifact_key(owner, attempt.id, name)
        except HTTPException:
            if status == "succeeded":
                raise
            continue
        try:
            await storage_io.run(
                db,
                owner,
                "training_artifact_verify",
                lambda transport: verify_artifact(
                    key, spec, attempt.id, bucket=owner.bucket, transport=transport
                ),
                source_boot=body.boot_id,
            )
        except Exception as exc:
            if status == "succeeded":
                raise HTTPException(
                    status_code=422, detail="产物尚未完整上传或摘要不匹配"
                ) from exc
            continue
        artifacts[name] = {**spec, "key": key}
        if spec["role"] == "telemetry":
            try:
                await storage_io.run(
                    db,
                    owner,
                    "training_artifact_verify",
                    lambda transport: verify_summary(
                        run, attempt, artifacts[name], transport=transport
                    ),
                    source_boot=body.boot_id,
                )
            except (ValueError, KeyError, TypeError) as exc:
                if status == "succeeded":
                    raise HTTPException(
                        status_code=422, detail="观测摘要产物与执行尝试不符"
                    ) from exc
                artifacts.pop(name)
    if status == "succeeded" and not {
        "weights",
        "checkpoint",
        "metrics",
        "config",
        "log",
    } <= {item["role"] for item in artifacts.values()}:
        raise HTTPException(status_code=422, detail="成功训练缺少必要产物")
    if status == "succeeded" and run.config.get("adapter_revision") == 3:
        try:
            await storage_io.run(
                db,
                owner,
                "training_artifact_verify",
                lambda transport: verify_trainer_receipt_artifact(
                    run, attempt, artifacts, transport=transport
                ),
                source_boot=body.boot_id,
            )
        except (ValueError, KeyError, TypeError, OSError) as exc:
            raise HTTPException(
                status_code=422, detail="训练器终态回执缺失或与已核验产物不符"
            ) from exc
    if status == "succeeded":
        try:
            await storage_io.run(
                db,
                owner,
                "training_artifact_verify",
                lambda transport: verify_input_artifact(
                    run, attempt, artifacts, transport=transport
                ),
                source_boot=body.boot_id,
            )
        except (ValueError, KeyError, TypeError, OSError) as exc:
            raise HTTPException(
                status_code=422, detail="训练实际接纳成员回执缺失或与冻结清单不符"
            ) from exc
    lease, run, attempt = await fenced(db, attempt_id, body, allow_terminal=True)
    if attempt.status in TERMINAL:
        if attempt.finish_request_digest != request_digest:
            raise HTTPException(status_code=409, detail="已结束的执行不能改写终态")
        return attempt
    if (
        lease.attempt_id != attempt.id
        or (owner is not None and attempt.upload_inventory != inventory)
        or (
            saved_ref is not None
            and attempt_storage_owner(run, attempt).ref != saved_ref
        )
    ):
        raise HTTPException(status_code=409, detail="产物核验期间执行归属或清单已变化")
    status = "cancelled" if run.status == "cancelling" else body.status
    if status == "succeeded":
        await authority(
            training_authority,
            project_id=run.project_id,
            actor_id=run.creator_id,
            api_key_id=run.authorization.get("api_key_id"),
        )
    failure = None
    error = None
    if status != "succeeded":
        if body.failure:
            failure = {
                **body.failure.model_dump(mode="json"),
                "diagnostic": redact_text(
                    body.failure.diagnostic,
                    (body.lease_token,),
                )[:1000],
            }
        error = (
            redact_text(
                body.error_message,
                (body.lease_token,),
            )[:1000]
            if body.error_message
            else None
        )
    at = now()
    await data.finish_executor_attempt(
        db,
        run.id,
        attempt.id,
        body,
        status,
        at,
        error,
        accounting=body.native_accounting,
        failure=failure,
        finish_digest=request_digest,
        artifacts=artifacts,
    )
    attempt.artifacts = artifacts
    attempt.native_accounting = body.native_accounting
    attempt.finish_request_digest = request_digest
    if status == "succeeded":
        attempt.failure = None
    elif failure is not None:
        attempt.failure = failure
    await _terminal_job(db, run, attempt, status, at, error)
    await _release_inference_after_training(
        resource_id=attempt.resource_id,
        attempt_id=attempt.id,
        process_exited=bool(getattr(body, "process_exited", False)),
        reason=f"training_{status}",
    )
    return attempt


async def admit(
    db,
    project_id,
    user: LearningActorContext | IdentityActorFacts,
    body: TrainingRunCreate,
    *,
    api_key_id=None,
):
    """Return the run and whether this admission created state to commit."""
    await claims.project_lock(db, project_id)
    await lock_project_manager(db, user.id, project_id)
    request_digest = content_digest(body.request_payload())
    existing = await data.run_request(db, project_id, body.request_id)
    if existing:
        if existing.request_digest != request_digest:
            raise HTTPException(status_code=409, detail="同一请求标识不能用于不同实验")
        return existing, False
    config = await frozen_config(db, project_id, body)
    origin = await recipes.origin_snapshot(db, project_id, body.origin, config)
    if body.preflight_digest != content_digest(config):
        raise HTTPException(
            status_code=409, detail="训练配置已变化或尚未检查，请重新预检"
        )
    run = await data.create_run(
        db,
        project_id=project_id,
        creator_id=user.id,
        dataset_id=body.dataset_id,
        initialization_model_id=initialization.model_id(config.get("initialization")),
        request_id=body.request_id,
        request_digest=request_digest,
        name=body.name,
        config=config,
        config_digest=content_digest(config),
        origin=origin,
        authorization={"api_key_id": api_key_id},
    )
    await allocate_storage(db, run)
    await new_attempt(db, run)
    return run, True


async def reserve_study_budget(db, attempt, run, allowance):
    from yoao.contracts.training.budget import POLICY_DIGEST, validate_budget

    budget = {
        "policy_digest": POLICY_DIGEST,
        "reservation_id": str(uuid.uuid4()),
        "attempt_id": str(attempt.id),
        "config_digest": run.config_digest,
        "allowance_seconds": float(allowance),
    }
    validate_budget(budget, attempt.id, run.config_digest)
    await data.reserve_study_attempt(db, run.id, attempt.id, budget)
    attempt.native_budget = budget


async def create_study_child(
    db,
    *,
    project_id,
    creator_id,
    study_id,
    dataset_id,
    initialization_model_id,
    request_id,
    request_digest,
    name,
    config,
    config_digest,
    origin,
    authorization,
    allowance,
):
    run = await data.create_run(
        db,
        project_id=project_id,
        creator_id=creator_id,
        study_id=study_id,
        dataset_id=dataset_id,
        initialization_model_id=initialization_model_id,
        request_id=request_id,
        request_digest=request_digest,
        name=name,
        config=config,
        config_digest=config_digest,
        origin=origin,
        authorization=authorization,
    )
    await allocate_storage(db, run)
    attempt = await new_attempt(db, run)
    await reserve_study_budget(db, attempt, run, allowance)
    return run


async def create_policy_child(
    db,
    *,
    project_id,
    creator_id,
    dataset_id,
    initialization_model_id,
    auto_trigger_id,
    request_digest,
    name,
    config,
    config_digest,
    origin,
    authorization,
):
    run = await data.create_run(
        db,
        project_id=project_id,
        creator_id=creator_id,
        dataset_id=dataset_id,
        initialization_model_id=initialization_model_id,
        auto_trigger_id=auto_trigger_id,
        request_id=auto_trigger_id,
        request_digest=request_digest,
        name=name,
        config=config,
        config_digest=config_digest,
        origin=origin,
        authorization=authorization,
    )
    await allocate_storage(db, run)
    await new_attempt(db, run)
    return run


async def _lock_run_in_global_order(db, project_id, run_id):
    """Acquire locks strictly in Lease -> Run -> Attempt order to prevent deadlocks."""
    locked_resource: str | None = None
    for _ in range(3):
        prelim_run = await load_run(db, project_id, run_id, lock=False)
        prelim_attempt = (
            await data.get_attempt(db, prelim_run.current_attempt_id)
            if prelim_run.current_attempt_id is not None
            else None
        )
        res_id = prelim_attempt.resource_id if prelim_attempt is not None else None
        if res_id and res_id != locked_resource:
            await lock_resource(db, res_id)
            locked_resource = res_id
        run = await load_run(db, project_id, run_id, lock=True)
        attempt = (
            await data.get_attempt(db, run.current_attempt_id, lock=True)
            if run.current_attempt_id is not None
            else None
        )
        actual_res = attempt.resource_id if attempt is not None else None
        if actual_res is None or actual_res == locked_resource:
            return run, attempt
    raise HTTPException(status_code=409, detail="训练执行状态并发变化，请重试")


async def cancel_study_child(db, run):
    prelim_attempt = (
        await data.get_attempt(db, run.current_attempt_id)
        if run.current_attempt_id is not None
        else None
    )
    if prelim_attempt is not None and prelim_attempt.resource_id:
        await lock_resource(db, prelim_attempt.resource_id)
    locked_run = await data.executor_run(db, run.id, lock=True)
    if locked_run is None:
        return
    attempt = (
        await data.get_attempt(db, locked_run.current_attempt_id, lock=True)
        if locked_run.current_attempt_id is not None
        else None
    )
    if locked_run.status == "queued" and attempt is not None:
        await mark_terminal(
            db, locked_run, attempt, "cancelled", "参数搜索已停止，未启动的试验已取消"
        )
        run.status = "cancelled"
    elif locked_run.status in ACTIVE - {"lost"} and attempt is not None:
        await data.cancel_attempt(db, locked_run, attempt)
        run.status = locked_run.status = attempt.status = "cancelling"


async def mark_study_manual_resume(db, run: data.RunFacts) -> None:
    await data.manual_resume(db, run.id, run.current_attempt_id, study=True)
    run.authorization = {**run.authorization, "study_manual_resume": True}


async def mark_policy_manual_resume(db, run: data.RunFacts) -> None:
    await data.manual_resume(db, run.id, run.current_attempt_id, study=False)
    run.authorization = {**run.authorization, "manual_resume": True}


async def cancel(
    db, project_id, run_id, user: LearningActorContext | IdentityActorFacts
):
    await lock_project_manager(db, user.id, project_id)
    run, attempt = await _lock_run_in_global_order(db, project_id, run_id)
    if run.status in TERMINAL:
        raise HTTPException(status_code=409, detail="训练实验已结束")
    if run.status == "lost" or (attempt is not None and attempt.status == "lost"):
        raise HTTPException(
            status_code=409,
            detail="执行器心跳失联，无法直接取消；请等待执行器恢复或由管理员带围栏强制释放 GPU 租约",
        )
    if run.status == "queued":
        await mark_terminal(db, run, attempt, "cancelled")
    else:
        await data.cancel_attempt(db, run, attempt)
        run.status = attempt.status = "cancelling"
    return run


async def force_release_lease(
    db,
    *,
    resource_id: str,
    expected_attempt_id: uuid.UUID | None = None,
    expected_fence_epoch: int | None = None,
    reason: str,
) -> dict:
    at = now()
    error = f"管理员带围栏强制释放 GPU 租约：{reason}"[:1000]
    failure = {
        "code": "admin_lease_force_released",
        "phase": "execution",
        "source": "platform",
        "diagnostic": error,
    }
    outcome = await data.force_release_lease(
        db,
        resource_id,
        expected_attempt_id=expected_attempt_id,
        expected_fence_epoch=expected_fence_epoch,
        at=at,
        error=error,
        failure=failure,
    )
    if not outcome["released"]:
        if outcome["fence_epoch"] is None:
            raise HTTPException(status_code=404, detail="GPU 租约不存在")
        raise HTTPException(
            status_code=409,
            detail={
                "code": "lease_fence_mismatch",
                "message": "GPU 租约代际或绑定尝试已变化",
                "fence_epoch": outcome["fence_epoch"],
                "attempt_id": (
                    str(outcome["attempt_id"])
                    if outcome["attempt_id"] is not None
                    else None
                ),
            },
        )
    if outcome["async_job_id"] is not None:
        await jobs.mark_failed(db, outcome["async_job_id"], error=error)
        await notify_job_terminal(db, job_id=outcome["async_job_id"])
    if _gpu_training_handoff_coordinator is not None and _is_accelerator_resource_id(
        resource_id
    ):
        from yoao_inference.gpu.training_handoff import TrainingExitProof

        state = _gpu_training_handoff_coordinator.get_state(resource_id)
        if state.handoff_generation > 0:
            await _gpu_training_handoff_coordinator.recover_training_handoff(
                resource_id,
                exit_proof=TrainingExitProof(
                    proven=True,
                    reason="admin_lease_force_released",
                    attempt_id=str(
                        outcome["attempt_id"] or state.training_attempt_id or ""
                    ),
                    handoff_generation=state.handoff_generation,
                    verification_state="operator_verified",
                ),
                force_on_lease_expiry=True,
            )
    return {
        "resource_id": resource_id,
        "fence_epoch": outcome["fence_epoch"],
        "released_run_id": outcome["run_id"],
        "released_attempt_id": outcome["attempt_id"],
    }


async def recover(db, attempt_id, body: ExecutorRecovery) -> None:
    if body.new_boot_id == body.boot_id:
        raise HTTPException(status_code=422, detail="恢复需要新的执行器启动身份")
    lease, run, attempt = await fenced(db, attempt_id, body, allow_terminal=True)
    if attempt.status in TERMINAL:
        if attempt.finish_request_digest is not None or (
            attempt.lease_fence_epoch is not None
            and int(lease.fence_epoch or 0) != int(attempt.lease_fence_epoch)
        ):
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "stale_attempt",
                    "message": "执行尝试或租约已变化，拒绝迟到恢复回报",
                },
            )
        return
    if lease.attempt_id != attempt.id:
        raise HTTPException(status_code=409, detail="GPU 租约已变化")
    from app.services import training_remote_channel as remote_channel

    recovered_artifacts: dict | None = None
    recorded_checkpoints = (
        remote_channel.get_training_channel_store().list_attempt_checkpoints(attempt.id)
    )
    if recorded_checkpoints and getattr(run, "storage_ref", None) is not None:
        try:
            owner = attempt_storage_owner(run, attempt)
        except HTTPException:
            owner = None
        if owner is not None:
            await db.commit()
            for cp_spec in recorded_checkpoints:
                try:
                    cp_key = artifact_key(owner, attempt.id, cp_spec["name"])
                    await storage_io.verify_checkpoint_upload(
                        db, owner, cp_key, cp_spec, attempt.id, boot_id=body.boot_id
                    )
                    recovered_artifacts = {cp_spec["name"]: {**cp_spec, "key": cp_key}}
                    break
                except Exception:
                    continue
            lease, run, attempt = await fenced(
                db, attempt_id, body, allow_terminal=True
            )
            if attempt.status in TERMINAL:
                return
            if lease.attempt_id != attempt.id:
                raise HTTPException(status_code=409, detail="GPU 租约已变化")
    status = "cancelled" if run.status == "cancelling" else "failed"
    error = "执行器重启，已通过独占资源锁确认旧进程退出"
    at = now()
    failure = failure_receipt(
        "execution_lost",
        "execution",
        run.config_digest,
        error,
        source="platform",
    )
    await data.finish_executor_attempt(
        db,
        run.id,
        attempt.id,
        body,
        status,
        at,
        error,
        failure=failure,
        artifacts=recovered_artifacts,
        recovery_boot=body.new_boot_id,
    )
    if recovered_artifacts is not None:
        attempt.artifacts = recovered_artifacts
    await _terminal_job(db, run, attempt, status, at, error)
    await _release_inference_after_training(
        resource_id=attempt.resource_id,
        attempt_id=attempt.id,
        process_exited=True,
        reason="executor_recovery_lock_verified",
    )


def trial_lease_token(resource_id: str, boot_id: uuid.UUID, claim_id: uuid.UUID) -> str:
    from app.core.master_key import training_lease_hmac_key

    secret = training_lease_hmac_key().encode("utf-8")
    return hmac.new(
        secret,
        f"trial:{resource_id}:{boot_id}:{claim_id}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()


async def claim_trial_for_executor(db, body) -> dict | None:
    from app.services.training_node_registry import TrainingNodeRegistry

    if db is None or not hasattr(db, "scalar"):
        return None
    slots = {
        slot["resource_id"]: slot
        for slot in configured_resource_slots(include_draining=True)
    }
    slot = slots.get(body.resource_id)
    if slot is None:
        return None
    lease = await lock_resource(db, body.resource_id)
    if lease.attempt_id is not None:
        return None
    draining = bool(
        slot.get("draining")
        or TrainingNodeRegistry().is_resource_draining(body.resource_id)
    )
    token = trial_lease_token(body.resource_id, body.boot_id, body.claim_id)
    token_sha = hashlib.sha256(token.encode("utf-8")).hexdigest()
    runtime = body.runtime if isinstance(body.runtime, dict) else {}
    modes = [
        str(m) for m in (runtime.get("execution_modes") or []) if isinstance(m, str)
    ]
    discovered_local = [
        dict(item)
        for item in (runtime.get("discovered_local_plugins") or [])
        if isinstance(item, dict)
    ]
    node_id = str(runtime.get("node_id") or "").strip() or None
    outcome = await TrainerPluginsPostgresData(db).claim_trial_job(
        {
            "resource_id": body.resource_id,
            "node_id": node_id,
            "executor_id": body.executor_id,
            "boot_id": str(body.boot_id),
            "claim_id": str(body.claim_id),
            "lease_token_sha256": token_sha,
            "recover_only": bool(body.recover_only or draining),
            "execution_modes": modes,
            "discovered_local_plugins": discovered_local,
        }
    )
    job = outcome.get("job")
    if not isinstance(job, dict):
        return None
    return {
        "trial_id": str(job["id"]),
        "lease_token": token,
        "execution_mode": job["execution_mode"],
        "plugin_id": job.get("plugin_id"),
        "image": job.get("artifact"),
        "package_path": job.get("package_path"),
        "artifact_identity": job.get("artifact_identity"),
        "manifest": job.get("manifest"),
        "capabilities_snapshot": job.get("capabilities_snapshot"),
        "timeout_seconds": 180.0,
    }


async def heartbeat_trial_for_executor(db, trial_id: uuid.UUID, body) -> dict:
    from app.services.trainer_plugins_data import TrainerPluginStoreError

    token_sha = hashlib.sha256(body.lease_token.encode("utf-8")).hexdigest()
    cleaned_logs = [
        redact_text(str(item), (body.lease_token,))[:1000] for item in (body.logs or [])
    ]
    try:
        hb_payload: dict[str, Any] = {
            "trial_id": str(trial_id),
            "executor_id": body.executor_id,
            "boot_id": str(body.boot_id),
            "lease_token_sha256": token_sha,
            "phase": body.phase,
            "logs": cleaned_logs,
        }
        if getattr(body, "log_start_seq", None) is not None:
            hb_payload["log_start_seq"] = int(body.log_start_seq)
        return await TrainerPluginsPostgresData(db).heartbeat_trial_job(hb_payload)
    except TrainerPluginStoreError as exc:
        if exc.reason == "stale_trial_attempt":
            raise HTTPException(
                status_code=409,
                detail={"code": "stale_attempt", "message": "试训尝试已过期或已终结"},
            ) from None
        raise HTTPException(status_code=exc.status_code, detail=exc.reason) from None


async def finish_trial_for_executor(db, trial_id: uuid.UUID, body) -> dict:
    from yoao.contracts.training.trainer_plugin import TrainerCapabilitiesV1
    from app.schemas.trainer_plugin import RegisterTrainerPluginRequest
    from app.services.trainer_plugins import (
        build_verified_qualification_report,
        count_inflight_runs_for_trainer,
        validate_registration_payload,
    )
    from app.services.trainer_plugins_data import TrainerPluginStoreError

    store = TrainerPluginsPostgresData(db)
    existing = await store.get_trial_job(trial_id)
    if existing is None:
        raise HTTPException(status_code=404, detail="试训任务不存在")
    token_sha = hashlib.sha256(body.lease_token.encode("utf-8")).hexdigest()
    cleaned_logs = [
        redact_text(str(item), (body.lease_token,))[:1000] for item in (body.logs or [])
    ]

    final_status = body.status
    if existing.get("cancel_requested") and final_status == "succeeded":
        final_status = "cancelled"

    plugin_id: str | None = existing.get("plugin_id")
    report: dict | None = None
    report_sha: str | None = None
    result_plugin_json: dict | None = None
    err_code = body.error_code
    err_msg = (
        redact_text(
            body.error_message,
            (body.lease_token,),
        )[:1000]
        if body.error_message
        else None
    )

    if final_status == "succeeded" and existing["status"] == "running":
        try:
            raw_manifest = body.manifest or existing.get("manifest")
            raw_caps = body.capabilities_snapshot or existing.get(
                "capabilities_snapshot"
            )
            trial_evidence = body.trial_evidence
            if not isinstance(raw_manifest, dict) or not isinstance(raw_caps, dict):
                raise ValueError("试训回执缺少插件 manifest 或 capabilities_snapshot")
            if not isinstance(trial_evidence, dict):
                raise ValueError("试训回执缺少 trial_evidence")
            clean_manifest = dict(raw_manifest)
            clean_manifest.pop("artifact", None)
            caps_model = TrainerCapabilitiesV1.model_validate(raw_caps)
            exec_mode = existing["execution_mode"]
            verified_identity: dict[str, Any] | None = None
            if exec_mode == "local_process":
                from app.services.trainer_plugins import (
                    local_artifact_identity_matches,
                    normalize_local_artifact_identity,
                )

                expected_identity = existing.get("artifact_identity")
                reported_identity = body.artifact_identity or expected_identity
                if not isinstance(expected_identity, dict):
                    raise ValueError("本地试训任务缺少冻结的制品身份")
                verified_identity = normalize_local_artifact_identity(
                    reported_identity,
                    expected_plugin_id=expected_identity.get("plugin_id"),
                    fallback_node_id=expected_identity.get("node_id"),
                    fallback_resource_id=existing.get("resource_id")
                    or expected_identity.get("resource_id"),
                )
                if not local_artifact_identity_matches(
                    expected_identity, verified_identity
                ):
                    raise ValueError("执行器上报的本地制品摘要与冻结试训目标不一致")
            resolved_icon_url: str | None = None
            declared_icon = clean_manifest.get("icon")
            if isinstance(declared_icon, str) and declared_icon.strip():
                import base64 as _base64
                from app.services.plugin_icon_store import (
                    PluginIconError,
                    PluginIconStore,
                    resolve_verified_catalog_icon_for_artifact,
                    sanitize_and_publish_icon,
                )

                raw_icon_b64 = getattr(body, "icon_base64", None)
                if isinstance(raw_icon_b64, str) and raw_icon_b64.strip():
                    try:
                        decoded_icon = _base64.b64decode(
                            raw_icon_b64.strip().encode("ascii"), validate=True
                        )
                        published_icon = await sanitize_and_publish_icon(
                            db, decoded_icon, declared_icon.strip()
                        )
                        resolved_icon_url = published_icon.icon_url
                    except (PluginIconError, ValueError):
                        resolved_icon_url = None
                elif exec_mode == "container" and existing.get("artifact"):
                    from app.services.custom_plugin_catalog import (
                        CustomPluginCatalogStorePostgresData,
                    )
                    from app.services.plugin_catalog_sync import (
                        get_cached_official_plugin_catalog,
                    )

                    catalog_items: list[dict[str, Any]] = [
                        item.model_dump(mode="python")
                        for item in get_cached_official_plugin_catalog().items
                    ]
                    try:
                        custom_entries = await CustomPluginCatalogStorePostgresData(
                            db
                        ).list_entries()
                        catalog_items.extend(
                            entry.model_dump(mode="python") for entry in custom_entries
                        )
                    except Exception:
                        pass
                    matched_url = resolve_verified_catalog_icon_for_artifact(
                        artifact=existing.get("artifact"),
                        catalog_items=catalog_items,
                    )
                    if matched_url and await PluginIconStore.exists_by_url(
                        db, matched_url
                    ):
                        resolved_icon_url = matched_url

            reg_payload = validate_registration_payload(
                RegisterTrainerPluginRequest(
                    manifest=clean_manifest,
                    capabilities_snapshot=caps_model,
                    execution_mode=exec_mode,
                    source_tier=existing["source_tier"],
                    artifact=existing.get("artifact"),
                    approved_artifact=verified_identity,
                    icon_url=resolved_icon_url,
                ),
                enforce_catalog_source_tier=True,
            )
            plugin_id = reg_payload["plugin_id"]
            registered = await store.register_plugin(reg_payload)
            report, report_sha = build_verified_qualification_report(
                registered,
                trial_evidence=trial_evidence,
                image_id=body.image_id,
            )
            qualified = await store.qualify_plugin(
                {
                    "plugin_id": registered.plugin_id,
                    "expected_revision": registered.revision,
                    "qualification_report_sha256": report_sha,
                    "qualification_report": report,
                }
            )
            final_record = qualified
            should_auto_enable = (
                bool(existing.get("auto_enable"))
                and existing.get("security_profile") == "default"
            )
            if should_auto_enable:
                current_enabled = await store.get_enabled_by_framework(
                    qualified.framework_id
                )
                active_pid = (
                    current_enabled.plugin_id
                    if current_enabled is not None
                    else qualified.plugin_id
                )
                inflight = await count_inflight_runs_for_trainer(
                    db,
                    plugin_id=active_pid,
                    framework_id=qualified.framework_id,
                )
                if inflight == 0:
                    final_record = await store.transition_plugin(
                        {
                            "plugin_id": qualified.plugin_id,
                            "expected_revision": qualified.revision,
                            "target_status": "enabled",
                        }
                    )
            result_plugin_json = final_record.model_dump(mode="json")
        except (ValueError, TrainerPluginStoreError) as exc:
            final_status = "failed"
            err_code = "trial_qualification_rejected"
            err_msg = str(exc)[:1000]
            if plugin_id:
                live = await store.get_plugin(plugin_id)
                if live is not None and live.status == "enabled":
                    await store.clear_plugin_candidate(plugin_id)
    elif final_status in {"failed", "cancelled"} and plugin_id:
        live = await store.get_plugin(plugin_id)
        if live is not None and live.status == "enabled":
            await store.clear_plugin_candidate(plugin_id)

    try:
        return await store.finish_trial_job(
            {
                "trial_id": str(trial_id),
                "executor_id": body.executor_id,
                "boot_id": str(body.boot_id),
                "lease_token_sha256": token_sha,
                "status": final_status,
                "exit_code": body.exit_code,
                "plugin_id": plugin_id,
                "manifest": body.manifest,
                "capabilities_snapshot": body.capabilities_snapshot,
                "artifact_identity": body.artifact_identity,
                "trial_evidence": body.trial_evidence,
                "qualification_report": report,
                "qualification_report_sha256": report_sha,
                "result_plugin": result_plugin_json,
                "error_code": err_code,
                "error_message": err_msg,
                "logs": cleaned_logs,
                **(
                    {"log_start_seq": int(body.log_start_seq)}
                    if getattr(body, "log_start_seq", None) is not None
                    else {}
                ),
            }
        )
    except TrainerPluginStoreError as exc:
        if exc.reason == "stale_trial_attempt":
            raise HTTPException(
                status_code=409,
                detail={"code": "stale_attempt", "message": "试训尝试已过期或已终结"},
            ) from None
        raise HTTPException(status_code=exc.status_code, detail=exc.reason) from None


async def recover_trial_for_executor(db, trial_id: uuid.UUID, body) -> dict:
    from app.services.trainer_plugins_data import TrainerPluginStoreError

    store = TrainerPluginsPostgresData(db)
    existing = await store.get_trial_job(trial_id)
    if existing is None:
        raise HTTPException(status_code=404, detail="试训任务不存在")
    token_sha = hashlib.sha256(body.lease_token.encode("utf-8")).hexdigest()
    try:
        recovered = await store.recover_trial_job(
            {
                "trial_id": str(trial_id),
                "executor_id": body.executor_id,
                "boot_id": str(body.boot_id),
                "new_boot_id": str(body.new_boot_id),
                "lease_token_sha256": token_sha,
            }
        )
    except TrainerPluginStoreError as exc:
        if exc.reason == "stale_trial_attempt":
            raise HTTPException(
                status_code=409,
                detail={"code": "stale_attempt", "message": "试训尝试已过期或已终结"},
            ) from None
        raise HTTPException(status_code=exc.status_code, detail=exc.reason) from None
    plugin_id = existing.get("plugin_id")
    if isinstance(plugin_id, str) and plugin_id:
        live = await store.get_plugin(plugin_id)
        if live is not None and live.status == "enabled":
            await store.clear_plugin_candidate(plugin_id)
    return recovered
