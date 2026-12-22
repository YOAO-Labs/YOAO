"""Frozen native previews with an independent CPU lease and expiring evidence."""

from __future__ import annotations

from app.services import training_storage_io as storage_io
from app.services import storage_access

import hashlib
import logging
import tempfile
from collections import Counter
from datetime import timedelta
from pathlib import PurePosixPath
from typing import Any

from fastapi import HTTPException
from PIL import Image
from training_contract.observability import redact_text
from training_contract.preview import (
    LIMITS,
    POLICY,
    POLICY_DIGEST,
    input_digest,
    validate_request,
)
from training_contract.trainer_plugin import TRAINER_PROTOCOL_VERSION

from app.config import settings
from app.schemas.training_preview import (
    PreviewFinish,
    TrainingPreviewOut,
    TrainingPreviewReport,
)
from app.schemas.training_run import ExecutorFence, TrainingRunCreate
from app.services import jobs_lifecycle_data as jobs, training_runs as training
from app.services import training_adapters as adapters
from app.services import training_claims as claims
from app.services import training_dataset_data as datasets
from app.services import training_preview_data as data
from app.services.async_job_notify import notify_job_terminal
from app.services.storage import storage_service as storage
from app.services import training_dataset_storage, training_preview_storage
from app.services.training_artifacts import read_json_artifact
from app.services.training_dataset_bridge import (
    TrainingDatasetError,
    content_digest,
    detection_labels,
)
from app.services.training_authority_contract import TrainingAuthorityPort

ACTIVE = {"queued", "running", "cancelling", "lost"}
TERMINAL = {"succeeded", "failed", "cancelled", "expired"}
_GENERATE_KEY = object()
now = training.now
log = logging.getLogger(__name__)


def resource_id():
    return settings.training_node_id + "/augmentation-preview/cpu-0"


def configured_preview_resource_ids(
    *, include_draining: bool = False
) -> tuple[str, ...]:
    from app.services.training_node_registry import TrainingNodeRegistry

    result: list[str] = [resource_id()]
    seen: set[str] = set(result)
    for res_id in TrainingNodeRegistry().active_preview_resource_ids(
        include_draining=include_draining
    ):
        if res_id not in seen:
            seen.add(res_id)
            result.append(res_id)
    return tuple(result)


def _effective_values(config):
    return dict(
        (config.get("configuration") or {}).get("effective_values")
        or config.get("parameters")
        or {}
    )


def _mosaic_closed(config, epoch):
    values = _effective_values(config)
    close = values.get("close_mosaic", 0)
    epochs = values.get("epochs", (config.get("parameters") or {}).get("epochs", 1))
    return bool(type(close) is int and close > 0 and epoch > epochs - close)


def _preview_runtime_config(config):
    plugin = config.get("trainer_plugin")
    if isinstance(plugin, dict):
        return {**config, "trainer_plugin": {**plugin, "requires_gpu": False}}
    return config


def qualified_runtime(runtime):
    from app.services.training_node_registry import TrainingNodeRegistry

    protocols = runtime.get("trainer_protocols", [])
    modes = runtime.get("execution_modes", [])
    executor_ready = bool(
        settings.training_enabled
        and (
            adapters.training_executor_configured(include_draining=True)
            or TrainingNodeRegistry().has_active_preview_slots(include_draining=True)
        )
    )
    return bool(
        executor_ready
        and runtime.get("executor_protocol") == 3
        and runtime.get("preview_protocol") == 1
        and runtime.get("preview_policy_digest") == POLICY_DIGEST
        and isinstance(protocols, list)
        and TRAINER_PROTOCOL_VERSION in protocols
        and isinstance(modes, list)
        and bool(modes)
    )


async def _select_preview_lease(db, *, runtime_config: dict | None = None):
    candidates: list[tuple[str, Any]] = []
    for res_id in configured_preview_resource_ids(include_draining=False):
        lease = await data.get_lease(db, res_id)
        candidates.append((res_id, lease))
    for res_id, lease in candidates:
        caps = _capabilities(lease, target_resource_id=res_id)
        if not caps["online"] or caps["busy"]:
            continue
        if runtime_config is not None and not training.runtime_compatible(
            runtime_config, lease.runtime
        ):
            continue
        return res_id, lease
    for res_id, lease in candidates:
        caps = _capabilities(lease, target_resource_id=res_id)
        if not caps["online"]:
            continue
        if runtime_config is not None and not training.runtime_compatible(
            runtime_config, lease.runtime
        ):
            continue
        return res_id, lease
    if candidates:
        return candidates[0]
    return resource_id(), await data.get_lease(db, resource_id())


async def capabilities(db):
    res_id, lease = await _select_preview_lease(db)
    return _capabilities(lease, target_resource_id=res_id)


def _capabilities(lease, *, target_resource_id: str | None = None):
    qualified = bool(lease and qualified_runtime(lease.runtime))
    online = bool(
        qualified
        and lease.last_seen_at
        and lease.last_seen_at > now() - timedelta(seconds=30)
    )
    resolved_res = (
        target_resource_id
        or (getattr(lease, "resource_id", None) if lease is not None else None)
        or resource_id()
    )
    return dict(
        qualified=qualified,
        online=online,
        busy=bool(lease and lease.preview_id),
        resource_id=resolved_res,
        policy=POLICY,
        policy_digest=POLICY_DIGEST,
        reason=None if online else "受控执行器尚未上报已验证的原生 CPU 预览能力",
    )


