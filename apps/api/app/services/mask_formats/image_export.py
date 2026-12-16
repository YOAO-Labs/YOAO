"""Pure image format export renderers operating solely on FormatExportHost contracts."""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Awaitable, Callable, Mapping, Sequence
from typing import Any
from xml.etree.ElementTree import Element, SubElement, tostring

from app.services.mask_formats.contracts import (
    ExportAnnotationRecord,
    ExportArchiveSink,
    ExportFileEntry,
    ExportImageTask,
    ExportRenderContext,
    ExportRenderer,
    FormatExportHost,
)
from app.services.mask_formats.image_codecs import (
    binary_png_bytes,
    compose_indexed_mask,
    encode_label_studio_mask,
    indexed_png_bytes,
    mask_to_yolo_polygons,
)
from app.utils.raster_mask_rle import decode_coco_rle, validate_coco_rle

MAX_RETAINED_IMAGE_MASK_RUNS = 4_000_000

RleLoader = Callable[[Mapping[str, Any]], Awaitable[dict[str, Any]]]


def build_data_yaml(classes: Sequence[str]) -> str:
    """YOLO dataset entry point pairing labels/ with fetch_images.py output."""
    names = "\n".join(f"  {i}: {name}" for i, name in enumerate(classes))
    return (
        "# YOLO 数据集入口（由 YOAO 导出）\n"
        "# images/ 由 fetch_images.py 按 images_manifest.json 回源；labels/ 已在包内。\n"
        "path: .\n"
        "train: images\n"
        "val: images\n"
        f"nc: {len(classes)}\n"
        "names:\n"
        f"{names}\n"
    )


def _bbox_geometry(geometry: Mapping[str, Any] | None) -> Mapping[str, Any] | None:
    g = geometry or {}
    if g.get("type") not in {"bbox", None}:
        return None
    if not all(key in g for key in ("x", "y", "w", "h")):
        return None
    return g


def _rotated_corners_norm(g: Mapping[str, Any], w: int, h: int) -> list[float]:
    cxp, cyp = g["cx"] * w, g["cy"] * h
    bw, bh = g["w"] * w, g["h"] * h
    rad = math.radians(g.get("angle", 0) or 0)
    cos, sin = math.cos(rad), math.sin(rad)
    out: list[float] = []
    for dx, dy in (
        (-bw / 2, -bh / 2),
        (bw / 2, -bh / 2),
        (bw / 2, bh / 2),
        (-bw / 2, bh / 2),
    ):
        rx = dx * cos - dy * sin
        ry = dx * sin + dy * cos
        out.extend([(cxp + rx) / w, (cyp + ry) / h])
    return out


def _yolo_det_lines(
    annotations: Sequence[ExportAnnotationRecord],
    cat_map: Mapping[str, int],
    *,
    include_attributes: bool,
) -> tuple[list[str], list[dict[str, Any]]]:
    lines: list[str] = []
    attrs_per_line: list[dict[str, Any]] = []
    for ann in annotations:
        g = _bbox_geometry(ann.geometry)
        if g is None:
            continue
        cx = g["x"] + g["w"] / 2
        cy = g["y"] + g["h"] / 2
        cid = cat_map.get(ann.class_name, 0)
        lines.append(f"{cid} {cx:.6f} {cy:.6f} {g['w']:.6f} {g['h']:.6f}")
        if include_attributes:
            attrs_per_line.append(dict(ann.attributes or {}))
    return lines, attrs_per_line


def _yolo_obb_lines(
    annotations: Sequence[ExportAnnotationRecord],
    cat_map: Mapping[str, int],
    *,
    img_w: int,
    img_h: int,
    include_attributes: bool,
) -> tuple[list[str], list[dict[str, Any]]]:
    lines: list[str] = []
    attrs_per_line: list[dict[str, Any]] = []
    for ann in annotations:
        g = ann.geometry or {}
        if g.get("type") != "rotated_bbox":
            continue
        cid = cat_map.get(ann.class_name, 0)
        corners = _rotated_corners_norm(g, img_w, img_h)
        lines.append(f"{cid} " + " ".join(f"{c:.6f}" for c in corners))
        if include_attributes:
            attrs_per_line.append(dict(ann.attributes or {}))
    return lines, attrs_per_line


