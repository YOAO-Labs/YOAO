from contextlib import contextmanager
from hashlib import sha256
from io import BytesIO
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from yoao.contracts.training.dataset import INSTANCE_RLE_CONTRACT
from yoao_storage_gateway.saved_io import SavedIOError

from app.services import (
    training_dataset_storage,
    training_preview_data,
    training_preview_storage,
    training_remote_channel as channel,
    training_run_storage,
    training_saved_io,
    training_storage_io,
)


@pytest.fixture
def registered(monkeypatch):
    target = SimpleNamespace(
        location_id=uuid4(),
        config_revision=1,
        bucket="training",
        key_prefix=training_dataset_storage.MANAGED_NAMESPACE,
        endpoint_url="https://store.example.test",
        is_registered=True,
    )
    permissions = {}

    async def admit(db, location_id, purpose, invoke, *args, on_acquired, **kwargs):
        permit = SimpleNamespace(id=uuid4())
        permissions[str(permit.id)] = purpose
        await on_acquired(permit)
        return invoke(*args)

    monkeypatch.setattr(training_storage_io.storage_access, "run", admit)
    monkeypatch.setattr(training_storage_io, "prepare", AsyncMock(return_value=target))
    monkeypatch.setattr(
        training_storage_io.artifact_reads, "resolve", AsyncMock(return_value=None)
    )
    return target, permissions


@pytest.mark.asyncio
async def test_registered_preview_lost_upload_reply_requires_a_verified_receipt(
    tmp_path, monkeypatch, registered
):
    target, permissions = registered
    db = SimpleNamespace(commit=AsyncMock())
    preview = SimpleNamespace(
        id=uuid4(),
        project_id=uuid4(),
        boot_id=uuid4(),
        status="running",
        resource_id="remote/preview:cpu",
        executor_id="preview-cpu",
        lease_fence_epoch=2,
    )
    preview.storage_ref = training_dataset_storage.make_ref(
        target,
        2,
        training_preview_storage.prefix_for(preview.project_id, preview.id),
        purpose="training-preview",
    )
    lease = SimpleNamespace(
        preview_id=preview.id,
        fence_epoch=2,
        boot_id=preview.boot_id,
        executor_id=preview.executor_id,
    )
    monkeypatch.setattr(
        training_preview_data, "executor_preview", AsyncMock(return_value=preview)
    )
    monkeypatch.setattr(
        training_preview_data, "get_preview", AsyncMock(return_value=preview)
    )
    monkeypatch.setattr(
        training_preview_data, "get_lease", AsyncMock(return_value=lease)
    )
    store = channel.TrainingRemoteChannelStore(tmp_path)
    auth = store.authorize_channel(
        "remote", remote_bind_port=19444, ttl_seconds=900, owner_runner_id="runner-1"
    )
    store.update_forwarder_state(
        "remote",
        owner_runner_id="runner-1",
        channel_epoch=auth["channel_epoch"],
        state="connected",
        forwarder_pid=os.getpid(),
        consumer_probe_ok=True,
        control_path_verified=True,
    )
    payload = b"preview report"
    digest = sha256(payload).hexdigest()
    token, grant, _ = store.issue_grant(
        direction="write",
        purpose="preview",
        node_id="remote",
        resource_id=preview.resource_id,
        project_id=preview.project_id,
        subject_id=preview.id,
        lease_fence_epoch=2,
        owner_purpose="training-preview",
        owner_id=preview.id,
        artifact_name="report.json",
        bucket=target.bucket,
        object_key=preview.storage_ref["prefix"] + "report.json",
        content_sha256=digest,
        size_bytes=len(payload),
    )
    writes = []
    receipt = {}

    class Gateway:
        def upload(self, family, action, subject, body, *, length):
            writes.append(body.read(length))
            raise SavedIOError("source_unavailable", unsettled=True)

        def command(self, family, action, subject):
            assert (family, action) == ("training", "verify_upload")
            assert permissions[subject["permit"]] == "training_channel_upload_commit"
            assert subject["boot"] == str(preview.boot_id)
            assert subject["owner"] == str(preview.id)
            assert subject["member"] == "report.json"
            return receipt

    monkeypatch.setattr(
        training_saved_io,
        "saved_io_client",
        lambda access, **kw: {"write": Gateway()}[access],
    )
    with pytest.raises(channel.TrainingChannelError) as failure:
        await channel.receive_granted_upload_chunk(
            db, grant_token=token, payload=payload, store=store
        )
    assert failure.value.code == "upload_storage_commit_failed"
    assert store.upload_part_path(grant.grant_id).read_bytes() == payload
    with pytest.raises(channel.TrainingChannelError):
        await channel.query_granted_upload_offset(db, grant_token=token, store=store)
    receipt.update(
        sha256=digest, size_bytes=len(payload), etag='"original"', version="one"
    )
    headers = await channel.query_granted_upload_offset(
        db, grant_token=token, store=store
    )
    assert headers["X-YOAO-Upload-Confirmed"] == "true"
    assert headers["Upload-Offset"] == str(len(payload))
    assert not store.upload_part_path(grant.grant_id).exists()
    receipt["sha256"] = "a" * 64
    with pytest.raises(channel.TrainingChannelError):
        await channel.receive_granted_upload_chunk(
            db, grant_token=token, payload=payload, store=store
        )
    lease.boot_id = uuid4()
    with pytest.raises(channel.TrainingChannelError) as stale:
        await channel.query_granted_upload_offset(db, grant_token=token, store=store)
    assert stale.value.code == "stale_preview"
    assert writes == [payload]