def select_sources(version, seed):
    manifest, snapshot = version.manifest, version.snapshot
    if snapshot.get("classes") != manifest.get("classes"):
        raise ValueError("冻结类别映射缺失或与训练包不符")
    frozen = {str(sample["task_id"]): sample for sample in snapshot.get("samples", [])}
    members = [
        member
        for member in manifest.get("samples", [])
        if member.get("split") == "train"
    ]
    ranked = sorted(
        members,
        key=lambda member: hashlib.sha256(
            f"{seed}:{member['task_id']}:{member.get('sha256')}".encode()
        ).hexdigest(),
    )
    skipped, selected, inspected = Counter(), [], 0
    total_bytes = total_pixels = total_boxes = 0
    for member in ranked[: LIMITS["candidate_scan"]]:
        inspected += 1
        try:
            task_id = str(member["task_id"])
            source = frozen[task_id]
            width, height, size = (
                member[key] for key in ("width", "height", "size_bytes")
            )
            if any(type(v) is not int or v <= 0 for v in (width, height, size)):
                raise ValueError("frozen_metadata_unavailable")
            pixels = width * height
            if size > LIMITS["source_bytes"] or pixels > LIMITS["source_pixels"]:
                skipped["source_resource_bound"] += 1
                continue
            if not isinstance(source.get("annotations"), list):
                raise ValueError("frozen_labels_unavailable")
            if len(source["annotations"]) > LIMITS["source_boxes"]:
                skipped["source_object_bound"] += 1
                continue
            labels = detection_labels(source["annotations"], manifest["classes"])
            if hashlib.sha256(labels.encode()).hexdigest() != member["label_sha256"]:
                raise ValueError("frozen_label_digest")
            boxes = len(labels.splitlines())
            if (
                total_bytes + size > LIMITS["pool_bytes"]
                or total_pixels + pixels > LIMITS["pool_pixels"]
                or total_boxes + boxes > LIMITS["pool_boxes"]
            ):
                skipped["pool_resource_bound"] += 1
                continue
            image_path = f"images/train/{task_id}{PurePosixPath(member['image_path']).suffix.lower()}"
            if PurePosixPath(image_path).suffix not in {
                ".jpg",
                ".jpeg",
                ".png",
                ".bmp",
                ".tif",
                ".tiff",
                ".webp",
            }:
                raise ValueError("unqualified_image_format")
            sha = member["sha256"]
            if (
                not isinstance(sha, str)
                or len(sha) != 64
                or any(c not in "0123456789abcdef" for c in sha)
            ):
                raise ValueError("frozen_image_digest")
            selected.append(
                dict(
                    task_id=task_id,
                    image_path=image_path,
                    label_path=f"labels/train/{task_id}.txt",
                    media_key=training_dataset_storage.resolve(version).key(
                        f"media/{task_id}"
                    ),
                    sha256=sha,
                    label_sha256=member["label_sha256"],
                    size_bytes=size,
                    width=width,
                    height=height,
                    labels=labels,
                )
            )
            total_bytes += size
            total_pixels += pixels
            total_boxes += boxes
            if len(selected) == LIMITS["sources"]:
                break
        except (KeyError, TypeError, ValueError, TrainingDatasetError):
            skipped["frozen_metadata_or_labels_unavailable"] += 1
    if not selected:
        raise ValueError("冻结训练分区没有满足预览上限且保留完整标签的素材")
    return selected, dict(
        training_members=len(members),
        inspected=inspected,
        selected=len(selected),
        skipped=dict(skipped),
    )


async def create(db, project, user, body, api_key_id):
    request = body.model_dump(mode="json")
    request_digest = content_digest(request)
    existing = await data.request_preview(db, project.id, body.request_id)
    if existing:
        if (
            existing.request_digest != request_digest
            or existing.creator_id != user.id
            or existing.authorization.get("api_key_id")
            != (str(api_key_id) if api_key_id else None)
        ):
            raise HTTPException(
                status_code=409, detail="同一预览请求标识不能用于不同输入或身份"
            )
        return existing
    if await data.active_count(db, project.id) >= 3:
        raise HTTPException(
            status_code=409, detail="项目已有三个预览待完成，请先取消或等待"
        )
    run_body = TrainingRunCreate(
        name="原生增强预览",
        dataset_id=body.dataset_id,
        framework=body.framework,
        base_model=body.base_model,
        configuration=body.configuration,
        request_id=body.request_id,
    )
    config, version = await training.frozen_inputs(
        db, project.id, run_body, observe_members=False
    )
    try:
        validate_request(config, body.seed, body.epoch, body.count)
        sources, summary = select_sources(version, body.seed)
    except (ValueError, TrainingDatasetError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    preview_cfg = _preview_runtime_config(config)
    selected_resource_id, lease = await _select_preview_lease(
        db, runtime_config=preview_cfg
    )
    caps = _capabilities(lease, target_resource_id=selected_resource_id)
    if not caps["online"] or not training.runtime_compatible(
        preview_cfg, lease.runtime
    ):
        raise HTTPException(
            status_code=409, detail=caps["reason"] or "预览镜像与当前训练配置不一致"
        )
    spec = dict(
        config=config,
        config_digest=content_digest(config),
        native_values=_effective_values(config),
        dataset_snapshot_digest=version.snapshot_digest,
        policy_digest=POLICY_DIGEST,
        seed=body.seed,
        epoch=body.epoch,
        count=body.count,
        sources=sources,
        pool_summary=summary,
        **(
            {"trainer_plugin": config["trainer_plugin"]}
            if config.get("trainer_plugin")
            else {}
        ),
    )
    preview = await data.create_preview(
        db,
        project_id=project.id,
        dataset_id=body.dataset_id,
        creator_id=user.id,
        request_id=body.request_id,
        request_digest=request_digest,
        request=request,
        input_digest=input_digest(spec),
        spec=spec,
        authorization={"api_key_id": str(api_key_id) if api_key_id else None},
        resource_id=selected_resource_id,
        expires_at=now() + timedelta(seconds=LIMITS["ttl_seconds"]),
    )
    try:
        await training_preview_storage.allocate(db, preview)
        await data.pin_storage(db, preview.id, preview.storage_ref)
    except TrainingDatasetError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"code": exc.code, "message": str(exc)},
        ) from None
    job = await jobs.create_job(
        db,
        kind="training_preview",
        user_id=user.id,
        project_id=project.id,
        payload={
            "preview_id": str(preview.id),
            "dataset_id": str(body.dataset_id),
            "stage": "queued",
        },
    )
    await data.attach_job(db, preview.id, job.id)
    preview.async_job_id = job.id
    return preview


