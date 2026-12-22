from datetime import datetime
from typing import Literal
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.core.crypto import connector_encryption_key_configured
from app.core.ratelimit import limiter
from app.db.enums import UserRole
from app.deps import get_db, require_roles
from app.services.recovery_service import get_registration_default
from app.schemas.me import (
    RuntimeBaselineItem,
    SmtpStatus,
    SystemSettingsOut,
    SystemSettingsReset,
    SystemSettingsUpdate,
)
from app.services.audit import AuditAction, AuditService
from app.services.email import SmtpConfigError, send_test_email
from app.services.plugin_egress_settings import (
    PLUGIN_ALLOWLIST_SPECS,
    normalize_plugin_allowlist,
    read_plugin_runtime_readiness,
)
from app.services.system_settings_service import (
    PLUGIN_ALLOWLIST_KEYS,
    SYSTEM_SETTINGS_METADATA_KEYS,
    SettingsVersionConflict,
    SystemSettingsService,
)
from app.services.identity_contracts import IdentityActorFacts

router = APIRouter()


def _build_runtime_baseline() -> list[RuntimeBaselineItem]:
    readiness = read_plugin_runtime_readiness()
    return [
        RuntimeBaselineItem(
            group="core",
            key="app_version",
            env_var="APP_VERSION",
            label="服务版本",
            value=settings.app_version,
            description="当前 API 进程构建版本号。",
        ),
        RuntimeBaselineItem(
            group="core",
            key="environment",
            env_var="ENVIRONMENT",
            label="运行环境模式",
            value=settings.environment,
            description="控制生产安全基线（如 CORS 正则限制与默认邮箱验证策略）。",
        ),
        RuntimeBaselineItem(
            group="core",
            key="debug",
            env_var="DEBUG",
            label="调试模式",
            value=bool(settings.debug),
            description="是否启用调试日志与开发环境诊断。",
        ),
        RuntimeBaselineItem(
            group="core",
            key="assets_video_executor",
            env_var="ASSETS_VIDEO_EXECUTOR",
            label="视频派生执行模式",
            value=settings.assets_video_executor,
            description="视频切块/抽帧执行链路（celery 队列或 split 独立进程）。",
        ),
        RuntimeBaselineItem(
            group="core",
            key="assets_image_executor",
            env_var="ASSETS_IMAGE_EXECUTOR",
            label="图像派生执行模式",
            value=settings.assets_image_executor,
            description="超大图金字塔生成执行链路（celery 队列或 split 独立进程）。",
        ),
        RuntimeBaselineItem(
            group="core",
            key="storage_maintenance_protocol_enabled",
            env_var="STORAGE_MAINTENANCE_PROTOCOL_ENABLED",
            label="存储维护协议",
            value=bool(settings.storage_maintenance_protocol_enabled),
            description="是否开放受控存储迁移与维护协议能力。",
        ),
        RuntimeBaselineItem(
            group="security",
            key="turnstile_site_key_configured",
            env_var="TURNSTILE_SITE_KEY",
            label="Turnstile 站点公钥",
            value=bool(settings.turnstile_site_key),
            description="用于前端渲染人机验证组件，仅展示是否已配置。",
        ),
        RuntimeBaselineItem(
            group="security",
            key="turnstile_secret_key_configured",
            env_var="TURNSTILE_SECRET_KEY",
            label="Turnstile 服务端密钥",
            value=bool(settings.turnstile_secret_key),
            description="开启 Turnstile 人机验证前必须配置，仅展示是否已配置。",
        ),
        RuntimeBaselineItem(
            group="security",
            key="connector_encryption_key_configured",
            env_var="CONNECTOR_ENCRYPTION_KEY",
            label="连接器凭据加密密钥",
            value=connector_encryption_key_configured(),
            description="用于加密 S3/OSS/SFTP 存储连接器凭据，仅展示是否已配置。",
        ),
        RuntimeBaselineItem(
            group="security",
            key="format_adapter_encryption_key_configured",
            env_var="FORMAT_ADAPTER_ENCRYPTION_KEY",
            label="格式适配器加密密钥",
            value=bool(readiness["format_adapter_encryption_key_configured"]),
            description="用于加密外部格式适配器认证令牌，仅展示是否已配置。",
        ),
        RuntimeBaselineItem(
            group="security",
            key="notification_channel_encryption_key_configured",
            env_var="NOTIFICATION_CHANNEL_ENCRYPTION_KEY",
            label="通知渠道加密密钥",
            value=bool(readiness["notification_channel_encryption_key_configured"]),
            description="用于加密外部通知渠道网关令牌，仅展示是否已配置。",
        ),
        RuntimeBaselineItem(
            group="gpu_routing",
            key="gpu_arbiter_mode",
            env_var="GPU_ARBITER_MODE",
            label="GPU 仲裁全局模式",
            value=str(settings.gpu_arbiter_mode.value),
            description="GPU 显存与推理准入仲裁上限（off / observe / enforce）。",
        ),
        RuntimeBaselineItem(
            group="gpu_routing",
            key="gpu_arbiter_rollout_enabled",
            env_var="GPU_ARBITER_ROLLOUT_ENABLED",
            label="GPU 仲裁灰度启用",
            value=bool(settings.gpu_arbiter_rollout_enabled),
            description="是否开放 GPU 仲裁灰度放量管理。",
        ),
        RuntimeBaselineItem(
            group="gpu_routing",
            key="gpu_arbiter_admission_timeout_seconds",
            env_var="GPU_ARBITER_ADMISSION_TIMEOUT_SECONDS",
            label="GPU 准入等待超时",
            value=int(settings.gpu_arbiter_admission_timeout_seconds),
            unit="秒",
            description="推理或训练请求等待 GPU 准入租约的最长时间。",
        ),
        RuntimeBaselineItem(
            group="gpu_routing",
            key="gpu_arbiter_residency_cooldown_seconds",
            env_var="GPU_ARBITER_RESIDENCY_COOLDOWN_SECONDS",
            label="GPU 模型驻留冷却时间",
            value=int(settings.gpu_arbiter_residency_cooldown_seconds),
            unit="秒",
            description="GPU 显存切换卸载模型前的最小驻留保护时间。",
        ),
        RuntimeBaselineItem(
            group="gpu_routing",
            key="ml_backend_router_mode",
            env_var="ML_BACKEND_ROUTER_MODE",
            label="ML 多实例路由模式",
            value=settings.ml_backend_router_mode,
            description="多后端实例负载均衡与健康摘除策略（off / observe / enforce）。",
        ),
        RuntimeBaselineItem(
            group="gpu_routing",
            key="ml_backend_router_health_max_age_seconds",
            env_var="ML_BACKEND_ROUTER_HEALTH_MAX_AGE_SECONDS",
            label="路由健康观测有效期",
            value=int(settings.ml_backend_router_health_max_age_seconds),
            unit="秒",
            description="超过该时长的健康探活结果在路由选点时视为陈旧。",
        ),
        RuntimeBaselineItem(
            group="gpu_routing",
            key="ml_backend_router_lease_ttl_seconds",
            env_var="ML_BACKEND_ROUTER_LEASE_TTL_SECONDS",
            label="路由租约有效期",
            value=int(settings.ml_backend_router_lease_ttl_seconds),
            unit="秒",
            description="多实例路由签发给单次推理执行的并发租约 TTL。",
        ),
        RuntimeBaselineItem(
            group="gpu_routing",
            key="ml_backend_router_heartbeat_interval_seconds",
            env_var="ML_BACKEND_ROUTER_HEARTBEAT_INTERVAL_SECONDS",
            label="路由租约心跳间隔",
            value=int(settings.ml_backend_router_heartbeat_interval_seconds),
            unit="秒",
            description="长耗时推理任务续约路由租约的心跳周期。",
        ),
        RuntimeBaselineItem(
            group="gpu_routing",
            key="ml_backend_router_passive_failure_threshold",
            env_var="ML_BACKEND_ROUTER_PASSIVE_FAILURE_THRESHOLD",
            label="路由被动失败摘除阈值",
            value=int(settings.ml_backend_router_passive_failure_threshold),
            unit="次",
            description="后端实例连续失败达到该次数后触发临时摘除。",
        ),
        RuntimeBaselineItem(
            group="gpu_routing",
            key="ml_backend_router_eject_seconds",
            env_var="ML_BACKEND_ROUTER_EJECT_SECONDS",
            label="路由摘除冷却时长",
            value=int(settings.ml_backend_router_eject_seconds),
            unit="秒",
            description="异常实例被路由临时摘除后的隔离冷却时间。",
        ),
        RuntimeBaselineItem(
            group="inference_training",
            key="ml_predict_timeout",
            env_var="ML_PREDICT_TIMEOUT",
            label="ML 推理超时基线",
            value=int(settings.ml_predict_timeout),
            unit="秒",
            description="推理执行器 HTTP 预测超时与 GPU 期限基线，需与推理服务同步部署。",
        ),
        RuntimeBaselineItem(
            group="inference_training",
            key="preannotate_gpu_queue",
            env_var="PREANNOTATE_GPU_QUEUE",
            label="GPU 预标队列名",
            value=settings.preannotate_gpu_queue,
            description="GPU 模型批量预标任务投递的 Celery 队列名。",
        ),
        RuntimeBaselineItem(
            group="inference_training",
            key="preannotate_cpu_queue",
            env_var="PREANNOTATE_CPU_QUEUE",
            label="CPU 预标队列名",
            value=settings.preannotate_cpu_queue,
            description="CPU 模型批量预标任务投递的 Celery 队列名。",
        ),
        RuntimeBaselineItem(
            group="inference_training",
            key="training_enabled",
            env_var="TRAINING_ENABLED",
            label="在线学习与训练执行器",
            value=bool(settings.training_enabled),
            description="是否开放平台原生训练提交与执行器认领。",
        ),
        RuntimeBaselineItem(
            group="inference_training",
            key="training_cpu_slots",
            env_var="TRAINING_CPU_SLOTS",
            label="CPU 训练并发槽位",
            value=int(settings.training_cpu_slots),
            unit="槽位",
            description="平台可分配给 CPU 训练执行器的最大并发槽位数。",
        ),
        RuntimeBaselineItem(
            group="inference_training",
            key="training_node_id",
            env_var="TRAINING_NODE_ID",
            label="训练节点标识",
            value=settings.training_node_id,
            description="当前部署声明的默认训练节点 ID。",
        ),
        RuntimeBaselineItem(
            group="video",
            key="video_chunk_size_frames",
            env_var="VIDEO_CHUNK_SIZE_FRAMES",
            label="视频缓存切块帧数",
            value=int(settings.video_chunk_size_frames),
            unit="帧",
            description="派生视频分块的固定帧粒度；修改涉及已落盘对象布局，仅支持部署配置。",
        ),
        RuntimeBaselineItem(
            group="video",
            key="video_segment_size_frames",
            env_var="VIDEO_SEGMENT_SIZE_FRAMES",
            label="长视频标注分段帧数",
            value=int(settings.video_segment_size_frames),
            unit="帧",
            description="长视频协同标注自动切分每个分段的帧数长度。",
        ),
        RuntimeBaselineItem(
            group="video",
            key="video_tracker_window_size_frames",
            env_var="VIDEO_TRACKER_WINDOW_SIZE_FRAMES",
            label="通用跟踪最大帧窗",
            value=int(settings.video_tracker_window_size_frames),
            unit="帧",
            description="平台允许的通用视频目标跟踪单次最大跨帧窗口。",
        ),
        RuntimeBaselineItem(
            group="video",
            key="video_tracker_sam3_window_size_frames",
            env_var="VIDEO_TRACKER_SAM3_WINDOW_SIZE_FRAMES",
            label="SAM 3 跟踪最大帧窗",
            value=int(settings.video_tracker_sam3_window_size_frames),
            unit="帧",
            description="平台允许的 SAM 3 视频跟踪单次最大跨帧窗口。",
        ),
        RuntimeBaselineItem(
            group="video",
            key="video_tracker_low_confidence_outside_threshold",
            env_var="VIDEO_TRACKER_LOW_CONFIDENCE_OUTSIDE_THRESHOLD",
            label="跟踪低置信度出界阈值",
            value=float(settings.video_tracker_low_confidence_outside_threshold),
            description="低于该置信度且出界的跟踪结果将被标记为离开画面。",
        ),
        RuntimeBaselineItem(
            group="imaging_masks",
            key="raster_mask_read_enabled",
            env_var="RASTER_MASK_READ_ENABLED",
            label="栅格 Mask 读取开关",
            value=bool(settings.raster_mask_read_enabled),
            description="控制平台是否开放原生栅格 Mask 标注读取与渲染能力。",
        ),
        RuntimeBaselineItem(
            group="imaging_masks",
            key="raster_mask_create_enabled",
            env_var="RASTER_MASK_CREATE_ENABLED",
            label="栅格 Mask 创建开关",
            value=bool(settings.raster_mask_create_enabled),
            description="控制平台是否允许新建和编辑原生栅格 Mask 标注。",
        ),
        RuntimeBaselineItem(
            group="imaging_masks",
            key="image_pyramid_profile_version",
            env_var="IMAGE_PYRAMID_PROFILE_VERSION",
            label="金字塔规格版本",
            value=settings.image_pyramid_profile_version,
            description="当前图像金字塔瓦片生成协议版本。",
        ),
        RuntimeBaselineItem(
            group="imaging_masks",
            key="image_pyramid_optional_pixels",
            env_var="IMAGE_PYRAMID_OPTIONAL_PIXELS",
            label="可选金字塔像素阈值",
            value=int(settings.image_pyramid_optional_pixels),
            unit="像素",
            description="超过该像素总量的图像允许按需生成瓦片金字塔。",
        ),
        RuntimeBaselineItem(
            group="imaging_masks",
            key="image_pyramid_required_pixels",
            env_var="IMAGE_PYRAMID_REQUIRED_PIXELS",
            label="强制金字塔像素阈值",
            value=int(settings.image_pyramid_required_pixels),
            unit="像素",
            description="超过该像素总量的超大图必须通过瓦片金字塔渲染。",
        ),
        RuntimeBaselineItem(
            group="imaging_masks",
            key="image_pyramid_max_pixels",
            env_var="IMAGE_PYRAMID_MAX_PIXELS",
            label="金字塔最大支持像素",
            value=int(settings.image_pyramid_max_pixels),
            unit="像素",
            description="单张图像触发金字塔生成允许的最大总像素上限。",
        ),
        RuntimeBaselineItem(
            group="imaging_masks",
            key="image_pyramid_max_dimension",
            env_var="IMAGE_PYRAMID_MAX_DIMENSION",
            label="金字塔最大单边尺寸",
            value=int(settings.image_pyramid_max_dimension),
            unit="px",
            description="单张图像触发金字塔生成允许的最大宽度或高度。",
        ),
        RuntimeBaselineItem(
            group="imaging_masks",
            key="image_pyramid_max_tiles",
            env_var="IMAGE_PYRAMID_MAX_TILES",
            label="单图最大瓦片数",
            value=int(settings.image_pyramid_max_tiles),
            unit="片",
            description="单次图像金字塔构建允许生成的最大瓦片总数。",
        ),
        RuntimeBaselineItem(
            group="imaging_masks",
            key="image_pyramid_job_timeout_seconds",
            env_var="IMAGE_PYRAMID_JOB_TIMEOUT_SECONDS",
            label="金字塔构建超时",
            value=int(settings.image_pyramid_job_timeout_seconds),
            unit="秒",
            description="单次金字塔后台构建任务的硬时间上限。",
        ),
        RuntimeBaselineItem(
            group="imaging_masks",
            key="image_pyramid_vips_concurrency",
            env_var="IMAGE_PYRAMID_VIPS_CONCURRENCY",
            label="libvips 并发线程数",
            value=int(settings.image_pyramid_vips_concurrency),
            unit="线程",
            description="图像金字塔 Worker 中 libvips 编码并发线程配置。",
        ),
        RuntimeBaselineItem(
            group="imaging_masks",
            key="mask_format_max_archive_files",
            env_var="MASK_FORMAT_MAX_ARCHIVE_FILES",
            label="Mask 归档最大文件数",
            value=int(settings.mask_format_max_archive_files),
            unit="个文件",
            description="Mask 格式导入导出解析压缩包允许包含的最大文件数。",
        ),
        RuntimeBaselineItem(
            group="imaging_masks",
            key="mask_format_max_entry_bytes",
            env_var="MASK_FORMAT_MAX_ENTRY_BYTES",
            label="Mask 归档单文件上限",
            value=int(settings.mask_format_max_entry_bytes),
            unit="bytes",
            description="Mask 格式压缩包单个成员解压后的最大字节预算。",
        ),
        RuntimeBaselineItem(
            group="imaging_masks",
            key="mask_format_temp_quota_bytes",
            env_var="MASK_FORMAT_TEMP_QUOTA_BYTES",
            label="Mask 转换临时磁盘配额",
            value=int(settings.mask_format_temp_quota_bytes),
            unit="bytes",
            description="单次 Mask 格式导入导出在暂存目录允许占用的最大总字节数。",
        ),
        RuntimeBaselineItem(
            group="imaging_masks",
            key="mask_format_max_compression_ratio",
            env_var="MASK_FORMAT_MAX_COMPRESSION_RATIO",
            label="Mask 压缩炸弹比率上限",
            value=float(settings.mask_format_max_compression_ratio),
            unit="倍",
            description="防范 ZIP 炸弹的最大允许解压膨胀倍数。",
        ),
        RuntimeBaselineItem(
            group="audit_workers",
            key="audit_async",
            env_var="AUDIT_ASYNC",
            label="HTTP 审计异步写入",
            value=bool(settings.audit_async),
            description="HTTP 写操作审计中间件是否优先经 Celery 异步入库。",
        ),
        RuntimeBaselineItem(
            group="audit_workers",
            key="worker_heartbeat_interval_seconds",
            env_var="WORKER_HEARTBEAT_INTERVAL_SECONDS",
            label="Worker 心跳上报周期",
            value=int(settings.worker_heartbeat_interval_seconds),
            unit="秒",
            description="后台 Worker 节点向健康观测面刷新存活状态的周期。",
        ),
        RuntimeBaselineItem(
            group="audit_workers",
            key="notification_channel_sweep_interval_seconds",
            env_var="NOTIFICATION_CHANNEL_SWEEP_INTERVAL_SECONDS",
            label="通知渠道投递巡检间隔",
            value=int(settings.notification_channel_sweep_interval_seconds),
            unit="秒",
            description="外部通知渠道出队投递与重试巡检的调度间隔。",
        ),
    ]


