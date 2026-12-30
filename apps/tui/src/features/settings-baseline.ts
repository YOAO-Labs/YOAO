import type { RuntimeBaselineItem } from "@yoao/api-types";
import { bytes } from "./data-chain.ts";
import { check, facts, safe, type Row } from "./desk.ts";
import { label, toggle } from "./settings-values.ts";

const groups: Record<RuntimeBaselineItem["group"], string> = {
  core: "核心服务与执行链路",
  security: "加密与防护密钥就绪",
  gpu_routing: "GPU 仲裁与多实例路由",
  inference_training: "推理与训练调度",
  video: "视频底层布局与跟踪窗口",
  imaging_masks: "图像金字塔与 Mask 安全配额",
  audit_workers: "审计管道与后台心跳",
};

const kinds: Record<
  string,
  "identifier" | "configured" | "switch" | "number" | "executor" | "routing"
> = {
  app_version: "identifier",
  environment: "identifier",
  debug: "switch",
  assets_video_executor: "executor",
  assets_image_executor: "executor",
  storage_maintenance_protocol_enabled: "switch",
  turnstile_site_key_configured: "configured",
  turnstile_secret_key_configured: "configured",
  connector_encryption_key_configured: "configured",
  gpu_arbiter_mode: "routing",
  gpu_arbiter_rollout_enabled: "switch",
  gpu_arbiter_admission_timeout_seconds: "number",
  gpu_arbiter_residency_cooldown_seconds: "number",
  ml_backend_router_mode: "routing",
  ml_backend_router_health_max_age_seconds: "number",
  ml_backend_router_lease_ttl_seconds: "number",
  ml_backend_router_heartbeat_interval_seconds: "number",
  ml_backend_router_passive_failure_threshold: "number",
  ml_backend_router_eject_seconds: "number",
  ml_predict_timeout: "number",
  preannotate_gpu_queue: "identifier",
  preannotate_cpu_queue: "identifier",
  training_enabled: "switch",
  training_cpu_slots: "number",
  training_node_id: "identifier",
  video_chunk_size_frames: "number",
  video_segment_size_frames: "number",
  video_tracker_window_size_frames: "number",
  video_tracker_sam3_window_size_frames: "number",
  video_tracker_low_confidence_outside_threshold: "number",
  raster_mask_read_enabled: "switch",
  raster_mask_create_enabled: "switch",
  image_pyramid_profile_version: "identifier",
  image_pyramid_optional_pixels: "number",
  image_pyramid_required_pixels: "number",
  image_pyramid_max_pixels: "number",
  image_pyramid_max_dimension: "number",
  image_pyramid_max_tiles: "number",
  image_pyramid_job_timeout_seconds: "number",
  image_pyramid_vips_concurrency: "number",
  mask_format_max_archive_files: "number",
  mask_format_max_entry_bytes: "number",
  mask_format_temp_quota_bytes: "number",
  mask_format_max_compression_ratio: "number",
  audit_async: "switch",
  worker_heartbeat_interval_seconds: "number",
  notification_channel_sweep_interval_seconds: "number",
};

const units = [
  "秒",
  "分钟",
  "小时",
  "天",
  "个月",
  "帧",
  "块",
  "条",
  "条目",
  "片",
  "个",
  "像素",
  "px",
  "线程",
  "槽位",
  "倍",
  "次",
  "次/分钟",
  "次/滚动 24 小时",
  "文件",
  "个文件",
];

export function amount(value: number, unit?: string | null) {
  check(Number.isFinite(value));
  if (unit === "bytes") return `${bytes(value)}（${value} 字节）`;
  if (!unit) return String(value);
  return units.includes(unit) ? `${value} ${unit}` : `${value}（未知单位）`;
}

export function identifier(value: unknown) {
  return typeof value === "string" && /^[a-z0-9][\w.+-]{0,95}$/i.test(value)
    ? label(value)
    : "[已隐藏]";
}

export function explanation(text: string) {
  check(typeof text === "string");
  const clean = safe(text);
  return /[\\`$|=]|(?:^|[\s:：])\/\S|:\s*\S|\s--?\w|ak_|\b(?:authorization|cookie|password|token|secret|credential)\b/i.test(
    clean,
  )
    ? "[已隐藏]"
    : clean;
}

function baselineValue({ key, value, unit }: RuntimeBaselineItem) {
  if (value == null) return "未返回";
  switch (kinds[key]) {
    case "configured":
      return typeof value === "boolean" ? (value ? "已配置" : "未配置") : "[已隐藏]";
    case "switch":
      return typeof value === "boolean" ? toggle(value) : "[已隐藏]";
    case "number":
      return typeof value === "number" ? amount(value, unit) : "[已隐藏]";
    case "identifier":
      return identifier(value);
    case "executor":
      return value === "split" || value === "celery" ? value : "[已隐藏]";
    case "routing":
      return value === "observe" || value === "enforce" || value === "off" ? value : "[已隐藏]";
  }
}

export function baselineRows(items: RuntimeBaselineItem[]) {
  const rows: Row[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const key = item?.key;
    check(typeof key === "string" && !seen.has(key));
    if (!Object.hasOwn(kinds, key)) continue;
    seen.add(key);
    check(Object.hasOwn(groups, item.group));
    const group = groups[item.group];
    const env = key.replace(/_configured$/, "").toUpperCase();
    const name = label(item.label);
    const current = baselineValue(item);
    rows.push({
      id: `baseline:${key}`,
      values: { group, name, current, source: "部署基线" },
      facts: facts(group, {
        参数: name,
        环境变量: env,
        当前值: current,
        说明: explanation(item.description),
        来源: "部署基线，仅可通过部署配置调整",
      }),
    });
  }
  return rows;
}
