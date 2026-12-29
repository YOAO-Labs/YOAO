"""FastAPI router for target-aware manual install commands and Runner-built disk-streamed offline bundles."""

from __future__ import annotations

import os
from typing import Any

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from app.db.enums import UserRole
from app.deps import require_plugin_deployer_auth, require_roles
from app.services.identity_contracts import IdentityActorFacts
from app.services.plugin_deploy_operations import (
    PluginDeployJobStore,
    plugin_deploy_operations_directory,
)
from app.services.plugin_image_resolver import (
    ImageResolveError,
    TargetUnsupportedImageError,
)
from app.services.plugin_offline_bundle import (
    BundleExecutionMode,
    BundleExportCancelledError,
    BundleWeightSpec,
    CompletenessStatus,
    ExportJobNotFoundError,
    ExportJobPhase,
    ExportJobStatus,
    ExportRunnerMismatchError,
    InstallDevice,
    OfflineBundleError,
    OfflineBundleExportStore,
    STREAM_CHUNK_BYTES,
    TargetArch,
    bundle_file_opener,
    iter_disk_file_chunks,
    resolve_plugin_delivery_target,
)

router = APIRouter(
    prefix="/admin/plugin-bundles",
    tags=["admin-plugin-bundles"],
)


def get_plugin_deploy_store() -> PluginDeployJobStore:
    return PluginDeployJobStore(plugin_deploy_operations_directory())


def get_offline_bundle_export_store() -> OfflineBundleExportStore:
    return OfflineBundleExportStore(plugin_deploy_operations_directory())


class ManualBundleWeightIn(BaseModel):
    path: str = Field(min_length=1, max_length=255)
    sha256: str | None = Field(default=None, max_length=80)
    size_bytes: int | None = Field(default=None, ge=0)
    license: str = Field(default="Apache-2.0", min_length=1, max_length=128)
    redistributable: bool = True
    auth_scope: str | None = Field(default=None, max_length=128)
    preparation_hint: str | None = Field(default=None, max_length=1000)
    acquisition_instructions: str | None = Field(default=None, max_length=1000)


class ManualBundlePlanIn(BaseModel, extra="forbid"):
    plugin_id: str = Field(min_length=1, max_length=128)
    execution_mode: BundleExecutionMode = "container"
    image_ref: str | None = Field(default=None, max_length=512)
    device: InstallDevice = "cpu"
    target_os: str = Field(default="linux", min_length=1, max_length=32)
    target_arch: TargetArch = "amd64"
    target_python_version: str | None = Field(default=None, max_length=64)
    host_port: int = Field(default=8005, ge=1, le=65535)
    container_port: int = Field(default=8000, ge=1, le=65535)
    uv_source_dir: str | None = Field(default=None, max_length=255)
    uv_entrypoint: list[str] | None = None
    uv_lockfile_name: str | None = Field(default=None, max_length=64)
    uv_lockfile_sha256: str | None = Field(default=None, max_length=80)
    python_requirement: str | None = Field(default=None, max_length=64)
    weights: list[ManualBundleWeightIn] = Field(default_factory=list)
    acknowledge_restricted_weights: bool = False
    deployment: str | None = Field(default=None, max_length=64)


class ManualBundleWeightOut(BaseModel):
    path: str
    target_path: str
    sha256: str | None = None
    size_bytes: int | None = None
    license: str
    redistributable: bool
    auth_scope: str | None = None
    preparation_hint: str | None = None
    acquisition_instructions: str | None = None


class PlannedBundleFileOut(BaseModel):
    path: str
    role: str
    size_bytes: int | None = None
    sha256: str | None = None
    license: str
    included: bool


