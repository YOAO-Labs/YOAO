import tgpu from "typegpu";
import * as d from "typegpu/data";
import {
  buildToneLut,
  type MediaEnhanceFullParams,
  type MediaRasterFrame,
} from "../stage/shared/mediaImageEnhancer";
import type { ExternalMediaCacheHandle } from "../stage/shared/workbenchMediaBudget";
import type { WorkbenchGpuReadySession, WorkbenchGpuRuntime } from "./runtime";
import {
  CdfTableSchema,
  ClaheUniformsSchema,
  GlobalHistogramSchema,
  GPU_BUFFER_USAGE,
  GPU_MAP_MODE,
  GPU_SHADER_STAGE,
  GPU_TEXTURE_USAGE,
  RasterNormalizeUniformsSchema,
  TileQuadInstanceSchema,
  ToneLutSchema,
  ViewportUniformsSchema,
  type GpuTileDrawEntry,
  type GpuViewportTransform,
} from "./schemas";
import { GpuTileAtlas } from "./tileAtlas";
import type { VectorMaskGpuPass } from "./VectorMaskGpuPass";
import {
  closeVideoFrameDeterministically,
  isVideoFrameInstance,
  VideoExternalTextureBlitter,
  type ExternalVideoSource,
  type VideoExternalBlitStats,
} from "./videoExternalPipeline";

const QUAD_BYTES = d.sizeOf(TileQuadInstanceSchema);
const FIXED_BYTES =
  d.sizeOf(GlobalHistogramSchema) +
  d.sizeOf(CdfTableSchema) +
  d.sizeOf(ToneLutSchema) +
  d.sizeOf(ViewportUniformsSchema) +
  d.sizeOf(ClaheUniformsSchema) +
  d.sizeOf(RasterNormalizeUniformsSchema) +
  4;

export const RASTER_NORMALIZE_WGSL = tgpu.resolve({
  externals: {
    RasterNormalizeUniforms: RasterNormalizeUniformsSchema,
  },
  template: `
@group(0) @binding(0) var<uniform> norm: RasterNormalizeUniforms;
@group(0) @binding(1) var<storage, read> scalar16Packed: array<u32>;
@group(0) @binding(2) var<storage, read> bandR: array<f32>;
@group(0) @binding(3) var<storage, read> bandG: array<f32>;
@group(0) @binding(4) var<storage, read> bandB: array<f32>;
@group(0) @binding(5) var outBaseTex: texture_storage_2d<rgba8unorm, write>;

@compute @workgroup_size(16, 16)
fn normalizeMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= norm.width || gid.y >= norm.height) {
    return;
  }
  let idx = gid.y * norm.width + gid.x;
  var rgb = vec3<f32>(0.0);
  if (norm.mode == 0u) {
    let word = scalar16Packed[idx >> 1u];
    let raw16 = select(word & 0xffffu, (word >> 16u) & 0xffffu, (idx & 1u) == 1u);
    let v = clamp((f32(raw16) - norm.lowValue) * norm.invSpan, 0.0, 1.0);
    rgb = vec3<f32>(v, v, v);
  } else {
    let r = clamp((bandR[idx] - norm.lowValue) * norm.invSpan, 0.0, 1.0);
    let g = clamp((bandG[idx] - norm.lowValue) * norm.invSpan, 0.0, 1.0);
    let b = clamp((bandB[idx] - norm.lowValue) * norm.invSpan, 0.0, 1.0);
    rgb = vec3<f32>(r, g, b);
  }
  textureStore(outBaseTex, vec2<i32>(i32(gid.x), i32(gid.y)), vec4<f32>(rgb, 1.0));
}
`,
});

export const TILE_COMPOSITE_WGSL = tgpu.resolve({
  externals: {
    ViewportUniforms: ViewportUniformsSchema,
    TileQuadInstance: TileQuadInstanceSchema,
  },
  template: `
@group(0) @binding(0) var<uniform> vp: ViewportUniforms;
@group(0) @binding(1) var<storage, read> quads: array<TileQuadInstance>;
@group(0) @binding(2) var linearSampler: sampler;
@group(0) @binding(3) var nearestSampler: sampler;
@group(0) @binding(4) var baseTex: texture_2d<f32>;
@group(0) @binding(5) var tileAtlas: texture_2d_array<f32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) localUnit: vec2<f32>,
  @location(1) @interpolate(flat) instanceIdx: u32,
};

@vertex
fn vsTileComposite(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32,
) -> VsOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0),
  );
  let c = corners[vid];
  let q = quads[iid];
  let worldPos = q.worldRect.xy + c * q.worldRect.zw;
  let screenPx = worldPos * vp.scale + vp.pan;
  let ndc = vec2<f32>(
    (screenPx.x / vp.canvasSize.x) * 2.0 - 1.0,
    1.0 - (screenPx.y / vp.canvasSize.y) * 2.0,
  );
  var out: VsOut;
  out.pos = vec4<f32>(ndc, 0.0, 1.0);
  out.localUnit = c;
  out.instanceIdx = iid;
  return out;
}

@fragment
fn fsTileComposite(in: VsOut) -> @location(0) vec4<f32> {
  let q = quads[in.instanceIdx];
  let texelPos = q.cropRect.xy + in.localUnit * q.cropRect.zw;
  if (q.kind == 0u) {
    let denom = max(q.sourceSize, vec2<f32>(1.0, 1.0));
    let halfTexel = select(vec2<f32>(0.0), vec2<f32>(0.5), vp.smoothing != 0u);
    let minUv = (q.cropRect.xy + halfTexel) / denom;
    let maxUv = max(minUv, (q.cropRect.xy + q.cropRect.zw - halfTexel) / denom);
    let uv = clamp(texelPos / denom, minUv, maxUv);
    let lin = textureSampleLevel(baseTex, linearSampler, uv, 0.0);
    let near = textureSampleLevel(baseTex, nearestSampler, uv, 0.0);
    return select(near, lin, vp.smoothing != 0u);
  }

  let denom = max(vp.atlasSize, vec2<f32>(1.0, 1.0));
  let halfTexel = select(vec2<f32>(0.0), vec2<f32>(0.5), vp.smoothing != 0u);
  let minUv = (q.cropRect.xy + halfTexel) / denom;
  let maxUv = max(minUv, (q.cropRect.xy + q.cropRect.zw - halfTexel) / denom);
  let uv = clamp(texelPos / denom, minUv, maxUv);
  let lin = textureSampleLevel(tileAtlas, linearSampler, uv, q.layerIndex, 0.0);
  let near = textureSampleLevel(tileAtlas, nearestSampler, uv, q.layerIndex, 0.0);
  return select(near, lin, vp.smoothing != 0u);
}
`,
});

