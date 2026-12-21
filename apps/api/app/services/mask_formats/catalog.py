from __future__ import annotations

from typing import Any

from app.schemas.mask_format import (
    FormatExportCapability,
    FormatImportCapability,
)
from app.services.mask_formats.adapters import (
    LegacyPackagingAdapter,
    NativeJsonAdapter,
)
from app.services.mask_formats.contracts import (
    FormatDescriptor,
    FormatMediaOverride,
)
from app.services.mask_formats.image_adapters import (
    IMAGE_IMPORT_PARSERS,
    ImageMaskImportAdapter,
)
from app.services.mask_formats.image_export import IMAGE_EXPORT_RENDERERS
from app.services.mask_formats.image_parsers import IMAGE_IMPORT_BATCH_PARSERS
from app.services.mask_formats.registry import MaskFormatRegistry
from app.services.mask_formats.video_adapters import (
    VIDEO_IMPORT_PARSERS,
    VideoMaskFormatAdapter,
)

_YOLO_GROUP = "yolo"
_YOLO_GROUP_LABEL = "YOLO"
_YOLO_GROUP_DESCRIPTION = "按标注几何选变体，可多选。"
_TRAINING_YOLO_REQUIRED_BY = frozenset({"training:ultralytics-yolo"})

_OVERLAP_POLICY_ENUM = ["error", "z_order", "larger_area", "smaller_area"]


def _object_schema(
    properties: dict[str, dict[str, Any]],
    *,
    required: list[str] | None = None,
) -> dict[str, Any]:
    schema: dict[str, Any] = {
        "type": "object",
        "additionalProperties": False,
        "properties": properties,
    }
    if required:
        schema["required"] = required
    return schema


def _frame_base_schema(
    key: str,
    *,
    default: int,
    title: str,
    description: str,
) -> dict[str, Any]:
    return _object_schema(
        {
            key: {
                "type": "integer",
                "title": title,
                "description": description,
                "enum": [0, 1],
                "default": default,
            }
        }
    )


_LABEL_STUDIO_BRUSH_IMPORT_OPTIONS = _object_schema(
    {
        "data_key": {
            "type": "string",
            "title": "图像字段名",
            "description": "Label Studio 任务 data 对象中存放图像路径的字段名。",
            "default": "image",
            "minLength": 1,
        },
        "from_name": {
            "type": "string",
            "title": "标注控件名（from_name）",
            "description": "BrushLabels 标注结果中的 from_name 字段。",
            "default": "brush",
            "minLength": 1,
        },
        "to_name": {
            "type": "string",
            "title": "目标对象名（to_name）",
            "description": "BrushLabels 标注结果关联的 to_name 字段。",
            "default": "image",
            "minLength": 1,
        },
    }
)

_INDEXED_PNG_EXPORT_OPTIONS = _object_schema(
    {
        "indexed_overlap_policy": {
            "type": "string",
            "title": "实例重叠处理",
            "description": "当同一张图像内多个实例掩码像素重叠时的合并策略。",
            "enum": _OVERLAP_POLICY_ENUM,
            "default": "error",
        }
    }
)

_VIDEO_OVERLAP_EXPORT_OPTIONS = _object_schema(
    {
        "video_overlap_policy": {
            "type": "string",
            "title": "视频实例重叠处理",
            "description": "单帧索引 PNG 中多实例像素重叠时的合并策略。",
            "enum": _OVERLAP_POLICY_ENUM,
            "default": "error",
        }
    }
)

_YOUTUBE_VOS_IMPORT_OPTIONS = _object_schema(
    {
        "sparse_gap_policy": {
            "type": "string",
            "title": "稀疏帧策略",
            "description": "未标注中间帧的处理方式（outside_gaps 记为离场，nearest_hold 保持最近关键帧）。",
            "enum": ["outside_gaps", "nearest_hold"],
            "default": "outside_gaps",
        }
    },
    required=["sparse_gap_policy"],
)

_YOLO_PREDICTION_IMPORT_OPTIONS = _object_schema(
    {
        "yolo_variant": {
            "type": "string",
            "title": "YOLO 变体",
            "description": "YOLO 预测文件的标注几何类型（det 检测框，obb 旋转框，seg 分割多边形）。",
            "enum": ["det", "obb", "seg"],
            "default": "det",
        }
    }
)

_COCO_FRAMES_IMPORT_OPTIONS = _frame_base_schema(
    "frame_base",
    default=1,
    title="帧号基准",
    description="导入标注中帧编号的起始值（0 表示 0-based，1 表示 1-based）。",
)

_MOTS_IMPORT_OPTIONS = _frame_base_schema(
    "frame_base",
    default=0,
    title="帧号基准",
    description="导入标注中帧编号的起始值（0 表示 0-based，1 表示 1-based）。",
)

