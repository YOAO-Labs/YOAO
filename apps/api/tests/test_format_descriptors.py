"""Unified FormatDescriptor validation, catalog invariants, and /formats API."""

from __future__ import annotations

import uuid

from cryptography.fernet import Fernet
import pytest
from pydantic import ValidationError

from app.config import settings
from app.modules.labeling.format_adapter_contract import (
    BUILTIN_FORMAT_IDS,
    validate_option_schema,
    validate_option_values,
)
from app.modules.labeling.format_adapter_security import encrypt_adapter_token
from app.modules.labeling.format_adapter_store_postgres import (
    FormatAdapterStorePostgresData,
)
from app.schemas.mask_format import (
    FormatExportCapability,
    FormatImportCapability,
)
from app.services import jobs_lifecycle_data as async_job_service
from app.services.mask_formats.catalog import registry
from app.services.mask_formats.contracts import (
    FormatDescriptor,
    FormatMediaOverride,
)
from tests.factory import create_project, create_task

SHA = "b" * 64


def test_every_builtin_descriptor_is_valid_and_uses_json_schema_options():
    adapters = registry.list()
    format_ids = {adapter.descriptor.format_id for adapter in adapters}
    assert format_ids == BUILTIN_FORMAT_IDS

    for adapter in adapters:
        desc = adapter.descriptor
        assert desc.source_tier == "builtin"
        assert desc.runtime == "in_process"
        assert desc.import_capability is not None or desc.export_capability is not None

        for cap in (desc.import_capability, desc.export_capability):
            if cap is None:
                continue
            assert validate_option_schema(cap.options) == cap.options
            if cap.options:
                assert cap.options["type"] == "object"
                assert cap.options["additionalProperties"] is False
                assert isinstance(cap.options["properties"], dict)

        for media_type in desc.media_types:
            out = desc.to_out(media_type=media_type)
            assert out.format_id == desc.format_id
            assert media_type in out.media_types


