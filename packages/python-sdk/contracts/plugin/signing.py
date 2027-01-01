"""Detached Ed25519 manifest signing and publisher trust verification."""

from __future__ import annotations

import base64
from collections.abc import Collection, Mapping
from dataclasses import dataclass
import hashlib
import json
import re
from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictStr,
    field_validator,
)

from .manifest import validate_oci_digest_reference, validate_printable_text

PLUGIN_SIGNATURE_SCHEMA = "yoao-plugin-signature/v1"
PLUGIN_SIGNATURE_ALGORITHM = "ed25519"

_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_KEY_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
_B64U_RE = re.compile(r"^[A-Za-z0-9_-]+$")


def canonical_json_bytes(value: Any) -> bytes:
    """Serialize a JSON-compatible object deterministically as UTF-8 bytes."""
    return json.dumps(
        value,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _b64u_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64u_decode(encoded: str, *, expected_len: int, label: str) -> bytes:
    if type(encoded) is not str or _B64U_RE.fullmatch(encoded) is None:
        raise ValueError(f"{label} must be unpadded base64url")
    padding = "=" * ((4 - (len(encoded) % 4)) % 4)
    try:
        raw = base64.urlsafe_b64decode(encoded + padding)
    except Exception as exc:  # noqa: BLE001
        raise ValueError(f"{label} is not valid base64url") from exc
    if len(raw) != expected_len:
        raise ValueError(f"{label} must decode to exactly {expected_len} bytes")
    return raw


def compute_ed25519_key_fingerprint(public_key_b64u: str) -> str:
    """Compute a stable SHA-256 fingerprint of a raw 32-byte Ed25519 public key."""
    raw = _b64u_decode(public_key_b64u, expected_len=32, label="public_key_b64u")
    return sha256_hex(raw)


class ContainerArtifactBindingV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    execution_mode: Literal["container"] = "container"
    image_digest: StrictStr

    @field_validator("image_digest")
    @classmethod
    def _validate_image_digest(cls, value: str) -> str:
        return validate_oci_digest_reference(value)


class UvVenvArtifactBindingV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    execution_mode: Literal["uv_venv"] = "uv_venv"
    source_tree_sha256: StrictStr = Field(pattern=r"^[0-9a-f]{64}$")
    lockfile_sha256: StrictStr = Field(pattern=r"^[0-9a-f]{64}$")


BackendArtifactBindingV1 = Annotated[
    ContainerArtifactBindingV1 | UvVenvArtifactBindingV1,
    Field(discriminator="execution_mode"),
]


class PluginSignatureDocumentV1(BaseModel):
    """Detached Ed25519 signature document covering a canonicalized install manifest."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    schema_version: Literal["yoao-plugin-signature/v1"] = Field(
        default=PLUGIN_SIGNATURE_SCHEMA, alias="schema"
    )
    algorithm: Literal["ed25519"] = PLUGIN_SIGNATURE_ALGORITHM
    key_id: StrictStr = Field(min_length=1, max_length=64)
    public_key_b64u: StrictStr = Field(min_length=43, max_length=44)
    payload_sha256: StrictStr = Field(pattern=r"^[0-9a-f]{64}$")
    signature_b64u: StrictStr = Field(min_length=86, max_length=88)
    signed_at: StrictStr | None = None

    @field_validator("key_id")
    @classmethod
    def _validate_key_id(cls, value: str) -> str:
        if _KEY_ID_RE.fullmatch(value) is None:
            raise ValueError("key_id must match ^[A-Za-z0-9._-]{1,64}$")
        return value

    @field_validator("public_key_b64u")
    @classmethod
    def _validate_pubkey(cls, value: str) -> str:
        _b64u_decode(value, expected_len=32, label="public_key_b64u")
        return value

    @field_validator("signature_b64u")
    @classmethod
    def _validate_sig(cls, value: str) -> str:
        _b64u_decode(value, expected_len=64, label="signature_b64u")
        return value

    @field_validator("signed_at")
    @classmethod
    def _validate_signed_at(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_printable_text(value, max_length=64, label="signed_at")


def build_plugin_signature_payload(
    manifest: Mapping[str, Any],
    *,
    backend_artifact: BackendArtifactBindingV1 | Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Build the canonical signing payload binding publisher, identity, scripts, permissions, and backend artifact."""
    extension_point = manifest.get("extension_point")
    if extension_point not in (
        "workbench",
        "inference",
        "trainer",
        "format_adapter",
        "theme",
    ):
        raise ValueError(
            f"unsupported extension_point for signing: {extension_point!r}"
        )

    normalized_backend: dict[str, Any] | None = None
    if backend_artifact is not None:
        if extension_point == "workbench":
            raise ValueError(
                "pure-frontend workbench plugins must not bind a backend_artifact"
            )
        if isinstance(
            backend_artifact, (ContainerArtifactBindingV1, UvVenvArtifactBindingV1)
        ):
            normalized_backend = backend_artifact.model_dump(mode="json")
        elif isinstance(backend_artifact, Mapping):
            mode = backend_artifact.get("execution_mode")
            if mode == "container":
                normalized_backend = ContainerArtifactBindingV1.model_validate(
                    backend_artifact
                ).model_dump(mode="json")
            elif mode == "uv_venv":
                normalized_backend = UvVenvArtifactBindingV1.model_validate(
                    backend_artifact
                ).model_dump(mode="json")
            else:
                raise ValueError(
                    f"unsupported backend_artifact execution_mode: {mode!r}"
                )
        else:
            raise ValueError("backend_artifact must be a mapping or artifact binding")
    elif extension_point == "inference":
        raise ValueError(
            "inference plugins must bind backend_artifact (container OCI digest or uv_venv source+lockfile)"
        )

    manifest_sha256 = sha256_hex(canonical_json_bytes(dict(manifest)))
    panels_summary: list[dict[str, Any]] = []
    raw_ui = manifest.get("ui")
    if isinstance(raw_ui, Mapping) and isinstance(raw_ui.get("panels"), list):
        for panel in sorted(
            (p for p in raw_ui["panels"] if isinstance(p, Mapping)),
            key=lambda item: str(item.get("id") or ""),
        ):
            renderer = panel.get("renderer", "declarative")
            entry_info: dict[str, Any] = {
                "id": panel.get("id"),
                "slot": panel.get("slot", "workbench.inspector"),
                "renderer": renderer,
                "contexts": sorted(panel.get("contexts") or ()),
                "methods": sorted(panel.get("methods") or ()),
                "proposal_methods": sorted(panel.get("proposal_methods") or ()),
            }
            sandbox = panel.get("sandbox")
            if isinstance(sandbox, Mapping):
                sf = sandbox.get("summary_fields")
                entry_info["sandbox"] = {
                    "entry": sandbox.get("entry"),
                    "media_type": sandbox.get("media_type", "application/javascript"),
                    "sha256": sandbox.get("sha256"),
                    "size_bytes": sandbox.get("size_bytes"),
                    "targets": sorted(sandbox.get("targets") or ()),
                    "bridge_version": sandbox.get("bridge_version"),
                    "required_capabilities": sorted(
                        sandbox.get("required_capabilities") or ()
                    ),
                    "data_source": sandbox.get("data_source"),
                    "summary_fields": (
                        {
                            "fields": sorted(sf.get("fields") or ()),
                            "attributes": sorted(sf.get("attributes") or ()),
                        }
                        if isinstance(sf, Mapping)
                        else None
                    ),
                    "allowed_actions": sorted(sandbox.get("allowed_actions") or ()),
                }
            panels_summary.append(entry_info)

    return {
        "schema": PLUGIN_SIGNATURE_SCHEMA,
        "extension_point": extension_point,
        "publisher": manifest.get("publisher"),
        "plugin_id": manifest.get("plugin_id"),
        "version": manifest.get("version"),
        "manifest_sha256": manifest_sha256,
        "panels": panels_summary,
        "backend_artifact": normalized_backend,
    }


def _load_ed25519_types() -> tuple[Any, Any, Any]:
    try:
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric.ed25519 import (
            Ed25519PrivateKey,
            Ed25519PublicKey,
        )
    except ImportError as exc:
        raise RuntimeError(
            "cryptography is required for Ed25519 plugin signing and verification"
        ) from exc
    return Ed25519PrivateKey, Ed25519PublicKey, serialization


def encode_ed25519_public_key_b64u(public_key: Any) -> str:
    """Encode a cryptography Ed25519PublicKey to unpadded base64url."""
    _, _, serialization = _load_ed25519_types()
    raw = public_key.public_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PublicFormat.Raw,
    )
    return _b64u_encode(raw)


