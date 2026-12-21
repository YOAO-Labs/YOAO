import type { IncrementalBitMaskPacker } from "./maskBitTileShader";
import type { GpuCoreReadySession, GpuSessionResourceHost } from "./gpuDeviceSessionCore";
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

function viewportKey(viewport: GpuViewportTransform): string {
  const { canvasWidth, canvasHeight, dpr, panX, panY, scale } = viewport;
  return `${canvasWidth},${canvasHeight},${dpr},${panX},${panY},${scale}`;
}

interface PickContext {
  readonly pass: VectorMaskGpuPass;
  readonly sceneKey: number;
  readonly viewportKey: string;
  readonly presentedKey: string | null;
}

interface PickPoint {
  readonly cssX: number;
  readonly cssY: number;
  readonly started: number;
}

const NO_GPU_PICK: GpuPickQueryResult = {
  annotationId: null,
  rawPickId: 0,
  latencyMs: 0,
  source: "r32uint-gpu",
};

const PIXEL_TARGET_BYTES = 8;
const SINGLE_PICK_BYTES = PIXEL_TARGET_BYTES + 256;

export class GpuR32UintPicker {
  private readonly bufferBudget;
  private readonly runtime: GpuSessionResourceHost;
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
  private context: PickContext | null = null;
  private mappedGrid: {
    readonly context: PickContext;
    readonly buffer: GPUBuffer;
    readonly words: Uint32Array;
  } | null = null;

  private inFlight: Promise<GpuPickQueryResult> | null = null;
  private inFlightKind: "map" | "point" | null = null;
  private yieldChannel: MessageChannel | null = null;
  private yieldResolve: (() => void) | null = null;
  private latestHoverResult: {
    cssX: number;
    cssY: number;
    annotationId: string | null;
    rawPickId: number;
  } | null = null;
  private disposed = false;

  constructor(runtime: GpuSessionResourceHost, session: GpuCoreReadySession) {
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
    this.bufferBudget = runtime.registerBuffers();
    this.bufferBudget.sync({ kind: "media", bytes: SINGLE_PICK_BYTES });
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
    this.releaseMappedGrid();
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
    this.bufferBudget.sync({
      kind: "media",
      bytes: SINGLE_PICK_BYTES + (width * PIXEL_TARGET_BYTES + bytesPerRow) * height,
    });
  }

  private releaseMappedGrid(): void {
    this.mappedGrid?.buffer.unmap();
    this.mappedGrid = null;
  }

  invalidateHoverCache(): void {
    this.context = null;
    this.releaseMappedGrid();
    this.latestHoverResult = null;
  }

  private isCurrent(context: PickContext): boolean {
    if (context !== this.context || context.sceneKey !== context.pass.getSceneRevisionKey())
      return false;
    const presented = context.pass.getLastViewport();
    if (!presented) return true;
    const key = viewportKey(presented);
    return key === context.presentedKey || key === context.viewportKey;
  }

  getCachedHoverPick(cssX: number, cssY: number, tolerancePx = 1.5): string | null | undefined {
    const cur = this.latestHoverResult;
    if (
      cur &&
      this.context &&
      this.isCurrent(this.context) &&
      Math.hypot(cur.cssX - cssX, cur.cssY - cssY) <= tolerancePx
    ) {
      return cur.annotationId;
    }
    return undefined;
  }

  private readMapId(viewport: GpuViewportTransform, cssX: number, cssY: number): number {
    const px = Math.min(
      this.mapWidth - 1,
      Math.floor((cssX * this.mapWidth) / viewport.canvasWidth),
    );
    const py = Math.min(
      this.mapHeight - 1,
      Math.floor((cssY * this.mapHeight) / viewport.canvasHeight),
    );
    return this.mappedGrid?.words[py * (this.mapBytesPerRow >>> 2) + px] ?? 0;
  }

  private finishPick(
    pass: VectorMaskGpuPass,
    { cssX, cssY, started }: PickPoint,
    rawPickId: number,
  ): GpuPickQueryResult {
    const latencyMs = performance.now() - started;
    this.runtime.recordPickTelemetry(latencyMs);
    const annotationId = pass.resolvePickId(rawPickId);
    this.latestHoverResult = { cssX, cssY, annotationId, rawPickId };
    return { annotationId, rawPickId, latencyMs, source: "r32uint-gpu" };
  }