class ManualBundlePlanOut(BaseModel):
    plugin_id: str
    plugin_version: str | None = None
    plugin_license: str
    execution_mode: BundleExecutionMode
    resolved_image: str | None = None
    device: InstallDevice
    target_arch: TargetArch
    host_port: int
    container_port: int
    uv_source_dir: str
    uv_entrypoint: list[str] | None = None
    uv_lockfile_name: str | None = None
    uv_lockfile_sha256: str | None = None
    source_tree_sha256: str | None = None
    target_python_version: str | None = None
    selected_extras: list[str] = Field(default_factory=list)
    system_dependencies: list[str] = Field(default_factory=list)
    python_requirement: str | None = None
    runtime_prerequisites: dict[str, Any]
    docker_command: str | None = None
    compose_yaml: str | None = None
    uv_command: str | None = None
    redistributable_weights: list[ManualBundleWeightOut]
    restricted_weights: list[ManualBundleWeightOut]
    planned_files: list[PlannedBundleFileOut]
    complete: bool
    completeness_status: CompletenessStatus
    contains_platform_secrets: bool
    next_step_hint: str


class BundleIncludedFileOut(BaseModel):
    path: str
    size_bytes: int
    sha256: str
    license: str


class BundleManifestOut(BaseModel):
    schema_version: int
    plugin_id: str
    plugin_version: str | None = None
    plugin_license: str
    execution_mode: BundleExecutionMode
    target_arch: TargetArch
    device: InstallDevice
    resolved_image: str | None = None
    uv_entrypoint: list[str] | None = None
    uv_lockfile: str | None = None
    source_origin: dict[str, Any] | None = None
    python_requirement: str | None = None
    uv_lockfile_sha256: str | None = None
    source_tree_sha256: str | None = None
    target_python_version: str | None = None
    selected_extras: list[str] = Field(default_factory=list)
    system_dependencies: list[str] = Field(default_factory=list)
    host_port: int
    container_port: int
    complete: bool
    completeness_status: CompletenessStatus
    contains_platform_secrets: bool
    runtime_prerequisites: dict[str, Any]
    included_files: list[BundleIncludedFileOut]
    redistributable_weights: list[ManualBundleWeightOut]
    restricted_weights: list[ManualBundleWeightOut]


class OfflineBundleExportEventOut(BaseModel):
    at: str
    phase: str
    message: str
    kind: str


class OfflineBundleExportJobOut(BaseModel):
    id: str
    status: ExportJobStatus
    phase: ExportJobPhase
    progress_percent: int
    created_at: str
    updated_at: str
    deployment: str
    runner_id: str
    plugin_id: str
    execution_mode: BundleExecutionMode
    target_arch: TargetArch
    device: InstallDevice
    host_port: int
    container_port: int
    acknowledge_restricted_weights: bool
    complete: bool
    completeness_status: CompletenessStatus
    cancel_requested: bool
    archive_filename: str
    archive_size_bytes: int | None = None
    archive_sha256: str | None = None
    manifest: BundleManifestOut | None = None
    error: str | None = None
    events: list[OfflineBundleExportEventOut]


class OfflineBundleExportDeleteOut(BaseModel):
    deleted: bool
    export_id: str


class RunnerClaimExportIn(BaseModel):
    deployment: str = Field(min_length=1, max_length=64)
    runner_id: str = Field(min_length=1, max_length=128)


class RunnerExportProgressIn(BaseModel):
    deployment: str = Field(min_length=1, max_length=64)
    runner_id: str = Field(min_length=1, max_length=128)
    phase: ExportJobPhase
    progress_percent: int = Field(ge=0, le=100)
    message: str | None = Field(default=None, max_length=500)


class RunnerExportFailIn(BaseModel):
    deployment: str = Field(min_length=1, max_length=64)
    runner_id: str = Field(min_length=1, max_length=128)
    error: str = Field(min_length=1, max_length=1000)


def _to_weight_specs(items: list[ManualBundleWeightIn]) -> list[BundleWeightSpec]:
    return [
        BundleWeightSpec(
            path=w.path,
            sha256=w.sha256,
            size_bytes=w.size_bytes,
            license=w.license,
            redistributable=w.redistributable,
            auth_scope=w.auth_scope,
            preparation_hint=w.preparation_hint,
            acquisition_instructions=w.acquisition_instructions or w.preparation_hint,
        )
        for w in items
    ]


