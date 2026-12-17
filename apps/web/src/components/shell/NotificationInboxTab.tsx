import { useMemo, useRef } from "react";
import type { InfiniteData, UseInfiniteQueryResult } from "@tanstack/react-query";
import { Badge } from "@/components/ui/Badge";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon, type IconName } from "@/components/ui/Icon";
import { Button } from "@/components/ui/Button";
import { useElementStyle } from "@/components/ui/useElementStyle";
import { DeferredFilterCombobox } from "@/components/filters/DeferredFilterCombobox";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/shadcn/ui/empty";
import { Skeleton } from "@/components/shadcn/ui/skeleton";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import {
  JOB_KIND_LABEL,
  exportDownloadState,
  jobNotificationVerb,
  jobProgressText,
  jobResultSummary,
  jobStage,
  jobStatusBadgeVariant,
} from "@/components/jobs/asyncJobPresentation";
import { CANCELLABLE_ASYNC_JOB_KINDS, type AsyncJob } from "@/api/asyncJobs";
import type { NotificationItem, NotificationsResponse } from "@/api/notifications";
import type { GlobalJobProgress } from "@/hooks/useGlobalPreannotationJobs";
import { cn } from "@/lib/utils";
import {
  FILTERS,
  GROUP_LABELS,
  GROUP_ORDER,
  buildUnifiedNotificationFeed,
  formatFullDateTime,
  groupUnifiedNotificationEntries,
  notificationPayloadRecord,
  relativeTime,
  type NotificationFilter,
  type NotificationGroupKey,
  type NotificationStatusFilter,
  type UnifiedNotificationEntry,
} from "./NotificationsPopover.helpers";
import {
  JOB_STATUS_LABEL,
  exportResultDetail,
  jobDetail,
  type BackgroundJobsFeed,
} from "./useBackgroundJobsFeed";

export type NotificationReadFilter = NotificationStatusFilter;

type NotificationTone = "default" | "danger" | "success" | "ai" | "accent";

const TONE_CLASS: Record<NotificationTone, string> = {
  default: "bg-muted text-muted-foreground",
  danger: "bg-status-danger-soft text-status-danger",
  success: "bg-status-positive-soft text-status-positive",
  ai: "bg-status-info-soft text-status-info",
  accent: "bg-status-info-alt-soft text-status-info-alt",
};

const INDETERMINATE_JOB_KINDS = new Set([
  "dataset_scan",
  "storage_migration_inventory",
  "storage_migration_copy",
]);

const TYPE_LABEL: Record<string, string> = {
  "bug_report.commented": "评论了反馈",
  "bug_report.status_changed": "更新了反馈状态",
  "bug_report.reopened": "重新打开了反馈",
  "feedback.reply_created": "回复了问题",
  "feedback.status_changed": "更新了问题状态",
  "feedback.comment_mentioned": "在任务留言中提到了你",
  "annotation.comment_mentioned": "在标注评论中提到了你",
  "batch.rejected": "驳回了批次",
  "batch.review_reopened": "重新打开了批次审核",
  "batch.admin_locked": "锁定了批次",
  "batch.admin_unlocked": "解锁了批次",
  "batch.unarchived": "取消归档了批次",
  "task.approved": "通过了任务",
  "task.rejected": "退回了任务",
  "task.reopened": "重新打开了任务",
  "feedback.reconcile_drift": "反馈双写对账发现不一致",
  "failed_prediction.retry.started": "开始重试失败预测",
  "failed_prediction.retry.succeeded": "失败预测重试成功",
  "failed_prediction.retry.failed": "失败预测重试失败",
  "export.ready": "导出完成",
  "export.failed": "导出失败",
  "job.completed": "后台任务完成",
  "job.failed": "后台任务失败",
  "job.cancelled": "后台任务已取消",
  "user.deactivation_requested": "申请注销账号",
  "user.deactivation_completed": "账号注销完成",
};

