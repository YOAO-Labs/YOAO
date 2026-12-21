import tgpu from "typegpu";
import * as d from "typegpu/data";
import {
  BIT_MASK_TILE_WGSL,
  GpuBitMaskTileInstanceSchema,
  MASK_TILE_INSTANCE_STRIDE_FLOATS,
  type PackedBitMaskSceneBuffers,
} from "./maskBitTileShader";
import type { GpuCoreReadySession, GpuSessionResourceHost } from "./gpuDeviceSessionCore";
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

const PickComputeUniformsSchema = d.struct({
  pointPx: d.vec2f,
  panPx: d.vec2f,
  imageSize: d.vec2f,
  scalePx: d.f32,
  dpr: d.f32,
  obbCount: d.u32,
  triCount: d.u32,
  segCount: d.u32,
  circleCount: d.u32,
  maskCount: d.u32,
  _pad0: d.u32,
  _pad1: d.u32,
  _pad2: d.u32,
});

const PICK_COMPUTE_UNIFORM_BYTES = d.sizeOf(PickComputeUniformsSchema);
const PICK_BUILD_WORKGROUP_SIZE = 256;
const PICK_GRID_DIM = 64;
const PICK_GRID_OVERFLOW_BUCKET = PICK_GRID_DIM * PICK_GRID_DIM;
const PICK_GRID_TOTAL_BUCKETS = PICK_GRID_OVERFLOW_BUCKET + 1;
const PICK_GRID_OFFSETS_BASE = 4;
const PICK_GRID_ENTRIES_BASE = 4104;
const PICK_GRID_COUNTS_BYTES = PICK_GRID_ENTRIES_BASE * 4;
const PICK_HIT_BYTES = 16;

const PICK_COMPUTE_EXTERNALS = {
  PickComputeUniforms: PickComputeUniformsSchema,
  GpuTriangleVertex: GpuTriangleVertexSchema,
  GpuObbInstance: GpuObbInstanceSchema,
  GpuSegmentInstance: GpuSegmentInstanceSchema,
  GpuCircleInstance: GpuCircleInstanceSchema,
  GpuBitMaskTileInstance: GpuBitMaskTileInstanceSchema,
};

