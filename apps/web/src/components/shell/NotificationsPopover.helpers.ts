import type { AsyncJob } from "@/api/asyncJobs";
import type { NotificationItem } from "@/api/notifications";
import type { GlobalJobProgress } from "@/hooks/useGlobalPreannotationJobs";

export type NotificationFilter =
  | "all"
  | "async_job"
  | "task"
  | "batch"
  | "annotation_comment"
  | "feedback"
  | "bug_report";

export type NotificationStatusFilter = "all" | "unread" | "active";

export type NotificationGroupKey = "today" | "week" | "earlier";

export const FILTERS: Array<{ key: NotificationFilter; label: string }> = [
  { key: "all", label: "全部" },
  { key: "async_job", label: "后台任务" },
  { key: "task", label: "任务" },
  { key: "batch", label: "批次" },
  { key: "annotation_comment", label: "标注评论" },
  { key: "feedback", label: "问题" },
  { key: "bug_report", label: "反馈" },
];

export const GROUP_LABELS: Record<NotificationGroupKey, string> = {
  today: "今天",
  week: "本周",
  earlier: "更早",
};

export const GROUP_ORDER: NotificationGroupKey[] = ["today", "week", "earlier"];

export type UnifiedNotificationEntry =
  | {
      kind: "notification";
      key: string;
      createdAt: string;
      isActive: false;
      item: NotificationItem;
    }
  | {
      kind: "job";
      key: string;
      createdAt: string;
      isActive: boolean;
      job: AsyncJob;
      liveProgress: GlobalJobProgress | null;
    }
  | {
      kind: "live_preannotation";
      key: string;
      createdAt: string;
      isActive: true;
      liveJob: GlobalJobProgress;
    };

export interface BuildUnifiedNotificationFeedOptions {
  statusFilter?: NotificationStatusFilter;
  typeFilter?: NotificationFilter;
  terminalFallbackJobIds?: ReadonlySet<string>;
}

export function notificationPayloadRecord(payload: unknown): Record<string, unknown> {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return {};
  return payload as Record<string, unknown>;
}

