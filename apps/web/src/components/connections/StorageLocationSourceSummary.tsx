import { storageAccessDenied } from "./storageQueryState";
import { useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import type { StorageLocationOut, StorageSourceSummary } from "@/api/generated/types.gen";
import { datasetSourcesApi as api } from "@/api/datasetSources";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { InfoHint } from "@/components/ui/InfoHint";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { AsyncJobDetailModal } from "@/components/jobs/AsyncJobDetailModal";
import { usePermissions } from "@/hooks/usePermissions";
import { useSessionRevision } from "@/hooks/useSessionGuard";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { useAuthStore } from "@/stores/authStore";
import { SourceDiagnostics, evidenceDate, sourceHref } from "./StorageSourceDiagnostics";
import { JOB_STATUS_LABEL } from "@/components/jobs/asyncJobPresentation";
import { verifiedContentError } from "@/hooks/useVerifiedImage";
import { StorageSourceUsage } from "./StorageSourceUsage";
import { StorageFaultsPanel } from "./StorageFaultsPanel";
import { ExternalProtectionSummary } from "@/components/datasets/DirectorySourceProtection";

type SourceSummaryItem = StorageSourceSummary["items"][number];
type SourceSummaryJob = StorageSourceSummary["jobs"]["items"][number];

interface SummaryProps {
  locationId?: string;
  returnTo?: string;
}
export function StorageLocationSourceSummary(props: SummaryProps = {}) {
  const revision = useSessionRevision();
  const { role } = usePermissions();
  return <SummaryOwner key={`${revision}/${role}/${props.locationId ?? "picker"}`} {...props} />;
}

function SummaryOwner({ locationId: selectedLocationId, returnTo }: SummaryProps) {
  const client = useQueryClient();
  const locationHint = useId();
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const refreshRef = useRef<HTMLButtonElement>(null);
  const sourcesScrollRef = useRef<HTMLDivElement | null>(null);
  const jobsScrollRef = useRef<HTMLDivElement | null>(null);
  const openJob = (id: string, trigger: HTMLElement) => {
    returnFocusRef.current = trigger;
    setJobId(id);
  };
  const { role } = usePermissions();
  const session = useAuthStore((s) => s.sessionId);
  const actor = useAuthStore((s) => s.user?.id);
  const allowed = role === "super_admin" || role === "project_admin";
  const [pickedLocationId, setLocationId] = useState("");
  const locationId = selectedLocationId ?? pickedLocationId;
  const [historyOpen, setHistoryOpen] = useState(false);
  const [jobsMoreRequested, setJobsMoreRequested] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const locations = useInfiniteQuery({
    queryKey: ["storage-source-locations", actor, session, role],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      api.locationPage(pageParam, signal, 20, pageParam === undefined),
    getNextPageParam: (last) => (last.has_more && last.next_cursor ? last.next_cursor : undefined),
    enabled: allowed && !selectedLocationId,
  });
  const summary = useInfiniteQuery({
    queryKey: ["storage-source-summary", actor, session, role, locationId],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      api.sourceSummary(
        locationId,
        {
          cursor: pageParam,
          limit: 20,
          jobsLimit: pageParam === undefined ? 20 : 1,
          includeTotal: pageParam === undefined,
        },
        signal,
      ),
    getNextPageParam: (last) => (last.has_more && last.next_cursor ? last.next_cursor : undefined),
    enabled: allowed && !!locationId,
    refetchInterval: (query) => {
      if (storageAccessDenied(query.state.error)) return false;
      return query.state.data?.pages.some((page) =>
        page.items.some((item) =>
          [item.diagnostics.scan.recent, item.diagnostics.preflight.recent].some(
            (run) => run && ["pending", "running"].includes(run.status),
          ),
        ),
      )
        ? 5000
        : false;
    },
  });
  const firstSummary = storageAccessDenied(summary.error) ? undefined : summary.data?.pages[0];
  const firstJobsCursor =
    firstSummary?.jobs.has_more && firstSummary.jobs.next_cursor
      ? firstSummary.jobs.next_cursor
      : undefined;
  const extraJobs = useInfiniteQuery({
    queryKey: ["storage-source-summary-jobs", actor, session, role, locationId, firstJobsCursor],
    initialPageParam: firstJobsCursor,
    queryFn: async ({ pageParam, signal }) => {
      const response = await api.sourceSummary(
        locationId,
        { jobsCursor: pageParam, limit: 1, jobsLimit: 20, includeTotal: false },
        signal,
      );
      return response.jobs;
    },
    getNextPageParam: (last) => (last.has_more && last.next_cursor ? last.next_cursor : undefined),
    enabled: allowed && !!locationId && historyOpen && jobsMoreRequested && !!firstJobsCursor,
    retry: false,
  });
  const denied =
    storageAccessDenied(summary.error) ||
    storageAccessDenied(extraJobs.error) ||
    (!selectedLocationId && storageAccessDenied(locations.error));
  const sourcePages = denied ? undefined : summary.data?.pages;
  const sourceData = sourcePages?.[0];
  const sourceItems = useMemo(() => {
    const seen = new Set<string>();
    const list: SourceSummaryItem[] = [];
    for (const page of sourcePages ?? []) {
      for (const item of page.items) {
        if (seen.has(item.source_id)) continue;
        seen.add(item.source_id);
        list.push(item);
      }
    }
    return list;
  }, [sourcePages]);
  const jobItems = useMemo(() => {
    const seen = new Set<string>();
    const list: SourceSummaryJob[] = [];
    for (const item of sourceData?.jobs.items ?? []) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      list.push(item);
    }
    if (jobsMoreRequested && !storageAccessDenied(extraJobs.error)) {
      for (const page of extraJobs.data?.pages ?? []) {
        for (const item of page.items) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          list.push(item);
        }
      }
    }
    return list;
  }, [extraJobs.data, extraJobs.error, jobsMoreRequested, sourceData]);
  const jobsHasMore = jobsMoreRequested ? !!extraJobs.hasNextPage : !!firstJobsCursor;
  const jobsFetchingNext =
    jobsMoreRequested && (extraJobs.isPending || extraJobs.isFetchingNextPage);
  const jobsFetchError = jobsMoreRequested && extraJobs.isError;
  const loadMoreJobs = () => {
    if (!firstJobsCursor) return;
    if (!jobsMoreRequested) {
      setJobsMoreRequested(true);
      return;
    }
    if (extraJobs.isError && !extraJobs.data) {
      void extraJobs.refetch();
      return;
    }
    void extraJobs.fetchNextPage();
  };
  const locationPages = storageAccessDenied(locations.error) ? undefined : locations.data?.pages;
  const locationItems = useMemo(() => {
    const seen = new Set<string>();
    const list: StorageLocationOut[] = [];
    for (const page of locationPages ?? []) {
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        list.push(item);
      }
    }
    return list;
  }, [locationPages]);
  const { sentinelRef: sourcesSentinelRef, handleVisibleRange: handleSourcesVisibleRange } =
    useVirtualInfiniteList({
      itemCount: sourceItems.length,
      estimateSize: 160,
      hasNextPage: !!summary.hasNextPage,
      isFetchingNextPage: summary.isFetchingNextPage,
      isFetchNextPageError: summary.isFetchNextPageError,
      fetchNextPage: () => summary.fetchNextPage(),
      resetKey: locationId,
      scrollElementRef: sourcesScrollRef,
      enabled: allowed && !!locationId,
    });
  const { sentinelRef: jobsSentinelRef, handleVisibleRange: handleJobsVisibleRange } =
    useVirtualInfiniteList({
      itemCount: jobItems.length,
      estimateSize: 40,
      hasNextPage: jobsHasMore,
      isFetchingNextPage: jobsFetchingNext,
      isFetchNextPageError: jobsFetchError,
      fetchNextPage: loadMoreJobs,
      resetKey: locationId,
      scrollElementRef: jobsScrollRef,
      enabled: allowed && !!locationId && historyOpen,
    });
  const topError =
    (locations.error && !locations.isFetchNextPageError ? locations.error : null) ||
    (summary.error && !summary.isFetchNextPageError ? summary.error : null);
  if (!allowed) return null;
  return (
    <section
      aria-label="存储位置关联来源"
      className={
        selectedLocationId
          ? "border-t border-border pt-4 text-sm"
          : "mb-5 rounded-lg border border-border bg-card p-4 text-sm"
      }
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h3 className="text-sm font-semibold">来源诊断</h3>
          <InfoHint
            kind="help"
            label="查看来源诊断说明"
            items={[
              "只读已有观测记录，不实时探测原件或生成预览。",
              "原件、预览和任务进展分别展示，详细差异可进入对应数据集查看。",
            ]}
          />
        </div>
        {locationId && (
          <Button
            ref={refreshRef}
            size="sm"
            variant="default"
            disabled={summary.isFetching}
            onClick={() => {
              setJobsMoreRequested(false);
              void summary.refetch();
              void client.invalidateQueries({ queryKey: ["storage-faults"] });
            }}
          >
            刷新诊断
          </Button>
        )}
      </div>
      {!selectedLocationId && (
        <>
          <label className="flex max-w-full flex-col items-start gap-1.5">
            存储位置历史
            <select
              aria-describedby={locationHint}
              className="h-(--sc-ctrl-h-md) max-w-full rounded-md border border-input bg-background px-(--sc-ctrl-px-md) py-0 text-sm leading-none text-foreground"
              value={locationId}
              onChange={(event) => {
                setLocationId(event.target.value);
                setJobId(null);
                setHistoryOpen(false);
                setJobsMoreRequested(false);
              }}
            >
              <option value="" disabled hidden />
              {locationItems.map((location) => (
                <option key={location.id} value={location.id}>
                  {location.name} · {location.kind}
                  {location.enabled ? "" : "（停用）"}
                </option>
              ))}
            </select>
          </label>
          <p id={locationHint} className="mt-2 text-xs leading-relaxed text-muted-foreground">
            选择位置后查看其关联来源与后台任务。
          </p>
          {locationPages && (
            <VirtualListFooter
              loadedCount={locationItems.length}
              total={locationPages[0]?.total}
              hasNextPage={!!locations.hasNextPage}
              isFetchingNextPage={locations.isFetchingNextPage}
              isFetchNextPageError={locations.isFetchNextPageError}
              onRetryNextPage={() => void locations.fetchNextPage()}
              onLoadMore={() => void locations.fetchNextPage()}
              loadMoreLabel="加载更多位置"
              className="mt-2 border-t-0 px-0 py-1"
            />
          )}
        </>
      )}
      {locationId && (
        <div className="space-y-4">
          {summary.isPending && (
            <p role="status" className="text-xs text-muted-foreground">
              正在读取来源诊断…
            </p>
          )}
          {sourceData && <StorageSourceUsage value={sourceData.usage} />}
          {!denied && (
            <div className={sourceData ? "border-t border-border pt-4" : undefined}>
              <StorageFaultsPanel
                locationId={locationId}
                returnTo={returnTo}
                hideRefresh
                onJob={openJob}
              />
            </div>
          )}
          {sourceData && (
            <div className="space-y-2 border-t border-border pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-sm font-semibold tabular-nums">
                  关联来源 · {sourceData.total ?? sourceItems.length}
                </h4>
                <Link
                  className="inline-flex min-h-6 items-center text-xs text-foreground underline decoration-border-strong underline-offset-2"
                  to={`/datasets?${new URLSearchParams({ location_id: locationId, ...(returnTo ? { return: returnTo } : {}) })}`}
                >
                  查看受影响数据集 · {sourceData.dataset_count}
                </Link>
              </div>
              {!sourceItems.length ? (
                <p className="text-xs text-muted-foreground">暂无可见来源。</p>
              ) : (
                <VirtualListViewport
                  items={sourceItems}
                  getItemKey={(source) => source.source_id}
                  estimateSize={160}
                  virtualizeThreshold={20}
                  ariaLabel="关联来源列表"
                  className="max-h-[420px]"
                  listClassName="divide-y divide-border"
                  scrollElementRef={sourcesScrollRef}
                  sentinelRef={sourcesSentinelRef}
                  onVisibleRangeChange={handleSourcesVisibleRange}
                  footer={
                    <VirtualListFooter
                      loadedCount={sourceItems.length}
                      total={sourceData.total}
                      hasNextPage={!!summary.hasNextPage}
                      isFetchingNextPage={summary.isFetchingNextPage}
                      isFetchNextPageError={summary.isFetchNextPageError}
                      onRetryNextPage={() => void summary.fetchNextPage()}
                      onLoadMore={() => void summary.fetchNextPage()}
                      loadMoreLabel="加载更多来源"
                      className="px-0"
                    />
                  }
                >
                  {(source) => (
                    <article className="min-w-0 py-2 leading-relaxed">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0 break-words text-sm font-semibold">
                          {source.dataset_id ? (
                            <Link
                              className="text-foreground underline decoration-border-strong underline-offset-2"
                              to={sourceHref(source.dataset_id, source.source_id, returnTo)}
                            >
                              {source.dataset_name} / {source.source_name}
                            </Link>
                          ) : (
                            <span>{source.source_name}（原数据集已删除）</span>
                          )}
                        </div>
                        <span className="text-xs text-muted-foreground">
                          {source.unregistered_at ? "已注销" : source.enabled ? "已启用" : "已停用"}
                        </span>
                      </div>
                      <div className="mt-2">
                        <ExternalProtectionSummary value={source.external_protection} />
                      </div>
                      <SourceDiagnostics
                        value={source.diagnostics}
                        datasetId={source.dataset_id}
                        sourceId={source.source_id}
                        showFaults={role === "super_admin"}
                        returnTo={returnTo}
                        onJob={openJob}
                      />
                    </article>
                  )}
                </VirtualListViewport>
              )}
              <details
                open={historyOpen}
                onToggle={(event) => setHistoryOpen(event.currentTarget.open)}
                className="group pt-1"
              >
                <summary className="inline-flex min-h-6 cursor-pointer list-none items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground tabular-nums [&::-webkit-details-marker]:hidden">
                  <Icon
                    name="chevRight"
                    size={12}
                    className="shrink-0 transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
                  />
                  <span>关联后台任务历史 · {sourceData.jobs.total ?? jobItems.length}</span>
                </summary>
                <div className="mt-3 space-y-2">
                  {!jobItems.length ? (
                    <p className="text-muted-foreground">暂无保留的任务记录。</p>
                  ) : (
                    <VirtualListViewport
                      items={jobItems}
                      getItemKey={(job) => job.id}
                      estimateSize={40}
                      virtualizeThreshold={20}
                      ariaLabel="关联后台任务列表"
                      className="max-h-[320px]"
                      listClassName="space-y-1"
                      scrollElementRef={jobsScrollRef}
                      sentinelRef={jobsSentinelRef}
                      onVisibleRangeChange={handleJobsVisibleRange}
                      footer={
                        <VirtualListFooter
                          loadedCount={jobItems.length}
                          total={sourceData.jobs.total}
                          hasNextPage={jobsHasMore}
                          isFetchingNextPage={jobsFetchingNext}
                          isFetchNextPageError={jobsFetchError}
                          onRetryNextPage={loadMoreJobs}
                          onLoadMore={loadMoreJobs}
                          loadMoreLabel="加载更多任务"
                          className="px-0"
                        />
                      }
                    >
                      {(job) => (
                        <div>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-auto max-w-full whitespace-normal text-left"
                            onClick={(event) => openJob(job.id, event.currentTarget)}
                          >
                            {job.kind === "dataset_scan" ? "扫描" : "预检 / 登记"} ·{" "}
                            {JOB_STATUS_LABEL[job.status as keyof typeof JOB_STATUS_LABEL] ??
                              job.status}{" "}
                            · {evidenceDate(job.created_at)}
                          </Button>
                        </div>
                      )}
                    </VirtualListViewport>
                  )}
                </div>
              </details>
            </div>
          )}
        </div>
      )}
      {topError && (
        <p role="alert" className="mt-2 text-status-danger">
          {sourceData ? "诊断刷新失败，当前显示上次结果。" : ""}
          {verifiedContentError(topError)}
        </p>
      )}
      {jobId && !denied && (
        <AsyncJobDetailModal
          jobId={jobId}
          returnFocusRef={returnFocusRef}
          onClose={() => {
            if (!returnFocusRef.current?.isConnected) returnFocusRef.current = refreshRef.current;
            setJobId(null);
          }}
        />
      )}
    </section>
  );
}
