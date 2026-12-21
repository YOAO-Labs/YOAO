"""Pure scene grouping and frame-index planning for dataset media layouts."""

from __future__ import annotations

import re
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import PurePosixPath
from typing import Literal

from yoao_storage_gateway.frame_layout import (
    DEFAULT_ROLE_PATTERNS,
    PreparedDatasetItem,
    group_frames,
    logical_asset_path,
    matches_any_role_dir,
    role_dir_names,
)

SceneInferenceMode = Literal["single", "per_subdirectory", "auto"]

_EXTRA_ROLE_DIR_PATTERNS = ("video", "images", "videos")
ROLE_DIR_NAMES = role_dir_names(DEFAULT_ROLE_PATTERNS, extra=_EXTRA_ROLE_DIR_PATTERNS)
_POINT_CLOUD_EXTS = {".pcd", ".bin", ".ply", ".las", ".laz", ".npy"}
_SINGLE_GROUP_KEY = "_single"
_ROOT_GROUP_KEY = "_root"
_MAX_INFERRED_SCENES = 100


@dataclass(frozen=True, slots=True)
class SceneLayoutInput:
    dataset_name: str
    items: tuple[PreparedDatasetItem, ...]
    scene_count: int = 0
    assigned_count: int | None = None
    item_count: int | None = None
    mode: SceneInferenceMode = "auto"
    dry_run: bool = False


@dataclass(frozen=True, slots=True)
class PlannedScene:
    id: uuid.UUID
    name: str
    source_format: str
    source_metadata: dict[str, object]


@dataclass(frozen=True, slots=True)
class ItemSceneAssignment:
    item_id: uuid.UUID
    scene_id: uuid.UUID
    frame_index: int | None


@dataclass(frozen=True, slots=True)
class IngestScenePlan:
    mode: SceneInferenceMode
    dry_run: bool
    scenes: tuple[PlannedScene, ...]
    assignments: tuple[ItemSceneAssignment, ...]
    created_scenes: int
    assigned_items: int
    skipped_items: int
    notes: tuple[str, ...]


def natural_sort_key(value: str) -> tuple[tuple[int, int | str], ...]:
    """Sort numeric frame stems in human order (for example 2 before 10)."""
    return tuple(
        (0, int(token)) if token.isdigit() else (1, token.lower())
        for token in re.split(r"(\d+)", value)
    )


def is_role_dir_name(part: str) -> bool:
    return matches_any_role_dir(
        part,
        DEFAULT_ROLE_PATTERNS,
        extra=_EXTRA_ROLE_DIR_PATTERNS,
    )


def directory_scene_key(parts: tuple[str, ...]) -> str:
    return (
        _SINGLE_GROUP_KEY if len(parts) < 2 or is_role_dir_name(parts[0]) else parts[0]
    )


def _split_into_scene_groups(
    items: tuple[PreparedDatasetItem, ...], dataset_name: str
) -> dict[str, list[PreparedDatasetItem]]:
    by_scene: dict[str, list[PreparedDatasetItem]] = {}
    for item in items:
        path = logical_asset_path(item)
        parts = PurePosixPath(path).parts
        start = (
            1
            if item.logical_path is None
            and path == item.file_path
            and parts
            and parts[0] == dataset_name
            else 0
        )
        rest = parts[start:]
        key = (
            _ROOT_GROUP_KEY
            if len(rest) < 2 and not item.source_id
            else directory_scene_key(rest)
        )
        by_scene.setdefault(key, []).append(item)
    return by_scene


def _scene_groups(items, dataset_name, mode):
    by_source: dict[str | None, list[PreparedDatasetItem]] = {}
    for item in items:
        by_source.setdefault(item.source_id, []).append(item)
    result = {}
    for source_id, rows in by_source.items():
        groups = (
            {_SINGLE_GROUP_KEY: rows}
            if mode == "single"
            else _split_into_scene_groups(tuple(rows), dataset_name)
        )
        if mode == "auto" and set(groups).issubset(
            {_SINGLE_GROUP_KEY, _ROOT_GROUP_KEY}
        ):
            groups = {_SINGLE_GROUP_KEY: rows}
        for key, group in groups.items():
            result[source_id, key] = group
    return result


