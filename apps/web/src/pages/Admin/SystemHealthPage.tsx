import { Page, PageHeader } from "@/components/layout/Page";
import { NAV } from "@/components/shell/navigation";
import { ListPagination } from "@/components/ui/ListPagination";
import { useListPagination } from "@/hooks/useListPagination";
import { listStyles } from "@/components/ui/listStyles";

import { useQuery } from "@tanstack/react-query";
import { adminSystemHealthApi, type SystemHealthStatus } from "@/api/adminSystemHealth";
import { Icon } from "@/components/ui/Icon";
import { Badge } from "@/components/ui/Badge";

const STATUS_LABEL: Record<SystemHealthStatus, string> = {
  ok: "正常",
  degraded: "降级",
  down: "不可用",
};

const STATUS_CLASS: Record<SystemHealthStatus, string> = {
  ok: "border-emerald-500/30 bg-status-positive-soft text-status-positive",
  degraded: "border-amber-500/30 bg-status-caution-soft text-status-caution",
  down: "border-rose-500/30 bg-status-danger-soft text-status-danger",
};

const STATUS_VARIANT: Record<SystemHealthStatus, "success" | "warning" | "danger"> = {
  ok: "success",
  degraded: "warning",
  down: "danger",
};

const PILL_BASE = "inline-flex items-center rounded-sm border px-1.5 py-0.5 text-xs font-semibold";

function formatLatency(value: number | null): string {
  return value == null ? "—" : `${value.toFixed(1)}ms`;
}

function formatHeartbeat(value: number | null): string {
  if (value == null) return "未知";
  if (value < 60) return `${Math.round(value)}s`;
  const minutes = value / 60;
  if (minutes < 60) return `${minutes.toFixed(1)}m`;
  return `${(minutes / 60).toFixed(1)}h`;
}

export function SystemHealthPage() {
  const healthQ = useQuery({
    queryKey: ["admin", "system-health"],
    queryFn: () => adminSystemHealthApi.get(),
    refetchInterval: 12_000,
    retry: false,
  });

  const data = healthQ.data;
  const queues = useListPagination(data?.celery.queues ?? []);
  const workers = useListPagination(data?.celery.workers ?? []);

  return (
    <Page>
      <PageHeader
        title={NAV.adminHealth.label}
        description="PostgreSQL、Redis、MinIO 与 Celery worker 的实时探测结果。"
        meta={
          data && (
            <Badge variant={STATUS_VARIANT[data.status]} className="gap-1.5">
              <Icon name="activity" size={12} />
              <span>{STATUS_LABEL[data.status]}</span>
              <span className="font-medium text-muted-foreground">v{data.version}</span>
            </Badge>
          )
        }
      />

      {healthQ.isLoading && (
        <div className="p-5 text-center text-xs text-muted-foreground">加载中…</div>
      )}
      {healthQ.isError && (
        <div className="p-5 text-center text-xs text-muted-foreground">系统健康数据加载失败</div>
      )}

      {data && (
        <>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3">
            {data.components.map((component) => (
              <div
                key={component.name}
                className="min-h-[112px] rounded-md border border-border bg-card p-3.5"
              >
                <div className="flex items-center justify-between gap-2.5">
                  <span className="text-sm font-semibold">{component.label}</span>
                  <span className={`${PILL_BASE} ${STATUS_CLASS[component.status]}`}>
                    {STATUS_LABEL[component.status]}
                  </span>
                </div>
                <div className="mt-[18px] text-stat font-semibold tabular-nums">
                  {formatLatency(component.latency_ms)}
                </div>
                {component.detail && (
                  <div className="mt-2 text-xs leading-[1.4] text-status-danger">
                    {component.detail}
                  </div>
                )}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] gap-4 max-md:grid-cols-1">
            <section className="overflow-hidden rounded-md border border-border bg-card">
              <div className="flex items-center justify-between gap-2.5 border-b border-border px-3.5 py-3">
                <h2 className="text-md font-semibold">Celery 队列</h2>
                <span className="text-xs text-muted-foreground">
                  {data.celery.queues.length} 个队列
                </span>
              </div>
              {data.celery.queues.length === 0 ? (
                <div className="p-5 text-center text-xs text-muted-foreground">暂无积压任务</div>
              ) : (
                <div className={listStyles.scroll}>
                  <table className={listStyles.table}>
                    <thead>
                      <tr>
                        <th>Queue</th>
                        <th>Length</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {queues.items.map((queue) => (
                        <tr key={queue.name}>
                          <td>{queue.name}</td>
                          <td className="tabular-nums">{queue.length}</td>
                          <td>
                            <span className={`${PILL_BASE} ${STATUS_CLASS[queue.status]}`}>
                              {STATUS_LABEL[queue.status]}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <ListPagination
                label="队列"
                page={queues.page}
                pageSize={queues.pageSize}
                total={queues.total}
                onPageChange={queues.setPage}
                onPageSizeChange={queues.setPageSize}
              />
            </section>

            <section className="overflow-hidden rounded-md border border-border bg-card">
              <div className="flex items-center justify-between gap-2.5 border-b border-border px-3.5 py-3">
                <h2 className="text-md font-semibold">Celery Workers</h2>
                <span className="text-xs text-muted-foreground">
                  active {data.celery.active_count}
                </span>
              </div>
              {data.celery.workers.length === 0 ? (
                <div className="p-5 text-center text-xs text-muted-foreground">
                  没有 worker 响应
                </div>
              ) : (
                <div className={listStyles.scroll}>
                  <table className={listStyles.table}>
                    <thead>
                      <tr>
                        <th>Worker</th>
                        <th>Heartbeat</th>
                        <th>Pool</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {workers.items.map((worker) => (
                        <tr key={worker.name}>
                          <td>{worker.name}</td>
                          <td>{formatHeartbeat(worker.last_heartbeat_seconds_ago)}</td>
                          <td className="tabular-nums">{worker.pool_max ?? "—"}</td>
                          <td>
                            <span className={`${PILL_BASE} ${STATUS_CLASS[worker.status]}`}>
                              {STATUS_LABEL[worker.status]}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <ListPagination
                label="Worker"
                page={workers.page}
                pageSize={workers.pageSize}
                total={workers.total}
                onPageChange={workers.setPage}
                onPageSizeChange={workers.setPageSize}
              />
            </section>
          </div>
        </>
      )}
    </Page>
  );
}
