"""Pure shared COCO and YOLO parsers for annotation and prediction imports."""

from __future__ import annotations

import ast
import json
import math
from collections.abc import Mapping, Sequence, Set
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import Any

from yoao_storage_gateway.archive import ArchiveLimits, SafeZipArchive

from app.config import settings
from app.schemas.mask_format import FormatImportTarget
from app.services.mask_formats.contracts import (
    FormatHostPort,
    FormatProjectContext,
    ImportParser,
    ParsedImportBatch,
    ParsedImportError,
    ParsedImportRecord,
    ParsedImportShape,
    ResolvedTaskInfo,
    StagedObject,
)
from app.services.mask_formats.image_codecs import normalize_coco_segmentation_rle
from app.utils.raster_mask_rle import build_rle_reference, coco_rle_area

YOLO_VARIANTS = frozenset({"det", "obb", "seg"})


@dataclass(frozen=True)
class CocoDocument:
    categories: dict[int, str]
    images: dict[int, dict[str, Any]]
    annotations: list[Any]


def archive_limits() -> ArchiveLimits:
    return ArchiveLimits(
        max_files=settings.mask_format_max_archive_files,
        max_entry_bytes=settings.mask_format_max_entry_bytes,
        max_total_bytes=settings.mask_format_temp_quota_bytes,
        max_compression_ratio=settings.mask_format_max_compression_ratio,
    )


def normalize_file_stem_path(file_path: str) -> str:
    """Normalize an external label path into a slash-separated path without ext.

    YOLO labels commonly arrive as either ``labels/foo/bar.txt`` or exported
    mirror paths like ``<project>/<dataset>/labels/foo/bar.txt``.  Matching uses
    the original image path stem, so strip everything through the last labels/
    component before removing the extension.
    """

    rel = file_path.replace("\\", "/").lstrip("/")
    parts = [p for p in rel.split("/") if p and p not in (".", "..")]
    if "labels" in parts:
        idx = len(parts) - 1 - list(reversed(parts)).index("labels")
        if idx < len(parts) - 1:
            parts = parts[idx + 1 :]
    rel = "/".join(parts)
    if rel.lower().endswith(".txt"):
        rel = rel[:-4]
    elif "." in rel.rsplit("/", 1)[-1]:
        head, _, leaf = rel.rpartition("/")
        stem = leaf.rsplit(".", 1)[0]
        rel = f"{head}/{stem}" if head else stem
    return rel.strip("/")


def load_coco_json(local_path: str, max_bytes: int = 64 * 1024 * 1024) -> CocoDocument:
    data = Path(local_path).read_bytes()
    if len(data) > max_bytes:
        raise ValueError("resource_budget_exceeded:max_json_bytes")
    try:
        raw = json.loads(data.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"COCO JSON 文件无法解析: {exc}") from exc
    if not isinstance(raw, dict):
        raise ValueError("COCO JSON 顶层必须是 object")

    images_raw = raw.get("images")
    if images_raw is None:
        images_raw = []
    elif not isinstance(images_raw, list):
        raise ValueError("COCO JSON images must be a list")

    annotations_raw = raw.get("annotations")
    if annotations_raw is None:
        annotations_raw = []
    elif not isinstance(annotations_raw, list):
        raise ValueError("COCO JSON annotations must be a list")

    categories_raw = raw.get("categories")
    if categories_raw is None:
        categories_raw = []
    elif not isinstance(categories_raw, list):
        raise ValueError("COCO JSON categories must be a list")

    cat_map: dict[int, str] = {}
    for cat in categories_raw:
        if not isinstance(cat, dict):
            continue
        cat_id = cat.get("id")
        cat_name = cat.get("name")
        if type(cat_id) is int and isinstance(cat_name, str):
            cat_map[cat_id] = cat_name

    image_map: dict[int, dict[str, Any]] = {}
    for img in images_raw:
        if not isinstance(img, dict):
            continue
        img_id = img.get("id")
        if type(img_id) is int:
            image_map[img_id] = img

    return CocoDocument(
        categories=cat_map,
        images=image_map,
        annotations=list(annotations_raw),
    )


