import type { IncrementalBitMaskPacker } from "./maskBitTileShader";
import type { WorkbenchGpuReadySession, WorkbenchGpuRuntime } from "./runtime";
import {
  GPU_BUFFER_USAGE,
  GPU_MAP_MODE,
  GPU_TEXTURE_USAGE,
  type GpuViewportTransform,
} from "./schemas";
import type { VectorMaskGpuPass } from "./VectorMaskGpuPass";
import type { IncrementalVectorScenePacker } from "./vectorPacker";

export interface GpuPickQueryResult {
  readonly annotationId: string | null;
  readonly rawPickId: number;
  readonly latencyMs: number;
  readonly source: "r32uint-gpu" | "cached-hover" | "packed-table-sync";
}

const MAX_VIEWPORT_PICK_MAP_DIM = 2048;

function alignBytesPerRow(bytes: number): number {
  return Math.ceil(Math.max(4, bytes) / 256) * 256;
}

function buildViewportPickMapKey(pass: VectorMaskGpuPass, viewport: GpuViewportTransform): string {
  const w = Math.max(1, Math.min(MAX_VIEWPORT_PICK_MAP_DIM, Math.round(viewport.canvasWidth)));
  const h = Math.max(1, Math.min(MAX_VIEWPORT_PICK_MAP_DIM, Math.round(viewport.canvasHeight)));
  return `${pass.getSceneRevisionKey()}|${w}x${h}|${viewport.panX.toFixed(3)},${viewport.panY.toFixed(3)},${viewport.scale.toFixed(6)}`;
}

export class GpuR32UintPicker {
  private readonly runtime: WorkbenchGpuRuntime;
  private readonly device: GPUDevice;
  private readonly pickColorTex1x1: GPUTexture;
  private readonly pickDepthTex1x1: GPUTexture;
  private readonly readbackBuf1x1: GPUBuffer;

  private mapColorTex: GPUTexture | null = null;
  private mapDepthTex: GPUTexture | null = null;
  private mapReadbackBuf: GPUBuffer | null = null;
  private mapWidth = 0;
  private mapHeight = 0;
  private mapBytesPerRow = 0;
  private cachedMapKey = "";
  private cachedMapGrid: Uint32Array | null = null;

  private inFlight: Promise<GpuPickQueryResult> | null = null;
  private latestHoverResult: {
    cssX: number;
    cssY: number;
    annotationId: string | null;
    rawPickId: number;
  } | null = null;
  private disposed = false;

  constructor(runtime: WorkbenchGpuRuntime, session: WorkbenchGpuReadySession) {
    this.runtime = runtime;
    this.device = session.device;

    this.pickColorTex1x1 = this.device.createTexture({
      label: "workbench-gpu-pick-r32uint-1x1",
      size: [1, 1],
      format: "r32uint",
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.COPY_SRC,
    });
    this.pickDepthTex1x1 = this.device.createTexture({
      label: "workbench-gpu-pick-depth-1x1",
      size: [1, 1],
      format: "depth24plus",
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT,
    });
    this.readbackBuf1x1 = this.device.createBuffer({
      label: "workbench-gpu-pick-readback-256b",
      size: 256,
      usage: GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.MAP_READ,
    });
  }

  private ensureMapResources(width: number, height: number): void {
    const bytesPerRow = alignBytesPerRow(width * 4);
    if (
      this.mapColorTex &&
      this.mapDepthTex &&
      this.mapReadbackBuf &&
      this.mapWidth === width &&
      this.mapHeight === height &&
      this.mapBytesPerRow === bytesPerRow
    ) {
      return;
    }
    this.mapColorTex?.destroy();
    this.mapDepthTex?.destroy();
    this.mapReadbackBuf?.destroy();

    this.mapColorTex = this.device.createTexture({
      label: "workbench-gpu-pick-r32uint-map",
      size: [width, height],
      format: "r32uint",
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.COPY_SRC,
    });
    this.mapDepthTex = this.device.createTexture({
      label: "workbench-gpu-pick-depth-map",
      size: [width, height],
      format: "depth24plus",
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT,
    });
    this.mapReadbackBuf = this.device.createBuffer({
      label: "workbench-gpu-pick-map-readback",
      size: bytesPerRow * height,
      usage: GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.MAP_READ,
    });
    this.mapWidth = width;
    this.mapHeight = height;
    this.mapBytesPerRow = bytesPerRow;
    this.cachedMapKey = "";
    this.cachedMapGrid = null;
  }

  invalidateHoverCache(): void {
    this.latestHoverResult = null;
    this.cachedMapKey = "";
    this.cachedMapGrid = null;
  }

  getCachedHoverPick(cssX: number, cssY: number, tolerancePx = 1.5): string | null | undefined {
    const cur = this.latestHoverResult;
    if (!cur) return undefined;
    if (Math.hypot(cur.cssX - cssX, cur.cssY - cssY) <= tolerancePx) {
      return cur.annotationId;
    }
    return undefined;
  }