def _is_unmigrated_setting_error(exc: DBAPIError) -> bool:
    orig = getattr(exc, "orig", None)
    sqlstate = getattr(orig, "sqlstate", None) or getattr(orig, "pgcode", None)
    text_msg = str(orig or exc)
    return sqlstate == "22023" and (
        "invalid settings override" in text_msg or "invalid settings reset" in text_msg
    )


async def _build_response(
    db: AsyncSession, actor_id: uuid.UUID, registration_default: bool | None
) -> SystemSettingsOut:
    """Build management readback from committed DB state, bypassing TTL cache."""

    snapshot = await SystemSettingsService.snapshot(
        db,
        actor_id,
        registration_default=registration_default,
    )
    cur = snapshot.values
    smtp_password_set = bool(cur.get("smtp_password"))
    smtp_configured = bool(
        cur.get("smtp_host") and cur.get("smtp_port") and cur.get("smtp_from")
    )
    return SystemSettingsOut(
        environment=settings.environment,
        invitation_ttl_days=cur["invitation_ttl_days"],
        frontend_base_url=cur["frontend_base_url"],
        smtp=SmtpStatus(
            host=cur.get("smtp_host"),
            port=cur.get("smtp_port"),
            user=cur.get("smtp_user"),
            from_address=cur.get("smtp_from"),
            password_set=smtp_password_set,
            configured=smtp_configured,
        ),
        allow_open_registration=cur["allow_open_registration"],
        max_invitations_per_day=cur["max_invitations_per_day"],
        offline_threshold_minutes=cur["offline_threshold_minutes"],
        dataset_import_max_files=cur["dataset_import_max_files"],
        dataset_import_max_total_bytes=cur["dataset_import_max_total_bytes"],
        task_create_sync_threshold=cur["task_create_sync_threshold"],
        video_chunk_warmup_lookahead=cur["video_chunk_warmup_lookahead"],
        access_token_expire_minutes=cur["access_token_expire_minutes"],
        require_email_verification=cur["require_email_verification"],
        login_captcha_threshold=cur["login_captcha_threshold"],
        login_failed_window_seconds=cur["login_failed_window_seconds"],
        turnstile_enabled=cur["turnstile_enabled"],
        notification_channel_verify_rate_limit_per_minute=cur[
            "notification_channel_verify_rate_limit_per_minute"
        ],
        image_pyramid_auto_generate=cur["image_pyramid_auto_generate"],
        image_pyramid_retry_cooldown_seconds=cur[
            "image_pyramid_retry_cooldown_seconds"
        ],
        image_pyramid_url_expiry_seconds=cur["image_pyramid_url_expiry_seconds"],
        image_pyramid_asset_url_batch_max=cur["image_pyramid_asset_url_batch_max"],
        image_pyramid_gc_grace_hours=cur["image_pyramid_gc_grace_hours"],
        video_frame_cache_ttl_days=cur["video_frame_cache_ttl_days"],
        video_chunk_cache_ttl_days=cur["video_chunk_cache_ttl_days"],
        video_segment_lock_ttl_seconds=cur["video_segment_lock_ttl_seconds"],
        tracker_soft_time_limit_seconds=cur["tracker_soft_time_limit_seconds"],
        frame_preannotate_max_frames=cur["frame_preannotate_max_frames"],
        frame_preannotate_chunk_size=cur["frame_preannotate_chunk_size"],
        frame_preannotate_max_boxes_per_frame=cur[
            "frame_preannotate_max_boxes_per_frame"
        ],
        frame_preannotate_segment_soft_time_limit_seconds=cur[
            "frame_preannotate_segment_soft_time_limit_seconds"
        ],
        ml_health_timeout=cur["ml_health_timeout"],
        training_heartbeat_timeout_seconds=cur["training_heartbeat_timeout_seconds"],
        audit_retention_months=cur["audit_retention_months"],
        task_events_async=cur["task_events_async"],
        version=snapshot.version,
        metadata=SystemSettingsService.metadata(snapshot),
        runtime_baseline=_build_runtime_baseline(),
    )


