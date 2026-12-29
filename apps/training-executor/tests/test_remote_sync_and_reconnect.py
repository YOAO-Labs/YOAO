"""D0d executor tests: incremental manifest sync, cache ownership/digest checks, resumable I/O, and lease-bounded reconnect."""

from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any

import httpx
import pytest
from yoao.contracts.training.input_membership import contract_for as input_contract_for
from yoao.contracts.training.observability import InputMismatchError

from training_executor.dataset_cache import (
    sync_frozen_dataset,
    sync_preview_sources,
    verify_materialized_dataset_tree,
)
from training_executor.files import (
    atomic_json,
    resumable_download,
    resumable_upload,
)
from training_executor.plugin_runner import LeaseRetainedError
from training_executor.process_identity import (
    capture_process_identity,
    terminate_verified_process,
    verify_physical_process,
)
from training_executor.worker import Supervisor


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _canonical_digest(value: Any) -> str:
    return hashlib.sha256(
        json.dumps(
            value,
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
            allow_nan=False,
        ).encode("utf-8")
    ).hexdigest()


def _make_manifest_and_sync(
    *,
    project_id: str,
    dataset_id: str,
    samples_spec: list[tuple[str, str, bytes, str]],
) -> tuple[dict[str, Any], dict[str, Any], dict[str, bytes]]:
    blobs_by_url: dict[str, bytes] = {}
    manifest_samples: list[dict[str, Any]] = []
    sync_members: list[dict[str, Any]] = []
    for task_id, split, img_bytes, label_text in samples_spec:
        img_sha = _sha256(img_bytes)
        lbl_sha = _sha256(label_text.encode("utf-8"))
        image_path = f"images/{split}/{task_id}.jpg"
        label_path = f"labels/{split}/{task_id}.txt"
        url = f"http://127.0.0.1:19400/training-data/inputs/grant_{task_id.replace('-', '')}"
        blobs_by_url[url] = img_bytes
        manifest_samples.append(
            {
                "task_id": task_id,
                "split": split,
                "image_path": image_path,
                "label_path": label_path,
                "sha256": img_sha,
                "label_sha256": lbl_sha,
                "width": 64,
                "height": 64,
                "size_bytes": len(img_bytes),
            }
        )
        sync_members.append(
            {
                "task_id": task_id,
                "split": split,
                "image_path": image_path,
                "sha256": img_sha,
                "size_bytes": len(img_bytes),
                "image_url": url,
                "label_path": label_path,
                "label_sha256": lbl_sha,
                "label_text": label_text,
            }
        )

    manifest: dict[str, Any] = {
        "schema": 1,
        "format": "ultralytics-detection",
        "classes": ["car"],
        "samples": manifest_samples,
        "validation_digest": "d" * 64,
    }
    manifest["content_digest"] = _canonical_digest(manifest)
    input_contract = input_contract_for(manifest)
    config: dict[str, Any] = {
        "dataset_id": dataset_id,
        "dataset_sha256": "e" * 64,
        "dataset_digest": manifest["content_digest"],
        "classes": ["car"],
        "input_contract": input_contract,
    }
    ownership = {
        "tenant_id": "default",
        "project_id": project_id,
        "dataset_id": dataset_id,
        "snapshot_digest": "b" * 64,
        "manifest_digest": manifest["content_digest"],
        "package_sha256": "e" * 64,
    }
    assignment = {
        "dataset_url": "http://127.0.0.1:19400/training-data/inputs/archive_unused",
        "dataset_ownership": ownership,
        "dataset_sync": {
            "schema": 1,
            "ownership": ownership,
            "manifest": manifest,
            "data_yaml": 'train: images/train\nval: images/val\nnames: {"0": "car"}\n',
            "classes_json": '["car"]',
            "members": sync_members,
        },
    }
    return assignment, config, blobs_by_url


