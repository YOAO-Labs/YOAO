"""Unit and DB-backed integration tests for registry-routed prediction import adapters."""

from __future__ import annotations

import hashlib
import io
import json
import math
import uuid
import zipfile
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from fastapi import HTTPException
from pycocotools import mask as coco_mask
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.db.models.annotation import Annotation
from app.db.models.dataset import Dataset, DatasetItem
from app.db.models.prediction import Prediction
from app.db.models.project import Project
from app.db.models.task import Task
from app.modules.labeling.format_adapter_store_postgres import (
    FormatAdapterStorePostgresData,
)
from app.services import raster_mask_storage
from app.services.mask_formats.catalog import registry
from app.services.mask_formats.contracts import (
    FormatImportCommitResult,
    FormatProjectContext,
    ResolvedTaskInfo,
    StagedObject,
)
from app.services.mask_formats.dynamic_registry import resolve_format_adapter
from app.services.mask_formats.image_codecs import (
    compress_coco_rle,
    rasterize_coco_polygons,
)
from app.services.mask_formats.image_parsers import (
    normalize_file_stem_path,
    parse_coco_bbox,
    parse_coco_polygon_geometry,
    parse_coco_rle,
    parse_yolo_row,
    parse_yolo_yaml_names,
)
from app.services.mask_formats.runtime import format_host
from app.services.predictions_import import import_predictions as run_prediction_import
from app.utils.raster_mask_rle import build_rle_reference, encode_coco_rle
from tests.factory import build_tool_bindings
from tests.media_owner_fixtures import media_owner as media_owner
from tests.raster_mask_support import consumer_mask_storage, harness

__all__ = ["consumer_mask_storage", "harness", "media_owner"]


def _stage_bytes(tmp_path: Path, name: str, data: bytes) -> StagedObject:
    local_path = tmp_path / name
    local_path.write_bytes(data)
    return StagedObject(
        object_key=f"staged/{name}",
        sha256=hashlib.sha256(data).hexdigest(),
        local_path=str(local_path),
        size_bytes=len(data),
    )