def test_builtin_catalog_order_metadata_and_media_overrides():
    assert [a.descriptor.format_id for a in registry.list(media_type="image")] == [
        "coco",
        "yolo-det",
        "yolo-obb",
        "yolo-seg",
        "native_json",
        "label-studio-brush",
        "binary-png",
        "indexed-png",
        "yolo",
        "voc",
    ]
    assert [a.descriptor.format_id for a in registry.list(media_type="video")] == [
        "video_json",
        "yolo-frames-det",
        "yolo-frames-seg",
        "coco-frames-seg",
        "davis",
        "youtube-vos",
        "mots",
        "native_json",
        "mot",
        "kitti",
    ]
    assert [a.descriptor.format_id for a in registry.list(media_type="lidar")] == [
        "native_json",
        "kitti",
        "coco-multicamera",
        "nuscenes",
        "pointmask",
    ]

    for fmt_id in ("yolo-det", "yolo-obb", "yolo-seg"):
        desc = registry.get(fmt_id).descriptor
        assert desc.group == "yolo"
        assert desc.group_label == "YOLO"
        assert desc.group_description
    assert registry.get("yolo-det").descriptor.required_by == frozenset(
        {"training:ultralytics-yolo"}
    )
    assert registry.get("yolo-seg").descriptor.required_by == frozenset(
        {"training:ultralytics-yolo"}
    )
    assert registry.get("yolo-obb").descriptor.required_by == frozenset()

    assert registry.get("coco").descriptor.import_capability.accept == [".json"]
    assert registry.get("coco").descriptor.import_capability.host_panels == [
        "prediction_default_image_size"
    ]
    assert registry.get("native_json").descriptor.import_capability.host_panels == []

    assert registry.get("yolo").descriptor.export_capability.ui_visible is False
    yolo_import = registry.get("yolo").descriptor.import_capability
    assert yolo_import.targets == ["predictions"]
    assert yolo_import.accept == [".zip"]
    yolo_variant = yolo_import.options["properties"]["yolo_variant"]
    assert yolo_variant["type"] == "string"
    assert yolo_variant["title"] == "YOLO 变体"
    assert yolo_variant["description"]
    assert yolo_variant["enum"] == ["det", "obb", "seg"]
    assert yolo_variant["default"] == "det"
    voc_export = registry.get("voc").descriptor.export_capability
    assert voc_export.ui_visible is False
    assert voc_export.delivery == "sync_download"
    assert voc_export.supports_task_selection is False

    for fmt_id in ("voc", "coco-multicamera", "nuscenes", "kitti", "pointmask"):
        assert (
            registry.get(fmt_id).descriptor.export_capability.supports_task_selection
            is False
        )
    assert registry.get("video_json").descriptor.export_capability.host_panels == [
        "video_frame_mode"
    ]
    assert registry.get(
        "coco-multicamera"
    ).descriptor.export_capability.host_panels == ["lidar_preflight"]
    assert registry.get("nuscenes").descriptor.export_capability.host_panels == [
        "lidar_preflight"
    ]

    kitti = registry.get("kitti").descriptor
    kitti_video = kitti.to_out(media_type="video")
    kitti_lidar = kitti.to_out(media_type="lidar")
    assert kitti_video.label == "KITTI"
    assert kitti_video.description == "KITTI Tracking 2D labels，适配 KITTI 工具链。"
    assert kitti_video.export_capability.host_panels == []
    assert kitti_lidar.label == "KITTI 3D"
    assert kitti_lidar.description == "逐帧 label_2 + calib，输出 KITTI camera 坐标。"
    assert kitti_lidar.export_capability.host_panels == [
        "lidar_camera_role",
        "lidar_preflight",
    ]

    native = registry.get("native_json").descriptor
    assert (
        native.to_out(media_type="image").description
        != native.to_out(media_type="lidar").description
    )
    assert (
        native.to_out(media_type="video").description
        != native.to_out(media_type="image").description
    )

    ls_brush = registry.get("label-studio-brush").descriptor
    assert set(ls_brush.import_capability.options["properties"]) == {
        "data_key",
        "from_name",
        "to_name",
    }
    assert ls_brush.export_capability.options == {}

    indexed = registry.get("indexed-png").descriptor
    assert indexed.import_capability.options == {}
    assert "indexed_overlap_policy" in indexed.export_capability.options["properties"]

    coco_frames = registry.get("coco-frames-seg").descriptor
    assert coco_frames.import_capability.accept == [".json", ".zip"]
    assert (
        coco_frames.import_capability.options["properties"]["frame_base"]["default"]
        == 1
    )
    assert coco_frames.export_capability.options == {}

    davis = registry.get("davis").descriptor
    assert davis.import_capability.options == {}
    assert "video_overlap_policy" in davis.export_capability.options["properties"]

    ytvos = registry.get("youtube-vos").descriptor
    assert "sparse_gap_policy" in ytvos.import_capability.options["properties"]
    assert ytvos.import_capability.options["required"] == ["sparse_gap_policy"]
    assert "video_overlap_policy" in ytvos.export_capability.options["properties"]

    mots = registry.get("mots").descriptor
    assert mots.import_capability.options["properties"]["frame_base"]["default"] == 0
    assert (
        mots.export_capability.options["properties"]["mots_frame_base"]["default"] == 0
    )


@pytest.mark.parametrize(
    "bad_options",
    [
        {"overlap_policy": {"type": "string", "default": "error"}},
        {"type": "object", "properties": {"a": {"type": "string"}}},
        {
            "type": "object",
            "additionalProperties": False,
            "properties": {"items": {"type": "array"}},
        },
        {
            "type": "object",
            "additionalProperties": False,
            "properties": {"nested": {"type": "object"}},
        },
        {
            "type": "object",
            "additionalProperties": False,
            "properties": {"overwrite": {"type": "boolean", "default": True}},
        },
    ],
)
def test_capabilities_reject_invalid_option_schemas(bad_options):
    with pytest.raises(ValidationError):
        FormatImportCapability(targets=["annotations"], options=bad_options)
    with pytest.raises(ValidationError):
        FormatExportCapability(options=bad_options)


def test_validate_option_schema_rejects_reserved_overwrite():
    with pytest.raises(
        ValueError, match="option_schema property 'overwrite' is reserved"
    ):
        validate_option_schema(
            {
                "type": "object",
                "additionalProperties": False,
                "properties": {"overwrite": {"type": "boolean", "default": False}},
            }
        )