def test_incremental_manifest_sync_reuses_unchanged_members_with_zero_retransfers_and_strict_verification(
    tmp_path: Path,
) -> None:
    cache_root = tmp_path / "dataset_cache"
    project_a = str(uuid.uuid4())
    project_b = str(uuid.uuid4())
    t1, t2, t3 = str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())
    b1 = b"frozen-image-member-1-" * 64
    b2 = b"frozen-image-member-2-" * 64
    b3 = b"frozen-image-member-3-" * 80

    assign_v1, cfg_v1, blobs_v1 = _make_manifest_and_sync(
        project_id=project_a,
        dataset_id=str(uuid.uuid4()),
        samples_spec=[
            (t1, "train", b1, "0 0.50000000 0.50000000 0.25000000 0.25000000\n"),
            (t2, "val", b2, "0 0.40000000 0.40000000 0.20000000 0.20000000\n"),
        ],
    )
    assign_v2, cfg_v2, blobs_v2 = _make_manifest_and_sync(
        project_id=project_a,
        dataset_id=str(uuid.uuid4()),
        samples_spec=[
            (t1, "train", b1, "0 0.50000000 0.50000000 0.25000000 0.25000000\n"),
            (t2, "val", b2, "0 0.40000000 0.40000000 0.20000000 0.20000000\n"),
            (t3, "train", b3, "0 0.30000000 0.30000000 0.10000000 0.10000000\n"),
        ],
    )
    all_blobs = {**blobs_v1, **blobs_v2}
    fetched_urls: list[str] = []

    def _downloader(
        url: str, dst: Path, expected_sha: str, _limit: int, exact_size: int | None
    ) -> int:
        fetched_urls.append(url)
        raw = all_blobs[url]
        assert _sha256(raw) == expected_sha
        if exact_size is not None:
            assert len(raw) == exact_size
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(raw)
        return len(raw)

    stats_1 = sync_frozen_dataset(
        cache_root=cache_root,
        assignment=assign_v1,
        config=cfg_v1,
        destination=tmp_path / "run1_dataset",
        downloader=_downloader,
    )
    assert stats_1.cache_hits == 0
    assert stats_1.cache_misses == 2
    assert stats_1.bytes_downloaded == len(b1) + len(b2)
    assert stats_1.verified_members == 2

    fetched_urls.clear()
    stats_2 = sync_frozen_dataset(
        cache_root=cache_root,
        assignment=assign_v1,
        config=cfg_v1,
        destination=tmp_path / "run2_dataset",
        downloader=_downloader,
    )
    assert fetched_urls == []
    assert stats_2.cache_hits == 2
    assert stats_2.cache_misses == 0
    assert stats_2.bytes_downloaded == 0
    assert stats_2.bytes_reused_from_cache == len(b1) + len(b2)

    fetched_urls.clear()
    stats_3 = sync_frozen_dataset(
        cache_root=cache_root,
        assignment=assign_v2,
        config=cfg_v2,
        destination=tmp_path / "run3_dataset_v2",
        downloader=_downloader,
    )
    assert len(fetched_urls) == 1
    assert stats_3.cache_hits == 2
    assert stats_3.cache_misses == 1
    assert stats_3.bytes_downloaded == len(b3)
    assert stats_3.bytes_reused_from_cache == len(b1) + len(b2)
    assert stats_3.verified_members == 3

    preview_spec = {
        "config": cfg_v2,
        "dataset_snapshot_digest": "b" * 64,
        "sources": [
            {
                "task_id": t1,
                "image_path": f"images/train/{t1}.jpg",
                "label_path": f"labels/train/{t1}.txt",
                "sha256": _sha256(b1),
                "label_sha256": _sha256(
                    b"0 0.50000000 0.50000000 0.25000000 0.25000000\n"
                ),
                "labels": "0 0.50000000 0.50000000 0.25000000 0.25000000\n",
                "size_bytes": len(b1),
                "width": 64,
                "height": 64,
            }
        ],
    }
    preview_assign = {
        "dataset_ownership": assign_v2["dataset_ownership"],
        "source_urls": {t1: assign_v2["dataset_sync"]["members"][0]["image_url"]},
    }
    fetched_urls.clear()
    _, preview_stats = sync_preview_sources(
        cache_root=cache_root,
        assignment=preview_assign,
        spec=preview_spec,
        input_dir=tmp_path / "preview_input",
        max_source_bytes=8 * 1024**2,
        downloader=_downloader,
    )
    assert fetched_urls == []
    assert preview_stats.cache_hits == 1
    assert preview_stats.bytes_downloaded == 0

    assign_other_proj, cfg_other_proj, blobs_other = _make_manifest_and_sync(
        project_id=project_b,
        dataset_id=str(uuid.uuid4()),
        samples_spec=[
            (t1, "train", b1, "0 0.50000000 0.50000000 0.25000000 0.25000000\n"),
            (t2, "val", b2, "0 0.40000000 0.40000000 0.20000000 0.20000000\n"),
        ],
    )
    all_blobs.update(blobs_other)
    fetched_urls.clear()
    stats_other = sync_frozen_dataset(
        cache_root=cache_root,
        assignment=assign_other_proj,
        config=cfg_other_proj,
        destination=tmp_path / "other_project_dataset",
        downloader=_downloader,
    )
    assert stats_other.cache_hits == 0
    assert stats_other.cache_misses == 2
    assert len(fetched_urls) == 2

    sha_b1 = _sha256(b1)
    owner_file = (
        cache_root
        / "tenants"
        / "default"
        / "projects"
        / project_b
        / "blobs"
        / sha_b1[:2]
        / f"{sha_b1}.owner.json"
    )
    tampered_owner = json.loads(owner_file.read_text(encoding="utf-8"))
    tampered_owner["project_id"] = project_a
    atomic_json(owner_file, tampered_owner)
    with pytest.raises(InputMismatchError, match="ownership mismatch"):
        sync_frozen_dataset(
            cache_root=cache_root,
            assignment=assign_other_proj,
            config=cfg_other_proj,
            destination=tmp_path / "other_project_tampered_owner",
            downloader=_downloader,
        )

    blob_a = (
        cache_root
        / "tenants"
        / "default"
        / "projects"
        / project_a
        / "blobs"
        / sha_b1[:2]
        / sha_b1
    )
    blob_a.write_bytes(b"corrupted-bytes-on-disk")
    fetched_urls.clear()
    stats_healed = sync_frozen_dataset(
        cache_root=cache_root,
        assignment=assign_v1,
        config=cfg_v1,
        destination=tmp_path / "run_corrupt_healed",
        downloader=_downloader,
    )
    assert stats_healed.evicted_corrupt == 1
    assert stats_healed.cache_hits == 1
    assert stats_healed.cache_misses == 1
    assert len(fetched_urls) == 1

    ds_tree = tmp_path / "run2_dataset"
    extra_file = ds_tree / "images" / "train" / "unlisted.jpg"
    extra_file.write_bytes(b"extra")
    with pytest.raises(InputMismatchError, match="Unexpected extra file"):
        verify_materialized_dataset_tree(
            ds_tree,
            manifest=assign_v1["dataset_sync"]["manifest"],
            config=cfg_v1,
            ownership=assign_v1["dataset_ownership"],
        )
    extra_file.unlink()

    tampered_manifest = dict(assign_v1["dataset_sync"]["manifest"])
    tampered_manifest["validation_digest"] = "f" * 64
    assert tampered_manifest["content_digest"] == cfg_v1["dataset_digest"]
    with pytest.raises(
        InputMismatchError, match="Frozen manifest content_digest differs"
    ):
        verify_materialized_dataset_tree(
            ds_tree,
            manifest=tampered_manifest,
            config=cfg_v1,
            ownership=assign_v1["dataset_ownership"],
        )

    missing_target = ds_tree / "images" / "train" / f"{t1}.jpg"
    missing_target.unlink()
    with pytest.raises(InputMismatchError, match="Missing frozen manifest member"):
        verify_materialized_dataset_tree(
            ds_tree,
            manifest=assign_v1["dataset_sync"]["manifest"],
            config=cfg_v1,
            ownership=assign_v1["dataset_ownership"],
        )


