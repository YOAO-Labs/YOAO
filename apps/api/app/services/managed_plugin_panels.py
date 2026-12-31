"""Signed panel attachments are approved with a deploy job, never as a live UI patch."""

from __future__ import annotations

import base64
from dataclasses import dataclass
import hashlib
import json
from typing import Any
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession
from yoao.contracts.inference.plugin import (
    InferenceExtensionManifestV1,
    PluginInstallation,
    PluginManifest,
    PreparePluginInstallation,
)
from yoao.contracts.plugin import (
    BackendArtifactBindingV1,
    check_plugin_ui_compatibility,
    verify_plugin_signature,
)
from yoao.contracts.plugin.manifest import MAX_MANIFEST_BYTES, loads_strict_json

from app.services.inference_topology_data import InferenceTopologyData
from app.services.plugin_bundle_verifier import (
    MAX_WORKBENCH_BUNDLE_BYTES,
    _OFFICIAL_VERIFIED_PUBLISHERS,
    _extract_safe_archive,
    _is_allowed_doc_file,
    build_install_confirmation_prompt,
    load_trust_policy_from_settings,
)

_ARTIFACT = TypeAdapter(BackendArtifactBindingV1)


class ManagedPanelBundle(BaseModel):
    model_config = ConfigDict(extra="forbid")
    bundle_b64: str = Field(
        max_length=4 * ((MAX_WORKBENCH_BUNDLE_BYTES + 2) // 3), repr=False
    )
    preflight_digest: str = Field(pattern=r"^[0-9a-f]{64}$")


@dataclass(frozen=True)
class ApprovedPanels:
    approval: dict[str, Any]
    scripts: dict[str, str]
    confirmation: dict[str, Any]

    @property
    def digest(self) -> str:
        return self.approval["preflight_digest"]

    async def save(self, db: AsyncSession, job: dict, actor_id: UUID) -> None:
        await db.execute(
            text(
                "SELECT yoao_settings_v1.approve_managed_panels(:job, :actor, CAST(:approval AS jsonb), CAST(:scripts AS jsonb))"
            ),
            {
                "job": UUID(job["id"]),
                "actor": actor_id,
                "approval": json.dumps(
                    {**self.approval, "deployment": job["deployment"]}
                ),
                "scripts": json.dumps(self.scripts),
            },
        )


def has_managed_panels(manifest: PluginManifest) -> bool:
    return manifest.ui is not None and any(
        p.sandbox is not None for p in manifest.ui.panels
    )


def _verify(record: dict):
    trusted, revoked, allow = load_trust_policy_from_settings()
    result = verify_plugin_signature(
        record["manifest"],
        record["signature"],
        backend_artifact=record["artifact"],
        trusted_publishers=trusted,
        revoked_key_fingerprints=revoked,
        verified_publisher_names=_OFFICIAL_VERIFIED_PUBLISHERS,
        allow_unverified_third_party=allow,
    )
    if result.status == "blocked" or (
        record.get("verified") and not result.publisher_verified
    ):
        raise HTTPException(
            403,
            detail=result.message
            if result.status == "blocked"
            else "发布者信任状态已变化，请重新审批。",
        )
    return result


def _check_script(data: bytes, spec) -> None:
    if len(data) != spec.size_bytes or hashlib.sha256(data).hexdigest() != spec.sha256:
        raise HTTPException(422, detail="面板脚本长度或摘要与签名清单不符。")
    data.decode("utf-8")


def inspect_managed_panels(raw: bytes) -> ApprovedPanels:
    try:
        files = _extract_safe_archive(raw, "")
        record = {}
        for key, name in (
            ("manifest", "manifest.json"),
            ("signature", "manifest.sig.json"),
            ("artifact", "backend-artifact.json"),
        ):
            if name not in files:
                raise ValueError(f"缺少 {name}")
            value = loads_strict_json(
                files.pop(name).decode(), max_bytes=MAX_MANIFEST_BYTES, label=name
            )
            if not isinstance(value, dict):
                raise ValueError(f"{name} 必须为对象")
            record[key] = value
        manifest = InferenceExtensionManifestV1.model_validate(record["manifest"])
        artifact = _ARTIFACT.validate_python(record["artifact"])
        if (
            manifest.extension.execution_mode == "direct"
            or not manifest.ui
            or not check_plugin_ui_compatibility(record["manifest"]["ui"]).compatible
        ):
            raise ValueError("需要兼容的受管推理沙箱面板。")
        result = _verify(record)
        scripts = {}
        paths = set()
        metadata = []
        for panel in manifest.ui.panels:
            spec = panel.sandbox
            if spec is None:
                continue
            paths.add(spec.entry)
            data = files.get(spec.entry)
            if not data:
                raise ValueError(f"缺少脚本 {spec.entry}")
            _check_script(data, spec)
            scripts[panel.id] = base64.b64encode(data).decode()
            metadata.append(
                {"panel_id": panel.id, "sha256": spec.sha256, "size_bytes": len(data)}
            )
        if not scripts or any(
            path not in paths and not _is_allowed_doc_file(path) for path in files
        ):
            raise ValueError("需要预构建的面板脚本，且不能包含未声明文件。")
    except ValueError as exc:
        raise HTTPException(
            422, detail=f"推理面板包无效：{str(exc).splitlines()[0]}"
        ) from None
    sha = hashlib.sha256(raw).hexdigest()
    prompt = build_install_confirmation_prompt(
        manifest=record["manifest"],
        verification=result,
        install_source="推理部署随附包",
        requires_backend_node=True,
        bundle_sha256=sha,
        scripts_meta=metadata,
    )
    digest = hashlib.sha256(f"{sha}:{result.status}".encode()).hexdigest()
    record.update(
        preflight_digest=digest,
        verified=result.publisher_verified,
        key_fingerprint=result.key_fingerprint,
        manifest_sha256=result.manifest_sha256,
        bundle_sha256=sha,
    )
    prompt["artifact"] = artifact.model_dump(mode="json")
    return ApprovedPanels(record, scripts, prompt)


def confirm_managed_panels(
    bundle: ManagedPanelBundle, payload: dict, *, updating: bool
) -> ApprovedPanels:
    try:
        raw = base64.b64decode(bundle.bundle_b64, validate=True)
    except ValueError:
        raise HTTPException(422, detail="无效的面板安装包编码。") from None
    panels = inspect_managed_panels(raw)
    if panels.digest != bundle.preflight_digest:
        raise HTTPException(409, detail="面板包或信任状态已变化，请重新预检。")
    artifact = panels.approval["artifact"]
    manifest = panels.approval["manifest"]
    image = payload.get("candidate_image" if updating else "image")
    local = payload.get("candidate_local_source" if updating else "local_source") or {}
    candidates = payload.get("catalog_expected_identities") or [
        payload.get("catalog_expected_identity") or {}
    ]

    def matches(expected: dict) -> bool:
        ids = expected.get("expected_plugin_ids")
        if ids and manifest["plugin_id"] not in ids:
            return False
        if expected.get("expected_version") not in (None, manifest["version"]):
            return False
        if image:
            expected_image = expected.get("expected_image")
            return artifact.get("image_digest") == image and expected_image in (
                None,
                image,
            )
        return artifact["execution_mode"] == "uv_venv" and all(
            not value or artifact[key] == value
            for key in ("source_tree_sha256", "lockfile_sha256")
            for value in (expected.get(f"expected_{key}"), local.get(key))
        )

    if not any(matches(candidate) for candidate in candidates):
        raise HTTPException(422, detail="面板签名绑定的制品与所选部署来源不一致。")
    payload["panel_digest"] = panels.digest
    return panels


def _match(record: dict, runtime: PluginManifest, source_tree: str | None) -> None:
    _verify(record)
    signed = InferenceExtensionManifestV1.model_validate(record["manifest"])
    artifact = record["artifact"]
    mode = artifact["execution_mode"]
    if (
        mode != runtime.execution_mode
        or (mode == "container" and artifact["image_digest"] != runtime.artifact)
        or (
            mode == "uv_venv"
            and (
                artifact["lockfile_sha256"] != runtime.lockfile_sha256
                or artifact["source_tree_sha256"] != source_tree
            )
        )
    ):
        raise HTTPException(409, detail="推理实例制品与已批准的面板不一致。")
    if mode == "container" and signed.extension.execution_mode == mode:
        if (
            signed.artifact in (None, runtime.artifact)
            and signed.to_plugin_manifest(artifact=runtime.artifact) == runtime
        ):
            return
    for target in signed.extension.runtime_targets:
        if target.execution_mode == mode and target.device == runtime.resource.device:
            projected = signed.resolve_runtime_manifest(
                execution_mode=mode,
                os=target.os,
                arch=target.arch,
                device=target.device,
                lockfile_sha256=runtime.lockfile_sha256,
                artifact=runtime.artifact,
            )
            if projected == runtime:
                return
    raise HTTPException(409, detail="实际运行清单与已批准的推理面板不一致。")


async def bind_managed_panels(
    db: AsyncSession, data: PreparePluginInstallation, job: dict
) -> None:
    record = await db.scalar(
        text("SELECT yoao_settings_v1.bind_managed_panels(:job, :inst)"),
        {"job": UUID(job["id"]), "inst": data.installation_id},
    )
    if (
        not record
        or record["deployment"] != job["deployment"]
        or record["preflight_digest"] != job["payload"].get("panel_digest")
    ):
        raise HTTPException(403, detail="没有该部署的有效面板批准记录。")
    _match(record, data.manifest, data.panel_source_tree_sha256)


async def require_managed_panels(
    db: AsyncSession,
    inst: PluginInstallation,
    *,
    launch: dict | None = None,
    job_id: UUID | None = None,
    panel_id: str | None = None,
) -> bytes | None:
    if not has_managed_panels(inst.manifest):
        return None
    record = await db.scalar(
        text("SELECT yoao_settings_v1.managed_panel_approval(:inst, :panel)"),
        {"inst": inst.installation_id, "panel": panel_id},
    )
    if not record or (job_id and record["job_id"] != str(job_id)):
        raise HTTPException(403, detail="该推理安装没有有效的沙箱批准记录。")
    if launch is None:
        evidence = await InferenceTopologyData(db).get_plugin_installation_evidence(
            inst.installation_id
        )
        launch = (evidence or {}).get("launch")
    if (
        not launch
        or launch.get("installation_id") != str(inst.installation_id)
        or any(
            launch.get(key) != value
            for key, value in record["artifact"].items()
            if key not in ("execution_mode", "image_digest")
        )
        or launch.get("artifact") != inst.manifest.artifact
    ):
        raise HTTPException(409, detail="启动回执与面板签名绑定的制品不匹配。")
    _match(record, inst.manifest, launch.get("source_tree_sha256"))
    if panel_id is None:
        return None
    panel = next((p for p in inst.manifest.ui.panels if p.id == panel_id), None)
    if not panel or not panel.sandbox or not record["script"]:
        raise HTTPException(403, detail="该安装没有获准的面板脚本。")
    data = base64.b64decode(record["script"], validate=True)
    _check_script(data, panel.sandbox)
    return data