async def yolo_seg_lines_with_masks(
    annotations: Sequence[ExportAnnotationRecord],
    class_map: Mapping[str, int],
    *,
    include_attributes: bool,
    load_rle: RleLoader,
) -> tuple[list[str], list[dict[str, Any]]]:
    lines: list[str] = []
    attributes: list[dict[str, Any]] = []
    for annotation in annotations:
        geometry = annotation.geometry or {}
        if geometry.get("type") == "raster_mask":
            rle = await load_rle(geometry.get("mask") or {})
            rings = mask_to_yolo_polygons(rle)
        elif geometry.get("type") == "polygon":
            rings = [geometry.get("points") or []]
        elif geometry.get("type") == "multi_polygon":
            rings = [
                polygon.get("points") or []
                for polygon in geometry.get("polygons") or []
                if isinstance(polygon, dict)
            ]
        else:
            continue
        class_id = class_map.get(annotation.class_name, 0)
        for ring in rings:
            if len(ring) < 3:
                continue
            values = " ".join(
                f"{float(value):.6f}" for point in ring for value in point
            )
            lines.append(f"{class_id} {values}")
            if include_attributes:
                attributes.append(dict(annotation.attributes or {}))
    return lines, attributes


async def _render_yolo_variant(
    variant: str,
    host: FormatExportHost,
    context: ExportRenderContext,
    sink: ExportArchiveSink,
) -> None:
    cat_map = {name: i for i, name in enumerate(context.classes)}
    async for chunk in host.iter_image_tasks():
        for task in chunk:
            await host.check_cancel()
            if variant == "det":
                lines, attrs_per_line = _yolo_det_lines(
                    task.annotations,
                    cat_map,
                    include_attributes=context.include_attributes,
                )
            elif variant == "obb":
                lines, attrs_per_line = _yolo_obb_lines(
                    task.annotations,
                    cat_map,
                    img_w=task.width,
                    img_h=task.height,
                    include_attributes=context.include_attributes,
                )
            elif variant == "seg":
                lines, attrs_per_line = await yolo_seg_lines_with_masks(
                    task.annotations,
                    cat_map,
                    include_attributes=context.include_attributes,
                    load_rle=host.load_coco_rle,
                )
            else:
                raise ValueError(f"unsupported YOLO variant: {variant}")
            base = (
                f"labels/{task.label_rel}"
                if task.uses_managed_paths
                else f"{context.project_id}/{task.dataset_id}/labels/{task.label_rel}"
            )
            sink.write_file(
                ExportFileEntry(
                    path=f"{base}.txt",
                    content="\n".join(lines).encode("utf-8"),
                    label_count=1,
                )
            )
            if context.include_attributes and attrs_per_line:
                sink.write_file(
                    ExportFileEntry(
                        path=f"{base}.attrs.json",
                        content=json.dumps(
                            {"attributes": attrs_per_line},
                            ensure_ascii=False,
                        ).encode("utf-8"),
                        label_count=0,
                    )
                )
    sink.write_file(
        ExportFileEntry(
            path="data.yaml",
            content=build_data_yaml(context.classes).encode("utf-8"),
            label_count=0,
        )
    )


async def render_yolo_det_export(
    host: FormatExportHost,
    context: ExportRenderContext,
    sink: ExportArchiveSink,
) -> None:
    await _render_yolo_variant("det", host, context, sink)


async def render_yolo_obb_export(
    host: FormatExportHost,
    context: ExportRenderContext,
    sink: ExportArchiveSink,
) -> None:
    await _render_yolo_variant("obb", host, context, sink)


async def render_yolo_seg_export(
    host: FormatExportHost,
    context: ExportRenderContext,
    sink: ExportArchiveSink,
) -> None:
    await _render_yolo_variant("seg", host, context, sink)


async def render_coco_export(
    host: FormatExportHost,
    context: ExportRenderContext,
    sink: ExportArchiveSink,
) -> None:
    del context
    await host.check_cancel()
    content = await host.render_coco_json()
    sink.write_file(
        ExportFileEntry(
            path="annotations.json",
            content=content,
            label_count=await host.total_tasks(),
        )
    )


