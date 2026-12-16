import tgpu from "typegpu";
import * as d from "typegpu/data";
import {
  BIT_MASK_TILE_WGSL,
  MASK_TILE_INSTANCE_STRIDE_FLOATS,
  type PackedBitMaskSceneBuffers,
} from "./maskBitTileShader";
import type { WorkbenchGpuReadySession, WorkbenchGpuRuntime } from "./runtime";
import { GPU_BUFFER_USAGE, GPU_SHADER_STAGE, type GpuViewportTransform } from "./schemas";
import {
  GpuCircleInstanceSchema,
  GpuObbInstanceSchema,
  GpuSegmentInstanceSchema,
  GpuTriangleVertexSchema,
  CIRCLE_STRIDE_FLOATS,
  OBB_STRIDE_FLOATS,
  SEG_STRIDE_FLOATS,
  TRI_VERTEX_STRIDE_FLOATS,
  VectorViewportUniformsSchema,
  type PackedVectorSceneBuffers,
  type VectorViewportUniformsInput,
} from "./vectorPacker";

const VECTOR_KIND = { tri: 0, obb: 1, seg: 2, circle: 3 } as const;

export const VECTOR_INSTANCED_WGSL = tgpu.resolve({
  externals: {
    VectorViewportUniforms: VectorViewportUniformsSchema,
    GpuTriangleVertex: GpuTriangleVertexSchema,
    GpuObbInstance: GpuObbInstanceSchema,
    GpuSegmentInstance: GpuSegmentInstanceSchema,
    GpuCircleInstance: GpuCircleInstanceSchema,
  },
  template: `
@group(0) @binding(0) var<uniform> vp: VectorViewportUniforms;
@group(0) @binding(1) var<storage, read> triVerts: array<GpuTriangleVertex>;
@group(0) @binding(2) var<storage, read> obbs: array<GpuObbInstance>;
@group(0) @binding(3) var<storage, read> segs: array<GpuSegmentInstance>;
@group(0) @binding(4) var<storage, read> circles: array<GpuCircleInstance>;

fn computePickDepth(drawRank: u32) -> f32 {
  let denom = f32(max(2u, vp.maxDrawRank + 2u));
  return f32(drawRank + 1u) / denom;
}

fn screenPxToClip(screenPx: vec2<f32>, drawRank: u32) -> vec4<f32> {
  var targetCanvas = vp.canvasSize;
  var localPx = screenPx;
  var zVal = 0.0;
  if (vp.isPickPass == 1u) {
    targetCanvas = vec2<f32>(1.0, 1.0);
    localPx = screenPx - vp.pickOriginPx;
    zVal = computePickDepth(drawRank);
  } else if (vp.isPickPass == 2u) {
    zVal = computePickDepth(drawRank);
  }
  let ndc = vec2<f32>(
    (localPx.x / targetCanvas.x) * 2.0 - 1.0,
    1.0 - (localPx.y / targetCanvas.y) * 2.0,
  );
  return vec4<f32>(ndc, zVal, 1.0);
}

struct TriVsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) @interpolate(flat) fillRgba: u32,
  @location(1) @interpolate(flat) pickId: u32,
};

@vertex
fn vsPolyTri(@builtin(vertex_index) vid: u32) -> TriVsOut {
  let v = triVerts[vid];
  let screenPx = v.posNorm * vp.imageSize * vp.scale + vp.pan;
  var out: TriVsOut;
  out.pos = screenPxToClip(screenPx, v.drawRank);
  out.fillRgba = v.fillRgba;
  out.pickId = v.pickId;
  return out;
}

@fragment
fn fsPolyTriColor(in: TriVsOut) -> @location(0) vec4<f32> {
  return triangleColor(in.fillRgba);
}

fn triangleColor(fill: u32) -> vec4<f32> {
  let col = unpack4x8unorm(fill);
  if (col.a <= 0.001) {
    discard;
  }
  return col;
}

@fragment
fn fsPolyTriPick(in: TriVsOut) -> @location(0) u32 {
  if (in.pickId == 0u) {
    discard;
  }
  return in.pickId;
}

struct ObbVsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) localPx: vec2<f32>,
  @location(1) @interpolate(flat) halfSizePx: vec2<f32>,
  @location(2) @interpolate(flat) halfStrokePx: f32,
  @location(3) @interpolate(flat) instanceIdx: u32,
};

@vertex
fn vsObb(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32,
) -> ObbVsOut {
  return makeObb(vid, iid);
}

fn makeObb(vid: u32, iid: u32) -> ObbVsOut {
  var quad = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(1.0, -1.0),
    vec2<f32>(-1.0, 1.0),
    vec2<f32>(-1.0, 1.0),
    vec2<f32>(1.0, -1.0),
    vec2<f32>(1.0, 1.0),
  );
  let unit = quad[vid];
  let b = obbs[iid];
  let centerPx = b.centerNorm * vp.imageSize * vp.scale + vp.pan;
  let halfSizePx = max(b.sizeNorm * vp.imageSize * vp.scale * 0.5, vec2<f32>(0.5, 0.5));
  let halfStrokePx = (b.strokeWidthPx * vp.dpr) * 0.5;
  let extentPx = halfSizePx + vec2<f32>(halfStrokePx + 2.0 * vp.dpr);
  let localPx = unit * extentPx;
  let cs = cos(b.angleRad);
  let sn = sin(b.angleRad);
  let rotPx = vec2<f32>(localPx.x * cs - localPx.y * sn, localPx.x * sn + localPx.y * cs);

  var out: ObbVsOut;
  out.pos = screenPxToClip(centerPx + rotPx, b.drawRank);
  out.localPx = localPx;
  out.halfSizePx = halfSizePx;
  out.halfStrokePx = halfStrokePx;
  out.instanceIdx = iid;
  return out;
}

@fragment
fn fsObbColor(in: ObbVsOut) -> @location(0) vec4<f32> {
  return shadeObb(in);
}

fn shadeObb(in: ObbVsOut) -> vec4<f32> {
  let b = obbs[in.instanceIdx];
  let q = abs(in.localPx) - in.halfSizePx;
  let dist = length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0);

  var strokeCov = clamp(in.halfStrokePx + 0.5 - abs(dist), 0.0, 1.0);
  if (b.dashOnPx > 0.0 && strokeCov > 0.0) {
    let w = in.halfSizePx.x * 2.0;
    let h = in.halfSizePx.y * 2.0;
    var perim = 0.0;
    if (abs(in.localPx.y + in.halfSizePx.y) <= in.halfStrokePx + 1.5) {
      perim = clamp(in.localPx.x + in.halfSizePx.x, 0.0, w);
    } else if (abs(in.localPx.x - in.halfSizePx.x) <= in.halfStrokePx + 1.5) {
      perim = w + clamp(in.localPx.y + in.halfSizePx.y, 0.0, h);
    } else if (abs(in.localPx.y - in.halfSizePx.y) <= in.halfStrokePx + 1.5) {
      perim = w + h + clamp(in.halfSizePx.x - in.localPx.x, 0.0, w);
    } else {
      perim = 2.0 * w + h + clamp(in.halfSizePx.y - in.localPx.y, 0.0, h);
    }
    let period = max(1.0, (b.dashOnPx + b.dashOffPx) * vp.dpr);
    let phase = perim - floor(perim / period) * period;
    if (phase > b.dashOnPx * vp.dpr) {
      strokeCov = 0.0;
    }
  }

  let fillCov = clamp(0.5 - dist, 0.0, 1.0);
  let strokeCol = unpack4x8unorm(b.strokeRgba) * strokeCov;
  let fillCol = unpack4x8unorm(b.fillRgba) * fillCov;
  let outCol = strokeCol + fillCol * (1.0 - strokeCol.a);
  if (outCol.a <= 0.001) {
    discard;
  }
  return outCol;
}

@fragment
fn fsObbPick(in: ObbVsOut) -> @location(0) u32 {
  let b = obbs[in.instanceIdx];
  if (b.pickId == 0u) {
    discard;
  }
  let q = abs(in.localPx) - in.halfSizePx;
  let dist = length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0);
  if (dist > in.halfStrokePx + 1.5 * vp.dpr) {
    discard;
  }
  return b.pickId;
}

struct SegVsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) alongPx: f32,
  @location(1) perpPx: f32,
  @location(2) @interpolate(flat) segLenPx: f32,
  @location(3) @interpolate(flat) halfVisualPx: f32,
  @location(4) @interpolate(flat) halfHitPx: f32,
  @location(5) @interpolate(flat) instanceIdx: u32,
};

@vertex
fn vsSegment(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32,
) -> SegVsOut {
  return makeSegment(vid, iid);
}

fn makeSegment(vid: u32, iid: u32) -> SegVsOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, -1.0),
    vec2<f32>(1.0, -1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, -1.0),
    vec2<f32>(1.0, 1.0),
  );
  let c = corners[vid];
  let s = segs[iid];
  let p0Px = s.p0Norm * vp.imageSize * vp.scale + vp.pan;
  let p1Px = s.p1Norm * vp.imageSize * vp.scale + vp.pan;
  let delta = p1Px - p0Px;
  let segLen = length(delta);
  let dir = select(vec2<f32>(1.0, 0.0), delta / max(segLen, 1e-4), segLen > 1e-4);
  let nrm = vec2<f32>(-dir.y, dir.x);

  let halfVisualPx = (s.strokeWidthPx * vp.dpr) * 0.5;
  let halfHitPx = max(halfVisualPx, s.hitHalfWidthPx * vp.dpr);
  let padPx = select(halfVisualPx + 1.0 * vp.dpr, halfHitPx + 1.0 * vp.dpr, vp.isPickPass != 0u);

  let alongPx = select(-padPx, segLen + padPx, c.x > 0.5);
  let perpPx = c.y * padPx;
  let screenPx = p0Px + dir * alongPx + nrm * perpPx;

  var out: SegVsOut;
  out.pos = screenPxToClip(screenPx, s.drawRank);
  out.alongPx = alongPx;
  out.perpPx = perpPx;
  out.segLenPx = segLen;
  out.halfVisualPx = halfVisualPx;
  out.halfHitPx = halfHitPx;
  out.instanceIdx = iid;
  return out;
}

@fragment
fn fsSegmentColor(in: SegVsOut) -> @location(0) vec4<f32> {
  return shadeSegment(in);
}

fn shadeSegment(in: SegVsOut) -> vec4<f32> {
  let s = segs[in.instanceIdx];
  let clampedAlong = clamp(in.alongPx, 0.0, in.segLenPx);
  let dist = length(vec2<f32>(in.alongPx - clampedAlong, in.perpPx));
  var cov = clamp(in.halfVisualPx + 0.5 - dist, 0.0, 1.0);
  if (s.dashOnPx > 0.0 && cov > 0.0) {
    let period = max(1.0, (s.dashOnPx + s.dashOffPx) * vp.dpr);
    let pos = max(0.0, in.alongPx);
    let phase = pos - floor(pos / period) * period;
    if (phase > s.dashOnPx * vp.dpr) {
      cov = 0.0;
    }
  }
  if (cov <= 0.001) {
    discard;
  }
  return unpack4x8unorm(s.strokeRgba) * cov;
}

@fragment
fn fsSegmentPick(in: SegVsOut) -> @location(0) u32 {
  let s = segs[in.instanceIdx];
  if (s.pickId == 0u) {
    discard;
  }
  let clampedAlong = clamp(in.alongPx, 0.0, in.segLenPx);
  let dist = length(vec2<f32>(in.alongPx - clampedAlong, in.perpPx));
  if (dist > in.halfHitPx) {
    discard;
  }
  return s.pickId;
}

struct CircleVsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) localPx: vec2<f32>,
  @location(1) @interpolate(flat) radiusPx: f32,
  @location(2) @interpolate(flat) halfStrokePx: f32,
  @location(3) @interpolate(flat) hitRadiusPx: f32,
  @location(4) @interpolate(flat) instanceIdx: u32,
};

@vertex
fn vsCircle(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32,
) -> CircleVsOut {
  return makeCircle(vid, iid);
}

fn makeCircle(vid: u32, iid: u32) -> CircleVsOut {
  var quad = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(1.0, -1.0),
    vec2<f32>(-1.0, 1.0),
    vec2<f32>(-1.0, 1.0),
    vec2<f32>(1.0, -1.0),
    vec2<f32>(1.0, 1.0),
  );
  let unit = quad[vid];
  let c = circles[iid];
  let centerPx = c.centerNorm * vp.imageSize * vp.scale + vp.pan;
  let radiusPx = c.radiusPx * vp.dpr;
  let halfStrokePx = (c.strokeWidthPx * vp.dpr) * 0.5;
  let hitRadiusPx = max(radiusPx + halfStrokePx, c.hitRadiusPx * vp.dpr);
  let ext = select(radiusPx + halfStrokePx + 1.5 * vp.dpr, hitRadiusPx + 1.0 * vp.dpr, vp.isPickPass != 0u);
  let localPx = unit * ext;

  var out: CircleVsOut;
  out.pos = screenPxToClip(centerPx + localPx, c.drawRank);
  out.localPx = localPx;
  out.radiusPx = radiusPx;
  out.halfStrokePx = halfStrokePx;
  out.hitRadiusPx = hitRadiusPx;
  out.instanceIdx = iid;
  return out;
}

@fragment
fn fsCircleColor(in: CircleVsOut) -> @location(0) vec4<f32> {
  return shadeCircle(in);
}

fn shadeCircle(in: CircleVsOut) -> vec4<f32> {
  let c = circles[in.instanceIdx];
  let dist = length(in.localPx);
  let fillCov = clamp(in.radiusPx + 0.5 - dist, 0.0, 1.0);
  var strokeCov = 0.0;
  if (in.halfStrokePx > 0.0) {
    strokeCov = clamp(in.halfStrokePx + 0.5 - abs(dist - in.radiusPx), 0.0, 1.0);
  }
  let strokeCol = unpack4x8unorm(c.strokeRgba) * strokeCov;
  let fillCol = unpack4x8unorm(c.fillRgba) * fillCov;
  let outCol = strokeCol + fillCol * (1.0 - strokeCol.a);
  if (outCol.a <= 0.001) {
    discard;
  }
  return outCol;
}

@fragment
fn fsCirclePick(in: CircleVsOut) -> @location(0) u32 {
  let c = circles[in.instanceIdx];
  if (c.pickId == 0u) {
    discard;
  }
  if (length(in.localPx) > in.hitRadiusPx) {
    discard;
  }
  return c.pickId;
}

struct OrderedVertex {
  @builtin(position) pos: vec4<f32>,
  @location(0) localPx: vec2<f32>,
  @location(1) @interpolate(flat) dimensions: vec3<f32>,
  @location(2) @interpolate(flat) triangle: u32,
};

@vertex
fn vsOrdered(@builtin(vertex_index) vid: u32, @location(0) triangle: u32) -> OrderedVertex {
  let kind = triangle >> 30u;
  let index = triangle & 0x3fffffffu;
  let corner = (index & 1u) * 3u + vid;
  let instance = index >> 1u;
  switch kind {
    case ${VECTOR_KIND.tri}u: {
      let v = triVerts[index * 3u + vid];
      let pos = screenPxToClip(v.posNorm * vp.imageSize * vp.scale + vp.pan, v.drawRank);
      return OrderedVertex(pos, vec2f(0.0), vec3f(0.0), triangle);
    }
    case ${VECTOR_KIND.obb}u: {
      let v = makeObb(corner, instance);
      return OrderedVertex(v.pos, v.localPx, vec3f(v.halfSizePx, v.halfStrokePx), triangle);
    }
    case ${VECTOR_KIND.seg}u: {
      let v = makeSegment(corner, instance);
      return OrderedVertex(v.pos, vec2f(v.alongPx, v.perpPx), vec3f(v.segLenPx, v.halfVisualPx, v.halfHitPx), triangle);
    }
    default: {
      let v = makeCircle(corner, instance);
      return OrderedVertex(v.pos, v.localPx, vec3f(v.radiusPx, v.halfStrokePx, v.hitRadiusPx), triangle);
    }
  }
}

@fragment
fn fsOrdered(v: OrderedVertex) -> @location(0) vec4<f32> {
  let index = v.triangle & 0x3fffffffu;
  let instance = index >> 1u;
  let dims = v.dimensions;
  switch (v.triangle >> 30u) {
    case ${VECTOR_KIND.tri}u: { return triangleColor(triVerts[index * 3u].fillRgba); }
    case ${VECTOR_KIND.obb}u: { return shadeObb(ObbVsOut(v.pos, v.localPx, dims.xy, dims.z, instance)); }
    case ${VECTOR_KIND.seg}u: { return shadeSegment(SegVsOut(v.pos, v.localPx.x, v.localPx.y, dims.x, dims.y, dims.z, instance)); }
    default: { return shadeCircle(CircleVsOut(v.pos, v.localPx, dims.x, dims.y, dims.z, instance)); }
  }
}
`,
});

