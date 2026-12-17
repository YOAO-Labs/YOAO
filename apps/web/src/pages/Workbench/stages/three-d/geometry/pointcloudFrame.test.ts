import { describe, expect, it, vi } from "vitest";

import {
  computePointCloudModeColors,
  computeQuantileRange,
  decodePointCloudFrame,
} from "./pointcloudFrame";
import {
  decodePointCloudFrameAsync,
  getPointCloudDepthSession,
  getPointCloudComputeDiagnostics,
  retainPointCloudComputeSession,
  type PointCloudWorkerFailure,
} from "./pointCloudComputeSession";
import { PcdDecodeError } from "./pcdParser";

function asciiPcd(points: Array<[number, number, number]>): ArrayBuffer {
  const text = [
    "VERSION .7",
    "FIELDS x y z",
    "SIZE 4 4 4",
    "TYPE F F F",
    "COUNT 1 1 1",
    `WIDTH ${points.length}`,
    "HEIGHT 1",
    "VIEWPOINT 0 0 0 1 0 0 0",
    `POINTS ${points.length}`,
    "DATA ascii",
    ...points.map((point) => point.join(" ")),
  ].join("\n");
  return new TextEncoder().encode(text).buffer;
}

describe("decodePointCloudFrame", () => {
  it("parses, decimates and normalizes the lidar convention outside the renderer", () => {
    const frame = decodePointCloudFrame(
      asciiPcd([
        [1, 2, 0],
        [2, 3, 1],
        [3, 4, 2],
        [4, 5, 3],
      ]),
      "y_forward",
      2,
    );

    expect(frame.totalPoints).toBe(4);
    expect(frame.renderedPoints).toBe(2);
    expect(frame.decimateStride).toBe(2);
    expect(Array.from(frame.positions)).toEqual([2, -1, 0, 4, -3, 2]);
    expect(frame.heightColors).toHaveLength(6);
    expect(frame.viewRadius).toBeGreaterThanOrEqual(5);
    expect(frame.groundZ).toBeGreaterThanOrEqual(0);
    expect(frame.zMin).toBe(0);
    expect(frame.zMax).toBe(2);
  });

  it.each([0, 20_000])(
    "keeps the legacy ASCII fallback with %i leading comment bytes",
    (length) => {
      const legacy = new TextEncoder().encode(
        `#${" ".repeat(length)}\nVERSION .7\nFIELDS x y z\nWIDTH 1\nHEIGHT 1\nDATA ascii\n1 2 3\n`,
      ).buffer;

      const frame = decodePointCloudFrame(legacy, "y_forward", 4);

      expect(Array.from(frame.positions)).toEqual([2, -1, 3]);
    },
  );

  it("shares a lane with depth work without losing the next request on cancellation", async () => {
    const workers: TestWorker[] = [];
    class TestWorker {
      onmessage?: (event: MessageEvent) => void;
      postMessage = vi.fn();
      terminate = vi.fn();
      constructor() {
        workers.push(this);
      }
    }
    vi.stubGlobal("Worker", TestWorker);
    const release = retainPointCloudComputeSession();
    try {
      const controller = new AbortController();
      const old = decodePointCloudFrameAsync(asciiPcd([[1, 2, 3]]), "y_forward", 4, {
        lane: "active",
        signal: controller.signal,
      });
      const next = getPointCloudDepthSession("active").buildDepthRasters(new Float32Array(), []);
      const prefetch = getPointCloudDepthSession("prefetch").buildDepthRasters(
        new Float32Array(),
        [],
      );
      expect(workers).toHaveLength(2);
      const [active, background] = workers;
      controller.abort();
      await expect(old).rejects.toMatchObject({ name: "AbortError" });
      expect(active.terminate).not.toHaveBeenCalled();
      const reply = (worker: TestWorker, index: number) => {
        const { reqId, kind } = worker.postMessage.mock.calls[index][0];
        worker.onmessage?.(
          new MessageEvent("message", { data: { reqId, kind, ok: true, rasters: [] } }),
        );
      };
      reply(background, 0);
      reply(active, 0);
      expect(getPointCloudComputeDiagnostics().pendingRequests).toBe(1);
      reply(active, 1);
      await expect(Promise.all([next, prefetch])).resolves.toEqual([[], []]);
    } finally {
      release();
      vi.unstubAllGlobals();
    }
    for (const worker of workers) expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it("does not retry worker PCD rejection on the main thread", async () => {
    class RejectingWorker {
      onmessage: ((event: MessageEvent<PointCloudWorkerFailure>) => void) | null = null;

      postMessage({ reqId }: { reqId: number }) {
        const data: PointCloudWorkerFailure = {
          reqId,
          ok: false,
          kind: "decode_pcd",
          error: "PCD rejected",
        };
        this.onmessage?.(new MessageEvent("message", { data }));
      }

      terminate() {}
    }
    vi.stubGlobal("Worker", RejectingWorker);
    const release = retainPointCloudComputeSession();
    try {
      await expect(
        decodePointCloudFrameAsync(asciiPcd([[1, 2, 3]]), "y_forward", 4),
      ).rejects.toBeInstanceOf(PcdDecodeError);
    } finally {
      release();
      vi.unstubAllGlobals();
    }
  });

  it("reports a decode timeout instead of retrying it on the main thread", async () => {
    const terminate = vi.fn();
    vi.useFakeTimers();
    vi.stubGlobal(
      "Worker",
      class {
        postMessage() {}
        terminate = terminate;
      },
    );
    const release = retainPointCloudComputeSession();
    try {
      const rejection = expect(
        decodePointCloudFrameAsync(asciiPcd([[1, 2, 3]]), "y_forward", 4),
      ).rejects.toThrow("pointcloud worker timeout");
      await vi.advanceTimersByTimeAsync(15_000);
      await rejection;
      expect(terminate).toHaveBeenCalledOnce();
    } finally {
      release();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("decodes on the main thread when the worker cannot start", async () => {
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          throw new Error("Worker unavailable");
        }
      },
    );
    const release = retainPointCloudComputeSession();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const frame = await decodePointCloudFrameAsync(asciiPcd([[1, 2, 3]]), "y_forward", 4);
      expect(Array.from(frame.positions)).toEqual([2, -1, 3]);
    } finally {
      warning.mockRestore();
      release();
      vi.unstubAllGlobals();
    }
  });

  it("clamps outlier spikes with P2-P98 quantiles and computes intensity/distance/native_rgb colors", () => {
    const values = new Float32Array(100);
    for (let i = 0; i < 99; i += 1) values[i] = i / 50;
    values[99] = 100;
    const range = computeQuantileRange((i) => values[i], values.length, 0, 100);
    expect(range.hi).toBeLessThan(10);

    const positions = new Float32Array([0, 0, 0, 3, 4, 1, 6, 8, 2]);
    const heightColors = new Float32Array(9).fill(0.5);
    const intensities = new Float32Array([10, 50, 200]);
    const nativeRgb = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);

    const intensityColors = computePointCloudModeColors("intensity", {
      positions,
      heightColors,
      intensities,
      nativeRgb,
    });
    expect(intensityColors).toHaveLength(9);
    expect(intensityColors![0]).not.toBe(intensityColors![6]);

    const distanceColors = computePointCloudModeColors("distance", {
      positions,
      heightColors,
      intensities: null,
      nativeRgb: null,
    });
    expect(distanceColors).toHaveLength(9);
    expect(
      computePointCloudModeColors("intensity", {
        positions,
        heightColors,
        intensities: null,
        nativeRgb: null,
      }),
    ).toBeNull();
    expect(
      computePointCloudModeColors("native_rgb", {
        positions,
        heightColors,
        intensities: null,
        nativeRgb,
      }),
    ).toBe(nativeRgb);
  });
});