async def render_native_json_export(
    host: FormatExportHost,
    context: ExportRenderContext,
    sink: ExportArchiveSink,
) -> None:
    del context
    await host.check_cancel()
    content = await host.render_native_json()
    sink.write_file(
        ExportFileEntry(
            path="annotations.json",
            content=content,
            label_count=await host.total_tasks(),
        )
    )


async def _load_retained_image_masks(
    annotations: Sequence[ExportAnnotationRecord],
    *,
    load_rle: RleLoader,
) -> list[tuple[ExportAnnotationRecord, dict[str, Any]]]:
    """Bound an indexed image's simultaneously retained strict-owner RLEs."""
    selected = [
        row
        for row in sorted(annotations, key=lambda row: str(row.id))
        if (row.geometry or {}).get("type") == "raster_mask"
    ]
    if len(selected) > 255:
        raise ValueError(
            "instance_id_overflow:indexed PNG supports at most 255 instances"
        )
    rows: list[tuple[ExportAnnotationRecord, dict[str, Any]]] = []
    runs = 0
    for annotation in selected:
        reference = annotation.geometry.get("mask") or {}
        declared = reference.get("runs")
        if type(declared) is int and runs + declared > MAX_RETAINED_IMAGE_MASK_RUNS:
            raise ValueError("image mask expansion budget exceeded")
        rle = await load_rle(reference)
        counts = rle.get("counts")
        if (
            not isinstance(counts, list)
            or runs + len(counts) > MAX_RETAINED_IMAGE_MASK_RUNS
        ):
            raise ValueError("image mask expansion budget exceeded")
        runs += len(counts)
        rows.append((annotation, rle))
    return rows


def _dimensions(task: ExportImageTask, rle: Mapping[str, Any]) -> tuple[int, int]:
    height, width, _ = validate_coco_rle(rle)
    if task.dimensions_known and task.width and task.height:
        expected = (int(task.width), int(task.height))
        if expected != (width, height):
            raise ValueError("image_size_mismatch:raster mask and dataset item")
    return width, height


def _manifest_instance(
    annotation: ExportAnnotationRecord,
    *,
    class_id: int,
    mask_path: str | None = None,
) -> dict[str, Any]:
    row: dict[str, Any] = {
        "class_id": class_id,
        "class_name": annotation.class_name,
        "instance_id": str(annotation.id),
        "source_annotation_id": str(annotation.id),
        "source_annotation_version": int(annotation.version),
    }
    if mask_path is not None:
        row["mask_path"] = mask_path
    return row


async def render_binary_png_export(
    host: FormatExportHost,
    context: ExportRenderContext,
    sink: ExportArchiveSink,
) -> None:
    class_ids = {name: index for index, name in enumerate(context.classes)}
    manifest_items: list[dict[str, Any]] = []
    async for chunk in host.iter_image_tasks():
        for task in chunk:
            await host.check_cancel()
            instances: list[dict[str, Any]] = []
            width = task.width if task.dimensions_known else 0
            height = task.height if task.dimensions_known else 0
            for annotation in sorted(task.annotations, key=lambda row: str(row.id)):
                geometry = annotation.geometry or {}
                if geometry.get("type") != "raster_mask":
                    continue
                rle = await host.load_coco_rle(geometry.get("mask") or {})
                width, height = _dimensions(task, rle)
                png = binary_png_bytes(rle)
                relative_path = f"masks/{task.display_id}/{annotation.id}.png"
                sink.write_file(
                    ExportFileEntry(path=relative_path, content=png, label_count=1)
                )
                instance = _manifest_instance(
                    annotation,
                    class_id=class_ids[annotation.class_name],
                    mask_path=relative_path,
                )
                instance["content_sha256"] = hashlib.sha256(png).hexdigest()
                instances.append(instance)
            if instances:
                manifest_items.append(
                    {
                        "media_path": task.file_path,
                        "width": width,
                        "height": height,
                        "instances": instances,
                    }
                )
    manifest = {
        "format_id": "binary-png",
        "manifest_version": "1",
        "adapter_version": "1.0.0",
        "project_id": str(context.project_id),
        "items": manifest_items,
        "loss_report": [],
    }
    sink.write_file(
        ExportFileEntry(
            path="manifest.json",
            content=json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8"),
            label_count=0,
        )
    )