async def lock_resource(db, target_resource_id: str | None = None):
    return await data.get_lease(db, target_resource_id or resource_id(), lock=True)


def token_for(
    preview,
    claim_id,
    *,
    resource_id_override: str | None = None,
    fence_epoch: int | None = None,
):
    from app.core.master_key import training_preview_lease_hmac_key
    from app.services.training_lease_tokens import issue_versioned_lease_token

    lease_key = f"hkdf1:{training_preview_lease_hmac_key()}"
    resolved_resource = str(
        resource_id_override
        if resource_id_override is not None
        else (getattr(preview, "resource_id", "") or resource_id())
    )
    resolved_fence = (
        int(fence_epoch)
        if fence_epoch is not None
        else int(getattr(preview, "lease_fence_epoch", 0) or 0)
    )
    return issue_versioned_lease_token(
        domain="preview",
        resource_id=resolved_resource,
        subject_id=str(preview.id),
        claim_id=str(claim_id),
        fence_token=resolved_fence,
        keyring_raw=lease_key,
    )


def candidate_preview_tokens(
    preview,
    claim_id,
    *,
    resource_id_override: str | None = None,
    fence_epoch: int | None = None,
) -> list[str]:
    from app.core.master_key import training_preview_lease_hmac_key
    from app.services.training_lease_tokens import candidate_versioned_lease_tokens

    lease_key = f"hkdf1:{training_preview_lease_hmac_key()}"
    resolved_resource = str(
        resource_id_override
        if resource_id_override is not None
        else (getattr(preview, "resource_id", "") or resource_id())
    )
    resolved_fence = (
        int(fence_epoch)
        if fence_epoch is not None
        else int(getattr(preview, "lease_fence_epoch", 0) or 0)
    )
    return candidate_versioned_lease_tokens(
        domain="preview",
        resource_id=resolved_resource,
        subject_id=str(preview.id),
        claim_id=str(claim_id),
        fence_token=resolved_fence,
        keyring_raw=lease_key,
    )


async def terminal(db, preview, status, error=None):
    at = now()
    await data.finish_queued(db, preview.id, status, at, error)
    await _terminal_job(db, preview, status, at, error)


async def _terminal_job(db, preview, status, at, error):
    preview.status, preview.error_message, preview.completed_at = status, error, at
    if status == "succeeded":
        await jobs.mark_complete(
            db, preview.async_job_id, result={"preview_id": str(preview.id)}
        )
    elif status == "cancelled":
        await jobs.mark_cancelled(db, preview.async_job_id)
    else:
        await jobs.mark_failed(db, preview.async_job_id, error=error or "原生预览失败")
    await notify_job_terminal(db, job_id=preview.async_job_id)


_LOST_HEARTBEAT_MESSAGE = "执行器心跳失联；CPU 租约保留，等待确认进程退出"


def due_to_stop(preview):
    if preview.expires_at <= now():
        return "原生预览已过期，正在停止执行"
    if (
        preview.started_at
        and preview.started_at + timedelta(seconds=LIMITS["execution_seconds"]) <= now()
    ):
        return "原生预览超过执行时限，正在停止执行"
    if preview.status == "cancelling":
        return preview.error_message or "已请求取消原生预览"
    if (
        preview.status == "lost"
        and preview.error_message
        and preview.error_message != _LOST_HEARTBEAT_MESSAGE
    ):
        return preview.error_message
    return None


async def assignment(
    db,
    preview,
    proof: ExecutorFence,
    *,
    replay: bool,
    training_authority: TrainingAuthorityPort,
    stop=False,
):
    from app.services import training_remote_channel as remote_channel

    urls = {}
    ownership = {
        "tenant_id": "default",
        "project_id": str(preview.project_id),
        "dataset_id": str(preview.dataset_id),
        "snapshot_digest": str(preview.spec.get("dataset_snapshot_digest") or ""),
        "manifest_digest": str(
            (preview.spec.get("config") or {}).get("dataset_digest") or ""
        ),
        "package_sha256": str(
            (preview.spec.get("config") or {}).get("dataset_sha256") or ""
        ),
    }
    if not stop:
        storage_owner(preview)
        version = await datasets.read_version_facts(
            db, preview.dataset_id, project_id=preview.project_id
        )
        try:
            if version is None or version.project_id != preview.project_id:
                raise TrainingDatasetError(
                    "training_storage_dataset_mismatch",
                    "冻结训练版本不属于当前项目",
                    status_code=409,
                )
            owner = training_dataset_storage.resolve(version)
            for source in preview.spec["sources"]:
                owner.contains(source["media_key"])
                if source["media_key"] != owner.key(f"media/{source['task_id']}"):
                    raise TrainingDatasetError(
                        "training_storage_invalid_key",
                        "预览图片与固定训练样本不一致",
                        status_code=409,
                    )
        except TrainingDatasetError as exc:
            raise HTTPException(
                status_code=exc.status_code,
                detail={"code": exc.code, "message": str(exc)},
            ) from None
        resolution = remote_channel.resolve_resource_transport(
            preview.resource_id or resource_id(),
            owner_endpoint_url=owner.ref.get("endpoint_url"),
        )
        remote_channel.ensure_transport_reachable(resolution)
        fence_epoch = int(getattr(preview, "lease_fence_epoch", 0) or 0)

        async def fail_unissued(exc):
            _, current = await fenced(db, preview.id, proof)
            if (
                current.async_job_id != preview.async_job_id
                or not await claims.unissued_assignment(
                    db, preview, current, preview.async_job_id, preview_id=preview.id
                )
            ):
                return
            error = redact_text(
                f"预览材料签发或通道分发失败：{exc}",
                (proof.lease_token,),
            )[:1000]
            await finish(
                db,
                current.id,
                PreviewFinish(
                    **proof.model_dump(),
                    status="failed",
                    process_exited=True,
                    error_message=error,
                ),
                training_authority=training_authority,
            )

        async with claims.material_dispatch(
            db, preview.async_job_id, replay=replay, fail_unissued=fail_unissued
        ):
            for source in preview.spec["sources"]:
                urls[
                    source["task_id"]
                ] = await remote_channel.sign_executor_download_url(
                    db,
                    resolution=resolution,
                    purpose="preview",
                    project_id=preview.project_id,
                    subject_id=preview.id,
                    lease_fence_epoch=fence_epoch,
                    owner=owner,
                    owner_purpose="training-dataset",
                    owner_id=version.id,
                    artifact_name=source.get("image_path") or str(source["task_id"]),
                    object_key=source["media_key"],
                    sha256=source["sha256"],
                    size_bytes=source.get("size_bytes"),
                    expires_in=min(int(LIMITS["execution_seconds"]), 600),
                )
        await fenced(db, preview.id, proof)
    issued_at = preview.started_at or now()
    return dict(
        preview_id=str(preview.id),
        lease_token=proof.lease_token,
        lease_ttl_seconds=30,
        lease_expires_at=(issued_at + timedelta(seconds=30)).isoformat(),
        input_digest=preview.input_digest,
        dataset_ownership=ownership,
        spec=preview.spec,
        source_urls=urls,
        stop=stop,
    )


