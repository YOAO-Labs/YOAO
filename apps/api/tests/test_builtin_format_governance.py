"""Integration tests for built-in format governance, disable protection, and runtime enforcement."""

from __future__ import annotations

import hashlib
import json
from types import SimpleNamespace

import pytest
from sqlalchemy.exc import DBAPIError

from app.modules.labeling.format_adapter_store_postgres import _translate_db_error
from app.services.exporting.export_host import resolve_image_export_adapters
from app.services.exporting.packaging import build_export_zip
from app.services.exporting.service import UnsupportedExportError
from app.services.mask_formats.catalog import registry
from tests.factory import create_batch, create_project, create_task


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


@pytest.mark.asyncio
async def test_admin_lists_builtin_families_with_required_by_metadata(
    super_admin, httpx_client
):
    _user, token = super_admin
    resp = await httpx_client.get(
        "/api/v1/admin/format-adapters",
        headers=_auth(token),
    )
    assert resp.status_code == 200, resp.text
    rows = resp.json()
    builtin_rows = [row for row in rows if row["source_tier"] == "builtin"]
    assert len(registry.list()) == 22
    assert len(builtin_rows) == 11
    assert {row["format_id"] for row in builtin_rows} == {
        "yolo",
        "native_json",
        "coco",
        "indexed-png",
        "mot",
        "label-studio-brush",
        "davis",
        "youtube-vos",
        "kitti",
        "nuscenes",
        "pointmask",
    }

    by_id = {row["format_id"]: row for row in builtin_rows}
    row = by_id["yolo"]
    assert {v["format_id"] for v in row["variants"]} == {
        "yolo-det",
        "yolo-obb",
        "yolo-seg",
        "yolo-frames-det",
        "yolo-frames-seg",
    }
    assert by_id["coco"]["media_types"] == ["image", "lidar", "video"]
    assert row["source_tier"] == "builtin"
    assert row["protocol_version"] == "yoao-format-adapter/builtin"
    assert row["status"] == "active"
    assert row["revision"] == 1
    assert row["required_by"] == ["training:ultralytics-yolo"]
    assert row["can_disable"] is False
    assert row["disable_blocker_reason"]
    assert "Ultralytics YOLO" in row["disable_blocker_reason"]

    for fmt_id in ("mot", "coco", "indexed-png", "native_json"):
        row = by_id[fmt_id]
        assert row["source_tier"] == "builtin"
        assert row["required_by"] == []
        assert row["can_disable"] is True
        assert row["disable_blocker_reason"] is None

    single = await httpx_client.get(
        "/api/v1/admin/format-adapters/yolo-det",
        headers=_auth(token),
    )
    assert single.status_code == 200, single.text
    assert single.json()["format_id"] == "yolo-det"
    assert single.json()["can_disable"] is False


@pytest.mark.asyncio
async def test_disable_and_reactivate_voc_propagates_to_formats_and_export(
    db_session, super_admin, httpx_client
):
    user, token = super_admin
    headers = _auth(token)
    project = await create_project(db_session, owner_id=user.id)
    await db_session.flush()

    before = await httpx_client.get(
        f"/api/v1/projects/{project.id}/formats?direction=export",
        headers=headers,
    )
    assert before.status_code == 200
    assert "voc" in {row["format_id"] for row in before.json()}

    export_ok = await httpx_client.post(
        f"/api/v1/projects/{project.id}/export?targets=voc",
        headers=headers,
    )
    assert export_ok.status_code == 200, export_ok.text

    disabled = await httpx_client.post(
        "/api/v1/admin/format-adapters/voc/disable",
        json={"expected_revision": 1},
        headers=headers,
    )
    assert disabled.status_code == 200, disabled.text
    disabled_body = disabled.json()
    assert disabled_body["status"] == "disabled"
    assert disabled_body["revision"] == 2
    assert disabled_body["disabled_at"] is not None

    for query in ("", "?direction=export"):
        listed = await httpx_client.get(
            f"/api/v1/projects/{project.id}/formats{query}",
            headers=headers,
        )
        assert listed.status_code == 200
        assert "voc" not in {row["format_id"] for row in listed.json()}

    export_rejected = await httpx_client.post(
        f"/api/v1/projects/{project.id}/export?targets=voc",
        headers=headers,
    )
    assert export_rejected.status_code == 400

    preflight_rejected = await httpx_client.post(
        f"/api/v1/projects/{project.id}/mask-formats/exports:preflight",
        json={"targets": ["voc"]},
        headers=headers,
    )
    assert preflight_rejected.status_code == 400

    reactivated = await httpx_client.post(
        "/api/v1/admin/format-adapters/voc/activate",
        json={"expected_revision": 2},
        headers=headers,
    )
    assert reactivated.status_code == 200, reactivated.text
    reactivated_body = reactivated.json()
    assert reactivated_body["status"] == "active"
    assert reactivated_body["revision"] == 3
    assert reactivated_body["disabled_at"] is None

    after = await httpx_client.get(
        f"/api/v1/projects/{project.id}/formats?direction=export",
        headers=headers,
    )
    assert after.status_code == 200
    assert "voc" in {row["format_id"] for row in after.json()}

    export_restored = await httpx_client.post(
        f"/api/v1/projects/{project.id}/export?targets=voc",
        headers=headers,
    )
    assert export_restored.status_code == 200, export_restored.text


