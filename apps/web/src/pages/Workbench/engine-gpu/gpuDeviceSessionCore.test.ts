import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MEDIA_ENHANCE_ADVANCED,
  resolveMediaEnhanceFullParams,
} from "../stage/shared/mediaImageEnhancer";
import { WebGpuClaheSurfaceRenderer } from "./clahePipeline";
import {
  GpuDeviceSessionCore,
  extractGpuAdapterInfo,
  negotiateGpuRequiredFeatures,
  negotiateGpuRequiredLimits,
  type GpuDeviceNavigatorLike,
} from "./gpuDeviceSessionCore";
import { GpuTileAtlas } from "./tileAtlas";
import { GPU_BUFFER_USAGE, GPU_MAP_MODE, GPU_SHADER_STAGE, GPU_TEXTURE_USAGE } from "./schemas";

interface MockWorkerGpuDeviceHandle {
  readonly device: GPUDevice;
  readonly destroyMock: ReturnType<typeof vi.fn>;
  readonly copyExternalMock: ReturnType<typeof vi.fn>;
  readonly submitMock: ReturnType<typeof vi.fn>;
  readonly triggerLost: (reason?: string, message?: string) => void;
  readonly triggerUncapturedError: (message: string) => void;
}

function createWorkerMockDevice(
  features: readonly string[] = [
    "core-features-and-limits",
    "float32-filterable",
    "depth32float-stencil8",
    "depth-clip-control",
    "timestamp-query",
  ],
): MockWorkerGpuDeviceHandle {
  let resolveLost!: (info: GPUDeviceLostInfo) => void;
  const uncapturedListeners = new Set<(event: GPUUncapturedErrorEvent) => void>();
  const destroyMock = vi.fn();
  const copyExternalMock = vi.fn();
  const submitMock = vi.fn();

  const makePass = () => ({
    setPipeline: vi.fn(),
    setBindGroup: vi.fn(),
    draw: vi.fn(),
    dispatchWorkgroups: vi.fn(),
    end: vi.fn(),
  });

  const device = {
    features: new Set(features),
    limits: {
      maxTextureDimension2D: 8192,
      maxTextureArrayLayers: 256,
      maxStorageBufferBindingSize: 512 * 1024 * 1024,
      maxBufferSize: 1024 * 1024 * 1024,
    },
    lost: new Promise<GPUDeviceLostInfo>((resolve) => {
      resolveLost = resolve;
    }),
    addEventListener: vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
      if (type === "uncapturederror" && typeof listener === "function") {
        uncapturedListeners.add(listener as (event: GPUUncapturedErrorEvent) => void);
      }
    }),
    removeEventListener: vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
      if (type === "uncapturederror" && typeof listener === "function") {
        uncapturedListeners.delete(listener as (event: GPUUncapturedErrorEvent) => void);
      }
    }),
    destroy: destroyMock,
    createShaderModule: vi.fn(() => ({})),
    createBindGroupLayout: vi.fn(() => ({})),
    createPipelineLayout: vi.fn(() => ({})),
    createRenderPipeline: vi.fn(() => ({})),
    createComputePipeline: vi.fn(() => ({})),
    createBindGroup: vi.fn(() => ({})),
    createSampler: vi.fn(() => ({})),
    createBuffer: vi.fn((desc: GPUBufferDescriptor) => ({
      size: desc.size,
      usage: desc.usage,
      destroy: vi.fn(),
      mapAsync: vi.fn(async () => undefined),
      getMappedRange: vi.fn(() => new ArrayBuffer(desc.size)),
      unmap: vi.fn(),
    })),
    createTexture: vi.fn((desc: GPUTextureDescriptor) => ({
      usage: desc.usage,
      createView: vi.fn(() => ({})),
      destroy: vi.fn(),
    })),
    createCommandEncoder: vi.fn(() => ({
      beginRenderPass: vi.fn(() => makePass()),
      beginComputePass: vi.fn(() => makePass()),
      copyTextureToBuffer: vi.fn(),
      finish: vi.fn(() => ({})),
    })),
    importExternalTexture: vi.fn(() => ({})),
    queue: {
      copyExternalImageToTexture: copyExternalMock,
      writeBuffer: vi.fn(),
      submit: submitMock,
      onSubmittedWorkDone: vi.fn(async () => undefined),
    },
  } as unknown as GPUDevice;

  return {
    device,
    destroyMock,
    copyExternalMock,
    submitMock,
    triggerLost: (reason = "unknown", message = "worker-loss") => {
      resolveLost({ reason, message } as GPUDeviceLostInfo);
    },
    triggerUncapturedError: (message: string) => {
      const event = { error: { message } } as unknown as GPUUncapturedErrorEvent;
      for (const listener of [...uncapturedListeners]) listener(event);
    },
  };
}