export interface VectorMaskGpuSceneState {
  readonly masks: PackedBitMaskSceneBuffers | null;
  readonly vectors: PackedVectorSceneBuffers | null;
  readonly imageWidth: number;
  readonly imageHeight: number;
}

const PREMULTIPLIED_ALPHA_BLEND: GPUBlendState = {
  color: {
    srcFactor: "one",
    dstFactor: "one-minus-src-alpha",
    operation: "add",
  },
  alpha: {
    srcFactor: "one",
    dstFactor: "one-minus-src-alpha",
    operation: "add",
  },
};

const PRIMITIVES = {
  mask: {
    vertex: "vsBitMaskTile",
    color: "fsBitMaskColor",
    pick: "fsBitMaskPick",
    stride: MASK_TILE_INSTANCE_STRIDE_FLOATS,
    rankWord: 11,
  },
  tri: {
    vertex: "vsPolyTri",
    color: "fsPolyTriColor",
    pick: "fsPolyTriPick",
    stride: TRI_VERTEX_STRIDE_FLOATS,
    rankWord: 4,
  },
  obb: {
    vertex: "vsObb",
    color: "fsObbColor",
    pick: "fsObbPick",
    stride: OBB_STRIDE_FLOATS,
    rankWord: 11,
  },
  seg: {
    vertex: "vsSegment",
    color: "fsSegmentColor",
    pick: "fsSegmentPick",
    stride: SEG_STRIDE_FLOATS,
    rankWord: 10,
  },
  circle: {
    vertex: "vsCircle",
    color: "fsCircleColor",
    pick: "fsCirclePick",
    stride: CIRCLE_STRIDE_FLOATS,
    rankWord: 8,
  },
} as const;

