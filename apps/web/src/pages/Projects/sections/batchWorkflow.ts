export type BatchStatus =
  | "draft"
  | "active"
  | "pre_annotated"
  | "annotating"
  | "reviewing"
  | "approved"
  | "rejected"
  | "archived";

export type BatchBadgeVariant = "default" | "accent" | "ai" | "warning" | "success" | "danger";

export interface BatchStatusMeta {
  id: BatchStatus;
  label: string;
  variant: BatchBadgeVariant;
}

export const BATCH_STATUS_LIST: readonly BatchStatusMeta[] = [
  { id: "draft", label: "草稿", variant: "default" },
  { id: "active", label: "激活", variant: "accent" },
  { id: "pre_annotated", label: "AI 预标已就绪", variant: "ai" },
  { id: "annotating", label: "标注中", variant: "accent" },
  { id: "reviewing", label: "审核中", variant: "warning" },
  { id: "approved", label: "已通过", variant: "success" },
  { id: "rejected", label: "已退回", variant: "danger" },
  { id: "archived", label: "已归档", variant: "default" },
];

export const BATCH_STATUS_META: Record<BatchStatus, BatchStatusMeta> = Object.fromEntries(
  BATCH_STATUS_LIST.map((item) => [item.id, item]),
) as Record<BatchStatus, BatchStatusMeta>;

export const BATCH_STATUS_LABELS: Record<BatchStatus, string> = Object.fromEntries(
  BATCH_STATUS_LIST.map((item) => [item.id, item.label]),
) as Record<BatchStatus, string>;

export const BATCH_STATUS_BADGE_VARIANT: Record<BatchStatus, BatchBadgeVariant> =
  Object.fromEntries(BATCH_STATUS_LIST.map((item) => [item.id, item.variant])) as Record<
    BatchStatus,
    BatchBadgeVariant
  >;
