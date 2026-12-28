"""Platform-shared third-party custom plugin catalog store, validation, and projection."""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Mapping
from typing import Any, Literal
from urllib.parse import parse_qsl, urlparse
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictInt, StrictStr
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.labeling.format_adapter_contract import (
    BUILTIN_FORMAT_GROUPS,
    BUILTIN_FORMAT_IDS,
    validate_format_id,
)
from app.services.plugin_catalog_sync import (
    BUILTIN_OFFICIAL_PLUGIN_TARGET_MANIFESTS,
    get_cached_official_plugin_catalog,
)
from app.services.plugin_egress_settings import (
    get_inference_security_profile,
    get_trusted_internal_networks,
)
from app.services.plugin_url_inspector import (
    DetectedPluginFileOut,
    InspectedManifestSummaryOut,
    MAX_MANIFEST_BYTES,
    PluginUrlInspectResponse,
    inspect_plugin_url,
    loads_strict_json,
    validate_extension_manifest_v1,
    validate_public_https_url,
)

CustomCatalogExtensionPoint = Literal["inference", "trainer", "format_adapter"]
CustomCatalogSourceType = Literal["url", "manual"]

_CATALOG_ID_RE = re.compile(r"^[a-z0-9]+(?:[._-][a-z0-9]+)*$")
_OCI_DIGEST_RE = re.compile(
    r"^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]+)?(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:[0-9a-f]{64}$"
)
_ALLOWED_EXTENSION_SUBKEYS = frozenset(
    {
        "format_id",
        "media_types",
        "format_group",
        "group_label",
        "group_description",
        "supported_tasks",
        "channel_id",
        "execution_mode",
        "theme_id",
        "tokens_file",
    }
)
_SENSITIVE_KEY_TOKENS = frozenset(
    {
        "token",
        "secret",
        "password",
        "passwd",
        "pwd",
        "api_key",
        "apikey",
        "authorization",
        "credential",
        "credentials",
        "private_key",
        "auth_token",
        "bearer",
        "cookie",
        "session_key",
        "access_key",
        "client_secret",
    }
)
_STATIC_OFFICIAL_RESERVED_IDS = frozenset(
    {
        "yoao.theme.github",
        "yoao.theme.gruvbox",
        "yoao.theme.catppuccin",
        "yoao.theme.nord",
        "yoao.preset.shortcuts-cvat",
        "yoao-feishu-dm",
        "feishu_dm",
        "yoao-dingtalk-dm",
        "dingtalk_dm",
        "yoao-wecom-dm",
        "wecom_dm",
        "yoao-personal-feishu-webhook",
        "personal_feishu_webhook",
        "yoao-personal-dingtalk-webhook",
        "personal_dingtalk_webhook",
        "yoao-personal-wecom-webhook",
        "personal_wecom_webhook",
        "yoao-personal-wxpusher",
        "personal_wxpusher",
        "yoao-personal-serverchan",
        "personal_serverchan",
        "yoao-personal-bark",
        "personal_bark",
        "yoao-personal-slack-webhook",
        "personal_slack_webhook",
        "yoao-personal-generic-webhook",
        "personal_generic_webhook",
        "yoao.format.labelme-json",
        "labelme-json",
        "libreyolo",
        "yoao.libreyolo",
        "ultralytics-yolo",
        "yoao.ultralytics-yolo",
        "yoao-ultralytics-yolo-plugin",
        "yolo",
        "yolo-backend",
        "ultralytics-inference",
        "rapidocr",
        "yoao.rapidocr",
        "yoao-rapidocr-plugin",
        "onnxtools",
        "yoao.onnxtools",
        "grounded-sam2",
        "yoao.grounded-sam2",
        "sam3",
        "yoao.sam3",
        "yoao.trainer.ultralytics-yolo",
        "yoao.trainer.ultralytics",
        "ultralytics-trainer",
        "yoao.trainer.libreyolo",
        "libreyolo-trainer",
    }
)


