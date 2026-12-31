import type {
  GlobalBackendListResponse,
  GPUArbiterResourcesResponse,
  HealthMeta,
  ResidencyInfo,
} from "@yoao/api-types";
import { HttpFailure } from "../runtime/session.ts";
import {
  check,
  collection,
  count,
  details,
  facts,
  safe,
  uuid,
  type Route,
  type Row,
} from "./desk.ts";
import { governancePage } from "./governance-access.ts";
import { code, flag, label, metric, mode, rate, stamp, state } from "./health-fields.ts";
import {
  configured,
  deviceRow,
  gpuFacts,
  identity,
  resourceId,
  selectReading,
  type Reading,
} from "./health-gpu.ts";

function unavailable(error: unknown): undefined {
  if (error instanceof HttpFailure && error.status === 503) return undefined;
  throw error;
}

function poolSize(value: unknown) {
  if (value == null) return null;
  check(typeof value === "object" && !Array.isArray(value));
  const pool = value as Record<string, unknown>;
  if (pool.current_size != null) return count(pool.current_size);
  const loaded = pool.loaded_keys ?? pool.loaded_variants;
  if (loaded == null) return null;
  check(Array.isArray(loaded));
  return loaded.length;
}

function modelFacts(meta: HealthMeta, id: string, claim: string | null) {
  const { cache, compute } = meta;
  const images = poolSize(meta.pool);
  const videos = poolSize(meta.video_pool);
  const loaded =
    (images != null && images > 0) || (videos != null && videos > 0)
      ? true
      : (meta.loaded ?? (images === 0 || videos === 0 ? false : null));
  const r = meta.residency as ResidencyInfo | null;
  check(
    r?.identity?.backend_registry_id == null || r.identity.backend_registry_id === id,
    "模型驻留记录与实例不符",
  );
  check(
    r?.identity?.gpu_resource_id == null || r.identity.gpu_resource_id === claim,
    "模型驻留记录与 GPU 资源不符",
  );
  const configured = compute?.configured_device ? label(compute.configured_device) : "—";
  const effective = compute?.effective_device ? label(compute.effective_device) : "—";
  const provider = compute?.effective_provider ? label(compute.effective_provider) : "—";
  const fallback =
    compute?.cpu_fallback_supported !== false &&
    /^(gpu|cuda(?::\d+)?|mps(?::\d+)?)$/i.test(configured) &&
    (effective.toLowerCase() === "cpu" || provider.toLowerCase() === "cpuexecutionprovider");
  return {
    fallback,
    info: [
      ...facts("上次检查 · 模型与计算", {
        模型版本: meta.model_version ? label(meta.model_version) : "未上报",
        模型已装载: flag(loaded),
        图像池装载数: images,
        视频池装载数: videos,
        空闲卸载阈值: metric(meta.idle_unload_seconds, " 秒"),
        最近请求: metric(meta.last_request_age_seconds, " 秒前"),
        配置设备: configured,
        实际计算设备: effective,
        执行引擎: provider,
        驻留状态: code(r?.state),
        "GPU 已加载": flag(r?.gpu_loaded),
        活动请求: metric(r?.active_requests),
      }),
      ...facts("上次检查 · 缓存", {
        命中率: rate(cache?.hit_rate),
        命中次数: metric(cache?.hits),
        未命中次数: metric(cache?.misses),
        条目: metric(cache?.size),
        容量: metric(cache?.capacity),
      }),
    ],
  };
}

function associate(index: Map<string, string | null>, key: string | null, value: string | null) {
  if (!key || !value) return;
  index.set(key, index.has(key) && index.get(key) !== value ? null : value);
}

