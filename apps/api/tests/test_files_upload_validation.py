from __future__ import annotations

from types import SimpleNamespace
import uuid

from fastapi import HTTPException
import pytest

from app.api.v1.files import UploadInitRequest, _infer_file_type, upload_init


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
async def test_direct_upload_init_rejects_video():
    req = UploadInitRequest(
        project_id=uuid.uuid4(),
        file_name="clip.mp4",
        content_type="video/mp4",
    )
    with pytest.raises(HTTPException) as exc_info:
        await upload_init(
            data=req,
            request=SimpleNamespace(),
            db=SimpleNamespace(),
            current_user=SimpleNamespace(),
        )
    assert exc_info.value.status_code == 422
    assert exc_info.value.detail["code"] == "video_direct_upload_unsupported"
