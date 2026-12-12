import hashlib
import io
import zipfile
from uuid import uuid4

import pytest
from sqlalchemy import select

from app.db.models.dataset import DatasetItem
from app.db.models.task import Task
from app.services import assets_source
from app.services.dataset import DatasetService
from app.services.storage import storage_service
from tests.factory import create_project
from tests.fakes.managed_creation_storage import CreationStorage


@pytest.mark.parametrize("method", ["direct", "zip", "scan"])
async def test_point_cloud_ingest_publishes_bound_originals(
    method, httpx_client, db_session, super_admin, monkeypatch
):
    actor, token = super_admin
    storage = CreationStorage()
    monkeypatch.setattr(storage_service, "client", storage)
    monkeypatch.setattr(assets_source, "_managed_client", lambda _: storage)
    dataset = await DatasetService(db_session).create(
        "Cloud ingest", "", "lidar", actor.id
    )
    project = await create_project(db_session, owner_id=actor.id)
    dataset_path = f"/api/v1/datasets/{dataset.id}/items"
    headers = {"Authorization": f"Bearer {token}"}
    objects = {
        "frame.PCD": b"pcd payload",
        "frame.LAS": b"las payload",
        "frame.LaZ": b"laz payload",
    }
    if method == "direct":
        for name, data in objects.items():
            response = await httpx_client.post(
                f"{dataset_path}/upload-init",
                headers=headers,
                json={"file_name": name, "content_type": "application/octet-stream"},
            )
            assert response.status_code == 200, response.text
            storage.objects[storage.presigned[-1][1]["Key"]] = data
            response = await httpx_client.post(
                f"{dataset_path}/upload-complete/{response.json()['item_id']}",
                headers=headers,
            )
            assert response.status_code == 200, response.text
    elif method == "zip":
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as zipped:
            for name, data in objects.items():
                zipped.writestr(f"lidar/{name}", data)
        response = await httpx_client.post(
            f"{dataset_path}/upload-zip",
            headers=headers,
            files={"file": ("clouds.zip", archive.getvalue(), "application/zip")},
        )
        assert response.status_code == 200, response.text
        assert response.json()["added"] == len(objects)
    else:
        for name, data in objects.items():
            storage.objects[f"{dataset.name}/{name}"] = data
        response = await httpx_client.post(f"{dataset_path}/scan", headers=headers)
        assert response.status_code == 200, response.text
        assert response.json()["new_items"] == len(objects)

    items = list(
        await db_session.scalars(
            select(DatasetItem).where(DatasetItem.dataset_id == dataset.id)
        )
    )
    assert {item.file_name.rsplit("/", 1)[-1] for item in items} == objects.keys()
    for item in items:
        data = objects[item.file_name.rsplit("/", 1)[-1]]
        task = Task(
            project_id=project.id,
            display_id=f"T-{uuid4().hex[:16]}",
            dataset_item_id=item.id,
            file_name=item.file_name,
            file_path=item.file_path,
            file_type="point_cloud",
            status="pending",
        )
        db_session.add(task)
        await db_session.flush()
        response = await httpx_client.get(
            f"/api/v1/files/tasks/{task.id}/original-identity", headers=headers
        )
        assert response.status_code == 200, response.text
        identity = response.json()
        assert identity["owner_kind"] == "dataset_asset"
        assert identity["media_type"] == "point_cloud"
        assert identity["size_bytes"] == len(data)
        assert identity["sha256"] == hashlib.sha256(data).hexdigest()

    response = await httpx_client.get(
        identity["download_path"].partition("?")[0],
        headers=headers,
        params={"content_id": uuid4(), "sha256": identity["sha256"]},
    )
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "content_binding_changed"
