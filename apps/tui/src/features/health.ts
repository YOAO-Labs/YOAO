import type { SystemHealthResponse } from "@yoao/api-types";
import { check, collection, count, facts, type Route, type Row } from "./desk.ts";
import { governancePage, sections, type Section } from "./governance-access.ts";
import { label, metric } from "./health-fields.ts";
import { resources } from "./health-resources.ts";
import { bindings, latency, routing, topology } from "./health-routing.ts";
import type { CategoryDatum, ChartSpec, KpiCard } from "./visual.ts";

const statuses = { down: "不可用", degraded: "降级", ok: "正常" };
const rank = { down: 0, degraded: 1, ok: 2 };

function status(value: SystemHealthResponse["status"]) {
  check(typeof value === "string" && Object.hasOwn(statuses, value));
  return statuses[value];
}

function reason(detail?: string | null) {
  if (!detail) return "—";
  check(typeof detail === "string");
  if (detail === "no workers responded") return "没有 Worker 响应";
  if (/timed? ?out|超时/i.test(detail)) return "连接超时";
  if (/connection refused|拒绝连接/i.test(detail)) return "连接被拒绝";
  if (/access ?denied|forbidden|permission denied|无权/i.test(detail)) return "访问被拒绝";
  if (/certificate|证书/i.test(detail)) return "证书检查失败";
  return "原始诊断已隐藏";
}

export function services(): Route {
  return governancePage("服务健康", "root", async (read) => {
    const data = (await read("/admin/system-health")) as SystemHealthResponse;
    check(
      Array.isArray(data?.components) &&
        data.components.length &&
        Array.isArray(data.celery?.queues) &&
        Array.isArray(data.celery.workers),
    );
    const { workers, queues, active_count } = data.celery;
    check(count(active_count) === workers.length);
    const received = new Date().toISOString();
    const version = label(data.version);
    const overall = status(data.status);
    const rows: Row[] = [];
    const components = data.components.toSorted((a, b) => rank[a?.status] - rank[b?.status]);
    const failed =
      !workers.length && components.some((c) => c?.name === "celery" && c.status === "down");
    const response = failed ? "Worker 响应未知" : `${active_count} 个 Worker 响应`;
    for (const [i, c] of components.entries()) {
      const name = label(c?.label);
      const health = status(c.status);
      const elapsed = metric(c.latency_ms, " ms");
      const note = reason(c.detail);
      rows.push({
        id: `component:${i}`,
        values: { group: "基础服务", name, status: health, value: elapsed, detail: note },
        facts: [
          ...facts("基础服务", { 服务: name, 状态: health, 探测耗时: elapsed, 说明: note }),
          ...facts("本次检查", {
            总体状态: overall,
            版本: version,
            终端接收时间: received,
            Worker: response,
          }),
        ],
      });
    }
    for (const [i, q] of queues.entries()) {
      const name = label(q?.name);
      const health = status(q.status);
      const backlog = `${count(q.length)} 个任务`;
      rows.push({
        id: `queue:${i}`,
        values: { group: "Celery 队列", name, status: health, value: `积压 ${backlog}` },
        facts: facts("Celery 队列", {
          队列: name,
          积压任务: backlog,
          状态: health,
          终端接收时间: received,
        }),
      });
    }
    if (!queues.length) {
      const note = failed ? "Celery 探测失败，积压数量未知" : "本次未报告积压任务";
      rows.push({
        id: "queues",
        values: { group: "Celery 队列", name: "积压任务", value: note },
        facts: facts("Celery 队列", { 说明: note }),
      });
    }
    for (const [i, w] of workers.entries()) {
      const name = label(w?.name);
      const health = status(w.status);
      const age = w.last_heartbeat_seconds_ago;
      const heartbeat =
        age == null ? "未知" : age < 0 ? `时钟偏差 ${metric(age, " 秒")}` : metric(age, " 秒前");
      const pool = w.pool_max == null ? "未知" : count(w.pool_max);
      rows.push({
        id: `worker:${i}`,
        values: {
          group: "Celery Worker",
          name,
          status: health,
          value: `心跳 ${heartbeat}`,
          detail: `并发 ${pool}`,
        },
        facts: facts("Celery Worker", {
          Worker: name,
          最近心跳: heartbeat,
          最大并发: pool,
          状态: health,
          本次响应: response,
          终端接收时间: received,
        }),
      });
    }
    if (!workers.length) {
      const note = "未取得 Worker 心跳，请检查 Worker 与消息代理的连接";
      rows.push({
        id: "workers",
        values: { group: "Celery Worker", name: "心跳", value: note },
        facts: facts("Celery Worker", { 说明: note }),
      });
    }
    const latencyBars: CategoryDatum[] = components
      .filter((c) => typeof c.latency_ms === "number" && Number.isFinite(c.latency_ms))
      .map((c) => ({
        label: label(c.label),
        value: Math.round(c.latency_ms! * 10) / 10,
        tone: c.status === "down" ? "danger" : c.status === "degraded" ? "warning" : "positive",
      }));
    const okComponents = components.filter((c) => c.status === "ok").length;
    const backlogTotal = queues.reduce((sum, q) => sum + count(q.length), 0);
    const kpis: KpiCard[] = [
      {
        label: "总体健康",
        value: overall,
        detail: `版本 ${version}`,
        tone: data.status === "ok" ? "positive" : data.status === "degraded" ? "warning" : "danger",
      },
      {
        label: "基础服务正常",
        value: `${okComponents} / ${components.length}`,
        progress: Math.round((okComponents / components.length) * 100),
        tone: okComponents === components.length ? "positive" : "warning",
      },
      {
        label: "Worker 响应",
        value: failed ? "未知" : `${active_count} 个`,
        tone: failed || active_count === 0 ? "danger" : "positive",
      },
      {
        label: "队列积压",
        value: failed ? "未知" : `${backlogTotal} 个`,
        tone: backlogTotal > 0 ? "warning" : "positive",
      },
    ];
    const charts: ChartSpec[] = latencyBars.length
      ? [
          {
            kind: "hbar",
            title: "基础服务探测耗时",
            subtitle: "本次健康检查（ms）",
            unit: "ms",
            items: latencyBars,
          },
        ]
      : [];
    return collection(
      [
        ["name", "服务 / 队列 / Worker"],
        ["status", "状态"],
        ["group", "分组"],
        ["value", "耗时 / 积压 / 心跳"],
        ["detail", "说明 / 并发"],
      ],
      rows,
      {
        summary: `${overall} · 版本 ${version} · ${response} · 接收于 ${received}`,
        visual: { kpis, charts },
      },
    );
  });
}

export function performance(): Route {
  return governancePage("平台性能", "manager", async (_read, _cursor, actor) => {
    const root = actor.role === "super_admin";
    const entries: Section[] = [
      [
        "资源",
        "推理服务",
        root
          ? "上次检查的容器、GPU、宿主机和模型读数"
          : "注册状态与最近检查时间；资源读数仅见于实时流",
        resources(),
      ],
      ["可用性", "服务池拓扑", "可路由实例、成员和接流状态", topology()],
    ];
    if (root)
      entries.push(
        ["资源", "项目绑定", "按项目核对已启用的推理服务", bindings()],
        ["负载", "路由观测", "在途执行、健康时效、熔断和来源", routing()],
        ["耗时", "推理耗时", "近 7 或 30 天的推理分位数与失败率", latency()],
      );
    return sections("手动刷新平台快照 · 实时趋势与本标签页诊断仅在 Web 提供", entries);
  });
}
