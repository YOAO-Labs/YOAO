"""End-to-end tests for unified image export adapters and pure renderers."""

from __future__ import annotations

import copy
import hashlib
import io
import json
import os
import tempfile
import uuid
import zipfile
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any
from xml.etree import ElementTree

import pytest

from app.schemas.mask_format import FormatExportCapability, FormatImportCapability
from app.services.exporting import packaging
from app.services.exporting.export_host import SqlAlchemyExportHost, ZipExportSink
from app.services.exporting.image_delivery import Delivery
from app.services.exporting.image_frozen import FrozenImage
from app.services.exporting.packaging import ExportQuotaError, build_export_zip
from app.services.exporting.service import UnsupportedExportError
from app.services.mask_formats.catalog import registry
from app.services.mask_formats.contracts import (
    ExportAnnotationRecord,
    ExportFileEntry,
    ExportImageTask,
    ExportRenderContext,
    FormatDescriptor,
)
from app.services.mask_formats.image_export import MAX_RETAINED_IMAGE_MASK_RUNS
from app.services.mask_formats.stdio_adapter import StdioFormatAdapter
from app.services.format_adapter_artifacts import (
    commit_immutable_artifact,
    compute_directory_source_digest,
)
from app.services.reference_keys import reference_key
from app.utils.raster_mask_rle import build_rle_reference, encode_coco_rle

pytestmark = pytest.mark.asyncio

PLUGIN = "labelme-json"
SHA = "a" * 64


def _rect_rle(
    width: int, height: int, x0: int, y0: int, x1: int, y1: int
) -> dict[str, Any]:
    buf = bytearray(width * height)
    for y in range(y0, y1):
        for x in range(x0, x1):
            buf[y * width + x] = 1
    return encode_coco_rle(buf, width=width, height=height)


RLE_1 = _rect_rle(200, 100, 10, 10, 30, 30)
RLE_2 = _rect_rle(200, 100, 20, 20, 40, 40)
RLE_3 = _rect_rle(200, 100, 50, 50, 70, 70)
REF_1 = build_rle_reference(RLE_1)
REF_2 = build_rle_reference(RLE_2)
REF_3 = build_rle_reference(RLE_3)
RLE_STORE = {
    REF_1["sha256"]: RLE_1,
    REF_2["sha256"]: RLE_2,
    REF_3["sha256"]: RLE_3,
    REF_1["object_key"]: RLE_1,
    REF_2["object_key"]: RLE_2,
    REF_3["object_key"]: RLE_3,
}


async def _fake_load_coco_rle(reference: dict[str, Any]) -> dict[str, Any]:
    key = reference.get("sha256") or reference.get("object_key")
    return copy.deepcopy(RLE_STORE[key])


def _tool_bindings() -> dict[str, Any]:
    classes = [{"name": "car", "order": 0}, {"name": "person", "order": 1}]
    attr_schema = {
        "fields": [
            {
                "key": "color",
                "label": "Color",
                "type": "select",
                "options": ["red", "blue"],
            }
        ]
    }
    return {
        "bbox": {"enabled": True, "classes": classes, "attribute_schema": attr_schema},
        "rotated_bbox": {
            "enabled": True,
            "classes": classes,
            "attribute_schema": attr_schema,
        },
        "region": {
            "enabled": True,
            "classes": classes,
            "attribute_schema": attr_schema,
        },
    }


