import { Suspense, lazy, useMemo, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { ChevronLeft, ChevronRight } from "lucide-react";

import type { DataManagerMatchItem, DataManagerTask } from "@/api/taskViews";
import { Button as ShadcnButton } from "@/components/shadcn/ui/button";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { Skeleton } from "@/components/shadcn/ui/skeleton";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/shadcn/ui/sheet";
import { useDataManagerMatches } from "@/hooks/useTaskViews";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { buildWorkbenchUrl } from "@/utils/workbenchNavigation";
import { DataManagerErrorState } from "./DataManagerErrorState";
import { formatAnnotationSource, formatGeometryType } from "./dataManagerLabels";

const DataManagerAnnotationPreview = lazy(() =>
  import("./DataManagerAnnotationPreview").then((m) => ({ default: m.default })),
);

export interface DetailStepControls {
  index: number;
  total: number;
  onPrev: () => void;
  onNext: () => void;
}

interface TaskMatchesSheetProps {
  projectId: string;
  task: Pick<DataManagerTask, "id" | "display_id" | "file_name"> | null;
  filterJson: Record<string, unknown>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  stepControls?: DetailStepControls;
}

const ENTITY_LABEL = {
  annotation: "正式标注",
  prediction_shape: "AI 检测候选",
  tracker_job: "AI 追踪候选",
} as const;

const matchItemKey = (item: DataManagerMatchItem) =>
  `${item.entity_kind}-${item.id}-${item.shape_index ?? ""}`;

export function TaskMatchesSheet({
  projectId,
  task,
  filterJson,
  open,
  onOpenChange,
  stepControls,
}: TaskMatchesSheetProps) {
  const navigate = useNavigate();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const resetKey = useMemo(
    () => JSON.stringify([projectId, task?.id ?? null, filterJson]),
    [filterJson, projectId, task?.id],
  );
  const matchesQ = useDataManagerMatches(projectId, task?.id ?? null, filterJson, open, 100);
  const items = useMemo(() => {
    const seen = new Set<string>();
    const merged: DataManagerMatchItem[] = [];
    for (const page of matchesQ.data?.pages ?? []) {
      for (const item of page.items) {
        const key = matchItemKey(item);
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(item);
      }
    }
    return merged;
  }, [matchesQ.data?.pages]);
  const total = matchesQ.data?.pages[0]?.total ?? (matchesQ.data ? items.length : 0);
  const infinite = useVirtualInfiniteList({
    itemCount: items.length,
    estimateSize: 96,
    hasNextPage: Boolean(matchesQ.hasNextPage),
    isFetchingNextPage: matchesQ.isFetchingNextPage,
    isFetchNextPageError: matchesQ.isFetchNextPageError,
    fetchNextPage: () => matchesQ.fetchNextPage(),
    resetKey,
    scrollElementRef: scrollRef,
    enabled: open,
  });

  const headerContent = (
    <div className="flex flex-col gap-3 pb-3">
      {task && (
        <Suspense fallback={<Skeleton className="h-[320px] w-full" />}>
          <DataManagerAnnotationPreview projectId={projectId} taskId={task.id} />
        </Suspense>
      )}
      {matchesQ.isLoading &&
        Array.from({ length: 4 }, (_, index) => <Skeleton key={index} className="h-24 w-full" />)}
      {matchesQ.isError && !items.length && (
        <DataManagerErrorState
          title="无法加载匹配对象"
          description="读取该任务的对象级明细失败，请重试。"
          onRetry={() => void matchesQ.refetch()}
        />
      )}
      {!matchesQ.isLoading && !matchesQ.isError && !items.length && (
        <div className="py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground">
          当前条件没有对象级明细
        </div>
      )}
    </div>
  );

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="sm:max-w-xl">
        <SheetHeader>
          <div className="flex items-start justify-between gap-3 pe-8">
            <div className="min-w-0">
              <SheetTitle>{task?.display_id ?? "匹配对象"}</SheetTitle>
              <SheetDescription>
                {task?.file_name ?? ""} · {total} 个匹配对象或候选
              </SheetDescription>
            </div>
            {stepControls && stepControls.total > 1 && (
              <div className="flex shrink-0 items-center gap-1.5">
                <span className="font-sans text-xs tabular-nums text-muted-foreground">
                  {stepControls.index + 1} / {stepControls.total}
                </span>
                <ShadcnButton
                  type="button"
                  size="icon-xs"
                  variant="outline"
                  aria-label="上一条"
                  disabled={stepControls.index <= 0}
                  onClick={stepControls.onPrev}
                >
                  <ChevronLeft aria-hidden="true" className="size-3.5" />
                </ShadcnButton>
                <ShadcnButton
                  type="button"
                  size="icon-xs"
                  variant="outline"
                  aria-label="下一条"
                  disabled={stepControls.index >= stepControls.total - 1}
                  onClick={stepControls.onNext}
                >
                  <ChevronRight aria-hidden="true" className="size-3.5" />
                </ShadcnButton>
              </div>
            )}
          </div>
        </SheetHeader>
        <VirtualListViewport
          items={items}
          getItemKey={matchItemKey}
          estimateSize={96}
          ariaLabel="匹配对象明细"
          className="min-h-0 flex-1 overscroll-contain px-4"
          listClassName="divide-y divide-border pb-4"
          scrollElementRef={scrollRef}
          sentinelRef={infinite.sentinelRef}
          onVisibleRangeChange={infinite.handleVisibleRange}
          header={headerContent}
          footer={
            <VirtualListFooter
              loadedCount={items.length}
              total={matchesQ.data?.pages[0]?.total ?? null}
              hasNextPage={Boolean(matchesQ.hasNextPage)}
              isFetchingNextPage={matchesQ.isFetchingNextPage}
              isFetchNextPageError={matchesQ.isFetchNextPageError}
              onRetryNextPage={() => void matchesQ.fetchNextPage()}
              onLoadMore={infinite.triggerNextPage}
              loadMoreLabel="加载更多匹配对象"
            />
          }
        >
          {(item) => (
            <article className="py-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium">
                    {item.class_name ?? item.track_id ?? item.id}
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {[
                      item.tool_unit_id,
                      item.annotation_type ? formatGeometryType(item.annotation_type) : null,
                      item.source ? formatAnnotationSource(item.source) : null,
                    ]
                      .filter(Boolean)
                      .join(" · ") || "候选结果"}
                  </div>
                </div>
                <Badge variant={item.entity_kind === "annotation" ? "default" : "warning"}>
                  {ENTITY_LABEL[item.entity_kind]}
                </Badge>
              </div>
              {item.track_id && (
                <div className="mt-2 font-mono text-xs text-muted-foreground">{item.track_id}</div>
              )}
              {Object.keys(item.attributes).length > 0 && (
                <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                  {Object.entries(item.attributes)
                    .slice(0, 6)
                    .map(([key, value]) => (
                      <div key={key} className="contents">
                        <dt className="text-muted-foreground">{key}</dt>
                        <dd className="break-words text-end text-foreground">{String(value)}</dd>
                      </div>
                    ))}
                </dl>
              )}
            </article>
          )}
        </VirtualListViewport>
        <SheetFooter>
          <Button
            variant="primary"
            disabled={!task}
            onClick={() =>
              task &&
              navigate(
                buildWorkbenchUrl(projectId, {
                  taskId: task.id,
                  returnTo: window.location.pathname + window.location.search,
                }),
              )
            }
          >
            在工作台打开任务
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
