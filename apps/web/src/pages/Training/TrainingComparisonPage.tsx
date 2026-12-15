import { randomId } from "@/utils/id";
import { CopyableError } from "@/components/ui/CopyableError";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { useMemo, useRef } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { useInfiniteQuery, useQueries, useQueryClient, type Query } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { trainingRunsApi } from "@/api/trainingRuns";
import { useAuthStore } from "@/stores/authStore";
import { Page, PageHeader } from "@/components/layout/Page";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { trainingEventsOptions } from "./useTrainingEvents";
import { activeTrainingStates, trainingStatusLabels } from "./trainingPresentation";
import { TrainingComparisonResults } from "./TrainingComparisonResults";
import {
  parseComparison,
  selectionValue,
  type ComparisonExperiment,
  type ComparisonSelection,
} from "./trainingComparison";

function useComparisonReport(
  projectId: string,
  scope: string,
  selection: ComparisonSelection | undefined,
  enabled: boolean,
) {
  return useInfiniteQuery({
    queryKey: [
      "training-comparison-evaluation",
      projectId,
      scope,
      selection?.runId ?? "",
      selection?.attemptId ?? "",
    ],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const result = await trainingRunsApi.evaluation(
        projectId,
        selection!.runId,
        selection!.attemptId,
        pageParam,
        { signal },
        20,
      );
      signal.throwIfAborted();
      if (
        result.provenance.run_id !== selection!.runId ||
        result.provenance.attempt_id !== selection!.attemptId
      )
        throw new Error("返回的评估执行身份不符");
      return result;
    },
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
    enabled: Boolean(selection) && enabled,
    retry: false,
    staleTime: 30000,
  });
}

export function TrainingComparisonPage() {
  const { id = "" } = useParams();
  const userId = useAuthStore((state) => state.user?.id);
  const token = useAuthStore((state) => state.token);
  const scope = useMemo(() => ({ key: randomId(), id, userId, token }), [id, userId, token]);
  return <TrainingComparisonContent key={scope.key} projectId={id} scope={scope.key} />;
}

