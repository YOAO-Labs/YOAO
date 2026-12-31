import type { GPUArbiterResourcesResponse, GpuInfo, GPUConfigDiagnostic } from "@yoao/api-types";
import { check, count, facts, safe, uuid, type Row } from "./desk.ts";
import { code, flag, label, metric, mode } from "./health-fields.ts";

function hardware(value: unknown) {
  if (typeof value !== "string" || value.length > 255 || safe(value) !== value) return null;
  if (/^GPU-[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(value)) return `GPU-${value.slice(4).toLowerCase()}`;
  if (/^MIG-[a-zA-Z0-9][a-zA-Z0-9._:-]*(?:\/\d+\/\d+)?$/.test(value)) {
    const prefix = value.startsWith("MIG-GPU-") ? "MIG-GPU-" : "MIG-";
    return prefix + value.slice(prefix.length).toLowerCase();
  }
  return null;
}

export function resourceId(value: string) {
  check(typeof value === "string");
  const split = value.indexOf("/");
  const node = value.slice(0, split);
  const selector = value.slice(split + 1);
  check(
    split > 0 &&
      /^[\p{L}\p{N}_.-]+$/u.test(node) &&
      label(node) === node &&
      (hardware(selector) || /^(?:index:|mps[:-])\d+$/.test(selector)),
    "GPU 资源标识无效",
  );
  return value;
}

type DeviceIdentity = {
  board: string | null;
  slice: string | null;
  sliced: boolean;
  conflict: boolean;
};

export function identity(gpu: GpuInfo | null | undefined): DeviceIdentity {
  const selector = hardware(gpu?.physical_device_token);
  const observed = (id: string | null) =>
    gpu?.uuid_source === "observed" || (gpu?.uuid_source == null && id !== selector) ? id : null;
  const device = observed(hardware(gpu?.device_uuid));
  const mig = observed(hardware(gpu?.mig_uuid));
  const board = device?.startsWith("GPU-") ? device : null;
  const slice = device?.startsWith("MIG-") ? device : mig;
  const sliced =
    gpu?.mig_uuid != null ||
    !!selector?.startsWith("MIG-") ||
    (typeof gpu?.device_uuid === "string" && gpu.device_uuid.startsWith("MIG-"));
  const conflict = !!(
    (mig && (!mig.startsWith("MIG-") || mig !== slice)) ||
    (board &&
      slice?.startsWith("MIG-GPU-") &&
      slice.includes("/") &&
      slice.split("/")[0] !== `MIG-${board}`)
  );
  return { board: sliced && !slice ? null : board, slice, sliced, conflict };
}

export type Reading = {
  id: string;
  name: string;
  checked: string;
  gpu: GpuInfo;
  device: DeviceIdentity;
};

export function gpuFacts(gpu: GpuInfo, sliced: boolean) {
  const group = sliced ? "MIG 分区读数" : "设备读数";
  return facts(group, {
    型号: gpu.device_name ? label(gpu.device_name) : "未上报",
    利用率: metric(gpu.gpu_utilization_percent, "%"),
    已用显存: metric(gpu.memory_used_mb, " MiB"),
    总显存: metric(gpu.memory_total_mb ?? gpu.total_memory_mb, " MiB"),
    可用显存: metric(gpu.memory_free_mb, " MiB"),
    ...(!sliced
      ? {
          温度: metric(gpu.gpu_temperature_celsius, " °C"),
          功耗: metric(gpu.gpu_power_watts, " W"),
        }
      : {}),
  });
}

function hasSample({ gpu, device }: Reading) {
  return (
    gpu.gpu_utilization_percent != null ||
    gpu.memory_used_mb != null ||
    (!device.sliced && (gpu.gpu_temperature_celsius != null || gpu.gpu_power_watts != null))
  );
}

export function selectReading(latest: Map<string, Reading>, key: string, next: Reading) {
  const prior = latest.get(key);
  if (prior) {
    if (hasSample(prior) !== hasSample(next)) {
      if (hasSample(prior)) return;
    } else {
      const order = Date.parse(prior.checked) - Date.parse(next.checked);
      if (order > 0 || (order === 0 && prior.id < next.id)) return;
    }
  }
  latest.set(key, next);
}

export function deviceRow(
  key: string,
  node: string | null,
  source: Reading,
  parent?: string | null,
): Row {
  const { gpu, device, id, name, checked } = source;
  const kind = device.sliced ? "MIG 分区" : "整卡";
  const host = node ?? "未确认";
  const status = hasSample(source) ? "已上报" : "无动态读数";
  return {
    id: `device:${key}`,
    values: {
      name: key,
      status,
      host,
      kind,
      cpu: metric(gpu.gpu_utilization_percent, "%"),
      memory: metric(gpu.memory_used_mb, " MiB"),
    },
    facts: [
      ...facts(kind, {
        设备: key,
        配置节点: host,
        状态: status,
        读数来源: name,
        "实例 ID": id,
        最近检查: checked,
        ...(device.sliced
          ? { 父卡: parent ?? "父卡未上报，不计入物理 GPU 数量", 范围: "分区显存不合计为整卡读数" }
          : {}),
      }),
      ...gpuFacts(gpu, device.sliced),
    ],
    link: { kind: "instance", id },
  };
}

const levels = { ok: "正常", info: "提示", warning: "警告", critical: "严重", blocker: "阻塞" };
const ledger = {
  disabled: "已停用",
  missing: "缺失",
  prepared: "已准备",
  ready: "就绪",
  not_ready: "未就绪",
  corrupt: "损坏",
  unavailable: "不可用",
};

function diagnostic(d: GPUConfigDiagnostic) {
  check(typeof d?.level === "string" && Object.hasOwn(levels, d.level));
  return `${levels[d.level]} · ${code(d.code)}`;
}

export function configured(data: GPUArbiterResourcesResponse, selected?: string) {
  const rows: Row[] = [];
  const nodes = new Set<string>();
  const claims = new Map<string, string>();
  const devices = new Map<string, string | null>();
  for (const [i, card] of data.resources.entries()) {
    const resource = resourceId(card?.gpu_resource_id);
    const host = card.node_id;
    check(resource.split("/")[0] === host && !claims.has(resource), "GPU 资源与节点不符或重复");
    nodes.add(host);
    claims.set(resource, host);
    const device = hardware(resource.slice(host.length + 1));
    if (device) devices.set(device, devices.has(device) ? null : host);
    if (selected && host !== selected) continue;
    const r = card.runtime;
    const f = card.rollout;
    check(
      typeof card.status === "string" &&
        Object.hasOwn(levels, card.status) &&
        typeof r?.status === "string" &&
        Object.hasOwn(ledger, r.status) &&
        f &&
        (!card.diagnostics || Array.isArray(card.diagnostics)),
    );
    const status = levels[card.status];
    const committed = metric(r.committed_mb, " MB");
    rows.push({
      id: `resource:${i}`,
      values: { name: resource, status, kind: "仲裁", host, memory: committed },
      facts: [
        ...facts("GPU 资源配置", {
          资源: resource,
          配置节点: host,
          状态: status,
          期望模式: mode(card.desired_mode),
          生效模式: mode(card.effective_mode),
          可分配显存: metric(card.allocatable_mb, " MB"),
          总申报预算: metric(card.claimed_budget_mb, " MB"),
          申报实例数: count(card.claimed_backend_count),
          派发受阻: flag(f.dispatch_blocked),
          阻塞原因码: code(f.blocked_reason),
          问题: card.diagnostics?.map(diagnostic).join("、"),
        }),
        ...facts("仲裁账本", {
          状态: ledger[r.status],
          就绪: flag(r.ready),
          原因码: code(r.reason),
          已承诺显存: committed,
          实例数: count(r.backend_count),
          活动实例数: count(r.active_backend_count),
          租约数: metric(r.lease_count),
          实例排队数: metric(r.backend_queue_count),
          整卡排队数: metric(r.card_queue_count),
          与持久化域一致: flag(r.durable_domain_matches),
        }),
      ],
    });
  }
  for (const [i, d] of data.diagnostics.entries()) {
    const resource = d?.resource_id ? resourceId(d.resource_id) : null;
    const host = resource ? claims.get(resource) : null;
    if (selected && host && selected !== host) continue;
    const issue = diagnostic(d);
    const id = d.backend_id == null ? null : uuid(d.backend_id);
    rows.push({
      id: `issue:${i}`,
      values: {
        name: code(d.code),
        status: levels[d.level],
        kind: "配置问题",
        host: host ?? "未确认",
      },
      facts: facts("GPU 配置问题", { 问题: issue, 资源: resource, "实例 ID": id }),
      link: id ? { kind: "instance", id } : undefined,
    });
  }
  return { rows, nodes, claims, devices };
}
