import * as THREE from "three";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  PointCloudActualBackend,
  PointCloudRendererSurface,
} from "./rendering/pointCloudRenderer";

const mockCreatePointCloudRenderer = vi.fn<() => Promise<PointCloudRendererSurface>>();
const mockLoadTimedDecodedPointCloudFrame = vi.fn();

vi.mock("./rendering/pointCloudRenderer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./rendering/pointCloudRenderer")>();
  return {
    ...actual,
    createPointCloudRenderer: (...args: unknown[]) => mockCreatePointCloudRenderer(...(args as [])),
  };
});

vi.mock("./pointCloudAssetCache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pointCloudAssetCache")>();
  return {
    ...actual,
    loadTimedDecodedPointCloudFrame: (...args: unknown[]) =>
      mockLoadTimedDecodedPointCloudFrame(...args),
  };
});

import { PointCloudScene } from "./PointCloudScene";

function makeStubSurface(actualBackend: PointCloudActualBackend): PointCloudRendererSurface {
  const canvas = document.createElement("canvas");
  return {
    renderer: {
      domElement: canvas,
      autoClear: false,
      setPixelRatio: vi.fn(),
      setSize: vi.fn(),
      setClearColor: vi.fn(),
      setScissorTest: vi.fn(),
      setScissor: vi.fn(),
      setViewport: vi.fn(),
      clearDepth: vi.fn(),
      clear: vi.fn(),
      compileAsync: vi.fn(async () => undefined),
      render: vi.fn(),
      dispose: vi.fn(),
    },
    status: {
      requestedMode: actualBackend,
      actualBackend,
      initMs: 1,
      fallbackReason: actualBackend === "webgl2-fallback" ? "webgpu-adapter-unavailable" : null,
    },
  };
}

describe("PointCloudScene backend layer initialization", () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    mockLoadTimedDecodedPointCloudFrame.mockResolvedValue({
      positions: new Float32Array([0, 0, 0, 1, 2, 3, -1, 0.5, 2]),
      heightColors: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]),
      totalPoints: 3,
      renderedPoints: 3,
      decimateStride: 1,
      minZ: 0,
      maxZ: 3,
      viewCenter: [0, 0, 0],
      viewRadius: 5,
      groundZ: 0,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    mockCreatePointCloudRenderer.mockReset();
    mockLoadTimedDecodedPointCloudFrame.mockReset();
  });

  it("initializes the WebGPU node layer factory for webgl2-fallback and loads points + neighbors", async () => {
    mockCreatePointCloudRenderer.mockResolvedValue(makeStubSurface("webgl2-fallback"));
    const container = document.createElement("div");
    Object.defineProperty(container, "clientWidth", { value: 800 });
    Object.defineProperty(container, "clientHeight", { value: 600 });

    const scene = await PointCloudScene.create(container, { rendererMode: "webgpu" });
    try {
      const stats = await scene.loadPcd("mock://frame.pcd");
      expect(stats.renderedPoints).toBe(3);
      expect(() =>
        scene.setNeighborPoints([
          {
            positions: new Float32Array([0.5, 0.5, 0.5]),
            matrix: new THREE.Matrix4(),
            dir: "past",
            distance: 1,
          },
        ]),
      ).not.toThrow();
    } finally {
      scene.dispose();
    }
  });

  it("discards a fit when the fitted point cloud is cleared", async () => {
    mockCreatePointCloudRenderer.mockResolvedValue(makeStubSurface("webgl2-fallback"));
    const scene = await PointCloudScene.create(document.createElement("div"), {
      rendererMode: "webgpu",
    });
    try {
      await scene.loadPcd("mock://frame.pcd");
      const box = { center: [0, 0, 0], size: [10, 10, 10], rotation: [0, 0, 0] } as const;
      await expect(
        scene.fitCuboidLimitsAsync(box, "size", { minWorldZ: -10 }),
      ).resolves.toMatchObject({
        psr: { center: [0, 1, 1.5], size: [2.1, 2.1, 3.1] },
      });

      const pending = scene.fitCuboidLimitsAsync(box, "size", { minWorldZ: -10 });
      scene.clearPointCloud();
      await expect(pending).resolves.toBeNull();
    } finally {
      scene.dispose();
    }
  });

  it("aborts stale create calls without clobbering an active container scene", async () => {
    let resolveStale!: (surface: PointCloudRendererSurface) => void;
    const staleSurface = makeStubSurface("webgpu");
    const activeSurface = makeStubSurface("webgpu");
    mockCreatePointCloudRenderer
      .mockImplementationOnce(
        () =>
          new Promise<PointCloudRendererSurface>((resolve) => {
            resolveStale = resolve;
          }),
      )
      .mockResolvedValueOnce(activeSurface);

    const container = document.createElement("div") as HTMLDivElement & {
      __pointCloudScene?: PointCloudScene;
    };
    Object.defineProperty(container, "clientWidth", { value: 800 });
    Object.defineProperty(container, "clientHeight", { value: 600 });

    const staleController = new AbortController();
    const stalePromise = PointCloudScene.create(container, {
      rendererMode: "webgpu",
      signal: staleController.signal,
    });
    staleController.abort();

    const activeScene = await PointCloudScene.create(container, { rendererMode: "webgpu" });
    try {
      resolveStale(staleSurface);
      await expect(stalePromise).rejects.toMatchObject({ name: "AbortError" });
      expect(staleSurface.renderer.dispose).toHaveBeenCalledTimes(1);
      expect(container.__pointCloudScene).toBe(activeScene);
      expect(container.dataset.pointcloudRendererCount).toBe("1");
    } finally {
      activeScene.dispose();
    }
  });
});
