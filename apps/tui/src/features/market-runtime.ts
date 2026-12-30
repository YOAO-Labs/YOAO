import type {
  CapabilityDriftPreviewResponse,
  GPUArbiterResourceItem,
  GPUArbiterResourcesResponse,
  RuntimePoolSnapshot,
  RuntimeSnapshotResponse,
  SourceFreshness,
  TopologyPoolEntry,
  TopologyResponse,
} from "@yoao/api-types";
import { HttpFailure } from "../runtime/session.ts";
import { aiPage } from "./ai-access.ts";
import {
  check,
  collection,
  count,
  facts,
  safe,
  uuid,
  type Choice,
  type Route,
  type Row,
} from "./desk.ts";
import { code as reasonCode } from "./health-fields.ts";
import { resourceId } from "./health-gpu.ts";
import { diagnostics, names, text } from "./market-fields.ts";
import { labelOf, section, sections } from "./project-fields.ts";
import type { Request } from "./projects.ts";

export async function topology(read: Request) {
  const data = (await read("/admin/ml-integrations/topology")) as TopologyResponse;
  check(Array.isArray(data?.pools));
  for (const p of data.pools) {
    uuid(p.id);
    check(
      Array.isArray(p.members) &&
        count(p.member_count) === p.members.length &&
        count(p.routable_instances) <= p.member_count,
    );
    for (const m of p.members) uuid(m.registry_id);
  }
  return { generated: text(data.generated_at), mode: text(data.router_mode), pools: data.pools };
}

export function drift(poolId: string, registryId: string): Route {
  return aiPage(
    "成员能力差异",
    async (read) => {
      const data = (await read(
        `/admin/ml-integrations/service-pools/${uuid(poolId)}/members/${uuid(registryId)}/capability-drift`,
      )) as CapabilityDriftPreviewResponse;
      check(
        data?.pool_id === poolId &&
          data.registry_id === registryId &&
          typeof data.has_drift === "boolean",
        "能力差异与所选服务池或成员不符，请刷新拓扑",
      );
      const rows = [
        section(
          "drift",
          "能力快照",
          data.has_drift ? "存在差异" : "无差异",
          facts("成员能力差异", {
            "服务池 ID": poolId,
            "实例 ID": registryId,
            池已启用: data.pool_enabled,
            成员状态: text(data.member_state),
            存在差异: data.has_drift,
            服务池指纹: text(data.pool_fingerprint),
            候选指纹: text(data.candidate_fingerprint),
            差异字段: names(data.differing_fields),
            可接受差异: data.can_accept,
          }),
        ),
      ];
      for (const id of data.blocking_members ?? [])
        rows.push(
          section(uuid(id), "阻塞成员", id, facts("成员", { "实例 ID": id }), {
            kind: "instance",
            id,
          }),
        );
      return sections(rows, "比较已保存的能力快照，不更改服务池");
    },
    true,
  );
}

async function gpuResources(read: Request) {
  const data = (await read("/admin/ml-integrations/gpu-resources")) as GPUArbiterResourcesResponse;
  check(Array.isArray(data?.resources) && Array.isArray(data.diagnostics));
  return data;
}

function gpuFacts(card: GPUArbiterResourceItem) {
  const { runtime: r, rollout: f } = card;
  return [
    ...facts("物理 GPU", {
      "资源 ID": text(card.gpu_resource_id),
      "节点 ID": text(card.node_id),
      状态: card.status,
      "可分配显存（MB）": card.allocatable_mb,
      "总申报预算（MB）": card.claimed_budget_mb,
      申报实例数: card.claimed_backend_count,
      配置模式: card.configured_mode,
      期望模式: card.desired_mode,
      生效模式: card.effective_mode,
    }),
    ...facts("调度切换", {
      已启用: f.enabled,
      状态: f.state,
      目标模式: f.target_mode,
      生效模式: f.effective_mode,
      修订: f.revision,
      派发受阻: f.dispatch_blocked,
      阻塞原因: text(f.blocked_reason),
    }),
    ...facts("仲裁账本", {
      状态: r.status,
      就绪: r.ready,
      原因: text(r.reason),
      "已承诺显存（MB）": r.committed_mb,
      实例数: r.backend_count,
      活动实例数: r.active_backend_count,
      租约数: r.lease_count,
      实例排队数: r.backend_queue_count,
      整卡排队数: r.card_queue_count,
      切换记录: r.transition_present,
      账本修订: r.ledger_revision,
      与持久化域一致: r.durable_domain_matches,
      "收敛期限（ms）": r.reconcile_deadline_ms,
    }),
    ...Object.entries(r.membership_state_counts).map(([label, n]) => ({
      group: "成员状态",
      label: text(label),
      value: safe(count(n)),
    })),
    ...Object.entries(r.allocation_state_counts).map(([label, n]) => ({
      group: "分配状态",
      label: text(label),
      value: safe(count(n)),
    })),
    ...diagnostics(card.diagnostics),
  ];
}

