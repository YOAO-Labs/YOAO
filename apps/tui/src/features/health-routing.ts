import type {
  MLIntegrationsOverview,
  PredictionCostStats,
  RuntimeSnapshotResponse,
  TopologyResponse,
} from "@yoao/api-types";
import { check, collection, count, facts, uuid, type Route, type Row } from "./desk.ts";
import { governancePage } from "./governance-access.ts";
import { code, flag, label, metric, mode, rate, stamp, state } from "./health-fields.ts";

function traffic(value: string) {
  check(value === "active" || value === "disabled" || value === "draining");
  return { active: "接流", disabled: "已禁用", draining: "停流中" }[value];
}

const poolStates = { healthy: "健康", degraded: "降级", offline: "离线", unknown: "未知" };

export function topology(): Route {
  return governancePage("服务池拓扑", "manager", async (read, _cursor, actor) => {
    const data = (await read("/admin/ml-integrations/topology")) as TopologyResponse;
    check(Array.isArray(data?.pools) && data.generated_at != null);
    const generated = stamp(data.generated_at);
    const root = actor.role === "super_admin";
    const rows = data.pools.map((p): Row => {
      const id = uuid(p?.id);
      check(
        Array.isArray(p.members) &&
          count(p.member_count) === p.members.length &&
          count(p.routable_instances) <= p.member_count,
      );
      check(typeof p.status === "string" && Object.hasOwn(poolStates, p.status));
      const name = label(p.name);
      const status = poolStates[p.status];
      const available = `${p.routable_instances} / ${p.member_count}`;
      const enabled = flag(p.enabled);
      const info = facts("服务池", {
        名称: name,
        "服务池 ID": id,
        状态: status,
        启用: enabled,
        "可路由 / 成员": available,
        拓扑时间: generated,
      });
      if (root) {
        check(p.status_reason_codes == null || Array.isArray(p.status_reason_codes));
        info.push(
          ...facts("路由", {
            状态原因码: p.status_reason_codes?.map(code).join("、"),
            路由策略: code(p.routing_policy),
            路由代次: count(p.routing_generation),
          }),
        );
      }
      const seen = new Set<string>();
      for (const m of p.members) {
        const member = uuid(m?.registry_id);
        check(!seen.has(member));
        seen.add(member);
        info.push(
          ...facts("服务池成员", {
            实例: label(m.name),
            "实例 ID": member,
            接流状态: traffic(m.traffic_state),
            ...(root
              ? {
                  权重: metric(m.weight),
                  注册状态: m.state == null ? "未知" : state(m.state),
                  最近检查: stamp(m.last_checked_at),
                }
              : {}),
          }),
        );
      }
      return {
        id,
        values: { name, status, available, enabled },
        facts: info,
        link: { kind: "pool", id },
      };
    });
    return collection(
      [
        ["name", "服务池"],
        ["status", "可用性"],
        ["available", "可路由 / 成员"],
        ["enabled", "启用"],
      ],
      rows,
      {
        summary: `路由 ${mode(data.router_mode)} · 拓扑 ${generated} · 按服务端可用性统计`,
        empty: "暂无服务池",
      },
    );
  });
}

export function bindings(): Route {
  return governancePage("项目绑定", "root", async (read) => {
    const data = (await read("/admin/ml-integrations/overview")) as MLIntegrationsOverview;
    check(
      Array.isArray(data?.projects) && count(data.connected_backends) <= count(data.total_backends),
    );
    const rows: Row[] = [];
    for (const p of data.projects) {
      const projectId = uuid(p?.project_id);
      const project = label(p.project_name);
      check(Array.isArray(p.backends));
      for (const b of p.backends) {
        check(b?.project_id === projectId, "推理服务与所属项目不符，请刷新绑定");
        const id = uuid(b.id);
        const name = label(b.name);
        const status = state(b.state);
        const last = stamp(b.last_checked_at);
        rows.push({
          id: `${projectId}:${id}`,
          values: { name, project, status, last },
          facts: facts("项目已启用的实例", {
            项目: project,
            "项目 ID": projectId,
            实例: name,
            "实例 ID": id,
            注册状态: status,
            最近检查: last,
          }),
          link: { kind: "project", projectId },
        });
      }
    }
    return collection(
      [
        ["name", "推理服务"],
        ["project", "启用项目"],
        ["status", "注册状态"],
        ["last", "最近检查"],
      ],
      rows,
      {
        summary: `全局已连接 ${data.connected_backends} / ${data.total_backends} 个注册实例 · 下列为项目启用关系`,
        empty: "暂无项目启用推理服务",
      },
    );
  });
}

const sources = {
  topology: "拓扑",
  router_ledger: "路由账本",
  health: "健康快照",
  gpu: "GPU",
  residency: "模型驻留",
};
const reasons = {
  routing_owner_unavailable: "无法读取路由执行记录",
  routing_registry_unavailable: "缺少部分实例的执行记录",
  some_member_health_stale: "部分成员健康快照已过期",
  not_bundled_in_v0_23_3: "此快照不含该来源",
};

