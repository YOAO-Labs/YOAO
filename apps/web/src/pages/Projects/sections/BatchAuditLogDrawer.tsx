import { useMemo, useRef, useState } from "react";
import type { BatchAuditLogEntry, BatchResponse } from "@/api/batches";
import { Button } from "@/components/shadcn/ui/button";
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { Badge } from "@/components/ui/Badge";
import { Modal } from "@/components/ui/Modal";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { listStyles } from "@/components/ui/listStyles";
import { useBatchAuditLogsInfinite } from "@/hooks/useBatches";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { BATCH_STATUS_LABELS } from "./batchWorkflow";
import { PanelQueryState, formatDateTimeZh } from "./settingsPrimitives";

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
  "batch.bulk_approve": "批量通过",
  "batch.bulk_reject": "批量驳回",
};

const ROLE_VARIANT: Record<string, "default" | "accent" | "warning" | "success" | "danger"> = {
  super_admin: "danger",
  project_admin: "accent",
  reviewer: "warning",
  annotator: "default",
  viewer: "default",
};

const ROLE_LABEL: Record<string, string> = {
  super_admin: "超级管理员",
  project_admin: "项目管理员",
  reviewer: "审核员",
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
      footer={
        <div className="flex justify-end">
          <Button type="button" size="sm" variant="outline" onClick={onClose}>
            关闭
          </Button>
        </div>
      }
    >
      <div className="min-w-0">
        {isError && !hasLoaded && !isFetchNextPageError && (
          <PanelQueryState
            state="error"
            errorTitle="操作记录加载失败"
            errorDetail="未能拉取该批次的审计记录，请重试。"
            onRetry={() => void refetch()}
          />
        )}
        {isLoading && <PanelQueryState state="loading" loadingText="正在加载操作历史…" />}
        {!isLoading && !isError && items.length === 0 && (
          <PanelQueryState state="empty" emptyTitle="暂无操作记录" />
        )}
        {!isLoading && items.length > 0 && (
          <VirtualListViewport
            items={items}
            getItemKey={(log) => log.id}
            estimateSize={52}
            ariaLabel="批次操作历史"
            className="max-h-[60vh] pe-1"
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
  const time = formatDateTimeZh(log.created_at);
  const role = log.actor_role ?? "";
  const actionLabel = ACTION_LABEL[log.action] ?? log.action;

  const detail = log.detail ?? {};
  const before = (detail as { before?: string }).before;
  const after = (detail as { after?: string }).after;
  const reverse = (detail as { reverse?: boolean }).reverse;
  const reason =
    (detail as { reason?: string; feedback?: string }).reason ??
    (detail as { feedback?: string }).feedback;

  const statusText = (s: string) => (BATCH_STATUS_LABELS as Record<string, string>)[s] ?? s;

  return (
    <div className={`${listStyles.row} text-sm`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-muted-foreground tabular-nums">{time}</span>
        {role && (
          <Badge variant={ROLE_VARIANT[role] ?? "default"} dot>
            {ROLE_LABEL[role] ?? role}
          </Badge>
        )}
        <span className="text-muted-foreground wrap-anywhere">{log.actor_email ?? "—"}</span>
        <span className="font-medium text-foreground">{actionLabel}</span>
        {log.action === "batch.status_changed" && before && after && (
          <span className="text-muted-foreground">
            {statusText(before)} → <strong className="text-foreground">{statusText(after)}</strong>
            {reverse && (
              <span className="ms-1.5 rounded-full bg-status-caution-soft px-1.5 py-px text-xs text-status-caution">
                逆向
              </span>
            )}
          </span>
        )}
        <Button
          type="button"
          size="xs"
          variant="link"
          onClick={() => setOpen((v) => !v)}
          className="ms-auto h-auto p-0 text-xs"
        >
          {open ? "收起" : "详情"}
        </Button>
      </div>
      {reason && (
        <div className="mt-1.5 border-s-2 border-status-caution bg-status-caution-soft px-2 py-1 text-xs text-foreground wrap-anywhere">
          原因：{reason}
        </div>
      )}
      {open && (
        <ScrollArea
          as="pre"
          className="mt-1.5 overflow-x-auto rounded-sm bg-muted p-2 font-mono text-xs text-muted-foreground"
        >
          {JSON.stringify(detail, null, 2)}
        </ScrollArea>
      )}
    </div>
  );
}
