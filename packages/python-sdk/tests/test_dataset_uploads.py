import base64
import hashlib
import json
import threading
from uuid import uuid4

import httpx
import pytest
from typer.testing import CliRunner

from yoao import (
    APIStatusError,
    Client,
    ConflictError,
    DatasetUploadCompleteResult,
    DatasetUploadInitResult,
    DatasetUploadError,
    SDKError,
)
from yoao import _dataset_uploads as uploads
from yoao.cli.main import app

from .conftest import API, BASE

DATASET = str(uuid4())
ITEM = str(uuid4())
ROUTE = f"{API}/datasets/{DATASET}/items"
ENV = {"YOAO_BASE_URL": BASE, "YOAO_API_KEY": "ak_test", "NO_COLOR": "1"}
BUSY = httpx.Response(409, json={"detail": {"reason": "dataset_busy"}})


def reserve(item=ITEM):
    return httpx.Response(
        200,
        json={
            "item_id": item,
            "upload_url": f"/storage/{item}",
            "expires_in": 900,
        },
    )


def completed(item=ITEM):
    return httpx.Response(
        200, json={"status": "ok", "item_id": item, "linked_tasks": 0}
    )


def multipart(*indices, ready=False):
    return httpx.Response(
        200,
        json={
            "upload_id": "private-token",
            "ready": ready,
            "parts": [
                {"number": i, "url": f"https://storage.test/part/{i}?signed=secret"}
                for i in indices
            ],
        },
    )


def test_bounded_parallel_transfers_keep_input_order_and_original_thread(
    client, tmp_path, monkeypatch
):
    paths = [tmp_path / f"sample{i}.jpg" for i in range(6)]
    for path in paths:
        path.write_bytes(b"data")
    barrier = threading.Barrier(3, timeout=5)
    caller = threading.get_ident()
    completions = []
    progress = []
    names = {}

    def init(dataset, name, *args, **kwargs):
        assert threading.get_ident() == caller
        key = kwargs["idempotency_key"]
        names[key] = name
        return DatasetUploadInitResult(upload_url=str(key), item_id=key, expires_in=900)

    def put(url, path, content_type):
        assert threading.get_ident() != caller
        barrier.wait()

    def complete(dataset, item, **kwargs):
        assert threading.get_ident() == caller
        completions.append(names[item])
        return DatasetUploadCompleteResult.model_validate(completed(str(item)).json())

    monkeypatch.setattr(client.datasets, "upload_init", init)
    monkeypatch.setattr(client.datasets, "upload_complete", complete)
    monkeypatch.setattr(client._http, "put_presigned", put)
    result = client.datasets.upload_files(
        DATASET,
        paths,
        lambda done, total, name: progress.append(
            (done, total, name, threading.get_ident())
        ),
        concurrency=3,
    )
    assert [item.file_name for item in result] == completions == [p.name for p in paths]
    assert progress == [(i, 6, p.name, caller) for i, p in enumerate(paths, 1)]


@pytest.mark.parametrize("concurrency", [0, -1, True, 9, 1.5])
def test_invalid_concurrency_never_starts_upload(client, respx_mock, concurrency):
    with pytest.raises(ValueError, match="concurrency"):
        client.datasets.upload_files(DATASET, ["sample"], concurrency=concurrency)
    assert not respx_mock.calls


def test_busy_retry_is_scoped_to_the_stage(client, tmp_path, respx_mock, monkeypatch):
    waits = []
    monkeypatch.setattr(uploads.time, "sleep", waits.append)
    path = tmp_path / "a.png"
    path.write_bytes(b"data")
    init = respx_mock.post(f"{ROUTE}/upload-init").mock(side_effect=[BUSY, reserve()])
    put = respx_mock.put(f"{BASE}/storage/{ITEM}").respond(200)
    complete = respx_mock.post(f"{ROUTE}/upload-complete/{ITEM}").mock(
        side_effect=[BUSY, completed()]
    )
    assert str(client.datasets.upload_files(DATASET, [path])[0].item_id) == ITEM
    assert len(waits) == 2
    assert put.call_count == 1
    for phase in (init, complete):
        first, second = phase.calls
        assert (
            first.request.headers["idempotency-key"]
            == second.request.headers["idempotency-key"]
        )
    assert (
        init.calls.last.request.headers["idempotency-key"]
        != complete.calls.last.request.headers["idempotency-key"]
    )