def test_descriptor_and_capability_invariants():
    with pytest.raises(ValidationError):
        FormatImportCapability(targets=[])
    with pytest.raises(ValidationError):
        FormatImportCapability(targets=["annotations", "annotations"])
    with pytest.raises(ValidationError):
        FormatImportCapability(
            targets=["predictions"],
            host_panels=[
                "prediction_default_image_size",
                "prediction_default_image_size",
            ],
        )
    with pytest.raises(ValidationError):
        FormatExportCapability(host_panels=["lidar_preflight", "lidar_preflight"])

    with pytest.raises(ValueError, match="invalid format_id"):
        FormatDescriptor(
            format_id="Bad_ID",
            label="Bad",
            adapter_version="1.0.0",
            manifest_version="1",
            media_types=frozenset({"image"}),
            export_capability=FormatExportCapability(),
        )
    with pytest.raises(ValueError, match="import or export capability"):
        FormatDescriptor(
            format_id="empty-caps",
            label="Empty",
            adapter_version="1.0.0",
            manifest_version="1",
            media_types=frozenset({"image"}),
        )
    with pytest.raises(ValueError, match="group_label"):
        FormatDescriptor(
            format_id="bad-group",
            label="Bad Group",
            group="yolo",
            adapter_version="1.0.0",
            manifest_version="1",
            media_types=frozenset({"image"}),
            export_capability=FormatExportCapability(),
        )
    with pytest.raises(ValueError, match="media_overrides"):
        FormatDescriptor(
            format_id="bad-override",
            label="Bad Override",
            adapter_version="1.0.0",
            manifest_version="1",
            media_types=frozenset({"image"}),
            export_capability=FormatExportCapability(),
            media_overrides={"lidar": FormatMediaOverride(label="Wrong")},
        )


async def _register_plugin(
    db,
    *,
    format_id: str,
    display_name: str,
    description: str | None = "External format plugin",
    source_tier: str = "official",
    status: str = "active",
    media_types: list[str] | None = None,
    capabilities: list[str] | None = None,
    option_schema: dict | None = None,
    auth_token_ciphertext: str = "ciphertext",
):
    await FormatAdapterStorePostgresData(db).register_plugin(
        {
            "format_id": format_id,
            "display_name": display_name,
            "description": description,
            "homepage": None,
            "source_tier": source_tier,
            "mode": "direct",
            "status": status,
            "endpoint_url": f"http://{format_id}.test",
            "auth_token_ciphertext": auth_token_ciphertext,
            "auth_token_sha256": SHA,
            "protocol_version": "yoao-format-adapter/v1",
            "adapter_version": "1.2.0",
            "manifest_version": "1",
            "media_types": media_types or ["image"],
            "capabilities": capabilities or ["import", "export"],
            "option_schema": option_schema or {},
            "manifest": None,
        }
    )


