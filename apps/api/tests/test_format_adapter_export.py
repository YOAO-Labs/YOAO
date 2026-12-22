"""Image export through an active format adapter plugin (ADR-0188 export path)."""

from __future__ import annotations

import base64
import json
import os
import uuid
import zipfile
from datetime import UTC, datetime
from types import SimpleNamespace

import httpx
import pytest

from app.modules.labeling import format_adapter_security
from app.modules.labeling.format_adapter_security import (
    FormatAdapterCryptoError,
    FormatAdapterHttpClient,
    FormatAdapterKeyNotConfigured,
)
from app.modules.labeling.format_adapter_store_postgres import (
    FormatAdapterStorePostgresData,
)
from app.schemas.mask_format import (
    FormatExportCapability,
    FormatImportCapability,
)
from app.services import jobs_lifecycle_data as async_job_service
from app.services.content_snapshot import ContentError
from app.services.exporting import packaging
from app.services.exporting.image_delivery import Delivery
from app.services.exporting.image_media_paths import logical_sources
from app.services.exporting.packaging import build_export_zip, clean_export_targets
from app.services.mask_formats.contracts import (
    ExportTaskGeometrySummary,
    FormatDescriptor,
    FormatProjectContext,
)
from app.services.mask_formats.remote_adapter import RemoteFormatAdapter
from tests.factory import build_tool_bindings, create_batch, create_project

pytestmark = pytest.mark.asyncio

PLUGIN = "labelme-json"
SHA = "a" * 64


def _snapshot(targets, *, mask=False, adapter_version="1.0.0"):
    project_id, dataset_id = str(uuid.uuid4()), str(uuid.uuid4())
    created = "2026-01-01T00:00:00+00:00"
    tasks, items, annotations, media = [], [], [], []
    for index in range(2):
        task_id, item_id = str(uuid.uuid4()), str(uuid.uuid4())
        items.append(
            {
                "id": item_id,
                "dataset_id": dataset_id,
                "file_name": f"img_{index}.jpg",
                "file_path": f"ds/img_{index}.jpg",
                "file_type": "image",
                "content_hash": None,
                "width": 200,
                "height": 100,
                "scene_id": None,
                "metadata_": {"storage_relative_path": None},
            }
        )
        tasks.append(
            {
                "id": task_id,
                "project_id": project_id,
                "batch_id": None,
                "dataset_item_id": item_id,
                "original_id": None,
                "display_id": f"T-{index}",
                "file_name": f"img_{index}.jpg",
                "file_path": f"ds/img_{index}.jpg",
                "file_type": "image",
                "sequence_order": index,
                "created_at": created,
                "version": 1,
            }
        )
        media.append(
            {
                "task_id": task_id,
                "role": "image",
                "link_id": None,
                "source_key": SHA[:-1] + str(index),
                "source": {"item_id": item_id},
            }
        )
        annotations.append(
            {
                "id": str(uuid.uuid4()),
                "task_id": task_id,
                "project_id": project_id,
                "source": "manual",
                "tool_unit_id": "bbox",
                "class_name": "car",
                "geometry": {"type": "bbox", "x": 0.1, "y": 0.1, "w": 0.3, "h": 0.4},
                "attributes": {},
                "is_active": True,
                "was_cancelled": False,
                "created_at": created,
            }
        )
    if mask:
        annotations.append(
            {
                **annotations[0],
                "id": str(uuid.uuid4()),
                "tool_unit_id": "region",
                "geometry": {
                    "type": "raster_mask",
                    "mask": {"object_key": "raster-masks/rle/x", "sha256": SHA},
                },
            }
        )
    snapshot = {
        "schema": 3,
        "project_id": project_id,
        "batch_id": None,
        "task_ids": None,
        "targets": list(targets),
        "options": {"include_attributes": True},
        "project": {
            "id": project_id,
            "display_id": "P-PLUGIN",
            "name": "plugin export",
            "type_key": "image-det",
            "type_label": "检测",
            "data_type": "image",
            "tool_bindings": build_tool_bindings(["car"]),
            "rendering_config": {},
            "annotation_guide": None,
        },
        "tasks": tasks,
        "batch": None,
        "links": [],
        "datasets": [
            {
                "id": dataset_id,
                "name": "ds",
                "display_id": "D-1",
                "metadata_": {"axis_convention": None},
            }
        ],
        "items": items,
        "annotations": annotations,
        "predictions": [],
        "scenes": [],
        "tracks": [],
        "intervals": [],
        "references": {},
        "media": media,
    }
    if PLUGIN in targets:
        snapshot["format_adapters"] = {
            PLUGIN: {
                "format_id": PLUGIN,
                "adapter_version": adapter_version,
                "manifest_version": "1",
                "installation_id": "11111111-1111-4111-8111-111111111111",
                "revision": 1,
            }
        }
    return snapshot