export function routing(): Route {
  return governancePage("路由观测", "root", async (read) => {
    const data = (await read("/admin/ml-integrations/runtime-snapshot")) as RuntimeSnapshotResponse;
    check(Array.isArray(data?.sources) && Array.isArray(data.pools) && data.observed_at != null);
    const at = stamp(data.observed_at);
    const rows: Row[] = [];
    for (const s of data.sources) {
      check(typeof s?.name === "string" && Object.hasOwn(sources, s.name));
      const name = `来源 · ${sources[s.name]}`;
      const updated = stamp(s.updated_at);
      const status = s.stale == null ? "未知" : s.stale ? "已过期" : "未过期";
      const error = code(s.error);
      const note = Object.hasOwn(reasons, error) ? reasons[error as keyof typeof reasons] : error;
      rows.push({
        id: `source:${s.name}`,
        values: { name, status, updated, note },
        facts: facts("观测来源", {
          名称: name,
          状态: status,
          原因: note,
          原因码: error,
          更新时间: updated,
          观测时间: at,
        }),
      });
    }
    for (const p of data.pools) {
      const poolId = uuid(p?.id);
      const pool = label(p.name);
      check(Array.isArray(p.members));
      for (const m of p.members) {
        const id = uuid(m?.registry_id);
        const name = label(m.name);
        const updated = stamp(m.last_checked_at);
        const inflight = m.route_inflight == null ? "未知" : count(m.route_inflight);
        const status =
          m.circuit_open === true
            ? "熔断"
            : m.health_fresh === false
              ? "已过期"
              : state(m.registry_state);
        rows.push({
          id: `${poolId}:${id}`,
          values: { name, status, inflight, updated, note: pool },
          facts: [
            ...facts("路由成员", {
              服务池: pool,
              "服务池 ID": poolId,
              池已启用: flag(p.enabled),
              路由代次: count(p.routing_generation),
              实例: name,
              "实例 ID": id,
              接流状态: traffic(m.traffic_state),
              权重: metric(m.weight),
              注册状态: state(m.registry_state),
              健康快照新鲜: flag(m.health_fresh),
              最近检查: updated,
              观测时间: at,
            }),
            ...facts("执行指标", {
              在途执行: inflight,
              熔断提示: flag(m.circuit_open),
              窗口选择次数: metric(m.selection_count_window),
              窗口拒绝次数: metric(m.rejection_count_window),
              最近选中: stamp(m.last_selected_at),
              "P95 耗时": metric(m.p95_ms, " ms"),
              错误率: rate(m.error_rate),
            }),
          ],
          link: { kind: "instance", id },
        });
      }
    }
    return collection(
      [
        ["name", "来源 / 路由成员"],
        ["status", "状态"],
        ["inflight", "在途"],
        ["note", "说明 / 服务池"],
        ["updated", "更新 / 最近检查"],
      ],
      rows,
      {
        summary: `${data.partial || data.sources.some((s) => s.stale) ? "部分来源已过期或未提供" : "路由快照"} · ${at} · 路由 ${mode(data.router_mode)}`,
        empty: "未收到观测来源或成员读数",
      },
    );
  });
}

export function latency(range: PredictionCostStats["range"] = "7d"): Route {
  const period = range === "7d" ? "近 7 天" : "近 30 天";
  return governancePage("推理耗时", "root", async (read) => {
    const data = (await read(
      `/dashboard/admin/prediction-cost-stats?range=${range}`,
    )) as PredictionCostStats;
    check(data?.range === range && Array.isArray(data.by_backend));
    const average = metric(data.avg_inference_time_ms, " ms");
    const predictions = count(data.total_predictions);
    const failed = count(data.failed_predictions);
    const p95 = metric(data.p95_inference_time_ms, " ms");
    const missing = !predictions && !failed && !data.by_backend.length;
    const note = missing
      ? "无可用记录，服务端无法区分空数据与统计失败"
      : "失败率按预测数和失败次数之和计算";
    const rows: Row[] = [
      {
        id: "overall",
        values: { name: `全平台 · ${period}`, average, predictions, failed, p95 },
        facts: facts("平台推理统计", {
          范围: period,
          预测数: predictions,
          失败次数: failed,
          失败率: missing ? "未知" : rate(data.failure_rate),
          平均耗时: average,
          P50: metric(data.p50_inference_time_ms, " ms"),
          P95: p95,
          P99: metric(data.p99_inference_time_ms, " ms"),
          说明: note,
        }),
      },
    ];
    for (const b of data.by_backend) {
      const id = b?.backend_id == null ? null : uuid(b.backend_id);
      const name = b?.backend_name ? label(b.backend_name) : "未关联或已移除服务";
      const predictions = count(b?.predictions);
      const failed = count(b.failures);
      const average = metric(b.avg_inference_time_ms, " ms");
      rows.push({
        id: id ?? "unassigned",
        values: { name, predictions, failed, average },
        facts: facts("实例推理统计", {
          范围: period,
          名称: name,
          "实例 ID": id,
          预测数: predictions,
          失败次数: failed,
          平均耗时: average,
        }),
        link: id && b.backend_name ? { kind: "instance", id } : undefined,
      });
    }
    return collection(
      [
        ["name", "统计范围 / 实例"],
        ["average", "平均耗时"],
        ["predictions", "预测数"],
        ["failed", "失败次数"],
        ["p95", "平台 P95"],
      ],
      rows,
      {
        summary: `${period} · ${note}`,
        choices: [
          { label: "近 7 天", link: latency("7d") },
          { label: "近 30 天", link: latency("30d") },
        ],
      },
    );
  });
}