export const CLAHE_COMPUTE_AND_PRESENT_WGSL = tgpu.resolve({
  externals: {
    ClaheUniforms: ClaheUniformsSchema,
  },
  template: `
@group(0) @binding(0) var<uniform> params: ClaheUniforms;
@group(0) @binding(1) var viewportTex: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> globalHist: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> cdfTable: array<u32>;
@group(0) @binding(4) var<storage, read> toneLut: array<u32>;

var<workgroup> wgHist: array<atomic<u32>, 256>;
var<workgroup> wgTileOwner: u32;
var<workgroup> wgMixedTiles: atomic<u32>;

@compute @workgroup_size(16, 16)
fn buildHistogram(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_index) lid: u32,
  @builtin(workgroup_id) wgid: vec3<u32>,
) {
  atomicStore(&wgHist[lid], 0u);
  if (lid == 0u) {
    atomicStore(&wgMixedTiles, 0u);
    let tileW = f32(params.width) / f32(params.tilesX);
    let tileH = f32(params.height) / f32(params.tilesY);
    let x0 = wgid.x * 16u;
    let y0 = wgid.y * 16u;
    let x1 = min(params.width - 1u, x0 + 15u);
    let y1 = min(params.height - 1u, y0 + 15u);
    let tx0 = min(params.tilesX - 1u, u32(floor(f32(x0) / tileW)));
    let ty0 = min(params.tilesY - 1u, u32(floor(f32(y0) / tileH)));
    let tx1 = min(params.tilesX - 1u, u32(floor(f32(x1) / tileW)));
    let ty1 = min(params.tilesY - 1u, u32(floor(f32(y1) / tileH)));
    wgTileOwner = ty0 * params.tilesX + tx0;
    if (tx0 != tx1 || ty0 != ty1) {
      atomicStore(&wgMixedTiles, 1u);
    }
  }
  workgroupBarrier();

  let mixed = atomicLoad(&wgMixedTiles);
  if (gid.x < params.width && gid.y < params.height) {
    let px = textureLoad(viewportTex, vec2<i32>(i32(gid.x), i32(gid.y)), 0);
    let a = u32(floor(px.a * 255.0 + 0.5));
    if (a > 0u) {
      let r = u32(floor(px.r * 255.0 + 0.5));
      let g = u32(floor(px.g * 255.0 + 0.5));
      let b = u32(floor(px.b * 255.0 + 0.5));
      let luma = min(255u, (77u * r + 150u * g + 29u * b) >> 8u);
      if (mixed == 0u) {
        atomicAdd(&wgHist[luma], 1u);
      } else {
        let tileW = f32(params.width) / f32(params.tilesX);
        let tileH = f32(params.height) / f32(params.tilesY);
        let tx = min(params.tilesX - 1u, u32(floor(f32(gid.x) / tileW)));
        let ty = min(params.tilesY - 1u, u32(floor(f32(gid.y) / tileH)));
        let tileIdx = ty * params.tilesX + tx;
        atomicAdd(&globalHist[tileIdx * 256u + luma], 1u);
      }
    }
  }
  workgroupBarrier();

  if (mixed == 0u) {
    let c = atomicLoad(&wgHist[lid]);
    if (c > 0u) {
      atomicAdd(&globalHist[wgTileOwner * 256u + lid], c);
    }
  }
}

var<workgroup> scanBuf: array<u32, 256>;
var<workgroup> reduceCount: array<u32, 256>;
var<workgroup> reduceExcess: array<u32, 256>;

@compute @workgroup_size(256)
fn buildCdf(
  @builtin(workgroup_id) wgid: vec3<u32>,
  @builtin(local_invocation_index) bin: u32,
) {
  let tileIdx = wgid.x;
  let histIdx = tileIdx * 256u + bin;
  let rawCount = atomicExchange(&globalHist[histIdx], 0u);
  reduceCount[bin] = rawCount;
  workgroupBarrier();

  for (var stride = 128u; stride > 0u; stride = stride >> 1u) {
    if (bin < stride) {
      reduceCount[bin] = reduceCount[bin] + reduceCount[bin + stride];
    }
    workgroupBarrier();
  }
  let pixelCount = reduceCount[0];
  let safePixelCount = max(1u, pixelCount);

  let limit = max(1u, u32(floor((params.clipLimit * f32(safePixelCount)) / 256.0)));
  var clipped = rawCount;
  var excess = 0u;
  if (rawCount > limit) {
    excess = rawCount - limit;
    clipped = limit;
  }
  reduceExcess[bin] = excess;
  workgroupBarrier();

  for (var stride = 128u; stride > 0u; stride = stride >> 1u) {
    if (bin < stride) {
      reduceExcess[bin] = reduceExcess[bin] + reduceExcess[bin + stride];
    }
    workgroupBarrier();
  }
  let totalExcess = reduceExcess[0];
  let baseInc = totalExcess / 256u;
  let rem = totalExcess % 256u;
  scanBuf[bin] = clipped + baseInc + select(0u, 1u, bin < rem);
  workgroupBarrier();

  for (var offset = 1u; offset < 256u; offset = offset << 1u) {
    var addend = 0u;
    if (bin >= offset) {
      addend = scanBuf[bin - offset];
    }
    workgroupBarrier();
    scanBuf[bin] = scanBuf[bin] + addend;
    workgroupBarrier();
  }

  let running = scanBuf[bin];
  let mapped = min(255u, u32(floor((f32(running) * 255.0) / f32(safePixelCount) + 0.5)));
  cdfTable[histIdx] = select(mapped, bin, pixelCount == 0u);
}

@vertex
fn vsFullscreen(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
  var pos = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  return vec4<f32>(pos[vid], 0.0, 1.0);
}

fn evaluateEnhancedPixel(x: u32, y: u32) -> vec4<f32> {
  if (x >= params.width || y >= params.height) {
    return vec4<f32>(0.0);
  }
  let px = textureLoad(viewportTex, vec2<i32>(i32(x), i32(y)), 0);
  if (px.a <= 0.0) {
    return vec4<f32>(0.0);
  }
  let r = u32(floor(px.r * 255.0 + 0.5));
  let g = u32(floor(px.g * 255.0 + 0.5));
  let b = u32(floor(px.b * 255.0 + 0.5));

  if (params.claheEnabled == 0u || params.width < 4u || params.height < 4u) {
    let mapped = vec3<f32>(
      f32(toneLut[r]) / 255.0,
      f32(toneLut[g]) / 255.0,
      f32(toneLut[b]) / 255.0,
    );
    return vec4<f32>(mapped, px.a);
  }

  let tileW = f32(params.width) / f32(params.tilesX);
  let tileH = f32(params.height) / f32(params.tilesY);
  let fy = (f32(y) + 0.5) / tileH - 0.5;
  let fx = (f32(x) + 0.5) / tileW - 0.5;

  let maxTy = i32(params.tilesY) - 1;
  let maxTx = i32(params.tilesX) - 1;
  let ty0 = u32(clamp(i32(floor(fy)), 0, maxTy));
  let ty1 = min(params.tilesY - 1u, ty0 + 1u);
  let wy = select(clamp(fy - f32(ty0), 0.0, 1.0), 0.0, ty0 == ty1);

  let tx0 = u32(clamp(i32(floor(fx)), 0, maxTx));
  let tx1 = min(params.tilesX - 1u, tx0 + 1u);
  let wx = select(clamp(fx - f32(tx0), 0.0, 1.0), 0.0, tx0 == tx1);

  let luma = min(255u, (77u * r + 150u * g + 29u * b) >> 8u);
  let c00 = f32(cdfTable[(ty0 * params.tilesX + tx0) * 256u + luma]);
  let c10 = f32(cdfTable[(ty0 * params.tilesX + tx1) * 256u + luma]);
  let c01 = f32(cdfTable[(ty1 * params.tilesX + tx0) * 256u + luma]);
  let c11 = f32(cdfTable[(ty1 * params.tilesX + tx1) * 256u + luma]);
  let top = c00 + (c10 - c00) * wx;
  let bottom = c01 + (c11 - c01) * wx;
  let targetLuma = top + (bottom - top) * wy;

  var nr: f32;
  var ng: f32;
  var nb: f32;
  if (luma <= 1u) {
    let delta = targetLuma - f32(luma);
    nr = clamp(f32(r) + delta, 0.0, 255.0);
    ng = clamp(f32(g) + delta, 0.0, 255.0);
    nb = clamp(f32(b) + delta, 0.0, 255.0);
  } else {
    let ratio = clamp(targetLuma / f32(luma), 0.25, 3.5);
    nr = clamp(f32(r) * ratio, 0.0, 255.0);
    ng = clamp(f32(g) * ratio, 0.0, 255.0);
    nb = clamp(f32(b) * ratio, 0.0, 255.0);
  }

  let outRgb = vec3<f32>(
    f32(toneLut[u32(floor(nr + 0.5))]) / 255.0,
    f32(toneLut[u32(floor(ng + 0.5))]) / 255.0,
    f32(toneLut[u32(floor(nb + 0.5))]) / 255.0,
  );
  return vec4<f32>(outRgb, px.a);
}

@fragment
fn fsPresentPremultiplied(@builtin(position) fragPos: vec4<f32>) -> @location(0) vec4<f32> {
  let c = evaluateEnhancedPixel(u32(fragPos.x), u32(fragPos.y));
  return vec4<f32>(c.rgb * c.a, c.a);
}

@fragment
fn fsPresentStraightRgba(@builtin(position) fragPos: vec4<f32>) -> @location(0) vec4<f32> {
  return evaluateEnhancedPixel(u32(fragPos.x), u32(fragPos.y));
}
`,
});