class CustomPluginCatalogError(Exception):
    def __init__(
        self,
        status_code: int,
        error_code: str,
        message: str,
        *,
        detail_extra: Mapping[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.error_code = error_code
        self.message = message
        self.detail_extra = dict(detail_extra or {})

    def to_http_detail(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "error_code": self.error_code,
            "message": self.message,
        }
        payload.update(self.detail_extra)
        return payload


class CustomPluginCatalogEntryOut(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str
    catalog_id: str
    extension_point: CustomCatalogExtensionPoint
    source_type: CustomCatalogSourceType
    source_url: str | None = None
    normalized_source: str | None = None
    pinned_ref: str | None = None
    source_tier: Literal["third_party"] = "third_party"
    display_name: str
    version: str
    publisher: str
    license: str
    summary: str = ""
    homepage: str | None = None
    capabilities: list[str] = Field(default_factory=list)
    match_plugin_ids: list[str] = Field(default_factory=list)
    manifest_plugin_id: str | None = None
    runtime_format_id: str | None = None
    protocol_version: str | None = None
    artifact: str | None = None
    icon_url: str | None = None
    readme_markdown: str | None = None
    readme_markdown_zh_cn: str | None = None
    readme_markdown_en: str | None = None
    install_markdown: str | None = None
    install_markdown_zh_cn: str | None = None
    install_markdown_en: str | None = None
    projected_manifest: dict[str, Any] | None = None
    files: list[DetectedPluginFileOut] = Field(default_factory=list)
    content_hash: str
    has_valid_manifest: bool = False
    install_eligible: bool = False
    revision: int
    created_by_id: str | None = None
    updated_by_id: str | None = None
    created_at: str
    updated_at: str


class CustomPluginCatalogUpsertRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source_type: CustomCatalogSourceType
    source_url: StrictStr | None = Field(default=None, max_length=1024)
    catalog_id: StrictStr | None = Field(default=None, min_length=1, max_length=128)
    extension_point: CustomCatalogExtensionPoint | None = None
    display_name: StrictStr | None = Field(default=None, max_length=64)
    version: StrictStr | None = Field(default=None, max_length=128)
    publisher: StrictStr | None = Field(default=None, max_length=255)
    license: StrictStr | None = Field(default=None, max_length=255)
    summary: StrictStr | None = Field(default=None, max_length=280)
    homepage: StrictStr | None = Field(default=None, max_length=255)
    artifact: StrictStr | None = Field(default=None, max_length=512)
    capabilities: list[StrictStr] | None = Field(default=None, max_length=16)
    raw_manifest_json: StrictStr | None = Field(
        default=None, max_length=MAX_MANIFEST_BYTES
    )
    expected_revision: StrictInt | None = Field(default=None, ge=1, le=2_147_483_647)


class CustomPluginCatalogMutationResponse(BaseModel):
    outcome: Literal["created", "updated", "unchanged"]
    entry: CustomPluginCatalogEntryOut


def collect_reserved_official_and_builtin_ids() -> frozenset[str]:
    reserved: set[str] = {
        *(item.lower() for item in BUILTIN_FORMAT_IDS),
        *(item.lower() for item in BUILTIN_FORMAT_GROUPS),
        *_STATIC_OFFICIAL_RESERVED_IDS,
    }
    for spec in BUILTIN_OFFICIAL_PLUGIN_TARGET_MANIFESTS.values():
        cid = str(spec.get("catalog_id") or "").strip().lower()
        if cid:
            reserved.add(cid)
        for alias in spec.get("match_plugin_ids") or ():
            cleaned = str(alias).strip().lower()
            if cleaned:
                reserved.add(cleaned)
    cached = get_cached_official_plugin_catalog()
    for item in cached.items:
        if item.catalog_id:
            reserved.add(item.catalog_id.strip().lower())
        for alias in item.match_plugin_ids:
            cleaned = alias.strip().lower()
            if cleaned:
                reserved.add(cleaned)
    return frozenset(reserved)


def _check_no_sensitive_keys(value: Any, path: str = "") -> None:
    if isinstance(value, Mapping):
        for raw_key, nested in value.items():
            key_lower = str(raw_key).strip().lower()
            if key_lower in _SENSITIVE_KEY_TOKENS or any(
                key_lower.endswith(f"_{tok}") or key_lower.startswith(f"{tok}_")
                for tok in ("token", "secret", "password", "api_key", "credential")
            ):
                raise CustomPluginCatalogError(
                    422,
                    "custom_catalog_sensitive_field_refused",
                    f"清单字段 {path}{raw_key} 涉及凭据或敏感密钥，禁止写入平台目录。",
                )
            _check_no_sensitive_keys(nested, f"{path}{raw_key}.")
    elif isinstance(value, list):
        for idx, item in enumerate(value):
            _check_no_sensitive_keys(item, f"{path}[{idx}].")


def _project_safe_extension(
    extension_point: str, raw_extension: Mapping[str, Any] | None
) -> tuple[dict[str, Any], str | None, str | None]:
    if not isinstance(raw_extension, Mapping):
        return {}, None, None
    _check_no_sensitive_keys(raw_extension, "extension.")
    projected: dict[str, Any] = {}
    runtime_format_id: str | None = None
    channel_id: str | None = None
    for key in _ALLOWED_EXTENSION_SUBKEYS:
        if key not in raw_extension:
            continue
        val = raw_extension[key]
        if key == "format_id" and extension_point == "format_adapter":
            if isinstance(val, str) and val.strip():
                try:
                    runtime_format_id = validate_format_id(val.strip())
                except ValueError as exc:
                    raise CustomPluginCatalogError(
                        422,
                        "custom_catalog_invalid_format_id",
                        f"extension.format_id 不合法：{exc}",
                    ) from None
                projected["format_id"] = runtime_format_id
        elif key in ("media_types", "supported_tasks"):
            if isinstance(val, list):
                cleaned_list = [
                    str(item).strip()
                    for item in val
                    if isinstance(item, str) and 0 < len(item.strip()) <= 32
                ][:16]
                if cleaned_list:
                    projected[key] = cleaned_list
        elif isinstance(val, str) and len(val.strip()) <= 160:
            projected[key] = val.strip()
    return projected, runtime_format_id, channel_id


def project_manifest_summary(
    manifest: InspectedManifestSummaryOut,
) -> tuple[dict[str, Any], str | None, str | None]:
    safe_ext, runtime_format_id, channel_id = _project_safe_extension(
        manifest.extension_point, manifest.extension
    )
    projected: dict[str, Any] = {
        "manifest_schema": manifest.manifest_schema,
        "extension_point": manifest.extension_point,
        "plugin_id": manifest.plugin_id,
        "version": manifest.version,
        "display_name": manifest.display_name,
        "description": manifest.description,
        "publisher": manifest.publisher,
        "license": manifest.license,
        "protocol_version": manifest.protocol_version,
        "capabilities": list(manifest.capabilities),
    }
    if manifest.homepage:
        projected["homepage"] = manifest.homepage
    if manifest.artifact:
        projected["artifact"] = manifest.artifact
    if manifest.icon:
        projected["icon"] = manifest.icon
    if safe_ext:
        projected["extension"] = safe_ext
    return projected, runtime_format_id, channel_id


def _dedupe_ids(candidates: list[str | None]) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for raw in candidates:
        if not raw:
            continue
        cleaned = raw.strip()
        lowered = cleaned.lower()
        if cleaned and lowered not in seen:
            seen.add(lowered)
            out.append(cleaned)
    return out


def _assert_no_official_conflict(
    *,
    catalog_id: str,
    manifest_plugin_id: str | None,
    runtime_format_id: str | None,
    match_plugin_ids: list[str],
) -> None:
    reserved = collect_reserved_official_and_builtin_ids()
    for candidate in _dedupe_ids(
        [catalog_id, manifest_plugin_id, runtime_format_id, *match_plugin_ids]
    ):
        if candidate.lower() in reserved:
            raise CustomPluginCatalogError(
                409,
                "custom_catalog_official_id_conflict",
                f"标识「{candidate}」属于平台内置或官方目录保留标识，禁止自定义目录覆盖。",
                detail_extra={"conflicting_id": candidate},
            )


def _validate_optional_homepage(raw: str | None) -> str | None:
    if raw is None:
        return None
    cleaned = raw.strip()
    if not cleaned:
        return None
    try:
        return validate_public_https_url(cleaned, field_name="homepage")
    except ValueError as exc:
        code = str(exc)
        if code in (
            "url_credentials_refused",
            "url_sensitive_query_refused",
            "url_fragment_refused",
        ):
            raise CustomPluginCatalogError(
                422,
                code,
                "主页链接包含凭据、敏感查询参数或片段标识，已拒绝写入目录。",
            ) from None
        raise CustomPluginCatalogError(
            422,
            "custom_catalog_invalid_homepage",
            "主页链接必须为有效的公网 https:// 地址且不超过 255 个字符。",
        ) from None


def _validate_clean_catalog_id(raw: str | None) -> str:
    cleaned = (raw or "").strip()
    if not cleaned or len(cleaned) > 128 or not _CATALOG_ID_RE.fullmatch(cleaned):
        raise CustomPluginCatalogError(
            422,
            "custom_catalog_invalid_id",
            "catalog_id 仅允许小写字母、数字及单字符分隔符 . _ -，且不超过 128 个字符。",
        )
    return cleaned


def _compute_manual_content_hash(payload: Mapping[str, Any]) -> str:
    canonical_subset = {
        "catalog_id": payload["catalog_id"],
        "extension_point": payload["extension_point"],
        "source_type": "manual",
        "display_name": payload["display_name"],
        "version": payload["version"],
        "publisher": payload["publisher"],
        "license": payload["license"],
        "summary": payload["summary"],
        "homepage": payload["homepage"],
        "capabilities": payload["capabilities"],
        "match_plugin_ids": payload["match_plugin_ids"],
        "manifest_plugin_id": payload["manifest_plugin_id"],
        "runtime_format_id": payload["runtime_format_id"],
        "protocol_version": payload["protocol_version"],
        "artifact": payload["artifact"],
        "projected_manifest": payload["projected_manifest"],
        "has_valid_manifest": payload["has_valid_manifest"],
    }
    encoded = json.dumps(
        canonical_subset, sort_keys=True, ensure_ascii=False, separators=(",", ":")
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


async def build_custom_catalog_upsert_payload(
    db: AsyncSession,
    request: CustomPluginCatalogUpsertRequest,
    *,
    actor_id: UUID,
    inspector=None,
) -> dict[str, Any]:
    active_inspector = inspector or inspect_plugin_url
    if request.source_type == "url":
        raw_url = (request.source_url or "").strip()
        if not raw_url:
            raise CustomPluginCatalogError(
                422,
                "empty_source_url",
                "URL 来源必须提供有效的插件仓库或清单链接。",
            )
        if inspector is None:
            inspected: PluginUrlInspectResponse = await inspect_plugin_url(
                raw_url,
                allow_internal=True,
                security_profile=get_inference_security_profile(),
                trusted_internal_networks=get_trusted_internal_networks(),
                db=db,
            )
        else:
            inspected = await active_inspector(
                raw_url,
                allow_internal=True,
                security_profile=get_inference_security_profile(),
                trusted_internal_networks=get_trusted_internal_networks(),
            )
        if not inspected.ok or inspected.manifest is None:
            raise CustomPluginCatalogError(
                422,
                inspected.error_code or "manifest_inspect_failed",
                inspected.message or inspected.title or "远端插件清单校验失败。",
                detail_extra={"inspect_title": inspected.title},
            )
        manifest = inspected.manifest
        if manifest.extension_point == "theme":
            raise CustomPluginCatalogError(
                422,
                "custom_catalog_theme_personal_only",
                "声明式主题插件属于个人账号偏好，请通过个人主题入口添加，不写入平台自定义目录。",
            )
        if (
            request.extension_point is not None
            and request.extension_point != manifest.extension_point
        ):
            raise CustomPluginCatalogError(
                422,
                "custom_catalog_extension_point_mismatch",
                "提交的扩展点类型与远端 manifest.json 不一致。",
            )
        catalog_id = (
            _validate_clean_catalog_id(request.catalog_id)
            if request.catalog_id is not None
            else _validate_clean_catalog_id(manifest.plugin_id)
        )
        projected_manifest, runtime_format_id, channel_id = project_manifest_summary(
            manifest
        )
        homepage = _validate_optional_homepage(manifest.homepage)
        match_plugin_ids = _dedupe_ids(
            [runtime_format_id, channel_id, manifest.plugin_id, catalog_id]
        )
        _assert_no_official_conflict(
            catalog_id=catalog_id,
            manifest_plugin_id=manifest.plugin_id,
            runtime_format_id=runtime_format_id,
            match_plugin_ids=match_plugin_ids,
        )
        canonical_source_url = inspected.source_url.strip()
        parsed_src = urlparse(canonical_source_url)
        if parsed_src.fragment or any(
            k.strip().lower() in _SENSITIVE_KEY_TOKENS
            for k, _ in parse_qsl(parsed_src.query, keep_blank_values=True)
        ):
            raise CustomPluginCatalogError(
                422,
                "url_sensitive_query_refused",
                "来源链接包含敏感查询参数或片段标识，已拒绝写入目录。",
            )
        content_hash = (
            inspected.content_hash
            or hashlib.sha256(
                json.dumps(
                    projected_manifest, sort_keys=True, ensure_ascii=False
                ).encode("utf-8")
            ).hexdigest()
        )
        return {
            "catalog_id": catalog_id,
            "extension_point": manifest.extension_point,
            "source_type": "url",
            "source_url": canonical_source_url,
            "normalized_source": inspected.normalized_source,
            "pinned_ref": inspected.pinned_ref,
            "display_name": manifest.display_name,
            "version": manifest.version,
            "publisher": manifest.publisher,
            "license": manifest.license,
            "summary": (manifest.description or "")[:280],
            "homepage": homepage,
            "capabilities": list(manifest.capabilities),
            "match_plugin_ids": match_plugin_ids,
            "manifest_plugin_id": manifest.plugin_id,
            "runtime_format_id": runtime_format_id,
            "protocol_version": manifest.protocol_version,
            "artifact": manifest.artifact,
            "icon_url": inspected.icon_url,
            "readme_markdown": inspected.readme_markdown,
            "readme_markdown_zh_cn": inspected.readme_markdown_zh_cn,
            "readme_markdown_en": inspected.readme_markdown_en,
            "install_markdown": inspected.install_markdown,
            "install_markdown_zh_cn": inspected.install_markdown_zh_cn,
            "install_markdown_en": inspected.install_markdown_en,
            "projected_manifest": projected_manifest,
            "files": [f.model_dump(mode="json") for f in inspected.files],
            "content_hash": content_hash,
            "has_valid_manifest": True,
            "install_eligible": bool(inspected.can_install),
            "expected_revision": request.expected_revision,
            "actor_id": str(actor_id),
        }

    if request.source_url is not None and request.source_url.strip():
        raise CustomPluginCatalogError(
            422,
            "manual_entry_forbids_source_url",
            "手工目录条目不可携带 source_url；如需通过远端清单导入请使用 url 来源。",
        )

    projected_manifest: dict[str, Any] | None = None
    manifest_plugin_id: str | None = None
    runtime_format_id: str | None = None
    channel_id: str | None = None
    protocol_version: str | None = None
    validated_manifest: InspectedManifestSummaryOut | None = None

    if request.raw_manifest_json is not None and request.raw_manifest_json.strip():
        try:
            raw_obj = loads_strict_json(
                request.raw_manifest_json.encode("utf-8"),
                max_bytes=MAX_MANIFEST_BYTES,
                label="manifest.json",
            )
            _check_no_sensitive_keys(raw_obj)
            validated_manifest = validate_extension_manifest_v1(raw_obj)
        except CustomPluginCatalogError:
            raise
        except (ValueError, UnicodeDecodeError) as exc:
            raise CustomPluginCatalogError(
                422,
                "manifest_invalid",
                f"手工提供的 manifest.json 未通过校验：{exc}",
            ) from None
        if validated_manifest.extension_point == "theme":
            raise CustomPluginCatalogError(
                422,
                "custom_catalog_theme_personal_only",
                "声明式主题插件属于个人账号偏好，不能写入平台自定义目录。",
            )
        if (
            request.extension_point is not None
            and request.extension_point != validated_manifest.extension_point
        ):
            raise CustomPluginCatalogError(
                422,
                "custom_catalog_extension_point_mismatch",
                "所选扩展点类型与 manifest.json 中的 extension_point 不一致。",
            )
        projected_manifest, runtime_format_id, channel_id = project_manifest_summary(
            validated_manifest
        )
        manifest_plugin_id = validated_manifest.plugin_id
        protocol_version = validated_manifest.protocol_version

    ext_point = (
        validated_manifest.extension_point
        if validated_manifest is not None
        else request.extension_point
    )
    if ext_point not in ("inference", "trainer", "format_adapter"):
        raise CustomPluginCatalogError(
            422,
            "custom_catalog_extension_point_required",
            "手工条目必须明确指定有效的扩展点类型。",
        )

    catalog_id = _validate_clean_catalog_id(request.catalog_id or manifest_plugin_id)
    display_name = (request.display_name or "").strip() or (
        validated_manifest.display_name if validated_manifest else ""
    )
    if not display_name or len(display_name) > 64:
        raise CustomPluginCatalogError(
            422,
            "custom_catalog_display_name_required",
            "请填写 1~64 个字符的插件显示名称。",
        )
    version = (request.version or "").strip() or (
        validated_manifest.version if validated_manifest else "1.0.0"
    )
    if not version or len(version) > 128:
        raise CustomPluginCatalogError(
            422,
            "custom_catalog_invalid_version",
            "版本号长度须在 1~128 个字符之间。",
        )
    publisher = (request.publisher or "").strip() or (
        validated_manifest.publisher if validated_manifest else "团队自建"
    )
    if not publisher or len(publisher) > 255:
        raise CustomPluginCatalogError(
            422,
            "custom_catalog_invalid_publisher",
            "发布方名称长度须在 1~255 个字符之间。",
        )
    license_name = (request.license or "").strip() or (
        validated_manifest.license if validated_manifest else "Proprietary"
    )
    if not license_name or len(license_name) > 255:
        raise CustomPluginCatalogError(
            422,
            "custom_catalog_invalid_license",
            "许可证标识长度须在 1~255 个字符之间。",
        )
    summary = (
        (request.summary or "").strip()
        or (validated_manifest.description if validated_manifest else "")
    )[:280]
    homepage = _validate_optional_homepage(
        request.homepage
        if request.homepage is not None
        else (validated_manifest.homepage if validated_manifest else None)
    )
    artifact_raw = (
        (request.artifact or "").strip()
        if request.artifact is not None
        else (validated_manifest.artifact if validated_manifest else None)
    )
    artifact: str | None = None
    if artifact_raw:
        if not _OCI_DIGEST_RE.fullmatch(artifact_raw):
            raise CustomPluginCatalogError(
                422,
                "custom_catalog_invalid_artifact",
                "容器镜像引用必须为带 @sha256: 摘要锁定的完整 OCI 引用。",
            )
        artifact = artifact_raw

    capabilities = (
        list(validated_manifest.capabilities)
        if validated_manifest is not None
        else [
            c.strip()
            for c in (request.capabilities or [ext_point])
            if isinstance(c, str) and 0 < len(c.strip()) <= 32
        ][:16]
    )
    if not capabilities:
        capabilities = [ext_point]

    match_plugin_ids = _dedupe_ids(
        [runtime_format_id, channel_id, manifest_plugin_id, catalog_id]
    )
    _assert_no_official_conflict(
        catalog_id=catalog_id,
        manifest_plugin_id=manifest_plugin_id,
        runtime_format_id=runtime_format_id,
        match_plugin_ids=match_plugin_ids,
    )

    has_valid_manifest = validated_manifest is not None
    install_eligible = bool(has_valid_manifest and artifact is not None)
    payload: dict[str, Any] = {
        "catalog_id": catalog_id,
        "extension_point": ext_point,
        "source_type": "manual",
        "source_url": None,
        "normalized_source": None,
        "pinned_ref": None,
        "display_name": display_name,
        "version": version,
        "publisher": publisher,
        "license": license_name,
        "summary": summary,
        "homepage": homepage,
        "capabilities": capabilities,
        "match_plugin_ids": match_plugin_ids,
        "manifest_plugin_id": manifest_plugin_id,
        "runtime_format_id": runtime_format_id,
        "protocol_version": protocol_version,
        "artifact": artifact,
        "icon_url": None,
        "readme_markdown": None,
        "readme_markdown_zh_cn": None,
        "readme_markdown_en": None,
        "install_markdown": None,
        "install_markdown_zh_cn": None,
        "install_markdown_en": None,
        "projected_manifest": projected_manifest,
        "files": [],
        "has_valid_manifest": has_valid_manifest,
        "install_eligible": install_eligible,
        "expected_revision": request.expected_revision,
        "actor_id": str(actor_id),
    }
    payload["content_hash"] = _compute_manual_content_hash(payload)
    return payload


def _translate_db_error(exc: DBAPIError) -> CustomPluginCatalogError:
    raw = str(exc.orig if getattr(exc, "orig", None) is not None else exc)
    if "custom_catalog_already_exists" in raw:
        return CustomPluginCatalogError(
            409,
            "custom_catalog_already_exists",
            "该自定义目录条目已存在且内容已更新，请携带最新修订号 expected_revision 后再覆盖。",
        )
    if "custom_catalog_revision_conflict" in raw:
        return CustomPluginCatalogError(
            409,
            "custom_catalog_revision_conflict",
            "目录条目修订号已变化，请刷新后重试。",
        )
    if "custom_catalog_not_found" in raw:
        return CustomPluginCatalogError(
            404,
            "custom_catalog_not_found",
            "未找到指定的自定义目录条目。",
        )
    if "custom_catalog_invalid_id" in raw:
        return CustomPluginCatalogError(
            422,
            "custom_catalog_invalid_id",
            "catalog_id 格式不合法。",
        )
    return CustomPluginCatalogError(
        400,
        "custom_catalog_store_error",
        "自定义插件目录写入失败。",
    )


class CustomPluginCatalogStorePostgresData:
    def __init__(self, db: AsyncSession) -> None:
        self._db = db

    async def list_entries(self) -> list[CustomPluginCatalogEntryOut]:
        raw = (
            await self._db.execute(
                text("SELECT yoao_settings_v1.list_custom_plugin_catalog_entries()")
            )
        ).scalar_one()
        items = raw if isinstance(raw, list) else []
        return [CustomPluginCatalogEntryOut.model_validate(item) for item in items]

    async def get_entry(self, catalog_id: str) -> CustomPluginCatalogEntryOut | None:
        raw = (
            await self._db.execute(
                text(
                    "SELECT yoao_settings_v1.get_custom_plugin_catalog_entry(:catalog_id)"
                ),
                {"catalog_id": catalog_id},
            )
        ).scalar_one()
        if raw is None:
            return None
        return CustomPluginCatalogEntryOut.model_validate(raw)

    async def upsert_entry(
        self, payload: Mapping[str, Any]
    ) -> CustomPluginCatalogMutationResponse:
        try:
            async with self._db.begin_nested():
                raw = (
                    await self._db.execute(
                        text(
                            "SELECT yoao_settings_v1.upsert_custom_plugin_catalog_entry("
                            "CAST(:payload AS jsonb))"
                        ),
                        {"payload": json.dumps(dict(payload), ensure_ascii=False)},
                    )
                ).scalar_one()
        except DBAPIError as exc:
            raise _translate_db_error(exc) from None
        return CustomPluginCatalogMutationResponse.model_validate(raw)

    async def delete_entry(
        self, catalog_id: str, expected_revision: int
    ) -> CustomPluginCatalogEntryOut:
        try:
            async with self._db.begin_nested():
                raw = (
                    await self._db.execute(
                        text(
                            "SELECT yoao_settings_v1.delete_custom_plugin_catalog_entry("
                            ":catalog_id, :expected_revision)"
                        ),
                        {
                            "catalog_id": catalog_id,
                            "expected_revision": expected_revision,
                        },
                    )
                ).scalar_one()
        except DBAPIError as exc:
            raise _translate_db_error(exc) from None
        return CustomPluginCatalogEntryOut.model_validate(raw)