@pytest.mark.asyncio
async def test_formats_endpoint_filtering_plugins_and_legacy_removal(
    db_session, super_admin, httpx_client, monkeypatch
):
    user, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    encryption_key = Fernet.generate_key().decode("ascii")
    monkeypatch.setattr(settings, "format_adapter_encryption_key", encryption_key)
    ciphertext = encrypt_adapter_token("secret-token", encryption_key)

    image_project = await create_project(db_session, owner_id=user.id)
    video_project = await create_project(db_session, owner_id=user.id)
    video_project.data_type = "video"
    video_project.type_key = "video-track"
    lidar_project = await create_project(db_session, owner_id=user.id)
    lidar_project.data_type = "lidar"
    lidar_project.type_key = "lidar-3d"
    await db_session.flush()

    plugin_schema = {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "ignore_unsupported_shapes": {
                "type": "boolean",
                "title": "忽略不支持形状",
                "default": False,
            }
        },
    }
    await _register_plugin(
        db_session,
        format_id="zeta-json",
        display_name="Zeta JSON",
        description="Zeta external adapter",
        source_tier="third_party",
        capabilities=["export"],
        option_schema=plugin_schema,
    )
    await _register_plugin(
        db_session,
        format_id="labelme-json",
        display_name="LabelMe JSON",
        description="LabelMe 2D JSON format",
        source_tier="official",
        media_types=["image", "video"],
        capabilities=["import", "export"],
        option_schema=plugin_schema,
        auth_token_ciphertext=ciphertext,
    )
    await _register_plugin(
        db_session,
        format_id="prepared-fmt",
        display_name="Prepared",
        status="prepared",
    )
    await _register_plugin(
        db_session,
        format_id="lidar-dual-plugin",
        display_name="Lidar Dual Plugin",
        media_types=["lidar"],
        capabilities=["import", "export"],
        auth_token_ciphertext=ciphertext,
    )
    await _register_plugin(
        db_session,
        format_id="video-export-only-plugin",
        display_name="Video Export Only Plugin",
        media_types=["video"],
        capabilities=["export"],
        auth_token_ciphertext=ciphertext,
    )

    legacy = await httpx_client.get(
        f"/api/v1/projects/{image_project.id}/mask-formats",
        headers=headers,
    )
    assert legacy.status_code == 404

    resp = await httpx_client.get(
        f"/api/v1/projects/{image_project.id}/formats",
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    rows = resp.json()
    ids = [row["format_id"] for row in rows]
    assert ids == [
        "coco",
        "yolo-det",
        "yolo-obb",
        "yolo-seg",
        "native_json",
        "label-studio-brush",
        "binary-png",
        "indexed-png",
        "yolo",
        "voc",
        "labelme-json",
        "zeta-json",
    ]
    labelme = next(row for row in rows if row["format_id"] == "labelme-json")
    assert labelme["source_tier"] == "official"
    assert labelme["runtime"] == "remote"
    assert labelme["description"] == "LabelMe 2D JSON format"
    assert labelme["import_capability"] == {
        "targets": ["annotations"],
        "accept": [],
        "options": plugin_schema,
        "host_panels": [],
    }
    assert labelme["export_capability"]["options"] == plugin_schema

    zeta = next(row for row in rows if row["format_id"] == "zeta-json")
    assert zeta["source_tier"] == "third_party"
    assert zeta["import_capability"] is None
    assert zeta["export_capability"]["options"] == plugin_schema

    ann_import = await httpx_client.get(
        f"/api/v1/projects/{image_project.id}/formats",
        params={"direction": "import", "target": "annotations"},
        headers=headers,
    )
    assert ann_import.status_code == 200
    ann_ids = [row["format_id"] for row in ann_import.json()]
    assert "yolo" not in ann_ids
    assert "zeta-json" not in ann_ids
    assert {"yolo-det", "yolo-obb", "yolo-seg"} <= set(ann_ids)
    assert "labelme-json" in ann_ids

    pred_import = await httpx_client.get(
        f"/api/v1/projects/{image_project.id}/formats",
        params={"direction": "import", "target": "predictions"},
        headers=headers,
    )
    assert pred_import.status_code == 200
    pred_rows = pred_import.json()
    assert [row["format_id"] for row in pred_rows] == [
        "coco",
        "yolo-det",
        "yolo-obb",
        "yolo-seg",
        "native_json",
        "yolo",
    ]
    coco_pred = next(row for row in pred_rows if row["format_id"] == "coco")
    assert coco_pred["import_capability"]["host_panels"] == [
        "prediction_default_image_size"
    ]

    target_only = await httpx_client.get(
        f"/api/v1/projects/{image_project.id}/formats",
        params={"target": "predictions"},
        headers=headers,
    )
    assert target_only.status_code == 200
    assert [row["format_id"] for row in target_only.json()] == [
        "coco",
        "yolo-det",
        "yolo-obb",
        "yolo-seg",
        "native_json",
        "yolo",
    ]

    all_import = await httpx_client.get(
        f"/api/v1/projects/{image_project.id}/formats",
        params={"direction": "import"},
        headers=headers,
    )
    assert all_import.status_code == 200
    assert [row["format_id"] for row in all_import.json()] == [
        "coco",
        "yolo-det",
        "yolo-obb",
        "yolo-seg",
        "native_json",
        "label-studio-brush",
        "binary-png",
        "indexed-png",
        "yolo",
        "labelme-json",
    ]

    invalid_combo = await httpx_client.get(
        f"/api/v1/projects/{image_project.id}/formats",
        params={"direction": "export", "target": "predictions"},
        headers=headers,
    )
    assert invalid_combo.status_code == 422

    video_all_resp = await httpx_client.get(
        f"/api/v1/projects/{video_project.id}/formats",
        headers=headers,
    )
    assert video_all_resp.status_code == 200, video_all_resp.text
    video_all_by_id = {row["format_id"]: row for row in video_all_resp.json()}
    assert "labelme-json" in video_all_by_id
    assert video_all_by_id["labelme-json"]["import_capability"] is not None
    assert video_all_by_id["labelme-json"]["export_capability"] is None
    assert "video-export-only-plugin" not in video_all_by_id

    video_resp = await httpx_client.get(
        f"/api/v1/projects/{video_project.id}/formats",
        params={"direction": "export"},
        headers=headers,
    )
    assert video_resp.status_code == 200
    video_by_id = {row["format_id"]: row for row in video_resp.json()}
    assert "labelme-json" not in video_by_id
    assert "video-export-only-plugin" not in video_by_id
    assert video_by_id["kitti"]["label"] == "KITTI"
    assert video_by_id["kitti"]["export_capability"]["host_panels"] == []
    assert (
        video_by_id["native_json"]["description"]
        == "保留视频轨迹的受支持标注形状和项目配置。"
    )

    for plugin_id in ("labelme-json", "video-export-only-plugin"):
        preflight_resp = await httpx_client.post(
            f"/api/v1/projects/{video_project.id}/mask-formats/exports:preflight",
            json={"targets": [plugin_id]},
            headers=headers,
        )
        assert preflight_resp.status_code == 422, preflight_resp.text
        assert preflight_resp.json()["detail"] == {
            "reason": "format_export_unsupported",
            "format_id": plugin_id,
        }

    lidar_resp = await httpx_client.get(
        f"/api/v1/projects/{lidar_project.id}/formats",
        params={"direction": "export"},
        headers=headers,
    )
    assert lidar_resp.status_code == 200
    lidar_by_id = {row["format_id"]: row for row in lidar_resp.json()}
    assert "lidar-dual-plugin" not in lidar_by_id
    assert lidar_by_id["kitti"]["label"] == "KITTI 3D"
    assert lidar_by_id["kitti"]["export_capability"]["host_panels"] == [
        "lidar_camera_role",
        "lidar_preflight",
    ]
    assert (
        lidar_by_id["native_json"]["description"]
        == "YOAO 原生交换格式，保留 3D 几何与项目配置。"
    )
    lidar_preflight = await httpx_client.post(
        f"/api/v1/projects/{lidar_project.id}/mask-formats/exports:preflight",
        json={"targets": ["lidar-dual-plugin"]},
        headers=headers,
    )
    assert lidar_preflight.status_code == 422, lidar_preflight.text
    assert lidar_preflight.json()["detail"] == {
        "reason": "format_export_unsupported",
        "format_id": "lidar-dual-plugin",
    }


@pytest.mark.asyncio
async def test_annotation_import_preflight_rejects_prediction_only_yolo(
    db_session, super_admin, httpx_client
):
    user, token = super_admin
    project = await create_project(db_session, owner_id=user.id)
    await db_session.flush()

    resp = await httpx_client.post(
        f"/api/v1/projects/{project.id}/mask-formats/imports:preflight",
        json={
            "format_id": "yolo",
            "staged_object_key": f"mask-formats/{project.id}/{user.id}/{uuid.uuid4()}/preds.zip",
            "staged_sha256": SHA,
        },
        headers={"Authorization": f"Bearer {token}"},
    )
    assert resp.status_code == 422, resp.text
    assert resp.json()["detail"]["reason"] == "format_import_unsupported"


@pytest.mark.asyncio
async def test_data_manager_task_export_uses_descriptor_supports_task_selection(
    db_session, super_admin, httpx_client, monkeypatch
):
    user, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}

    image_project = await create_project(db_session, owner_id=user.id)
    image_task = await create_task(db_session, project_id=image_project.id)
    video_project = await create_project(db_session, owner_id=user.id)
    video_project.data_type = "video"
    video_project.type_key = "video-track"
    video_task = await create_task(db_session, project_id=video_project.id)
    lidar_project = await create_project(db_session, owner_id=user.id)
    lidar_project.data_type = "lidar"
    lidar_project.type_key = "lidar-3d"
    lidar_task = await create_task(db_session, project_id=lidar_project.id)
    await db_session.flush()

    await _register_plugin(
        db_session,
        format_id="labelme-json",
        display_name="LabelMe JSON",
        capabilities=["import", "export"],
    )

    rejected_voc = await httpx_client.post(
        f"/api/v1/projects/{image_project.id}/data-manager/tasks/export",
        json={"task_ids": [str(image_task.id)], "targets": ["voc"]},
        headers=headers,
    )
    assert rejected_voc.status_code == 422, rejected_voc.text
    assert rejected_voc.json()["detail"]["code"] == "task_scoped_export_unsupported"
    assert rejected_voc.json()["detail"]["targets"] == ["voc"]

    rejected_video_kitti = await httpx_client.post(
        f"/api/v1/projects/{video_project.id}/data-manager/tasks/export",
        json={"task_ids": [str(video_task.id)], "targets": ["kitti"]},
        headers=headers,
    )
    assert rejected_video_kitti.status_code == 422, rejected_video_kitti.text
    assert (
        rejected_video_kitti.json()["detail"]["code"]
        == "task_scoped_export_unsupported"
    )
    assert rejected_video_kitti.json()["detail"]["targets"] == ["kitti"]

    rejected_kitti = await httpx_client.post(
        f"/api/v1/projects/{lidar_project.id}/data-manager/tasks/export",
        json={"task_ids": [str(lidar_task.id)], "targets": ["kitti"]},
        headers=headers,
    )
    assert rejected_kitti.status_code == 422, rejected_kitti.text
    assert rejected_kitti.json()["detail"]["code"] == "task_scoped_export_unsupported"
    assert rejected_kitti.json()["detail"]["targets"] == ["kitti"]

    async def fake_create_export_job(
        db, project, *, actor_id, payload, batch_id, targets, opts, task_ids=None
    ):
        del batch_id, targets, opts, task_ids
        job = await async_job_service.create_job(
            db,
            kind="export",
            user_id=actor_id,
            project_id=project.id,
            payload=payload,
        )
        return job, None

    monkeypatch.setattr(
        "app.services.exporting.media_jobs.create_export_job",
        fake_create_export_job,
    )
    monkeypatch.setattr(
        "app.api.v1.data_manager.dispatch_job",
        lambda *_args, **kwargs: kwargs["execution_id"],
    )

    for targets in (["coco"], ["labelme-json"]):
        allowed = await httpx_client.post(
            f"/api/v1/projects/{image_project.id}/data-manager/tasks/export",
            json={"task_ids": [str(image_task.id)], "targets": targets},
            headers=headers,
        )
        assert allowed.status_code == 202, allowed.text
        assert allowed.json()["status"] == "queued"