async def claim(db, body, *, training_authority: TrainingAuthorityPort):
    from app.services.training_node_registry import TrainingNodeRegistry

    allowed_preview_resources = set(
        configured_preview_resource_ids(include_draining=True)
    )
    if body.resource_id not in allowed_preview_resources:
        raise HTTPException(status_code=409, detail="CPU 预览资源不属于当前节点")
    lease = await lock_resource(db, body.resource_id)
    if lease.preview_id:
        preview = await data.executor_preview(db, lease.preview_id)
        if (preview.executor_id, preview.boot_id, preview.claim_id) == (
            body.executor_id,
            body.boot_id,
            body.claim_id,
        ):
            replay_fence = (
                preview.lease_fence_epoch
                if preview.lease_fence_epoch is not None
                else int(lease.fence_epoch or 0)
            )
            for candidate in candidate_preview_tokens(
                preview,
                body.claim_id,
                resource_id_override=preview.resource_id or body.resource_id,
                fence_epoch=replay_fence,
            ):
                proof = ExecutorFence(
                    executor_id=body.executor_id,
                    boot_id=body.boot_id,
                    lease_token=candidate,
                )
                if await data.preview_matches(db, preview.id, proof):
                    break
            else:
                raise HTTPException(
                    status_code=409, detail="执行器密钥变化，CPU 租约需要协调"
                )
            _, preview = await fenced(db, preview.id, proof)
            stop = bool(due_to_stop(preview))
            try:
                await training.authority(
                    training_authority,
                    project_id=preview.project_id,
                    actor_id=preview.creator_id,
                    api_key_id=preview.authorization.get("api_key_id"),
                )
            except HTTPException as exc:
                if exc.status_code != 403:
                    raise
                stop = True
            if not stop:
                try:
                    storage_owner(preview)
                except HTTPException as exc:
                    if exc.status_code != 409:
                        raise
                    stop = True
            await claims.record_replay(db, preview.async_job_id)
            return await assignment(
                db,
                preview,
                proof,
                stop=stop,
                replay=True,
                training_authority=training_authority,
            )
        return None
    if body.recover_only:
        return None
    if not qualified_runtime(body.runtime):
        raise HTTPException(
            status_code=409, detail="执行器未通过当前 CPU 预览协议与镜像验证"
        )
    await data.observe_executor(db, body, now())
    if TrainingNodeRegistry().is_resource_draining(body.resource_id):
        return None
    candidates = await data.queue(db, body.resource_id)
    for preview in candidates:
        if preview.expires_at <= now():
            await terminal(db, preview, "cancelled", "原生预览排队期间已过期")
            continue
        if not training.runtime_compatible(
            _preview_runtime_config(preview.spec["config"]), body.runtime
        ):
            continue
        if db is not None and hasattr(db, "scalar"):
            from app.services.trainer_plugins import (
                verify_local_plugin_matches_runtime,
                verify_record_qualification_evidence,
            )
            from app.services.trainer_plugins_data import TrainerPluginsPostgresData

            preview_plugin_cfg = (preview.spec.get("config") or {}).get(
                "trainer_plugin"
            )
            if isinstance(preview_plugin_cfg, dict):
                preview_plugin_id = preview_plugin_cfg.get("plugin_id")
                current_plugin = (
                    await TrainerPluginsPostgresData(db).get_plugin(preview_plugin_id)
                    if isinstance(preview_plugin_id, str) and preview_plugin_id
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
                    != preview_plugin_cfg.get("capabilities_digest")
                    or current_plugin.artifact != preview_plugin_cfg.get("artifact")
                    or (
                        current_plugin.execution_mode == "local_process"
                        and current_plugin.approved_artifact
                        != preview_plugin_cfg.get("approved_artifact")
                    )
                ):
                    await terminal(
                        db,
                        preview,
                        "cancelled",
                        "训练器插件已停用、退役或定义已变更，取消排队预览",
                    )
                    continue
                if not verify_local_plugin_matches_runtime(
                    current_plugin,
                    body.runtime if isinstance(body.runtime, dict) else None,
                    resource_id=None,
                ):
                    continue
        try:
            storage_owner(preview)
        except HTTPException as exc:
            if exc.status_code != 409:
                raise
            await terminal(db, preview, "failed", "预览产物存储归属不可用，请先核验")
            continue
        try:
            await training.authority(
                training_authority,
                project_id=preview.project_id,
                actor_id=preview.creator_id,
                api_key_id=preview.authorization.get("api_key_id"),
            )
        except HTTPException as exc:
            if exc.status_code != 403:
                raise
            await terminal(db, preview, "failed", "原生预览启动权限已撤销")
            continue
        version = await datasets.read_version_facts(
            db, preview.dataset_id, project_id=preview.project_id
        )
        if (
            not version
            or version.snapshot_digest != preview.spec["dataset_snapshot_digest"]
            or version.package_sha256 != preview.spec["config"]["dataset_sha256"]
        ):
            await terminal(db, preview, "failed", "冻结数据身份发生变化")
            continue
        from app.services import training_remote_channel as remote_channel

        claim_preview_owner = storage_owner(preview)
        remote_channel.ensure_transport_reachable(
            remote_channel.resolve_resource_transport(
                body.resource_id,
                owner_endpoint_url=claim_preview_owner.ref.get("endpoint_url"),
            )
        )
        next_fence_epoch = int(lease.fence_epoch or 0) + 1
        preview.executor_id, preview.boot_id, preview.claim_id = (
            body.executor_id,
            body.boot_id,
            body.claim_id,
        )
        preview.resource_id = body.resource_id
        preview.lease_fence_epoch = next_fence_epoch
        token = token_for(
            preview,
            body.claim_id,
            resource_id_override=body.resource_id,
            fence_epoch=next_fence_epoch,
        )
        at = now()
        await data.claim_preview(db, preview.id, body, token, at)
        lease.fence_epoch = next_fence_epoch
        preview.runtime, preview.status = body.runtime, "running"
        preview.started_at = preview.heartbeat_at = at
        await jobs.mark_running(db, preview.async_job_id)
        return await assignment(
            db,
            preview,
            ExecutorFence(
                executor_id=body.executor_id, boot_id=body.boot_id, lease_token=token
            ),
            replay=False,
            training_authority=training_authority,
        )
    return None