export const VECTOR_MASK_PICK_GRID_BUILD_WGSL = tgpu.resolve({
  externals: PICK_COMPUTE_EXTERNALS,
  template: `
const GRID_DIM: i32 = ${PICK_GRID_DIM};
const GRID_DIM_F: f32 = ${PICK_GRID_DIM}.0;
const GRID_OVERFLOW_BUCKET: u32 = ${PICK_GRID_OVERFLOW_BUCKET}u;
const GRID_TOTAL_BUCKETS: u32 = ${PICK_GRID_TOTAL_BUCKETS}u;
const GRID_OFFSETS_BASE: u32 = ${PICK_GRID_OFFSETS_BASE}u;
const GRID_ENTRIES_BASE: u32 = ${PICK_GRID_ENTRIES_BASE}u;

@group(0) @binding(0) var<uniform> u: PickComputeUniforms;
@group(0) @binding(1) var<storage, read> triVerts: array<GpuTriangleVertex>;
@group(0) @binding(2) var<storage, read> obbs: array<GpuObbInstance>;
@group(0) @binding(3) var<storage, read> segs: array<GpuSegmentInstance>;
@group(0) @binding(4) var<storage, read> circles: array<GpuCircleInstance>;
@group(0) @binding(5) var<storage, read> maskTiles: array<GpuBitMaskTileInstance>;
@group(0) @binding(6) var<storage, read> maskWords: array<u32>;
@group(0) @binding(7) var<storage, read_write> gridCounts: array<atomic<u32>>;
@group(0) @binding(8) var<storage, read_write> gridData: array<u32>;

var<workgroup> wgScan: array<u32, 256>;

fn recordGridCount(mnX: f32, mnY: f32, mxX: f32, mxY: f32, padPx: f32) {
  if (padPx > 0.0) {
    atomicMax(&gridCounts[0u], u32(ceil(padPx)));
  }
  let cx0 = clamp(i32(floor(mnX * GRID_DIM_F)), 0, GRID_DIM - 1);
  let cy0 = clamp(i32(floor(mnY * GRID_DIM_F)), 0, GRID_DIM - 1);
  let cx1 = clamp(i32(floor(mxX * GRID_DIM_F)), 0, GRID_DIM - 1);
  let cy1 = clamp(i32(floor(mxY * GRID_DIM_F)), 0, GRID_DIM - 1);
  if (cx1 - cx0 <= 1 && cy1 - cy0 <= 1) {
    for (var cy = cy0; cy <= cy1; cy++) {
      for (var cx = cx0; cx <= cx1; cx++) {
        atomicAdd(&gridCounts[GRID_OFFSETS_BASE + u32(cy * GRID_DIM + cx)], 1u);
      }
    }
  } else {
    atomicAdd(&gridCounts[GRID_OFFSETS_BASE + GRID_OVERFLOW_BUCKET], 1u);
  }
}

fn recordGridScatter(mnX: f32, mnY: f32, mxX: f32, mxY: f32, entry: u32) {
  let cx0 = clamp(i32(floor(mnX * GRID_DIM_F)), 0, GRID_DIM - 1);
  let cy0 = clamp(i32(floor(mnY * GRID_DIM_F)), 0, GRID_DIM - 1);
  let cx1 = clamp(i32(floor(mxX * GRID_DIM_F)), 0, GRID_DIM - 1);
  let cy1 = clamp(i32(floor(mxY * GRID_DIM_F)), 0, GRID_DIM - 1);
  if (cx1 - cx0 <= 1 && cy1 - cy0 <= 1) {
    for (var cy = cy0; cy <= cy1; cy++) {
      for (var cx = cx0; cx <= cx1; cx++) {
        let dst = atomicAdd(&gridCounts[GRID_OFFSETS_BASE + u32(cy * GRID_DIM + cx)], 1u);
        gridData[GRID_ENTRIES_BASE + dst] = entry;
      }
    }
  } else {
    let dst = atomicAdd(&gridCounts[GRID_OFFSETS_BASE + GRID_OVERFLOW_BUCKET], 1u);
    gridData[GRID_ENTRIES_BASE + dst] = entry;
  }
}

@compute @workgroup_size(256)
fn clearGridCounts(@builtin(local_invocation_index) lid: u32) {
  for (var idx = lid; idx < GRID_ENTRIES_BASE; idx += 256u) {
    atomicStore(&gridCounts[idx], 0u);
  }
}

@compute @workgroup_size(256)
fn countGridCells(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  let safeImg = max(u.imageSize, vec2<f32>(1.0, 1.0));
  let invImg = vec2<f32>(1.0, 1.0) / safeImg;

  if (i < u.maskCount) {
    let tile = maskTiles[i];
    if (tile.pickId != 0u && tile.mode != 2u && tile.worldRect.z > 0.0 && tile.worldRect.w > 0.0) {
      let m0 = tile.worldRect.xy * invImg;
      let m1 = (tile.worldRect.xy + tile.worldRect.zw) * invImg;
      recordGridCount(min(m0.x, m1.x), min(m0.y, m1.y), max(m0.x, m1.x), max(m0.y, m1.y), 0.0);
    }
  }
  if (i < u.triCount) {
    let v0 = triVerts[i * 3u];
    if (v0.pickId != 0u) {
      let a = v0.posNorm;
      let b = triVerts[i * 3u + 1u].posNorm;
      let c = triVerts[i * 3u + 2u].posNorm;
      recordGridCount(
        min(a.x, min(b.x, c.x)),
        min(a.y, min(b.y, c.y)),
        max(a.x, max(b.x, c.x)),
        max(a.y, max(b.y, c.y)),
        0.0,
      );
    }
  }
  if (i < u.obbCount) {
    let b = obbs[i];
    if (b.pickId != 0u) {
      let hw = b.sizeNorm.x * safeImg.x * 0.5;
      let hh = b.sizeNorm.y * safeImg.y * 0.5;
      let cs = abs(cos(b.angleRad));
      let sn = abs(sin(b.angleRad));
      let radNorm = vec2<f32>(cs * hw + sn * hh, sn * hw + cs * hh) * invImg;
      recordGridCount(
        b.centerNorm.x - radNorm.x,
        b.centerNorm.y - radNorm.y,
        b.centerNorm.x + radNorm.x,
        b.centerNorm.y + radNorm.y,
        b.strokeWidthPx * 0.5 + 2.0,
      );
    }
  }
  if (i < u.segCount) {
    let s = segs[i];
    if (s.pickId != 0u) {
      recordGridCount(
        min(s.p0Norm.x, s.p1Norm.x),
        min(s.p0Norm.y, s.p1Norm.y),
        max(s.p0Norm.x, s.p1Norm.x),
        max(s.p0Norm.y, s.p1Norm.y),
        max(s.strokeWidthPx * 0.5, s.hitHalfWidthPx),
      );
    }
  }
  if (i < u.circleCount) {
    let c = circles[i];
    if (c.pickId != 0u) {
      recordGridCount(
        c.centerNorm.x,
        c.centerNorm.y,
        c.centerNorm.x,
        c.centerNorm.y,
        max(c.radiusPx + c.strokeWidthPx * 0.5, c.hitRadiusPx),
      );
    }
  }
}

@compute @workgroup_size(256)
fn prefixSumGrid(@builtin(local_invocation_index) lid: u32) {
  let startB = lid * 16u;
  let endB = select(startB + 16u, GRID_TOTAL_BUCKETS, lid == 255u);
  var localSum = 0u;
  for (var b = startB; b < endB; b++) {
    localSum += atomicLoad(&gridCounts[GRID_OFFSETS_BASE + b]);
  }
  wgScan[lid] = localSum;
  workgroupBarrier();

  for (var stride = 1u; stride < 256u; stride <<= 1u) {
    var addVal = 0u;
    if (lid >= stride) {
      addVal = wgScan[lid - stride];
    }
    workgroupBarrier();
    wgScan[lid] += addVal;
    workgroupBarrier();
  }

  var running = select(0u, wgScan[lid - 1u], lid > 0u);
  for (var b = startB; b < endB; b++) {
    let cnt = atomicLoad(&gridCounts[GRID_OFFSETS_BASE + b]);
    gridData[GRID_OFFSETS_BASE + b] = running;
    atomicStore(&gridCounts[GRID_OFFSETS_BASE + b], running);
    running += cnt;
  }
  if (lid == 255u) {
    gridData[GRID_OFFSETS_BASE + GRID_TOTAL_BUCKETS] = running;
    gridData[0u] = atomicLoad(&gridCounts[0u]);
  }
}

@compute @workgroup_size(256)
fn scatterGridCells(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  let safeImg = max(u.imageSize, vec2<f32>(1.0, 1.0));
  let invImg = vec2<f32>(1.0, 1.0) / safeImg;

  if (i < u.maskCount) {
    let tile = maskTiles[i];
    if (tile.pickId != 0u && tile.mode != 2u && tile.worldRect.z > 0.0 && tile.worldRect.w > 0.0) {
      let m0 = tile.worldRect.xy * invImg;
      let m1 = (tile.worldRect.xy + tile.worldRect.zw) * invImg;
      recordGridScatter(
        min(m0.x, m1.x),
        min(m0.y, m1.y),
        max(m0.x, m1.x),
        max(m0.y, m1.y),
        (1u << 29u) | i,
      );
    }
  }
  if (i < u.triCount) {
    let v0 = triVerts[i * 3u];
    if (v0.pickId != 0u) {
      let a = v0.posNorm;
      let b = triVerts[i * 3u + 1u].posNorm;
      let c = triVerts[i * 3u + 2u].posNorm;
      recordGridScatter(
        min(a.x, min(b.x, c.x)),
        min(a.y, min(b.y, c.y)),
        max(a.x, max(b.x, c.x)),
        max(a.y, max(b.y, c.y)),
        (2u << 29u) | i,
      );
    }
  }
  if (i < u.obbCount) {
    let b = obbs[i];
    if (b.pickId != 0u) {
      let hw = b.sizeNorm.x * safeImg.x * 0.5;
      let hh = b.sizeNorm.y * safeImg.y * 0.5;
      let cs = abs(cos(b.angleRad));
      let sn = abs(sin(b.angleRad));
      let radNorm = vec2<f32>(cs * hw + sn * hh, sn * hw + cs * hh) * invImg;
      recordGridScatter(
        b.centerNorm.x - radNorm.x,
        b.centerNorm.y - radNorm.y,
        b.centerNorm.x + radNorm.x,
        b.centerNorm.y + radNorm.y,
        (3u << 29u) | i,
      );
    }
  }
  if (i < u.segCount) {
    let s = segs[i];
    if (s.pickId != 0u) {
      recordGridScatter(
        min(s.p0Norm.x, s.p1Norm.x),
        min(s.p0Norm.y, s.p1Norm.y),
        max(s.p0Norm.x, s.p1Norm.x),
        max(s.p0Norm.y, s.p1Norm.y),
        (4u << 29u) | i,
      );
    }
  }
  if (i < u.circleCount) {
    let c = circles[i];
    if (c.pickId != 0u) {
      recordGridScatter(
        c.centerNorm.x,
        c.centerNorm.y,
        c.centerNorm.x,
        c.centerNorm.y,
        (5u << 29u) | i,
      );
    }
  }
}
`,
});

