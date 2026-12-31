"""Contract tests for A1+A2 sandbox webview panels, pure-frontend workbench manifests, and Ed25519 signing."""

from __future__ import annotations

import hashlib
import json

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from pydantic import ValidationError

from yoao.contracts.inference.plugin import InferenceExtensionManifestV1
from yoao.contracts.plugin import (
    PLUGIN_UI_SANDBOX_MAX_SCRIPT_BYTES,
    PLUGIN_UI_SANDBOX_UI_PROTOCOL,
    ContainerArtifactBindingV1,
    UvVenvArtifactBindingV1,
    WorkbenchExtensionManifestV1,
    check_plugin_ui_compatibility,
    compute_ed25519_key_fingerprint,
    compute_plugin_ui_approval_diff,
    encode_ed25519_public_key_b64u,
    is_bridge_version_compatible,
    parse_workbench_manifest,
    sign_plugin_manifest,
    validate_sandbox_ui_tree,
    verify_plugin_signature,
)

SCRIPT_BYTES = b"self.onmessage = () => {};"
SCRIPT_SHA256 = hashlib.sha256(SCRIPT_BYTES).hexdigest()


def _workbench_manifest_dict() -> dict:
    return {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "workbench",
        "plugin_id": "demo.text-lens",
        "version": "1.0.0",
        "display_name": "Text Lens",
        "publisher": "third-party-lab",
        "license": "MIT",
        "protocol_version": "yoao-workbench/v1",
        "capabilities": ["workbench_panel"],
        "ui": {
            "panels": [
                {
                    "id": "text-lens",
                    "title": "Text Lens",
                    "slot": "workbench.inspector",
                    "renderer": "webview",
                    "contexts": ["annotate:image", "review:image"],
                    "sandbox": {
                        "entry": "panel.worker.js",
                        "media_type": "application/javascript",
                        "sha256": SCRIPT_SHA256,
                        "size_bytes": len(SCRIPT_BYTES),
                        "targets": ["web", "desktop"],
                        "bridge_version": "1.0",
                        "required_capabilities": [
                            "summary.read",
                            "action.focus_annotation",
                        ],
                        "data_source": "task_summary",
                        "summary_fields": {
                            "fields": ["label"],
                            "attributes": ["text", "ocr_text"],
                        },
                        "allowed_actions": ["focus_annotation"],
                    },
                }
            ],
            "rpc_methods": [],
        },
    }


