import { CopyableError } from "@/components/ui/CopyableError";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { useMemo, useRef } from "react";
import { Link, Outlet, useParams, useSearchParams } from "react-router-dom";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Plus, Sparkles } from "lucide-react";
import { activeLearningApi, type SelectionTask } from "@/api/activeLearning";
import { Page, PageHeader } from "@/components/layout/Page";
import { buttonVariants } from "@/components/shadcn/ui/button";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { listStyles } from "@/components/ui/listStyles";
import { useTrainingViewOwner } from "./trainingViewOwner";
import {
  activeLearningTask,
  roundStatus,
  runningStates,
  useActiveLearningScope,
} from "./useActiveLearning";
import { trainingTaskLabel } from "./trainingPresentation";

export function ActiveLearningPage() {
  const { id = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const value = params.get("task");
  const task = value === "detect" || value === "segment" ? value : undefined;
  const scope = useActiveLearningScope(id);
  return (
    <RoundList
      key={scope}
      projectId={id}
      scope={scope}
      task={task}
      onTask={(next) =>
        setParams((previous) => {
          const updated = new URLSearchParams(previous);
          if (next) updated.set("task", next);
          else updated.delete("task");
          return updated;
        })
      }
    />
  );
}
function RoundList({
  projectId,
  scope,
  task,
  onTask,
}: {
  projectId: string;
  scope: string;
  task?: SelectionTask;
  onTask: (task?: SelectionTask) => void;
}) {
  const { assert } = useTrainingViewOwner(projectId, scope);
  const list = useInfiniteQuery({
    queryKey: ["active-learning-rounds", projectId, scope, task],
    initialPageParam: undefined as string | undefined,
    retry: false,
    queryFn: async ({ pageParam, signal }) => {
      assert(signal);
      const value = await activeLearningApi.list(projectId, pageParam, { signal }, task, 20);
      assert(signal);
      if (
        value.items.some((item) => item.project_id !== projectId || item.spec.round_id !== item.id)
      )
        throw new Error("轮次列表所属项目或身份不符");
      if (
        task &&
        value.items.some(
          (item) => activeLearningTask(item.spec.model_ref?.task ?? item.spec.task) !== task,
        )
      )
        throw new Error("轮次列表任务与当前筛选不一致");
      return value;
    },
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
    refetchInterval: (query) =>
      query.state.data?.pages.some((page) =>
        page.items.some((item) => runningStates.has(item.status)),
      )
        ? 5000
        : false,
  });
  const items = useMemo(
    () => list.data?.pages.flatMap((page) => page.items) ?? [],
    [list.data?.pages],
  );
  const total = list.data?.pages[0]?.total ?? undefined;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const createButtonRef = useRef<HTMLAnchorElement | null>(null);
  const infinite = useVirtualInfiniteList({
    itemCount: items.length,
    estimateSize: 72,
    hasNextPage: Boolean(list.hasNextPage),
    isFetchingNextPage: list.isFetchingNextPage,
    isFetchNextPageError: list.isFetchNextPageError,
    fetchNextPage: () => list.fetchNextPage(),
    resetKey: `${projectId}:${scope}:${task ?? ""}`,
    scrollElementRef: scrollRef,
    enabled: !list.isPending && !list.error,
  });
  return (
    <Page>
      <PageHeader
        title="主动学习"
        description="基于固定模型推荐下一批人工标注样本并保留随机对照。"
        hints={[
          {
            kind: "caution",
            label: "查看选样接纳流程说明",
            content: "保留等量随机对照；所有接纳任务仍按普通草稿批次进入正常分派、标注与审核流程。",
          },
        ]}
        actions={
          <Link
            ref={createButtonRef}
            data-text-edges="end"
            className={buttonVariants({ size: "sm" })}
            to={`/projects/${projectId}/learning/active-learning/new`}
          >
            <Plus aria-hidden="true" className="size-3.5" />
            新建选样轮次
          </Link>
        }
      />
      <div className="mb-3 flex items-center">
        <SegmentedControl
          aria-label="选样任务"
          value={task ?? ""}
          onValueChange={(value) => {
            onTask((value || undefined) as SelectionTask | undefined);
          }}
        >
          <SegmentedControlItem value="">全部任务</SegmentedControlItem>
          <SegmentedControlItem value="detect">目标检测</SegmentedControlItem>
          <SegmentedControlItem value="segment">实例分割</SegmentedControlItem>
        </SegmentedControl>
      </div>
      {list.isPending && (
        <p role="status" className="text-sm text-muted-foreground">
          加载选样轮次…
        </p>
      )}
      {list.error && items.length === 0 && (
        <div role="alert" className="text-sm text-status-danger">
          <CopyableError message={list.error.message} />
          <Button className="ml-3" size="sm" onClick={() => void list.refetch()}>
            重试
          </Button>
        </div>
      )}
      {!list.isPending && !list.error && items.length === 0 && (
        <div className={listStyles.surface}>
          <div className="flex flex-col items-center px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
            <Sparkles aria-hidden="true" className="mb-3 size-6 text-muted-foreground" />
            <h2 className="text-sm font-medium">还没有选样轮次</h2>
            <p className="mt-1.5 text-xs text-muted-foreground">
              准备未分派的图片与就绪模型后，创建首轮主动学习并保留随机对照。
            </p>
            <Link
              to={`/projects/${projectId}/learning/active-learning/new`}
              className={buttonVariants({ variant: "ghost", size: "sm", className: "mt-3" })}
            >
              新建选样轮次
            </Link>
          </div>
        </div>
      )}
      {items.length > 0 && (
        <div className={listStyles.surface}>
          <VirtualListViewport
            items={items}
            getItemKey={(round) => round.id}
            estimateSize={72}
            ariaLabel="选样轮次列表"
            className="max-h-[65vh]"
            listClassName="divide-y divide-border"
            scrollElementRef={scrollRef}
            sentinelRef={infinite.sentinelRef}
            onVisibleRangeChange={infinite.handleVisibleRange}
            footer={
              <VirtualListFooter
                loadedCount={items.length}
                total={total}
                hasNextPage={Boolean(list.hasNextPage)}
                isFetchingNextPage={list.isFetchingNextPage}
                isFetchNextPageError={list.isFetchNextPageError}
                onRetryNextPage={() => void list.fetchNextPage()}
                onLoadMore={() => void list.fetchNextPage()}
                loadMoreLabel="加载更多选样轮次"
              />
            }
          >
            {(round) => (
              <Link
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm transition-colors hover:bg-muted/40"
                to={`/projects/${projectId}/learning/active-learning/${round.id}`}
              >
                <div className="min-w-0">
                  <span className="break-words font-medium">{round.name}</span>
                  <p className="mb-0 mt-1 text-xs tabular-nums text-muted-foreground">
                    {trainingTaskLabel(round.spec.model_ref?.task ?? round.spec.task)} ·{" "}
                    {round.spec.candidate_count} 个候选 · 每组 {round.spec.batch_size} 张 · 已接纳{" "}
                    {round.accepted_tasks} 张
                  </p>
                </div>
                <Badge
                  variant={
                    round.status === "succeeded"
                      ? "success"
                      : round.status === "failed"
                        ? "danger"
                        : "default"
                  }
                >
                  {roundStatus[round.status]}
                </Badge>
              </Link>
            )}
          </VirtualListViewport>
        </div>
      )}
      <Outlet context={{ createButtonRef }} />
    </Page>
  );
}