export function gpu(resourceId?: string): Route {
  return aiPage(
    "物理 GPU 资源",
    async (read) => {
      const data = await gpuResources(read);
      const rows: Row[] = [];
      for (const [i, card] of data.resources.entries()) {
        if (resourceId && card.gpu_resource_id !== resourceId) continue;
        rows.push({
          id: `card:${i}`,
          values: {
            name: text(card.gpu_resource_id),
            status: card.status,
            usage: `${card.claimed_budget_mb} / ${card.allocatable_mb}`,
            mode: card.effective_mode,
            ledger: card.runtime.status,
          },
          facts: gpuFacts(card),
        });
      }
      for (const [i, d] of data.diagnostics.entries()) {
        if (resourceId && resourceId !== d.resource_id) continue;
        rows.push({
          id: `diag:${i}`,
          values: { name: text(d.code), status: d.level, usage: text(d.message) },
          facts: diagnostics([d]),
          link: d.backend_id ? { kind: "instance", id: uuid(d.backend_id) } : undefined,
        });
      }
      return collection(
        [
          ["name", "物理资源 / 诊断"],
          ["status", "状态"],
          ["usage", "申报 / 可分配 MB · 说明"],
          ["mode", "生效模式"],
          ["ledger", "账本"],
        ],
        rows,
        {
          summary: `全局期望 ${text(data.global_desired_mode)} · 切换 ${safe(data.rollout_enabled)} · 运行时就绪 ${safe(data.runtime_ready)} · 观测就绪 ${safe(data.observe_runtime_ready)} · 强制就绪 ${safe(data.enforce_runtime_ready)}`,
          empty: resourceId ? "找不到该物理资源，请返回刷新实例" : "暂无物理资源或诊断",
        },
      );
    },
    true,
  );
}

const sourceNames = {
  topology: "拓扑",
  router_ledger: "路由账本",
  health: "健康快照",
  gpu: "GPU",
  residency: "模型驻留",
};
type Scope = { poolId?: string; registryId?: string; issues?: boolean };

async function runtimeSnapshot(read: Request) {
  const data = (await read("/admin/ml-integrations/runtime-snapshot")) as RuntimeSnapshotResponse;
  check(Array.isArray(data?.sources) && Array.isArray(data.pools));
  return {
    pools: data.pools,
    sources: data.sources,
    observed: text(data.observed_at),
    mode: text(data.router_mode),
    partial: data.partial,
    reason: data.partial_reason,
  };
}

const severityNames = { blocker: "阻断", critical: "严重", warning: "告警", info: "提示" };
type Severity = keyof typeof severityNames;
const severityOrder = Object.keys(severityNames) as Severity[];

const issueKinds = {
  pool_offline: ["critical", "service_pool", "服务池离线", "拓扑"],
  pool_degraded: ["warning", "service_pool", "服务池降级", "拓扑"],
  circuit_open: ["critical", "instance", "实例熔断", "路由快照"],
  health_stale: ["warning", "instance", "健康快照过期", "路由快照"],
  router_ledger_unavailable: ["warning", "service_pool", "路由账本过期", "路由快照"],
  gpu_blocker: ["blocker", "gpu_resource", "GPU 阻断", "物理 GPU"],
  gpu_critical: ["critical", "gpu_resource", "GPU 严重异常", "物理 GPU"],
  gpu_warning: ["warning", "gpu_resource", "GPU 告警", "物理 GPU"],
} as const;
type Issue = {
  id: string;
  code: keyof typeof issueKinds;
  subject: string;
  name: string;
  observed?: string;
  reason?: string;
  pools: Map<string, string>;
  instances: Map<string, string>;
  gpus: Set<string>;
};

type IssueTopology = { pools: TopologyPoolEntry[]; generated: string };
type IssueSnapshot = { pools: RuntimePoolSnapshot[]; sources: SourceFreshness[]; observed: string };

