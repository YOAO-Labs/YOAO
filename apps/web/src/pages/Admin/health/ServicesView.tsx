import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { useEffect, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Navigate } from "react-router-dom";
import {
  adminSystemHealthApi,
  type SystemHealthResponse,
  type SystemHealthStatus,
} from "@/api/adminSystemHealth";
import { ApiError } from "@/api/client";
import { PageSection } from "@/components/layout/PageSection";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { ListPagination } from "@/components/ui/ListPagination";
import { listStyles } from "@/components/ui/listStyles";
import { useListPagination } from "@/hooks/useListPagination";
import { usePageVisible } from "@/hooks/usePageVisible";

const STATUS = {
  down: { label: "不可用", variant: "danger", rank: 0 },
  degraded: { label: "降级", variant: "warning", rank: 1 },
  ok: { label: "正常", variant: "success", rank: 2 },
} as const;

const probeClock = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "long" });

const TABLE = `${listStyles.table} [overflow-wrap:anywhere] @max-[34rem]/health-stage:[&_td]:px-1 @max-[34rem]/health-stage:[&_th]:px-1 @max-[34rem]/health-stage:[&_th]:whitespace-normal`;

function Status({ value }: { value: SystemHealthStatus }) {
  return <Badge variant={STATUS[value].variant}>{STATUS[value].label}</Badge>;
}

function CelerySections({
  celery,
  probeFailed,
}: {
  celery: SystemHealthResponse["celery"];
  probeFailed: boolean;
}) {
  const queues = useListPagination(celery.queues);
  const workers = useListPagination(celery.workers);
  return (
    <>
      <PageSection title="Celery 队列" description="按队列查看等待执行的任务。">
        {queues.total > 0 ? (
          <>
            <ScrollArea className={listStyles.scroll}>
              <table className={TABLE} aria-label="队列积压">
                <thead>
                  <tr>
                    <th>队列</th>
                    <th>积压任务</th>
                    <th>状态</th>
                  </tr>
                </thead>
                <tbody>
                  {queues.items.map((q) => (
                    <tr key={q.name}>
                      <td className="font-mono">{q.name}</td>
                      <td>{q.length}</td>
                      <td>
                        <Status value={q.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollArea>
            <ListPagination
              label="队列"
              page={queues.page}
              pageSize={queues.pageSize}
              total={queues.total}
              onPageChange={queues.setPage}
              onPageSizeChange={queues.setPageSize}
            />
          </>
        ) : (
          <p className="text-sm text-muted-foreground">
            {probeFailed ? "Celery 探测失败，积压数量未知。" : "本次探测未报告积压任务。"}
          </p>
        )}
      </PageSection>
      <PageSection
        title="Celery Worker"
        description={!probeFailed && `本次有 ${celery.active_count} 个 Worker 响应。`}
      >
        {workers.total > 0 ? (
          <>
            <ScrollArea className={listStyles.scroll}>
              <table className={TABLE} aria-label="Worker 心跳">
                <thead>
                  <tr>
                    <th>Worker</th>
                    <th>最近心跳</th>
                    <th>并发</th>
                    <th>状态</th>
                  </tr>
                </thead>
                <tbody>
                  {workers.items.map((w) => (
                    <tr key={w.name}>
                      <td className="font-mono">{w.name}</td>
                      <td>
                        {w.last_heartbeat_seconds_ago == null
                          ? "未知"
                          : `${Math.round(w.last_heartbeat_seconds_ago)} 秒前`}
                      </td>
                      <td>{w.pool_max ?? "—"}</td>
                      <td>
                        <Status value={w.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollArea>
            <ListPagination
              label="Worker"
              page={workers.page}
              pageSize={workers.pageSize}
              total={workers.total}
              onPageChange={workers.setPage}
              onPageSizeChange={workers.setPageSize}
            />
          </>
        ) : (
          <p className="text-sm text-status-danger">
            未取得 Worker 心跳。请检查 Worker 与消息代理的连接后重试。
          </p>
        )}
      </PageSection>
    </>
  );
}

export function ServicesView({ owner }: { owner: string }) {
  const visible = usePageVisible();
  const client = useQueryClient();
  const queryKey = useMemo(() => ["admin", "system-health", owner] as const, [owner]);
  const probe = useQuery({
    queryKey,
    queryFn: ({ signal }) => adminSystemHealthApi.get(signal),
    enabled: visible,
    refetchInterval: 12_000,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  useEffect(() => {
    if (!visible) void client.cancelQueries({ queryKey, exact: true });
  }, [client, queryKey, visible]);

  if (
    probe.error instanceof ApiError &&
    (probe.error.status === 401 || probe.error.status === 403)
  ) {
    return <Navigate to="/unauthorized" replace />;
  }
  const refresh = (
    <Button
      type="button"
      size="sm"
      onClick={() => void probe.refetch()}
      disabled={!visible || probe.isFetching}
    >
      {probe.isFetching ? "探测中…" : probe.isError ? "重试探测" : "立即刷新"}
    </Button>
  );
  const data = probe.data;
  if (!data) {
    return (
      <PageSection title="探测服务" actions={probe.isError && refresh}>
        <p role="status" className="text-sm text-muted-foreground">
          {probe.isError ? "未能取得服务健康数据。请重试探测。" : "正在等待首次探测结果。"}
        </p>
      </PageSection>
    );
  }

  const updated = new Date(probe.dataUpdatedAt);
  const components = [...data.components].sort(
    (a, b) => STATUS[a.status].rank - STATUS[b.status].rank,
  );
  const celeryProbeFailed =
    data.celery.workers.length === 0 &&
    data.components.some((c) => c.name === "celery" && c.status === "down");
  return (
    <div className="space-y-6 tabular-nums">
      <PageSection
        title="基础服务"
        badge={<Status value={data.status} />}
        description={
          <>
            版本 {data.version} · 最近成功探测{" "}
            <time dateTime={updated.toISOString()}>{probeClock.format(updated)}</time>
          </>
        }
        actions={refresh}
      >
        {probe.isError && (
          <p role="status" className="mb-3 text-sm text-status-caution">
            刷新失败。下方保留上次成功探测的结果。
          </p>
        )}
        <ScrollArea className={listStyles.scroll}>
          <table className={TABLE} aria-label="基础服务探测">
            <thead>
              <tr>
                <th>服务</th>
                <th>状态</th>
                <th>探测耗时</th>
                <th>说明</th>
              </tr>
            </thead>
            <tbody>
              {components.map((c) => (
                <tr key={c.name}>
                  <td className="font-medium">{c.label}</td>
                  <td>
                    <Status value={c.status} />
                  </td>
                  <td>{c.latency_ms == null ? "—" : `${c.latency_ms} ms`}</td>
                  <td>{c.detail ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollArea>
      </PageSection>
      <CelerySections celery={data.celery} probeFailed={celeryProbeFailed} />
    </div>
  );
}
