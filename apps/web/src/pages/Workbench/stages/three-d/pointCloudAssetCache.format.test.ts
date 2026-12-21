import { describe, expect, it, vi, beforeEach } from "vitest";
import * as computeSession from "./geometry/pointCloudComputeSession";
import {
  getDecodedPointCloudFrameSync,
  loadDecodedPointCloudFrame,
  loadTimedDecodedPointCloudFrame,
} from "./pointCloudAssetCache";

describe("P1 #5a: pointCloudAssetCache forwards format and binLayout to decoder", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("decodes PLY and BIN buffers through pointCloudAssetCache without falling back to PCD", async () => {
    const plyText = [
      "ply",
      "format ascii 1.0",
      "element vertex 2",
      "property float x",
      "property float y",
      "property float z",
      "end_header",
      "1.0 2.0 3.0",
      "4.0 5.0 6.0",
    ].join("\n");
    const plyBuf = new TextEncoder().encode(plyText).buffer;

    const binBuf = new ArrayBuffer(2 * 20);
    const view = new DataView(binBuf);
    view.setFloat32(0, 1.0, true);
    view.setFloat32(4, 2.0, true);
    view.setFloat32(8, 3.0, true);
    view.setFloat32(12, 10.0, true);
    view.setFloat32(16, 0.0, true);
    view.setFloat32(20, 4.0, true);
    view.setFloat32(24, 5.0, true);
    view.setFloat32(28, 6.0, true);
    view.setFloat32(32, 20.0, true);
    view.setFloat32(36, 1.0, true);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      const data = url.includes("frame.ply") ? plyBuf.slice(0) : binBuf.slice(0);
      return new Response(data, { status: 200 });
    });
    const decodeSpy = vi.spyOn(computeSession, "decodePointCloudFrameAsync");

    const plyUrl = "https://cdn.example.invalid/frame.ply";
    const binUrl = "https://cdn.example.invalid/frame.bin";

    const plyFrame = await loadDecodedPointCloudFrame(plyUrl, "iso_8855", 500_000, {
      format: "ply",
    });
    expect(plyFrame.totalPoints).toBe(2);
    expect(decodeSpy).toHaveBeenCalledWith(
      expect.anything(),
      "iso_8855",
      500_000,
      expect.objectContaining({ format: "ply" }),
    );
    expect(getDecodedPointCloudFrameSync(plyUrl, "iso_8855", 500_000, "ply")).toBe(plyFrame);

    const binFrame = await loadTimedDecodedPointCloudFrame(binUrl, "iso_8855", 500_000, {
      format: "bin",
      binLayout: "xyzir_f32",
    });
    expect(binFrame.totalPoints).toBe(2);
    expect(binFrame.intensities).not.toBeNull();
    expect(decodeSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      "iso_8855",
      500_000,
      expect.objectContaining({ format: "bin", binLayout: "xyzir_f32" }),
    );
  });
});