def _delivery(snapshot):
    delivery = Delivery(
        SimpleNamespace(
            input_snapshot=snapshot, expires_at=datetime(2030, 1, 1, tzinfo=UTC)
        )
    )
    for task in delivery.tasks:
        delivery._receipts[task.id] = SimpleNamespace(
            url="https://signed.example/secret", original_sha=SHA, size=10
        )
    return delivery


def _labelme_files(body):
    """Mirror labelme-json renderLabelMeExport: one JSON per task, named by stem."""
    files = []
    for task in body["tasks"]:
        stem = task["file_path"].rsplit("/", 1)[-1].rsplit(".", 1)[0]
        doc = {"imagePath": task["file_path"], "shapes": task["annotations"]}
        files.append(
            {
                "path": f"{stem}.json",
                "content_base64": base64.b64encode(json.dumps(doc).encode()).decode(),
            }
        )
    return files


class _Plugin:
    def __init__(
        self,
        monkeypatch,
        *,
        files=None,
        adapter_version="1.0.0",
        address="93.184.216.34",
    ):
        self.requests = []
        self.files = files

        def handler(request: httpx.Request) -> httpx.Response:
            assert request.url.path == "/export/render"
            assert request.headers["Authorization"] == "Bearer plugin-token"
            body = json.loads(request.content)
            self.requests.append(body)
            return httpx.Response(
                200,
                json={
                    "protocol_version": "yoao-format-adapter/v1",
                    "files": self.files
                    if self.files is not None
                    else _labelme_files(body),
                },
            )

        self.adapter = adapter = RemoteFormatAdapter(
            FormatDescriptor(
                format_id=PLUGIN,
                label="LabelMe JSON",
                source_tier="official",
                runtime="remote",
                adapter_version=adapter_version,
                manifest_version="1",
                media_types=frozenset({"image"}),
                import_capability=FormatImportCapability(targets=["annotations"]),
                export_capability=FormatExportCapability(),
            ),
            endpoint_url="http://labelme.test",
            auth_token="plugin-token",
            client=FormatAdapterHttpClient(
                allow_insecure_http_hosts=["labelme.test"],
                dns_resolver=lambda _host: [address],
                transport=httpx.MockTransport(handler),
            ),
            installation_id="11111111-1111-4111-8111-111111111111",
            installation_revision=1,
        )

        async def resolve(_db, format_id):
            assert format_id == PLUGIN
            return adapter

        monkeypatch.setattr(
            "app.services.mask_formats.dynamic_registry.resolve_format_adapter", resolve
        )


async def _build(delivery, targets, *, format_options=None):
    return await build_export_zip(
        None,
        delivery.project_id,
        batch_id=None,
        targets=targets,
        include_attributes=True,
        video_frame_mode="keyframes",
        format_options=format_options,
        image_media=delivery,
    )


def _track_temp_zips(monkeypatch):
    created = []
    original = packaging._new_zip_tempfile

    def tracked():
        path = original()
        created.append(path)
        return path

    monkeypatch.setattr(packaging, "_new_zip_tempfile", tracked)
    return created


async def test_plugin_target_is_rendered_beside_builtin_target(monkeypatch):
    plugin = _Plugin(monkeypatch)
    snapshot = _snapshot(["coco", PLUGIN])
    delivery = _delivery(snapshot)

    path, file_count, _size = await _build(delivery, ["coco", PLUGIN])
    try:
        with zipfile.ZipFile(path) as zf:
            names = set(zf.namelist())
            coco = json.loads(zf.read("coco/annotations.json"))
            contract = json.loads(zf.read("data_contract.json"))
            rendered = json.loads(zf.read(f"{PLUGIN}/img_0.json"))
    finally:
        os.unlink(path)

    assert {f"{PLUGIN}/img_0.json", f"{PLUGIN}/img_1.json"} <= names
    assert "data.yaml" not in names
    assert file_count == 2 + 2
    assert contract["format_adapters"] == {
        PLUGIN: {
            "format_id": PLUGIN,
            "adapter_version": "1.0.0",
            "manifest_version": "1",
            "installation_id": "11111111-1111-4111-8111-111111111111",
            "revision": 1,
            "skipped_mask_annotations": 0,
        }
    }
    [request] = plugin.requests
    assert "signed.example" not in json.dumps(request)
    assert {key: request[key] for key in ("format_id", "media_type", "options")} == {
        "format_id": PLUGIN,
        "media_type": "image",
        "options": {},
    }
    assert request["classes"] == ["car"]
    first = snapshot["annotations"][0]
    assert request["tasks"][0] == {
        "file_path": coco["images"][0]["file_name"],
        "width": 200,
        "height": 100,
        "annotations": [
            {
                "class_name": "car",
                "tool_unit_id": "bbox",
                "geometry": first["geometry"],
                "source_id": first["id"],
                "attributes": {},
            }
        ],
    }
    assert rendered["imagePath"] == coco["images"][0]["file_name"]


