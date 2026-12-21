import tgpu from "typegpu";
import * as d from "typegpu/data";
import {
  buildToneLut,
  type MediaEnhanceFullParams,
  type MediaRasterFrame,
} from "../stage/shared/mediaImageEnhancer";
import type {
  GpuAtlasRegistrationHandle,
  GpuBufferRegistrationHandle,
  GpuCoreReadySession,
  GpuSessionResourceHost,
} from "./gpuDeviceSessionCore";
import {
  CdfTableSchema,
  ClaheUniformsSchema,
  GlobalHistogramSchema,
  GPU_BUFFER_USAGE,
  GPU_MAP_MODE,
  GPU_SHADER_STAGE,
  GPU_TEXTURE_USAGE,
  isImageBitmapInstance,
  RasterNormalizeUniformsSchema,
  TileQuadInstanceSchema,
  ToneLutSchema,
  ViewportUniformsSchema,
  type GpuMediaImageSource,
  type GpuSurfaceCanvas,
  type GpuViewportTransform,
} from "./schemas";
import type { Camera3DProjectionGpuPass } from "./Camera3DProjectionGpuPass";
import { GpuTileAtlas, type GpuResidentTileDrawEntry } from "./tileAtlas";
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

function resolveClaheWgsl(external: boolean): string {
  const textureBinding = external
    ? "@group(0) @binding(1) var viewportTex: texture_external;"
    : "@group(0) @binding(1) var viewportTex: texture_2d<f32>;";
  const loadTexel = external
    ? "return textureLoad(viewportTex, vec2<i32>(i32(x), i32(y)));"
    : "return textureLoad(viewportTex, vec2<i32>(i32(x), i32(y)), 0);";
  return tgpu.resolve({
    externals: {
      ClaheUniforms: ClaheUniformsSchema,
    },
    template: `
@group(0) @binding(0) var<uniform> params: ClaheUniforms;
${textureBinding}
@group(0) @binding(2) var<storage, read_write> globalHist: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> cdfTable: array<u32>;
@group(0) @binding(4) var<storage, read> toneLut: array<u32>;

fn loadViewportTexel(x: u32, y: u32) -> vec4<f32> {
  ${loadTexel}
}

var<workgroup> wgHist: array<atomic<u32>, 256>;
var<workgroup> wgTileOwner: u32;
var<workgroup> wgMixedTiles: atomic<u32>;

@compute @workgroup_size(16, 16)
fn buildHistogram(
  @builtin(local_invocation_id) lid2: vec3<u32>,
  @builtin(local_invocation_index) lid: u32,
  @builtin(workgroup_id) wgid: vec3<u32>,
) {
  atomicStore(&wgHist[lid], 0u);
  let x0 = wgid.x * 32u;
  let y0 = wgid.y * 32u;
  if (lid == 0u) {
    atomicStore(&wgMixedTiles, 0u);
    let tileW = f32(params.width) / f32(params.tilesX);
    let tileH = f32(params.height) / f32(params.tilesY);
    let x1 = min(params.width - 1u, x0 + 31u);
    let y1 = min(params.height - 1u, y0 + 31u);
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
  let tileW = f32(params.width) / f32(params.tilesX);
  let tileH = f32(params.height) / f32(params.tilesY);
  for (var dy = 0u; dy < 32u; dy += 16u) {
    let py = y0 + lid2.y + dy;
    if (py >= params.height) {
      continue;
    }
    for (var dx = 0u; dx < 32u; dx += 16u) {
      let pxCoord = x0 + lid2.x + dx;
      if (pxCoord >= params.width) {
        continue;
      }
      let px = loadViewportTexel(pxCoord, py);
      let a = u32(floor(px.a * 255.0 + 0.5));
      if (a > 0u) {
        let r = u32(floor(px.r * 255.0 + 0.5));
        let g = u32(floor(px.g * 255.0 + 0.5));
        let b = u32(floor(px.b * 255.0 + 0.5));
        let luma = min(255u, (77u * r + 150u * g + 29u * b) >> 8u);
        if (mixed == 0u) {
          atomicAdd(&wgHist[luma], 1u);
        } else {
          let tx = min(params.tilesX - 1u, u32(floor(f32(pxCoord) / tileW)));
          let ty = min(params.tilesY - 1u, u32(floor(f32(py) / tileH)));
          let tileIdx = ty * params.tilesX + tx;
          atomicAdd(&globalHist[tileIdx * 256u + luma], 1u);
        }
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
  let px = loadViewportTexel(x, y);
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
}

export const CLAHE_COMPUTE_AND_PRESENT_WGSL = resolveClaheWgsl(false);
export const CLAHE_EXTERNAL_COMPUTE_AND_PRESENT_WGSL = resolveClaheWgsl(true);

export const EXTERNAL_VIEWPORT_COMPOSITE_WGSL = tgpu.resolve({
  externals: {
    ViewportUniforms: ViewportUniformsSchema,
  },
  template: `
@group(0) @binding(0) var<uniform> vp: ViewportUniforms;
@group(0) @binding(1) var linearSampler: sampler;
@group(0) @binding(2) var extTex: texture_external;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vsExternalViewport(@builtin(vertex_index) vid: u32) -> VsOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0),
  );
  let c = corners[vid];
  let worldPos = c * vp.atlasSize;
  let screenPx = worldPos * vp.scale + vp.pan;
  let ndc = vec2<f32>(
    (screenPx.x / vp.canvasSize.x) * 2.0 - 1.0,
    1.0 - (screenPx.y / vp.canvasSize.y) * 2.0,
  );
  var out: VsOut;
  out.pos = vec4<f32>(ndc, 0.0, 1.0);
  out.uv = c;
  return out;
}

