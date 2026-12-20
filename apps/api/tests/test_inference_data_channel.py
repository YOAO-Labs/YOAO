"""D0c tests: split reachability, per-target presigning, restricted SSH data channel, and grant bindings."""

from __future__ import annotations

import hashlib
import io
import os
from pathlib import Path
import socket
import sys
import threading
import uuid

import boto3
import pytest
from urllib.parse import urlsplit

from yoao_inference_contract.execution import (
    ExecutionProvenance,
    FrozenModelOperation,
    ModelExecutionDispatch,
    ModelExecutionError,
    ModelExecutionObservation,
    ModelOperationResult,
    ModelTaskResult,
)

from app.api.v1.admin_inference_data_channels import (
    get_data_channel_store,
    get_deploy_job_store,
)
from app.config import settings
from app.main import app
from app.services import storage_presigning
from app.services.inference_data_channel import (
    DataChannelAccessError,
    InferenceDataChannelStore,
    TargetAwareModelExecutionPort,
    evaluate_backend_reachability,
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


def test_split_reachability_and_bidirectional_vs_channel_vs_blocked_rewriting(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(settings, "ml_backend_storage_host", "")
    store = InferenceDataChannelStore(tmp_path / "channels")
    payload = b"authorized-jpeg-bytes-for-task-1"
    digest = hashlib.sha256(payload).hexdigest()
    fake_s3 = _FakeS3Client({("accepted-inputs", "inputs/t1.jpg", "ver-1"): payload})

    reg_id = uuid.uuid4()
    project_id = uuid.uuid4()
    job_id = uuid.uuid4()
    internal_url = storage_presigning.generate_url(
        fake_s3.boto,
        "get_object",
        params={
            "Bucket": "accepted-inputs",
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
    auth_rec = store.authorize_channel(reg_id, remote_bind_port=18940, ttl_seconds=600)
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

    store.update_forwarder_state(
        reg_id,
        channel_epoch=auth_rec["channel_epoch"],
        state="connected",
        forwarder_pid=os.getpid(),
        consumer_probe_ok=True,
    )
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

    auth_a = store.authorize_channel(reg_a, remote_bind_port=18941, ttl_seconds=300)
    with pytest.raises(DataChannelAccessError) as err_no_fwd:
        store.issue_grant(
            registry_id=reg_a,
            project_id=project_id,
            job_id=job_id,
            task_id="t-1",
            bucket="accepted-inputs",
            object_key="k.jpg",
            object_version="v1",
            content_sha256=digest,
            byte_size=len(payload),
            ttl_seconds=120,
        )
    assert err_no_fwd.value.code == "data_channel_not_connected"
    store.update_forwarder_state(
        reg_a,
        channel_epoch=auth_a["channel_epoch"],
        state="connected",
        forwarder_pid=os.getpid(),
        consumer_probe_ok=True,
    )
    token, grant, _port = store.issue_grant(
        registry_id=reg_a,
        project_id=project_id,
        job_id=job_id,
        task_id="t-1",
        bucket="accepted-inputs",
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
        {("accepted-inputs", "k.jpg", "v1"): b"tampered-26-bytes-payload!"}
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
        bucket="accepted-inputs",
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
        bucket="accepted-inputs",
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
    fake_s3 = _FakeS3Client({("datasets", "d/img.jpg", None): payload})
    internal_url = storage_presigning.generate_url(
        fake_s3.boto,
        "get_object",
        params={"Bucket": "datasets", "Key": "d/img.jpg"},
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
    store = InferenceDataChannelStore(tmp_path / "channels")
    deploy_store = PluginDeployJobStore(tmp_path / "deployer")
    app.dependency_overrides[get_data_channel_store] = lambda: store
    app.dependency_overrides[get_deploy_job_store] = lambda: deploy_store

    payload = b"router-streamed-input-bytes"
    digest = hashlib.sha256(payload).hexdigest()
    fake_s3 = _FakeS3Client({("accepted-inputs", "job/img.jpg", "v9"): payload})
    monkeypatch.setattr("app.services.storage.storage_service.client", fake_s3)

    try:
        reg, _ = await create_registry_with_pool(
            db_session,
            name="ssh-remote-detector",
            url="http://10.88.0.15:18100",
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
        assert item["reachability"]["actionable_guidance"]

        authed = await httpx_client.post(
            f"/api/v1/admin/inference-data-channels/{reg.id}/authorize",
            headers=headers,
            json={"remote_bind_port": 18945, "ttl_seconds": 1800},
        )
        assert authed.status_code == 200, authed.text
        assert authed.json()["connection_state"] == "channel_authorized"
        assert authed.json()["grant_expires_at"] is not None
        store.update_forwarder_state(
            reg.id,
            channel_epoch=int(authed.json()["channel_epoch"]),
            state="connected",
            forwarder_pid=os.getpid(),
            consumer_probe_ok=True,
        )

        token, _grant, _ = store.issue_grant(
            registry_id=reg.id,
            project_id=uuid.uuid4(),
            job_id=uuid.uuid4(),
            task_id="task-9",
            bucket="accepted-inputs",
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

        disc = await httpx_client.post(
            f"/api/v1/admin/inference-data-channels/{reg.id}/disconnect",
            headers=headers,
        )
        assert disc.status_code == 200
        assert disc.json()["connection_state"] == "channel_disconnected"
        assert disc.json()["active_input_grants"] == 0

        after_disc = await httpx_client.get(
            f"/api/v1/admin/inference-data-channels/inputs/{token}",
            headers={**headers, "X-YOAO-Channel-Registry": str(reg.id)},
        )
        assert after_disc.status_code == 403
        assert payload not in after_disc.content
    finally:
        app.dependency_overrides.pop(get_data_channel_store, None)
        app.dependency_overrides.pop(get_deploy_job_store, None)


def test_fail_closed_when_s3_version_id_is_missing_or_etag_changes(tmp_path):
    store = InferenceDataChannelStore(tmp_path / "channels")
    reg_id = uuid.uuid4()
    auth_v = store.authorize_channel(reg_id, remote_bind_port=18940, ttl_seconds=300)
    store.update_forwarder_state(
        reg_id,
        channel_epoch=auth_v["channel_epoch"],
        state="connected",
        forwarder_pid=os.getpid(),
        consumer_probe_ok=True,
    )
    payload = b"versioned-payload-bytes"
    digest = hashlib.sha256(payload).hexdigest()

    _tok_v, grant_v, _ = store.issue_grant(
        registry_id=reg_id,
        project_id=uuid.uuid4(),
        job_id=uuid.uuid4(),
        task_id="t-ver",
        bucket="accepted-inputs",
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
        bucket="datasets",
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
    from app.services.inference_data_channel import prepare_bound_operation_for_backend
    from app.services.inference_topology_data import InferenceTopologyData
    from tests.conftest import create_registry_with_pool

    monkeypatch.setattr(settings, "ml_backend_storage_host", "")
    store = InferenceDataChannelStore(tmp_path / "channels")
    payload = b"single-image-interactive-bytes"
    digest = hashlib.sha256(payload).hexdigest()
    fake_s3 = _FakeS3Client({("accepted-inputs", "single/t.jpg", "v-s1"): payload})
    internal_url = storage_presigning.generate_url(
        fake_s3.boto,
        "get_object",
        params={
            "Bucket": "accepted-inputs",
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
        reg2.id, remote_bind_port=18960, ttl_seconds=600
    )
    store.update_forwarder_state(
        reg2.id,
        channel_epoch=auth_reg2["channel_epoch"],
        state="connected",
        forwarder_pid=os.getpid(),
        consumer_probe_ok=True,
    )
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
        forwarder_pid=os.getpid(),
        consumer_probe_ok=True,
    )
    store.update_forwarder_state(
        reg_id,
        channel_epoch=int(auth["channel_epoch"]),
        state="connected",
        forwarder_pid=os.getpid(),
        consumer_probe_ok=True,
    )
    chan_state, chan_report = evaluate_backend_reachability(
        endpoint_url=backend_url,
        platform_to_model_ok=True,
        platform_to_model_detail="ok",
        channel_doc=store.get_channel(reg_id),
    )
    assert chan_report.model_to_input_mode == "ssh_data_channel"
    assert chan_state == "channel_connected"

    bucket = (
        settings.minio_bucket or settings.minio_datasets_bucket or "annotation-data"
    )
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
