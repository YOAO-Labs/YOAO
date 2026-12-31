import type {
  GlobalBackendListResponse,
  MLIntegrationsOverview,
  PrimaryPoolProjectCountsResponse,
  TopologyMemberInstance,
  TopologyPoolEntry,
} from "@yoao/api-types";
import { HttpFailure } from "../runtime/session.ts";
import { aiPage } from "./ai-access.ts";
import { check, collection, count, facts, safe, uuid, type Route, type Row } from "./desk.ts";
import { catalog, protocol } from "./market-catalog.ts";
import { capabilityRows, names, resourceRows, text } from "./market-fields.ts";
import { drift, gpu, runtime, topology } from "./market-runtime.ts";
import { installations, operations, readiness } from "./market-status.ts";
import { labelOf, section, sections } from "./project-fields.ts";
import type { Request } from "./projects.ts";

export function market(): Route {
  return aiPage("模型市场", async (_read, _cursor, actor) => {
    const rows: Row[] = [];
    function panel(id: string, link: Route, description: string) {
      rows.push(
        section(id, link.title, description, facts(link.title, { 范围: description }), link),
      );
    }
    panel("catalog", catalog(), "型号、类别、部署与项目可用性");
    panel("protocol", protocol(), "任务、输入、输出与参考模型");
    panel("pools", pools(), "拓扑、成员与主池绑定数");
    panel("instances", instances(), "注册状态、能力与所属服务池");
    if (actor.role === "super_admin") {
      panel("readiness", readiness(), "连通性记录、资产、GPU、服务池与存储");
      panel("impact", impact(), "按已启用实例推导项目关联与风险");
      panel("runtime", runtime(), "来源时效、在途执行与熔断提示");
      panel("gpu", gpu(), "共享显存预算、调度与仲裁账本");
      panel("issues", runtime({ issues: true }), "按严重度查看诊断及受影响的服务池、实例与 GPU");
      panel("installations", installations(), "版本、接入方式与安装状态");
      panel("operations", operations(), "维护程序、服务与近期作业");
    }
    return sections(rows, "仅查看平台记录，不探测模型服务、不执行维护");
  });
}

const poolStates = { healthy: "健康", degraded: "降级", offline: "离线", unknown: "未知" };
const trafficStates = { active: "接流", draining: "停流中", disabled: "已禁用" };
const registryStates = {
  connected: "已连接",
  disconnected: "未连接",
  error: "错误",
  unknown: "未知",
};

async function primaryCounts(read: Request) {
  try {
    const data = (await read(
      "/admin/ml-integrations/primary-pool-project-counts",
    )) as PrimaryPoolProjectCountsResponse;
    check(data?.counts && typeof data.counts === "object" && !Array.isArray(data.counts));
    return (id: string) => String(count(data.counts[id] ?? 0));
  } catch (error) {
    if (error instanceof HttpFailure && (error.status === 403 || error.status === 503)) {
      return () => (error.status === 403 ? "无统计权限" : "统计暂不可用");
    }
    throw error;
  }
}

function poolFacts(p: TopologyPoolEntry, primary: string, admin: boolean) {
  return facts("服务池", {
    名称: text(p.name),
    "服务池 ID": p.id,
    启用: p.enabled,
    状态: labelOf(poolStates, p.status),
    可路由实例: p.routable_instances,
    成员数: p.member_count,
    可见主池绑定项目数: primary,
    路由代次: p.routing_generation,
    ...(admin
      ? {
          路由策略: text(p.routing_policy),
          状态原因码: names(p.status_reason_codes),
          能力指纹: text(p.capability_fingerprint),
          "原实例 ID": p.legacy_instance_id,
        }
      : {}),
  });
}

function memberFacts(m: TopologyMemberInstance, admin: boolean) {
  return facts("服务池成员", {
    实例: text(m.name),
    "实例 ID": m.registry_id,
    接流状态: labelOf(trafficStates, m.traffic_state),
    ...(admin
      ? {
          权重: m.weight,
          注册状态: text(m.state),
          最近检查: m.last_checked_at,
          "GPU 资源 ID": text(m.gpu_resource_id),
        }
      : {}),
  });
}