async def fenced(db, preview_id, body, *, allow_terminal=False):
    preliminary = await data.executor_preview(db, preview_id)
    if preliminary is None:
        raise HTTPException(status_code=404, detail="原生预览不存在")
    lease = await lock_resource(db, preliminary.resource_id or resource_id())
    from app.services.project_write_guard import lock_actor_project_authority

    if preliminary.creator_id:
        await lock_actor_project_authority(
            db, preliminary.creator_id, preliminary.project_id
        )
    preview = await data.get_preview(db, preliminary.project_id, preview_id, lock=True)
    if (
        preview is None
        or not await data.preview_matches(db, preview.id, body)
        or (preview.status in TERMINAL and not allow_terminal)
        or (
            preview.status not in TERMINAL
            and (
                lease.preview_id != preview.id
                or not claims.matches_lease(lease, preview)
            )
        )
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "code": "stale_preview",
                "message": "CPU 预览租约已变化，拒绝迟到回报",
            },
        )
    return lease, preview


async def heartbeat(db, preview_id, body, *, training_authority: TrainingAuthorityPort):
    lease, preview = await fenced(db, preview_id, body)
    stop = due_to_stop(preview)
    try:
        await training.authority(
            training_authority,
            project_id=preview.project_id,
            actor_id=preview.creator_id,
            api_key_id=preview.authorization.get("api_key_id"),
        )
    except HTTPException as exc:
        if exc.status_code != 403:
            raise
        stop = "原生预览权限已撤销，正在停止执行"
    if not stop:
        try:
            storage_owner(preview)
        except HTTPException as exc:
            if exc.status_code != 409:
                raise
            stop = "原生预览产物存储归属不可用，正在停止执行"
    at = now()
    await data.heartbeat(db, preview.id, body, at, stop)
    if stop:
        if preview.status != "lost":
            preview.status = "cancelling"
        preview.error_message = stop
        await jobs.request_cancel(db, preview.async_job_id)
    elif preview.status == "lost":
        preview.status = "running"
    preview.heartbeat_at = at
    return dict(stop=bool(stop), reason=stop, lease_ttl_seconds=30)


def prefix(preview):
    return training_preview_storage.prefix_for(preview.project_id, preview.id)


def storage_owner(preview):
    """Resolve saved ownership before preview output access or new execution."""
    try:
        return training_preview_storage.resolve(preview)
    except TrainingDatasetError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"code": exc.code, "message": str(exc)},
        ) from None


def artifact_key(owner, name, key=_GENERATE_KEY):
    try:
        return training_preview_storage.expect_artifact(
            owner, name, owner.key(name) if key is _GENERATE_KEY else key
        )
    except TrainingDatasetError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"code": exc.code, "message": str(exc)},
        ) from None


