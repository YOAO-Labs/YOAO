from __future__ import annotations

import pytest

from app.api.v1.files import _infer_file_type
from tests.factory import create_project


@pytest.mark.parametrize(
    ("content_type", "file_name", "expected"),
    [
        ("image/jpeg", "a.jpg", "image"),
        ("video/mp4", "clip.mp4", "video"),
        ("application/octet-stream", "scan.pcd", "point_cloud"),
        ("application/octet-stream", "mesh.PLY", "point_cloud"),
        ("application/octet-stream", "cloud.las", "point_cloud"),
        ("application/octet-stream", "cloud.laz", "point_cloud"),
        ("application/octet-stream", "frame_000.bin", "point_cloud"),
        ("application/octet-stream", "notes.txt", "other"),
    ],
)
def test_infer_file_type_classifies_point_clouds(
    content_type: str, file_name: str, expected: str
):
    assert _infer_file_type(content_type, file_name) == expected


@pytest.mark.asyncio
async def test_direct_upload_init_rejects_video(httpx_client, db_session, super_admin):
    actor, token = super_admin
    project = await create_project(db_session, owner_id=actor.id)
    await db_session.flush()

    resp = await httpx_client.post(
        "/api/v1/files/upload-init",
        headers={"Authorization": f"Bearer {token}"},
        json={
            "project_id": str(project.id),
            "file_name": "clip.mp4",
            "content_type": "video/mp4",
        },
    )
    assert resp.status_code == 422, resp.text
    assert resp.json()["detail"]["code"] == "video_direct_upload_unsupported"
