import { Skeleton } from "@/components/shadcn/ui/skeleton";
import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/utils";

export interface VirtualListFooterProps {
  loadedCount: number;
  total?: number | null;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError?: boolean;
  errorMessage?: string;
  onRetryNextPage?: () => void;
  onLoadMore?: () => void;
  loadMoreLabel?: string;
  showCount?: boolean;
  showEndLabel?: boolean;
  endLabel?: string;
  className?: string;
}

export function VirtualListFooter({
  loadedCount,
  total,
  hasNextPage,
  isFetchingNextPage,
  isFetchNextPageError = false,
  errorMessage = "加载更多失败，请重试",
  onRetryNextPage,
  onLoadMore,
  loadMoreLabel = "加载更多",
  showCount = true,
  showEndLabel = true,
  endLabel = "已加载全部",
  className,
}: VirtualListFooterProps) {
  if (loadedCount === 0 && !hasNextPage && !isFetchingNextPage && !isFetchNextPageError) {
    return null;
  }

  const countText =
    total != null && total >= loadedCount
      ? `已加载 ${loadedCount} / 共 ${total} 条`
      : `已加载 ${loadedCount} 条`;

  return (
    <div
      data-virtual-list-footer=""
      className={cn(
        "flex flex-col gap-2 border-t border-border/70 px-(--sc-pad-panel) py-(--sc-pad-box-y) text-xs text-muted-foreground",
        className,
      )}
    >
      {isFetchingNextPage && (
        <div role="status" aria-label="正在加载更多" className="space-y-2">
          <Skeleton className="h-4 w-3/4 motion-reduce:animate-none" />
          <Skeleton className="h-3.5 w-1/2 motion-reduce:animate-none" />
        </div>
      )}

      {isFetchNextPageError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 text-status-danger"
        >
          <span className="min-w-0 truncate">{errorMessage}</span>
          {onRetryNextPage && (
            <Button type="button" size="xs" variant="default" onClick={onRetryNextPage}>
              重试加载
            </Button>
          )}
        </div>
      )}

      {!isFetchingNextPage && !isFetchNextPageError && (
        <div className="flex items-center justify-between gap-2 tabular-nums">
          {showCount && <span>{countText}</span>}
          {hasNextPage && onLoadMore ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="ms-auto"
              onClick={onLoadMore}
            >
              {loadMoreLabel}
            </Button>
          ) : (
            !hasNextPage &&
            showEndLabel && <span className="ms-auto text-muted-foreground">{endLabel}</span>
          )}
        </div>
      )}
    </div>
  );
}