def _rich_snapshot(
    targets: list[str], *, include_attributes: bool = True
) -> dict[str, Any]:
    project_id = str(uuid.UUID("11000000-0000-0000-0000-000000000001"))
    dataset_id = str(uuid.UUID("21000000-0000-0000-0000-000000000001"))
    task_ids = [
        str(uuid.UUID("31000000-0000-0000-0000-000000000001")),
        str(uuid.UUID("31000000-0000-0000-0000-000000000002")),
    ]
    item_ids = [
        str(uuid.UUID("41000000-0000-0000-0000-000000000001")),
        str(uuid.UUID("41000000-0000-0000-0000-000000000002")),
    ]
    created = "2026-01-01T00:00:00+00:00"
    items, tasks, media = [], [], []
    for index in range(2):
        items.append(
            {
                "id": item_ids[index],
                "dataset_id": dataset_id,
                "file_name": f"img_{index}.jpg",
                "file_path": f"ds/sub/img_{index}.jpg",
                "file_type": "image",
                "content_hash": None,
                "width": 200,
                "height": 100,
                "scene_id": None,
                "metadata_": {"storage_relative_path": f"sub/img_{index}.jpg"},
            }
        )
        tasks.append(
            {
                "id": task_ids[index],
                "project_id": project_id,
                "batch_id": None,
                "dataset_item_id": item_ids[index],
                "original_id": None,
                "display_id": f"T-{index}",
                "file_name": f"img_{index}.jpg",
                "file_path": f"ds/sub/img_{index}.jpg",
                "file_type": "image",
                "sequence_order": index,
                "created_at": created,
                "version": 1,
            }
        )
        media.append(
            {
                "task_id": task_ids[index],
                "role": "image",
                "link_id": None,
                "source_key": SHA[:-1] + str(index),
                "source": {"item_id": item_ids[index]},
            }
        )
    annotations = [
        {
            "id": str(uuid.UUID("51000000-0000-0000-0000-000000000001")),
            "task_id": task_ids[0],
            "project_id": project_id,
            "source": "manual",
            "tool_unit_id": "bbox",
            "class_name": "car",
            "geometry": {"type": "bbox", "x": 0.1, "y": 0.2, "w": 0.3, "h": 0.4},
            "attributes": {"color": "red"},
            "z_order": 0,
            "version": 1,
            "is_active": True,
            "was_cancelled": False,
            "created_at": created,
        },
        {
            "id": str(uuid.UUID("51000000-0000-0000-0000-000000000002")),
            "task_id": task_ids[0],
            "project_id": project_id,
            "source": "manual",
            "tool_unit_id": "rotated_bbox",
            "class_name": "car",
            "geometry": {
                "type": "rotated_bbox",
                "cx": 0.5,
                "cy": 0.5,
                "w": 0.2,
                "h": 0.3,
                "angle": 30,
            },
            "attributes": {"color": "blue"},
            "z_order": 0,
            "version": 1,
            "is_active": True,
            "was_cancelled": False,
            "created_at": created,
        },
        {
            "id": str(uuid.UUID("51000000-0000-0000-0000-000000000003")),
            "task_id": task_ids[0],
            "project_id": project_id,
            "source": "manual",
            "tool_unit_id": "region",
            "class_name": "person",
            "geometry": {
                "type": "polygon",
                "points": [[0.1, 0.1], [0.4, 0.1], [0.4, 0.5], [0.1, 0.5]],
            },
            "attributes": {"color": "red"},
            "z_order": 0,
            "version": 1,
            "is_active": True,
            "was_cancelled": False,
            "created_at": created,
        },
        {
            "id": str(uuid.UUID("51000000-0000-0000-0000-000000000004")),
            "task_id": task_ids[0],
            "project_id": project_id,
            "source": "manual",
            "tool_unit_id": "region",
            "class_name": "car",
            "geometry": {"type": "raster_mask", "mask": copy.deepcopy(REF_1)},
            "attributes": {"color": "red"},
            "z_order": 1,
            "version": 2,
            "is_active": True,
            "was_cancelled": False,
            "created_at": created,
        },
        {
            "id": str(uuid.UUID("51000000-0000-0000-0000-000000000005")),
            "task_id": task_ids[0],
            "project_id": project_id,
            "source": "manual",
            "tool_unit_id": "region",
            "class_name": "person",
            "geometry": {"type": "raster_mask", "mask": copy.deepcopy(REF_2)},
            "attributes": {"color": "blue"},
            "z_order": 5,
            "version": 3,
            "is_active": True,
            "was_cancelled": False,
            "created_at": created,
        },
        {
            "id": str(uuid.UUID("51000000-0000-0000-0000-000000000006")),
            "task_id": task_ids[1],
            "project_id": project_id,
            "source": "manual",
            "tool_unit_id": "bbox",
            "class_name": "person",
            "geometry": {"type": "bbox", "x": 0.2, "y": 0.3, "w": 0.25, "h": 0.25},
            "attributes": {},
            "z_order": 0,
            "version": 1,
            "is_active": True,
            "was_cancelled": False,
            "created_at": created,
        },
        {
            "id": str(uuid.UUID("51000000-0000-0000-0000-000000000007")),
            "task_id": task_ids[1],
            "project_id": project_id,
            "source": "manual",
            "tool_unit_id": "region",
            "class_name": "car",
            "geometry": {"type": "raster_mask", "mask": copy.deepcopy(REF_3)},
            "attributes": {},
            "z_order": 0,
            "version": 1,
            "is_active": True,
            "was_cancelled": False,
            "created_at": created,
        },
    ]
    snap: dict[str, Any] = {
        "schema": 3,
        "project_id": project_id,
        "batch_id": None,
        "task_ids": None,
        "targets": list(targets),
        "options": {"include_attributes": include_attributes},
        "project": {
            "id": project_id,
            "display_id": "P-ADAPTER",
            "name": "adapter export test",
            "type_key": "image-det",
            "type_label": "检测",
            "data_type": "image",
            "tool_bindings": _tool_bindings(),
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
        snap["format_adapters"] = {
            PLUGIN: {
                "format_id": PLUGIN,
                "adapter_version": "1.0.0",
                "manifest_version": "1",
                "installation_id": "11111111-1111-4111-8111-111111111111",
                "revision": 1,
                "artifact_sha256": f"sha256:{SHA}",
            }
        }
    return snap


def _empty_snapshot(
    targets: list[str], *, include_attributes: bool = True
) -> dict[str, Any]:
    snap = _rich_snapshot(targets, include_attributes=include_attributes)
    snap["tasks"] = []
    snap["items"] = []
    snap["annotations"] = []
    snap["media"] = []
    return snap


def _delivery(snap: dict[str, Any]) -> Delivery:
    delivery = Delivery(
        SimpleNamespace(
            input_snapshot=snap, expires_at=datetime(2030, 1, 1, tzinfo=UTC)
        )
    )
    for task in delivery.tasks:
        delivery._receipts[task.id] = SimpleNamespace(
            url="https://signed.example/secret", original_sha=SHA, size=10
        )
    return delivery


@pytest.fixture
def patched_rle_loader(monkeypatch):
    monkeypatch.setattr(
        "app.services.raster_mask_storage.load_coco_rle", _fake_load_coco_rle
    )
    monkeypatch.setattr(
        "app.services.exporting.service.load_coco_rle", _fake_load_coco_rle
    )


def _install_plugin(monkeypatch) -> list[dict[str, Any]]:
    requests: list[dict[str, Any]] = []
    pkg_root = tempfile.mkdtemp(prefix="yoao-img-exp-stdio-")
    src_dir = os.path.join(pkg_root, "src")
    artifacts_dir = os.path.join(pkg_root, "artifacts")
    os.makedirs(src_dir, exist_ok=True)
    os.makedirs(artifacts_dir, exist_ok=True)
    with open(os.path.join(src_dir, "adapter.py"), "w", encoding="utf-8") as fh:
        fh.write(
            "import json, sys\n"
            "meta = json.loads(sys.stdin.readline())\n"
            "count = 0\n"
            "for line in sys.stdin:\n"
            "    if not line.strip(): continue\n"
            "    frame = json.loads(line)\n"
            "    if frame['type'] == 'end': break\n"
            "    if frame['type'] == 'task':\n"
            "        t = frame['task']\n"
            "        stem = t['file_path'].rsplit('/', 1)[-1].rsplit('.', 1)[0]\n"
            "        doc = {'imagePath': t['file_path'], 'shapes': t['annotations']}\n"
            "        sys.stdout.write(json.dumps({'type':'file','path':f'{stem}.json','encoding':'utf-8','content':json.dumps(doc)}) + '\\n')\n"
            "        count += 1\n"
            "sys.stdout.write(json.dumps({'type':'end','summary':{'file_count':count}}) + '\\n')\n"
        )
    from pathlib import Path

    digest = compute_directory_source_digest(Path(src_dir))
    monkeypatch.setenv("FORMAT_ADAPTER_ARTIFACTS_DIR", artifacts_dir)
    rel_path, _ = commit_immutable_artifact(
        Path(src_dir),
        installation_id="11111111-1111-4111-8111-111111111111",
        expected_digest=digest,
        base_dir=Path(artifacts_dir),
    )

    adapter = StdioFormatAdapter(
        FormatDescriptor(
            format_id=PLUGIN,
            label="LabelMe JSON",
            source_tier="official",
            runtime="stdio",
            adapter_version="1.0.0",
            manifest_version="1",
            media_types=frozenset({"image"}),
            import_capability=FormatImportCapability(targets=["annotations"]),
            export_capability=FormatExportCapability(),
        ),
        source_tier="official",
        installation_id="11111111-1111-4111-8111-111111111111",
        installation_revision=1,
        artifact_path=rel_path,
        artifact_sha256=digest,
        entrypoint=["python3", "adapter.py"],
    )
    from app.services.mask_formats import stdio_adapter as stdio_adapter_mod

    orig_stdio_export = stdio_adapter_mod.run_stdio_render_export

    async def tracked_stdio_export(**kwargs):
        tasks_list = list(kwargs["tasks"])
        requests.append(
            {
                "format_id": kwargs["format_id"],
                "options": dict(kwargs["options"]),
                "tasks": tasks_list,
            }
        )
        kwargs["tasks"] = tasks_list
        return await orig_stdio_export(**kwargs)

    monkeypatch.setattr(
        stdio_adapter_mod, "run_stdio_render_export", tracked_stdio_export
    )

    async def resolve(_db, format_id: str):
        assert format_id == PLUGIN
        return adapter

    monkeypatch.setattr(
        "app.services.mask_formats.dynamic_registry.resolve_format_adapter", resolve
    )
    monkeypatch.setattr(
        "app.services.exporting.export_host.resolve_frozen_remote_adapter",
        lambda _db, _rec: resolve(_db, PLUGIN),
    )
    return requests


@pytest.mark.parametrize(
    ("target", "expected_file_count", "expected_member"),
    [
        ("coco", 2, "annotations.json"),
        ("yolo", 2, "data.yaml"),
        ("yolo-det", 2, "data.yaml"),
        ("yolo-obb", 2, "data.yaml"),
        ("yolo-seg", 2, "data.yaml"),
        ("native_json", 2, "annotations.json"),
        ("label-studio-brush", 2, "annotations.json"),
        ("binary-png", 3, "manifest.json"),
        ("indexed-png", 2, "manifest.json"),
    ],
)
async def test_every_builtin_async_image_adapter_renders_through_unified_loop(
    patched_rle_loader, target, expected_file_count, expected_member
):
    fmt_opts = (
        {"format_options": {"indexed-png": {"indexed_overlap_policy": "z_order"}}}
        if target == "indexed-png"
        else None
    )
    delivery = _delivery(_rich_snapshot([target]))
    zip_path, file_count, size_bytes = await build_export_zip(
        None,
        delivery.project_id,
        batch_id=None,
        targets=[target],
        include_attributes=True,
        video_frame_mode="keyframes",
        format_options=fmt_opts,
        image_media=delivery,
    )
    try:
        assert size_bytes == os.path.getsize(zip_path)
        assert file_count == expected_file_count
        with zipfile.ZipFile(zip_path) as zf:
            names = set(zf.namelist())
            assert expected_member in names
            assert {
                "data_contract.json",
                "classes.txt",
                "attribute_schema.json",
                "images_manifest.json",
                "fetch_images.py",
                "data.yaml",
            } <= names
            if target == "coco":
                doc = json.loads(zf.read("annotations.json"))
                assert len(doc["images"]) == 2
                assert [(img["width"], img["height"]) for img in doc["images"]] == [
                    (200, 100),
                    (200, 100),
                ]
                assert len(doc["annotations"]) == 6
                assert doc["info"]["skipped_annotations"] == 1
                assert sum(1 for a in doc["annotations"] if a["iscrowd"] == 1) == 3
                assert doc["annotations"][0]["bbox"] == [20.0, 20.0, 60.0, 40.0]
                assert doc["annotations"][0]["attributes"] == {"color": "red"}
                assert "attribute_schema" in doc["info"]
                assert [c["name"] for c in doc["categories"]][:2] == ["car", "person"]
            elif target in {"yolo", "yolo-det"}:
                expected_stems = [
                    f"labels/{os.path.splitext(delivery.paths[task.id])[0]}"
                    for task in delivery.tasks
                ]
                txt_files = sorted(
                    n for n in names if n.endswith(".txt") and n != "classes.txt"
                )
                assert txt_files == sorted(f"{stem}.txt" for stem in expected_stems)
                assert zf.read(f"{expected_stems[0]}.txt").decode().splitlines() == [
                    "0 0.250000 0.400000 0.300000 0.400000"
                ]
                assert zf.read(f"{expected_stems[1]}.txt").decode().splitlines() == [
                    "1 0.325000 0.425000 0.250000 0.250000"
                ]
                assert json.loads(zf.read(f"{expected_stems[0]}.attrs.json")) == {
                    "attributes": [{"color": "red"}]
                }
                data_yaml = zf.read("data.yaml").decode()
                assert "nc: 2" in data_yaml
                assert "0: car" in data_yaml
                assert "1: person" in data_yaml
            elif target == "native_json":
                doc = json.loads(zf.read("annotations.json"))
                assert doc["format"] == "yoao"
                assert doc["schema_version"] == "2.0"
                assert len(doc["tasks"]) == 2
                assert [len(t["annotations"]) for t in doc["tasks"]] == [5, 2]
                assert len(doc["mask_objects"]) == 3
            elif target == "label-studio-brush":
                doc = json.loads(zf.read("annotations.json"))
                assert isinstance(doc, list)
                assert [row["id"] for row in doc] == ["T-0", "T-1"]
                results_0 = doc[0]["annotations"][0]["result"]
                results_1 = doc[1]["annotations"][0]["result"]
                assert len(results_0) == 2
                assert len(results_1) == 1
                assert {r["value"]["brushlabels"][0] for r in results_0} == {
                    "car",
                    "person",
                }
                assert results_1[0]["value"]["brushlabels"] == ["car"]
                for result in (*results_0, *results_1):
                    assert result["type"] == "brushlabels"
                    assert result["original_width"] == 200
                    assert result["original_height"] == 100
                    assert result["value"]["format"] == "rle"
                    assert isinstance(result["value"]["rle"], list)
                    assert result["value"]["rle"]
            elif target == "binary-png":
                manifest = json.loads(zf.read("manifest.json"))
                assert manifest["format_id"] == "binary-png"
                assert len(manifest["items"]) == 2
                assert (
                    manifest["items"][0]["instances"][0]["source_annotation_version"]
                    == 2
                )
            elif target == "indexed-png":
                manifest = json.loads(zf.read("manifest.json"))
                assert manifest["overlap_policy"] == "z_order"
                assert len(manifest["loss_report"]) == 1
                assert manifest["loss_report"][0]["lost_pixels"] == 100
            elif target == "yolo-seg":
                txt_files = sorted(
                    n for n in names if n.endswith(".txt") and n != "classes.txt"
                )
                assert len(txt_files) == 2
                assert len(zf.read(txt_files[0]).decode().splitlines()) == 3
            elif target == "yolo-obb":
                txt_files = sorted(
                    n for n in names if n.endswith(".txt") and n != "classes.txt"
                )
                assert len(zf.read(txt_files[0]).decode().splitlines()) == 1
                assert zf.read(txt_files[1]).decode() == ""
    finally:
        os.unlink(zip_path)


async def test_multi_target_and_remote_plugin_ordered_before_builtins_still_safe(
    patched_rle_loader, monkeypatch
):
    requests = _install_plugin(monkeypatch)
    targets = [PLUGIN, "coco", "yolo-det", "binary-png"]
    delivery = _delivery(_rich_snapshot(targets))

    zip_path, file_count, _size = await build_export_zip(
        None,
        delivery.project_id,
        batch_id=None,
        targets=targets,
        include_attributes=True,
        video_frame_mode="keyframes",
        image_media=delivery,
    )
    try:
        assert file_count == 2 + 2 + 2 + 3
        with zipfile.ZipFile(zip_path) as zf:
            names = set(zf.namelist())
            assert "data.yaml" not in names
            assert {
                f"{PLUGIN}/img_0.json",
                f"{PLUGIN}/img_1.json",
                "coco/annotations.json",
                "yolo-det/data.yaml",
                "binary-png/manifest.json",
            } <= names
            contract = json.loads(zf.read("data_contract.json"))
            manifest = json.loads(zf.read("images_manifest.json"))
            assert contract["format_adapters"][PLUGIN]["skipped_mask_annotations"] == 3
            assert manifest["format_adapters"][PLUGIN]["skipped_mask_annotations"] == 3
    finally:
        os.unlink(zip_path)

    assert len(requests) == 1
    assert [len(t["annotations"]) for t in requests[0]["tasks"]] == [3, 1]


async def test_export_voc_delegates_to_voc_adapter(patched_rle_loader):
    delivery = _delivery(_rich_snapshot(["coco"]))
    svc = delivery.service(None)
    raw = await svc.export_voc(delivery.project_id, include_attributes=True)
    with zipfile.ZipFile(io.BytesIO(raw)) as zf:
        names = set(zf.namelist())
        assert names == {
            "data_contract.json",
            "Annotations/img_0.xml",
            "Annotations/img_1.xml",
        }
        contract = json.loads(zf.read("data_contract.json"))
        assert [c["target"] for c in contract["contracts"]] == ["voc"]
        root0 = ElementTree.fromstring(zf.read("Annotations/img_0.xml").decode())
        assert root0.findtext("./size/width") == "1920"
        assert root0.findtext("./size/height") == "1280"
        assert [n.text for n in root0.findall("./object/name")] == ["car"]
        assert root0.findtext("./object/extra/color") == "red"


async def test_build_export_zip_rejects_sync_only_voc_and_unknown_targets(
    patched_rle_loader, monkeypatch
):
    delivery = _delivery(_rich_snapshot(["coco"]))

    async def fake_project(_db, *, project_id):
        assert project_id == delivery.project_id
        return delivery.project

    monkeypatch.setattr(packaging, "get_workspace_project", fake_project)
    for bad in ("voc", "mot", "does-not-exist"):
        with pytest.raises(
            UnsupportedExportError, match=f"unsupported export target: {bad}"
        ):
            await build_export_zip(
                None,
                delivery.project_id,
                batch_id=None,
                targets=[bad],
                include_attributes=True,
                video_frame_mode="keyframes",
            )


class _StubHost:
    def __init__(self, tasks: list[ExportImageTask], rle_loader=None):
        self._tasks = tasks
        self._rle_loader = rle_loader or _fake_load_coco_rle

    async def iter_image_tasks(self):
        yield self._tasks

    async def total_tasks(self) -> int:
        return len(self._tasks)

    async def load_coco_rle(self, reference):
        return await self._rle_loader(reference)

    async def render_coco_json(self) -> bytes:
        return b"{}"

    async def render_native_json(self) -> bytes:
        return b"{}"

    async def check_cancel(self) -> None:
        return None


class _MemorySink:
    def __init__(self) -> None:
        self.files: list[ExportFileEntry] = []
        self.metadata: dict[str, Any] = {}

    def write_file(self, entry: ExportFileEntry) -> None:
        self.files.append(entry)

    def record_format_metadata(self, metadata) -> None:
        self.metadata.update(metadata)


async def test_indexed_png_guards_preserved_in_pure_adapter():
    adapter = registry.get("indexed-png")
    ctx = ExportRenderContext(
        project_id=uuid.uuid4(),
        batch_id=None,
        media_type="image",
        classes=("car",),
        include_attributes=False,
        video_frame_mode="keyframes",
        axis_frame="iso",
        options={"indexed_overlap_policy": "error"},
        multi_target=False,
    )

    too_many = tuple(
        ExportAnnotationRecord(
            id=uuid.UUID(int=i + 1),
            class_name="car",
            tool_unit_id="region",
            geometry={"type": "raster_mask", "mask": copy.deepcopy(REF_1)},
            attributes={},
        )
        for i in range(256)
    )
    task = ExportImageTask(
        task_id=uuid.uuid4(),
        display_id="T-MANY",
        file_name="a.jpg",
        file_path="images/a.jpg",
        label_rel="a",
        uses_managed_paths=True,
        dataset_id="d1",
        width=200,
        height=100,
        annotations=too_many,
    )
    with pytest.raises(ValueError, match="instance_id_overflow"):
        await adapter.render_export(_StubHost([task]), ctx, _MemorySink())

    huge_ref = {**copy.deepcopy(REF_1), "runs": MAX_RETAINED_IMAGE_MASK_RUNS + 1}
    huge_task = ExportImageTask(
        task_id=uuid.uuid4(),
        display_id="T-HUGE",
        file_name="a.jpg",
        file_path="images/a.jpg",
        label_rel="a",
        uses_managed_paths=True,
        dataset_id="d1",
        width=200,
        height=100,
        annotations=(
            ExportAnnotationRecord(
                id=uuid.uuid4(),
                class_name="car",
                tool_unit_id="region",
                geometry={"type": "raster_mask", "mask": huge_ref},
                attributes={},
            ),
        ),
    )
    with pytest.raises(ValueError, match="image mask expansion budget exceeded"):
        await adapter.render_export(_StubHost([huge_task]), ctx, _MemorySink())

    mismatch_task = ExportImageTask(
        task_id=uuid.uuid4(),
        display_id="T-MIS",
        file_name="a.jpg",
        file_path="images/a.jpg",
        label_rel="a",
        uses_managed_paths=True,
        dataset_id="d1",
        width=999,
        height=999,
        annotations=(
            ExportAnnotationRecord(
                id=uuid.uuid4(),
                class_name="car",
                tool_unit_id="region",
                geometry={"type": "raster_mask", "mask": copy.deepcopy(REF_1)},
                attributes={},
            ),
        ),
        dimensions_known=True,
    )
    with pytest.raises(ValueError, match="image_size_mismatch"):
        await adapter.render_export(_StubHost([mismatch_task]), ctx, _MemorySink())


async def test_video_and_lidar_adapters_raise_not_implemented_for_render_export():
    ctx = ExportRenderContext(
        project_id=uuid.uuid4(),
        batch_id=None,
        media_type="video",
        classes=("car",),
        include_attributes=False,
        video_frame_mode="keyframes",
        axis_frame="iso",
        options={},
        multi_target=False,
    )
    for format_id in ("video_json", "davis", "kitti", "nuscenes"):
        with pytest.raises(NotImplementedError):
            await registry.get(format_id).render_export(
                _StubHost([]), ctx, _MemorySink()
            )


@pytest.mark.parametrize(
    "target",
    [
        "coco",
        "yolo-det",
        "native_json",
        "label-studio-brush",
        "binary-png",
        "indexed-png",
    ],
)
async def test_zero_task_image_export(patched_rle_loader, target):
    delivery = _delivery(_empty_snapshot([target]))
    zip_path, file_count, size_bytes = await build_export_zip(
        None,
        delivery.project_id,
        batch_id=None,
        targets=[target],
        include_attributes=True,
        video_frame_mode="keyframes",
        image_media=delivery,
    )
    try:
        assert file_count == 0
        assert size_bytes == os.path.getsize(zip_path)
        with zipfile.ZipFile(zip_path) as zf:
            names = set(zf.namelist())
            assert {
                "data_contract.json",
                "classes.txt",
                "attribute_schema.json",
                "images_manifest.json",
                "fetch_images.py",
                "data.yaml",
            } <= names
            manifest = json.loads(zf.read("images_manifest.json"))
            assert manifest["images"] == []
            if target == "coco":
                doc = json.loads(zf.read("annotations.json"))
                assert doc["images"] == []
                assert doc["annotations"] == []
            elif target == "yolo-det":
                assert [n for n in names if n.startswith("labels/")] == []
            elif target == "native_json":
                doc = json.loads(zf.read("annotations.json"))
                assert doc["tasks"] == []
            elif target == "label-studio-brush":
                assert json.loads(zf.read("annotations.json")) == []
            else:
                doc = json.loads(zf.read("manifest.json"))
                assert doc["items"] == []
    finally:
        os.unlink(zip_path)


async def test_write_framed_stream_and_active_temp_bytes_enforce_temp_quota(
    tmp_path, monkeypatch
):
    payload = b"".join(
        hashlib.sha256(index.to_bytes(4, "big")).digest() for index in range(128)
    )
    prefix = b'{"images":['
    suffix = b"]}"

    probe_zip = tmp_path / "probe.zip"
    with zipfile.ZipFile(probe_zip, "w", zipfile.ZIP_DEFLATED) as probe:
        with probe.open("images_manifest.json", "w", force_zip64=True) as dst:
            dst.write(prefix)
            dst.write(payload)
            dst.write(suffix)
        probe.fp.flush()
        flushed_zip_size = os.path.getsize(probe_zip)

    quota = flushed_zip_size + len(payload) // 2
    assert len(payload) < quota < flushed_zip_size + len(payload)
    assert flushed_zip_size <= quota
    monkeypatch.setattr(packaging.settings, "mask_format_temp_quota_bytes", quota)

    framed_zip = tmp_path / "framed.zip"
    with tempfile.TemporaryFile(mode="w+b") as source:
        source.write(payload)
        with packaging._QuotaZipFile(framed_zip, "w", zipfile.ZIP_DEFLATED) as zf:
            with pytest.raises(
                ExportQuotaError, match="resource_budget_exceeded:temp_quota_bytes"
            ):
                zf.write_framed_stream(
                    "images_manifest.json",
                    prefix,
                    source,
                    len(payload),
                    suffix,
                    extra_temp_bytes=len(payload),
                )

    active_zip = tmp_path / "active.zip"
    with packaging._QuotaZipFile(active_zip, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.set_active_temp_bytes(len(payload))
        with pytest.raises(
            ExportQuotaError, match="resource_budget_exceeded:temp_quota_bytes"
        ):
            zf.writestr("blob.bin", payload)
        zf.set_active_temp_bytes(0)
        zf.writestr("small.txt", "ok")


async def test_build_export_zip_tracks_manifest_temp_bytes_until_closed(
    patched_rle_loader, monkeypatch
):
    recorded: list[tuple[str, int]] = []
    orig_writestr = packaging._QuotaZipFile.writestr

    def spy_writestr(self, zinfo_or_arcname, data, *args, **kwargs):
        name = (
            zinfo_or_arcname.filename
            if isinstance(zinfo_or_arcname, zipfile.ZipInfo)
            else str(zinfo_or_arcname)
        )
        recorded.append((name, self._active_temp_bytes))
        return orig_writestr(self, zinfo_or_arcname, data, *args, **kwargs)

    monkeypatch.setattr(packaging._QuotaZipFile, "writestr", spy_writestr)
    delivery = _delivery(_rich_snapshot(["coco"]))
    zip_path, _file_count, _size = await build_export_zip(
        None,
        delivery.project_id,
        batch_id=None,
        targets=["coco"],
        include_attributes=True,
        video_frame_mode="keyframes",
        image_media=delivery,
    )
    try:
        by_name = dict(recorded)
        assert by_name["classes.txt"] == 0
        assert by_name["annotations.json"] > 0
        assert by_name["data_contract.json"] > 0
        assert by_name["fetch_images.py"] == 0
        assert by_name["data.yaml"] == 0
    finally:
        os.unlink(zip_path)


async def test_include_attributes_false_omits_attribute_outputs(patched_rle_loader):
    for target in ("yolo-det", "coco"):
        delivery = _delivery(_rich_snapshot([target], include_attributes=False))
        zip_path, _file_count, _size = await build_export_zip(
            None,
            delivery.project_id,
            batch_id=None,
            targets=[target],
            include_attributes=False,
            video_frame_mode="keyframes",
            image_media=delivery,
        )
        try:
            with zipfile.ZipFile(zip_path) as zf:
                names = set(zf.namelist())
                assert "attribute_schema.json" not in names
                assert not any(name.endswith(".attrs.json") for name in names)
                if target == "coco":
                    doc = json.loads(zf.read("annotations.json"))
                    assert "attribute_schema" not in doc["info"]
                    assert all("attributes" not in ann for ann in doc["annotations"])
                else:
                    expected_label = f"labels/{os.path.splitext(delivery.paths[delivery.tasks[0].id])[0]}.txt"
                    assert expected_label in names
        finally:
            os.unlink(zip_path)

    delivery = _delivery(_rich_snapshot(["coco"], include_attributes=False))
    raw_voc = await delivery.service(None).export_voc(
        delivery.project_id, include_attributes=False
    )
    with zipfile.ZipFile(io.BytesIO(raw_voc)) as zf:
        root0 = ElementTree.fromstring(zf.read("Annotations/img_0.xml").decode())
        assert root0.find("./object/extra") is None


async def test_yolo_non_managed_paths_use_project_dataset_prefix(
    patched_rle_loader, tmp_path
):
    snap = _rich_snapshot(["yolo-det"])
    frozen = FrozenImage(snap)
    svc = frozen.service(None)
    host = SqlAlchemyExportHost(
        svc,
        project_id=frozen.project_id,
        batch_id=None,
        include_attributes=True,
        video_frame_mode="keyframes",
        axis_frame="iso",
        paths={},
        label_rel_fn=packaging._label_rel,
    )
    context = ExportRenderContext(
        project_id=frozen.project_id,
        batch_id=None,
        media_type="image",
        classes=("car", "person"),
        include_attributes=True,
        video_frame_mode="keyframes",
        axis_frame="iso",
        options={},
        multi_target=False,
    )
    zip_path = tmp_path / "non-managed.zip"
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        sink = ZipExportSink(zf, target="yolo-det", multi_target=False)
        await registry.get("yolo-det").render_export(host, context, sink)
        assert sink.file_count == 2

    dataset_id = snap["datasets"][0]["id"]
    prefix = f"{frozen.project_id}/{dataset_id}/labels"
    with zipfile.ZipFile(zip_path) as zf:
        names = set(zf.namelist())
        assert names == {
            f"{prefix}/sub/img_0.txt",
            f"{prefix}/sub/img_0.attrs.json",
            f"{prefix}/sub/img_1.txt",
            f"{prefix}/sub/img_1.attrs.json",
            "data.yaml",
        }
        assert zf.read(f"{prefix}/sub/img_0.txt").decode().splitlines() == [
            "0 0.250000 0.400000 0.300000 0.400000"
        ]


async def test_export_voc_empty_project_and_reference_media_rejection(
    patched_rle_loader,
):
    empty_svc = FrozenImage(_empty_snapshot(["coco"])).service(None)
    raw = await empty_svc.export_voc(empty_svc.frozen.project_id)
    with zipfile.ZipFile(io.BytesIO(raw)) as zf:
        assert set(zf.namelist()) == {"data_contract.json"}
        contract = json.loads(zf.read("data_contract.json"))
        assert [c["target"] for c in contract["contracts"]] == ["voc"]

    ref_snap = _rich_snapshot(["coco"])
    ref_snap["tasks"][0]["file_path"] = reference_key(ref_snap["items"][0]["id"], SHA)
    ref_svc = FrozenImage(ref_snap).service(None)
    with pytest.raises(
        UnsupportedExportError, match="reference_operation_not_supported:voc"
    ):
        await ref_svc.export_voc(ref_svc.frozen.project_id)


async def test_dataset_items_cache_is_only_enabled_for_coco_adapter():
    cached_ids = {
        adapter.descriptor.format_id
        for adapter in registry.list()
        if getattr(adapter, "needs_dataset_items_cache", False)
    }
    assert cached_ids == {"coco"}

    snap = _rich_snapshot(["yolo-det"])
    frozen = FrozenImage(snap)
    svc = frozen.service(None)
    items = frozen.items

    uncached_host = SqlAlchemyExportHost(
        svc,
        project_id=frozen.project_id,
        batch_id=None,
        include_attributes=True,
        video_frame_mode="keyframes",
        axis_frame="iso",
        paths={},
        cache_dataset_items=False,
    )
    uncached_host.record_manifest_chunk(len(frozen.tasks), items)
    assert uncached_host._dataset_items_cache == {}
    assert await uncached_host.total_tasks() == 2

    cached_host = SqlAlchemyExportHost(
        svc,
        project_id=frozen.project_id,
        batch_id=None,
        include_attributes=True,
        video_frame_mode="keyframes",
        axis_frame="iso",
        paths={},
        cache_dataset_items=True,
    )
    cached_host.record_manifest_chunk(len(frozen.tasks), items)
    assert set(cached_host._dataset_items_cache) == set(items)