async def render_indexed_png_export(
    host: FormatExportHost,
    context: ExportRenderContext,
    sink: ExportArchiveSink,
) -> None:
    overlap_policy = str(context.options.get("indexed_overlap_policy") or "error")
    class_ids = {name: index for index, name in enumerate(context.classes)}
    manifest_items: list[dict[str, Any]] = []
    loss_report: list[dict[str, Any]] = []
    async for chunk in host.iter_image_tasks():
        for task in chunk:
            await host.check_cancel()
            rows = await _load_retained_image_masks(
                task.annotations, load_rle=host.load_coco_rle
            )
            if not rows:
                continue
            width, height = _dimensions(task, rows[0][1])
            instances: list[dict[str, Any]] = []
            composition: list[tuple[int, dict[str, Any], int]] = []
            by_pixel_id: dict[int, ExportAnnotationRecord] = {}
            for pixel_id, (annotation, rle) in enumerate(rows, start=1):
                _dimensions(task, rle)
                composition.append((pixel_id, rle, int(annotation.z_order or 0)))
                by_pixel_id[pixel_id] = annotation
                instance = _manifest_instance(
                    annotation,
                    class_id=class_ids[annotation.class_name],
                )
                instance["pixel_id"] = pixel_id
                instances.append(instance)
            pixels, lost = compose_indexed_mask(
                composition, overlap_policy=overlap_policy
            )
            png = indexed_png_bytes(pixels, width=width, height=height)
            relative_path = f"masks/{task.display_id}.png"
            sink.write_file(
                ExportFileEntry(path=relative_path, content=png, label_count=1)
            )
            item_losses: list[dict[str, Any]] = []
            for pixel_id, lost_pixels in sorted(lost.items()):
                annotation = by_pixel_id[pixel_id]
                detail = {
                    "code": "overlap_resolved",
                    "source_annotation_id": str(annotation.id),
                    "lost_pixels": lost_pixels,
                    "overlap_policy": overlap_policy,
                }
                item_losses.append(detail)
                loss_report.append({"media_path": task.file_path, **detail})
            manifest_items.append(
                {
                    "media_path": task.file_path,
                    "width": width,
                    "height": height,
                    "mask_path": relative_path,
                    "content_sha256": hashlib.sha256(png).hexdigest(),
                    "overlap_policy": overlap_policy,
                    "instances": instances,
                    "loss_report": item_losses,
                }
            )
    manifest = {
        "format_id": "indexed-png",
        "manifest_version": "1",
        "adapter_version": "1.0.0",
        "project_id": str(context.project_id),
        "overlap_policy": overlap_policy,
        "items": manifest_items,
        "loss_report": loss_report,
    }
    sink.write_file(
        ExportFileEntry(
            path="manifest.json",
            content=json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8"),
            label_count=0,
        )
    )


async def render_label_studio_export(
    host: FormatExportHost,
    context: ExportRenderContext,
    sink: ExportArchiveSink,
) -> None:
    data_key = str(
        context.options.get("ls_data_key") or context.options.get("data_key") or "image"
    )
    from_name = str(
        context.options.get("ls_from_name")
        or context.options.get("from_name")
        or "brush"
    )
    to_name = str(
        context.options.get("ls_to_name") or context.options.get("to_name") or "image"
    )
    output: list[dict[str, Any]] = []
    exported_tasks = 0
    async for chunk in host.iter_image_tasks():
        for task in chunk:
            await host.check_cancel()
            results: list[dict[str, Any]] = []
            for annotation in sorted(task.annotations, key=lambda row: str(row.id)):
                geometry = annotation.geometry or {}
                if geometry.get("type") != "raster_mask":
                    continue
                rle = await host.load_coco_rle(geometry.get("mask") or {})
                width, height = _dimensions(task, rle)
                results.append(
                    {
                        "id": str(annotation.id)[:8],
                        "type": "brushlabels",
                        "from_name": from_name,
                        "to_name": to_name,
                        "origin": "manual",
                        "image_rotation": 0,
                        "original_width": width,
                        "original_height": height,
                        "value": {
                            "format": "rle",
                            "rle": encode_label_studio_mask(decode_coco_rle(rle)),
                            "brushlabels": [annotation.class_name],
                        },
                    }
                )
            output.append(
                {
                    "id": task.display_id,
                    "data": {data_key: task.file_path},
                    "annotations": [{"result": results}],
                }
            )
            exported_tasks += 1
    sink.write_file(
        ExportFileEntry(
            path="annotations.json",
            content=json.dumps(output, ensure_ascii=False, indent=2).encode("utf-8"),
            label_count=exported_tasks,
        )
    )


