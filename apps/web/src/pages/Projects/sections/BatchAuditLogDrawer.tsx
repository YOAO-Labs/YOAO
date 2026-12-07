import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { listStyles } from "@/components/ui/listStyles";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { useMemo, useRef, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { useBatchAuditLogsInfinite } from "@/hooks/useBatches";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import type { BatchResponse, BatchAuditLogEntry } from "@/api/batches";

const ACTION_LABEL: Record<string, string> = {
  "batch.created": "创建",
  "batch.status_changed": "状态变更",
  "batch.rejected": "驳回",
  "batch.deleted": "删除",
  "batch.distribute_even": "项目级分派",
  "batch.bulk_archive": "批量归档",
  "batch.bulk_delete": "批量删除",
  "batch.bulk_reassign": "批量改派",
  "batch.bulk_activate": "批量激活",
};

const ROLE_VARIANT: Record<string, "default" | "accent" | "warning" | "success" | "danger"> = {
  super_admin: "danger",
  project_admin: "accent",
  reviewer: "warning",
  annotator: "default",
  viewer: "default",
};

const ROLE_LABEL: Record<string, string> = {
  super_admin: "超管",
  project_admin: "项目管理",
  reviewer: "质检员",
  annotator: "标注员",
  viewer: "只读",
};

export function BatchAuditLogDrawer({
  projectId,
  batch,
  onClose,
}: {
  projectId: string;
  batch: BatchResponse;
  onClose: () => void;
}) {
  const scrollElementRef = useRef<HTMLDivElement | null>(null);
  const {
    data,
    isLoading,
    isError,
    isFetchNextPageError,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
    refetch,
  } = useBatchAuditLogsInfinite(projectId, batch.id, true, 50);

  const items = useMemo(() => {
    const seen = new Set<number>();
    const out: BatchAuditLogEntry[] = [];
    for (const page of data?.pages ?? []) {
      for (const entry of page.items) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        out.push(entry);
      }
    }
    return out;
  }, [data]);
  const total = data?.pages[0]?.total ?? null;
  const hasLoaded = Boolean(data?.pages.length);
  const { sentinelRef, handleVisibleRange } = useVirtualInfiniteList({
    itemCount: items.length,
    estimateSize: 48,
    hasNextPage: Boolean(hasNextPage),
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage: () => fetchNextPage(),
    resetKey: `${projectId}:${batch.id}`,
    scrollElementRef,
    enabled: !isLoading,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={`操作历史 · ${batch.display_id} ${batch.name}`}
      width={680}
    >
      <div className="min-w-0">
        {isError && !hasLoaded && !isFetchNextPageError && (
          <div role="alert" className={`${listStyles.empty} flex flex-col items-center gap-2`}>
            <span>操作记录加载失败，请重试。</span>
            <Button size="xs" onClick={() => void refetch()}>
              重新加载
            </Button>
          </div>
        )}
        {isLoading && (
          <div className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground">
            加载中…
          </div>
        )}
        {!isLoading && !isError && items.length === 0 && (
          <div className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground">
            暂无操作记录
          </div>
        )}
        {!isLoading && items.length > 0 && (
          <VirtualListViewport
            items={items}
            getItemKey={(log) => log.id}
            estimateSize={48}
            ariaLabel="批次操作历史"
            className="max-h-[60vh] pr-1"
            scrollElementRef={scrollElementRef}
            sentinelRef={sentinelRef}
            onVisibleRangeChange={handleVisibleRange}
            footer={
              <VirtualListFooter
                loadedCount={items.length}
                total={total}
                hasNextPage={Boolean(hasNextPage)}
                isFetchingNextPage={isFetchingNextPage}
                isFetchNextPageError={isFetchNextPageError}
                onRetryNextPage={() => void fetchNextPage()}
                onLoadMore={() => void fetchNextPage()}
              />
            }
          >
            {(log) => <Entry log={log} />}
          </VirtualListViewport>
        )}
      </div>
    </Modal>
  );
}

function Entry({ log }: { log: BatchAuditLogEntry }) {
  const [open, setOpen] = useState(false);
  const time = log.created_at ? new Date(log.created_at).toLocaleString() : "—";
  const role = log.actor_role ?? "";
  const actionLabel = ACTION_LABEL[log.action] ?? log.action;

  const detail = log.detail ?? {};
  const before = (detail as { before?: string }).before;
  const after = (detail as { after?: string }).after;
  const reverse = (detail as { reverse?: boolean }).reverse;
  const reason = (detail as { reason?: string }).reason;

  return (
    <div className={`${listStyles.row} text-sm`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="mono text-xs text-muted-foreground">{time}</span>
        {role && (
          <Badge variant={ROLE_VARIANT[role] ?? "default"} dot>
            {ROLE_LABEL[role] ?? role}
          </Badge>
        )}
        <span className="text-muted-foreground">{log.actor_email ?? "—"}</span>
        <span className="font-medium">{actionLabel}</span>
        {log.action === "batch.status_changed" && before && after && (
          <span className="text-muted-foreground">
            {before} → <strong className="text-foreground">{after}</strong>
            {reverse && (
              <span className="ml-1.5 rounded-full bg-status-caution-soft px-1.5 py-px text-xs text-status-caution">
                逆向
              </span>
            )}
          </span>
        )}
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="ml-auto cursor-pointer appearance-none border-0 bg-transparent text-xs text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground [font:inherit]"
        >
          {open ? "收起" : "详情"}
        </button>
      </div>
      {reason && (
        <div className="mt-1 border-l-2 border-amber-500 bg-amber-500/[0.08] px-2 py-1 text-xs text-muted-foreground">
          原因：{reason}
        </div>
      )}
      {open && (
        <ScrollArea
          as="pre"
          className="mono mt-1.5 overflow-x-auto rounded-sm bg-muted p-2 text-xs text-muted-foreground"
        >
          {JSON.stringify(detail, null, 2)}
        </ScrollArea>
      )}
    </div>
  );
}
