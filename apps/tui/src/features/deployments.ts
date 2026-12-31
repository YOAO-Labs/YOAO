import type { RemoteComputeNodeListOut, RemoteComputeNodeOut } from "@yoao/api-types";
import {
  check,
  collection,
  count,
  details,
  facts,
  query,
  uuid,
  type Route,
  type Row,
} from "./desk.ts";
import { inferenceChannels, trainingNodes } from "./deployments-channels.ts";
import {
  code,
  diagnostic,
  flag,
  idOf,
  label,
  list,
  matches,
  name,
  stamp,
} from "./deployments-fields.ts";
import { deploymentJobs } from "./deployments-jobs.ts";
import { runners } from "./deployments-runners.ts";
import { updates } from "./deployments-updates.ts";
import { governancePage, sections } from "./governance-access.ts";

export function deployers(): Route {
  return governancePage("插件部署器", "root", async () =>
    sections("仅查看平台记录，不检查宿主机、不启动或变更部署", [
      ["节点", "部署节点", "台账、心跳、宿主机环境、GPU 与限制", runners()],
      ["任务", "部署任务", "队列、阶段、事件时间线和恢复阻塞项", deploymentJobs()],
      ["更新", "插件更新状态", "版本、策略、兼容性、历史结果与项目绑定", updates()],
    ]),
  );
}

export function remoteNodes(): Route {
  return governancePage("远端节点", "root", async () =>
    sections("仅查看平台已有记录，不连接远端主机或发起探测", [
      ["主机", "远端节点台账", "身份变化、配对状态、上次验证与清理记录", remoteDirectory()],
      ["训练", "训练节点", "设备、资源槽、执行状态和数据通道", trainingNodes()],
      ["推理", "推理数据通道", "平台到模型、模型到输入的可达性记录", inferenceChannels()],
    ]),
  );
}

const remoteBase = "/admin/remote-nodes";
const statuses = {
  paired: "已配对",
  pending_pair: "待确认配对",
  fingerprint_mismatch: "指纹变化 · 已暂停",
  revoked_local: "本地已撤销 · 远端待清理",
  cleanup_pending: "远端待清理",
  unpaired: "已解绑",
};
const cleanup = { none: "无需清理", pending: "待清理", verified: "已确认清理", failed: "清理失败" };
const filters = {
  all: "全部状态",
  paired: "已配对",
  pending_pair: "待确认配对",
  fingerprint_mismatch: "指纹变化",
  cleanup: "待远端清理",
  unpaired: "已解绑",
};

function pending(node: RemoteComputeNodeOut) {
  return (
    node.status === "revoked_local" ||
    node.status === "cleanup_pending" ||
    node.remote_cleanup_status === "pending" ||
    node.remote_cleanup_status === "failed"
  );
}

function remoteFacts(node: RemoteComputeNodeOut) {
  return facts("远端节点", {
    名称: name(node.name),
    "节点 ID": uuid(node.id),
    状态: label(statuses, node.status),
    密钥代次: count(node.key_generation),
    最近验证: stamp(node.last_verified_at),
    远端清理: label(cleanup, node.remote_cleanup_status),
    清理待处理: pending(node),
  });
}

function remoteDetail(id: string): Route {
  return governancePage("远端节点详情", "root", async (read) => {
    const node = (await read(`${remoteBase}/${uuid(id)}`)) as RemoteComputeNodeOut;
    check(node?.id === id, "远端节点与所选记录不符");
    const constraint = label(
      {
        paired: "配对有效，不代表主机当前在线",
        pending_pair: "配对尚未确认",
        fingerprint_mismatch: "远端主机指纹变化，新任务派发已暂停",
        revoked_local: "本地授权已撤销，远端待清理",
        cleanup_pending: "待核实远端清理结果",
        unpaired: "节点已解绑",
      },
      node.status,
    );
    return details(
      [
        ...remoteFacts(node),
        ...facts("身份核验", {
          限制: constraint,
          主机密钥类型: code(node.host_key_type),
          已保存私钥: flag(node.has_private_key),
          最近观测与信任指纹一致:
            node.last_observed_fingerprint && node.host_key_fingerprint
              ? node.last_observed_fingerprint === node.host_key_fingerprint
              : null,
          创建者: idOf(node.created_by_user_id),
          创建: stamp(node.created_at),
          更新: stamp(node.updated_at),
          配对: stamp(node.paired_at),
          撤销: stamp(node.revoked_at),
          清理核验: stamp(node.remote_cleanup_verified_at),
          清理异常: diagnostic(node.remote_cleanup_error),
        }),
      ],
      {
        summary: "不显示连接地址、密钥或配对材料 · f 查看关联训练节点",
        choices: [{ label: "关联训练节点", link: trainingNodes(id) }],
      },
    );
  });
}

function remoteDirectory(
  filter: keyof typeof filters = "all",
  search = "",
  includeUnpaired = false,
): Route {
  const page = governancePage("远端节点台账", "root", async (read) => {
    const include = includeUnpaired || filter === "unpaired";
    const result = (await read(
      `${remoteBase}${query({ include_unpaired: include })}`,
    )) as RemoteComputeNodeListOut;
    const nodes = list(result?.items);
    const rows: Row[] = [];
    let paired = 0,
      mismatch = 0,
      needsCleanup = 0;
    for (const node of nodes) {
      const id = uuid(node?.id);
      const status = label(statuses, node.status);
      const displayName = name(node.name);
      check(include || node.status !== "unpaired", "解绑记录与查询范围不符");
      if (node.status === "paired") paired++;
      if (node.status === "fingerprint_mismatch") mismatch++;
      if (pending(node)) needsCleanup++;
      if (filter !== "all" && (filter === "cleanup" ? !pending(node) : node.status !== filter))
        continue;
      if (!matches(search, displayName, id)) continue;
      rows.push({
        id,
        values: {
          name: displayName,
          status,
          cleanup: label(cleanup, node.remote_cleanup_status),
          generation: count(node.key_generation),
          verified: stamp(node.last_verified_at),
        },
        facts: remoteFacts(node),
        link: remoteDetail(id),
      });
    }
    return collection(
      [
        ["name", "节点"],
        ["status", "配对状态"],
        ["cleanup", "远端清理"],
        ["generation", "密钥代次"],
        ["verified", "最近验证"],
      ],
      rows,
      {
        summary: `${filters[filter]} · ${include ? "含" : "不含"}已解绑 · 台账 ${nodes.length} · 已配对 ${paired} · 指纹变化 ${mismatch} · 待清理 ${needsCleanup}`,
        empty: "当前范围没有远端节点",
        choices: [
          ...Object.entries(filters).map(([key, label]) => ({
            label,
            link: remoteDirectory(key as keyof typeof filters, search, includeUnpaired),
          })),
          {
            label: include ? "隐藏已解绑" : "包括已解绑",
            link: remoteDirectory(filter === "unpaired" ? "all" : filter, search, !include),
          },
        ],
      },
    );
  });
  return {
    ...page,
    search: {
      label: "远端节点名称或 ID",
      value: search,
      apply: (text) => remoteDirectory(filter, text.trim(), includeUnpaired),
    },
  };
}
