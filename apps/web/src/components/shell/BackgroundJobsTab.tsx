import { useMemo, useRef } from "react";
import { Link } from "react-router-dom";
import { Progress, ProgressIndicator, ProgressTrack } from "@ui-sdk/react/progress";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
import { useElementStyle } from "@/components/ui/useElementStyle";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/shadcn/ui/empty";
import { Skeleton } from "@/components/shadcn/ui/skeleton";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import {
  JOB_KIND_LABEL,
  exportDownloadState,
  jobProgressText,
  jobResultSummary,
  jobStage,
  jobStatusBadgeVariant,
} from "@/components/jobs/asyncJobPresentation";
import { CANCELLABLE_ASYNC_JOB_KINDS, type AsyncJob } from "@/api/asyncJobs";
import type { GlobalJobProgress } from "@/hooks/useGlobalPreannotationJobs";
import { cn } from "@/lib/utils";
import { formatFullDateTime, relativeTime } from "./NotificationsPopover.helpers";
import {
  JOB_STATUS_LABEL,
  exportResultDetail,
  isTerminalJobStatus,
  jobDetail,
  type BackgroundJobsFeed,
  type JobFilter,
} from "./useBackgroundJobsFeed";

const INDETERMINATE_JOB_KINDS = new Set([
  "dataset_scan",
  "storage_migration_inventory",
  "storage_migration_copy",
]);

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

function ActivePreannotationJobs({
  jobs,
  onNavigate,
}: {
  jobs: GlobalJobProgress[];
  onNavigate: () => void;
}) {
  const sorted = useMemo(() => [...jobs].sort((a, b) => b.receivedAt - a.receivedAt), [jobs]);

  return (
    <section aria-label="AI 预标注进行中" className="border-b border-border bg-muted/40 py-2">
      <h3 className="m-0 flex items-center gap-1.5 px-(--sc-pad-panel) pb-1 text-xs font-medium text-muted-foreground">
        <Icon name="sparkles" size={14} className="text-status-info" />
        AI 预标注进行中
      </h3>
      {sorted.map((job) => {
        const percent = job.total > 0 ? Math.round((job.current / job.total) * 100) : 0;
        const label = job.project_name ?? job.project_id.slice(0, 8);
        return (
          <Link
            key={job.job_id}
            to={`/projects/${encodeURIComponent(job.project_id)}/preannotate?tab=jobs`}
            onClick={(event) => {
              if (
                !event.defaultPrevented &&
                event.button === 0 &&
                !event.altKey &&
                !event.ctrlKey &&
                !event.metaKey &&
                !event.shiftKey
              ) {
                onNavigate();
              }
            }}
            className="flex min-h-11 items-center gap-2 px-(--sc-pad-panel) py-2 text-foreground no-underline hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
          >
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex items-baseline justify-between gap-2 text-sm">
                <span className="min-w-0 truncate font-medium">{label}</span>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {job.current}/{job.total} · {percent}%
                </span>
              </div>
              <Progress value={percent} aria-label={`${label} 预标进度`}>
                <ProgressTrack
                  ref={(element) => {
                    if (element) {
                      element.style.setProperty(
                        "--sc-progress-scale",
                        String(Math.min(1, Math.max(0, percent / 100))),
                      );
                    }
                  }}
                  className="relative h-1 overflow-hidden rounded-full bg-border"
                >
                  <ProgressIndicator className="sc-progress-indicator bg-status-positive" />
                </ProgressTrack>
              </Progress>
            </div>
            <Icon
              name="chevRight"
              size={14}
              className="shrink-0 text-muted-foreground rtl:-scale-x-100"
            />
          </Link>
        );
      })}
    </section>
  );
}