def parse_coco_bbox(
    bbox: Any,
    *,
    image_width: float,
    image_height: float,
) -> dict[str, Any]:
    if not isinstance(bbox, list) or len(bbox) != 4:
        raise ValueError("bbox must be [x, y, width, height]")
    if any(isinstance(value, bool) for value in bbox):
        raise ValueError("bbox values must be numbers")
    try:
        x, y, width, height = (float(value) for value in bbox)
    except (TypeError, ValueError) as exc:
        raise ValueError("bbox values must be numbers") from exc
    if not all(math.isfinite(value) for value in (x, y, width, height)):
        raise ValueError("bbox values must be finite")
    if width < 0 or height < 0:
        raise ValueError("bbox width / height must be non-negative")
    return {
        "type": "bbox",
        "x": x / image_width,
        "y": y / image_height,
        "w": width / image_width,
        "h": height / image_height,
    }


def parse_coco_polygon_rings(segmentation: Any) -> list[list[float]]:
    if not isinstance(segmentation, list) or not segmentation:
        raise ValueError("polygon segmentation must contain at least one ring")
    rings: list[list[float]] = []
    for ring in segmentation:
        if not isinstance(ring, list) or len(ring) < 6 or len(ring) % 2:
            raise ValueError("polygon ring must contain at least three x/y pairs")
        if any(isinstance(value, bool) for value in ring):
            raise ValueError("polygon coordinates must be numbers")
        try:
            values = [float(value) for value in ring]
        except (TypeError, ValueError) as exc:
            raise ValueError("polygon coordinates must be numbers") from exc
        if not all(math.isfinite(value) for value in values):
            raise ValueError("polygon coordinates must be finite")
        rings.append(values)
    return rings


def parse_coco_polygon_geometry(
    segmentation: Any,
    *,
    image_width: float,
    image_height: float,
) -> dict[str, Any]:
    rings = parse_coco_polygon_rings(segmentation)
    polygons = [
        {
            "type": "polygon",
            "points": [
                [values[index] / image_width, values[index + 1] / image_height]
                for index in range(0, len(values), 2)
            ],
        }
        for values in rings
    ]
    if len(polygons) == 1:
        return polygons[0]
    return {"type": "multi_polygon", "polygons": polygons}


def parse_coco_rle(
    segmentation: Any,
    *,
    image_width: float,
    image_height: float,
) -> dict[str, Any]:
    if not isinstance(segmentation, dict):
        raise ValueError("RLE segmentation must be an object")
    if isinstance(image_width, bool) or isinstance(image_height, bool):
        raise ValueError("COCO image width / height must be integers")
    width_f = float(image_width)
    height_f = float(image_height)
    if not width_f.is_integer() or not height_f.is_integer():
        raise ValueError("COCO image width / height must be integers")
    rle = normalize_coco_segmentation_rle(
        segmentation,
        expected_width=int(width_f),
        expected_height=int(height_f),
    )
    if coco_rle_area(rle) == 0:
        raise ValueError("raster mask must contain foreground pixels")
    return rle


def _parse_image_size_hint(raw_hint: Any) -> tuple[int, int] | None:
    if raw_hint is None:
        return None
    if (
        not isinstance(raw_hint, (tuple, list))
        or len(raw_hint) != 2
        or type(raw_hint[0]) is not int
        or type(raw_hint[1]) is not int
        or raw_hint[0] <= 0
        or raw_hint[1] <= 0
    ):
        raise ValueError("image_size_hint must be a pair of positive integers")
    return raw_hint[0], raw_hint[1]


