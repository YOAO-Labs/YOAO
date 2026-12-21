import * as d from "typegpu/data";

export const CLAHE_MAX_TILES_PER_AXIS = 16;
export const CLAHE_MAX_TOTAL_TILES = CLAHE_MAX_TILES_PER_AXIS * CLAHE_MAX_TILES_PER_AXIS;
export const CLAHE_HIST_BINS = 256;
export const CLAHE_TOTAL_HIST_ENTRIES = CLAHE_MAX_TOTAL_TILES * CLAHE_HIST_BINS;

export const GPU_TEXTURE_USAGE = {
  COPY_SRC: 0x01,
  COPY_DST: 0x02,
  TEXTURE_BINDING: 0x04,
  STORAGE_BINDING: 0x08,
  RENDER_ATTACHMENT: 0x10,
} as const;

export const GPU_BUFFER_USAGE = {
  MAP_READ: 0x0001,
  MAP_WRITE: 0x0002,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  INDEX: 0x0010,
  VERTEX: 0x0020,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
  INDIRECT: 0x0100,
  QUERY_RESOLVE: 0x0200,
} as const;

export const GPU_SHADER_STAGE = {
  VERTEX: 0x1,
  FRAGMENT: 0x2,
  COMPUTE: 0x4,
} as const;

export const GPU_MAP_MODE = {
  READ: 0x0001,
  WRITE: 0x0002,
} as const;

export const ViewportUniformsSchema = d.struct({
  canvasSize: d.vec2f,
  pan: d.vec2f,
  scale: d.f32,
  smoothing: d.u32,
  atlasSize: d.vec2f,
});

export type ViewportUniformsInput = d.InferInput<typeof ViewportUniformsSchema>;

export const TileQuadInstanceSchema = d.struct({
  worldRect: d.vec4f,
  cropRect: d.vec4f,
  sourceSize: d.vec2f,
  layerIndex: d.u32,
  kind: d.u32,
});

export const ClaheUniformsSchema = d.struct({
  width: d.u32,
  height: d.u32,
  tilesX: d.u32,
  tilesY: d.u32,
  clipLimit: d.f32,
  claheEnabled: d.u32,
  imageBoundsMin: d.vec2f,
  imageBoundsMax: d.vec2f,
});

export type ClaheUniformsInput = d.InferInput<typeof ClaheUniformsSchema>;

export const RasterNormalizeUniformsSchema = d.struct({
  width: d.u32,
  height: d.u32,
  mode: d.u32,
  _pad0: d.u32,
  lowValue: d.f32,
  invSpan: d.f32,
  _pad1: d.vec2f,
});

export type RasterNormalizeUniformsInput = d.InferInput<typeof RasterNormalizeUniformsSchema>;

export const ToneLutSchema = d.arrayOf(d.u32, CLAHE_HIST_BINS);
export const CdfTableSchema = d.arrayOf(d.u32, CLAHE_TOTAL_HIST_ENTRIES);
export const GlobalHistogramSchema = d.arrayOf(d.atomic(d.u32), CLAHE_TOTAL_HIST_ENTRIES);

export type WorkbenchGpuBackendKind = "webgpu" | "webgl2-media-fallback" | "legacy-canvas2d";
export type WorkbenchGpuDomain = "3d-multimodal" | "2d-media";
export type WorkbenchGpuOwnerKind = "main-thread" | "external-worker";
export type WorkbenchGpuGenerationLifecycleState =
  | "requested"
  | "ready"
  | "retiring"
  | "destroyed"
  | "rejected"
  | "failed";

export interface WorkbenchGpuAdapterInfo {
  readonly vendor: string | null;
  readonly architecture: string | null;
  readonly device: string | null;
  readonly description: string | null;
  readonly isFallbackAdapter: boolean | null;
}

export interface WorkbenchGpuCircuitState {
  readonly kind: "open" | "cooldown" | "unavailable";
  readonly reason: string | null;
  readonly retryAtMs: number | null;
  readonly cooldownRemainingMs: number;
}

