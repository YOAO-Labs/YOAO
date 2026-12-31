import type {
  StorageLocationListItem,
  StorageProbeOut,
  StorageScanNodesOut,
} from "@yoao/api-types";
import { requireStorage } from "./data-chain.ts";
import {
  check,
  collection,
  count,
  facts,
  safe,
  uuid,
  type Content,
  type Route,
  type Row,
} from "./desk.ts";
import { labelOf, section, sections } from "./project-fields.ts";

const capabilities = {
  reference: "原地引用",
  list: "列举",
  read: "读取",
  range: "范围读取",
  write: "写入",
  delete: "删除",
  presign: "签名访问",
};

export function capabilityFacts(value: Record<string, boolean | string>, group: string) {
  return capabilityRows(value, group, false);
}

function capabilityRows(value: Record<string, boolean | string>, group: string, stale: boolean) {
  check(value && typeof value === "object" && !Array.isArray(value));
  return Object.entries(capabilities).flatMap(([key, label]) => {
    if (!Object.hasOwn(value, key)) return [];
    const status = stale && value[key] !== "unsupported" ? "unknown" : value[key];
    const text =
      typeof status === "boolean"
        ? safe(status)
        : labelOf(
            { verified: "已核验", unknown: "未知", unsupported: "不支持", failed: "失败" },
            status,
          );
    return [{ group, label, value: text }];
  });
}

export function probePage(render: (now: number, expireAt: (time: number) => void) => Content) {
  function update(now: number): Content {
    let at = Infinity;
    const content = render(now, (time) => {
      if (time > now && time < at) at = time;
    });
    if (at !== Infinity) content.expiration = { at, update };
    return content;
  }
  return update(Date.now());
}

function deadline(value: string | null | undefined) {
  check(typeof value === "string");
  const at = Date.parse(value);
  check(Number.isFinite(at));
  return at;
}

type ProbeReading = { state: string; code: string; stale: boolean; at: number };

function probeState(p: StorageProbeOut, revision: number, now: number): ProbeReading {
  const expires = deadline(p.expires_at);
  check(typeof p.ok === "boolean");
  const changed = p.config_revision !== revision;
  const stale = changed || p.code === "stale" || expires <= now;
  const state = changed ? "配置已变化" : stale ? "已过期" : p.ok ? "探测通过" : "探测失败";
  return { state, stale, code: stale ? "stale" : p.code, at: stale ? Infinity : expires };
}

function probeFacts(p: StorageProbeOut, reading: ProbeReading) {
  return facts("探测记录", {
    节点: p.node_id,
    状态: reading.state,
    结果码: reading.code,
    配置修订: count(p.config_revision),
    观测时间: p.observed_at,
    到期时间: p.expires_at,
  });
}

export function healthSummary(
  { health: h, config_revision }: StorageLocationListItem,
  now: number,
) {
  const success = count(h.current_success_count);
  const failed = count(h.current_failure_count);
  const observed = count(h.observed_node_count);
  const freshUntil = h.fresh_until == null ? null : deadline(h.fresh_until);
  check(freshUntil !== null || (!success && !failed));
  const expired = freshUntil !== null && freshUntil <= now;
  const label = expired
    ? "摘要已过期"
    : failed
      ? success
        ? "部分探测失败"
        : "探测失败"
      : success
        ? "探测通过"
        : !observed
          ? "未探测"
          : h.latest && h.latest.config_revision !== config_revision
            ? "配置已变化"
            : "探测已过期";
  const info = facts("节点健康摘要", {
    探测状态: label,
    已观察节点: observed,
    统计时有效通过: success,
    统计时有效失败: failed,
    过期节点: count(h.stale_node_count),
    统计时间: h.measured_at,
    摘要有效至: h.fresh_until,
  });
  let at = expired || freshUntil === null ? Infinity : freshUntil;
  if (h.latest) {
    const latest = probeState(h.latest, config_revision, now);
    info.push(...probeFacts(h.latest, latest));
    at = Math.min(at, latest.at);
  }
  return { label, info, at };
}