def _inference_webview_manifest_dict(execution_mode: str = "uv_venv") -> dict:
    base = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "inference",
        "plugin_id": "demo.frame-lens",
        "version": "1.0.0",
        "publisher": "third-party-lab",
        "license": "MIT",
        "protocol_version": "yoao-inference/v2",
        "entrypoint": ["python", "-m", "frame_lens"],
        "capabilities": ["inference", "detection"],
        "resource": {"memory_mb": 512},
        "extension": {
            "execution_mode": execution_mode,
            "models": [
                {
                    "id": "frame-lens-v1",
                    "task": "detect",
                    "is_interactive": False,
                    "supported_prompts": ["full_image"],
                    "supported_inputs": ["video"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ],
            "pools": {"default": {"cap": 1}},
            "compute": {"device": "cpu"},
        },
        "ui": {
            "panels": [
                {
                    "id": "frame-lens",
                    "title": "Frame Lens",
                    "slot": "workbench.inspector",
                    "renderer": "webview",
                    "view_protocol": "yoao-ui-view/v1",
                    "contexts": ["annotate:video", "review:video"],
                    "methods": ["inspect"],
                    "initial_method": "inspect",
                    "sandbox": {
                        "entry": "dist/panel.worker.js",
                        "media_type": "application/javascript",
                        "sha256": SCRIPT_SHA256,
                        "size_bytes": len(SCRIPT_BYTES),
                        "targets": ["web", "desktop"],
                        "bridge_version": "1.0",
                        "required_capabilities": [
                            "rpc.read_only",
                            "action.seek_frame",
                            "action.invoke_rpc",
                        ],
                        "data_source": "backend_rpc",
                        "allowed_actions": ["seek_frame", "invoke_rpc"],
                    },
                }
            ],
            "rpc_methods": [
                {
                    "name": "inspect",
                    "read_only": True,
                    "output_kind": "ui_view",
                    "view_protocol": "yoao-ui-view/v1",
                }
            ],
        },
    }
    if execution_mode == "direct":
        base.pop("entrypoint")
        base.pop("resource")
    return base


def test_workbench_manifest_accepts_pure_frontend_and_rejects_invalid_fields() -> None:
    raw = json.dumps(_workbench_manifest_dict())
    parsed = parse_workbench_manifest(raw)
    assert isinstance(parsed, WorkbenchExtensionManifestV1)
    assert parsed.extension_point == "workbench"
    assert parsed.ui.panels[0].renderer == "webview"
    assert parsed.ui.panels[0].methods == []
    assert parsed.ui.panels[0].initial_method is None

    for mutate in (
        lambda d: d["ui"]["panels"][0]["sandbox"].update(
            {"entry": "https://cdn.example/panel.worker.js"}
        ),
        lambda d: d["ui"]["panels"][0]["sandbox"].update(
            {"entry": "../panel.worker.js"}
        ),
        lambda d: d["ui"]["panels"][0]["sandbox"].update({"entry": "main.js"}),
        lambda d: d["ui"]["panels"][0]["sandbox"].update(
            {"size_bytes": PLUGIN_UI_SANDBOX_MAX_SCRIPT_BYTES + 1}
        ),
        lambda d: d["ui"]["panels"][0]["sandbox"]["summary_fields"].update(
            {"attributes": ["*"]}
        ),
        lambda d: d["ui"]["panels"][0]["sandbox"]["required_capabilities"].append(
            "media.image_analysis"
        ),
        lambda d: d["ui"]["panels"][0]["sandbox"]["allowed_actions"].append(
            "invoke_rpc"
        ),
        lambda d: d["ui"]["panels"][0].update({"proposal_methods": ["propose"]}),
    ):
        bad = _workbench_manifest_dict()
        mutate(bad)
        with pytest.raises(ValidationError):
            WorkbenchExtensionManifestV1.model_validate(bad)


def test_inference_webview_allows_uv_and_container_rejects_direct_and_task_summary() -> (
    None
):
    uv_manifest = InferenceExtensionManifestV1.model_validate(
        _inference_webview_manifest_dict("uv_venv")
    )
    assert uv_manifest.ui is not None
    assert uv_manifest.ui.panels[0].renderer == "webview"

    with pytest.raises(ValidationError, match="direct inference manifest"):
        InferenceExtensionManifestV1.model_validate(
            _inference_webview_manifest_dict("direct")
        )

    bad = _inference_webview_manifest_dict("uv_venv")
    bad["ui"] = _workbench_manifest_dict()["ui"]
    with pytest.raises(ValidationError, match="backend_rpc"):
        InferenceExtensionManifestV1.model_validate(bad)


def test_bridge_compatibility_and_approval_diff() -> None:
    assert is_bridge_version_compatible("1.0", host_version="1.0") is True
    assert is_bridge_version_compatible("1.0", host_version="1.3") is True
    assert is_bridge_version_compatible("1.2", host_version="1.0") is False
    assert is_bridge_version_compatible("2.0", host_version="1.5") is False

    bad_bridge = _workbench_manifest_dict()["ui"]
    bad_bridge["panels"][0]["sandbox"]["bridge_version"] = "2.0"
    report = check_plugin_ui_compatibility(bad_bridge)
    assert report.compatible is False
    assert "bridge_version:2.0" in report.missing_capabilities

    old_ui = _workbench_manifest_dict()["ui"]
    new_ui = _workbench_manifest_dict()["ui"]
    new_ui["panels"][0]["sandbox"]["sha256"] = "a" * 64
    new_ui["panels"][0]["sandbox"]["summary_fields"]["attributes"].append("notes")
    diff = compute_plugin_ui_approval_diff(
        old_ui,
        new_ui,
        installed_publisher="pub-a",
        candidate_publisher="pub-b",
        installed_key_fingerprint="1" * 64,
        candidate_key_fingerprint="2" * 64,
    )
    assert diff["compatible"] is True
    assert diff["permissions_expanded"] is True
    assert any("发布者" in r for r in diff["expansion_reasons"])
    assert any("签名密钥指纹" in r for r in diff["expansion_reasons"])
    assert any("预构建脚本" in r for r in diff["expansion_reasons"])
    assert any("数据字段" in r for r in diff["expansion_reasons"])


def test_ed25519_signing_trust_tiers_and_hard_blocks() -> None:
    priv_official = Ed25519PrivateKey.generate()
    pub_official_b64u = encode_ed25519_public_key_b64u(priv_official.public_key())
    fp_official = compute_ed25519_key_fingerprint(pub_official_b64u)

    priv_third = Ed25519PrivateKey.generate()
    pub_third_b64u = encode_ed25519_public_key_b64u(priv_third.public_key())
    fp_third = compute_ed25519_key_fingerprint(pub_third_b64u)

    manifest = _workbench_manifest_dict()
    sig_third = sign_plugin_manifest(
        manifest, private_key=priv_third, key_id="third-k1"
    )

    res_confirm = verify_plugin_signature(
        manifest,
        sig_third,
        trusted_publishers={"yoao-official": {pub_official_b64u}},
        allow_unverified_third_party=True,
    )
    assert res_confirm.status == "unverified_confirmable"
    assert res_confirm.signature_valid is True
    assert res_confirm.publisher_verified is False
    assert res_confirm.key_fingerprint == fp_third

    res_policy = verify_plugin_signature(
        manifest,
        sig_third,
        trusted_publishers={"yoao-official": {pub_official_b64u}},
        allow_unverified_third_party=False,
    )
    assert res_policy.status == "blocked"
    assert res_policy.block_reason == "policy_forbidden"

    official_manifest = _workbench_manifest_dict()
    official_manifest["publisher"] = "yoao-official"
    sig_official = sign_plugin_manifest(
        official_manifest, private_key=priv_official, key_id="official-2026"
    )
    res_verified = verify_plugin_signature(
        official_manifest,
        sig_official,
        trusted_publishers={"yoao-official": {pub_official_b64u}},
    )
    assert res_verified.status == "verified"
    assert res_verified.publisher_verified is True
    assert res_verified.key_fingerprint == fp_official

    sig_impersonate = sign_plugin_manifest(
        official_manifest, private_key=priv_third, key_id="fake-k1"
    )
    res_imp = verify_plugin_signature(
        official_manifest,
        sig_impersonate,
        trusted_publishers={"yoao-official": {pub_official_b64u}},
    )
    assert res_imp.status == "blocked"
    assert res_imp.block_reason == "publisher_impersonation"

    res_missing = verify_plugin_signature(manifest, None)
    assert res_missing.status == "blocked"
    assert res_missing.block_reason == "missing_signature"

    res_revoked = verify_plugin_signature(
        manifest, sig_third, revoked_key_fingerprints={fp_third}
    )
    assert res_revoked.status == "blocked"
    assert res_revoked.block_reason == "key_revoked"

    tampered = _workbench_manifest_dict()
    tampered["ui"]["panels"][0]["sandbox"]["allowed_actions"].append("seek_frame")
    res_tampered = verify_plugin_signature(tampered, sig_third)
    assert res_tampered.status == "blocked"
    assert res_tampered.block_reason == "payload_mismatch"

    inf_manifest = _inference_webview_manifest_dict("uv_venv")
    uv_art = UvVenvArtifactBindingV1(
        source_tree_sha256="b" * 64, lockfile_sha256="c" * 64
    )
    sig_inf = sign_plugin_manifest(
        inf_manifest,
        private_key=priv_third,
        key_id="inf-k1",
        backend_artifact=uv_art,
    )
    res_inf_ok = verify_plugin_signature(inf_manifest, sig_inf, backend_artifact=uv_art)
    assert res_inf_ok.status == "unverified_confirmable"
    res_inf_swapped = verify_plugin_signature(
        inf_manifest,
        sig_inf,
        backend_artifact=UvVenvArtifactBindingV1(
            source_tree_sha256="d" * 64, lockfile_sha256="c" * 64
        ),
    )
    assert res_inf_swapped.status == "blocked"
    assert res_inf_swapped.block_reason == "payload_mismatch"

    oci_art = ContainerArtifactBindingV1(
        image_digest="ghcr.io/yoao/frame-lens@sha256:" + "e" * 64
    )
    sig_oci = sign_plugin_manifest(
        inf_manifest, private_key=priv_third, key_id="oci-k1", backend_artifact=oci_art
    )
    assert (
        verify_plugin_signature(inf_manifest, sig_oci, backend_artifact=oci_art).status
        == "unverified_confirmable"
    )


def test_sandbox_ui_tree_validation() -> None:
    tree = validate_sandbox_ui_tree(
        {
            "protocol": PLUGIN_UI_SANDBOX_UI_PROTOCOL,
            "root": {
                "type": "stack",
                "direction": "vertical",
                "children": [
                    {
                        "type": "diff_text",
                        "segments": [
                            {"kind": "equal", "text": "5"},
                            {
                                "kind": "replace",
                                "text": "O",
                                "replacement": "0",
                                "accepted": True,
                                "event_id": "hunk:1",
                            },
                            {"kind": "equal", "text": "0g"},
                        ],
                    }
                ],
            },
            "host_actions": [
                {
                    "id": "focus-1",
                    "label": "定位标注",
                    "action_ref": "act_1",
                    "style": "primary",
                }
            ],
        }
    )
    assert tree["host_actions"][0]["action_ref"] == "act_1"

    with pytest.raises(ValueError, match="unsupported sandbox node type"):
        validate_sandbox_ui_tree(
            {
                "protocol": PLUGIN_UI_SANDBOX_UI_PROTOCOL,
                "root": {"type": "script", "content": "alert(1)"},
            }
        )