function withWorkerGlobalsOnly<T>(fn: () => Promise<T> | T): Promise<T> {
  vi.stubGlobal("window", undefined);
  vi.stubGlobal("document", undefined);
  vi.stubGlobal("localStorage", undefined);
  vi.stubGlobal("HTMLCanvasElement", undefined);
  vi.stubGlobal("HTMLImageElement", undefined);
  vi.stubGlobal("HTMLVideoElement", undefined);

  class WorkerOffscreenCanvas {
    width: number;
    height: number;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
    }
    getContext(kind: string) {
      if (kind !== "webgpu") return null;
      return {
        configure: vi.fn(),
        unconfigure: vi.fn(),
        getCurrentTexture: vi.fn(() => ({ createView: vi.fn(() => ({})) })),
      };
    }
  }

  class WorkerImageBitmap {
    width: number;
    height: number;
    closed = false;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
    }
    close() {
      this.closed = true;
    }
  }

  class WorkerVideoFrame {
    displayWidth: number;
    displayHeight: number;
    codedWidth: number;
    codedHeight: number;
    closed = false;
    constructor(width: number, height: number) {
      this.displayWidth = width;
      this.displayHeight = height;
      this.codedWidth = width;
      this.codedHeight = height;
    }
    close() {
      this.closed = true;
    }
  }

  vi.stubGlobal("OffscreenCanvas", WorkerOffscreenCanvas);
  vi.stubGlobal("ImageBitmap", WorkerImageBitmap);
  vi.stubGlobal("VideoFrame", WorkerVideoFrame);
  vi.stubGlobal("GPUBufferUsage", GPU_BUFFER_USAGE);
  vi.stubGlobal("GPUTextureUsage", GPU_TEXTURE_USAGE);
  vi.stubGlobal("GPUShaderStage", GPU_SHADER_STAGE);
  vi.stubGlobal("GPUMapMode", GPU_MAP_MODE);

  return Promise.resolve().then(fn);
}