def test_resumable_download_and_upload_resume_across_interruptions_and_bypass_http_proxy(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("ALL_PROXY", "http://127.0.0.1:9")

    payload = b"0123456789abcdef" * 4096
    expected_sha = _sha256(payload)
    cut_point = len(payload) // 2
    get_calls: list[str | None] = []

    def _download_handler(request: httpx.Request) -> httpx.Response:
        range_hdr = request.headers.get("Range")
        get_calls.append(range_hdr)
        assert request.headers.get("X-Training-Executor-Token") == "tok_" + "x" * 36
        if len(get_calls) == 1:
            assert range_hdr is None
            return httpx.Response(200, content=payload[:cut_point])
        assert range_hdr == f"bytes={cut_point}-"
        return httpx.Response(
            206,
            headers={
                "Content-Range": f"bytes {cut_point}-{len(payload) - 1}/{len(payload)}"
            },
            content=payload[cut_point:],
        )

    dst = tmp_path / "sample.bin"
    transferred = resumable_download(
        "http://127.0.0.1:19500/training-data/inputs/grant_token_abcdef123456",
        dst,
        expected_sha,
        10 * 1024 * 1024,
        exact_size=len(payload),
        executor_token="tok_" + "x" * 36,
        retry_backoff_seconds=0.0,
        transport=httpx.MockTransport(_download_handler),
    )
    assert get_calls == [None, f"bytes={cut_point}-"]
    assert transferred == len(payload)
    assert dst.read_bytes() == payload
    assert not dst.with_name("sample.bin.part").exists()

    staged = bytearray()
    put_ranges: list[str] = []
    fail_second_chunk_once = True

    target = {
        "url": "http://127.0.0.1:19500/training-data/uploads/grant_upload_1234567890",
        "headers": {},
        "resumable": True,
    }
    art_large = tmp_path / "checkpoint-0002.pt"
    large_payload = b"A" * 65536 + b"B" * 65536 + b"C" * 10000

    def _large_upload_handler(request: httpx.Request) -> httpx.Response:
        nonlocal fail_second_chunk_once
        assert request.headers.get("X-Training-Executor-Token") == "tok_" + "x" * 36
        if request.method == "HEAD":
            done = len(staged) == len(large_payload)
            return httpx.Response(
                200,
                headers={
                    "Upload-Offset": str(len(staged)),
                    "Upload-Length": str(len(large_payload)),
                    "X-YOAO-Upload-Confirmed": "true" if done else "false",
                },
            )
        cr = request.headers["Content-Range"]
        put_ranges.append(cr)
        body = request.read()
        if cr.startswith("bytes 65536-") and fail_second_chunk_once:
            fail_second_chunk_once = False
            raise httpx.ReadTimeout("simulated upload drop")
        start_off = int(cr.split(" ")[1].split("-")[0])
        assert start_off == len(staged)
        staged.extend(body)
        done = len(staged) == len(large_payload)
        return httpx.Response(
            200 if done else 204,
            headers={
                "Upload-Offset": str(len(staged)),
                "Upload-Length": str(len(large_payload)),
                "X-YOAO-Upload-Confirmed": "true" if done else "false",
            },
        )

    art_large.write_bytes(large_payload)
    large_spec = {
        "name": "checkpoint-0002.pt",
        "role": "checkpoint",
        "sha256": _sha256(large_payload),
        "size_bytes": len(large_payload),
    }
    resp, sent = resumable_upload(
        art_large,
        large_spec,
        target,
        executor_token="tok_" + "x" * 36,
        chunk_bytes=65536,
        retry_backoff_seconds=0.0,
        transport=httpx.MockTransport(_large_upload_handler),
    )
    assert resp.status_code == 200
    assert bytes(staged) == large_payload
    assert sent == len(large_payload)
    assert put_ranges == [
        f"bytes 0-65535/{len(large_payload)}",
        f"bytes 65536-131071/{len(large_payload)}",
        f"bytes 65536-131071/{len(large_payload)}",
        f"bytes 131072-{len(large_payload) - 1}/{len(large_payload)}",
    ]


@pytest.mark.parametrize("confirmed", [False, True])
def test_lost_final_upload_reply_requires_confirmed_offset(tmp_path, confirmed):
    payload = b"checkpoint"
    path = tmp_path / "checkpoint.pt"
    path.write_bytes(payload)
    spec = {"size_bytes": len(payload), "sha256": _sha256(payload)}
    target = {
        "url": "http://127.0.0.1:19500/training-data/uploads/checkpoint",
        "resumable": True,
    }
    uploads = []

    def channel(request):
        if request.method == "PUT":
            uploads.append(request.read())
            raise httpx.ReadTimeout("lost final response")
        return httpx.Response(
            200,
            headers={
                "Upload-Offset": str(len(payload) if uploads else 0),
                "Upload-Length": str(len(payload)),
                "X-YOAO-Upload-Confirmed": "true" if uploads and confirmed else "false",
            },
        )

    def publish():
        return resumable_upload(
            path,
            spec,
            target,
            max_retries=1,
            retry_backoff_seconds=0,
            transport=httpx.MockTransport(channel),
        )

    if confirmed:
        response, _ = publish()
        assert response.headers["X-YOAO-Upload-Confirmed"] == "true"
    else:
        with pytest.raises(httpx.RemoteProtocolError):
            publish()
    assert uploads == [payload]


def test_last_chunk_acknowledgement_without_publication_is_not_success(tmp_path):
    path = tmp_path / "report.json"
    path.write_bytes(b"{}")

    def channel(request):
        return httpx.Response(
            200,
            headers={
                "Upload-Offset": "0" if request.method == "HEAD" else "2",
                "Upload-Length": "2",
                "X-YOAO-Upload-Confirmed": "false",
            },
        )

    with pytest.raises(httpx.RemoteProtocolError):
        resumable_upload(
            path,
            {"size_bytes": 2, "sha256": _sha256(b"{}")},
            {
                "url": "http://127.0.0.1:19500/training-data/uploads/report",
                "resumable": True,
            },
            max_retries=0,
            transport=httpx.MockTransport(channel),
        )


def test_physical_process_identity_verifies_pid_and_start_ticks_and_guards_pid_reuse() -> (
    None
):
    proc = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(30)"],
        start_new_session=True,
    )
    try:
        attempt_a = str(uuid.uuid4())
        attempt_b = str(uuid.uuid4())
        ident = capture_process_identity(proc.pid, attempt_id=attempt_a)
        assert ident["pid"] == proc.pid
        assert "start_ticks" in ident
        assert (
            verify_physical_process(ident, expected_attempt_id=attempt_a)
            == "alive_same_process"
        )
        assert (
            verify_physical_process(ident, expected_attempt_id=attempt_b)
            == "attempt_mismatch"
        )

        mismatched_ticks = {
            **ident,
            "pgid": -1,
            "start_ticks": max(1, int(ident["start_ticks"]) - 999999),
        }
        assert (
            verify_physical_process(mismatched_ticks, expected_attempt_id=attempt_a)
            == "exited_or_reused"
        )
        assert (
            terminate_verified_process(mismatched_ticks, expected_attempt_id=attempt_a)
            is True
        )
        assert proc.poll() is None

        assert (
            terminate_verified_process(
                ident, expected_attempt_id=attempt_a, grace_seconds=0.5
            )
            is True
        )
        proc.wait(timeout=5)
        assert (
            verify_physical_process(ident, expected_attempt_id=attempt_a)
            == "exited_or_reused"
        )
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