async def _version_conflict_response(
    db: AsyncSession,
    exc: SettingsVersionConflict,
    actor_id: uuid.UUID,
    registration_default: bool | None,
) -> HTTPException:
    await db.rollback()
    latest = await _build_response(db, actor_id, registration_default)
    return HTTPException(
        status_code=status.HTTP_409_CONFLICT,
        detail={
            "message": "系统设置已被其他管理员更新，请读取最新值后重试。",
            "expected_version": exc.expected,
            "version": latest.version,
            "settings": latest.model_dump(mode="json"),
        },
    )


@router.get("/system", response_model=SystemSettingsOut)
async def get_system_settings(
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    registration_default: bool = Depends(get_registration_default),
):
    return await _build_response(db, actor.id, registration_default)


@router.patch("/system", response_model=SystemSettingsOut)
async def update_system_settings(
    payload: SystemSettingsUpdate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    registration_default: bool = Depends(get_registration_default),
):
    updates = {
        key: getattr(payload, key)
        for key in SYSTEM_SETTINGS_METADATA_KEYS
        if key in payload.model_fields_set and getattr(payload, key) is not None
    }
    if not updates:
        return await _build_response(db, actor.id, registration_default)

    try:
        changes = await SystemSettingsService.set_many(
            db,
            updates,
            actor.id,
            expected_version=payload.expected_version,
            registration_default=registration_default,
        )
    except SettingsVersionConflict as exc:
        raise await _version_conflict_response(db, exc, actor.id, registration_default)
    except ValueError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)
        ) from exc
    except DBAPIError as exc:
        await db.rollback()
        if _is_unmigrated_setting_error(exc):
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="数据库尚未应用最新系统设置迁移（alembic upgrade head），暂不支持保存新增配置项。",
            ) from None
        raise

    if changes:
        await AuditService.log(
            db,
            actor=actor,
            action=AuditAction.SYSTEM_SETTINGS_UPDATE,
            target_type="system",
            target_id="settings",
            request=request,
            status_code=200,
            detail=changes,
        )
    await db.commit()
    return await _build_response(db, actor.id, registration_default)