export interface WebGpuExternalVideoInput {
  readonly source: ExternalVideoSource;
  readonly width: number;
  readonly height: number;
  readonly frameToken: string | number;
  readonly closeSourceAfterSubmit?: boolean;
}

export interface WebGpuRetainedExternalFrame {
  readonly frameToken: string | number;
  readonly width: number;
  readonly height: number;
}

export interface WebGpuClaheFrameRequest {
  readonly sourceIdentity: string;
  readonly viewport: GpuViewportTransform;
  readonly baseImage: CanvasImageSource | null;
  readonly externalVideo?: WebGpuExternalVideoInput | null;
  readonly retainedExternalFrame?: WebGpuRetainedExternalFrame | null;
  readonly rasterFrame?: Extract<MediaRasterFrame, { kind: "scalar16" | "multiband" }> | null;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly tiles: readonly GpuTileDrawEntry[];
  readonly smoothing: boolean;
  readonly enhanceParams: MediaEnhanceFullParams;
  readonly vectorMaskOverlay?: VectorMaskGpuPass | null;
}

export type WebGpuSurfaceFrame =
  | WebGpuClaheFrameRequest
  | {
      readonly overlayOnly: true;
      readonly viewport: GpuViewportTransform;
      readonly vectorMaskOverlay: VectorMaskGpuPass;
      readonly externalVideo?: never;
    };

function measureImageDimensions(
  source: CanvasImageSource,
  fallbackW: number,
  fallbackH: number,
): { width: number; height: number } {
  if (typeof HTMLImageElement !== "undefined" && source instanceof HTMLImageElement) {
    return {
      width: source.naturalWidth || source.width || fallbackW,
      height: source.naturalHeight || source.height || fallbackH,
    };
  }
  if (typeof HTMLVideoElement !== "undefined" && source instanceof HTMLVideoElement) {
    return {
      width: source.videoWidth || source.width || fallbackW,
      height: source.videoHeight || source.height || fallbackH,
    };
  }
  const sized = source as { width?: number; height?: number };
  return {
    width: typeof sized.width === "number" && sized.width > 0 ? sized.width : fallbackW,
    height: typeof sized.height === "number" && sized.height > 0 ? sized.height : fallbackH,
  };
}

function packUint16ToUint32Words(src: Uint16Array): Uint32Array {
  const wordCount = Math.ceil(src.length / 2);
  const words = new Uint32Array(Math.max(1, wordCount));
  for (let i = 0; i < src.length; i += 2) {
    const lo = src[i] ?? 0;
    const hi = src[i + 1] ?? 0;
    words[i >> 1] = (lo & 0xffff) | ((hi & 0xffff) << 16);
  }
  return words;
}

export interface WebGpuUnderlayReadbackResult {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

type ReadbackCapableCanvas = HTMLCanvasElement & {
  __readbackUnderlayPixels?: () => Promise<WebGpuUnderlayReadbackResult | null>;
};

export class WebGpuClaheSurfaceRenderer {
  private readonly runtime: WorkbenchGpuRuntime;
  private readonly session: WorkbenchGpuReadySession;
  private readonly canvas: HTMLCanvasElement;
  private readonly context: GPUCanvasContext;
  private readonly atlas: GpuTileAtlas;
  private readonly atlasBudget: ExternalMediaCacheHandle;
  private readonly bufferBudget;

