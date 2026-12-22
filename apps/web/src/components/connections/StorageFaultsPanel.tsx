import { useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useInfiniteQuery } from "@tanstack/react-query";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { storageApi, type StorageFaultFilter } from "@/api/storage";
import type {
  StorageFaultOut,
  StorageObservationRateCounts,
  StorageObservationRates,
} from "@/api/generated/types.gen";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { InfoHint } from "@/components/ui/InfoHint";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { usePermissions } from "@/hooks/usePermissions";
import { useSessionRevision } from "@/hooks/useSessionGuard";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { useAuthStore } from "@/stores/authStore";
import { storageAccessDenied } from "./storageQueryState";
import { evidenceDate, sourceHref } from "./StorageSourceDiagnostics";

const CATEGORIES: Record<StorageFaultOut["category"], string> = {
  root_unavailable: "根目录不可用",
  access_denied: "存储访问被拒绝",
  source_changed: "原件内容变化",
  preview_failed: "预览生成失败",
};
const OPERATIONS: Record<StorageFaultOut["operation"], string> = {
  scan: "目录扫描",
  scan_content: "内容核验",
  reference_read: "原件读取",
  preview_generate: "预览生成",
};
const FILTERS: [StorageFaultFilter, string][] = [
  ["active", "未恢复"],
  ["recovered", "已恢复"],
  ["all", "全部"],
];
const SCOPE_LABELS = {
  current: "保存的观测范围匹配",
  historical: "历史配置或内容范围",
  unknown: "当前范围尚未确认",
};

function utcTime(value: string): number | null {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value)
  ) {
    return null;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19)
    ? time
    : null;
}

function validWindow(
  value: StorageObservationRates | null | undefined,
): value is StorageObservationRates {
  if (
    !value ||
    value.timezone !== "UTC" ||
    value.unit !== "attempt" ||
    value.coverage !== "recorded_attempts_only"
  ) {
    return false;
  }
  const start = utcTime(value.window_start);
  const end = utcTime(value.window_end);
  const measured = utcTime(value.measured_at);
  return (
    start !== null &&
    end !== null &&
    measured === end &&
    start <= end &&
    start % 86_400_000 === 0 &&
    new Date(start).toISOString().slice(0, 10) === new Date(end).toISOString().slice(0, 10)
  );
}

function validCounts(
  value: StorageObservationRateCounts | null | undefined,
): value is StorageObservationRateCounts {
  if (!value) return false;
  const {
    success_count: success,
    failure_count: failure,
    total_count: total,
    failure_rate: rate,
  } = value;
  if (
    ![success, failure, total].every((count) => Number.isSafeInteger(count) && count >= 0) ||
    success + failure !== total
  ) {
    return false;
  }
  return total === 0
    ? rate === null
    : typeof rate === "number" &&
        Number.isFinite(rate) &&
        rate >= 0 &&
        rate <= 1 &&
        (failure !== 0 || rate === 0) &&
        (success !== 0 || rate === 1) &&
        Math.abs(rate - failure / total) <= 1e-9;
}

const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 2 });
const failurePercent = (value: number) =>
  value > 0 && value < 0.0001
    ? "<0.01%"
    : value < 1 && value > 0.9999
      ? ">99.99%"
      : percent.format(value);
const utcDate = (value: string) => new Date(value).toISOString().slice(0, 19).replace("T", " ");

function ObservationRates({ value }: { value: StorageObservationRates | null | undefined }) {
  const window = validWindow(value) ? value : null;
  return (
    <div className="space-y-1.5">
      <dl className="grid gap-3 sm:grid-cols-2" aria-label="当日已记录完成尝试">
        {(
          [
            ["original_read", "原图不可读率"],
            ["preview_generate", "预览失败率"],
          ] as const
        ).map(([metric, label]) => {
          const counts = window?.[metric];
          const valid = validCounts(counts);
          return (
            <div key={metric} role="group" aria-label={label} className="min-w-0 space-y-0.5">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 tabular-nums">
                <span className="text-sm font-medium">
                  {!valid
                    ? "未知"
                    : counts.total_count === 0
                      ? "暂无可计算观测"
                      : failurePercent(counts.failure_rate!)}
                </span>
                {valid && (
                  <span className="text-xs text-muted-foreground">
                    成功 {counts.success_count} · 失败 {counts.failure_count}
                  </span>
                )}
              </dd>
            </div>
          );
        })}
      </dl>
      <p className="text-xs text-muted-foreground tabular-nums">
        {window
          ? `当日 UTC 窗口：${utcDate(window.window_start)} 至 ${utcDate(window.window_end)}`
          : "当日 UTC 窗口与比率观测未知"}
      </p>
    </div>
  );
}