def _zip_bytes(entries: dict[str, bytes | str]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for path, body in entries.items():
            zf.writestr(path, body)
    return buf.getvalue()


def _rect_rle(
    width: int, height: int, x0: int, y0: int, x1: int, y1: int
) -> dict[str, Any]:
    pixels = [
        1 if (x0 <= x < x1 and y0 <= y < y1) else 0
        for y in range(height)
        for x in range(width)
    ]
    return encode_coco_rle(pixels, width=width, height=height)


class _StubFormatHost:
    def __init__(
        self,
        *,
        by_path: dict[str, ResolvedTaskInfo] | None = None,
        by_display: dict[str, ResolvedTaskInfo] | None = None,
        by_stem: dict[str, tuple[ResolvedTaskInfo | None, str | None]] | None = None,
        video_frame_counts: dict[uuid.UUID, int | None] | None = None,
    ) -> None:
        self._by_path = dict(by_path or {})
        self._by_display = dict(by_display or {})
        self._by_stem = dict(by_stem or {})
        self._video_frame_counts = dict(video_frame_counts or {})

    async def resolve_task(self, match: dict[str, Any]) -> ResolvedTaskInfo | None:
        display_id = match.get("display_id")
        if isinstance(display_id, str) and display_id in self._by_display:
            return self._by_display[display_id]
        file_path = match.get("file_path")
        if isinstance(file_path, str):
            return self._by_path.get(file_path)
        return None

    async def resolve_task_by_stem(
        self, file_path: str
    ) -> tuple[ResolvedTaskInfo | None, str | None]:
        stem = normalize_file_stem_path(file_path)
        if stem in self._by_stem:
            return self._by_stem[stem]
        return None, "task not found in project"

    async def resolve_image_task(
        self, media_path: str, *, stem_only: bool = False
    ) -> ResolvedTaskInfo | None:
        if not stem_only and media_path in self._by_path:
            return self._by_path[media_path]
        task, _ = await self.resolve_task_by_stem(media_path)
        return task

    async def resolve_video_task(self, sequence: str) -> ResolvedTaskInfo | None:
        return self._by_path.get(sequence)

    async def resolve_video_frame_count(self, task_id: uuid.UUID) -> int | None:
        return self._video_frame_counts.get(task_id)


def test_pure_coco_geometry_helpers_cover_bbox_polygon_multi_polygon_and_rle() -> None:
    bbox = parse_coco_bbox([20, 10, 40, 30], image_width=200, image_height=100)
    assert bbox == {
        "type": "bbox",
        "x": pytest.approx(0.1),
        "y": pytest.approx(0.1),
        "w": pytest.approx(0.2),
        "h": pytest.approx(0.3),
    }

    with pytest.raises(ValueError, match="non-negative"):
        parse_coco_bbox([0, 0, -5, 10], image_width=100, image_height=100)
    with pytest.raises(ValueError, match="numbers"):
        parse_coco_bbox([True, 0, 10, 10], image_width=100, image_height=100)

    poly = parse_coco_polygon_geometry(
        [[10, 10, 50, 10, 50, 40]], image_width=100, image_height=100
    )
    assert poly == {
        "type": "polygon",
        "points": [[0.1, 0.1], [0.5, 0.1], [0.5, 0.4]],
    }

    multi = parse_coco_polygon_geometry(
        [[0, 0, 20, 0, 20, 20], [50, 50, 80, 50, 80, 80]],
        image_width=100,
        image_height=100,
    )
    assert multi["type"] == "multi_polygon"
    assert len(multi["polygons"]) == 2

    canonical = _rect_rle(6, 4, 1, 1, 4, 3)
    compressed = compress_coco_rle(canonical)
    assert parse_coco_rle(canonical, image_width=6, image_height=4) == canonical
    assert parse_coco_rle(compressed, image_width=6, image_height=4) == canonical

    empty = {"size": [4, 6], "counts": [24]}
    with pytest.raises(ValueError, match="foreground pixels"):
        parse_coco_rle(empty, image_width=6, image_height=4)


@pytest.mark.asyncio
async def test_pure_coco_parse_import_parity_and_lenient_errors(
    tmp_path: Path,
) -> None:
    task_id = uuid.uuid4()
    task = ResolvedTaskInfo(
        task_id=task_id,
        display_id="T-COCO-1",
        file_path="ds/img_0.jpg",
        width=10,
        height=8,
        file_type="image",
    )
    host = _StubFormatHost(by_path={"img_0.jpg": task})
    project = FormatProjectContext(
        project_id=uuid.uuid4(),
        data_type="image",
        project_classes=("car", "person"),
    )

    rle_uncompressed = _rect_rle(10, 8, 1, 1, 4, 4)
    rle_compressed = compress_coco_rle(_rect_rle(10, 8, 5, 2, 8, 6))
    coco_doc = {
        "categories": [
            {"id": 1, "name": "car"},
            {"id": 2, "name": "person"},
            {"id": True, "name": "bool-ignored"},
        ],
        "images": [
            {"id": 1, "file_name": "img_0.jpg", "width": 10, "height": 8},
            {"id": 2, "file_name": "img_0.jpg"},
            {"id": 3, "file_name": "missing_task.jpg", "width": 10, "height": 8},
        ],
        "annotations": [
            {
                "id": 101,
                "image_id": 1,
                "category_id": 1,
                "bbox": [1, 2, 4, 2],
                "score": 0.9,
            },
            {
                "id": 102,
                "image_id": 1,
                "category_id": 1,
                "segmentation": [[2, 2, 6, 2, 6, 6, 2, 6]],
                "score": 0.8,
            },
            {
                "id": 103,
                "image_id": 1,
                "category_id": 2,
                "segmentation": [
                    [0, 0, 2, 0, 2, 2],
                    [6, 4, 9, 4, 9, 7],
                ],
                "score": True,
            },
            {
                "id": 104,
                "image_id": 1,
                "category_id": 1,
                "segmentation": rle_uncompressed,
                "score": 0.7,
            },
            {
                "id": 105,
                "image_id": 1,
                "category_id": 2,
                "segmentation": rle_compressed,
                "score": 0.6,
            },
            {"id": 201, "image_id": 999, "category_id": 1, "bbox": [0, 0, 2, 2]},
            {"id": 202, "image_id": 2, "category_id": 1, "bbox": [0, 0, 2, 2]},
            {"id": 203, "image_id": 1, "category_id": 99, "bbox": [0, 0, 2, 2]},
            {"id": 204, "image_id": 3, "category_id": 1, "bbox": [0, 0, 2, 2]},
            {"id": 205, "image_id": 1, "category_id": 1},
        ],
    }
    staged = _stage_bytes(tmp_path, "coco.json", json.dumps(coco_doc).encode())
    adapter = registry.get("coco")

    pred_batch = await adapter.parse_import(
        host,
        project=project,
        staged=staged,
        options={},
        target="predictions",
    )
    ann_batch = await adapter.parse_import(
        host,
        project=project,
        staged=staged,
        options={},
        target="annotations",
    )

    assert len(pred_batch.records) == 5
    assert pred_batch.skipped == 5
    assert len(pred_batch.errors) == 5
    assert [r.shapes[0].geometry for r in pred_batch.records] == [
        r.shapes[0].geometry for r in ann_batch.records
    ]
    assert [r.shapes[0].geometry["type"] for r in pred_batch.records] == [
        "bbox",
        "polygon",
        "multi_polygon",
        "raster_mask",
        "raster_mask",
    ]
    assert pred_batch.records[2].score == 1.0
    assert pred_batch.records[3].mask_objects == {
        build_rle_reference(rle_uncompressed)["sha256"]: rle_uncompressed
    }
    expected_compressed = _rect_rle(10, 8, 5, 2, 8, 6)
    assert pred_batch.records[4].mask_objects == {
        build_rle_reference(expected_compressed)["sha256"]: expected_compressed
    }

    hint_batch = await adapter.parse_import(
        host,
        project=project,
        staged=staged,
        options={"image_size_hint": (10, 8)},
        target="predictions",
    )
    assert len(hint_batch.records) == 6
    assert hint_batch.skipped == 4


def test_pure_yolo_helpers_cover_yaml_variants_obb_and_stem_normalization() -> None:
    assert normalize_file_stem_path("proj/ds/labels/sub/frame_01.txt") == "sub/frame_01"
    assert normalize_file_stem_path("labels\\nested\\img.JPG") == "nested/img"

    assert parse_yolo_yaml_names("names:\n  - car\n  - truck\n") == ["car", "truck"]
    assert parse_yolo_yaml_names("names:\n  1: truck\n  0: car\n") == ["car", "truck"]
    assert parse_yolo_yaml_names("names: ['car', 'person']") == ["car", "person"]
    assert parse_yolo_yaml_names("names: {1: person, 0: car}") == ["car", "person"]

    det, err = parse_yolo_row("0 0.5 0.5 0.4 0.2", "det", ["car"])
    assert err is None and det is not None
    assert det[0] == {
        "type": "bbox",
        "x": pytest.approx(0.3),
        "y": pytest.approx(0.4),
        "w": pytest.approx(0.4),
        "h": pytest.approx(0.2),
    }

    seg, err = parse_yolo_row("0 0.1 0.1 0.5 0.1 0.5 0.5", "seg", ["car"])
    assert err is None and seg == (
        {"type": "polygon", "points": [[0.1, 0.1], [0.5, 0.1], [0.5, 0.5]]},
        "car",
    )

    angle_rad = math.radians(30)
    cos_a, sin_a = math.cos(angle_rad), math.sin(angle_rad)
    img_w, img_h = 200, 100
    cx_px, cy_px, rw, rh = 100.0, 50.0, 40.0, 20.0
    corners = [
        (
            (cx_px + dx * cos_a - dy * sin_a) / img_w,
            (cy_px + dx * sin_a + dy * cos_a) / img_h,
        )
        for dx, dy in (
            (-rw / 2, -rh / 2),
            (rw / 2, -rh / 2),
            (rw / 2, rh / 2),
            (-rw / 2, rh / 2),
        )
    ]
    obb_line = "0 " + " ".join(f"{x:.6f} {y:.6f}" for x, y in corners)
    obb_rect, err = parse_yolo_row(obb_line, "obb", ["car"], image_size=(img_w, img_h))
    assert err is None and obb_rect is not None
    assert obb_rect[0]["type"] == "rotated_bbox"
    assert obb_rect[0]["angle"] == pytest.approx(30.0, abs=0.2)

    obb_quad, err = parse_yolo_row(
        "0 0.1 0.1 0.8 0.1 0.6 0.7 0.2 0.5",
        "obb",
        ["car"],
        image_size=(img_w, img_h),
    )
    assert err is None and obb_quad is not None
    assert obb_quad[0]["type"] == "polygon"


@pytest.mark.asyncio
async def test_pure_yolo_parse_import_rejects_traversal_and_handles_yaml_and_fallback(
    tmp_path: Path,
) -> None:
    task_id = uuid.uuid4()
    task = ResolvedTaskInfo(
        task_id=task_id,
        display_id="T-YOLO-1",
        file_path="ds/img_0.jpg",
        width=200,
        height=100,
        file_type="image",
    )
    host = _StubFormatHost(by_stem={"img_0": (task, None)})
    project = FormatProjectContext(
        project_id=uuid.uuid4(),
        data_type="image",
        project_classes=("car", "truck"),
    )
    adapter = registry.get("yolo")

    traversal_zip = _stage_bytes(
        tmp_path,
        "traversal.zip",
        _zip_bytes({"classes.txt": "car\n", "../escape.txt": "0 0.5 0.5 0.2 0.2\n"}),
    )
    with pytest.raises(ValueError, match="traversal"):
        await adapter.parse_import(
            host,
            project=project,
            staged=traversal_zip,
            options={"yolo_variant": "det"},
            target="predictions",
        )

    fallback_zip = _stage_bytes(
        tmp_path,
        "fallback.zip",
        _zip_bytes(
            {
                "labels/img_0.txt": "1 0.5 0.5 0.2 0.2\n",
                "labels/.hidden.txt": "0 0.5 0.5 0.2 0.2\n",
                "__MACOSX/labels/img_0.txt": "0 0.5 0.5 0.2 0.2\n",
                "labels/img_0.attrs.txt": "ignored",
                "labels/empty.txt": "# comment only\n\n",
            }
        ),
    )
    batch = await adapter.parse_import(
        host,
        project=project,
        staged=fallback_zip,
        options={"yolo_variant": "det"},
        target="predictions",
    )
    assert len(batch.records) == 1
    assert batch.skipped == 0
    assert batch.records[0].shapes[0].class_name == "truck"

    yaml_zip = _stage_bytes(
        tmp_path,
        "yaml.zip",
        _zip_bytes(
            {
                "data.yaml": "names:\n  0: car\n  1: truck\n",
                "labels/img_0.txt": "0 0.5 0.5 0.2 0.2\n",
            }
        ),
    )
    yaml_batch = await adapter.parse_import(
        host,
        project=FormatProjectContext(
            project_id=uuid.uuid4(), data_type="image", project_classes=()
        ),
        staged=yaml_zip,
        options={"yolo_variant": "det"},
        target="predictions",
    )
    assert len(yaml_batch.records) == 1
    assert yaml_batch.records[0].shapes[0].class_name == "car"


async def _seed_image_project_with_tasks(
    db: AsyncSession,
    owner_id: uuid.UUID,
    *,
    file_paths: list[str],
    dimensions: list[tuple[int, int] | None] | None = None,
    classes: list[str] | None = None,
) -> tuple[Project, list[Task]]:
    suffix = uuid.uuid4().hex[:6]
    class_list = classes or ["car", "person"]
    dataset = Dataset(
        display_id=f"DS-PI-{suffix}",
        name=f"pred-import-{suffix}",
        data_type="image",
        created_by=owner_id,
    )
    project = Project(
        id=uuid.uuid4(),
        display_id=f"P-PI-{suffix}",
        name=f"PredImport {suffix}",
        type_key="image-det",
        type_label="测试",
        data_type="image",
        owner_id=owner_id,
        status="in_progress",
        raster_mask_native_editing_enabled=True,
        tool_bindings={
            **build_tool_bindings(class_list, unit="bbox"),
            **build_tool_bindings(class_list, unit="region"),
        },
    )
    db.add_all([dataset, project])
    await db.flush()

    dims_list = (
        dimensions if dimensions is not None else [(200, 100) for _ in file_paths]
    )
    tasks: list[Task] = []
    for index, (file_path, dims) in enumerate(zip(file_paths, dims_list, strict=True)):
        file_name = file_path.rsplit("/", 1)[-1]
        item_id: uuid.UUID | None = None
        if dims is not None:
            item = DatasetItem(
                dataset_id=dataset.id,
                file_name=file_name,
                file_path=file_path,
                file_type="image",
                width=dims[0],
                height=dims[1],
            )
            db.add(item)
            await db.flush()
            item_id = item.id
        task = Task(
            id=uuid.uuid4(),
            project_id=project.id,
            dataset_item_id=item_id,
            display_id=f"T-PI-{suffix}-{index}",
            file_name=file_name,
            file_path=file_path,
            file_type="image",
            status="pending",
        )
        db.add(task)
        tasks.append(task)
    await db.flush()
    return project, tasks


@pytest.mark.asyncio
async def test_coco_annotation_and_prediction_import_geometry_parity(
    consumer_mask_storage,
    harness,
    db_session: AsyncSession,
    httpx_client,
    super_admin,
    monkeypatch,
    tmp_path: Path,
) -> None:
    del consumer_mask_storage
    monkeypatch.setattr(settings, "raster_mask_read_enabled", True)
    monkeypatch.setattr(settings, "raster_mask_create_enabled", True)

    user, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    width, height = 10, 8
    project, tasks = await _seed_image_project_with_tasks(
        db_session,
        user.id,
        file_paths=["ds/parity.jpg"],
        dimensions=[(width, height)],
    )
    task = tasks[0]

    uncompressed_rle = _rect_rle(width, height, 1, 1, 4, 4)
    compressed_source_rle = _rect_rle(width, height, 5, 2, 9, 6)
    compressed_wire_rle = compress_coco_rle(compressed_source_rle)
    polygon_ring = [2, 2, 6, 2, 6, 6, 2, 6]
    polygon_rle = rasterize_coco_polygons([polygon_ring], width=width, height=height)
    for rle_obj in (uncompressed_rle, compressed_source_rle, polygon_rle):
        harness.keys.add(build_rle_reference(rle_obj)["object_key"])
    coco_payload = {
        "categories": [
            {"id": 1, "name": "car"},
            {"id": 2, "name": "person"},
        ],
        "images": [
            {
                "id": 1,
                "file_name": task.file_path,
                "width": width,
                "height": height,
            }
        ],
        "annotations": [
            {
                "id": 1,
                "image_id": 1,
                "category_id": 1,
                "segmentation": compressed_wire_rle,
                "score": 0.91,
            },
            {
                "id": 2,
                "image_id": 1,
                "category_id": 2,
                "segmentation": uncompressed_rle,
                "score": 0.82,
            },
            {
                "id": 3,
                "image_id": 1,
                "category_id": 1,
                "segmentation": [polygon_ring],
                "score": 0.73,
            },
            {
                "id": 4,
                "image_id": 1,
                "category_id": 2,
                "bbox": [1, 1, 4, 3],
                "score": 0.64,
            },
        ],
    }
    coco_bytes = json.dumps(coco_payload).encode("utf-8")
    staged = _stage_bytes(tmp_path, "parity.json", coco_bytes)
    coco_adapter = registry.get("coco")
    host, project_ctx = format_host(db_session, project)

    ann_batch = await coco_adapter.parse_import(
        host,
        project=project_ctx,
        staged=staged,
        options={},
        target="annotations",
    )
    pred_batch = await coco_adapter.parse_import(
        host,
        project=project_ctx,
        staged=staged,
        options={},
        target="predictions",
    )
    assert [r.shapes[0].geometry for r in ann_batch.records] == [
        r.shapes[0].geometry for r in pred_batch.records
    ]

    plan = await coco_adapter.preflight_import(
        host,
        project=project_ctx,
        staged=staged,
        mapping={},
        options={},
    )
    assert plan.loss_class == "lossless"
    exec_result = await coco_adapter.execute_import_item(
        host,
        project=project_ctx,
        staged=staged,
        plan=plan,
        item_index=0,
        operator_user_id=user.id,
        mapping={},
        options={},
    )
    assert exec_result["status"] == "committed"
    assert exec_result["imported"] == 3

    resp = await httpx_client.post(
        f"/api/v1/projects/{project.id}/predictions/import",
        params={"format": "coco"},
        files={"file": ("parity.json", io.BytesIO(coco_bytes), "application/json")},
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body == {"imported": 4, "skipped": 0, "errors": [], "dry_run": False}

    annotations = list(
        (
            await db_session.execute(
                select(Annotation).where(Annotation.task_id == task.id)
            )
        ).scalars()
    )
    predictions = list(
        (
            await db_session.execute(
                select(Prediction).where(Prediction.task_id == task.id)
            )
        ).scalars()
    )
    assert len(annotations) == 3
    assert len(predictions) == 4

    ann_by_source = {
        ann.attributes["_import_source_id"]: ann.geometry for ann in annotations
    }

    rle_preds = [
        pred.result[0]["geometry"]
        for pred in predictions
        if pred.result[0].get("type") == "raster_mask"
    ]
    assert len(rle_preds) == 2
    assert {geom["mask"]["sha256"]: geom for geom in rle_preds} == {
        ann_by_source["1"]["mask"]["sha256"]: ann_by_source["1"],
        ann_by_source["2"]["mask"]["sha256"]: ann_by_source["2"],
    }

    poly_pred = next(
        pred.result[0]
        for pred in predictions
        if pred.result[0].get("type") == "polygonlabels"
    )
    ring_px = [
        coord
        for x_pct, y_pct in poly_pred["value"]["points"]
        for coord in (x_pct / 100.0 * width, y_pct / 100.0 * height)
    ]
    rasterized_pred_poly = rasterize_coco_polygons(
        [ring_px], width=width, height=height
    )
    assert build_rle_reference(rasterized_pred_poly) == ann_by_source["3"]["mask"]

    bbox_pred = next(
        pred.result[0]
        for pred in predictions
        if pred.result[0].get("type") == "rectanglelabels"
    )
    assert bbox_pred["value"]["x"] == pytest.approx(10.0)
    assert bbox_pred["value"]["y"] == pytest.approx(12.5)
    assert bbox_pred["value"]["width"] == pytest.approx(40.0)
    assert bbox_pred["value"]["height"] == pytest.approx(37.5)


@pytest.mark.asyncio
@pytest.mark.parametrize("legacy", [True, False])
async def test_yolo_prediction_import_variants_fallback_ambiguity_dry_run_and_overwrite(
    db_session: AsyncSession,
    httpx_client,
    super_admin,
    legacy: bool,
) -> None:
    def params(variant: str):
        if legacy:
            return {"format": "yolo", "yolo_variant": variant}
        return {"format": f"yolo-{variant}"}

    user, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    project, tasks = await _seed_image_project_with_tasks(
        db_session,
        user.id,
        file_paths=[
            "ds/img_ok.jpg",
            "ds/no_dims.jpg",
            "ds/sub1/dup.jpg",
            "ds/sub2/dup.jpg",
        ],
        dimensions=[(200, 100), None, (200, 100), (200, 100)],
        classes=["car", "person"],
    )
    ok_task = tasks[0]

    db_session.add(
        Prediction(
            task_id=ok_task.id,
            project_id=project.id,
            tool_unit_id="bbox",
            source="ml_backend",
            result=[
                {
                    "type": "rectanglelabels",
                    "value": {
                        "x": 1.0,
                        "y": 1.0,
                        "width": 5.0,
                        "height": 5.0,
                        "rectanglelabels": ["car"],
                    },
                    "score": 0.5,
                }
            ],
        )
    )
    await db_session.flush()

    det_zip = _zip_bytes(
        {
            "labels/img_ok.txt": "0 0.5 0.5 0.2 0.2\n1 0.2 0.2 0.1 0.1\n",
            "labels/dup.txt": "0 0.5 0.5 0.2 0.2\n",
            "labels/empty.txt": "\n# only comment\n",
        }
    )

    dry = await httpx_client.post(
        f"/api/v1/projects/{project.id}/predictions/import",
        params={**params("det"), "dry_run": "true"},
        files={"file": ("det.zip", io.BytesIO(det_zip), "application/zip")},
        headers=headers,
    )
    assert dry.status_code == 200, dry.text
    dry_body = dry.json()
    assert dry_body["dry_run"] is True
    assert dry_body["imported"] == 1
    assert dry_body["skipped"] == 1
    assert "ambiguous" in dry_body["errors"][0]["reason"].lower()

    first = await httpx_client.post(
        f"/api/v1/projects/{project.id}/predictions/import",
        params=params("det"),
        data={"overwrite_existing": "false", "model_version": "yolo-v1"},
        files={"file": ("det.zip", io.BytesIO(det_zip), "application/zip")},
        headers=headers,
    )
    assert first.status_code == 200, first.text
    assert first.json()["imported"] == 1

    ext_rows = list(
        (
            await db_session.execute(
                select(Prediction).where(
                    Prediction.task_id == ok_task.id,
                    Prediction.source == "external_import",
                )
            )
        ).scalars()
    )
    assert len(ext_rows) == 1
    assert len(ext_rows[0].result) == 2
    assert ext_rows[0].model_version == "yolo-v1"

    overwrite_resp = await httpx_client.post(
        f"/api/v1/projects/{project.id}/predictions/import",
        params=params("det"),
        data={"overwrite_existing": "true", "model_version": "yolo-v2"},
        files={"file": ("det.zip", io.BytesIO(det_zip), "application/zip")},
        headers=headers,
    )
    assert overwrite_resp.status_code == 200, overwrite_resp.text
    all_rows = list(
        (
            await db_session.execute(
                select(Prediction).where(Prediction.task_id == ok_task.id)
            )
        ).scalars()
    )
    assert {row.source for row in all_rows} == {"ml_backend", "external_import"}
    ext_after = [row for row in all_rows if row.source == "external_import"]
    assert len(ext_after) == 1
    assert ext_after[0].model_version == "yolo-v2"

    seg_zip = _zip_bytes(
        {
            "classes.txt": "car\nperson\n",
            "labels/img_ok.txt": "0 0.1 0.1 0.5 0.1 0.5 0.5\n",
        }
    )
    seg_resp = await httpx_client.post(
        f"/api/v1/projects/{project.id}/predictions/import",
        params=params("seg"),
        data={"overwrite_existing": "true"},
        files={"file": ("seg.zip", io.BytesIO(seg_zip), "application/zip")},
        headers=headers,
    )
    assert seg_resp.status_code == 200, seg_resp.text
    assert seg_resp.json()["imported"] == 1
    seg_pred = (
        await db_session.execute(
            select(Prediction).where(
                Prediction.task_id == ok_task.id,
                Prediction.source == "external_import",
            )
        )
    ).scalar_one()
    assert seg_pred.result[0]["type"] == "polygonlabels"

    obb_rect_zip = _zip_bytes(
        {
            "classes.txt": "car\n",
            "labels/img_ok.txt": "0 0.25 0.25 0.75 0.25 0.75 0.75 0.25 0.75\n",
            "labels/no_dims.txt": "0 0.25 0.25 0.75 0.25 0.75 0.75 0.25 0.75\n",
        }
    )
    obb_resp = await httpx_client.post(
        f"/api/v1/projects/{project.id}/predictions/import",
        params=params("obb"),
        data={"overwrite_existing": "true"},
        files={"file": ("obb.zip", io.BytesIO(obb_rect_zip), "application/zip")},
        headers=headers,
    )
    assert obb_resp.status_code == 200, obb_resp.text
    obb_body = obb_resp.json()
    assert obb_body["imported"] == 1
    assert obb_body["skipped"] == 1
    assert "width/height required" in obb_body["errors"][0]["reason"]
    obb_pred = (
        await db_session.execute(
            select(Prediction).where(
                Prediction.task_id == ok_task.id,
                Prediction.source == "external_import",
            )
        )
    ).scalar_one()
    assert obb_pred.result[0]["type"] == "rectanglelabels"
    assert "rotation" in obb_pred.result[0]["value"]

    obb_non_rect_zip = _zip_bytes(
        {
            "classes.txt": "car\n",
            "labels/img_ok.txt": "0 0.1 0.1 0.8 0.1 0.6 0.7 0.2 0.5\n",
        }
    )
    non_rect_resp = await httpx_client.post(
        f"/api/v1/projects/{project.id}/predictions/import",
        params=params("obb"),
        data={"overwrite_existing": "true"},
        files={
            "file": ("obb_quad.zip", io.BytesIO(obb_non_rect_zip), "application/zip")
        },
        headers=headers,
    )
    assert non_rect_resp.status_code == 200, non_rect_resp.text
    non_rect_pred = (
        await db_session.execute(
            select(Prediction).where(
                Prediction.task_id == ok_task.id,
                Prediction.source == "external_import",
            )
        )
    ).scalar_one()
    assert non_rect_pred.result[0]["type"] == "polygonlabels"


@pytest.mark.asyncio
async def test_native_json_predictions_image_masks_mixed_units_and_video(
    consumer_mask_storage,
    harness,
    db_session: AsyncSession,
    httpx_client,
    super_admin,
    media_owner,
    monkeypatch,
) -> None:
    del consumer_mask_storage
    user, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    project, tasks = await _seed_image_project_with_tasks(
        db_session,
        user.id,
        file_paths=["ds/native.jpg"],
        dimensions=[(6, 4)],
    )
    task = tasks[0]

    rle = _rect_rle(6, 4, 1, 1, 4, 3)
    ref = build_rle_reference(rle)
    harness.keys.add(ref["object_key"])

    payload = {
        "schema_version": "2.0",
        "format": "yoao",
        "exported_from": {"platform": "yoao"},
        "mask_objects": {ref["sha256"]: rle},
        "tasks": [
            {
                "task_match": {"display_id": task.display_id},
                "media_type": "image",
                "predictions": [
                    {
                        "shapes": [
                            {
                                "geometry": {
                                    "type": "bbox",
                                    "x": 0.1,
                                    "y": 0.1,
                                    "w": 0.2,
                                    "h": 0.2,
                                },
                                "class_name": "car",
                                "confidence": 0.8,
                            },
                            {
                                "geometry": {
                                    "type": "bbox",
                                    "x": 0.4,
                                    "y": 0.4,
                                    "w": 0.2,
                                    "h": 0.2,
                                },
                                "class_name": "person",
                                "confidence": 0.7,
                            },
                        ],
                        "score": 0.75,
                    },
                    {
                        "shapes": [
                            {
                                "geometry": {
                                    "type": "bbox",
                                    "x": 0.1,
                                    "y": 0.1,
                                    "w": 0.2,
                                    "h": 0.2,
                                },
                                "class_name": "car",
                            },
                            {
                                "geometry": {
                                    "type": "polygon",
                                    "points": [[0.1, 0.1], [0.5, 0.1], [0.5, 0.5]],
                                },
                                "class_name": "car",
                            },
                        ],
                    },
                    {
                        "geometry": {"type": "raster_mask", "mask": ref},
                        "class_name": "car",
                        "confidence": 0.9,
                        "model_version": "explicit-v2",
                    },
                ],
            }
        ],
    }
    raw = json.dumps(payload).encode("utf-8")

    monkeypatch.setattr(settings, "raster_mask_read_enabled", True)
    monkeypatch.setattr(settings, "raster_mask_create_enabled", False)
    gate_off = await httpx_client.post(
        f"/api/v1/projects/{project.id}/predictions/import",
        params={"format": "native_json"},
        data={"model_version": "fallback-v1", "overwrite_existing": "true"},
        files={"file": ("native.json", io.BytesIO(raw), "application/json")},
        headers=headers,
    )
    assert gate_off.status_code == 200, gate_off.text
    gate_off_body = gate_off.json()
    assert gate_off_body["imported"] == 1
    assert gate_off_body["skipped"] == 2
    reasons = [err["reason"] for err in gate_off_body["errors"]]
    assert any("one tool unit" in reason for reason in reasons)
    assert any("disabled" in reason for reason in reasons)

    monkeypatch.setattr(settings, "raster_mask_create_enabled", True)
    gate_on = await httpx_client.post(
        f"/api/v1/projects/{project.id}/predictions/import",
        params={"format": "native_json"},
        data={"model_version": "fallback-v1", "overwrite_existing": "true"},
        files={"file": ("native.json", io.BytesIO(raw), "application/json")},
        headers=headers,
    )
    assert gate_on.status_code == 200, gate_on.text
    gate_on_body = gate_on.json()
    assert gate_on_body["imported"] == 2
    assert gate_on_body["skipped"] == 1

    preds = list(
        (
            await db_session.execute(
                select(Prediction).where(Prediction.task_id == task.id)
            )
        ).scalars()
    )
    by_unit = {pred.tool_unit_id: pred for pred in preds}
    assert set(by_unit) == {"bbox", "region"}
    assert by_unit["bbox"].model_version == "fallback-v1"
    assert len(by_unit["bbox"].result) == 2
    assert by_unit["region"].model_version == "explicit-v2"
    assert by_unit["region"].result[0]["geometry"] == {
        "type": "raster_mask",
        "mask": ref,
    }

    short = uuid.uuid4().hex[:6]
    video_dataset = Dataset(
        display_id=f"DS-VP-{short}",
        name=f"vid-{short}",
        data_type="video",
        created_by=user.id,
    )
    video_project = Project(
        id=uuid.uuid4(),
        display_id=f"P-VP-{short}",
        name=f"VideoPred {short}",
        type_key="video-track",
        type_label="视频跟踪",
        data_type="video",
        owner_id=user.id,
        status="in_progress",
        tool_bindings=build_tool_bindings(["car"]),
    )
    db_session.add_all([video_dataset, video_project])
    await db_session.flush()
    video_item = DatasetItem(
        dataset_id=video_dataset.id,
        file_name="clip.mp4",
        file_path=f"videos/{short}/clip.mp4",
        file_type="video",
        metadata_={
            "video": {
                "fps": 30,
                "frame_count": 20,
                "duration_ms": 667,
                "width": 640,
                "height": 360,
            }
        },
    )
    db_session.add(video_item)
    await db_session.flush()
    await media_owner.seed_video_item(video_item, user.id)
    video_task = Task(
        id=uuid.uuid4(),
        project_id=video_project.id,
        dataset_item_id=video_item.id,
        display_id=f"T-VP-{short}",
        file_name="clip.mp4",
        file_path=video_item.file_path,
        file_type="video",
        status="pending",
    )
    db_session.add(video_task)
    await db_session.flush()

    video_payload = {
        "schema_version": "2.0",
        "format": "yoao",
        "exported_from": {"platform": "yoao"},
        "tasks": [
            {
                "task_match": {"display_id": video_task.display_id},
                "media_type": "video",
                "predictions": [
                    {
                        "geometry": {
                            "type": "video_bbox",
                            "frame_index": 3,
                            "x": 0.1,
                            "y": 0.2,
                            "w": 0.3,
                            "h": 0.4,
                        },
                        "class_name": "car",
                        "confidence": 0.85,
                    },
                    {
                        "geometry": {
                            "type": "video_track_bbox",
                            "track_id": "trk-1",
                            "keyframes": [
                                {
                                    "frame_index": 1,
                                    "bbox": {"x": 0.1, "y": 0.1, "w": 0.2, "h": 0.2},
                                    "source": "manual",
                                },
                                {
                                    "frame_index": 5,
                                    "bbox": {"x": 0.2, "y": 0.2, "w": 0.2, "h": 0.2},
                                    "source": "manual",
                                },
                            ],
                            "outside": [{"from": 6, "to": 10, "source": "manual"}],
                        },
                        "class_name": "car",
                        "confidence": 0.9,
                    },
                    {
                        "geometry": {
                            "type": "video_bbox",
                            "frame_index": 25,
                            "x": 0.1,
                            "y": 0.2,
                            "w": 0.3,
                            "h": 0.4,
                        },
                        "class_name": "car",
                    },
                ],
            }
        ],
    }
    video_resp = await httpx_client.post(
        f"/api/v1/projects/{video_project.id}/predictions/import",
        params={"format": "native_json"},
        files={
            "file": (
                "video.json",
                io.BytesIO(json.dumps(video_payload).encode()),
                "application/json",
            )
        },
        headers=headers,
    )
    assert video_resp.status_code == 200, video_resp.text
    video_body = video_resp.json()
    assert video_body["imported"] == 2
    assert video_body["skipped"] == 1
    assert "frame_count 20" in video_body["errors"][0]["reason"]

    video_preds = list(
        (
            await db_session.execute(
                select(Prediction).where(Prediction.task_id == video_task.id)
            )
        ).scalars()
    )
    track_pred = next(
        pred for pred in video_preds if pred.result[0]["type"] == "video_track_bbox"
    )
    track_geom = track_pred.result[0]["geometry"]
    assert all(kf["source"] == "prediction" for kf in track_geom["keyframes"])
    assert track_geom["outside"][0]["source"] == "prediction"


@pytest.mark.asyncio
async def test_prediction_import_endpoint_rejects_unsupported_formats_and_media_mismatch(
    db_session: AsyncSession,
    httpx_client,
    super_admin,
) -> None:
    user, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    image_project, _ = await _seed_image_project_with_tasks(
        db_session, user.id, file_paths=["ds/a.jpg"]
    )
    short = uuid.uuid4().hex[:6]
    video_project = Project(
        id=uuid.uuid4(),
        display_id=f"P-VM-{short}",
        name=f"VideoMismatch {short}",
        type_key="video-track",
        type_label="视频跟踪",
        data_type="video",
        owner_id=user.id,
        status="in_progress",
        tool_bindings=build_tool_bindings(["car"]),
    )
    db_session.add(video_project)
    await db_session.flush()

    for bad_format in ("voc", "yolo-frames-det", "yolo-frames-seg", "unknown_fmt"):
        resp = await httpx_client.post(
            f"/api/v1/projects/{image_project.id}/predictions/import",
            params={"format": bad_format},
            files={"file": ("x.json", io.BytesIO(b"{}"), "application/json")},
            headers=headers,
        )
        assert resp.status_code == 422, f"{bad_format}: {resp.text}"

    for image_only_format in ("coco", "yolo", "yolo-det", "yolo-obb", "yolo-seg"):
        resp = await httpx_client.post(
            f"/api/v1/projects/{video_project.id}/predictions/import",
            params={"format": image_only_format},
            files={"file": ("x.json", io.BytesIO(b"{}"), "application/json")},
            headers=headers,
        )
        assert resp.status_code == 422, f"{image_only_format}: {resp.text}"


def test_seed_coco8_module_imports_cleanly() -> None:
    import scripts.seed_coco8 as seed_coco8

    assert callable(seed_coco8.seed_coco8)
    assert callable(seed_coco8._build_yolo_zip)
    assert isinstance(seed_coco8.COCO_NAMES, tuple)
    assert len(seed_coco8.COCO_NAMES) == 80


def test_pycocotools_mask_encoding_round_trip_matches_coco_parser() -> None:
    dense = np.zeros((4, 6), dtype=np.uint8, order="F")
    dense[1:3, 2:5] = 1
    encoded = coco_mask.encode(dense)
    encoded["counts"] = encoded["counts"].decode("ascii")
    parsed = parse_coco_rle(encoded, image_width=6, image_height=4)
    assert parsed == _rect_rle(6, 4, 2, 1, 5, 3)


@pytest.mark.asyncio
async def test_yolo_obb_mixed_rect_and_non_rect_rows_import_as_separate_units(
    db_session: AsyncSession,
    httpx_client,
    super_admin,
    tmp_path: Path,
) -> None:
    user, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    project, tasks = await _seed_image_project_with_tasks(
        db_session,
        user.id,
        file_paths=["ds/mixed_obb.jpg"],
        dimensions=[(200, 100)],
        classes=["car", "person"],
    )
    task = tasks[0]

    mixed_txt = (
        "0 0.20 0.20 0.40 0.20 0.40 0.40 0.20 0.40\n"
        "1 0.10 0.10 0.80 0.10 0.60 0.70 0.20 0.50\n"
        "1 0.50 0.50 0.80 0.50 0.80 0.80 0.50 0.80\n"
    )
    mixed_zip = _zip_bytes(
        {
            "classes.txt": "car\nperson\n",
            "labels/mixed_obb.txt": mixed_txt,
        }
    )

    host, project_ctx = format_host(db_session, project)
    staged = _stage_bytes(tmp_path, "mixed_obb.zip", mixed_zip)
    batch = await registry.get("yolo").parse_import(
        host,
        project=project_ctx,
        staged=staged,
        options={"yolo_variant": "obb"},
        target="predictions",
    )
    assert batch.skipped == 0
    assert batch.errors == ()
    assert len(batch.records) == 2
    assert [shape.geometry["type"] for shape in batch.records[0].shapes] == [
        "rotated_bbox",
        "rotated_bbox",
    ]
    assert [shape.geometry["type"] for shape in batch.records[1].shapes] == ["polygon"]

    resp = await httpx_client.post(
        f"/api/v1/projects/{project.id}/predictions/import",
        params={"format": "yolo", "yolo_variant": "obb"},
        data={"overwrite_existing": "true"},
        files={"file": ("mixed_obb.zip", io.BytesIO(mixed_zip), "application/zip")},
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"imported": 2, "skipped": 0, "errors": [], "dry_run": False}

    preds = list(
        (
            await db_session.execute(
                select(Prediction).where(
                    Prediction.task_id == task.id,
                    Prediction.source == "external_import",
                )
            )
        ).scalars()
    )
    by_unit = {pred.tool_unit_id: pred for pred in preds}
    assert set(by_unit) == {"rotated_bbox", "region"}
    assert len(by_unit["rotated_bbox"].result) == 2
    assert all(
        item["type"] == "rectanglelabels" and "rotation" in item["value"]
        for item in by_unit["rotated_bbox"].result
    )
    assert len(by_unit["region"].result) == 1
    assert by_unit["region"].result[0]["type"] == "polygonlabels"


@pytest.mark.asyncio
async def test_coco_unhashable_file_name_handled_leniently_without_500(
    db_session: AsyncSession,
    httpx_client,
    super_admin,
) -> None:
    user, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    project, tasks = await _seed_image_project_with_tasks(
        db_session,
        user.id,
        file_paths=["ds/valid.jpg"],
        dimensions=[(100, 100)],
        classes=["car"],
    )
    valid_task = tasks[0]

    payload = {
        "categories": [{"id": 1, "name": "car"}],
        "images": [
            {"id": 1, "file_name": ["a.jpg"], "width": 100, "height": 100},
            {"id": 2, "file_name": {"nested": "b.jpg"}, "width": 100, "height": 100},
            {"id": 3, "file_name": valid_task.file_path, "width": 100, "height": 100},
        ],
        "annotations": [
            {"id": 1, "image_id": 1, "category_id": 1, "bbox": [10, 10, 20, 20]},
            {"id": 2, "image_id": 2, "category_id": 1, "bbox": [10, 10, 20, 20]},
            {"id": 3, "image_id": 3, "category_id": 1, "bbox": [10, 10, 20, 20]},
        ],
    }
    resp = await httpx_client.post(
        f"/api/v1/projects/{project.id}/predictions/import",
        params={"format": "coco"},
        files={
            "file": (
                "malformed_fname.json",
                io.BytesIO(json.dumps(payload).encode("utf-8")),
                "application/json",
            )
        },
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["imported"] == 1
    assert body["skipped"] == 2
    assert len(body["errors"]) == 2
    assert all(err["task_match"] == {"file_path": ""} for err in body["errors"])


@pytest.mark.asyncio
async def test_yolo_archive_ignores_macosx_classes_and_yaml_metadata(
    tmp_path: Path,
) -> None:
    task = ResolvedTaskInfo(
        task_id=uuid.uuid4(),
        display_id="T-MAC-1",
        file_path="ds/img_0.jpg",
        width=200,
        height=100,
        file_type="image",
    )
    host = _StubFormatHost(by_stem={"img_0": (task, None)})
    project = FormatProjectContext(
        project_id=uuid.uuid4(),
        data_type="image",
        project_classes=("car", "person"),
    )
    adapter = registry.get("yolo")

    classes_zip = _stage_bytes(
        tmp_path,
        "macosx_classes.zip",
        _zip_bytes(
            {
                "__MACOSX/classes.txt": "bogus_mac_class\n",
                "__MACOSX/._classes.txt": "bogus_dot_class\n",
                "classes.txt": "car\nperson\n",
                "labels/img_0.txt": "0 0.5 0.5 0.2 0.2\n",
            }
        ),
    )
    classes_batch = await adapter.parse_import(
        host,
        project=project,
        staged=classes_zip,
        options={"yolo_variant": "det"},
        target="predictions",
    )
    assert classes_batch.skipped == 0
    assert len(classes_batch.records) == 1
    assert classes_batch.records[0].shapes[0].class_name == "car"

    yaml_zip = _stage_bytes(
        tmp_path,
        "macosx_yaml.zip",
        _zip_bytes(
            {
                "__MACOSX/data.yaml": "names:\n  0: bogus_mac_class\n",
                "data.yaml": "names:\n  0: person\n",
                "labels/img_0.txt": "0 0.5 0.5 0.2 0.2\n",
            }
        ),
    )
    yaml_batch = await adapter.parse_import(
        host,
        project=project,
        staged=yaml_zip,
        options={"yolo_variant": "det"},
        target="predictions",
    )
    assert yaml_batch.skipped == 0
    assert len(yaml_batch.records) == 1
    assert yaml_batch.records[0].shapes[0].class_name == "person"


@pytest.mark.asyncio
async def test_native_json_slices_mask_objects_per_record_and_imports_video_track_mask(
    consumer_mask_storage,
    harness,
    db_session: AsyncSession,
    httpx_client,
    super_admin,
    media_owner,
    monkeypatch,
    tmp_path: Path,
) -> None:
    del consumer_mask_storage
    monkeypatch.setattr(settings, "raster_mask_read_enabled", True)
    monkeypatch.setattr(settings, "raster_mask_create_enabled", True)

    rle_a = _rect_rle(6, 4, 0, 0, 2, 2)
    rle_b = _rect_rle(6, 4, 3, 1, 5, 3)
    rle_unused = _rect_rle(6, 4, 1, 2, 4, 4)
    ref_a = build_rle_reference(rle_a)
    ref_b = build_rle_reference(rle_b)
    ref_unused = build_rle_reference(rle_unused)

    img_task_info = ResolvedTaskInfo(
        task_id=uuid.uuid4(),
        display_id="T-SLICE-IMG",
        file_path="ds/slice.jpg",
        width=6,
        height=4,
        file_type="image",
    )
    vid_task_info = ResolvedTaskInfo(
        task_id=uuid.uuid4(),
        display_id="T-SLICE-VID",
        file_path="videos/slice.mp4",
        width=6,
        height=4,
        file_type="video",
    )
    stub_host = _StubFormatHost(
        by_display={
            img_task_info.display_id: img_task_info,
            vid_task_info.display_id: vid_task_info,
        },
        video_frame_counts={vid_task_info.task_id: 10},
    )
    envelope_payload = {
        "schema_version": "2.0",
        "format": "yoao",
        "exported_from": {"platform": "yoao"},
        "mask_objects": {
            ref_a["sha256"]: rle_a,
            ref_b["sha256"]: rle_b,
            ref_unused["sha256"]: rle_unused,
        },
        "tasks": [
            {
                "task_match": {"display_id": img_task_info.display_id},
                "media_type": "image",
                "predictions": [
                    {
                        "geometry": {
                            "type": "bbox",
                            "x": 0.1,
                            "y": 0.1,
                            "w": 0.2,
                            "h": 0.2,
                        },
                        "class_name": "car",
                    },
                    {
                        "geometry": {"type": "raster_mask", "mask": ref_a},
                        "class_name": "car",
                    },
                    {
                        "geometry": {"type": "raster_mask", "mask": ref_b},
                        "class_name": "person",
                    },
                ],
            },
            {
                "task_match": {"display_id": vid_task_info.display_id},
                "media_type": "video",
                "predictions": [
                    {
                        "geometry": {
                            "type": "video_track_mask",
                            "track_id": "vtm-1",
                            "keyframes": [
                                {"frame_index": 0, "mask": ref_a, "source": "manual"},
                                {"frame_index": 4, "mask": ref_b, "source": "manual"},
                            ],
                        },
                        "class_name": "car",
                    }
                ],
            },
        ],
    }
    staged = _stage_bytes(
        tmp_path,
        "slice_masks.json",
        json.dumps(envelope_payload).encode("utf-8"),
    )
    batch = await registry.get("native_json").parse_import(
        stub_host,
        project=FormatProjectContext(
            project_id=uuid.uuid4(),
            data_type="image",
            project_classes=("car", "person"),
        ),
        staged=staged,
        options={},
        target="predictions",
    )
    assert batch.skipped == 0
    assert len(batch.records) == 4
    assert dict(batch.records[0].mask_objects) == {}
    assert set(batch.records[1].mask_objects) == {ref_a["sha256"]}
    assert set(batch.records[2].mask_objects) == {ref_b["sha256"]}
    assert set(batch.records[3].mask_objects) == {ref_a["sha256"], ref_b["sha256"]}

    user, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    short = uuid.uuid4().hex[:6]
    video_dataset = Dataset(
        display_id=f"DS-VTM-{short}",
        name=f"vtm-{short}",
        data_type="video",
        created_by=user.id,
    )
    video_project = Project(
        id=uuid.uuid4(),
        display_id=f"P-VTM-{short}",
        name=f"VideoMaskPred {short}",
        type_key="video-seg",
        type_label="视频分割",
        data_type="video",
        owner_id=user.id,
        status="in_progress",
        raster_mask_native_editing_enabled=True,
        tool_bindings=build_tool_bindings(["car"], unit="region"),
    )
    db_session.add_all([video_dataset, video_project])
    await db_session.flush()
    video_item = DatasetItem(
        dataset_id=video_dataset.id,
        file_name="mask_clip.mp4",
        file_path=f"videos/{short}/mask_clip.mp4",
        file_type="video",
        width=6,
        height=4,
        metadata_={
            "video": {
                "fps": 30,
                "frame_count": 10,
                "duration_ms": 333,
                "width": 6,
                "height": 4,
            }
        },
    )
    db_session.add(video_item)
    await db_session.flush()
    await media_owner.seed_video_item(video_item, user.id)
    video_task = Task(
        id=uuid.uuid4(),
        project_id=video_project.id,
        dataset_item_id=video_item.id,
        display_id=f"T-VTM-{short}",
        file_name="mask_clip.mp4",
        file_path=video_item.file_path,
        file_type="video",
        status="pending",
    )
    db_session.add(video_task)
    await db_session.flush()

    harness.keys.update({ref_a["object_key"], ref_b["object_key"]})
    video_mask_payload = {
        "schema_version": "2.0",
        "format": "yoao",
        "exported_from": {"platform": "yoao"},
        "mask_objects": {
            ref_a["sha256"]: rle_a,
            ref_b["sha256"]: rle_b,
            ref_unused["sha256"]: rle_unused,
        },
        "tasks": [
            {
                "task_match": {"display_id": video_task.display_id},
                "media_type": "video",
                "predictions": [
                    {
                        "geometry": {
                            "type": "video_track_mask",
                            "track_id": "vtm-1",
                            "keyframes": [
                                {"frame_index": 0, "mask": ref_a, "source": "manual"},
                                {"frame_index": 4, "mask": ref_b, "source": "manual"},
                            ],
                            "outside": [{"from": 5, "to": 9, "source": "manual"}],
                        },
                        "class_name": "car",
                        "confidence": 0.92,
                    }
                ],
            }
        ],
    }
    resp = await httpx_client.post(
        f"/api/v1/projects/{video_project.id}/predictions/import",
        params={"format": "native_json"},
        files={
            "file": (
                "video_mask.json",
                io.BytesIO(json.dumps(video_mask_payload).encode("utf-8")),
                "application/json",
            )
        },
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"imported": 1, "skipped": 0, "errors": [], "dry_run": False}

    pred = (
        await db_session.execute(
            select(Prediction).where(Prediction.task_id == video_task.id)
        )
    ).scalar_one()
    assert pred.tool_unit_id == "region"
    assert pred.result[0]["type"] == "video_track_mask"
    geom = pred.result[0]["geometry"]
    assert all(kf["source"] == "prediction" for kf in geom["keyframes"])
    assert geom["outside"][0]["source"] == "prediction"
    assert {kf["mask"]["sha256"] for kf in geom["keyframes"]} == {
        ref_a["sha256"],
        ref_b["sha256"],
    }
    assert len(harness.blobs.puts) == 2


@pytest.mark.asyncio
async def test_coco_duplicate_rle_deduplicates_storage_across_annotations(
    consumer_mask_storage,
    harness,
    db_session: AsyncSession,
    httpx_client,
    super_admin,
    monkeypatch,
) -> None:
    del consumer_mask_storage
    monkeypatch.setattr(settings, "raster_mask_read_enabled", True)
    monkeypatch.setattr(settings, "raster_mask_create_enabled", True)

    user, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    width, height = 10, 8
    project, tasks = await _seed_image_project_with_tasks(
        db_session,
        user.id,
        file_paths=["ds/dup_rle.jpg"],
        dimensions=[(width, height)],
    )
    task = tasks[0]

    canonical_rle = _rect_rle(width, height, 2, 2, 6, 5)
    compressed_rle = compress_coco_rle(canonical_rle)
    ref = build_rle_reference(canonical_rle)
    harness.keys.add(ref["object_key"])

    store_calls = 0
    real_store_coco_rle = raster_mask_storage.store_coco_rle

    async def counting_store_coco_rle(rle, **kwargs):
        nonlocal store_calls
        store_calls += 1
        return await real_store_coco_rle(rle, **kwargs)

    monkeypatch.setattr(raster_mask_storage, "store_coco_rle", counting_store_coco_rle)

    payload = {
        "categories": [{"id": 1, "name": "car"}, {"id": 2, "name": "person"}],
        "images": [
            {"id": 1, "file_name": task.file_path, "width": width, "height": height}
        ],
        "annotations": [
            {
                "id": 1,
                "image_id": 1,
                "category_id": 1,
                "segmentation": canonical_rle,
                "score": 0.9,
            },
            {
                "id": 2,
                "image_id": 1,
                "category_id": 2,
                "segmentation": compressed_rle,
                "score": 0.8,
            },
        ],
    }
    resp = await httpx_client.post(
        f"/api/v1/projects/{project.id}/predictions/import",
        params={"format": "coco"},
        files={
            "file": (
                "dup_rle.json",
                io.BytesIO(json.dumps(payload).encode("utf-8")),
                "application/json",
            )
        },
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"imported": 2, "skipped": 0, "errors": [], "dry_run": False}
    assert store_calls == 1
    assert len(harness.blobs.puts) == 1

    preds = list(
        (
            await db_session.execute(
                select(Prediction).where(Prediction.task_id == task.id)
            )
        ).scalars()
    )
    assert len(preds) == 2
    assert {pred.result[0]["geometry"]["mask"]["sha256"] for pred in preds} == {
        ref["sha256"]
    }


@pytest.mark.asyncio
async def test_multi_file_prediction_import_purges_once_and_handles_invalid_files(
    db_session: AsyncSession,
    httpx_client,
    super_admin,
) -> None:
    user, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    project, tasks = await _seed_image_project_with_tasks(
        db_session,
        user.id,
        file_paths=["ds/multi.jpg"],
        dimensions=[(100, 100)],
        classes=["car", "person"],
    )
    task = tasks[0]

    db_session.add_all(
        [
            Prediction(
                task_id=task.id,
                project_id=project.id,
                tool_unit_id="bbox",
                source="external_import",
                model_version="stale-ext",
                result=[
                    {
                        "type": "rectanglelabels",
                        "value": {
                            "x": 1.0,
                            "y": 1.0,
                            "width": 5.0,
                            "height": 5.0,
                            "rectanglelabels": ["car"],
                        },
                        "score": 0.5,
                    }
                ],
            ),
            Prediction(
                task_id=task.id,
                project_id=project.id,
                tool_unit_id="bbox",
                source="ml_backend",
                model_version="keep-ml",
                result=[
                    {
                        "type": "rectanglelabels",
                        "value": {
                            "x": 2.0,
                            "y": 2.0,
                            "width": 5.0,
                            "height": 5.0,
                            "rectanglelabels": ["car"],
                        },
                        "score": 0.6,
                    }
                ],
            ),
        ]
    )
    await db_session.flush()

    def _coco_bytes(ann_id: int, category_id: int, x: int) -> bytes:
        return json.dumps(
            {
                "categories": [
                    {"id": 1, "name": "car"},
                    {"id": 2, "name": "person"},
                ],
                "images": [
                    {"id": 1, "file_name": task.file_path, "width": 100, "height": 100}
                ],
                "annotations": [
                    {
                        "id": ann_id,
                        "image_id": 1,
                        "category_id": category_id,
                        "bbox": [x, 10, 20, 20],
                        "score": 0.9,
                    }
                ],
            }
        ).encode("utf-8")

    two_valid = await httpx_client.post(
        f"/api/v1/projects/{project.id}/predictions/import",
        params={"format": "coco"},
        data={"overwrite_existing": "true", "model_version": "multi-v1"},
        files=[
            (
                "file",
                ("part1.json", io.BytesIO(_coco_bytes(1, 1, 10)), "application/json"),
            ),
            (
                "file",
                ("part2.json", io.BytesIO(_coco_bytes(2, 2, 40)), "application/json"),
            ),
        ],
        headers=headers,
    )
    assert two_valid.status_code == 200, two_valid.text
    assert two_valid.json() == {
        "imported": 2,
        "skipped": 0,
        "errors": [],
        "dry_run": False,
    }

    rows = list(
        (
            await db_session.execute(
                select(Prediction).where(Prediction.task_id == task.id)
            )
        ).scalars()
    )
    ext_rows = [row for row in rows if row.source == "external_import"]
    ml_rows = [row for row in rows if row.source == "ml_backend"]
    assert len(ml_rows) == 1
    assert len(ext_rows) == 2
    assert {row.model_version for row in ext_rows} == {"multi-v1"}

    mixed_valid_invalid = await httpx_client.post(
        f"/api/v1/projects/{project.id}/predictions/import",
        params={"format": "coco"},
        data={"overwrite_existing": "false"},
        files=[
            (
                "file",
                ("good.json", io.BytesIO(_coco_bytes(3, 1, 20)), "application/json"),
            ),
            (
                "file",
                ("broken.json", io.BytesIO(b"{not valid json"), "application/json"),
            ),
        ],
        headers=headers,
    )
    assert mixed_valid_invalid.status_code == 200, mixed_valid_invalid.text
    mixed_body = mixed_valid_invalid.json()
    assert mixed_body["imported"] == 1
    assert mixed_body["skipped"] == 1
    assert len(mixed_body["errors"]) == 1
    assert mixed_body["errors"][0]["task_match"] == {"file_name": "broken.json"}

    single_invalid = await httpx_client.post(
        f"/api/v1/projects/{project.id}/predictions/import",
        params={"format": "coco"},
        files={
            "file": ("broken.json", io.BytesIO(b"{not valid json"), "application/json")
        },
        headers=headers,
    )
    assert single_invalid.status_code == 422, single_invalid.text


@pytest.mark.asyncio
async def test_active_remote_plugin_rejected_with_422_without_encryption_key(
    db_session: AsyncSession,
    httpx_client,
    super_admin,
    monkeypatch,
) -> None:
    user, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    project, _ = await _seed_image_project_with_tasks(
        db_session,
        user.id,
        file_paths=["ds/plugin.jpg"],
    )
    plugin_id = f"remote-pred-reject-{uuid.uuid4().hex[:6]}"
    await FormatAdapterStorePostgresData(db_session).register_plugin(
        {
            "format_id": plugin_id,
            "display_name": "Remote Plugin",
            "description": "Annotations-only remote adapter",
            "homepage": None,
            "source_tier": "third_party",
            "mode": "direct",
            "status": "active",
            "endpoint_url": f"http://{plugin_id}.test",
            "auth_token_ciphertext": "invalid-ciphertext",
            "auth_token_sha256": "a" * 64,
            "protocol_version": "yoao-format-adapter/v1",
            "adapter_version": "1.0.0",
            "manifest_version": "1",
            "media_types": ["image"],
            "capabilities": ["import", "export"],
            "option_schema": {},
            "manifest": None,
        }
    )
    await db_session.flush()

    monkeypatch.setattr(settings, "format_adapter_encryption_key", "")
    monkeypatch.setattr(settings, "format_adapter_encryption_key_file", "")

    with pytest.raises(ValueError, match="format_import_target_unsupported"):
        await resolve_format_adapter(db_session, plugin_id, target="predictions")

    resp = await httpx_client.post(
        f"/api/v1/projects/{project.id}/predictions/import",
        params={"format": plugin_id},
        files={"file": ("x.json", io.BytesIO(b"{}"), "application/json")},
        headers=headers,
    )
    assert resp.status_code == 422, resp.text


@pytest.mark.asyncio
async def test_import_predictions_checks_authority_before_parsing(
    db_session: AsyncSession,
    super_admin,
    monkeypatch,
) -> None:
    user, _ = super_admin
    project, _ = await _seed_image_project_with_tasks(
        db_session,
        user.id,
        file_paths=["ds/auth.jpg"],
    )

    coco_adapter = registry.get("coco")
    parse_called = False

    async def fail_if_called(*_args, **_kwargs):
        nonlocal parse_called
        parse_called = True
        raise AssertionError("parse_import must not run before authority check")

    monkeypatch.setattr(coco_adapter, "parse_import", fail_if_called)

    with pytest.raises(HTTPException) as exc_info:
        await run_prediction_import(
            db_session,
            project.id,
            b"{invalid json that would fail parse_import}",
            format_id="coco",
            filename="auth.json",
            actor_id=None,
            job_id=None,
            dry_run=False,
        )
    assert exc_info.value.status_code == 401
    assert parse_called is False


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("format_id", "line", "prediction_kind", "annotation_kind"),
    [
        ("yolo-det", "0 0.5 0.5 0.4 0.2", "bbox", "bbox"),
        (
            "yolo-obb",
            "0 0.1 0.1 0.3 0.1 0.3 0.4 0.1 0.4",
            "rotated_bbox",
            "rotated_bbox",
        ),
        ("yolo-seg", "0 0.1 0.1 0.5 0.1 0.5 0.5", "polygon", "raster_mask"),
    ],
)
async def test_yolo_variant_prediction_and_annotation_round_trip(
    tmp_path: Path,
    format_id: str,
    line: str,
    prediction_kind: str,
    annotation_kind: str,
) -> None:
    task = ResolvedTaskInfo(uuid.uuid4(), "T1", "img.jpg", 200, 100)
    project = FormatProjectContext(uuid.uuid4(), "image", project_classes=("car",))
    staged = _stage_bytes(
        tmp_path,
        "labels.zip",
        _zip_bytes({"labels/img.txt": line, "classes.txt": "car"}),
    )
    adapter = registry.get(format_id)
    committed = []

    class Host(_StubFormatHost):
        async def commit_native_json(self, content, **kwargs):
            committed.extend(json.loads(content)["tasks"][0]["annotations"])
            return FormatImportCommitResult(imported=1, skipped=0)

    host = Host(by_stem={"img": (task, None)})
    batch = await adapter.parse_import(
        host, project=project, staged=staged, options={}, target="predictions"
    )
    assert not batch.errors
    assert batch.records[0].shapes[0].geometry["type"] == prediction_kind
    params = dict(
        project=project, staged=staged, options={}, mapping={"car": "vehicle"}
    )
    plan = await adapter.preflight_import(host, **params)
    assert plan.estimated_objects == 1
    assert plan.loss_class == ("lossy" if format_id == "yolo-seg" else "lossless")
    await adapter.execute_import_item(
        host, **params, plan=plan, item_index=0, operator_user_id=uuid.uuid4()
    )
    assert committed[0]["geometry"]["type"] == annotation_kind
    assert committed[0]["class_name"] == "vehicle"
    assert committed[0]["tool_unit_id"] == (
        "region" if annotation_kind == "raster_mask" else annotation_kind
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("format_id", "unit", "line"),
    [
        ("yolo-det", "bbox", "0 0.5 0.5 0.4 0.2"),
        ("yolo-obb", "rotated_bbox", "0 0.1 0.1 0.3 0.1 0.3 0.4 0.1 0.4"),
    ],
)
async def test_yolo_box_annotation_persistence(
    tmp_path, db_session, super_admin, format_id, unit, line
):
    user, _ = super_admin
    project, tasks = await _seed_image_project_with_tasks(
        db_session, user.id, file_paths=["ds/img.jpg"]
    )
    project.tool_bindings = build_tool_bindings(["vehicle"], unit=unit)
    await db_session.flush()
    host, context = format_host(db_session, project)
    staged = _stage_bytes(
        tmp_path,
        "labels.zip",
        _zip_bytes({"labels/img.txt": line, "classes.txt": "car"}),
    )
    adapter = registry.get(format_id)
    args = dict(project=context, staged=staged, options={}, mapping={"car": "vehicle"})
    plan = await adapter.preflight_import(host, **args)
    assert plan.loss_class == "lossless", plan
    await adapter.execute_import_item(
        host, **args, plan=plan, item_index=0, operator_user_id=user.id
    )
    annotation = await db_session.scalar(
        select(Annotation).where(Annotation.task_id == tasks[0].id)
    )
    assert annotation.class_name == "vehicle"
    assert annotation.tool_unit_id == annotation.geometry["type"] == unit