async def parse_coco_import(
    host: FormatHostPort,
    *,
    project: FormatProjectContext,
    staged: StagedObject,
    options: Mapping[str, Any],
    target: FormatImportTarget = "predictions",
) -> ParsedImportBatch:
    del project
    if target not in {"predictions", "annotations"}:
        raise ValueError(f"format_import_target_unsupported:coco:{target}")

    image_size_hint = _parse_image_size_hint(options.get("image_size_hint"))
    doc = load_coco_json(staged.local_path)

    records: list[ParsedImportRecord] = []
    errors: list[ParsedImportError] = []
    skipped = 0
    resolved_tasks: dict[str, ResolvedTaskInfo | None] = {}

    for ann in doc.annotations:
        if not isinstance(ann, dict):
            continue
        img_id = ann.get("image_id")
        bbox = ann.get("bbox")
        segmentation = ann.get("segmentation")
        cat_id = ann.get("category_id")

        img = doc.images.get(img_id) if type(img_id) is int else None
        if img is None:
            errors.append(
                ParsedImportError(
                    task_match={"coco_image_id": img_id},
                    reason="invalid COCO annotation: image not found",
                )
            )
            skipped += 1
            continue

        raw_file_name = img.get("file_name")
        file_name = raw_file_name if isinstance(raw_file_name, str) else ""
        raw_w = img.get("width")
        raw_h = img.get("height")
        if isinstance(raw_w, bool):
            raw_w = 0
        if isinstance(raw_h, bool):
            raw_h = 0
        try:
            img_w = float(raw_w or (image_size_hint[0] if image_size_hint else 0))
            img_h = float(raw_h or (image_size_hint[1] if image_size_hint else 0))
        except (TypeError, ValueError):
            img_w = 0.0
            img_h = 0.0
        if (
            not math.isfinite(img_w)
            or not math.isfinite(img_h)
            or img_w <= 0
            or img_h <= 0
        ):
            errors.append(
                ParsedImportError(
                    task_match={"file_path": file_name},
                    reason="coco image missing width/height; image_size_hint not provided",
                )
            )
            skipped += 1
            continue

        class_name = doc.categories.get(cat_id) if type(cat_id) is int else None
        if not class_name:
            errors.append(
                ParsedImportError(
                    task_match={"file_path": file_name},
                    reason=f"unknown category_id: {cat_id!r}",
                )
            )
            skipped += 1
            continue

        match_dict = {"file_path": file_name}
        if file_name not in resolved_tasks:
            resolved_tasks[file_name] = await host.resolve_task(match_dict)
        task = resolved_tasks[file_name]
        if task is None:
            errors.append(
                ParsedImportError(
                    task_match=match_dict,
                    reason="task not found in project",
                )
            )
            skipped += 1
            continue

        score = ann.get("score")
        confidence = (
            float(score)
            if isinstance(score, (int, float))
            and not isinstance(score, bool)
            and math.isfinite(float(score))
            else 1.0
        )

        mask_objects: dict[str, dict[str, Any]] = {}
        try:
            if isinstance(segmentation, dict):
                rle = parse_coco_rle(
                    segmentation,
                    image_width=img_w,
                    image_height=img_h,
                )
                reference = build_rle_reference(rle)
                mask_objects[reference["sha256"]] = rle
                geometry: dict[str, Any] = {
                    "type": "raster_mask",
                    "mask": reference,
                }
            elif isinstance(segmentation, list):
                geometry = parse_coco_polygon_geometry(
                    segmentation,
                    image_width=img_w,
                    image_height=img_h,
                )
            elif isinstance(bbox, list):
                geometry = parse_coco_bbox(
                    bbox,
                    image_width=img_w,
                    image_height=img_h,
                )
            else:
                raise ValueError("annotation requires bbox or segmentation")
        except ValueError as exc:
            errors.append(
                ParsedImportError(
                    task_match=match_dict,
                    reason=f"invalid COCO annotation: {exc}",
                )
            )
            skipped += 1
            continue

        source_id = str(ann["id"]) if ann.get("id") is not None else None
        records.append(
            ParsedImportRecord(
                task_id=task.task_id,
                task_match=match_dict,
                shapes=(
                    ParsedImportShape(
                        class_name=class_name,
                        geometry=geometry,
                        confidence=confidence,
                        source_id=source_id,
                    ),
                ),
                score=confidence,
                model_version=None,
                mask_objects=mask_objects,
            )
        )

    return ParsedImportBatch(
        records=tuple(records),
        errors=tuple(errors),
        skipped=skipped,
    )