  private readonly vpUniform;
  private readonly claheUniform;
  private readonly rasterNormUniform;
  private readonly toneLutReadonly;
  private readonly globalHistMutable;
  private readonly cdfTableMutable;

  private readonly quadBuffer;
  private readonly quadData;
  private readonly quadWords;

  private readonly linearSampler: GPUSampler;
  private readonly nearestSampler: GPUSampler;
  private readonly fallback1x1Tex: GPUTexture;
  private readonly fallbackTileView: GPUTextureView;
  private baseTex: GPUTexture | null = null;
  private baseTexKey = "";
  private baseTexWidth = 1;
  private baseTexHeight = 1;

  private viewportTex: GPUTexture | null = null;
  private curPhysW = 0;
  private curPhysH = 0;
  private lastLutKey = "";

  private readonly tileCompositeBgl: GPUBindGroupLayout;
  private readonly tileCompositePipeline: GPURenderPipeline;
  private readonly claheBgl: GPUBindGroupLayout;
  private readonly histPipeline: GPUComputePipeline;
  private readonly cdfPipeline: GPUComputePipeline;
  private readonly presentSwapPipeline: GPURenderPipeline;
  private readonly presentStraightRgbaPipeline: GPURenderPipeline;
  private readonly rasterNormalizeBgl: GPUBindGroupLayout;
  private readonly rasterNormalizePipeline: GPUComputePipeline;

  private claheBindings: { source: GPUTexture; group: GPUBindGroup } | null = null;
  private externalVideoBlitter: VideoExternalTextureBlitter | null = null;
  private lastReadbackRequest: WebGpuSurfaceFrame | null = null;
  private disposed = false;

