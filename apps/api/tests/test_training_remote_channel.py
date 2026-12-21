"""D0d API & channel tests: target-reachable storage signing, restricted SSH forwarder, resumable grants, and stale-attempt fencing."""

from __future__ import annotations

from datetime import datetime, timedelta
import hashlib
import http.server
import io
import os
from pathlib import Path
import socket
import sys
import threading
from typing import Any
from urllib.parse import urlsplit
import uuid

import boto3
import pytest

from app.config import settings
from app.db.models.training_dataset import TrainingDatasetVersion
from app.db.models.training_run import TrainingResourceLease
from app.services import storage_presigning
from app.services import training_node_registry as node_registry_mod
from app.services import training_remote_channel as remote_channel
from app.services import training_runs as training_service
from app.services import training_storage_io
from app.services.storage import storage_service
from app.services.training_dataset_bridge import content_digest
from tests.factory import create_project
from tests.trainer_plugin_fixtures import (
    ULTRALYTICS_VERSION,
    plugin_executor_claim,
    seed_enabled_trainer_plugin,
)
from tests.training_consumer_fixtures import mock_legacy_transport

_OPS_DIR = str(Path(__file__).resolve().parents[3] / "scripts/ops")
if _OPS_DIR not in sys.path:
    sys.path.insert(0, _OPS_DIR)
import training_data_channel  # noqa: E402

REMOTE_GPU = "GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
IMAGE_DIGEST = "sha256:" + "3" * 64


class _InMemoryS3Body:
    def __init__(self, payload: bytes) -> None:
        self._buf = io.BytesIO(payload)

    def read(self, length: int = -1) -> bytes:
        return self._buf.read(length)

    def close(self) -> None:
        self._buf.close()


class _InMemoryS3Client:
    def __init__(self, endpoint_url: str = "http://minio:9000") -> None:
        self.boto = boto3.client(
            "s3",
            endpoint_url=endpoint_url,
            aws_access_key_id="ak",
            aws_secret_access_key="sk",
            region_name="us-east-1",
        )
        storage_presigning.install(self)
        self.objects: dict[tuple[str, str], tuple[bytes, dict[str, str]]] = {}

    @property
    def meta(self):
        return self.boto.meta

    def generate_presigned_url(
        self, operation: str, *, Params: dict, ExpiresIn: int
    ) -> str:
        return self.boto.generate_presigned_url(
            operation, Params=Params, ExpiresIn=ExpiresIn
        )

    def put_object(
        self,
        *,
        Bucket: str,
        Key: str,
        Body: Any,
        ContentLength: int | None = None,
        Metadata: dict[str, str] | None = None,
        **_extra: Any,
    ) -> dict[str, Any]:
        raw = Body.read() if hasattr(Body, "read") else bytes(Body)
        if ContentLength is not None:
            assert len(raw) == ContentLength
        self.objects[(Bucket, Key)] = (
            raw,
            {str(k).lower(): str(v) for k, v in (Metadata or {}).items()},
        )
        return {"ETag": f'"{hashlib.md5(raw).hexdigest()}"'}

    def head_object(self, *, Bucket: str, Key: str) -> dict[str, Any]:
        raw, meta = self.objects[(Bucket, Key)]
        return {
            "ContentLength": len(raw),
            "Metadata": dict(meta),
            "ETag": f'"{hashlib.md5(raw).hexdigest()}"',
        }

    def get_object(self, *, Bucket: str, Key: str, **_extra: Any) -> dict[str, Any]:
        raw, meta = self.objects[(Bucket, Key)]
        return {
            "Body": _InMemoryS3Body(raw),
            "ContentLength": len(raw),
            "Metadata": dict(meta),
            "ETag": f'"{hashlib.md5(raw).hexdigest()}"',
        }


def test_training_storage_io_signs_target_reachable_download_and_upload_urls_without_leaking_internal_host(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "ml_backend_storage_host", "")
    raw_boto = boto3.client(
        "s3",
        endpoint_url="http://minio:9000",
        aws_access_key_id="ak",
        aws_secret_access_key="sk",
        region_name="us-east-1",
    )
    bound_non_legacy = training_storage_io._bound(
        raw_boto, "training-bucket", legacy=False
    )

    internal_get = training_storage_io.sign_download(
        bound_non_legacy,
        "projects/p1/datasets/d1/dataset.zip",
        bucket="training-bucket",
        expires_in=300,
        align=False,
    )
    assert urlsplit(internal_get).hostname == "minio"

    with storage_presigning.ml_storage_host_scope("192.168.50.10:9000"):
        reachable_get = training_storage_io.sign_download(
            bound_non_legacy,
            "projects/p1/datasets/d1/dataset.zip",
            bucket="training-bucket",
            expires_in=300,
            align=False,
            audience="ml",
        )
        reachable_put = training_storage_io.sign_upload(
            bound_non_legacy,
            "training-bucket",
            "projects/p1/runs/r1/attempts/a1/checkpoint-0001.pt",
            size=1024,
            metadata={"sha256": "a" * 64, "attempt-id": "a1"},
            expires_in=300,
            audience="ml",
        )

    assert urlsplit(reachable_get).netloc == "192.168.50.10:9000"
    assert urlsplit(reachable_put["url"]).netloc == "192.168.50.10:9000"


