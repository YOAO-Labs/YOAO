import { listStyles } from "@/components/ui/listStyles";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
import { InfoHint } from "@/components/ui/InfoHint";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { StatCard, StatStrip } from "@/components/ui/StatCard";
import { SectionDivider } from "@/components/ui/SectionDivider";
import { AssigneeAvatarStack } from "@/components/ui/AssigneeAvatarStack";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useToastStore } from "@/components/ui/Toast";
import { useReviewerStats, useMyRecentReviews } from "@/hooks/useDashboard";
import { useState } from "react";
import { useSessionGuard } from "@/hooks/useSessionGuard";
import { useQueueDecision } from "@/pages/Review/useQueueDecision";
import { ApiError } from "@/api/client";
import type { ReviewTaskItem, RecentReviewItem } from "@/api/dashboard";
import { buildReviewWorkbenchUrl, currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";
import { promptRejectReason } from "@/pages/Review/rejectReasonDialog";
import {
  isInitialQueryPaused,
  isRefreshQueryPaused,
  QueryPausedNotice,
  QueryPausedState,
} from "@/pages/shared/QueryState";

const SECTION_TITLE = "flex items-center gap-2 text-sm font-semibold";
const SECTION_HEADER = "border-b border-border py-3";
const ROW_META = "mt-0.5 text-xs text-muted-foreground";
const ROW_TITLE_LINE = "flex min-w-0 flex-wrap items-baseline gap-x-2";
const TASK_ID = "text-xs font-semibold text-foreground";
const FILE_NAME = "min-w-0 truncate text-sm";
const ROW_DATE = "text-xs text-muted-foreground max-lg:hidden";

function queryErrorMessage(error: unknown, resource: string): string {
  if (error instanceof ApiError && error.status === 403) {
    return `当前账号没有权限查看${resource}，请联系项目管理员。`;
  }
  if (error instanceof ApiError && error.status === 404) {
    return `${resource}已不存在或已被移除，请刷新后重试。`;
  }
  if (error instanceof ApiError && error.status >= 500) {
    return `${resource}服务暂时不可用，请稍后重试。`;
  }
  return `${resource}加载失败，请检查网络后重试。`;
}

function QueryErrorState({
  resource,
  error,
  onRetry,
}: {
  resource: string;
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <div role="alert" className="border-s-2 border-status-danger px-4 py-2">
      <h2 className="text-heading font-semibold">无法加载{resource}</h2>
      <p className="mb-4 mt-2 text-sm text-muted-foreground">
        <CopyableError message={queryErrorMessage(error, resource)} />
      </p>
      <Button onClick={onRetry}>重新加载</Button>
    </div>
  );
}

function RefreshNotice({
  resource,
  error,
  onRetry,
}: {
  resource: string;
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <div
      role="alert"
      className="mb-3 flex flex-wrap items-center justify-between gap-3 border-s-2 border-status-caution px-3 py-2"
    >
      <p className="m-0 text-sm">
        <strong className="me-2 text-status-caution">{resource}更新失败</strong>
        <span className="text-muted-foreground">
          <CopyableError message={queryErrorMessage(error, resource)} /> 当前内容已保留。
        </span>
      </p>
      <Button size="sm" onClick={onRetry}>
        重新加载
      </Button>
    </div>
  );
}

export function ReviewerDashboard() {
  const statsQuery = useReviewerStats();
  const stats = statsQuery.data;
  const reviewingBatches = stats?.reviewing_batches ?? [];
  const firstReviewBatch = reviewingBatches[0];
  const hasStatsData = statsQuery.data !== undefined;
  const statsLoading = statsQuery.isLoading && !hasStatsData;
  const statsInitialPaused = isInitialQueryPaused(statsQuery, hasStatsData);
  const statsRefreshPaused = isRefreshQueryPaused(statsQuery, hasStatsData);
  const statsInitialError = statsQuery.isError && !hasStatsData;
  const recentReviewsQuery = useMyRecentReviews(20);
  const recentReviews = recentReviewsQuery.data ?? [];
  const hasRecentReviewsData = recentReviewsQuery.data !== undefined;
  const recentReviewsLoading = recentReviewsQuery.isLoading && !hasRecentReviewsData;
  const recentReviewsInitialPaused = isInitialQueryPaused(recentReviewsQuery, hasRecentReviewsData);
  const recentReviewsRefreshPaused = isRefreshQueryPaused(recentReviewsQuery, hasRecentReviewsData);
  const recentReviewsInitialError = recentReviewsQuery.isError && !hasRecentReviewsData;
  const navigate = useNavigate();
  const location = useLocation();
  const pushToast = useToastStore((s) => s.push);
  const submitDecision = useQueueDecision();
  const captureSession = useSessionGuard();
  const [deciding, setDeciding] = useState(false);
  const decide = async (id: string, kind: "approve" | "reject") => {
    if (deciding) return;
    const current = captureSession();
    setDeciding(true);
    try {
      const rejection = kind === "reject" ? await promptRejectReason({ count: 1 }) : null;
      if (!current() || (kind === "reject" && !rejection)) return;
      const { firstError } = await submitDecision([id], rejection, current);
      if (current())
        pushToast(
          firstError
            ? { msg: "审核失败", sub: firstError, kind: "error" }
            : { msg: kind === "approve" ? "任务已通过审核" : "任务已退回标注员", kind: "success" },
        );
    } finally {
      setDeciding(false);
    }
  };

  if (statsInitialPaused) {
    return <QueryPausedState resource="审核统计" />;
  }

  if (statsInitialError) {
    return (
      <QueryErrorState
        resource="审核统计"
        error={statsQuery.error}
        onRetry={() => void statsQuery.refetch()}
      />
    );
  }

  if (statsLoading || !stats) {
    return (
      <div className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-muted-foreground">
        加载中...
      </div>
    );
  }

  return (
    <>
      {statsRefreshPaused && <QueryPausedNotice resource="审核统计" />}
      {statsQuery.isError && hasStatsData && (
        <RefreshNotice
          resource="审核统计"
          error={statsQuery.error}
          onRetry={() => void statsQuery.refetch()}
        />
      )}
      {(stats.pending_tasks.length > 0 || reviewingBatches.length > 0) && (
        <section className="mb-4" aria-labelledby="review-priorities-title">
          <div className={SECTION_HEADER}>
            <div className="flex items-center gap-1.5">
              <h2 id="review-priorities-title" className={SECTION_TITLE}>
                优先处理
              </h2>
              <InfoHint
                kind="help"
                label="查看优先处理入口说明"
                content="直接定位到当前待复核或返修重提任务。"
              />
            </div>
          </div>
          <div className="grid divide-y divide-border">
            {stats.pending_tasks.slice(0, 3).map((task) => (
              <button
                key={task.task_id}
                type="button"
                className="flex min-w-0 items-center gap-3 px-3 py-2.5 text-start hover:bg-muted/40"
                onClick={() =>
                  navigate(
                    buildReviewWorkbenchUrl(task.project_id, {
                      taskId: task.task_id,
                      returnTo: currentWorkbenchReturnTo(location),
                    }),
                  )
                }
              >
                <Icon
                  name={task.is_rework ? "refresh" : "flag"}
                  size={16}
                  className="text-foreground"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{task.file_name}</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {task.is_rework ? "返修重提" : "首次复核"} · {task.project_name}
                  </span>
                </span>
                <Icon
                  name="chevRight"
                  size={14}
                  className="text-muted-foreground rtl:-scale-x-100"
                />
              </button>
            ))}
            {stats.pending_tasks.length === 0 && firstReviewBatch && (
              <Button
                size="sm"
                variant="primary"
                className="my-2 justify-self-start"
                onClick={() =>
                  navigate(
                    `/review?project=${firstReviewBatch.project_id}&batch=${firstReviewBatch.batch_id}`,
                  )
                }
              >
                打开审核批次
              </Button>
            )}
          </div>
        </section>
      )}

      <SectionDivider label="产能" hint="待审 / 今日 / 单题耗时" />
      <StatStrip>
        <StatCard icon="flag" label="待审队列" value={stats.pending_review_count} animateValue />
        <StatCard
          icon="check"
          label="今日已审"
          value={stats.today_reviewed}
          animateValue
          trend={stats.weekly_compare_pct ?? undefined}
          sparkValues={stats.daily_review_counts}
        />
        <StatCard
          icon="clock"
          label="平均审核耗时"
          value={
            stats.median_review_duration_ms == null
              ? "—"
              : stats.median_review_duration_ms < 60000
                ? `${(stats.median_review_duration_ms / 1000).toFixed(1)}s`
                : `${Math.round(stats.median_review_duration_ms / 60000)}m`
          }
          animateValue
          hint="中位"
        />
        <StatCard icon="layers" label="累计审核" value={stats.total_reviewed} animateValue />
      </StatStrip>

      <SectionDivider label="质量" hint="通过率 / 二次返修率" />
      <StatStrip className="lg:grid-cols-3">
        <StatCard
          icon="activity"
          label="24h 通过率"
          value={`${stats.approval_rate_24h}%`}
          animateValue
        />
        <StatCard
          icon="activity"
          label="历史通过率"
          value={`${stats.approval_rate}%`}
          animateValue
        />
        <StatCard
          icon="rotate-ccw"
          label="二次返修率"
          value={
            stats.reopen_after_approve_rate == null ? "—" : `${stats.reopen_after_approve_rate}%`
          }
          animateValue
          hint="approve 后被 reopen"
        />
      </StatStrip>

      <section className="mt-4" aria-labelledby="review-tasks-title">
        <div className={SECTION_HEADER}>
          <h3 id="review-tasks-title" className={SECTION_TITLE}>
            待审核任务
            {stats.pending_tasks.length > 0 && (
              <Badge className="tabular-nums">{stats.pending_tasks.length}</Badge>
            )}
          </h3>
        </div>

        {stats.pending_tasks.length === 0 ? (
          <div className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-muted-foreground">
            <Icon name="check" size={36} className="mb-2.5 opacity-25" />
            <div className="mb-1 text-sm">暂无待审核任务</div>
          </div>
        ) : (
          <div>
            {stats.pending_tasks.map((task) => (
              <ReviewTaskRow
                key={task.task_id}
                task={task}
                deciding={deciding}
                onApprove={(id) => void decide(id, "approve")}
                onReject={(id) => void decide(id, "reject")}
                onOpen={() =>
                  navigate(
                    buildReviewWorkbenchUrl(task.project_id, {
                      taskId: task.task_id,
                      returnTo: currentWorkbenchReturnTo(location),
                    }),
                  )
                }
              />
            ))}
          </div>
        )}
      </section>

      {reviewingBatches.length > 0 && (
        <section className="mt-4" aria-labelledby="review-batches-title">
          <div className={SECTION_HEADER}>
            <h3 id="review-batches-title" className={SECTION_TITLE}>
              审核中批次
              <Badge className="tabular-nums">{reviewingBatches.length}</Badge>
            </h3>
          </div>
          <VirtualListViewport
            items={reviewingBatches}
            getItemKey={(b) => b.batch_id}
            estimateSize={84}
            ariaLabel="审核中批次"
            className="max-h-[min(60dvh,32rem)]"
            listClassName="py-2"
          >
            {(b) => {
              const remaining = Math.max(0, b.total_tasks - b.completed_tasks - b.review_tasks);
              const reviewPct = b.total_tasks
                ? Math.round((b.completed_tasks / b.total_tasks) * 100)
                : 0;
              return (
                <button
                  type="button"
                  onClick={() => navigate(`/review?project=${b.project_id}&batch=${b.batch_id}`)}
                  className={`flex w-full cursor-pointer appearance-none items-center justify-between gap-3 border-0 bg-transparent text-start [font:inherit] text-inherit ${listStyles.row}`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium">{b.batch_name}</div>
                    <div className={ROW_META}>
                      <span className="font-mono">{b.batch_display_id}</span>
                      <span> · {b.project_name}</span>
                      <span> · 共 {b.total_tasks} 任务</span>
                      {b.review_tasks > 0 && <span> · {b.review_tasks} 待审</span>}
                      {remaining > 0 && <span> · {remaining} 未交</span>}
                    </div>
                    {b.annotator && (
                      <div className="mt-1.5">
                        <AssigneeAvatarStack users={[b.annotator]} label="标注员" max={1} />
                      </div>
                    )}
                  </div>
                  <div className="flex flex-[0_0_auto] items-center gap-2">
                    <span className="font-sans text-xs tabular-nums text-muted-foreground">
                      {reviewPct}%
                    </span>
                    <Icon name="chevRight" size={14} className="rtl:-scale-x-100" />
                  </div>
                </button>
              );
            }}
          </VirtualListViewport>
        </section>
      )}

      <section className="mt-4" aria-labelledby="recent-reviews-title">
        <div className={SECTION_HEADER}>
          <h3 id="recent-reviews-title" className={SECTION_TITLE}>
            我的最近审核记录
            {recentReviews.length > 0 && !recentReviewsInitialError && (
              <Badge className="tabular-nums">{recentReviews.length}</Badge>
            )}
          </h3>
        </div>
        {recentReviewsQuery.isError && hasRecentReviewsData && (
          <div className="px-4 pt-3">
            <RefreshNotice
              resource="最近审核记录"
              error={recentReviewsQuery.error}
              onRetry={() => void recentReviewsQuery.refetch()}
            />
          </div>
        )}
        {recentReviewsRefreshPaused && (
          <div className="px-4 pt-3">
            <QueryPausedNotice resource="最近审核记录" />
          </div>
        )}
        {recentReviewsLoading ? (
          <div className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground">
            加载中...
          </div>
        ) : recentReviewsInitialPaused ? (
          <div className="p-4">
            <QueryPausedState resource="最近审核记录" compact />
          </div>
        ) : recentReviewsInitialError ? (
          <div className="p-4">
            <QueryErrorState
              resource="最近审核记录"
              error={recentReviewsQuery.error}
              onRetry={() => void recentReviewsQuery.refetch()}
            />
          </div>
        ) : recentReviews.length === 0 ? (
          <div className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground">
            暂无审核记录
          </div>
        ) : (
          <div>
            {recentReviews.map((r) => (
              <RecentReviewRow
                key={r.task_id}
                item={r}
                to={buildReviewWorkbenchUrl(r.project_id, {
                  taskId: r.task_id,
                  returnTo: currentWorkbenchReturnTo(location),
                })}
              />
            ))}
          </div>
        )}
      </section>
    </>
  );
}

function RecentReviewRow({ item, to }: { item: RecentReviewItem; to: string }) {
  const reviewedAt = item.reviewed_at ? new Date(item.reviewed_at).toLocaleString("zh-CN") : "—";
  const statusBadge =
    item.status === "completed" ? (
      <Badge variant="success" dot>
        已完成
      </Badge>
    ) : item.status === "review" ? (
      <Badge variant="warning" dot>
        待审核
      </Badge>
    ) : item.status === "rejected" ? (
      <Badge variant="danger" dot>
        待重做
      </Badge>
    ) : (
      <Badge variant="outline">{item.status}</Badge>
    );
  return (
    <Link
      to={to}
      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-border px-4 py-2.5 text-inherit no-underline hover:bg-muted/40 lg:grid-cols-[minmax(0,1fr)_12rem_6rem_auto]"
    >
      <div>
        <div className={ROW_TITLE_LINE}>
          <span className={`font-mono ${TASK_ID}`}>{item.task_display_id}</span>
          <span className={FILE_NAME}>{item.file_name}</span>
        </div>
        <div className={ROW_META}>{item.project_name}</div>
      </div>
      <div className={ROW_DATE}>审于 {reviewedAt}</div>
      <div>{statusBadge}</div>
      <div className="text-end max-lg:hidden">
        <Icon name="chevRight" size={14} className="rtl:-scale-x-100" />
      </div>
    </Link>
  );
}

function ReviewTaskRow({
  task,
  deciding,
  onApprove,
  onReject,
  onOpen,
}: {
  task: ReviewTaskItem;
  deciding: boolean;
  onApprove: (id: string) => void;
  onReject: (id: string) => void;
  onOpen: () => void;
}) {
  const updated = task.updated_at ? new Date(task.updated_at).toLocaleDateString("zh-CN") : "—";

  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2.5 md:grid-cols-[minmax(0,1fr)_auto_auto] lg:grid-cols-[minmax(0,1fr)_auto_auto_auto]">
      <div>
        <div className={ROW_TITLE_LINE}>
          <span className={`font-mono ${TASK_ID}`}>{task.task_display_id}</span>
          <span className={FILE_NAME}>{task.file_name}</span>
        </div>
        <div className={ROW_META}>
          {task.project_name} · {task.total_annotations} 个标注 · {task.total_predictions} 个预测
          {task.is_rework && (
            <Badge variant="danger" className="ms-2">
              返修重提
            </Badge>
          )}
        </div>
      </div>
      <div className={ROW_DATE}>更新 {updated}</div>
      <div>
        <Badge variant="warning" dot>
          待审核
        </Badge>
      </div>
      <div className="flex justify-end gap-1.5 max-md:col-span-full">
        <Button size="sm" onClick={onOpen}>
          <Icon name="target" />
          打开
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={deciding}
          onClick={() => onApprove(task.task_id)}
        >
          <Icon name="check" />
          通过
        </Button>
        <Button
          variant="danger"
          size="sm"
          disabled={deciding}
          onClick={() => onReject(task.task_id)}
        >
          <Icon name="x" />
          退回
        </Button>
      </div>
    </div>
  );
}
