"""Authoritative DatasetSource modality capabilities, format presets, and read budgets.

Separates scan candidates, byte-level content verification, registration readiness,
and workbench renderability so neither backend write paths nor Web UI open unverified
modalities prematurely.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

ModalityKind = Literal["image", "video", "point_cloud", "multimodal", "other"]
FileKind = Literal["image", "video", "point_cloud", "calib"]


@dataclass(frozen=True, slots=True)
class ReadBudget:
    file_kind: FileKind
    max_bytes: int
    copy_seconds: int
    wait_seconds: int
    response_seconds: int
    lease_seconds: int
    lease_renew_interval_seconds: int
    concurrency_slots: int
    max_process_stage_bytes: int


@dataclass(frozen=True, slots=True)
class FormatPreset:
    id: str
    label: str
    file_kind: FileKind
    extensions: tuple[str, ...]
    globs: tuple[str, ...]
    default_selected: bool = True
    requires_explicit_layout: bool = False


@dataclass(frozen=True, slots=True)
class ModalityCapability:
    data_type: ModalityKind
    mount_supported: bool
    scan_candidate: bool
    content_verified: bool
    registrable_reference: bool
    registrable_managed_copy: bool
    renderable_reference: bool
    renderable_managed_copy: bool
    supports_temporal_mount: bool
    formats: tuple[FormatPreset, ...]
    max_bytes: int | None
    notes: str | None = None


def ci_glob(extension: str) -> str:
    """Build a valid fnmatchcase case-insensitive glob such as '*.[jJ][pP][gG]'."""
    ext = extension.lstrip(".")
    parts = [f"[{c.lower()}{c.upper()}]" if c.isalpha() else c for c in ext]
    return "*." + "".join(parts)


READ_BUDGETS: dict[FileKind, ReadBudget] = {
    "image": ReadBudget(
        file_kind="image",
        max_bytes=64 * 1024 * 1024,
        copy_seconds=10,
        wait_seconds=15,
        response_seconds=30,
        lease_seconds=60,
        lease_renew_interval_seconds=20,
        concurrency_slots=4,
        max_process_stage_bytes=256 * 1024 * 1024,
    ),
    "point_cloud": ReadBudget(
        file_kind="point_cloud",
        max_bytes=512 * 1024 * 1024,
        copy_seconds=90,
        wait_seconds=120,
        response_seconds=180,
        lease_seconds=180,
        lease_renew_interval_seconds=30,
        concurrency_slots=2,
        max_process_stage_bytes=1024 * 1024 * 1024,
    ),
    "video": ReadBudget(
        file_kind="video",
        max_bytes=5 * 1024 * 1024 * 1024,
        copy_seconds=600,
        wait_seconds=660,
        response_seconds=900,
        lease_seconds=180,
        lease_renew_interval_seconds=30,
        concurrency_slots=1,
        max_process_stage_bytes=6 * 1024 * 1024 * 1024,
    ),
    "calib": ReadBudget(
        file_kind="calib",
        max_bytes=4 * 1024 * 1024,
        copy_seconds=10,
        wait_seconds=15,
        response_seconds=30,
        lease_seconds=60,
        lease_renew_interval_seconds=20,
        concurrency_slots=4,
        max_process_stage_bytes=64 * 1024 * 1024,
    ),
}

PROCESS_TOTAL_STAGE_BYTES = 8 * 1024 * 1024 * 1024

IMAGE_FORMATS: tuple[FormatPreset, ...] = (
    FormatPreset(
        id="jpeg",
        label="JPG / JPEG",
        file_kind="image",
        extensions=(".jpg", ".jpeg"),
        globs=(ci_glob("jpg"), ci_glob("jpeg")),
    ),
    FormatPreset(
        id="png",
        label="PNG",
        file_kind="image",
        extensions=(".png",),
        globs=(ci_glob("png"),),
    ),
    FormatPreset(
        id="webp",
        label="WebP",
        file_kind="image",
        extensions=(".webp",),
        globs=(ci_glob("webp"),),
    ),
)

VIDEO_FORMATS: tuple[FormatPreset, ...] = (
    FormatPreset(
        id="mp4",
        label="MP4",
        file_kind="video",
        extensions=(".mp4",),
        globs=(ci_glob("mp4"),),
    ),
    FormatPreset(
        id="mov",
        label="MOV",
        file_kind="video",
        extensions=(".mov",),
        globs=(ci_glob("mov"),),
    ),
    FormatPreset(
        id="mkv",
        label="MKV",
        file_kind="video",
        extensions=(".mkv",),
        globs=(ci_glob("mkv"),),
    ),
    FormatPreset(
        id="avi",
        label="AVI",
        file_kind="video",
        extensions=(".avi",),
        globs=(ci_glob("avi"),),
    ),
    FormatPreset(
        id="webm",
        label="WebM",
        file_kind="video",
        extensions=(".webm",),
        globs=(ci_glob("webm"),),
    ),
)

POINT_CLOUD_FORMATS: tuple[FormatPreset, ...] = (
    FormatPreset(
        id="pcd",
        label="PCD",
        file_kind="point_cloud",
        extensions=(".pcd",),
        globs=(ci_glob("pcd"),),
    ),
    FormatPreset(
        id="ply",
        label="PLY",
        file_kind="point_cloud",
        extensions=(".ply",),
        globs=(ci_glob("ply"),),
    ),
    FormatPreset(
        id="bin",
        label="BIN",
        file_kind="point_cloud",
        extensions=(".bin",),
        globs=(ci_glob("bin"),),
        requires_explicit_layout=True,
    ),
    FormatPreset(
        id="las",
        label="LAS",
        file_kind="point_cloud",
        extensions=(".las",),
        globs=(ci_glob("las"),),
    ),
    FormatPreset(
        id="laz",
        label="LAZ",
        file_kind="point_cloud",
        extensions=(".laz",),
        globs=(ci_glob("laz"),),
        default_selected=False,
    ),
)

CALIB_FORMATS: tuple[FormatPreset, ...] = (
    FormatPreset(
        id="calib_json",
        label="JSON 标定",
        file_kind="calib",
        extensions=(".json",),
        globs=(ci_glob("json"),),
        default_selected=False,
    ),
    FormatPreset(
        id="calib_txt",
        label="TXT 标定",
        file_kind="calib",
        extensions=(".txt",),
        globs=(ci_glob("txt"),),
        default_selected=False,
    ),
    FormatPreset(
        id="calib_yaml",
        label="YAML 标定",
        file_kind="calib",
        extensions=(".yaml", ".yml"),
        globs=(ci_glob("yaml"), ci_glob("yml")),
        default_selected=False,
    ),
)

BIN_POINT_LAYOUTS: dict[str, tuple[int, tuple[str, ...]]] = {
    "xyz_f32": (12, ("x", "y", "z")),
    "xyzi_f32": (16, ("x", "y", "z", "intensity")),
    "xyzir_f32": (20, ("x", "y", "z", "intensity", "ring")),
    "xyzrgb_f32": (24, ("x", "y", "z", "r", "g", "b")),
}

PLAYABLE_VIDEO_CONTAINERS = frozenset({"mp4", "mov", "matroska", "webm", "avi"})
PLAYABLE_VIDEO_CODECS = frozenset(
    {"h264", "hevc", "h265", "vp8", "vp9", "av1", "mpeg4", "mjpeg"}
)

EXTENSION_TO_FILE_KIND: dict[str, FileKind] = {
    ext: preset.file_kind
    for preset in (*IMAGE_FORMATS, *VIDEO_FORMATS, *POINT_CLOUD_FORMATS, *CALIB_FORMATS)
    for ext in preset.extensions
}

MULTIMODAL_FORMATS: tuple[FormatPreset, ...] = (
    *POINT_CLOUD_FORMATS,
    *IMAGE_FORMATS,
    FormatPreset(
        id="mp4",
        label="MP4",
        file_kind="video",
        extensions=(".mp4",),
        globs=(ci_glob("mp4"),),
        default_selected=False,
    ),
    *CALIB_FORMATS,
)

MODALITY_CAPABILITIES: dict[ModalityKind, ModalityCapability] = {
    "image": ModalityCapability(
        data_type="image",
        mount_supported=True,
        scan_candidate=True,
        content_verified=True,
        registrable_reference=True,
        registrable_managed_copy=True,
        renderable_reference=True,
        renderable_managed_copy=True,
        supports_temporal_mount=False,
        formats=IMAGE_FORMATS,
        max_bytes=READ_BUDGETS["image"].max_bytes,
        notes="单帧 JPEG / PNG / WebP，上限 64 MiB / 3200 万像素。",
    ),
    "video": ModalityCapability(
        data_type="video",
        mount_supported=True,
        scan_candidate=True,
        content_verified=True,
        registrable_reference=True,
        registrable_managed_copy=True,
        renderable_reference=True,
        renderable_managed_copy=True,
        supports_temporal_mount=False,
        formats=VIDEO_FORMATS,
        max_bytes=READ_BUDGETS["video"].max_bytes,
        notes="MP4 / MOV / MKV / AVI / WebM，上限 5 GiB，入库前核验容器与可播放视频流。",
    ),
    "point_cloud": ModalityCapability(
        data_type="point_cloud",
        mount_supported=True,
        scan_candidate=True,
        content_verified=True,
        registrable_reference=True,
        registrable_managed_copy=True,
        renderable_reference=True,
        renderable_managed_copy=True,
        supports_temporal_mount=True,
        formats=(*POINT_CLOUD_FORMATS, *CALIB_FORMATS),
        max_bytes=READ_BUDGETS["point_cloud"].max_bytes,
        notes="PCD / PLY / BIN / LAS，上限 512 MiB；BIN 须显式声明布局与坐标系；LAZ 需额外解码插件。",
    ),
    "multimodal": ModalityCapability(
        data_type="multimodal",
        mount_supported=True,
        scan_candidate=True,
        content_verified=True,
        registrable_reference=True,
        registrable_managed_copy=True,
        renderable_reference=True,
        renderable_managed_copy=True,
        supports_temporal_mount=True,
        formats=MULTIMODAL_FORMATS,
        max_bytes=READ_BUDGETS["video"].max_bytes,
        notes="支持点云、相机图像、视频与标定伴随文件；须形成合法帧关系后方可关联 LiDAR 项目。",
    ),
    "other": ModalityCapability(
        data_type="other",
        mount_supported=False,
        scan_candidate=False,
        content_verified=False,
        registrable_reference=False,
        registrable_managed_copy=False,
        renderable_reference=False,
        renderable_managed_copy=False,
        supports_temporal_mount=False,
        formats=(),
        max_bytes=None,
        notes="仅支持本地上传，不提供任意文件持续挂载。",
    ),
}


def classify_extension(relative_path: str) -> FileKind | None:
    lower = relative_path.rsplit("/", 1)[-1].strip().lower()
    dot = lower.rfind(".")
    if dot <= 0:
        return None
    return EXTENSION_TO_FILE_KIND.get(lower[dot:])


def is_file_kind_allowed_for_dataset(
    dataset_data_type: str, file_kind: FileKind | None
) -> bool:
    if file_kind is None:
        return False
    if dataset_data_type == "image":
        return file_kind == "image"
    if dataset_data_type == "video":
        return file_kind == "video"
    if dataset_data_type == "point_cloud":
        return file_kind in {"point_cloud", "calib"}
    if dataset_data_type == "multimodal":
        return file_kind in {"image", "video", "point_cloud", "calib"}
    return False


def budget_for_file(
    dataset_data_type: str, relative_path: str | None = None
) -> ReadBudget:
    """Resolve the strict bounded ReadBudget for a dataset/path without widening image limits."""
    if dataset_data_type == "image":
        return READ_BUDGETS["image"]
    if relative_path:
        kind: FileKind | None = (
            relative_path  # type: ignore[assignment]
            if relative_path in READ_BUDGETS
            else classify_extension(relative_path)
        )
        if kind is not None and is_file_kind_allowed_for_dataset(
            dataset_data_type, kind
        ):
            return READ_BUDGETS[kind]
    if dataset_data_type == "video":
        return READ_BUDGETS["video"]
    if dataset_data_type == "point_cloud":
        return READ_BUDGETS["point_cloud"]
    if dataset_data_type == "multimodal":
        return READ_BUDGETS["point_cloud"]
    return READ_BUDGETS["image"]


def is_registration_enabled(dataset_data_type: str, ownership_mode: str) -> bool:
    cap = MODALITY_CAPABILITIES.get(dataset_data_type)  # type: ignore[arg-type]
    if cap is None:
        return False
    if ownership_mode == "reference":
        return cap.registrable_reference
    if ownership_mode == "managed_copy":
        return cap.registrable_managed_copy
    return False


def require_registration_capability(
    dataset,
    source,
    *,
    has_scenes: bool = False,
) -> None:
    """Shared backend admission gate across single, batch, revision, and periodic sync."""
    from fastapi import HTTPException

    if dataset is None:
        raise HTTPException(409, detail={"code": "source_unavailable"})
    data_type = dataset.data_type
    if data_type == "image":
        if dataset.is_temporal or has_scenes:
            raise HTTPException(
                409, detail={"code": "reference_requires_image_dataset"}
            )
    if not is_registration_enabled(data_type, source.ownership_mode):
        code = (
            "reference_requires_image_dataset"
            if data_type not in {"image", "video", "point_cloud", "multimodal"}
            else "modality_registration_not_enabled"
        )
        raise HTTPException(409, detail={"code": code})


def capabilities_payload() -> dict:
    return {
        "modalities": [
            {
                "data_type": cap.data_type,
                "mount_supported": cap.mount_supported,
                "scan_candidate": cap.scan_candidate,
                "content_verified": cap.content_verified,
                "registrable": {
                    "reference": cap.registrable_reference,
                    "managed_copy": cap.registrable_managed_copy,
                },
                "renderable": {
                    "reference": cap.renderable_reference,
                    "managed_copy": cap.renderable_managed_copy,
                },
                "supports_temporal_mount": cap.supports_temporal_mount,
                "max_bytes": cap.max_bytes,
                "notes": cap.notes,
                "formats": [
                    {
                        "id": fmt.id,
                        "label": fmt.label,
                        "file_kind": fmt.file_kind,
                        "extensions": list(fmt.extensions),
                        "globs": list(fmt.globs),
                        "default_selected": fmt.default_selected,
                        "requires_explicit_layout": fmt.requires_explicit_layout,
                    }
                    for fmt in cap.formats
                ],
            }
            for cap in MODALITY_CAPABILITIES.values()
        ],
        "bin_point_layouts": [
            {"id": layout_id, "stride_bytes": stride, "fields": list(fields)}
            for layout_id, (stride, fields) in BIN_POINT_LAYOUTS.items()
        ],
    }
