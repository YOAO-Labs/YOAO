import { useMemo, useRef } from "react";
import { listStyles } from "@/components/ui/listStyles";
import { Modal } from "@/components/ui/Modal";
import { Thumbnail } from "@/components/Thumbnail";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { flattenTaskPages, useTaskList } from "@/hooks/useTasks";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";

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
    <Modal open onClose={onClose} title={`未归类任务（${count}）`} width={560}>
      <div className={listStyles.surface}>
        {query.isLoading && <div className={listStyles.empty}>加载中…</div>}
        {query.isError && (
          <div role="alert" className={listStyles.empty}>
            任务加载失败，请重新打开后重试。
          </div>
        )}
        {!query.isLoading && !items.length && (
          <div className={listStyles.empty}>没有未归类任务。</div>
        )}
        {items.length > 0 && (
          <VirtualListViewport
            items={items}
            getItemKey={(task) => task.id}
            estimateSize={56}
            ariaLabel="未归类任务列表"
            className="max-h-[60vh]"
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
                <div className="flex min-w-0 flex-col gap-0.5">
                  <div className="truncate text-sm text-foreground" title={task.file_name}>
                    {task.file_name}
                  </div>
                  <div className="text-xs tabular-nums text-muted-foreground">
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