async def test_single_plugin_target_writes_root_and_counts_skipped_masks(monkeypatch):
    plugin = _Plugin(monkeypatch)
    delivery = _delivery(_snapshot([PLUGIN], mask=True))

    path, _count, _size = await _build(delivery, [PLUGIN])
    try:
        with zipfile.ZipFile(path) as zf:
            names = set(zf.namelist())
            contract = json.loads(zf.read("data_contract.json"))
    finally:
        os.unlink(path)

    assert {"img_0.json", "img_1.json", "data.yaml", "images_manifest.json"} <= names
    assert contract["format_adapters"][PLUGIN]["skipped_mask_annotations"] == 1
    assert [len(task["annotations"]) for task in plugin.requests[0]["tasks"]] == [1, 1]


@pytest.mark.parametrize(
    ("resolution", "code"),
    [
        ("disabled", "image_export_format_adapter_unavailable"),
        ("upgraded", "image_export_format_adapter_changed"),
    ],
)
async def test_plugin_changed_after_freeze_fails_without_zip(
    monkeypatch, resolution, code
):
    if resolution == "disabled":

        async def resolve(_db, format_id):
            raise ValueError(f"unsupported format adapter: {format_id}")

        monkeypatch.setattr(
            "app.services.mask_formats.dynamic_registry.resolve_format_adapter",
            resolve,
        )
    else:
        _Plugin(monkeypatch, adapter_version="2.0.0")
    created = _track_temp_zips(monkeypatch)
    delivery = _delivery(_snapshot(["coco", PLUGIN]))

    with pytest.raises(ContentError) as caught:
        await _build(delivery, ["coco", PLUGIN])

    assert caught.value.code == code
    assert created and not any(os.path.exists(path) for path in created)


@pytest.mark.parametrize(
    "path",
    [
        "data.yaml",
        "Data.yaml",
        "fetch_images.py",
        "data.yaml/x.json",
        "images/tasks/{task}/img_0.jpg",
        "Images/Tasks/{task}",
    ],
)
async def test_plugin_path_colliding_with_platform_member_fails(monkeypatch, path):
    snapshot = _snapshot([PLUGIN])
    path = path.format(task=snapshot["tasks"][0]["id"])
    _Plugin(
        monkeypatch,
        files=[{"path": path, "content_base64": base64.b64encode(b"x").decode()}],
    )
    created = _track_temp_zips(monkeypatch)
    delivery = _delivery(snapshot)

    with pytest.raises(ContentError) as caught:
        await _build(delivery, [PLUGIN])

    assert caught.value.code == "image_export_archive_path_conflict"
    assert not any(os.path.exists(created_path) for created_path in created)


async def test_plugin_paths_differing_only_in_case_conflict(monkeypatch):
    body = base64.b64encode(b"x").decode()
    _Plugin(
        monkeypatch,
        files=[
            {"path": "out/a.json", "content_base64": body},
            {"path": "OUT/A.json", "content_base64": body},
        ],
    )

    with pytest.raises(ContentError) as caught:
        await _build(_delivery(_snapshot([PLUGIN])), [PLUGIN])

    assert caught.value.code == "image_export_archive_path_conflict"


@pytest.mark.parametrize(
    "error", [FormatAdapterKeyNotConfigured, FormatAdapterCryptoError]
)
async def test_plugin_credentials_unavailable_maps_to_specific_code(monkeypatch, error):
    async def resolve(_db, _format_id):
        raise error("unavailable")

    monkeypatch.setattr(
        "app.services.mask_formats.dynamic_registry.resolve_format_adapter", resolve
    )

    with pytest.raises(ContentError) as caught:
        await _build(_delivery(_snapshot([PLUGIN])), [PLUGIN])

    assert caught.value.code == "image_export_format_adapter_unavailable"