def test_batch_reports_published_files_and_preserves_rejection(
    client, tmp_path, respx_mock
):
    paths = [tmp_path / f"{i}.jpg" for i in range(3)]
    for path in paths:
        path.write_bytes(b"abc")
    second = str(uuid4())
    init = respx_mock.post(f"{ROUTE}/upload-init").mock(
        side_effect=[reserve(), reserve(second)]
    )
    for item in (ITEM, second):
        respx_mock.put(f"{BASE}/storage/{item}").respond(200)
    duplicate = respx_mock.post(f"{ROUTE}/upload-complete/{ITEM}").respond(
        409, json={"detail": {"duplicate_of": "prior"}}
    )
    respx_mock.post(f"{ROUTE}/upload-complete/{second}").mock(
        return_value=completed(second)
    )
    progress = []
    with pytest.raises(DatasetUploadError) as error:
        client.datasets.upload_files(
            DATASET, paths, lambda *p: progress.append(p), concurrency=2
        )
    assert init.call_count == 2 and duplicate.call_count == 1
    assert [i.file_name for i in error.value.uploaded] == ["1.jpg"]
    assert error.value.unstarted == paths[2:]
    [(file, exc)] = error.value.failures
    assert file == paths[0] and isinstance(exc, ConflictError)
    assert progress == [(1, 3, "1.jpg")]


@pytest.fixture
def parts(tmp_path, monkeypatch, respx_mock):
    monkeypatch.setattr(uploads, "MULTIPART_THRESHOLD", 8)
    monkeypatch.setattr(uploads, "PART_BYTES", 4)
    path = tmp_path / "asset.mp4"
    path.write_bytes(b"abcdefghijk")
    init = respx_mock.post(f"{ROUTE}/upload-init").mock(return_value=reserve())
    parts = respx_mock.post(f"{ROUTE}/upload-parts/{ITEM}")
    return path, tmp_path / "checkpoints", init, parts


def test_resume_only_missing_parts_after_failed_put(parts, client, respx_mock):
    path, directory, init, control = parts
    control.mock(side_effect=[multipart(1, 2, 3), multipart(3), multipart(ready=True)])
    urls = [
        respx_mock.put(f"https://storage.test/part/{i}?signed=secret")
        for i in (1, 2, 3)
    ]
    urls[0].respond(200)
    urls[1].respond(200)
    urls[2].mock(side_effect=[httpx.Response(503), httpx.Response(200)])
    with pytest.raises(APIStatusError):
        client.datasets.upload_files(DATASET, [path], checkpoint_dir=directory)
    [receipt] = directory.iterdir()
    assert receipt.stat().st_mode & 0o077 == 0
    content = receipt.read_text()
    assert (
        "private-token" in content
        and "signed=secret" not in content
        and "ak_test" not in content
    )
    complete = respx_mock.post(f"{ROUTE}/upload-complete/{ITEM}").mock(
        return_value=completed()
    )
    result = client.datasets.upload_files(DATASET, [path], checkpoint_dir=directory)
    assert not list(directory.iterdir())
    assert (
        init.call_count == complete.call_count == 1 and str(result[0].item_id) == ITEM
    )
    assert [u.call_count for u in urls] == [1, 1, 2]
    chunks = [b"abcd", b"efgh", b"ijk"]
    digests = [hashlib.sha256(v).hexdigest() for v in chunks]
    payload = {"action": "prepare", "size_bytes": 11, "sha256": digests}
    assert [json.loads(c.request.content) for c in control.calls] == [
        payload,
        {**payload, "upload_id": "private-token"},
        {**payload, "action": "finish", "upload_id": "private-token"},
    ]
    for route, data in zip(urls, chunks):
        req = route.calls.last.request
        assert req.content == data and "Authorization" not in req.headers
        assert (
            req.headers["x-amz-checksum-sha256"]
            == base64.b64encode(hashlib.sha256(data).digest()).decode()
        )


