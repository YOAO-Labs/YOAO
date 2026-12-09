import { beforeEach, describe, expect, it } from "vitest";

import {
  POINT_CLOUD_WEBGPU_STORAGE_KEY,
  pointCloudRendererModeFromExperiment,
  readPointCloudWebGpuExperiment,
  usesWebGpuNodePipeline,
  writePointCloudWebGpuExperiment,
} from "./pointCloudRenderer";

describe("usesWebGpuNodePipeline", () => {
  it("enables the node layer for both webgpu and webgl2-fallback backends", () => {
    expect(usesWebGpuNodePipeline("webgpu")).toBe(true);
    expect(usesWebGpuNodePipeline("webgl2-fallback")).toBe(true);
    expect(usesWebGpuNodePipeline("legacy-webgl2")).toBe(false);
  });
});

describe("pointCloudRenderer experiment flag", () => {
  beforeEach(() => window.localStorage.clear());

  it("defaults to legacy", () => {
    expect(readPointCloudWebGpuExperiment()).toBe(false);
    expect(pointCloudRendererModeFromExperiment(false)).toBe("legacy");
  });

  it("round-trips the local experimental flag", () => {
    writePointCloudWebGpuExperiment(true);
    expect(window.localStorage.getItem(POINT_CLOUD_WEBGPU_STORAGE_KEY)).toBe("1");
    expect(readPointCloudWebGpuExperiment()).toBe(true);
    expect(pointCloudRendererModeFromExperiment(true)).toBe("webgpu-experimental");

    writePointCloudWebGpuExperiment(false);
    expect(readPointCloudWebGpuExperiment()).toBe(false);
  });
});