function TrainingComparisonContent({ projectId, scope }: { projectId: string; scope: string }) {
  const [params, setParams] = useSearchParams();
  const state = parseComparison(params);
  const client = useQueryClient();
  const runs = useInfiniteQuery({
    queryKey: ["training-comparison-picker", projectId, scope],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      trainingRunsApi.list(projectId, pageParam, { signal }, {}, 20),
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
    retry: false,
  });
  const pickerItems = useMemo(
    () => runs.data?.pages.flatMap((page) => page.items) ?? [],
    [runs.data?.pages],
  );
  const pickerTotal = runs.data?.pages[0]?.total ?? undefined;
  const pickerScrollRef = useRef<HTMLDivElement | null>(null);
  const pickerInfinite = useVirtualInfiniteList({
    itemCount: pickerItems.length,
    estimateSize: 64,
    hasNextPage: Boolean(runs.hasNextPage),
    isFetchingNextPage: runs.isFetchingNextPage,
    isFetchNextPageError: runs.isFetchNextPageError,
    fetchNextPage: () => runs.fetchNextPage(),
    resetKey: `${projectId}:${scope}`,
    scrollElementRef: pickerScrollRef,
    enabled: !runs.isPending,
  });
  const details = useQueries({
    queries: state.selections.map((selection) => ({
      queryKey: ["training-comparison-run", projectId, scope, selection.runId],
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const data = await trainingRunsApi.get(projectId, selection.runId, { signal });
        signal.throwIfAborted();
        if (data.run.id !== selection.runId || data.run.project_id !== projectId)
          throw new Error("返回的实验身份不符");
        return data;
      },
      retry: false,
      refetchInterval: (query: Query<Awaited<ReturnType<typeof trainingRunsApi.get>>>) =>
        !query.state.error &&
        query.state.data?.run &&
        activeTrainingStates.has(query.state.data.run.status)
          ? 5000
          : false,
    })),
  });
  const attempts = state.selections.map((s, index) =>
    details[index].error
      ? undefined
      : details[index].data?.attempts.find((a) => a.id === s.attemptId),
  );
  const events = useQueries({
    queries: state.selections.map((s, index) => ({
      ...trainingEventsOptions(
        client,
        projectId,
        s.runId,
        s.attemptId,
        !!attempts[index],
        !!attempts[index] && activeTrainingStates.has(attempts[index]!.status),
        scope,
      ),
      retry: false,
    })),
  });
  const report0 = useComparisonReport(
    projectId,
    scope,
    state.selections[0],
    attempts[0]?.status === "succeeded",
  );
  const report1 = useComparisonReport(
    projectId,
    scope,
    state.selections[1],
    attempts[1]?.status === "succeeded",
  );
  const report2 = useComparisonReport(
    projectId,
    scope,
    state.selections[2],
    attempts[2]?.status === "succeeded",
  );
  const report3 = useComparisonReport(
    projectId,
    scope,
    state.selections[3],
    attempts[3]?.status === "succeeded",
  );
  const reports = [report0, report1, report2, report3];
  const experiments: ComparisonExperiment[] = state.selections.map((selection, index) => {
    const reportQuery = reports[index];
    const firstReport = reportQuery.data?.pages[0];
    const mergedReport =
      details[index].error || reportQuery.error || !firstReport
        ? undefined
        : {
            ...firstReport,
            per_class: reportQuery.data!.pages.flatMap((page) => page.per_class),
          };
    return {
      selection,
      run: details[index].error ? undefined : details[index].data?.run,
      attempt: attempts[index],
      attempts: details[index].data?.attempts ?? [],
      events: details[index].error || events[index].error ? [] : (events[index].data ?? []),
      report: mergedReport,
      perClassHasMore: Boolean(reportQuery.hasNextPage),
      perClassFetchingMore: reportQuery.isFetchingNextPage,
      perClassFetchMoreError: reportQuery.isFetchNextPageError,
      onFetchMorePerClass: () => void reportQuery.fetchNextPage(),
      error:
        details[index].error?.message ??
        (details[index].data && !attempts[index]
          ? "所选执行不存在或不属于此实验，请显式选择其他执行"
          : undefined),
      eventsError: events[index].error?.message,
      reportError: reportQuery.error?.message,
      loading:
        details[index].isPending ||
        (!!attempts[index] && events[index].isPending) ||
        (attempts[index]?.status === "succeeded" && reportQuery.isPending),
    };
  });
  const update = (key: string, value: string) =>
    setParams((previous) => {
      const next = new URLSearchParams(previous);
      next.set(key, value);
      return next;
    });
  const choose = (selections: ComparisonSelection[]) =>
    setParams((previous) => {
      const next = new URLSearchParams(previous);
      next.set("runs", selections.map(selectionValue).join(","));
      if (!selections.some((s) => s.runId === next.get("reference"))) next.delete("reference");
      next.delete("class_page");
      next.delete("class_page_size");
      return next;
    });
  return (
    <Page>
      <PageHeader
        title="实验对比"
        description="选择 2–4 个实验，核对变化的输入与同一口径下的表现。"
        meta={<Badge className="tabular-nums">{state.selections.length} / 4 已选</Badge>}
      />
      {state.error && (
        <div
          role="alert"
          className="mb-4 rounded-lg bg-status-danger-soft p-4 text-sm text-status-danger"
        >
          <p>{state.error}。保留原链接，未替换任何选择。</p>
          <Button size="sm" className="mt-3" onClick={() => setParams(new URLSearchParams())}>
            清空比较链接
          </Button>
        </div>
      )}
      <details className="mb-5" open={state.selections.length < 2 && !state.error}>
        <summary className="cursor-pointer text-sm font-medium">
          选择实验{" "}
          <span className="text-xs font-normal text-muted-foreground">
            · 已选实验保留到移除为止
          </span>
        </summary>
        <div className="mt-4">
          {runs.error && (
            <p role="alert" className="text-sm text-status-danger">
              <CopyableError message={runs.error.message} />
            </p>
          )}
          {runs.isPending && (
            <p role="status" className="text-sm text-muted-foreground">
              正在加载实验…
            </p>
          )}
          {!runs.isPending && !runs.error && pickerItems.length === 0 && (
            <p className="py-4 text-sm text-muted-foreground">项目尚无训练实验。</p>
          )}
          {pickerItems.length > 0 && (
            <VirtualListViewport
              items={pickerItems}
              getItemKey={(run) => run.id}
              estimateSize={64}
              ariaLabel="可选训练实验"
              className="max-h-72"
              listClassName="divide-y divide-border"
              scrollElementRef={pickerScrollRef}
              sentinelRef={pickerInfinite.sentinelRef}
              onVisibleRangeChange={pickerInfinite.handleVisibleRange}
              footer={
                <VirtualListFooter
                  loadedCount={pickerItems.length}
                  total={pickerTotal}
                  hasNextPage={Boolean(runs.hasNextPage)}
                  isFetchingNextPage={runs.isFetchingNextPage}
                  isFetchNextPageError={runs.isFetchNextPageError}
                  onRetryNextPage={() => void runs.fetchNextPage()}
                  onLoadMore={() => void runs.fetchNextPage()}
                  loadMoreLabel="加载更多实验"
                />
              }
            >
              {(run) => {
                const chosen = state.selections.some((s) => s.runId === run.id);
                return (
                  <div className="flex flex-wrap items-center justify-between gap-3 py-3">
                    <div className="min-w-0">
                      <p className="break-words text-sm font-medium">{run.name}</p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {String(run.config.framework)} ·{" "}
                        {trainingStatusLabels[run.status] ?? run.status}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      disabled={
                        !!state.error ||
                        chosen ||
                        state.selections.length >= 4 ||
                        !run.current_attempt_id
                      }
                      onClick={() =>
                        choose([
                          ...state.selections,
                          { runId: run.id, attemptId: run.current_attempt_id! },
                        ])
                      }
                      aria-label={chosen ? `已加入：${run.name}` : `加入比较：${run.name}`}
                    >
                      <Plus aria-hidden="true" className="size-3.5" />
                      {chosen ? "已加入" : "加入比较"}
                    </Button>
                  </div>
                );
              }}
            </VirtualListViewport>
          )}
        </div>
      </details>
      {experiments.length > 0 && (
        <div
          className={`mb-5 grid items-start gap-3 ${experiments.length === 2 ? "md:grid-cols-2" : experiments.length === 3 ? "md:grid-cols-2 xl:grid-cols-3" : "md:grid-cols-2 xl:grid-cols-4"}`}
        >
          {experiments.map((e, index) => (
            <fieldset
              key={e.selection.runId}
              className="min-w-0 rounded-xl border border-border bg-card p-4"
            >
              <legend className="px-1 text-xs text-muted-foreground">实验 {index + 1}</legend>
              <div className="flex items-start justify-between gap-2">
                <h2 className="min-w-0 break-words text-sm font-semibold">
                  {e.run?.name ?? e.selection.runId}
                </h2>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`移除：${e.run?.name ?? e.selection.runId}`}
                  onClick={() =>
                    choose(state.selections.filter((s) => s.runId !== e.selection.runId))
                  }
                >
                  <X aria-hidden="true" className="size-3.5" />
                </Button>
              </div>
              {e.error && (
                <p role="alert" className="mt-3 text-xs text-status-danger">
                  <CopyableError message={e.error} />
                </p>
              )}
              {!e.run && !e.error ? (
                <p role="status" className="text-xs text-muted-foreground">
                  正在加载所选实验…
                </p>
              ) : e.run ? (
                <>
                  <Badge className="mt-2" variant="outline">
                    {trainingStatusLabels[e.attempt?.status ?? e.run.status]}
                  </Badge>
                  <label className="mt-3 block text-xs text-muted-foreground">
                    {e.run.name}的执行
                    <NativeSelect
                      wrapperClassName="mt-1 w-full"
                      value={e.selection.attemptId}
                      onChange={(event) =>
                        choose(
                          state.selections.map((s) =>
                            s.runId === e.selection.runId
                              ? { ...s, attemptId: event.target.value }
                              : s,
                          ),
                        )
                      }
                    >
                      {!e.attempt && <option value={e.selection.attemptId}>所选执行不可用</option>}
                      {e.attempts.map((a) => (
                        <option key={a.id} value={a.id}>
                          执行 #{a.ordinal} · {trainingStatusLabels[a.status] ?? a.status}
                        </option>
                      ))}
                    </NativeSelect>
                  </label>
                  {e.run.current_attempt_id !== e.selection.attemptId && (
                    <p className="mt-2 text-xs text-status-info">
                      当前比较固定在此执行；可在上方选择其他执行。
                    </p>
                  )}
                </>
              ) : null}
            </fieldset>
          ))}
        </div>
      )}
      {experiments.length < 2 ? (
        <p className="rounded-lg bg-muted/40 px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground">
          {experiments.length ? "再加入一个实验即可开始比较。" : "从上方列表加入需要比较的实验。"}
        </p>
      ) : (
        <TrainingComparisonResults experiments={experiments} state={state} onChange={update} />
      )}
    </Page>
  );
}