async def render_voc_export(
    host: FormatExportHost,
    context: ExportRenderContext,
    sink: ExportArchiveSink,
) -> None:
    if context.contract_metadata:
        sink.write_file(
            ExportFileEntry(
                path="data_contract.json",
                content=json.dumps(
                    dict(context.contract_metadata), ensure_ascii=False
                ).encode("utf-8"),
                label_count=0,
            )
        )
    async for chunk in host.iter_image_tasks():
        for task in chunk:
            await host.check_cancel()
            root = Element("annotation")
            SubElement(root, "filename").text = task.file_name
            size = SubElement(root, "size")
            SubElement(size, "width").text = str(task.width)
            SubElement(size, "height").text = str(task.height)
            SubElement(size, "depth").text = "3"

            for ann in task.annotations:
                g = _bbox_geometry(ann.geometry)
                if g is None:
                    continue
                obj = SubElement(root, "object")
                SubElement(obj, "name").text = ann.class_name
                SubElement(obj, "difficult").text = "0"
                bndbox = SubElement(obj, "bndbox")
                SubElement(bndbox, "xmin").text = str(round(g["x"] * task.width))
                SubElement(bndbox, "ymin").text = str(round(g["y"] * task.height))
                SubElement(bndbox, "xmax").text = str(
                    round((g["x"] + g["w"]) * task.width)
                )
                SubElement(bndbox, "ymax").text = str(
                    round((g["y"] + g["h"]) * task.height)
                )
                if context.include_attributes and ann.attributes:
                    extra = SubElement(obj, "extra")
                    for key, value in ann.attributes.items():
                        SubElement(extra, str(key)).text = (
                            str(value) if value is not None else ""
                        )

            xml_name = task.file_name.rsplit(".", 1)[0] + ".xml"
            sink.write_file(
                ExportFileEntry(
                    path=f"Annotations/{xml_name}",
                    content=tostring(root, encoding="unicode").encode("utf-8"),
                    label_count=1,
                )
            )


async def indexed_overlap_summary(
    annotations: Sequence[Any],
    *,
    overlap_policy: str,
    load_rle: RleLoader,
) -> tuple[dict[str, int], int]:
    rows: list[tuple[int, dict[str, Any], int]] = []
    annotation_ids: dict[int, str] = {}
    for pixel_id, annotation in enumerate(
        sorted(annotations, key=lambda row: str(row.id)), start=1
    ):
        if (annotation.geometry or {}).get("type") != "raster_mask":
            continue
        rle = await load_rle(annotation.geometry["mask"])
        rows.append((pixel_id, rle, int(annotation.z_order or 0)))
        annotation_ids[pixel_id] = str(annotation.id)
    if len(rows) > 255:
        return {}, len(rows)
    _pixels, lost = compose_indexed_mask(rows, overlap_policy=overlap_policy)
    return {annotation_ids[pixel_id]: count for pixel_id, count in lost.items()}, len(
        rows
    )


IMAGE_EXPORT_RENDERERS: dict[str, ExportRenderer] = {
    "coco": render_coco_export,
    "yolo": render_yolo_det_export,
    "yolo-det": render_yolo_det_export,
    "yolo-obb": render_yolo_obb_export,
    "yolo-seg": render_yolo_seg_export,
    "native_json": render_native_json_export,
    "label-studio-brush": render_label_studio_export,
    "binary-png": render_binary_png_export,
    "indexed-png": render_indexed_png_export,
    "voc": render_voc_export,
}