type Primitive = keyof typeof PRIMITIVES;
const SEPARATE_DRAW_LIMIT = Object.keys(PRIMITIVES).length;
type Pipelines = Record<Primitive, GPURenderPipeline> & { ordered: () => GPURenderPipeline };

interface DrawSpan {
  readonly primitive: Primitive;
  readonly first: number;
  readonly count: number;
}
type ColorDraw =
  | DrawSpan
  | {
      readonly primitive: "ordered";
      readonly count: number;
      readonly first: number;
      readonly buffer: GPUBuffer;
    };

interface DrawStream {
  readonly primitive: Primitive;
  readonly words: Uint32Array;
  readonly count: number;
  cursor: number;
}

function colorDrawSpans(scene: VectorMaskGpuSceneState): DrawSpan[] {
  const { masks, vectors } = scene;
  const streams: DrawStream[] = [];
  const add = (primitive: Primitive, data: ArrayBuffer, count: number) => {
    if (count > 0) streams.push({ primitive, words: new Uint32Array(data), count, cursor: 0 });
  };
  if (masks) add("mask", masks.tileInstancesData, masks.tileCount);
  if (vectors) {
    add("tri", vectors.triData, vectors.triVertexCount);
    add("obb", vectors.obbData, vectors.obbCount);
    add("seg", vectors.segData, vectors.segCount);
    add("circle", vectors.circleData, vectors.circleCount);
  }
  const spans: DrawSpan[] = [];
  while (true) {
    let bestIndex = -1;
    let competingIndex = -1;
    let bestRank = Infinity;
    let competingRank = Infinity;
    for (let i = 0; i < streams.length; i++) {
      const stream = streams[i];
      if (stream.cursor === stream.count) continue;
      const { stride, rankWord } = PRIMITIVES[stream.primitive];
      const rank = stream.words[stream.cursor * stride + rankWord];
      if (rank < bestRank) {
        competingIndex = bestIndex;
        competingRank = bestRank;
        bestIndex = i;
        bestRank = rank;
      } else if (rank < competingRank) {
        competingIndex = i;
        competingRank = rank;
      }
    }
    if (bestIndex < 0) return spans;

    const best = streams[bestIndex];
    const { primitive, words, cursor: first, count } = best;
    const { stride, rankWord } = PRIMITIVES[primitive];
    let end = count;
    if (competingRank !== Infinity) {
      const rankLimit = competingRank + (bestIndex < competingIndex ? 1 : 0);
      let low = first + 1;
      let high = count;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (words[mid * stride + rankWord] < rankLimit) low = mid + 1;
        else high = mid;
      }
      end = low;
    }
    best.cursor = end;
    const span = spans[spans.length - 1];
    if (span?.primitive === primitive)
      spans[spans.length - 1] = { primitive, first: span.first, count: end - span.first };
    else spans.push({ primitive, first, count: end - first });
  }
}