def parse_yolo_yaml_names(text: str) -> list[str]:
    lines = text.splitlines()
    for index, line in enumerate(lines):
        stripped = line.strip()
        if not stripped.startswith("names:"):
            continue
        tail = stripped[len("names:") :].strip()
        if tail:
            parsed = _parse_inline_names(tail)
            if parsed:
                return parsed
        out: list[tuple[int, str] | str] = []
        for child in lines[index + 1 :]:
            if not child.startswith((" ", "\t")):
                break
            item = child.strip()
            if not item or item.startswith("#"):
                continue
            if item.startswith("- "):
                out.append(item[2:].strip().strip("'\""))
                continue
            if ":" in item:
                key, value = item.split(":", 1)
                try:
                    out.append((int(key.strip()), value.strip().strip("'\"")))
                except ValueError:
                    continue
        if out and isinstance(out[0], tuple):
            pairs = [pair for pair in out if isinstance(pair, tuple)]
            return [name for _, name in sorted(pairs, key=lambda pair: pair[0]) if name]
        return [name for name in out if isinstance(name, str) and name]
    return []


def _parse_inline_names(raw: str) -> list[str]:
    try:
        value = ast.literal_eval(raw)
    except (ValueError, SyntaxError):
        value = None
    if isinstance(value, list):
        return [str(item).strip() for item in value if str(item).strip()]
    if isinstance(value, dict):
        pairs: list[tuple[int, str]] = []
        for key, item in value.items():
            try:
                pairs.append((int(key), str(item).strip()))
            except (TypeError, ValueError):
                continue
        return [name for _, name in sorted(pairs, key=lambda pair: pair[0]) if name]
    if raw.startswith("[") and raw.endswith("]"):
        return [
            part.strip().strip("'\"") for part in raw[1:-1].split(",") if part.strip()
        ]
    if raw.startswith("{") and raw.endswith("}"):
        pairs = []
        for item in raw[1:-1].split(","):
            if ":" not in item:
                continue
            key, val = item.split(":", 1)
            try:
                pairs.append((int(key.strip()), val.strip().strip("'\"")))
            except ValueError:
                continue
        return [name for _, name in sorted(pairs, key=lambda pair: pair[0]) if name]
    return []


def _is_yolo_metadata_entry(normalized_path: str) -> bool:
    return normalized_path.startswith("__MACOSX/") or normalized_path.rsplit("/", 1)[
        -1
    ].startswith(".")


def read_yolo_archive_classes(archive: SafeZipArchive) -> list[str]:
    candidate_paths = sorted(
        entry.normalized_path
        for entry in archive.entries
        if not _is_yolo_metadata_entry(entry.normalized_path)
    )
    classes_files = [
        path for path in candidate_paths if path.rsplit("/", 1)[-1] == "classes.txt"
    ]
    for path in classes_files:
        with archive.open(path) as source:
            raw = source.read()
        try:
            names = [
                line.strip()
                for line in raw.decode("utf-8-sig").splitlines()
                if line.strip() and not line.lstrip().startswith("#")
            ]
        except UnicodeDecodeError:
            continue
        if names:
            return names

    yaml_files = [
        path
        for path in candidate_paths
        if path.rsplit("/", 1)[-1] in {"data.yaml", "data.yml"}
    ]
    for path in yaml_files:
        with archive.open(path) as source:
            raw = source.read()
        try:
            names = parse_yolo_yaml_names(raw.decode("utf-8-sig"))
        except UnicodeDecodeError:
            continue
        if names:
            return names
    return []


def iter_yolo_label_paths(archive: SafeZipArchive) -> list[str]:
    paths: list[str] = []
    for entry in archive.entries:
        name = entry.normalized_path
        if _is_yolo_metadata_entry(name):
            continue
        leaf = name.rsplit("/", 1)[-1].lower()
        if (
            leaf == "classes.txt"
            or leaf.endswith(".attrs.json")
            or leaf.endswith(".attrs.txt")
        ):
            continue
        if leaf.endswith(".txt"):
            paths.append(name)
    return sorted(paths)