@pytest.mark.parametrize("phase", ["finish", "complete"])
def test_uncertain_response_reuses_staged_content_and_completion_key(
    parts, client, respx_mock, phase
):
    path, directory, init, control = parts
    operations = [multipart(1)]
    responses = [completed()]
    if phase == "finish":
        operations.append(httpx.ReadTimeout("finish response lost"))
    else:
        responses.insert(0, httpx.ReadTimeout("complete response lost"))
    operations.append(multipart(ready=True))
    control.mock(side_effect=operations)
    complete = respx_mock.post(f"{ROUTE}/upload-complete/{ITEM}").mock(
        side_effect=responses
    )
    put = respx_mock.put("https://storage.test/part/1?signed=secret").respond(200)
    with pytest.raises(httpx.ReadTimeout):
        client.datasets.upload_files(DATASET, [path], checkpoint_dir=directory)
    client.datasets.upload_files(DATASET, [path], checkpoint_dir=directory)
    assert put.call_count == init.call_count == 1
    assert [json.loads(c.request.content)["action"] for c in control.calls] == (
        ["prepare", "finish", "prepare"] if phase == "finish" else ["prepare", "finish"]
    )
    assert len({c.request.headers["idempotency-key"] for c in complete.calls}) == 1
    assert not list(directory.iterdir())


def test_reject_stale_local_part_and_abort_without_checkpoint(
    parts, client, respx_mock
):
    path, _, _, control = parts

    def handle(request):
        if json.loads(request.content)["action"] == "prepare":
            path.write_bytes(b"changed")
            return multipart(1)
        return multipart()

    control.mock(side_effect=handle)
    with pytest.raises(SDKError, match="改变"):
        client.datasets.upload_files(DATASET, [path])
    assert [json.loads(c.request.content)["action"] for c in control.calls] == [
        "prepare",
        "abort",
    ]


def test_cli_upload_resumes_with_checkpoint(parts, respx_mock):
    path, directory, init, control = parts
    control.mock(side_effect=[multipart(1), multipart(1), multipart(ready=True)])
    put = respx_mock.put("https://storage.test/part/1?signed=secret").mock(
        side_effect=[httpx.Response(500, text="signed=secret"), httpx.Response(200)]
    )
    respx_mock.post(f"{ROUTE}/upload-complete/{ITEM}").mock(return_value=completed())
    args = [
        "datasets",
        "upload",
        DATASET,
        str(path),
        "--json",
        "--concurrency",
        "2",
        "--checkpoint-dir",
        str(directory),
    ]
    runner = CliRunner()
    first = runner.invoke(app, args, env=ENV)
    assert first.exit_code == 1 and first.stdout == ""
    assert "signed=secret" not in first.stderr
    second = runner.invoke(app, args, env=ENV)
    assert second.exit_code == 0, second.output
    assert json.loads(second.stdout)[0]["item_id"] == ITEM
    assert init.call_count == 1 and put.call_count == 2


def test_cli_blocks_state_directory_inside_inputs(tmp_path, respx_mock):
    result = CliRunner().invoke(
        app,
        [
            "datasets",
            "upload",
            DATASET,
            str(tmp_path),
            "--checkpoint-dir",
            str(tmp_path / "state"),
        ],
        env=ENV,
    )
    assert result.exit_code != 0
    assert not respx_mock.calls


