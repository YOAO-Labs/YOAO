import type * as THREE from "three";

import {
  getWorkbenchGpuRuntime,
  type WorkbenchGpuReadySession,
  type WorkbenchGpuRuntime,
} from "../../../engine-gpu/runtime";
import type { PointCloudRendererMode } from "../pointCloudExperiment";

export {
  pointCloudRendererModeFromExperiment,
  readPointCloudWebGpuEnabled,
  UNIFIED_WEBGPU_STORAGE_KEY,
  writePointCloudWebGpuEnabled,
} from "../pointCloudExperiment";
export type { PointCloudRendererMode } from "../pointCloudExperiment";
export type PointCloudActualBackend = "webgpu" | "webgl2-fallback";

export interface PointCloudRendererStatus {
  requestedMode: PointCloudRendererMode;
  actualBackend: PointCloudActualBackend;
  initMs: number;
  fallbackReason: string | null;
  sessionGeneration?: number;
  sharedDevice?: boolean;
  msaaSamples?: number;
}

export interface PointCloudRenderer {
  readonly domElement: HTMLCanvasElement;
  autoClear: boolean;
  getPixelRatio?(): number;
  setPixelRatio(value: number): void;
  setSize(width: number, height: number, updateStyle?: boolean): void;
  setClearColor(color: THREE.ColorRepresentation, alpha?: number): void;
  setScissorTest(enabled: boolean): void;
  setScissor(x: number, y: number, width: number, height: number): void;
  setViewport(x: number, y: number, width: number, height: number): void;
  getRenderTarget?(): THREE.RenderTarget | null;
  setRenderTarget?(renderTarget: THREE.RenderTarget | null): void;
  readRenderTargetPixelsAsync?(
    renderTarget: THREE.RenderTarget,
    x: number,
    y: number,
    width: number,
    height: number,
  ): Promise<ArrayBufferView>;
  clearDepth(): void;
  clear(color?: boolean, depth?: boolean, stencil?: boolean): void;
  compileAsync(scene: THREE.Object3D, camera: THREE.Camera): Promise<unknown>;
  render(scene: THREE.Object3D, camera: THREE.Camera): void;
  dispose(): void;
  forceContextLoss?: () => void;
}

export interface PointCloudRendererSurface {
  renderer: PointCloudRenderer;
  status: PointCloudRendererStatus;
}

export interface RendererFactoryOptions {
  mode: PointCloudRendererMode;
  antialias?: boolean;
  onDeviceLost?: (reason: string) => void;
  runtime?: WorkbenchGpuRuntime;
}

type UncapturedErrorHandler = (this: GPUDevice, ev: GPUUncapturedErrorEvent) => unknown;

interface DeviceErrorChain {
  baseHandler: UncapturedErrorHandler | null;
  readonly handlers: Set<UncapturedErrorHandler>;
  readonly dispatcher: UncapturedErrorHandler;
}

interface RendererLifecycleRegistration {
  readonly usesSharedWebGpuDevice: boolean;
  readonly cleanup: () => void;
}

const sharedDeviceErrorChains = new WeakMap<GPUDevice, DeviceErrorChain>();
const rendererRegistrations = new WeakMap<PointCloudRenderer, RendererLifecycleRegistration>();

function getOrCreateDeviceErrorChain(device: GPUDevice): DeviceErrorChain {
  const existing = sharedDeviceErrorChains.get(device);
  if (existing) {
    const current = device.onuncapturederror as UncapturedErrorHandler | null;
    if (current && current !== existing.dispatcher) {
      existing.baseHandler = current;
    }
    return existing;
  }
  const baseHandler = (device.onuncapturederror as UncapturedErrorHandler | null) ?? null;
  const handlers = new Set<UncapturedErrorHandler>();
  const dispatcher: UncapturedErrorHandler = function (this: GPUDevice, event) {
    chain.baseHandler?.call(this, event);
    for (const handler of [...handlers]) {
      handler.call(this, event);
    }
  };
  const chain: DeviceErrorChain = { baseHandler, handlers, dispatcher };
  sharedDeviceErrorChains.set(device, chain);
  return chain;
}

function attachSharedDeviceErrorChain(device: GPUDevice): () => () => void {
  const chain = getOrCreateDeviceErrorChain(device);
  device.onuncapturederror = chain.dispatcher;
  return () => {
    const assigned = device.onuncapturederror as UncapturedErrorHandler | null;
    let rendererHandler: UncapturedErrorHandler | null = null;
    if (assigned && assigned !== chain.dispatcher) {
      rendererHandler = assigned;
      chain.handlers.add(rendererHandler);
    }
    device.onuncapturederror = chain.dispatcher;
    return () => {
      if (rendererHandler) {
        chain.handlers.delete(rendererHandler);
      }
      if (chain.handlers.size === 0 && device.onuncapturederror === chain.dispatcher) {
        device.onuncapturederror = chain.baseHandler;
      }
    };
  };
}

