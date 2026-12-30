import type {
  GlobalBackendItem,
  GPUConfigDiagnostic,
  HealthMeta,
  ModelCapability,
  ResidencyInfo,
} from "@yoao/api-types";
import { check, facts, safe, type Row } from "./desk.ts";
import { section } from "./project-fields.ts";

export function text(value: unknown) {
  const s = safe(value);
  if (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?$/.test(s)) return s;
  if (/^(?:\s*[{[]|\/|[a-z]:[\\/]|-----BEGIN )|\S+:\S+@/i.test(s)) return "[已隐藏]";
  return s.replace(
    /\b(?:\d{1,3}\.){3}\d{1,3}\b(?::\d+)?|\[[\da-f:]+\](?::\d+)?|\b[\w.-]+:\d{2,5}\b/gi,
    "[地址已隐藏]",
  );
}

export function names(values?: string[]) {
  return values?.map(text).join("、") || "—";
}

export function modelFacts(c: ModelCapability) {
  return facts("模型能力", {
    "模型 ID": text(c.id),
    名称: text(c.display_name),
    系列: text(c.model_family),
    任务: text(c.task),
    模态: text(c.modality),
    框架: text(c.infra),
    交互式: c.is_interactive,
    默认输入: text(c.default_input_type),
    支持输入: names(c.supported_inputs),
    提示: names(c.supported_prompts),
    几何输出: names(c.supported_geometric_outputs),
    文本输出: names(c.supported_text_outputs),
    属性输出: names(c.output_attribute_types),
    追踪器: names(c.supported_trackers),
    文本驱动追踪器: names(c.text_driven_trackers),
    追踪上下文: c.tracker_context_mode,
    最大窗口帧数: c.max_window_frames,
    最大上下文帧数: c.max_context_frames,
  });
}

export function diagnostics(items: GPUConfigDiagnostic[] = []) {
  return items.flatMap((d) =>
    facts("GPU 诊断", {
      级别: d.level,
      原因码: text(d.code),
      字段: text(d.field),
      说明: text(d.message),
      "实例 ID": d.backend_id,
      "资源 ID": text(d.resource_id),
    }),
  );
}

export function capabilityRows(b: GlobalBackendItem): Row[] {
  const h = b.health_meta as HealthMeta | null;
  const c = h?.capabilities;
  if (!c)
    return [
      section(
        "capabilities",
        "能力快照",
        "尚无记录",
        facts("实例", { 最近检查: b.last_checked_at }),
      ),
    ];
  check(!c.models || Array.isArray(c.models));
  return [
    section(
      "capabilities",
      "能力快照",
      `协议 ${text(c.protocol_version)} · ${safe(c.models?.length)} 个模型`,
      facts("能力快照", {
        最近检查: b.last_checked_at,
        协议: text(c.protocol_version),
        兼容版本: names(c.compat_protocol_versions),
        任务契约修订: c.task_contract_revision,
        框架: text(c.infra),
        模型版本: text(c.model_version),
        模态: names(c.modalities),
        支持输入: names(c.supported_inputs),
        提示: names(c.supported_prompts),
        几何输出: names(c.supported_geometric_outputs),
        文本输出: names(c.supported_text_outputs),
        追踪器: names(c.supported_trackers),
        交互式: c.is_interactive,
        受管评估: c.managed_evaluation,
        声明预热能力: c.warmup_endpoint,
      }),
    ),
    ...(c.models ?? []).map((m, i) =>
      section(
        `model:${i}`,
        text(m.display_name ?? m.id),
        `${text(m.task)} · ${names(m.supported_geometric_outputs)}`,
        modelFacts(m),
      ),
    ),
  ];
}

export function resourceRows(b: GlobalBackendItem): Row[] {
  const h = b.health_meta as HealthMeta | null;
  const gpu = h?.gpu_info;
  const claim = b.gpu_config;
  const r = h?.residency as ResidencyInfo | null;
  const rows = [
    section(
      "compute",
      "实例资源",
      `显存预算 ${safe(b.vram_budget_mb)} MB · ${text(h?.compute?.effective_device)}`,
      [
        ...facts("实例配置", {
          "GPU 资源 ID": text(b.gpu_resource_id),
          "显存预算（MB）": b.vram_budget_mb,
          驱逐优先级: b.eviction_priority,
          分配状态: claim?.status,
          期望模式: claim?.desired_mode,
          生效模式: claim?.effective_mode,
          切换状态: claim?.rollout_state,
          阻塞原因: text(claim?.rollout_blocker_reason),
        }),
        ...diagnostics(claim?.diagnostics),
        ...facts("实例上次观测", {
          最近检查: b.last_checked_at,
          模型版本: text(h?.model_version),
          配置设备: text(h?.compute?.configured_device),
          实际设备: text(h?.compute?.effective_device),
          执行引擎: text(h?.compute?.effective_provider),
          支持回退到CPU: h?.compute?.cpu_fallback_supported,
          "进程显存（MB）": gpu?.process_memory_mb,
          "容器 CPU（%）": h?.host?.container_cpu_percent,
          "容器内存（%）": h?.host?.container_memory_percent,
          缓存命中率: h?.cache?.hit_rate,
          缓存命中: h?.cache?.hits,
          缓存未命中: h?.cache?.misses,
          缓存条目: h?.cache?.size,
          缓存容量: h?.cache?.capacity,
        }),
      ],
    ),
  ];
  if (gpu)
    rows.push(
      section(
        "card",
        "物理设备上次观测",
        "整卡共享，不是实例用量",
        facts("物理 GPU", {
          最近检查: b.last_checked_at,
          设备: text(gpu.device_name),
          设备序号: gpu.device_index,
          "总显存（MB）": gpu.memory_total_mb,
          "已用显存（MB）": gpu.memory_used_mb,
          "可用显存（MB）": gpu.memory_free_mb,
          "整卡利用率（%）": gpu.gpu_utilization_percent,
          "温度（°C）": gpu.gpu_temperature_celsius,
          "功率（W）": gpu.gpu_power_watts,
        }),
      ),
    );
  if (r)
    rows.push(
      section("residency", "模型驻留快照", text(r.state), [
        ...facts("上次上报，非当前状态", {
          最近检查: b.last_checked_at,
          驻留状态: text(r.state),
          "GPU 已加载": r.gpu_loaded,
          活动请求: r.active_requests,
          构建数: r.builders,
          借用数: r.borrowers,
          停流中: r.draining,
          可驱逐: r.evictable,
          生命周期模式: r.lifecycle_gate,
          代次: text(r.generation),
        }),
        ...Object.entries(r.pools ?? {}).flatMap(([key, p]) =>
          facts(`驻留池 ${text(key)}`, {
            已驻留: p.resident,
            设备: text(p.device),
            执行引擎: text(p.provider),
          }),
        ),
      ]),
    );
  return rows;
}