def test_dataset_busy_eventually_raises_original_conflict(
    client, tmp_path, monkeypatch, respx_mock
):
    path = tmp_path / "a.jpg"
    path.write_bytes(b"a")
    waits = []
    monkeypatch.setattr(uploads.time, "sleep", waits.append)
    init = respx_mock.post(f"{ROUTE}/upload-init").mock(return_value=BUSY)
    with pytest.raises(ConflictError) as error:
        client.datasets.upload_files(DATASET, [path])
    assert error.value.detail == {"reason": "dataset_busy"}
    assert waits == [0.25, 0.5, 1, 2, 4]
    assert init.call_count == 6
    assert len({c.request.headers["idempotency-key"] for c in init.calls}) == 1


@pytest.mark.parametrize("stage", ["put", "finish"])
def test_no_abort_on_uncertain_response_without_checkpoint(
    parts, client, respx_mock, stage
):
    path, _, _, control = parts
    control.mock(side_effect=[multipart(1), httpx.ReadTimeout("finish")])
    put = respx_mock.put("https://storage.test/part/1?signed=secret")
    if stage == "put":
        put.mock(side_effect=httpx.ReadTimeout("put"))
    else:
        put.respond(200)
    with pytest.raises(httpx.ReadTimeout):
        client.datasets.upload_files(DATASET, [path])
    assert [json.loads(c.request.content)["action"] for c in control.calls] == (
        ["prepare"] if stage == "put" else ["prepare", "finish"]
    )


def test_checkpoint_replays_init_and_separates_contents_and_credentials(
    parts, client, respx_mock
):
    path, directory, init, control = parts
    init.mock(side_effect=[httpx.ReadTimeout("init"), reserve(), reserve(), reserve()])
    control.mock(return_value=multipart(1))
    respx_mock.put("https://storage.test/part/1?signed=secret").respond(500)
    with pytest.raises(httpx.ReadTimeout):
        client.datasets.upload_files(DATASET, [path], checkpoint_dir=directory)
    with pytest.raises(APIStatusError):
        client.datasets.upload_files(DATASET, [path], checkpoint_dir=directory)
    with (
        Client(base_url=BASE, api_key="another-key") as other,
        pytest.raises(APIStatusError),
    ):
        other.datasets.upload_files(DATASET, [path], checkpoint_dir=directory)
    path.write_bytes(b"different!!")
    with pytest.raises(APIStatusError):
        client.datasets.upload_files(DATASET, [path], checkpoint_dir=directory)
    keys = [c.request.headers["idempotency-key"] for c in init.calls]
    assert keys[0] == keys[1] and len(set(keys)) == 3
    assert len(list(directory.iterdir())) == 3
    assert all("upload_id" not in json.loads(c.request.content) for c in control.calls)


def test_corrupt_checkpoint_does_not_start_new_upload(parts, client, respx_mock):
    path, directory, init, control = parts
    control.mock(return_value=multipart(1))
    respx_mock.put("https://storage.test/part/1?signed=secret").respond(403)
    with pytest.raises(APIStatusError):
        client.datasets.upload_files(DATASET, [path], checkpoint_dir=directory)
    [receipt] = directory.iterdir()
    receipt.write_text("{}")
    with pytest.raises(SDKError, match="断点文件无效"):
        client.datasets.upload_files(DATASET, [path], checkpoint_dir=directory)
    assert init.call_count == control.call_count == 1


def test_oversized_file_rejected_before_reservation(client, tmp_path, respx_mock):
    path = tmp_path / "huge.mp4"
    with path.open("wb") as f:
        f.truncate(5 * 1024**3 + 1)
    with pytest.raises(SDKError, match="5 GiB"):
        client.datasets.upload_files(DATASET, [path])
    assert not respx_mock.calls


