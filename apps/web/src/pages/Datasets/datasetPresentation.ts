import type { DatasetAvailabilityState, DatasetItemResponse } from "@/api/datasets";

export const DATASET_TYPE_LABELS: Record<string, string> = {
  image: "图像",
  video: "视频",
  point_cloud: "3D 点云",
  multimodal: "多模态",
  other: "其他",
};

export const ITEM_FILE_TYPE_LABELS: Record<string, string> = {
  image: "图像",
  video: "视频",
  point_cloud: "3D 点云",
  multimodal: "多模态",
  other: "其他",
};

export const AVAILABILITY_REASON_LABELS: Record<string, string> = {
  verified_observation: "已通过最近一次观测核验",
  unverified: "尚未完成内容核验",
  source_missing: "源文件缺失或已移走",
  file_missing: "源文件缺失或已移走",
  path_unavailable: "源路径不可达",
  permission_denied: "源文件访问被拒绝",
  filesystem_unavailable: "文件系统不可用",
  content_mismatch: "文件内容与已登记摘要不一致",
  source_changed: "源文件观测已变化，待人工确认",
  directory_identity_changed: "目录身份已变化",
  root_identity_changed: "存储根身份已变化",
  source_disabled: "目录来源已停用",
  source_unregistered: "目录来源已注销",
  location_disabled: "存储位置已停用",
  location_unavailable: "存储位置不可用",
  preview_only: "仅只读预览可用",
};

export type BadgeStatusVariant =
  | "default"
  | "success"
  | "warning"
  | "danger"
  | "accent"
  | "ai"
  | "outline";

export const AVAILABILITY_BADGE_VARIANT: Record<DatasetAvailabilityState, BadgeStatusVariant> = {
  verified: "success",
  preview_only: "accent",
  unverified: "default",
  missing: "danger",
  changed: "warning",
  unavailable: "danger",
};

export const TRAINING_VERSION_STATUS_META: Record<
  string,
  { label: string; variant: BadgeStatusVariant }
> = {
  pending: { label: "待构建", variant: "warning" },
  running: { label: "构建中", variant: "warning" },
  ready: { label: "已就绪", variant: "success" },
  failed: { label: "构建失败", variant: "danger" },
  cancelled: { label: "已取消", variant: "default" },
};

export function datasetTypeLabel(dataType: string | null | undefined): string {
  if (!dataType) return "其他";
  return DATASET_TYPE_LABELS[dataType] ?? dataType;
}

export function itemFileTypeLabel(fileType: DatasetItemResponse["file_type"] | string): string {
  return ITEM_FILE_TYPE_LABELS[fileType] ?? fileType;
}

export function formatByteSize(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDateZh(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
}

export function formatDateTimeZh(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(iso));
}
