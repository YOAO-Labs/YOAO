import type {
  PluginDeployerNodeOut,
  PluginDeployerStatusOut,
  PluginDeployNodeRecordOut,
} from "@yoao/api-types";
import { check, collection, facts, safe, uuid, type Route, type Row } from "./desk.ts";
import {
  base,
  code,
  flag,
  idOf,
  label,
  list,
  matches,
  name,
  nodeKey,
  numberOf,
  size,
  stamp,
} from "./deployments-fields.ts";
import { deploymentJobs } from "./deployments-jobs.ts";
import { governancePage } from "./governance-access.ts";

type Heartbeat = PluginDeployerNodeOut;
type RecordEntry = PluginDeployNodeRecordOut;
const filters = {
  all: "全部状态",
  online: "在线",
  attention: "异常 / 待核查",
  offline: "离线 / 等待接入",
  revoked: "已吊销",
};

function reconcile(heartbeats: Heartbeat[], ledger: RecordEntry[]) {
  const byName = new Map<string, RecordEntry>();
  const byId = new Map<string, RecordEntry>();
  const conflicts = new Set<string>();
  for (const record of ledger) {
    const id = uuid(record.node_id);
    const key = nodeKey(record.deployment);
    check(!byId.has(id), "部署器台账 ID 重复");
    if (byName.has(key)) conflicts.add(key);
    byId.set(id, record);
    byName.set(key, record);
  }
  const names = new Set<string>();
  const ids = new Map<string, string>();
  for (const hb of heartbeats) {
    const key = nodeKey(hb.deployment);
    check(
      typeof hb.online === "boolean" &&
        typeof hb.available === "boolean" &&
        typeof hb.runner_id === "string" &&
        hb.runner_id.length > 0,
    );
    if (names.has(key)) conflicts.add(key);
    names.add(key);
    const id = idOf(hb.node_id);
    if (!id) continue;
    if (byName.has(key) && byName.get(key)?.node_id !== id) conflicts.add(key);
    const other = ids.get(id) ?? byId.get(id)?.deployment;
    if (other && other !== key) {
      conflicts.add(key);
      conflicts.add(other);
    }
    ids.set(id, key);
  }
  const entries: { deployment: string; hb?: Heartbeat; record?: RecordEntry; conflict: boolean }[] =
    [];
  for (const hb of heartbeats) {
    const deployment = hb.deployment;
    const conflict = conflicts.has(deployment);
    const record = conflict ? undefined : byName.get(deployment);
    if (record) byId.delete(record.node_id);
    entries.push({ deployment, hb, record, conflict });
  }
  for (const record of byId.values())
    entries.push({
      deployment: record.deployment,
      record,
      conflict: conflicts.has(record.deployment),
    });
  return entries
    .map((item) => {
      const { record, hb, conflict } = item;
      const revoked = record?.status === "revoked";
      const online = !revoked && hb?.online === true;
      const waiting = !!record && !hb && !record.last_seen_at;
      const modes = hb?.execution_modes == null ? undefined : list(hb.execution_modes);
      const inspection = flag(hb?.requires_inspection);
      const missing = online && modes?.length === 0;
      const attention = conflict || !!inspection || missing;
      const rank = revoked ? 4 : conflict || inspection ? 0 : online ? 1 : waiting ? 2 : 3;
      const state = revoked
        ? "已吊销"
        : conflict
          ? "身份冲突"
          : inspection
            ? online
              ? "在线 · 待核查"
              : "离线 · 待核查"
            : waiting
              ? "等待接入"
              : !online
                ? "离线"
                : missing
                  ? "缺少运行环境"
                  : !hb?.available
                    ? "在线不可用"
                    : hb.active_job_id
                      ? "在线 · 有任务"
                      : "在线可用";
      return {
        ...item,
        revoked,
        online,
        waiting,
        modes,
        inspection,
        missing,
        attention,
        rank,
        state,
      };
    })
    .sort((a, b) => a.rank - b.rank || a.deployment.localeCompare(b.deployment));
}

function ports(values?: number[]) {
  if (values == null) return undefined;
  check(
    Array.isArray(values) && values.every((p) => Number.isInteger(p) && p >= 1 && p <= 65535),
    "部署器上报的端口格式不正确，请刷新后重试",
  );
  return values;
}

function portNumbers(values?: number[]) {
  if (!values) return undefined;
  const ranges: string[] = [];
  for (let i = 0; i < values.length; i++) {
    const start = values[i]!;
    while (i + 1 < values.length && values[i + 1] === values[i]! + 1) i++;
    ranges.push(start === values[i] ? String(start) : `${start}–${values[i]}`);
  }
  return ranges.join("、") || "无";
}

