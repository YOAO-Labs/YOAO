from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.config import Settings, settings
from app.services.training_lease_tokens import (
    LeaseTokenError,
    candidate_versioned_lease_tokens,
    issue_versioned_lease_token,
    verify_versioned_lease_token,
)
from app.services import training_previews, training_runs


def test_training_executor_token_file_resolved_and_mutually_exclusive(
    tmp_path: Path,
) -> None:
    tok_file = tmp_path / "training_executor_token"
    tok_val = "exec-token-" + "a" * 32
    tok_file.write_text(tok_val + "\n", encoding="utf-8")

    resolved = Settings(_env_file=None, training_executor_token_file=str(tok_file))
    assert resolved.training_executor_token == tok_val

    with pytest.raises(ValueError, match="Set only one"):
        Settings(
            _env_file=None,
            training_executor_token=tok_val,
            training_executor_token_file=str(tok_file),
        )


def test_training_and_preview_claim_replay_and_rotation_preserve_resource_and_fence(
    monkeypatch,
) -> None:
    key_v1 = "v1:" + "a" * 40
    key_v2 = "v2:" + "b" * 40
    rotated = f"{key_v2},{key_v1}"
    prev_v1 = "p1:" + "c" * 40
    prev_v2 = "p2:" + "d" * 40
    prev_rotated = f"{prev_v2},{prev_v1}"

    monkeypatch.setattr(settings, "training_lease_signing_key", key_v1)
    monkeypatch.setattr(settings, "training_lease_signing_key_file", "")
    monkeypatch.setattr(settings, "training_preview_lease_signing_key", prev_v1)
    monkeypatch.setattr(settings, "training_preview_lease_signing_key_file", "")
    monkeypatch.setattr(settings, "training_executor_token", "e" * 40)

    attempt_id = uuid4()
    claim_id = uuid4()
    attempt = SimpleNamespace(
        id=attempt_id, resource_id="node-1/GPU-0", lease_fence_epoch=4
    )
    issued = training_runs.claim_token(
        attempt, claim_id, resource_id="node-1/GPU-0", fence_epoch=4
    )
    assert issued.startswith("v1.")
    assert issued == training_runs.claim_token(attempt, claim_id)

    monkeypatch.setattr(settings, "training_lease_signing_key", rotated)
    replay_candidates = training_runs.candidate_claim_tokens(
        attempt, claim_id, resource_id="node-1/GPU-0", fence_epoch=4
    )
    assert issued in replay_candidates
    assert replay_candidates[0].startswith("v2.")

    wrong_slot = training_runs.candidate_claim_tokens(
        attempt, claim_id, resource_id="node-1/GPU-1", fence_epoch=4
    )
    assert issued not in wrong_slot
    stale_fence = training_runs.candidate_claim_tokens(
        attempt, claim_id, resource_id="node-1/GPU-0", fence_epoch=5
    )
    assert issued not in stale_fence

    preview_id = uuid4()
    preview = SimpleNamespace(
        id=preview_id,
        resource_id="augmentation-preview/cpu-0",
        lease_fence_epoch=2,
    )
    p_issued = training_previews.token_for(
        preview,
        claim_id,
        resource_id_override="augmentation-preview/cpu-0",
        fence_epoch=2,
    )
    assert p_issued.startswith("p1.")
    assert p_issued == training_previews.token_for(preview, claim_id)

    monkeypatch.setattr(settings, "training_preview_lease_signing_key", prev_rotated)
    p_candidates = training_previews.candidate_preview_tokens(
        preview,
        claim_id,
        resource_id_override="augmentation-preview/cpu-0",
        fence_epoch=2,
    )
    assert p_issued in p_candidates
    assert issued not in p_candidates


def test_versioned_lease_tokens_reject_cross_domain_and_retired_versions() -> None:
    key_v1 = "v1:" + "a" * 40
    key_v2 = "v2:" + "b" * 40
    rotated = f"{key_v2},{key_v1}"

    tok = issue_versioned_lease_token(
        domain="training",
        resource_id="node-1/GPU-0",
        subject_id="att-1",
        claim_id="claim-1",
        fence_token=3,
        keyring_raw=key_v1,
    )
    assert (
        verify_versioned_lease_token(
            tok,
            domain="training",
            resource_id="node-1/GPU-0",
            subject_id="att-1",
            claim_id="claim-1",
            fence_token=3,
            keyring_raw=rotated,
            allow_previous_versions=True,
        )
        == "v1"
    )
    assert tok in candidate_versioned_lease_tokens(
        domain="training",
        resource_id="node-1/GPU-0",
        subject_id="att-1",
        claim_id="claim-1",
        fence_token=3,
        keyring_raw=rotated,
    )
    with pytest.raises(LeaseTokenError):
        verify_versioned_lease_token(
            tok,
            domain="preview",
            resource_id="node-1/GPU-0",
            subject_id="att-1",
            claim_id="claim-1",
            fence_token=3,
            keyring_raw=rotated,
        )
    with pytest.raises(LeaseTokenError):
        verify_versioned_lease_token(
            tok,
            domain="training",
            resource_id="node-1/GPU-0",
            subject_id="att-1",
            claim_id="claim-1",
            fence_token=3,
            keyring_raw=key_v2,
        )
