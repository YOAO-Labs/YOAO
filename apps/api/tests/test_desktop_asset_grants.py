from __future__ import annotations

import base64
import json

import pytest

from app.services.desktop_asset_grants import (
    DesktopAssetPermitError,
    DesktopAssetPermitService,
    NodeByteRange,
)

SECRET = "desktop-asset-test-signing-secret-32b"
SHA_A = "a" * 64
SHA_B = "b" * 64
NODE_SHA = "c" * 64
CONTENT_ID = "44444444-4444-4444-8444-444444444444"
TASK_ID = "11111111-1111-4111-8111-111111111111"


def test_issues_and_verifies_all_five_resource_classes_without_paths_or_secrets() -> (
    None
):
    now = [1_700_000_000.0]
    svc = DesktopAssetPermitService(SECRET, now=lambda: now[0])
    svc.set_active_root_revision("root_main", 1)

    orig = svc.issue_permit(
        resource_kind="original",
        account_id="acc_1",
        session_id="sess_1",
        root_handle="root_main",
        grant_revision=1,
        content_id=CONTENT_ID,
        sha256=SHA_A,
        size_bytes=1024,
        owner_kind="dataset_asset",
    )
    assert orig.asset_url.startswith(f"yoao-asset://local/originals/{CONTENT_ID}?")
    claims = svc.verify_permit(
        orig.token,
        expected_account_id="acc_1",
        expected_session_id="sess_1",
        expected_resource_kind="original",
        expected_root_handle="root_main",
        expected_grant_revision=1,
    )
    assert claims.content_id == CONTENT_ID
    assert claims.owner_kind == "dataset_asset"

    lod_manifest = svc.issue_permit(
        resource_kind="point_cloud_lod_manifest",
        account_id="acc_1",
        session_id="sess_1",
        root_handle="root_main",
        grant_revision=1,
        task_id=TASK_ID,
        content_id=CONTENT_ID,
        sha256=SHA_A,
        size_bytes=2048,
        source_content_id=CONTENT_ID,
        source_sha256=SHA_A,
    )
    assert f"/tasks/{TASK_ID}/point-cloud/lod?" in lod_manifest.asset_url
    assert (
        svc.verify_permit(lod_manifest.token).resource_kind
        == "point_cloud_lod_manifest"
    )

    lod_node = svc.issue_permit(
        resource_kind="point_cloud_lod_node",
        account_id="acc_1",
        session_id="sess_1",
        root_handle="root_main",
        grant_revision=1,
        task_id=TASK_ID,
        content_id=CONTENT_ID,
        sha256=SHA_B,
        size_bytes=4096,
        source_content_id=CONTENT_ID,
        source_sha256=SHA_A,
        node_range=NodeByteRange(
            start=100, end=199, node_id="r0", node_sha256=NODE_SHA
        ),
    )
    assert f"/tasks/{TASK_ID}/point-cloud/lod/chunks/{SHA_B}?" in lod_node.asset_url
    assert svc.verify_permit(
        lod_node.token, expected_range=(100, 199)
    ).node_range == NodeByteRange(
        start=100, end=199, node_id="r0", node_sha256=NODE_SHA
    )

    with pytest.raises(DesktopAssetPermitError) as bad_range:
        svc.verify_permit(lod_node.token, expected_range=(100, 250))
    assert bad_range.value.status_code == 416

    tile = svc.issue_permit(
        resource_kind="image_pyramid_tile",
        account_id="acc_1",
        session_id="sess_1",
        root_handle="root_main",
        grant_revision=1,
        task_id=TASK_ID,
        content_id=CONTENT_ID,
        sha256=SHA_A,
        size_bytes=512,
        generation=2,
        tile_coord=(1, 3, 4),
    )
    assert (
        f"/tasks/{TASK_ID}/image-pyramid/generations/2/tiles/1/3/4?" in tile.asset_url
    )
    assert svc.verify_permit(tile.token).tile_coord == (1, 3, 4)

    tiff = svc.issue_permit(
        resource_kind="tiff_range",
        account_id="acc_1",
        session_id="sess_1",
        root_handle="root_main",
        grant_revision=1,
        content_id=CONTENT_ID,
        sha256=SHA_A,
        size_bytes=8192,
        version_token="immutable-v1",
    )
    assert tiff.asset_url.startswith(f"yoao-asset://local/tiff/{CONTENT_ID}?")
    assert (
        svc.verify_permit(tiff.token, expected_range=(10, 500)).version_token
        == "immutable-v1"
    )
    with pytest.raises(DesktopAssetPermitError) as tiff_oob:
        svc.verify_permit(tiff.token, expected_range=(8000, 9000))
    assert tiff_oob.value.status_code == 416

    encoded_payload = orig.token.split(".")[0]
    padded = encoded_payload + "=" * (-len(encoded_payload) % 4)
    decoded = json.loads(base64.urlsafe_b64decode(padded))
    raw_json = json.dumps(decoded)
    assert "/Users/" not in raw_json
    assert "s3://" not in raw_json
    assert "secret" not in raw_json.lower()