@pytest.mark.asyncio
async def test_disable_and_reactivate_coco_rejects_export_import_and_prediction_import(
    db_session, super_admin, httpx_client
):
    user, token = super_admin
    headers = _auth(token)
    project = await create_project(db_session, owner_id=user.id)
    await db_session.flush()

    coco_payload = json.dumps(
        {"images": [], "annotations": [], "categories": []}
    ).encode("utf-8")
    coco_sha = hashlib.sha256(coco_payload).hexdigest()

    disabled = await httpx_client.post(
        "/api/v1/admin/format-adapters/coco/disable",
        json={"expected_revision": 1},
        headers=headers,
    )
    assert disabled.status_code == 200, disabled.text
    assert disabled.json()["status"] == "disabled"
    assert disabled.json()["revision"] == 2

    for query in (
        "",
        "?direction=export",
        "?direction=import&target=annotations",
        "?direction=import&target=predictions",
    ):
        listed = await httpx_client.get(
            f"/api/v1/projects/{project.id}/formats{query}",
            headers=headers,
        )
        assert listed.status_code == 200
        assert "coco" not in {row["format_id"] for row in listed.json()}

    export_resp = await httpx_client.post(
        f"/api/v1/projects/{project.id}/export?targets=coco",
        headers=headers,
    )
    assert export_resp.status_code == 400

    export_preflight = await httpx_client.post(
        f"/api/v1/projects/{project.id}/mask-formats/exports:preflight",
        json={"targets": ["coco"]},
        headers=headers,
    )
    assert export_preflight.status_code == 400

    import_preflight = await httpx_client.post(
        f"/api/v1/projects/{project.id}/mask-formats/imports:preflight",
        json={
            "format_id": "coco",
            "staged_object_key": f"mask-format-imports/{project.id}/{user.id}/fake/coco.json",
            "staged_sha256": coco_sha,
            "mapping": {},
            "options": {},
        },
        headers=headers,
    )
    assert import_preflight.status_code == 404
    assert import_preflight.json()["detail"]["reason"] == "format_adapter_not_found"

    pred_rejected = await httpx_client.post(
        f"/api/v1/projects/{project.id}/predictions/import",
        params={"format": "coco", "dry_run": "true"},
        files=[("file", ("coco.json", coco_payload, "application/json"))],
        headers=headers,
    )
    assert pred_rejected.status_code == 422
    assert "disabled" in pred_rejected.text

    with pytest.raises(UnsupportedExportError, match="format adapter disabled: coco"):
        await resolve_image_export_adapters(db_session, ["coco"])

    reactivated = await httpx_client.post(
        "/api/v1/admin/format-adapters/coco/activate",
        json={"expected_revision": 2},
        headers=headers,
    )
    assert reactivated.status_code == 200, reactivated.text
    assert reactivated.json()["status"] == "active"
    assert reactivated.json()["revision"] == 3

    for query in (
        "",
        "?direction=export",
        "?direction=import&target=annotations",
        "?direction=import&target=predictions",
    ):
        listed = await httpx_client.get(
            f"/api/v1/projects/{project.id}/formats{query}",
            headers=headers,
        )
        assert listed.status_code == 200
        assert "coco" in {row["format_id"] for row in listed.json()}

    pred_restored = await httpx_client.post(
        f"/api/v1/projects/{project.id}/predictions/import",
        params={"format": "coco", "dry_run": "true"},
        files=[("file", ("coco.json", coco_payload, "application/json"))],
        headers=headers,
    )
    assert pred_restored.status_code == 200, pred_restored.text

    adapters = await resolve_image_export_adapters(db_session, ["coco"])
    assert "coco" in adapters


