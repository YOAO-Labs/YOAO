"""Portable role-path and multimodal frame grouping helpers."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime
from pathlib import PurePosixPath
import uuid


_ROLE_BOUNDARY_CHARS = ("_", "-", ".")
_POINT_CLOUD_EXTS = {".pcd", ".bin", ".ply", ".las", ".laz", ".npy"}
_DEFAULT_CAMERA_CHANNEL = "default"


@dataclass(frozen=True, slots=True)
class RolePatterns:
    lidar: tuple[str, ...] = ("lidar", "lidar_point_cloud", "velodyne", "points")
    camera: tuple[str, ...] = ("camera", "camera_image", "image", "cam")
    calib: tuple[str, ...] = ("calib", "calibration")


DEFAULT_ROLE_PATTERNS = RolePatterns()


@dataclass(frozen=True, slots=True)
class PreparedDatasetItem:
    """Minimal detached media facts used by grouping and scene planning."""

    id: uuid.UUID
    file_name: str
    file_path: str
    file_type: str
    scene_id: uuid.UUID | None = None
    frame_index: int | None = None
    logical_path: str | None = None
    source_id: str | None = None
    created_at: datetime | None = None


@dataclass(frozen=True, slots=True)
class GroupedFrame:
    lidar: PreparedDatasetItem | None
    cameras: tuple[tuple[str, PreparedDatasetItem], ...]


@dataclass(frozen=True, slots=True)
class PreparedPointCloudFrame:
    scene_id: uuid.UUID | None
    frame_id: str
    lidar: PreparedDatasetItem
    cameras: tuple[tuple[str, PreparedDatasetItem], ...]


def matches_role_part(part: str, patterns: tuple[str, ...]) -> bool:
    """Match aliases and separator suffixes such as ``camera_image_0``."""
    candidate = part.lower()
    for pattern in patterns:
        normalized = pattern.lower()
        if candidate == normalized or any(
            candidate.startswith(f"{normalized}{separator}")
            for separator in _ROLE_BOUNDARY_CHARS
        ):
            return True
    return False


def last_role_index(parts: tuple[str, ...], patterns: tuple[str, ...]) -> int:
    for index in range(len(parts) - 1, -1, -1):
        if matches_role_part(parts[index], patterns):
            return index
    return -1


def role_dir_names(
    patterns: RolePatterns = DEFAULT_ROLE_PATTERNS,
    *,
    extra: tuple[str, ...] = (),
) -> set[str]:
    return set(patterns.lidar + patterns.camera + patterns.calib + extra)


def matches_any_role_dir(
    part: str,
    patterns: RolePatterns = DEFAULT_ROLE_PATTERNS,
    *,
    extra: tuple[str, ...] = (),
) -> bool:
    return any(
        matches_role_part(part, candidates)
        for candidates in (patterns.lidar, patterns.camera, patterns.calib, extra)
    )


def is_point_cloud_item(item: PreparedDatasetItem) -> bool:
    return (
        item.file_type == "point_cloud"
        or PurePosixPath(logical_asset_path(item)).suffix.lower() in _POINT_CLOUD_EXTS
    )


def logical_asset_path(item: PreparedDatasetItem) -> str:
    """Return caller-provided logical paths or strip a valid publication prefix."""
    if item.logical_path is not None:
        return item.logical_path
    parts = PurePosixPath(item.file_path).parts
    if (
        len(parts) >= 5
        and parts[0] == "dataset-sources"
        and all(_is_uuid_part(part) for part in parts[1:4])
    ):
        return "/".join(parts[4:])
    return item.file_path


def source_ingest_logical_path(metadata: object) -> str | None:
    """Read a valid logical path from native source_ingest or directory DatasetSource metadata."""
    if not isinstance(metadata, Mapping):
        return None
    marker = metadata.get("source_ingest")
    if isinstance(marker, Mapping):
        operation_id = marker.get("operation_id")
        relpath = marker.get("relpath")
        if isinstance(operation_id, str) and isinstance(relpath, str) and relpath:
            try:
                uuid.UUID(operation_id)
            except ValueError:
                pass
            else:
                if (
                    not relpath.startswith("/")
                    and "\\" not in relpath
                    and not any(part in {"", ".", ".."} for part in relpath.split("/"))
                ):
                    return PurePosixPath(relpath).as_posix()
    relpath = metadata.get("storage_relative_path")
    if (
        isinstance(relpath, str)
        and relpath
        and not relpath.startswith("/")
        and "\\" not in relpath
        and not any(part in {"", ".", ".."} for part in relpath.split("/"))
    ):
        return PurePosixPath(relpath).as_posix()
    return None


def _is_uuid_part(value: str) -> bool:
    try:
        uuid.UUID(value)
    except (ValueError, AttributeError):
        return False
    return True


def calibration_role(
    path: PurePosixPath, patterns: RolePatterns = DEFAULT_ROLE_PATTERNS
) -> str | None:
    if path.suffix.lower() not in {".json", ".txt", ".yaml", ".yml"}:
        return None
    parts = path.parts
    index = last_role_index(parts, patterns.calib)
    if index >= 0 and (
        index == len(parts) - 2
        or index == len(parts) - 3
        and matches_role_part(parts[-2], patterns.camera)
    ):
        return path.stem
    return None


def camera_channel(
    parts: tuple[str, ...], patterns: RolePatterns = DEFAULT_ROLE_PATTERNS
) -> str | None:
    index = last_role_index(parts, patterns.camera)
    if index < 0 or index + 1 >= len(parts):
        return None
    if index + 1 < len(parts) - 1:
        return parts[index + 1]
    role = parts[index]
    if any(role.lower() == alias.lower() for alias in patterns.camera):
        return _DEFAULT_CAMERA_CHANNEL
    return role


class FrameConflict(ValueError):
    """Two source files claim the same frame role."""


def _is_same_source_revision(
    existing: PreparedDatasetItem, candidate: PreparedDatasetItem
) -> bool:
    return bool(
        existing.source_id
        and candidate.source_id
        and existing.source_id == candidate.source_id
        and logical_asset_path(existing) == logical_asset_path(candidate)
    )


def _newer_revision(
    existing: PreparedDatasetItem, candidate: PreparedDatasetItem
) -> PreparedDatasetItem:
    if existing.created_at is not None and candidate.created_at is not None:
        if candidate.created_at != existing.created_at:
            return candidate if candidate.created_at > existing.created_at else existing
    return candidate if str(candidate.id) >= str(existing.id) else existing


def group_frames(
    items: tuple[PreparedDatasetItem, ...] | list[PreparedDatasetItem],
    patterns: RolePatterns = DEFAULT_ROLE_PATTERNS,
) -> tuple[dict[str, GroupedFrame], dict[str, PreparedDatasetItem]]:
    """Group detached items by frame stem and camera calibration role."""
    frames: dict[str, dict] = {}
    calib_items: dict[str, PreparedDatasetItem] = {}

    has_role_lidar = any(
        last_role_index(PurePosixPath(logical_asset_path(item)).parts, patterns.lidar)
        >= 0
        and is_point_cloud_item(item)
        for item in items
    )

    for item in items:
        path = PurePosixPath(logical_asset_path(item))
        parts = path.parts
        stem = path.stem
        if calibration_role(path, patterns) is not None:
            existing_calib = calib_items.get(stem)
            if existing_calib is not None:
                if _is_same_source_revision(existing_calib, item):
                    calib_items[stem] = _newer_revision(existing_calib, item)
                    continue
                if item.source_id:
                    raise FrameConflict("duplicate calibration")
            calib_items[stem] = item
            continue

        lidar_index = last_role_index(parts, patterns.lidar)
        if (lidar_index >= 0 or not has_role_lidar) and is_point_cloud_item(item):
            frame = frames.setdefault(stem, {"lidar": None, "cameras": {}})
            existing_lidar = frame["lidar"]
            if existing_lidar is not None:
                if _is_same_source_revision(existing_lidar, item):
                    frame["lidar"] = _newer_revision(existing_lidar, item)
                    continue
                if item.source_id:
                    raise FrameConflict("duplicate lidar")
            frame["lidar"] = item
            continue

        camera = camera_channel(parts, patterns)
        if camera is not None:
            frame = frames.setdefault(stem, {"lidar": None, "cameras": {}})
            existing_camera = frame["cameras"].get(camera)
            if existing_camera is not None:
                if _is_same_source_revision(existing_camera, item):
                    frame["cameras"][camera] = _newer_revision(existing_camera, item)
                    continue
                if item.source_id:
                    raise FrameConflict("duplicate camera")
            frame["cameras"][camera] = item

    grouped = {
        frame_id: GroupedFrame(
            lidar=frame["lidar"],
            cameras=tuple(frame["cameras"].items()),
        )
        for frame_id, frame in frames.items()
    }
    return grouped, calib_items