  constructor(
    runtime: WorkbenchGpuRuntime,
    session: WorkbenchGpuReadySession,
    canvas: HTMLCanvasElement,
  ) {
    this.runtime = runtime;
    this.session = session;
    this.canvas = canvas;
    (this.canvas as ReadbackCapableCanvas).__readbackUnderlayPixels = () =>
      this.readbackLastFrameRgba();

    const { root, device, preferredFormat } = session;
    this.context = root.configureContext({
      canvas,
      format: preferredFormat,
      alphaMode: "premultiplied",
    });

    this.atlas = new GpuTileAtlas({
      device,
      onVramBytesChange: (bytes) => this.atlasBudget.syncBytes(bytes),
    });

    this.vpUniform = root.createUniform(ViewportUniformsSchema);
    this.claheUniform = root.createUniform(ClaheUniformsSchema);
    this.rasterNormUniform = root.createUniform(RasterNormalizeUniformsSchema);
    this.toneLutReadonly = root.createReadonly(ToneLutSchema);
    this.globalHistMutable = root.createMutable(GlobalHistogramSchema);
    this.cdfTableMutable = root.createMutable(CdfTableSchema);
    const quadCapacity = this.atlas.capacity + 1;
    this.quadData = new Float32Array((quadCapacity * QUAD_BYTES) / 4);
    this.quadWords = new Uint32Array(this.quadData.buffer);
    this.quadBuffer = root
      .createBuffer(d.arrayOf(TileQuadInstanceSchema, quadCapacity))
      .$usage("storage");

    this.linearSampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    this.nearestSampler = device.createSampler({ magFilter: "nearest", minFilter: "nearest" });
    this.fallback1x1Tex = device.createTexture({
      label: "workbench-gpu-composite-fallback",
      size: [1, 1, 1],
      format: "rgba8unorm",
      usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING,
    });
    this.fallbackTileView = this.fallback1x1Tex.createView({ dimension: "2d-array" });

    const tileMod = device.createShaderModule({ code: TILE_COMPOSITE_WGSL });
    const claheMod = device.createShaderModule({ code: CLAHE_COMPUTE_AND_PRESENT_WGSL });
    const normMod = device.createShaderModule({ code: RASTER_NORMALIZE_WGSL });

    this.tileCompositeBgl = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPU_SHADER_STAGE.VERTEX | GPU_SHADER_STAGE.FRAGMENT,
          buffer: { type: "uniform" },
        },
        {
          binding: 1,
          visibility: GPU_SHADER_STAGE.VERTEX | GPU_SHADER_STAGE.FRAGMENT,
          buffer: { type: "read-only-storage" },
        },
        { binding: 2, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
        { binding: 3, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "non-filtering" } },
        { binding: 4, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float" } },
        {
          binding: 5,
          visibility: GPU_SHADER_STAGE.FRAGMENT,
          texture: { sampleType: "float", viewDimension: "2d-array" },
        },
      ],
    });

    this.tileCompositePipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.tileCompositeBgl] }),
      vertex: { module: tileMod, entryPoint: "vsTileComposite" },
      fragment: {
        module: tileMod,
        entryPoint: "fsTileComposite",
        targets: [
          {
            format: "rgba8unorm",
            blend: {
              color: {
                srcFactor: "src-alpha",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
              alpha: {
                srcFactor: "one",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
            },
          },
        ],
      },
      primitive: { topology: "triangle-list" },
    });

    this.claheBgl = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPU_SHADER_STAGE.COMPUTE | GPU_SHADER_STAGE.FRAGMENT,
          buffer: { type: "uniform" },
        },
        {
          binding: 1,
          visibility: GPU_SHADER_STAGE.COMPUTE | GPU_SHADER_STAGE.FRAGMENT,
          texture: { sampleType: "unfilterable-float" },
        },
        { binding: 2, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "storage" } },
        {
          binding: 3,
          visibility: GPU_SHADER_STAGE.COMPUTE | GPU_SHADER_STAGE.FRAGMENT,
          buffer: { type: "storage" },
        },
        {
          binding: 4,
          visibility: GPU_SHADER_STAGE.FRAGMENT,
          buffer: { type: "read-only-storage" },
        },
      ],
    });
    const claheLayout = device.createPipelineLayout({ bindGroupLayouts: [this.claheBgl] });

    this.histPipeline = device.createComputePipeline({
      layout: claheLayout,
      compute: { module: claheMod, entryPoint: "buildHistogram" },
    });
    this.cdfPipeline = device.createComputePipeline({
      layout: claheLayout,
      compute: { module: claheMod, entryPoint: "buildCdf" },
    });
    this.presentSwapPipeline = device.createRenderPipeline({
      layout: claheLayout,
      vertex: { module: claheMod, entryPoint: "vsFullscreen" },
      fragment: {
        module: claheMod,
        entryPoint: "fsPresentPremultiplied",
        targets: [{ format: preferredFormat }],
      },
      primitive: { topology: "triangle-list" },
    });
    this.presentStraightRgbaPipeline = device.createRenderPipeline({
      layout: claheLayout,
      vertex: { module: claheMod, entryPoint: "vsFullscreen" },
      fragment: {
        module: claheMod,
        entryPoint: "fsPresentStraightRgba",
        targets: [{ format: "rgba8unorm" }],
      },
      primitive: { topology: "triangle-list" },
    });

    this.rasterNormalizeBgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "read-only-storage" } },
        {
          binding: 5,
          visibility: GPU_SHADER_STAGE.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba8unorm" },
        },
      ],
    });
    this.rasterNormalizePipeline = device.createComputePipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.rasterNormalizeBgl] }),
      compute: { module: normMod, entryPoint: "normalizeMain" },
    });
    this.atlasBudget = this.runtime.registerTileAtlas((target) => this.atlas.evictToBytes(target));
    this.bufferBudget = this.runtime.registerBuffers();
    this.syncTotalBufferBytes();
  }

  private syncTotalBufferBytes(): void {
    if (this.disposed) return;
    const viewportBytes = this.curPhysW * this.curPhysH * 4;
    const baseBytes = this.baseTex ? this.baseTexWidth * this.baseTexHeight * 4 : 0;
    this.bufferBudget.sync({
      kind: "media",
      bytes: viewportBytes + baseBytes + FIXED_BYTES + this.quadData.byteLength,
    });
  }

  private ensureViewportSize(physW: number, physH: number): void {
    const { device } = this.session;
    if (this.viewportTex && this.curPhysW === physW && this.curPhysH === physH) return;
    this.viewportTex?.destroy();
    this.curPhysW = physW;
    this.curPhysH = physH;
    this.viewportTex = device.createTexture({
      label: "workbench-gpu-viewport-rgba",
      size: [physW, physH],
      format: "rgba8unorm",
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.TEXTURE_BINDING,
    });
    this.syncTotalBufferBytes();
  }

  private getClaheBindings(source: GPUTexture): GPUBindGroup {
    if (this.claheBindings?.source === source) return this.claheBindings.group;
    const { root, device } = this.session;
    const group = device.createBindGroup({
      layout: this.claheBgl,
      entries: [
        { binding: 0, resource: { buffer: root.unwrap(this.claheUniform.buffer) } },
        { binding: 1, resource: source.createView() },
        { binding: 2, resource: { buffer: root.unwrap(this.globalHistMutable.buffer) } },
        { binding: 3, resource: { buffer: root.unwrap(this.cdfTableMutable.buffer) } },
        { binding: 4, resource: { buffer: root.unwrap(this.toneLutReadonly.buffer) } },
      ],
    });
    this.claheBindings = { source, group };
    return group;
  }

  private ensureBaseTextureForImage(
    sourceIdentity: string,
    baseImage: CanvasImageSource,
    fallbackW: number,
    fallbackH: number,
  ): boolean {
    const { device } = this.session;
    const dims = measureImageDimensions(baseImage, fallbackW, fallbackH);
    const maxDim = device.limits?.maxTextureDimension2D ?? 8192;
    if (dims.width <= 0 || dims.height <= 0 || dims.width > maxDim || dims.height > maxDim) {
      return false;
    }
    const nextKey = `bitmap::${sourceIdentity}::${dims.width}x${dims.height}`;
    if (
      this.baseTex &&
      this.baseTexKey === nextKey &&
      this.baseTexWidth === dims.width &&
      this.baseTexHeight === dims.height
    ) {
      const isImmutable =
        (typeof ImageBitmap !== "undefined" && baseImage instanceof ImageBitmap) ||
        (typeof HTMLImageElement !== "undefined" && baseImage instanceof HTMLImageElement);
      if (isImmutable) return true;
    }

    if (
      !this.baseTex ||
      this.baseTexWidth !== dims.width ||
      this.baseTexHeight !== dims.height ||
      ((this.baseTex.usage ?? GPU_TEXTURE_USAGE.COPY_DST) & GPU_TEXTURE_USAGE.COPY_DST) === 0
    ) {
      this.baseTex?.destroy();
      this.baseTexWidth = dims.width;
      this.baseTexHeight = dims.height;
      this.baseTex = device.createTexture({
        label: "workbench-gpu-base-image",
        size: [dims.width, dims.height],
        format: "rgba8unorm",
        usage:
          GPU_TEXTURE_USAGE.TEXTURE_BINDING |
          GPU_TEXTURE_USAGE.COPY_DST |
          GPU_TEXTURE_USAGE.RENDER_ATTACHMENT,
      });
    }

    device.queue.copyExternalImageToTexture(
      { source: baseImage as GPUCopyExternalImageSource },
      { texture: this.baseTex },
      [dims.width, dims.height],
    );
    this.baseTexKey = nextKey;
    this.syncTotalBufferBytes();
    return true;
  }

  private uploadScientificRasterToBaseTexture(
    sourceIdentity: string,
    frame: Extract<MediaRasterFrame, { kind: "scalar16" | "multiband" }>,
  ): boolean {
    const { root, device } = this.session;
    const maxDim = device.limits?.maxTextureDimension2D ?? 8192;
    if (frame.width <= 0 || frame.height <= 0 || frame.width > maxDim || frame.height > maxDim) {
      return false;
    }
    const paramKey =
      frame.kind === "scalar16"
        ? `s16::${sourceIdentity}::${frame.width}x${frame.height}::${frame.windowCenter}::${frame.windowWidth}`
        : `mb::${sourceIdentity}::${frame.width}x${frame.height}::${frame.rgbIndices.join(",")}::${frame.min}::${frame.max}`;
    if (this.baseTex && this.baseTexKey === paramKey) {
      return true;
    }

    if (
      !this.baseTex ||
      this.baseTexWidth !== frame.width ||
      this.baseTexHeight !== frame.height ||
      !(this.baseTex.usage & GPU_TEXTURE_USAGE.STORAGE_BINDING)
    ) {
      this.baseTex?.destroy();
      this.baseTexWidth = frame.width;
      this.baseTexHeight = frame.height;
      this.baseTex = device.createTexture({
        label: "workbench-gpu-scientific-base",
        size: [frame.width, frame.height],
        format: "rgba8unorm",
        usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.STORAGE_BINDING,
      });
    }

    const dummyBuf = device.createBuffer({
      size: 16,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
    });
    const tempBuffers: GPUBuffer[] = [dummyBuf];

    let s16Buf = dummyBuf;
    let rBuf = dummyBuf;
    let gBuf = dummyBuf;
    let bBuf = dummyBuf;

    if (frame.kind === "scalar16") {
      const packed = packUint16ToUint32Words(frame.data);
      s16Buf = device.createBuffer({
        size: Math.max(16, packed.byteLength),
        usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
      });
      device.queue.writeBuffer(s16Buf, 0, packed.buffer, packed.byteOffset, packed.byteLength);
      tempBuffers.push(s16Buf);
      const low = frame.windowCenter - frame.windowWidth / 2;
      const span = Math.max(1e-6, frame.windowWidth);
      this.rasterNormUniform.write({
        width: frame.width,
        height: frame.height,
        mode: 0,
        _pad0: 0,
        lowValue: low,
        invSpan: 1 / span,
        _pad1: d.vec2f(0, 0),
      });
    } else {
      const [ri, gi, bi] = frame.rgbIndices;
      const pixelCount = frame.width * frame.height;
      const makeBand = (arr: Float32Array | undefined): GPUBuffer => {
        const src = arr && arr.length >= pixelCount ? arr : new Float32Array(pixelCount);
        const buf = device.createBuffer({
          size: Math.max(16, src.byteLength),
          usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
        });
        device.queue.writeBuffer(buf, 0, src.buffer, src.byteOffset, src.byteLength);
        tempBuffers.push(buf);
        return buf;
      };
      rBuf = makeBand(frame.bands[ri]);
      gBuf = makeBand(frame.bands[gi]);
      bBuf = makeBand(frame.bands[bi]);
      const span = Math.max(1e-6, frame.max - frame.min);
      this.rasterNormUniform.write({
        width: frame.width,
        height: frame.height,
        mode: 1,
        _pad0: 0,
        lowValue: frame.min,
        invSpan: 1 / span,
        _pad1: d.vec2f(0, 0),
      });
    }

    const bg = device.createBindGroup({
      layout: this.rasterNormalizeBgl,
      entries: [
        { binding: 0, resource: { buffer: root.unwrap(this.rasterNormUniform.buffer) } },
        { binding: 1, resource: { buffer: s16Buf } },
        { binding: 2, resource: { buffer: rBuf } },
        { binding: 3, resource: { buffer: gBuf } },
        { binding: 4, resource: { buffer: bBuf } },
        { binding: 5, resource: this.baseTex.createView() },
      ],
    });
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(this.rasterNormalizePipeline);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(Math.ceil(frame.width / 16), Math.ceil(frame.height / 16));
    pass.end();
    device.queue.submit([enc.finish()]);
    for (const buf of tempBuffers) buf.destroy();

    this.baseTexKey = paramKey;
    this.syncTotalBufferBytes();
    return true;
  }

  private getOrCreateExternalBlitter(): VideoExternalTextureBlitter {
    if (!this.externalVideoBlitter) {
      this.externalVideoBlitter = new VideoExternalTextureBlitter(this.session.device);
    }
    return this.externalVideoBlitter;
  }

  getExternalVideoBlitStats(): VideoExternalBlitStats {
    return (
      this.externalVideoBlitter?.getStats() ?? {
        ingestedFrames: 0,
        closedVideoFrames: 0,
        importFailures: 0,
      }
    );
  }

  hasRetainedExternalVideoFrame(
    sourceIdentity: string,
    frameToken: string | number,
    width: number,
    height: number,
  ): boolean {
    const extW = Math.max(1, Math.floor(width));
    const extH = Math.max(1, Math.floor(height));
    return (
      this.baseTex !== null &&
      this.baseTexKey === `video-ext::${sourceIdentity}::${frameToken}::${extW}x${extH}`
    );
  }

  private ensureExternalVideoBaseTexture(width: number, height: number): boolean {
    const { device } = this.session;
    const extW = Math.max(1, Math.floor(width));
    const extH = Math.max(1, Math.floor(height));
    const maxDim = device.limits?.maxTextureDimension2D ?? 8192;
    if (extW <= 0 || extH <= 0 || extW > maxDim || extH > maxDim) {
      return false;
    }
    const requiredUsage =
      GPU_TEXTURE_USAGE.TEXTURE_BINDING |
      GPU_TEXTURE_USAGE.COPY_DST |
      GPU_TEXTURE_USAGE.RENDER_ATTACHMENT;
    if (
      !this.baseTex ||
      this.baseTexWidth !== extW ||
      this.baseTexHeight !== extH ||
      ((this.baseTex.usage ?? requiredUsage) & GPU_TEXTURE_USAGE.RENDER_ATTACHMENT) === 0
    ) {
      this.baseTex?.destroy();
      this.baseTexWidth = extW;
      this.baseTexHeight = extH;
      this.baseTex = device.createTexture({
        label: "workbench-gpu-video-external-base",
        size: [extW, extH],
        format: "rgba8unorm",
        usage: requiredUsage,
      });
    }
    return true;
  }

  private finalizeExternalVideoSource(
    externalVideo: WebGpuExternalVideoInput | null | undefined,
  ): void {
    if (!externalVideo) return;
    const shouldClose =
      externalVideo.closeSourceAfterSubmit ?? isVideoFrameInstance(externalVideo.source);
    if (shouldClose && isVideoFrameInstance(externalVideo.source)) {
      if (closeVideoFrameDeterministically(externalVideo.source)) {
        this.runtime.recordVideoExternalTelemetry({ closed: 1 });
      }
    }
  }

  private encodeViewportComposite(
    enc: GPUCommandEncoder,
    request: WebGpuClaheFrameRequest,
    hasBaseQuad: boolean,
    physW: number,
    physH: number,
  ): GPUCommandEncoder | null {
    const { root, device } = this.session;
    const { viewport, imageWidth, imageHeight, tiles, smoothing } = request;
    this.ensureViewportSize(physW, physH);
    const batchSize = this.atlas.prepareFrame(tiles);
    if (tiles.length ? !batchSize : !hasBaseQuad) return null;
    const atlasView = tiles.length ? this.atlas.getView() : null;
    this.vpUniform.write({
      canvasSize: d.vec2f(physW, physH),
      pan: d.vec2f(viewport.panX * viewport.dpr, viewport.panY * viewport.dpr),
      scale: viewport.scale * viewport.dpr,
      smoothing: smoothing ? 1 : 0,
      atlasSize: atlasView ? d.vec2f(this.atlas.atlasWidth, this.atlas.atlasHeight) : d.vec2f(1, 1),
    });

    const tileBg = device.createBindGroup({
      layout: this.tileCompositeBgl,
      entries: [
        { binding: 0, resource: { buffer: root.unwrap(this.vpUniform.buffer) } },
        { binding: 1, resource: { buffer: root.unwrap(this.quadBuffer) } },
        { binding: 2, resource: this.linearSampler },
        { binding: 3, resource: this.nearestSampler },
        { binding: 4, resource: (this.baseTex ?? this.fallback1x1Tex).createView() },
        { binding: 5, resource: atlasView ?? this.fallbackTileView },
      ],
    });

    const viewportView = this.viewportTex!.createView();
    const f32 = this.quadData;
    const u32 = this.quadWords;
    let start = 0;
    do {
      let count = 0;
      if (start === 0 && hasBaseQuad) {
        f32[0] = f32[1] = f32[4] = f32[5] = 0;
        f32[2] = imageWidth;
        f32[3] = imageHeight;
        f32[6] = f32[8] = this.baseTexWidth;
        f32[7] = f32[9] = this.baseTexHeight;
        u32[10] = u32[11] = 0;
        count++;
      }
      const end = Math.min(tiles.length, start + batchSize);
      for (let i = start; i < end; i++) {
        const tile = tiles[i];
        const layer = this.atlas.ensureTileLayer(request.sourceIdentity, tile);
        if (layer === null) return null;
        const offset = count * 12;
        f32[offset] = tile.world.x;
        f32[offset + 1] = tile.world.y;
        f32[offset + 2] = tile.world.width;
        f32[offset + 3] = tile.world.height;
        f32[offset + 4] = tile.crop.x;
        f32[offset + 5] = tile.crop.y;
        f32[offset + 6] = tile.crop.width;
        f32[offset + 7] = tile.crop.height;
        f32[offset + 8] = tile.decodedWidth;
        f32[offset + 9] = tile.decodedHeight;
        u32[offset + 10] = layer;
        u32[offset + 11] = 1;
        count++;
      }
      device.queue.writeBuffer(root.unwrap(this.quadBuffer), 0, f32.buffer, 0, count * QUAD_BYTES);
      const tilePass = enc.beginRenderPass({
        colorAttachments: [
          {
            view: viewportView,
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: start === 0 ? "clear" : "load",
            storeOp: "store",
          },
        ],
      });
      tilePass.setPipeline(this.tileCompositePipeline);
      tilePass.setBindGroup(0, tileBg);
      tilePass.draw(6, count);
      tilePass.end();
      start = end;
      if (start < tiles.length) {
        device.queue.submit([enc.finish()]);
        this.atlas.beginFrame();
        enc = device.createCommandEncoder();
      }
    } while (start < tiles.length);

    return enc;
  }

  private encodePasses(
    request: WebGpuSurfaceFrame,
    targetView: GPUTextureView,
    presentPipeline: GPURenderPipeline,
  ): GPUCommandEncoder | null {
    if (this.disposed) return null;
    const { device } = this.session;
    const useRgba8Format = presentPipeline === this.presentStraightRgbaPipeline;
    if ("overlayOnly" in request) {
      const encoder = device.createCommandEncoder();
      request.vectorMaskOverlay.encodeColorOverlayPass(encoder, targetView, request.viewport, {
        useRgba8Format,
        clear: true,
      });
      return encoder;
    }
    const {
      viewport,
      baseImage,
      externalVideo,
      retainedExternalFrame,
      rasterFrame,
      imageWidth,
      imageHeight,
      tiles,
      enhanceParams,
    } = request;
    const physW = Math.max(1, Math.round(viewport.canvasWidth * viewport.dpr));
    const physH = Math.max(1, Math.round(viewport.canvasHeight * viewport.dpr));

    let enc = device.createCommandEncoder();
    let hasBaseQuad = false;
    if (externalVideo) {
      if (this.ensureExternalVideoBaseTexture(externalVideo.width, externalVideo.height)) {
        const blitted = this.getOrCreateExternalBlitter().encodeBlitPass(
          enc,
          externalVideo.source,
          this.baseTex!.createView(),
        );
        if (blitted) {
          this.baseTexKey = `video-ext::${request.sourceIdentity}::${externalVideo.frameToken}::${this.baseTexWidth}x${this.baseTexHeight}`;
          this.syncTotalBufferBytes();
          this.runtime.recordVideoExternalTelemetry({ ingested: 1 });
          hasBaseQuad = true;
        } else {
          this.runtime.recordVideoExternalTelemetry({ failures: 1 });
        }
      } else {
        this.runtime.recordVideoExternalTelemetry({ failures: 1 });
      }
      if (!hasBaseQuad && baseImage) {
        hasBaseQuad = this.ensureBaseTextureForImage(
          request.sourceIdentity,
          baseImage,
          imageWidth,
          imageHeight,
        );
      }
    } else if (
      retainedExternalFrame &&
      this.hasRetainedExternalVideoFrame(
        request.sourceIdentity,
        retainedExternalFrame.frameToken,
        retainedExternalFrame.width,
        retainedExternalFrame.height,
      )
    ) {
      hasBaseQuad = true;
    } else if (rasterFrame) {
      hasBaseQuad = this.uploadScientificRasterToBaseTexture(request.sourceIdentity, rasterFrame);
    } else if (baseImage) {
      hasBaseQuad = this.ensureBaseTextureForImage(
        request.sourceIdentity,
        baseImage,
        imageWidth,
        imageHeight,
      );
    }

    const directVideo =
      (externalVideo || retainedExternalFrame) &&
      hasBaseQuad &&
      tiles.length === 0 &&
      viewport.panX === 0 &&
      viewport.panY === 0 &&
      viewport.scale * viewport.dpr === 1 &&
      imageWidth === physW &&
      imageHeight === physH &&
      this.baseTexWidth === physW &&
      this.baseTexHeight === physH;
    if (!directVideo) {
      const composite = this.encodeViewportComposite(enc, request, hasBaseQuad, physW, physH);
      if (!composite) return null;
      enc = composite;
    }
    const bindings = this.getClaheBindings(directVideo ? this.baseTex! : this.viewportTex!);

    const lutKey = `${enhanceParams.brightness}:${enhanceParams.contrast}:${enhanceParams.gamma}:${enhanceParams.invert}`;
    if (lutKey !== this.lastLutKey) {
      this.lastLutKey = lutKey;
      const byteLut = buildToneLut(enhanceParams);
      const lutWords = Array.from(byteLut, (v) => v);
      this.toneLutReadonly.write(lutWords);
    }

    const tilesX = Math.max(2, Math.min(16, Math.round(enhanceParams.clahe.tilesX)));
    const tilesY = Math.max(2, Math.min(16, Math.round(enhanceParams.clahe.tilesY)));
    const panPxX = viewport.panX * viewport.dpr;
    const panPxY = viewport.panY * viewport.dpr;
    const scalePx = viewport.scale * viewport.dpr;

    this.claheUniform.write({
      width: physW,
      height: physH,
      tilesX,
      tilesY,
      clipLimit: enhanceParams.clahe.clipLimit,
      claheEnabled: enhanceParams.clahe.enabled ? 1 : 0,
      imageBoundsMin: d.vec2f(panPxX, panPxY),
      imageBoundsMax: d.vec2f(panPxX + imageWidth * scalePx, panPxY + imageHeight * scalePx),
    });

    if (enhanceParams.clahe.enabled) {
      const cPass = enc.beginComputePass();
      cPass.setPipeline(this.histPipeline);
      cPass.setBindGroup(0, bindings);
      cPass.dispatchWorkgroups(Math.ceil(physW / 16), Math.ceil(physH / 16));
      cPass.setPipeline(this.cdfPipeline);
      cPass.setBindGroup(0, bindings);
      cPass.dispatchWorkgroups(tilesX * tilesY);
      cPass.end();
    }

    const outPass = enc.beginRenderPass({
      colorAttachments: [
        {
          view: targetView,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: "clear",
          storeOp: "store",
        },
      ],
    });
    outPass.setPipeline(presentPipeline);
    outPass.setBindGroup(0, bindings);
    outPass.draw(3);
    outPass.end();

    request.vectorMaskOverlay?.encodeColorOverlayPass(enc, targetView, viewport, {
      useRgba8Format,
    });

    return enc;
  }

  renderFrame(request: WebGpuSurfaceFrame): boolean {
    if (this.disposed) {
      this.finalizeExternalVideoSource(request.externalVideo);
      return false;
    }
    const t0 = performance.now();
    try {
      const physW = Math.max(1, Math.round(request.viewport.canvasWidth * request.viewport.dpr));
      const physH = Math.max(1, Math.round(request.viewport.canvasHeight * request.viewport.dpr));
      if (this.canvas.width !== physW) this.canvas.width = physW;
      if (this.canvas.height !== physH) this.canvas.height = physH;
      const swapView = this.context.getCurrentTexture().createView();
      const enc = this.encodePasses(request, swapView, this.presentSwapPipeline);
      if (!enc) return false;
      this.session.device.queue.submit([enc.finish()]);
      this.lastReadbackRequest = request.externalVideo
        ? {
            ...request,
            externalVideo: null,
            retainedExternalFrame: {
              frameToken: request.externalVideo.frameToken,
              width: request.externalVideo.width,
              height: request.externalVideo.height,
            },
          }
        : request;
      const submitMs = performance.now() - t0;
      this.runtime.recordFrameTelemetry({
        backend: "webgpu",
        mainSubmitMs: submitMs,
      });
      return true;
    } catch {
      return false;
    } finally {
      this.atlas.beginFrame();
      this.finalizeExternalVideoSource(request.externalVideo);
    }
  }

  async renderAndReadbackRgba(request: WebGpuSurfaceFrame): Promise<Uint8ClampedArray | null> {
    if (this.disposed) {
      this.finalizeExternalVideoSource(request.externalVideo);
      return null;
    }
    const { device } = this.session;
    const physW = Math.max(1, Math.round(request.viewport.canvasWidth * request.viewport.dpr));
    const physH = Math.max(1, Math.round(request.viewport.canvasHeight * request.viewport.dpr));
    const bytesPerRow = Math.ceil((physW * 4) / 256) * 256;
    const outTex = device.createTexture({
      size: [physW, physH],
      format: "rgba8unorm",
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.COPY_SRC,
    });
    const readBuf = device.createBuffer({
      size: bytesPerRow * physH,
      usage: GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.MAP_READ,
    });
    let closedSource = false;
    try {
      const enc = this.encodePasses(request, outTex.createView(), this.presentStraightRgbaPipeline);
      if (!enc) return null;
      enc.copyTextureToBuffer(
        { texture: outTex },
        { buffer: readBuf, bytesPerRow, rowsPerImage: physH },
        [physW, physH],
      );
      device.queue.submit([enc.finish()]);
      this.atlas.beginFrame();
      this.finalizeExternalVideoSource(request.externalVideo);
      closedSource = true;
      await readBuf.mapAsync(GPU_MAP_MODE.READ);
      const mapped = new Uint8Array(readBuf.getMappedRange());
      const out = new Uint8ClampedArray(physW * physH * 4);
      for (let y = 0; y < physH; y += 1) {
        out.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + physW * 4), y * physW * 4);
      }
      readBuf.unmap();
      return out;
    } finally {
      if (!closedSource) {
        this.atlas.beginFrame();
        this.finalizeExternalVideoSource(request.externalVideo);
      }
      readBuf.destroy();
      outTex.destroy();
    }
  }

  async readbackLastFrameRgba(): Promise<WebGpuUnderlayReadbackResult | null> {
    const req = this.lastReadbackRequest;
    if (!req || this.disposed) return null;
    const width = Math.max(1, Math.round(req.viewport.canvasWidth * req.viewport.dpr));
    const height = Math.max(1, Math.round(req.viewport.canvasHeight * req.viewport.dpr));
    const data = await this.renderAndReadbackRgba(req);
    return data ? { width, height, data } : null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.lastReadbackRequest = null;
    this.claheBindings = null;
    delete (this.canvas as ReadbackCapableCanvas).__readbackUnderlayPixels;
    this.atlas.dispose();
    this.atlasBudget.dispose();
    this.viewportTex?.destroy();
    this.viewportTex = null;
    this.baseTex?.destroy();
    this.baseTex = null;
    this.fallback1x1Tex.destroy();
    this.quadBuffer.destroy();
    this.vpUniform.buffer.destroy();
    this.claheUniform.buffer.destroy();
    this.rasterNormUniform.buffer.destroy();
    this.toneLutReadonly.buffer.destroy();
    this.globalHistMutable.buffer.destroy();
    this.cdfTableMutable.buffer.destroy();
    this.bufferBudget.dispose();
  }
}