async def uploads(db, preview_id, body, *, training_authority: TrainingAuthorityPort):
    from app.services import training_remote_channel as remote_channel

    lease, preview = await fenced(db, preview_id, body)
    await training.authority(
        training_authority,
        project_id=preview.project_id,
        actor_id=preview.creator_id,
        api_key_id=preview.authorization.get("api_key_id"),
    )
    if due_to_stop(preview):
        raise HTTPException(
            status_code=409, detail="预览已取消或超过时限，不能授权上传"
        )
    owner = storage_owner(preview)
    inventory = {spec.name: spec.model_dump() for spec in body.artifacts}
    expected_names = {
        f"preview-{index}.png" for index in range(preview.spec["count"])
    } | {"report.json"}
    if (
        len(inventory) != len(body.artifacts)
        or inventory.keys() != expected_names
        or inventory["report.json"]["size_bytes"] > LIMITS["report_bytes"]
    ):
        raise HTTPException(status_code=422, detail="预览产物清单不完整或超过上限")
    if preview.upload_inventory and preview.upload_inventory != inventory:
        raise HTTPException(status_code=409, detail="已授权的预览产物不能改写")
    resolution = remote_channel.resolve_resource_transport(
        preview.resource_id or resource_id(),
        owner_endpoint_url=owner.ref.get("endpoint_url"),
    )
    remote_channel.ensure_transport_reachable(resolution)
    await data.authorize_uploads(
        db,
        preview.id,
        body,
        inventory,
        now() + timedelta(seconds=LIMITS["put_seconds"]),
    )
    fence_epoch = int(preview.lease_fence_epoch or lease.fence_epoch or 0)
    entries = [
        {
            "name": name,
            "key": artifact_key(owner, name),
            "sha256": spec["sha256"],
            "size_bytes": spec["size_bytes"],
            "metadata": {
                "preview-id": str(preview.id),
                "input-digest": preview.input_digest,
                "sha256": spec["sha256"],
            },
        }
        for name, spec in inventory.items()
    ]
    await db.commit()
    return await remote_channel.sign_executor_upload_urls(
        db,
        resolution=resolution,
        purpose="preview",
        project_id=preview.project_id,
        subject_id=preview.id,
        lease_fence_epoch=fence_epoch,
        boot_id=body.boot_id,
        owner=owner,
        owner_purpose="training-preview",
        owner_id=preview.id,
        entries=entries,
        expires_in=LIMITS["put_seconds"],
    )


def _upload_urls(transport, owner, preview, inventory):
    result = {}
    for name, spec in inventory.items():
        metadata = {
            "preview-id": str(preview.id),
            "input-digest": preview.input_digest,
            "sha256": spec["sha256"],
        }
        result[name] = storage_io.sign_upload(
            transport,
            owner.bucket,
            artifact_key(owner, name),
            size=spec["size_bytes"],
            metadata=metadata,
            expires_in=LIMITS["put_seconds"],
        )
    return result


def read_report(preview, artifacts=None, *, transport=None):
    owner = storage_owner(preview)
    artifacts = preview.artifacts if artifacts is None else artifacts
    spec = artifacts.get("report.json")
    if not spec:
        raise ValueError("Missing preview report")
    artifact_key(owner, "report.json", spec["key"])
    raw = read_json_artifact(
        spec,
        preview.id,
        bucket=owner.bucket,
        transport=transport,
        metadata_key="preview-id",
        required_metadata={
            "input-digest": preview.input_digest,
            "sha256": spec["sha256"],
        },
        node_budget=200000,
        string_budget=64000,
    )
    return validate_report(preview, artifacts, raw)


def validate_report(preview, artifacts, raw):
    """Validate native report semantics against frozen inputs without storage I/O."""
    report = TrainingPreviewReport.model_validate(raw)
    frozen = preview.spec
    mosaic_closed = _mosaic_closed(frozen["config"], frozen["epoch"])
    expected_transforms = {
        key: frozen["native_values"][key]
        for key in ("mosaic", "mixup", "cutmix", "copy_paste")
        if key in frozen["native_values"]
    }
    if mosaic_closed:
        expected_transforms = {key: 0.0 for key in expected_transforms}
    expected_image = frozen["config"].get("image_digest")
    if (
        report.preview_id != preview.id
        or report.input_digest != preview.input_digest
        or report.config_digest != frozen["config_digest"]
        or report.policy_digest != POLICY_DIGEST
        or report.policy != POLICY
        or report.seed != frozen["seed"]
        or report.epoch != frozen["epoch"]
        or report.mosaic_closed != mosaic_closed
        or content_digest(report.native_parameters)
        != content_digest(frozen["native_values"])
        or content_digest(report.transform_parameters)
        != content_digest(expected_transforms)
        or [source.model_dump(mode="json") for source in report.source_pool]
        != frozen["sources"]
        or report.pool_summary != frozen["pool_summary"]
        or len(report.outputs) != frozen["count"]
        or report.runtime.get("framework_version")
        != frozen["config"]["framework_version"]
        or (
            expected_image is not None
            and report.runtime.get("image_digest") != expected_image
        )
        or not isinstance(report.runtime.get("pipeline_sha256"), str)
        or len(report.runtime["pipeline_sha256"]) != 64
        or report.runtime.get("cuda_initialized") is not False
    ):
        raise ValueError("Native preview report does not bind frozen inputs")
    source_ids = {source.task_id for source in report.source_pool}
    if {output.index for output in report.outputs} != set(range(frozen["count"])):
        raise ValueError("Duplicate/missing preview outputs")
    for output in report.outputs:
        image = artifacts.get(output.image)
        if (
            output.image != f"preview-{output.index}.png"
            or not image
            or image["sha256"] != output.sha256
            or not set(output.source_draws) <= set(output.sources_read) <= source_ids
            or any(
                box.class_index >= len(frozen["config"]["classes"])
                for box in output.boxes
            )
            or output.filtered
            != sum(operation.filtered for operation in output.operations)
            or output.clipped
            != sum(operation.clipped for operation in output.operations)
        ):
            raise ValueError("Invalid native output/source evidence")
    return report