def sign_plugin_manifest(
    manifest: Mapping[str, Any],
    *,
    private_key: Any,
    key_id: str,
    backend_artifact: BackendArtifactBindingV1 | Mapping[str, Any] | None = None,
    signed_at: str | None = None,
) -> PluginSignatureDocumentV1:
    """Sign a canonicalized plugin install manifest using an Ed25519 private key."""
    Ed25519PrivateKey, _, serialization = _load_ed25519_types()
    if isinstance(private_key, (bytes, bytearray)):
        key_obj = Ed25519PrivateKey.from_private_bytes(bytes(private_key))
    else:
        key_obj = private_key
    payload = build_plugin_signature_payload(
        manifest, backend_artifact=backend_artifact
    )
    payload_bytes = canonical_json_bytes(payload)
    payload_digest = sha256_hex(payload_bytes)
    sig_bytes = key_obj.sign(payload_bytes)
    pub_raw = key_obj.public_key().public_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PublicFormat.Raw,
    )
    return PluginSignatureDocumentV1.model_validate(
        {
            "schema": PLUGIN_SIGNATURE_SCHEMA,
            "algorithm": PLUGIN_SIGNATURE_ALGORITHM,
            "key_id": key_id,
            "public_key_b64u": _b64u_encode(pub_raw),
            "payload_sha256": payload_digest,
            "signature_b64u": _b64u_encode(sig_bytes),
            "signed_at": signed_at,
        }
    )