function readRendererMsaaSamples(renderer: unknown): number {
  const samples = (renderer as { _samples?: unknown })._samples;
  return typeof samples === "number" && Number.isFinite(samples) ? samples : 0;
}

export async function createPointCloudRenderer(
  options: RendererFactoryOptions,
): Promise<PointCloudRendererSurface> {
  const startedAt = performance.now();
  const antialias = options.antialias ?? true;
  const forceWebGL = options.mode === "webgl2-fallback";
  const runtime = options.runtime ?? getWorkbenchGpuRuntime();
  const THREE_GPU = await import("three/webgpu");

  const initWebGlFallback = async (
    explicitFallbackReason: string,
  ): Promise<PointCloudRendererSurface> => {
    const renderer = new THREE_GPU.WebGPURenderer({
      antialias,
      alpha: false,
      forceWebGL: true,
      outputBufferType: THREE_GPU.UnsignedByteType,
    });
    renderer.onDeviceLost = (info) => {
      const reason = [info.api, info.reason, info.message].filter(Boolean).join(": ");
      options.onDeviceLost?.(reason || "device-lost");
    };
    await renderer.init();
    const wrapped = renderer as unknown as PointCloudRenderer;
    rendererRegistrations.set(wrapped, {
      usesSharedWebGpuDevice: false,
      cleanup: () => undefined,
    });
    return {
      renderer: wrapped,
      status: {
        requestedMode: options.mode,
        actualBackend: "webgl2-fallback",
        initMs: performance.now() - startedAt,
        fallbackReason: explicitFallbackReason,
        sharedDevice: false,
        msaaSamples: readRendererMsaaSamples(renderer),
      },
    };
  };

  if (forceWebGL) {
    return initWebGlFallback("forced-webgl2-fallback");
  }

  let session: WorkbenchGpuReadySession | null = null;
  try {
    session = await runtime.acquireSession({ domain: "3d-multimodal" });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return initWebGlFallback(`webgpu-init-failed: ${reason}`);
  }

  if (!session) {
    const circuit = runtime.getCircuitState();
    const reason =
      circuit.reason ?? runtime.getStatus(true).fallbackReason ?? "webgpu-adapter-unavailable";
    return initWebGlFallback(reason);
  }

  const finalizeErrorChain = attachSharedDeviceErrorChain(session.device);
  let cleanupErrorChain: (() => void) | null = null;

  try {
    const renderer = new THREE_GPU.WebGPURenderer({
      device: session.device,
      antialias,
      alpha: false,
      forceWebGL: false,
      outputBufferType: THREE_GPU.UnsignedByteType,
    });
    const sessionGeneration = session.generation;
    renderer.onDeviceLost = (info) => {
      const reason = [info.api, info.reason, info.message].filter(Boolean).join(": ");
      const normalized = reason || "device-lost";
      runtime.reportDeviceLoss(sessionGeneration, normalized);
      options.onDeviceLost?.(normalized);
    };
    await renderer.init();
    cleanupErrorChain = finalizeErrorChain();

    const actualBackend: PointCloudActualBackend = (
      renderer.backend as typeof renderer.backend & { isWebGPUBackend?: boolean }
    ).isWebGPUBackend
      ? "webgpu"
      : "webgl2-fallback";

    if (actualBackend === "webgpu" && !runtime.isCurrentSession(session)) {
      cleanupErrorChain();
      renderer.dispose();
      const circuit = runtime.getCircuitState();
      return initWebGlFallback(circuit.reason ?? "webgpu-session-superseded");
    }

    const wrapped = renderer as unknown as PointCloudRenderer;
    const usesSharedWebGpuDevice = actualBackend === "webgpu";
    rendererRegistrations.set(wrapped, {
      usesSharedWebGpuDevice,
      cleanup: cleanupErrorChain,
    });
    return {
      renderer: wrapped,
      status: {
        requestedMode: options.mode,
        actualBackend,
        initMs: performance.now() - startedAt,
        fallbackReason: actualBackend === "webgl2-fallback" ? "webgpu-adapter-unavailable" : null,
        sessionGeneration: usesSharedWebGpuDevice ? session.generation : undefined,
        sharedDevice: usesSharedWebGpuDevice,
        msaaSamples: readRendererMsaaSamples(renderer),
      },
    };
  } catch (error) {
    if (!cleanupErrorChain) {
      cleanupErrorChain = finalizeErrorChain();
    }
    cleanupErrorChain();
    const reason = error instanceof Error ? error.message : String(error);
    return initWebGlFallback(`webgpu-init-failed: ${reason}`);
  }
}

export function disposePointCloudRenderer(renderer: PointCloudRenderer): void {
  const registration = rendererRegistrations.get(renderer);
  rendererRegistrations.delete(renderer);
  registration?.cleanup();
  renderer.dispose();
  if (!registration?.usesSharedWebGpuDevice) {
    renderer.forceContextLoss?.();
  }
}
