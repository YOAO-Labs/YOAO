import { useEffect, useId, useMemo, useRef } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ChevronRight, Folder, FolderOpen, RefreshCw } from "lucide-react";
import { datasetSourcesApi } from "@/api/datasetSources";
import type { DirectoryEntry } from "@/api/generated/types.gen";
import { Button } from "@/components/ui/Button";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { verifiedContentError } from "@/hooks/useVerifiedImage";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/authStore";

const fieldClass =
  "h-(--sc-ctrl-h-md) w-full min-w-0 rounded-md border border-input bg-card px-(--sc-ctrl-px-md) py-0 font-mono text-sm leading-none text-foreground placeholder:font-sans placeholder:text-muted-foreground";
const labelClass = "block text-xs font-medium text-muted-foreground";

export interface StorageLocationDirectoryBrowserProps {
  locationId: string;
  locationKind?: string;
  relativePath: string;
  onRelativePathChange: (nextPath: string) => void;
  disabled?: boolean;
}

export function splitBreadcrumbs(
  path: string,
  isS3: boolean,
): Array<{ label: string; path: string }> {
  if (!isS3) {
    const trimmed = path.replace(/^\/+|\/+$/g, "");
    if (!trimmed) return [];
    const segments = trimmed.split("/").filter(Boolean);
    const crumbs: Array<{ label: string; path: string }> = [];
    let acc = "";
    for (const segment of segments) {
      acc = acc ? `${acc}/${segment}` : segment;
      crumbs.push({ label: segment, path: acc });
    }
    return crumbs;
  }
  if (!path) return [];
  const hasTrailingSlash = path.endsWith("/");
  const rawParts = hasTrailingSlash ? path.slice(0, -1).split("/") : path.split("/");
  const crumbs: Array<{ label: string; path: string }> = [];
  let cursor = 0;
  for (let i = 0; i < rawParts.length; i += 1) {
    const segment = rawParts[i] ?? "";
    const isLast = i === rawParts.length - 1;
    const end = cursor + segment.length + (isLast && !hasTrailingSlash ? 0 : 1);
    crumbs.push({
      label: segment || "/",
      path: path.slice(0, end),
    });
    cursor += segment.length + 1;
  }
  return crumbs;
}

