"""Upstream update tracking, policy evaluation, and shared production update orchestration."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from yoao.contracts.inference.os_primitives import acquire_file_lock
from yoao.contracts.plugin.ui import (
    PluginUiManifestV1,
    compute_plugin_ui_approval_diff,
)
import json
import os
from pathlib import Path
import tempfile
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

UpdateTrigger = Literal["manual", "scheduled"]

UpdateLastResultStatus = Literal[
    "succeeded",
    "no_change",
    "deferred_busy",
    "rolled_back",
    "rollback_failed_halted",
    "failed",
]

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
    can_platform_update: bool
    can_auto_execute: bool
    offline: bool
    last_checked_at: str | None
    last_successful_check_at: str | None
    last_check_error: str | None
    is_ssh_managed: bool = False
    recommended_strategy: CutoverStrategy = "blue_green"
    interruption_expected: bool = False
    candidate_artifact: str | None = None
    blocked_reasons: tuple[str, ...] = ()
    traffic_halted: bool = False
    active_job: dict[str, Any] | None = None
    last_result: dict[str, Any] | None = None
    target_supported: bool = True
    target_unsupported_reason: str | None = None
    supported_targets: tuple[dict[str, Any], ...] = ()
    superseded_by_installation_id: str | None = None
    supersedes_installation_id: str | None = None
    installed_source_tree_sha256: str | None = None
    upstream_source_tree_sha256: str | None = None
    installed_commit_sha: str | None = None
    upstream_commit_sha: str | None = None
    tracked_source: dict[str, Any] | None = None
    ui_approval_diff: dict[str, Any] | None = None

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
            "can_platform_update": self.can_platform_update,
            "can_auto_execute": self.can_auto_execute,
            "offline": self.offline,
            "last_checked_at": self.last_checked_at,
            "last_successful_check_at": self.last_successful_check_at,
            "last_check_error": self.last_check_error,
            "is_ssh_managed": self.is_ssh_managed,
            "recommended_strategy": self.recommended_strategy,
            "interruption_expected": self.interruption_expected,
            "candidate_artifact": self.candidate_artifact,
            "blocked_reasons": list(self.blocked_reasons),
            "traffic_halted": self.traffic_halted,
            "active_job": self.active_job,
            "last_result": self.last_result,
            "target_supported": self.target_supported,
            "target_unsupported_reason": self.target_unsupported_reason,
            "supported_targets": [dict(t) for t in self.supported_targets],
            "superseded_by_installation_id": self.superseded_by_installation_id,
            "supersedes_installation_id": self.supersedes_installation_id,
            "installed_source_tree_sha256": self.installed_source_tree_sha256,
            "upstream_source_tree_sha256": self.upstream_source_tree_sha256,
            "installed_commit_sha": self.installed_commit_sha,
            "upstream_commit_sha": self.upstream_commit_sha,
            "tracked_source": dict(self.tracked_source)
            if self.tracked_source is not None
            else None,
            "ui_approval_diff": dict(self.ui_approval_diff)
            if self.ui_approval_diff is not None
            else None,
        }


def evaluate_installation_update_status(
    *,
    installation_id: str,
    plugin_id: str,
    execution_mode: str,
    policy: PluginUpdatePolicy,
    installed_version: str | None,
    installed_artifact: str | None,
    running_version: str | None = None,
    running_artifact: str | None = None,
    upstream_version: str | None = None,
    upstream_artifact: str | None = None,
    tracked_image_ref: str | None = None,
    installed_content_hash: str | None = None,
    upstream_content_hash: str | None = None,
    installed_source_tree_sha256: str | None = None,
    upstream_source_tree_sha256: str | None = None,
    installed_commit_sha: str | None = None,
    upstream_commit_sha: str | None = None,
    tracked_source: Mapping[str, Any] | None = None,
    installed_permissions: Sequence[str] = (),
    upstream_permissions: Sequence[str] = (),
    installed_source_tier: str = "official",
    upstream_source_tier: str | None = None,
    installed_models: Sequence[str] = (),
    upstream_models: Sequence[str] = (),
    installed_device: str | None = None,
    upstream_device: str | None = None,
    installed_asset_manifest_sha256: str | None = None,
    upstream_asset_manifest_sha256: str | None = None,
    installed_ui: PluginUiManifestV1 | Mapping[str, Any] | None = None,
    upstream_ui: Any = None,
    upstream_ui_unverified: bool = False,
    security_profile: str = "default",
    has_remote_ssh_auth: bool = False,
    is_ssh_managed: bool = False,
    offline: bool = False,
    last_checked_at: str | None = None,
    last_successful_check_at: str | None = None,
    last_check_error: str | None = None,
    recommended_strategy: CutoverStrategy = "blue_green",
    candidate_artifact: str | None = None,
    traffic_halted: bool = False,
    active_job: Mapping[str, Any] | None = None,
    last_result: Mapping[str, Any] | None = None,
    additional_blocked_reasons: Sequence[str] = (),
    target_supported: bool = True,
    target_unsupported_reason: str | None = None,
    supported_targets: Sequence[Mapping[str, Any]] = (),
    superseded_by_installation_id: str | None = None,
    supersedes_installation_id: str | None = None,
) -> UpdateCandidateEvaluation:
    is_uv = execution_mode == "uv_venv"
    if is_uv:
        installed_digest = running_digest = installed_source_tree_sha256
        upstream_digest = upstream_source_tree_sha256
    else:
        installed_digest = _extract_digest(installed_artifact)
        running_digest = _extract_digest(running_artifact) or installed_digest
        upstream_digest = _extract_digest(upstream_artifact)

    effective_policy: PluginUpdatePolicy = (
        "external_manual" if execution_mode == "direct" else policy
    )
    digest_changed = bool(
        upstream_digest
        and installed_digest
        and upstream_digest.strip().lower() != installed_digest.strip().lower()
    )
    version_changed = bool(
        (not is_uv or digest_changed)
        and upstream_version
        and installed_version
        and upstream_version.strip() != installed_version.strip()
    )
    metadata_only_changed = bool(
        not is_uv
        and not version_changed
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
    if is_uv and digest_changed and installed_source_tier != "official":
        reconfirm_reasons.append("非官方源码快照发生变更，需管理员重新确认授权")
    if upstream_source_tier and upstream_source_tier != installed_source_tier:
        reconfirm_reasons.append(
            f"插件来源层级由 {installed_source_tier} 变更为 {upstream_source_tier}"
        )
    added_models = sorted(
        _normalize_str_set(upstream_models) - _normalize_str_set(installed_models)
    )
    if added_models and security_profile == "strict":
        reconfirm_reasons.append(f"新增模型兼容范围：{', '.join(added_models)}")
    if (
        installed_device
        and upstream_device
        and installed_device.strip().lower() != upstream_device.strip().lower()
    ):
        reconfirm_reasons.append(
            f"运行设备类型由 {installed_device.strip().lower()} 变更为 {upstream_device.strip().lower()}"
        )
    if (
        upstream_asset_manifest_sha256
        and upstream_asset_manifest_sha256.strip()
        and (installed_asset_manifest_sha256 or "").strip()
        != upstream_asset_manifest_sha256.strip()
    ):
        reconfirm_reasons.append(
            "候选版本模型权重清单（asset_manifest_sha256）已变更，需确认权重审批"
        )

    ui_approval_diff: dict[str, Any] | None = None
    if (
        upstream_digest
        and not (upstream_ui_unverified and upstream_digest == installed_digest)
        and (
            installed_ui is not None
            or upstream_ui is not None
            or upstream_ui_unverified
        )
    ):
        ui_approval_diff = compute_plugin_ui_approval_diff(
            installed_ui,
            upstream_ui,
            installed_artifact_digest=installed_digest,
            candidate_artifact_digest=upstream_digest,
            candidate_ui_unverified=upstream_ui_unverified,
        )
        if not ui_approval_diff["compatible"]:
            compatible = False
            missing_text = ", ".join(
                ui_approval_diff["missing_capabilities"]
                or ui_approval_diff["unsupported_features"]
                or ui_approval_diff["compatibility_errors"]
            )
            ui_incompat = f"候选版本声明的 UI 面板或协议不兼容（缺项：{missing_text}），已暂停自动更新"
            incompatibility_reason = (
                f"{incompatibility_reason}；{ui_incompat}"
                if incompatibility_reason
                else ui_incompat
            )
        if ui_approval_diff["permissions_expanded"]:
            for reason in ui_approval_diff["expansion_reasons"]:
                if reason not in reconfirm_reasons:
                    reconfirm_reasons.append(reason)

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
    requires_approval = security_profile == "strict"

    resolved_candidate = None if is_uv else candidate_artifact
    if not is_uv and resolved_candidate is None and upstream_digest:
        resolved_candidate = upstream_artifact

    interruption_expected = recommended_strategy == "drain_and_replace"

    blocked: list[str] = []
    if is_uv and not installed_digest:
        can_platform_update = False
        blocked.append("当前实例缺少已安装源码快照摘要，请先由管理员核验并迁移实例")
    elif not can_platform_update:
        blocked.append("外部自行维护服务仅提示版本变化，平台不会代为升级")
    elif effective_policy == "pinned":
        blocked.append("当前策略为固定版本（pinned），不跟随上游变更")
    elif effective_policy == "notify_only":
        blocked.append("当前策略为仅提示（notify_only），需管理员手动执行升级")
    elif effective_policy == "follow_dev":
        blocked.append("跟随开发分支（follow_dev）仅跟踪上游引用，不会自动替换运行实例")
    if traffic_halted:
        blocked.append(
            "上次更新回滚复测失败已停流（rollback_failed_halted），需人工核查恢复"
        )
    if offline:
        blocked.append("上游目录或镜像源当前离线，无法校验候选制品")
    if not compatible and incompatibility_reason:
        blocked.append(incompatibility_reason)
    for r in reconfirm_reasons:
        blocked.append(f"候选版本扩大权限或来源范围，需人工确认（{r}）")
    if security_profile == "strict":
        blocked.append("严格安全档（strict）要求每次升级经人工审批确认")
    if interruption_expected and effective_policy == "auto_compatible_idle":
        blocked.append(
            "当前节点无空闲双实例切换资源（单卡或端口不足），替换将产生短暂中断，需人工确认"
        )
    if not target_supported:
        unsupported_msg = (
            target_unsupported_reason
            or "上游候选版本不支持当前目标机器（系统/架构/设备/Python）"
        )
        blocked.append(unsupported_msg)
    for extra in additional_blocked_reasons:
        if extra and extra not in blocked:
            blocked.append(extra)

    can_auto_execute = bool(
        update_available
        and target_supported
        and effective_policy == "auto_compatible_idle"
        and compatible
        and not reconfirm_reasons
        and can_platform_update
        and not requires_approval
        and not offline
        and not last_check_error
        and not traffic_halted
        and not interruption_expected
        and not additional_blocked_reasons
        and (
            upstream_source_tier == "official"
            if is_uv
            else resolved_candidate is not None
        )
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
        can_platform_update=can_platform_update and target_supported,
        can_auto_execute=can_auto_execute,
        offline=offline,
        last_checked_at=last_checked_at,
        last_successful_check_at=last_successful_check_at,
        last_check_error=last_check_error,
        is_ssh_managed=is_ssh_managed,
        recommended_strategy=recommended_strategy,
        interruption_expected=interruption_expected,
        candidate_artifact=resolved_candidate if target_supported else None,
        blocked_reasons=tuple(blocked),
        traffic_halted=traffic_halted,
        active_job=dict(active_job) if isinstance(active_job, Mapping) else None,
        last_result=dict(last_result) if isinstance(last_result, Mapping) else None,
        target_supported=target_supported,
        target_unsupported_reason=target_unsupported_reason,
        supported_targets=tuple(dict(t) for t in supported_targets),
        superseded_by_installation_id=superseded_by_installation_id,
        supersedes_installation_id=supersedes_installation_id,
        installed_source_tree_sha256=installed_source_tree_sha256,
        upstream_source_tree_sha256=upstream_source_tree_sha256,
        installed_commit_sha=installed_commit_sha,
        upstream_commit_sha=upstream_commit_sha,
        tracked_source=dict(tracked_source) if tracked_source is not None else None,
        ui_approval_diff=ui_approval_diff,
    )


def _event_time(at: str | None) -> datetime:
    if not at:
        return datetime.min.replace(tzinfo=UTC)
    value = datetime.fromisoformat(at)
    return value if value.tzinfo else value.replace(tzinfo=UTC)


def _newer_result(at: str, saved: Mapping[str, Any] | None) -> bool:
    return saved is None or _event_time(at) > _event_time(saved.get("at"))


_CHECK_FIELDS = {
    "last_checked_at",
    "last_check_error",
    "offline",
    "target_supported",
    "target_unsupported_reason",
    "supported_targets",
}


def _clear_check_snapshot(state: dict[str, Any]) -> None:
    for key in tuple(state):
        if key.startswith("upstream_") or key in _CHECK_FIELDS:
            del state[key]
    state["last_successful_check_at"] = None


def _merge_check_snapshot(state: dict[str, Any], check: Mapping[str, Any]) -> bool:
    checked_at = state["last_checked_at"]
    if checked_at and _event_time(check.get("last_checked_at")) <= _event_time(
        checked_at
    ):
        return False
    for key in tuple(state):
        if key.startswith("upstream_") and key not in check:
            del state[key]
    for key, value in check.items():
        if key.startswith("upstream_") or key in _CHECK_FIELDS:
            state[key] = value
    if _event_time(check.get("last_successful_check_at")) > _event_time(
        state["last_successful_check_at"]
    ):
        state["last_successful_check_at"] = check["last_successful_check_at"]
    return True


class PluginUpdateStateStore:
    def __init__(self, base_dir: Path) -> None:
        self.directory = base_dir / "update-state"

    def _path(self, installation_id: str) -> Path:
        safe = "".join(c for c in installation_id if c.isalnum() or c in "-_")
        if not safe:
            raise ValueError("invalid installation_id")
        return self.directory / f"{safe}.json"

    def _default_state(self, installation_id: str) -> dict[str, Any]:
        return {
            "installation_id": installation_id,
            "policy": "notify_only",
            "tracked_image_ref": None,
            "tracked_source": None,
            "installed_source_tree_sha256": None,
            "installed_commit_sha": None,
            "last_checked_at": None,
            "last_successful_check_at": None,
            "last_check_error": None,
            "upstream_version": None,
            "upstream_artifact": None,
            "upstream_source_tree_sha256": None,
            "upstream_commit_sha": None,
            "upstream_content_hash": None,
            "upstream_permissions": [],
            "upstream_models": [],
            "upstream_source_tier": None,
            "traffic_halted": False,
            "last_result": None,
            "superseded_by_installation_id": None,
            "supersedes_installation_id": None,
        }

    def read(self, installation_id: str) -> dict[str, Any]:
        path = self._path(installation_id)
        base = self._default_state(installation_id)
        if not path.is_file():
            return base
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return base
        if not isinstance(data, dict):
            return base
        identity = data.get("upstream_identity")
        if (
            isinstance(identity, dict)
            and identity.get("expected_execution_mode") == "uv_venv"
            and not identity.get("permissions")
        ):
            _clear_check_snapshot(data)
        merged = {**base, **data, "installation_id": installation_id}
        if merged.get("policy") not in VALID_UPDATE_POLICIES:
            merged["policy"] = "notify_only"
        return merged

    def _lock(self):
        self.directory.mkdir(parents=True, exist_ok=True)
        lock_path = self.directory / ".update-state.lock"
        return acquire_file_lock(lock_path, exclusive=True, blocking=True)

    def _write_unlocked(
        self, installation_id: str, data: Mapping[str, Any]
    ) -> dict[str, Any]:
        self.directory.mkdir(parents=True, exist_ok=True)
        target = self._path(installation_id)
        payload = {**self._default_state(installation_id), **dict(data)}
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

    def write(self, installation_id: str, data: Mapping[str, Any]) -> dict[str, Any]:
        with self._lock():
            return self._write_unlocked(installation_id, data)

    def record_installed_source_snapshot(
        self,
        installation_id: str,
        *,
        source_tree_sha256: str,
        commit_sha: str | None = None,
        tracked_source: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        with self._lock():
            state = self.read(installation_id)
            if state["superseded_by_installation_id"] or (
                state["installed_source_tree_sha256"] == source_tree_sha256
                and state["installed_commit_sha"] == commit_sha
                and state["tracked_source"] == tracked_source
            ):
                return state
            _clear_check_snapshot(state)
            state["installed_source_tree_sha256"] = source_tree_sha256
            state["installed_commit_sha"] = commit_sha
            state["tracked_source"] = dict(tracked_source) if tracked_source else None
            state["updated_at"] = _utc_now_iso()
            return self._write_unlocked(installation_id, state)

    def merge_check_state(
        self, installation_id: str, check_fields: Mapping[str, Any]
    ) -> dict[str, Any]:
        with self._lock():
            current = self.read(installation_id)
            if current["superseded_by_installation_id"]:
                return current
            for key in (
                "tracked_image_ref",
                "tracked_source",
                "installed_source_tree_sha256",
                "installed_commit_sha",
            ):
                if key in check_fields and check_fields[key] != current[key]:
                    return current
            if not _merge_check_snapshot(current, check_fields):
                return current
            return self._write_unlocked(installation_id, current)

    def set_policy(
        self,
        installation_id: str,
        *,
        policy: PluginUpdatePolicy,
        tracked_image_ref: str | None = None,
    ) -> dict[str, Any]:
        if policy not in VALID_UPDATE_POLICIES:
            raise PluginUpdateRejectedError(f"不支持的更新策略：{policy!r}")
        with self._lock():
            state = self.read(installation_id)
            if state["superseded_by_installation_id"]:
                raise PluginUpdateRejectedError(
                    "该实例已被替换，请在新实例上修改更新策略。"
                )
            state["policy"] = policy
            if tracked_image_ref is not None:
                cleaned = tracked_image_ref.strip()
                if state["tracked_image_ref"] != (cleaned or None):
                    state["tracked_image_ref"] = cleaned or None
                    _clear_check_snapshot(state)
            state["policy_updated_at"] = state["updated_at"] = _utc_now_iso()
            return self._write_unlocked(installation_id, state)

    def record_cutover_outcome(
        self,
        installation_id: str,
        *,
        job_id: str,
        status: UpdateLastResultStatus,
        message: str,
        at: str,
        trigger: UpdateTrigger = "manual",
        candidate_installation_id: str | None = None,
        traffic_halted: bool = False,
        carry_to_candidate: bool = False,
        new_installed_content_hash: str | None = None,
    ) -> dict[str, Any]:
        with self._lock():
            state = self.read(installation_id)
            if state["superseded_by_installation_id"] or not _newer_result(
                at, state["last_result"]
            ):
                return state
            state["last_result"] = {
                "job_id": job_id,
                "status": status,
                "message": message,
                "at": at,
                "trigger": trigger,
                "previous_installation_id": installation_id,
                "candidate_installation_id": candidate_installation_id,
            }
            if status != "deferred_busy":
                state["traffic_halted"] = traffic_halted
            state["updated_at"] = _utc_now_iso()
            if status == "succeeded" and candidate_installation_id:
                state["superseded_by_installation_id"] = candidate_installation_id
                if carry_to_candidate:
                    self._carry_to_candidate_unlocked(
                        state, candidate_installation_id, new_installed_content_hash
                    )
            return self._write_unlocked(installation_id, state)

    def _carry_to_candidate_unlocked(
        self, state: Mapping[str, Any], candidate_id: str, content_hash: str | None
    ) -> None:
        candidate = self.read(candidate_id)
        candidate["supersedes_installation_id"] = state["installation_id"]
        result = state["last_result"]
        source_cutover = bool(
            candidate["installed_source_tree_sha256"]
            or state["installed_source_tree_sha256"]
            or state["tracked_source"]
        )
        if _event_time(candidate.get("policy_updated_at")) < _event_time(result["at"]):
            candidate["policy"] = state["policy"]
            if not source_cutover:
                candidate["tracked_image_ref"] = state["tracked_image_ref"]
        if not source_cutover and (
            candidate["tracked_image_ref"] == state["tracked_image_ref"]
        ):
            _merge_check_snapshot(candidate, state)
        if _newer_result(result["at"], candidate["last_result"]):
            candidate["last_result"] = result
            candidate["traffic_halted"] = False
            candidate["updated_at"] = state["updated_at"]
            if content_hash:
                candidate["installed_content_hash"] = content_hash
        self._write_unlocked(candidate_id, candidate)


def find_installation_update_jobs(
    store: Any, installation_id: str
) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    """Return (active_or_pending_inspection_job, latest_terminal_job) for an installation."""
    target = str(installation_id).strip()
    active_job: dict[str, Any] | None = None
    latest_terminal: dict[str, Any] | None = None
    latest_terminal_at: datetime | None = None
    for job in store.jobs():
        if job.get("action") != "update_inference_plugin":
            continue
        payload = job.get("payload")
        if not isinstance(payload, Mapping):
            continue
        job_inst = str(payload.get("installation_id") or "").strip()
        job_res = job.get("result") if isinstance(job.get("result"), Mapping) else {}
        cand_inst = str(job_res.get("candidate_installation_id") or "").strip()
        if target not in {job_inst, cand_inst}:
            continue
        status = str(job.get("status") or "")
        if status in {"queued", "running"} or job.get("requires_inspection"):
            if active_job is None and (
                target == job_inst or job.get("requires_inspection")
            ):
                active_job = job
            continue
        at = _event_time(job.get("updated_at") or job.get("created_at"))
        if latest_terminal_at is None or at > latest_terminal_at:
            latest_terminal = job
            latest_terminal_at = at
    return active_job, latest_terminal


def format_active_update_job_summary(
    job: Mapping[str, Any] | None,
) -> dict[str, Any] | None:
    if job is None:
        return None
    payload = job.get("payload") if isinstance(job.get("payload"), Mapping) else {}
    trigger: UpdateTrigger = (
        "scheduled" if payload.get("trigger") == "scheduled" else "manual"
    )
    status = str(job.get("status") or "queued")
    if status not in {"queued", "running", "succeeded", "failed", "interrupted"}:
        status = "running"
    phase = str(job.get("phase") or status)
    if job.get("requires_inspection") and status in {"failed", "interrupted"}:
        phase = "requires_inspection"
    return {
        "id": str(job["id"]),
        "status": status,
        "phase": phase,
        "trigger": trigger,
        "created_at": str(job.get("created_at") or _utc_now_iso()),
    }


def derive_last_result_from_job(
    job: Mapping[str, Any] | None,
    saved_last_result: Mapping[str, Any] | None,
) -> dict[str, Any] | None:
    if job is None:
        return dict(saved_last_result) if saved_last_result is not None else None
    job_id = str(job.get("id") or "")
    res = job.get("result") if isinstance(job.get("result"), Mapping) else {}
    raw_outcome = str(res.get("outcome") or res.get("status") or "")
    if job.get("requires_inspection") and raw_outcome in {
        "switching_routing",
        "cutover_uncertain",
        "cutover_committed",
    }:
        if saved_last_result and saved_last_result.get("job_id") != job_id:
            return dict(saved_last_result)
        return None
    at = job.get("updated_at") or job["created_at"]
    if saved_last_result is not None and not _newer_result(at, saved_last_result):
        return dict(saved_last_result)
    payload = job.get("payload") if isinstance(job.get("payload"), Mapping) else {}
    trigger: UpdateTrigger = (
        "scheduled" if payload.get("trigger") == "scheduled" else "manual"
    )
    prev_id = str(
        res.get("previous_installation_id") or payload.get("installation_id") or ""
    )
    cand_id = (
        str(res["candidate_installation_id"])
        if res.get("candidate_installation_id")
        else None
    )
    message = res.get("message")
    if (
        raw_outcome == "cutover_committed"
        and job.get("requires_inspection") is False
        and cand_id
        and res.get("active_installation_id") == cand_id
    ):
        raw_outcome = "succeeded"
        message = "切流已提交，原作业中断，管理员已核查解锁。"
    if raw_outcome in {
        "succeeded",
        "no_change",
        "deferred_busy",
        "rolled_back",
        "rollback_failed_halted",
    }:
        mapped_status: UpdateLastResultStatus = raw_outcome  # type: ignore[assignment]
    elif raw_outcome == "updated":
        mapped_status = "succeeded"
    elif job.get("status") == "succeeded":
        mapped_status = "succeeded"
    else:
        err_text = str(job.get("error") or "")
        if "rollback_failed_halted" in err_text or res.get("traffic_halted") is True:
            mapped_status = "rollback_failed_halted"
        elif "自动回滚至原版本" in err_text or res.get("rolled_back") is True:
            mapped_status = "rolled_back"
        else:
            mapped_status = "failed"
    msg = str(
        message
        or job.get("error")
        or (
            job["events"][-1]["message"]
            if isinstance(job.get("events"), list) and job["events"]
            else "更新作业已结束"
        )
    )
    return {
        "job_id": job_id,
        "status": mapped_status,
        "message": msg,
        "at": at,
        "trigger": trigger,
        "previous_installation_id": prev_id,
        "candidate_installation_id": cand_id,
    }