  private lookupFromCachedMap(
    pass: VectorMaskGpuPass,
    viewport: GpuViewportTransform,
    cssX: number,
    cssY: number,
  ): { rawPickId: number; annotationId: string | null } | null {
    if (!this.cachedMapGrid || this.mapWidth <= 0 || this.mapHeight <= 0) return null;
    const expectedKey = buildViewportPickMapKey(pass, viewport);
    if (this.cachedMapKey !== expectedKey) return null;
    const scaleX = this.mapWidth / Math.max(1, viewport.canvasWidth);
    const scaleY = this.mapHeight / Math.max(1, viewport.canvasHeight);
    const px = Math.max(0, Math.min(this.mapWidth - 1, Math.floor(cssX * scaleX)));
    const py = Math.max(0, Math.min(this.mapHeight - 1, Math.floor(cssY * scaleY)));
    const rawPickId = this.cachedMapGrid[py * this.mapWidth + px] ?? 0;
    return {
      rawPickId,
      annotationId: pass.resolvePickId(rawPickId),
    };
  }

  async pickAtScreenPoint(
    pass: VectorMaskGpuPass,
    viewport: GpuViewportTransform,
    cssX: number,
    cssY: number,
  ): Promise<GpuPickQueryResult> {
    if (this.disposed || !pass.hasDrawablePrimitives()) {
      return { annotationId: null, rawPickId: 0, latencyMs: 0, source: "r32uint-gpu" };
    }

    const tFast = performance.now();
    const fromMap = this.lookupFromCachedMap(pass, viewport, cssX, cssY);
    if (fromMap) {
      const latencyMs = performance.now() - tFast;
      this.runtime.recordPickTelemetry(latencyMs);
      this.latestHoverResult = {
        cssX,
        cssY,
        annotationId: fromMap.annotationId,
        rawPickId: fromMap.rawPickId,
      };
      return {
        annotationId: fromMap.annotationId,
        rawPickId: fromMap.rawPickId,
        latencyMs,
        source: "r32uint-gpu",
      };
    }

    if (this.inFlight) {
      await this.inFlight.catch(() => undefined);
      if (this.disposed) {
        return { annotationId: null, rawPickId: 0, latencyMs: 0, source: "r32uint-gpu" };
      }
      const afterWait = this.lookupFromCachedMap(pass, viewport, cssX, cssY);
      if (afterWait) {
        const latencyMs = performance.now() - tFast;
        this.runtime.recordPickTelemetry(latencyMs);
        this.latestHoverResult = {
          cssX,
          cssY,
          annotationId: afterWait.annotationId,
          rawPickId: afterWait.rawPickId,
        };
        return {
          annotationId: afterWait.annotationId,
          rawPickId: afterWait.rawPickId,
          latencyMs,
          source: "r32uint-gpu",
        };
      }
    }

    const job = (async (): Promise<GpuPickQueryResult> => {
      const t0 = performance.now();
      const mapW = Math.max(
        1,
        Math.min(MAX_VIEWPORT_PICK_MAP_DIM, Math.round(viewport.canvasWidth)),
      );
      const mapH = Math.max(
        1,
        Math.min(MAX_VIEWPORT_PICK_MAP_DIM, Math.round(viewport.canvasHeight)),
      );
      const scaleX = mapW / Math.max(1, viewport.canvasWidth);
      const scaleY = mapH / Math.max(1, viewport.canvasHeight);

      this.ensureMapResources(mapW, mapH);
      const mapColorTex = this.mapColorTex!;
      const mapDepthTex = this.mapDepthTex!;
      const mapReadbackBuf = this.mapReadbackBuf!;
      const bytesPerRow = this.mapBytesPerRow;
      const expectedTotalBytes = bytesPerRow * mapH;
      const mapKey = buildViewportPickMapKey(pass, viewport);

      const enc = this.device.createCommandEncoder();
      pass.encodeViewportPickMapPass(
        enc,
        mapColorTex.createView(),
        mapDepthTex.createView(),
        mapW,
        mapH,
        viewport.panX * scaleX,
        viewport.panY * scaleY,
        viewport.scale * scaleX,
      );
      enc.copyTextureToBuffer(
        { texture: mapColorTex },
        { buffer: mapReadbackBuf, bytesPerRow, rowsPerImage: mapH },
        [mapW, mapH],
      );
      this.device.queue.submit([enc.finish()]);
      await mapReadbackBuf.mapAsync(GPU_MAP_MODE.READ);

      let rawPickId = 0;
      let populatedMap = false;
      try {
        const mapped = mapReadbackBuf.getMappedRange();
        if (mapped.byteLength >= expectedTotalBytes) {
          const grid =
            this.cachedMapGrid && this.cachedMapGrid.length === mapW * mapH
              ? this.cachedMapGrid
              : new Uint32Array(mapW * mapH);
          const wordsPerRow = bytesPerRow >>> 2;
          const srcWords = new Uint32Array(mapped);
          for (let row = 0; row < mapH; row += 1) {
            const srcStart = row * wordsPerRow;
            grid.set(srcWords.subarray(srcStart, srcStart + mapW), row * mapW);
          }
          this.cachedMapGrid = grid;
          this.cachedMapKey = mapKey;
          const px = Math.max(0, Math.min(mapW - 1, Math.floor(cssX * scaleX)));
          const py = Math.max(0, Math.min(mapH - 1, Math.floor(cssY * scaleY)));
          rawPickId = grid[py * mapW + px] ?? 0;
          populatedMap = true;
        } else if (mapped.byteLength >= 4) {
          rawPickId = new Uint32Array(mapped, 0, 1)[0] ?? 0;
        }
      } finally {
        mapReadbackBuf.unmap();
      }

      if (!populatedMap && rawPickId === 0) {
        const enc1x1 = this.device.createCommandEncoder();
        pass.encodeSinglePixelPickPass(
          enc1x1,
          this.pickColorTex1x1.createView(),
          this.pickDepthTex1x1.createView(),
          viewport,
          cssX,
          cssY,
        );
        enc1x1.copyTextureToBuffer(
          { texture: this.pickColorTex1x1 },
          { buffer: this.readbackBuf1x1, bytesPerRow: 256, rowsPerImage: 1 },
          [1, 1],
        );
        this.device.queue.submit([enc1x1.finish()]);
        await this.readbackBuf1x1.mapAsync(GPU_MAP_MODE.READ);
        try {
          rawPickId = new Uint32Array(this.readbackBuf1x1.getMappedRange(0, 4))[0] ?? 0;
        } finally {
          this.readbackBuf1x1.unmap();
        }
      }

      const latencyMs = performance.now() - t0;
      this.runtime.recordPickTelemetry(latencyMs);
      const annotationId = pass.resolvePickId(rawPickId);
      this.latestHoverResult = { cssX, cssY, annotationId, rawPickId };
      return {
        annotationId,
        rawPickId,
        latencyMs,
        source: "r32uint-gpu",
      };
    })();

    this.inFlight = job;
    try {
      return await job;
    } finally {
      if (this.inFlight === job) {
        this.inFlight = null;
      }
    }
  }

