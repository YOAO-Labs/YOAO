from __future__ import annotations

import stat
from uuid import uuid4

import pytest

from app.services.node_agent_auth import (
    NodeAgentAuthRegistry,
    NodeAuthError,
    NodePairingError,
    sanitize_child_subprocess_env,
    validate_node_job_submission,
)
from app.services.training_lease_tokens import (
    LeaseTokenError,
    issue_versioned_lease_token,
    verify_versioned_lease_token,
)


def test_local_provisioning_and_remote_onetime_tls_pairing(tmp_path) -> None:
    reg = NodeAgentAuthRegistry()
    local_dir = tmp_path / "node-local"
    files = reg.provision_local_node(
        deployment_id="dep-1",
        node_id="local-a",
        purposes=("deploy", "training", "preview"),
        allowed_slots=("local-a/GPU-0", "local-a/cpu-0"),
        private_dir=local_dir,
    )
    assert stat.S_IMODE(local_dir.stat().st_mode) == 0o700
    tokens = {}
    for purpose, path in files.items():
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
        tokens[purpose] = path.read_text(encoding="utf-8").strip()
    assert len(set(tokens.values())) == 3

    auth_train = reg.authenticate(
        tokens["training"],
        deployment_id="dep-1",
        node_id="local-a",
        purpose="training",
        slot_id="local-a/GPU-0",
    )
    assert auth_train.node_id == "local-a"

    with pytest.raises(NodeAuthError, match="purpose"):
        reg.authenticate(
            tokens["training"],
            deployment_id="dep-1",
            node_id="local-a",
            purpose="deploy",
        )
    with pytest.raises(NodeAuthError, match="deployment/node"):
        reg.authenticate(
            tokens["training"],
            deployment_id="dep-1",
            node_id="other-node",
            purpose="training",
        )
    with pytest.raises(NodeAuthError, match="allowed_slots"):
        reg.authenticate(
            tokens["training"],
            deployment_id="dep-1",
            node_id="local-a",
            purpose="training",
            slot_id="local-a/GPU-99",
        )

    code = reg.issue_pairing_code(
        deployment_id="dep-1",
        node_id="remote-b",
        purposes=("deploy", "training"),
        allowed_slots=("remote-b/GPU-0",),
        now=1000,
        ttl_seconds=60,
    )
    with pytest.raises(NodePairingError, match="TLS"):
        reg.redeem_pairing_code(
            code,
            deployment_id="dep-1",
            node_id="remote-b",
            tls_verified=False,
            now=1010,
        )
    with pytest.raises(NodePairingError, match="expired"):
        reg.redeem_pairing_code(
            code, deployment_id="dep-1", node_id="remote-b", tls_verified=True, now=1200
        )
    issued = reg.redeem_pairing_code(
        code, deployment_id="dep-1", node_id="remote-b", tls_verified=True, now=1020
    )
    assert set(issued.keys()) == {"deploy", "training"}
    with pytest.raises(NodePairingError, match="already been used"):
        reg.redeem_pairing_code(
            code, deployment_id="dep-1", node_id="remote-b", tls_verified=True, now=1025
        )