type UploadHint = NonNullable<NonNullable<PackedVectorSceneBuffers["dirtyRanges"]>["obbData"]>;
type MaskData = PackedBitMaskSceneBuffers & {
  readonly dirtyRanges?: Readonly<
    Partial<Record<"tileInstancesData" | "maskWordsData", UploadHint>>
  >;
};

const VIEWPORT_UNIFORM_BYTES = 2 * d.sizeOf(VectorViewportUniformsSchema);

export class VectorMaskGpuPass {
  private readonly bufferBudget;
  private readonly colorVpUniform;
  private readonly pickVpUniform;

  private triBuffer: GPUBuffer;
  private obbBuffer: GPUBuffer;
  private segBuffer: GPUBuffer;
  private circleBuffer: GPUBuffer;
  private maskTileBuffer: GPUBuffer;
  private maskWordBuffer: GPUBuffer;

  private masks: MaskData | null = null;
  private vectors: PackedVectorSceneBuffers | null = null;
  private colorSpans: readonly ColorDraw[] = [];
  private triangleOrder: { buffer: GPUBuffer; words: Uint32Array } | null = null;
  private lastColorFormat: GPUTextureFormat | null = null;
  private colorBundle: GPURenderBundle | null = null;
  private sceneRevision = 0;
  private maxDrawRank = 1;
  private imageWidth = 1;
  private imageHeight = 1;
  private lastViewport: GpuViewportTransform | null = null;