async def test_plugin_endpoint_denied_by_egress_guard_is_unavailable(monkeypatch):
    plugin = _Plugin(monkeypatch, address="127.0.0.1")

    with pytest.raises(ContentError) as caught:
        await _build(_delivery(_snapshot([PLUGIN])), [PLUGIN])

    assert caught.value.code == "image_export_format_adapter_unavailable"
    assert plugin.requests == []


async def test_plugin_client_value_error_maps_to_adapter_failed(monkeypatch):
    plugin = _Plugin(monkeypatch)

    async def render_export(*_args, **_kwargs):
        raise ValueError("unexpected")

    monkeypatch.setattr(plugin.adapter, "render_export", render_export)

    with pytest.raises(ContentError) as caught:
        await _build(_delivery(_snapshot([PLUGIN])), [PLUGIN])

    assert (caught.value.code, caught.value.status) == (
        "image_export_format_adapter_failed",
        502,
    )


async def test_plugin_preflight_reports_raster_masks_unsupported(monkeypatch):
    plugin = _Plugin(monkeypatch)
    mask_task, box_task = uuid.uuid4(), uuid.uuid4()

    async def list_export_task_geometries(*, scope):
        return [
            ExportTaskGeometrySummary(
                mask_task, "a.jpg", {"bbox": 1, "raster_mask": 1}
            ),
            ExportTaskGeometrySummary(box_task, "b.jpg", {"polygon": 2}),
        ]

    plan = await plugin.adapter.preflight_export(
        SimpleNamespace(list_export_task_geometries=list_export_task_geometries),
        project=FormatProjectContext(project_id=uuid.uuid4(), data_type="image"),
        scope={},
        options={},
    )

    assert plan.loss_class == "unsupported"
    by_task = {item.task_id: item for item in plan.items}
    assert by_task[mask_task].loss_class == "unsupported"
    assert [(w.code, w.detail) for w in by_task[mask_task].warnings] == [
        ("unsupported_geometry", {"geometry_types": ["raster_mask"]})
    ]
    assert by_task[box_task].loss_class == "lossless"


async def test_plugin_payload_over_budget_fails_before_render(monkeypatch):
    plugin = _Plugin(monkeypatch)
    monkeypatch.setattr(format_adapter_security, "MAX_EXPORT_PAYLOAD_BYTES", 64)

    with pytest.raises(ContentError) as caught:
        await _build(_delivery(_snapshot([PLUGIN])), [PLUGIN])

    assert (
        caught.value.code
        == "resource_budget_exceeded:max_external_export_payload_bytes"
    )
    assert plugin.requests == []


async def test_plugin_files_count_toward_archive_file_budget(monkeypatch):
    _Plugin(monkeypatch)
    monkeypatch.setattr(packaging.settings, "mask_format_max_archive_files", 7)

    with pytest.raises(ContentError) as caught:
        await _build(_delivery(_snapshot([PLUGIN])), [PLUGIN])

    assert caught.value.code == "resource_budget_exceeded:max_archive_files"


async def test_frozen_snapshot_requires_plugin_versions_for_plugin_targets():
    bound = _snapshot(["coco", PLUGIN])
    assert set(logical_sources(bound)) == {"coco", PLUGIN}

    unbound = {**bound, "format_adapters": {}}
    with pytest.raises(ContentError):
        logical_sources(unbound)


async def _register(db, *, status="active", media_types=("image",)):
    await FormatAdapterStorePostgresData(db).register_plugin(
        {
            "format_id": PLUGIN,
            "display_name": "LabelMe JSON",
            "description": None,
            "homepage": None,
            "source_tier": "official",
            "mode": "direct",
            "status": status,
            "endpoint_url": "http://labelme.test",
            "auth_token_ciphertext": "ciphertext",
            "auth_token_sha256": SHA,
            "protocol_version": "yoao-format-adapter/v1",
            "adapter_version": "1.0.0",
            "manifest_version": "1",
            "media_types": list(media_types),
            "capabilities": ["import", "export"],
            "option_schema": {},
            "manifest": None,
        }
    )


