import type {
  AgentLimits,
  AgentList,
  AgentOut,
  SiteList,
  StorageLocationList,
  StorageLocationOut,
} from "@yoao/api-types";
import { HttpFailure, type Identity } from "../runtime/session.ts";
import { bytes, requireStorage, storedPath } from "./data-chain.ts";
import {
  check,
  collection,
  count,
  facts,
  limit,
  pageInfo,
  query,
  safe,
  uuid,
  type Route,
  type Row,
} from "./desk.ts";
import { connection } from "./location-connections.ts";
import { faults } from "./location-faults.ts";
import { maintenanceRows, maintenanceStates } from "./location-maintenance.ts";
import { capabilityFacts, healthSummary, probePage, probes, scanNodes } from "./location-nodes.ts";
import { sourceScale, sourceSummary } from "./location-sources.ts";
import { labelOf, section, sections } from "./project-fields.ts";

export { bindings, connections } from "./location-connections.ts";

const kinds = {
  filesystem: "服务器目录",
  s3: "S3 兼容对象存储",
  sftp: "SFTP",
  agent: "站点 Agent",
};
const scopes = { global: "所有数据管理员", restricted: "指定数据管理员", owner: "连接所有者" };

function locationInfo(loc: StorageLocationOut, actor: Identity) {
  const id = uuid(loc.id);
  check(
    typeof loc.enabled === "boolean" &&
      (loc.allowed_actions == null || Array.isArray(loc.allowed_actions)),
  );
  if (loc.allowed_actions != null && !loc.allowed_actions.includes("read"))
    throw new HttpFailure(403, "没有查看此存储位置的权限");
  const state = loc.enabled ? "已启用" : "已停用";
  const kind = labelOf(kinds, loc.kind);
  const access = loc.maintenance_state ? labelOf(maintenanceStates, loc.maintenance_state) : "—";
  const info = facts("位置", {
    名称: loc.name,
    "位置 ID": id,
    类型: kind,
    状态: state,
    配置修订: count(loc.config_revision),
    受控访问: access,
    维护修订: loc.maintenance_revision,
    原地引用受限原因码: loc.reference_denial_code,
    使用范围: loc.scope && labelOf(scopes, loc.scope),
    "连接 ID": loc.connection_id == null ? null : uuid(loc.connection_id),
  });
  if (
    actor.role === "super_admin" &&
    loc.allowed_actions?.includes("manage_location") &&
    (loc.kind === "filesystem" || loc.kind === "agent")
  ) {
    const group = loc.kind === "agent" ? "站点受控目录" : "服务端受控目录";
    check(loc.root_handle == null || /^[A-Za-z0-9_-]{1,64}$/.test(loc.root_handle));
    info.push(...facts(group, { 受控根标识: loc.root_handle, 根修订: loc.root_revision }), {
      group,
      label: "根下相对路径",
      value: loc.relative_path === "" ? "根目录" : storedPath(loc.relative_path),
    });
    if (loc.scope === "restricted" && loc.use_user_ids) {
      info.push(...facts("使用授权", { 已授权人数: loc.use_user_ids.length }));
      for (const userId of loc.use_user_ids)
        info.push({ group: "使用授权", label: "数据管理员 ID", value: uuid(userId) });
    }
  }
  return { id, state, kind, access, info };
}

type AgentScope = { agentId: string; siteId: string };

export function locations(): Route {
  return locationList();
}

function locationList(scope?: AgentScope): Route {
  return {
    title: scope ? "Agent 关联存储位置" : "存储位置",
    async load(read, cursor, actor) {
      requireStorage(actor, !!scope);
      const params = query({
        limit,
        cursor,
        include_total: true,
        agent_id: scope && uuid(scope.agentId),
      });
      const page = (await read(`/storage-locations${params}`)) as StorageLocationList;
      const pagination = pageInfo(page, cursor);
      return probePage((now, expireAt) => {
        const rows = page.items.map((loc): Row => {
          if (scope)
            check(
              loc.kind === "agent" &&
                loc.agent_id === scope.agentId &&
                loc.site_id === scope.siteId,
              "存储位置与站点或 Agent 不符",
            );
          const { id, state, kind, access, info } = locationInfo(loc, actor);
          const health = healthSummary(loc, now);
          expireAt(health.at);
          const scale = sourceScale(loc.source_usage);
          return {
            id,
            values: {
              name: safe(loc.name),
              state,
              health: health.label,
              kind,
              access,
              size: scale.label,
              files: loc.source_usage.file_count,
            },
            facts: [...info, ...health.info, ...scale.info],
            link: { kind: "location", locationId: id },
          };
        });
        return collection(
          [
            ["name", "位置"],
            ["state", "启用状态"],
            ["health", "探测摘要"],
            ["kind", "类型"],
            ["access", "受控访问"],
            ["size", "已采纳源规模"],
            ["files", "文件数"],
          ],
          rows,
          {
            ...pagination,
            summary: "探测只代表当时的节点能力，来源规模不等于物理容量",
            empty: "暂无获授权的存储位置",
          },
        );
      });
    },
  };
}