  private readonly vectorBgl: GPUBindGroupLayout;
  private readonly maskBgl: GPUBindGroupLayout;

  private readonly colorPipelines: Pipelines;
  private readonly rgbaPipelines: Pipelines;
  private readonly pickPipelines: Pipelines;

  private disposed = false;

  constructor(
    runtime: WorkbenchGpuRuntime,
    private readonly session: WorkbenchGpuReadySession,
  ) {
    const { root, device, preferredFormat } = session;
    this.colorVpUniform = root.createUniform(VectorViewportUniformsSchema);
    this.pickVpUniform = root.createUniform(VectorViewportUniformsSchema);

    const allocStorage = (size: number): GPUBuffer =>
      device.createBuffer({ size, usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST });

    this.triBuffer = allocStorage(4096);
    this.obbBuffer = allocStorage(4096);
    this.segBuffer = allocStorage(4096);
    this.circleBuffer = allocStorage(1024);
    this.maskTileBuffer = allocStorage(1024);
    this.maskWordBuffer = allocStorage(4096);

    const vecMod = device.createShaderModule({ code: VECTOR_INSTANCED_WGSL });
    const maskMod = device.createShaderModule({ code: BIT_MASK_TILE_WGSL });
    const vis = GPU_SHADER_STAGE.VERTEX | GPU_SHADER_STAGE.FRAGMENT;
    const bindGroupLayout = (storageCount: number) =>
      device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: vis, buffer: { type: "uniform" } },
          ...Array.from(
            { length: storageCount },
            (_, index): GPUBindGroupLayoutEntry => ({
              binding: index + 1,
              visibility: vis,
              buffer: { type: "read-only-storage" },
            }),
          ),
        ],
      });
    this.vectorBgl = bindGroupLayout(4);
    this.maskBgl = bindGroupLayout(2);
    const vecLayout = device.createPipelineLayout({ bindGroupLayouts: [this.vectorBgl] });
    const maskLayout = device.createPipelineLayout({ bindGroupLayouts: [this.maskBgl] });

    const makePipelines = (format: GPUTextureFormat, pick: boolean): Pipelines => {
      const make = (kind: Primitive) => {
        const mask = kind === "mask";
        const module = mask ? maskMod : vecMod;
        const primitive = PRIMITIVES[kind];
        return device.createRenderPipeline({
          layout: mask ? maskLayout : vecLayout,
          vertex: { module, entryPoint: primitive.vertex },
          fragment: {
            module,
            entryPoint: pick ? primitive.pick : primitive.color,
            targets: [{ format, blend: pick ? undefined : PREMULTIPLIED_ALPHA_BLEND }],
          },
          depthStencil: pick
            ? {
                format: "depth24plus",
                depthWriteEnabled: true,
                depthCompare: "greater-equal",
              }
            : undefined,
          primitive: { topology: "triangle-list" },
        });
      };
      let ordered: GPURenderPipeline | undefined;
      return {
        mask: make("mask"),
        tri: make("tri"),
        obb: make("obb"),
        seg: make("seg"),
        circle: make("circle"),
        ordered: () =>
          (ordered ??= device.createRenderPipeline({
            layout: vecLayout,
            vertex: {
              module: vecMod,
              entryPoint: "vsOrdered",
              buffers: [
                {
                  arrayStride: 4,
                  stepMode: "instance",
                  attributes: [{ shaderLocation: 0, offset: 0, format: "uint32" }],
                },
              ],
            },
            fragment: {
              module: vecMod,
              entryPoint: "fsOrdered",
              targets: [{ format, blend: PREMULTIPLIED_ALPHA_BLEND }],
            },
          })),
      };
    };

    this.colorPipelines = makePipelines(preferredFormat, false);
    this.rgbaPipelines =
      preferredFormat === "rgba8unorm" ? this.colorPipelines : makePipelines("rgba8unorm", false);
    this.pickPipelines = makePipelines("r32uint", true);
    this.bufferBudget = runtime.registerBuffers();
    this.syncVramAccounting();
  }

  private uploadStorage(
    target: GPUBuffer,
    data: ArrayBuffer,
    previous?: ArrayBuffer,
    dirty?: UploadHint,
  ): GPUBuffer {
    if (data === previous) return target;
    const { device } = this.session;
    if (target.size < data.byteLength) {
      let size = target.size;
      while (size < data.byteLength) size *= 2;
      target.destroy();
      target = device.createBuffer({
        size,
        usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
      });
    } else if (dirty && dirty.previous === previous) {
      for (const { offset, size } of dirty.ranges) {
        device.queue.writeBuffer(target, offset, data, offset, size);
      }
      return target;
    }
    if (data.byteLength > 0) device.queue.writeBuffer(target, 0, data, 0, data.byteLength);
    return target;
  }

  private batchVectorDraws(
    spans: DrawSpan[],
    vectors: PackedVectorSceneBuffers | null,
  ): ColorDraw[] {
    if (!vectors || spans.length <= SEPARATE_DRAW_LIMIT) {
      this.triangleOrder?.buffer.destroy();
      this.triangleOrder = null;
      return spans;
    }
    const triangles =
      vectors.triVertexCount / 3 + 2 * (vectors.obbCount + vectors.segCount + vectors.circleCount);
    const { device } = this.session;
    let changed = false;
    if (!this.triangleOrder || this.triangleOrder.words.length < triangles) {
      this.triangleOrder?.buffer.destroy();
      const words = new Uint32Array(triangles);
      const buffer = device.createBuffer({
        size: words.byteLength,
        usage: GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.COPY_DST,
      });
      this.triangleOrder = { buffer, words };
      changed = true;
    }
    const { buffer, words } = this.triangleOrder;
    const draws: ColorDraw[] = [];
    let start = 0;
    let end = 0;
    const flush = () => {
      if (end > start)
        draws.push({ primitive: "ordered", first: start, count: end - start, buffer });
      start = end;
    };
    for (const span of spans) {
      const { primitive, first, count } = span;
      if (primitive === "mask") {
        flush();
        draws.push(span);
        continue;
      }
      const firstTriangle = primitive === "tri" ? first / 3 : first * 2;
      const length = primitive === "tri" ? count / 3 : count * 2;
      const tag = VECTOR_KIND[primitive] << 30;
      for (let i = 0; i < length; i++) {
        const word = (tag | (firstTriangle + i)) >>> 0;
        if (words[end] !== word) {
          changed = true;
          words[end] = word;
        }
        end++;
      }
    }
    flush();
    if (changed) device.queue.writeBuffer(buffer, 0, words.buffer, 0, triangles * 4);
    return draws;
  }

  private syncVramAccounting(): void {
    const totalBytes =
      (this.triangleOrder?.buffer.size ?? 0) +
      this.triBuffer.size +
      this.obbBuffer.size +
      this.segBuffer.size +
      this.circleBuffer.size +
      this.maskTileBuffer.size +
      this.maskWordBuffer.size;
    this.bufferBudget.sync({
      kind: "vectors",
      bytes: totalBytes + VIEWPORT_UNIFORM_BYTES,
      shapes: this.vectors?.shapeCount ?? 0,
      tiles: this.masks?.tileCount ?? 0,
    });
  }

  syncScene(scene: VectorMaskGpuSceneState): void {
    if (this.disposed) return;
    const masks: MaskData | null = scene.masks;
    const { vectors } = scene;
    const width = Math.max(1, scene.imageWidth);
    const height = Math.max(1, scene.imageHeight);
    const masksChanged = masks !== this.masks;
    const vectorsChanged = vectors !== this.vectors;
    if (
      !masksChanged &&
      !vectorsChanged &&
      width === this.imageWidth &&
      height === this.imageHeight
    )
      return;

    if (masksChanged && masks) {
      this.maskTileBuffer = this.uploadStorage(
        this.maskTileBuffer,
        masks.tileInstancesData,
        this.masks?.tileInstancesData,
        masks.dirtyRanges?.tileInstancesData,
      );
      this.maskWordBuffer = this.uploadStorage(
        this.maskWordBuffer,
        masks.maskWordsData,
        this.masks?.maskWordsData,
        masks.dirtyRanges?.maskWordsData,
      );
    }
    if (vectorsChanged && vectors) {
      this.obbBuffer = this.uploadStorage(
        this.obbBuffer,
        vectors.obbData,
        this.vectors?.obbData,
        vectors.dirtyRanges?.obbData,
      );
      this.triBuffer = this.uploadStorage(
        this.triBuffer,
        vectors.triData,
        this.vectors?.triData,
        vectors.dirtyRanges?.triData,
      );
      this.segBuffer = this.uploadStorage(
        this.segBuffer,
        vectors.segData,
        this.vectors?.segData,
        vectors.dirtyRanges?.segData,
      );
      this.circleBuffer = this.uploadStorage(
        this.circleBuffer,
        vectors.circleData,
        this.vectors?.circleData,
        vectors.dirtyRanges?.circleData,
      );
    }
    if (masksChanged || vectorsChanged) {
      this.colorSpans = this.batchVectorDraws(colorDrawSpans(scene), vectors);
      this.lastColorFormat = null;
      this.colorBundle = null;
    }
    this.masks = masks;
    this.vectors = vectors;
    this.imageWidth = width;
    this.imageHeight = height;
    this.maxDrawRank = Math.max(1, masks?.nextDrawRank ?? 0, vectors?.maxDrawRank ?? 0);
    this.sceneRevision++;
    this.syncVramAccounting();
  }

  hasDrawablePrimitives(): boolean {
    return this.colorSpans.length !== 0;
  }

  resolvePickId(rawPickId: number): string | null {
    if (rawPickId <= 0) return null;
    return (
      this.vectors?.pickIdToAnnotationId[rawPickId] ||
      this.masks?.pickIdToAnnotationId[rawPickId] ||
      null
    );
  }

  isActivePick(layer: "vectors" | "masks", pickId: number, annotationId: string): boolean {
    return this[layer]?.pickIdToAnnotationId[pickId] === annotationId;
  }

  getLastViewport(): GpuViewportTransform | null {
    return this.lastViewport;
  }

  getSceneRevisionKey(): number {
    return this.sceneRevision;
  }

  private encodeDraws(
    pass: GPURenderPassEncoder | GPURenderBundleEncoder,
    vpBuffer: GPUBuffer,
    pipelines: Pipelines,
    draws: readonly ColorDraw[],
  ): void {
    const { device } = this.session;
    let maskBg: GPUBindGroup | undefined;
    let vectorBg: GPUBindGroup | undefined;
    let bound: GPUBindGroup | undefined;
    for (const draw of draws) {
      const { primitive, first, count } = draw;
      const group =
        primitive === "mask"
          ? (maskBg ??= device.createBindGroup({
              layout: this.maskBgl,
              entries: [
                { binding: 0, resource: { buffer: vpBuffer } },
                { binding: 1, resource: { buffer: this.maskTileBuffer } },
                { binding: 2, resource: { buffer: this.maskWordBuffer } },
              ],
            }))
          : (vectorBg ??= device.createBindGroup({
              layout: this.vectorBgl,
              entries: [
                { binding: 0, resource: { buffer: vpBuffer } },
                { binding: 1, resource: { buffer: this.triBuffer } },
                { binding: 2, resource: { buffer: this.obbBuffer } },
                { binding: 3, resource: { buffer: this.segBuffer } },
                { binding: 4, resource: { buffer: this.circleBuffer } },
              ],
            }));
      pass.setPipeline(primitive === "ordered" ? pipelines.ordered() : pipelines[primitive]);
      if (bound !== group) {
        pass.setBindGroup(0, group);
        bound = group;
      }
      if (draw.primitive === "ordered") {
        pass.setVertexBuffer(0, draw.buffer);
        pass.draw(3, count, 0, first);
      } else if (primitive === "tri") pass.draw(count, 1, first);
      else pass.draw(6, count, 0, first);
    }
  }

  encodeColorOverlayPass(
    encoder: GPUCommandEncoder,
    targetView: GPUTextureView,
    viewport: GpuViewportTransform,
    { useRgba8Format = false, clear = false }: { useRgba8Format?: boolean; clear?: boolean } = {},
  ): void {
    if (this.disposed) return;
    this.lastViewport = viewport;
    if (!this.hasDrawablePrimitives() && !clear) return;
    const { canvasWidth, canvasHeight, dpr, panX, panY, scale } = viewport;
    this.colorVpUniform.write({
      canvasSize: d.vec2f(
        Math.max(1, Math.round(canvasWidth * dpr)),
        Math.max(1, Math.round(canvasHeight * dpr)),
      ),
      pan: d.vec2f(panX * dpr, panY * dpr),
      scale: scale * dpr,
      dpr,
      imageSize: d.vec2f(this.imageWidth, this.imageHeight),
      pickOriginPx: d.vec2f(0, 0),
      isPickPass: 0,
      maxDrawRank: this.maxDrawRank,
    });
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: targetView,
          loadOp: clear ? "clear" : "load",
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          storeOp: "store",
        },
      ],
    });
    const format = useRgba8Format ? "rgba8unorm" : this.session.preferredFormat;
    const pipelines = useRgba8Format ? this.rgbaPipelines : this.colorPipelines;
    if (this.lastColorFormat === format && this.colorSpans.length > 1) {
      if (!this.colorBundle) {
        const bundle = this.session.device.createRenderBundleEncoder({ colorFormats: [format] });
        this.encodeDraws(
          bundle,
          this.session.root.unwrap(this.colorVpUniform.buffer),
          pipelines,
          this.colorSpans,
        );
        this.colorBundle = bundle.finish();
      }
      pass.executeBundles([this.colorBundle]);
    } else {
      this.lastColorFormat = format;
      this.colorBundle = null;
      this.encodeDraws(
        pass,
        this.session.root.unwrap(this.colorVpUniform.buffer),
        pipelines,
        this.colorSpans,
      );
    }
    pass.end();
  }

  private encodePick(
    encoder: GPUCommandEncoder,
    colorView: GPUTextureView,
    depthView: GPUTextureView,
    viewport: Omit<VectorViewportUniformsInput, "imageSize" | "maxDrawRank">,
  ): void {
    this.pickVpUniform.write({
      ...viewport,
      imageSize: d.vec2f(this.imageWidth, this.imageHeight),
      maxDrawRank: this.maxDrawRank,
    });
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: colorView,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: "clear",
          storeOp: "store",
        },
      ],
      depthStencilAttachment: {
        view: depthView,
        depthClearValue: 0,
        depthLoadOp: "clear",
        depthStoreOp: "store",
      },
    });
    const drawSpans: DrawSpan[] = [];
    const add = (primitive: Primitive, count: number | undefined) => {
      if (count) drawSpans.push({ primitive, first: 0, count });
    };
    add("mask", this.masks?.tileCount);
    add("tri", this.vectors?.triVertexCount);
    add("obb", this.vectors?.obbCount);
    add("seg", this.vectors?.segCount);
    add("circle", this.vectors?.circleCount);
    this.encodeDraws(
      pass,
      this.session.root.unwrap(this.pickVpUniform.buffer),
      this.pickPipelines,
      drawSpans,
    );
    pass.end();
  }

  encodeSinglePixelPickPass(
    encoder: GPUCommandEncoder,
    pickColorView: GPUTextureView,
    pickDepthView: GPUTextureView,
    viewport: GpuViewportTransform,
    cssX: number,
    cssY: number,
  ): void {
    if (this.disposed) return;
    const { canvasWidth, canvasHeight, dpr, panX, panY, scale } = viewport;
    this.encodePick(encoder, pickColorView, pickDepthView, {
      canvasSize: d.vec2f(
        Math.max(1, Math.round(canvasWidth * dpr)),
        Math.max(1, Math.round(canvasHeight * dpr)),
      ),
      pan: d.vec2f(panX * dpr, panY * dpr),
      scale: scale * dpr,
      dpr,
      pickOriginPx: d.vec2f(Math.floor(cssX * dpr), Math.floor(cssY * dpr)),
      isPickPass: 1,
    });
  }

  encodeViewportPickMapPass(
    encoder: GPUCommandEncoder,
    pickColorView: GPUTextureView,
    pickDepthView: GPUTextureView,
    canvasWidth: number,
    canvasHeight: number,
    panX: number,
    panY: number,
    scale: number,
  ): void {
    if (this.disposed) return;
    this.encodePick(encoder, pickColorView, pickDepthView, {
      canvasSize: d.vec2f(canvasWidth, canvasHeight),
      pan: d.vec2f(panX, panY),
      scale,
      dpr: 1,
      pickOriginPx: d.vec2f(0, 0),
      isPickPass: 2,
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sceneRevision++;
    this.colorSpans = [];
    this.colorBundle = null;
    this.masks = null;
    this.vectors = null;
    this.triangleOrder?.buffer.destroy();
    this.triangleOrder = null;
    this.triBuffer.destroy();
    this.obbBuffer.destroy();
    this.segBuffer.destroy();
    this.circleBuffer.destroy();
    this.maskTileBuffer.destroy();
    this.maskWordBuffer.destroy();
    this.colorVpUniform.buffer.destroy();
    this.pickVpUniform.buffer.destroy();
    this.bufferBudget.dispose();
  }
}