@fragment
fn fsExternalViewport(in: VsOut) -> @location(0) vec4<f32> {
  if (vp.smoothing == 0u) {
    let dims = textureDimensions(extTex);
    let coord = clamp(
      vec2<i32>(floor(in.uv * vec2<f32>(dims))),
      vec2<i32>(0),
      vec2<i32>(dims) - vec2<i32>(1),
    );
    return textureLoad(extTex, coord);
  }
  return textureSampleBaseClampToEdge(extTex, linearSampler, in.uv);
}
`,
});

export interface WebGpuExternalVideoInput {
  readonly source: ExternalVideoSource;
  readonly width: number;
  readonly height: number;
  readonly frameToken: string | number;
  readonly closeSourceAfterSubmit?: boolean;
  readonly retainFrame?: boolean;
}

export interface WebGpuRetainedExternalFrame {
  readonly frameToken: string | number;
  readonly width: number;
  readonly height: number;
}

export interface WebGpuClaheFrameRequest {
  readonly sourceIdentity: string;
  readonly baseImageKey?: string | null;
  readonly viewport: GpuViewportTransform;
  readonly baseImage: GpuMediaImageSource | null;
  readonly externalVideo?: WebGpuExternalVideoInput | null;
  readonly retainedExternalFrame?: WebGpuRetainedExternalFrame | null;
  readonly retainBaseTexture?: boolean;
  readonly rasterFrame?: Extract<MediaRasterFrame, { kind: "scalar16" | "multiband" }> | null;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly tiles: readonly GpuResidentTileDrawEntry[];
  readonly smoothing: boolean;
  readonly enhanceParams: MediaEnhanceFullParams;
  readonly vectorMaskOverlay?: VectorMaskGpuPass | null;
  readonly camera3dProjectionOverlay?: Camera3DProjectionGpuPass | null;
}

export type WebGpuSurfaceFrame =
  | WebGpuClaheFrameRequest
  | {
      readonly overlayOnly: true;
      readonly viewport: GpuViewportTransform;
      readonly vectorMaskOverlay?: VectorMaskGpuPass | null;
      readonly camera3dProjectionOverlay?: Camera3DProjectionGpuPass | null;
      readonly externalVideo?: never;
    };

function measureImageDimensions(
  source: GpuMediaImageSource,
  fallbackW: number,
  fallbackH: number,
): { width: number; height: number } {
  if (isVideoFrameInstance(source)) {
    return {
      width: source.displayWidth || source.codedWidth || fallbackW,
      height: source.displayHeight || source.codedHeight || fallbackH,
    };
  }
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

type ReadbackCapableCanvas = GpuSurfaceCanvas & {
  __readbackUnderlayPixels?: () => Promise<WebGpuUnderlayReadbackResult | null>;
};

function attachCanvasReadbackHook(
  canvas: GpuSurfaceCanvas,
  readback: () => Promise<WebGpuUnderlayReadbackResult | null>,
): boolean {
  if (typeof canvas !== "object" || canvas === null || !Object.isExtensible(canvas)) {
    return false;
  }
  try {
    (canvas as ReadbackCapableCanvas).__readbackUnderlayPixels = readback;
    return true;
  } catch {
    return false;
  }
}

function detachCanvasReadbackHook(canvas: GpuSurfaceCanvas): void {
  try {
    delete (canvas as ReadbackCapableCanvas).__readbackUnderlayPixels;
  } catch {
    void 0;
  }
}

export class WebGpuClaheSurfaceRenderer {
  private readonly runtime: GpuSessionResourceHost;
  private readonly session: GpuCoreReadySession;
  private readonly canvas: GpuSurfaceCanvas;
  private readonly hasReadbackHook: boolean;
  private readonly context: GPUCanvasContext;
  private readonly atlas: GpuTileAtlas;
  private readonly atlasBudget: GpuAtlasRegistrationHandle;
  private readonly bufferBudget: GpuBufferRegistrationHandle;

  private readonly vpUniform;
  private readonly claheUniform;
  private readonly rasterNormUniform;
  private readonly toneLutReadonly;
  private readonly globalHistMutable;
  private readonly cdfTableMutable;
  private readonly vpUniformData = new ArrayBuffer(d.sizeOf(ViewportUniformsSchema));
  private readonly vpUniformF32 = new Float32Array(this.vpUniformData);
  private readonly vpUniformU32 = new Uint32Array(this.vpUniformData);
  private readonly claheUniformData = new ArrayBuffer(d.sizeOf(ClaheUniformsSchema));
  private readonly claheUniformF32 = new Float32Array(this.claheUniformData);
  private readonly claheUniformU32 = new Uint32Array(this.claheUniformData);
  private readonly toneLutStaging = new Uint32Array(256);

  private readonly quadBuffer;
  private readonly quadData;
  private readonly quadWords;

  private readonly linearSampler: GPUSampler;
  private readonly nearestSampler: GPUSampler;
  private readonly fallback1x1Tex: GPUTexture;
  private readonly fallbackBaseView: GPUTextureView;
  private readonly fallbackTileView: GPUTextureView;
  private baseTex: GPUTexture | null = null;
  private baseTexView: GPUTextureView | null = null;
  private baseTexKey = "";
  private baseTexSourceRef: GpuMediaImageSource | null = null;
  private baseTexWidth = 1;
  private baseTexHeight = 1;

  private viewportTex: GPUTexture | null = null;
  private viewportTexView: GPUTextureView | null = null;
  private curPhysW = 0;
  private curPhysH = 0;
  private lastLutBrightness = Number.NaN;
  private lastLutContrast = Number.NaN;
  private lastLutGamma = Number.NaN;
  private lastLutInvert: boolean | null = null;
  private tileCompositeBindings: {
    baseView: GPUTextureView;
    atlasView: GPUTextureView;
    group: GPUBindGroup;
  } | null = null;
  private lastQuadUpload: {
    count: number;
    atlasGen: number;
    sourceIdentity: string;
    hasBaseQuad: boolean;
    imageWidth: number;
    imageHeight: number;
    baseTexWidth: number;
    baseTexHeight: number;
  } | null = null;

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
  private externalClahe: {
    readonly bgl: GPUBindGroupLayout;
    readonly histPipeline: GPUComputePipeline;
    readonly cdfPipeline: GPUComputePipeline;
    readonly presentSwapPipeline: GPURenderPipeline;
    readonly presentStraightRgbaPipeline: GPURenderPipeline;
  } | null = null;
  private externalViewportComposite: {
    readonly bgl: GPUBindGroupLayout;
    readonly pipeline: GPURenderPipeline;
  } | null = null;
  private directExternalIngestedFrames = 0;
  private directExternalImportFailures = 0;
  private externalVideoBlitter: VideoExternalTextureBlitter | null = null;
  private lastReadbackRequest: WebGpuSurfaceFrame | null = null;
  private disposed = false;

  constructor(
    runtime: GpuSessionResourceHost,
    session: GpuCoreReadySession,
    canvas: GpuSurfaceCanvas,
  ) {
    this.runtime = runtime;
    this.session = session;
    this.canvas = canvas;
    this.hasReadbackHook = attachCanvasReadbackHook(canvas, () => this.readbackLastFrameRgba());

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
    this.fallbackBaseView = this.fallback1x1Tex.createView();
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
    this.viewportTexView = this.viewportTex.createView();
    this.syncTotalBufferBytes();
  }

  private writeViewportUniform(
    physW: number,
    physH: number,
    panPxX: number,
    panPxY: number,
    scalePx: number,
    smoothing: boolean,
    atlasW: number,
    atlasH: number,
  ): void {
    const f32 = this.vpUniformF32;
    const u32 = this.vpUniformU32;
    f32[0] = physW;
    f32[1] = physH;
    f32[2] = panPxX;
    f32[3] = panPxY;
    f32[4] = scalePx;
    u32[5] = smoothing ? 1 : 0;
    f32[6] = atlasW;
    f32[7] = atlasH;
    const { root, device } = this.session;
    device.queue.writeBuffer(root.unwrap(this.vpUniform.buffer), 0, this.vpUniformData);
  }

  private writeClaheUniform(
    physW: number,
    physH: number,
    tilesX: number,
    tilesY: number,
    clipLimit: number,
    claheEnabled: boolean,
    boundsMinX: number,
    boundsMinY: number,
    boundsMaxX: number,
    boundsMaxY: number,
  ): void {
    const f32 = this.claheUniformF32;
    const u32 = this.claheUniformU32;
    u32[0] = physW;
    u32[1] = physH;
    u32[2] = tilesX;
    u32[3] = tilesY;
    f32[4] = clipLimit;
    u32[5] = claheEnabled ? 1 : 0;
    f32[6] = boundsMinX;
    f32[7] = boundsMinY;
    f32[8] = boundsMaxX;
    f32[9] = boundsMaxY;
    const { root, device } = this.session;
    device.queue.writeBuffer(root.unwrap(this.claheUniform.buffer), 0, this.claheUniformData);
  }

  private getTileCompositeBindings(
    baseView: GPUTextureView,
    atlasView: GPUTextureView,
  ): GPUBindGroup {
    const cached = this.tileCompositeBindings;
    if (cached && cached.baseView === baseView && cached.atlasView === atlasView) {
      return cached.group;
    }
    const { root, device } = this.session;
    const group = device.createBindGroup({
      layout: this.tileCompositeBgl,
      entries: [
        { binding: 0, resource: { buffer: root.unwrap(this.vpUniform.buffer) } },
        { binding: 1, resource: { buffer: root.unwrap(this.quadBuffer) } },
        { binding: 2, resource: this.linearSampler },
        { binding: 3, resource: this.nearestSampler },
        { binding: 4, resource: baseView },
        { binding: 5, resource: atlasView },
      ],
    });
    this.tileCompositeBindings = { baseView, atlasView, group };
    return group;
  }

  private getClaheBindings(source: GPUTexture, sourceView: GPUTextureView): GPUBindGroup {
    if (this.claheBindings?.source === source) return this.claheBindings.group;
    const { root, device } = this.session;
    const group = device.createBindGroup({
      layout: this.claheBgl,
      entries: [
        { binding: 0, resource: { buffer: root.unwrap(this.claheUniform.buffer) } },
        { binding: 1, resource: sourceView },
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
    baseImage: GpuMediaImageSource,
    fallbackW: number,
    fallbackH: number,
    baseImageKey?: string | null,
  ): boolean {
    const { device } = this.session;
    const dims = measureImageDimensions(baseImage, fallbackW, fallbackH);
    const maxDim = device.limits?.maxTextureDimension2D ?? 8192;
    if (dims.width <= 0 || dims.height <= 0 || dims.width > maxDim || dims.height > maxDim) {
      return false;
    }
    const identity = baseImageKey && baseImageKey.length > 0 ? baseImageKey : sourceIdentity;
    const nextKey = `bitmap::${identity}::${dims.width}x${dims.height}`;
    if (
      this.baseTex &&
      this.baseTexKey === nextKey &&
      this.baseTexSourceRef === baseImage &&
      this.baseTexWidth === dims.width &&
      this.baseTexHeight === dims.height
    ) {
      const isImmutable =
        isImageBitmapInstance(baseImage) ||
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
      this.baseTexView = this.baseTex.createView();
    }

    device.queue.copyExternalImageToTexture(
      { source: baseImage as GPUCopyExternalImageSource },
      { texture: this.baseTex },
      [dims.width, dims.height],
    );
    this.baseTexKey = nextKey;
    this.baseTexSourceRef = baseImage;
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
      this.baseTexView = this.baseTex.createView();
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
        { binding: 5, resource: this.baseTexView! },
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
    this.baseTexSourceRef = null;
    this.syncTotalBufferBytes();
    return true;
  }

  private getOrCreateExternalClahe() {
    if (this.externalClahe) return this.externalClahe;
    const { device, preferredFormat } = this.session;
    const mod = device.createShaderModule({ code: CLAHE_EXTERNAL_COMPUTE_AND_PRESENT_WGSL });
    const bgl = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPU_SHADER_STAGE.COMPUTE | GPU_SHADER_STAGE.FRAGMENT,
          buffer: { type: "uniform" },
        },
        {
          binding: 1,
          visibility: GPU_SHADER_STAGE.COMPUTE | GPU_SHADER_STAGE.FRAGMENT,
          externalTexture: {},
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
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });
    this.externalClahe = {
      bgl,
      histPipeline: device.createComputePipeline({
        layout,
        compute: { module: mod, entryPoint: "buildHistogram" },
      }),
      cdfPipeline: device.createComputePipeline({
        layout,
        compute: { module: mod, entryPoint: "buildCdf" },
      }),
      presentSwapPipeline: device.createRenderPipeline({
        layout,
        vertex: { module: mod, entryPoint: "vsFullscreen" },
        fragment: {
          module: mod,
          entryPoint: "fsPresentPremultiplied",
          targets: [{ format: preferredFormat }],
        },
        primitive: { topology: "triangle-list" },
      }),
      presentStraightRgbaPipeline: device.createRenderPipeline({
        layout,
        vertex: { module: mod, entryPoint: "vsFullscreen" },
        fragment: {
          module: mod,
          entryPoint: "fsPresentStraightRgba",
          targets: [{ format: "rgba8unorm" }],
        },
        primitive: { topology: "triangle-list" },
      }),
    };
    return this.externalClahe;
  }

  private getOrCreateExternalViewportComposite() {
    if (this.externalViewportComposite) return this.externalViewportComposite;
    const { device } = this.session;
    const mod = device.createShaderModule({ code: EXTERNAL_VIEWPORT_COMPOSITE_WGSL });
    const bgl = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPU_SHADER_STAGE.VERTEX | GPU_SHADER_STAGE.FRAGMENT,
          buffer: { type: "uniform" },
        },
        { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
        { binding: 2, visibility: GPU_SHADER_STAGE.FRAGMENT, externalTexture: {} },
      ],
    });
    this.externalViewportComposite = {
      bgl,
      pipeline: device.createRenderPipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
        vertex: { module: mod, entryPoint: "vsExternalViewport" },
        fragment: {
          module: mod,
          entryPoint: "fsExternalViewport",
          targets: [{ format: "rgba8unorm" }],
        },
        primitive: { topology: "triangle-list" },
      }),
    };
    return this.externalViewportComposite;
  }

  private shouldRetainExternalVideo(externalVideo: WebGpuExternalVideoInput): boolean {
    if (externalVideo.retainFrame !== undefined) return externalVideo.retainFrame;
    const closes =
      externalVideo.closeSourceAfterSubmit ?? isVideoFrameInstance(externalVideo.source);
    return !closes;
  }

  private importExternalTextureDirect(source: ExternalVideoSource): GPUExternalTexture | null {
    const { device } = this.session;
    if (typeof device.importExternalTexture !== "function") {
      this.directExternalImportFailures += 1;
      this.runtime.recordVideoExternalTelemetry({ failures: 1 });
      return null;
    }
    try {
      const ext = device.importExternalTexture({ source });
      this.directExternalIngestedFrames += 1;
      this.runtime.recordVideoExternalTelemetry({ ingested: 1 });
      return ext;
    } catch {
      this.directExternalImportFailures += 1;
      this.runtime.recordVideoExternalTelemetry({ failures: 1 });
      return null;
    }
  }

  private encodeDirectExternalViewportComposite(
    enc: GPUCommandEncoder,
    extTex: GPUExternalTexture,
    request: WebGpuClaheFrameRequest,
    physW: number,
    physH: number,
  ): void {
    const { root, device } = this.session;
    const { viewport, imageWidth, imageHeight, smoothing } = request;
    this.ensureViewportSize(physW, physH);
    this.writeViewportUniform(
      physW,
      physH,
      viewport.panX * viewport.dpr,
      viewport.panY * viewport.dpr,
      viewport.scale * viewport.dpr,
      smoothing,
      imageWidth,
      imageHeight,
    );
    const comp = this.getOrCreateExternalViewportComposite();
    const bg = device.createBindGroup({
      layout: comp.bgl,
      entries: [
        { binding: 0, resource: { buffer: root.unwrap(this.vpUniform.buffer) } },
        { binding: 1, resource: this.linearSampler },
        { binding: 2, resource: extTex },
      ],
    });
    const pass = enc.beginRenderPass({
      colorAttachments: [
        {
          view: this.viewportTexView!,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: "clear",
          storeOp: "store",
        },
      ],
    });
    pass.setPipeline(comp.pipeline);
    pass.setBindGroup(0, bg);
    pass.draw(6);
    pass.end();
  }

  private getOrCreateExternalBlitter(): VideoExternalTextureBlitter {
    if (!this.externalVideoBlitter) {
      this.externalVideoBlitter = new VideoExternalTextureBlitter(this.session.device);
    }
    return this.externalVideoBlitter;
  }

  getExternalVideoBlitStats(): VideoExternalBlitStats {
    const blitter = this.externalVideoBlitter?.getStats();
    return {
      ingestedFrames: (blitter?.ingestedFrames ?? 0) + this.directExternalIngestedFrames,
      closedVideoFrames: blitter?.closedVideoFrames ?? 0,
      importFailures: (blitter?.importFailures ?? 0) + this.directExternalImportFailures,
    };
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
      this.baseTexView = this.baseTex.createView();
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
    this.writeViewportUniform(
      physW,
      physH,
      viewport.panX * viewport.dpr,
      viewport.panY * viewport.dpr,
      viewport.scale * viewport.dpr,
      smoothing,
      atlasView ? this.atlas.atlasWidth : 1,
      atlasView ? this.atlas.atlasHeight : 1,
    );

    const tileBg = this.getTileCompositeBindings(
      this.baseTexView ?? this.fallbackBaseView,
      atlasView ?? this.fallbackTileView,
    );
    const viewportView = this.viewportTexView!;
    const f32 = this.quadData;
    const u32 = this.quadWords;
    const singleBatch = tiles.length <= batchSize;
    const prevUpload = singleBatch ? this.lastQuadUpload : null;
    let canSkipWrite =
      prevUpload !== null &&
      prevUpload.sourceIdentity === request.sourceIdentity &&
      prevUpload.hasBaseQuad === hasBaseQuad &&
      prevUpload.imageWidth === imageWidth &&
      prevUpload.imageHeight === imageHeight &&
      prevUpload.baseTexWidth === this.baseTexWidth &&
      prevUpload.baseTexHeight === this.baseTexHeight &&
      prevUpload.count === tiles.length + (hasBaseQuad ? 1 : 0);
    let start = 0;
    do {
      let count = 0;
      let dirty = !canSkipWrite;
      if (start === 0 && hasBaseQuad) {
        if (dirty) {
          f32[0] = f32[1] = f32[4] = f32[5] = 0;
          f32[2] = imageWidth;
          f32[3] = imageHeight;
          f32[6] = f32[8] = this.baseTexWidth;
          f32[7] = f32[9] = this.baseTexHeight;
          u32[10] = u32[11] = 0;
        }
        count++;
      }
      const end = Math.min(tiles.length, start + batchSize);
      for (let i = start; i < end; i++) {
        const tile = tiles[i];
        const layer = this.atlas.ensureTileLayer(request.sourceIdentity, tile);
        if (layer === null) {
          this.lastQuadUpload = null;
          return null;
        }
        const offset = count * 12;
        if (
          !dirty &&
          (f32[offset] !== tile.world.x ||
            f32[offset + 1] !== tile.world.y ||
            f32[offset + 2] !== tile.world.width ||
            f32[offset + 3] !== tile.world.height ||
            f32[offset + 4] !== tile.crop.x ||
            f32[offset + 5] !== tile.crop.y ||
            f32[offset + 6] !== tile.crop.width ||
            f32[offset + 7] !== tile.crop.height ||
            f32[offset + 8] !== tile.decodedWidth ||
            f32[offset + 9] !== tile.decodedHeight ||
            u32[offset + 10] !== layer ||
            u32[offset + 11] !== 1)
        ) {
          dirty = true;
        }
        if (dirty) {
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
        }
        count++;
      }
      if (singleBatch && prevUpload && prevUpload.atlasGen !== this.atlas.generation) {
        dirty = true;
      }
      if (dirty) {
        device.queue.writeBuffer(
          root.unwrap(this.quadBuffer),
          0,
          f32.buffer,
          0,
          count * QUAD_BYTES,
        );
      }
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
        canSkipWrite = false;
        this.lastQuadUpload = null;
        device.queue.submit([enc.finish()]);
        this.atlas.beginFrame();
        enc = device.createCommandEncoder();
      } else if (singleBatch) {
        this.lastQuadUpload = {
          count,
          atlasGen: this.atlas.generation,
          sourceIdentity: request.sourceIdentity,
          hasBaseQuad,
          imageWidth,
          imageHeight,
          baseTexWidth: this.baseTexWidth,
          baseTexHeight: this.baseTexHeight,
        };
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
      const draw3d = request.camera3dProjectionOverlay?.prepareOverlay(request.viewport) ?? false;
      const drawVec = request.vectorMaskOverlay?.prepareColorOverlay(request.viewport) ?? false;
      const outPass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: targetView,
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: "clear",
            storeOp: "store",
          },
        ],
      });
      if (draw3d) {
        request.camera3dProjectionOverlay!.encodeIntoPass(outPass, useRgba8Format);
      }
      if (drawVec) {
        request.vectorMaskOverlay!.encodeColorOverlayIntoPass(outPass, useRgba8Format);
      }
      outPass.end();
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
    let directExternalTex: GPUExternalTexture | null = null;
    let compositedExternalViewport = false;
    if (externalVideo) {
      const extW = Math.max(1, Math.floor(externalVideo.width));
      const extH = Math.max(1, Math.floor(externalVideo.height));
      const retainFrame = this.shouldRetainExternalVideo(externalVideo);
      if (!retainFrame && tiles.length === 0) {
        const imported = this.importExternalTextureDirect(externalVideo.source);
        if (imported) {
          const isDirect1To1 =
            viewport.panX === 0 &&
            viewport.panY === 0 &&
            viewport.scale * viewport.dpr === 1 &&
            imageWidth === physW &&
            imageHeight === physH &&
            extW === physW &&
            extH === physH;
          if (isDirect1To1) {
            directExternalTex = imported;
          } else {
            this.encodeDirectExternalViewportComposite(enc, imported, request, physW, physH);
            compositedExternalViewport = true;
          }
          hasBaseQuad = true;
        }
      } else if (this.ensureExternalVideoBaseTexture(externalVideo.width, externalVideo.height)) {
        const blitted = this.getOrCreateExternalBlitter().encodeBlitPass(
          enc,
          externalVideo.source,
          this.baseTexView!,
        );
        if (blitted) {
          this.baseTexKey = `video-ext::${request.sourceIdentity}::${externalVideo.frameToken}::${this.baseTexWidth}x${this.baseTexHeight}`;
          this.baseTexSourceRef = null;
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
          request.baseImageKey,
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
        request.baseImageKey,
      );
    } else if (
      request.retainBaseTexture &&
      this.baseTex !== null &&
      (this.baseTexKey.startsWith(
        request.baseImageKey && request.baseImageKey.length > 0
          ? `bitmap::${request.baseImageKey}::`
          : `bitmap::${request.sourceIdentity}::`,
      ) ||
        this.baseTexKey.startsWith(`s16::${request.sourceIdentity}::`) ||
        this.baseTexKey.startsWith(`mb::${request.sourceIdentity}::`))
    ) {
      hasBaseQuad = true;
    }

    const directRetainedVideo =
      !directExternalTex &&
      !compositedExternalViewport &&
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
    if (!directExternalTex && !compositedExternalViewport && !directRetainedVideo) {
      const composite = this.encodeViewportComposite(enc, request, hasBaseQuad, physW, physH);
      if (!composite) return null;
      enc = composite;
    }

    if (
      enhanceParams.brightness !== this.lastLutBrightness ||
      enhanceParams.contrast !== this.lastLutContrast ||
      enhanceParams.gamma !== this.lastLutGamma ||
      enhanceParams.invert !== this.lastLutInvert
    ) {
      this.lastLutBrightness = enhanceParams.brightness;
      this.lastLutContrast = enhanceParams.contrast;
      this.lastLutGamma = enhanceParams.gamma;
      this.lastLutInvert = enhanceParams.invert;
      const byteLut = buildToneLut(enhanceParams);
      for (let i = 0; i < 256; i++) {
        this.toneLutStaging[i] = byteLut[i] ?? 0;
      }
      const { root } = this.session;
      device.queue.writeBuffer(root.unwrap(this.toneLutReadonly.buffer), 0, this.toneLutStaging);
    }

    const tilesX = Math.max(2, Math.min(16, Math.round(enhanceParams.clahe.tilesX)));
    const tilesY = Math.max(2, Math.min(16, Math.round(enhanceParams.clahe.tilesY)));
    const panPxX = viewport.panX * viewport.dpr;
    const panPxY = viewport.panY * viewport.dpr;
    const scalePx = viewport.scale * viewport.dpr;

    this.writeClaheUniform(
      physW,
      physH,
      tilesX,
      tilesY,
      enhanceParams.clahe.clipLimit,
      enhanceParams.clahe.enabled,
      panPxX,
      panPxY,
      panPxX + imageWidth * scalePx,
      panPxY + imageHeight * scalePx,
    );

    let bindings: GPUBindGroup;
    let activeHistPipeline = this.histPipeline;
    let activeCdfPipeline = this.cdfPipeline;
    let activePresentPipeline = presentPipeline;
    if (directExternalTex) {
      const { root } = this.session;
      const extClahe = this.getOrCreateExternalClahe();
      bindings = device.createBindGroup({
        layout: extClahe.bgl,
        entries: [
          { binding: 0, resource: { buffer: root.unwrap(this.claheUniform.buffer) } },
          { binding: 1, resource: directExternalTex },
          { binding: 2, resource: { buffer: root.unwrap(this.globalHistMutable.buffer) } },
          { binding: 3, resource: { buffer: root.unwrap(this.cdfTableMutable.buffer) } },
          { binding: 4, resource: { buffer: root.unwrap(this.toneLutReadonly.buffer) } },
        ],
      });
      activeHistPipeline = extClahe.histPipeline;
      activeCdfPipeline = extClahe.cdfPipeline;
      activePresentPipeline = useRgba8Format
        ? extClahe.presentStraightRgbaPipeline
        : extClahe.presentSwapPipeline;
    } else if (directRetainedVideo) {
      bindings = this.getClaheBindings(this.baseTex!, this.baseTexView!);
    } else {
      bindings = this.getClaheBindings(this.viewportTex!, this.viewportTexView!);
    }

    if (enhanceParams.clahe.enabled) {
      const cPass = enc.beginComputePass();
      cPass.setPipeline(activeHistPipeline);
      cPass.setBindGroup(0, bindings);
      cPass.dispatchWorkgroups(Math.ceil(physW / 32), Math.ceil(physH / 32));
      cPass.setPipeline(activeCdfPipeline);
      cPass.setBindGroup(0, bindings);
      cPass.dispatchWorkgroups(tilesX * tilesY);
      cPass.end();
    }

    const draw3dProjection = request.camera3dProjectionOverlay?.prepareOverlay(viewport) ?? false;
    const drawVectorOverlay = request.vectorMaskOverlay?.prepareColorOverlay(viewport) ?? false;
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
    outPass.setPipeline(activePresentPipeline);
    outPass.setBindGroup(0, bindings);
    outPass.draw(3);
    if (draw3dProjection) {
      request.camera3dProjectionOverlay!.encodeIntoPass(outPass, useRgba8Format);
    }
    if (drawVectorOverlay) {
      request.vectorMaskOverlay!.encodeColorOverlayIntoPass(outPass, useRgba8Format);
    }
    outPass.end();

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
      if (request.externalVideo) {
        const retained = this.shouldRetainExternalVideo(request.externalVideo);
        this.lastReadbackRequest = retained
          ? {
              ...request,
              externalVideo: null,
              retainedExternalFrame: {
                frameToken: request.externalVideo.frameToken,
                width: request.externalVideo.width,
                height: request.externalVideo.height,
              },
            }
          : isVideoFrameInstance(request.externalVideo.source)
            ? null
            : {
                ...request,
                externalVideo: {
                  ...request.externalVideo,
                  closeSourceAfterSubmit: false,
                },
              };
      } else {
        this.lastReadbackRequest = request;
      }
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
    this.tileCompositeBindings = null;
    this.lastQuadUpload = null;
    this.externalClahe = null;
    this.externalViewportComposite = null;
    if (this.hasReadbackHook) {
      detachCanvasReadbackHook(this.canvas);
    }
    this.atlas.dispose();
    this.atlasBudget.dispose();
    this.viewportTex?.destroy();
    this.viewportTex = null;
    this.viewportTexView = null;
    this.baseTex?.destroy();
    this.baseTex = null;
    this.baseTexView = null;
    this.baseTexKey = "";
    this.baseTexSourceRef = null;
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