  async prepareViewport(pass: VectorMaskGpuPass, viewport: GpuViewportTransform): Promise<void> {
    if (this.disposed || this.inFlightKind === "map" || !pass.hasDrawablePrimitives()) return;
    await this.queryViewport(pass, viewport, null);
  }

  pickAtScreenPoint(
    pass: VectorMaskGpuPass,
    viewport: GpuViewportTransform,
    cssX: number,
    cssY: number,
  ): Promise<GpuPickQueryResult> {
    if (
      this.disposed ||
      !pass.hasDrawablePrimitives() ||
      cssX < 0 ||
      cssY < 0 ||
      cssX >= viewport.canvasWidth ||
      cssY >= viewport.canvasHeight
    ) {
      return Promise.resolve(NO_GPU_PICK);
    }

    return this.queryViewport(pass, viewport, { cssX, cssY, started: performance.now() });
  }

  private async queryViewport(
    pass: VectorMaskGpuPass,
    viewport: GpuViewportTransform,
    point: PickPoint | null,
  ): Promise<GpuPickQueryResult> {
    const key = viewportKey(viewport);
    let context = this.context;
    if (
      !context ||
      context.pass !== pass ||
      context.viewportKey !== key ||
      !this.isCurrent(context)
    ) {
      this.releaseMappedGrid();
      const presented = pass.getLastViewport();
      context = {
        pass,
        viewportKey: key,
        sceneKey: pass.getSceneRevisionKey(),
        presentedKey: presented && viewportKey(presented),
      };
      this.context = context;
      this.latestHoverResult = null;
    }

    while (this.inFlight) {
      await this.inFlight.catch(() => undefined);
      if (!this.isCurrent(context)) return NO_GPU_PICK;
    }
    if (this.mappedGrid?.context === context) {
      if (!point) return NO_GPU_PICK;
      return this.finishPick(pass, point, this.readMapId(viewport, point.cssX, point.cssY));
    }

    const usePointCompute = point !== null && pass.supportsComputePick();
    const job = usePointCompute
      ? this.readbackComputePoint(context, viewport, point)
      : this.readbackPick(context, viewport, point);
    this.inFlight = job;
    this.inFlightKind = usePointCompute ? "point" : "map";
    try {
      return await job;
    } catch (error) {
      if (!this.isCurrent(context)) return NO_GPU_PICK;
      throw error;
    } finally {
      this.inFlight = null;
      this.inFlightKind = null;
    }
  }

