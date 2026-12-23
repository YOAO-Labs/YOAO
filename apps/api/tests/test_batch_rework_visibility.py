"""Batch rework visibility for annotators and reviewers during partial-task rejection."""

from __future__ import annotations

import uuid

import pytest

from app.core.security import create_access_token
from tests.factory import (
    create_batch,
    create_membership,
    create_project,
    create_task,
    create_user,
)


@pytest.mark.asyncio
async def test_individual_return_shows_as_rework_in_annotators_batch(
    httpx_client, db_session, super_admin, reviewer, annotator
):
    owner, _ = super_admin
    worker, worker_token = annotator
    inspector, inspector_token = reviewer
    project = await create_project(db_session, owner_id=owner.id)
    for user, role in ((worker, "annotator"), (inspector, "reviewer")):
        await create_membership(
            db_session,
            project_id=project.id,
            user_id=user.id,
            role=role,
            assigned_by=owner.id,
        )
    batch = await create_batch(db_session, project_id=project.id, status="annotating")
    batch.annotator_id = worker.id
    batch.reviewer_id = inspector.id
    task = await create_task(db_session, project_id=project.id, status="review")
    task.batch_id = batch.id
    task.assignee_id = worker.id
    task.annotation_contributor_ids = [str(worker.id)]
    task.review_contributor_ids = [str(worker.id)]
    task.review_submitter_id = worker.id
    task.review_round_id = uuid.uuid4()
    other = await create_task(db_session, project_id=project.id, status="in_progress")
    other.batch_id = batch.id
    batch.total_tasks = 2
    batch.review_tasks = 1
    await db_session.commit()

    review_headers = {"Authorization": f"Bearer {inspector_token}"}
    claim = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/review/claim", headers=review_headers
    )
    assert claim.status_code == 200, claim.text
    assert claim.json()["is_self"] and claim.json()["task_id"] == str(task.id)
    decision = await httpx_client.post(
        f"/api/v1/tasks/{task.id}/review/reject",
        headers=review_headers,
        json={"reason_type": "wrong_label", "reason": "Check the vehicle class"},
    )
    assert decision.status_code == 200, decision.text
    result = await httpx_client.get(
        "/api/v1/dashboard/annotator/batches",
        headers={"Authorization": f"Bearer {worker_token}"},
    )
    assert result.status_code == 200, result.text
    row = next(
        item for item in result.json()["items"] if item["batch_id"] == str(batch.id)
    )
    assert (row["rejected_tasks"], row["in_progress_tasks"], row["review_tasks"]) == (
        1,
        1,
        0,
    )


@pytest.mark.asyncio
async def test_assignee_can_resume_rejected_task_while_peers_remain_in_review(
    db_session, httpx_client, annotator, reviewer, super_admin
):
    assignee, token = annotator
    review_user, review_token = reviewer
    admin, _ = super_admin
    project = await create_project(db_session, owner_id=admin.id)
    for user, role in ((assignee, "annotator"), (review_user, "reviewer")):
        await create_membership(
            db_session, project_id=project.id, user_id=user.id, role=role
        )
    batch = await create_batch(db_session, project_id=project.id, status="reviewing")
    batch.annotator_id, batch.reviewer_id = assignee.id, review_user.id
    rejected = await create_task(db_session, project_id=project.id, status="rejected")
    peer = await create_task(db_session, project_id=project.id, status="review")
    for task in (rejected, peer):
        task.batch_id, task.assignee_id, task.reviewer_id = (
            batch.id,
            assignee.id,
            review_user.id,
        )
    await db_session.flush()
    await db_session.refresh(rejected)
    await db_session.refresh(peer)
    auth = {"Authorization": f"Bearer {token}"}
    route = f"/api/v1/tasks?project_id={project.id}&batch_id={batch.id}"
    listed = await httpx_client.get(route, headers=auth)
    assert listed.status_code == 200, listed.text
    assert [row["id"] for row in listed.json()["items"]] == [str(rejected.id)]
    assert (
        await httpx_client.get(f"/api/v1/tasks/{rejected.id}", headers=auth)
    ).status_code == 200
    assert (
        await httpx_client.get(f"/api/v1/tasks/{peer.id}", headers=auth)
    ).status_code == 404
    resumed = await httpx_client.post(
        f"/api/v1/tasks/{rejected.id}/accept-rejection", headers=auth
    )
    assert resumed.status_code == 200, resumed.text
    await db_session.refresh(rejected)
    assert (
        await httpx_client.get(f"/api/v1/tasks/{rejected.id}", headers=auth)
    ).status_code == 200
    review_list = await httpx_client.get(
        route, headers={"Authorization": f"Bearer {review_token}"}
    )
    assert len(review_list.json()["items"]) == 2
    await db_session.refresh(batch)
    assert batch.status == "reviewing"

    outsider = await create_user(
        db_session, "employee", "rework-outsider@test.local", "Outsider"
    )
    await create_membership(
        db_session, project_id=project.id, user_id=outsider.id, role="annotator"
    )
    await db_session.flush()

    other_auth = {
        "Authorization": f"Bearer {create_access_token(subject=str(outsider.id), role=outsider.role)}"
    }
    assert (await httpx_client.get(route, headers=other_auth)).json()["items"] == []
    assert (
        await httpx_client.get(f"/api/v1/tasks/{rejected.id}", headers=other_auth)
    ).status_code == 404