const TYPE_FILTER_OPTIONS = FILTERS.map((filter) => ({
  value: filter.key,
  label: filter.label,
}));

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function jobTitle(item: NotificationItem): string {
  const payload = notificationPayloadRecord(item.payload);
  const kind = stringValue(payload.kind);
  if (kind === "batch_predict" || kind === "prediction_retry") {
    return stringValue(payload.ml_backend_name);
  }
  if (kind === "video_tracker") {
    return stringValue(payload.model_key);
  }
  if (kind === "predictions_import" || kind === "mask_format_import") {
    return stringValue(payload.format).toUpperCase();
  }
  if (kind === "dataset_import") {
    return stringValue(payload.dataset_name);
  }
  return "";
}

export function jobSnippet(item: NotificationItem): string {
  const payload = notificationPayloadRecord(item.payload);
  const error = stringValue(payload.error_message);
  if (error) return error;

  const reason = stringValue(payload.reason);
  if (reason === "all_predicted") {
    const skippedCount = payload.skipped_count;
    return `已全部预标，跳过 ${skippedCount ?? 0} 个`;
  }

  const success = payload.success_count;
  const failed = payload.failed_count;
  if (success !== undefined || failed !== undefined) {
    return `成功 ${success ?? 0} / 失败 ${failed ?? 0}`;
  }

  const createdTasks = payload.created_tasks;
  if (createdTasks !== undefined) {
    const total = payload.total;
    return total !== undefined ? `已建任务 ${createdTasks} / ${total}` : `已建任务 ${createdTasks}`;
  }

  const imported = payload.imported;
  const skipped = payload.skipped;
  const errorCount = payload.error_count;
  if (imported !== undefined || skipped !== undefined || errorCount !== undefined) {
    return `导入 ${imported ?? 0} / 跳过 ${skipped ?? 0} / 错误 ${errorCount ?? 0}`;
  }

  return "";
}

function notificationVisual(item: NotificationItem): {
  icon: IconName;
  tone: NotificationTone;
} {
  if (
    item.type === "task.rejected" ||
    item.type.endsWith(".failed") ||
    item.type === "export.failed"
  ) {
    return { icon: "warning", tone: "danger" };
  }
  if (
    item.type === "task.approved" ||
    item.type.endsWith(".succeeded") ||
    item.type.endsWith(".completed") ||
    item.type === "export.ready"
  ) {
    return { icon: "checkCircle", tone: "success" };
  }
  if (item.type.startsWith("job.") || item.type.startsWith("failed_prediction.")) {
    return { icon: "cpu", tone: "ai" };
  }
  if (
    item.type.startsWith("bug_report.") ||
    item.type.startsWith("feedback.") ||
    item.target_type === "annotation_comment"
  ) {
    return { icon: "messageCircle", tone: "accent" };
  }
  if (item.type.startsWith("batch.")) {
    return { icon: "layers", tone: "default" };
  }
  return { icon: "bell", tone: "default" };
}

function JobProgressBar({ pct }: { pct: number }) {
  const scale = Math.min(1, Math.max(0, pct / 100));
  const ref = useElementStyle<HTMLDivElement>({
    transform: `scaleX(${scale})`,
  });
  return (
    <div className="relative h-1 overflow-hidden rounded-full bg-border">
      <div ref={ref} className="sc-progress-fill bg-status-info-alt" />
    </div>
  );
}

type FlatFeedRow =
  | { kind: "header"; groupKey: NotificationGroupKey; label: string }
  | { kind: "entry"; entry: UnifiedNotificationEntry };

interface NotifRowProps {
  item: NotificationItem;
  matchingJob?: AsyncJob;
  onClick: () => void;
  onDelete: () => void;
  deletePending: boolean;
}