@router.post("/system/reset", response_model=SystemSettingsOut)
async def reset_system_settings(
    payload: SystemSettingsReset,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    registration_default: bool = Depends(get_registration_default),
):
    try:
        changes = await SystemSettingsService.reset_many(
            db,
            payload.keys,
            actor.id,
            expected_version=payload.expected_version,
            registration_default=registration_default,
        )
    except SettingsVersionConflict as exc:
        raise await _version_conflict_response(db, exc, actor.id, registration_default)
    except ValueError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)
        ) from exc
    except DBAPIError as exc:
        await db.rollback()
        if _is_unmigrated_setting_error(exc):
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="数据库尚未应用最新系统设置迁移（alembic upgrade head），暂不支持重置新增配置项。",
            ) from None
        raise

    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.SYSTEM_SETTINGS_UPDATE,
        target_type="system",
        target_id="settings",
        request=request,
        status_code=200,
        detail={
            "operation": "reset",
            "keys": payload.keys,
            "changes": changes,
        },
    )
    await db.commit()
    return await _build_response(db, actor.id, registration_default)


@router.post("/system/test-smtp", status_code=200)
@limiter.limit("3/minute")
async def test_smtp(
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
):
    """用当前 DB override 的 SMTP 配置发一封测试邮件到 actor.email。"""
    try:
        result = await send_test_email(db, actor.id)
    except SmtpConfigError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))
    return {"ok": True, **result}


