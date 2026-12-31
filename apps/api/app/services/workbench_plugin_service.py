"""Pure-frontend workbench plugin installation, upgrade, rollback, project binding, and script delivery."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import replace
from datetime import datetime, timezone
import hashlib
import json
import re
from typing import Any, Literal
from uuid import UUID, uuid4

from fastapi import HTTPException, Request
from pydantic import ValidationError
from sqlalchemy import Uuid, cast, column, func, select, text, true
from sqlalchemy.dialects.postgresql import ARRAY, JSONB
from sqlalchemy.ext.asyncio import AsyncSession
from yoao.contracts.plugin import (
    PluginUiSandboxSpecV1,
    WorkbenchExtensionManifestV1,
    check_plugin_ui_compatibility,
    compute_plugin_ui_approval_diff,
    verify_plugin_signature,
)

from app.config import settings
from app.services.audit import AuditAction, AuditService
from app.services.identity_contracts import IdentityActorFacts
from app.services.plugin_bundle_verifier import (
    _OFFICIAL_VERIFIED_PUBLISHERS,
    VerifiedWorkbenchBundle,
    load_trust_policy_from_settings,
    verify_workbench_plugin_bundle,
)
from app.services.plugin_icon_store import PluginIconStore
from app.services.project_aggregates import managed_project_scope_clause

_SEMVER_RE = re.compile(
    r"[vV]?([0-9]+)(?:\.([0-9]+))?(?:\.([0-9]+))?"
    r"(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?"
)


def _version_order(version: str) -> tuple | None:
    """SemVer precedence, accepting the existing abbreviated major/minor forms."""
    match = _SEMVER_RE.fullmatch(version.strip())
    if match is None:
        return None
    major, minor, patch, prerelease = match.groups()
    identifiers = (
        tuple(
            (0, int(part)) if part.isdigit() else (1, part)
            for part in prerelease.split(".")
        )
        if prerelease
        else ()
    )
    return int(major), int(minor or 0), int(patch or 0), prerelease is None, identifiers


def _permissions_snapshot(manifest: WorkbenchExtensionManifestV1) -> dict[str, Any]:
    panels = []
    for p in manifest.ui.panels:
        assert p.sandbox is not None
        panels.append(
            {
                "panel_id": p.id,
                "contexts": list(p.contexts),
                "targets": list(p.sandbox.targets),
                "bridge_version": p.sandbox.bridge_version,
                "required_capabilities": list(p.sandbox.required_capabilities),
                "summary_fields": (
                    p.sandbox.summary_fields.model_dump(mode="json")
                    if p.sandbox.summary_fields is not None
                    else None
                ),
                "allowed_actions": list(p.sandbox.allowed_actions),
                "script_sha256": p.sandbox.sha256,
            }
        )
    return {"panels": panels}


def _install_target(manifest: WorkbenchExtensionManifestV1) -> str:
    return ",".join(
        sorted({t for p in manifest.ui.panels if p.sandbox for t in p.sandbox.targets})
    )


def require_trusted_workbench_manifest(
    record: Mapping[str, Any],
) -> WorkbenchExtensionManifestV1:
    """Revalidate the signed manifest and the exact grant, not a cached trust bit."""
    raw = record.get("manifest_json")
    try:
        manifest = WorkbenchExtensionManifestV1.model_validate(raw)
    except ValidationError as exc:
        raise HTTPException(
            status_code=403, detail="安装清单损坏，已阻止加载插件。"
        ) from exc

    trusted, revoked, allow_unverified = load_trust_policy_from_settings()
    verification = verify_plugin_signature(
        raw,
        record.get("signature_json"),
        trusted_publishers=trusted,
        revoked_key_fingerprints=revoked,
        verified_publisher_names=_OFFICIAL_VERIFIED_PUBLISHERS,
        allow_unverified_third_party=allow_unverified,
    )
    if verification.status == "blocked":
        raise HTTPException(
            status_code=403,
            detail={
                "error_code": f"plugin_{verification.block_reason}",
                "message": verification.message,
                "remediation": verification.remediation,
            },
        )
    if (
        verification.manifest_sha256 != record.get("manifest_sha256")
        or verification.key_fingerprint != record.get("key_fingerprint")
        or (record.get("publisher_verified") and not verification.publisher_verified)
        or manifest.plugin_id != record.get("plugin_id")
        or manifest.version != record.get("version")
        or manifest.publisher != record.get("publisher")
        or _install_target(manifest) != record.get("install_target")
        or _permissions_snapshot(manifest) != record.get("permissions_json")
        or not check_plugin_ui_compatibility(raw["ui"]).compatible
    ):
        raise HTTPException(
            status_code=403,
            detail={
                "error_code": "plugin_approval_invalid",
                "message": "当前清单、权限或发布者身份与安装批准不符，已阻止加载插件。",
            },
        )
    return manifest


class WorkbenchPluginStore:
    """Data access over yoao_settings_v1 workbench plugin SECURITY DEFINER functions."""

    def __init__(self, db: AsyncSession) -> None:
        self._db = db

    async def list_installations(self) -> list[dict[str, Any]]:
        result = await self._db.execute(
            text("SELECT yoao_settings_v1.list_workbench_plugins()")
        )
        return [dict(row[0]) for row in result.all() if row[0] is not None]

    async def get_installation(self, installation_id: UUID) -> dict[str, Any] | None:
        result = await self._db.execute(
            text("SELECT yoao_settings_v1.get_workbench_plugin(:installation_id)"),
            {"installation_id": installation_id},
        )
        val = result.scalar_one_or_none()
        return dict(val) if isinstance(val, Mapping) else None

    async def upsert_installation(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        result = await self._db.execute(
            text(
                "SELECT yoao_settings_v1.upsert_workbench_plugin(CAST(:payload AS jsonb))"
            ),
            {"payload": json.dumps(dict(payload), ensure_ascii=False)},
        )
        row = result.scalar_one()
        if row is None:
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "installation_revision_mismatch",
                    "message": "插件安装已变更或卸载，请刷新后再试。",
                },
            )
        return dict(row)

    async def put_asset(
        self,
        *,
        installation_id: UUID,
        revision: int,
        panel_id: str,
        entry_path: str,
        media_type: str,
        sha256: str,
        script_bytes: bytes,
    ) -> None:
        await self._db.execute(
            text(
                "SELECT yoao_settings_v1.put_workbench_plugin_asset("
                ":installation_id, :revision, :panel_id, :entry_path, "
                ":media_type, :sha256, :script_bytes)"
            ),
            {
                "installation_id": installation_id,
                "revision": revision,
                "panel_id": panel_id,
                "entry_path": entry_path,
                "media_type": media_type,
                "sha256": sha256,
                "script_bytes": script_bytes,
            },
        )

    async def get_asset(
        self, *, installation_id: UUID, revision: int, panel_id: str
    ) -> dict[str, Any] | None:
        result = await self._db.execute(
            text(
                "SELECT entry_path, media_type, sha256, size_bytes, script_bytes "
                "FROM yoao_settings_v1.get_workbench_plugin_asset("
                ":installation_id, :revision, :panel_id)"
            ),
            {
                "installation_id": installation_id,
                "revision": revision,
                "panel_id": panel_id,
            },
        )
        row = result.mappings().first()
        return dict(row) if row is not None else None

    async def get_project_script(
        self, *, project_id: UUID, installation_id: UUID, panel_id: str
    ) -> Mapping[str, Any] | None:
        result = await self._db.execute(
            text(
                """
                SELECT w.record, a.entry_path, a.media_type, a.sha256, a.size_bytes, a.script_bytes
                FROM yoao_settings_v1.list_project_workbench_plugins(:project_id) AS w(record)
                LEFT JOIN LATERAL yoao_settings_v1.get_workbench_plugin_asset(
                    :installation_id, CAST(w.record ->> 'artifact_revision' AS integer), :panel_id
                ) AS a ON true
                WHERE CAST(w.record ->> 'installation_id' AS uuid) = :installation_id
                """
            ),
            {
                "project_id": project_id,
                "installation_id": installation_id,
                "panel_id": panel_id,
            },
        )
        return result.mappings().one_or_none()

    async def set_status(
        self, installation_id: UUID, status: Literal["active", "disabled"]
    ) -> dict[str, Any] | None:
        result = await self._db.execute(
            text(
                "SELECT yoao_settings_v1.set_workbench_plugin_status(:installation_id, :status)"
            ),
            {"installation_id": installation_id, "status": status},
        )
        updated = result.scalar_one()
        if updated is not None and status == "active":
            await _verify_stored_release(self, installation_id, updated)
        return updated

    async def delete_installation(self, installation_id: UUID) -> bool:
        result = await self._db.execute(
            text("SELECT yoao_settings_v1.delete_workbench_plugin(:installation_id)"),
            {"installation_id": installation_id},
        )
        return bool(result.scalar_one())

    async def set_project_binding(
        self,
        *,
        project_id: UUID,
        installation_id: UUID,
        enabled: bool,
        updated_by: UUID | None,
    ) -> dict[str, Any] | None:
        result = await self._db.execute(
            text(
                "SELECT yoao_settings_v1.set_project_workbench_plugin_binding("
                ":project_id, :installation_id, :enabled, :updated_by)"
            ),
            {
                "project_id": project_id,
                "installation_id": installation_id,
                "enabled": enabled,
                "updated_by": updated_by,
            },
        )
        binding = result.scalar_one()
        if binding is not None and enabled:
            record = await self.get_installation(installation_id)
            if record is None or record["status"] != "active":
                raise HTTPException(
                    status_code=409, detail="请先启用该插件，再绑定项目。"
                )
            await _verify_stored_release(self, installation_id, record)
        return binding

    async def list_project_plugins(self, project_id: UUID) -> list[dict[str, Any]]:
        result = await self._db.execute(
            text("SELECT yoao_settings_v1.list_project_workbench_plugins(:project_id)"),
            {"project_id": project_id},
        )
        return [dict(row[0]) for row in result.all() if row[0] is not None]

    async def list_project_bindings(
        self, installation_ids: list[UUID], actor: IdentityActorFacts
    ) -> dict[str, list[dict[str, Any]]]:
        if not installation_ids:
            return {}
        ids = (
            func.unnest(cast(installation_ids, ARRAY(Uuid)))
            .table_valued("id")
            .render_derived()
        )
        bindings = (
            func.yoao_settings_v1.list_workbench_plugin_project_bindings(ids.c.id)
            .table_valued(column("binding", JSONB))
            .render_derived()
        )
        binding = bindings.c.binding
        stmt = select(binding).select_from(ids.join(bindings, true()))
        scope = managed_project_scope_clause(
            actor, cast(binding["project_id"].astext, Uuid)
        )
        if scope is not None:
            stmt = stmt.where(scope)
        result: dict[str, list[dict[str, Any]]] = {}
        for row in await self._db.scalars(stmt):
            result.setdefault(row["installation_id"], []).append(row)
        return result


def preflight_workbench_bundle(
    raw_bytes: bytes,
    filename: str,
    *,
    install_source: str = "offline_bundle",
) -> VerifiedWorkbenchBundle:
    """Run non-executing preflight verification on a workbench plugin archive."""
    return verify_workbench_plugin_bundle(
        raw_bytes, filename, install_source=install_source
    )


def _require_confirmed_bundle(
    verified: VerifiedWorkbenchBundle, expected_preflight_digest: str
) -> WorkbenchExtensionManifestV1:
    if (
        not verified.can_install
        or verified.manifest is None
        or verified.signature_dict is None
    ):
        status = 400
        if verified.block_reason in {
            "policy_forbidden",
            "publisher_impersonation",
            "key_revoked",
        }:
            status = 403
        elif verified.block_reason in {
            "plugin_bundle_replay_blocked",
            "plugin_version_downgrade_blocked",
            "plugin_version_unordered",
        }:
            status = 409
        raise HTTPException(
            status_code=status,
            detail={
                "error_code": verified.block_reason or "workbench_bundle_blocked",
                "message": verified.block_message or "安装包未通过安全校验",
                "remediation": verified.remediation,
            },
        )
    if verified.preflight_digest != expected_preflight_digest:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "preflight_package_swapped",
                "message": "安装包、来源、信任状态或安装修订在预检后发生变化，请重新预检并确认。",
                "remediation": "请重新上传安装包进行预检后再确认安装。",
            },
        )
    return verified.manifest


async def _persist_bundle(
    db: AsyncSession,
    *,
    actor: IdentityActorFacts,
    request: Request | None,
    installation_id: UUID,
    install_source: str,
    verified: VerifiedWorkbenchBundle,
    manifest: WorkbenchExtensionManifestV1,
    existing: dict[str, Any] | None = None,
    diff: dict[str, Any] | None = None,
) -> dict[str, Any]:
    icon_url = None
    if verified.sanitized_icon is not None:
        icon_url = (await PluginIconStore.publish(db, verified.sanitized_icon)).icon_url

    revision = existing["revision"] + 1 if existing is not None else 1
    previous_snapshot = None
    if existing is not None:
        previous_snapshot = {
            key: value
            for key, value in existing.items()
            if key
            not in {
                "previous_snapshot_json",
                "revision",
                "status",
                "highest_version",
                "created_at",
                "updated_at",
            }
        }
    targets_csv = _install_target(manifest)
    permissions = _permissions_snapshot(manifest)
    store = WorkbenchPluginStore(db)

    record = await store.upsert_installation(
        {
            "installation_id": str(installation_id),
            "plugin_id": manifest.plugin_id,
            "version": manifest.version,
            "display_name": manifest.display_name or manifest.plugin_id,
            "publisher": manifest.publisher,
            "source_tier": (
                "official"
                if verified.verification.publisher_verified
                else "third_party"
            ),
            "status": existing["status"] if existing is not None else "active",
            "revision": revision,
            "artifact_revision": revision,
            "highest_version": manifest.version,
            "manifest_json": verified.manifest_dict,
            "manifest_sha256": verified.verification.manifest_sha256,
            "signature_json": verified.signature_dict,
            "key_fingerprint": verified.verification.key_fingerprint,
            "publisher_verified": verified.verification.publisher_verified,
            "approved_by": str(actor.id),
            "approved_at": datetime.now(timezone.utc).isoformat(),
            "install_target": targets_csv,
            "install_source": install_source,
            "permissions_json": permissions,
            "icon_url": icon_url,
            "bundle_sha256": verified.bundle_sha256,
            "previous_snapshot_json": previous_snapshot,
        }
    )
    for panel_id, (entry, media_type, sha256, script_bytes) in verified.scripts.items():
        await store.put_asset(
            installation_id=installation_id,
            revision=revision,
            panel_id=panel_id,
            entry_path=entry,
            media_type=media_type,
            sha256=sha256,
            script_bytes=script_bytes,
        )

    action = AuditAction.PLUGIN_WORKBENCH_INSTALL
    detail: dict[str, Any] = {
        "plugin_id": manifest.plugin_id,
        "version": manifest.version,
        "revision": revision,
        "publisher": manifest.publisher,
        "publisher_verified": verified.verification.publisher_verified,
        "key_fingerprint": verified.verification.key_fingerprint,
        "manifest_sha256": verified.verification.manifest_sha256,
        "bundle_sha256": verified.bundle_sha256,
        "install_target": targets_csv,
        "install_source": install_source,
        "permissions": permissions,
    }
    if existing is not None:
        assert diff is not None
        action = AuditAction.PLUGIN_WORKBENCH_UPDATE
        detail.update(
            previous_version=existing["version"],
            new_version=manifest.version,
            previous_revision=existing["revision"],
            new_revision=revision,
            expansion_reasons=diff["expansion_reasons"],
        )
    await AuditService.log(
        db,
        actor=actor,
        action=action,
        target_type="workbench_plugin_installation",
        target_id=str(installation_id),
        detail=detail,
        request=request,
    )
    return record


async def install_workbench_bundle(
    db: AsyncSession,
    *,
    actor: IdentityActorFacts,
    raw_bytes: bytes,
    filename: str,
    expected_preflight_digest: str,
    install_source: str = "offline_bundle",
    request: Request | None = None,
) -> dict[str, Any]:
    verified = preflight_workbench_bundle(
        raw_bytes, filename, install_source=install_source
    )
    return await _persist_bundle(
        db,
        actor=actor,
        request=request,
        installation_id=uuid4(),
        install_source=install_source,
        verified=verified,
        manifest=_require_confirmed_bundle(verified, expected_preflight_digest),
    )


async def compute_workbench_update_preflight(
    db: AsyncSession,
    *,
    installation_id: UUID,
    raw_bytes: bytes,
    filename: str,
    install_source: str = "offline_bundle",
) -> tuple[VerifiedWorkbenchBundle, dict[str, Any], bool]:
    """Preflight an update bundle against an existing workbench installation."""
    store = WorkbenchPluginStore(db)
    existing = await store.get_installation(installation_id)
    if existing is None:
        raise HTTPException(
            status_code=404, detail="Workbench plugin installation not found"
        )

    return _update_preflight(existing, raw_bytes, filename, install_source)


def _update_preflight(
    existing: dict[str, Any], raw_bytes: bytes, filename: str, install_source: str
) -> tuple[VerifiedWorkbenchBundle, dict[str, Any], bool]:
    verified = preflight_workbench_bundle(
        raw_bytes, filename, install_source=install_source
    )
    if (
        verified.manifest is not None
        and verified.manifest.plugin_id != existing["plugin_id"]
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_id_mismatch",
                "message": "更新包插件标识与当前安装不一致，不能复用审批。",
            },
        )

    diff = compute_plugin_ui_approval_diff(
        (existing.get("manifest_json") or {}).get("ui"),
        (verified.manifest_dict or {}).get("ui") if verified.manifest_dict else None,
        installed_publisher=existing.get("publisher"),
        candidate_publisher=(verified.manifest_dict or {}).get("publisher"),
        installed_key_fingerprint=existing.get("key_fingerprint"),
        candidate_key_fingerprint=verified.verification.key_fingerprint,
        candidate_ui_unverified=not verified.can_install,
    )
    if not verified.can_install:
        return verified, diff, False

    assert verified.manifest is not None
    digest = hashlib.sha256(
        f"update:{existing['installation_id']}:{existing['revision']}:{verified.preflight_digest}".encode()
    ).hexdigest()
    highest = _version_order(existing["highest_version"])
    candidate = _version_order(verified.manifest.version)
    if highest is None or candidate is None:
        reason, message = (
            "plugin_version_unordered",
            "无法比较版本，请使用可排序的语义化版本号。",
        )
    elif candidate < highest:
        reason, message = (
            "plugin_version_downgrade_blocked",
            "目标版本低于已批准的最高版本，禁止降级。",
        )
    elif candidate == highest:
        reason, message = (
            "plugin_bundle_replay_blocked",
            "该版本已批准过，禁止重放或替换同一版本。",
        )
    else:
        return replace(verified, preflight_digest=digest), diff, False

    remediation = f"请使用高于 {existing['highest_version']} 的新版本。"
    block = {
        "can_install": False,
        "block_reason": reason,
        "block_message": message,
        "remediation": remediation,
    }
    blocked = replace(
        verified,
        preflight_digest=digest,
        confirmation={**verified.confirmation, **block, "risk_level": "blocked"},
        **block,
    )
    return blocked, diff, reason == "plugin_version_downgrade_blocked"


async def update_workbench_bundle(
    db: AsyncSession,
    *,
    actor: IdentityActorFacts,
    installation_id: UUID,
    raw_bytes: bytes,
    filename: str,
    expected_preflight_digest: str,
    confirm_changes: bool = False,
    install_source: str = "offline_bundle",
    request: Request | None = None,
) -> dict[str, Any]:
    """Atomically upgrade a workbench plugin installation with diff confirmation and anti-downgrade."""
    store = WorkbenchPluginStore(db)
    existing = await store.get_installation(installation_id)
    if existing is None:
        raise HTTPException(
            status_code=404, detail="Workbench plugin installation not found"
        )

    verified, diff, _ = _update_preflight(existing, raw_bytes, filename, install_source)
    manifest = _require_confirmed_bundle(verified, expected_preflight_digest)
    if diff["permissions_expanded"] and not confirm_changes:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "update_confirmation_required",
                "message": "本次更新包含脚本、发布者、密钥、目标端或权限变化，需在更新确认中显式同意。",
                "ui_approval_diff": diff,
            },
        )

    return await _persist_bundle(
        db,
        actor=actor,
        request=request,
        installation_id=installation_id,
        install_source=install_source,
        verified=verified,
        manifest=manifest,
        existing=existing,
        diff=diff,
    )


def _verified_script(
    asset: Mapping[str, Any] | None, spec: PluginUiSandboxSpecV1
) -> bytes:
    if asset is None or asset["script_bytes"] is None:
        raise HTTPException(status_code=409, detail="安装缺少已批准的面板脚本。")
    data = asset["script_bytes"]
    if (
        asset["entry_path"] != spec.entry
        or asset["media_type"] != spec.media_type
        or asset["sha256"] != spec.sha256
        or len(data) != spec.size_bytes
        or hashlib.sha256(data).hexdigest() != spec.sha256
    ):
        raise HTTPException(status_code=409, detail="面板脚本与已批准的清单不符。")
    return data


async def _verify_stored_release(
    store: WorkbenchPluginStore, installation_id: UUID, record: Mapping[str, Any]
) -> None:
    manifest = require_trusted_workbench_manifest(record)
    for panel in manifest.ui.panels:
        assert panel.sandbox is not None
        asset = await store.get_asset(
            installation_id=installation_id,
            revision=record["artifact_revision"],
            panel_id=panel.id,
        )
        _verified_script(asset, panel.sandbox)


async def rollback_workbench_plugin(
    db: AsyncSession,
    *,
    actor: IdentityActorFacts,
    installation_id: UUID,
    request: Request | None = None,
) -> dict[str, Any]:
    """Rollback to the previous active snapshot only after full re-verification against current trust policy."""
    store = WorkbenchPluginStore(db)
    existing = await store.get_installation(installation_id)
    if existing is None:
        raise HTTPException(
            status_code=404, detail="Workbench plugin installation not found"
        )
    prev = existing.get("previous_snapshot_json")
    if not isinstance(prev, Mapping):
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "rollback_unavailable",
                "message": "没有可回滚的上一版本快照。",
            },
        )

    if (
        prev.get("installation_id") != str(installation_id)
        or prev.get("plugin_id") != existing["plugin_id"]
        or not isinstance(prev.get("artifact_revision"), int)
    ):
        raise HTTPException(status_code=409, detail="上一版本快照损坏，无法回滚")
    try:
        await _verify_stored_release(store, installation_id, prev)
    except HTTPException as exc:
        if exc.status_code != 403 or not isinstance(exc.detail, dict):
            raise
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": f"rollback_blocked:{exc.detail['error_code']}",
                "message": f"上一版本不再满足当前信任策略，拒绝回滚：{exc.detail['message']}",
            },
        ) from exc

    restored = await store.upsert_installation(
        {
            **prev,
            "status": existing["status"],
            "revision": existing["revision"] + 1,
            "highest_version": existing["highest_version"],
            "previous_snapshot_json": None,
        }
    )
    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.PLUGIN_WORKBENCH_ROLLBACK,
        target_type="workbench_plugin_installation",
        target_id=str(installation_id),
        detail={
            "plugin_id": restored["plugin_id"],
            "restored_version": restored["version"],
            "previous_version": existing["version"],
            "new_revision": restored["revision"],
            "artifact_revision": restored["artifact_revision"],
            "status": restored["status"],
            "key_fingerprint": restored["key_fingerprint"],
            "manifest_sha256": restored["manifest_sha256"],
        },
        request=request,
    )
    return restored


def is_sandbox_enabled_for_target(target: Literal["web", "desktop"]) -> bool:
    if target == "desktop":
        return bool(settings.plugin_sandbox_desktop_enabled)
    return bool(settings.plugin_sandbox_web_enabled)


async def load_authorized_workbench_script(
    db: AsyncSession,
    *,
    project_id: UUID,
    installation_id: UUID,
    installation_revision: int,
    panel_id: str,
    target: Literal["web", "desktop"],
) -> tuple[str, str, bytes]:
    """Verify live active status, project binding, trust policy, target flag, and script SHA-256."""
    if not is_sandbox_enabled_for_target(target):
        raise HTTPException(
            status_code=403,
            detail={
                "error_code": "plugin_sandbox_disabled_on_target",
                "message": f"当前端（{target}）未启用自定义插件沙箱面板。",
            },
        )
    store = WorkbenchPluginStore(db)
    asset = await store.get_project_script(
        project_id=project_id, installation_id=installation_id, panel_id=panel_id
    )
    if asset is None:
        raise HTTPException(
            status_code=403,
            detail={
                "error_code": "plugin_not_enabled_for_project",
                "message": "该纯前端插件未处于启用状态或未授权给当前项目。",
            },
        )
    record = asset["record"]
    if int(record["revision"]) != installation_revision:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "installation_revision_mismatch",
                "message": "插件安装修订已更新，请刷新面板。",
            },
        )
    manifest = require_trusted_workbench_manifest(record)
    panel = next((p for p in manifest.ui.panels if p.id == panel_id), None)
    if panel is None or panel.sandbox is None:
        raise HTTPException(
            status_code=404, detail="Declared workbench panel not found"
        )
    if target not in panel.sandbox.targets:
        raise HTTPException(
            status_code=403,
            detail={
                "error_code": "plugin_target_unsupported",
                "message": f"该面板不支持在 {target} 端运行。",
            },
        )
    return (
        panel.sandbox.media_type,
        panel.sandbox.sha256,
        _verified_script(asset, panel.sandbox),
    )


__all__ = [
    "WorkbenchPluginStore",
    "compute_workbench_update_preflight",
    "install_workbench_bundle",
    "is_sandbox_enabled_for_target",
    "load_authorized_workbench_script",
    "preflight_workbench_bundle",
    "require_trusted_workbench_manifest",
    "rollback_workbench_plugin",
    "update_workbench_bundle",
]
