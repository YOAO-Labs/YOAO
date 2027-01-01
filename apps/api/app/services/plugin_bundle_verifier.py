"""Static plugin bundle inspection, Ed25519 signature verification, and install confirmation prompts."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
import gzip
import hashlib
import io
import json
from pathlib import PurePosixPath, PureWindowsPath
import re
import stat
import tarfile
from typing import Any, Literal
import zipfile
import zlib

from fastapi import HTTPException
from pydantic import ValidationError
from yoao.contracts.plugin import (
    PLUGIN_UI_SANDBOX_MAX_SCRIPT_BYTES,
    BackendArtifactBindingV1,
    PluginSignatureDocumentV1,
    PluginSignatureVerificationResult,
    WorkbenchExtensionManifestV1,
    check_plugin_ui_compatibility,
    compute_ed25519_key_fingerprint,
    verify_plugin_signature,
)
from yoao.contracts.plugin.manifest import MAX_MANIFEST_BYTES, loads_strict_json
from yoao.contracts.plugin.assets import (
    MAX_PLUGIN_ICON_BYTES,
    PLUGIN_ICON_EXTENSIONS,
)

from app.config import settings
from app.services.plugin_icon_store import (
    PluginIconError,
    SanitizedPluginIcon,
    sanitize_plugin_icon,
)

MAX_WORKBENCH_BUNDLE_BYTES = 2 * 1024 * 1024
MAX_BUNDLE_MEMBERS = 32
_MAX_EXTRACTED_BYTES = 2 * MAX_WORKBENCH_BUNDLE_BYTES
_FORBIDDEN_EXTENSIONS = frozenset(
    {
        ".sh",
        ".bash",
        ".zsh",
        ".exe",
        ".bat",
        ".cmd",
        ".ps1",
        ".so",
        ".dll",
        ".dylib",
        ".py",
        ".pyc",
        ".pyo",
        ".wasm",
        ".bin",
        ".elf",
        ".appimage",
    }
)
_OFFICIAL_VERIFIED_PUBLISHERS = frozenset({"yoao", "yoao-official", "yoao-labs"})

_FIELD_LABELS: dict[str, str] = {
    "label": "标注类别",
    "type": "标注类型",
    "frame_index": "可用帧号",
    "track_id": "轨迹标识",
    "is_locked": "锁定状态",
}
_ACTION_LABELS: dict[str, str] = {
    "focus_annotation": "请求工作台定位到标注",
    "seek_frame": "请求工作台跳转到指定视频帧",
    "invoke_rpc": "请求调用已批准的只读插件方法",
    "analyze_image": "仅在用户主动触发时分析当前图片并叠加只读二维热图",
}


def load_trust_policy_from_settings() -> tuple[dict[str, set[str]], set[str], bool]:
    """Load independent trusted publisher keyring, revoked key fingerprints, and third-party policy."""
    trusted: dict[str, set[str]] = {}
    raw_json = (settings.plugin_trusted_publisher_keys_json or "").strip()
    try:
        parsed = json.loads(raw_json) if raw_json else {}
        if not isinstance(parsed, dict):
            raise ValueError("Invalid publisher keyring")
        for pub, keys in parsed.items():
            name = pub.strip().lower()
            if not name or name in trusted or not isinstance(keys, list):
                raise ValueError("Invalid publisher entry")
            trusted[name] = set()
            for key in keys:
                if not isinstance(key, str):
                    raise ValueError("Invalid publisher key")
                key = key.strip()
                trusted[name].add(
                    key.lower()
                    if re.fullmatch(r"[A-Fa-f0-9]{64}", key)
                    else compute_ed25519_key_fingerprint(key)
                )
        revoked = {
            part.strip().lower()
            for part in (settings.plugin_revoked_key_fingerprints or "").split(",")
            if part.strip()
        }
        if any(not re.fullmatch(r"[a-f0-9]{64}", fp) for fp in revoked):
            raise ValueError("Invalid revoked fingerprint")
    except ValueError as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_trust_policy_invalid",
                "message": "插件信任策略配置无效，请联系管理员检查发布者密钥和撤销列表。",
            },
        ) from exc
    return trusted, revoked, bool(settings.plugin_allow_unverified_third_party)


def _normalize_archive_path(raw_name: str) -> str:
    cleaned = raw_name.replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    if (
        not cleaned
        or cleaned.startswith(("/", "~"))
        or PureWindowsPath(cleaned).drive
        or "\x00" in cleaned
    ):
        raise ValueError(f"非法归档路径：{raw_name!r}")
    parts = PurePosixPath(cleaned).parts
    if not parts or any(p in ("", ".", "..") for p in parts):
        raise ValueError(f"归档包含目录穿越路径：{raw_name!r}")
    return "/".join(parts)


def _extract_safe_archive(raw_bytes: bytes, filename: str) -> dict[str, bytes]:
    if not raw_bytes or len(raw_bytes) > MAX_WORKBENCH_BUNDLE_BYTES:
        raise ValueError(
            f"安装包大小超出限制（最大 {MAX_WORKBENCH_BUNDLE_BYTES // 1024} KiB）"
        )
    lower = (filename or "").lower()
    files: dict[str, bytes] = {}
    total_uncompressed = 0

    def _check_member(path: str, size: int, mode: int) -> None:
        nonlocal total_uncompressed
        if mode & 0o111:
            raise ValueError(f"安装包禁止包含可执行权限文件：{path}")
        suffix = PurePosixPath(path).suffix.lower()
        if suffix in _FORBIDDEN_EXTENSIONS:
            raise ValueError(f"安装包禁止包含可执行或脚本扩展名文件：{path}")
        if size < 0 or size > _MAX_EXTRACTED_BYTES - total_uncompressed:
            raise ValueError("安装包解压后体积超出安全上限")
        total_uncompressed += size
        if path in files:
            raise ValueError(f"安装包包含重复路径：{path}")

    if lower.endswith(".zip") or raw_bytes[:4] == b"PK\x03\x04":
        try:
            with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
                if len(zf.infolist()) > MAX_BUNDLE_MEMBERS:
                    raise ValueError(
                        f"安装包文件数量超出上限（最多 {MAX_BUNDLE_MEMBERS} 个）"
                    )
                for info in zf.infolist():
                    mode = info.external_attr >> 16
                    kind = stat.S_IFMT(mode)
                    if kind not in (0, stat.S_IFDIR if info.is_dir() else stat.S_IFREG):
                        raise ValueError(
                            f"安装包禁止包含符号链接或特殊文件：{info.filename}"
                        )
                    path = _normalize_archive_path(info.orig_filename)
                    if info.is_dir():
                        continue
                    if info.flag_bits & 1 or info.compress_type not in (
                        zipfile.ZIP_STORED,
                        zipfile.ZIP_DEFLATED,
                    ):
                        raise ValueError("安装包包含加密文件或不支持的压缩格式")
                    _check_member(path, info.file_size, mode)
                    with zf.open(info) as fh:
                        data = fh.read(info.file_size + 1)
                    if len(data) != info.file_size:
                        raise ValueError(f"安装包文件大小与声明不符：{path}")
                    files[path] = data
        except (zipfile.BadZipFile, zlib.error, EOFError, NotImplementedError) as exc:
            raise ValueError("安装包不是有效的 ZIP 归档") from exc
    else:
        try:
            if raw_bytes.startswith(b"\x1f\x8b"):
                limit = (
                    _MAX_EXTRACTED_BYTES + (MAX_BUNDLE_MEMBERS + 1) * tarfile.RECORDSIZE
                )
                with gzip.GzipFile(fileobj=io.BytesIO(raw_bytes)) as archive:
                    raw_bytes = archive.read(limit + 1)
                if len(raw_bytes) > limit:
                    raise ValueError("安装包解压后体积超出安全上限")
            with tarfile.open(fileobj=io.BytesIO(raw_bytes), mode="r:") as tf:
                for count, member in enumerate(tf, start=1):
                    if count > MAX_BUNDLE_MEMBERS:
                        raise ValueError(
                            f"安装包文件数量超出上限（最多 {MAX_BUNDLE_MEMBERS} 个）"
                        )
                    if member.isdir() and member.name == ".":
                        continue
                    path = _normalize_archive_path(member.name)
                    if member.isdir():
                        continue
                    if not member.isreg() or member.issparse():
                        raise ValueError(
                            f"安装包禁止包含符号链接或非常规文件：{member.name}"
                        )
                    _check_member(path, member.size, member.mode)
                    fh = tf.extractfile(member)
                    if fh is None:
                        raise ValueError(f"安装包文件不可读：{path}")
                    with fh:
                        files[path] = fh.read()
        except (tarfile.TarError, gzip.BadGzipFile, zlib.error, EOFError) as exc:
            raise ValueError("安装包不是有效的 tar.gz 或 zip 归档") from exc

    if "manifest.json" not in files:
        top_dirs = {p.split("/", 1)[0] for p in files if "/" in p}
        if len(top_dirs) == 1:
            prefix = next(iter(top_dirs)) + "/"
            if (prefix + "manifest.json") in files and all(
                p.startswith(prefix) for p in files
            ):
                files = {p[len(prefix) :]: data for p, data in files.items()}
    return files


def _is_allowed_doc_file(path: str) -> bool:
    name = PurePosixPath(path).name.lower()
    return "/" not in path and (
        name
        in {
            "manifest.json",
            "manifest.sig.json",
            "license",
            "license.txt",
            "license.md",
        }
        or (name.startswith("readme") and name.endswith(".md"))
    )


def build_install_confirmation_prompt(
    *,
    manifest: Mapping[str, Any],
    verification: PluginSignatureVerificationResult,
    install_source: str,
    requires_backend_node: bool,
    bundle_sha256: str,
    scripts_meta: list[dict[str, Any]],
) -> dict[str, Any]:
    """Generate platform-authored single-confirmation risk & permission summary (never plugin self-text)."""
    display_name = str(
        manifest.get("display_name") or manifest.get("plugin_id") or "未知插件"
    )
    publisher = str(manifest.get("publisher") or "")
    panels = list((manifest.get("ui") or {}).get("panels") or ())

    data_access: list[str] = []
    actions: list[str] = []
    targets_set: set[str] = set()
    bridge_versions: set[str] = set()
    capabilities_set: set[str] = set()
    receives_current_image = False

    for panel in panels:
        sb = panel.get("sandbox") or {}
        for t in sb.get("targets") or ():
            targets_set.add(str(t))
        if sb.get("bridge_version"):
            bridge_versions.add(str(sb["bridge_version"]))
        for cap in sb.get("required_capabilities") or ():
            capabilities_set.add(str(cap))
        sf = sb.get("summary_fields") or {}
        for f in sf.get("fields") or ():
            lbl = _FIELD_LABELS.get(str(f), str(f))
            if lbl not in data_access:
                data_access.append(lbl)
        for attr in sf.get("attributes") or ():
            txt = f"属性 {attr}"
            if txt not in data_access:
                data_access.append(txt)
        if sb.get("data_source") == "backend_rpc":
            if panel.get("methods"):
                txt = "经平台转发的当前任务授权标注摘要（最多 200 条）"
                if txt not in data_access:
                    data_access.append(txt)
            if panel.get("image_analysis") is not None or (
                "image.analyze_read_only" in (sb.get("required_capabilities") or ())
            ):
                receives_current_image = True
                txt = "当前任务的原图（仅在用户主动发起分析时由平台发送给插件后端，沙箱无法读取原图）"
                if txt not in data_access:
                    data_access.append(txt)
        for act in sb.get("allowed_actions") or ():
            lbl = _ACTION_LABELS.get(str(act), str(act))
            if lbl not in actions:
                actions.append(lbl)

    if requires_backend_node:
        headline = f"安装{'官方' if verification.publisher_verified else '第三方'}插件 {display_name}？"
        runtime_notice = (
            "这个插件会在部署节点运行后端代码并在工作台隔离沙箱中展示交互面板。"
        )
    else:
        headline = f"安装{'官方' if verification.publisher_verified else '第三方'}纯前端插件 {display_name}？"
        runtime_notice = "这个插件的面板将在本地浏览器隔离沙箱中运行，不创建推理服务或使用部署节点/GPU。"

    data_desc = "、".join(data_access) if data_access else "仅限当前任务基础上下文"
    action_desc = "、".join(actions) if actions else "仅本地交互展示，不触发工作台动作"
    trust_notice = (
        f"发布者 {publisher} 已通过平台可信密钥核验。"
        if verification.publisher_verified
        else "发布者身份未经核实，请仅在信任来源时安装。"
    )
    if receives_current_image:
        summary = (
            f"{runtime_notice}项目启用后，仅在用户主动发起分析时，插件后端将接收当前图片并返回只读热图结果；"
            f"可读取：{data_desc}；可执行：{action_desc}；面板沙箱本身不能读取原图、媒体地址或凭据，且不能修改标注。{trust_notice}"
        )
    else:
        summary = (
            f"{runtime_notice}项目启用后，面板可读取：{data_desc}；"
            f"可执行：{action_desc}；不能直接修改标注或读取原图/凭据。{trust_notice}"
        )

    can_install = verification.status in ("verified", "unverified_confirmable")
    risk_level: Literal["low", "medium", "blocked"] = (
        "blocked"
        if not can_install
        else ("low" if verification.publisher_verified else "medium")
    )
    return {
        "headline": headline,
        "summary": summary,
        "runtime_notice": runtime_notice,
        "trust_notice": trust_notice,
        "source_label": install_source,
        "publisher": publisher,
        "publisher_verified": verification.publisher_verified,
        "can_install": can_install,
        "risk_level": risk_level,
        "requires_backend_node": requires_backend_node,
        "data_access_items": data_access,
        "action_items": actions,
        "targets": sorted(targets_set),
        "block_reason": verification.block_reason,
        "block_message": None if can_install else verification.message,
        "remediation": verification.remediation,
        "technical_details": {
            "plugin_id": manifest.get("plugin_id"),
            "version": manifest.get("version"),
            "extension_point": manifest.get("extension_point"),
            "key_id": verification.key_id,
            "key_fingerprint": verification.key_fingerprint,
            "manifest_sha256": verification.manifest_sha256,
            "payload_sha256": verification.payload_sha256,
            "bundle_sha256": bundle_sha256,
            "bridge_versions": sorted(bridge_versions),
            "required_capabilities": sorted(capabilities_set),
            "scripts": scripts_meta,
        },
    }


@dataclass(frozen=True)
class VerifiedWorkbenchBundle:
    bundle_sha256: str
    preflight_digest: str
    manifest: WorkbenchExtensionManifestV1 | None
    manifest_dict: dict[str, Any] | None
    signature: PluginSignatureDocumentV1 | None
    signature_dict: dict[str, Any] | None
    verification: PluginSignatureVerificationResult
    compatibility: dict[str, Any]
    scripts: dict[str, tuple[str, str, str, bytes]]
    sanitized_icon: SanitizedPluginIcon | None
    confirmation: dict[str, Any]
    can_install: bool
    block_reason: str | None
    block_message: str | None
    remediation: str | None


def verify_workbench_plugin_bundle(
    raw_bytes: bytes,
    filename: str,
    *,
    install_source: str = "offline_bundle",
    trusted_publishers: Mapping[str, set[str]] | None = None,
    revoked_key_fingerprints: set[str] | None = None,
    allow_unverified_third_party: bool | None = None,
    backend_artifact: BackendArtifactBindingV1 | Mapping[str, Any] | None = None,
) -> VerifiedWorkbenchBundle:
    """Strictly verify a pure-frontend workbench plugin bundle without executing any author code."""
    bundle_sha256 = hashlib.sha256(raw_bytes).hexdigest()
    cfg_trusted, cfg_revoked, cfg_allow_unverified = load_trust_policy_from_settings()
    eff_trusted = trusted_publishers if trusted_publishers is not None else cfg_trusted
    eff_revoked = (
        revoked_key_fingerprints
        if revoked_key_fingerprints is not None
        else cfg_revoked
    )
    eff_allow = (
        allow_unverified_third_party
        if allow_unverified_third_party is not None
        else cfg_allow_unverified
    )

    def _blocked(
        reason: str,
        message: str,
        remediation: str,
        *,
        manifest_dict: dict[str, Any] | None = None,
        signature_dict: dict[str, Any] | None = None,
        verification: PluginSignatureVerificationResult | None = None,
        compatibility: dict[str, Any] | None = None,
    ) -> VerifiedWorkbenchBundle:
        ver = verification or PluginSignatureVerificationResult(
            status="blocked",
            publisher_verified=False,
            signature_valid=False,
            key_fingerprint=None,
            key_id=None,
            manifest_sha256=bundle_sha256,
            payload_sha256=None,
            block_reason=reason,
            message=message,
            remediation=remediation,
        )
        conf = build_install_confirmation_prompt(
            manifest=manifest_dict
            if manifest_dict and reason != "invalid_manifest"
            else {},
            verification=ver,
            install_source=install_source,
            requires_backend_node=False,
            bundle_sha256=bundle_sha256,
            scripts_meta=[],
        )
        return VerifiedWorkbenchBundle(
            bundle_sha256=bundle_sha256,
            preflight_digest=hashlib.sha256(
                f"blocked:{bundle_sha256}:{reason}".encode("utf-8")
            ).hexdigest(),
            manifest=None,
            manifest_dict=manifest_dict,
            signature=None,
            signature_dict=signature_dict,
            verification=ver,
            compatibility=compatibility
            or {
                "compatible": False,
                "missing_capabilities": [],
                "unsupported_features": [],
                "errors": [message],
            },
            scripts={},
            sanitized_icon=None,
            confirmation=conf,
            can_install=False,
            block_reason=reason,
            block_message=message,
            remediation=remediation,
        )

    try:
        files = _extract_safe_archive(raw_bytes, filename)
    except ValueError as exc:
        return _blocked(
            "invalid_bundle",
            str(exc),
            "请检查归档格式，移除符号链接、目录穿越、额外可执行文件或超限文件后重新打包。",
        )

    raw_manifest_bytes = files.get("manifest.json")
    if raw_manifest_bytes is None:
        return _blocked(
            "missing_manifest",
            "安装包缺少 manifest.json。",
            "请在安装包根目录提供合法的 manifest.json。",
        )

    try:
        manifest_text = raw_manifest_bytes.decode("utf-8")
        manifest_raw = loads_strict_json(
            manifest_text, max_bytes=MAX_MANIFEST_BYTES, label="manifest.json"
        )
        if not isinstance(manifest_raw, dict):
            raise ValueError("manifest.json 必须是 JSON 对象")
    except (UnicodeDecodeError, ValueError) as exc:
        return _blocked(
            "invalid_manifest",
            f"manifest.json 解析失败：{exc}",
            "请确保 manifest.json 为合法 UTF-8 JSON 且不含重复键或非有限数值。",
        )

    try:
        manifest_model = WorkbenchExtensionManifestV1.model_validate(manifest_raw)
    except ValidationError as exc:
        return _blocked(
            "invalid_manifest",
            f"纯前端工作台插件清单校验失败：{exc.errors()[0].get('msg')}",
            "请按 extension_point='workbench' 规范修正 manifest.json。",
            manifest_dict=manifest_raw,
        )

    compat_report = check_plugin_ui_compatibility(manifest_raw.get("ui"))
    compat_dict = compat_report.to_dict()
    if not compat_report.compatible:
        return _blocked(
            "incompatible_ui",
            "插件面板声明与当前宿主能力不兼容："
            + "；".join(compat_report.missing_capabilities or compat_report.errors),
            "请核对宿主桥版本、必需能力与面板字段后重新构建。",
            manifest_dict=manifest_raw,
            compatibility=compat_dict,
        )

    declared_paths: set[str] = {"manifest.json", "manifest.sig.json"}
    scripts: dict[str, tuple[str, str, str, bytes]] = {}
    scripts_meta: list[dict[str, Any]] = []
    for panel in manifest_model.ui.panels:
        assert panel.sandbox is not None
        entry = panel.sandbox.entry
        declared_paths.add(entry)
        script_bytes = files.get(entry)
        if script_bytes is None:
            return _blocked(
                "missing_script",
                f"安装包缺少清单声明的脚本文件：{entry}",
                "请先完成前端构建并将 panel.worker.js 打入安装包。",
                manifest_dict=manifest_raw,
                compatibility=compat_dict,
            )
        if (
            len(script_bytes) == 0
            or len(script_bytes) > PLUGIN_UI_SANDBOX_MAX_SCRIPT_BYTES
        ):
            return _blocked(
                "script_size_exceeded",
                f"脚本 {entry} 大小超出 128 KiB 限制（实际 {len(script_bytes)} 字节）。",
                "请精简构建产物至 128 KiB 以内并重新签名。",
                manifest_dict=manifest_raw,
                compatibility=compat_dict,
            )
        try:
            script_bytes.decode("utf-8")
        except UnicodeDecodeError:
            return _blocked(
                "invalid_script_encoding",
                f"脚本 {entry} 不是有效的 UTF-8 编码文本。",
                "请输出 UTF-8 编码的 panel.worker.js。",
                manifest_dict=manifest_raw,
                compatibility=compat_dict,
            )
        actual_sha = hashlib.sha256(script_bytes).hexdigest()
        if (
            actual_sha != panel.sandbox.sha256
            or len(script_bytes) != panel.sandbox.size_bytes
        ):
            return _blocked(
                "script_digest_mismatch",
                f"脚本 {entry} 的摘要或字节数与 manifest.json 声明不符。",
                "请重新计算脚本 SHA-256 与字节数并重新签名。",
                manifest_dict=manifest_raw,
                compatibility=compat_dict,
            )
        scripts[panel.id] = (entry, panel.sandbox.media_type, actual_sha, script_bytes)
        scripts_meta.append(
            {
                "panel_id": panel.id,
                "entry": entry,
                "media_type": panel.sandbox.media_type,
                "sha256": actual_sha,
                "size_bytes": len(script_bytes),
            }
        )

    sanitized_icon: SanitizedPluginIcon | None = None
    if manifest_model.icon:
        declared_paths.add(manifest_model.icon)
        raw_icon = files.get(manifest_model.icon)
        if raw_icon is None:
            return _blocked(
                "missing_icon",
                f"安装包缺少清单声明的图标文件：{manifest_model.icon}",
                "请补齐图标文件或从清单移除 icon 字段后重新签名。",
                manifest_dict=manifest_raw,
                compatibility=compat_dict,
            )
        if (
            len(raw_icon) > MAX_PLUGIN_ICON_BYTES
            or PurePosixPath(manifest_model.icon).suffix.lower()
            not in PLUGIN_ICON_EXTENSIONS
        ):
            return _blocked(
                "invalid_icon",
                "插件图标格式或大小不符合要求（仅支持 <= 64 KiB 的 PNG/WebP/SVG）。",
                "请替换合规图标后重新签名。",
                manifest_dict=manifest_raw,
                compatibility=compat_dict,
            )
        try:
            sanitized_icon = sanitize_plugin_icon(raw_icon, manifest_model.icon)
        except PluginIconError as exc:
            return _blocked(
                "invalid_icon",
                exc.message,
                "请使用安全合规的 PNG/WebP/SVG 图标。",
                manifest_dict=manifest_raw,
                compatibility=compat_dict,
            )

    for path in sorted(files):
        if path not in declared_paths and not _is_allowed_doc_file(path):
            return _blocked(
                "unexpected_bundle_file",
                f"安装包包含未声明的多余文件：{path}",
                "首版纯前端安装包仅允许 manifest.json、manifest.sig.json、声明的 panel.worker.js、图标及说明文档。",
                manifest_dict=manifest_raw,
                compatibility=compat_dict,
            )

    sig_raw_bytes = files.get("manifest.sig.json")
    sig_dict: dict[str, Any] | None = None
    sig_model: PluginSignatureDocumentV1 | None = None
    if sig_raw_bytes is not None:
        try:
            parsed_sig = loads_strict_json(
                sig_raw_bytes.decode("utf-8"),
                max_bytes=16_384,
                label="manifest.sig.json",
            )
            if isinstance(parsed_sig, dict):
                sig_dict = parsed_sig
        except (UnicodeDecodeError, ValueError):
            sig_dict = {"invalid": True}

    verification = verify_plugin_signature(
        manifest_raw,
        sig_dict,
        backend_artifact=backend_artifact,
        trusted_publishers=eff_trusted,
        revoked_key_fingerprints=eff_revoked,
        verified_publisher_names=_OFFICIAL_VERIFIED_PUBLISHERS,
        allow_unverified_third_party=eff_allow,
    )
    if verification.signature_valid and sig_dict is not None:
        sig_model = PluginSignatureDocumentV1.model_validate(sig_dict)

    confirmation = build_install_confirmation_prompt(
        manifest=manifest_raw,
        verification=verification,
        install_source=install_source,
        requires_backend_node=False,
        bundle_sha256=bundle_sha256,
        scripts_meta=scripts_meta,
    )
    can_install = verification.status in ("verified", "unverified_confirmable")
    preflight_digest = hashlib.sha256(
        f"workbench:{bundle_sha256}:{verification.status}:{install_source}".encode(
            "utf-8"
        )
    ).hexdigest()
    return VerifiedWorkbenchBundle(
        bundle_sha256=bundle_sha256,
        preflight_digest=preflight_digest,
        manifest=manifest_model,
        manifest_dict=manifest_raw,
        signature=sig_model,
        signature_dict=sig_dict,
        verification=verification,
        compatibility=compat_dict,
        scripts=scripts,
        sanitized_icon=sanitized_icon,
        confirmation=confirmation,
        can_install=can_install,
        block_reason=None if can_install else verification.block_reason,
        block_message=None if can_install else verification.message,
        remediation=None if can_install else verification.remediation,
    )


__all__ = [
    "MAX_WORKBENCH_BUNDLE_BYTES",
    "VerifiedWorkbenchBundle",
    "build_install_confirmation_prompt",
    "load_trust_policy_from_settings",
    "verify_workbench_plugin_bundle",
]