function pools(q = "", state?: string): Route {
  return {
    ...aiPage("服务池", async (read, _cursor, actor) => {
      const [layout, primary] = await Promise.all([topology(read), primaryCounts(read)]);
      const admin = actor.role === "super_admin";
      const rows: Row[] = [];
      for (const p of layout.pools) {
        if (state && state !== p.status) continue;
        if (
          q &&
          ![p.name, p.id, ...(p.members ?? []).flatMap((m) => [m.name, m.registry_id])]
            .join(" ")
            .toLowerCase()
            .includes(q.toLowerCase())
        )
          continue;
        const n = primary(p.id);
        rows.push({
          id: p.id,
          values: {
            name: text(p.name),
            status: labelOf(poolStates, p.status),
            available: `${p.routable_instances} / ${p.member_count}`,
            primary: n,
            enabled: safe(p.enabled),
          },
          facts: poolFacts(p, n, admin),
          link: { kind: "pool", id: p.id },
        });
      }
      return collection(
        [
          ["name", "服务池"],
          ["status", "状态"],
          ["available", "可路由 / 成员"],
          ["primary", "主池项目"],
          ["enabled", "启用"],
        ],
        rows,
        {
          summary: `${state ? labelOf(poolStates, state) : "全部状态"} · 路由 ${layout.mode} · 拓扑 ${layout.generated} · 仅统计可见项目`,
          empty: "没有匹配的服务池，按 f 切换状态或 / 修改搜索",
          choices: [
            { label: "全部状态", link: pools(q) },
            ...Object.entries(poolStates).map(([key, label]) => ({ label, link: pools(q, key) })),
          ],
        },
      );
    }),
    search: {
      label: "搜索服务池或成员名称、ID",
      value: q,
      apply: (value) => pools(value.trim(), state),
    },
  };
}

export function pool(id: string): Route {
  return aiPage("服务池详情", async (read, _cursor, actor) => {
    uuid(id);
    const [layout, primary] = await Promise.all([topology(read), primaryCounts(read)]);
    const p = layout.pools.find((p) => p.id === id);
    check(p, "服务池已不可见，请返回刷新拓扑");
    const admin = actor.role === "super_admin";
    const n = primary(id);
    const rows = [
      section(
        "pool",
        text(p.name),
        `${labelOf(poolStates, p.status)} · 主池项目 ${n}`,
        poolFacts(p, n, admin),
      ),
    ];
    if (admin) {
      rows.push(
        section(
          "impact",
          "关联项目",
          "按启用实例推导，不等于主池配置",
          facts("范围", { "服务池 ID": id }),
          impact({ poolId: id }),
        ),
        section(
          "runtime",
          "路由观测",
          "查看成员负载与健康记录",
          facts("范围", { "服务池 ID": id }),
          runtime({ poolId: id }),
        ),
        section(
          "issues",
          "注册问题",
          "影响本服务池的诊断",
          facts("范围", { "服务池 ID": id }),
          runtime({ issues: true, poolId: id }),
        ),
      );
    }
    for (const m of p.members ?? []) {
      const member = memberFacts(m, admin);
      rows.push(
        section(m.registry_id, text(m.name), labelOf(trafficStates, m.traffic_state), member, {
          kind: "instance",
          id: m.registry_id,
        }),
      );
      if (admin)
        rows.push(
          section(
            `drift:${m.registry_id}`,
            "成员能力差异",
            text(m.name),
            member,
            drift(id, m.registry_id),
          ),
        );
    }
    return sections(
      rows,
      `可路由 ${p.routable_instances} / ${p.member_count} · 路由 ${layout.mode} · 拓扑 ${layout.generated}`,
    );
  });
}

async function registry(read: Request) {
  const [data, layout] = await Promise.all([
    read("/admin/ml-integrations/all") as Promise<GlobalBackendListResponse>,
    topology(read),
  ]);
  check(Array.isArray(data?.items));
  return { items: data.items, layout };
}

