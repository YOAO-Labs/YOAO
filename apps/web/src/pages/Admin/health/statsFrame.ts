import type { CacheStats, ComputeInfo, GpuInfo, HostInfo } from "@/api/generated/types.gen";

interface Binding {
  backend_id: string;
  backend_name: string;
  project_id?: string | null;
  project_display_id?: string | null;
  project_name?: string | null;
}
interface Pool {
  current_size?: number | null;
  loaded_keys?: unknown[] | null;
  loaded_variants?: unknown[] | null;
}
export interface Report {
  backend_id: string;
  backend_name?: string | null;
  physical_key?: string | null;
  url_host?: string | null;
  node_id?: string | null;
  node_identity_conflict?: boolean;
  bindings?: readonly Binding[] | null;
  state: string;
  timestamp?: string;
  gpu_info?: Gpu | null;
  host?: HostInfo | null;
  compute?: ComputeInfo | null;
  cache?: CacheStats | null;
  model_version?: string | null;
  loaded?: boolean | null;
  last_request_age_seconds?: number | null;
  idle_unload_seconds?: number | null;
  pool?: Pool | null;
  video_pool?: Pool | null;
}
export type Gpu = GpuInfo & { total_memory_mb?: number | null };
export interface Frame {
  timestamp: string;
  backends: readonly Report[];
}
export const WINDOW_SAMPLES = 60;

function record(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
const text = (v: unknown) => typeof v === "string";
const numeric = (v: unknown) => typeof v === "number" && Number.isFinite(v);
function fields(
  o: Record<string, unknown>,
  keys: readonly string[],
  valid: (v: unknown) => boolean,
) {
  return keys.every((k) => o[k] == null || valid(o[k]));
}
function pool(v: unknown) {
  return (
    record(v) &&
    fields(v, ["current_size"], numeric) &&
    fields(v, ["loaded_variants", "loaded_keys"], Array.isArray)
  );
}
function report(v: unknown): v is Report {
  if (!record(v) || !text(v.backend_id) || !text(v.state)) return false;
  const { gpu_info: gpu, host, compute, cache, bindings } = v;
  return (
    fields(
      v,
      ["backend_name", "url_host", "physical_key", "node_id", "timestamp", "model_version"],
      text,
    ) &&
    fields(v, ["last_request_age_seconds", "idle_unload_seconds"], numeric) &&
    fields(v, ["loaded", "node_identity_conflict"], (b) => typeof b === "boolean") &&
    fields(v, ["pool", "video_pool"], pool) &&
    (gpu == null ||
      (record(gpu) &&
        fields(
          gpu,
          ["device_name", "device_uuid", "mig_uuid", "uuid_source", "physical_device_token"],
          text,
        ) &&
        fields(
          gpu,
          [
            "gpu_utilization_percent",
            "memory_used_mb",
            "memory_total_mb",
            "total_memory_mb",
            "process_memory_mb",
            "gpu_temperature_celsius",
            "gpu_power_watts",
          ],
          numeric,
        ))) &&
    (host == null ||
      (record(host) &&
        fields(host, ["container_cpu_percent", "container_memory_percent"], numeric))) &&
    (compute == null ||
      (record(compute) &&
        fields(compute, ["configured_device", "effective_device", "effective_provider"], text))) &&
    (cache == null || (record(cache) && fields(cache, ["hit_rate"], numeric))) &&
    (bindings == null ||
      (Array.isArray(bindings) &&
        bindings.every(
          (b: unknown) =>
            record(b) &&
            text(b.backend_id) &&
            text(b.backend_name) &&
            fields(b, ["project_name", "project_display_id", "project_id"], text),
        )))
  );
}

export function decodeFrame(data: string): Frame | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (
    !record(value) ||
    value.type === "ping" ||
    typeof value.timestamp !== "string" ||
    !Number.isFinite(Date.parse(value.timestamp)) ||
    !Array.isArray(value.backends) ||
    !value.backends.every(report)
  )
    return null;
  return { timestamp: value.timestamp, backends: value.backends };
}
