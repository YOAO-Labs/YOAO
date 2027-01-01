"""D0c tests: split reachability, per-target presigning, restricted SSH data channel, and grant bindings."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta
import hashlib
import io
import os
from pathlib import Path
import socket
import sys
import threading
import time
from types import SimpleNamespace
import uuid

import boto3
import httpx
import pytest
from urllib.parse import urlsplit

from yoao.contracts.inference.execution import (
    ExecutionProvenance,
    FrozenModelOperation,
    ModelExecutionDispatch,
    ModelExecutionError,
    ModelExecutionObservation,
    ModelExecutionRouteBinding,
    ModelOperationResult,
    ModelTaskResult,
)

from app.api.v1.admin_inference_data_channels import (
    get_data_channel_store,
    get_deploy_job_store,
)
from app.config import settings
from app.main import app
from app.services import jobs_lifecycle_data, plugin_control_access, storage_presigning
from app.services.inference_data_channel import (
    DataChannelAccessError,
    InferenceDataChannelStore,
    TargetAwareModelExecutionPort,
    evaluate_backend_reachability,
    prepare_bound_operation_for_backend,
    read_granted_object_stream,
    rewrite_operation_inputs_for_target,
)
from app.services.plugin_deploy_operations import PluginDeployJobStore

_OPS_DIR = str(Path(__file__).resolve().parents[3] / "scripts/ops")
if _OPS_DIR not in sys.path:
    sys.path.insert(0, _OPS_DIR)
import plugin_data_channel  # noqa: E402


class _FakeS3Body:
    def __init__(self, data: bytes) -> None:
        self._buf = io.BytesIO(data)
        self.closed = False

    def read(self, n: int = -1) -> bytes:
        return self._buf.read(n)

    def close(self) -> None:
        self.closed = True


class _FakeS3Client:
    def __init__(self, objects: dict[tuple[str, str, str | None], bytes]) -> None:
        self._objects = objects
        self.boto = boto3.client(
            "s3",
            endpoint_url="http://minio:9000",
            aws_access_key_id="ak",
            aws_secret_access_key="sk",
            region_name="us-east-1",
        )
        storage_presigning.install(self.boto)

    @property
    def presign_client(self):
        return self.boto

    def generate_presigned_url(
        self, operation: str, *, Params: dict, ExpiresIn: int
    ) -> str:
        return self.boto.generate_presigned_url(
            operation, Params=Params, ExpiresIn=ExpiresIn
        )

    @property
    def meta(self):
        return self.boto.meta

    def get_object(self, *, Bucket: str, Key: str, VersionId: str | None = None):
        if (Bucket, Key, VersionId) in self._objects:
            raw = self._objects[(Bucket, Key, VersionId)]
            actual_ver = VersionId
        elif (Bucket, Key, None) in self._objects:
            raw = self._objects[(Bucket, Key, None)]
            actual_ver = VersionId or "v-current"
        else:
            raise KeyError(f"NoSuchKey: {Bucket}/{Key}@{VersionId}")
        return {
            "Body": _FakeS3Body(raw),
            "VersionId": actual_ver,
            "ETag": f'"{hashlib.md5(raw).hexdigest()}"',
            "ContentType": "image/jpeg",
        }


def test_storage_presigning_target_host_scope_overrides_without_leaking_container_dns(
    monkeypatch,
):
    monkeypatch.setattr(settings, "ml_backend_storage_host", "")
    s3 = boto3.client(
        "s3",
        endpoint_url="http://minio:9000",
        aws_access_key_id="ak",
        aws_secret_access_key="sk",
        region_name="us-east-1",
    )
    storage_presigning.install(s3)

    default_url = storage_presigning.generate_url(
        s3,
        "get_object",
        params={"Bucket": "accepted-inputs", "Key": "obj.jpg", "VersionId": "v1"},
        expires_in=300,
        audience="ml",
    )
    assert urlsplit(default_url).hostname == "minio"

    with storage_presigning.ml_storage_host_scope("192.168.10.1:9000"):
        scoped_url = storage_presigning.generate_url(
            s3,
            "get_object",
            params={"Bucket": "accepted-inputs", "Key": "obj.jpg", "VersionId": "v1"},
            expires_in=300,
            audience="ml",
        )
    parsed = urlsplit(scoped_url)
    assert parsed.netloc == "192.168.10.1:9000"
    assert "versionId=v1" in parsed.query


def _connect(
    store: InferenceDataChannelStore, registry_id: uuid.UUID, record: dict
) -> dict:
    connected = store.update_forwarder_state(
        registry_id,
        owner_runner_id=record["owner_runner_id"],
        channel_epoch=record["channel_epoch"],
        state="connected",
        forwarder_pid=os.getpid(),
        consumer_probe_ok=True,
        consumer_probe_namespace="container"
        if record["execution_mode"] == "container"
        else "host",
    )
    assert connected is not None and connected["state"] == "connected"
    return connected


def test_only_owner_can_report_verified_inference_consumer_in_this_epoch(tmp_path):
    store = InferenceDataChannelStore(tmp_path / "channels")
    registry_id = uuid.uuid4()
    auth = store.authorize_channel(
        registry_id,
        remote_bind_port=18940,
        owner_runner_id="runner-1",
        execution_mode="container",
    )
    report = dict(
        owner_runner_id="runner-1",
        channel_epoch=auth["channel_epoch"],
        state="connected",
        forwarder_pid=os.getpid(),
    )
    assert store.update_forwarder_state(registry_id, **report) is None
    report.update(consumer_probe_ok=True, consumer_probe_namespace="container")
    for change in (
        {"owner_runner_id": None},
        {"owner_runner_id": "runner-2"},
        {"forwarder_pid": None},
        {"consumer_probe_ok": False},
        {"consumer_probe_namespace": None},
        {"consumer_probe_namespace": "host"},
        {"consumer_access_host": "127.0.0.1:8000/admin"},
    ):
        assert store.update_forwarder_state(registry_id, **{**report, **change}) is None
    assert store.get_channel(registry_id)["state"] == "authorized"
    _connect(store, registry_id, auth)
    store.update_forwarder_state(
        registry_id,
        owner_runner_id="runner-1",
        channel_epoch=auth["channel_epoch"],
        state="disconnected",
    )
    assert store.update_forwarder_state(registry_id, **report) is None
    assert store.get_channel(registry_id)["state"] == "disconnected"
    renewed = store.authorize_channel(
        registry_id,
        remote_bind_port=18941,
        owner_runner_id="runner-1",
        execution_mode="container",
    )
    assert store.update_forwarder_state(registry_id, **report) is None
    assert store.get_channel(registry_id)["state"] == "authorized"
    _connect(store, registry_id, renewed)
    assert (
        store.update_forwarder_state(
            registry_id,
            channel_epoch=renewed["channel_epoch"],
            owner_runner_id="runner-1",
            state="connected",
            forwarder_pid=os.getpid(),
        )
        is None
    )
    assert store.get_channel(registry_id)["state"] == "disconnected"


@pytest.mark.parametrize(
    "seconds, expected_state", [(41, "disconnected"), (60, "expired")]
)
def test_inference_lease_fences_existing_and_new_grants(
    tmp_path, monkeypatch, seconds, expected_state
):
    store = InferenceDataChannelStore(tmp_path / "channels")
    registry_id = uuid.uuid4()
    auth = store.authorize_channel(
        registry_id, remote_bind_port=18940, owner_runner_id="runner-1", ttl_seconds=60
    )
    connected = _connect(store, registry_id, auth)
    binding = dict(
        registry_id=registry_id,
        project_id=uuid.uuid4(),
        job_id=uuid.uuid4(),
        task_id="task-1",
        bucket="accepted-inputs",
        object_key="image.jpg",
        object_version="1",
        content_sha256="a" * 64,
    )
    token, grant, _ = store.issue_grant(**binding)
    now = datetime.fromisoformat(connected["last_heartbeat_at"]) + timedelta(seconds=40)
    monkeypatch.setattr("app.services.inference_data_channel._utc_now", lambda: now)
    assert store.authorize_token_read(token) == grant
    if expected_state == "expired":
        _connect(store, registry_id, auth)
    now = datetime.fromisoformat(connected["last_heartbeat_at"]) + timedelta(
        seconds=seconds
    )
    assert store.get_channel(registry_id)["state"] == expected_state
    assert not store.active_grants_for_registry(registry_id)
    with pytest.raises(DataChannelAccessError) as read:
        store.authorize_token_read(token)
    assert read.value.status_code == 403
    with pytest.raises(DataChannelAccessError) as issue:
        store.issue_grant(**binding)
    assert issue.value.status_code == 409
    assert (
        store.update_forwarder_state(
            registry_id,
            channel_epoch=auth["channel_epoch"],
            state="connected",
            owner_runner_id="runner-1",
            forwarder_pid=os.getpid(),
            consumer_probe_ok=True,
            consumer_probe_namespace="host",
        )
        is None
    )


def test_split_reachability_and_bidirectional_vs_channel_vs_blocked_rewriting(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(settings, "ml_backend_storage_host", "")
    store = InferenceDataChannelStore(tmp_path / "channels")
    payload = b"authorized-jpeg-bytes-for-task-1"
    digest = hashlib.sha256(payload).hexdigest()
    fake_s3 = _FakeS3Client(
        {(settings.s3_inputs_bucket, "inputs/t1.jpg", "ver-1"): payload}
    )

    reg_id = uuid.uuid4()
    project_id = uuid.uuid4()
    job_id = uuid.uuid4()
    internal_url = storage_presigning.generate_url(
        fake_s3.boto,
        "get_object",
        params={
            "Bucket": settings.s3_inputs_bucket,
            "Key": "inputs/t1.jpg",
            "VersionId": "ver-1",
        },
        expires_in=300,
        audience="internal",
    )
    assert urlsplit(internal_url).hostname == "minio"

    base_op = FrozenModelOperation(
        request_id=uuid.uuid4(),
        operation="batch_predict",
        task_inputs=({"id": "task-1", "file_path": internal_url},),
        context=None,
        project_id=project_id,
        requested_registry_id=reg_id,
        requested_pool_id=None,
        endpoint_registry_id=None,
        required_instance_id=None,
        route_owner=f"batch:{job_id}:stage:0",
        route_operation="batch_predict",
        correlation={"job_id": str(job_id), "task_id": "task-1", "ordinal": 1},
        input_provenance={
            "accepted_input": {"sha256": digest, "byte_size": len(payload)}
        },
    )

    state, report = evaluate_backend_reachability(
        endpoint_url="http://10.20.30.40:8003",
        platform_to_model_ok=True,
        platform_to_model_detail="HTTP 200",
        channel_doc=None,
        extra_params={"connection_mode": "external_backend"},
        has_ssh_target=False,
    )
    assert state == "return_unreachable"
    assert report.platform_to_model_ok is True
    assert report.model_to_input_ok is False
    assert (
        report.actionable_guidance
        and "ML_BACKEND_STORAGE_HOST" in report.actionable_guidance
    )

    with pytest.raises(ModelExecutionError) as blocked_exc:
        rewrite_operation_inputs_for_target(
            base_op,
            registry_id=reg_id,
            endpoint_url="http://10.20.30.40:8003",
            extra_params={"connection_mode": "external_backend"},
            has_ssh_target=False,
            store=store,
            s3_client=fake_s3,
        )
    assert blocked_exc.value.failure.code == "remote_input_return_path_unavailable"

    store.configure_direct_storage_host(reg_id, target_storage_host="10.20.30.1:9000")
    rewritten_direct = rewrite_operation_inputs_for_target(
        base_op,
        registry_id=reg_id,
        endpoint_url="http://10.20.30.40:8003",
        extra_params=None,
        store=store,
        s3_client=fake_s3,
    )
    direct_path = rewritten_direct.task_inputs[0]["file_path"]
    assert urlsplit(direct_path).netloc == "10.20.30.1:9000"
    assert "versionId=ver-1" in urlsplit(direct_path).query

    store.configure_direct_storage_host(reg_id, target_storage_host=None)
    auth_rec = store.authorize_channel(
        reg_id, remote_bind_port=18940, ttl_seconds=600, owner_runner_id="runner-1"
    )
    assert auth_rec["state"] == "authorized"
    with pytest.raises(ModelExecutionError) as no_fwd_exc:
        rewrite_operation_inputs_for_target(
            base_op,
            registry_id=reg_id,
            endpoint_url="http://10.20.30.40:8003",
            extra_params=None,
            has_ssh_target=True,
            store=store,
            s3_client=fake_s3,
        )
    assert no_fwd_exc.value.failure.code == "remote_input_return_path_unavailable"

    _connect(store, reg_id, auth_rec)
    rewritten_chan = rewrite_operation_inputs_for_target(
        base_op,
        registry_id=reg_id,
        endpoint_url="http://10.20.30.40:8003",
        extra_params=None,
        has_ssh_target=True,
        store=store,
        s3_client=fake_s3,
    )
    chan_url = rewritten_chan.task_inputs[0]["file_path"]
    assert chan_url.startswith("http://127.0.0.1:18940/inference-inputs/")
    token = chan_url.rsplit("/", 1)[-1]

    grant = store.authorize_token_read(token, expected_registry_id=reg_id)
    assert grant.project_id == str(project_id)
    assert grant.job_id == str(job_id)
    assert grant.object_version == "ver-1"
    assert grant.content_sha256 == digest
    total, _ctype, chunks = read_granted_object_stream(grant, s3_client=fake_s3)
    assert total == len(payload)
    assert b"".join(chunks) == payload


@pytest.mark.asyncio
async def test_analysis_image_uses_versioned_target_storage_or_scoped_ssh(
    tmp_path, monkeypatch
):
    from fastapi import HTTPException

    from app.services import inference_data_channel
    from app.services.plugin_image_analysis import _remote_image_url
    from app.services.storage import storage_service

    monkeypatch.delenv("PLUGIN_CONTROL_API_URL", raising=False)
    monkeypatch.setattr(settings, "ml_backend_storage_host", "")
    store = InferenceDataChannelStore(tmp_path / "channels")
    monkeypatch.setattr(
        inference_data_channel, "InferenceDataChannelStore", lambda: store
    )
    plugin = SimpleNamespace(
        id=uuid.uuid4(), url="http://10.0.0.8:8080", extra_params={}
    )
    task, project, lease = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    data = b"verified-image-data"
    identity = {"sha256": hashlib.sha256(data).hexdigest(), "size_bytes": len(data)}
    storage = _FakeS3Client({(settings.s3_inputs_bucket, "image.png", "v3"): data})
    monkeypatch.setattr(storage_service, "client", storage)
    image = SimpleNamespace(
        url=f"http://minio:9000/{settings.s3_inputs_bucket}/image.png?versionId=v3",
        inputs=SimpleNamespace(record=SimpleNamespace(id=lease)),
    )
    with pytest.raises(HTTPException) as denied:
        await _remote_image_url(plugin, image, identity, project, task)
    assert denied.value.detail["error_code"] == "remote_input_return_path_unavailable"

    store.configure_direct_storage_host(plugin.id, target_storage_host="10.0.0.1:9000")
    signed = urlsplit(await _remote_image_url(plugin, image, identity, project, task))
    assert signed.netloc == "10.0.0.1:9000"
    assert "versionId=v3" in signed.query

    store.configure_direct_storage_host(plugin.id, target_storage_host=None)
    channel = store.authorize_channel(
        plugin.id, remote_bind_port=18940, ttl_seconds=600, owner_runner_id="runner"
    )
    _connect(store, plugin.id, channel)
    url = await _remote_image_url(plugin, image, identity, project, task)
    assert url.startswith("http://127.0.0.1:18940/inference-inputs/")
    grant = store.authorize_token_read(
        url.rsplit("/", 1)[1], expected_registry_id=plugin.id
    )
    assert (grant.project_id, grant.task_id, grant.job_id) == (
        str(project),
        str(task),
        str(lease),
    )
    assert (grant.object_version, grant.content_sha256) == ("v3", identity["sha256"])
    assert b"".join(read_granted_object_stream(grant, s3_client=storage)[2]) == data


def test_grant_rejects_unauthorized_cross_target_version_drift_digest_drift_revoked_expired_and_disconnected(
    tmp_path,
):
    store = InferenceDataChannelStore(tmp_path / "channels")
    reg_a = uuid.uuid4()
    reg_b = uuid.uuid4()
    project_id = uuid.uuid4()
    job_id = uuid.uuid4()
    payload = b"immutable-input-content-v1"
    digest = hashlib.sha256(payload).hexdigest()

    auth_a = store.authorize_channel(
        reg_a, remote_bind_port=18941, ttl_seconds=300, owner_runner_id="runner-1"
    )
    with pytest.raises(DataChannelAccessError) as err_no_fwd:
        store.issue_grant(
            registry_id=reg_a,
            project_id=project_id,
            job_id=job_id,
            task_id="t-1",
            bucket=settings.s3_inputs_bucket,
            object_key="k.jpg",
            object_version="v1",
            content_sha256=digest,
            byte_size=len(payload),
            ttl_seconds=120,
        )
    assert err_no_fwd.value.code == "data_channel_not_connected"
    _connect(store, reg_a, auth_a)
    token, grant, _port = store.issue_grant(
        registry_id=reg_a,
        project_id=project_id,
        job_id=job_id,
        task_id="t-1",
        bucket=settings.s3_inputs_bucket,
        object_key="k.jpg",
        object_version="v1",
        content_sha256=digest,
        byte_size=len(payload),
        ttl_seconds=120,
    )

    with pytest.raises(DataChannelAccessError) as err_unauth:
        store.authorize_token_read("unknown_token_1234567890abcdef")
    assert err_unauth.value.code == "grant_unauthorized"

    with pytest.raises(DataChannelAccessError) as err_scope:
        store.authorize_token_read(token, expected_registry_id=reg_b)
    assert err_scope.value.code == "grant_scope_mismatch"

    tampered_s3 = _FakeS3Client(
        {(settings.s3_inputs_bucket, "k.jpg", "v1"): b"tampered-26-bytes-payload!"}
    )
    with pytest.raises(DataChannelAccessError) as err_digest:
        read_granted_object_stream(grant, s3_client=tampered_s3)
    assert err_digest.value.code == "grant_digest_mismatch"

    bad_bucket_grant = store.authorize_token_read(token)
    object.__setattr__(bad_bucket_grant, "bucket", "audit-archive")
    with pytest.raises(DataChannelAccessError) as err_bucket:
        read_granted_object_stream(bad_bucket_grant, s3_client=tampered_s3)
    assert err_bucket.value.code == "grant_bucket_denied"

    assert store.revoke_grant(grant.grant_id) is True
    with pytest.raises(DataChannelAccessError) as err_revoked:
        store.authorize_token_read(token)
    assert err_revoked.value.code == "grant_revoked"

    token_exp, grant_exp, _ = store.issue_grant(
        registry_id=reg_a,
        project_id=project_id,
        job_id=job_id,
        task_id="t-2",
        bucket=settings.s3_inputs_bucket,
        object_key="k.jpg",
        object_version="v1",
        content_sha256=digest,
        byte_size=len(payload),
        ttl_seconds=60,
    )
    grant_path = store._grant_path(grant_exp.token_sha256)
    raw_doc = store._read_json(grant_path)
    assert raw_doc is not None
    raw_doc["expires_at"] = "2020-01-01T00:00:00+00:00"
    store._write_atomic(grant_path, raw_doc)
    with pytest.raises(DataChannelAccessError) as err_expired:
        store.authorize_token_read(token_exp)
    assert err_expired.value.code == "grant_expired"

    token_live, _, _ = store.issue_grant(
        registry_id=reg_a,
        project_id=project_id,
        job_id=job_id,
        task_id="t-3",
        bucket=settings.s3_inputs_bucket,
        object_key="k.jpg",
        object_version="v1",
        content_sha256=digest,
        byte_size=len(payload),
    )
    store.disconnect_channel(reg_a)
    with pytest.raises(DataChannelAccessError) as err_disc:
        store.authorize_token_read(token_live)
    assert err_disc.value.code == "data_channel_disconnected"


def test_restricted_ssh_forwarder_serves_zero_bytes_for_out_of_scope_paths_and_methods():
    served_body = b"exact-authorized-image-bytes"
    stats: dict[str, int] = {}

    def _fetcher(token: str) -> plugin_data_channel.UpstreamInputFetchResult:
        if token == "ValidGrantToken_1234567890":
            return plugin_data_channel.UpstreamInputFetchResult(
                200, "image/jpeg", served_body
            )
        return plugin_data_channel.UpstreamInputFetchResult(
            403, "application/json", b'{"secret":"must-not-leak"}'
        )

    def _exchange(raw_request: bytes) -> tuple[bytes, bytes]:
        client_sock, server_sock = socket.socketpair()
        t = threading.Thread(
            target=plugin_data_channel.handle_forwarded_stream,
            args=(server_sock,),
            kwargs={"fetcher": _fetcher, "stats": stats},
        )
        t.start()
        client_sock.sendall(raw_request)
        chunks = []
        while True:
            piece = client_sock.recv(4096)
            if not piece:
                break
            chunks.append(piece)
        client_sock.close()
        t.join(timeout=5)
        raw_resp = b"".join(chunks)
        head, _, body = raw_resp.partition(b"\r\n\r\n")
        return head, body

    for forbidden_req in (
        b"GET /api/v1/projects HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        b"GET /accepted-inputs/k.jpg HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        b"GET /inference-inputs/../api/v1/users HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        b"GET /inference-inputs/ValidGrantToken_1234567890?list-type=2 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        b"POST /inference-inputs/ValidGrantToken_1234567890 HTTP/1.1\r\nContent-Length: 4\r\n\r\ntest",
        b"GET /inference-inputs/RevokedGrantToken_1234567890 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
    ):
        head, body = _exchange(forbidden_req)
        assert b"403 Forbidden" in head
        assert body == b"", f"Out-of-scope request leaked {len(body)} bytes!"

    ok_head, ok_body = _exchange(
        b"GET /inference-inputs/ValidGrantToken_1234567890 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
    )
    assert b"200 OK" in ok_head
    assert ok_body == served_body
    assert stats["served_bytes"] == len(served_body)


@pytest.mark.asyncio
async def test_target_aware_port_blocks_duplicate_replay_after_uncertain_disconnect(
    db_session, tmp_path, monkeypatch
):
    from tests.conftest import create_registry_with_pool

    monkeypatch.setattr(settings, "ml_backend_storage_host", "")
    store = InferenceDataChannelStore(tmp_path / "channels")
    reg, _pool = await create_registry_with_pool(
        db_session,
        name="remote-once-model",
        url="http://192.168.77.20:18100",
    )
    store.configure_direct_storage_host(reg.id, target_storage_host="192.168.77.1:9000")

    payload = b"single-dispatch-bytes"
    fake_s3 = _FakeS3Client({(settings.s3_datasets_bucket, "d/img.jpg", None): payload})
    internal_url = storage_presigning.generate_url(
        fake_s3.boto,
        "get_object",
        params={"Bucket": settings.s3_datasets_bucket, "Key": "d/img.jpg"},
        expires_in=300,
        audience="internal",
    )

    remote_calls = 0

    class _DisconnectAfterSendPort:
        async def execute(self, request: FrozenModelOperation, *, before_dispatch=None):
            nonlocal remote_calls
            if before_dispatch is not None:
                await before_dispatch(
                    ModelExecutionDispatch(
                        request_id=request.request_id,
                        operation=request.operation,
                        route_scope_id=uuid.uuid4(),
                        attempt_id=request.request_id,
                        requested_registry_id=request.requested_registry_id,
                        requested_pool_id=request.requested_pool_id,
                        registry_id=reg.id,
                        instance_id=reg.id,
                        pool_id=None,
                        member_id=None,
                        topology_generation=None,
                        endpoint_digest="0" * 64,
                        capabilities=None,
                    )
                )
            remote_calls += 1
            assert (
                urlsplit(request.task_inputs[0]["file_path"]).netloc
                == "192.168.77.1:9000"
            )
            return ModelOperationResult(
                request_id=request.request_id,
                operation=request.operation,
                results=(ModelTaskResult(task_id="t-1", result=()),),
                provenance=ExecutionProvenance(
                    requested_registry_id=reg.id,
                    requested_pool_id=None,
                    registry_id=reg.id,
                    pool_id=None,
                    instance_id=reg.id,
                    route_scope_id=uuid.uuid4(),
                    attempt_id=request.request_id,
                ),
                observation=ModelExecutionObservation(
                    backend_id=str(reg.id),
                    operation="predict",
                    outcome="success",
                    elapsed_seconds=0.01,
                ),
                wall_time_ms=10,
            )

    port = TargetAwareModelExecutionPort(
        db_session, _DisconnectAfterSendPort(), store=store, s3_client=fake_s3
    )
    op = FrozenModelOperation(
        request_id=uuid.uuid4(),
        operation="batch_predict",
        task_inputs=({"id": "t-1", "file_path": internal_url},),
        context=None,
        project_id=uuid.uuid4(),
        requested_registry_id=reg.id,
        requested_pool_id=None,
        endpoint_registry_id=None,
        required_instance_id=None,
        route_owner="batch:same-attempt:stage:0",
        route_operation="batch_predict",
    )
    await port.execute(op)
    assert remote_calls == 1

    with pytest.raises(ModelExecutionError) as dup_exc:
        await port.execute(op)
    assert remote_calls == 1
    assert dup_exc.value.failure.code == "duplicate_dispatch_prevented"
    assert dup_exc.value.failure.uncertain is True


@pytest.mark.asyncio
async def test_admin_inference_data_channels_router_lifecycle(
    httpx_client, db_session, super_admin, tmp_path, monkeypatch
):
    from tests.conftest import create_registry_with_pool

    monkeypatch.setattr(settings, "ml_backend_storage_host", "")
    _actor, admin_token = super_admin
    monkeypatch.setattr(
        settings, "plugin_deploy_operations_dir", str(tmp_path / "deployer")
    )
    store = InferenceDataChannelStore()
    deploy_store = PluginDeployJobStore(tmp_path / "deployer")
    installation_id = str(uuid.uuid4())
    app.dependency_overrides[get_data_channel_store] = lambda: store
    app.dependency_overrides[get_deploy_job_store] = lambda: deploy_store

    payload = b"router-streamed-input-bytes"
    digest = hashlib.sha256(payload).hexdigest()
    fake_s3 = _FakeS3Client({(settings.s3_inputs_bucket, "job/img.jpg", "v9"): payload})
    monkeypatch.setattr("app.services.storage.storage_service.client", fake_s3)

    try:
        reg, _ = await create_registry_with_pool(
            db_session,
            name="ssh-remote-detector",
            url="http://10.88.0.15:18100",
            extra_params={"plugin": {"installation_id": installation_id}},
        )
        headers = {"Authorization": f"Bearer {admin_token}"}

        listed = await httpx_client.get(
            "/api/v1/admin/inference-data-channels?remote_only=true", headers=headers
        )
        assert listed.status_code == 200, listed.text
        item = next(
            row for row in listed.json()["items"] if row["registry_id"] == str(reg.id)
        )
        assert item["connection_state"] == "return_unreachable"
        assert item["reachability"]["platform_to_model_ok"] is True
        assert item["reachability"]["actionable_guidance"]

        runners = "/api/v1/admin/plugin-deployments/runners"
        endpoint = f"/api/v1/admin/inference-data-channels/{reg.id}"
        with monkeypatch.context() as probes:
            from app.api.v1 import admin_inference_data_channels as admin
            import app.services.remote_compute_nodes as rcn

            async def reachable_model(url):
                return True, "HTTP 200"

            probes.setattr(admin, "probe_platform_to_model", reachable_model)
            probes.setattr(rcn, "check_remote_node_egress_allowed", lambda _host: None)
            probes.setattr(rcn, "bootstrap_install_and_verify_sync", lambda **_kw: None)
            probes.setattr(
                rcn, "cleanup_remote_node_key_sync", lambda **_kw: (True, None)
            )
            probed = await httpx_client.post(f"{endpoint}/probe", headers=headers)
            assert probed.status_code == 200, probed.text
            assert probed.json()["connection_state"] == "return_unreachable"
            assert probed.json()["channel_state"] is None
            reread = await httpx_client.get(endpoint, headers=headers)
            assert reread.json()["reachability"]["model_to_input_ok"] is False

            paired = await httpx_client.post(
                "/api/v1/admin/remote-nodes/pair",
                headers=headers,
                json={
                    "name": "Inference Remote 15",
                    "ssh_host": "10.88.0.15",
                    "ssh_port": 22,
                    "ssh_username": "operator",
                    "expected_host_key_fingerprint": "SHA256:" + "A" * 43,
                    "host_key_type": "ssh-ed25519",
                    "bootstrap_auth_method": "password",
                    "bootstrap_password": "one-use-password",
                },
            )
            assert paired.status_code == 200, paired.text
            node_id = paired.json()["node"]["id"]

            owner = {"deployment": "local", "runner_id": "runner-1"}
            deploy_store.record_node_heartbeat(
                {
                    **owner,
                    "allowed_image_hosts": ["ghcr.io"],
                    "docker_network": "plugins",
                    "allowed_ports": [18100],
                    "available_gpus": [],
                    "supports_data_channels": True,
                    "owned_installations": [installation_id],
                    "ssh_targets": [
                        {
                            "installation_id": installation_id,
                            "remote_node_id": node_id,
                            "ssh_host": "10.88.0.15",
                            "ssh_username": "operator",
                            "host_port": 18100,
                            "expected_host_key_fingerprint": "SHA256:" + "A" * 43,
                            "runtime_mode": "container",
                        }
                    ],
                }
            )

            opened = await httpx_client.post(f"{endpoint}/probe", headers=headers)
            assert opened.status_code == 200, opened.text
            authed = await httpx_client.get(
                f"/api/v1/admin/inference-data-channels/{reg.id}", headers=headers
            )
            assert authed.status_code == 200, authed.text
            assert authed.json()["connection_state"] == "channel_authorized"
            assert authed.json()["grant_expires_at"] is not None
            claimed = await httpx_client.post(
                f"{runners}/claim", headers=headers, json=owner
            )
            job = claimed.json()["job"]
            assert job["action"] == "open_inference_data_channel"
            assert job["payload"]["remote_bind_port"] == 0
            assert job["payload"]["remote_node_id"] == node_id
            job_disk = (deploy_store.directory / f"{job['id']}.json").read_text()
            assert "one-use-password" not in job_disk
            assert "BEGIN OPENSSH PRIVATE KEY" not in job_disk
            cred_url = f"{runners}/paired-node-credentials"
            binding = {**owner, "job_id": job["id"], "remote_node_id": node_id}
            wrong = await httpx_client.post(
                cred_url, headers=headers, json={**binding, "runner_id": "other"}
            )
            assert wrong.status_code == 409
            secret = await httpx_client.post(cred_url, headers=headers, json=binding)
            assert secret.status_code == 200, secret.text
            assert "BEGIN OPENSSH PRIVATE KEY" in secret.json()["ssh_private_key"]
            report = {
                **owner,
                "job_id": job["id"],
                "registry_id": str(reg.id),
                "state": "connected",
                "channel_epoch": job["payload"]["channel_epoch"],
                "remote_bind_port": 18945,
                "forwarder_pid": os.getpid(),
                "consumer_probe_ok": True,
                "consumer_probe_namespace": "container",
                "consumer_access_host": "127.0.0.1",
            }
            state_url = f"{runners}/channel-state"
            assert (
                await httpx_client.post(state_url, headers=headers, json=report)
            ).status_code == 409
            probe_path = (
                "/api/v1/admin/inference-data-channels/inputs/"
                + secret.json()["probe_token"]
            )
            probe_headers = {**headers, "X-YOAO-Channel-Registry": str(reg.id)}
            probe = await httpx_client.get(probe_path, headers=probe_headers)
            assert (
                hashlib.sha256(probe.content).hexdigest()
                == secret.json()["probe_sha256"]
            )
            assert (
                await httpx_client.get(probe_path, headers=probe_headers)
            ).status_code == 403
            connected = await httpx_client.post(state_url, headers=headers, json=report)
            assert connected.status_code == 200, connected.text

            token, _grant, _ = store.issue_grant(
                registry_id=reg.id,
                project_id=uuid.uuid4(),
                job_id=uuid.uuid4(),
                task_id="task-9",
                bucket=settings.s3_inputs_bucket,
                object_key="job/img.jpg",
                object_version="v9",
                content_sha256=digest,
                byte_size=len(payload),
            )

            unauth_read = await httpx_client.get(
                f"/api/v1/admin/inference-data-channels/inputs/{token}"
            )
            assert unauth_read.status_code in {401, 403}

            ok_read = await httpx_client.get(
                f"/api/v1/admin/inference-data-channels/inputs/{token}",
                headers={**headers, "X-YOAO-Channel-Registry": str(reg.id)},
            )
            assert ok_read.status_code == 200
            assert ok_read.content == payload

            unpaired = await httpx_client.post(
                f"/api/v1/admin/remote-nodes/{node_id}/unpair",
                headers=headers,
            )
            assert unpaired.status_code == 200, unpaired.text
            assert str(reg.id) in unpaired.json()["disconnected_inference_channels"]
            disc = await httpx_client.get(endpoint, headers=headers)
            assert disc.status_code == 200
            assert disc.json()["connection_state"] == "channel_disconnected"
            assert disc.json()["active_input_grants"] == 0
            assert (
                await httpx_client.post(state_url, headers=headers, json=report)
            ).status_code == 409
            assert (
                await httpx_client.post(cred_url, headers=headers, json=binding)
            ).status_code == 409

            after_disc = await httpx_client.get(
                f"/api/v1/admin/inference-data-channels/inputs/{token}",
                headers={**headers, "X-YOAO-Channel-Registry": str(reg.id)},
            )
            assert after_disc.status_code == 403
            assert payload not in after_disc.content
    finally:
        app.dependency_overrides.pop(get_data_channel_store, None)
        app.dependency_overrides.pop(get_deploy_job_store, None)


@pytest.fixture
async def pending_batch_channel(tmp_path, monkeypatch, db_session, super_admin):
    from app.services.ml_routing.authority import RoutingAuthority, RoutingRejected
    from app.services.storage import storage_service
    from yoao.contracts.inference.master_key import (
        MASTER_KEY_ENV_VAR,
        MASTER_KEY_FILE_ENV_VAR,
        generate_master_key,
    )
    from yoao.contracts.inference.routing import (
        RoutingScopeStatusResult,
        RoutingScopeView,
    )

    from tests.conftest import create_registry_with_pool
    from tests.factory import create_project, create_task

    monkeypatch.setattr(settings, "ml_backend_storage_host", "")
    monkeypatch.setattr(
        settings, "plugin_deploy_operations_dir", str(tmp_path / "private")
    )
    monkeypatch.setattr(settings, "yoao_data_dir", str(tmp_path / "data"))
    monkeypatch.setattr(settings, "yoao_master_key", "")
    monkeypatch.setattr(settings, "yoao_master_key_file", "")
    monkeypatch.setenv(MASTER_KEY_ENV_VAR, generate_master_key())
    monkeypatch.delenv(MASTER_KEY_FILE_ENV_VAR, raising=False)
    monkeypatch.setenv("PLUGIN_CONTROL_API_URL", "")
    plugin_control_access.initialize_control_capabilities()
    monkeypatch.setenv(
        "YOAO_CHANNEL_CAP_FILE",
        str(plugin_control_access.derived_capability_file("channel")),
    )

    def headers(role):
        token = plugin_control_access.derived_capability_file(role).read_text().strip()
        return {"Authorization": f"Bearer {token}"}

    actor, _ = super_admin
    project = await create_project(db_session, owner_id=actor.id)
    task = await create_task(db_session, project_id=project.id)
    installation_id = str(uuid.uuid4())
    backend, pool = await create_registry_with_pool(
        db_session,
        url="http://10.88.0.27:18100",
        extra_params={"plugin": {"installation_id": installation_id}},
        enabled_pool=True,
    )
    await db_session.refresh(pool)
    job = await jobs_lifecycle_data.create_job(
        db_session,
        kind="batch_predict",
        project_id=project.id,
        user_id=actor.id,
        payload={"ml_backend_id": str(backend.id), "task_ids": [str(task.id)]},
    )
    scope = RoutingScopeView(
        id=uuid.uuid4(),
        pool_id=pool.id,
        registry_id=backend.id,
        project_id=project.id,
        mode="off",
        owner=f"batch:{job.id}:stage:0",
        operation="batch_predict",
        generation=pool.routing_generation,
        config_revision=1,
        eligibility_revision=1,
        authority_epoch=uuid.uuid4(),
        state="reserved",
        closed=False,
        heartbeat_deadline_ms=int(time.time() * 1000) + 60000,
        capability="a" * 64,
    )

    async def scope_status(_authority, operation, body):
        if operation != "scope_status" or body != {
            "scope_id": str(context.scope.id),
            "capability": context.scope.capability,
        }:
            raise RoutingRejected("scope_unavailable")
        return RoutingScopeStatusResult(scope=context.scope, attempts=[])

    monkeypatch.setattr(RoutingAuthority, "execute", scope_status)
    store = InferenceDataChannelStore(tmp_path / "private" / "channels")
    monkeypatch.setitem(app.dependency_overrides, get_data_channel_store, lambda: store)
    channel = store.authorize_channel(
        backend.id,
        installation_id=installation_id,
        remote_bind_port=18940,
        owner_runner_id="runner-1",
        ssh_host="private.host",
        ssh_username="secret-user",
    )
    channel = _connect(store, backend.id, channel)
    content = b"current batch task source"
    storage = _FakeS3Client({(storage_service.bucket, task.file_path, None): content})
    monkeypatch.setattr(storage_service, "client", storage)
    context = SimpleNamespace(
        store=store,
        backend=backend,
        scope=scope,
        job=job,
        task=task,
        content=content,
        headers=headers("channel"),
        schedule_headers=headers("schedule"),
        path=f"/api/v1/admin/inference-data-channels/{backend.id}",
        grant={
            "scope_id": str(scope.id),
            "scope_capability": scope.capability,
            "channel_epoch": channel["channel_epoch"],
            "task_id": str(task.id),
            "bucket": storage_service.bucket,
            "object_key": task.file_path,
            "version_id": None,
        },
    )
    return context


@pytest.fixture
async def batch_channel(pending_batch_channel, db_session):
    await jobs_lifecycle_data.mark_running(db_session, pending_batch_channel.job.id)
    await db_session.flush()
    return pending_batch_channel


async def _bind_channel_snapshot(db, c, stages, *, execution_unit=None):
    from app.services.prediction_execution import create_snapshot

    snapshot = await create_snapshot(
        db,
        c.job.project_id,
        {
            "execution_unit": execution_unit,
            "stages": [
                {"parent_stage": None, "ml_backend_id": str(c.backend.id), **stage}
                for stage in stages
            ],
        },
    )
    await jobs_lifecycle_data.bind_execution_snapshot(
        db, c.job, actor_id=c.job.user_id, snapshot_id=snapshot.id
    )


@pytest.mark.asyncio
async def test_batch_grant_requires_explicit_stage_match(
    pending_batch_channel, db_session, httpx_client
):
    c = pending_batch_channel
    await _bind_channel_snapshot(db_session, c, [{"stage": 7}])
    await jobs_lifecycle_data.mark_running(db_session, c.job.id)
    await db_session.flush()

    url = f"{c.path}/batch-grant"
    denied = await httpx_client.post(url, headers=c.headers, json=c.grant)
    assert denied.status_code == 403
    assert not c.store.active_grants_for_registry(c.backend.id)

    c.scope = c.scope.model_copy(update={"owner": f"batch:{c.job.id}:stage:7"})
    granted = await httpx_client.post(url, headers=c.headers, json=c.grant)
    assert granted.status_code == 200, granted.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "stages, expected_status",
    [
        pytest.param([{"stage": 7}], 200, id="nonzero-root"),
        pytest.param([{"stage": 0}, {"stage": 7}], 403, id="ambiguous-roots"),
        pytest.param(
            [{"stage": 0}, {"stage": 7, "parent_stage": 0}], 403, id="multistage"
        ),
        pytest.param([{"stage": 0, "parent_stage": 7}], 403, id="not-a-root"),
        pytest.param(
            [{"stage": 7, "ml_backend_id": str(uuid.UUID(int=0))}],
            403,
            id="wrong-backend",
        ),
        pytest.param(None, 403, id="missing-snapshot"),
    ],
)
async def test_frame_grant_requires_the_single_frozen_root(
    pending_batch_channel,
    db_session,
    httpx_client,
    monkeypatch,
    stages,
    expected_status,
):
    from contextlib import asynccontextmanager

    from app.services import accepted_video_inputs

    c = pending_batch_channel
    c.scope = c.scope.model_copy(
        update={"operation": "frame_predict", "owner": f"frame:{c.job.id}:{c.task.id}"}
    )
    if stages is not None:
        await _bind_channel_snapshot(db_session, c, stages, execution_unit="frame")
    await jobs_lifecycle_data.update_payload(
        db_session, c.job.id, {"accepted_video_manifest_id": str(c.job.id)}
    )
    await jobs_lifecycle_data.mark_running(db_session, c.job.id)
    await db_session.flush()

    blob = SimpleNamespace(
        key=f"accepted-video-inputs/{uuid.uuid4()}/frames/0/w640-jpeg",
        version_id="frame-v1",
        sha256=hashlib.sha256(c.content).hexdigest(),
        byte_size=len(c.content),
    )

    async def frame(_request):
        plan = SimpleNamespace(input=SimpleNamespace(task=c.task))
        return SimpleNamespace(status="ready", plan=plan, blob=blob)

    @asynccontextmanager
    async def gateway():
        yield SimpleNamespace(frame=frame)

    monkeypatch.setattr(accepted_video_inputs, "video_input_gateway", gateway)
    response = await httpx_client.post(
        f"{c.path}/batch-grant",
        headers=c.headers,
        json={
            **c.grant,
            "bucket": settings.s3_inputs_bucket,
            "object_key": blob.key,
            "version_id": blob.version_id,
            "frame_ordinal": 1,
            "plan_digest": "a" * 64,
        },
    )
    assert response.status_code == expected_status, response.text
    if expected_status == 403:
        assert response.json()["detail"] == "grant_scope_mismatch"
        assert not c.store.active_grants_for_registry(c.backend.id)
    else:
        token = response.json()["url"].rsplit("/", 1)[-1]
        grant = c.store.authorize_token_read(token, expected_registry_id=c.backend.id)
        assert grant.object_key == blob.key
        assert grant.object_version == blob.version_id


@pytest.mark.asyncio
async def test_batch_channel_capability_cannot_administer_or_expand_grants(
    batch_channel, httpx_client, db_session, auth_headers
):
    from tests.factory import create_task

    c = batch_channel
    for headers in ({}, c.schedule_headers, auth_headers):
        for action, payload in (("batch-route", None), ("batch-grant", c.grant)):
            denied = await httpx_client.post(
                f"{c.path}/{action}", headers=headers, json=payload
            )
            assert denied.status_code == 403
    for url, payload in (
        (f"{c.path}/probe", None),
        ("/api/v1/admin/remote-nodes/pair", {}),
        (
            "/api/v1/admin/plugin-deployments/runners/paired-node-credentials",
            {
                "job_id": str(uuid.uuid4()),
                "deployment": "local",
                "runner_id": "runner-1",
                "remote_node_id": str(uuid.uuid4()),
            },
        ),
    ):
        denied = await httpx_client.post(url, headers=c.headers, json=payload)
        assert denied.status_code in {401, 403}

    denied = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/channel-state",
        headers=c.headers,
        json={"channel_epoch": 1, "state": "disconnected"},
    )
    assert denied.status_code in {401, 403}

    route = await httpx_client.post(f"{c.path}/batch-route", headers=c.headers)
    assert route.json() == {
        "mode": "ssh_data_channel",
        "channel_epoch": c.grant["channel_epoch"],
        "target_storage_host": None,
    }
    other = await create_task(db_session, project_id=c.job.project_id)
    for change in (
        {"scope_capability": "b" * 64},
        {"bucket": "private"},
        {"object_key": "other/object.jpg"},
        {"object_key": "../secrets"},
        {"version_id": "old-version"},
        {"task_id": str(other.id), "object_key": other.file_path},
    ):
        denied = await httpx_client.post(
            f"{c.path}/batch-grant", headers=c.headers, json={**c.grant, **change}
        )
        assert denied.status_code == 403, denied.text
    denied = await httpx_client.post(
        f"{c.path}/batch-grant",
        headers=c.headers,
        json={**c.grant, "ttl_seconds": 3600},
    )
    assert denied.status_code == 422
    await jobs_lifecycle_data.update_payload(
        db_session, c.job.id, {"cancel_requested": True}
    )
    await db_session.flush()
    cancelled = await httpx_client.post(
        f"{c.path}/batch-grant", headers=c.headers, json=c.grant
    )
    assert cancelled.status_code == 403
    assert not c.store.active_grants_for_registry(c.backend.id)


@pytest.mark.asyncio
async def test_batch_grant_rejects_reauthorization_during_input_lookup(
    batch_channel, httpx_client, monkeypatch
):
    from app.services.storage import storage_service

    c = batch_channel
    get_object = storage_service.client.get_object

    def read_during_reauthorization(**kwargs):
        c.store.authorize_channel(
            c.backend.id, remote_bind_port=18941, owner_runner_id="runner-1"
        )
        return get_object(**kwargs)

    monkeypatch.setattr(
        storage_service.client, "get_object", read_during_reauthorization
    )
    response = await httpx_client.post(
        f"{c.path}/batch-grant", headers=c.headers, json=c.grant
    )
    assert response.status_code == 409, response.text
    assert c.store.get_channel(c.backend.id)["remote_bind_port"] == 18941
    assert not c.store.active_grants_for_registry(c.backend.id)


@pytest.mark.asyncio
async def test_batch_worker_and_single_share_live_generation_and_revocation(
    batch_channel, httpx_client, monkeypatch, auth_headers
):
    from app.services.storage import storage_service

    c = batch_channel
    request_id = uuid.uuid4()
    locator = storage_service.generate_download_url(
        c.task.file_path, audience="internal"
    )
    request = FrozenModelOperation(
        request_id=request_id,
        operation="batch_predict",
        task_inputs=({"id": str(c.task.id), "file_path": locator},),
        context=None,
        project_id=c.job.project_id,
        requested_registry_id=c.backend.id,
        requested_pool_id=c.scope.pool_id,
        endpoint_registry_id=c.backend.id,
        required_instance_id=None,
        route_binding=ModelExecutionRouteBinding(
            c.scope.id, request_id, c.scope.capability
        ),
        route_owner=c.scope.owner,
        route_operation="batch_predict",
        correlation={"job_id": str(c.job.id), "task_id": str(c.task.id)},
    )
    single = prepare_bound_operation_for_backend(
        request, backend=c.backend, store=c.store
    )
    loop = asyncio.get_running_loop()

    def send_to_api(_transport, req):
        response = asyncio.run_coroutine_threadsafe(
            httpx_client.request(
                req.method, req.url.path, headers=req.headers, content=req.read()
            ),
            loop,
        ).result(timeout=5)
        return httpx.Response(response.status_code, content=response.content)

    def worker_private_access():
        pytest.fail("Worker attempted to open the private deployment directory")

    monkeypatch.setenv("PLUGIN_CONTROL_API_URL", "http://api:8000")
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", send_to_api)
    monkeypatch.setattr(
        "app.services.inference_data_channel.plugin_deploy_operations_directory",
        worker_private_access,
    )
    batch = await asyncio.to_thread(
        prepare_bound_operation_for_backend, request, backend=c.backend
    )
    tokens = []
    for operation in (single, batch):
        locator = urlsplit(operation.task_inputs[0]["file_path"])
        assert locator.netloc == "127.0.0.1:18940"
        token = locator.path.rsplit("/", 1)[-1]
        grant = c.store.authorize_token_read(token, expected_registry_id=c.backend.id)
        assert grant.channel_epoch == c.grant["channel_epoch"]
        assert grant.job_id == str(c.job.id)
        assert grant.task_id == str(c.task.id)
        assert grant.content_sha256 == hashlib.sha256(c.content).hexdigest()
        tokens.append(token)
    assert tokens[0] != tokens[1]
    url = f"/api/v1/admin/inference-data-channels/inputs/{tokens[1]}"
    denied = await httpx_client.get(url, headers=c.headers)
    assert denied.status_code in {401, 403}
    served = await httpx_client.get(url, headers=auth_headers)
    assert served.status_code == 200 and served.content == c.content

    c.store.disconnect_channel(c.backend.id, reason="revoked")
    for token in tokens:
        with pytest.raises(DataChannelAccessError):
            c.store.authorize_token_read(token)
    with pytest.raises(ModelExecutionError) as exc:
        await asyncio.to_thread(
            prepare_bound_operation_for_backend, request, backend=c.backend
        )
    assert exc.value.failure.code == "remote_input_return_path_unavailable"

    renewed_channel = c.store.authorize_channel(
        c.backend.id, remote_bind_port=18941, owner_runner_id="runner-1"
    )
    _connect(c.store, c.backend.id, renewed_channel)
    stale = await httpx_client.post(
        f"{c.path}/batch-grant", headers=c.headers, json=c.grant
    )
    assert stale.status_code == 409
    renewed = await asyncio.to_thread(
        prepare_bound_operation_for_backend, request, backend=c.backend
    )
    assert urlsplit(renewed.task_inputs[0]["file_path"]).port == 18941
    assert len(c.store.active_grants_for_registry(c.backend.id)) == 1

    c.store.configure_direct_storage_host(
        c.backend.id, target_storage_host="10.88.0.1:9000"
    )
    direct = await asyncio.to_thread(
        prepare_bound_operation_for_backend, request, backend=c.backend
    )
    assert urlsplit(direct.task_inputs[0]["file_path"]).netloc == "10.88.0.1:9000"
    assert len(c.store.active_grants_for_registry(c.backend.id)) == 1


def test_batch_route_failure_does_not_use_local_store(tmp_path, monkeypatch):
    monkeypatch.setenv("PLUGIN_CONTROL_API_URL", "http://api:8000")
    monkeypatch.setenv(
        "YOAO_CHANNEL_CAP_FILE", str(tmp_path / "missing" / "channel.cap")
    )
    store = InferenceDataChannelStore(tmp_path / "channels")
    registry_id = uuid.uuid4()
    channel = store.authorize_channel(
        registry_id, remote_bind_port=18940, owner_runner_id="runner-1"
    )
    _connect(store, registry_id, channel)
    request = FrozenModelOperation(
        request_id=uuid.uuid4(),
        operation="batch_predict",
        task_inputs=(
            {"id": "t", "file_path": "http://minio:9000/accepted-inputs/source"},
        ),
        context=None,
        project_id=uuid.uuid4(),
        requested_registry_id=registry_id,
        requested_pool_id=None,
        endpoint_registry_id=registry_id,
        required_instance_id=None,
        route_owner="batch:missing:stage:0",
        route_operation="batch_predict",
    )
    with pytest.raises(ModelExecutionError) as exc:
        rewrite_operation_inputs_for_target(
            request,
            registry_id=registry_id,
            endpoint_url="http://10.88.0.27:18100",
            extra_params=None,
            store=store,
        )
    assert exc.value.failure.code == "batch_channel_unavailable"
    assert not store.active_grants_for_registry(registry_id)


def test_fail_closed_when_s3_version_id_is_missing_or_etag_changes(tmp_path):
    store = InferenceDataChannelStore(tmp_path / "channels")
    reg_id = uuid.uuid4()
    auth_v = store.authorize_channel(
        reg_id, remote_bind_port=18940, ttl_seconds=300, owner_runner_id="runner-1"
    )
    _connect(store, reg_id, auth_v)
    payload = b"versioned-payload-bytes"
    digest = hashlib.sha256(payload).hexdigest()

    _tok_v, grant_v, _ = store.issue_grant(
        registry_id=reg_id,
        project_id=uuid.uuid4(),
        job_id=uuid.uuid4(),
        task_id="t-ver",
        bucket=settings.s3_inputs_bucket,
        object_key="k.jpg",
        object_version="v-expected",
        content_sha256=digest,
        byte_size=len(payload),
    )

    class _NullVersionS3:
        def get_object(self, **_kwargs):
            return {
                "Body": _FakeS3Body(payload),
                "VersionId": None,
                "ETag": '"etag-1"',
                "ContentType": "image/jpeg",
            }

    with pytest.raises(DataChannelAccessError) as missing_ver:
        read_granted_object_stream(grant_v, s3_client=_NullVersionS3())
    assert missing_ver.value.code == "grant_version_mismatch"

    _tok_e, grant_e, _ = store.issue_grant(
        registry_id=reg_id,
        project_id=uuid.uuid4(),
        job_id=uuid.uuid4(),
        task_id="t-etag",
        bucket=settings.s3_datasets_bucket,
        object_key="k.jpg",
        object_version="etag:expected-etag",
        content_sha256=digest,
        byte_size=len(payload),
    )

    class _EmptyEtagS3:
        def get_object(self, **_kwargs):
            return {
                "Body": _FakeS3Body(payload),
                "VersionId": None,
                "ETag": "",
                "ContentType": "image/jpeg",
            }

    with pytest.raises(DataChannelAccessError) as missing_etag:
        read_granted_object_stream(grant_e, s3_client=_EmptyEtagS3())
    assert missing_etag.value.code == "grant_version_mismatch"


@pytest.mark.asyncio
async def test_single_image_interactive_predict_multi_member_pool_idempotency_and_inline_data_uri(
    db_session, tmp_path, monkeypatch
):
    from yoao_inference.input_locators import guard_remote_inputs
    from app.services.inference_topology_data import InferenceTopologyData
    from tests.conftest import create_registry_with_pool

    monkeypatch.setattr(settings, "ml_backend_storage_host", "")
    store = InferenceDataChannelStore(tmp_path / "channels")
    payload = b"single-image-interactive-bytes"
    digest = hashlib.sha256(payload).hexdigest()
    fake_s3 = _FakeS3Client(
        {(settings.s3_inputs_bucket, "single/t.jpg", "v-s1"): payload}
    )
    internal_url = storage_presigning.generate_url(
        fake_s3.boto,
        "get_object",
        params={
            "Bucket": settings.s3_inputs_bucket,
            "Key": "single/t.jpg",
            "VersionId": "v-s1",
        },
        expires_in=300,
        audience="internal",
    )

    reg1, pool = await create_registry_with_pool(
        db_session, name="multi-remote-1", url="http://10.55.1.11:18101"
    )
    reg2, _ = await create_registry_with_pool(
        db_session, name="multi-remote-2", url="http://10.55.1.12:18101"
    )
    topology = InferenceTopologyData(db_session)
    selected_facts = await topology.registry_facts(reg2.id)
    assert selected_facts is not None

    single_op = FrozenModelOperation(
        request_id=uuid.uuid4(),
        operation="interactive_predict",
        task_inputs=(
            {
                "id": str(uuid.uuid4()),
                "file_path": internal_url,
                "prompt": {"points": [[10, 20]]},
            },
        ),
        context={"prompt_type": "point"},
        project_id=uuid.uuid4(),
        requested_registry_id=None,
        requested_pool_id=pool.id,
        endpoint_registry_id=None,
        required_instance_id=None,
        route_owner="predict_test",
        route_operation="predict_test",
        input_provenance={
            "accepted_input": {"sha256": digest, "byte_size": len(payload)}
        },
    )

    with pytest.raises(ModelExecutionError) as blocked:
        prepare_bound_operation_for_backend(
            single_op, backend=selected_facts, store=store, s3_client=fake_s3
        )
    assert blocked.value.failure.code == "remote_input_return_path_unavailable"

    store.configure_direct_storage_host(reg2.id, target_storage_host="10.55.1.1:9000")
    bidir_op = prepare_bound_operation_for_backend(
        single_op, backend=selected_facts, store=store, s3_client=fake_s3
    )
    guard_remote_inputs(bidir_op.task_inputs, selected_facts.url)
    assert urlsplit(bidir_op.task_inputs[0]["file_path"]).netloc == "10.55.1.1:9000"

    store.configure_direct_storage_host(reg2.id, target_storage_host=None)
    auth_reg2 = store.authorize_channel(
        reg2.id, remote_bind_port=18960, ttl_seconds=600, owner_runner_id="runner-1"
    )
    _connect(store, reg2.id, auth_reg2)
    chan_op_once = prepare_bound_operation_for_backend(
        single_op, backend=selected_facts, store=store, s3_client=fake_s3
    )
    assert len(store.active_grants_for_registry(reg2.id)) == 1

    chan_op_twice = prepare_bound_operation_for_backend(
        chan_op_once, backend=selected_facts, store=store, s3_client=fake_s3
    )
    assert chan_op_twice.task_inputs == chan_op_once.task_inputs
    assert len(store.active_grants_for_registry(reg2.id)) == 1
    guard_remote_inputs(chan_op_twice.task_inputs, selected_facts.url)

    inline_png = (
        "data:image/png;base64,"
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    )
    inline_op = FrozenModelOperation(
        request_id=uuid.uuid4(),
        operation="batch_predict",
        task_inputs=({"id": "trial-1", "file_path": inline_png},),
        context=None,
        project_id=uuid.uuid4(),
        requested_registry_id=reg1.id,
        requested_pool_id=None,
        endpoint_registry_id=None,
        required_instance_id=None,
        route_owner="trial",
        route_operation="predict_test",
    )
    prepared_inline = prepare_bound_operation_for_backend(
        inline_op,
        backend=await topology.registry_facts(reg1.id),
        store=store,
        s3_client=fake_s3,
    )
    assert prepared_inline.task_inputs[0]["file_path"] == inline_png
    guard_remote_inputs(prepared_inline.task_inputs, "http://10.55.1.11:18101")


@pytest.mark.asyncio
async def test_loopback_and_private_probes_and_grant_fetch_bypass_ambient_http_proxy(
    monkeypatch,
):
    from http.server import BaseHTTPRequestHandler, HTTPServer
    from app.services.inference_data_channel import probe_platform_to_model

    class _LocalHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/health":
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"status":"ok"}')
            elif self.path.startswith("/api/v1/admin/inference-data-channels/inputs/"):
                self.send_response(200)
                self.send_header("Content-Type", "image/jpeg")
                self.end_headers()
                self.wfile.write(b"proxy-bypassed-bytes")
            else:
                self.send_response(404)
                self.end_headers()

        def log_message(self, *_args):
            return

    server = HTTPServer(("127.0.0.1", 0), _LocalHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
        monkeypatch.setenv("http_proxy", "http://127.0.0.1:9")
        monkeypatch.delenv("NO_PROXY", raising=False)
        monkeypatch.delenv("no_proxy", raising=False)

        ok, _detail = await probe_platform_to_model(f"http://127.0.0.1:{port}")
        assert ok is True

        fetched = plugin_data_channel.fetch_granted_input_from_api(
            api_base_url=f"http://127.0.0.1:{port}",
            runner_token="runner-secret",
            registry_id=str(uuid.uuid4()),
            grant_token="ValidGrantToken_1234567890",
        )
        assert fetched.status_code == 200
        assert fetched.body == b"proxy-bypassed-bytes"
    finally:
        server.shutdown()
        server.server_close()


def test_connected_ssh_channel_overrides_global_storage_host_and_rewrites_lan_s3_urls(
    tmp_path: Path, monkeypatch
):
    """Regression for live H2 bugs:
    1) Connected per-backend ssh_data_channel takes precedence over global ML_BACKEND_STORAGE_HOST.
    2) A failed return-path probe persists fail-closed blocked mode.
    3) rewrite_operation_inputs_for_target rewrites LAN S3 URLs into channel grants when ssh_data_channel is active.
    """
    monkeypatch.setattr(settings, "ml_backend_storage_host", "172.26.1.23:42590")
    store = InferenceDataChannelStore(tmp_path / "channels")
    reg_id = uuid.uuid4()
    backend_url = "http://172.26.1.17:42931"

    from app.services.inference_data_channel import ReachabilitySplitReport

    store.configure_direct_storage_host(reg_id, target_storage_host="172.26.1.23:42599")
    store.record_probe(
        reg_id,
        ReachabilitySplitReport(
            platform_to_model_ok=True,
            platform_to_model_detail="ok",
            model_to_input_ok=False,
            target_storage_host="172.26.1.23:42599",
            model_to_input_mode="blocked",
            model_to_input_detail="unreachable return host",
        ),
    )
    blocked_state, blocked_report = evaluate_backend_reachability(
        endpoint_url=backend_url,
        platform_to_model_ok=True,
        platform_to_model_detail="ok",
        channel_doc=store.get_channel(reg_id),
    )
    assert blocked_report.model_to_input_mode == "blocked"
    assert blocked_report.model_to_input_ok is False
    assert blocked_state in {"return_unreachable", "channel_disconnected"}

    store.configure_direct_storage_host(reg_id, target_storage_host=None)
    auth = store.authorize_channel(
        registry_id=reg_id,
        remote_bind_port=42935,
        ttl_seconds=300,
        ssh_host="172.26.1.17",
        ssh_port=22,
        ssh_username="tyjt",
        owner_runner_id="runner-1",
    )
    _connect(store, reg_id, auth)
    chan_state, chan_report = evaluate_backend_reachability(
        endpoint_url=backend_url,
        platform_to_model_ok=True,
        platform_to_model_detail="ok",
        channel_doc=store.get_channel(reg_id),
    )
    assert chan_report.model_to_input_mode == "ssh_data_channel"
    assert chan_state == "channel_connected"

    bucket = settings.s3_bucket or settings.s3_datasets_bucket or "annotation-data"
    fake_s3 = _FakeS3Client({(bucket, "images/sample.png", None): b"png-bytes"})
    lan_s3_url = (
        f"http://172.26.1.23:42590/{bucket}/images/sample.png"
        "?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef"
    )
    op = FrozenModelOperation(
        request_id=uuid.uuid4(),
        operation="batch_predict",
        task_inputs=({"id": "t1", "file_path": lan_s3_url},),
        context=None,
        project_id=uuid.uuid4(),
        requested_registry_id=reg_id,
        requested_pool_id=None,
        endpoint_registry_id=reg_id,
        required_instance_id=None,
        route_owner="test",
        route_operation="predict_test",
    )
    rewritten = rewrite_operation_inputs_for_target(
        op,
        registry_id=reg_id,
        endpoint_url=backend_url,
        extra_params=None,
        store=store,
        s3_client=fake_s3,
    )
    rewritten_url = rewritten.task_inputs[0]["file_path"]
    assert rewritten_url.startswith("http://127.0.0.1:42935/inference-inputs/")
    assert len(store.active_grants_for_registry(reg_id)) == 1

    rewritten_again = rewrite_operation_inputs_for_target(
        rewritten,
        registry_id=reg_id,
        endpoint_url=backend_url,
        extra_params=None,
        store=store,
        s3_client=fake_s3,
    )
    assert rewritten_again.task_inputs == rewritten.task_inputs
    assert len(store.active_grants_for_registry(reg_id)) == 1

    store.disconnect_channel(reg_id)
    with pytest.raises(ModelExecutionError) as blocked:
        rewrite_operation_inputs_for_target(
            op,
            registry_id=reg_id,
            endpoint_url=backend_url,
            extra_params={"ml_storage_host": "172.26.1.23:42590"},
            store=store,
            s3_client=fake_s3,
        )
    assert blocked.value.failure.code == "remote_input_return_path_unavailable"
    reopened = store.authorize_channel(
        reg_id, remote_bind_port=42935, owner_runner_id="runner-1"
    )
    _connect(store, reg_id, reopened)
    with pytest.raises(ModelExecutionError) as stale:
        rewrite_operation_inputs_for_target(
            rewritten,
            registry_id=reg_id,
            endpoint_url=backend_url,
            extra_params=None,
            store=store,
            s3_client=fake_s3,
        )
    assert stale.value.failure.code == "data_channel_disconnected"


@pytest.mark.asyncio
async def test_admin_inference_data_channels_excludes_retired_plugin_registries(
    tmp_path, monkeypatch
):
    from fastapi import HTTPException
    from app.api.v1 import admin_inference_data_channels as router_mod

    active_id = uuid.uuid4()
    disabled_id = uuid.uuid4()
    retired_id = uuid.uuid4()

    def _row(reg_id: uuid.UUID, name: str, url: str, state: str, status: str):
        return SimpleNamespace(
            id=reg_id,
            name=name,
            url=url,
            state=state,
            extra_params={
                "plugin": {
                    "installation_id": str(uuid.uuid4()),
                    "status": status,
                }
            },
        )

    rows = {
        active_id: _row(
            active_id, "rapidocr", "http://172.26.1.17:18106", "connected", "active"
        ),
        disabled_id: _row(
            disabled_id, "rapidocr", "http://172.26.1.17:18105", "error", "disabled"
        ),
        retired_id: _row(
            retired_id,
            "rapidocr",
            "http://172.26.1.17:18100",
            "disconnected",
            "retired",
        ),
    }

    class _StubTopology:
        def __init__(self, _db):
            pass

        async def registry_catalog(self):
            return list(rows.values())

        async def registry_facts(self, registry_id: uuid.UUID):
            return rows.get(registry_id)

    monkeypatch.setattr(router_mod, "InferenceTopologyData", _StubTopology)
    store = InferenceDataChannelStore(tmp_path / "channels")
    deploy_store = PluginDeployJobStore(tmp_path / "deployer")
    actor = SimpleNamespace(id=uuid.uuid4(), role="super_admin")

    listed = await router_mod.list_inference_data_channels(
        remote_only=False,
        db=None,
        _admin=actor,
        store=store,
        deploy_store=deploy_store,
    )
    listed_ids = {item.registry_id for item in listed.items}
    assert listed_ids == {str(active_id), str(disabled_id)}
    assert str(retired_id) not in listed_ids

    for call in (
        router_mod.get_inference_data_channel(
            retired_id,
            db=None,
            _actor=actor,
            store=store,
            deploy_store=deploy_store,
        ),
        router_mod.probe_inference_data_channel(
            retired_id,
            db=None,
            actor=actor,
            store=store,
            deploy_store=deploy_store,
        ),
    ):
        with pytest.raises(HTTPException) as exc_info:
            await call
        assert exc_info.value.status_code == 404


def test_direct_presigned_report_requires_channel_ownership(tmp_path, monkeypatch):
    from fastapi import HTTPException
    from app.api.v1 import data_channel_jobs as jobs_mod

    from app.services import inference_data_channel as dc_mod

    monkeypatch.setattr(
        dc_mod, "data_channels_directory", lambda: tmp_path / "channels"
    )
    store = InferenceDataChannelStore()
    queue = PluginDeployJobStore(tmp_path / "deployer")

    reg_id = uuid.uuid4()
    job_id = uuid.uuid4()
    auth_rec = store.authorize_channel(
        reg_id,
        remote_bind_port=18955,
        ttl_seconds=600,
        owner_deployment="node-a",
        owner_runner_id="runner-a",
        job_id=str(job_id),
    )

    spoofed = jobs_mod.RunnerChannelState(
        deployment="node-b",
        runner_id="runner-b",
        job_id=job_id,
        registry_id=reg_id,
        channel_epoch=auth_rec["channel_epoch"],
        state="disconnected",
        direct_presigned_verified=True,
        direct_presigned_origin="http://10.0.0.5:9000",
        consumer_probe_namespace="host",
    )
    with pytest.raises(HTTPException) as exc_info:
        jobs_mod.report_channel(queue, spoofed)
    assert exc_info.value.status_code == 409
    unchanged = store.get_channel(reg_id)
    assert unchanged["state"] == "authorized"
    assert unchanged["channel_epoch"] == auth_rec["channel_epoch"]
    assert not unchanged.get("direct_presigned_verified")

    legit = spoofed.model_copy(update={"deployment": "node-a", "runner_id": "runner-a"})
    accepted = jobs_mod.report_channel(queue, legit)
    assert accepted["ok"] is True
    assert accepted["direct_presigned_verified"] is True
    updated = store.get_channel(reg_id)
    assert updated["state"] == "disconnected"
    assert updated["direct_presigned_verified"] is True
