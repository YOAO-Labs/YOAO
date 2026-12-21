import type * as THREE from "three";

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

interface RendererFactoryOptions {
  mode: PointCloudRendererMode;
  antialias?: boolean;
  onDeviceLost?: (reason: string) => void;
}

export async function createPointCloudRenderer(
  options: RendererFactoryOptions,
): Promise<PointCloudRendererSurface> {
  const startedAt = performance.now();
  const antialias = options.antialias ?? true;
  const forceWebGL = options.mode === "webgl2-fallback";
  const THREE_GPU = await import("three/webgpu");

  const initWithFlag = async (
    forceGl: boolean,
    explicitFallbackReason: string | null,
  ): Promise<PointCloudRendererSurface> => {
    const renderer = new THREE_GPU.WebGPURenderer({
      antialias,
      alpha: false,
      forceWebGL: forceGl,
      outputBufferType: THREE_GPU.UnsignedByteType,
    });
    renderer.onDeviceLost = (info) => {
      const reason = [info.api, info.reason, info.message].filter(Boolean).join(": ");
      options.onDeviceLost?.(reason || "device-lost");
    };
    await renderer.init();
    const actualBackend: PointCloudActualBackend = (
      renderer.backend as typeof renderer.backend & { isWebGPUBackend?: boolean }
    ).isWebGPUBackend
      ? "webgpu"
      : "webgl2-fallback";
    const fallbackReason =
      explicitFallbackReason ??
      (actualBackend === "webgl2-fallback"
        ? forceGl
          ? "forced-webgl2-fallback"
          : "webgpu-adapter-unavailable"
        : null);
    return {
      renderer: renderer as unknown as PointCloudRenderer,
      status: {
        requestedMode: options.mode,
        actualBackend,
        initMs: performance.now() - startedAt,
        fallbackReason,
      },
    };
  };

  if (forceWebGL) {
    return initWithFlag(true, "forced-webgl2-fallback");
  }

  try {
    return await initWithFlag(false, null);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return initWithFlag(true, `webgpu-init-failed: ${reason}`);
  }
}

export function disposePointCloudRenderer(renderer: PointCloudRenderer): void {
  renderer.dispose();
  renderer.forceContextLoss?.();
}