@pytest.mark.asyncio
async def test_progressive_checkpoint_recovery_is_bound_to_upload_permit_and_attempt(
    monkeypatch, registered
):
    target, permissions = registered
    run_id, attempt_id, boot_id = uuid4(), uuid4(), uuid4()
    ref = training_dataset_storage.make_ref(
        target,
        2,
        training_run_storage.prefix_for(uuid4(), run_id),
        purpose="training-run",
    )
    owner = training_run_storage.resolve_ref(ref)
    key = owner.key(f"attempts/{attempt_id}/checkpoint-1.pt")
    spec = {"sha256": "c" * 64, "size_bytes": 3}
    checks = []

    def command(family, action, subject):
        checks.append(
            (
                permissions[subject["permit"]],
                action,
                subject["attempt"],
                subject["boot"],
            )
        )
        return {**spec, "etag": '"original"', "version": "one"}

    monkeypatch.setattr(
        training_saved_io,
        "saved_io_client",
        lambda access, **kw: {"write": SimpleNamespace(command=command)}[access],
    )
    await training_storage_io.verify_checkpoint_upload(
        None, owner, key, spec, attempt_id, boot_id=boot_id
    )
    with pytest.raises(ValueError):
        await training_storage_io.verify_checkpoint_upload(
            None, owner, key, spec, uuid4(), boot_id=boot_id
        )
    assert checks == [
        (
            "training_channel_upload_commit",
            "verify_upload",
            str(attempt_id),
            str(boot_id),
        )
    ]


@pytest.mark.asyncio
async def test_registered_sync_signs_image_but_reads_mask_under_its_own_permit(
    monkeypatch, registered
):
    target, permissions = registered
    project_id, dataset_id, task_id = uuid4(), uuid4(), str(uuid4())
    ref = training_dataset_storage.make_ref(
        target, 2, training_dataset_storage.prefix_for(project_id, dataset_id)
    )
    owner = training_dataset_storage.resolve_ref(ref)
    mask = b'{"instances":[]}'
    sample = {
        "task_id": task_id,
        "split": "train",
        "image_path": "images/a.png",
        "label_path": "labels/a.json",
        "sha256": "a" * 64,
        "size_bytes": 20,
        "label_sha256": sha256(mask).hexdigest(),
    }
    dataset = SimpleNamespace(
        id=dataset_id,
        snapshot_digest="s",
        package_sha256="p",
        manifest={**INSTANCE_RLE_CONTRACT, "samples": [sample]},
        snapshot={"samples": [sample]},
    )
    requests = []

    class Gateway:
        def command(self, family, action, subject):
            requests.append((permissions[subject["permit"]], action, subject["member"]))
            return {"url": "https://store.example.test/image"}

        @contextmanager
        def download(self, family, action, subject):
            requests.append((permissions[subject["permit"]], action, subject["member"]))
            with BytesIO(mask) as stream:
                yield SimpleNamespace(read=stream.read, metadata={})

    monkeypatch.setattr(
        training_saved_io,
        "saved_io_client",
        lambda access, **kw: {"read": Gateway()}[access],
    )
    _, sync = await channel.build_dataset_sync_descriptor(
        None,
        run=SimpleNamespace(project_id=project_id),
        attempt=SimpleNamespace(id=uuid4()),
        dataset=dataset,
        owner=owner,
        lease_fence_epoch=1,
        resolution=channel.TrainingTransportResolution("local", "gpu", "colocated"),
    )
    assert sync["members"][0]["label_text"] == mask.decode()
    assert sync["members"][0]["image_url"] == "https://store.example.test/image"
    assert requests == [
        ("training_assignment", "sign_download", f"media:{task_id}"),
        ("training_dataset_mask", "download", f"mask:{task_id}"),
    ]