def test_restricted_ssh_training_forwarder_exposes_only_slot_operations_and_bypasses_http_proxy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:9")

    slot_token = "yoao_tn_slot_secret_" + "s" * 32
    slot_token_sha = hashlib.sha256(slot_token.encode("utf-8")).hexdigest()
    attempt_id = str(uuid.uuid4())
    preview_id = str(uuid.uuid4())

    for forbidden_req in (
        b"GET /api/v1/admin/training/nodes HTTP/1.1\r\n"
        + f"X-Training-Executor-Token: {slot_token}\r\n\r\n".encode(),
        b"POST /api/v1/admin/plugin-deployments HTTP/1.1\r\n"
        + f"X-Training-Executor-Token: {slot_token}\r\nContent-Length: 2\r\n\r\n{{}}".encode(),
        b"GET /api/v1/projects/123/training-runs HTTP/1.1\r\n"
        + f"X-Training-Executor-Token: {slot_token}\r\n\r\n".encode(),
        b"GET /openapi.json HTTP/1.1\r\n"
        + f"X-Training-Executor-Token: {slot_token}\r\n\r\n".encode(),
        b"GET /health HTTP/1.1\r\n\r\n",
        b"POST /api/v1/internal/training/claim HTTP/1.1\r\nContent-Length: 2\r\n\r\n{}",
        f"POST /api/v1/internal/training/previews/{preview_id}/heartbeat HTTP/1.1\r\n"
        f"X-Training-Executor-Token: {slot_token}\r\nContent-Length: 2\r\n\r\n{{}}".encode(),
        b"GET /training-data/inputs/valid_grant_token_12345?admin=1 HTTP/1.1\r\n\r\n",
        b"GET /training-data/inputs/../admin HTTP/1.1\r\n\r\n",
    ):
        left, right = socket.socketpair()
        stats: dict[str, int] = {}
        called = False

        def _never_called(*_a: Any) -> Any:
            nonlocal called
            called = True
            raise AssertionError("forwarder must never be invoked on rejected request")

        t = threading.Thread(
            target=training_data_channel.handle_forwarded_training_stream,
            args=(right,),
            kwargs={
                "forwarder": _never_called,
                "allowed_purpose": "training",
                "expected_token_sha256": slot_token_sha,
                "stats": stats,
            },
        )
        t.start()
        left.sendall(forbidden_req)
        raw_reply = left.recv(4096)
        left.close()
        t.join(timeout=3)
        assert not called
        assert raw_reply.startswith(b"HTTP/1.1 403 Forbidden\r\n")
        assert b"Content-Length: 0\r\n" in raw_reply
        assert raw_reply.endswith(b"\r\n\r\n")
        assert stats.get("rejected_requests") == 1

    received_upstream: list[tuple[str, str, dict[str, str], bytes]] = []

    class _UpstreamHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args: Any) -> None:
            return

        def _record_and_reply(self, method: str) -> None:
            clen = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(clen) if clen > 0 else b""
            hdrs = {k.lower(): v for k, v in self.headers.items()}
            received_upstream.append((method, self.path, hdrs, body))
            if method == "POST":
                out = b'{"stop":false,"reason":null}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)
            elif method == "GET":
                out = b"range-slice-bytes"
                self.send_response(206)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Range", "bytes 0-16/100")
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)
            elif method == "HEAD":
                self.send_response(200)
                self.send_header("Upload-Offset", "16")
                self.send_header("Upload-Length", "32")
                self.send_header("Content-Length", "0")
                self.end_headers()
            elif method == "PUT":
                self.send_response(200)
                self.send_header("Upload-Offset", "32")
                self.send_header("X-YOAO-Upload-Confirmed", "true")
                self.send_header("Content-Length", "0")
                self.end_headers()

        def do_POST(self) -> None:
            self._record_and_reply("POST")

        def do_GET(self) -> None:
            self._record_and_reply("GET")

        def do_HEAD(self) -> None:
            self._record_and_reply("HEAD")

        def do_PUT(self) -> None:
            self._record_and_reply("PUT")

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _UpstreamHandler)
    port = server.server_address[1]
    srv_thread = threading.Thread(target=server.serve_forever, daemon=True)
    srv_thread.start()
    try:
        api_base = f"http://127.0.0.1:{port}"

        def _forward(
            parsed: training_data_channel.ParsedRestrictedTrainingRequest, body: bytes
        ) -> training_data_channel.UpstreamForwardResult:
            return training_data_channel.forward_restricted_training_request_to_api(
                api_base_url=api_base,
                parsed=parsed,
                body=body,
                fallback_executor_token=slot_token,
            )

        for req_bytes, expected_status in (
            (
                f"POST /api/v1/internal/training/attempts/{attempt_id}/heartbeat HTTP/1.1\r\n"
                f"X-Training-Executor-Token: {slot_token}\r\n"
                "Content-Length: 13\r\n\r\n"
                '{"events":[]}'.encode(),
                b"HTTP/1.1 200 OK",
            ),
            (
                f"GET /training-data/inputs/grant_token_abcdef123456 HTTP/1.1\r\n"
                f"X-Training-Executor-Token: {slot_token}\r\n"
                "Range: bytes=0-16\r\n\r\n".encode(),
                b"HTTP/1.1 206 Partial Content",
            ),
            (
                f"HEAD /training-data/uploads/grant_upload_abcdef123456 HTTP/1.1\r\n"
                f"X-Training-Executor-Token: {slot_token}\r\n\r\n".encode(),
                b"HTTP/1.1 200 OK",
            ),
            (
                f"PUT /training-data/uploads/grant_upload_abcdef123456 HTTP/1.1\r\n"
                f"X-Training-Executor-Token: {slot_token}\r\n"
                "Content-Range: bytes 16-31/32\r\n"
                "Content-Length: 16\r\n\r\n"
                "0123456789abcdef".encode(),
                b"HTTP/1.1 200 OK",
            ),
        ):
            left, right = socket.socketpair()
            t = threading.Thread(
                target=training_data_channel.handle_forwarded_training_stream,
                args=(right,),
                kwargs={
                    "forwarder": _forward,
                    "allowed_purpose": "training",
                    "expected_token_sha256": slot_token_sha,
                },
            )
            t.start()
            left.sendall(req_bytes)
            chunks = []
            while piece := left.recv(4096):
                chunks.append(piece)
            left.close()
            t.join(timeout=3)
            full_reply = b"".join(chunks)
            assert full_reply.startswith(expected_status), full_reply
        assert len(received_upstream) == 4
        assert received_upstream[1][2].get("range") == "bytes=0-16"
        assert received_upstream[3][2].get("content-range") == "bytes 16-31/32"
        assert received_upstream[3][3] == b"0123456789abcdef"

        wrong_token = "wrong-executor-secret-" + "x" * 32
        for unpinned_or_wrong in (
            b"GET /training-data/inputs/grant_token_abcdef123456 HTTP/1.1\r\n\r\n",
            f"GET /training-data/inputs/grant_token_abcdef123456 HTTP/1.1\r\nX-Training-Executor-Token: {wrong_token}\r\n\r\n".encode(),
            b"HEAD /training-data/uploads/grant_upload_abcdef123456 HTTP/1.1\r\n\r\n",
            f"HEAD /training-data/uploads/grant_upload_abcdef123456 HTTP/1.1\r\nX-Training-Executor-Token: {wrong_token}\r\n\r\n".encode(),
            b"PUT /training-data/uploads/grant_upload_abcdef123456 HTTP/1.1\r\nContent-Length: 4\r\n\r\ndata",
            f"PUT /training-data/uploads/grant_upload_abcdef123456 HTTP/1.1\r\nX-Training-Executor-Token: {wrong_token}\r\nContent-Length: 4\r\n\r\ndata".encode(),
        ):
            left, right = socket.socketpair()
            t = threading.Thread(
                target=training_data_channel.handle_forwarded_training_stream,
                args=(right,),
                kwargs={
                    "forwarder": _forward,
                    "allowed_purpose": "training",
                    "expected_token_sha256": slot_token_sha,
                },
            )
            t.start()
            left.sendall(unpinned_or_wrong)
            chunks = []
            while piece := left.recv(4096):
                chunks.append(piece)
            left.close()
            t.join(timeout=3)
            rejected_reply = b"".join(chunks)
            assert rejected_reply.startswith(b"HTTP/1.1 403 Forbidden"), rejected_reply
            assert rejected_reply.endswith(b"\r\n\r\n"), rejected_reply
        assert len(received_upstream) == 4
    finally:
        server.shutdown()
        server.server_close()