function NotifRow({ item, matchingJob, onClick, onDelete, deletePending }: NotifRowProps) {
  const isUnread = item.read_at === null;
  const visual = notificationVisual(item);
  const payload = notificationPayloadRecord(item.payload);
  const actorName = (payload.actor_name as string | undefined) || "系统";
  const fromStatus = payload.from_status as string | undefined;
  const toStatus = payload.to_status as string | undefined;
  const reopen = Boolean(payload.reopen as boolean | undefined);

  const isBatchRejected = item.type === "batch.rejected";
  const isExport = item.target_type === "export";
  const isJob = item.target_type === "async_job";
  const displayId = isBatchRejected
    ? (payload.batch_display_id as string | undefined) || ""
    : isExport
      ? (payload.project_display_id as string | undefined) || ""
      : isJob
        ? stringValue(
            payload.batch_display_id || payload.task_display_id || payload.project_display_id,
          )
        : stringValue(payload.task_display_id) || stringValue(payload.display_id);
  const title = isBatchRejected
    ? (payload.batch_name as string | undefined) || ""
    : isExport
      ? ((payload.format as string | undefined) || "").toUpperCase()
      : isJob
        ? jobTitle(item)
        : (payload.title as string | undefined) || "";
  const errorText = stringValue(payload.error) || stringValue(payload.error_message);
  const exportSource =
    isExport && typeof payload.download_url === "string"
      ? payload
      : (matchingJob?.result ?? payload);
  const exportSummary =
    isExport && item.type === "export.ready" ? exportResultDetail(exportSource) : null;
  const exportDownload =
    isExport && item.type === "export.ready" && "download_url" in exportSource
      ? exportDownloadState(exportSource)
      : null;
  const snippet = isBatchRejected
    ? (payload.feedback as string | undefined) || ""
    : isExport
      ? (payload.error as string | undefined) || (exportSummary ? `ZIP · ${exportSummary}` : "")
      : isJob
        ? jobSnippet(item)
        : stringValue(payload.reject_reason) || stringValue(payload.snippet);
  const isErrorSnippet = Boolean(errorText && snippet === errorText);

  const verb =
    jobNotificationVerb(item.type, payload.kind, payload) ??
    (reopen
      ? "重新打开了反馈"
      : item.type === "bug_report.status_changed" || item.type === "feedback.status_changed"
        ? fromStatus || toStatus
          ? `状态 ${fromStatus ?? ""} → ${toStatus ?? ""}`
          : TYPE_LABEL[item.type] || item.type
        : TYPE_LABEL[item.type] || item.type);

  return (
    <div
      className={cn(
        "group flex flex-col gap-1.5 border-b border-border/60 px-(--sc-pad-panel) py-2.5 transition-colors duration-100 hover:bg-accent",
        isUnread && "bg-selected",
      )}
    >
      <div className="flex items-start gap-2.5">
        <button
          type="button"
          onClick={onClick}
          aria-label={`打开通知：${verb}${displayId ? ` ${displayId}` : ""}`}
          className="flex min-w-0 flex-1 cursor-pointer appearance-none items-start gap-2.5 border-0 bg-transparent p-0 text-start focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <div
            aria-hidden="true"
            className={cn(
              "mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-md",
              TONE_CLASS[visual.tone],
            )}
          >
            <Icon name={visual.icon} size={15} stroke={1.75} absoluteStrokeWidth />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline justify-between gap-2">
              <span className="min-w-0 truncate text-sm">
                <span className="font-medium text-foreground">{actorName}</span>{" "}
                <span className="text-muted-foreground">{verb}</span>
              </span>
              <span className="inline-flex shrink-0 items-center gap-1.5 font-sans text-xs tabular-nums text-muted-foreground">
                <time dateTime={item.created_at} title={formatFullDateTime(item.created_at)}>
                  {relativeTime(item.created_at)}
                </time>
                {isUnread && (
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-primary" />
                )}
              </span>
            </div>
            {(displayId || title) && (
              <div className="mt-0.5 flex min-w-0 items-baseline gap-1.5 text-xs">
                {displayId && (
                  <span className="shrink-0 whitespace-nowrap font-mono text-muted-foreground">
                    {displayId}
                  </span>
                )}
                {title && (
                  <span className="min-w-0 truncate text-foreground" title={title}>
                    {title}
                  </span>
                )}
              </div>
            )}
            {snippet && (
              <p
                className={cn(
                  "m-0 mt-1 line-clamp-2 font-sans text-xs leading-[18px] tabular-nums",
                  isErrorSnippet ? "text-status-danger" : "text-muted-foreground",
                )}
                title={snippet}
              >
                {snippet}
              </p>
            )}
          </div>
        </button>
        <div className="flex shrink-0 items-center gap-0.5">
          {errorText && (
            <CopyableError
              message={errorText}
              iconOnly
              label="复制通知错误详情"
              className="sc-row-reveal-action size-7 items-center justify-center p-0 text-muted-foreground hover:bg-muted hover:text-foreground"
            />
          )}
          <button
            type="button"
            className="sc-row-reveal-action inline-flex size-7 shrink-0 cursor-pointer appearance-none items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground hover:bg-status-danger-soft hover:text-status-danger focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-40"
            title="删除通知"
            aria-label="删除通知"
            disabled={deletePending}
            onClick={(event) => {
              event.stopPropagation();
              onDelete();
            }}
          >
            <Icon name="x" size={14} />
          </button>
        </div>
      </div>

      {exportDownload?.url && (
        <div className="flex items-center ps-[42px]">
          <a
            href={exportDownload.url}
            download
            className="inline-flex h-(--sc-ctrl-h-xs) items-center gap-1 rounded-sm border border-border bg-muted px-(--sc-ctrl-px-xs) text-xs font-medium leading-none text-foreground no-underline hover:bg-accent"
            data-testid={`job-download-${item.target_id}`}
          >
            <Icon name="download" size={12} />
            下载
          </a>
        </div>
      )}
      {exportDownload?.reason && (
        <p className="m-0 ps-[42px] text-xs text-status-caution">{exportDownload.reason}</p>
      )}
    </div>
  );
}