def test_validate_option_values_enforces_schema_types_defaults_and_required():
    assert validate_option_values({}, {}) == {}
    with pytest.raises(ValueError, match="unknown options"):
        validate_option_values({}, {"extra": True})
    with pytest.raises(ValueError, match="must be an object"):
        validate_option_values({}, ["not-a-dict"])  # type: ignore[arg-type]

    schema = {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "ignore_unsupported_shapes": {
                "type": "boolean",
                "default": False,
            },
            "frame_base": {
                "type": "integer",
                "enum": [0, 1],
                "default": 0,
            },
            "quality": {
                "type": "integer",
                "minimum": 1,
                "maximum": 100,
            },
            "api_key": {
                "type": "string",
                "minLength": 1,
                "maxLength": 10,
            },
            "mode": {
                "type": "string",
                "enum": ["fast", "full"],
                "default": "fast",
            },
        },
        "required": ["api_key", "mode"],
    }

    assert validate_option_values(schema, {"api_key": "secret"}) == {
        "ignore_unsupported_shapes": False,
        "frame_base": 0,
        "api_key": "secret",
        "mode": "fast",
    }
    assert validate_option_values(
        schema,
        {
            "ignore_unsupported_shapes": True,
            "frame_base": 1,
            "quality": 50,
            "api_key": "abc",
            "mode": "full",
        },
    ) == {
        "ignore_unsupported_shapes": True,
        "frame_base": 1,
        "quality": 50,
        "api_key": "abc",
        "mode": "full",
    }

    for bad_values, match in [
        ({}, "missing required option: api_key"),
        ({"api_key": None}, "missing required option: api_key"),
        ({"api_key": "ok", "mode": None}, "missing required option: mode"),
        ({"api_key": "ok", "quality": None}, "must not be null"),
        ({"api_key": ""}, "length must be >= 1"),
        ({"api_key": "01234567890"}, "length must be <= 10"),
        ({"api_key": "ok", "unknown": 1}, "unknown options"),
        ({"api_key": "ok", "ignore_unsupported_shapes": 1}, "must be a boolean"),
        (
            {"api_key": "ok", "ignore_unsupported_shapes": {"nested": True}},
            "must be a boolean",
        ),
        ({"api_key": "ok", "frame_base": True}, "must be an integer"),
        ({"api_key": "ok", "frame_base": False}, "must be an integer"),
        ({"api_key": "ok", "frame_base": 0.0}, "must be an integer"),
        ({"api_key": "ok", "frame_base": 2}, "must be one of"),
        ({"api_key": "ok", "quality": 1.0}, "must be an integer"),
        ({"api_key": "ok", "quality": 1.5}, "must be an integer"),
        ({"api_key": "ok", "quality": {"nested": 1}}, "must be an integer"),
        ({"api_key": "ok", "quality": 0}, "must be >= 1"),
        ({"api_key": "ok", "quality": 101}, "must be <= 100"),
        ({"api_key": {"nested": "x"}}, "must be a string"),
        ({"api_key": "ok", "mode": "slow"}, "must be one of"),
    ]:
        with pytest.raises(ValueError, match=match):
            validate_option_values(schema, bad_values)