function capabilities(hb: Heartbeat, eligible: boolean) {
  const allowed = ports(hb.allowed_ports);
  const occupied = ports(hb.occupied_ports);
  let free = ports(hb.free_ports);
  if (!free && allowed && occupied) {
    const used = new Set(occupied);
    free = allowed.filter((port) => !used.has(port));
  }
  const docker = flag(hb.docker_available);
  const uv = flag(hb.uv_available);
  const build = flag(hb.build_enabled);
  const modes = hb.execution_modes;
  const canContainer = eligible && modes?.includes("container") && docker;
  const fields = [
    ...facts("宿主机", {
      "Runner ID": code(hb.runner_id),
      "会话 ID": code(hb.runner_session_id),
      "启动 ID": idOf(hb.host_boot_id),
      系统启动: stamp(hb.kernel_boot_time),
      系统: name(hb.host_os),
      架构: code(hb.host_arch),
      Python: code(hb.python_version),
      Docker: docker,
      uv,
      运行模式:
        modes
          ?.map((mode) => label({ container: "Docker 容器", uv_venv: "uv 独立环境" }, mode))
          .join("、") ?? null,
      支持数据通道: flag(hb.supports_data_channels),
      开启构建: build,
      可部署容器: canContainer,
      可部署独立环境: eligible && modes?.includes("uv_venv") && uv,
      可构建镜像: canContainer && build,
      可代理远端部署: eligible,
    }),
    ...facts("资源与限制", {
      允许端口数: allowed?.length,
      占用端口数: occupied?.length,
      占用端口: portNumbers(occupied),
      空闲端口数: free?.length,
      空闲端口: portNumbers(free),
      镜像来源数: size(hb.allowed_image_hosts),
      非安全仓库数: size(hb.docker_insecure_registries),
      构建根目录数: size(hb.allowed_build_roots),
      Git来源数: size(hb.allowed_git_hosts),
      推送仓库数: size(hb.build_push_registries),
      "可用 GPU 数": size(hb.available_gpus),
      托管安装:
        hb.owned_installations == null
          ? null
          : list(hb.owned_installations).map(uuid).join("、") || "无",
      远端目标数: size(hb.ssh_targets),
    }),
  ];
  for (const [i, gpu] of (hb.available_gpus ?? []).entries()) {
    const resource = gpu.gpu_resource_id;
    const parts = resource.split("/");
    const resourceName =
      parts.length === 2 &&
      /^[a-z0-9_-]+$/i.test(parts[0]!) &&
      /^(?:GPU-[\w-]+|index:\d+)$/i.test(parts[1]!)
        ? safe(resource)
        : code(resource);
    fields.push(
      ...facts(`GPU ${i + 1}`, {
        资源: resourceName,
        型号: name(gpu.name),
        "物理 GPU UUID": code(gpu.physical_gpu_uuid),
        "显存 (MB)": numberOf(gpu.memory_mb),
      }),
    );
  }
  for (const [i, container] of (hb.observed_containers == null
    ? []
    : list(hb.observed_containers)
  ).entries()) {
    fields.push(
      ...facts(`容器观测 ${i + 1}`, {
        安装: uuid(container.installation_id),
        状态: code(container.status),
        运行中: flag(container.running),
        退出码: typeof container.exit_code === "number" ? container.exit_code : null,
        有活动进程: flag(container.has_live_pids),
        宿主机重启: flag(container.host_boot_changed),
        驱动: code(container.driver_version),
        启动: stamp(container.started_at),
        结束: stamp(container.finished_at),
      }),
    );
  }
  for (const [i, target] of (hb.ssh_targets ?? []).entries()) {
    fields.push(
      ...facts(`远端目标 ${i + 1}`, {
        安装: uuid(target.installation_id),
        远端节点: idOf(target.remote_node_id),
        未决启动任务: idOf(target.pending_start_job_id),
        模式: code(target.runtime_mode),
        系统: name(target.host_os),
        架构: code(target.host_arch),
        Python: code(target.python_version),
        上次验证: stamp(target.last_verified_at),
      }),
    );
  }
  return { fields, freeCount: free?.length };
}