@dataclass(frozen=True)
class PluginSignatureVerificationResult:
    status: Literal["verified", "unverified_confirmable", "blocked"]
    publisher_verified: bool
    signature_valid: bool
    key_fingerprint: str | None
    key_id: str | None
    manifest_sha256: str
    payload_sha256: str | None
    block_reason: str | None
    message: str
    remediation: str | None

    def to_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "publisher_verified": self.publisher_verified,
            "signature_valid": self.signature_valid,
            "key_fingerprint": self.key_fingerprint,
            "key_id": self.key_id,
            "manifest_sha256": self.manifest_sha256,
            "payload_sha256": self.payload_sha256,
            "block_reason": self.block_reason,
            "message": self.message,
            "remediation": self.remediation,
        }


def verify_plugin_signature(
    manifest: Mapping[str, Any],
    signature: PluginSignatureDocumentV1 | Mapping[str, Any] | None,
    *,
    backend_artifact: BackendArtifactBindingV1 | Mapping[str, Any] | None = None,
    trusted_publishers: Mapping[str, Collection[str]] | None = None,
    revoked_key_fingerprints: Collection[str] | None = None,
    verified_publisher_names: Collection[str] | None = None,
    allow_unverified_third_party: bool = True,
) -> PluginSignatureVerificationResult:
    """Verify detached Ed25519 signature and classify publisher trust vs hard blocks."""
    manifest_sha256 = sha256_hex(canonical_json_bytes(dict(manifest)))
    publisher = str(manifest.get("publisher") or "").strip()

    try:
        payload = build_plugin_signature_payload(
            manifest, backend_artifact=backend_artifact
        )
    except ValueError as exc:
        reason = (
            "backend_artifact_required"
            if "must bind backend_artifact" in str(exc)
            else "backend_artifact_forbidden"
            if "must not bind a backend_artifact" in str(exc)
            else "invalid_manifest"
        )
        return PluginSignatureVerificationResult(
            status="blocked",
            publisher_verified=False,
            signature_valid=False,
            key_fingerprint=None,
            key_id=None,
            manifest_sha256=manifest_sha256,
            payload_sha256=None,
            block_reason=reason,
            message=str(exc),
            remediation="请核对安装包类型与后端制品摘要后重新签名并打包。",
        )

    payload_bytes = canonical_json_bytes(payload)
    expected_payload_sha256 = sha256_hex(payload_bytes)

    if signature is None:
        return PluginSignatureVerificationResult(
            status="blocked",
            publisher_verified=False,
            signature_valid=False,
            key_fingerprint=None,
            key_id=None,
            manifest_sha256=manifest_sha256,
            payload_sha256=expected_payload_sha256,
            block_reason="missing_signature",
            message="自定义面板安装包缺少 Ed25519 分离签名，已阻止安装。",
            remediation="请使用发布工具生成有效的分离签名文件后重新提交安装包。",
        )

    try:
        sig_doc = (
            signature
            if isinstance(signature, PluginSignatureDocumentV1)
            else PluginSignatureDocumentV1.model_validate(signature)
        )
    except Exception as exc:  # noqa: BLE001
        return PluginSignatureVerificationResult(
            status="blocked",
            publisher_verified=False,
            signature_valid=False,
            key_fingerprint=None,
            key_id=None,
            manifest_sha256=manifest_sha256,
            payload_sha256=expected_payload_sha256,
            block_reason="invalid_signature",
            message=f"签名格式无效：{exc}",
            remediation="请检查签名文件格式是否完整并重新签名。",
        )

    key_fp = compute_ed25519_key_fingerprint(sig_doc.public_key_b64u)
    revoked_set = {fp.lower() for fp in (revoked_key_fingerprints or ())}
    if key_fp in revoked_set:
        return PluginSignatureVerificationResult(
            status="blocked",
            publisher_verified=False,
            signature_valid=False,
            key_fingerprint=key_fp,
            key_id=sig_doc.key_id,
            manifest_sha256=manifest_sha256,
            payload_sha256=expected_payload_sha256,
            block_reason="key_revoked",
            message="签名密钥已被撤销，无法安装此插件包。",
            remediation="请联系插件发布者使用未撤销的新密钥重新签名发布。",
        )

    if sig_doc.payload_sha256 != expected_payload_sha256:
        return PluginSignatureVerificationResult(
            status="blocked",
            publisher_verified=False,
            signature_valid=False,
            key_fingerprint=key_fp,
            key_id=sig_doc.key_id,
            manifest_sha256=manifest_sha256,
            payload_sha256=expected_payload_sha256,
            block_reason="payload_mismatch",
            message="安装包内容与签名摘要不一致，可能已被修改或替换。",
            remediation="请重新获取完整安装包并核对来源后重试。",
        )

    _, Ed25519PublicKey, _ = _load_ed25519_types()
    pub_bytes = _b64u_decode(
        sig_doc.public_key_b64u, expected_len=32, label="public_key_b64u"
    )
    sig_bytes = _b64u_decode(
        sig_doc.signature_b64u, expected_len=64, label="signature_b64u"
    )
    try:
        Ed25519PublicKey.from_public_bytes(pub_bytes).verify(sig_bytes, payload_bytes)
    except Exception:  # noqa: BLE001
        return PluginSignatureVerificationResult(
            status="blocked",
            publisher_verified=False,
            signature_valid=False,
            key_fingerprint=key_fp,
            key_id=sig_doc.key_id,
            manifest_sha256=manifest_sha256,
            payload_sha256=expected_payload_sha256,
            block_reason="invalid_signature",
            message="Ed25519 验签失败，安装包签名无效。",
            remediation="请不要安装此包；向发布者确认签名并重新下载。",
        )

    trusted_map = {
        pub_name.strip().lower(): {
            compute_ed25519_key_fingerprint(k) if len(k) != 64 else k.lower()
            for k in keys
        }
        for pub_name, keys in (trusted_publishers or {}).items()
    }
    reserved_verified = set(trusted_map.keys()) | {
        name.strip().lower() for name in (verified_publisher_names or ())
    }
    publisher_norm = publisher.lower()
    trusted_fps = trusted_map.get(publisher_norm, set())

    if key_fp in trusted_fps:
        return PluginSignatureVerificationResult(
            status="verified",
            publisher_verified=True,
            signature_valid=True,
            key_fingerprint=key_fp,
            key_id=sig_doc.key_id,
            manifest_sha256=manifest_sha256,
            payload_sha256=expected_payload_sha256,
            block_reason=None,
            message="签名有效且发布者身份已通过平台可信密钥核验。",
            remediation=None,
        )

    if publisher_norm in reserved_verified:
        return PluginSignatureVerificationResult(
            status="blocked",
            publisher_verified=False,
            signature_valid=True,
            key_fingerprint=key_fp,
            key_id=sig_doc.key_id,
            manifest_sha256=manifest_sha256,
            payload_sha256=expected_payload_sha256,
            block_reason="publisher_impersonation",
            message=f"安装包声称发布者为已核实发布者 {publisher!r}，但签名密钥不在其可信密钥列表中，已阻止安装。",
            remediation="请勿安装此包；从官方或可信发布渠道重新获取安装包。",
        )

    if not allow_unverified_third_party:
        return PluginSignatureVerificationResult(
            status="blocked",
            publisher_verified=False,
            signature_valid=True,
            key_fingerprint=key_fp,
            key_id=sig_doc.key_id,
            manifest_sha256=manifest_sha256,
            payload_sha256=expected_payload_sha256,
            block_reason="policy_forbidden",
            message="当前组织策略禁止安装发布者身份未经核实的第三方自定义面板插件。",
            remediation="请联系管理员调整第三方插件策略，或安装已核实发布者的签名包。",
        )

    return PluginSignatureVerificationResult(
        status="unverified_confirmable",
        publisher_verified=False,
        signature_valid=True,
        key_fingerprint=key_fp,
        key_id=sig_doc.key_id,
        manifest_sha256=manifest_sha256,
        payload_sha256=expected_payload_sha256,
        block_reason=None,
        message="安装包签名有效，但发布者身份未经核实，请仅在信任来源时安装。",
        remediation=None,
    )


__all__ = [
    "BackendArtifactBindingV1",
    "ContainerArtifactBindingV1",
    "PLUGIN_SIGNATURE_ALGORITHM",
    "PLUGIN_SIGNATURE_SCHEMA",
    "PluginSignatureDocumentV1",
    "PluginSignatureVerificationResult",
    "UvVenvArtifactBindingV1",
    "build_plugin_signature_payload",
    "canonical_json_bytes",
    "compute_ed25519_key_fingerprint",
    "encode_ed25519_public_key_b64u",
    "sha256_hex",
    "sign_plugin_manifest",
    "verify_plugin_signature",
]