def read_image(preview, output, artifacts=None, *, transport=None):
    transport = storage if transport is None else transport
    owner = storage_owner(preview)
    artifacts = preview.artifacts if artifacts is None else artifacts
    spec = artifacts[output.image]
    key = artifact_key(owner, output.image, spec["key"])
    response = storage_io.get_object(transport, owner.bucket, key)
    target = tempfile.SpooledTemporaryFile(max_size=8 * 1024**2, mode="w+b")
    try:
        metadata = response.get("Metadata", {})
        if (
            response["ContentLength"] != spec["size_bytes"]
            or metadata.get("preview-id") != str(preview.id)
            or metadata.get("input-digest") != preview.input_digest
            or metadata.get("sha256") != spec["sha256"]
        ):
            raise ValueError("Preview object identity mismatch")
        sha, size = hashlib.sha256(), 0
        for chunk in iter(lambda: response["Body"].read(1024**2), b""):
            size += len(chunk)
            if size > spec["size_bytes"] or size > LIMITS["output_bytes"]:
                raise ValueError("Preview object exceeds bound")
            sha.update(chunk)
            target.write(chunk)
        if size != spec["size_bytes"] or sha.hexdigest() != spec["sha256"]:
            raise ValueError("Preview object digest differs")
        target.seek(0)
        with Image.open(target) as image:
            if image.format != "PNG" or image.size != (output.width, output.height):
                raise ValueError("Native PNG dimensions differ from report")
            image.verify()
        target.seek(0)
        return target
    except BaseException:
        target.close()
        raise
    finally:
        storage_access.close_registered(response["Body"])


async def finish(db, preview_id, body, *, training_authority: TrainingAuthorityPort):
    lease, preview = await fenced(db, preview_id, body, allow_terminal=True)
    receipt = content_digest(body.model_dump(mode="json"))
    if preview.status in TERMINAL:
        if preview.finish_digest != receipt:
            raise HTTPException(status_code=409, detail="已结束的预览不能改写终态")
        return preview
    if lease.preview_id != preview.id:
        raise HTTPException(status_code=409, detail="CPU 预览租约已变化")
    stop = due_to_stop(preview)
    status = "cancelled" if stop else body.status
    verified_artifacts = None
    if status == "succeeded":
        await training.authority(
            training_authority,
            project_id=preview.project_id,
            actor_id=preview.creator_id,
            api_key_id=preview.authorization.get("api_key_id"),
        )
        owner = storage_owner(preview)
        artifacts = {
            name: {**spec, "key": artifact_key(owner, name)}
            for name, spec in preview.upload_inventory.items()
        }
        await db.commit()
        try:

            def verify(transport):
                report = read_report(preview, artifacts, transport=transport)
                for output in report.outputs:
                    image = read_image(preview, output, artifacts, transport=transport)
                    storage_access.close_registered(image)

            await storage_io.run(
                db, owner, "training_preview_verify", verify, source_boot=body.boot_id
            )
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(
                status_code=422, detail="预览产物缺失、损坏或与冻结输入不符"
            ) from exc
        lease, preview = await fenced(db, preview_id, body, allow_terminal=True)
        if preview.status in TERMINAL:
            if preview.finish_digest != receipt:
                raise HTTPException(status_code=409, detail="已结束的预览不能改写终态")
            return preview
        if (
            lease.preview_id != preview.id
            or storage_owner(preview).ref != owner.ref
            or {
                name: {**spec, "key": artifact_key(owner, name)}
                for name, spec in preview.upload_inventory.items()
            }
            != artifacts
        ):
            raise HTTPException(status_code=409, detail="核验期间预览归属或清单已变化")
        stop = due_to_stop(preview)
        status = "cancelled" if stop else body.status
        if status == "succeeded":
            await training.authority(
                training_authority,
                project_id=preview.project_id,
                actor_id=preview.creator_id,
                api_key_id=preview.authorization.get("api_key_id"),
            )
            verified_artifacts = artifacts
    error = None if status == "succeeded" else (stop or body.error_message)
    if error:
        error = redact_text(error, (body.lease_token,))[:1000]
    at = now()
    await data.finish_executor(
        db, preview.id, body, status, at, error, receipt, verified_artifacts
    )
    preview.finish_digest = receipt
    if verified_artifacts is not None:
        preview.artifacts = verified_artifacts
    await _terminal_job(db, preview, status, at, error)
    return preview


async def cancel(db, preview):
    if preview.status == "queued":
        await terminal(db, preview, "cancelled", "已取消原生预览")
    elif preview.status in ACTIVE:
        cancel_message = "已请求取消原生预览，等待确认进程退出"
        if preview.status != "lost":
            preview.status = "cancelling"
        preview.error_message = cancel_message
        await data.cancel(db, preview.id, cancel_message)
        await jobs.request_cancel(db, preview.async_job_id)


async def recover(db, preview_id, body):
    """Release a crashed boot's CPU preview lease after confirmed process exit."""
    lease, preview = await fenced(db, preview_id, body, allow_terminal=True)
    if preview.status in TERMINAL:
        if preview.finish_digest is not None or (
            preview.lease_fence_epoch is not None
            and int(lease.fence_epoch or 0) != int(preview.lease_fence_epoch)
        ):
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "stale_preview",
                    "message": "CPU 预览租约已变化，拒绝迟到恢复回报",
                },
            )
        return preview
    if lease.preview_id != preview.id:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "stale_preview",
                "message": "CPU 预览租约已变化，拒绝恢复汇报",
            },
        )
    if (
        body.recovery_boot_id == preview.boot_id
        or not body.exclusive_resource_confirmed
    ):
        raise HTTPException(
            status_code=409,
            detail="CPU 预览恢复必须来自新启动纪元并确认资源独占",
        )
    status = (
        "cancelled"
        if (
            preview.status == "cancelling"
            or (
                preview.status == "lost"
                and preview.error_message
                and preview.error_message != _LOST_HEARTBEAT_MESSAGE
            )
        )
        else body.status
    )
    error = redact_text(
        body.error_message or "执行器重启后确认旧 CPU 预览进程退出",
        (body.lease_token,),
    )[:1000]
    at = now()
    await data.recover_preview(db, preview.id, body, status, at, error)
    preview.status = status
    preview.completed_at = at
    preview.error_message = error
    await _terminal_job(db, preview, status, at, error)
    return preview