export function runners(
  filter: keyof typeof filters = "all",
  search = "",
  includeRevoked = false,
): Route {
  const page = governancePage("部署节点", "root", async (read) => {
    const [status, records] = (await Promise.all([
      read(`${base}/status`),
      read(`${base}/nodes`),
    ])) as [PluginDeployerStatusOut, RecordEntry[]];
    check(typeof status?.available === "boolean");
    const entries = reconcile(list(status.nodes), list(records));
    const active = entries.filter((item) => !item.revoked);
    const online = active.filter((item) => item.online);
    const available = online.filter((item) => item.hb?.available);
    const gpuCount = available.every((item) => item.hb?.available_gpus != null)
      ? available.reduce((sum, item) => sum + list(item.hb?.available_gpus).length, 0)
      : null;
    const queueError = status.reason?.startsWith("插件部署队列损坏或权限异常");
    const problem = !online.length
      ? "没有在线节点"
      : status.requires_inspection
        ? "存在待核查任务"
        : status.available
          ? "可用"
          : "不可用";
    const counts = queueError
      ? "部署队列损坏或权限异常，无法核实心跳与任务统计"
      : `部署器${problem} · 未吊销 ${active.length} · 在线 ${online.length} · 上报可用 GPU ${safe(gpuCount)} · 排队 ${safe(numberOf(status.queued_jobs_count))} · 执行 ${safe(numberOf(status.running_jobs_count))} · 进行中 ${safe(numberOf(status.in_progress_jobs_count))} · 待核查任务 ${safe(numberOf(status.requires_inspection_jobs_count))}`;
    const rows: Row[] = [];
    for (const [index, item] of entries.entries()) {
      const {
        hb,
        record,
        deployment,
        revoked,
        online,
        waiting,
        attention,
        inspection,
        missing,
        conflict,
        state,
        modes,
      } = item;
      if (
        (revoked && !includeRevoked && filter !== "revoked") ||
        (filter === "revoked" && !revoked) ||
        (filter === "online" && !online) ||
        (filter === "attention" && !attention) ||
        (filter === "offline" && online)
      )
        continue;
      const id = record?.node_id ?? hb?.node_id;
      if (!matches(search, deployment, id ?? "", code(hb?.runner_id))) continue;
      const eligible =
        online && !!hb?.available && !attention && !!modes?.length && inspection === false;
      const reason = revoked
        ? "独立凭据已吊销"
        : conflict
          ? "台账与心跳身份冲突，不能作为部署目标"
          : waiting
            ? "已登记，等待首次心跳"
            : !online
              ? "未收到有效心跳"
              : inspection
                ? "中断任务待核查"
                : missing
                  ? "未检测到 Docker 或 uv 运行环境"
                  : hb?.active_job_id
                    ? "已有任务在执行"
                    : !hb?.available
                      ? "心跳报告不可用"
                      : !eligible
                        ? "运行模式或核查状态未上报"
                        : "无";
      const lastSeen = stamp(hb?.last_seen_at ?? record?.last_seen_at);
      const host = hb ? capabilities(hb, eligible) : undefined;
      rows.push({
        id: record ? `node:${record.node_id}` : `heartbeat:${deployment}:${index}`,
        values: {
          name: deployment,
          status: state,
          gpu: safe(size(hb?.available_gpus)),
          free: safe(host?.freeCount),
          owned: safe(size(hb?.owned_installations)),
          lastSeen,
        },
        facts: [
          ...facts("部署器", {
            部署器: deployment,
            状态: state,
            限制: reason,
            "节点 ID": id,
            台账: record
              ? label({ active: "有效", revoked: "已吊销" }, record.status)
              : "无匹配台账",
            身份冲突: conflict,
            传输: hb?.transport
              ? label({ local: "本机队列", http: "远程 HTTP" }, hb.transport)
              : null,
            上次心跳: lastSeen,
            心跳报告可用: hb?.available,
            待核查: inspection,
            当前任务: idOf(hb?.active_job_id),
            登记: stamp(record?.created_at),
            更新: stamp(record?.updated_at),
            吊销: stamp(record?.revoked_at),
          }),
          ...(host?.fields ?? []),
        ],
        link: deploymentJobs({ deployment }),
      });
    }
    return collection(
      [
        ["name", "部署器"],
        ["status", "状态"],
        ["gpu", "GPU 数"],
        ["free", "空闲端口数"],
        ["owned", "安装数"],
        ["lastSeen", "上次心跳"],
      ],
      rows,
      {
        summary: `${filters[filter]}${includeRevoked ? " · 含已吊销" : ""} · i 查看宿主机与限制 · Enter 查看该部署器任务`,
        counts,
        empty: "当前范围没有部署节点",
        choices: [
          ...Object.entries(filters).map(([key, label]) => ({
            label,
            link: runners(key as keyof typeof filters, search, includeRevoked),
          })),
          {
            label: includeRevoked ? "隐藏已吊销" : "包括已吊销",
            link: runners(filter === "revoked" ? "all" : filter, search, !includeRevoked),
          },
          { label: "全部部署任务", link: deploymentJobs() },
          { label: "待核查任务", link: deploymentJobs({ inspection: true }) },
        ],
      },
    );
  });
  return {
    ...page,
    search: {
      label: "部署器、节点或 Runner ID",
      value: search,
      apply: (text) => runners(filter, text.trim(), includeRevoked),
    },
  };
}