export function location(locationId: string): Route {
  return {
    title: "存储位置详情",
    async load(read, _cursor, actor) {
      requireStorage(actor);
      const loc = (await read(`/storage-locations/${uuid(locationId)}`)) as StorageLocationOut;
      check(loc?.id === locationId, "存储位置与请求不符");
      const { id, state, kind, access, info } = locationInfo(loc, actor);
      const rows = [
        section("location", "位置与访问范围", `${kind} · ${state} · ${access}`, info),
        section(
          "capabilities",
          "声明能力",
          safe(loc.reference_denial_code ?? "以节点记录为准"),
          capabilityFacts(loc.declared_capabilities, "声明能力"),
        ),
      ];
      if (loc.connection_id != null)
        rows.push(
          section("connection", "关联存储连接", kind, info, connection(loc.connection_id, id)),
        );
      if (loc.kind === "agent" && loc.agent_id && loc.site_id && actor.role === "super_admin") {
        const scope = { agentId: uuid(loc.agent_id), siteId: uuid(loc.site_id) };
        rows.push(
          section(
            "agent",
            "站点 Agent",
            scope.agentId,
            facts("站点", { "站点 ID": scope.siteId, "Agent ID": scope.agentId }),
            agent(scope),
          ),
        );
      }
      rows.push(
        section(
          "probes",
          "节点探测记录",
          "历史结果和有效期",
          info,
          probes(id, loc.config_revision),
        ),
        section("nodes", "扫描节点", "调度、心跳和核验状态", info, scanNodes(id, loc.kind)),
        section("faults", "来源故障观测", "未恢复、已恢复和当日故障率", info, faults(id)),
        section(
          "sources",
          "关联来源诊断",
          "原件、预览、扫描和登记",
          info,
          sourceSummary(id, "sources"),
        ),
        section("datasets", "受影响数据集", "按此位置筛选", info, {
          kind: "datasets",
          locationId: id,
        }),
        section("jobs", "关联后台任务", "保留的扫描及预检任务", info, sourceSummary(id, "jobs")),
        section(
          "scale",
          "已采纳源规模",
          "去重后的逻辑规模和统计口径",
          info,
          sourceSummary(id, "scale"),
        ),
      );
      if (actor.role === "super_admin") rows.push(...maintenanceRows(loc));
      return sections(rows, safe(loc.name));
    },
  };
}

export function sites(): Route {
  return {
    title: "站点与 Agent",
    async load(read, cursor, actor) {
      requireStorage(actor, true);
      const data = (await read(
        `/site-agents/sites${query({ limit, cursor, include_total: true })}`,
      )) as SiteList;
      const pagination = pageInfo(data, cursor);
      return collection(
        [
          ["name", "站点"],
          ["region", "区域"],
          ["created", "创建时间"],
        ],
        data.items.map((site) => ({
          id: uuid(site.id),
          values: {
            name: safe(site.name),
            region: safe(site.region),
            created: safe(site.created_at),
          },
          facts: facts("站点", {
            名称: site.name,
            "站点 ID": site.id,
            区域: site.region,
            "创建人 ID": site.created_by,
            创建时间: site.created_at,
          }),
          link: agents(site.id),
        })),
        {
          ...pagination,
          summary: "选择站点查看 Agent",
          empty: "暂无站点",
          choices: [{ label: "所有站点的 Agent", link: agents() }],
        },
      );
    },
  };
}

const agentStates = {
  pending: "待配对",
  online: "在线",
  degraded: "服务降级",
  offline: "离线",
  revoked: "已撤销",
};