PluginAllowlistKey = Literal[
    "inference_plugin_private_host_allowlist",
    "inference_plugin_loopback_host_allowlist",
    "format_adapter_host_allowlist",
    "format_adapter_loopback_host_allowlist",
    "format_adapter_allow_insecure_http_hosts",
    "notification_channel_host_allowlist",
    "notification_channel_allow_insecure_http_hosts",
    "personal_notification_egress_host_allowlist",
    "plugin_catalog_source_host_allowlist",
]


class PluginAllowlistItemOut(BaseModel):
    key: PluginAllowlistKey
    group: Literal["inference", "format_adapter", "notification_channel", "catalog"]
    label: str
    env_var: str
    description: str
    entries: list[str]
    deployment_default: list[str]
    source: Literal["deployment", "database"]
    updated_at: datetime | None = None
    updated_by: str | None = None


class PluginRuntimeReadinessOut(BaseModel):
    format_adapter_encryption_key_configured: bool
    notification_channel_encryption_key_configured: bool
    inference_plugin_encryption_key_configured: bool = False
    plugin_security_profile: Literal["strict", "lan"] = "strict"
    plugin_lan_policy_enabled: bool = False
    effective_inference_security_profile: Literal["strict", "lan"] = "strict"
    effective_format_adapter_security_profile: Literal["strict", "lan"] = "strict"
    plugin_security_profile_source: Literal["deployment"] = "deployment"
    training_enabled: bool
    training_heartbeat_timeout_seconds: int
    notification_channel_verify_rate_limit_per_minute: int
    notification_channel_sweep_interval_seconds: int