def _all_unit_interval(values: Sequence[float]) -> bool:
    return all(0 <= value <= 1 for value in values)


def yolo_obb_to_geometry(
    values: Sequence[float],
    image_size: tuple[int, int],
) -> dict[str, Any]:
    img_w, img_h = image_size
    points = [[values[i], values[i + 1]] for i in range(0, len(values), 2)]
    px = [(x * img_w, y * img_h) for x, y in points]
    edges = [
        (px[(i + 1) % 4][0] - px[i][0], px[(i + 1) % 4][1] - px[i][1]) for i in range(4)
    ]
    lengths = [math.hypot(dx, dy) for dx, dy in edges]

    def close(a: float, b: float) -> bool:
        return math.isclose(a, b, rel_tol=0.03, abs_tol=1e-6)

    def orthogonal(a: tuple[float, float], b: tuple[float, float]) -> bool:
        denom = max(math.hypot(*a) * math.hypot(*b), 1e-9)
        return abs(a[0] * b[0] + a[1] * b[1]) / denom < 0.03

    is_rectangle = (
        min(lengths) > 0
        and close(lengths[0], lengths[2])
        and close(lengths[1], lengths[3])
        and orthogonal(edges[0], edges[1])
        and orthogonal(edges[1], edges[2])
    )
    if not is_rectangle:
        return {"type": "polygon", "points": points}

    cx = sum(x for x, _ in px) / 4 / img_w
    cy = sum(y for _, y in px) / 4 / img_h
    width = lengths[0] / img_w
    height = lengths[1] / img_h
    angle = math.degrees(math.atan2(edges[0][1], edges[0][0])) % 360
    return {
        "type": "rotated_bbox",
        "cx": cx,
        "cy": cy,
        "w": width,
        "h": height,
        "angle": angle,
    }


def parse_yolo_row(
    line: str,
    variant: str,
    class_names: Sequence[str],
    *,
    allowed_classes: Set[str] = frozenset(),
    image_size: tuple[int, int] | None = None,
) -> tuple[tuple[dict[str, Any], str] | None, str | None]:
    if variant not in YOLO_VARIANTS:
        return None, "yolo_variant must be one of: det, obb, seg"
    parts = line.split()
    try:
        class_idx = int(parts[0])
    except (IndexError, ValueError):
        return None, "invalid class index"
    if class_idx < 0 or class_idx >= len(class_names):
        return None, f"class index out of range: {class_idx}"
    class_name = class_names[class_idx]
    if allowed_classes and class_name not in allowed_classes:
        return None, f"class not found in project: {class_name}"

    try:
        values = [float(part) for part in parts[1:]]
    except ValueError:
        return None, "coordinates must be numeric"
    if any(not math.isfinite(value) for value in values):
        return None, "coordinates must be finite"

    if variant == "det":
        if len(values) != 4:
            return None, "YOLO det row must be: cls cx cy w h"
        cx, cy, w, h = values
        if not _all_unit_interval(values) or w <= 0 or h <= 0:
            return None, "YOLO det coordinates must be normalized and positive"
        x = cx - w / 2
        y = cy - h / 2
        if x < 0 or y < 0 or x + w > 1 or y + h > 1:
            return None, "YOLO det bbox falls outside image bounds"
        return ({"type": "bbox", "x": x, "y": y, "w": w, "h": h}, class_name), None

    if variant == "seg":
        if len(values) < 6 or len(values) % 2 != 0:
            return None, "YOLO seg row must contain at least 3 points"
        if not _all_unit_interval(values):
            return None, "YOLO seg coordinates must be normalized"
        points = [[values[i], values[i + 1]] for i in range(0, len(values), 2)]
        return ({"type": "polygon", "points": points}, class_name), None

    if len(values) != 8:
        return None, "YOLO obb row must be: cls x1 y1 ... x4 y4"
    if not _all_unit_interval(values):
        return None, "YOLO obb coordinates must be normalized"
    if image_size is None:
        return None, "dataset item width/height required for YOLO OBB"
    geometry = yolo_obb_to_geometry(values, image_size)
    return (geometry, class_name), None