def test_cli_reports_batch_failure_as_structured_stderr(respx_mock, tmp_path):
    for name in ("a.jpg", "b.jpg"):
        (tmp_path / name).write_bytes(b"sample")
    init = respx_mock.post(f"{ROUTE}/upload-init").respond(
        403, json={"detail": "Denied"}
    )
    result = CliRunner().invoke(
        app,
        [
            "--error-format",
            "json",
            "datasets",
            "upload",
            DATASET,
            str(tmp_path),
            "--json",
            "--concurrency",
            "1",
        ],
        env=ENV,
    )
    assert result.exit_code == 1 and result.stdout == "", result.output
    error = json.loads(result.stderr)
    assert error["kind"] == "upload_failed"
    assert error["fields"][0]["status"] == 403 and error["fields"][0]["file"] == "a.jpg"
    assert init.call_count == 1


def test_multipart_and_small_files_share_one_transfer_limit(
    parts, client, monkeypatch, respx_mock
):
    large, _, init, control = parts
    small = large.with_name("small.jpg")
    small.write_bytes(b"a")
    other = str(uuid4())
    init.mock(side_effect=[reserve(), reserve(other)])
    control.mock(side_effect=[multipart(1, 2, 3), multipart(ready=True)])
    for item in (ITEM, other):
        respx_mock.post(f"{ROUTE}/upload-complete/{item}").mock(
            return_value=completed(item)
        )
    barrier = threading.Barrier(2, timeout=5)
    workers = []

    def put(*args):
        workers.append(threading.get_ident())
        barrier.wait()

    monkeypatch.setattr(client._http, "put_presigned", put)
    monkeypatch.setattr(client._http, "put_presigned_part", put)
    result = client.datasets.upload_files(DATASET, [large, small], concurrency=2)
    assert len(workers) == 4 and len(set(workers)) == 2
    assert [i.file_name for i in result] == [large.name, small.name]


def test_duplicate_after_finish_reports_conflict_and_discards_receipt(
    parts, client, respx_mock
):
    path, directory, _, control = parts
    control.mock(return_value=multipart(ready=True))
    complete = respx_mock.post(f"{ROUTE}/upload-complete/{ITEM}").respond(
        409, json={"detail": {"duplicate_of": "prior"}}
    )
    with pytest.raises(ConflictError):
        client.datasets.upload_files(DATASET, [path], checkpoint_dir=directory)
    assert control.call_count == complete.call_count == 1
    assert not list(directory.iterdir())


@pytest.mark.parametrize(
    "response", [multipart(1, 1), multipart(4), multipart(2, ready=True)]
)
def test_reject_inconsistent_part_list_before_put(parts, client, respx_mock, response):
    path, _, _, control = parts
    control.mock(return_value=response)
    with pytest.raises(SDKError, match="无效的分片列表"):
        client.datasets.upload_files(DATASET, [path])
    assert [c.request.method for c in respx_mock.calls] == ["POST", "POST"]


def test_expired_multipart_does_not_pin_the_next_attempt(parts, client, respx_mock):
    path, directory, init, control = parts
    expired = httpx.Response(410, json={"detail": {"code": "upload_parts_expired"}})
    control.mock(side_effect=[multipart(1), expired, multipart(ready=True)])
    respx_mock.put("https://storage.test/part/1?signed=secret").respond(503)
    respx_mock.post(f"{ROUTE}/upload-complete/{ITEM}").mock(return_value=completed())
    for status in (503, 410):
        with pytest.raises(APIStatusError) as error:
            client.datasets.upload_files(DATASET, [path], checkpoint_dir=directory)
        assert error.value.status_code == status
    assert not list(directory.iterdir())
    client.datasets.upload_files(DATASET, [path], checkpoint_dir=directory)
    assert init.call_count == 2


def test_connection_failure_aborts_unresumable_transfer(parts, client, respx_mock):
    path, _, _, control = parts
    control.mock(side_effect=[multipart(1), multipart()])
    respx_mock.put("https://storage.test/part/1?signed=secret").mock(
        side_effect=httpx.ConnectTimeout("not connected")
    )
    with pytest.raises(httpx.ConnectTimeout):
        client.datasets.upload_files(DATASET, [path])
    assert [json.loads(c.request.content)["action"] for c in control.calls] == [
        "prepare",
        "abort",
    ]