class PluginSettingsOut(BaseModel):
    version: str
    allowlists: list[PluginAllowlistItemOut]
    readiness: PluginRuntimeReadinessOut


class PluginAllowlistsUpdateIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_version: str | None = None
    allowlists: dict[PluginAllowlistKey, list[str]] = Field(min_length=1)


async def _build_plugin_settings_response(
    db: AsyncSession, actor_id: uuid.UUID, registration_default: bool | None
) -> PluginSettingsOut:
    snapshot = await SystemSettingsService.snapshot(
        db, actor_id, registration_default=registration_default
    )
    items: list[PluginAllowlistItemOut] = []
    for spec in PLUGIN_ALLOWLIST_SPECS:
        row = snapshot.rows.get(spec.key)
        raw_env = getattr(settings, spec.key, [])
        deployment_default = (
            [str(entry) for entry in raw_env] if isinstance(raw_env, list) else []
        )
        raw_val = snapshot.values.get(spec.key)
        effective = (
            [str(entry) for entry in raw_val] if isinstance(raw_val, list) else []
        )
        source: Literal["deployment", "database"] = (
            "database" if row is not None and row.is_override else "deployment"
        )
        items.append(
            PluginAllowlistItemOut(
                key=spec.key,  # type: ignore[arg-type]
                group=spec.group,  # type: ignore[arg-type]
                label=spec.label,
                env_var=spec.env_var,
                description=spec.description,
                entries=effective,
                deployment_default=deployment_default,
                source=source,
                updated_at=row.updated_at if row is not None else None,
                updated_by=row.updated_by if row is not None else None,
            )
        )
    readiness_data = read_plugin_runtime_readiness()
    readiness_data["training_heartbeat_timeout_seconds"] = int(
        snapshot.values["training_heartbeat_timeout_seconds"]
    )
    readiness_data["notification_channel_verify_rate_limit_per_minute"] = int(
        snapshot.values["notification_channel_verify_rate_limit_per_minute"]
    )
    return PluginSettingsOut(
        version=snapshot.version,
        allowlists=items,
        readiness=PluginRuntimeReadinessOut(**readiness_data),
    )


