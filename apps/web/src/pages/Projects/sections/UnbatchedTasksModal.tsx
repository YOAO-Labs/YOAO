import { useMemo, useRef } from "react";
import { Thumbnail } from "@/components/Thumbnail";
import { Button } from "@/components/shadcn/ui/button";
import { Modal } from "@/components/ui/Modal";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { listStyles } from "@/components/ui/listStyles";
import { flattenTaskPages, useTaskList } from "@/hooks/useTasks";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { PanelQueryState } from "./settingsPrimitives";

export function UnbatchedTasksModal({
  projectId,
  count,
  onClose,
}: {
  projectId: string;
  count: number;
  onClose: () => void;
}) {
  const query = useTaskList(projectId, { unbatched: true, limit: 50 });
  const items = useMemo(() => flattenTaskPages(query.data?.pages), [query.data?.pages]);
  const total = query.data?.pages[0]?.total ?? count;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { sentinelRef, handleVisibleRange, triggerNextPage } = useVirtualInfiniteList({
    itemCount: items.length,
    estimateSize: 56,
    hasNextPage: Boolean(query.hasNextPage),
    isFetchingNextPage: query.isFetchingNextPage,
    isFetchNextPageError: query.isFetchNextPageError,
    fetchNextPage: () => query.fetchNextPage(),
    resetKey: projectId,
    scrollElementRef: scrollRef,
    enabled: !query.isLoading,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={`未归类任务（${count}）`}
      width={560}
      footer={
        <div className="flex justify-end">
          <Button type="button" size="sm" variant="outline" onClick={onClose}>
            关闭
          </Button>
        </div>
      }
    >
      <div className="min-w-0">
        {query.isLoading && <PanelQueryState state="loading" loadingText="正在加载未归类任务…" />}
        {!query.isLoading && query.isError && (
          <PanelQueryState
            state="error"
            errorTitle="未归类任务加载失败"
            errorDetail={(query.error as Error)?.message ?? "请检查网络后重试。"}
            onRetry={() => void query.refetch()}
          />
        )}
        {!query.isLoading && !query.isError && items.length === 0 && (
          <PanelQueryState state="empty" emptyTitle="没有未归类任务" />
        )}
        {items.length > 0 && (
          <VirtualListViewport
            items={items}
            getItemKey={(task) => task.id}
            estimateSize={56}
            ariaLabel="未归类任务列表"
            className="max-h-[60vh] divide-y divide-border"
            scrollElementRef={scrollRef}
            sentinelRef={sentinelRef}
            onVisibleRangeChange={handleVisibleRange}
            footer={
              <VirtualListFooter
                loadedCount={items.length}
                total={total}
                hasNextPage={Boolean(query.hasNextPage)}
                isFetchingNextPage={query.isFetchingNextPage}
                isFetchNextPageError={query.isFetchNextPageError}
                onRetryNextPage={() => void query.fetchNextPage()}
                onLoadMore={triggerNextPage}
              />
            }
          >
            {(task) => (
              <div className={`${listStyles.row} flex items-center gap-2.5`}>
                <Thumbnail
                  src={task.thumbnail_url}
                  blurhash={task.blurhash}
                  alt={task.file_name}
                  width={40}
                  height={40}
                />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div className="text-sm text-foreground wrap-anywhere">{task.file_name}</div>
                  <div className="font-mono text-xs text-muted-foreground tabular-nums">
                    {task.display_id}
                  </div>
                </div>
              </div>
            )}
          </VirtualListViewport>
        )}
      </div>
    </Modal>
  );
}