@pytest.mark.asyncio
async def test_data_manager_task_export_validates_and_forwards_format_options(
    db_session, super_admin, httpx_client, monkeypatch
):
    user, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    project = await create_project(db_session, owner_id=user.id)
    task = await create_task(db_session, project_id=project.id)
    await db_session.flush()

    await _register_plugin(
        db_session,
        format_id="labelme-json",
        display_name="LabelMe JSON",
        capabilities=["import", "export"],
        option_schema={
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "ignore_unsupported_shapes": {
                    "type": "boolean",
                    "default": False,
                }
            },
        },
    )
    await _register_plugin(
        db_session,
        format_id="strict-plugin",
        display_name="Strict Plugin",
        capabilities=["export"],
        option_schema={
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "profile": {
                    "type": "string",
                    "minLength": 1,
                }
            },
            "required": ["profile"],
        },
    )

    captured: list[tuple[dict, dict]] = []

    async def fake_create_export_job(
        db, project, *, actor_id, payload, batch_id, targets, opts, task_ids=None
    ):
        del batch_id, targets, task_ids
        captured.append((dict(opts), dict(payload)))
        job = await async_job_service.create_job(
            db,
            kind="export",
            user_id=actor_id,
            project_id=project.id,
            payload=payload,
        )
        return job, None

    monkeypatch.setattr(
        "app.services.exporting.media_jobs.create_export_job",
        fake_create_export_job,
    )
    monkeypatch.setattr(
        "app.api.v1.data_manager.dispatch_job",
        lambda *_args, **kwargs: kwargs["execution_id"],
    )

    resp = await httpx_client.post(
        f"/api/v1/projects/{project.id}/data-manager/tasks/export",
        json={
            "task_ids": [str(task.id)],
            "targets": ["coco"],
            "format_options": {"indexed-png": {"indexed_overlap_policy": "z_order"}},
        },
        headers=headers,
    )
    assert resp.status_code == 422, resp.text

    resp = await httpx_client.post(
        f"/api/v1/projects/{project.id}/data-manager/tasks/export",
        json={
            "task_ids": [str(task.id)],
            "targets": ["labelme-json"],
            "format_options": {"labelme-json": {"ignore_unsupported_shapes": "yes"}},
        },
        headers=headers,
    )
    assert resp.status_code == 422, resp.text

    resp = await httpx_client.post(
        f"/api/v1/projects/{project.id}/data-manager/tasks/export",
        json={"task_ids": [str(task.id)], "targets": ["strict-plugin"]},
        headers=headers,
    )
    assert resp.status_code == 422, resp.text

    resp = await httpx_client.post(
        f"/api/v1/projects/{project.id}/data-manager/tasks/export",
        json={
            "task_ids": [str(task.id)],
            "targets": ["indexed-png", "labelme-json", "strict-plugin"],
            "format_options": {
                "indexed-png": {"indexed_overlap_policy": "z_order"},
                "labelme-json": {"ignore_unsupported_shapes": False},
                "strict-plugin": {"profile": "compact"},
            },
        },
        headers=headers,
    )
    assert resp.status_code == 202, resp.text
    opts, payload = captured[-1]
    expected_opts = {
        "indexed-png": {"indexed_overlap_policy": "z_order"},
        "labelme-json": {"ignore_unsupported_shapes": False},
        "strict-plugin": {"profile": "compact"},
    }
    assert opts["format_options"] == expected_opts
    assert payload["format_options"] == expected_opts

    resp = await httpx_client.post(
        f"/api/v1/projects/{project.id}/data-manager/tasks/export",
        json={"task_ids": [str(task.id)], "targets": ["coco"]},
        headers=headers,
    )
    assert resp.status_code == 202, resp.text
    legacy_opts, legacy_payload = captured[-1]
    assert "format_options" not in legacy_opts
    assert "format_options" not in legacy_payload