export function probes(id: string, revision: number): Route {
  return {
    title: "节点探测记录",
    async load(read, _cursor, actor) {
      requireStorage(actor);
      const list = (await read(`/storage-locations/${uuid(id)}/probes`)) as StorageProbeOut[];
      check(Array.isArray(list));
      return probePage((now, expireAt) =>
        collection(
          [
            ["node", "节点"],
            ["state", "探测状态"],
            ["code", "结果码"],
            ["observed", "观测时间"],
            ["expires", "到期时间"],
          ],
          list.map((p) => {
            const reading = probeState(p, revision, now);
            expireAt(reading.at);
            const node = safe(p.node_id);
            return {
              id: `probe:${node}`,
              values: {
                node,
                state: reading.state,
                code: safe(reading.code),
                observed: safe(p.observed_at),
                expires: safe(p.expires_at),
              },
              facts: [
                ...probeFacts(p, reading),
                ...capabilityRows(p.capabilities, "节点能力", reading.stale),
              ],
            };
          }),
          {
            summary: "仅显示各节点最近的探测记录，不实时探测",
            empty: "暂无节点探测记录，声明能力尚未核验",
          },
        ),
      );
    },
  };
}

const scanStates = {
  ready: "已选出默认节点",
  multiple_unverified: "无已核验的默认节点",
  discovery_unavailable: "无法发现扫描节点",
  no_online_workers: "没有在线的扫描节点",
  access_endpoint_offline: "访问端不可用",
  location_not_qualified: "位置不符合扫描条件",
};

export function scanNodes(id: string, kind: string): Route {
  return {
    title: "扫描节点",
    async load(read, _cursor, actor) {
      requireStorage(actor);
      const data = (await read(`/storage-locations/${uuid(id)}/scan-nodes`)) as StorageScanNodesOut;
      check(data?.location_id === id && data.location_kind === kind, "扫描节点与请求的位置不符");
      check(Array.isArray(data.nodes));
      const endpoint = data.access_endpoint;
      let agent: Row | undefined;
      if (endpoint) {
        check(kind === "agent" && endpoint.kind === "agent");
        agent = section(
          "agent",
          "站点访问端",
          `${safe(endpoint.agent_name)} · ${safe(endpoint.reason_code)}`,
          facts("站点访问端", {
            站点: endpoint.site_name,
            Agent: endpoint.agent_name,
            在线: endpoint.online,
            状态: endpoint.state,
            原因码: endpoint.reason_code,
            受控根符合条件: endpoint.root_qualified,
            最近心跳: endpoint.last_seen,
            观测时间: endpoint.measured_at,
          }),
        );
      }
      return probePage((now, expireAt) => {
        const rows: Row[] = agent ? [agent] : [];
        let verifiedCount = 0;
        let defaultExpired = false;
        for (const node of data.nodes) {
          const expires =
            node.probe_status === "stale" || node.probe_status === "unprobed"
              ? null
              : deadline(node.expires_at);
          if (expires !== null) expireAt(expires);
          const expired = expires !== null && expires <= now;
          const status = labelOf(
            {
              verified: "已核验",
              unprobed: "未探测",
              stale: "已过期",
              failed: "探测失败",
              missing_list_capability: "列举能力未核验",
            },
            expired ? "stale" : node.probe_status,
          );
          const selected = node.node_id === data.default_node_id;
          const verified = !expired && node.verified;
          if (verified) verifiedCount++;
          if (selected && (expired || node.probe_status === "stale")) defaultExpired = true;
          const name = safe(node.node_id);
          rows.push(
            section(
              `node:${name}`,
              name,
              `${selected ? "观测时默认 · " : ""}${node.usable ? "可用" : "不可用"} · ${status}`,
              facts("扫描节点", {
                节点: node.node_id,
                观测时默认节点: selected,
                在线: node.online,
                可用: node.usable,
                不可用原因码: node.unusable_reason,
                已核验: verified,
                需要探测: expired ? node.usable : node.needs_probe,
                探测状态: status,
                探测通过: !expired && node.probe_ok,
                探测结果码: expired ? "stale" : node.probe_code,
                失效原因码: expired ? "probe_expired" : node.stale_reason,
                探测时间: node.observed_at,
                到期时间: node.expires_at,
              }),
            ),
          );
        }
        const state = defaultExpired ? "默认节点探测已过期" : labelOf(scanStates, data.status);
        rows.unshift(
          section(
            "discovery",
            "调度状态",
            state,
            facts("扫描调度", {
              状态: state,
              观测时状态码: data.status,
              节点发现: labelOf({ ok: "正常", unavailable: "不可用" }, data.discovery_status),
              观测时默认节点: data.default_node_id,
              候选节点数: data.nodes.length,
              有效核验节点数: verifiedCount,
              原地引用受限原因码: data.reference_denial_code,
              观测时间: data.measured_at,
            }),
          ),
        );
        return sections(rows, "调度和心跳以观测时为准，默认节点不一定已核验");
      });
    },
  };
}