  private yieldToGpuFlush(): Promise<void> {
    if (typeof MessageChannel !== "function") return Promise.resolve();
    if (!this.yieldChannel) {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        const resolve = this.yieldResolve;
        this.yieldResolve = null;
        resolve?.();
      };
      this.yieldChannel = channel;
    }
    return new Promise((resolve) => {
      this.yieldResolve = resolve;
      this.yieldChannel!.port2.postMessage(null);
    });
  }

  private async readbackComputePoint(
    context: PickContext,
    viewport: GpuViewportTransform,
    point: PickPoint,
  ): Promise<GpuPickQueryResult> {
    const { pass } = context;
    const enc = this.device.createCommandEncoder();
    const encoded = pass.encodeComputePointPickPass(
      enc,
      viewport,
      point.cssX,
      point.cssY,
      this.readbackBuf1x1,
    );
    if (!encoded) {
      return this.readbackPick(context, viewport, point);
    }
    this.device.queue.submit([enc.finish()]);
    const yieldDeadline = performance.now() + 0.4;
    for (let hops = 0; hops < 24 && performance.now() < yieldDeadline; hops += 1) {
      await this.yieldToGpuFlush();
      if (this.disposed || !this.isCurrent(context)) return NO_GPU_PICK;
    }
    await this.readbackBuf1x1.mapAsync(GPU_MAP_MODE.READ);
    try {
      if (this.disposed || !this.isCurrent(context)) return NO_GPU_PICK;
      const rawPickId = new Uint32Array(this.readbackBuf1x1.getMappedRange(0, 4))[0] ?? 0;
      return this.finishPick(pass, point, rawPickId);
    } finally {
      this.readbackBuf1x1.unmap();
    }
  }

  private async readbackPick(
    context: PickContext,
    viewport: GpuViewportTransform,
    point: PickPoint | null,
  ): Promise<GpuPickQueryResult> {
    const { pass } = context;
    const { canvasWidth, canvasHeight, panX, panY, scale } = viewport;
    const mapW = Math.max(1, Math.min(MAX_VIEWPORT_PICK_MAP_DIM, Math.round(canvasWidth)));
    const mapH = Math.max(1, Math.min(MAX_VIEWPORT_PICK_MAP_DIM, Math.round(canvasHeight)));
    this.ensureMapResources(mapW, mapH);

    const mapColor = this.mapColorTex!;
    const mapDepth = this.mapDepthTex!;
    const readback = this.mapReadbackBuf!;
    const bytesPerRow = this.mapBytesPerRow;
    const enc = this.device.createCommandEncoder();
    pass.encodeViewportPickMapPass(
      enc,
      mapColor.createView(),
      mapDepth.createView(),
      canvasWidth,
      canvasHeight,
      panX,
      panY,
      scale,
    );
    enc.copyTextureToBuffer(
      { texture: mapColor },
      { buffer: readback, bytesPerRow, rowsPerImage: mapH },
      [mapW, mapH],
    );
    this.device.queue.submit([enc.finish()]);

    await readback.mapAsync(GPU_MAP_MODE.READ);
    try {
      if (!this.isCurrent(context)) return NO_GPU_PICK;
      const mapped = readback.getMappedRange();
      if (mapped.byteLength >= bytesPerRow * mapH) {
        this.mappedGrid = { context, buffer: readback, words: new Uint32Array(mapped) };
        if (!point) return NO_GPU_PICK;
        return this.finishPick(pass, point, this.readMapId(viewport, point.cssX, point.cssY));
      }
    } finally {
      if (this.mappedGrid?.context !== context) readback.unmap();
    }

    if (!point) return NO_GPU_PICK;
    const pixel = this.device.createCommandEncoder();
    pass.encodeSinglePixelPickPass(
      pixel,
      this.pickColorTex1x1.createView(),
      this.pickDepthTex1x1.createView(),
      viewport,
      point.cssX,
      point.cssY,
    );
    pixel.copyTextureToBuffer(
      { texture: this.pickColorTex1x1 },
      { buffer: this.readbackBuf1x1, bytesPerRow: 256, rowsPerImage: 1 },
      [1, 1],
    );
    this.device.queue.submit([pixel.finish()]);
    await this.readbackBuf1x1.mapAsync(GPU_MAP_MODE.READ);
    try {
      if (!this.isCurrent(context)) return NO_GPU_PICK;
      const rawPickId = new Uint32Array(this.readbackBuf1x1.getMappedRange(0, 4))[0] ?? 0;
      return this.finishPick(pass, point, rawPickId);
    } finally {
      this.readbackBuf1x1.unmap();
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
    const context = this.context;
    const { pass, viewport, cssX, cssY } = options;
    const matchingContext =
      context &&
      this.isCurrent(context) &&
      (!pass || context.pass === pass) &&
      (!viewport || context.viewportKey === viewportKey(viewport));
    if (
      matchingContext &&
      context === this.mappedGrid?.context &&
      viewport &&
      cssX >= 0 &&
      cssY >= 0 &&
      cssX < viewport.canvasWidth &&
      cssY < viewport.canvasHeight
    ) {
      const rawPickId = this.readMapId(viewport, cssX, cssY);
      return {
        annotationId: context.pass.resolvePickId(rawPickId),
        rawPickId,
        latencyMs: performance.now() - t0,
        source: "r32uint-gpu",
      };
    }

    const cached = matchingContext ? this.getCachedHoverPick(cssX, cssY) : undefined;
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

    let winner =
      vecHit && (!pass || pass.isActivePick("vectors", vecHit.pickId, vecHit.annotationId))
        ? vecHit
        : null;
    if (
      maskHit &&
      (!pass || pass.isActivePick("masks", maskHit.pickId, maskHit.annotationId)) &&
      (!winner || maskHit.drawRank >= winner.drawRank)
    ) {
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
    if (this.yieldChannel) {
      this.yieldChannel.port1.onmessage = null;
      this.yieldChannel.port1.close();
      this.yieldChannel.port2.close();
      this.yieldChannel = null;
    }
    const pendingYield = this.yieldResolve;
    this.yieldResolve = null;
    pendingYield?.();
    this.invalidateHoverCache();
    this.pickColorTex1x1.destroy();
    this.pickDepthTex1x1.destroy();
    this.readbackBuf1x1.destroy();
    this.mapColorTex?.destroy();
    this.mapDepthTex?.destroy();
    this.mapReadbackBuf?.destroy();
    this.mapColorTex = null;
    this.mapDepthTex = null;
    this.mapReadbackBuf = null;
    this.bufferBudget.dispose();
  }
}