async def test_export_targets_accept_active_plugins_for_image_projects_only(
    db_session, super_admin, httpx_client
):
    await _register(db_session, media_types=("image", "video"))

    assert await clean_export_targets(
        db_session, ["coco", PLUGIN, "coco"], "image"
    ) == ["coco", PLUGIN]
    with pytest.raises(ValueError, match="only supported for image projects"):
        await clean_export_targets(db_session, ["video_json", PLUGIN], "video")
    with pytest.raises(ValueError, match="unsupported export target for image project"):
        await clean_export_targets(db_session, ["coco", "not-a-format"], "image")

    user, token = super_admin
    project = await create_project(db_session, owner_id=user.id)
    project.data_type = "video"
    project.type_key = "video-track"
    await db_session.flush()
    headers = {"Authorization": f"Bearer {token}"}
    for target in (PLUGIN, "not-a-format"):
        response = await httpx_client.post(
            f"/api/v1/projects/{project.id}/export",
            params={"targets": [target]},
            headers=headers,
        )
        assert response.status_code == 400, response.text


async def test_inactive_plugin_is_not_an_export_target(db_session):
    await _register(db_session, status="prepared")

    with pytest.raises(ValueError, match="unsupported export target"):
        await clean_export_targets(db_session, [PLUGIN], "image")


@pytest.mark.parametrize("ignore_unsupported", [False, True])
async def test_plugin_export_forwards_per_target_format_options_to_render(
    monkeypatch, ignore_unsupported
):
    plugin = _Plugin(monkeypatch)
    delivery = _delivery(_snapshot([PLUGIN]))

    path, _count, _size = await _build(
        delivery,
        [PLUGIN],
        format_options={
            "format_options": {
                PLUGIN: {"ignore_unsupported_shapes": ignore_unsupported}
            }
        },
    )
    os.unlink(path)

    [request] = plugin.requests
    assert request["options"] == {"ignore_unsupported_shapes": ignore_unsupported}


async def test_packaging_bridges_per_target_format_options_for_builtins(monkeypatch):
    delivery = _delivery(_snapshot(["indexed-png"]))
    path, _count, _size = await _build(
        delivery,
        ["indexed-png"],
        format_options={
            "indexed_overlap_policy": "error",
            "format_options": {"indexed-png": {"indexed_overlap_policy": "z_order"}},
        },
    )
    try:
        with zipfile.ZipFile(path) as zf:
            manifest = json.loads(zf.read("manifest.json"))
    finally:
        os.unlink(path)
    assert manifest["overlap_policy"] == "z_order"

    davis_policies: list[str] = []
    youtube_policies: list[str] = []
    mots_bases: list[int] = []

    def fake_palette(_tracks, **kwargs):
        if kwargs.get("exact_keyframes_only"):
            youtube_policies.append(kwargs["overlap_policy"])
        else:
            davis_policies.append(kwargs["overlap_policy"])
        return b"\x89PNG"

    def fake_mots(_tracks, **kwargs):
        mots_bases.append(kwargs["frame_base"])
        return "", {}

    monkeypatch.setattr(packaging, "build_davis_palette_png", fake_palette)
    monkeypatch.setattr(packaging, "build_mots_sequence", fake_mots)
    monkeypatch.setattr(
        packaging,
        "exact_mask_frames",
        lambda _geometry: [0],
    )

    project_id = uuid.uuid4()
    task_id = uuid.uuid4()
    ann_id = uuid.uuid4()
    project = SimpleNamespace(
        id=project_id,
        display_id="P-VID",
        data_type="video",
        tool_bindings=build_tool_bindings(["car"]),
        video_sampling={"mode": "all"},
    )
    task = SimpleNamespace(
        id=task_id,
        display_id="T-0",
        file_name="clip.mp4",
        file_path="ds/clip.mp4",
    )
    ann = SimpleNamespace(
        id=ann_id,
        task_id=task_id,
        class_name="car",
        z_order=0,
        geometry={
            "type": "video_track_mask",
            "keyframes": [{"frame_index": 0, "mask": {"object_key": "k"}}],
        },
        attributes={},
    )

    async def fake_hydrate(geometry, check_cancel=None):
        del check_cancel
        return geometry

    monkeypatch.setattr(packaging, "_hydrate_mask_geometry_for_export", fake_hydrate)
    monkeypatch.setattr(
        packaging,
        "object_manifest",
        lambda _rows, _ids: {"1": {"frames": [0]}},
    )

    class _FakeVideoMedia:
        def __init__(self):
            self.paths = {task_id: "clip.mp4"}
            self.sequence_paths = {task_id: "clip"}
            self.metadata_receipts = {task_id: {"sha256": SHA}}
            self.expires_at = datetime(2030, 1, 1, tzinfo=UTC)

        def video_metadata(self, _tid):
            return {"width": 64, "height": 48, "frame_count": 1, "fps": 1.0}

        def entry(self, _tid):
            return {
                "presigned_url": "https://signed.example/clip.mp4",
                "sha256": SHA,
                "size_bytes": 100,
                "expires_at": "2030-01-01T00:00:00+00:00",
            }

    class _FakeVideoSvc:
        db = None

        def item_for_task(self, _t, _items):
            return None

        def video_source(self, *_args, **_kwargs):
            return {"source_key": "ds/clip.mp4"}

    async def fake_chunks():
        yield ([task], {task_id: [ann]}, {})

    tmp_path = packaging._new_zip_tempfile()
    try:
        out_path, _count, _size = await packaging._build_video_export_zip(
            _FakeVideoSvc(),
            project,
            fake_chunks(),
            tmp_path=tmp_path,
            batch_id=None,
            targets=["davis", "youtube-vos", "mots"],
            include_attributes=True,
            video_frame_mode="keyframes",
            format_options={
                "video_overlap_policy": "error",
                "mots_frame_base": 1,
                "format_options": {
                    "davis": {"video_overlap_policy": "z_order"},
                    "youtube-vos": {"video_overlap_policy": "smaller_area"},
                    "mots": {"mots_frame_base": 0},
                },
            },
            video_media=_FakeVideoMedia(),
        )
    finally:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)

    assert out_path == tmp_path
    assert davis_policies == ["z_order"]
    assert youtube_policies == ["smaller_area"]
    assert mots_bases == [0]