function UnifiedJobRow({
  job,
  liveProgress,
  isActive,
  onCancel,
  onDetail,
  cancelPending,
}: {
  job: AsyncJob;
  liveProgress: GlobalJobProgress | null;
  isActive: boolean;
  onCancel: (id: string) => void;
  onDetail: (id: string) => void;
  cancelPending: boolean;
}) {
  const kindLabel = JOB_KIND_LABEL[job.kind] ?? job.kind;
  const liveTotal = liveProgress && liveProgress.total > 0 ? liveProgress.total : null;
  const livePct =
    liveProgress && liveTotal !== null
      ? Math.round((liveProgress.current / liveTotal) * 100)
      : null;
  const pct = Math.max(0, Math.min(100, livePct ?? job.progress_pct));
  const terminal = !isActive;
  const download =
    job.kind === "export" && job.status === "completed" ? exportDownloadState(job.result) : null;
  const downloadUrl = download?.url;
  const detail = jobDetail(job) ?? (liveProgress?.project_name || null);
  const resultDetail =
    job.kind === "export" ? exportResultDetail(job.result) : jobResultSummary(job);
  const cancelRequested = job.payload?.cancel_requested === true;
  const canCancel = isActive && CANCELLABLE_ASYNC_JOB_KINDS.has(job.kind);
  const showProgressBar = isActive && (!INDETERMINATE_JOB_KINDS.has(job.kind) || livePct !== null);
  const finishedAt = job.completed_at ?? job.updated_at;
  const progressLine =
    liveProgress && liveTotal !== null
      ? `${jobStage(job)} · ${liveProgress.current}/${liveTotal} · ${pct}%`
      : `${jobStage(job)} · ${jobProgressText(job)}`;

  return (
    <div
      className="group flex w-full flex-col gap-1.5 border-b border-border/60 px-(--sc-pad-panel) py-2.5 text-start transition-colors duration-100 hover:bg-accent/50"
      data-testid={`job-row-${job.id}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1 text-sm font-medium text-foreground">
          <span>{kindLabel}</span>
          {detail && <span className="font-normal text-muted-foreground"> · {detail}</span>}
        </div>
        <Badge
          variant={jobStatusBadgeVariant(job.status)}
          dot
          data-testid={`job-status-${job.status}`}
        >
          {JOB_STATUS_LABEL[job.status]}
        </Badge>
      </div>

      {showProgressBar && <JobProgressBar pct={pct} />}

      <div className="font-sans text-xs tabular-nums text-muted-foreground">
        {!terminal ? (
          progressLine
        ) : job.status === "failed" ? (
          <CopyableError
            message={job.error_message ?? "失败"}
            truncate
            className="w-full text-status-danger"
          />
        ) : (
          <time dateTime={finishedAt} title={formatFullDateTime(finishedAt)}>
            {relativeTime(finishedAt)}
          </time>
        )}
      </div>

      {terminal && resultDetail && (
        <div className="font-sans text-xs tabular-nums text-muted-foreground">
          {job.kind === "export" ? "ZIP · " : ""}
          {resultDetail}
        </div>
      )}

      {download?.reason && <p className="m-0 text-xs text-status-caution">{download.reason}</p>}

      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        {downloadUrl && (
          <a
            href={downloadUrl}
            download
            className="inline-flex h-(--sc-ctrl-h-xs) items-center gap-1 rounded-sm border border-border bg-muted px-(--sc-ctrl-px-xs) text-xs font-medium leading-none text-foreground no-underline hover:bg-accent"
            data-testid={`job-download-${job.id}`}
          >
            <Icon name="download" size={12} />
            下载
          </a>
        )}
        <button
          type="button"
          onClick={() => onDetail(job.id)}
          className={cn(
            "inline-flex h-(--sc-ctrl-h-xs) cursor-pointer appearance-none items-center rounded-sm border-0 bg-transparent px-(--sc-ctrl-px-xs) text-xs font-medium leading-none text-secondary-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
            !downloadUrl && "-ms-(--sc-ctrl-px-xs)",
          )}
          aria-label={`查看${kindLabel}详情`}
        >
          查看详情
        </button>
        {canCancel && (
          <button
            type="button"
            onClick={() => onCancel(job.id)}
            disabled={cancelPending || cancelRequested}
            className="inline-flex h-(--sc-ctrl-h-xs) cursor-pointer appearance-none items-center gap-1 rounded-sm border border-border bg-transparent px-(--sc-ctrl-px-xs) text-xs font-medium leading-none text-status-caution transition-colors duration-100 hover:border-status-caution hover:bg-status-caution-soft focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50"
            data-testid={`job-cancel-${job.id}`}
          >
            <Icon name="x" size={12} />
            {cancelPending || cancelRequested ? "取消中…" : "取消"}
          </button>
        )}
      </div>
    </div>
  );
}

function LivePreannotationJobRow({
  liveJob,
  onCancel,
  onDetail,
  cancelPending,
}: {
  liveJob: GlobalJobProgress;
  onCancel: (id: string) => void;
  onDetail: (id: string) => void;
  cancelPending: boolean;
}) {
  const pct =
    liveJob.total > 0
      ? Math.max(0, Math.min(100, Math.round((liveJob.current / liveJob.total) * 100)))
      : 0;
  const projectLabel = liveJob.project_name || null;
  const fallbackProjectId = !projectLabel ? liveJob.project_id.slice(0, 8) : null;

  return (
    <div
      className="group flex w-full flex-col gap-1.5 border-b border-border/60 px-(--sc-pad-panel) py-2.5 text-start transition-colors duration-100 hover:bg-accent/50"
      data-testid={`job-row-${liveJob.job_id}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1 text-sm font-medium text-foreground">
          <span>批量预标</span>
          {projectLabel && (
            <span className="font-normal text-muted-foreground"> · {projectLabel}</span>
          )}
          {fallbackProjectId && (
            <span className="font-normal text-muted-foreground">
              {" · "}
              <span className="font-mono">{fallbackProjectId}</span>
            </span>
          )}
        </div>
        <Badge variant="accent" dot data-testid="job-status-running">
          进行中
        </Badge>
      </div>

      <JobProgressBar pct={pct} />

      <div className="font-sans text-xs tabular-nums text-muted-foreground">
        {`处理中 · ${liveJob.current}/${liveJob.total} · ${pct}%`}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        <button
          type="button"
          onClick={() => onDetail(liveJob.job_id)}
          className="-ms-(--sc-ctrl-px-xs) inline-flex h-(--sc-ctrl-h-xs) cursor-pointer appearance-none items-center rounded-sm border-0 bg-transparent px-(--sc-ctrl-px-xs) text-xs font-medium leading-none text-secondary-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          aria-label="查看批量预标详情"
        >
          查看详情
        </button>
        <button
          type="button"
          onClick={() => onCancel(liveJob.job_id)}
          disabled={cancelPending}
          className="inline-flex h-(--sc-ctrl-h-xs) cursor-pointer appearance-none items-center gap-1 rounded-sm border border-border bg-transparent px-(--sc-ctrl-px-xs) text-xs font-medium leading-none text-status-caution transition-colors duration-100 hover:border-status-caution hover:bg-status-caution-soft focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50"
          data-testid={`job-cancel-${liveJob.job_id}`}
        >
          <Icon name="x" size={12} />
          {cancelPending ? "取消中…" : "取消"}
        </button>
      </div>
    </div>
  );
}

function InboxSkeleton() {
  return (
    <div role="status" aria-label="正在加载通知" className="divide-y divide-border/60">
      {[0, 1, 2, 3].map((row) => (
        <div key={row} className="flex items-start gap-2.5 px-(--sc-pad-panel) py-3">
          <Skeleton className="size-8 shrink-0 rounded-md motion-reduce:animate-none" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <Skeleton className="h-3.5 w-3/4 motion-reduce:animate-none" />
            <Skeleton className="h-3 w-1/2 motion-reduce:animate-none" />
          </div>
        </div>
      ))}
    </div>
  );
}

export interface NotificationInboxTabProps {
  query: UseInfiniteQueryResult<InfiniteData<NotificationsResponse>, Error>;
  items: NotificationItem[];
  jobsFeed: BackgroundJobsFeed;
  readFilter: NotificationStatusFilter;
  onReadFilterChange: (next: NotificationStatusFilter) => void;
  typeFilter: NotificationFilter;
  onTypeFilterChange: (next: NotificationFilter) => void;
  onRowClick: (item: NotificationItem) => void;
  onSelectJob: (jobId: string) => void;
  onDelete: (item: NotificationItem) => void;
  deletePending: boolean;
}

export function NotificationInboxTab({
  query,
  items,
  jobsFeed,
  readFilter,
  onReadFilterChange,
  typeFilter,
  onTypeFilterChange,
  onRowClick,
  onSelectJob,
  onDelete,
  deletePending,
}: NotificationInboxTabProps) {
  const jobsById = useMemo(
    () => new Map(jobsFeed.jobs.map((job) => [job.id, job])),
    [jobsFeed.jobs],
  );

  const unifiedEntries = useMemo(
    () =>
      buildUnifiedNotificationFeed(items, jobsFeed.jobs, jobsFeed.livePreannotationMap, {
        statusFilter: readFilter,
        typeFilter,
        terminalFallbackJobIds: jobsFeed.terminalFallbackJobIds,
      }),
    [
      items,
      jobsFeed.jobs,
      jobsFeed.livePreannotationMap,
      jobsFeed.terminalFallbackJobIds,
      readFilter,
      typeFilter,
    ],
  );

  const { flatRows, stickyIndices } = useMemo(() => {
    const grouped = groupUnifiedNotificationEntries(unifiedEntries);
    const rows: FlatFeedRow[] = [];
    const stickies: number[] = [];
    for (const groupKey of GROUP_ORDER) {
      const groupEntries = grouped[groupKey];
      if (groupEntries.length === 0) continue;
      stickies.push(rows.length);
      rows.push({ kind: "header", groupKey, label: GROUP_LABELS[groupKey] });
      for (const entry of groupEntries) {
        rows.push({ kind: "entry", entry });
      }
    }
    return { flatRows: rows, stickyIndices: stickies };
  }, [unifiedEntries]);

  const scrollElementRef = useRef<HTMLDivElement | null>(null);
  const hasNextPage = readFilter === "active" ? jobsFeed.hasNextPage : Boolean(query.hasNextPage);
  const isFetchingNextPage =
    readFilter === "active" ? jobsFeed.isFetchingNextPage : query.isFetchingNextPage;
  const isFetchNextPageError =
    readFilter === "active" ? jobsFeed.isFetchNextPageError : query.isFetchNextPageError;
  const fetchNextPage =
    readFilter === "active" ? jobsFeed.fetchNextPage : () => query.fetchNextPage();

  const infiniteList = useVirtualInfiniteList({
    itemCount: flatRows.length,
    estimateSize: 84,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage,
    resetKey: `${readFilter}:${typeFilter}`,
    scrollElementRef,
  });

  const firstPageTotal = query.data?.pages[0]?.total;
  const isFiltered = readFilter !== "all" || typeFilter !== "all";
  const hasSyntheticJobs = unifiedEntries.some((entry) => entry.kind !== "notification");
  const showTotal =
    !isFiltered && !hasSyntheticJobs && typeof firstPageTotal === "number" ? firstPageTotal : null;

  const isLoading =
    readFilter === "active"
      ? jobsFeed.isPending && !jobsFeed.denied && unifiedEntries.length === 0
      : query.isPending && unifiedEntries.length === 0;
  const showFatalError =
    readFilter === "active"
      ? jobsFeed.isError && unifiedEntries.length === 0
      : query.isError && unifiedEntries.length === 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-(--sc-pad-panel) py-2">
        <SegmentedControl
          aria-label="通知状态筛选"
          value={readFilter}
          onValueChange={(next) => {
            if (next !== null) onReadFilterChange(next as NotificationStatusFilter);
          }}
        >
          <SegmentedControlItem value="all" data-testid="notification-read-all">
            全部
          </SegmentedControlItem>
          <SegmentedControlItem value="unread" data-testid="notification-read-unread">
            未读
          </SegmentedControlItem>
          <SegmentedControlItem value="active" data-testid="notification-read-active">
            进行中
          </SegmentedControlItem>
        </SegmentedControl>

        <DeferredFilterCombobox
          label="通知类型"
          size="sm"
          emptyValue="all"
          placeholder="筛选类型"
          options={TYPE_FILTER_OPTIONS}
          value={typeFilter}
          onValueChange={(next) => onTypeFilterChange((next ?? "all") as NotificationFilter)}
          testId="notification-type-filter"
          className="w-36"
        />
      </div>

      {jobsFeed.isError &&
        readFilter !== "unread" &&
        (typeFilter === "all" || typeFilter === "async_job") &&
        unifiedEntries.length > 0 && (
          <div
            role="alert"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-status-danger-soft/50 px-(--sc-pad-panel) py-2 text-xs text-status-danger"
          >
            <p className="m-0 min-w-0 flex-1">
              {jobsFeed.denied
                ? "当前账号已无权读取实时后台任务，历史通知仍可正常查看。"
                : "实时后台任务刷新失败，已有通知记录已保留。"}
            </p>
            {!jobsFeed.denied && (
              <Button
                type="button"
                size="xs"
                variant="default"
                onClick={() => void jobsFeed.refetch()}
              >
                重试
              </Button>
            )}
          </div>
        )}

      {isLoading ? (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <InboxSkeleton />
        </div>
      ) : showFatalError ? (
        <Empty className="min-h-0 flex-1">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Icon name="bell" size={18} />
            </EmptyMedia>
            <EmptyTitle role="alert">
              {readFilter === "active" ? "后台任务加载失败" : "通知加载失败"}
            </EmptyTitle>
            <EmptyDescription>
              {readFilter === "active" && jobsFeed.denied
                ? "当前账号已无权读取后台任务，请重新登录或联系管理员。"
                : "请检查网络连接后重试。"}
            </EmptyDescription>
          </EmptyHeader>
          {!(readFilter === "active" && jobsFeed.denied) && (
            <EmptyContent>
              <Button
                type="button"
                size="sm"
                onClick={() =>
                  void (readFilter === "active" ? jobsFeed.refetch() : query.refetch())
                }
              >
                重试
              </Button>
            </EmptyContent>
          )}
        </Empty>
      ) : flatRows.length === 0 ? (
        <Empty className="min-h-0 flex-1">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Icon name={readFilter === "active" ? "listChecks" : "bell"} size={18} />
            </EmptyMedia>
            <EmptyTitle>
              {readFilter === "active"
                ? "暂无进行中任务"
                : isFiltered
                  ? "暂无匹配通知"
                  : "暂无通知"}
            </EmptyTitle>
            <EmptyDescription>
              {readFilter === "active"
                ? "当前没有运行或排队中的后台任务，完成后会自动归入通知列表。"
                : isFiltered
                  ? "当前筛选条件下没有记录，可清除筛选查看全部通知。"
                  : "新的任务审核、评论以及后台任务实时进度与结果会出现在这里。"}
            </EmptyDescription>
          </EmptyHeader>
          {isFiltered && (
            <EmptyContent>
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  onReadFilterChange("all");
                  onTypeFilterChange("all");
                }}
              >
                重置筛选
              </Button>
            </EmptyContent>
          )}
        </Empty>
      ) : (
        <VirtualListViewport
          items={flatRows}
          getItemKey={(row) => (row.kind === "header" ? `group:${row.groupKey}` : row.entry.key)}
          estimateItemSize={(row) =>
            row.kind === "header" ? 28 : row.entry.kind === "notification" ? 78 : 104
          }
          virtualizeThreshold={20}
          stickyIndices={stickyIndices}
          ariaLabel="通知列表"
          className="scroll-pt-8"
          scrollElementRef={scrollElementRef}
          sentinelRef={infiniteList.sentinelRef}
          onVisibleRangeChange={infiniteList.handleVisibleRange}
          footer={
            <VirtualListFooter
              loadedCount={unifiedEntries.length}
              total={showTotal}
              hasNextPage={hasNextPage}
              isFetchingNextPage={isFetchingNextPage}
              isFetchNextPageError={isFetchNextPageError}
              onRetryNextPage={() => void fetchNextPage()}
            />
          }
        >
          {(row) => {
            if (row.kind === "header") {
              return (
                <div className="border-b border-border/60 bg-popover px-(--sc-pad-panel) py-1 text-xs font-medium text-muted-foreground">
                  {row.label}
                </div>
              );
            }
            const { entry } = row;
            if (entry.kind === "notification") {
              const notificationItem = entry.item;
              return (
                <NotifRow
                  item={notificationItem}
                  matchingJob={jobsById.get(notificationItem.target_id)}
                  onClick={() => onRowClick(notificationItem)}
                  onDelete={() => onDelete(notificationItem)}
                  deletePending={deletePending}
                />
              );
            }
            if (entry.kind === "job") {
              return (
                <UnifiedJobRow
                  job={entry.job}
                  liveProgress={entry.liveProgress}
                  isActive={entry.isActive}
                  onCancel={jobsFeed.cancelJob}
                  onDetail={onSelectJob}
                  cancelPending={jobsFeed.cancelingJobId === entry.job.id}
                />
              );
            }
            return (
              <LivePreannotationJobRow
                liveJob={entry.liveJob}
                onCancel={jobsFeed.cancelJob}
                onDetail={onSelectJob}
                cancelPending={jobsFeed.cancelingJobId === entry.liveJob.job_id}
              />
            );
          }}
        </VirtualListViewport>
      )}
    </div>
  );
}