function JobItemRow({
  job,
  onDismiss,
  onCancel,
  onDetail,
  cancelPending,
}: {
  job: AsyncJob;
  onDismiss: (id: string) => void;
  onCancel: (id: string) => void;
  onDetail: (id: string) => void;
  cancelPending: boolean;
}) {
  const kindLabel = JOB_KIND_LABEL[job.kind] ?? job.kind;
  const pct = Math.max(0, Math.min(100, job.progress_pct));
  const terminal = isTerminalJobStatus(job.status);
  const download =
    job.kind === "export" && job.status === "completed" ? exportDownloadState(job.result) : null;
  const downloadUrl = download?.url;
  const detail = jobDetail(job);
  const resultDetail =
    job.kind === "export" ? exportResultDetail(job.result) : jobResultSummary(job);
  const cancelRequested = job.payload?.cancel_requested === true;
  const canCancel = !terminal && CANCELLABLE_ASYNC_JOB_KINDS.has(job.kind);
  const showProgressBar = !terminal && !INDETERMINATE_JOB_KINDS.has(job.kind);
  const finishedAt = job.completed_at ?? job.updated_at;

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
        <div className="inline-flex shrink-0 items-center gap-1">
          <Badge
            variant={jobStatusBadgeVariant(job.status)}
            dot
            data-testid={`job-status-${job.status}`}
          >
            {JOB_STATUS_LABEL[job.status]}
          </Badge>
          {terminal && (
            <button
              type="button"
              onClick={() => onDismiss(job.id)}
              className="sc-row-reveal-action inline-flex size-7 shrink-0 cursor-pointer appearance-none items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              title="从列表隐藏（不影响历史记录）"
              aria-label="隐藏此任务"
              data-testid={`job-dismiss-${job.id}`}
            >
              <Icon name="x" size={14} />
            </button>
          )}
        </div>
      </div>

      {showProgressBar && <JobProgressBar pct={pct} />}

      <div className="text-xs tabular-nums text-muted-foreground">
        {!terminal ? (
          `${jobStage(job)} · ${jobProgressText(job)}`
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

      {resultDetail && (
        <div className="text-xs tabular-nums text-muted-foreground">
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

function JobsSkeleton({ paused }: { paused: boolean }) {
  return (
    <div
      role="status"
      aria-label={paused ? "当前离线，联网后加载任务" : "正在加载后台任务…"}
      className="divide-y divide-border/60"
    >
      <p className="sr-only">{paused ? "当前离线，联网后加载任务" : "正在加载后台任务…"}</p>
      {[0, 1, 2].map((row) => (
        <div key={row} className="space-y-2 px-(--sc-pad-panel) py-3">
          <div className="flex items-center justify-between gap-2">
            <Skeleton className="h-3.5 w-1/2 motion-reduce:animate-none" />
            <Skeleton className="h-4 w-14 rounded-full motion-reduce:animate-none" />
          </div>
          <Skeleton className="h-3 w-2/3 motion-reduce:animate-none" />
        </div>
      ))}
    </div>
  );
}

export interface BackgroundJobsTabProps {
  feed: BackgroundJobsFeed;
  onSelectJob: (jobId: string) => void;
  onNavigate: () => void;
}

export function BackgroundJobsTab({ feed, onSelectJob, onNavigate }: BackgroundJobsTabProps) {
  const scrollElementRef = useRef<HTMLDivElement | null>(null);
  const infiniteList = useVirtualInfiniteList({
    itemCount: feed.visibleJobs.length,
    estimateSize: 108,
    hasNextPage: feed.hasNextPage,
    isFetchingNextPage: feed.isFetchingNextPage,
    isFetchNextPageError: feed.isFetchNextPageError,
    fetchNextPage: feed.fetchNextPage,
    resetKey: `${feed.ownerKey}:${feed.filter}`,
    scrollElementRef,
  });

  const preannotationSection =
    feed.runningPreannotationJobs.length > 0 ? (
      <ActivePreannotationJobs jobs={feed.runningPreannotationJobs} onNavigate={onNavigate} />
    ) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-(--sc-pad-panel) py-2">
        <SegmentedControl
          aria-label="任务筛选"
          value={feed.filter}
          onValueChange={(next) => {
            if (next !== null) feed.setFilter(next as JobFilter);
          }}
        >
          <SegmentedControlItem value="all" data-testid="jobs-bell-filter-all">
            全部
          </SegmentedControlItem>
          <SegmentedControlItem value="active" data-testid="jobs-bell-filter-active">
            进行中
          </SegmentedControlItem>
        </SegmentedControl>

        {feed.visibleTerminalCount > 0 && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="text-xs text-secondary-foreground hover:text-foreground"
            onClick={feed.dismissAllTerminal}
            data-testid="jobs-bell-clear-terminal"
          >
            清空已结束
          </Button>
        )}
      </div>

      {feed.isError && (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-status-danger-soft/50 px-(--sc-pad-panel) py-2 text-xs text-status-danger"
        >
          <p className="m-0 min-w-0 flex-1">
            {feed.denied
              ? "当前账号已无权读取后台任务，请重新登录或联系管理员。"
              : "后台任务加载失败，已有记录已保留。"}
          </p>
          {!feed.denied && (
            <Button type="button" size="xs" variant="default" onClick={() => void feed.refetch()}>
              重新加载
            </Button>
          )}
        </div>
      )}

      {feed.isPending && !feed.denied ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          {preannotationSection}
          <JobsSkeleton paused={feed.isPaused} />
        </div>
      ) : !feed.isError && feed.visibleJobs.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          {preannotationSection}
          <Empty className="min-h-0 flex-1">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Icon name="listChecks" size={18} />
              </EmptyMedia>
              <EmptyTitle>
                {feed.filter === "active" ? "暂无进行中任务" : "暂无后台任务"}
              </EmptyTitle>
              <EmptyDescription>
                {feed.filter === "active"
                  ? "当前没有运行或排队中的任务，可切换查看全部记录。"
                  : "导出、预标注和数据集导入等后台任务会在这里实时更新。"}
              </EmptyDescription>
            </EmptyHeader>
            {feed.filter === "active" && (
              <EmptyContent>
                <Button type="button" size="sm" onClick={() => feed.setFilter("all")}>
                  查看全部任务
                </Button>
              </EmptyContent>
            )}
          </Empty>
        </div>
      ) : (
        <VirtualListViewport
          items={feed.visibleJobs}
          getItemKey={(job) => job.id}
          estimateSize={108}
          virtualizeThreshold={20}
          ariaLabel="异步任务"
          header={preannotationSection}
          scrollElementRef={scrollElementRef}
          sentinelRef={infiniteList.sentinelRef}
          onVisibleRangeChange={infiniteList.handleVisibleRange}
          footer={
            <VirtualListFooter
              loadedCount={feed.visibleJobs.length}
              total={
                feed.filter === "all" && feed.visibleJobs.length === feed.jobs.length
                  ? feed.total
                  : null
              }
              hasNextPage={feed.hasNextPage}
              isFetchingNextPage={feed.isFetchingNextPage}
              isFetchNextPageError={feed.isFetchNextPageError}
              onRetryNextPage={() => void feed.fetchNextPage()}
            />
          }
        >
          {(job) => (
            <JobItemRow
              job={job}
              onDismiss={feed.dismissOne}
              onCancel={feed.cancelJob}
              onDetail={(jobId) => {
                onNavigate();
                onSelectJob(jobId);
              }}
              cancelPending={feed.cancelingJobId === job.id}
            />
          )}
        </VirtualListViewport>
      )}
    </div>
  );
}
