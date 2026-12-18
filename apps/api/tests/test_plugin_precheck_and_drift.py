from __future__ import annotations

from uuid import uuid4

import pytest

from app.services.plugin_precheck_token import (
    PrecheckTokenError,
    classify_plugin_capability_change,
    compute_capability_digest,
    issue_precheck_observation_token,
    verify_precheck_observation_token,
)
from yoao_inference.plugin_credential_crypto import plugin_token_sha256


def test_precheck_observation_token_binds_actor_endpoint_boot_policy_and_capabilities() -> (
    None
):
    actor_id = uuid4()
    token_plaintext = "direct-plugin-high-entropy-token-0123456789"
    token_sha = plugin_token_sha256(token_plaintext)
    digest = compute_capability_digest(
        device="cpu",
        models=[{"id": "yolo11n", "task": "detect"}],
        pools={"default": {"cap": 1}},
        managed_model_compatibility=[
            {"framework": "ultralytics", "format": "pt", "runtime_device": "cpu"}
        ],
        managed_evaluation_supported=True,
        asset_manifest_sha256="a" * 64,
    )
    obs_token, expires_at = issue_precheck_observation_token(
        actor_id=actor_id,
        project_id=None,
        normalized_url="https://192.168.1.50:8443",
        auth_token_sha256=token_sha,
        policy_revision="rev-10",
        plugin_id="yoao.yolo",
        plugin_version="1.2.0",
        boot_id="boot-abc",
        capability_digest=digest,
        now=1000,
        ttl_seconds=120,
    )
    assert token_plaintext not in obs_token
    assert expires_at == 1120

    claims = verify_precheck_observation_token(
        obs_token,
        actor_id=actor_id,
        project_id=None,
        normalized_url="https://192.168.1.50:8443/",
        auth_token_sha256=token_sha,
        policy_revision="rev-10",
        plugin_id="yoao.yolo",
        plugin_version="1.2.0",
        boot_id="boot-abc",
        capability_digest=digest,
        now=1050,
    )
    assert claims.boot_id == "boot-abc"

    for label, override in (
        ("actor_id", {"actor_id": uuid4()}),
        ("normalized_url", {"normalized_url": "https://192.168.1.51:8443"}),
        ("boot_id", {"boot_id": "boot-restarted"}),
        ("policy_revision", {"policy_revision": "rev-11"}),
        ("capability_digest", {"capability_digest": "f" * 64}),
        ("auth_token_sha256", {"auth_token_sha256": "0" * 64}),
        ("project_id", {"project_id": uuid4()}),
    ):
        kwargs = {
            "actor_id": actor_id,
            "project_id": None,
            "normalized_url": "https://192.168.1.50:8443",
            "auth_token_sha256": token_sha,
            "policy_revision": "rev-10",
            "plugin_id": "yoao.yolo",
            "plugin_version": "1.2.0",
            "boot_id": "boot-abc",
            "capability_digest": digest,
            "now": 1050,
            **override,
        }
        with pytest.raises(PrecheckTokenError) as exc_info:
            verify_precheck_observation_token(obs_token, **kwargs)
        assert label in exc_info.value.diff

    with pytest.raises(PrecheckTokenError) as expired_exc:
        verify_precheck_observation_token(
            obs_token,
            actor_id=actor_id,
            project_id=None,
            normalized_url="https://192.168.1.50:8443",
            auth_token_sha256=token_sha,
            policy_revision="rev-10",
            plugin_id="yoao.yolo",
            plugin_version="1.2.0",
            boot_id="boot-abc",
            capability_digest=digest,
            now=1200,
        )
    assert expired_exc.value.diff.get("expired") is True

    with pytest.raises(PrecheckTokenError, match="signature"):
        verify_precheck_observation_token(
            obs_token[:-4] + "XXXX",
            actor_id=actor_id,
            project_id=None,
            normalized_url="https://192.168.1.50:8443",
            auth_token_sha256=token_sha,
            policy_revision="rev-10",
            plugin_id="yoao.yolo",
            plugin_version="1.2.0",
            boot_id="boot-abc",
            capability_digest=digest,
            now=1050,
        )


def test_capability_change_classification_separates_display_revalidation_and_new_installation() -> (
    None
):
    base = {
        "plugin_id": "yoao.yolo",
        "version": "1.0.0",
        "display_name": "YOLO",
        "description": "Fast detector",
        "models": [{"id": "yolo11n", "class_order": ["person", "car"]}],
        "pools": {"default": {"cap": 1}},
        "resource": {"device": "cuda"},
        "artifact": {"image": "ghcr.io/yoao/yolo@sha256:" + "a" * 64},
    }
    assert classify_plugin_capability_change(base, dict(base)) == ("unchanged", [])

    display_only = {**base, "display_name": "YOLO Detector", "description": "Updated"}
    kind, fields = classify_plugin_capability_change(base, display_only)
    assert kind == "display_only"
    assert set(fields) == {"display_name", "description"}

    reval_models = {
        **base,
        "models": [{"id": "yolo11n", "class_order": ["car", "person"]}],
    }
    kind, fields = classify_plugin_capability_change(base, reval_models)
    assert kind == "revalidation_required"
    assert "models" in fields

    reval_pools = {**base, "pools": {"default": {"cap": 2}}}
    kind, fields = classify_plugin_capability_change(base, reval_pools)
    assert kind == "revalidation_required"
    assert "pools" in fields

    artifact_changed = {
        **base,
        "artifact": {"image": "ghcr.io/yoao/yolo@sha256:" + "b" * 64},
    }
    kind, fields = classify_plugin_capability_change(base, artifact_changed)
    assert kind == "new_installation_required"
    assert "artifact" in fields
