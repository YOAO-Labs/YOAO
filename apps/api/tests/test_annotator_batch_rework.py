import uuid

import pytest

from tests.factory import create_batch, create_membership, create_project, create_task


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