function collectIssues(
  layout: IssueTopology,
  snapshot: IssueSnapshot,
  resources: GPUArbiterResourcesResponse | null,
) {
  const issues = new Map<string, Issue>();
  function issue(code: Issue["code"], subject: string, name: string, observed?: string) {
    const id = `${code}:${issueKinds[code][1]}:${subject}`;
    let entry = issues.get(id);
    if (!entry) {
      entry = {
        id,
        code,
        subject,
        name,
        observed,
        pools: new Map(),
        instances: new Map(),
        gpus: new Set(),
      };
      issues.set(id, entry);
    }
    return entry;
  }

  for (const p of layout.pools) {
    if (p.status !== "offline" && p.status !== "degraded") continue;
    const entry = issue(`pool_${p.status}`, p.id, text(p.name), layout.generated);
    entry.pools.set(p.id, entry.name);
    entry.reason = p.status_reason_codes?.map(reasonCode).join("、");
    if (p.status === "offline")
      for (const m of p.members ?? []) entry.instances.set(m.registry_id, text(m.name));
  }
  const ledger = snapshot.sources.some((s) => s.name === "router_ledger" && s.stale)
    ? issue("router_ledger_unavailable", "_global", "全部服务池", snapshot.observed)
    : null;
  for (const p of snapshot.pools) {
    const poolId = uuid(p.id);
    const poolName = text(p.name);
    ledger?.pools.set(poolId, poolName);
    for (const m of p.members ?? []) {
      if (!m.circuit_open && m.health_fresh !== false) continue;
      const id = uuid(m.registry_id);
      const name = text(m.name);
      if (m.circuit_open) {
        const entry = issue("circuit_open", id, name, snapshot.observed);
        entry.pools.set(poolId, poolName);
        entry.instances.set(id, name);
        if (m.gpu_resource_id) entry.gpus.add(resourceId(m.gpu_resource_id));
      }
      if (m.health_fresh === false) {
        const entry = issue("health_stale", id, name, snapshot.observed);
        entry.pools.set(poolId, poolName);
        entry.instances.set(id, name);
      }
    }
  }
  for (const card of resources?.resources ?? []) {
    if (card.status === "ok" || card.status === "info") continue;
    check(card.status === "blocker" || card.status === "critical" || card.status === "warning");
    const id = resourceId(card.gpu_resource_id);
    issue(`gpu_${card.status}`, id, id).gpus.add(id);
  }
  return issues.values();
}

function issueRow(entry: Issue): Row {
  const { id, code, subject, name, pools, instances, gpus } = entry;
  const [severity, kind, title, source] = issueKinds[code];
  const status = severityNames[severity];
  const info = facts("诊断", {
    问题: title,
    严重度: status,
    对象: name,
    "对象 ID": subject === "_global" ? "全局" : subject,
    诊断码: code,
    来源: source,
    观测时间: entry.observed ?? "未上报",
    ...(entry.reason ? { 状态原因码: entry.reason } : {}),
    ...(code === "router_ledger_unavailable" ? { 影响: "执行中数量和熔断提示可能滞后" } : {}),
  });
  const choices: Choice[] = [];
  for (const [key, label] of pools) {
    info.push({ group: "影响范围", label: "服务池", value: `${label} · ${key}` });
    if (kind !== "service_pool" || key !== subject)
      choices.push({
        label: `服务池 · ${label} · ${key}`,
        link: { kind: "pool", id: key },
        drill: true,
      });
  }
  for (const [key, label] of instances) {
    info.push({ group: "影响范围", label: "实例", value: `${label} · ${key}` });
    if (kind !== "instance" || key !== subject)
      choices.push({
        label: `实例 · ${label} · ${key}`,
        link: { kind: "instance", id: key },
        drill: true,
      });
  }
  for (const key of gpus) {
    info.push({ group: "影响范围", label: "GPU 资源", value: key });
    if (kind !== "gpu_resource")
      choices.push({ label: `物理 GPU · ${key}`, link: gpu(key), drill: true });
  }
  return {
    id,
    values: {
      name: title,
      status,
      subject: name,
      impact: `${pools.size} / ${instances.size} / ${gpus.size}`,
      code,
    },
    facts: info,
    choices,
    link:
      subject === "_global"
        ? runtime()
        : kind === "gpu_resource"
          ? gpu(subject)
          : { kind: kind === "instance" ? "instance" : "pool", id: subject },
  };
}