export const VECTOR_MASK_PICK_GRID_QUERY_WGSL = tgpu.resolve({
  externals: PICK_COMPUTE_EXTERNALS,
  template: `
const GRID_DIM: i32 = ${PICK_GRID_DIM};
const GRID_DIM_F: f32 = ${PICK_GRID_DIM}.0;
const GRID_OVERFLOW_BUCKET: u32 = ${PICK_GRID_OVERFLOW_BUCKET}u;
const GRID_OFFSETS_BASE: u32 = ${PICK_GRID_OFFSETS_BASE}u;
const GRID_ENTRIES_BASE: u32 = ${PICK_GRID_ENTRIES_BASE}u;

@group(0) @binding(0) var<uniform> u: PickComputeUniforms;
@group(0) @binding(1) var<storage, read> triVerts: array<GpuTriangleVertex>;
@group(0) @binding(2) var<storage, read> obbs: array<GpuObbInstance>;
@group(0) @binding(3) var<storage, read> segs: array<GpuSegmentInstance>;
@group(0) @binding(4) var<storage, read> circles: array<GpuCircleInstance>;
@group(0) @binding(5) var<storage, read> maskTiles: array<GpuBitMaskTileInstance>;
@group(0) @binding(6) var<storage, read> maskWords: array<u32>;
@group(0) @binding(7) var<storage, read> gridData: array<u32>;
@group(0) @binding(8) var<storage, read_write> hits: array<u32>;

var<workgroup> wgRank: array<u32, 64>;
var<workgroup> wgOrder: array<u32, 64>;
var<workgroup> wgPick: array<u32, 64>;

fn hitWins(
  cRank: u32,
  cOrder: u32,
  cPick: u32,
  bRank: u32,
  bOrder: u32,
  bPick: u32,
) -> bool {
  if (cPick == 0u) {
    return false;
  }
  if (bPick == 0u) {
    return true;
  }
  return cRank > bRank || (cRank == bRank && cOrder > bOrder);
}

fn testPrimitiveEntry(
  entry: u32,
  p: vec2<f32>,
  pan: vec2<f32>,
  sc: vec2<f32>,
  bestRank: ptr<function, u32>,
  bestOrder: ptr<function, u32>,
  bestPick: ptr<function, u32>,
) {
  let kind = entry >> 29u;
  let i = entry & 0x1fffffffu;
  let order = (kind << 28u) | (i & 0x0fffffffu);

  if (kind == 1u) {
    let tile = maskTiles[i];
    if (hitWins(tile.drawRank, order, tile.pickId, *bestRank, *bestOrder, *bestPick)) {
      let worldPos = (p - pan) / u.scalePx;
      let localUnit = (worldPos - tile.worldRect.xy) / tile.worldRect.zw;
      if (
        localUnit.x >= 0.0 &&
        localUnit.x < 1.0 &&
        localUnit.y >= 0.0 &&
        localUnit.y < 1.0
      ) {
        let rx = clamp(
          i32(floor(localUnit.x * f32(tile.rasterWidth))),
          0,
          i32(tile.rasterWidth) - 1,
        );
        let ry = clamp(
          i32(floor(localUnit.y * f32(tile.rasterHeight))),
          0,
          i32(tile.rasterHeight) - 1,
        );
        let bitIdx = u32(ry) * tile.rasterWidth + u32(rx);
        let word = maskWords[tile.wordOffset + (bitIdx >> 5u)];
        if (((word >> (bitIdx & 31u)) & 1u) != 0u) {
          *bestRank = tile.drawRank;
          *bestOrder = order;
          *bestPick = tile.pickId;
        }
      }
    }
    return;
  }

  if (kind == 2u) {
    let v0 = triVerts[i * 3u];
    if (hitWins(v0.drawRank, order, v0.pickId, *bestRank, *bestOrder, *bestPick)) {
      let a = v0.posNorm * sc + pan;
      let b = triVerts[i * 3u + 1u].posNorm * sc + pan;
      let c = triVerts[i * 3u + 2u].posNorm * sc + pan;
      let e0 = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
      let e1 = (c.x - b.x) * (p.y - b.y) - (c.y - b.y) * (p.x - b.x);
      let e2 = (a.x - c.x) * (p.y - c.y) - (a.y - c.y) * (p.x - c.x);
      let nonZero = e0 != 0.0 || e1 != 0.0 || e2 != 0.0;
      if (
        nonZero &&
        ((e0 >= 0.0 && e1 >= 0.0 && e2 >= 0.0) || (e0 <= 0.0 && e1 <= 0.0 && e2 <= 0.0))
      ) {
        *bestRank = v0.drawRank;
        *bestOrder = order;
        *bestPick = v0.pickId;
      }
    }
    return;
  }

  if (kind == 3u) {
    let b = obbs[i];
    if (hitWins(b.drawRank, order, b.pickId, *bestRank, *bestOrder, *bestPick)) {
      let centerPx = b.centerNorm * sc + pan;
      let halfSizePx = max(b.sizeNorm * sc * 0.5, vec2<f32>(0.5, 0.5));
      let margin = (b.strokeWidthPx * u.dpr) * 0.5 + 1.5 * u.dpr;
      let delta = p - centerPx;
      let cs = cos(b.angleRad);
      let sn = sin(b.angleRad);
      let localPx = vec2<f32>(delta.x * cs + delta.y * sn, -delta.x * sn + delta.y * cs);
      let q = abs(localPx) - halfSizePx;
      let dist = length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0);
      if (dist <= margin) {
        *bestRank = b.drawRank;
        *bestOrder = order;
        *bestPick = b.pickId;
      }
    }
    return;
  }

  if (kind == 4u) {
    let s = segs[i];
    if (hitWins(s.drawRank, order, s.pickId, *bestRank, *bestOrder, *bestPick)) {
      let p0Px = s.p0Norm * sc + pan;
      let p1Px = s.p1Norm * sc + pan;
      let ab = p1Px - p0Px;
      let len2 = dot(ab, ab);
      let t = select(0.0, clamp(dot(p - p0Px, ab) / len2, 0.0, 1.0), len2 > 1e-8);
      let dist = length(p - (p0Px + ab * t));
      let halfHitPx = max((s.strokeWidthPx * u.dpr) * 0.5, s.hitHalfWidthPx * u.dpr);
      if (dist <= halfHitPx) {
        *bestRank = s.drawRank;
        *bestOrder = order;
        *bestPick = s.pickId;
      }
    }
    return;
  }

  if (kind == 5u) {
    let c = circles[i];
    if (hitWins(c.drawRank, order, c.pickId, *bestRank, *bestOrder, *bestPick)) {
      let centerPx = c.centerNorm * sc + pan;
      let hitRadiusPx = max(
        (c.radiusPx + c.strokeWidthPx * 0.5) * u.dpr,
        c.hitRadiusPx * u.dpr,
      );
      if (length(p - centerPx) <= hitRadiusPx) {
        *bestRank = c.drawRank;
        *bestOrder = order;
        *bestPick = c.pickId;
      }
    }
  }
}

@compute @workgroup_size(64)
fn pickPointGrid(@builtin(local_invocation_index) lid: u32) {
  var bestRank = 0u;
  var bestOrder = 0u;
  var bestPick = 0u;

  if (u.scalePx > 0.0) {
    let p = u.pointPx;
    let pan = u.panPx;
    let sc = max(u.imageSize * u.scalePx, vec2<f32>(1e-6, 1e-6));
    let normP = (p - pan) / sc;
    let maxPadPx = f32(gridData[0u]) * u.dpr + 2.0;
    let padNorm = vec2<f32>(maxPadPx, maxPadPx) / sc;
    let cx0 = clamp(i32(floor((normP.x - padNorm.x) * GRID_DIM_F)), 0, GRID_DIM - 1);
    let cy0 = clamp(i32(floor((normP.y - padNorm.y) * GRID_DIM_F)), 0, GRID_DIM - 1);
    let cx1 = clamp(i32(floor((normP.x + padNorm.x) * GRID_DIM_F)), 0, GRID_DIM - 1);
    let cy1 = clamp(i32(floor((normP.y + padNorm.y) * GRID_DIM_F)), 0, GRID_DIM - 1);

    for (var cy = cy0; cy <= cy1; cy++) {
      for (var cx = cx0; cx <= cx1; cx++) {
        let b = u32(cy * GRID_DIM + cx);
        let start = gridData[GRID_OFFSETS_BASE + b];
        let end = gridData[GRID_OFFSETS_BASE + b + 1u];
        for (var k = start + lid; k < end; k += 64u) {
          testPrimitiveEntry(
            gridData[GRID_ENTRIES_BASE + k],
            p,
            pan,
            sc,
            &bestRank,
            &bestOrder,
            &bestPick,
          );
        }
      }
    }

    let oStart = gridData[GRID_OFFSETS_BASE + GRID_OVERFLOW_BUCKET];
    let oEnd = gridData[GRID_OFFSETS_BASE + GRID_OVERFLOW_BUCKET + 1u];
    for (var k = oStart + lid; k < oEnd; k += 64u) {
      testPrimitiveEntry(
        gridData[GRID_ENTRIES_BASE + k],
        p,
        pan,
        sc,
        &bestRank,
        &bestOrder,
        &bestPick,
      );
    }
  }

  wgRank[lid] = bestRank;
  wgOrder[lid] = bestOrder;
  wgPick[lid] = bestPick;
  workgroupBarrier();

  for (var stride = 32u; stride > 0u; stride >>= 1u) {
    if (lid < stride) {
      let r1 = wgRank[lid + stride];
      let o1 = wgOrder[lid + stride];
      let p1 = wgPick[lid + stride];
      if (hitWins(r1, o1, p1, wgRank[lid], wgOrder[lid], wgPick[lid])) {
        wgRank[lid] = r1;
        wgOrder[lid] = o1;
        wgPick[lid] = p1;
      }
    }
    workgroupBarrier();
  }

  if (lid == 0u) {
    hits[0u] = wgPick[0u];
    hits[1u] = wgRank[0u];
    hits[2u] = wgOrder[0u];
    hits[3u] = 0u;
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
  private readonly vpUniformData = new ArrayBuffer(d.sizeOf(VectorViewportUniformsSchema));
  private readonly vpUniformF32 = new Float32Array(this.vpUniformData);
  private readonly vpUniformU32 = new Uint32Array(this.vpUniformData);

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
  private colorMaskBg: GPUBindGroup | null = null;
  private colorVectorBg: GPUBindGroup | null = null;
  private pickMaskBg: GPUBindGroup | null = null;
  private pickVectorBg: GPUBindGroup | null = null;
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
  private readonly computePickPipelines: {
    readonly buildBgl: GPUBindGroupLayout;
    readonly queryBgl: GPUBindGroupLayout;
    readonly clearPipeline: GPUComputePipeline;
    readonly countPipeline: GPUComputePipeline;
    readonly prefixSumPipeline: GPUComputePipeline;
    readonly scatterPipeline: GPUComputePipeline;
    readonly queryPipeline: GPUComputePipeline;
  } | null = null;
  private computePick: {
    readonly uniformBuffer: GPUBuffer;
    readonly uniformData: ArrayBuffer;
    readonly uniformF32: Float32Array;
    readonly uniformU32: Uint32Array;
    readonly gridCountsBuffer: GPUBuffer;
    readonly hitsBuffer: GPUBuffer;
    gridDataBuffer: GPUBuffer;
    gridEntryCapacity: number;
    buildBindGroup: GPUBindGroup | null;
    queryBindGroup: GPUBindGroup | null;
  } | null = null;
  private computePickGridDirty = true;

  private disposed = false;

  constructor(
    runtime: GpuSessionResourceHost,
    private readonly session: GpuCoreReadySession,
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
    if (typeof device.createComputePipeline === "function") {
      const buildMod = device.createShaderModule({ code: VECTOR_MASK_PICK_GRID_BUILD_WGSL });
      const queryMod = device.createShaderModule({ code: VECTOR_MASK_PICK_GRID_QUERY_WGSL });
      const sharedEntries: GPUBindGroupLayoutEntry[] = [
        { binding: 0, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 5, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 6, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "read-only-storage" } },
      ];
      const buildBgl = device.createBindGroupLayout({
        entries: [
          ...sharedEntries,
          { binding: 7, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "storage" } },
          { binding: 8, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "storage" } },
        ],
      });
      const queryBgl = device.createBindGroupLayout({
        entries: [
          ...sharedEntries,
          {
            binding: 7,
            visibility: GPU_SHADER_STAGE.COMPUTE,
            buffer: { type: "read-only-storage" },
          },
          { binding: 8, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "storage" } },
        ],
      });
      const buildLayout = device.createPipelineLayout({ bindGroupLayouts: [buildBgl] });
      const queryLayout = device.createPipelineLayout({ bindGroupLayouts: [queryBgl] });
      this.computePickPipelines = {
        buildBgl,
        queryBgl,
        clearPipeline: device.createComputePipeline({
          layout: buildLayout,
          compute: { module: buildMod, entryPoint: "clearGridCounts" },
        }),
        countPipeline: device.createComputePipeline({
          layout: buildLayout,
          compute: { module: buildMod, entryPoint: "countGridCells" },
        }),
        prefixSumPipeline: device.createComputePipeline({
          layout: buildLayout,
          compute: { module: buildMod, entryPoint: "prefixSumGrid" },
        }),
        scatterPipeline: device.createComputePipeline({
          layout: buildLayout,
          compute: { module: buildMod, entryPoint: "scatterGridCells" },
        }),
        queryPipeline: device.createComputePipeline({
          layout: queryLayout,
          compute: { module: queryMod, entryPoint: "pickPointGrid" },
        }),
      };
    }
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
    const computeBytes = this.computePick
      ? PICK_COMPUTE_UNIFORM_BYTES +
        this.computePick.gridCountsBuffer.size +
        this.computePick.gridDataBuffer.size +
        this.computePick.hitsBuffer.size
      : 0;
    const totalBytes =
      (this.triangleOrder?.buffer.size ?? 0) +
      this.triBuffer.size +
      this.obbBuffer.size +
      this.segBuffer.size +
      this.circleBuffer.size +
      this.maskTileBuffer.size +
      this.maskWordBuffer.size +
      computeBytes;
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
      this.colorMaskBg = null;
      this.colorVectorBg = null;
      this.pickMaskBg = null;
      this.pickVectorBg = null;
    }
    this.computePickGridDirty = true;
    if (this.computePick) {
      this.computePick.buildBindGroup = null;
      this.computePick.queryBindGroup = null;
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

  private writeViewportUniform(
    targetBuffer: GPUBuffer,
    canvasW: number,
    canvasH: number,
    panX: number,
    panY: number,
    scale: number,
    dpr: number,
    pickOriginX: number,
    pickOriginY: number,
    isPickPass: number,
  ): void {
    const f32 = this.vpUniformF32;
    const u32 = this.vpUniformU32;
    f32[0] = canvasW;
    f32[1] = canvasH;
    f32[2] = panX;
    f32[3] = panY;
    f32[4] = scale;
    f32[5] = dpr;
    f32[6] = this.imageWidth;
    f32[7] = this.imageHeight;
    f32[8] = pickOriginX;
    f32[9] = pickOriginY;
    u32[10] = isPickPass;
    u32[11] = this.maxDrawRank;
    this.session.device.queue.writeBuffer(targetBuffer, 0, this.vpUniformData);
  }

  private getDrawBindGroup(
    cache: "color" | "pick",
    isMask: boolean,
    vpBuffer: GPUBuffer,
  ): GPUBindGroup {
    const { device } = this.session;
    if (isMask) {
      const existing = cache === "color" ? this.colorMaskBg : this.pickMaskBg;
      if (existing) return existing;
      const created = device.createBindGroup({
        layout: this.maskBgl,
        entries: [
          { binding: 0, resource: { buffer: vpBuffer } },
          { binding: 1, resource: { buffer: this.maskTileBuffer } },
          { binding: 2, resource: { buffer: this.maskWordBuffer } },
        ],
      });
      if (cache === "color") this.colorMaskBg = created;
      else this.pickMaskBg = created;
      return created;
    }
    const existing = cache === "color" ? this.colorVectorBg : this.pickVectorBg;
    if (existing) return existing;
    const created = device.createBindGroup({
      layout: this.vectorBgl,
      entries: [
        { binding: 0, resource: { buffer: vpBuffer } },
        { binding: 1, resource: { buffer: this.triBuffer } },
        { binding: 2, resource: { buffer: this.obbBuffer } },
        { binding: 3, resource: { buffer: this.segBuffer } },
        { binding: 4, resource: { buffer: this.circleBuffer } },
      ],
    });
    if (cache === "color") this.colorVectorBg = created;
    else this.pickVectorBg = created;
    return created;
  }

  private encodeDraws(
    pass: GPURenderPassEncoder | GPURenderBundleEncoder,
    vpBuffer: GPUBuffer,
    pipelines: Pipelines,
    draws: readonly ColorDraw[],
    cache: "color" | "pick",
  ): void {
    let bound: GPUBindGroup | undefined;
    for (const draw of draws) {
      const { primitive, first, count } = draw;
      const group = this.getDrawBindGroup(cache, primitive === "mask", vpBuffer);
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

  prepareColorOverlay(viewport: GpuViewportTransform): boolean {
    if (this.disposed) return false;
    this.lastViewport = viewport;
    if (!this.hasDrawablePrimitives()) return false;
    const { canvasWidth, canvasHeight, dpr, panX, panY, scale } = viewport;
    this.writeViewportUniform(
      this.session.root.unwrap(this.colorVpUniform.buffer),
      Math.max(1, Math.round(canvasWidth * dpr)),
      Math.max(1, Math.round(canvasHeight * dpr)),
      panX * dpr,
      panY * dpr,
      scale * dpr,
      dpr,
      0,
      0,
      0,
    );
    return true;
  }

  encodeColorOverlayIntoPass(pass: GPURenderPassEncoder, useRgba8Format = false): void {
    if (this.disposed || !this.hasDrawablePrimitives()) return;
    const format = useRgba8Format ? "rgba8unorm" : this.session.preferredFormat;
    const pipelines = useRgba8Format ? this.rgbaPipelines : this.colorPipelines;
    const vpBuffer = this.session.root.unwrap(this.colorVpUniform.buffer);
    if (this.lastColorFormat === format && this.colorSpans.length > 1) {
      if (!this.colorBundle) {
        const bundle = this.session.device.createRenderBundleEncoder({ colorFormats: [format] });
        this.encodeDraws(bundle, vpBuffer, pipelines, this.colorSpans, "color");
        this.colorBundle = bundle.finish();
      }
      pass.executeBundles([this.colorBundle]);
    } else {
      this.lastColorFormat = format;
      this.colorBundle = null;
      this.encodeDraws(pass, vpBuffer, pipelines, this.colorSpans, "color");
    }
  }

  encodeColorOverlayPass(
    encoder: GPUCommandEncoder,
    targetView: GPUTextureView,
    viewport: GpuViewportTransform,
    { useRgba8Format = false, clear = false }: { useRgba8Format?: boolean; clear?: boolean } = {},
  ): void {
    const hasDrawable = this.prepareColorOverlay(viewport);
    if (!hasDrawable && !clear) return;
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
    if (hasDrawable) {
      this.encodeColorOverlayIntoPass(pass, useRgba8Format);
    }
    pass.end();
  }

  private encodePick(
    encoder: GPUCommandEncoder,
    colorView: GPUTextureView,
    depthView: GPUTextureView,
    canvasW: number,
    canvasH: number,
    panX: number,
    panY: number,
    scale: number,
    dpr: number,
    pickOriginX: number,
    pickOriginY: number,
    isPickPass: number,
  ): void {
    const vpBuffer = this.session.root.unwrap(this.pickVpUniform.buffer);
    this.writeViewportUniform(
      vpBuffer,
      canvasW,
      canvasH,
      panX,
      panY,
      scale,
      dpr,
      pickOriginX,
      pickOriginY,
      isPickPass,
    );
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
    this.encodeDraws(pass, vpBuffer, this.pickPipelines, drawSpans, "pick");
    pass.end();
  }

  supportsComputePick(): boolean {
    return !this.disposed && this.computePickPipelines !== null;
  }

  private ensureComputePick(maxGridEntries: number) {
    const pipelines = this.computePickPipelines!;
    const { device } = this.session;
    if (!this.computePick) {
      const gridEntryCapacity = Math.max(256, maxGridEntries);
      const uniformData = new ArrayBuffer(PICK_COMPUTE_UNIFORM_BYTES);
      this.computePick = {
        uniformBuffer: device.createBuffer({
          size: PICK_COMPUTE_UNIFORM_BYTES,
          usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
        }),
        uniformData,
        uniformF32: new Float32Array(uniformData),
        uniformU32: new Uint32Array(uniformData),
        gridCountsBuffer: device.createBuffer({
          size: PICK_GRID_COUNTS_BYTES,
          usage: GPU_BUFFER_USAGE.STORAGE,
        }),
        gridDataBuffer: device.createBuffer({
          size: (PICK_GRID_ENTRIES_BASE + gridEntryCapacity) * 4,
          usage: GPU_BUFFER_USAGE.STORAGE,
        }),
        hitsBuffer: device.createBuffer({
          size: PICK_HIT_BYTES,
          usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_SRC,
        }),
        gridEntryCapacity,
        buildBindGroup: null,
        queryBindGroup: null,
      };
      this.syncVramAccounting();
    }
    const state = this.computePick;
    if (maxGridEntries > state.gridEntryCapacity) {
      let nextCapacity = state.gridEntryCapacity;
      while (nextCapacity < maxGridEntries) nextCapacity *= 2;
      state.gridDataBuffer.destroy();
      state.gridDataBuffer = device.createBuffer({
        size: (PICK_GRID_ENTRIES_BASE + nextCapacity) * 4,
        usage: GPU_BUFFER_USAGE.STORAGE,
      });
      state.gridEntryCapacity = nextCapacity;
      state.buildBindGroup = null;
      state.queryBindGroup = null;
      this.computePickGridDirty = true;
      this.syncVramAccounting();
    }
    if (!state.buildBindGroup || !state.queryBindGroup) {
      const sharedResources: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: state.uniformBuffer } },
        { binding: 1, resource: { buffer: this.triBuffer } },
        { binding: 2, resource: { buffer: this.obbBuffer } },
        { binding: 3, resource: { buffer: this.segBuffer } },
        { binding: 4, resource: { buffer: this.circleBuffer } },
        { binding: 5, resource: { buffer: this.maskTileBuffer } },
        { binding: 6, resource: { buffer: this.maskWordBuffer } },
      ];
      state.buildBindGroup = device.createBindGroup({
        layout: pipelines.buildBgl,
        entries: [
          ...sharedResources,
          { binding: 7, resource: { buffer: state.gridCountsBuffer } },
          { binding: 8, resource: { buffer: state.gridDataBuffer } },
        ],
      });
      state.queryBindGroup = device.createBindGroup({
        layout: pipelines.queryBgl,
        entries: [
          ...sharedResources,
          { binding: 7, resource: { buffer: state.gridDataBuffer } },
          { binding: 8, resource: { buffer: state.hitsBuffer } },
        ],
      });
    }
    return state;
  }

  encodeComputePointPickPass(
    encoder: GPUCommandEncoder,
    viewport: GpuViewportTransform,
    cssX: number,
    cssY: number,
    readbackBuffer: GPUBuffer,
  ): boolean {
    if (!this.supportsComputePick() || !this.hasDrawablePrimitives()) return false;
    const pipelines = this.computePickPipelines!;
    const obbCount = this.vectors?.obbCount ?? 0;
    const triCount = Math.floor((this.vectors?.triVertexCount ?? 0) / 3);
    const segCount = this.vectors?.segCount ?? 0;
    const circleCount = this.vectors?.circleCount ?? 0;
    const maskCount = this.masks?.tileCount ?? 0;
    const maxCount = Math.max(obbCount, triCount, segCount, circleCount, maskCount);
    if (maxCount === 0) return false;
    const maxGridEntries = 4 * (obbCount + triCount + segCount + circleCount + maskCount);
    const state = this.ensureComputePick(maxGridEntries);
    const { dpr, panX, panY, scale } = viewport;
    const f32 = state.uniformF32;
    const u32 = state.uniformU32;
    f32[0] = Math.floor(cssX * dpr) + 0.5;
    f32[1] = Math.floor(cssY * dpr) + 0.5;
    f32[2] = panX * dpr;
    f32[3] = panY * dpr;
    f32[4] = this.imageWidth;
    f32[5] = this.imageHeight;
    f32[6] = scale * dpr;
    f32[7] = dpr;
    u32[8] = obbCount;
    u32[9] = triCount;
    u32[10] = segCount;
    u32[11] = circleCount;
    u32[12] = maskCount;
    u32[13] = 0;
    u32[14] = 0;
    u32[15] = 0;
    this.session.device.queue.writeBuffer(state.uniformBuffer, 0, state.uniformData);

    const pass = encoder.beginComputePass();
    if (this.computePickGridDirty) {
      const buildWgs = Math.ceil(maxCount / PICK_BUILD_WORKGROUP_SIZE);
      pass.setBindGroup(0, state.buildBindGroup!);
      pass.setPipeline(pipelines.clearPipeline);
      pass.dispatchWorkgroups(1);
      pass.setPipeline(pipelines.countPipeline);
      pass.dispatchWorkgroups(buildWgs);
      pass.setPipeline(pipelines.prefixSumPipeline);
      pass.dispatchWorkgroups(1);
      pass.setPipeline(pipelines.scatterPipeline);
      pass.dispatchWorkgroups(buildWgs);
      this.computePickGridDirty = false;
    }
    pass.setPipeline(pipelines.queryPipeline);
    pass.setBindGroup(0, state.queryBindGroup!);
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(state.hitsBuffer, 0, readbackBuffer, 0, 4);
    return true;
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
    this.encodePick(
      encoder,
      pickColorView,
      pickDepthView,
      Math.max(1, Math.round(canvasWidth * dpr)),
      Math.max(1, Math.round(canvasHeight * dpr)),
      panX * dpr,
      panY * dpr,
      scale * dpr,
      dpr,
      Math.floor(cssX * dpr),
      Math.floor(cssY * dpr),
      1,
    );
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
    this.encodePick(
      encoder,
      pickColorView,
      pickDepthView,
      canvasWidth,
      canvasHeight,
      panX,
      panY,
      scale,
      1,
      0,
      0,
      2,
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sceneRevision++;
    this.colorSpans = [];
    this.colorBundle = null;
    this.colorMaskBg = null;
    this.colorVectorBg = null;
    this.pickMaskBg = null;
    this.pickVectorBg = null;
    this.masks = null;
    this.vectors = null;
    this.triangleOrder?.buffer.destroy();
    this.triangleOrder = null;
    if (this.computePick) {
      this.computePick.uniformBuffer.destroy();
      this.computePick.gridCountsBuffer.destroy();
      this.computePick.gridDataBuffer.destroy();
      this.computePick.hitsBuffer.destroy();
      this.computePick = null;
    }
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