def _new_scene(source_id, group_key, name, mode, used_names):
    candidate = name
    suffix = 1
    while candidate in used_names:
        suffix += 1
        tail = f" ({suffix})"
        candidate = name[: 255 - len(tail)] + tail
    used_names.add(candidate)
    metadata = {"mode": mode, "group_key": group_key}
    if source_id:
        metadata["source_id"] = source_id
    return PlannedScene(uuid.uuid4(), candidate, "inferred", metadata)


def _is_pointcloud_like(items: tuple[PreparedDatasetItem, ...]) -> bool:
    for item in items:
        logical_path = logical_asset_path(item)
        parts = PurePosixPath(logical_path).parts
        if any(is_role_dir_name(part) for part in parts):
            return True
        if PurePosixPath(logical_path).suffix.lower() in _POINT_CLOUD_EXTS:
            return True
    return False


def _pointcloud_assignments(
    scene_id: uuid.UUID, items: tuple[PreparedDatasetItem, ...]
) -> tuple[list[ItemSceneAssignment], list[str]]:
    notes: list[str] = []
    frames, calib_items = group_frames(items)
    assignments: list[ItemSceneAssignment] = []
    assigned_ids: set[uuid.UUID] = set()
    lidar_missing_stems: list[str] = []

    for frame_index, stem in enumerate(sorted(frames, key=natural_sort_key)):
        frame = frames[stem]
        if frame.lidar is None:
            lidar_missing_stems.append(stem)
        else:
            assignments.append(
                ItemSceneAssignment(frame.lidar.id, scene_id, frame_index)
            )
            assigned_ids.add(frame.lidar.id)
        for _camera, camera_item in frame.cameras:
            assignments.append(
                ItemSceneAssignment(camera_item.id, scene_id, frame_index)
            )
            assigned_ids.add(camera_item.id)

    for calib_item in calib_items.values():
        assignments.append(ItemSceneAssignment(calib_item.id, scene_id, None))
        assigned_ids.add(calib_item.id)

    if lidar_missing_stems:
        notes.append(
            f"{len(lidar_missing_stems)} frames without lidar item, frame_index skipped"
        )
    if calib_items:
        notes.append(f"{len(calib_items)} calib items left frame_index=NULL")
    leftover = [item for item in items if item.id not in assigned_ids]
    if leftover:
        notes.append(
            f"{len(leftover)} items not matched by group_frames, left untouched"
        )
    return assignments, notes


def _flat_assignments(
    scene_id: uuid.UUID, items: tuple[PreparedDatasetItem, ...]
) -> list[ItemSceneAssignment]:
    sorted_items = sorted(items, key=lambda item: natural_sort_key(item.file_name))
    return [
        ItemSceneAssignment(item.id, scene_id, frame_index)
        for frame_index, item in enumerate(sorted_items)
    ]


def plan_scenes(request: SceneLayoutInput) -> IngestScenePlan:
    """Plan Scene rows and item frame assignments without ORM or persistence."""
    items = request.items
    item_count = len(items) if request.item_count is None else request.item_count
    assigned_count = (
        sum(item.scene_id is not None for item in items)
        if request.assigned_count is None
        else request.assigned_count
    )
    if request.scene_count:
        return IngestScenePlan(
            request.mode,
            request.dry_run,
            (),
            (),
            0,
            0,
            0,
            (
                f"dataset already has {request.scene_count} scene(s), "
                "inference skipped (idempotent)",
            ),
        )
    if item_count == 0:
        return IngestScenePlan(
            request.mode,
            request.dry_run,
            (),
            (),
            0,
            0,
            0,
            ("dataset has no items",),
        )
    if assigned_count:
        return IngestScenePlan(
            request.mode,
            request.dry_run,
            (),
            (),
            0,
            0,
            assigned_count,
            (
                f"{assigned_count} items already have scene_id; "
                "partial migration state, manual review required",
            ),
        )

    groups = _scene_groups(items, request.dataset_name, request.mode)
    notes: list[str] = []
    for key in [key for key in groups if key[1] == _ROOT_GROUP_KEY]:
        notes.append(
            f"{len(groups.pop(key))} items at dataset root (no subdirectory) skipped"
        )
    if not groups:
        return IngestScenePlan(
            request.mode,
            request.dry_run,
            (),
            (),
            0,
            0,
            item_count,
            tuple(notes or ["no scene groups inferred"]),
        )
    if len(groups) > _MAX_INFERRED_SCENES:
        role_names = ", ".join(sorted(ROLE_DIR_NAMES))
        raise ValueError(
            f"inferred {len(groups)} scenes > {_MAX_INFERRED_SCENES}; "
            "likely misidentified a flat or pseudo multi-scene ZIP. "
            f"Top-level scene directories must not use reserved role names ({role_names}); "
            "for large multi-scene imports use the conversion script. "
            "See docs-site/user-guide/datasets/import-formats.md"
        )

    scenes: list[PlannedScene] = []
    assignments: list[ItemSceneAssignment] = []
    assigned_count = 0
    used_names: set[str] = set()
    for (source_id, group_key), group_rows in groups.items():
        group_items = tuple(group_rows)
        name = request.dataset_name if group_key == _SINGLE_GROUP_KEY else group_key
        scene = _new_scene(source_id, group_key, name, request.mode, used_names)
        scene_id, scene_name = scene.id, scene.name
        scenes.append(scene)
        if _is_pointcloud_like(group_items):
            group_assignments, group_notes = _pointcloud_assignments(
                scene_id, group_items
            )
            assignments.extend(group_assignments)
            assigned = len(group_assignments)
            notes.extend(f"[{scene_name}] {note}" for note in group_notes)
        else:
            group_assignments = _flat_assignments(scene_id, group_items)
            assignments.extend(group_assignments)
            assigned = len(group_items)
        if request.dry_run:
            assigned_count += len(group_items)
            notes.append(
                f"[dry-run] would create scene {scene_name!r} "
                f"with {len(group_items)} items"
            )
        else:
            assigned_count += assigned

    return IngestScenePlan(
        request.mode,
        request.dry_run,
        tuple(scenes),
        tuple(assignments),
        len(scenes),
        assigned_count,
        0,
        tuple(notes),
    )