async def force_release_lease(
    db,
    *,
    resource_id: str,
    expected_preview_id=None,
    expected_fence_epoch: int | None = None,
    reason: str,
) -> dict:
    """Super-admin fenced release of a deadlocked CPU preview resource slot."""
    at = now()
    error = f"管理员强制释放 CPU 预览租约：{reason}"[:1000]
    row = await data.force_release_lease(
        db,
        resource_id=resource_id,
        expected_preview_id=expected_preview_id,
        expected_fence_epoch=expected_fence_epoch,
        at=at,
        error=error,
    )
    if row is None or not row["released"]:
        raise HTTPException(
            status_code=409,
            detail="CPU 预览资源租约不存在或预期状态/纪元已变化",
        )
    async_job_id = row.get("async_job_id")
    if async_job_id is not None:
        await jobs.mark_failed(db, async_job_id, error=error)
        await notify_job_terminal(db, job_id=async_job_id)
    return {
        "resource_id": resource_id,
        "fence_epoch": int(row["fence_epoch"]),
        "released_preview_id": row.get("released_preview_id"),
    }


async def reconcile_timeout_state(db, preview):
    """Persist heartbeat-lost and unleased-expired transitions instead of faking on read."""
    at = now()
    cutoff = at - timedelta(seconds=30)
    if (
        preview.status == "running"
        and preview.heartbeat_at is not None
        and preview.heartbeat_at < cutoff
        and await data.preview_has_lease(db, preview.id)
    ):
        msg = _LOST_HEARTBEAT_MESSAGE
        try:
            await data.declare_lost(db, preview.id, cutoff, msg)
            preview.status = "lost"
            preview.error_message = msg
        except HTTPException:
            pass
    if preview.expires_at <= at and preview.status in {
        "queued",
        "succeeded",
        "failed",
        "cancelled",
    }:
        if not await data.preview_has_lease(db, preview.id):
            if preview.status == "queued":
                await terminal(db, preview, "cancelled", "原生预览已过期")
            try:
                await data.expire_for_cleanup(db, preview.id, at)
                preview.status = "expired"
                if preview.completed_at is None:
                    preview.completed_at = at
            except HTTPException:
                pass
    return preview


async def expire(db, preview):
    at = now()
    await data.expire(db, preview.id, at)
    preview.expires_at = min(preview.expires_at, at)
    await cancel(db, preview)


async def output(preview, *, include_report=True, db):
    preview = await reconcile_timeout_state(db, preview)
    expired = preview.expires_at <= now()
    report = None
    if (
        include_report
        and preview.storage_ref is not None
        and preview.status == "succeeded"
        and not expired
    ):
        try:
            owner = storage_owner(preview)
            artifact = preview.artifacts.get("report.json") or {}
            report = await storage_io.read(
                db,
                owner,
                "training_preview_read",
                lambda transport: read_report(preview, transport=transport),
                object_key=artifact_key(owner, "report.json", artifact.get("key")),
                sha256=artifact.get("sha256"),
                size_bytes=artifact.get("size_bytes"),
            )
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(
                status_code=422, detail="原生预览报告缺失、损坏或身份不符"
            ) from exc
    return TrainingPreviewOut(
        id=preview.id,
        project_id=preview.project_id,
        async_job_id=preview.async_job_id,
        request=preview.request,
        input_digest=preview.input_digest,
        config_digest=preview.spec["config_digest"],
        configuration=preview.spec["config"]["configuration"],
        status="expired" if expired else preview.status,
        error_message=preview.error_message,
        created_at=preview.created_at,
        started_at=preview.started_at,
        completed_at=preview.completed_at,
        expires_at=preview.expires_at,
        report=report,
    )


async def cleanup(db):
    stopping = 0
    for preview_res_id in configured_preview_resource_ids(include_draining=True):
        lease = await lock_resource(db, preview_res_id)
        if lease.preview_id:
            active = await data.executor_preview(db, lease.preview_id, lock=True)
            cutoff = now() - timedelta(seconds=30)
            if (
                active
                and active.status == "running"
                and active.heartbeat_at
                and active.heartbeat_at < cutoff
            ):
                active.status, active.error_message = (
                    "lost",
                    "执行器心跳失联；CPU 租约保留，等待确认进程退出",
                )
                await data.declare_lost(db, active.id, cutoff, active.error_message)
            if active and active.expires_at <= now() and active.status == "running":
                active.status, active.error_message = (
                    "cancelling",
                    "原生预览已过期，等待确认进程退出",
                )
                await data.cancel(db, active.id, active.error_message)
                await jobs.request_cancel(db, active.async_job_id)
                stopping += 1
            elif active and active.expires_at <= now() and active.status == "lost":
                await jobs.request_cancel(db, active.async_job_id)
    await db.commit()
    rows = await data.cleanup_queue(db, now())
    removed = 0
    for preview in rows:
        if await data.preview_has_lease(db, preview.id):
            continue
        if preview.status == "queued":
            await terminal(db, preview, "cancelled", "原生预览已过期")
        await data.expire_for_cleanup(db, preview.id, now())
        if preview.put_expires_at and preview.put_expires_at >= now():
            continue
        try:
            owner = training_preview_storage.resolve(preview)
        except TrainingDatasetError as exc:
            log.warning("Preview cleanup blocked for %s (%s)", preview.id, exc.code)
            continue
        try:
            await db.commit()
            await storage_io.run(
                db,
                owner,
                "training_preview_cleanup",
                lambda transport: storage_io.retire(
                    transport, owner.prefix, bucket=owner.bucket
                ),
            )
        except Exception:
            log.exception("Preview cleanup failed for %s", preview.id)
            continue
        if await data.delete_expired(db, preview.id, owner.ref, now()):
            removed += 1
    return dict(removed=removed, stopping=stopping)