@pytest.mark.asyncio
async def test_required_builtin_formats_cannot_be_disabled(
    db_session, super_admin, httpx_client
):
    user, token = super_admin
    headers = _auth(token)
    project = await create_project(db_session, owner_id=user.id)
    await db_session.flush()

    for fmt_id in (
        "yolo",
        "yolo-det",
        "yolo-seg",
        "yolo-obb",
        "yolo-frames-det",
        "yolo-frames-seg",
    ):
        resp = await httpx_client.post(
            f"/api/v1/admin/format-adapters/{fmt_id}/disable",
            json={"expected_revision": 1},
            headers=headers,
        )
        assert resp.status_code == 409, resp.text
        detail = resp.json()["detail"]
        assert detail["error_code"] == "builtin_format_required"
        assert detail["required_by"] == ["training:ultralytics-yolo"]
        assert detail["message"]

        record = await httpx_client.get(
            f"/api/v1/admin/format-adapters/{fmt_id}",
            headers=headers,
        )
        assert record.status_code == 200
        assert record.json()["status"] == "active"
        assert record.json()["revision"] == 1

    listed = await httpx_client.get(
        f"/api/v1/projects/{project.id}/formats?direction=export",
        headers=headers,
    )
    assert listed.status_code == 200
    ids = {row["format_id"] for row in listed.json()}
    assert {"yolo-det", "yolo-seg"} <= ids


@pytest.mark.asyncio
async def test_builtin_format_revision_conflict_unchanged_status_and_blocked_ops(
    super_admin, httpx_client
):
    _user, token = super_admin
    headers = _auth(token)

    stale = await httpx_client.post(
        "/api/v1/admin/format-adapters/voc/disable",
        json={"expected_revision": 99},
        headers=headers,
    )
    assert stale.status_code == 409
    assert stale.json()["detail"] == "format_adapter_revision_conflict"

    unchanged_active = await httpx_client.post(
        "/api/v1/admin/format-adapters/voc/activate",
        json={"expected_revision": 1},
        headers=headers,
    )
    assert unchanged_active.status_code == 409
    assert unchanged_active.json()["detail"] == "format_adapter_status_unchanged"

    disabled = await httpx_client.post(
        "/api/v1/admin/format-adapters/voc/disable",
        json={"expected_revision": 1},
        headers=headers,
    )
    assert disabled.status_code == 200
    assert disabled.json()["revision"] == 2

    unchanged_disabled = await httpx_client.post(
        "/api/v1/admin/format-adapters/voc/disable",
        json={"expected_revision": 2},
        headers=headers,
    )
    assert unchanged_disabled.status_code == 409
    assert unchanged_disabled.json()["detail"] == "format_adapter_status_unchanged"

    retire = await httpx_client.post(
        "/api/v1/admin/format-adapters/voc/retire",
        json={"expected_revision": 2},
        headers=headers,
    )
    assert retire.status_code == 409

    probe = await httpx_client.post(
        "/api/v1/admin/format-adapters/voc/probe",
        headers=headers,
    )
    assert probe.status_code == 404