function agentFacts(item: AgentOut) {
  check(typeof item.draining === "boolean" && Array.isArray(item.roots));
  return facts("站点 Agent", {
    名称: item.name,
    "Agent ID": uuid(item.id),
    "站点 ID": uuid(item.site_id),
    状态: labelOf(agentStates, item.state),
    已暂停派发: item.draining,
    最近心跳: item.last_seen,
    协议版本: count(item.protocol_version),
    身份修订: count(item.credential_revision),
    配对码有效至: item.pair_expires_at,
    撤销时间: item.revoked_at,
    受控根数: item.roots.length,
    有会话记录: item.session_id != null,
    "创建人 ID": item.created_by,
    创建时间: item.created_at,
  });
}

function agents(siteId?: string): Route {
  return {
    title: siteId ? "站点下的 Agent" : "所有站点的 Agent",
    async load(read, cursor, actor) {
      requireStorage(actor, true);
      const params = query({ site_id: siteId && uuid(siteId), limit, cursor, include_total: true });
      const data = (await read(`/site-agents/agents${params}`)) as AgentList;
      const pagination = pageInfo(data, cursor);
      return collection(
        [
          ["name", "Agent"],
          ["state", "状态"],
          ["draining", "暂停派发"],
          ["seen", "最近心跳"],
          ["site", "站点 ID"],
        ],
        data.items.map((a) => {
          check(siteId === undefined || a.site_id === siteId, "Agent 与请求的站点不符");
          const info = agentFacts(a);
          return {
            id: a.id,
            values: {
              name: safe(a.name),
              state: labelOf(agentStates, a.state),
              draining: safe(a.draining),
              seen: safe(a.last_seen),
              site: a.site_id,
            },
            facts: info,
            link: agent({ siteId: a.site_id, agentId: a.id }),
          };
        }),
        {
          ...pagination,
          summary: siteId,
          empty: "暂无 Agent",
          choices: [
            { label: "按站点查看", link: sites() },
            { label: "所有站点的 Agent", link: agents() },
          ],
        },
      );
    },
  };
}

function budget(label: string, data: AgentLimits | null) {
  if (!data) return facts(label, { 状态: "尚未报告运行预算" });
  return facts(label, {
    并发上限: data.max_concurrency,
    "带宽上限（每秒）": bytes(data.bandwidth_bytes_per_second),
    单文件上限: bytes(data.max_bytes),
    支持扩展读取: data.capabilities?.includes("extended_reads"),
  });
}

function agent(scope: AgentScope): Route {
  return {
    title: "站点 Agent 详情",
    async load(read, _cursor, actor) {
      requireStorage(actor, true);
      const params = query({
        site_id: uuid(scope.siteId),
        agent_id: uuid(scope.agentId),
        limit: 1,
        include_total: true,
      });
      const data = (await read(`/site-agents/agents${params}`)) as AgentList;
      const pagination = pageInfo(data, null);
      const a = data.items[0];
      check(
        data.items.length === 1 &&
          !pagination.nextCursor &&
          (pagination.total == null || pagination.total === 1) &&
          a.id === scope.agentId &&
          a.site_id === scope.siteId,
        "Agent 已不可用或与请求的站点不符",
      );
      const info = agentFacts(a);
      const rows = [
        section("agent", "身份与连接", `${safe(a.name)} · ${labelOf(agentStates, a.state)}`, info),
        section("locations", "关联存储位置", "按当前 Agent 筛选", info, locationList(scope)),
        section(
          "budget",
          "资源预算",
          a.reported_limits ? "平台预算和 Agent 报告值" : "Agent 尚未报告",
          [...budget("平台预算", a.limits), ...budget("Agent 报告预算", a.reported_limits)],
        ),
      ];
      for (const root of a.roots) {
        check(/^[A-Za-z0-9_-]{1,64}$/.test(root.root_handle));
        rows.push(
          section(
            `root:${root.root_handle}`,
            "站点受控根",
            `${root.root_handle} · 修订 ${count(root.root_revision)}`,
            facts("站点受控根", {
              受控根标识: root.root_handle,
              根修订: root.root_revision,
            }),
          ),
        );
      }
      return sections(rows, `${safe(a.name)} · ${a.roots.length} 个受控根`);
    },
  };
}