export function StorageLocationDirectoryBrowser({
  locationId,
  locationKind,
  relativePath,
  onRelativePathChange,
  disabled = false,
}: StorageLocationDirectoryBrowserProps) {
  const inputId = useId();
  const hintId = useId();
  const session = useAuthStore((s) => `${s.user?.id ?? ""}/${s.sessionId ?? ""}`);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const isS3 = locationKind === "s3";

  const dirs = useInfiniteQuery({
    queryKey: ["storage-location-directories", session, locationId, relativePath],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      datasetSourcesApi.browse(locationId, relativePath, pageParam, signal),
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
    enabled: Boolean(locationId),
  });

  const entries: DirectoryEntry[] = useMemo(
    () => dirs.data?.pages.flatMap((page) => page.entries) ?? [],
    [dirs.data?.pages],
  );

  const { sentinelRef, handleVisibleRange, triggerNextPage } = useVirtualInfiniteList({
    itemCount: entries.length,
    estimateSize: 34,
    hasNextPage: Boolean(dirs.hasNextPage),
    isFetchingNextPage: dirs.isFetchingNextPage,
    isFetchNextPageError: dirs.isFetchNextPageError,
    fetchNextPage: () => dirs.fetchNextPage(),
    resetKey: `${locationId}|${relativePath}`,
    scrollElementRef: scrollRef,
    enabled: Boolean(locationId && !dirs.isLoading),
  });

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [locationId, relativePath]);

  const breadcrumbs = useMemo(() => splitBreadcrumbs(relativePath, isS3), [relativePath, isS3]);

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={inputId} className={labelClass}>
            {isS3 ? "S3 前缀" : "位置下相对目录"}
          </label>
          {locationId && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={disabled || dirs.isFetching}
              onClick={() => void dirs.refetch()}
            >
              <RefreshCw className="size-3.5" aria-hidden />
              刷新目录
            </Button>
          )}
        </div>
        <input
          id={inputId}
          aria-describedby={hintId}
          className={fieldClass}
          disabled={disabled || !locationId}
          value={relativePath}
          onChange={(e) => onRelativePathChange(e.target.value)}
          placeholder={
            isS3
              ? "留空表示桶前缀根，例如 datasets/2026/"
              : "留空表示位置根目录，例如 traffic/cam01"
          }
        />
        <p id={hintId} className="text-xs leading-relaxed text-muted-foreground">
          {isS3
            ? "S3 前缀按原始字符匹配，保留空格、连续斜线和点段；不会改写对象键。"
            : locationKind === "sftp"
              ? "仅读取运维核验的只读隔离根内相对目录，不跟随符号链接。"
              : "可手工输入或点击下方目录逐层浏览，输入与目录选择双向同步。"}
        </p>
      </div>

      <div className="flex min-h-56 flex-col border-t border-border pt-2.5">
        <nav
          aria-label="目录面包屑"
          className="mb-2 flex flex-wrap items-center gap-1 text-xs text-muted-foreground"
        >
          <button
            type="button"
            disabled={disabled || !locationId}
            onClick={() => onRelativePathChange("")}
            className={cn(
              "inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-muted hover:text-foreground",
              !relativePath && "font-medium text-foreground",
            )}
          >
            <FolderOpen className="size-3.5 shrink-0" aria-hidden />
            <span>根目录</span>
          </button>
          {breadcrumbs.map((crumb, index) => (
            <span key={crumb.path} className="inline-flex items-center gap-1">
              <ChevronRight className="size-3 shrink-0 text-muted-foreground" aria-hidden />
              <button
                type="button"
                disabled={disabled}
                onClick={() => onRelativePathChange(crumb.path)}
                className={cn(
                  "rounded px-1.5 py-0.5 font-mono transition-colors hover:bg-muted hover:text-foreground",
                  index === breadcrumbs.length - 1 && "font-medium text-foreground",
                )}
              >
                {crumb.label}
              </button>
            </span>
          ))}
        </nav>

        {!locationId && (
          <p className="py-6 text-center text-xs text-muted-foreground">
            请先在左侧选择已启用的存储位置以浏览目录。
          </p>
        )}

        {locationId && dirs.isLoading && (
          <p role="status" className="py-6 text-center text-xs text-muted-foreground">
            正在读取目录…
          </p>
        )}

        {locationId && dirs.isError && (
          <div
            role="alert"
            className="space-y-2 rounded-md border border-border bg-status-danger-soft p-(--sc-pad-box) text-xs text-status-danger"
          >
            <p>{verifiedContentError(dirs.error)}</p>
            {relativePath && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={disabled}
                onClick={() => onRelativePathChange("")}
              >
                返回位置根
              </Button>
            )}
          </div>
        )}

        {locationId && !dirs.isLoading && !dirs.isError && entries.length === 0 && (
          <p className="py-6 text-center text-xs text-muted-foreground">
            当前路径下没有子目录，可直接挂载此目录。
          </p>
        )}

        {locationId && !dirs.isLoading && !dirs.isError && entries.length > 0 && (
          <div className="flex flex-col">
            <VirtualListViewport
              items={entries}
              getItemKey={(entry) => entry.relative_path}
              estimateSize={34}
              ariaLabel="子目录列表"
              className="max-h-60 border-t border-border"
              scrollElementRef={scrollRef}
              onVisibleRangeChange={handleVisibleRange}
              footer={
                <>
                  <div ref={sentinelRef} aria-hidden className="h-px w-full" />
                  <VirtualListFooter
                    hasNextPage={Boolean(dirs.hasNextPage)}
                    isFetchingNextPage={dirs.isFetchingNextPage}
                    isFetchNextPageError={dirs.isFetchNextPageError}
                    loadedCount={entries.length}
                    total={null}
                    onRetryNextPage={() => void triggerNextPage()}
                    onLoadMore={() => void triggerNextPage()}
                  />
                </>
              }
            >
              {(entry) => (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onRelativePathChange(entry.relative_path)}
                  className="flex h-(--sc-ctrl-h-sm) w-full items-center gap-2 border-b border-border px-(--sc-ctrl-px-sm) text-left text-sm leading-none text-foreground transition-colors hover:bg-muted"
                >
                  <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">{entry.name}</span>
                  <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                </button>
              )}
            </VirtualListViewport>
          </div>
        )}
      </div>
    </div>
  );
}
