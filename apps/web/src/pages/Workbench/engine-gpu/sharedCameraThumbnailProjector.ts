import type { SensorCalibration } from "@/types";
import type { LiveDraftPsr } from "../stages/three-d/liveDraftPsrStore";
import type { SceneBox } from "../stages/three-d/PointCloudScene";
import {
  Camera3DProjectionGpuPass,
  type CameraDistortionParams,
} from "./Camera3DProjectionGpuPass";
import {
  getWorkbenchGpuRuntime,
  type WorkbenchGpuReadySession,
  type WorkbenchGpuRuntime,
} from "./runtime";
import { isSoftwareAdapter, type GpuSurfaceCanvas, type GpuViewportTransform } from "./schemas";
import type { SharedPointPositionSnapshot } from "./sharedPointPositionBuffer";

const DEFAULT_MAX_CAMERAS_PER_TICK = 12;

export interface SharedCameraThumbnailProjectionRequest {
  readonly targetCanvas: HTMLCanvasElement;
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly dpr: number;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly calibration: SensorCalibration;
  readonly distortion?: CameraDistortionParams | null;
  readonly boxes: readonly SceneBox[];
  readonly highlightedIds: ReadonlySet<string>;
  readonly showBoxes: boolean;
  readonly liveDraft?: LiveDraftPsr | null;
  readonly sharedPointSnapshot: SharedPointPositionSnapshot | null;
  readonly pointDensity: number;
  readonly pointSizeCssPx?: number;
  readonly onAfterBlit?: (ctx: CanvasRenderingContext2D, cssW: number, cssH: number) => void;
}

export interface SharedCameraThumbnailProjectorStats {
  readonly active: boolean;
  readonly sharedSurfaceCount: number;
  readonly sessionGeneration: number | null;
  readonly projectedCount: number;
  readonly batchFlushCount: number;
  readonly queuedCount: number;
  readonly ownedVramBytes: number;
}

export interface SharedCameraThumbnailProjectorOptions {
  readonly runtime?: WorkbenchGpuRuntime;
  readonly maxCamerasPerTick?: number;
  readonly createOffscreenSurface?: () => GpuSurfaceCanvas | null;
}

function createDefaultOffscreenSurface(): GpuSurfaceCanvas | null {
  if (typeof globalThis.OffscreenCanvas === "function") {
    return new globalThis.OffscreenCanvas(1, 1);
  }
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    return document.createElement("canvas");
  }
  return null;
}

export class SharedCameraThumbnailProjector {
  private readonly runtime: WorkbenchGpuRuntime;
  private readonly maxCamerasPerTick: number;
  private readonly createOffscreenSurface: () => GpuSurfaceCanvas | null;

  private session: WorkbenchGpuReadySession | null = null;
  private surface: GpuSurfaceCanvas | null = null;
  private context: GPUCanvasContext | null = null;
  private pass: Camera3DProjectionGpuPass | null = null;
  private initPromise: Promise<boolean> | null = null;
  private unsubscribeRuntime: (() => void) | null = null;
  private unregisterRetirement: (() => void) | null = null;
  private readonly subscribers = new Set<string>();
  private readonly pending = new Map<string, SharedCameraThumbnailProjectionRequest>();
  private scheduledFrameId: number | null = null;
  private projectedCount = 0;
  private batchFlushCount = 0;
  private disposed = false;

  constructor(options?: SharedCameraThumbnailProjectorOptions) {
    this.runtime = options?.runtime ?? getWorkbenchGpuRuntime();
    this.maxCamerasPerTick = Math.max(
      1,
      options?.maxCamerasPerTick ?? DEFAULT_MAX_CAMERAS_PER_TICK,
    );
    this.createOffscreenSurface = options?.createOffscreenSurface ?? createDefaultOffscreenSurface;
  }

  retain(cameraId: string): () => void {
    this.subscribers.add(cameraId);
    return () => {
      this.subscribers.delete(cameraId);
      this.pending.delete(cameraId);
      if (this.subscribers.size === 0) {
        this.releaseGpuResources();
      }
    };
  }