@pytest.mark.asyncio
async def test_public_catalog_status_and_project_admin_reenable_rbac(
    db_session, super_admin, project_admin, annotator, httpx_client
):
    admin_user, admin_token = super_admin
    _pa_user, pa_token = project_admin
    _ann_user, ann_token = annotator
    project = await create_project(db_session, owner_id=admin_user.id)
    await db_session.flush()

    catalog_resp = await httpx_client.get(
        "/api/v1/plugins/catalog-status",
        headers=_auth(ann_token),
    )
    assert catalog_resp.status_code == 200, catalog_resp.text
    builtin_catalog = [
        item
        for item in catalog_resp.json()
        if item["extension_point"] == "format_adapter"
        and item["source_tier"] == "builtin"
    ]
    assert len(builtin_catalog) == 11
    yolo = next(item for item in builtin_catalog if item["plugin_id"] == "yolo")
    assert yolo["required_by"] == ["training:ultralytics-yolo"]
    assert yolo["can_disable"] is False
    assert yolo["disable_blocker_reason"]
    assert yolo["media_types"] == ["image", "video"]

    pa_disable = await httpx_client.post(
        "/api/v1/admin/format-adapters/coco/disable",
        json={"expected_revision": 1},
        headers=_auth(pa_token),
    )
    assert pa_disable.status_code == 403

    disabled = await httpx_client.post(
        "/api/v1/admin/format-adapters/coco/disable",
        json={"expected_revision": 1},
        headers=_auth(admin_token),
    )
    assert disabled.status_code == 200
    assert disabled.json()["revision"] == 2

    instances_resp = await httpx_client.get(
        "/api/v1/plugins/instances",
        headers=_auth(pa_token),
    )
    assert instances_resp.status_code == 200, instances_resp.text
    by_id = {
        item["instance_id"]: item
        for item in instances_resp.json()
        if item["extension_point"] == "format_adapter"
    }
    assert "voc" not in by_id
    assert by_id["coco"]["source_tier"] == "builtin"
    assert by_id["coco"]["execution_mode"] == "builtin"
    assert by_id["coco"]["status"] == "disabled"
    assert by_id["coco"]["revision"] == 2
    assert by_id["coco"]["can_start"] is False
    assert by_id["coco"]["start_blocker_reason"]
    assert "超级管理员" in by_id["coco"]["start_blocker_reason"]
    assert by_id["yolo"]["status"] == "active"
    assert by_id["yolo"]["can_start"] is False
    assert by_id["yolo"]["start_blocker_reason"] is None
    assert by_id["yolo"]["can_disable"] is False
    assert by_id["yolo"]["required_by"] == ["training:ultralytics-yolo"]

    from sqlalchemy import func, select
    from app.db.models.audit_log import AuditLog
    from app.services.audit import AuditAction

    before_audit_count = await db_session.scalar(
        select(func.count())
        .select_from(AuditLog)
        .where(AuditLog.action == AuditAction.PLUGIN_INSTANCE_STARTED)
    )

    for target_id in ("coco", "coco-frames-seg", "voc", "png-mask"):
        denied = await httpx_client.post(
            f"/api/v1/plugins/instances/format_adapter/{target_id}/start",
            json={"expected_revision": 2},
            headers=_auth(pa_token),
        )
        assert denied.status_code == 403, (
            f"{target_id}: {denied.status_code} {denied.text}"
        )
        assert (
            denied.json()["detail"]["error_code"] == "builtin_format_super_admin_only"
        )

    after_denied_audit_count = await db_session.scalar(
        select(func.count())
        .select_from(AuditLog)
        .where(AuditLog.action == AuditAction.PLUGIN_INSTANCE_STARTED)
    )
    assert after_denied_audit_count == before_audit_count

    still_disabled = await httpx_client.get(
        "/api/v1/admin/format-adapters/coco",
        headers=_auth(admin_token),
    )
    assert still_disabled.status_code == 200
    assert still_disabled.json()["status"] == "disabled"
    assert still_disabled.json()["revision"] == 2

    admin_instances = await httpx_client.get(
        "/api/v1/plugins/instances",
        headers=_auth(admin_token),
    )
    assert admin_instances.status_code == 200
    admin_coco = next(
        item
        for item in admin_instances.json()
        if item["extension_point"] == "format_adapter" and item["instance_id"] == "coco"
    )
    assert admin_coco["can_start"] is True
    assert admin_coco["start_blocker_reason"] is None

    stale_start = await httpx_client.post(
        "/api/v1/plugins/instances/format_adapter/coco/start",
        json={"expected_revision": 1},
        headers=_auth(admin_token),
    )
    assert stale_start.status_code == 409

    started = await httpx_client.post(
        "/api/v1/plugins/instances/format_adapter/coco/start",
        json={"expected_revision": 2},
        headers=_auth(admin_token),
    )
    assert started.status_code == 200, started.text
    assert started.json()["status"] == "active"
    assert started.json()["revision"] == 3

    already_active = await httpx_client.post(
        "/api/v1/plugins/instances/format_adapter/coco/start",
        json={"expected_revision": 3},
        headers=_auth(admin_token),
    )
    assert already_active.status_code == 409
    assert (
        already_active.json()["detail"]["error_code"]
        == "plugin_instance_already_active"
    )

    formats_after = await httpx_client.get(
        f"/api/v1/projects/{project.id}/formats?direction=export",
        headers=_auth(admin_token),
    )
    assert formats_after.status_code == 200
    assert "coco" in {row["format_id"] for row in formats_after.json()}


