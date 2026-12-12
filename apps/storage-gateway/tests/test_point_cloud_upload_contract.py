from uuid import uuid4

import pytest
from pydantic import ValidationError

from yoao_storage_gateway.upload_contract import DatasetUploadIntent


@pytest.mark.parametrize(
    ("file_name", "content_type", "file_type"),
    [
        ("lidar/frame.PCD", "application/octet-stream", "point_cloud"),
        ("lidar/frame.LAS", "application/octet-stream", "point_cloud"),
        ("lidar/frame.LaZ", "application/octet-stream", "point_cloud"),
        ("lidar/frame.pcd", "image/x-photo-cd", "point_cloud"),
        ("lidar/frame.LAZ", "application/octet-stream", "other"),
        ("payload.bin", "application/octet-stream", "other"),
        ("lidar.pcd/frame", "application/octet-stream", "other"),
    ],
)
def test_accepts_point_cloud_and_preexisting_upload_receipts(
    file_name, content_type, file_type
):
    item_id = uuid4()
    intent = DatasetUploadIntent(
        item_id=item_id,
        actor_id=uuid4(),
        dataset_id=uuid4(),
        file_name=file_name,
        file_type=file_type,
        content_type=content_type,
        staging_key=f"dataset-uploads/{item_id}/source",
        publication_id=None,
        file_path=None,
        state="pending",
        result=None,
    )
    assert intent.file_type == file_type


def test_point_cloud_receipt_does_not_accept_unrelated_name():
    item_id = uuid4()
    with pytest.raises(ValidationError):
        DatasetUploadIntent(
            item_id=item_id,
            actor_id=uuid4(),
            dataset_id=uuid4(),
            file_name="frame.pcd.json",
            file_type="point_cloud",
            content_type="application/octet-stream",
            staging_key=f"dataset-uploads/{item_id}/source",
            publication_id=None,
            file_path=None,
            state="pending",
            result=None,
        )
