from __future__ import annotations

from uuid import UUID

import pytest
from app.api.v1.training_runs import executor_auth, preview_executor_auth
from app.schemas.training_run import ExecutorFence, ExecutorHeartbeat
from app.services import training_previews, training_runs
from app.services.training_datasets import bind_training_authority
from fastapi import HTTPException
from yoao.contracts.inference.master_key import generate_master_key

from tests.test_training_previews import claim_body as preview_claim_body
from tests.test_training_previews import preview as seed_preview
from tests.test_training_runs import (
    PREVIEW_TOKEN,
    TOKEN,
    create_run,
    executor_claim,
    ready_dataset,
)
from tests.test_training_runs import (
    training_config as training_config,
)


async def test_execution_slots_cannot_authorize_another_purpose(training_config):
    assert (await executor_auth(TOKEN)).purpose == "training"
    assert (await preview_executor_auth(PREVIEW_TOKEN)).purpose == "preview"
    for auth, token in (
        (executor_auth, PREVIEW_TOKEN),
        (preview_executor_auth, TOKEN),
        (executor_auth, "unscoped-" + "s" * 40),
    ):
        with pytest.raises(HTTPException) as denied:
            await auth(token)
        assert denied.value.status_code == 403


async def test_training_claim_replay_requires_original_root(
    db_session,
    httpx_client,
    super_admin,
    training_config,
    monkeypatch,
) -> None:
    user, token = super_admin
    project, dataset = await ready_dataset(db_session, user)
    await create_run(httpx_client, token, project, dataset)

    authority = bind_training_authority(db_session)
    req = executor_claim()
    first = await training_runs.claim(db_session, req, training_authority=authority)
    assert first is not None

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

    monkeypatch.setenv("YOAO_MASTER_KEY", generate_master_key())
    with pytest.raises(HTTPException) as exc_info:
        await training_runs.claim(db_session, req, training_authority=authority)
    assert exc_info.value.status_code == 409


async def test_preview_claim_replay_requires_original_root(
    db_session,
    httpx_client,
    super_admin,
    training_config,
    monkeypatch,
) -> None:
    row, _, _, _ = await seed_preview(db_session, httpx_client, super_admin)
    authority = bind_training_authority(db_session)
    req = preview_claim_body()

    first = await training_previews.claim(db_session, req, training_authority=authority)
    assert first is not None
    assert str(first["preview_id"]) == str(row.id)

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

    monkeypatch.setenv("YOAO_MASTER_KEY", generate_master_key())
    with pytest.raises(HTTPException) as exc_info:
        await training_previews.claim(db_session, req, training_authority=authority)
    assert exc_info.value.status_code == 409


def test_lease_domain_and_epoch_are_part_of_the_signed_proof():
    from types import SimpleNamespace

    row = SimpleNamespace(id=UUID(int=1), resource_id="node/cpu-0", lease_fence_epoch=3)
    claim_id = UUID(int=2)
    training = training_runs.claim_token(row, claim_id)
    preview = training_previews.token_for(row, claim_id)
    assert training != preview
    assert training_runs.claim_token(row, claim_id, fence_epoch=4) != training
    assert training_previews.token_for(row, claim_id, fence_epoch=4) != preview