def test_rotation_revocation_migration_window_job_validation_and_child_env_scrubbing() -> (
    None
):
    reg = NodeAgentAuthRegistry()
    code = reg.issue_pairing_code(
        deployment_id="dep-1",
        node_id="node-1",
        purposes=("training",),
        allowed_slots=("node-1/GPU-0",),
        now=100,
    )
    old_token = reg.redeem_pairing_code(
        code, deployment_id="dep-1", node_id="node-1", now=110
    )["training"]
    new_token = reg.rotate_purpose(
        deployment_id="dep-1",
        node_id="node-1",
        purpose="training",
        allowed_slots=("node-1/GPU-0",),
    )

    with pytest.raises(NodeAuthError, match="in-flight"):
        reg.authenticate(
            old_token,
            deployment_id="dep-1",
            node_id="node-1",
            purpose="training",
            slot_id="node-1/GPU-0",
            is_new_claim=True,
            bound_job_exists=False,
        )
    inflight_ok = reg.authenticate(
        old_token,
        deployment_id="dep-1",
        node_id="node-1",
        purpose="training",
        slot_id="node-1/GPU-0",
        is_new_claim=False,
        bound_job_exists=True,
    )
    assert inflight_ok.inflight_only is True

    new_ok = reg.authenticate(
        new_token,
        deployment_id="dep-1",
        node_id="node-1",
        purpose="training",
        slot_id="node-1/GPU-0",
        is_new_claim=True,
    )
    assert new_ok.version == 2

    reg.revoke_purpose(node_id="node-1", purpose="training")
    with pytest.raises(NodeAuthError, match="revoked"):
        reg.authenticate(
            new_token,
            deployment_id="dep-1",
            node_id="node-1",
            purpose="training",
            slot_id="node-1/GPU-0",
        )

    validate_node_job_submission(
        job_node_id="node-1",
        caller_node_id="node-1",
        action="submit_bound_result",
        original_source_tier="third_party",
        submitted_source_tier="third_party",
        actor_authorization_valid=True,
    )
    with pytest.raises(NodeAuthError, match="source_tier"):
        validate_node_job_submission(
            job_node_id="node-1",
            caller_node_id="node-1",
            action="submit_bound_result",
            original_source_tier="third_party",
            submitted_source_tier="official",
            actor_authorization_valid=True,
        )
    with pytest.raises(NodeAuthError, match="action"):
        validate_node_job_submission(
            job_node_id="node-1",
            caller_node_id="node-1",
            action="approve_global_plugin",
            original_source_tier="third_party",
            submitted_source_tier="third_party",
            actor_authorization_valid=True,
        )

    scrubbed = sanitize_child_subprocess_env(
        {
            "PATH": "/usr/bin",
            "CUDA_VISIBLE_DEVICES": "GPU-1",
            "YOAO_NODE_TRAINING_TOKEN": "secret-1",
            "TRAINING_EXECUTOR_TOKEN": "secret-2",
            "SECRET_KEY": "jwt-secret",
            "DATABASE_URL": "postgresql://u:p@h/db",
            "MINIO_SECRET_KEY": "s3-secret",
        }
    )
    assert scrubbed == {"PATH": "/usr/bin", "CUDA_VISIBLE_DEVICES": "GPU-1"}


def test_separated_training_and_preview_lease_tokens_with_rotation_and_fencing() -> (
    None
):
    train_v1 = "v1:train-lease-secret-key-0123456789abcdef"
    train_v2_staged = "v2:train-lease-secret-key-fedcba9876543210," + train_v1
    preview_v1 = "v1:preview-lease-secret-key-0123456789abcd"

    attempt_id = str(uuid4())
    claim_id = str(uuid4())
    t_old = issue_versioned_lease_token(
        domain="training",
        resource_id="node-1/GPU-0",
        subject_id=attempt_id,
        claim_id=claim_id,
        fence_token=7,
        keyring_raw=train_v1,
    )
    assert (
        verify_versioned_lease_token(
            t_old,
            domain="training",
            resource_id="node-1/GPU-0",
            subject_id=attempt_id,
            claim_id=claim_id,
            fence_token=7,
            keyring_raw=train_v2_staged,
            allow_previous_versions=True,
        )
        == "v1"
    )
    with pytest.raises(LeaseTokenError):
        verify_versioned_lease_token(
            t_old,
            domain="training",
            resource_id="node-1/GPU-0",
            subject_id=attempt_id,
            claim_id=claim_id,
            fence_token=8,
            keyring_raw=train_v2_staged,
        )
    with pytest.raises(LeaseTokenError):
        verify_versioned_lease_token(
            t_old,
            domain="preview",
            resource_id="node-1/GPU-0",
            subject_id=attempt_id,
            claim_id=claim_id,
            fence_token=7,
            keyring_raw=preview_v1,
        )
