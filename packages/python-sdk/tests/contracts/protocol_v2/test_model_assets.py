from __future__ import annotations

import asyncio
import hashlib
from uuid import uuid4

import pytest
from pydantic import ValidationError

from yoao_inference_contract.plugin_assets import (
    PluginAsset,
    classify_asset_governance_mode,
    verify_prepare_receipt_for_approval,
)
from yoao_protocol_v2.model_asset_preparer import (
    ManifestAssetSource,
    ModelAssetCachePreparer,
)
from yoao_protocol_v2.model_assets import ExpectedAssetDigest, ModelPrepareRequest


def _asset(
    path: str, payload: bytes, source_id: str = "official-hf"
) -> tuple[ManifestAssetSource, ExpectedAssetDigest]:
    sha = hashlib.sha256(payload).hexdigest()
    return (
        ManifestAssetSource(
            path=path, sha256=sha, size_bytes=len(payload), source_id=source_id
        ),
        ExpectedAssetDigest(path=path, sha256=sha, size_bytes=len(payload)),
    )


def test_governance_mode_classification_and_strict_schema_rejects_urls_and_paths() -> (
    None
):
    assert (
        classify_asset_governance_mode(
            execution_mode="direct",
            asset_manifest_sha256=None,
            supports_on_demand_prepare=False,
        )
        == "external_managed"
    )
    assert (
        classify_asset_governance_mode(
            execution_mode="container",
            asset_manifest_sha256="a" * 64,
            supports_on_demand_prepare=False,
        )
        == "prestart_prepare_assets"
    )
    assert (
        classify_asset_governance_mode(
            execution_mode="local_process",
            asset_manifest_sha256="a" * 64,
            supports_on_demand_prepare=True,
        )
        == "on_demand_prepare"
    )

    for bad_path in (
        "https://evil.test/model.pt",
        "/etc/passwd",
        "../escape.pt",
        "a\\b.pt",
    ):
        with pytest.raises(ValidationError):
            ExpectedAssetDigest(path=bad_path, sha256="a" * 64, size_bytes=10)

    with pytest.raises(ValidationError):
        ModelPrepareRequest.model_validate(
            {
                "operation_id": str(uuid4()),
                "model_id": "yolo",
                "variants": {},
                "expected_asset_manifest_sha256": "a" * 64,
                "expected_assets": [
                    {"path": "weights/a.pt", "sha256": "a" * 64, "size_bytes": 10}
                ],
                "arbitrary_url": "https://evil.test",
            }
        )


def test_concurrent_same_digest_coalesces_to_single_fetch_and_hot_hit_downloads_zero_bytes(
    tmp_path,
) -> None:
    payload_v1 = b"yolo11n-weights-payload" * 100
    payload_v2 = b"yolo11s-weights-payload" * 120
    src_v1, exp_v1 = _asset("weights/yolo11n.pt", payload_v1)
    src_v2, exp_v2 = _asset("weights/yolo11s.pt", payload_v2)
    manifest_sha = "b" * 64

    fetch_log: list[str] = []

    async def fetcher(src: ManifestAssetSource):
        fetch_log.append(src.path)
        data = payload_v1 if src.path == src_v1.path else payload_v2
        mid = len(data) // 2
        yield data[:mid]
        await asyncio.sleep(0.05)
        yield data[mid:]

    preparer = ModelAssetCachePreparer(
        cache_dir=tmp_path / "cache",
        boot_id="boot-live-1",
        manifest_sha256=manifest_sha,
        manifest_sources={src_v1.path: src_v1, src_v2.path: src_v2},
        allowed_source_ids=frozenset({"official-hf"}),
        fetcher=fetcher,
        min_free_bytes=1024,
    )

    status_before = preparer.status(expected_assets=[exp_v1])
    assert status_before.state == "missing"
    assert fetch_log == []

    async def run_concurrent():
        req1 = ModelPrepareRequest(
            operation_id=uuid4(),
            model_id="yolo",
            variants={"size": "n"},
            expected_asset_manifest_sha256=manifest_sha,
            expected_assets=[exp_v1],
        )
        req2 = ModelPrepareRequest(
            operation_id=uuid4(),
            model_id="yolo",
            variants={"size": "n"},
            expected_asset_manifest_sha256=manifest_sha,
            expected_assets=[exp_v1],
        )
        r1, r2 = await asyncio.gather(preparer.prepare(req1), preparer.prepare(req2))
        return r1, r2

    r1, r2 = asyncio.run(run_concurrent())
    assert r1.status == "ready" and r2.status == "ready"
    assert fetch_log == [src_v1.path]
    assert sorted([r1.cache_hit, r2.cache_hit]) == [False, True]
    assert sorted([r1.downloaded_bytes, r2.downloaded_bytes]) == [0, len(payload_v1)]

    hot_req = ModelPrepareRequest(
        operation_id=uuid4(),
        model_id="yolo",
        variants={"size": "n"},
        expected_asset_manifest_sha256=manifest_sha,
        expected_assets=[exp_v1],
    )
    hot_resp = asyncio.run(preparer.prepare(hot_req))
    assert hot_resp.status == "ready"
    assert hot_resp.cache_hit is True
    assert hot_resp.downloaded_bytes == 0
    assert fetch_log == [src_v1.path]

    v2_req = ModelPrepareRequest(
        operation_id=uuid4(),
        model_id="yolo",
        variants={"size": "s"},
        expected_asset_manifest_sha256=manifest_sha,
        expected_assets=[exp_v2],
    )
    v2_resp = asyncio.run(preparer.prepare(v2_req))
    assert v2_resp.status == "ready"
    assert v2_resp.downloaded_bytes == len(payload_v2)
    assert fetch_log == [src_v1.path, src_v2.path]

    ok, err = verify_prepare_receipt_for_approval(
        receipt_boot_id=v2_resp.boot_id,
        expected_boot_id="boot-live-1",
        receipt_status=v2_resp.status,
        verified_assets=[item.model_dump() for item in v2_resp.verified_assets],
        expected_assets=[
            PluginAsset(
                path=exp_v2.path, sha256=exp_v2.sha256, size_bytes=exp_v2.size_bytes
            )
        ],
    )
    assert ok is True and err is None

    stale_ok, stale_err = verify_prepare_receipt_for_approval(
        receipt_boot_id="boot-old-0",
        expected_boot_id="boot-live-1",
        receipt_status=v2_resp.status,
        verified_assets=[item.model_dump() for item in v2_resp.verified_assets],
        expected_assets=[
            PluginAsset(
                path=exp_v2.path, sha256=exp_v2.sha256, size_bytes=exp_v2.size_bytes
            )
        ],
    )
    assert stale_ok is False and stale_err == "stale_boot_id_receipt"