@pytest.mark.asyncio
async def test_disable_and_reactivate_native_json_blocks_annotations_import(
    db_session, super_admin, httpx_client
):
    user, token = super_admin
    headers = _auth(token)
    project = await create_project(db_session, owner_id=user.id)
    await db_session.flush()

    native_payload = json.dumps(
        {
            "format": "yoao",
            "schema_version": "2.0",
            "exported_at": "2026-12-15T00:00:00Z",
            "exported_from": {"platform": "yoao"},
            "project": {"name": project.name, "type_key": project.type_key},
            "tasks": [],
        }
    ).encode("utf-8")

    before = await httpx_client.post(
        f"/api/v1/projects/{project.id}/annotations/import",
        params={"format": "native_json", "dry_run": "true"},
        files={"file": ("native.json", native_payload, "application/json")},
        headers=headers,
    )
    assert before.status_code == 200, before.text

    disabled = await httpx_client.post(
        "/api/v1/admin/format-adapters/native_json/disable",
        json={"expected_revision": 1},
        headers=headers,
    )
    assert disabled.status_code == 200, disabled.text
    assert disabled.json()["status"] == "disabled"
    assert disabled.json()["revision"] == 2

    rejected = await httpx_client.post(
        f"/api/v1/projects/{project.id}/annotations/import",
        params={"format": "native_json", "dry_run": "true"},
        files={"file": ("native.json", native_payload, "application/json")},
        headers=headers,
    )
    assert rejected.status_code == 422, rejected.text
    assert "disabled" in rejected.text

    reactivated = await httpx_client.post(
        "/api/v1/admin/format-adapters/native_json/activate",
        json={"expected_revision": 2},
        headers=headers,
    )
    assert reactivated.status_code == 200, reactivated.text
    assert reactivated.json()["status"] == "active"

    restored = await httpx_client.post(
        f"/api/v1/projects/{project.id}/annotations/import",
        params={"format": "native_json", "dry_run": "true"},
        files={"file": ("native.json", native_payload, "application/json")},
        headers=headers,
    )
    assert restored.status_code == 200, restored.text


@pytest.mark.asyncio
async def test_builtin_format_governance_rbac_403(
    project_admin, annotator, httpx_client
):
    _pa_user, pa_token = project_admin
    _ann_user, ann_token = annotator

    ann_disable = await httpx_client.post(
        "/api/v1/admin/format-adapters/voc/disable",
        json={"expected_revision": 1},
        headers=_auth(ann_token),
    )
    assert ann_disable.status_code == 403

    ann_activate = await httpx_client.post(
        "/api/v1/admin/format-adapters/voc/activate",
        json={"expected_revision": 1},
        headers=_auth(ann_token),
    )
    assert ann_activate.status_code == 403

    ann_instances = await httpx_client.get(
        "/api/v1/plugins/instances",
        headers=_auth(ann_token),
    )
    assert ann_instances.status_code == 403

    ann_start = await httpx_client.post(
        "/api/v1/plugins/instances/format_adapter/voc/start",
        json={"expected_revision": 1},
        headers=_auth(ann_token),
    )
    assert ann_start.status_code == 403

    pa_activate = await httpx_client.post(
        "/api/v1/admin/format-adapters/voc/activate",
        json={"expected_revision": 1},
        headers=_auth(pa_token),
    )
    assert pa_activate.status_code == 403


@pytest.mark.asyncio
async def test_batch_and_data_manager_export_reject_disabled_builtin_formats(
    db_session, super_admin, httpx_client
):
    user, token = super_admin
    headers = _auth(token)
    project = await create_project(db_session, owner_id=user.id)
    batch = await create_batch(db_session, project_id=project.id)
    task = await create_task(db_session, project_id=project.id)
    await db_session.flush()

    for fmt_id in ("coco", "voc"):
        disabled = await httpx_client.post(
            f"/api/v1/admin/format-adapters/{fmt_id}/disable",
            json={"expected_revision": 1},
            headers=headers,
        )
        assert disabled.status_code == 200, disabled.text

        batch_resp = await httpx_client.post(
            f"/api/v1/projects/{project.id}/batches/{batch.id}/export",
            params={"targets": [fmt_id]},
            headers=headers,
        )
        assert batch_resp.status_code == 400, batch_resp.text

        dm_resp = await httpx_client.post(
            f"/api/v1/projects/{project.id}/data-manager/tasks/export",
            json={"task_ids": [str(task.id)], "targets": [fmt_id]},
            headers=headers,
        )
        assert dm_resp.status_code == 400, dm_resp.text