export interface WorkbenchGpuGenerationRecord {
  readonly generation: number;
  readonly workbenchId: string;
  readonly domain: WorkbenchGpuDomain;
  readonly ownerKind: WorkbenchGpuOwnerKind;
  readonly state: WorkbenchGpuGenerationLifecycleState;
  readonly requestedAtMs: number;
  readonly readyAtMs: number | null;
  readonly retiringAtMs: number | null;
  readonly destroyedAtMs: number | null;
  readonly inFlightTasks: number;
  readonly peakInFlightTasks: number;
  readonly allocatedBytes: number;
  readonly retiredBytes: number;
  readonly reason: string | null;
}

export interface WorkbenchGpuHandoffTelemetry {
  readonly workbenchId: string;
  readonly activeDomain: WorkbenchGpuDomain | null;
  readonly activeGeneration: number | null;
  readonly pendingDomain: WorkbenchGpuDomain | null;
  readonly activeDeviceCount: number;
  readonly peakActiveDevices: number;
  readonly retiredDomainBufferBytes: number;
  readonly generations: readonly WorkbenchGpuGenerationRecord[];
}

export function isSoftwareAdapter(info: WorkbenchGpuAdapterInfo): boolean {
  return (
    info.isFallbackAdapter === true ||
    /swiftshader|llvmpipe|lavapipe|microsoft basic render/i.test(
      [info.architecture, info.device, info.description].join(" "),
    )
  );
}

export interface WorkbenchGpuStatus {
  readonly requested: boolean;
  readonly active: boolean;
  readonly backend: WorkbenchGpuBackendKind;
  readonly workbenchId: string;
  readonly activeDomain: WorkbenchGpuDomain | null;
  readonly activeGeneration: number | null;
  readonly activeDeviceCount: number;
  readonly peakActiveDevices: number;
  readonly retiredDomainBufferBytes: number;
  readonly adapterVendor: string | null;
  readonly adapterArchitecture: string | null;
  readonly isFallbackAdapter: boolean | null;
  readonly hasTimestampQuery: boolean;
  readonly allocatedVramBytes: number;
  readonly fallbackReason: string | null;
  readonly renderedFrames: number;
  readonly lastGpuPassMs: number | null;
  readonly lastMainSubmitMs: number | null;
  readonly ingestedVideoFrames: number;
  readonly closedVideoFrames: number;
  readonly externalImportFailures: number;
  readonly gpuVectorShapeCount: number;
  readonly gpuMaskTileCount: number;
  readonly lastPickLatencyMs: number | null;
  readonly pointCloudVramBytes: number;
  readonly octreeActiveNodeCount: number;
  readonly octreeActivePointCount: number;
  readonly lastCuboidFitMs: number | null;
}

export interface GpuViewportTransform {
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly dpr: number;
  readonly panX: number;
  readonly panY: number;
  readonly scale: number;
}

export type GpuSurfaceCanvas = HTMLCanvasElement | OffscreenCanvas;
export type GpuTransferableMediaSource = ImageBitmap | OffscreenCanvas | VideoFrame;
export type GpuMediaImageSource = GpuTransferableMediaSource | CanvasImageSource;

export function isOffscreenCanvasInstance(value: unknown): value is OffscreenCanvas {
  return (
    typeof globalThis.OffscreenCanvas === "function" && value instanceof globalThis.OffscreenCanvas
  );
}

export function isImageBitmapInstance(value: unknown): value is ImageBitmap {
  return typeof globalThis.ImageBitmap === "function" && value instanceof globalThis.ImageBitmap;
}

export function isTransferableMediaSource(value: unknown): value is GpuTransferableMediaSource {
  return (
    isImageBitmapInstance(value) ||
    isOffscreenCanvasInstance(value) ||
    (typeof globalThis.VideoFrame === "function" && value instanceof globalThis.VideoFrame)
  );
}

export interface GpuTileDrawEntry {
  readonly key: string;
  readonly image: GpuMediaImageSource;
  readonly decodedWidth: number;
  readonly decodedHeight: number;
  readonly crop: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly world: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}
