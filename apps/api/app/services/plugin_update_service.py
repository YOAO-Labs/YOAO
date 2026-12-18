"""Upstream update tracking, policy evaluation, and rollback-safe cutover for plugins."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
import json
import os
from pathlib import Path
import tempfile
import threading
from typing import Any, Literal

PluginUpdatePolicy = Literal[
    "notify_only",
    "auto_compatible_idle",
    "follow_dev",
    "pinned",
    "external_manual",
]

ChangeClassification = Literal[
    "none",
    "metadata_only",
    "new_version",
    "tag_digest_drift",
    "incompatible",
]

CutoverStrategy = Literal["blue_green", "drain_and_replace"]

VALID_UPDATE_POLICIES: frozenset[str] = frozenset(
    {
        "notify_only",
        "auto_compatible_idle",
        "follow_dev",
        "pinned",
        "external_manual",
    }
)


class PluginUpdateError(RuntimeError):
    pass


class PluginUpdateConflictError(PluginUpdateError):
    pass


class PluginUpdateRejectedError(PluginUpdateError):
    pass


def _utc_now_iso() -> str:
    return datetime.now(UTC).isoformat()


def _parse_semver_major(version: str | None) -> int | None:
    if not version:
        return None
    cleaned = version.strip().lstrip("vV")
    head = cleaned.split(".", 1)[0]
    return int(head) if head.isdigit() else None


def _extract_digest(artifact: str | None) -> str | None:
    if not artifact or "@sha256:" not in artifact:
        return None
    return "sha256:" + artifact.split("@sha256:", 1)[1].strip().lower()


def _normalize_str_set(items: Sequence[str] | None) -> set[str]:
    if not items:
        return set()
    return {str(x).strip().lower() for x in items if str(x).strip()}


@dataclass(frozen=True)
class UpdateCandidateEvaluation:
    installation_id: str
    plugin_id: str
    execution_mode: str
    policy: PluginUpdatePolicy
    installed_version: str | None
    installed_digest: str | None
    running_version: str | None
    running_digest: str | None
    upstream_available_version: str | None
    upstream_digest: str | None
    tracked_image_ref: str | None
    update_available: bool
    change_classification: ChangeClassification
    compatible: bool
    incompatibility_reason: str | None
    requires_reconfirmation: bool
    reconfirmation_reasons: tuple[str, ...]
    requires_approval: bool
    requires_reauth: bool
    can_platform_update: bool
    can_auto_execute: bool
    offline: bool
    last_checked_at: str | None
    last_successful_check_at: str | None
    last_check_error: str | None

    def to_dict(self) -> dict[str, Any]:
        return {
            "installation_id": self.installation_id,
            "plugin_id": self.plugin_id,
            "execution_mode": self.execution_mode,
            "policy": self.policy,
            "installed_version": self.installed_version,
            "installed_digest": self.installed_digest,
            "running_version": self.running_version,
            "running_digest": self.running_digest,
            "upstream_available_version": self.upstream_available_version,
            "upstream_digest": self.upstream_digest,
            "tracked_image_ref": self.tracked_image_ref,
            "update_available": self.update_available,
            "change_classification": self.change_classification,
            "compatible": self.compatible,
            "incompatibility_reason": self.incompatibility_reason,
            "requires_reconfirmation": self.requires_reconfirmation,
            "reconfirmation_reasons": list(self.reconfirmation_reasons),
            "requires_approval": self.requires_approval,
            "requires_reauth": self.requires_reauth,
            "can_platform_update": self.can_platform_update,
            "can_auto_execute": self.can_auto_execute,
            "offline": self.offline,
            "last_checked_at": self.last_checked_at,
            "last_successful_check_at": self.last_successful_check_at,
            "last_check_error": self.last_check_error,
        }


def evaluate_installation_update_status(
    *,
    installation_id: str,
    plugin_id: str,
    execution_mode: str,
    policy: PluginUpdatePolicy,
    installed_version: str | None,
    installed_artifact: str | None,
    installed_lockfile_sha256: str | None = None,
    running_version: str | None = None,
    running_artifact: str | None = None,
    upstream_version: str | None = None,
    upstream_artifact: str | None = None,
    upstream_lockfile_sha256: str | None = None,
    tracked_image_ref: str | None = None,
    installed_content_hash: str | None = None,
    upstream_content_hash: str | None = None,
    installed_permissions: Sequence[str] = (),
    upstream_permissions: Sequence[str] = (),
    installed_source_tier: str = "official",
    upstream_source_tier: str | None = None,
    installed_models: Sequence[str] = (),
    upstream_models: Sequence[str] = (),
    security_profile: str = "lan",
    has_remote_ssh_auth: bool = False,
    is_ssh_managed: bool = False,
    offline: bool = False,
    last_checked_at: str | None = None,
    last_successful_check_at: str | None = None,
    last_check_error: str | None = None,
) -> UpdateCandidateEvaluation:
    installed_digest = _extract_digest(installed_artifact) or installed_lockfile_sha256
    running_digest = _extract_digest(running_artifact) or installed_digest
    upstream_digest = _extract_digest(upstream_artifact) or upstream_lockfile_sha256

    effective_policy: PluginUpdatePolicy = (
        "external_manual" if execution_mode == "direct" else policy
    )

    version_changed = bool(
        upstream_version
        and installed_version
        and upstream_version.strip() != installed_version.strip()
    )
    digest_changed = bool(
        upstream_digest
        and installed_digest
        and upstream_digest.strip().lower() != installed_digest.strip().lower()
    )
    metadata_only_changed = bool(
        not version_changed
        and not digest_changed
        and upstream_content_hash
        and installed_content_hash
        and upstream_content_hash != installed_content_hash
    )

    compatible = True
    incompatibility_reason: str | None = None
    inst_major = _parse_semver_major(installed_version)
    up_major = _parse_semver_major(upstream_version)
    if (
        inst_major is not None
        and up_major is not None
        and up_major != inst_major
        and version_changed
    ):
        compatible = False
        incompatibility_reason = f"上游主版本由 v{inst_major} 变更为 v{up_major}，可能存在不兼容变更，需人工确认升级"

    reconfirm_reasons: list[str] = []
    added_perms = sorted(
        _normalize_str_set(upstream_permissions)
        - _normalize_str_set(installed_permissions)
    )
    if added_perms:
        reconfirm_reasons.append(f"新增权限或能力范围：{', '.join(added_perms)}")
    if upstream_source_tier and upstream_source_tier != installed_source_tier:
        reconfirm_reasons.append(
            f"插件来源层级由 {installed_source_tier} 变更为 {upstream_source_tier}"
        )
    added_models = sorted(
        _normalize_str_set(upstream_models) - _normalize_str_set(installed_models)
    )
    if added_models and security_profile == "strict":
        reconfirm_reasons.append(f"新增模型兼容范围：{', '.join(added_models)}")

    if not compatible:
        classification: ChangeClassification = "incompatible"
        update_available = True
    elif digest_changed and not version_changed:
        classification = "tag_digest_drift"
        update_available = True
    elif version_changed or digest_changed:
        classification = "new_version"
        update_available = True
    elif metadata_only_changed:
        classification = "metadata_only"
        update_available = False
    else:
        classification = "none"
        update_available = False

    if effective_policy == "pinned":
        update_available = False

    can_platform_update = (
        execution_mode != "direct" and effective_policy != "external_manual"
    )
    requires_reauth = bool(is_ssh_managed and not has_remote_ssh_auth)
    requires_approval = (
        security_profile == "strict" or bool(reconfirm_reasons) or not compatible
    )
    can_auto_execute = bool(
        update_available
        and effective_policy == "auto_compatible_idle"
        and compatible
        and can_platform_update
        and not requires_reauth
        and not requires_approval
        and not offline
    )

    return UpdateCandidateEvaluation(
        installation_id=installation_id,
        plugin_id=plugin_id,
        execution_mode=execution_mode,
        policy=effective_policy,
        installed_version=installed_version,
        installed_digest=installed_digest,
        running_version=running_version or installed_version,
        running_digest=running_digest,
        upstream_available_version=upstream_version,
        upstream_digest=upstream_digest,
        tracked_image_ref=tracked_image_ref,
        update_available=update_available,
        change_classification=classification,
        compatible=compatible,
        incompatibility_reason=incompatibility_reason,
        requires_reconfirmation=bool(reconfirm_reasons),
        reconfirmation_reasons=tuple(reconfirm_reasons),
        requires_approval=requires_approval,
        requires_reauth=requires_reauth,
        can_platform_update=can_platform_update,
        can_auto_execute=can_auto_execute,
        offline=offline,
        last_checked_at=last_checked_at,
        last_successful_check_at=last_successful_check_at,
        last_check_error=last_check_error,
    )


class PluginUpdateStateStore:
    def __init__(self, base_dir: Path) -> None:
        self.directory = base_dir / "update-state"

    def _path(self, installation_id: str) -> Path:
        safe = "".join(c for c in installation_id if c.isalnum() or c in "-_")
        if not safe:
            raise ValueError("invalid installation_id")
        return self.directory / f"{safe}.json"

    def read(self, installation_id: str) -> dict[str, Any]:
        path = self._path(installation_id)
        if not path.is_file():
            return {
                "installation_id": installation_id,
                "policy": "notify_only",
                "tracked_image_ref": None,
                "last_checked_at": None,
                "last_successful_check_at": None,
                "last_check_error": None,
                "upstream_version": None,
                "upstream_artifact": None,
                "upstream_content_hash": None,
                "upstream_permissions": [],
                "upstream_models": [],
            }
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {"installation_id": installation_id, "policy": "notify_only"}
        return (
            data
            if isinstance(data, dict)
            else {"installation_id": installation_id, "policy": "notify_only"}
        )

    def write(self, installation_id: str, data: Mapping[str, Any]) -> dict[str, Any]:
        self.directory.mkdir(parents=True, exist_ok=True)
        target = self._path(installation_id)
        payload = dict(data)
        payload["installation_id"] = installation_id
        fd, tmp = tempfile.mkstemp(dir=self.directory, prefix=".update-state-")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(payload, handle, indent=2, ensure_ascii=False)
                handle.flush()
                os.fsync(handle.fileno())
            os.chmod(tmp, 0o600)
            os.replace(tmp, target)
        finally:
            Path(tmp).unlink(missing_ok=True)
        return payload

    def set_policy(
        self,
        installation_id: str,
        *,
        policy: PluginUpdatePolicy,
        tracked_image_ref: str | None = None,
    ) -> dict[str, Any]:
        if policy not in VALID_UPDATE_POLICIES:
            raise PluginUpdateRejectedError(f"不支持的更新策略：{policy!r}")
        state = self.read(installation_id)
        state["policy"] = policy
        if tracked_image_ref is not None:
            cleaned = tracked_image_ref.strip()
            state["tracked_image_ref"] = cleaned or None
        state["updated_at"] = _utc_now_iso()
        return self.write(installation_id, state)


@dataclass(frozen=True)
class CutoverExecutionResult:
    status: Literal[
        "succeeded",
        "deferred_busy",
        "rolled_back",
        "rollback_failed_halted",
    ]
    strategy: CutoverStrategy
    previous_installation_id: str
    candidate_installation_id: str | None
    active_installation_id: str | None
    downtime_expected: bool
    traffic_halted: bool
    alert_required: bool
    message: str
    details: dict[str, Any]


class PluginUpdateCoordinator:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._active_updates: set[str] = set()

    def _acquire(self, installation_id: str) -> None:
        with self._lock:
            if installation_id in self._active_updates:
                raise PluginUpdateConflictError(
                    f"实例 {installation_id} 已有正在进行的更新操作，拒绝并发更新"
                )
            self._active_updates.add(installation_id)

    def _release(self, installation_id: str) -> None:
        with self._lock:
            self._active_updates.discard(installation_id)

    async def execute_update(
        self,
        *,
        installation_id: str,
        candidate_installation_id: str,
        candidate_artifact: str,
        strategy: CutoverStrategy,
        in_flight_jobs: int,
        defer_when_busy: bool,
        allow_incompatible: bool,
        confirm_permission_expansion: bool,
        evaluation: UpdateCandidateEvaluation,
        drain_old: Callable[[str], Awaitable[None]],
        launch_candidate: Callable[[str, str], Awaitable[dict[str, Any]]],
        smoke_test_candidate: Callable[[str], Awaitable[bool]],
        switch_routing: Callable[[str, str], Awaitable[None]],
        restore_previous: Callable[[str], Awaitable[None]],
        verify_previous: Callable[[str], Awaitable[bool]],
        halt_traffic: Callable[[str], Awaitable[None]],
        cleanup_candidate: Callable[[str], Awaitable[None]],
    ) -> CutoverExecutionResult:
        if not evaluation.can_platform_update:
            raise PluginUpdateRejectedError(
                "外部自行维护服务不支持平台自动替换，请手动升级目标进程"
            )
        if evaluation.requires_reauth:
            raise PluginUpdateRejectedError(
                "缺少远端主机授权，请重新进行 SSH 认证后再更新"
            )
        if not evaluation.compatible and not allow_incompatible:
            raise PluginUpdateRejectedError(
                evaluation.incompatibility_reason
                or "候选版本不兼容，需明确确认后方可升级"
            )
        if evaluation.requires_reconfirmation and not confirm_permission_expansion:
            raise PluginUpdateRejectedError(
                "候选版本扩大了权限或来源范围，请先确认权限变更："
                + "；".join(evaluation.reconfirmation_reasons)
            )
        if in_flight_jobs > 0 and defer_when_busy:
            return CutoverExecutionResult(
                status="deferred_busy",
                strategy=strategy,
                previous_installation_id=installation_id,
                candidate_installation_id=None,
                active_installation_id=installation_id,
                downtime_expected=strategy == "drain_and_replace",
                traffic_halted=False,
                alert_required=False,
                message=f"当前存在 {in_flight_jobs} 个在途任务，已顺延至空闲窗口执行更新。",
                details={"in_flight_jobs": in_flight_jobs},
            )

        self._acquire(installation_id)
        downtime_expected = strategy == "drain_and_replace"
        try:
            if downtime_expected:
                await drain_old(installation_id)

            try:
                launch_meta = await launch_candidate(
                    candidate_installation_id, candidate_artifact
                )
                smoke_ok = await smoke_test_candidate(candidate_installation_id)
                if not smoke_ok:
                    raise PluginUpdateError("候选版本未通过探活与固定样本试跑")
                await switch_routing(installation_id, candidate_installation_id)
            except Exception as exc:
                await cleanup_candidate(candidate_installation_id)
                try:
                    await restore_previous(installation_id)
                    recovered = await verify_previous(installation_id)
                except Exception as rollback_exc:
                    await halt_traffic(installation_id)
                    return CutoverExecutionResult(
                        status="rollback_failed_halted",
                        strategy=strategy,
                        previous_installation_id=installation_id,
                        candidate_installation_id=candidate_installation_id,
                        active_installation_id=None,
                        downtime_expected=downtime_expected,
                        traffic_halted=True,
                        alert_required=True,
                        message=f"更新失败（{exc}）且回滚恢复异常（{rollback_exc}），已停流告警。",
                        details={
                            "update_error": str(exc),
                            "rollback_error": str(rollback_exc),
                        },
                    )
                if not recovered:
                    await halt_traffic(installation_id)
                    return CutoverExecutionResult(
                        status="rollback_failed_halted",
                        strategy=strategy,
                        previous_installation_id=installation_id,
                        candidate_installation_id=candidate_installation_id,
                        active_installation_id=None,
                        downtime_expected=downtime_expected,
                        traffic_halted=True,
                        alert_required=True,
                        message=f"更新失败（{exc}）且旧版本复测未通过，已停止业务流量并告警。",
                        details={"update_error": str(exc), "rollback_verified": False},
                    )
                return CutoverExecutionResult(
                    status="rolled_back",
                    strategy=strategy,
                    previous_installation_id=installation_id,
                    candidate_installation_id=candidate_installation_id,
                    active_installation_id=installation_id,
                    downtime_expected=downtime_expected,
                    traffic_halted=False,
                    alert_required=False,
                    message=f"候选版本校验失败（{exc}），已自动回滚至原版本并通过复测。",
                    details={"update_error": str(exc), "rollback_verified": True},
                )

            return CutoverExecutionResult(
                status="succeeded",
                strategy=strategy,
                previous_installation_id=installation_id,
                candidate_installation_id=candidate_installation_id,
                active_installation_id=candidate_installation_id,
                downtime_expected=downtime_expected,
                traffic_halted=False,
                alert_required=False,
                message="候选版本已通过探活与固定样本试跑，并完成流量切换。",
                details={"launch": launch_meta},
            )
        finally:
            self._release(installation_id)


plugin_update_coordinator = PluginUpdateCoordinator()