def _select_runner_node_for_export(
    online_nodes: list[dict[str, Any]],
    *,
    execution_mode: BundleExecutionMode,
    requested_deployment: str | None,
) -> dict[str, Any]:
    if not online_nodes:
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_deployer_unavailable",
                "message": "当前没有在线受权部署节点（Runner），API 不持有宿主制品或 Docker 权限，无法组装离线包。",
            },
        )

    def _supports_mode(node: dict[str, Any]) -> bool:
        modes = list(node.get("execution_modes") or [])
        if modes:
            return execution_mode in modes
        if execution_mode == "container":
            return bool(node.get("docker_available", False))
        return bool(node.get("uv_available", False))

    if requested_deployment:
        matched = next(
            (n for n in online_nodes if n.get("deployment") == requested_deployment),
            None,
        )
        if matched is None:
            raise HTTPException(
                status_code=404,
                detail={
                    "error_code": "plugin_deployer_node_not_found",
                    "message": f"目标部署节点 {requested_deployment} 未在线或不存在。",
                },
            )
        if not _supports_mode(matched):
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "plugin_deployer_mode_unsupported",
                    "message": f"部署节点 {requested_deployment} 不支持 {execution_mode} 制品导出。",
                },
            )
        return matched

    capable = [n for n in online_nodes if _supports_mode(n)]
    if not capable:
        mode_label = "Docker 容器" if execution_mode == "container" else "uv 独立环境"
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_deployer_mode_unavailable",
                "message": f"当前没有具备 {mode_label}（{execution_mode}）制品准备能力的在线 Runner 节点。",
            },
        )
    return capable[0]


async def _resolve_shared_plan(
    data: ManualBundlePlanIn,
    *,
    online_nodes: list[dict[str, Any]],
) -> dict[str, Any]:
    try:
        return await resolve_plugin_delivery_target(
            plugin_id=data.plugin_id,
            execution_mode=data.execution_mode,
            image_ref=data.image_ref,
            device=data.device,
            target_os=data.target_os,
            target_arch=data.target_arch,
            target_python_version=data.target_python_version,
            host_port=data.host_port,
            container_port=data.container_port,
            uv_source_dir=data.uv_source_dir,
            uv_entrypoint=data.uv_entrypoint,
            uv_lockfile_name=data.uv_lockfile_name,
            uv_lockfile_sha256=data.uv_lockfile_sha256,
            python_requirement=data.python_requirement,
            weights=_to_weight_specs(data.weights),
            online_nodes=online_nodes,
        )
    except TargetUnsupportedImageError as exc:
        raise HTTPException(
            status_code=422,
            detail=exc.to_detail(),
        ) from None
    except ImageResolveError as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_image_resolve_failed",
                "message": str(exc),
            },
        ) from None
    except OfflineBundleError as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_manual_plan_invalid",
                "message": str(exc),
            },
        ) from None


@router.post("/manual-plan", response_model=ManualBundlePlanOut)
async def build_shared_manual_install_plan(
    data: ManualBundlePlanIn,
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> ManualBundlePlanOut:
    online_nodes = get_plugin_deploy_store().online_nodes()
    if data.deployment and data.execution_mode == "uv_venv":
        online_nodes = [
            _select_runner_node_for_export(
                online_nodes,
                execution_mode=data.execution_mode,
                requested_deployment=data.deployment,
            )
        ]
    plan = await _resolve_shared_plan(data, online_nodes=online_nodes)
    return ManualBundlePlanOut.model_validate(plan)


@router.post("/exports", response_model=OfflineBundleExportJobOut, status_code=201)
async def create_offline_bundle_export_job(
    data: ManualBundlePlanIn,
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> OfflineBundleExportJobOut:
    online_nodes = get_plugin_deploy_store().online_nodes()
    target_node = _select_runner_node_for_export(
        online_nodes,
        execution_mode=data.execution_mode,
        requested_deployment=data.deployment,
    )
    plan = await _resolve_shared_plan(data, online_nodes=[target_node])
    if plan["restricted_weights"] and not data.acknowledge_restricted_weights:
        names = ", ".join(item["path"] for item in plan["restricted_weights"])
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "restricted_weights_confirmation_required",
                "message": f"离线包包含受许可限制不可再分发的权重（{names}），请显式确认将在目标机按许可协议另行放置后再导出。",
            },
        )
    try:
        job = get_offline_bundle_export_store().create_job(
            plan=plan,
            deployment=str(target_node["deployment"]),
            runner_id=str(target_node["runner_id"]),
            acknowledge_restricted_weights=data.acknowledge_restricted_weights,
            requested_by_id=str(admin.id),
        )
    except OfflineBundleError as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_offline_bundle_invalid",
                "message": str(exc),
            },
        ) from None
    return OfflineBundleExportJobOut.model_validate(job)


