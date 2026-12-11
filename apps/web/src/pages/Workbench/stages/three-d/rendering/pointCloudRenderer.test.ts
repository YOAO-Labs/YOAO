import { beforeEach, describe, expect, it } from "vitest";

import {
  pointCloudRendererModeFromExperiment,
  readPointCloudWebGpuEnabled,
  UNIFIED_WEBGPU_STORAGE_KEY,
  writePointCloudWebGpuEnabled,
} from "./pointCloudRenderer";

describe("pointCloudRenderer unified WebGPU mode", () => {
  beforeEach(() => window.localStorage.clear());

  it("defaults to webgpu on a fresh browser profile", () => {
    expect(readPointCloudWebGpuEnabled()).toBe(true);
    expect(pointCloudRendererModeFromExperiment()).toBe("webgpu");
    expect(pointCloudRendererModeFromExperiment(false)).toBe("webgl2-fallback");
  });

  it("round-trips the unified WebGPU toggle for WebGL2 fallback", () => {
    writePointCloudWebGpuEnabled(false);
    expect(window.localStorage.getItem(UNIFIED_WEBGPU_STORAGE_KEY)).toBe("0");
    expect(readPointCloudWebGpuEnabled()).toBe(false);
    expect(pointCloudRendererModeFromExperiment()).toBe("webgl2-fallback");

    writePointCloudWebGpuEnabled(true);
    expect(window.localStorage.getItem(UNIFIED_WEBGPU_STORAGE_KEY)).toBe("1");
    expect(readPointCloudWebGpuEnabled()).toBe(true);
    expect(pointCloudRendererModeFromExperiment()).toBe("webgpu");
  });
});