def test_wrong_digest_disk_full_interrupted_and_midflight_revocation_leave_no_corrupt_files(
    tmp_path,
) -> None:
    payload = b"expected-weight-bytes-1234567890"
    src, exp = _asset("weights/model.onnx", payload)
    manifest_sha = "c" * 64

    async def corrupt_fetcher(_src: ManifestAssetSource):
        yield b"corrupted-weight-bytes-999999999"

    p_corrupt = ModelAssetCachePreparer(
        cache_dir=tmp_path / "corrupt",
        boot_id="boot-1",
        manifest_sha256=manifest_sha,
        manifest_sources={src.path: src},
        allowed_source_ids=frozenset({"official-hf"}),
        fetcher=corrupt_fetcher,
        min_free_bytes=0,
    )
    res_corrupt = asyncio.run(
        p_corrupt.prepare(
            ModelPrepareRequest(
                operation_id=uuid4(),
                model_id="m",
                expected_asset_manifest_sha256=manifest_sha,
                expected_assets=[exp],
            )
        )
    )
    assert res_corrupt.status == "failed"
    assert res_corrupt.error_code == "asset_digest_mismatch"
    assert not (tmp_path / "corrupt" / src.path).exists()

    p_full = ModelAssetCachePreparer(
        cache_dir=tmp_path / "full",
        boot_id="boot-1",
        manifest_sha256=manifest_sha,
        manifest_sources={src.path: src},
        allowed_source_ids=frozenset({"official-hf"}),
        fetcher=corrupt_fetcher,
        min_free_bytes=1024,
        free_bytes_provider=lambda _p: 100,
    )
    res_full = asyncio.run(
        p_full.prepare(
            ModelPrepareRequest(
                operation_id=uuid4(),
                model_id="m",
                expected_asset_manifest_sha256=manifest_sha,
                expected_assets=[exp],
            )
        )
    )
    assert res_full.status == "failed"
    assert res_full.error_code == "insufficient_disk_space"

    authorized = {"ok": True}

    async def revoking_fetcher(_src: ManifestAssetSource):
        yield payload[:10]
        authorized["ok"] = False
        yield payload[10:]

    p_revoked = ModelAssetCachePreparer(
        cache_dir=tmp_path / "revoked",
        boot_id="boot-1",
        manifest_sha256=manifest_sha,
        manifest_sources={src.path: src},
        allowed_source_ids=frozenset({"official-hf"}),
        fetcher=revoking_fetcher,
        min_free_bytes=0,
        authorization_check=lambda: authorized["ok"],
    )
    res_revoked = asyncio.run(
        p_revoked.prepare(
            ModelPrepareRequest(
                operation_id=uuid4(),
                model_id="m",
                expected_asset_manifest_sha256=manifest_sha,
                expected_assets=[exp],
            )
        )
    )
    assert res_revoked.status == "failed"
    assert res_revoked.error_code == "authorization_revoked"
    assert not (tmp_path / "revoked" / src.path).exists()