interface Props {
  locationId: string;
  returnTo?: string;
  hideRefresh?: boolean;
  onJob: (id: string, trigger: HTMLElement) => void;
}

export function StorageFaultsPanel(props: Props) {
  const revision = useSessionRevision();
  const { role } = usePermissions();
  if (role !== "super_admin" && role !== "project_admin") return null;
  return <FaultsOwner key={`${revision}/${role}/${props.locationId}`} {...props} />;
}

function FaultsOwner({ locationId, returnTo, hideRefresh = false, onJob }: Props) {
  const { role } = usePermissions();
  const actor = useAuthStore((s) => s.user?.id);
  const session = useAuthStore((s) => s.sessionId);
  const [state, setState] = useState<StorageFaultFilter>("active");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const query = useInfiniteQuery({
    queryKey: ["storage-faults", actor, session, role, locationId, state],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      storageApi.faults(locationId, state, pageParam, signal, 20, pageParam === undefined),
    getNextPageParam: (last) => (last.has_more && last.next_cursor ? last.next_cursor : undefined),
    retry: false,
  });
  const denied = storageAccessDenied(query.error);
  const pages = denied ? undefined : query.data?.pages;
  const firstPage = pages?.[0];
  const items = useMemo(() => {
    const seen = new Set<string>();
    const list: StorageFaultOut[] = [];
    for (const page of pages ?? []) {
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        list.push(item);
      }
    }
    return list;
  }, [pages]);
  const queryError = query.isError && !query.isFetchNextPageError;
  const { sentinelRef, handleVisibleRange } = useVirtualInfiniteList({
    itemCount: items.length,
    estimateSize: 152,
    hasNextPage: !!query.hasNextPage,
    isFetchingNextPage: query.isFetchingNextPage,
    isFetchNextPageError: query.isFetchNextPageError,
    fetchNextPage: () => query.fetchNextPage(),
    resetKey: state,
    scrollElementRef: scrollRef,
  });
  return (
    <section aria-label="来源故障观测" className="min-w-0 space-y-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h4 className="text-sm font-semibold">来源故障观测</h4>
          <InfoHint
            kind="help"
            label="查看故障观测统计口径"
            title="故障观测口径"
            items={[
              "只读已保存观测，不实时探测原件；无记录不代表实时健康，已恢复仅证明同一范围曾实际成功。",
              "失败率 = 失败 ÷（成功 + 失败），仅统计当日 UTC 窗口内已记录的完成尝试，未记录调用的覆盖未知。",
              "窗口可能包含旧配置；下方故障状态筛选与分页不改变当日比率汇总。",
            ]}
          />
        </div>
        {!hideRefresh && (
          <Button size="sm" disabled={query.isFetching} onClick={() => void query.refetch()}>
            刷新故障观测
          </Button>
        )}
      </div>
      {firstPage && <ObservationRates value={firstPage.rates} />}
      <div className="flex flex-wrap items-center gap-2.5">
        <SegmentedControl
          aria-label="故障状态"
          value={state}
          onValueChange={(next) => {
            setState(next as StorageFaultFilter);
          }}
          className="flex-wrap"
        >
          {FILTERS.map(([value, label]) => (
            <SegmentedControlItem key={value} value={value}>
              {label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        {firstPage && (
          <span className="text-xs text-muted-foreground tabular-nums">
            未恢复 {firstPage.counts.active} · 已恢复 {firstPage.counts.recovered}
          </span>
        )}
      </div>
      {query.isPending && <p role="status">正在读取故障观测…</p>}
      {queryError && (
        <p role="alert" className="text-status-danger">
          {denied
            ? "无权查看此位置的故障观测。"
            : firstPage
              ? "故障观测刷新失败，以下保留上次结果。"
              : "故障观测读取失败，请重试。"}
        </p>
      )}
      {firstPage && (
        <>
          {!items.length ? (
            <p className="text-muted-foreground">
              {state === "active" ? "暂无未恢复的故障观测。" : "暂无匹配的故障观测。"}
            </p>
          ) : (
            <VirtualListViewport
              items={items}
              getItemKey={(fault) => fault.id}
              estimateSize={152}
              virtualizeThreshold={20}
              ariaLabel="来源故障观测列表"
              className="max-h-[420px]"
              listClassName="divide-y divide-border"
              scrollElementRef={scrollRef}
              sentinelRef={sentinelRef}
              onVisibleRangeChange={handleVisibleRange}
              footer={
                <VirtualListFooter
                  loadedCount={items.length}
                  total={firstPage.total}
                  hasNextPage={!!query.hasNextPage}
                  isFetchingNextPage={query.isFetchingNextPage}
                  isFetchNextPageError={query.isFetchNextPageError}
                  onRetryNextPage={() => void query.fetchNextPage()}
                  onLoadMore={() => void query.fetchNextPage()}
                  loadMoreLabel="加载更多故障"
                  className="px-0"
                />
              }
            >
              {(fault) => (
                <div className="min-w-0 space-y-2 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="text-sm font-semibold">{CATEGORIES[fault.category]}</h4>
                    <Badge variant={fault.state === "recovered" ? "success" : "warning"}>
                      {fault.state === "recovered" ? "已恢复" : "未恢复"}
                    </Badge>
                  </div>
                  <p className="min-w-0 break-words">
                    {fault.source_name ?? "来源记录已删除"} · {OPERATIONS[fault.operation]}
                  </p>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {SCOPE_LABELS[fault.scope_status]} · 已接收失败观测 {fault.failure_count} 次
                  </p>
                  <dl className="grid min-w-0 gap-1 text-xs leading-relaxed text-muted-foreground">
                    <div className="flex flex-wrap gap-x-2">
                      <dt>首次失败</dt>
                      <dd>{evidenceDate(fault.first_failed_at)}</dd>
                    </div>
                    <div className="flex flex-wrap gap-x-2">
                      <dt>最近失败</dt>
                      <dd>{evidenceDate(fault.last_failed_at)}</dd>
                    </div>
                    {fault.recovered_at && (
                      <div className="flex flex-wrap gap-x-2">
                        <dt>{fault.state === "active" ? "上次恢复观测" : "恢复观测"}</dt>
                        <dd>{evidenceDate(fault.recovered_at)}</dd>
                      </div>
                    )}
                  </dl>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    处理方：
                    {fault.responsible_role === "platform_admin" ? "平台管理员" : "数据集管理员"}
                    {fault.responsible_user_id === null && " · 未指定个人"}
                  </p>
                  <div className="flex flex-wrap items-center gap-3">
                    {fault.dataset_id && fault.source_id && (
                      <Link
                        className="text-xs text-foreground underline decoration-border-strong underline-offset-2"
                        to={sourceHref(fault.dataset_id, fault.source_id, returnTo)}
                      >
                        查看来源
                      </Link>
                    )}
                    {fault.job_id && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={(event) => onJob(fault.job_id!, event.currentTarget)}
                      >
                        故障任务详情
                      </Button>
                    )}
                    {role === "super_admin" && (
                      <Link
                        className="text-xs text-foreground underline decoration-border-strong underline-offset-2"
                        to={`/audit?${new URLSearchParams({ target_type: "storage_location", detail_key: "fault_id", detail_value: fault.id })}`}
                      >
                        查看故障转换记录
                      </Link>
                    )}
                  </div>
                </div>
              )}
            </VirtualListViewport>
          )}
        </>
      )}
    </section>
  );
}