export function resources(selected?: string): Route {
  return governancePage("推理服务", selected ? "root" : "manager", async (read, _cursor, actor) => {
    const root = actor.role === "super_admin";
    const [registry, gpu] = await Promise.all([
      (read("/admin/ml-integrations/all") as Promise<GlobalBackendListResponse>).catch(unavailable),
      root
        ? (
            read("/admin/ml-integrations/gpu-resources") as Promise<GPUArbiterResourcesResponse>
          ).catch(unavailable)
        : undefined,
    ]);
    if (registry !== undefined) check(Array.isArray(registry?.items));
    if (gpu !== undefined) check(Array.isArray(gpu?.resources) && Array.isArray(gpu.diagnostics));
    if ((!registry && !gpu) || (selected && !gpu)) {
      return details(
        facts("推理服务", {
          注册实例: registry ? "已返回，无法按所选节点匹配" : "注册表暂不可用（HTTP 503）",
          ...(root ? { "GPU 配置": "暂不可用（HTTP 503），节点与设备数量未知" } : {}),
          操作: "稍后按 r 刷新，也可返回查看服务池拓扑",
        }),
        { summary: "快照不可用 · 无法判断所选范围的实例状态", counts: "暂无可用读数" },
      );
    }
    const config = gpu ? configured(gpu, selected) : null;
    if (selected) check(config?.nodes.has(selected), "配置节点已不可见，请返回刷新推理服务");
    const hosts = config?.devices ?? new Map<string, string | null>();
    const parents = new Map<string, string | null>();
    const seen = new Set<string>();
    const reports = (registry?.items ?? []).map((b) => {
      const id = uuid(b?.id);
      check(!seen.has(id), "注册实例重复，请刷新推理服务");
      seen.add(id);
      const name = label(b.name);
      const checked = stamp(b.last_checked_at);
      const meta = root ? (b.health_meta as HealthMeta | null) : null;
      check(meta == null || (typeof meta === "object" && !Array.isArray(meta)));
      if (meta)
        for (const record of [meta.host, meta.gpu_info, meta.cache, meta.compute, meta.residency])
          check(record == null || (typeof record === "object" && !Array.isArray(record)));
      const claim = root && b.gpu_resource_id ? resourceId(b.gpu_resource_id) : null;
      const node = claim ? (config?.claims.get(claim) ?? null) : null;
      const device = identity(meta?.gpu_info);
      if (!device.conflict) {
        associate(hosts, device.board, node);
        associate(hosts, device.slice, node);
        associate(parents, device.slice, device.board);
      }
      return {
        id,
        name,
        checked,
        meta,
        claim,
        node,
        device,
        status: state(b.state),
        connected: b.state === "connected",
      };
    });
    const rows: Row[] = [];
    const latest = new Map<string, Reading>();
    const boards = new Set<string>();
    let connected = 0;
    for (const report of reports) {
      const { id, name, checked, meta, claim, device } = report;
      const { slice } = device;
      const board = device.board ?? (slice ? (parents.get(slice) ?? null) : null);
      const boardHost = board ? hosts.get(board) : undefined;
      const sliceHost = slice ? hosts.get(slice) : undefined;
      const conflict =
        device.conflict ||
        boardHost === null ||
        sliceHost === null ||
        (slice && parents.get(slice) === null) ||
        (boardHost && sliceHost && boardHost !== sliceHost);
      const node = conflict ? null : (report.node ?? boardHost ?? sliceHost ?? null);
      if (selected && node && node !== selected) continue;
      if (report.connected) connected++;
      const host = node ?? "未确认";
      const info = facts("注册实例", {
        名称: name,
        "实例 ID": id,
        注册状态: report.status,
        最近检查: checked,
      });
      const values: Row["values"] = { name, kind: "实例", status: report.status, last: checked };
      if (root) {
        const cpu = metric(meta?.host?.container_cpu_percent, "%");
        const memory = metric(meta?.host?.container_memory_percent, "%");
        Object.assign(values, { host, cpu, memory });
        info.push(
          ...facts("上次检查 · 容器", {
            配置节点: host,
            "GPU 资源申报": claim,
            "容器 CPU": cpu,
            容器内存: memory,
            进程显存: metric(meta?.gpu_info?.process_memory_mb, " MiB"),
          }),
        );
        if (meta) {
          const { fallback, info: model } = modelFacts(meta, id, claim);
          if (report.connected && fallback) values.status = "已回退 CPU";
          info.push(...model);
        }
        const card = meta?.gpu_info;
        if (card) {
          const key = slice ?? board;
          const uncertain = conflict || !key;
          info.push(
            ...facts("设备身份", {
              物理卡: board,
              "MIG 分区": slice,
              说明: conflict
                ? "设备或宿主机标识冲突，不计入硬件总量"
                : uncertain
                  ? "缺少可确认的设备标识，不计入硬件总量"
                  : "按设备标识去重，未累加容器读数",
            }),
          );
          if (!uncertain && board) boards.add(board);
          if (key && !conflict && report.connected && checked !== "未上报") {
            selectReading(latest, key, { id, name, checked, device, gpu: card });
          } else {
            info.push(...gpuFacts(card, device.sliced));
          }
        }
      }
      rows.push({ id, values, facts: info, link: { kind: "instance", id } });
    }
    const total = rows.length;
    if (!root)
      return collection(
        [
          ["name", "注册实例"],
          ["status", "状态"],
          ["last", "最近检查"],
        ],
        rows,
        {
          summary: `已连接 ${connected} / ${total} · 此角色的快照不含容器和 GPU 读数`,
          empty: "暂无注册实例",
        },
      );
    for (const [key, source] of latest) {
      const parent = parents.get(key);
      rows.push(
        deviceRow(
          key,
          hosts.get(key) ?? (parent ? hosts.get(parent) : null) ?? null,
          source,
          parent,
        ),
      );
    }
    if (config) for (const row of config.rows) rows.push(row);
    rows.sort((a, b) => String(a.values.host).localeCompare(String(b.values.host)));
    const scope = selected ? `${selected} 及未确认节点` : "全部节点";
    const arbiter = gpu
      ? `仲裁 ${mode(gpu.global_desired_mode)} · 运行时就绪 ${flag(gpu.runtime_ready)}`
      : "GPU 配置不可用（HTTP 503）";
    return collection(
      [
        ["name", "实例 / 设备"],
        ["kind", "分组"],
        ["host", "配置节点"],
        ["status", "状态"],
        ["cpu", "CPU / GPU"],
        ["memory", "内存 / 显存"],
        ["last", "最近检查"],
      ],
      rows,
      {
        summary: registry
          ? `${scope} · 已连接 ${connected} / ${total} 个注册实例 · 已识别物理 GPU ${boards.size} 张 · 上次检查，非实时`
          : `${scope} · 注册表暂不可用（HTTP 503）· 仅显示 GPU 配置`,
        counts: `${arbiter} · ${config ? `配置节点 ${config.nodes.size} 台` : "节点数未知"} · 显存按设备占用或仲裁承诺显示`,
        empty: !registry
          ? "未配置 GPU，注册实例数量未知"
          : gpu
            ? "暂无注册实例或 GPU 配置"
            : "暂无注册实例，GPU 配置不可用（HTTP 503）",
        choices:
          config && config.nodes.size > 1
            ? [
                { label: "全部节点", link: resources() },
                ...[...config.nodes].sort().map((node) => ({
                  label: safe(node),
                  hint: "保留未确认节点的记录",
                  link: resources(node),
                })),
              ]
            : undefined,
      },
    );
  });
}