function issuePage(scope: Scope, severity?: Severity, q = ""): Route {
  return {
    ...aiPage(
      "注册问题",
      async (read) => {
        const [snapshot, layout, resources] = await Promise.all([
          runtimeSnapshot(read),
          topology(read),
          gpuResources(read).catch((error) => {
            if (error instanceof HttpFailure && error.status === 503) return null;
            throw error;
          }),
        ]);
        const totals = { blocker: 0, critical: 0, warning: 0, info: 0 };
        const matches: Issue[] = [];
        let total = 0;
        for (const entry of collectIssues(layout, snapshot, resources)) {
          if (scope.poolId && !entry.pools.has(scope.poolId)) continue;
          if (scope.registryId && !entry.instances.has(scope.registryId)) continue;
          const level = issueKinds[entry.code][0];
          totals[level]++;
          total++;
          if ((!severity || level === severity) && entry.code.includes(q)) matches.push(entry);
        }
        matches.sort((a, b) => {
          const rank =
            severityOrder.indexOf(issueKinds[a.code][0]) -
            severityOrder.indexOf(issueKinds[b.code][0]);
          return rank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        });
        const scopeName = scope.poolId ? "本服务池" : scope.registryId ? "本实例" : "全平台";
        const partial = !resources || snapshot.partial;
        return collection(
          [
            ["name", "诊断"],
            ["status", "严重度"],
            ["subject", "对象"],
            ["impact", "池 / 实例 / GPU"],
            ["code", "诊断码"],
          ],
          matches.map(issueRow),
          {
            counts: [
              `${partial ? "已知诊断" : "诊断"} ${total}`,
              ...severityOrder.map((level) => `${severityNames[level]} ${totals[level]}`),
            ].join(" · "),
            summary: [
              !resources && "未包含物理 GPU 告警（HTTP 503）",
              snapshot.partial && "部分路由来源不可用",
              `${scopeName} · 按诊断码和对象去重`,
              severity && severityNames[severity],
              q && `诊断码含 ${text(q)}`,
              (severity || q) && `匹配 ${matches.length} 条`,
              `路由 ${snapshot.mode} · ${snapshot.observed}`,
            ]
              .filter(Boolean)
              .join(" · "),
            empty: total
              ? "没有匹配的诊断，按 f 切换严重度或 / 修改搜索"
              : partial
                ? "已返回的记录中没有诊断，部分来源不可用"
                : "当前记录未显示注册问题",
            choices: [
              { label: "全部严重度", link: issuePage(scope, undefined, q) },
              ...severityOrder.map((level) => ({
                label: severityNames[level],
                hint: `${totals[level]} 条`,
                link: issuePage(scope, level, q),
              })),
            ],
          },
        );
      },
      true,
    ),
    search: {
      label: "按诊断码搜索当前范围",
      value: q,
      apply: (value) => issuePage(scope, severity, value.trim().toLowerCase()),
    },
  };
}

export function runtime(scope: Scope = {}): Route {
  if (scope.issues) return issuePage(scope);
  const { poolId, registryId } = scope;
  return aiPage(
    "路由观测",
    async (read) => {
      const snapshot = await runtimeSnapshot(read);
      const rows: Row[] = [];
      const { observed } = snapshot;
      for (const s of snapshot.sources) {
        rows.push({
          id: `source:${text(s.name)}`,
          values: {
            name: `来源 · ${labelOf(sourceNames, s.name)}`,
            status: s.stale == null ? "未知" : s.stale ? "已过期" : "未过期",
            note: text(s.error),
            time: text(s.updated_at),
          },
          facts: facts("观测来源", {
            名称: labelOf(sourceNames, s.name),
            已过期: s.stale,
            更新时间: s.updated_at,
            原因: text(s.error),
            快照时间: observed,
          }),
        });
      }
      for (const p of snapshot.pools) {
        if (poolId && p.id !== poolId) continue;
        for (const m of p.members ?? []) {
          if (registryId && m.registry_id !== registryId) continue;
          const warnings = [
            m.circuit_open === true && "熔断",
            m.health_fresh === false && "健康快照过期",
          ].filter(Boolean);
          const id = uuid(m.registry_id);
          rows.push({
            id: `${uuid(p.id)}:${id}`,
            values: {
              name: text(m.name),
              status: warnings.join("、") || text(m.registry_state),
              note: text(p.name),
              inflight: safe(m.route_inflight),
              time: text(m.last_checked_at),
            },
            facts: facts("成员观测", {
              快照时间: observed,
              服务池: text(p.name),
              "服务池 ID": p.id,
              池已启用: p.enabled,
              路由代次: p.routing_generation,
              实例: text(m.name),
              "实例 ID": id,
              注册状态: text(m.registry_state),
              接流状态: m.traffic_state,
              权重: m.weight,
              健康快照新鲜: m.health_fresh,
              最近检查: m.last_checked_at,
              执行中: m.route_inflight,
              熔断提示: m.circuit_open,
              窗口选择: m.selection_count_window,
              窗口拒绝: m.rejection_count_window,
              最近选中: m.last_selected_at,
              "P95（ms）": m.p95_ms,
              错误率: m.error_rate,
              "GPU 资源 ID": text(m.gpu_resource_id),
            }),
            link: { kind: "instance", id },
          });
        }
      }
      const missing = (poolId || registryId) && !rows.some((r) => r.link);
      return collection(
        [
          ["name", "观测对象"],
          ["status", "状态"],
          ["note", "服务池 / 说明"],
          ["inflight", "执行中"],
          ["time", "上次检查 / 更新"],
        ],
        rows,
        {
          summary: [
            missing && "未找到匹配成员",
            `路由 ${snapshot.mode}`,
            observed,
            snapshot.partial && `部分来源不可用：${text(snapshot.reason)}`,
          ]
            .filter(Boolean)
            .join(" · "),
          empty: "暂无路由观测",
        },
      );
    },
    true,
  );
}
