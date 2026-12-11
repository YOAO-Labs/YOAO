import {
  readUnifiedWebGpuExperiment,
  UNIFIED_WEBGPU_STORAGE_KEY,
  writeUnifiedWebGpuExperiment,
} from "../../engine-gpu/unifiedGpuExperiment";

export { UNIFIED_WEBGPU_STORAGE_KEY };

export type PointCloudRendererMode = "webgpu" | "webgl2-fallback";

export function readPointCloudWebGpuEnabled(): boolean {
  return readUnifiedWebGpuExperiment();
}

export function writePointCloudWebGpuEnabled(value: boolean): void {
  writeUnifiedWebGpuExperiment(value);
}

export function pointCloudRendererModeFromExperiment(
  enabled = readUnifiedWebGpuExperiment(),
): PointCloudRendererMode {
  return enabled ? "webgpu" : "webgl2-fallback";
}