  pickImmediateForPointerEvent(options: {
    readonly cssX: number;
    readonly cssY: number;
    readonly normX: number;
    readonly normY: number;
    readonly imgW: number;
    readonly imgH: number;
    readonly scale: number;
    readonly pass?: VectorMaskGpuPass | null;
    readonly viewport?: GpuViewportTransform | null;
    readonly vectorPacker: IncrementalVectorScenePacker;
    readonly maskPacker: IncrementalBitMaskPacker;
  }): GpuPickQueryResult {
    const t0 = performance.now();
    if (options.pass && options.viewport) {
      const fromMap = this.lookupFromCachedMap(
        options.pass,
        options.viewport,
        options.cssX,
        options.cssY,
      );
      if (fromMap) {
        return {
          annotationId: fromMap.annotationId,
          rawPickId: fromMap.rawPickId,
          latencyMs: performance.now() - t0,
          source: "r32uint-gpu",
        };
      }
    }

    const cached = this.getCachedHoverPick(options.cssX, options.cssY, 1.5);
    if (cached !== undefined) {
      return {
        annotationId: cached,
        rawPickId: this.latestHoverResult?.rawPickId ?? 0,
        latencyMs: performance.now() - t0,
        source: "cached-hover",
      };
    }

    const vecHit = options.vectorPacker.pickExactAtNormalizedPoint(
      options.normX,
      options.normY,
      options.imgW,
      options.imgH,
      options.scale,
    );
    const maskHit = options.maskPacker.pickExactAtNormalizedPoint(
      options.normX,
      options.normY,
      options.imgW,
      options.imgH,
    );

    let winner = vecHit;
    if (maskHit && (!winner || maskHit.drawRank >= winner.drawRank)) {
      winner = maskHit;
    }

    const latencyMs = performance.now() - t0;
    return {
      annotationId: winner?.annotationId ?? null,
      rawPickId: winner?.pickId ?? 0,
      latencyMs,
      source: "packed-table-sync",
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.latestHoverResult = null;
    this.cachedMapKey = "";
    this.cachedMapGrid = null;
    this.pickColorTex1x1.destroy();
    this.pickDepthTex1x1.destroy();
    this.readbackBuf1x1.destroy();
    this.mapColorTex?.destroy();
    this.mapDepthTex?.destroy();
    this.mapReadbackBuf?.destroy();
    this.mapColorTex = null;
    this.mapDepthTex = null;
    this.mapReadbackBuf = null;
  }
}