function poolsByMember(pools: TopologyPoolEntry[]) {
  const byMember = new Map<string, TopologyPoolEntry[]>();
  for (const p of pools)
    for (const m of p.members ?? []) {
      const groups = byMember.get(m.registry_id) ?? [];
      groups.push(p);
      byMember.set(m.registry_id, groups);
    }
  return byMember;
}

const instanceScopes = { all: "全部注册实例", unassigned: "未分池实例", offline: "离线模型服务" };

export function instances(scope: keyof typeof instanceScopes = "all", q = ""): Route {
  const title = scope === "offline" ? "模型市场 · 离线服务" : "模型实例";
  const range = scope === "offline" ? "注册状态不是「已连接」的实例" : instanceScopes[scope];
  return {
    ...aiPage(title, async (read, _cursor, actor) => {
      const { items, layout } = await registry(read);
      const byMember = poolsByMember(layout.pools);
      const rows: Row[] = [];
      for (const b of items) {
        const id = uuid(b.id);
        const parents = byMember.get(id);
        if (scope === "unassigned" && parents) continue;
        if (scope === "offline" && b.state === "connected") continue;
        const membership = parents ? names(parents.map((p) => p.name)) : "未分池";
        if (![b.name, id, membership].join(" ").toLowerCase().includes(q.toLowerCase())) continue;
        const status = labelOf(registryStates, b.state);
        rows.push({
          id,
          values: { name: text(b.name), status, pool: membership, last: text(b.last_checked_at) },
          facts: facts("注册实例", {
            名称: text(b.name),
            "实例 ID": id,
            注册状态: status,
            服务池: membership,
            交互式: b.is_interactive,
            最近检查: b.last_checked_at,
            ...(actor.role === "super_admin"
              ? { "GPU 资源 ID": text(b.gpu_resource_id), "显存预算（MB）": b.vram_budget_mb }
              : {}),
          }),
          link: { kind: "instance", id },
        });
      }
      return collection(
        [
          ["name", "实例"],
          ["status", "注册状态"],
          ["pool", "所属服务池"],
          ["last", "最近检查"],
        ],
        rows,
        {
          summary: `${range} · 拓扑 ${layout.generated} · 非实时探测`,
          empty: "没有匹配的实例，按 f 切换范围或 / 修改搜索",
          choices: (Object.keys(instanceScopes) as (keyof typeof instanceScopes)[]).map((key) => ({
            label: instanceScopes[key],
            link: instances(key, q),
          })),
        },
      );
    }),
    search: {
      label: "搜索实例名称、ID 或服务池",
      value: q,
      apply: (value) => instances(scope, value.trim()),
    },
  };
}

export function instance(id: string): Route {
  return aiPage("实例详情", async (read, _cursor, actor) => {
    uuid(id);
    const { items, layout } = await registry(read);
    const b = items.find((b) => b.id === id);
    check(b, "注册实例已不可见，请返回刷新列表");
    const admin = actor.role === "super_admin";
    const info = facts("注册实例", {
      名称: text(b.name),
      "实例 ID": id,
      注册状态: labelOf(registryStates, b.state),
      交互式: b.is_interactive,
      最近检查: b.last_checked_at,
    });
    const rows = [section("instance", text(b.name), labelOf(registryStates, b.state), info)];
    let assigned = false;
    for (const p of layout.pools) {
      const m = p.members?.find((m) => m.registry_id === id);
      if (!m) continue;
      assigned = true;
      rows.push(
        section(
          p.id,
          `服务池 · ${text(p.name)}`,
          labelOf(trafficStates, m.traffic_state),
          [...facts("服务池", { "服务池 ID": p.id, 名称: text(p.name) }), ...memberFacts(m, admin)],
          { kind: "pool", id: p.id },
        ),
      );
    }
    if (admin) {
      rows.push(
        section("readiness", "推理就绪检查", "查看各项检查结论", info, readiness(id)),
        section("impact", "关联项目", "查看已启用此实例的项目", info, impact({ registryId: id })),
        section(
          "issues",
          "注册问题",
          "影响本实例的诊断",
          info,
          runtime({ issues: true, registryId: id }),
        ),
      );
      if (assigned)
        rows.push(
          section("runtime", "路由观测", "在途执行与健康时效", info, runtime({ registryId: id })),
        );
      rows.push(...resourceRows(b));
      if (b.gpu_resource_id)
        rows.push(
          section("gpu", "物理 GPU 资源", text(b.gpu_resource_id), info, gpu(b.gpu_resource_id)),
        );
    }
    rows.push(...capabilityRows(b));
    return sections(
      rows,
      `${assigned ? "已分池" : "未分池"} · 最近检查 ${text(b.last_checked_at)} · 快照不代表当前状态`,
    );
  });
}