def plan_incremental_scenes(
    unassigned_items: tuple[PreparedDatasetItem, ...] | list[PreparedDatasetItem],
    *,
    existing_scenes: Mapping[str, tuple[uuid.UUID, int]],
    dataset_name: str,
    source_scenes: Mapping[tuple[str, str], str] | None = None,
    mode: SceneInferenceMode = "auto",
) -> IngestScenePlan:
    """Assign newly added unassigned items to matching existing scenes or new scenes without altering prior frame indices.

    existing_scenes maps scene_name -> (scene_id, current_max_frame_index_or_minus_one).
    """
    items = tuple(item for item in unassigned_items if item.scene_id is None)
    if not items:
        return IngestScenePlan(mode, False, (), (), 0, 0, 0, ("no unassigned items",))

    groups = _scene_groups(items, dataset_name, mode)
    notes: list[str] = []
    used_names = set(existing_scenes)

    new_scenes: list[PlannedScene] = []
    assignments: list[ItemSceneAssignment] = []
    assigned_count = 0

    for (source_id, group_key), group_rows in groups.items():
        if group_key == _ROOT_GROUP_KEY:
            notes.append(f"{len(group_rows)} root items without subdirectory skipped")
            continue
        group_items = tuple(group_rows)
        name = dataset_name if group_key == _SINGLE_GROUP_KEY else group_key
        scene_name = (
            (source_scenes or {}).get((source_id, group_key)) if source_id else name
        )
        if scene_name in existing_scenes:
            scene_id, max_frame_index = existing_scenes[scene_name]
            next_index_offset = max_frame_index + 1
        else:
            scene = _new_scene(source_id, group_key, name, mode, used_names)
            scene_id, scene_name = scene.id, scene.name
            next_index_offset = 0
            new_scenes.append(scene)
        if _is_pointcloud_like(group_items):
            raw_assignments, group_notes = _pointcloud_assignments(
                scene_id, group_items
            )
            notes.extend(f"[{scene_name}] {note}" for note in group_notes)
        else:
            raw_assignments = _flat_assignments(scene_id, group_items)

        for assignment in raw_assignments:
            assignments.append(
                ItemSceneAssignment(
                    item_id=assignment.item_id,
                    scene_id=assignment.scene_id,
                    frame_index=(
                        assignment.frame_index + next_index_offset
                        if assignment.frame_index is not None
                        else None
                    ),
                )
            )
        assigned_count += len(raw_assignments)

    return IngestScenePlan(
        mode,
        False,
        tuple(new_scenes),
        tuple(assignments),
        len(new_scenes),
        assigned_count,
        len(items) - assigned_count,
        tuple(notes),
    )