def test_lease_bounded_offline_stop_preserves_confirmed_checkpoint_and_reconnect_prevents_duplicate_or_stale_publish(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    token_file = tmp_path / "slot.token"
    token = "yoao_tn_train_secret_" + "t" * 32
    token_file.write_text(token + "\n", encoding="utf-8")
    token_file.chmod(0o600)

    plugin_root = tmp_path / "plugins"
    plugin_dir = plugin_root / "local_plugin"
    plugin_dir.mkdir(parents=True)
    entry_script = plugin_dir / "trainer_entry.py"
    spawn_counter_file = tmp_path / "spawn_count.txt"
    entry_script.write_text(
        "import hashlib, json, pathlib, sys, time\n"
        "args = sys.argv[1:]\n"
        "out = pathlib.Path(args[args.index('--output') + 1])\n"
        "cnt_path = pathlib.Path(" + repr(str(spawn_counter_file)) + ")\n"
        "cur = int(cnt_path.read_text()) if cnt_path.exists() else 0\n"
        "cnt_path.write_text(str(cur + 1))\n"
        "cp1 = b'confirmed-epoch-1-checkpoint-weights'\n"
        "(out / 'checkpoint-0001.pt').write_bytes(cp1)\n"
        "(out / 'checkpoint.json').write_text(json.dumps({\n"
        "    'name': 'checkpoint-0001.pt',\n"
        "    'epoch': 1,\n"
        "    'sha256': hashlib.sha256(cp1).hexdigest(),\n"
        "    'size_bytes': len(cp1),\n"
        "}))\n"
        "time.sleep(0.4)\n"
        "(out / 'checkpoint-0002.pt').write_bytes(b'partial-unconfirmed')\n"
        "(out / 'checkpoint.json').write_text(json.dumps({\n"
        "    'name': 'checkpoint-0002.pt',\n"
        "    'epoch': 2,\n"
        "    'sha256': 'f' * 64,\n"
        "    'size_bytes': 99999,\n"
        "}))\n"
        "time.sleep(20.0)\n",
        encoding="utf-8",
    )
    (plugin_dir / "manifest.json").write_text(
        json.dumps(
            {
                "manifest_schema": "yoao-extension-manifest/v1",
                "extension_point": "trainer",
                "protocol_version": "yoao-trainer/v1",
                "plugin_id": "yoao.trainer.test",
                "version": "1.0.0",
                "display_name": "Test Trainer",
                "entrypoint": [sys.executable, str(entry_script)],
            }
        ),
        encoding="utf-8",
    )

    monkeypatch.setenv("TRAINING_NODE_ID", "remote-node-1")
    monkeypatch.setenv("TRAINING_EXECUTOR_ROLE", "training")
    monkeypatch.setenv("TRAINING_DEVICE_KIND", "cpu")
    monkeypatch.setenv("TRAINING_CPU_SLOT", "0")
    monkeypatch.setenv("TRAINING_STATE_DIR", str(tmp_path / "state"))
    monkeypatch.setenv("TRAINING_EXECUTOR_TOKEN_FILE", str(token_file))
    monkeypatch.setenv("TRAINING_LOCAL_PLUGIN_ROOTS", str(plugin_root))
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg"))
    monkeypatch.delenv("YOAO_DATA_DIR", raising=False)
    monkeypatch.setenv(
        "TRAINING_API_URL", "http://127.0.0.1:19600/api/v1/internal/training"
    )

    project_id = str(uuid.uuid4())
    dataset_id = str(uuid.uuid4())
    t1, t2 = str(uuid.uuid4()), str(uuid.uuid4())
    assign_v1, cfg_v1, blobs = _make_manifest_and_sync(
        project_id=project_id,
        dataset_id=dataset_id,
        samples_spec=[
            (
                t1,
                "train",
                b"img-train-bytes",
                "0 0.50000000 0.50000000 0.20000000 0.20000000\n",
            ),
            (
                t2,
                "val",
                b"img-val-bytes",
                "0 0.50000000 0.50000000 0.20000000 0.20000000\n",
            ),
        ],
    )
    run_id = str(uuid.uuid4())
    attempt_id = str(uuid.uuid4())
    cfg_v1.update(
        {
            "framework": "ultralytics",
            "task": "detect",
            "dataset_contract": "ultralytics-bbox-1",
            "trainer_protocol": "yoao-trainer/v1",
            "adapter_revision": 3,
            "parameters": {"epochs": 5},
            "trainer_plugin": {
                "plugin_id": "yoao.trainer.test",
                "execution_mode": "local_process",
                "entrypoint": [sys.executable, str(entry_script)],
                "requires_gpu": False,
                "resource": {},
            },
        }
    )
    config_digest = _canonical_digest(cfg_v1)
    assignment = {
        **assign_v1,
        "run_id": run_id,
        "attempt_id": attempt_id,
        "lease_token": "lease_" + "l" * 40,
        "lease_ttl_seconds": 1.2,
        "config": cfg_v1,
        "config_digest": config_digest,
        "resume": None,
    }

    network_online = False
    stale_mode = False
    uploaded_blobs: dict[str, bytes] = {}
    finish_calls: list[dict[str, Any]] = []

    def _api_handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.endswith("/observations"):
            return httpx.Response(
                200, json={"acknowledged_logs": 0, "acknowledged_telemetry": 0}
            )
        if not network_online:
            raise httpx.ConnectError("control channel offline")
        if stale_mode:
            return httpx.Response(
                409,
                json={"detail": {"code": "stale_attempt", "message": "lease bumped"}},
            )
        if path.endswith("/heartbeat"):
            return httpx.Response(
                200,
                json={"stop": False, "reason": None, "lease_ttl_seconds": 5.0},
            )
        if path.endswith("/checkpoints") or path.endswith("/uploads"):
            body = json.loads(request.read().decode("utf-8"))
            out = {}
            for art in body["artifacts"]:
                out[art["name"]] = {
                    "url": f"http://127.0.0.1:19600/training-data/uploads/up_{art['name']}",
                    "headers": {},
                    "resumable": True,
                }
            return httpx.Response(200, json=out)
        if path.endswith("/finish"):
            finish_calls.append(json.loads(request.read().decode("utf-8")))
            return httpx.Response(200, json={"id": attempt_id, "status": "failed"})
        return httpx.Response(404)

    sup = Supervisor(container_runtime=None, role="training")
    sup.sync_approved_local_plugins(sup.discovered_local_plugins)
    try:
        sup.client.close()
        sup.client = httpx.Client(
            base_url="http://127.0.0.1:19600/api/v1/internal/training/",
            headers={"X-Training-Executor-Token": token},
            transport=httpx.MockTransport(_api_handler),
        )
        sup.download = lambda url, dst, sha, _lim, exact_size=None: (
            dst.parent.mkdir(parents=True, exist_ok=True),
            dst.write_bytes(blobs[url]),
            len(blobs[url]),
        )[2]

        orig_upload_and_finish = sup.upload_and_finish

        def _stop_while_offline(j: dict[str, Any], d: Path) -> bool:
            if not network_online:
                sup.shutdown.set()
            return orig_upload_and_finish(j, d)

        sup.upload_and_finish = _stop_while_offline

        journal: dict[str, Any] = {
            "claim": {
                "executor_id": sup.executor_id,
                "boot_id": sup.boot,
                "claim_id": str(uuid.uuid4()),
                "resource_id": sup.resource,
                "runtime": sup.runtime,
            },
            "assignment": assignment,
            "phase": "preparing",
        }
        sup.save(journal)

        t_start = time.monotonic()
        sup.execute(journal, recovery=False)
        elapsed = time.monotonic() - t_start

        assert elapsed < 6.0
        assert int(spawn_counter_file.read_text()) == 1
        assert sup.journal_path.is_file()
        saved_journal = json.loads(sup.journal_path.read_text(encoding="utf-8"))
        assert saved_journal["outcome"] == "failed"
        assert saved_journal["attempt_executed_once"] is True

        attempt_dir = sup.state / "attempts" / attempt_id
        assert (attempt_dir / "train.log").is_file()
        assert (attempt_dir / "checkpoint-0001.pt").read_bytes() == (
            b"confirmed-epoch-1-checkpoint-weights"
        )
        cp_meta = json.loads(
            (attempt_dir / "checkpoint.json").read_text(encoding="utf-8")
        )
        assert cp_meta["name"] == "checkpoint-0001.pt"
        assert cp_meta["epoch"] == 1

        sup.shutdown.clear()
        sup.upload_and_finish = orig_upload_and_finish

        def _mock_resumable_upload(path: Path, spec: Any, _target: Any, **_kw: Any):
            uploaded_blobs[spec["name"]] = path.read_bytes()
            return (
                httpx.Response(200, request=httpx.Request("PUT", _target["url"])),
                len(uploaded_blobs[spec["name"]]),
            )

        monkeypatch.setattr(
            "training_executor.worker.resumable_upload", _mock_resumable_upload
        )

        stale_journal = json.loads(json.dumps(saved_journal))
        network_online = True
        stale_mode = True
        sup.execute(stale_journal, recovery=False)
        assert int(spawn_counter_file.read_text()) == 1
        assert uploaded_blobs == {}
        assert finish_calls == []

        stale_mode = False
        attempt_dir.mkdir(parents=True, exist_ok=True)
        (attempt_dir / "train.log").write_bytes(b"preserved log\n")
        cp1_bytes = b"confirmed-epoch-1-checkpoint-weights"
        (attempt_dir / "checkpoint-0001.pt").write_bytes(cp1_bytes)
        atomic_json(
            attempt_dir / "checkpoint.json",
            {
                "name": "checkpoint-0001.pt",
                "role": "checkpoint",
                "epoch": 1,
                "sha256": _sha256(cp1_bytes),
                "size_bytes": len(cp1_bytes),
            },
        )
        atomic_json(attempt_dir / "config.json", cfg_v1)
        reconnect_journal = json.loads(json.dumps(saved_journal))
        reconnect_journal.pop("artifacts", None)
        reconnect_journal.pop("finish_body", None)
        sup.save(reconnect_journal)

        sup.execute(reconnect_journal, recovery=False)
        assert int(spawn_counter_file.read_text()) == 1
        assert uploaded_blobs["checkpoint-0001.pt"] == cp1_bytes
        assert "train.log" in uploaded_blobs
        assert len(finish_calls) == 1
        assert finish_calls[0]["status"] == "failed"
    finally:
        sup.close()


def test_transient_control_outage_within_lease_succeeds_in_one_execution_and_live_process_blocks_premature_recovery(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    token_file = tmp_path / "slot2.token"
    token = "yoao_tn_train_secret_" + "u" * 32
    token_file.write_text(token + "\n", encoding="utf-8")
    token_file.chmod(0o600)

    plugin_root = tmp_path / "plugins_ok"
    plugin_dir = plugin_root / "local_plugin_ok"
    plugin_dir.mkdir(parents=True)
    entry_script = plugin_dir / "trainer_ok.py"
    spawn_counter_file = tmp_path / "spawn_ok_count.txt"
    entry_script.write_text(
        "import hashlib, json, pathlib, sys, time\n"
        "args = sys.argv[1:]\n"
        "spec_p = pathlib.Path(args[args.index('--spec') + 1])\n"
        "out = pathlib.Path(args[args.index('--output') + 1])\n"
        "cnt_path = pathlib.Path(" + repr(str(spawn_counter_file)) + ")\n"
        "cur = int(cnt_path.read_text()) if cnt_path.exists() else 0\n"
        "cnt_path.write_text(str(cur + 1))\n"
        "spec = json.loads(spec_p.read_text())\n"
        "time.sleep(0.7)\n"
        "w = b'trained-final-weights'\n"
        "cp = b'trained-final-checkpoint'\n"
        "m = b'{\"map50\": 0.91}'\n"
        "(out / 'weights.pt').write_bytes(w)\n"
        "(out / 'checkpoint-0003.pt').write_bytes(cp)\n"
        "(out / 'metrics.json').write_bytes(m)\n"
        "(out / 'checkpoint.json').write_text(json.dumps({\n"
        "    'name': 'checkpoint-0003.pt',\n"
        "    'epoch': 3,\n"
        "    'sha256': hashlib.sha256(cp).hexdigest(),\n"
        "    'size_bytes': len(cp),\n"
        "}))\n"
        "receipt = {\n"
        "    'protocol_version': 'yoao-trainer/v1',\n"
        "    'status': 'succeeded',\n"
        "    'artifacts': [\n"
        "        {'filename': 'weights.pt', 'role': 'weights', 'sha256': hashlib.sha256(w).hexdigest(), 'size_bytes': len(w)},\n"
        "        {'filename': 'checkpoint-0003.pt', 'role': 'checkpoint', 'sha256': hashlib.sha256(cp).hexdigest(), 'size_bytes': len(cp)},\n"
        "        {'filename': 'metrics.json', 'role': 'metrics', 'sha256': hashlib.sha256(m).hexdigest(), 'size_bytes': len(m)},\n"
        "    ],\n"
        "}\n"
        "(out / 'result.json').write_text(json.dumps(receipt))\n",
        encoding="utf-8",
    )
    (plugin_dir / "manifest.json").write_text(
        json.dumps(
            {
                "manifest_schema": "yoao-extension-manifest/v1",
                "extension_point": "trainer",
                "protocol_version": "yoao-trainer/v1",
                "plugin_id": "yoao.trainer.ok",
                "version": "1.0.0",
                "display_name": "OK Trainer",
                "entrypoint": [sys.executable, str(entry_script)],
            }
        ),
        encoding="utf-8",
    )

    monkeypatch.setenv("TRAINING_NODE_ID", "remote-node-2")
    monkeypatch.setenv("TRAINING_EXECUTOR_ROLE", "training")
    monkeypatch.setenv("TRAINING_DEVICE_KIND", "cpu")
    monkeypatch.setenv("TRAINING_CPU_SLOT", "0")
    monkeypatch.setenv("TRAINING_STATE_DIR", str(tmp_path / "state_ok"))
    monkeypatch.setenv("TRAINING_EXECUTOR_TOKEN_FILE", str(token_file))
    monkeypatch.setenv("TRAINING_LOCAL_PLUGIN_ROOTS", str(plugin_root))
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg_ok"))
    monkeypatch.delenv("YOAO_DATA_DIR", raising=False)
    monkeypatch.setenv(
        "TRAINING_API_URL", "http://127.0.0.1:19601/api/v1/internal/training"
    )

    project_id = str(uuid.uuid4())
    dataset_id = str(uuid.uuid4())
    t1, t2 = str(uuid.uuid4()), str(uuid.uuid4())
    assign_v1, cfg_v1, blobs = _make_manifest_and_sync(
        project_id=project_id,
        dataset_id=dataset_id,
        samples_spec=[
            (t1, "train", b"img-1", "0 0.50000000 0.50000000 0.20000000 0.20000000\n"),
            (t2, "val", b"img-2", "0 0.50000000 0.50000000 0.20000000 0.20000000\n"),
        ],
    )
    cfg_v1.pop("input_contract", None)
    cfg_v1.update(
        {
            "framework": "ultralytics",
            "task": "detect",
            "dataset_contract": "ultralytics-bbox-1",
            "trainer_protocol": "yoao-trainer/v1",
            "adapter_revision": 3,
            "parameters": {"epochs": 3},
            "trainer_plugin": {
                "plugin_id": "yoao.trainer.ok",
                "execution_mode": "local_process",
                "entrypoint": [sys.executable, str(entry_script)],
                "requires_gpu": False,
                "resource": {},
            },
        }
    )
    run_id = str(uuid.uuid4())
    attempt_id = str(uuid.uuid4())
    config_digest = _canonical_digest(cfg_v1)
    assignment = {
        **assign_v1,
        "run_id": run_id,
        "attempt_id": attempt_id,
        "lease_token": "lease_" + "m" * 40,
        "lease_ttl_seconds": 8.0,
        "config": cfg_v1,
        "config_digest": config_digest,
        "resume": None,
    }

    hb_count = 0
    finish_payloads: list[dict[str, Any]] = []
    uploaded: dict[str, bytes] = {}

    def _api_handler(request: httpx.Request) -> httpx.Response:
        nonlocal hb_count
        path = request.url.path
        if path.endswith("/observations"):
            return httpx.Response(
                200, json={"acknowledged_logs": 0, "acknowledged_telemetry": 0}
            )
        if path.endswith("/heartbeat"):
            hb_count += 1
            if hb_count == 1:
                raise httpx.ConnectError("transient brief control drop within lease")
            return httpx.Response(
                200, json={"stop": False, "reason": None, "lease_ttl_seconds": 8.0}
            )
        if path.endswith("/checkpoints") or path.endswith("/uploads"):
            body = json.loads(request.read().decode("utf-8"))
            return httpx.Response(
                200,
                json={
                    art["name"]: {
                        "url": f"http://127.0.0.1:19601/training-data/uploads/{art['name']}",
                        "headers": {},
                        "resumable": True,
                    }
                    for art in body["artifacts"]
                },
            )
        if path.endswith("/finish"):
            finish_payloads.append(json.loads(request.read().decode("utf-8")))
            return httpx.Response(200, json={"id": attempt_id, "status": "succeeded"})
        return httpx.Response(404)

    monkeypatch.setattr(
        "training_executor.worker.resumable_upload",
        lambda p, s, t, **_k: (
            uploaded.__setitem__(s["name"], p.read_bytes()),
            httpx.Response(200, request=httpx.Request("PUT", t["url"])),
            p.stat().st_size,
        )[1:],
    )

    sup = Supervisor(container_runtime=None, role="training")
    sup.sync_approved_local_plugins(sup.discovered_local_plugins)
    try:
        sup.client.close()
        sup.client = httpx.Client(
            base_url="http://127.0.0.1:19601/api/v1/internal/training/",
            headers={"X-Training-Executor-Token": token},
            transport=httpx.MockTransport(_api_handler),
        )
        sup.download = lambda url, dst, sha, _lim, exact_size=None: (
            dst.parent.mkdir(parents=True, exist_ok=True),
            dst.write_bytes(blobs[url]),
            len(blobs[url]),
        )[2]

        journal = {
            "claim": {
                "executor_id": sup.executor_id,
                "boot_id": sup.boot,
                "claim_id": str(uuid.uuid4()),
                "resource_id": sup.resource,
                "runtime": sup.runtime,
            },
            "assignment": assignment,
            "phase": "preparing",
        }
        sup.save(journal)
        sup.execute(journal, recovery=False)

        assert int(spawn_counter_file.read_text()) == 1
        assert len(finish_payloads) == 1
        assert finish_payloads[0]["status"] == "succeeded"
        assert uploaded["weights.pt"] == b"trained-final-weights"
        assert uploaded["checkpoint-0003.pt"] == b"trained-final-checkpoint"
        assert not sup.journal_path.exists()

        monkeypatch.setattr(
            "training_executor.worker.verify_physical_process",
            lambda *_a, **_k: "alive_same_process",
        )
        monkeypatch.setattr(
            "training_executor.worker.terminate_verified_process",
            lambda *_a, **_k: False,
        )
        with pytest.raises(LeaseRetainedError, match="still alive"):
            sup._reconcile_process_on_reconnect(
                {
                    "assignment": {"attempt_id": attempt_id},
                    "process": {
                        "pid": 99999,
                        "start_ticks": 123,
                        "attempt_id": attempt_id,
                    },
                }
            )

        cp_dir = tmp_path / "expired_cp_dir"
        cp_dir.mkdir(parents=True, exist_ok=True)
        cp_file = cp_dir / "checkpoint-0002.pt"
        cp_file.write_bytes(b"offline-cp-bytes")
        cp_spec = {
            "name": "checkpoint-0002.pt",
            "role": "checkpoint",
            "sha256": _sha256(b"offline-cp-bytes"),
            "size_bytes": len(b"offline-cp-bytes"),
            "epoch": 2,
        }
        atomic_json(cp_dir / "checkpoint.json", cp_spec)
        sup.stop_training.clear()
        sup.stop_reason = None
        sup._lease_deadline_monotonic = time.monotonic() - 1.0
        api_called = False

        def _forbid_api(*_args, **_kwargs):
            nonlocal api_called
            api_called = True
            raise AssertionError("Expired lease must not issue checkpoint network I/O")

        monkeypatch.setattr(sup, "api", _forbid_api)
        assert (
            sup._upload_confirmed_checkpoint(
                {"assignment": {"attempt_id": attempt_id}}, cp_dir, cp_spec
            )
            is False
        )
        assert api_called is False
        assert sup.stop_training.is_set()
        assert sup.stop_reason == "lease_expired_offline"
        assert (cp_dir / "checkpoint.json").is_file()
        assert cp_file.is_file()
    finally:
        sup.close()
