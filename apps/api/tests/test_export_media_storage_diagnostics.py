"""Redacted diagnostic logging and accounting correlation for export media writes."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import hashlib
import http.client
from io import BytesIO
import json
import logging
import ssl
import tempfile
from types import SimpleNamespace
import uuid

from botocore.exceptions import (
    ClientError,
    ConnectTimeoutError,
    ConnectionClosedError,
    EndpointConnectionError,
    HTTPClientError,
    ReadTimeoutError,
    SSLError as BotocoreSSLError,
)
from celery.exceptions import SoftTimeLimitExceeded
import httpx
import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker
import structlog
from urllib3.exceptions import (
    ConnectTimeoutError as Urllib3ConnectTimeoutError,
    NameResolutionError,
    NewConnectionError,
)
from yoao_storage_gateway.saved_io import SavedIOError

from app.core.logging import setup_logging
from app.db.models.storage_usage import StorageUsageMutation
from app.services import (
    export_media_storage,
    media_cache_accounting,
    saved_output_io,
)


def _parse_kv_fields(message: str) -> dict[str, str]:
    fields: dict[str, str] = {}
    for token in message.split():
        if "=" in token:
            key, value = token.split("=", 1)
            fields[key] = value
    return fields


def _make_record(
    payload: bytes,
    *,
    bucket: str = "sensitive-export-bucket",
    endpoint_url: str | None = None,
):
    bundle_id = uuid.uuid4()
    relative = f"{uuid.uuid4()}.bin"
    endpoint = endpoint_url or export_media_storage._runtime_endpoint()
    storage_ref = export_media_storage.make_ref(
        bundle_id, bucket=bucket, endpoint_url=endpoint
    )
    key = storage_ref["key_prefix"] + relative
    created_at = datetime.now(timezone.utc)
    receipt = {
        "sha256": hashlib.sha256(payload).hexdigest(),
        "size_bytes": len(payload),
    }
    record = SimpleNamespace(
        id=bundle_id,
        created_at=created_at,
        expires_at=created_at + timedelta(hours=1),
        storage_ref=storage_ref,
        inventory={"schema": 1, "objects": {key: receipt}},
        input_schema=1,
    )
    return record, relative, key, receipt, endpoint


class _FailingS3Client:
    def __init__(self, endpoint_url: str, exc: BaseException):
        self.meta = SimpleNamespace(endpoint_url=endpoint_url)
        self.exc = exc
        self.put_calls: list[dict] = []
        self.head_calls: list[dict] = []

    def put_object(self, **params):
        self.put_calls.append(params)
        raise self.exc

    def head_object(self, **params):
        self.head_calls.append(params)
        raise AssertionError("head_object must not be called after failed PutObject")


def _write_with_failure(
    exc: BaseException,
    *,
    payload: bytes = b"export-media-payload",
    bucket: str = "sensitive-export-bucket",
    accounting=None,
):
    record, relative, key, receipt, endpoint = _make_record(payload, bucket=bucket)
    client = _FailingS3Client(endpoint, exc)
    with tempfile.TemporaryFile() as stage:
        stage.write(payload)
        stage.flush()
        stage.seek(0)
        with pytest.raises(export_media_storage.ExportMediaStorageError) as raised:
            export_media_storage.write_object(
                client,
                record,
                relative,
                stage.fileno(),
                accounting=accounting,
            )
    return raised.value, client, record, relative, key, receipt


def _warning_records(
    caplog: pytest.LogCaptureFixture, logger_name: str
) -> list[logging.LogRecord]:
    return [
        rec
        for rec in caplog.records
        if rec.name == logger_name and rec.levelno == logging.WARNING
    ]


@pytest.mark.parametrize(
    ("exc_factory", "expected_kind", "expected_type"),
    [
        (
            lambda: ReadTimeoutError(endpoint_url="http://minio.local:9000", error="t"),
            "read_timeout",
            "botocore.exceptions.ReadTimeoutError",
        ),
        (
            lambda: ConnectTimeoutError(
                endpoint_url="http://minio.local:9000", error="t"
            ),
            "connect_timeout",
            "botocore.exceptions.ConnectTimeoutError",
        ),
        (
            lambda: TimeoutError("socket read timed out"),
            "timeout",
            "TimeoutError",
        ),
        (
            lambda: httpx.WriteTimeout("write timed out"),
            "write_timeout",
            "httpx.WriteTimeout",
        ),
        (
            lambda: httpx.PoolTimeout("pool exhausted"),
            "pool_timeout",
            "httpx.PoolTimeout",
        ),
        (
            lambda: Urllib3ConnectTimeoutError(None, "connect timeout"),
            "connect_timeout",
            "urllib3.exceptions.ConnectTimeoutError",
        ),
        (
            lambda: SoftTimeLimitExceeded(),
            "worker_timeout",
            "billiard.exceptions.SoftTimeLimitExceeded",
        ),
    ],
)
def test_put_timeout_variants_log_redacted_diagnostics_without_server_response(
    caplog: pytest.LogCaptureFixture,
    exc_factory,
    expected_kind: str,
    expected_type: str,
):
    caplog.set_level(logging.WARNING, logger=export_media_storage.__name__)
    err, client, _, _, _, _ = _write_with_failure(exc_factory())

    assert err.code == "export_media_storage_unavailable"
    assert err.status_code == 503
    assert len(client.put_calls) == 1
    assert client.head_calls == []

    warnings = _warning_records(caplog, export_media_storage.__name__)
    assert len(warnings) == 1
    record = warnings[0]
    assert record.exc_info is None

    fields = _parse_kv_fields(record.getMessage())
    assert fields["operation"] == "PutObject"
    assert fields["attempt_id_source"] == "ephemeral"
    assert uuid.UUID(fields["attempt_id"])
    assert int(fields["duration_ms"]) >= 0
    assert fields["failure_kind"] == expected_kind
    assert fields["exception_type"] == expected_type
    assert fields["has_server_response"] == "false"
    assert fields["http_status"] == "none"
    assert fields["s3_error_code"] == "none"
    assert fields["s3_request_id"] == "none"
    assert fields["s3_host_id"] == "none"
    assert fields["server_outcome"] == "unknown"


def test_generic_sdk_wrappers_unwrap_direct_timeout_and_ssl_causes(
    caplog: pytest.LogCaptureFixture,
):
    caplog.set_level(logging.WARNING, logger=export_media_storage.__name__)

    wrapped_timeout = EndpointConnectionError(
        endpoint_url="https://internal.example:9000", error="wrapped"
    )
    wrapped_timeout.__cause__ = TimeoutError("secret timeout detail")

    wrapped_ssl = HTTPClientError(error="wrapped")
    wrapped_ssl.__context__ = ssl.SSLError("secret cert detail")

    kwargs_timeout = HTTPClientError(error=TimeoutError("direct kwargs timeout"))

    real_new_conn = EndpointConnectionError(
        endpoint_url="http://minio.local:9000",
        error=NewConnectionError(None, "connection refused"),
    )
    real_new_conn.__context__ = NameResolutionError("minio.local", None, OSError("dns"))

    cases = [
        (wrapped_timeout, "timeout", "botocore.exceptions.EndpointConnectionError"),
        (wrapped_ssl, "ssl_error", "botocore.exceptions.HTTPClientError"),
        (kwargs_timeout, "timeout", "botocore.exceptions.HTTPClientError"),
        (
            real_new_conn,
            "endpoint_connection_error",
            "botocore.exceptions.EndpointConnectionError",
        ),
    ]

    for exc, expected_kind, expected_type in cases:
        caplog.clear()
        err, _, _, _, _, _ = _write_with_failure(exc)
        assert err.code == "export_media_storage_unavailable"
        warnings = _warning_records(caplog, export_media_storage.__name__)
        assert len(warnings) == 1
        fields = _parse_kv_fields(warnings[0].getMessage())
        assert fields["failure_kind"] == expected_kind
        assert fields["exception_type"] == expected_type
        assert fields["has_server_response"] == "false"
        assert fields["server_outcome"] == "unknown"


@pytest.mark.parametrize(
    ("exc_factory", "expected_kind", "expected_code", "expected_status"),
    [
        (
            lambda: ConnectionClosedError(
                endpoint_url="http://minio.local:9000",
                request=SimpleNamespace(url="http://minio.local:9000/secret"),
                error="reset",
            ),
            "connection_interrupted",
            "export_media_storage_unavailable",
            503,
        ),
        (
            lambda: ConnectionResetError("peer reset"),
            "connection_interrupted",
            "export_media_storage_unavailable",
            503,
        ),
        (
            lambda: http.client.RemoteDisconnected("remote closed"),
            "connection_interrupted",
            "export_media_storage_unavailable",
            503,
        ),
        (
            lambda: EndpointConnectionError(
                endpoint_url="http://minio.local:9000", error="refused"
            ),
            "endpoint_connection_error",
            "export_media_storage_unavailable",
            503,
        ),
        (
            lambda: BotocoreSSLError(
                endpoint_url="https://minio.local:9000", error="tls failed"
            ),
            "ssl_error",
            "export_media_storage_unavailable",
            503,
        ),
        (
            lambda: HTTPClientError(error="transport problem"),
            "transport_error",
            "export_media_storage_unavailable",
            503,
        ),
        (
            lambda: export_media_storage.ExportMediaStorageError("redirect_denied"),
            "redirect_denied",
            "export_media_storage_redirect_denied",
            409,
        ),
        (
            lambda: RuntimeError("unexpected local bug"),
            "unexpected_error",
            "export_media_storage_unavailable",
            503,
        ),
    ],
)
def test_put_connection_interrupted_and_transport_classification(
    caplog: pytest.LogCaptureFixture,
    exc_factory,
    expected_kind: str,
    expected_code: str,
    expected_status: int,
):
    caplog.set_level(logging.WARNING, logger=export_media_storage.__name__)
    err, client, _, _, _, _ = _write_with_failure(exc_factory())

    assert err.code == expected_code
    assert err.status_code == expected_status
    assert len(client.put_calls) == 1
    assert client.head_calls == []

    warnings = _warning_records(caplog, export_media_storage.__name__)
    assert len(warnings) == 1
    fields = _parse_kv_fields(warnings[0].getMessage())
    assert fields["failure_kind"] == expected_kind
    assert fields["has_server_response"] == "false"
    assert fields["http_status"] == "none"
    assert fields["s3_error_code"] == "none"
    assert fields["s3_request_id"] == "none"
    assert fields["s3_host_id"] == "none"
    assert fields["server_outcome"] == "unknown"


@pytest.mark.parametrize(
    ("response", "expected_status", "expected_code", "expected_req", "expected_host"),
    [
        (
            {
                "Error": {"Code": "ServiceUnavailable", "Message": "busy"},
                "ResponseMetadata": {
                    "HTTPStatusCode": 503,
                    "RequestId": "17B3C4D5E6F70819",
                    "HostId": "LriPEjcdpVTchuOu54YYdmjjpGTBjjElh2e7+n6g3f8=",
                },
            },
            "503",
            "ServiceUnavailable",
            "17B3C4D5E6F70819",
            "LriPEjcdpVTchuOu54YYdmjjpGTBjjElh2e7+n6g3f8=",
        ),
        (
            {
                "Error": {"Code": "SlowDown", "Message": "reduce rate"},
                "ResponseMetadata": {
                    "HTTPStatusCode": 503,
                    "HTTPHeaders": {
                        "x-amz-request-id": "tx00001-header-req-id",
                        "x-amz-id-2": "dd9025bab4ad464b049177c95eb6ebf374d3b3fd",
                    },
                },
            },
            "503",
            "SlowDown",
            "tx00001-header-req-id",
            "dd9025bab4ad464b049177c95eb6ebf374d3b3fd",
        ),
        (
            {
                "Error": {"Code": "InternalError"},
                "ResponseMetadata": {
                    "HTTPStatusCode": 500,
                    "HTTPHeaders": {
                        "X-Amz-Request-Id": "REQ-MIXED-CASE-42",
                        "X-Amz-Id-2": "host-mixed-case-99",
                    },
                },
            },
            "500",
            "InternalError",
            "REQ-MIXED-CASE-42",
            "host-mixed-case-99",
        ),
    ],
)
def test_put_s3_client_error_logs_metadata_and_header_request_ids(
    caplog: pytest.LogCaptureFixture,
    response: dict,
    expected_status: str,
    expected_code: str,
    expected_req: str,
    expected_host: str,
):
    caplog.set_level(logging.WARNING, logger=export_media_storage.__name__)
    err, client, _, _, _, _ = _write_with_failure(ClientError(response, "PutObject"))

    assert err.code == "export_media_storage_unavailable"
    assert err.status_code == 503
    assert len(client.put_calls) == 1
    assert client.head_calls == []

    warnings = _warning_records(caplog, export_media_storage.__name__)
    assert len(warnings) == 1
    record = warnings[0]
    assert record.exc_info is None
    fields = _parse_kv_fields(record.getMessage())
    assert fields["operation"] == "PutObject"
    assert fields["failure_kind"] == "s3_error"
    assert fields["exception_type"] == "botocore.exceptions.ClientError"
    assert fields["has_server_response"] == "true"
    assert fields["http_status"] == expected_status
    assert fields["s3_error_code"] == expected_code
    assert fields["s3_request_id"] == expected_req
    assert fields["s3_host_id"] == expected_host
    assert fields["server_outcome"] == "unknown"


def test_put_failure_logs_never_leak_sensitive_material_and_render_in_json(
    caplog: pytest.LogCaptureFixture,
):
    caplog.set_level(logging.WARNING, logger=export_media_storage.__name__)
    payload = b"RAW-BODY-SECRET-BYTES-987654321"
    bucket = "top-secret-export-bucket"
    signed_url = "https://minio.secret.local:9000/top-secret-export-bucket/key?X-Amz-Signature=deadbeefcafebabe&X-Amz-Credential=AKIASECRETKEY123"
    auth_header = "AWS4-HMAC-SHA256 Credential=AKIASECRETKEY123/20261216/us-east-1/s3/aws4_request, Signature=0123456789abcdef"
    secret_key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"

    record, relative, key, _, endpoint = _make_record(payload, bucket=bucket)
    poisoned = ClientError(
        {
            "Error": {
                "Code": f"https://evil.local/{key}?X-Amz-Signature=leak",
                "Message": f"Denied url={signed_url} auth={auth_header} secret={secret_key} body={payload.decode()}",
                "Resource": f"/{bucket}/{key}",
                "Key": key,
                "BucketName": bucket,
            },
            "ResponseMetadata": {
                "HTTPStatusCode": 503,
                "RequestId": f"https://minio.secret.local/{bucket}/{relative}?X-Amz-Signature=leakedreq",
                "HostId": f"Bearer {secret_key} {key}",
                "HTTPHeaders": {
                    "authorization": auth_header,
                    "x-amz-security-token": "SESSION-TOKEN-SECRET",
                    "x-amz-request-id": f"bad/{key}",
                    "x-amz-id-2": f"{bucket}/{key}",
                },
            },
        },
        "PutObject",
    )

    client = _FailingS3Client(endpoint, poisoned)
    with tempfile.TemporaryFile() as stage:
        stage.write(payload)
        stage.flush()
        stage.seek(0)
        with pytest.raises(export_media_storage.ExportMediaStorageError):
            export_media_storage.write_object(client, record, relative, stage.fileno())

    warnings = _warning_records(caplog, export_media_storage.__name__)
    assert len(warnings) == 1
    log_record = warnings[0]
    assert log_record.exc_info is None

    rendered = log_record.getMessage()
    fields = _parse_kv_fields(rendered)
    assert fields["has_server_response"] == "true"
    assert fields["http_status"] == "503"
    assert fields["s3_error_code"] == "none"
    assert fields["s3_request_id"] == "none"
    assert fields["s3_host_id"] == "none"
    assert fields["server_outcome"] == "unknown"

    serialized_record = " ".join(
        [rendered, repr(log_record.args), repr(log_record.__dict__)]
    )
    for forbidden in (
        signed_url,
        auth_header,
        secret_key,
        "AKIASECRETKEY123",
        "X-Amz-Signature",
        "SESSION-TOKEN-SECRET",
        bucket,
        key,
        relative,
        "lidar-export-media",
        "RAW-BODY-SECRET-BYTES",
        "deadbeefcafebabe",
        "leakedreq",
        "evil.local",
    ):
        assert forbidden not in serialized_record

    root_logger = logging.getLogger()
    saved_handlers = list(root_logger.handlers)
    saved_level = root_logger.level
    saved_structlog = structlog.get_config()
    try:
        setup_logging("WARNING")
        formatter = root_logger.handlers[0].formatter
        assert formatter is not None
        json_line = formatter.format(log_record)
        parsed = json.loads(json_line)
        event = parsed["event"]
        assert "operation=PutObject" in event
        assert "has_server_response=true" in event
        assert "http_status=503" in event
        assert "s3_error_code=none" in event
        assert "s3_request_id=none" in event
        assert "s3_host_id=none" in event
        assert bucket not in json_line
        assert key not in json_line
        assert secret_key not in json_line
    finally:
        root_logger.handlers = saved_handlers
        root_logger.setLevel(saved_level)
        structlog.configure(**saved_structlog)


def test_single_conditional_put_412_regression_and_callback_safety(
    caplog: pytest.LogCaptureFixture,
):
    caplog.set_level(logging.WARNING, logger=export_media_storage.__name__)

    precond = ClientError(
        {
            "Error": {"Code": "PreconditionFailed", "Message": "exists"},
            "ResponseMetadata": {
                "HTTPStatusCode": 412,
                "RequestId": "REQ-412-PRECOND",
            },
        },
        "PutObject",
    )
    err, client, _, _, _, _ = _write_with_failure(precond)
    assert err.code == "export_media_storage_integrity_mismatch"
    assert err.status_code == 409
    assert len(client.put_calls) == 1
    assert client.put_calls[0]["IfNoneMatch"] == "*"
    assert client.head_calls == []

    warnings = _warning_records(caplog, export_media_storage.__name__)
    assert len(warnings) == 1
    fields = _parse_kv_fields(warnings[0].getMessage())
    assert fields["failure_kind"] == "s3_precondition_failed"
    assert fields["http_status"] == "412"
    assert fields["s3_error_code"] == "PreconditionFailed"
    assert fields["s3_request_id"] == "REQ-412-PRECOND"
    assert fields["server_outcome"] == "not_written"

    caplog.clear()
    contradictory = ClientError(
        {
            "Error": {"Code": "PreconditionFailed"},
            "ResponseMetadata": {
                "HTTPStatusCode": 500,
                "RequestId": "REQ-500-MISMATCH",
            },
        },
        "PutObject",
    )
    err_contradictory, _, _, _, _, _ = _write_with_failure(contradictory)
    assert err_contradictory.code == "export_media_storage_integrity_mismatch"
    fields_contradictory = _parse_kv_fields(
        _warning_records(caplog, export_media_storage.__name__)[0].getMessage()
    )
    assert fields_contradictory["failure_kind"] == "s3_error"
    assert fields_contradictory["http_status"] == "500"
    assert fields_contradictory["server_outcome"] == "unknown"

    observed_evidence = {}

    class _FakeRecorder:
        def begin(self, key, receipt):
            return media_cache_accounting.Attempt(
                self, SimpleNamespace(id=uuid.uuid4()), key, receipt
            )

    def _exploding_on_error(attempt, exc, duration_ms):
        observed_evidence["physical_outcome"] = attempt.evidence["physical_outcome"]
        observed_evidence["duration_ms"] = duration_ms
        raise RuntimeError("diagnostic callback crashed")

    with pytest.raises(ClientError):
        media_cache_accounting.put(
            _FakeRecorder(),
            _FailingS3Client("http://minio.local:9000", precond),
            "key",
            {"sha256": "a" * 64, "size_bytes": 4},
            on_error=_exploding_on_error,
            Bucket="b",
            Key="k",
            Body=b"data",
        )
    assert observed_evidence["physical_outcome"] == "not_written"
    assert observed_evidence["duration_ms"] >= 0

    called = []

    class _SuccessClient:
        def put_object(self, **params):
            return {"ResponseMetadata": {"HTTPStatusCode": 200}}

    class _FailBeginRecorder:
        def begin(self, key, receipt):
            raise RuntimeError("begin failed before put")

    with pytest.raises(RuntimeError, match="begin failed before put"):
        media_cache_accounting.put(
            _FailBeginRecorder(),
            _SuccessClient(),
            "key",
            {"sha256": "a" * 64, "size_bytes": 4},
            on_error=lambda *args: called.append(args),
            Bucket="b",
            Key="k",
            Body=b"data",
        )
    assert called == []

    with pytest.raises(RuntimeError, match="submitting failed"):
        media_cache_accounting.put(
            None,
            _SuccessClient(),
            "key",
            {"sha256": "a" * 64, "size_bytes": 4},
            submitting=lambda: (_ for _ in ()).throw(RuntimeError("submitting failed")),
            on_error=lambda *args: called.append(args),
            Bucket="b",
            Key="k",
            Body=b"data",
        )
    assert called == []


@pytest.mark.parametrize(
    "bad_response",
    [
        "not-a-dict",
        None,
        42,
        ["list-response"],
        {"Error": "not-a-dict", "ResponseMetadata": "not-a-dict"},
        {
            "Error": {"Code": ["unhashable"]},
            "ResponseMetadata": {"HTTPStatusCode": True},
        },
    ],
)
def test_non_dict_response_attribute_does_not_raise_attribute_error(
    caplog: pytest.LogCaptureFixture, bad_response
):
    caplog.set_level(logging.WARNING, logger=export_media_storage.__name__)

    class _MalformedResponseError(Exception):
        def __init__(self, response):
            super().__init__("malformed response secret text")
            self.response = response

    class _StubRecorder:
        def __init__(self):
            self.last_attempt = None

        def begin(self, key, receipt):
            self.last_attempt = media_cache_accounting.Attempt(
                self, SimpleNamespace(id=uuid.uuid4()), key, receipt
            )
            return self.last_attempt

    recorder = _StubRecorder()
    err, _, _, _, _, _ = _write_with_failure(
        _MalformedResponseError(bad_response), accounting=recorder
    )
    assert err.code == "export_media_storage_unavailable"
    assert err.status_code == 503
    assert recorder.last_attempt is not None
    assert recorder.last_attempt.evidence["physical_outcome"] == "unknown"

    warnings = _warning_records(caplog, export_media_storage.__name__)
    assert len(warnings) == 1
    fields = _parse_kv_fields(warnings[0].getMessage())
    assert fields["attempt_id"] == str(recorder.last_attempt.handle.id)
    assert fields["attempt_id_source"] == "accounting_mutation"
    assert fields["has_server_response"] == "false"
    assert fields["http_status"] == "none"
    assert fields["s3_error_code"] == "none"
    assert fields["s3_request_id"] == "none"
    assert fields["s3_host_id"] == "none"
    assert fields["server_outcome"] == "unknown"


@pytest.fixture
async def accounting_factory(managed_database):
    async with managed_database() as engine:
        yield async_sessionmaker(engine, expire_on_commit=False)


async def test_put_failure_correlates_one_to_one_with_real_storage_usage_mutation_row(
    accounting_factory, caplog: pytest.LogCaptureFixture
):
    caplog.set_level(logging.WARNING, logger=export_media_storage.__name__)
    payload = b"real-db-export-media-bytes"
    record, relative, key, _, endpoint = _make_record(
        payload, bucket="real-db-export-bucket"
    )

    timeout_recorder = media_cache_accounting.Recorder(
        accounting_factory,
        "export_media_outputs",
        record.id,
        endpoint,
        "real-db-export-bucket",
        purpose="temporary",
    )

    def _run_timeout_write():
        client = _FailingS3Client(
            endpoint,
            ReadTimeoutError(endpoint_url=endpoint, error="read timed out"),
        )
        with tempfile.TemporaryFile() as stage:
            stage.write(payload)
            stage.flush()
            stage.seek(0)
            with pytest.raises(export_media_storage.ExportMediaStorageError) as raised:
                export_media_storage.write_object(
                    client,
                    record,
                    relative,
                    stage.fileno(),
                    accounting=timeout_recorder,
                )
        return raised.value, client

    timeout_err, timeout_client = await asyncio.to_thread(_run_timeout_write)
    await timeout_recorder.finish(settled=True)

    assert timeout_err.code == "export_media_storage_unavailable"
    assert len(timeout_client.put_calls) == 1
    assert timeout_client.head_calls == []

    timeout_warnings = _warning_records(caplog, export_media_storage.__name__)
    assert len(timeout_warnings) == 1
    timeout_fields = _parse_kv_fields(timeout_warnings[0].getMessage())
    assert timeout_fields["attempt_id_source"] == "accounting_mutation"
    assert timeout_fields["failure_kind"] == "read_timeout"
    assert timeout_fields["has_server_response"] == "false"
    assert timeout_fields["server_outcome"] == "unknown"
    assert key not in timeout_warnings[0].getMessage()

    timeout_mutation_id = uuid.UUID(timeout_fields["attempt_id"])
    assert len(timeout_recorder.attempts) == 1
    assert timeout_recorder.attempts[0].handle.id == timeout_mutation_id

    async with accounting_factory() as db:
        row = await db.get(StorageUsageMutation, timeout_mutation_id)
        assert row is not None
        assert row.producer == "export_media_outputs"
        assert row.owner_id == record.id
        assert row.object_key == key
        assert row.state == "unknown"
        assert row.physical_outcome == "unknown"
        assert row.current_delta_bytes is None

    caplog.clear()
    precond_recorder = media_cache_accounting.Recorder(
        accounting_factory,
        "export_media_outputs",
        record.id,
        endpoint,
        "real-db-export-bucket",
        purpose="temporary",
    )

    def _run_412_write():
        client = _FailingS3Client(
            endpoint,
            ClientError(
                {
                    "Error": {"Code": "PreconditionFailed"},
                    "ResponseMetadata": {
                        "HTTPStatusCode": 412,
                        "RequestId": "DB-REQ-412",
                    },
                },
                "PutObject",
            ),
        )
        with tempfile.TemporaryFile() as stage:
            stage.write(payload)
            stage.flush()
            stage.seek(0)
            with pytest.raises(export_media_storage.ExportMediaStorageError) as raised:
                export_media_storage.write_object(
                    client,
                    record,
                    relative,
                    stage.fileno(),
                    accounting=precond_recorder,
                )
        return raised.value

    precond_err = await asyncio.to_thread(_run_412_write)
    await precond_recorder.finish(settled=True)

    assert precond_err.code == "export_media_storage_integrity_mismatch"
    precond_fields = _parse_kv_fields(
        _warning_records(caplog, export_media_storage.__name__)[0].getMessage()
    )
    assert precond_fields["attempt_id_source"] == "accounting_mutation"
    assert precond_fields["failure_kind"] == "s3_precondition_failed"
    assert precond_fields["server_outcome"] == "not_written"
    assert precond_fields["s3_request_id"] == "DB-REQ-412"

    precond_mutation_id = uuid.UUID(precond_fields["attempt_id"])
    async with accounting_factory() as db:
        row = await db.get(StorageUsageMutation, precond_mutation_id)
        assert row is not None
        assert row.physical_outcome == "not_written"
        assert row.current_delta_bytes == 0


def test_saved_output_member_write_logs_redacted_diagnostics(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
):
    caplog.set_level(logging.WARNING, logger=saved_output_io.__name__)
    payload = b"saved-output-member-bytes"
    record, relative, key, _, _ = _make_record(
        payload, bucket="registered-secret-bucket"
    )
    location_id = uuid.UUID(record.storage_ref["location_id"])
    permit_id = uuid.uuid4()
    permit = SimpleNamespace(id=permit_id, location_id=location_id)

    class _StubRecorder:
        def __init__(self, mutation_id: uuid.UUID):
            self.mutation_id = mutation_id
            self.last_attempt = None

        def begin(self, obj_key, receipt):
            self.last_attempt = media_cache_accounting.Attempt(
                self, SimpleNamespace(id=self.mutation_id), obj_key, receipt
            )
            return self.last_attempt

    class _SettledFailureClient:
        def upload(self, scope, action, proof, body, *, length):
            raise SavedIOError(
                "output_storage_error",
                status_code=409,
                storage_code="PreconditionFailed",
                unsettled=False,
            )

        def command(self, *args, **kwargs):
            raise AssertionError(
                "write_status must not run for settled non-started error"
            )

    monkeypatch.setattr(
        saved_output_io, "_client", lambda access, timeout: _SettledFailureClient()
    )
    mutation_id = uuid.uuid4()
    recorder = _StubRecorder(mutation_id)
    member = saved_output_io.SavedOutput(
        "member", record, relative=relative, actor_id=None
    )
    member.attach(permit)

    with pytest.raises(export_media_storage.ExportMediaStorageError) as raised:
        member.write(BytesIO(payload), accounting=recorder)

    assert raised.value.code == "export_media_storage_integrity_mismatch"
    assert raised.value.status_code == 409
    assert recorder.last_attempt is not None
    assert recorder.last_attempt.evidence["physical_outcome"] == "not_written"

    warnings = _warning_records(caplog, saved_output_io.__name__)
    assert len(warnings) == 1
    assert warnings[0].exc_info is None
    msg = warnings[0].getMessage()
    fields = _parse_kv_fields(msg)
    assert fields["operation"] == "SavedOutputWrite.member"
    assert fields["attempt_id"] == str(mutation_id)
    assert fields["attempt_id_source"] == "accounting_mutation"
    assert fields["operation_id"] == str(permit_id)
    assert int(fields["duration_ms"]) >= 0
    assert fields["saved_io_code"] == "output_storage_error"
    assert fields["http_status"] == "409"
    assert fields["s3_error_code"] == "PreconditionFailed"
    assert fields["unsettled"] == "false"
    assert fields["write_status_checked"] == "false"
    for forbidden in (key, relative, "registered-secret-bucket", "lidar-export-media"):
        assert forbidden not in msg

    caplog.clear()

    class _UnsettledFailureClient:
        def __init__(self):
            self.status_calls = 0

        def upload(self, scope, action, proof, body, *, length):
            raise SavedIOError("source_unavailable", status_code=503, unsettled=True)

        def command(self, scope, action, proof):
            self.status_calls += 1
            raise SavedIOError("gateway_timeout", status_code=504, unsettled=True)

    unsettled_client = _UnsettledFailureClient()
    monkeypatch.setattr(
        saved_output_io, "_client", lambda access, timeout: unsettled_client
    )
    member_ephemeral = saved_output_io.SavedOutput(
        "member", record, relative=relative, actor_id=None
    )
    member_ephemeral.attach(permit)

    with pytest.raises(
        export_media_storage.ExportMediaStorageError
    ) as unsettled_raised:
        member_ephemeral.write(BytesIO(payload), accounting=None)

    assert unsettled_raised.value.code == "export_media_storage_unavailable"
    assert unsettled_raised.value.status_code == 503
    assert unsettled_client.status_calls == 1

    unsettled_warnings = _warning_records(caplog, saved_output_io.__name__)
    assert len(unsettled_warnings) == 1
    unsettled_fields = _parse_kv_fields(unsettled_warnings[0].getMessage())
    assert unsettled_fields["operation"] == "SavedOutputWrite.member"
    assert unsettled_fields["attempt_id_source"] == "ephemeral"
    assert uuid.UUID(unsettled_fields["attempt_id"])
    assert unsettled_fields["operation_id"] == str(permit_id)
    assert int(unsettled_fields["duration_ms"]) >= 0
    assert unsettled_fields["saved_io_code"] == "output_receipt_unsettled"
    assert unsettled_fields["http_status"] == "503"
    assert unsettled_fields["s3_error_code"] == "none"
    assert unsettled_fields["unsettled"] == "true"
    assert unsettled_fields["write_status_checked"] == "true"

    caplog.clear()
    zip_receipt = SimpleNamespace(
        id=uuid.uuid4(),
        sha256=hashlib.sha256(payload).hexdigest(),
        size_bytes=len(payload),
        storage_ref={
            "location_id": str(location_id),
            "object_key": "image/p/j/out.zip",
        },
    )
    zip_output = saved_output_io.SavedOutput(
        "zip", zip_receipt, relative=None, actor_id=None
    )
    zip_output.attach(permit)
    with pytest.raises(Exception):
        zip_output.write(BytesIO(payload), accounting=None)
    assert _warning_records(caplog, saved_output_io.__name__) == []
