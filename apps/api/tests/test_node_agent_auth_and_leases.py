from __future__ import annotations

from pathlib import Path
from uuid import UUID

import pytest
from fastapi import HTTPException

from app.config import Settings, settings
from app.schemas.training_run import ExecutorFence, ExecutorHeartbeat
from app.services import training_previews, training_runs
from app.services.training_datasets import bind_training_authority
from app.services.training_lease_tokens import (
    LeaseTokenError,
    candidate_versioned_lease_tokens,
    issue_versioned_lease_token,
    verify_versioned_lease_token,
)
from tests.test_training_previews import claim_body as preview_claim_body
from tests.test_training_previews import preview as seed_preview
from tests.test_training_runs import (
    create_run,
    executor_claim,
    ready_dataset,
    training_config as training_config,
)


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


async def test_training_claim_replay_and_key_rotation_against_real_db(
    db_session,
    httpx_client,
    super_admin,
    training_config,
    monkeypatch,
) -> None:
    key_v1 = "v1:" + "a" * 40
    key_v2 = "v2:" + "b" * 40
    monkeypatch.setattr(settings, "training_lease_signing_key", key_v1)
    monkeypatch.setattr(settings, "training_lease_signing_key_file", "")

    user, token = super_admin
    project, dataset = await ready_dataset(db_session, user)
    await create_run(httpx_client, token, project, dataset)

    authority = bind_training_authority(db_session)
    req = executor_claim()
    first = await training_runs.claim(db_session, req, training_authority=authority)
    assert first is not None
    assert first["lease_token"].startswith("v1.")

    attempt_row = await training_runs.data.get_attempt(
        db_session, UUID(str(first["attempt_id"]))
    )
    lease_row = await training_runs.data.get_lease(db_session, req.resource_id)
    assert attempt_row is not None
    assert lease_row is not None
    assert attempt_row.lease_fence_epoch == 1
    assert lease_row.fence_epoch == 1

    replayed = await training_runs.claim(db_session, req, training_authority=authority)
    assert replayed is not None
    assert replayed["lease_token"] == first["lease_token"]

    monkeypatch.setattr(settings, "training_lease_signing_key", f"{key_v2},{key_v1}")
    replayed_during_rotation = await training_runs.claim(
        db_session, req, training_authority=authority
    )
    assert replayed_during_rotation is not None
    assert replayed_during_rotation["lease_token"] == first["lease_token"]

    hb = await training_runs.heartbeat(
        db_session,
        UUID(str(first["attempt_id"])),
        ExecutorHeartbeat(
            executor_id=req.executor_id,
            boot_id=req.boot_id,
            lease_token=first["lease_token"],
        ),
        training_authority=authority,
    )
    assert hb["stop"] is False

    monkeypatch.setattr(settings, "training_lease_signing_key", key_v2)
    with pytest.raises(HTTPException) as exc_info:
        await training_runs.claim(db_session, req, training_authority=authority)
    assert exc_info.value.status_code == 409


async def test_preview_claim_replay_and_key_rotation_against_real_db(
    db_session,
    httpx_client,
    super_admin,
    training_config,
    monkeypatch,
) -> None:
    prev_v1 = "p1:" + "c" * 40
    prev_v2 = "p2:" + "d" * 40
    monkeypatch.setattr(settings, "training_preview_lease_signing_key", prev_v1)
    monkeypatch.setattr(settings, "training_preview_lease_signing_key_file", "")

    row, _, _, _ = await seed_preview(db_session, httpx_client, super_admin)
    authority = bind_training_authority(db_session)
    req = preview_claim_body()

    first = await training_previews.claim(db_session, req, training_authority=authority)
    assert first is not None
    assert str(first["preview_id"]) == str(row.id)
    assert first["lease_token"].startswith("p1.")

    preview_row = await training_previews.data.executor_preview(db_session, row.id)
    lease_row = await training_previews.data.get_lease(db_session, req.resource_id)
    assert preview_row is not None
    assert lease_row is not None
    assert preview_row.lease_fence_epoch == 1
    assert lease_row.fence_epoch == 1

    replayed = await training_previews.claim(
        db_session, req, training_authority=authority
    )
    assert replayed is not None
    assert replayed["lease_token"] == first["lease_token"]

    monkeypatch.setattr(
        settings, "training_preview_lease_signing_key", f"{prev_v2},{prev_v1}"
    )
    replayed_during_rotation = await training_previews.claim(
        db_session, req, training_authority=authority
    )
    assert replayed_during_rotation is not None
    assert replayed_during_rotation["lease_token"] == first["lease_token"]

    hb = await training_previews.heartbeat(
        db_session,
        row.id,
        ExecutorFence(
            executor_id=req.executor_id,
            boot_id=req.boot_id,
            lease_token=first["lease_token"],
        ),
        training_authority=authority,
    )
    assert hb["stop"] is False

    monkeypatch.setattr(settings, "training_preview_lease_signing_key", prev_v2)
    with pytest.raises(HTTPException) as exc_info:
        await training_previews.claim(db_session, req, training_authority=authority)
    assert exc_info.value.status_code == 409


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