async def _plugin_settings_conflict(
    db: AsyncSession,
    exc: SettingsVersionConflict,
    actor_id: uuid.UUID,
    registration_default: bool | None,
) -> HTTPException:
    await db.rollback()
    latest = await _build_plugin_settings_response(db, actor_id, registration_default)
    return HTTPException(
        status_code=status.HTTP_409_CONFLICT,
        detail={
            "message": "插件出网设置已被其他管理员更新，请读取最新值后重试。",
            "expected_version": exc.expected,
            "version": latest.version,
            "settings": latest.model_dump(mode="json"),
        },
    )


@router.get("/plugins", response_model=PluginSettingsOut)
async def get_plugin_settings(
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    registration_default: bool = Depends(get_registration_default),
) -> PluginSettingsOut:
    return await _build_plugin_settings_response(db, actor.id, registration_default)


@router.put("/plugins/allowlists", response_model=PluginSettingsOut)
async def update_plugin_allowlists(
    payload: PluginAllowlistsUpdateIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    registration_default: bool = Depends(get_registration_default),
) -> PluginSettingsOut:
    updates: dict[str, list[str]] = {}
    for key, raw_entries in payload.allowlists.items():
        try:
            updates[key] = normalize_plugin_allowlist(key, raw_entries)
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"{key}: {exc}",
            ) from None

    try:
        changes = await SystemSettingsService.set_many(
            db,
            updates,
            actor.id,
            expected_version=payload.expected_version,
            registration_default=registration_default,
        )
    except SettingsVersionConflict as exc:
        raise await _plugin_settings_conflict(db, exc, actor.id, registration_default)
    except ValueError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)
        ) from exc

    if changes:
        await AuditService.log(
            db,
            actor=actor,
            action=AuditAction.PLUGIN_ALLOWLIST_UPDATE,
            target_type="system",
            target_id="plugin_allowlists",
            request=request,
            status_code=200,
            detail=changes,
        )
    await db.commit()
    return await _build_plugin_settings_response(db, actor.id, registration_default)


@router.delete("/plugins/allowlists/{key}", response_model=PluginSettingsOut)
async def reset_plugin_allowlist(
    key: PluginAllowlistKey,
    request: Request,
    expected_version: str | None = None,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    registration_default: bool = Depends(get_registration_default),
) -> PluginSettingsOut:
    if key not in PLUGIN_ALLOWLIST_KEYS:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="未知的插件白名单键"
        )
    try:
        changes = await SystemSettingsService.reset_many(
            db,
            [key],
            actor.id,
            expected_version=expected_version,
            registration_default=registration_default,
        )
    except SettingsVersionConflict as exc:
        raise await _plugin_settings_conflict(db, exc, actor.id, registration_default)
    except ValueError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)
        ) from exc

    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.PLUGIN_ALLOWLIST_UPDATE,
        target_type="system",
        target_id=key,
        request=request,
        status_code=200,
        detail={"operation": "reset", "key": key, "changes": changes},
    )
    await db.commit()
    return await _build_plugin_settings_response(db, actor.id, registration_default)