@router.get("/exports/{export_id}", response_model=OfflineBundleExportJobOut)
async def get_offline_bundle_export_job(
    export_id: str,
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> OfflineBundleExportJobOut:
    try:
        job = get_offline_bundle_export_store().get_job(export_id)
    except ExportJobNotFoundError as exc:
        raise HTTPException(
            status_code=404,
            detail={
                "error_code": "offline_bundle_export_not_found",
                "message": str(exc),
            },
        ) from None
    return OfflineBundleExportJobOut.model_validate(job)


@router.post("/exports/{export_id}/cancel", response_model=OfflineBundleExportJobOut)
async def cancel_offline_bundle_export_job(
    export_id: str,
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> OfflineBundleExportJobOut:
    try:
        job = get_offline_bundle_export_store().cancel_job(export_id)
    except ExportJobNotFoundError as exc:
        raise HTTPException(
            status_code=404,
            detail={
                "error_code": "offline_bundle_export_not_found",
                "message": str(exc),
            },
        ) from None
    return OfflineBundleExportJobOut.model_validate(job)


@router.delete("/exports/{export_id}", response_model=OfflineBundleExportDeleteOut)
async def delete_offline_bundle_export_job(
    export_id: str,
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> OfflineBundleExportDeleteOut:
    try:
        deleted = get_offline_bundle_export_store().delete_job(export_id)
    except ExportJobNotFoundError as exc:
        raise HTTPException(
            status_code=404,
            detail={
                "error_code": "offline_bundle_export_not_found",
                "message": str(exc),
            },
        ) from None
    if not deleted:
        raise HTTPException(
            status_code=404,
            detail={
                "error_code": "offline_bundle_export_not_found",
                "message": f"离线包导出任务不存在：{export_id}",
            },
        )
    return OfflineBundleExportDeleteOut(deleted=True, export_id=export_id)


@router.get("/exports/{export_id}/download")
async def download_offline_bundle_archive(
    export_id: str,
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> StreamingResponse:
    try:
        job, archive_path = get_offline_bundle_export_store().archive_path_for_download(
            export_id
        )
    except ExportJobNotFoundError as exc:
        raise HTTPException(
            status_code=404,
            detail={
                "error_code": "offline_bundle_export_not_found",
                "message": str(exc),
            },
        ) from None
    except OfflineBundleError as exc:
        raise HTTPException(
            status_code=409,
            detail={"error_code": "offline_bundle_not_ready", "message": str(exc)},
        ) from None

    filename = str(job["archive_filename"])
    file_size = archive_path.stat().st_size
    headers = {
        "Content-Disposition": f'attachment; filename="{filename}"',
        "Content-Length": str(file_size),
        "X-YOAO-Offline-Arch": str(job["target_arch"]),
        "X-YOAO-Offline-Mode": str(job["execution_mode"]),
        "X-YOAO-Offline-Complete": "true" if job.get("complete") else "false",
    }
    if job.get("archive_sha256"):
        headers["X-Content-SHA256"] = str(job["archive_sha256"])

    return StreamingResponse(
        iter_disk_file_chunks(archive_path, chunk_size=STREAM_CHUNK_BYTES),
        media_type="application/gzip",
        headers=headers,
    )


@router.post("/runners/claim", include_in_schema=False)
async def runner_claim_offline_bundle_export(
    data: RunnerClaimExportIn,
    _runner: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> dict[str, Any]:
    job = get_offline_bundle_export_store().claim_next_job(
        deployment=data.deployment,
        runner_id=data.runner_id,
    )
    return {"job": job}


@router.get("/runners/exports/{export_id}/cancel-state", include_in_schema=False)
async def runner_check_offline_bundle_cancel_state(
    export_id: str,
    _runner: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> dict[str, Any]:
    store = get_offline_bundle_export_store()
    return {"cancel_requested": store.is_cancel_requested(export_id)}


@router.post("/runners/exports/{export_id}/progress", include_in_schema=False)
async def runner_report_offline_bundle_progress(
    export_id: str,
    data: RunnerExportProgressIn,
    _runner: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> dict[str, Any]:
    try:
        job = get_offline_bundle_export_store().record_progress(
            export_id,
            deployment=data.deployment,
            runner_id=data.runner_id,
            phase=data.phase,
            progress_percent=data.progress_percent,
            message=data.message,
        )
    except ExportJobNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from None
    except ExportRunnerMismatchError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    return {
        "id": job["id"],
        "status": job["status"],
        "cancel_requested": bool(
            job.get("cancel_requested") or job["status"] == "cancelled"
        ),
    }


@router.put("/runners/exports/{export_id}/upload", include_in_schema=False)
async def runner_stream_upload_offline_bundle(
    export_id: str,
    request: Request,
    x_bundle_deployment: str = Header(..., alias="X-Bundle-Deployment"),
    x_bundle_runner_id: str = Header(..., alias="X-Bundle-Runner-Id"),
    x_bundle_sha256: str | None = Header(default=None, alias="X-Bundle-SHA256"),
    _runner: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> dict[str, Any]:
    store = get_offline_bundle_export_store()
    try:
        staged_path = store.staging_path(export_id)
    except ExportJobNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from None

    if store.is_cancel_requested(export_id):
        staged_path.unlink(missing_ok=True)
        raise HTTPException(
            status_code=409,
            detail={"error_code": "export_cancelled", "message": "离线包导出已取消"},
        )

    try:
        with open(staged_path, "wb", opener=bundle_file_opener) as dst:
            async for chunk in request.stream():
                if not chunk:
                    continue
                if store.is_cancel_requested(export_id):
                    raise BundleExportCancelledError("离线包导出在上传期间已取消")
                dst.write(chunk)
            dst.flush()
            os.fsync(dst.fileno())

        completed = store.complete_job_from_staged_file(
            export_id,
            deployment=x_bundle_deployment,
            runner_id=x_bundle_runner_id,
            staged_path=staged_path,
            expected_sha256=x_bundle_sha256,
        )
        return completed
    except BundleExportCancelledError as exc:
        staged_path.unlink(missing_ok=True)
        raise HTTPException(
            status_code=409,
            detail={"error_code": "export_cancelled", "message": str(exc)},
        ) from None
    except ExportRunnerMismatchError as exc:
        staged_path.unlink(missing_ok=True)
        raise HTTPException(status_code=409, detail=str(exc)) from None
    except ExportJobNotFoundError as exc:
        staged_path.unlink(missing_ok=True)
        raise HTTPException(status_code=404, detail=str(exc)) from None
    except OfflineBundleError as exc:
        staged_path.unlink(missing_ok=True)
        raise HTTPException(
            status_code=422,
            detail={"error_code": "plugin_offline_bundle_invalid", "message": str(exc)},
        ) from None
    except Exception:
        staged_path.unlink(missing_ok=True)
        raise


@router.post("/runners/exports/{export_id}/fail", include_in_schema=False)
async def runner_fail_offline_bundle_export(
    export_id: str,
    data: RunnerExportFailIn,
    _runner: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> dict[str, Any]:
    try:
        job = get_offline_bundle_export_store().fail_job(
            export_id,
            deployment=data.deployment,
            runner_id=data.runner_id,
            error=data.error,
        )
    except ExportJobNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from None
    except ExportRunnerMismatchError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    return {"id": job["id"], "status": job["status"]}