async def parse_yolo_import(
    host: FormatHostPort,
    *,
    project: FormatProjectContext,
    staged: StagedObject,
    options: Mapping[str, Any],
    target: FormatImportTarget = "predictions",
    variant: str | None = None,
) -> ParsedImportBatch:
    if target != "predictions":
        raise ValueError(f"format_import_target_unsupported:yolo:{target}")
    yolo_variant = variant or str(options.get("yolo_variant") or "det")
    if yolo_variant not in YOLO_VARIANTS:
        raise ValueError("yolo_variant must be one of: det, obb, seg")

    with SafeZipArchive(
        staged.local_path, archive_limits(), skip_unsafe_paths=False
    ) as archive:
        class_names = read_yolo_archive_classes(archive) or list(
            project.project_classes
        )
        if not class_names:
            raise ValueError(
                "YOLO zip 缺少 classes.txt/data.yaml, 且项目没有可回退的类别顺序"
            )

        project_class_set = set(project.project_classes)
        records: list[ParsedImportRecord] = []
        errors: list[ParsedImportError] = []
        skipped = 0

        for label_path in iter_yolo_label_paths(archive):
            match_dict = {"file_stem": normalize_file_stem_path(label_path)}
            with archive.open(label_path) as source:
                raw_bytes = source.read()
            try:
                text = raw_bytes.decode("utf-8-sig")
            except UnicodeDecodeError:
                errors.append(
                    ParsedImportError(
                        task_match=match_dict,
                        reason="label file is not valid utf-8",
                    )
                )
                skipped += 1
                continue

            lines = [
                (index, line.strip())
                for index, line in enumerate(text.splitlines(), start=1)
                if line.strip() and not line.lstrip().startswith("#")
            ]
            if not lines:
                continue

            task, match_error = await host.resolve_task_by_stem(label_path)
            if task is None:
                errors.append(
                    ParsedImportError(
                        task_match=match_dict,
                        reason=match_error or "task not found in project",
                    )
                )
                skipped += 1
                continue

            image_size: tuple[int, int] | None = (
                (int(task.width), int(task.height))
                if task.width and task.height and task.width > 0 and task.height > 0
                else None
            )
            if yolo_variant == "obb" and image_size is None:
                errors.append(
                    ParsedImportError(
                        task_match=match_dict,
                        reason="dataset item width/height required for YOLO OBB",
                    )
                )
                skipped += 1
                continue

            shapes_by_type: dict[str, list[ParsedImportShape]] = {}
            for line_no, line in lines:
                parsed, error = parse_yolo_row(
                    line,
                    yolo_variant,
                    class_names,
                    allowed_classes=project_class_set,
                    image_size=image_size,
                )
                if error:
                    errors.append(
                        ParsedImportError(
                            task_match=match_dict,
                            reason=f"{label_path}:{line_no}: {error}",
                        )
                    )
                    skipped += 1
                    continue
                assert parsed is not None
                geometry, class_name = parsed
                geom_type = str(geometry.get("type") or "")
                shapes_by_type.setdefault(geom_type, []).append(
                    ParsedImportShape(
                        class_name=class_name,
                        geometry=geometry,
                        confidence=1.0,
                        source_id=f"{label_path}:{line_no}",
                    )
                )

            for grouped_shapes in shapes_by_type.values():
                records.append(
                    ParsedImportRecord(
                        task_id=task.task_id,
                        task_match=match_dict,
                        shapes=tuple(grouped_shapes),
                        score=1.0,
                        model_version=None,
                    )
                )

        return ParsedImportBatch(
            records=tuple(records),
            errors=tuple(errors),
            skipped=skipped,
        )


IMAGE_IMPORT_BATCH_PARSERS: dict[str, ImportParser] = {
    "coco": parse_coco_import,
    "yolo": parse_yolo_import,
    **{
        f"yolo-{variant}": partial(parse_yolo_import, variant=variant)
        for variant in YOLO_VARIANTS
    },
}