type ImpactScope = { poolId?: string; registryId?: string };
function impact(scope: ImpactScope = {}, q = ""): Route {
  return {
    ...aiPage(
      "项目绑定与影响",
      async (read) => {
        const [overview, layout] = await Promise.all([
          read("/admin/ml-integrations/overview") as Promise<MLIntegrationsOverview>,
          topology(read),
        ]);
        check(Array.isArray(overview?.projects));
        const byMember = poolsByMember(layout.pools);
        if (scope.poolId)
          check(
            layout.pools.some((p) => p.id === scope.poolId),
            "服务池已不可见，请返回刷新拓扑",
          );
        const rows: Row[] = [];
        for (const project of overview.projects) {
          const id = uuid(project.project_id);
          const bindings = new Set<TopologyPoolEntry>();
          check(Array.isArray(project.backends));
          for (const b of project.backends) {
            check(b.project_id === id, "启用实例与所属项目不符，请刷新项目绑定");
            for (const p of byMember.get(uuid(b.id)) ?? []) bindings.add(p);
          }
          const linked = Array.from(bindings);
          if (scope.registryId && !project.backends.some((b) => b.id === scope.registryId))
            continue;
          if (scope.poolId && !linked.some((p) => p.id === scope.poolId)) continue;
          if (
            q &&
            ![project.project_name, id, ...linked.flatMap((p) => [p.name, p.id])]
              .join(" ")
              .toLowerCase()
              .includes(q.toLowerCase())
          )
            continue;
          const routable = linked.reduce((n, p) => n + p.routable_instances, 0);
          const risk = !project.backends.length
            ? "无已启用实例"
            : !linked.length
              ? "已启用实例未分池"
              : !routable
                ? "池内无可路由实例"
                : "—";
          rows.push({
            id,
            values: {
              name: text(project.project_name),
              status: risk,
              routable,
              pools: names(linked.map((p) => p.name)),
            },
            facts: [
              ...facts("项目", {
                名称: text(project.project_name),
                "项目 ID": id,
                已启用实例数: project.backends.length,
                关联池可路由实例合计: routable,
                风险: risk,
              }),
              ...project.backends.flatMap((b) =>
                facts("已启用实例", { 名称: text(b.name), "实例 ID": b.id, 状态: text(b.state) }),
              ),
              ...linked.flatMap((p) =>
                facts("推导关联服务池", {
                  名称: text(p.name),
                  "服务池 ID": p.id,
                  状态: labelOf(poolStates, p.status),
                  可路由: p.routable_instances,
                }),
              ),
            ],
            link: { kind: "project", projectId: id },
          });
        }
        return collection(
          [
            ["name", "项目"],
            ["status", "风险"],
            ["routable", "可路由合计"],
            ["pools", "推导关联池"],
          ],
          rows,
          {
            summary: `按已启用实例推导，非主池配置 · 全局注册 ${count(overview.total_backends)}，已连接 ${count(overview.connected_backends)}`,
            empty: "没有匹配的关联项目，按 / 修改搜索或返回查看其他实例",
          },
        );
      },
      true,
    ),
    search: {
      label: "搜索项目或服务池名称、ID",
      value: q,
      apply: (value) => impact(scope, value.trim()),
    },
  };
}