def test_revocation_root_switch_same_revision_expiry_and_tamper() -> None:
    now = [1_700_000_000.0]
    svc = DesktopAssetPermitService(SECRET, now=lambda: now[0])
    svc.set_active_root_revision("root_a", 1)
    svc.set_active_root_revision("root_b", 1)

    permit_a = svc.issue_permit(
        resource_kind="original",
        account_id="acc_1",
        session_id="sess_1",
        root_handle="root_a",
        grant_revision=1,
        content_id=CONTENT_ID,
        sha256=SHA_A,
        size_bytes=128,
        owner_kind="dataset_asset",
        ttl_seconds=30,
    )
    permit_b = svc.issue_permit(
        resource_kind="original",
        account_id="acc_1",
        session_id="sess_1",
        root_handle="root_b",
        grant_revision=1,
        content_id=CONTENT_ID,
        sha256=SHA_A,
        size_bytes=128,
        owner_kind="dataset_asset",
        ttl_seconds=30,
    )

    svc.revoke_root_handle("root_a")
    with pytest.raises(DesktopAssetPermitError) as revoked_root:
        svc.verify_permit(permit_a.token)
    assert revoked_root.value.code == "root_grant_revoked_or_stale"
    assert svc.verify_permit(permit_b.token).root_handle == "root_b"

    tampered = permit_b.token[:-2] + (
        "AA" if not permit_b.token.endswith("AA") else "BB"
    )
    with pytest.raises(DesktopAssetPermitError) as bad_sig:
        svc.verify_permit(tampered)
    assert bad_sig.value.code == "invalid_signature"

    svc.revoke_permit(permit_b.permit_id)
    with pytest.raises(DesktopAssetPermitError) as revoked_p:
        svc.verify_permit(permit_b.token)
    assert revoked_p.value.code == "permit_revoked"

    permit_c = svc.issue_permit(
        resource_kind="original",
        account_id="acc_1",
        session_id="sess_2",
        root_handle="root_b",
        grant_revision=1,
        content_id=CONTENT_ID,
        sha256=SHA_A,
        size_bytes=128,
        owner_kind="dataset_asset",
        ttl_seconds=10,
    )
    svc.revoke_session("sess_2")
    with pytest.raises(DesktopAssetPermitError) as revoked_s:
        svc.verify_permit(permit_c.token)
    assert revoked_s.value.code == "session_revoked"

    permit_exp = svc.issue_permit(
        resource_kind="original",
        account_id="acc_1",
        session_id="sess_3",
        root_handle="root_b",
        grant_revision=1,
        content_id=CONTENT_ID,
        sha256=SHA_A,
        size_bytes=128,
        owner_kind="dataset_asset",
        ttl_seconds=10,
    )
    now[0] += 11.0
    with pytest.raises(DesktopAssetPermitError) as expired:
        svc.verify_permit(permit_exp.token)
    assert expired.value.code == "permit_expired"


def test_rejects_raw_paths_and_records_zero_api_proxy_telemetry() -> None:
    svc = DesktopAssetPermitService(SECRET)
    svc.set_active_root_revision("root_safe", 1)

    with pytest.raises(DesktopAssetPermitError):
        svc.issue_permit(
            resource_kind="original",
            account_id="acc_1",
            session_id="sess_1",
            root_handle="/Users/alice/raw",
            grant_revision=1,
            content_id=CONTENT_ID,
            sha256=SHA_A,
            size_bytes=64,
            owner_kind="dataset_asset",
        )

    with pytest.raises(DesktopAssetPermitError):
        svc.issue_permit(
            resource_kind="tiff_range",
            account_id="acc_1",
            session_id="sess_1",
            root_handle="root_safe",
            grant_revision=1,
            content_id=CONTENT_ID,
            sha256=SHA_A,
            size_bytes=64,
            version_token="s3://bucket/key",
        )

    svc.record_direct_delivery(4096)
    svc.record_direct_delivery(1024)
    snap = svc.get_telemetry()
    assert snap.direct_bytes_delivered == 5120
    assert snap.api_media_proxy_bytes == 0
    assert snap.requests_served == 2