async def _seed_remote_frozen_dataset(
    db_session, owner, fake_s3: _InMemoryS3Client
) -> tuple[Any, TrainingDatasetVersion, dict[str, bytes]]:
    project = await create_project(db_session, owner_id=owner.id)
    t1, t2 = str(uuid.uuid4()), str(uuid.uuid4())
    img1 = b"\xff\xd8\xff\xe0" + b"train-sample-image-bytes-" * 8
    img2 = b"\xff\xd8\xff\xe0" + b"valid-sample-image-bytes-" * 8
    ann1 = [
        {
            "id": str(uuid.uuid4()),
            "version": 1,
            "class_name": "car",
            "tool_unit_id": "bbox",
            "geometry": {"type": "bbox", "x": 0.1, "y": 0.1, "w": 0.4, "h": 0.4},
        }
    ]
    ann2 = [
        {
            "id": str(uuid.uuid4()),
            "version": 1,
            "class_name": "car",
            "tool_unit_id": "bbox",
            "geometry": {"type": "bbox", "x": 0.2, "y": 0.2, "w": 0.3, "h": 0.3},
        }
    ]
    from app.services.training_dataset_bridge import detection_labels

    lbl1 = detection_labels(ann1, ["car"])
    lbl2 = detection_labels(ann2, ["car"])
    snapshot = {
        "schema": 1,
        "classes": ["car"],
        "samples": [
            {"task_id": t1, "annotations": ann1},
            {"task_id": t2, "annotations": ann2},
        ],
    }
    manifest_samples = [
        {
            "task_id": t1,
            "split": "train",
            "image_path": f"images/train/{t1}.jpg",
            "label_path": f"labels/train/{t1}.txt",
            "sha256": hashlib.sha256(img1).hexdigest(),
            "label_sha256": hashlib.sha256(lbl1.encode("utf-8")).hexdigest(),
            "width": 64,
            "height": 64,
            "size_bytes": len(img1),
        },
        {
            "task_id": t2,
            "split": "val",
            "image_path": f"images/val/{t2}.jpg",
            "label_path": f"labels/val/{t2}.txt",
            "sha256": hashlib.sha256(img2).hexdigest(),
            "label_sha256": hashlib.sha256(lbl2.encode("utf-8")).hexdigest(),
            "width": 64,
            "height": 64,
            "size_bytes": len(img2),
        },
    ]
    manifest: dict[str, Any] = {
        "schema": 1,
        "format": "ultralytics-detection",
        "classes": ["car"],
        "samples": manifest_samples,
        "validation_digest": "d" * 64,
    }
    manifest["content_digest"] = content_digest(manifest)
    pkg_bytes = b"PK\x03\x04fake-archive-bytes"
    dataset = TrainingDatasetVersion(
        project_id=project.id,
        creator_id=owner.id,
        request_id=uuid.uuid4(),
        request_digest="a" * 64,
        snapshot_digest=content_digest(snapshot),
        name="RemoteFrozenV1",
        snapshot=snapshot,
        status="pending",
        manifest=manifest,
        package_key="pending/dataset.zip",
        package_sha256=hashlib.sha256(pkg_bytes).hexdigest(),
        size_bytes=len(pkg_bytes),
    )
    db_session.add(dataset)
    await db_session.flush()
    from app.services.training_dataset_storage import allocate

    ref = await allocate(db_session, dataset)
    dataset.status = "ready"
    dataset.package_key = ref["prefix"] + "dataset.zip"
    await db_session.flush()

    bucket = ref["bucket"]
    fake_s3.put_object(Bucket=bucket, Key=dataset.package_key, Body=pkg_bytes)
    fake_s3.put_object(Bucket=bucket, Key=f"{ref['prefix']}media/{t1}", Body=img1)
    fake_s3.put_object(Bucket=bucket, Key=f"{ref['prefix']}media/{t2}", Body=img2)
    return project, dataset, {t1: img1, t2: img2, "archive": pkg_bytes}