function startOfToday(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function startOfWeek(now: Date): Date {
  const today = startOfToday(now);
  const day = today.getDay();
  const mondayOffset = day === 0 ? -6 : 1 - day;
  const monday = new Date(today);
  monday.setDate(today.getDate() + mondayOffset);
  return monday;
}

function groupKeyForCreatedAt(iso: string, now = new Date()): NotificationGroupKey {
  const ts = new Date(iso);
  if (Number.isNaN(ts.getTime())) return "earlier";
  if (ts >= startOfToday(now)) return "today";
  if (ts >= startOfWeek(now)) return "week";
  return "earlier";
}

export function matchesNotificationTypeFilter(
  targetType: string,
  filter: NotificationFilter,
): boolean {
  if (filter === "all") return true;
  if (filter === "async_job") return targetType === "async_job" || targetType === "export";
  return targetType === filter;
}

export function filterNotificationItems(
  items: NotificationItem[],
  filter: NotificationFilter,
): NotificationItem[] {
  if (filter === "all") return items;
  return items.filter((item) => matchesNotificationTypeFilter(item.target_type, filter));
}

export function groupNotificationItems(
  items: NotificationItem[],
  now = new Date(),
): Record<NotificationGroupKey, NotificationItem[]> {
  return items.reduce<Record<NotificationGroupKey, NotificationItem[]>>(
    (groups, item) => {
      groups[groupKeyForCreatedAt(item.created_at, now)].push(item);
      return groups;
    },
    { today: [], week: [], earlier: [] },
  );
}

function toLivePreannotationMap(
  source?:
    | ReadonlyMap<string, GlobalJobProgress>
    | Readonly<Record<string, GlobalJobProgress>>
    | null,
): Map<string, GlobalJobProgress> {
  if (!source) return new Map();
  if (source instanceof Map) return new Map(source);
  return new Map(Object.entries(source));
}

function timestampMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function buildUnifiedNotificationFeed(
  notifications: readonly NotificationItem[],
  asyncJobs: readonly AsyncJob[],
  livePreannotationSource?:
    | ReadonlyMap<string, GlobalJobProgress>
    | Readonly<Record<string, GlobalJobProgress>>
    | null,
  options: BuildUnifiedNotificationFeedOptions = {},
): UnifiedNotificationEntry[] {
  const statusFilter = options.statusFilter ?? "all";
  const typeFilter = options.typeFilter ?? "all";
  const terminalFallbackJobIds = options.terminalFallbackJobIds;
  const liveMap = toLivePreannotationMap(livePreannotationSource);

  const notifiedJobIds = new Set<string>();
  for (const item of notifications) {
    if (item.target_type === "async_job" || item.target_type === "export") {
      notifiedJobIds.add(item.target_id);
    }
  }

  const entries: UnifiedNotificationEntry[] = [];
  const includeJobs = typeFilter === "all" || typeFilter === "async_job";
  const seenAsyncJobIds = new Set<string>();

  if (includeJobs) {
    for (const job of asyncJobs) {
      seenAsyncJobIds.add(job.id);
      const isActive = job.status === "pending" || job.status === "running";
      if (isActive) {
        if (statusFilter === "unread") continue;
        const candidate = liveMap.get(job.id) ?? null;
        const liveProgress = candidate?.status === "running" ? candidate : null;
        entries.push({
          kind: "job",
          key: `job:${job.id}`,
          createdAt: job.created_at,
          isActive: true,
          job,
          liveProgress,
        });
      } else if (statusFilter === "all") {
        if (notifiedJobIds.has(job.id)) continue;
        if (terminalFallbackJobIds !== undefined && !terminalFallbackJobIds.has(job.id)) continue;
        entries.push({
          kind: "job",
          key: `job:${job.id}`,
          createdAt: job.completed_at ?? job.updated_at ?? job.created_at,
          isActive: false,
          job,
          liveProgress: null,
        });
      }
    }

    if (statusFilter === "all" || statusFilter === "active") {
      for (const liveJob of liveMap.values()) {
        if (liveJob.status !== "running") continue;
        if (seenAsyncJobIds.has(liveJob.job_id) || notifiedJobIds.has(liveJob.job_id)) continue;
        entries.push({
          kind: "live_preannotation",
          key: `ws-job:${liveJob.job_id}`,
          createdAt: new Date(liveJob.receivedAt).toISOString(),
          isActive: true,
          liveJob,
        });
      }
    }
  }

  if (statusFilter !== "active") {
    for (const item of notifications) {
      if (!matchesNotificationTypeFilter(item.target_type, typeFilter)) continue;
      if (statusFilter === "unread" && item.read_at !== null) continue;
      entries.push({
        kind: "notification",
        key: `notif:${item.id}`,
        createdAt: item.created_at,
        isActive: false,
        item,
      });
    }
  }

  entries.sort((left, right) => {
    if (left.isActive !== right.isActive) return left.isActive ? -1 : 1;
    return timestampMs(right.createdAt) - timestampMs(left.createdAt);
  });

  return entries;
}

export function groupUnifiedNotificationEntries(
  entries: readonly UnifiedNotificationEntry[],
  now = new Date(),
): Record<NotificationGroupKey, UnifiedNotificationEntry[]> {
  return entries.reduce<Record<NotificationGroupKey, UnifiedNotificationEntry[]>>(
    (groups, entry) => {
      const groupKey = entry.isActive ? "today" : groupKeyForCreatedAt(entry.createdAt, now);
      groups[groupKey].push(entry);
      return groups;
    },
    { today: [], week: [], earlier: [] },
  );
}

export function relativeTime(iso: string, nowMs = Date.now()): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diff = Math.max(0, (nowMs - ts) / 1000);
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return `${Math.floor(diff / 86400)} 天前`;
}

export function formatFullDateTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleString("zh-CN");
}
