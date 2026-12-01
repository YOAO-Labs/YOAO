"""Video collaboration enablement under the fenced native API role."""

from __future__ import annotations

import uuid

import pytest

from app.core.security import create_access_token
from app.db.models.project import Project
from app.db.models.task import Task
from tests.factory import build_tool_bindings, create_user
from tests.identity_e2e_support import (
    committed_db_owner as committed_db_owner,
    e2e_consumer as e2e_consumer,
    fenced_http as fenced_http,
)

pytestmark = pytest.mark.asyncio


@pytest.mark.parametrize("has_unannotated_task", [False, True])
async def test_video_collaboration_public_enablement_is_available_for_empty_video_project(
    committed_db_owner, fenced_http, has_unannotated_task
):
    user = await create_user(
        committed_db_owner,
        "super_admin",
        f"video-owner-{uuid.uuid4()}@test.local",
        "Owner",
    )
    project = Project(
        display_id=f"P-VFS-{uuid.uuid4().hex[:6]}",
        name="Empty video project",
        type_key="video-track",
        type_label="视频 · 时序追踪",
        data_type="video",
        owner_id=user.id,
        tool_bindings=build_tool_bindings(["car"]),
    )
    committed_db_owner.add(project)
    await committed_db_owner.flush()
    task = None
    if has_unannotated_task:
        task = Task(
            project_id=project.id,
            display_id=f"T-VFS-{uuid.uuid4().hex[:6]}",
            file_name="clip.mp4",
            file_path="videos/clip.mp4",
            file_type="video",
            status="pending",
        )
        project.total_tasks = 1
        committed_db_owner.add(task)
    await committed_db_owner.commit()
    token = create_access_token(subject=str(user.id), role=user.role)
    try:
        response = await fenced_http.patch(
            f"/api/v1/projects/{project.id}",
            headers={"Authorization": f"Bearer {token}"},
            json={"video_collaboration": {"enabled": True, "overlap_frames": 10}},
        )

        assert response.status_code == 200, response.text
        assert response.json()["video_collaboration"] == {
            "enabled": True,
            "overlap_frames": 10,
        }
    finally:
        if task is not None:
            await committed_db_owner.delete(task)
            await committed_db_owner.commit()
