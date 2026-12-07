import { useMemo, useRef } from "react";
import type { InfiniteData, UseInfiniteQueryResult } from "@tanstack/react-query";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon, type IconName } from "@/components/ui/Icon";
import { Button } from "@/components/ui/Button";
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
import { jobNotificationVerb } from "@/components/jobs/asyncJobPresentation";
import type { NotificationItem, NotificationsResponse } from "@/api/notifications";
import { cn } from "@/lib/utils";
import {
  FILTERS,
  GROUP_LABELS,
  GROUP_ORDER,
  filterNotificationItems,
  formatFullDateTime,
  groupNotificationItems,
  notificationPayloadRecord,
  relativeTime,
  type NotificationFilter,
  type NotificationGroupKey,
} from "./NotificationsPopover.helpers";

export type NotificationReadFilter = "all" | "unread";

type NotificationTone = "default" | "danger" | "success" | "ai" | "accent";

const TONE_CLASS: Record<NotificationTone, string> = {
  default: "bg-muted text-muted-foreground",
  danger: "bg-status-danger-soft text-status-danger",
  success: "bg-status-positive-soft text-status-positive",
  ai: "bg-status-info-soft text-status-info",
  accent: "bg-status-info-alt-soft text-status-info-alt",
};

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

type FlatInboxRow =
  | { kind: "header"; groupKey: NotificationGroupKey; label: string }
  | { kind: "item"; item: NotificationItem };

interface NotifRowProps {
  item: NotificationItem;
  onClick: () => void;
  onDelete: () => void;
  deletePending: boolean;
}

function NotifRow({ item, onClick, onDelete, deletePending }: NotifRowProps) {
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
  const snippet = isBatchRejected
    ? (payload.feedback as string | undefined) || ""
    : isExport
      ? (payload.error as string | undefined) || ""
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
        "group flex items-start gap-2.5 border-b border-border/60 px-(--sc-pad-panel) py-2.5 transition-colors duration-100 hover:bg-accent",
        isUnread && "bg-selected",
      )}
    >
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
            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
              <time dateTime={item.created_at} title={formatFullDateTime(item.created_at)}>
                {relativeTime(item.created_at)}
              </time>
              {isUnread && <span aria-hidden="true" className="size-1.5 rounded-full bg-primary" />}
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
                "m-0 mt-1 line-clamp-2 text-xs leading-[18px]",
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
  readFilter: NotificationReadFilter;
  onReadFilterChange: (next: NotificationReadFilter) => void;
  typeFilter: NotificationFilter;
  onTypeFilterChange: (next: NotificationFilter) => void;
  onRowClick: (item: NotificationItem) => void;
  onDelete: (id: string) => void;
  deletePending: boolean;
}

export function NotificationInboxTab({
  query,
  items,
  readFilter,
  onReadFilterChange,
  typeFilter,
  onTypeFilterChange,
  onRowClick,
  onDelete,
  deletePending,
}: NotificationInboxTabProps) {
  const filteredItems = useMemo(
    () => filterNotificationItems(items, typeFilter),
    [items, typeFilter],
  );
  const { flatRows, stickyIndices } = useMemo(() => {
    const grouped = groupNotificationItems(filteredItems);
    const rows: FlatInboxRow[] = [];
    const stickies: number[] = [];
    for (const groupKey of GROUP_ORDER) {
      const groupItems = grouped[groupKey];
      if (groupItems.length === 0) continue;
      stickies.push(rows.length);
      rows.push({ kind: "header", groupKey, label: GROUP_LABELS[groupKey] });
      for (const item of groupItems) {
        rows.push({ kind: "item", item });
      }
    }
    return { flatRows: rows, stickyIndices: stickies };
  }, [filteredItems]);

  const scrollElementRef = useRef<HTMLDivElement | null>(null);
  const infiniteList = useVirtualInfiniteList({
    itemCount: flatRows.length,
    estimateSize: 78,
    hasNextPage: Boolean(query.hasNextPage),
    isFetchingNextPage: query.isFetchingNextPage,
    isFetchNextPageError: query.isFetchNextPageError,
    fetchNextPage: () => query.fetchNextPage(),
    resetKey: `${readFilter}:${typeFilter}`,
    scrollElementRef,
  });

  const firstPageTotal = query.data?.pages[0]?.total;
  const isFiltered = readFilter !== "all" || typeFilter !== "all";
  const showTotal = !isFiltered && typeof firstPageTotal === "number" ? firstPageTotal : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-(--sc-pad-panel) py-2">
        <SegmentedControl
          aria-label="通知状态筛选"
          value={readFilter}
          onValueChange={(next) => {
            if (next !== null) onReadFilterChange(next as NotificationReadFilter);
          }}
        >
          <SegmentedControlItem value="all" data-testid="notification-read-all">
            全部
          </SegmentedControlItem>
          <SegmentedControlItem value="unread" data-testid="notification-read-unread">
            未读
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

      {query.isPending ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <InboxSkeleton />
        </div>
      ) : query.isError ? (
        <Empty className="min-h-0 flex-1">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Icon name="bell" size={18} />
            </EmptyMedia>
            <EmptyTitle role="alert">通知加载失败</EmptyTitle>
            <EmptyDescription>请检查网络连接后重试。</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button type="button" size="sm" onClick={() => void query.refetch()}>
              重试
            </Button>
          </EmptyContent>
        </Empty>
      ) : flatRows.length === 0 ? (
        <Empty className="min-h-0 flex-1">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Icon name="bell" size={18} />
            </EmptyMedia>
            <EmptyTitle>{isFiltered ? "暂无匹配通知" : "暂无通知"}</EmptyTitle>
            <EmptyDescription>
              {isFiltered
                ? "当前筛选条件下没有记录，可清除筛选查看全部通知。"
                : "新的任务审核、评论和后台结果会出现在这里。"}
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
          getItemKey={(row) => (row.kind === "header" ? `group:${row.groupKey}` : row.item.id)}
          estimateItemSize={(row) => (row.kind === "header" ? 28 : 78)}
          virtualizeThreshold={20}
          stickyIndices={stickyIndices}
          ariaLabel="通知列表"
          className="scroll-pt-8"
          scrollElementRef={scrollElementRef}
          sentinelRef={infiniteList.sentinelRef}
          onVisibleRangeChange={infiniteList.handleVisibleRange}
          footer={
            <VirtualListFooter
              loadedCount={filteredItems.length}
              total={showTotal}
              hasNextPage={Boolean(query.hasNextPage)}
              isFetchingNextPage={query.isFetchingNextPage}
              isFetchNextPageError={query.isFetchNextPageError}
              onRetryNextPage={() => void query.fetchNextPage()}
            />
          }
        >
          {(row) =>
            row.kind === "header" ? (
              <div className="border-b border-border/60 bg-popover px-(--sc-pad-panel) py-1 text-xs font-medium text-muted-foreground">
                {row.label}
              </div>
            ) : (
              <NotifRow
                item={row.item}
                onClick={() => onRowClick(row.item)}
                onDelete={() => onDelete(row.item.id)}
                deletePending={deletePending}
              />
            )
          }
        </VirtualListViewport>
      )}
    </div>
  );
}