  async ensureReady(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.session && this.pass && this.context && this.surface) {
      if (this.runtime.isCurrentSession(this.session)) return true;
      this.releaseGpuResources();
    }
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const session = await this.runtime.acquireSession({ domain: "3d-multimodal" });
      if (this.disposed || !session || isSoftwareAdapter(session.adapterInfo)) {
        return false;
      }
      if (!this.runtime.isCurrentSession(session)) {
        return false;
      }
      const surface = this.createOffscreenSurface();
      if (!surface) return false;
      try {
        const context = session.root.configureContext({
          canvas: surface,
          format: session.preferredFormat,
          alphaMode: "premultiplied",
        });
        const pass = new Camera3DProjectionGpuPass(this.runtime, session, {
          label: "shared-camera-thumbnail-projection",
          domain: "3d-multimodal",
        });
        this.session = session;
        this.surface = surface;
        this.context = context;
        this.pass = pass;
        this.unsubscribeRuntime = this.runtime.subscribe(() => {
          if (!this.session || !this.runtime.isCurrentSession(this.session)) {
            this.releaseGpuResources();
          }
        });
        this.unregisterRetirement =
          this.runtime.registerDomainRetirementHandler?.("3d-multimodal", () => {
            this.releaseGpuResources();
          }) ?? null;
        return true;
      } catch {
        this.releaseGpuResources();
        return false;
      }
    })().finally(() => {
      this.initPromise = null;
    });

    return this.initPromise;
  }

  isReady(): boolean {
    return (
      !this.disposed &&
      this.session !== null &&
      this.pass !== null &&
      this.context !== null &&
      this.surface !== null &&
      this.runtime.isCurrentSession(this.session)
    );
  }

  projectNow(request: SharedCameraThumbnailProjectionRequest): boolean {
    if (!this.isReady() || !this.session || !this.pass || !this.context || !this.surface) {
      return false;
    }
    const cssW = Math.max(1, request.cssWidth);
    const cssH = Math.max(1, request.cssHeight);
    const dpr = Math.max(1, request.dpr);
    const physW = Math.max(1, Math.round(cssW * dpr));
    const physH = Math.max(1, Math.round(cssH * dpr));

    if (this.surface.width !== physW) this.surface.width = physW;
    if (this.surface.height !== physH) this.surface.height = physH;

    const target = request.targetCanvas;
    if (target.width !== physW || target.height !== physH) {
      target.width = physW;
      target.height = physH;
      target.style.width = `${cssW}px`;
      target.style.height = `${cssH}px`;
    }
    const ctx = target.getContext("2d");
    if (!ctx) return false;

    const scaleX = cssW / Math.max(1, request.imageWidth);
    const scaleY = cssH / Math.max(1, request.imageHeight);
    const uniformScale = Math.min(scaleX, scaleY);
    const panX = (cssW - request.imageWidth * uniformScale) * 0.5;
    const panY = (cssH - request.imageHeight * uniformScale) * 0.5;

    const viewport: GpuViewportTransform = {
      canvasWidth: cssW,
      canvasHeight: cssH,
      dpr,
      panX,
      panY,
      scale: uniformScale,
    };

    this.pass.syncScene({
      calibration: request.calibration,
      distortion: request.distortion,
      imageWidth: request.imageWidth,
      imageHeight: request.imageHeight,
      boxes: request.boxes,
      highlightedIds: request.highlightedIds,
      showBoxes: request.showBoxes,
      liveDraft: request.liveDraft,
      sharedPointSnapshot: request.sharedPointSnapshot,
      pointDensity: request.pointDensity,
      pointSizeCssPx: request.pointSizeCssPx ?? 1.5,
    });

    try {
      const targetView = this.context.getCurrentTexture().createView();
      const encoder = this.session.device.createCommandEncoder();
      this.pass.encodeStandalonePass(encoder, targetView, viewport, {
        useRgba8Format: false,
        clear: true,
        clearColor: { r: 0, g: 0, b: 0, a: 0 },
      });
      this.session.device.queue.submit([encoder.finish()]);

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);
      ctx.drawImage(this.surface as CanvasImageSource, 0, 0, physW, physH, 0, 0, cssW, cssH);
      request.onAfterBlit?.(ctx, cssW, cssH);
      this.projectedCount += 1;
      return true;
    } catch {
      return false;
    }
  }

  enqueue(cameraId: string, request: SharedCameraThumbnailProjectionRequest): void {
    if (this.disposed) return;
    this.pending.set(cameraId, request);
    this.scheduleFlush();
  }

  cancel(cameraId: string): void {
    this.pending.delete(cameraId);
  }

  private scheduleFlush(): void {
    if (this.scheduledFrameId !== null || this.disposed) return;
    const schedule =
      typeof window !== "undefined" && typeof window.requestAnimationFrame === "function"
        ? (cb: () => void) => window.requestAnimationFrame(cb)
        : (cb: () => void) => setTimeout(cb, 0) as unknown as number;
    this.scheduledFrameId = schedule(() => {
      this.scheduledFrameId = null;
      this.flushBatch();
    });
  }

  flushBatch(): number {
    if (this.disposed || this.pending.size === 0) return 0;
    if (!this.isReady()) {
      this.pending.clear();
      return 0;
    }
    let processed = 0;
    const keys = Array.from(this.pending.keys());
    for (const key of keys) {
      if (processed >= this.maxCamerasPerTick) break;
      const req = this.pending.get(key);
      this.pending.delete(key);
      if (!req) continue;
      if (this.projectNow(req)) {
        processed += 1;
      }
    }
    if (processed > 0) {
      this.batchFlushCount += 1;
    }
    if (this.pending.size > 0) {
      this.scheduleFlush();
    }
    return processed;
  }

  getStats(): SharedCameraThumbnailProjectorStats {
    return {
      active: this.isReady(),
      sharedSurfaceCount: this.surface ? 1 : 0,
      sessionGeneration: this.session?.generation ?? null,
      projectedCount: this.projectedCount,
      batchFlushCount: this.batchFlushCount,
      queuedCount: this.pending.size,
      ownedVramBytes: this.pass?.getAllocatedVramBytes() ?? 0,
    };
  }

  releaseGpuResources(): void {
    if (this.scheduledFrameId !== null) {
      if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(this.scheduledFrameId);
      } else {
        clearTimeout(this.scheduledFrameId);
      }
      this.scheduledFrameId = null;
    }
    this.pending.clear();
    this.unsubscribeRuntime?.();
    this.unsubscribeRuntime = null;
    this.unregisterRetirement?.();
    this.unregisterRetirement = null;
    this.pass?.dispose();
    this.pass = null;
    this.context = null;
    this.surface = null;
    this.session = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.subscribers.clear();
    this.releaseGpuResources();
  }
}

let sharedThumbnailProjectorSingleton: SharedCameraThumbnailProjector | null = null;

export function getSharedCameraThumbnailProjector(): SharedCameraThumbnailProjector {
  if (!sharedThumbnailProjectorSingleton) {
    sharedThumbnailProjectorSingleton = new SharedCameraThumbnailProjector();
  }
  return sharedThumbnailProjectorSingleton;
}

export function resetSharedCameraThumbnailProjectorForTest(): void {
  sharedThumbnailProjectorSingleton?.dispose();
  sharedThumbnailProjectorSingleton = null;
}