@pytest.mark.asyncio
async def test_oversized_expected_revision_returns_422_and_db_22003_maps_to_422(
    super_admin, httpx_client
):
    _user, token = super_admin
    headers = _auth(token)

    for url in (
        "/api/v1/admin/format-adapters/voc/disable",
        "/api/v1/admin/format-adapters/voc/activate",
        "/api/v1/plugins/instances/format_adapter/voc/start",
    ):
        resp = await httpx_client.post(
            url,
            json={"expected_revision": 3_000_000_000},
            headers=headers,
        )
        assert resp.status_code == 422, f"{url}: {resp.status_code} {resp.text}"

    translated = _translate_db_error(
        DBAPIError(
            "SELECT 1",
            {},
            SimpleNamespace(sqlstate="22003"),
        )
    )
    assert translated.status_code == 422


@pytest.mark.asyncio
async def test_worker_build_export_zip_blocks_disabled_video_and_lidar_formats(
    db_session, super_admin, httpx_client
):
    user, token = super_admin
    headers = _auth(token)

    video_project = await create_project(db_session, owner_id=user.id)
    video_project.data_type = "video"
    video_project.type_key = "video-track"
    lidar_project = await create_project(db_session, owner_id=user.id)
    lidar_project.data_type = "lidar"
    lidar_project.type_key = "lidar-3d"
    await db_session.flush()

    for fmt_id in ("mot", "nuscenes"):
        resp = await httpx_client.post(
            f"/api/v1/admin/format-adapters/{fmt_id}/disable",
            json={"expected_revision": 1},
            headers=headers,
        )
        assert resp.status_code == 200, resp.text

    with pytest.raises(UnsupportedExportError, match="format adapter disabled: mot"):
        await build_export_zip(
            db_session,
            video_project.id,
            batch_id=None,
            targets=["mot"],
            include_attributes=True,
            video_frame_mode="keyframes",
        )

    with pytest.raises(
        UnsupportedExportError, match="format adapter disabled: nuscenes"
    ):
        await build_export_zip(
            db_session,
            lidar_project.id,
            batch_id=None,
            targets=["nuscenes"],
            include_attributes=True,
            video_frame_mode="keyframes",
        )

    adapters = await resolve_image_export_adapters(
        SimpleNamespace(execute=lambda *_args, **_kwargs: None),
        ["coco"],
    )
    assert "coco" in adapters


@pytest.mark.asyncio
async def test_legacy_mixed_family_is_closed_until_reactivated(
    db_session, super_admin, httpx_client
):
    from app.modules.labeling.format_adapter_store_postgres import (
        FormatAdapterStorePostgresData,
    )
    from app.services.mask_formats.dynamic_registry import (
        list_disabled_builtin_format_ids,
    )

    headers = _auth(super_admin[1])
    store = FormatAdapterStorePostgresData(db_session)
    for key in ("binary-png", "yolo"):
        await store.transition_builtin_state(
            {"format_id": key, "target_status": "disabled", "expected_revision": 1}
        )
    png = {"binary-png", "indexed-png"}
    disabled = await list_disabled_builtin_format_ids(db_session)
    assert png <= disabled
    assert "yolo" not in disabled
    base = "/api/v1/admin/format-adapters"
    info = await httpx_client.get(f"{base}/indexed-png", headers=headers)
    assert info.json()["status"] == "disabled"
    for key, action, revision in [
        ("indexed-png", "activate", 2),
        ("binary-png", "disable", 3),
    ]:
        response = await httpx_client.post(
            f"{base}/{key}/{action}",
            headers=headers,
            json={"expected_revision": revision},
        )
        assert response.status_code == 200, response.text
        assert response.json()["revision"] == revision + 1
    rows = await store.list_builtin_states()
    assert {s.format_id for s in rows if s.status == "disabled"} >= png
    stale = await httpx_client.post(
        f"{base}/indexed-png/activate", headers=headers, json={"expected_revision": 3}
    )
    assert stale.status_code == 409