describe("GpuDeviceSessionCore DOM-free Worker lifecycle and accounting", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("negotiates adapter features and clamped limits and rejects software adapters with DOM globals absent", async () => {
    await withWorkerGlobalsOnly(async () => {
      expect(typeof window).toBe("undefined");
      expect(typeof document).toBe("undefined");
      expect(typeof localStorage).toBe("undefined");

      const swAdapter = {
        info: {
          vendor: "google",
          architecture: "swiftshader",
          device: "swiftshader",
          description: "Google SwiftShader",
          isFallbackAdapter: true,
        },
        features: new Set(["core-features-and-limits"]),
        requestDevice: vi.fn(),
      } as unknown as GPUAdapter;

      const swCore = new GpuDeviceSessionCore({
        gpu: { requestAdapter: vi.fn(async () => swAdapter) },
      });
      const swResult = await swCore.acquireStandaloneSession();
      expect(swResult).toEqual({
        kind: "unavailable",
        reason: "webgpu-software-adapter",
        rejectedSoftwareAdapter: true,
      });
      expect(swAdapter.requestDevice).not.toHaveBeenCalled();

      const deviceHandle = createWorkerMockDevice();
      const descriptors: GPUDeviceDescriptor[] = [];
      const hwAdapter = {
        info: {
          vendor: "nvidia",
          architecture: "ampere",
          device: "rtx-3090",
          description: "NVIDIA RTX 3090",
          isFallbackAdapter: false,
        },
        features: new Set([
          "core-features-and-limits",
          "float32-filterable",
          "depth32float-stencil8",
          "depth-clip-control",
          "timestamp-query",
        ]),
        limits: {
          maxBufferSize: 512 * 1024 * 1024,
          maxStorageBufferBindingSize: 1024 * 1024 * 1024,
          maxTextureDimension2D: 32_768,
          maxTextureArrayLayers: 1024,
          maxComputeWorkgroupsPerDimension: 65_535,
        },
        requestDevice: vi.fn(async (descriptor?: GPUDeviceDescriptor) => {
          descriptors.push(descriptor ?? {});
          return deviceHandle.device;
        }),
      } as unknown as GPUAdapter;

      expect(extractGpuAdapterInfo(hwAdapter).vendor).toBe("nvidia");
      expect(negotiateGpuRequiredFeatures(hwAdapter)).toEqual([
        "core-features-and-limits",
        "float32-filterable",
        "depth32float-stencil8",
        "depth-clip-control",
        "timestamp-query",
      ]);
      expect(negotiateGpuRequiredLimits(hwAdapter)).toEqual({
        maxBufferSize: 512 * 1024 * 1024,
        maxStorageBufferBindingSize: 512 * 1024 * 1024,
        maxTextureDimension2D: 16_384,
        maxTextureArrayLayers: 256,
        maxComputeWorkgroupsPerDimension: 65_535,
      });

      const gpu: GpuDeviceNavigatorLike = {
        requestAdapter: vi.fn(async () => hwAdapter),
        getPreferredCanvasFormat: () => "bgra8unorm",
      };
      const onDeviceLost = vi.fn();
      const hwCore = new GpuDeviceSessionCore({ gpu, onDeviceLost });
      const acquired = await hwCore.acquireStandaloneSession();
      expect(acquired.kind).toBe("ready");
      if (acquired.kind !== "ready") return;
      expect(acquired.session.preferredFormat).toBe("bgra8unorm");
      expect(acquired.session.hasCoreFeaturesAndLimits).toBe(true);
      expect(acquired.session.hasTimestampQuery).toBe(true);
      expect(descriptors[0]?.requiredLimits?.maxStorageBufferBindingSize).toBe(512 * 1024 * 1024);

      const buf = hwCore.registerBuffers("media", "2d-media", acquired.session.generation);
      buf.sync({ kind: "media", bytes: 4 * 1024 * 1024 });
      expect(hwCore.getAccountingSnapshot("2d-media", acquired.session.generation)).toMatchObject({
        bufferBytes: 4 * 1024 * 1024,
        allocatedVramBytes: 4 * 1024 * 1024,
        retiredDomainBufferBytes: 0,
      });

      deviceHandle.triggerUncapturedError("validation-fault");
      expect(onDeviceLost).toHaveBeenCalledWith({
        generation: acquired.session.generation,
        reason: "webgpu-uncaptured-error: validation-fault",
        destroyDevice: true,
      });
      expect(deviceHandle.destroyMock).toHaveBeenCalledTimes(1);
      expect(hwCore.getActiveStandaloneSession()).toBeNull();
      expect(hwCore.allocatedBufferBytes).toBe(0);

      hwCore.dispose();
    });
  });

  it("destroys a late-resolving device when aborted mid-init", async () => {
    await withWorkerGlobalsOnly(async () => {
      let resolveDevice!: (d: GPUDevice) => void;
      const late = createWorkerMockDevice();
      const adapter = {
        info: { vendor: "nvidia", architecture: "ampere", isFallbackAdapter: false },
        features: new Set(["core-features-and-limits"]),
        requestDevice: vi.fn(
          () =>
            new Promise<GPUDevice>((resolve) => {
              resolveDevice = resolve;
            }),
        ),
      } as unknown as GPUAdapter;
      const core = new GpuDeviceSessionCore({
        gpu: { requestAdapter: vi.fn(async () => adapter) },
      });
      const controller = new AbortController();
      const pending = core.requestReadySession({
        generation: 1,
        signal: controller.signal,
      });
      await Promise.resolve();
      controller.abort("switched");
      resolveDevice(late.device);
      const outcome = await pending;
      expect(outcome).toEqual({ kind: "aborted" });
      expect(late.destroyMock).toHaveBeenCalledTimes(1);
      core.dispose();
    });
  });

  it("runs WebGpuClaheSurfaceRenderer and GpuTileAtlas cleanly in Worker scope with OffscreenCanvas, ImageBitmap, and VideoFrame", async () => {
    await withWorkerGlobalsOnly(async () => {
      expect(typeof HTMLCanvasElement).toBe("undefined");
      expect(typeof HTMLImageElement).toBe("undefined");
      expect(typeof HTMLVideoElement).toBe("undefined");

      const deviceHandle = createWorkerMockDevice();
      const adapter = {
        info: { vendor: "nvidia", architecture: "ampere", isFallbackAdapter: false },
        features: new Set(["core-features-and-limits", "timestamp-query"]),
        requestDevice: vi.fn(async () => deviceHandle.device),
      } as unknown as GPUAdapter;
      const core = new GpuDeviceSessionCore({
        gpu: {
          requestAdapter: vi.fn(async () => adapter),
          getPreferredCanvasFormat: () => "rgba8unorm",
        },
      });
      const acquired = await core.acquireStandaloneSession();
      expect(acquired.kind).toBe("ready");
      if (acquired.kind !== "ready") return;

      const sealedCanvas = Object.seal(new OffscreenCanvas(320, 240));
      const renderer = new WebGpuClaheSurfaceRenderer(core, acquired.session, sealedCanvas);

      const WorkerImageBitmapCtor = globalThis.ImageBitmap as unknown as new (
        w: number,
        h: number,
      ) => ImageBitmap;
      const WorkerVideoFrameCtor = globalThis.VideoFrame as unknown as new (
        w: number,
        h: number,
      ) => VideoFrame & { closed: boolean };

      const baseBitmap = new WorkerImageBitmapCtor(512, 256);
      const tileBitmap = new WorkerImageBitmapCtor(256, 256);
      const tileOffscreen = new OffscreenCanvas(256, 256);
      const enhance = resolveMediaEnhanceFullParams("", DEFAULT_MEDIA_ENHANCE_ADVANCED);

      const bitmapOk = renderer.renderFrame({
        sourceIdentity: "worker-img-1",
        viewport: { canvasWidth: 320, canvasHeight: 240, dpr: 1, panX: 0, panY: 0, scale: 0.5 },
        baseImage: baseBitmap,
        imageWidth: 512,
        imageHeight: 256,
        tiles: [
          {
            key: "0/0/0",
            image: tileBitmap,
            decodedWidth: 256,
            decodedHeight: 256,
            crop: { x: 0, y: 0, width: 256, height: 256 },
            world: { x: 0, y: 0, width: 256, height: 256 },
          },
          {
            key: "0/1/0",
            image: tileOffscreen,
            decodedWidth: 256,
            decodedHeight: 256,
            crop: { x: 0, y: 0, width: 256, height: 256 },
            world: { x: 256, y: 0, width: 256, height: 256 },
          },
        ],
        smoothing: true,
        enhanceParams: enhance,
      });
      expect(bitmapOk).toBe(true);
      expect(deviceHandle.copyExternalMock).toHaveBeenCalledTimes(3);

      const baseVideoFrame = new WorkerVideoFrameCtor(640, 360);
      const vfBaseOk = renderer.renderFrame({
        sourceIdentity: "worker-vf-base",
        viewport: { canvasWidth: 320, canvasHeight: 240, dpr: 1, panX: 0, panY: 0, scale: 0.5 },
        baseImage: baseVideoFrame,
        imageWidth: 640,
        imageHeight: 360,
        tiles: [],
        smoothing: true,
        enhanceParams: enhance,
      });
      expect(vfBaseOk).toBe(true);

      const externalVideoFrame = new WorkerVideoFrameCtor(640, 360);
      const vfExternalOk = renderer.renderFrame({
        sourceIdentity: "worker-vf-ext",
        viewport: { canvasWidth: 320, canvasHeight: 240, dpr: 1, panX: 0, panY: 0, scale: 0.5 },
        baseImage: null,
        externalVideo: {
          source: externalVideoFrame,
          width: 640,
          height: 360,
          frameToken: "vf-1",
          closeSourceAfterSubmit: true,
          retainFrame: true,
        },
        imageWidth: 640,
        imageHeight: 360,
        tiles: [],
        smoothing: true,
        enhanceParams: enhance,
      });
      expect(vfExternalOk).toBe(true);
      expect(externalVideoFrame.closed).toBe(true);
      expect(renderer.hasRetainedExternalVideoFrame("worker-vf-ext", "vf-1", 640, 360)).toBe(true);

      const atlas = new GpuTileAtlas({ device: acquired.session.device, initialSlotSize: 256 });
      atlas.beginFrame();
      const layer = atlas.ensureTileLayer("worker-atlas", {
        key: "0/0/0",
        image: tileBitmap,
        decodedWidth: 256,
        decodedHeight: 256,
        crop: { x: 0, y: 0, width: 256, height: 256 },
        world: { x: 0, y: 0, width: 256, height: 256 },
      });
      expect(layer).toBe(0);
      atlas.dispose();
      expect(atlas.allocatedBytes).toBe(0);

      renderer.dispose();
      expect(core.getAccountingSnapshot("2d-media", acquired.session.generation)).toMatchObject({
        allocatedVramBytes: 0,
        renderedFrames: 3,
        ingestedVideoFrames: 1,
        closedVideoFrames: 1,
      });

      core.dispose();
      expect(deviceHandle.destroyMock).toHaveBeenCalledTimes(1);
    });
  });
});
