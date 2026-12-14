import type { IconName } from "@/components/ui/Icon";
import type { WorkbenchToolIconId } from "@/components/ui/WorkbenchToolIcon";

export type ToolUnitId =
  | "bbox"
  | "polyline"
  | "keypoint"
  | "region"
  | "lidar_box_3d"
  | "point_mask_3d"
  | "rotated_bbox";

export interface ToolUnitGroupSpec {
  id: ToolUnitId;
  label: string;
  hint: string;
  icon: WorkbenchToolIconId;
  tools: ReadonlyArray<string>;
  dataTypes: ReadonlyArray<ProjectDataType>;
  available: boolean;
}

export type ProjectDataType = "image" | "video" | "lidar";

export interface ProjectDataTypeSpec {
  id: ProjectDataType;
  label: string;
  hint: string;
  icon: IconName;
  legacyTypeKey: string;
}

export const PROJECT_DATA_TYPES: ReadonlyArray<ProjectDataTypeSpec> = [
  {
    id: "image",
    label: "图片",
    hint: "图像 · 单张图片标注",
    icon: "image",
    legacyTypeKey: "image-det",
  },
  {
    id: "video",
    label: "视频",
    hint: "视频 · 帧序列标注",
    icon: "video",
    legacyTypeKey: "video-track",
  },
  {
    id: "lidar",
    label: "3D 点云",
    hint: "激光点云 · 3D 框 / 点云分割标注",
    icon: "cube",
    legacyTypeKey: "lidar",
  },
];

export const THREE_D_TOOL_UNIT_IDS: ReadonlyArray<ToolUnitId> = ["lidar_box_3d", "point_mask_3d"];

export const CAMERA_2D_VECTOR_TOOL_UNIT_IDS: ReadonlyArray<ToolUnitId> = [
  "bbox",
  "rotated_bbox",
  "region",
  "polyline",
  "keypoint",
];

const THREE_D_TOOL_UNIT_SET = new Set<ToolUnitId>(THREE_D_TOOL_UNIT_IDS);
const CAMERA_2D_VECTOR_TOOL_UNIT_SET = new Set<ToolUnitId>(CAMERA_2D_VECTOR_TOOL_UNIT_IDS);

export function isThreeDToolUnit(id: ToolUnitId): boolean {
  return THREE_D_TOOL_UNIT_SET.has(id);
}

export function isCamera2DVectorToolUnit(id: ToolUnitId): boolean {
  return CAMERA_2D_VECTOR_TOOL_UNIT_SET.has(id);
}

export function supportsSceneTrack(unit: ToolUnitId): boolean {
  return unit === "lidar_box_3d" || (isCamera2DVectorToolUnit(unit) && unit !== "polyline");
}

export const TOOL_UNIT_GROUPS: ReadonlyArray<ToolUnitGroupSpec> = [
  {
    id: "bbox",
    label: "矩形框 (bbox)",
    hint: "拖框圈选;基础几何",
    icon: "box",
    tools: ["box"],
    dataTypes: ["image", "video", "lidar"],
    available: true,
  },
  {
    id: "polyline",
    label: "折线 (polyline)",
    hint: "开放折线;车道线 / 道路",
    icon: "polyline",
    tools: ["polyline"],
    dataTypes: ["image", "video", "lidar"],
    available: true,
  },
  {
    id: "rotated_bbox",
    label: "旋转框 (OBB)",
    hint: "带角度矩形;遥感 / 文本 / 车辆",
    icon: "rotated-box",
    tools: ["rotated-box"],
    dataTypes: ["image", "video", "lidar"],
    available: true,
  },
  {
    id: "keypoint",
    label: "关键点 (keypoint)",
    hint: "命名节点 + 骨骼连线; COCO 范式姿态 / 部件标注",
    icon: "keypoint",
    tools: ["keypoint"],
    dataTypes: ["image", "video", "lidar"],
    available: true,
  },
  {
    id: "region",
    label: "区域 (polygon + mask)",
    hint: "多边形与笔刷掩码打包;实例分割",
    icon: "polygon",
    tools: ["polygon", "mask"],
    dataTypes: ["image", "video", "lidar"],
    available: true,
  },
  {
    id: "lidar_box_3d",
    label: "3D 立体框",
    hint: "点云 7-DoF 立体框;车辆 / 行人 / 障碍物",
    icon: "3d-box",
    tools: ["lidar_box"],
    dataTypes: ["lidar"],
    available: true,
  },
  {
    id: "point_mask_3d",
    label: "点云分割",
    hint: "框选点云索引集合;细粒度 3D 分割",
    icon: "3d-point-mask",
    tools: ["point_mask"],
    dataTypes: ["lidar"],
    available: true,
  },
];

export function orderedToolUnitsForDataType(
  dataType?: ProjectDataType,
): ReadonlyArray<ToolUnitGroupSpec> {
  const matching = dataType
    ? TOOL_UNIT_GROUPS.filter((g) => g.available && g.dataTypes.includes(dataType))
    : TOOL_UNIT_GROUPS.filter((g) => g.available);
  if (dataType !== "lidar") return matching;
  return [
    ...matching.filter((g) => isThreeDToolUnit(g.id)),
    ...matching.filter((g) => !isThreeDToolUnit(g.id)),
  ];
}

export function toolUnitDisplayLabel(
  unit: ToolUnitId,
  fallback: string,
  dataType?: ProjectDataType,
): string {
  if (dataType === "video") {
    if (unit === "bbox") return "矩形框 / 轨迹";
    if (unit === "region") return "多边形";
    if (unit === "polyline") return "折线";
  }
  if (dataType === "lidar" && unit === "region") {
    return "多边形 (polygon)";
  }
  return fallback;
}

export function getToolUnitGroup(id: ToolUnitId): ToolUnitGroupSpec | undefined {
  return TOOL_UNIT_GROUPS.find((g) => g.id === id);
}

export function defaultEnabledUnits(dt: ProjectDataType): ToolUnitId[] {
  if (dt === "video") return ["bbox"];
  if (dt === "lidar") return ["lidar_box_3d", "point_mask_3d"];
  return ["bbox", "region"];
}

export function dataTypeFromLegacy(typeKey: string): ProjectDataType {
  if (typeKey.startsWith("video")) return "video";
  if (typeKey === "lidar") return "lidar";
  return "image";
}

export function toolUnitFromLegacy(typeKey: string): ToolUnitId {
  if (typeKey === "image-seg") return "region";
  if (typeKey === "lidar") return "lidar_box_3d";
  return "bbox";
}