_MOTS_EXPORT_OPTIONS = _frame_base_schema(
    "mots_frame_base",
    default=0,
    title="MOTS 导出帧号基准",
    description="导出 MOTS 标注时的帧编号起始值（0 表示 0-based，1 表示 1-based）。",
)


_DESCRIPTORS = [
    FormatDescriptor(
        format_id="coco",
        group="coco",
        group_label="COCO",
        group_description="按项目选择图像标注、视频逐帧分割或多相机投影。",
        label="COCO",
        description="通用检测 / 分割 / 关键点，单 annotations.json。",
        adapter_version="2.0.0",
        manifest_version="1",
        media_types=frozenset({"image"}),
        import_capability=FormatImportCapability(
            targets=["annotations", "predictions"],
            accept=[".json"],
            host_panels=["prediction_default_image_size"],
        ),
        export_capability=FormatExportCapability(),
    ),
    FormatDescriptor(
        format_id="yolo-det",
        label="YOLO 检测",
        description="使用归一化矩形框进行目标检测。",
        group=_YOLO_GROUP,
        group_label=_YOLO_GROUP_LABEL,
        group_description=_YOLO_GROUP_DESCRIPTION,
        adapter_version="1.0.0",
        manifest_version="1",
        media_types=frozenset({"image"}),
        import_capability=FormatImportCapability(
            targets=["annotations", "predictions"],
            accept=[".zip"],
        ),
        export_capability=FormatExportCapability(),
        required_by=_TRAINING_YOLO_REQUIRED_BY,
    ),
    FormatDescriptor(
        format_id="yolo-obb",
        label="YOLO 旋转框",
        description="用四个角点表示旋转框。",
        group=_YOLO_GROUP,
        group_label=_YOLO_GROUP_LABEL,
        group_description=_YOLO_GROUP_DESCRIPTION,
        adapter_version="1.0.0",
        manifest_version="1",
        media_types=frozenset({"image"}),
        import_capability=FormatImportCapability(
            targets=["annotations", "predictions"],
            accept=[".zip"],
        ),
        export_capability=FormatExportCapability(),
    ),
    FormatDescriptor(
        format_id="yolo-seg",
        label="YOLO 分割",
        description="使用归一化多边形，导出时可转换 Mask。",
        group=_YOLO_GROUP,
        group_label=_YOLO_GROUP_LABEL,
        group_description=_YOLO_GROUP_DESCRIPTION,
        adapter_version="2.0.0",
        manifest_version="1",
        media_types=frozenset({"image"}),
        import_capability=FormatImportCapability(
            targets=["annotations", "predictions"],
            accept=[".zip"],
        ),
        export_capability=FormatExportCapability(),
        required_by=_TRAINING_YOLO_REQUIRED_BY,
    ),
    FormatDescriptor(
        format_id="video_json",
        group="native-json",
        group_label="YOAO 原生 JSON",
        group_description="保留项目配置与标注，视频还可单独导出关键帧或所有帧轨迹。",
        label="视频轨迹 JSON",
        description="平台视频轨迹 JSON，可选关键帧或展开所有帧。",
        adapter_version="1.0.0",
        manifest_version="1",
        media_types=frozenset({"video"}),
        export_capability=FormatExportCapability(
            host_panels=["video_frame_mode"],
        ),
    ),
    FormatDescriptor(
        format_id="yolo-frames-det",
        group=_YOLO_GROUP,
        group_label=_YOLO_GROUP_LABEL,
        group_description=_YOLO_GROUP_DESCRIPTION,
        label="YOLO 逐帧",
        description="按采样间隔抽帧，导出检测训练标注。",
        adapter_version="1.0.0",
        manifest_version="1",
        media_types=frozenset({"video"}),
        export_capability=FormatExportCapability(),
    ),
    FormatDescriptor(
        format_id="yolo-frames-seg",
        group=_YOLO_GROUP,
        group_label=_YOLO_GROUP_LABEL,
        group_description=_YOLO_GROUP_DESCRIPTION,
        label="YOLO 逐帧分割",
        description="按采样间隔抽帧，仅支持多边形；其他形状需调整导出格式。",
        adapter_version="1.0.0",
        manifest_version="1",
        media_types=frozenset({"video"}),
        export_capability=FormatExportCapability(),
    ),
    FormatDescriptor(
        format_id="coco-frames-seg",
        group="coco",
        group_label="COCO",
        group_description="按项目选择图像标注、视频逐帧分割或多相机投影。",
        label="COCO 逐帧分割",
        description="按采样间隔抽帧，支持多边形和 Mask；其他形状需调整导出格式。",
        adapter_version="2.0.0",
        manifest_version="1",
        media_types=frozenset({"video"}),
        import_capability=FormatImportCapability(
            targets=["annotations"],
            accept=[".json", ".zip"],
            options=_COCO_FRAMES_IMPORT_OPTIONS,
        ),
        export_capability=FormatExportCapability(),
    ),
    FormatDescriptor(
        format_id="davis",
        label="DAVIS Mask",
        description="按采样间隔导出原尺寸索引 PNG；同一视频内对象编号稳定。",
        adapter_version="2.0.0",
        manifest_version="1",
        media_types=frozenset({"video"}),
        import_capability=FormatImportCapability(
            targets=["annotations"],
            accept=[".zip"],
        ),
        export_capability=FormatExportCapability(
            options=_VIDEO_OVERLAP_EXPORT_OPTIONS,
        ),
    ),
    FormatDescriptor(
        format_id="youtube-vos",
        label="YouTube-VOS",
        description="只导出 Mask 关键帧；导入时需选择未标注帧的处理方式。",
        adapter_version="1.0.0",
        manifest_version="1",
        media_types=frozenset({"video"}),
        import_capability=FormatImportCapability(
            targets=["annotations"],
            accept=[".zip"],
            options=_YOUTUBE_VOS_IMPORT_OPTIONS,
        ),
        export_capability=FormatExportCapability(
            options=_VIDEO_OVERLAP_EXPORT_OPTIONS,
        ),
    ),
    FormatDescriptor(
        format_id="mots",
        group="mot",
        group_label="MOTChallenge",
        group_description="视频跟踪可选择矩形框 MOT 或掩码 MOTS。",
        label="MOTS",
        description="逐帧导出分割数据，并记录类别、轨迹与帧号的对应关系。",
        adapter_version="1.0.0",
        manifest_version="1",
        media_types=frozenset({"video"}),
        import_capability=FormatImportCapability(
            targets=["annotations"],
            accept=[".zip"],
            options=_MOTS_IMPORT_OPTIONS,
        ),
        export_capability=FormatExportCapability(
            options=_MOTS_EXPORT_OPTIONS,
        ),
    ),
    FormatDescriptor(
        format_id="native_json",
        group="native-json",
        group_label="YOAO 原生 JSON",
        group_description="保留项目配置与标注，视频还可单独导出关键帧或所有帧轨迹。",
        label="原生 JSON",
        description="YOAO 原生交换格式，保留标注形状与项目配置。",
        adapter_version="1.0.0",
        manifest_version="2.0",
        media_types=frozenset({"image", "video", "lidar"}),
        import_capability=FormatImportCapability(
            targets=["annotations", "predictions"],
            accept=[".json"],
        ),
        export_capability=FormatExportCapability(),
        media_overrides={
            "image": FormatMediaOverride(
                description="分别保存预测候选和正式标注，并保留项目配置。",
            ),
            "video": FormatMediaOverride(
                description="保留视频轨迹的受支持标注形状和项目配置。",
            ),
            "lidar": FormatMediaOverride(
                description="YOAO 原生交换格式，保留 3D 几何与项目配置。",
            ),
        },
    ),
    FormatDescriptor(
        format_id="label-studio-brush",
        label="Label Studio Brush",
        description="BrushLabels 官方 RLE，可被 Label Studio 直接消费。",
        adapter_version="1.0.0",
        manifest_version="1",
        media_types=frozenset({"image"}),
        import_capability=FormatImportCapability(
            targets=["annotations"],
            accept=[".json"],
            options=_LABEL_STUDIO_BRUSH_IMPORT_OPTIONS,
        ),
        export_capability=FormatExportCapability(),
    ),
    FormatDescriptor(
        format_id="binary-png",
        group="png-mask",
        group_label="PNG Mask",
        group_description="选择单图调色板索引或逐实例二值掩码。",
        label="逐实例 Binary PNG",
        description="每个实例独立 0/255 PNG，无损保留重叠。",
        adapter_version="1.0.0",
        manifest_version="1",
        media_types=frozenset({"image"}),
        import_capability=FormatImportCapability(
            targets=["annotations"],
            accept=[".zip"],
        ),
        export_capability=FormatExportCapability(),
    ),
    FormatDescriptor(
        format_id="indexed-png",
        group="png-mask",
        group_label="PNG Mask",
        group_description="选择单图调色板索引或逐实例二值掩码。",
        label="Indexed PNG",
        description="每张图用一张索引 PNG 区分实例；重叠时需选择处理方式。",
        adapter_version="1.0.0",
        manifest_version="1",
        media_types=frozenset({"image"}),
        import_capability=FormatImportCapability(
            targets=["annotations"],
            accept=[".zip"],
        ),
        export_capability=FormatExportCapability(
            options=_INDEXED_PNG_EXPORT_OPTIONS,
        ),
    ),
    FormatDescriptor(
        format_id="yolo",
        group=_YOLO_GROUP,
        group_label=_YOLO_GROUP_LABEL,
        group_description=_YOLO_GROUP_DESCRIPTION,
        label="YOLO",
        description="YOLO 预测导入及兼容旧版检测导出别名。",
        adapter_version="1.0.0",
        manifest_version="1",
        media_types=frozenset({"image"}),
        import_capability=FormatImportCapability(
            targets=["predictions"],
            accept=[".zip"],
            options=_YOLO_PREDICTION_IMPORT_OPTIONS,
        ),
        export_capability=FormatExportCapability(
            ui_visible=False,
        ),
    ),
    FormatDescriptor(
        format_id="voc",
        label="Pascal VOC",
        description="Pascal VOC XML 检测标注同步下载包。",
        adapter_version="1.0.0",
        manifest_version="1",
        media_types=frozenset({"image"}),
        export_capability=FormatExportCapability(
            delivery="sync_download",
            supports_task_selection=False,
            ui_visible=False,
        ),
    ),
    FormatDescriptor(
        format_id="mot",
        group="mot",
        group_label="MOTChallenge",
        group_description="视频跟踪可选择矩形框 MOT 或掩码 MOTS。",
        label="MOT",
        description="MOT 16/17/20 跟踪评测格式，按采样网格重排帧号。",
        adapter_version="1.0.0",
        manifest_version="1",
        media_types=frozenset({"video"}),
        export_capability=FormatExportCapability(),
    ),
    FormatDescriptor(
        format_id="kitti",
        label="KITTI",
        description="KITTI Tracking 2D labels，适配 KITTI 工具链。",
        adapter_version="1.0.0",
        manifest_version="1",
        media_types=frozenset({"video", "lidar"}),
        export_capability=FormatExportCapability(
            supports_task_selection=False,
        ),
        media_overrides={
            "video": FormatMediaOverride(
                label="KITTI",
                description="KITTI Tracking 2D labels，适配 KITTI 工具链。",
            ),
            "lidar": FormatMediaOverride(
                label="KITTI 3D",
                description="逐帧 label_2 + calib，输出 KITTI camera 坐标。",
                export_host_panels=("lidar_camera_role", "lidar_preflight"),
            ),
        },
    ),
    FormatDescriptor(
        format_id="coco-multicamera",
        group="coco",
        group_label="COCO",
        group_description="按项目选择图像标注、视频逐帧分割或多相机投影。",
        label="Multi-camera COCO",
        description="合并全部相机的持久化人工 2D 框，不使用 3D 投影补齐。",
        adapter_version="1.0.0",
        manifest_version="1",
        media_types=frozenset({"lidar"}),
        export_capability=FormatExportCapability(
            host_panels=["lidar_preflight"],
            supports_task_selection=False,
        ),
    ),
    FormatDescriptor(
        format_id="nuscenes",
        label="nuScenes",
        description="官方 13 表 + 原始媒体清单，仅允许完整可信的 nuScenes Scene。",
        adapter_version="2.0.0",
        manifest_version="2",
        media_types=frozenset({"lidar"}),
        export_capability=FormatExportCapability(
            host_panels=["lidar_preflight"],
            supports_task_selection=False,
        ),
    ),
    FormatDescriptor(
        format_id="pointmask",
        label="Point Mask",
        description="逐点 uint32 label + 类别映射，适配 3D 分割训练前处理。",
        adapter_version="1.0.0",
        manifest_version="1",
        media_types=frozenset({"lidar"}),
        export_capability=FormatExportCapability(
            supports_task_selection=False,
        ),
    ),
]


_VIDEO_FORMAT_IDS = frozenset({"coco-frames-seg", "davis", "youtube-vos", "mots"})

registry = MaskFormatRegistry()
for descriptor in _DESCRIPTORS:
    renderer = IMAGE_EXPORT_RENDERERS.get(descriptor.format_id)
    import_parser = IMAGE_IMPORT_BATCH_PARSERS.get(descriptor.format_id)
    if descriptor.format_id == "native_json":
        adapter = NativeJsonAdapter(descriptor, export_renderer=renderer)
    elif descriptor.format_id in IMAGE_IMPORT_PARSERS:
        adapter = ImageMaskImportAdapter(
            descriptor,
            IMAGE_IMPORT_PARSERS[descriptor.format_id],
            import_parser=import_parser,
            export_renderer=renderer,
            needs_dataset_items_cache=descriptor.format_id == "coco",
        )
    elif descriptor.format_id in _VIDEO_FORMAT_IDS:
        adapter = VideoMaskFormatAdapter(
            descriptor, VIDEO_IMPORT_PARSERS[descriptor.format_id]
        )
    else:
        adapter = LegacyPackagingAdapter(
            descriptor,
            import_parser=import_parser,
            export_renderer=renderer,
        )
    registry.register(adapter)
