export interface TaskStatusMeta {
  label: string;
  badgeVariant: "success" | "warning" | "danger" | "accent" | "ai" | "outline";
  barClassName: string;
  chartColorVar: string;
}

export const EMPTY_VALUE = "—";

export const DM_SELECT_CLASS =
  "h-(--sc-ctrl-h-sm) w-full min-w-0 appearance-none rounded-md border border-input bg-card px-(--sc-ctrl-px-sm) text-sm leading-none text-foreground disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground disabled:opacity-50 aria-invalid:border-destructive";

export const TASK_STATUS_META: Record<string, TaskStatusMeta> = {
  pending: {
    label: "待标注",
    badgeVariant: "accent",
    barClassName: "bg-chart-1",
    chartColorVar: "var(--sc-chart-1)",
  },
  in_progress: {
    label: "标注中",
    badgeVariant: "ai",
    barClassName: "bg-chart-4",
    chartColorVar: "var(--sc-chart-4)",
  },
  review: {
    label: "待审核",
    badgeVariant: "warning",
    barClassName: "bg-chart-amber",
    chartColorVar: "var(--sc-chart-amber)",
  },
  completed: {
    label: "已完成",
    badgeVariant: "success",
    barClassName: "bg-chart-emerald",
    chartColorVar: "var(--sc-chart-emerald)",
  },
  rejected: {
    label: "已退回",
    badgeVariant: "danger",
    barClassName: "bg-chart-rose",
    chartColorVar: "var(--sc-chart-rose)",
  },
  uploading: {
    label: "上传中",
    badgeVariant: "outline",
    barClassName: "bg-chart-sky",
    chartColorVar: "var(--sc-chart-sky)",
  },
};

export const TASK_STATUS_LABELS: Record<string, string> = Object.fromEntries(
  Object.entries(TASK_STATUS_META).map(([key, meta]) => [key, meta.label]),
);

export const ANNOTATION_SOURCE_LABELS: Record<string, string> = {
  manual: "人工标注",
  prediction_based: "接受 AI 预标",
  ai_tracker: "AI 跨帧追踪",
  interpolated: "关键帧插值",
  imported: "外部导入",
  external_import: "外部导入",
};

export const GEOMETRY_LABELS: Record<string, string> = {
  bbox: "2D 矩形框",
  polygon: "多边形",
  polyline: "折线",
  keypoint: "关键点",
  rotated_bbox: "旋转框",
  brush: "画笔掩码",
  mask: "像素掩码",
  raster_mask: "栅格掩码",
  cuboid: "3D 立体框",
  box_3d: "3D 框",
  point_mask_3d: "点云掩码",
  classification: "分类标签",
};

export const TRACK_QUALITY_LABELS: Record<string, string> = {
  missing_keyframes: "缺少关键帧",
  track_identity_mismatch: "轨迹标识不一致",
  inconsistent_class: "类别不一致",
  inconsistent_attributes: "属性不一致",
  multiple_scenes: "跨多个 Scene",
  duplicate_frame: "同帧重复",
  duplicate_keyframe: "关键帧重复",
};

export const CONFIDENCE_BUCKET_LABELS: Record<string, string> = {
  lt_025: "0–24%",
  "025_049": "25–49%",
  "050_074": "50–74%",
  gte_075: "75–100%",
};

export const VIEW_VISIBILITY_LABELS: Record<"builtin" | "project" | "private", string> = {
  builtin: "内置视图",
  project: "项目共享",
  private: "仅自己",
};

export function getTaskStatusMeta(status: string): TaskStatusMeta {
  return (
    TASK_STATUS_META[status] ?? {
      label: status,
      badgeVariant: "outline",
      barClassName: "bg-chart-1",
      chartColorVar: "var(--sc-chart-1)",
    }
  );
}

export function formatAnnotationSource(source: string | null | undefined): string {
  if (!source) return EMPTY_VALUE;
  return ANNOTATION_SOURCE_LABELS[source] ?? source;
}

export function formatGeometryType(geometry: string | null | undefined): string {
  if (!geometry) return EMPTY_VALUE;
  return GEOMETRY_LABELS[geometry] ?? geometry;
}

export function formatTrackQualityIssue(issue: string): string {
  return TRACK_QUALITY_LABELS[issue] ?? issue;
}

export function formatViewVisibility(visibility: "builtin" | "project" | "private"): string {
  return VIEW_VISIBILITY_LABELS[visibility];
}