@pytest.mark.asyncio
async def test_remote_training_blocked_vs_bidirectional_lan_vs_outbound_ssh_channel_resumable_and_fenced(
    db_session,
    httpx_client,
    super_admin,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    admin, admin_token = super_admin
    admin_headers = {"Authorization": f"Bearer {admin_token}"}

    mock_legacy_transport(monkeypatch)
    default_ep = (
        f"{'https' if settings.minio_use_ssl else 'http'}://{settings.minio_endpoint}"
    )
    fake_s3 = _InMemoryS3Client(endpoint_url=default_ep)
    monkeypatch.setattr(storage_service, "client", fake_s3)
    monkeypatch.setattr(settings, "ml_backend_storage_host", "")
    monkeypatch.setattr(settings, "training_enabled", True)
    monkeypatch.setattr(
        settings, "training_executor_token", "global-executor-secret-" + "g" * 32
    )
    monkeypatch.setattr(settings, "training_node_id", "local")
    monkeypatch.setattr(settings, "training_gpu_uuid", "")

    reg_base = tmp_path / "ops"
    monkeypatch.setattr(
        node_registry_mod,
        "training_nodes_registry_path",
        lambda base_dir=None: (
            (base_dir or reg_base) / "training-nodes" / "registry.json"
        ),
    )
    channel_store = remote_channel.TrainingRemoteChannelStore(
        reg_base / "training-data-channels"
    )
    remote_channel.set_training_channel_store_override(channel_store)
    try:
        reg = node_registry_mod.TrainingNodeRegistry()
        provisioned = reg.provision_node(
            node_id="remote-ssh-1",
            host="10.88.1.50",
            install_mode="ssh",
            api_base_url="http://127.0.0.1:19444",
            gpus=[{"physical_gpu_uuid": REMOTE_GPU}],
            include_raw_tokens=True,
        )
        tokens_by_purpose = {
            item["purpose"]: item["token"] for item in provisioned["_issued_slots"]
        }
        train_slot_token = tokens_by_purpose["training"]
        preview_slot_token = tokens_by_purpose["preview"]
        remote_resource_id = f"remote-ssh-1/{REMOTE_GPU}"

        await seed_enabled_trainer_plugin(
            db_session,
            framework_id="ultralytics",
            framework_version=ULTRALYTICS_VERSION,
            image_digest=IMAGE_DIGEST,
            base_models={"yolo11n": {"sha256": "2" * 64, "filename": "yolo11n.pt"}},
        )
        from training_contract.input_membership import (
            POLICY_DIGEST as INPUT_POLICY_DIGEST,
        )

        remote_extra_runtime = {
            "input_receipt_policy_digest": INPUT_POLICY_DIGEST,
            "training_saved_prefix_schema": 2,
        }
        claim_template = plugin_executor_claim(
            resource_id=remote_resource_id,
            gpu_uuid=REMOTE_GPU,
            image_digest=IMAGE_DIGEST,
            extra_runtime=remote_extra_runtime,
        )
        await db_session.merge(
            TrainingResourceLease(
                resource_id=remote_resource_id,
                executor_id=claim_template.executor_id,
                last_seen_at=training_service.now(),
                runtime=claim_template.runtime,
            )
        )
        await db_session.flush()

        project, dataset, sample_bytes = await _seed_remote_frozen_dataset(
            db_session, admin, fake_s3
        )
        await db_session.commit()

        async def _enqueue_run(name: str) -> dict[str, Any]:
            body: dict[str, Any] = {
                "name": name,
                "dataset_id": str(dataset.id),
                "request_id": str(uuid.uuid4()),
                "parameters": {"epochs": 3},
            }
            pf = await httpx_client.post(
                f"/api/v1/projects/{project.id}/training-runs:preflight",
                headers=admin_headers,
                json=body,
            )
            assert pf.status_code == 200, pf.text
            body["preflight_digest"] = pf.json()["config_digest"]
            cr = await httpx_client.post(
                f"/api/v1/projects/{project.id}/training-runs",
                headers=admin_headers,
                json=body,
            )
            assert cr.status_code == 202, cr.text
            return cr.json()

        run_blocked = await _enqueue_run("BlockedRemoteRun")
        blocked_claim = plugin_executor_claim(
            resource_id=remote_resource_id,
            gpu_uuid=REMOTE_GPU,
            image_digest=IMAGE_DIGEST,
            extra_runtime=remote_extra_runtime,
        )
        blocked_resp = await httpx_client.post(
            "/api/v1/internal/training/claim",
            headers={"X-Training-Executor-Token": train_slot_token},
            json=blocked_claim.model_dump(mode="json"),
        )
        assert blocked_resp.status_code == 409, blocked_resp.text
        assert (
            blocked_resp.json()["detail"]["code"]
            == "remote_training_return_path_unavailable"
        )
        assert "guidance" in blocked_resp.json()["detail"]

        set_host = await httpx_client.put(
            "/api/v1/admin/training/nodes/remote-ssh-1/data-channel/storage-host",
            headers=admin_headers,
            json={"target_storage_host": "10.88.1.1:9000"},
        )
        assert set_host.status_code == 200, set_host.text

        lan_claim_resp = await httpx_client.post(
            "/api/v1/internal/training/claim",
            headers={"X-Training-Executor-Token": train_slot_token},
            json=blocked_claim.model_dump(mode="json"),
        )
        assert lan_claim_resp.status_code == 200, lan_claim_resp.text
        lan_assign = lan_claim_resp.json()["assignment"]
        assert lan_assign["run_id"] == run_blocked["id"]
        assert urlsplit(lan_assign["dataset_url"]).netloc == "10.88.1.1:9000"
        assert "dataset_sync" in lan_assign
        for member in lan_assign["dataset_sync"]["members"]:
            assert urlsplit(member["image_url"]).netloc == "10.88.1.1:9000"
            assert "minio" not in member["image_url"]
            assert "127.0.0.1" not in member["image_url"]

        lan_fence = {
            "executor_id": blocked_claim.executor_id,
            "boot_id": str(blocked_claim.boot_id),
            "lease_token": lan_assign["lease_token"],
        }
        lan_up = await httpx_client.post(
            f"/api/v1/internal/training/attempts/{lan_assign['attempt_id']}/checkpoints",
            headers={"X-Training-Executor-Token": train_slot_token},
            json={
                **lan_fence,
                "artifacts": [
                    {
                        "name": "checkpoint-0001.pt",
                        "role": "checkpoint",
                        "sha256": "a" * 64,
                        "size_bytes": 32,
                        "epoch": 1,
                    }
                ],
            },
        )
        assert lan_up.status_code == 200, lan_up.text
        assert (
            urlsplit(lan_up.json()["checkpoint-0001.pt"]["url"]).netloc
            == "10.88.1.1:9000"
        )

        fin_lan = await httpx_client.post(
            f"/api/v1/internal/training/attempts/{lan_assign['attempt_id']}/finish",
            headers={"X-Training-Executor-Token": train_slot_token},
            json={**lan_fence, "status": "failed", "process_exited": True},
        )
        assert fin_lan.status_code == 200, fin_lan.text

        clear_host = await httpx_client.put(
            "/api/v1/admin/training/nodes/remote-ssh-1/data-channel/storage-host",
            headers=admin_headers,
            json={"target_storage_host": None},
        )
        assert clear_host.status_code == 200
        auth_ch = channel_store.authorize_channel(
            "remote-ssh-1",
            remote_bind_port=19444,
            ttl_seconds=1800,
            owner_runner_id="runner-1",
        )
        res_before_connect = remote_channel.resolve_resource_transport(
            remote_resource_id, store=channel_store
        )
        assert res_before_connect.mode == "blocked"
        channel_store.update_forwarder_state(
            "remote-ssh-1",
            channel_epoch=auth_ch["channel_epoch"],
            owner_runner_id="runner-1",
            state="connected",
            forwarder_pid=os.getpid(),
            consumer_probe_ok=True,
            control_path_verified=True,
        )

        run_ssh = await _enqueue_run("OutboundSshRemoteRun")
        ssh_claim = plugin_executor_claim(
            resource_id=remote_resource_id,
            gpu_uuid=REMOTE_GPU,
            image_digest=IMAGE_DIGEST,
            extra_runtime=remote_extra_runtime,
        )
        ssh_claim_resp = await httpx_client.post(
            "/api/v1/internal/training/claim",
            headers={"X-Training-Executor-Token": train_slot_token},
            json=ssh_claim.model_dump(mode="json"),
        )
        assert ssh_claim_resp.status_code == 200, ssh_claim_resp.text
        ssh_assign = ssh_claim_resp.json()["assignment"]
        assert ssh_assign["run_id"] == run_ssh["id"]
        assert ssh_assign["lease_ttl_seconds"] > 0
        assert ssh_assign["dataset_url"].startswith(
            "http://127.0.0.1:19444/training-data/inputs/"
        )
        first_member = ssh_assign["dataset_sync"]["members"][0]
        assert first_member["image_url"].startswith(
            "http://127.0.0.1:19444/training-data/inputs/"
        )
        input_grant_tok = first_member["image_url"].rsplit("/", 1)[-1]
        expected_member_bytes = sample_bytes[first_member["task_id"]]

        cross_purpose_read = await httpx_client.get(
            f"/api/v1/internal/training/channel/inputs/{input_grant_tok}",
            headers={"X-Training-Executor-Token": preview_slot_token},
        )
        assert cross_purpose_read.status_code == 403
        assert cross_purpose_read.json()["detail"]["code"] == "grant_purpose_mismatch"
        assert expected_member_bytes not in cross_purpose_read.content

        part1 = await httpx_client.get(
            f"/api/v1/internal/training/channel/inputs/{input_grant_tok}",
            headers={
                "X-Training-Executor-Token": train_slot_token,
                "Range": "bytes=0-15",
            },
        )
        assert part1.status_code == 206
        assert part1.content == expected_member_bytes[:16]
        part2 = await httpx_client.get(
            f"/api/v1/internal/training/channel/inputs/{input_grant_tok}",
            headers={
                "X-Training-Executor-Token": train_slot_token,
                "Range": "bytes=16-",
            },
        )
        assert part2.status_code == 206
        assert part1.content + part2.content == expected_member_bytes

        ssh_attempt_id = ssh_assign["attempt_id"]
        ssh_fence = {
            "executor_id": ssh_claim.executor_id,
            "boot_id": str(ssh_claim.boot_id),
            "lease_token": ssh_assign["lease_token"],
        }
        cp_bytes = b"confirmed-checkpoint-epoch-1-payload-bytes"
        cp_sha = hashlib.sha256(cp_bytes).hexdigest()
        cp_auth = await httpx_client.post(
            f"/api/v1/internal/training/attempts/{ssh_attempt_id}/checkpoints",
            headers={"X-Training-Executor-Token": train_slot_token},
            json={
                **ssh_fence,
                "artifacts": [
                    {
                        "name": "checkpoint-0001.pt",
                        "role": "checkpoint",
                        "sha256": cp_sha,
                        "size_bytes": len(cp_bytes),
                        "epoch": 1,
                    }
                ],
            },
        )
        assert cp_auth.status_code == 200, cp_auth.text
        cp_target = cp_auth.json()["checkpoint-0001.pt"]
        assert cp_target["resumable"] is True
        assert cp_target["url"].startswith(
            "http://127.0.0.1:19444/training-data/uploads/"
        )
        up_grant_tok = cp_target["url"].rsplit("/", 1)[-1]

        half = len(cp_bytes) // 2
        put1 = await httpx_client.put(
            f"/api/v1/internal/training/channel/uploads/{up_grant_tok}",
            headers={
                "X-Training-Executor-Token": train_slot_token,
                "Content-Range": f"bytes 0-{half - 1}/{len(cp_bytes)}",
            },
            content=cp_bytes[:half],
        )
        assert put1.status_code == 204
        assert put1.headers["Upload-Offset"] == str(half)

        head_off = await httpx_client.head(
            f"/api/v1/internal/training/channel/uploads/{up_grant_tok}",
            headers={"X-Training-Executor-Token": train_slot_token},
        )
        assert head_off.status_code == 200
        assert head_off.headers["Upload-Offset"] == str(half)

        put2 = await httpx_client.put(
            f"/api/v1/internal/training/channel/uploads/{up_grant_tok}",
            headers={
                "X-Training-Executor-Token": train_slot_token,
                "Content-Range": f"bytes {half}-{len(cp_bytes) - 1}/{len(cp_bytes)}",
            },
            content=cp_bytes[half:],
        )
        assert put2.status_code == 200
        assert put2.headers["X-YOAO-Upload-Confirmed"] == "true"

        log_bytes = b"remote training log before lease expiry\n"
        log_sha = hashlib.sha256(log_bytes).hexdigest()
        up_all = await httpx_client.post(
            f"/api/v1/internal/training/attempts/{ssh_attempt_id}/uploads",
            headers={"X-Training-Executor-Token": train_slot_token},
            json={
                **ssh_fence,
                "artifacts": [
                    {
                        "name": "checkpoint-0001.pt",
                        "role": "checkpoint",
                        "sha256": cp_sha,
                        "size_bytes": len(cp_bytes),
                        "epoch": 1,
                    },
                    {
                        "name": "train.log",
                        "role": "log",
                        "sha256": log_sha,
                        "size_bytes": len(log_bytes),
                    },
                ],
            },
        )
        assert up_all.status_code == 200, up_all.text
        log_grant_tok = up_all.json()["train.log"]["url"].rsplit("/", 1)[-1]

        lease_row = await db_session.get(TrainingResourceLease, remote_resource_id)
        assert lease_row is not None
        force_rel = await httpx_client.post(
            "/api/v1/admin/training/leases/force-release",
            headers=admin_headers,
            json={
                "resource_id": remote_resource_id,
                "expected_attempt_id": ssh_attempt_id,
                "expected_fence_epoch": lease_row.fence_epoch,
                "reason": "lease expired during prolonged control disconnect",
            },
        )
        assert force_rel.status_code == 200, force_rel.text

        stale_chunk_put = await httpx_client.put(
            f"/api/v1/internal/training/channel/uploads/{log_grant_tok}",
            headers={"X-Training-Executor-Token": train_slot_token},
            content=log_bytes,
        )
        assert stale_chunk_put.status_code == 409
        assert stale_chunk_put.json()["detail"]["code"] == "stale_attempt"

        stale_finish = await httpx_client.post(
            f"/api/v1/internal/training/attempts/{ssh_attempt_id}/finish",
            headers={"X-Training-Executor-Token": train_slot_token},
            json={**ssh_fence, "status": "succeeded", "process_exited": True},
        )
        assert stale_finish.status_code == 409

        run_resumable = await _enqueue_run("ResumableSshRemoteRun")
        resumable_claim_1 = plugin_executor_claim(
            resource_id=remote_resource_id,
            gpu_uuid=REMOTE_GPU,
            image_digest=IMAGE_DIGEST,
            extra_runtime=remote_extra_runtime,
        )
        resumable_claim_1_resp = await httpx_client.post(
            "/api/v1/internal/training/claim",
            headers={"X-Training-Executor-Token": train_slot_token},
            json=resumable_claim_1.model_dump(mode="json"),
        )
        assert resumable_claim_1_resp.status_code == 200, resumable_claim_1_resp.text
        resumable_assign_1 = resumable_claim_1_resp.json()["assignment"]
        attempt_1_id = resumable_assign_1["attempt_id"]
        fence_1 = {
            "executor_id": resumable_claim_1.executor_id,
            "boot_id": str(resumable_claim_1.boot_id),
            "lease_token": resumable_assign_1["lease_token"],
        }
        resume_cp_bytes = b"prior-attempt-confirmed-checkpoint-bytes-over-ssh"
        resume_cp_sha = hashlib.sha256(resume_cp_bytes).hexdigest()
        resume_cp_auth = await httpx_client.post(
            f"/api/v1/internal/training/attempts/{attempt_1_id}/checkpoints",
            headers={"X-Training-Executor-Token": train_slot_token},
            json={
                **fence_1,
                "artifacts": [
                    {
                        "name": "checkpoint-0001.pt",
                        "role": "checkpoint",
                        "sha256": resume_cp_sha,
                        "size_bytes": len(resume_cp_bytes),
                        "epoch": 1,
                    }
                ],
            },
        )
        assert resume_cp_auth.status_code == 200, resume_cp_auth.text
        resume_up_tok = resume_cp_auth.json()["checkpoint-0001.pt"]["url"].rsplit(
            "/", 1
        )[-1]
        resume_put = await httpx_client.put(
            f"/api/v1/internal/training/channel/uploads/{resume_up_tok}",
            headers={"X-Training-Executor-Token": train_slot_token},
            content=resume_cp_bytes,
        )
        assert resume_put.status_code == 200
        recover_1 = await httpx_client.post(
            f"/api/v1/internal/training/attempts/{attempt_1_id}/recover",
            headers={"X-Training-Executor-Token": train_slot_token},
            json={
                **fence_1,
                "new_boot_id": str(uuid.uuid4()),
                "exclusive_resource_lock": True,
                "process_exited": True,
            },
        )
        assert recover_1.status_code == 200, recover_1.text
        resume_api = await httpx_client.post(
            f"/api/v1/projects/{project.id}/training-runs/{run_resumable['id']}/resume",
            headers=admin_headers,
        )
        assert resume_api.status_code == 202, resume_api.text
        resumable_claim_2 = plugin_executor_claim(
            resource_id=remote_resource_id,
            gpu_uuid=REMOTE_GPU,
            image_digest=IMAGE_DIGEST,
            extra_runtime=remote_extra_runtime,
        )
        resumable_claim_2_resp = await httpx_client.post(
            "/api/v1/internal/training/claim",
            headers={"X-Training-Executor-Token": train_slot_token},
            json=resumable_claim_2.model_dump(mode="json"),
        )
        assert resumable_claim_2_resp.status_code == 200, resumable_claim_2_resp.text
        resumable_assign_2 = resumable_claim_2_resp.json()["assignment"]
        assert resumable_assign_2["attempt_id"] != attempt_1_id
        assert resumable_assign_2["resume"]["url"].startswith(
            "http://127.0.0.1:19444/training-data/inputs/"
        )
        resume_read_tok = resumable_assign_2["resume"]["url"].rsplit("/", 1)[-1]
        resume_read_resp = await httpx_client.get(
            f"/api/v1/internal/training/channel/inputs/{resume_read_tok}",
            headers={"X-Training-Executor-Token": train_slot_token},
        )
        assert resume_read_resp.status_code == 200, resume_read_resp.text
        assert resume_read_resp.content == resume_cp_bytes

        disc = await httpx_client.post(
            "/api/v1/admin/training/nodes/remote-ssh-1/data-channel/disconnect",
            headers=admin_headers,
            json={"reason": "session_complete"},
        )
        assert disc.status_code == 200
        after_disc = await httpx_client.get(
            f"/api/v1/internal/training/channel/inputs/{input_grant_tok}",
            headers={"X-Training-Executor-Token": train_slot_token},
        )
        assert after_disc.status_code == 403
        assert after_disc.json()["detail"]["code"] == "training_channel_disconnected"
        assert expected_member_bytes not in after_disc.content
    finally:
        remote_channel.set_training_channel_store_override(None)


@pytest.mark.parametrize("direction", ["read", "write"])
def test_training_channel_fences_grants_and_blocks_ambient_lan_fallback(
    tmp_path, monkeypatch, direction
):
    monkeypatch.setattr(settings, "ml_backend_storage_host", "10.88.1.1:9000")
    store = remote_channel.TrainingRemoteChannelStore(tmp_path)
    node_id = "remote-gpu"
    resource_id = f"{node_id}/gpu-0"
    store.configure_direct_storage_host(node_id, target_storage_host="10.88.1.2:9000")
    auth = store.authorize_channel(
        node_id, remote_bind_port=19444, owner_runner_id="runner-1"
    )
    report = dict(
        channel_epoch=auth["channel_epoch"],
        owner_runner_id="runner-1",
        state="connected",
        forwarder_pid=os.getpid(),
    )
    assert store.update_forwarder_state(node_id, **report) is None
    report.update(consumer_probe_ok=True, control_path_verified=True)
    for change in (
        {"consumer_probe_ok": None},
        {"control_path_verified": None},
        {"owner_runner_id": None},
        {"owner_runner_id": "other"},
        {"forwarder_pid": 1},
    ):
        assert store.update_forwarder_state(node_id, **{**report, **change}) is None
    assert store.get_channel(node_id)["state"] == "authorized"
    assert (
        remote_channel.resolve_resource_transport(resource_id, store=store).mode
        == "blocked"
    )

    connected = store.update_forwarder_state(node_id, **report)
    resolution = remote_channel.resolve_resource_transport(resource_id, store=store)
    assert resolution.mode == "ssh_data_channel"
    binding = dict(
        direction=direction,
        purpose="training",
        node_id=node_id,
        resource_id=resource_id,
        expected_channel_epoch=resolution.channel_epoch,
        project_id=uuid.uuid4(),
        subject_id=uuid.uuid4(),
        lease_fence_epoch=1,
        owner_purpose="training-run",
        owner_id=uuid.uuid4(),
        artifact_name="checkpoint.pt",
        bucket="training-bucket",
        object_key="k/checkpoint.pt",
        content_sha256="a" * 64,
        size_bytes=128,
    )
    token, grant, _ = store.issue_grant(**binding)
    now = datetime.fromisoformat(connected["last_heartbeat_at"]) + timedelta(seconds=40)
    monkeypatch.setattr(remote_channel, "_utc_now", lambda: now)
    assert store.authorize_grant_token(token, expected_direction=direction) == grant
    now += timedelta(seconds=1)
    assert store.update_forwarder_state(node_id, **report) is None
    assert (
        remote_channel.resolve_resource_transport(
            resource_id, store=store, owner_endpoint_url="http://10.88.1.3:9000"
        ).mode
        == "blocked"
    )
    with pytest.raises(remote_channel.TrainingChannelError) as read:
        store.authorize_grant_token(token, expected_direction=direction)
    assert read.value.status_code == 403
    with pytest.raises(remote_channel.TrainingChannelError) as issue:
        store.issue_grant(**binding)
    assert issue.value.status_code == 409

    renewed = store.authorize_channel(
        node_id, remote_bind_port=19445, owner_runner_id="runner-1"
    )
    assert store.update_forwarder_state(node_id, **report) is None
    report["channel_epoch"] = renewed["channel_epoch"]
    store.update_forwarder_state(node_id, **report)
    with pytest.raises(remote_channel.TrainingChannelError) as stale_route:
        store.issue_grant(**binding)
    assert stale_route.value.code == "training_channel_changed"
    with pytest.raises(remote_channel.TrainingChannelError) as old_grant:
        store.authorize_grant_token(token, expected_direction=direction)
    assert old_grant.value.code == "training_channel_disconnected"

    store.update_forwarder_state(
        node_id,
        state="disconnected",
        owner_runner_id="runner-1",
        channel_epoch=renewed["channel_epoch"],
    )
    assert store.update_forwarder_state(node_id, **report) is None
    assert (
        remote_channel.resolve_resource_transport(resource_id, store=store).mode
        == "blocked"
    )
    store.configure_direct_storage_host(node_id, target_storage_host="10.88.1.4:9000")
    direct = remote_channel.resolve_resource_transport(resource_id, store=store)
    assert (
        direct.mode == "direct_url" and direct.target_storage_host == "10.88.1.4:9000"
    )


def test_h3_control_channel_api_url_ttl_caps_and_data_only_rejection(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(settings, "ml_backend_storage_host", "")
    env_lines = node_registry_mod.build_slot_supervisor_env_lines(
        node_id="remote-h3-node",
        api_base_url="http://192.168.1.10:8000",
        slot={
            "slot_id": "gpu-0",
            "purpose": "training",
            "device_kind": "gpu",
            "physical_gpu_uuid": REMOTE_GPU,
            "state_dir": "/var/lib/yoao-training-executor/gpu-0",
        },
        token_file_path="/etc/yoao/training-slots/gpu-0.token",
        control_channel_port=19444,
    )
    assert (
        "TRAINING_API_URL=http://127.0.0.1:19444/api/v1/internal/training" in env_lines
    )

    store = remote_channel.TrainingRemoteChannelStore(tmp_path / "train-ch")
    auth = store.authorize_channel(
        "remote-h3-node",
        remote_bind_port=19444,
        ttl_seconds=900,
        owner_runner_id="runner-1",
    )
    assert auth["state"] == "authorized"
    store.update_forwarder_state(
        "remote-h3-node",
        channel_epoch=auth["channel_epoch"],
        owner_runner_id="runner-1",
        state="connected",
        forwarder_pid=os.getpid(),
        consumer_probe_ok=True,
        control_path_verified=False,
    )
    res_data_only = remote_channel.resolve_resource_transport(
        f"remote-h3-node/gpu:{REMOTE_GPU}", store=store
    )
    assert res_data_only.mode == "blocked"

    store.update_forwarder_state(
        "remote-h3-node",
        channel_epoch=auth["channel_epoch"],
        owner_runner_id="runner-1",
        state="connected",
        forwarder_pid=os.getpid(),
        consumer_probe_ok=True,
        control_path_verified=True,
    )
    _tok_r, grant_r, _port = store.issue_grant(
        direction="read",
        purpose="training",
        node_id="remote-h3-node",
        resource_id=f"remote-h3-node/gpu:{REMOTE_GPU}",
        project_id=uuid.uuid4(),
        subject_id=uuid.uuid4(),
        lease_fence_epoch=1,
        owner_purpose="training-dataset",
        owner_id=uuid.uuid4(),
        artifact_name="dataset.zip",
        bucket="training-bucket",
        object_key="k/dataset.zip",
        content_sha256="a" * 64,
        size_bytes=128,
        ttl_seconds=3600,
    )
    assert (grant_r.expires_at - grant_r.created_at).total_seconds() <= 600.5

    _tok_p, grant_p, _port = store.issue_grant(
        direction="write",
        purpose="preview",
        node_id="remote-h3-node",
        resource_id="remote-h3-node/preview:cpu",
        project_id=uuid.uuid4(),
        subject_id=uuid.uuid4(),
        lease_fence_epoch=1,
        owner_purpose="training-preview",
        owner_id=uuid.uuid4(),
        artifact_name="preview-0.png",
        bucket="training-bucket",
        object_key="k/preview-0.png",
        content_sha256="b" * 64,
        size_bytes=64,
        ttl_seconds=600,
    )
    assert (grant_p.expires_at - grant_p.created_at).total_seconds() <= 60.5