async def test_export_batch_and_preflight_format_options_validation_and_bridging(
    db_session, super_admin, httpx_client, monkeypatch
):
    from app.services.mask_formats.catalog import registry as mask_registry

    user, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    project = await create_project(db_session, owner_id=user.id)
    batch = await create_batch(db_session, project_id=project.id)
    video_project = await create_project(db_session, owner_id=user.id)
    video_project.data_type = "video"
    video_project.type_key = "video-track"
    await db_session.flush()

    await FormatAdapterStorePostgresData(db_session).register_plugin(
        {
            "format_id": PLUGIN,
            "display_name": "LabelMe JSON",
            "description": "LabelMe plugin",
            "homepage": None,
            "source_tier": "official",
            "mode": "direct",
            "status": "active",
            "endpoint_url": "http://labelme.test",
            "auth_token_ciphertext": "ciphertext",
            "auth_token_sha256": SHA,
            "protocol_version": "yoao-format-adapter/v1",
            "adapter_version": "1.0.0",
            "manifest_version": "1",
            "media_types": ["image"],
            "capabilities": ["import", "export"],
            "option_schema": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "ignore_unsupported_shapes": {
                        "type": "boolean",
                        "default": False,
                    }
                },
            },
            "manifest": None,
        }
    )
    await FormatAdapterStorePostgresData(db_session).register_plugin(
        {
            "format_id": "strict-export",
            "display_name": "Strict Export",
            "description": None,
            "homepage": None,
            "source_tier": "third_party",
            "mode": "direct",
            "status": "active",
            "endpoint_url": "http://strict.test",
            "auth_token_ciphertext": "ciphertext",
            "auth_token_sha256": SHA,
            "protocol_version": "yoao-format-adapter/v1",
            "adapter_version": "1.0.0",
            "manifest_version": "1",
            "media_types": ["image"],
            "capabilities": ["export"],
            "option_schema": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "mode": {
                        "type": "string",
                        "minLength": 1,
                    }
                },
                "required": ["mode"],
            },
            "manifest": None,
        }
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
        "app.services.jobs_queue.dispatch_job",
        lambda *_args, **kwargs: kwargs["execution_id"],
    )

    for url in (
        f"/api/v1/projects/{project.id}/export",
        f"/api/v1/projects/{project.id}/batches/{batch.id}/export",
    ):
        resp = await httpx_client.post(
            url,
            params={"targets": ["coco"]},
            json={"format_options": {PLUGIN: {"ignore_unsupported_shapes": True}}},
            headers=headers,
        )
        assert resp.status_code == 422, resp.text

        resp = await httpx_client.post(
            url,
            params={"targets": [PLUGIN]},
            json={"format_options": {PLUGIN: {"ignore_unsupported_shapes": "yes"}}},
            headers=headers,
        )
        assert resp.status_code == 422, resp.text

        resp = await httpx_client.post(
            url,
            params={"targets": ["strict-export"]},
            headers=headers,
        )
        assert resp.status_code == 422, resp.text

        resp = await httpx_client.post(
            url,
            params={"targets": ["indexed-png", PLUGIN, "strict-export"]},
            json={
                "format_options": {
                    "indexed-png": {"indexed_overlap_policy": "z_order"},
                    PLUGIN: {"ignore_unsupported_shapes": False},
                    "strict-export": {"mode": "fast"},
                }
            },
            headers=headers,
        )
        assert resp.status_code == 202, resp.text
        opts, payload = captured[-1]
        expected = {
            "indexed-png": {"indexed_overlap_policy": "z_order"},
            PLUGIN: {"ignore_unsupported_shapes": False},
            "strict-export": {"mode": "fast"},
        }
        assert opts["format_options"] == expected
        assert payload["format_options"] == expected

        resp = await httpx_client.post(
            url,
            params={"targets": ["coco"]},
            headers=headers,
        )
        assert resp.status_code == 202, resp.text
        legacy_opts, legacy_payload = captured[-1]
        assert "format_options" not in legacy_opts
        assert "format_options" not in legacy_payload

    resp = await httpx_client.post(
        f"/api/v1/projects/{project.id}/mask-formats/exports:preflight",
        json={
            "targets": ["coco"],
            "format_options": {"indexed-png": {"indexed_overlap_policy": "z_order"}},
        },
        headers=headers,
    )
    assert resp.status_code == 422, resp.text

    resp = await httpx_client.post(
        f"/api/v1/projects/{project.id}/mask-formats/exports:preflight",
        json={
            "targets": ["indexed-png"],
            "format_options": {"indexed-png": {"indexed_overlap_policy": "bogus"}},
        },
        headers=headers,
    )
    assert resp.status_code == 422, resp.text

    seen_preflight_opts: dict[str, dict] = {}
    orig_davis = mask_registry.get("davis").preflight_export
    orig_ytvos = mask_registry.get("youtube-vos").preflight_export

    async def spy_davis(host, *, project, scope, options):
        seen_preflight_opts["davis"] = dict(options)
        return await orig_davis(host, project=project, scope=scope, options=options)

    async def spy_ytvos(host, *, project, scope, options):
        seen_preflight_opts["youtube-vos"] = dict(options)
        return await orig_ytvos(host, project=project, scope=scope, options=options)

    monkeypatch.setattr(mask_registry.get("davis"), "preflight_export", spy_davis)
    monkeypatch.setattr(mask_registry.get("youtube-vos"), "preflight_export", spy_ytvos)

    resp = await httpx_client.post(
        f"/api/v1/projects/{video_project.id}/mask-formats/exports:preflight",
        json={
            "targets": ["davis", "youtube-vos"],
            "format_options": {
                "davis": {"video_overlap_policy": "z_order"},
                "youtube-vos": {"video_overlap_policy": "smaller_area"},
            },
        },
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    assert seen_preflight_opts["davis"]["video_overlap_policy"] == "z_order"
    assert seen_preflight_opts["youtube-vos"]["video_overlap_policy"] == "smaller_area"


async def test_legacy_export_query_params_fallback_without_format_options(
    db_session, super_admin, httpx_client, monkeypatch
):
    delivery = _delivery(_snapshot(["indexed-png"]))
    path, _count, _size = await _build(
        delivery,
        ["indexed-png"],
        format_options={"indexed_overlap_policy": "larger_area"},
    )
    try:
        with zipfile.ZipFile(path) as zf:
            manifest = json.loads(zf.read("manifest.json"))
    finally:
        os.unlink(path)
    assert manifest["overlap_policy"] == "larger_area"

    davis_policies: list[str] = []
    youtube_policies: list[str] = []
    mots_bases: list[int] = []

    def fake_palette(_tracks, **kwargs):
        if kwargs.get("exact_keyframes_only"):
            youtube_policies.append(kwargs["overlap_policy"])
        else:
            davis_policies.append(kwargs["overlap_policy"])
        return b"\x89PNG"

    def fake_mots(_tracks, **kwargs):
        mots_bases.append(kwargs["frame_base"])
        return "", {}

    monkeypatch.setattr(packaging, "build_davis_palette_png", fake_palette)
    monkeypatch.setattr(packaging, "build_mots_sequence", fake_mots)
    monkeypatch.setattr(packaging, "exact_mask_frames", lambda _geometry: [0])

    async def fake_hydrate(geometry, check_cancel=None):
        del check_cancel
        return geometry

    monkeypatch.setattr(packaging, "_hydrate_mask_geometry_for_export", fake_hydrate)
    monkeypatch.setattr(
        packaging, "object_manifest", lambda _rows, _ids: {"1": {"frames": [0]}}
    )

    project_id = uuid.uuid4()
    task_id = uuid.uuid4()
    ann_id = uuid.uuid4()
    fake_video_project = SimpleNamespace(
        id=project_id,
        display_id="P-VID-LEGACY",
        data_type="video",
        tool_bindings=build_tool_bindings(["car"]),
        video_sampling={"mode": "all"},
    )
    fake_task = SimpleNamespace(
        id=task_id,
        display_id="T-0",
        file_name="clip.mp4",
        file_path="ds/clip.mp4",
    )
    fake_ann = SimpleNamespace(
        id=ann_id,
        task_id=task_id,
        class_name="car",
        z_order=0,
        geometry={
            "type": "video_track_mask",
            "keyframes": [{"frame_index": 0, "mask": {"object_key": "k"}}],
        },
        attributes={},
    )

    class _FakeVideoMedia:
        def __init__(self):
            self.paths = {task_id: "clip.mp4"}
            self.sequence_paths = {task_id: "clip"}
            self.metadata_receipts = {task_id: {"sha256": SHA}}
            self.expires_at = datetime(2030, 1, 1, tzinfo=UTC)

        def video_metadata(self, _tid):
            return {"width": 64, "height": 48, "frame_count": 1, "fps": 1.0}

        def entry(self, _tid):
            return {
                "presigned_url": "https://signed.example/clip.mp4",
                "sha256": SHA,
                "size_bytes": 100,
                "expires_at": "2030-01-01T00:00:00+00:00",
            }

    class _FakeVideoSvc:
        db = None

        def item_for_task(self, _t, _items):
            return None

        def video_source(self, *_args, **_kwargs):
            return {"source_key": "ds/clip.mp4"}

    async def fake_chunks():
        yield ([fake_task], {task_id: [fake_ann]}, {})

    tmp_path = packaging._new_zip_tempfile()
    try:
        await packaging._build_video_export_zip(
            _FakeVideoSvc(),
            fake_video_project,
            fake_chunks(),
            tmp_path=tmp_path,
            batch_id=None,
            targets=["davis", "youtube-vos", "mots"],
            include_attributes=True,
            video_frame_mode="keyframes",
            format_options={
                "video_overlap_policy": "larger_area",
                "mots_frame_base": 1,
            },
            video_media=_FakeVideoMedia(),
        )
    finally:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)

    assert davis_policies == ["larger_area"]
    assert youtube_policies == ["larger_area"]
    assert mots_bases == [1]

    user, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    image_project = await create_project(db_session, owner_id=user.id)
    video_project = await create_project(db_session, owner_id=user.id)
    video_project.data_type = "video"
    video_project.type_key = "video-track"
    video_batch = await create_batch(db_session, project_id=video_project.id)
    await db_session.flush()

    captured_opts: list[dict] = []

    async def fake_create_export_job(
        db, project, *, actor_id, payload, batch_id, targets, opts, task_ids=None
    ):
        del batch_id, targets, task_ids
        captured_opts.append(dict(opts))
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
        "app.services.jobs_queue.dispatch_job",
        lambda *_args, **kwargs: kwargs["execution_id"],
    )

    resp = await httpx_client.post(
        f"/api/v1/projects/{image_project.id}/export",
        params={"targets": ["indexed-png"], "indexed_overlap_policy": "z_order"},
        headers=headers,
    )
    assert resp.status_code == 202, resp.text
    assert captured_opts[-1]["indexed_overlap_policy"] == "z_order"
    assert "format_options" not in captured_opts[-1]

    for url in (
        f"/api/v1/projects/{video_project.id}/export",
        f"/api/v1/projects/{video_project.id}/batches/{video_batch.id}/export",
    ):
        resp = await httpx_client.post(
            url,
            params={
                "targets": ["davis", "youtube-vos", "mots"],
                "video_overlap_policy": "smaller_area",
                "mots_frame_base": 1,
            },
            headers=headers,
        )
        assert resp.status_code == 202, resp.text
        assert captured_opts[-1]["video_overlap_policy"] == "smaller_area"
        assert captured_opts[-1]["mots_frame_base"] == 1
        assert "format_options" not in captured_opts[-1]
