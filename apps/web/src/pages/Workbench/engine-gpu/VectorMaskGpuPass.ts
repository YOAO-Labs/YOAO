import tgpu from "typegpu";
import * as d from "typegpu/data";
import { BIT_MASK_TILE_WGSL, type PackedBitMaskSceneBuffers } from "./maskBitTileShader";
import type { WorkbenchGpuReadySession, WorkbenchGpuRuntime } from "./runtime";
import { GPU_BUFFER_USAGE, GPU_SHADER_STAGE, type GpuViewportTransform } from "./schemas";
import {
  GpuCircleInstanceSchema,
  GpuObbInstanceSchema,
  GpuSegmentInstanceSchema,
  GpuTriangleVertexSchema,
  VectorViewportUniformsSchema,
  type PackedVectorSceneBuffers,
} from "./vectorPacker";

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
  return clamp(f32(drawRank + 1u) / denom, 0.0001, 0.9999);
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
  let col = unpack4x8unorm(in.fillRgba);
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

export class VectorMaskGpuPass {
  private readonly runtime: WorkbenchGpuRuntime;
  private readonly session: WorkbenchGpuReadySession;

  private readonly colorVpUniform;
  private readonly pickVpUniform;

  private triBuffer: GPUBuffer;
  private obbBuffer: GPUBuffer;
  private segBuffer: GPUBuffer;
  private circleBuffer: GPUBuffer;
  private maskTileBuffer: GPUBuffer;
  private maskWordBuffer: GPUBuffer;

  private uploadedVectorRev = -1;
  private uploadedMaskRev = -1;

  private triVertexCount = 0;
  private obbCount = 0;
  private segCount = 0;
  private circleCount = 0;
  private maskTileCount = 0;
  private maxDrawRank = 1;
  private shapeCount = 0;
  private imageWidth = 1;
  private imageHeight = 1;
  private lastViewport: GpuViewportTransform | null = null;

  private maskPickIds: readonly string[] = [];
  private vectorPickIds: readonly string[] = [];

  private readonly vectorBgl: GPUBindGroupLayout;
  private readonly maskBgl: GPUBindGroupLayout;

  private readonly maskColorPipeline: GPURenderPipeline;
  private readonly triColorPipeline: GPURenderPipeline;
  private readonly obbColorPipeline: GPURenderPipeline;
  private readonly segColorPipeline: GPURenderPipeline;
  private readonly circleColorPipeline: GPURenderPipeline;

  private readonly maskStraightRgbaPipeline: GPURenderPipeline;
  private readonly triStraightRgbaPipeline: GPURenderPipeline;
  private readonly obbStraightRgbaPipeline: GPURenderPipeline;
  private readonly segStraightRgbaPipeline: GPURenderPipeline;
  private readonly circleStraightRgbaPipeline: GPURenderPipeline;

  private readonly maskPickPipeline: GPURenderPipeline;
  private readonly triPickPipeline: GPURenderPipeline;
  private readonly obbPickPipeline: GPURenderPipeline;
  private readonly segPickPipeline: GPURenderPipeline;
  private readonly circlePickPipeline: GPURenderPipeline;

  private disposed = false;

  constructor(runtime: WorkbenchGpuRuntime, session: WorkbenchGpuReadySession) {
    this.runtime = runtime;
    this.session = session;
    const { root, device, preferredFormat } = session;

    this.colorVpUniform = root.createUniform(VectorViewportUniformsSchema);
    this.pickVpUniform = root.createUniform(VectorViewportUniformsSchema);

    const allocStorage = (bytes: number): GPUBuffer =>
      device.createBuffer({
        size: Math.max(64, bytes),
        usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
      });

    this.triBuffer = allocStorage(4096);
    this.obbBuffer = allocStorage(4096);
    this.segBuffer = allocStorage(4096);
    this.circleBuffer = allocStorage(1024);
    this.maskTileBuffer = allocStorage(1024);
    this.maskWordBuffer = allocStorage(4096);

    const vecMod = device.createShaderModule({ code: VECTOR_INSTANCED_WGSL });
    const maskMod = device.createShaderModule({ code: BIT_MASK_TILE_WGSL });

    const vis = GPU_SHADER_STAGE.VERTEX | GPU_SHADER_STAGE.FRAGMENT;
    this.vectorBgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: vis, buffer: { type: "uniform" } },
        { binding: 1, visibility: vis, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: vis, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: vis, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: vis, buffer: { type: "read-only-storage" } },
      ],
    });
    this.maskBgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: vis, buffer: { type: "uniform" } },
        { binding: 1, visibility: vis, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: vis, buffer: { type: "read-only-storage" } },
      ],
    });

    const vecLayout = device.createPipelineLayout({ bindGroupLayouts: [this.vectorBgl] });
    const maskLayout = device.createPipelineLayout({ bindGroupLayouts: [this.maskBgl] });

    const makeColorPipe = (
      layout: GPUPipelineLayout,
      module: GPUShaderModule,
      vsEntry: string,
      fsEntry: string,
      format: GPUTextureFormat,
    ): GPURenderPipeline =>
      device.createRenderPipeline({
        layout,
        vertex: { module, entryPoint: vsEntry },
        fragment: {
          module,
          entryPoint: fsEntry,
          targets: [{ format, blend: PREMULTIPLIED_ALPHA_BLEND }],
        },
        primitive: { topology: "triangle-list" },
      });

    this.maskColorPipeline = makeColorPipe(
      maskLayout,
      maskMod,
      "vsBitMaskTile",
      "fsBitMaskColor",
      preferredFormat,
    );
    this.triColorPipeline = makeColorPipe(
      vecLayout,
      vecMod,
      "vsPolyTri",
      "fsPolyTriColor",
      preferredFormat,
    );
    this.obbColorPipeline = makeColorPipe(
      vecLayout,
      vecMod,
      "vsObb",
      "fsObbColor",
      preferredFormat,
    );
    this.segColorPipeline = makeColorPipe(
      vecLayout,
      vecMod,
      "vsSegment",
      "fsSegmentColor",
      preferredFormat,
    );
    this.circleColorPipeline = makeColorPipe(
      vecLayout,
      vecMod,
      "vsCircle",
      "fsCircleColor",
      preferredFormat,
    );

    if (preferredFormat === "rgba8unorm") {
      this.maskStraightRgbaPipeline = this.maskColorPipeline;
      this.triStraightRgbaPipeline = this.triColorPipeline;
      this.obbStraightRgbaPipeline = this.obbColorPipeline;
      this.segStraightRgbaPipeline = this.segColorPipeline;
      this.circleStraightRgbaPipeline = this.circleColorPipeline;
    } else {
      this.maskStraightRgbaPipeline = makeColorPipe(
        maskLayout,
        maskMod,
        "vsBitMaskTile",
        "fsBitMaskColor",
        "rgba8unorm",
      );
      this.triStraightRgbaPipeline = makeColorPipe(
        vecLayout,
        vecMod,
        "vsPolyTri",
        "fsPolyTriColor",
        "rgba8unorm",
      );
      this.obbStraightRgbaPipeline = makeColorPipe(
        vecLayout,
        vecMod,
        "vsObb",
        "fsObbColor",
        "rgba8unorm",
      );
      this.segStraightRgbaPipeline = makeColorPipe(
        vecLayout,
        vecMod,
        "vsSegment",
        "fsSegmentColor",
        "rgba8unorm",
      );
      this.circleStraightRgbaPipeline = makeColorPipe(
        vecLayout,
        vecMod,
        "vsCircle",
        "fsCircleColor",
        "rgba8unorm",
      );
    }

    const makePickPipe = (
      layout: GPUPipelineLayout,
      module: GPUShaderModule,
      vsEntry: string,
      fsEntry: string,
    ): GPURenderPipeline =>
      device.createRenderPipeline({
        layout,
        vertex: { module, entryPoint: vsEntry },
        fragment: {
          module,
          entryPoint: fsEntry,
          targets: [{ format: "r32uint" }],
        },
        depthStencil: {
          format: "depth24plus",
          depthWriteEnabled: true,
          depthCompare: "greater-equal",
        },
        primitive: { topology: "triangle-list" },
      });

    this.maskPickPipeline = makePickPipe(maskLayout, maskMod, "vsBitMaskTile", "fsBitMaskPick");
    this.triPickPipeline = makePickPipe(vecLayout, vecMod, "vsPolyTri", "fsPolyTriPick");
    this.obbPickPipeline = makePickPipe(vecLayout, vecMod, "vsObb", "fsObbPick");
    this.segPickPipeline = makePickPipe(vecLayout, vecMod, "vsSegment", "fsSegmentPick");
    this.circlePickPipeline = makePickPipe(vecLayout, vecMod, "vsCircle", "fsCirclePick");

    this.syncVramAccounting();
  }

  private ensureStorageBuffer(current: GPUBuffer, data: ArrayBuffer): GPUBuffer {
    const { device } = this.session;
    let target = current;
    if (target.size < data.byteLength) {
      let nextSize = Math.max(64, target.size);
      while (nextSize < data.byteLength) nextSize *= 2;
      target.destroy();
      target = device.createBuffer({
        size: nextSize,
        usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
      });
    }
    if (data.byteLength > 0) {
      device.queue.writeBuffer(target, 0, data, 0, data.byteLength);
    }
    return target;
  }

  private syncVramAccounting(): void {
    if (this.disposed) return;
    const totalBytes =
      this.triBuffer.size +
      this.obbBuffer.size +
      this.segBuffer.size +
      this.circleBuffer.size +
      this.maskTileBuffer.size +
      this.maskWordBuffer.size;
    this.runtime.syncVectorMaskVramBytes(totalBytes, this.shapeCount, this.maskTileCount);
  }

  syncScene(scene: VectorMaskGpuSceneState): void {
    if (this.disposed) return;
    this.imageWidth = Math.max(1, scene.imageWidth);
    this.imageHeight = Math.max(1, scene.imageHeight);

    const { masks, vectors } = scene;
    let changed = false;

    if (masks) {
      if (masks.revision !== this.uploadedMaskRev) {
        this.maskTileBuffer = this.ensureStorageBuffer(
          this.maskTileBuffer,
          masks.tileInstancesData,
        );
        this.maskWordBuffer = this.ensureStorageBuffer(this.maskWordBuffer, masks.maskWordsData);
        this.uploadedMaskRev = masks.revision;
        changed = true;
      }
      this.maskTileCount = masks.tileCount;
      this.maskPickIds = masks.pickIdToAnnotationId;
    } else {
      this.maskTileCount = 0;
      this.maskPickIds = [];
    }

    if (vectors) {
      if (vectors.revision !== this.uploadedVectorRev) {
        this.obbBuffer = this.ensureStorageBuffer(this.obbBuffer, vectors.obbData);
        this.triBuffer = this.ensureStorageBuffer(this.triBuffer, vectors.triData);
        this.segBuffer = this.ensureStorageBuffer(this.segBuffer, vectors.segData);
        this.circleBuffer = this.ensureStorageBuffer(this.circleBuffer, vectors.circleData);
        this.uploadedVectorRev = vectors.revision;
        changed = true;
      }
      this.obbCount = vectors.obbCount;
      this.triVertexCount = vectors.triVertexCount;
      this.segCount = vectors.segCount;
      this.circleCount = vectors.circleCount;
      this.shapeCount = vectors.shapeCount;
      this.vectorPickIds = vectors.pickIdToAnnotationId;
    } else {
      this.obbCount = 0;
      this.triVertexCount = 0;
      this.segCount = 0;
      this.circleCount = 0;
      this.shapeCount = 0;
      this.vectorPickIds = [];
    }

    const maskRank = masks?.nextDrawRank ?? 0;
    const vecRank = vectors?.maxDrawRank ?? 0;
    this.maxDrawRank = Math.max(1, maskRank, vecRank);

    if (changed) {
      this.syncVramAccounting();
    } else {
      this.runtime.syncVectorMaskVramBytes(
        this.triBuffer.size +
          this.obbBuffer.size +
          this.segBuffer.size +
          this.circleBuffer.size +
          this.maskTileBuffer.size +
          this.maskWordBuffer.size,
        this.shapeCount,
        this.maskTileCount,
      );
    }
  }

  hasDrawablePrimitives(): boolean {
    return (
      this.maskTileCount > 0 ||
      this.triVertexCount > 0 ||
      this.obbCount > 0 ||
      this.segCount > 0 ||
      this.circleCount > 0
    );
  }

  resolvePickId(rawPickId: number): string | null {
    if (rawPickId <= 0) return null;
    const fromVec = this.vectorPickIds[rawPickId];
    if (fromVec) return fromVec;
    const fromMask = this.maskPickIds[rawPickId];
    return fromMask || null;
  }

  getLastViewport(): GpuViewportTransform | null {
    return this.lastViewport;
  }

  getSceneRevisionKey(): string {
    return `${this.uploadedMaskRev}:${this.uploadedVectorRev}:${this.imageWidth}x${this.imageHeight}`;
  }

  encodeColorOverlayPass(
    encoder: GPUCommandEncoder,
    targetView: GPUTextureView,
    viewport: GpuViewportTransform,
    useRgba8Format = false,
  ): void {
    if (this.disposed) return;
    this.lastViewport = viewport;
    if (!this.hasDrawablePrimitives()) return;

    const { root, device } = this.session;
    const physW = Math.max(1, Math.round(viewport.canvasWidth * viewport.dpr));
    const physH = Math.max(1, Math.round(viewport.canvasHeight * viewport.dpr));

    this.colorVpUniform.write({
      canvasSize: d.vec2f(physW, physH),
      pan: d.vec2f(viewport.panX * viewport.dpr, viewport.panY * viewport.dpr),
      scale: viewport.scale * viewport.dpr,
      dpr: viewport.dpr,
      imageSize: d.vec2f(this.imageWidth, this.imageHeight),
      pickOriginPx: d.vec2f(0, 0),
      isPickPass: 0,
      maxDrawRank: this.maxDrawRank,
    });

    const vpBuffer = root.unwrap(this.colorVpUniform.buffer);
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: targetView,
          loadOp: "load",
          storeOp: "store",
        },
      ],
    });

    if (this.maskTileCount > 0) {
      const maskBg = device.createBindGroup({
        layout: this.maskBgl,
        entries: [
          { binding: 0, resource: { buffer: vpBuffer } },
          { binding: 1, resource: { buffer: this.maskTileBuffer } },
          { binding: 2, resource: { buffer: this.maskWordBuffer } },
        ],
      });
      pass.setPipeline(useRgba8Format ? this.maskStraightRgbaPipeline : this.maskColorPipeline);
      pass.setBindGroup(0, maskBg);
      pass.draw(6, this.maskTileCount);
    }

    if (this.triVertexCount > 0 || this.obbCount > 0 || this.segCount > 0 || this.circleCount > 0) {
      const vecBg = device.createBindGroup({
        layout: this.vectorBgl,
        entries: [
          { binding: 0, resource: { buffer: vpBuffer } },
          { binding: 1, resource: { buffer: this.triBuffer } },
          { binding: 2, resource: { buffer: this.obbBuffer } },
          { binding: 3, resource: { buffer: this.segBuffer } },
          { binding: 4, resource: { buffer: this.circleBuffer } },
        ],
      });

      if (this.triVertexCount > 0) {
        pass.setPipeline(useRgba8Format ? this.triStraightRgbaPipeline : this.triColorPipeline);
        pass.setBindGroup(0, vecBg);
        pass.draw(this.triVertexCount);
      }
      if (this.obbCount > 0) {
        pass.setPipeline(useRgba8Format ? this.obbStraightRgbaPipeline : this.obbColorPipeline);
        pass.setBindGroup(0, vecBg);
        pass.draw(6, this.obbCount);
      }
      if (this.segCount > 0) {
        pass.setPipeline(useRgba8Format ? this.segStraightRgbaPipeline : this.segColorPipeline);
        pass.setBindGroup(0, vecBg);
        pass.draw(6, this.segCount);
      }
      if (this.circleCount > 0) {
        pass.setPipeline(
          useRgba8Format ? this.circleStraightRgbaPipeline : this.circleColorPipeline,
        );
        pass.setBindGroup(0, vecBg);
        pass.draw(6, this.circleCount);
      }
    }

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
    const { root, device } = this.session;
    const physW = Math.max(1, Math.round(viewport.canvasWidth * viewport.dpr));
    const physH = Math.max(1, Math.round(viewport.canvasHeight * viewport.dpr));
    const pickPhysX = Math.floor(cssX * viewport.dpr);
    const pickPhysY = Math.floor(cssY * viewport.dpr);

    this.pickVpUniform.write({
      canvasSize: d.vec2f(physW, physH),
      pan: d.vec2f(viewport.panX * viewport.dpr, viewport.panY * viewport.dpr),
      scale: viewport.scale * viewport.dpr,
      dpr: viewport.dpr,
      imageSize: d.vec2f(this.imageWidth, this.imageHeight),
      pickOriginPx: d.vec2f(pickPhysX, pickPhysY),
      isPickPass: 1,
      maxDrawRank: this.maxDrawRank,
    });

    const vpBuffer = root.unwrap(this.pickVpUniform.buffer);
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: pickColorView,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: "clear",
          storeOp: "store",
        },
      ],
      depthStencilAttachment: {
        view: pickDepthView,
        depthClearValue: 0,
        depthLoadOp: "clear",
        depthStoreOp: "store",
      },
    });

    if (this.maskTileCount > 0) {
      const maskBg = device.createBindGroup({
        layout: this.maskBgl,
        entries: [
          { binding: 0, resource: { buffer: vpBuffer } },
          { binding: 1, resource: { buffer: this.maskTileBuffer } },
          { binding: 2, resource: { buffer: this.maskWordBuffer } },
        ],
      });
      pass.setPipeline(this.maskPickPipeline);
      pass.setBindGroup(0, maskBg);
      pass.draw(6, this.maskTileCount);
    }

    if (this.triVertexCount > 0 || this.obbCount > 0 || this.segCount > 0 || this.circleCount > 0) {
      const vecBg = device.createBindGroup({
        layout: this.vectorBgl,
        entries: [
          { binding: 0, resource: { buffer: vpBuffer } },
          { binding: 1, resource: { buffer: this.triBuffer } },
          { binding: 2, resource: { buffer: this.obbBuffer } },
          { binding: 3, resource: { buffer: this.segBuffer } },
          { binding: 4, resource: { buffer: this.circleBuffer } },
        ],
      });

      if (this.triVertexCount > 0) {
        pass.setPipeline(this.triPickPipeline);
        pass.setBindGroup(0, vecBg);
        pass.draw(this.triVertexCount);
      }
      if (this.obbCount > 0) {
        pass.setPipeline(this.obbPickPipeline);
        pass.setBindGroup(0, vecBg);
        pass.draw(6, this.obbCount);
      }
      if (this.segCount > 0) {
        pass.setPipeline(this.segPickPipeline);
        pass.setBindGroup(0, vecBg);
        pass.draw(6, this.segCount);
      }
      if (this.circleCount > 0) {
        pass.setPipeline(this.circlePickPipeline);
        pass.setBindGroup(0, vecBg);
        pass.draw(6, this.circleCount);
      }
    }

    pass.end();
  }

  encodeViewportPickMapPass(
    encoder: GPUCommandEncoder,
    pickColorView: GPUTextureView,
    pickDepthView: GPUTextureView,
    mapWidth: number,
    mapHeight: number,
    panX: number,
    panY: number,
    scale: number,
  ): void {
    if (this.disposed) return;
    const { root, device } = this.session;
    this.pickVpUniform.write({
      canvasSize: d.vec2f(Math.max(1, mapWidth), Math.max(1, mapHeight)),
      pan: d.vec2f(panX, panY),
      scale,
      dpr: 1,
      imageSize: d.vec2f(this.imageWidth, this.imageHeight),
      pickOriginPx: d.vec2f(0, 0),
      isPickPass: 2,
      maxDrawRank: this.maxDrawRank,
    });

    const vpBuffer = root.unwrap(this.pickVpUniform.buffer);
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: pickColorView,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: "clear",
          storeOp: "store",
        },
      ],
      depthStencilAttachment: {
        view: pickDepthView,
        depthClearValue: 0,
        depthLoadOp: "clear",
        depthStoreOp: "store",
      },
    });

    if (this.maskTileCount > 0) {
      const maskBg = device.createBindGroup({
        layout: this.maskBgl,
        entries: [
          { binding: 0, resource: { buffer: vpBuffer } },
          { binding: 1, resource: { buffer: this.maskTileBuffer } },
          { binding: 2, resource: { buffer: this.maskWordBuffer } },
        ],
      });
      pass.setPipeline(this.maskPickPipeline);
      pass.setBindGroup(0, maskBg);
      pass.draw(6, this.maskTileCount);
    }

    if (this.triVertexCount > 0 || this.obbCount > 0 || this.segCount > 0 || this.circleCount > 0) {
      const vecBg = device.createBindGroup({
        layout: this.vectorBgl,
        entries: [
          { binding: 0, resource: { buffer: vpBuffer } },
          { binding: 1, resource: { buffer: this.triBuffer } },
          { binding: 2, resource: { buffer: this.obbBuffer } },
          { binding: 3, resource: { buffer: this.segBuffer } },
          { binding: 4, resource: { buffer: this.circleBuffer } },
        ],
      });

      if (this.triVertexCount > 0) {
        pass.setPipeline(this.triPickPipeline);
        pass.setBindGroup(0, vecBg);
        pass.draw(this.triVertexCount);
      }
      if (this.obbCount > 0) {
        pass.setPipeline(this.obbPickPipeline);
        pass.setBindGroup(0, vecBg);
        pass.draw(6, this.obbCount);
      }
      if (this.segCount > 0) {
        pass.setPipeline(this.segPickPipeline);
        pass.setBindGroup(0, vecBg);
        pass.draw(6, this.segCount);
      }
      if (this.circleCount > 0) {
        pass.setPipeline(this.circlePickPipeline);
        pass.setBindGroup(0, vecBg);
        pass.draw(6, this.circleCount);
      }
    }

    pass.end();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.triBuffer.destroy();
    this.obbBuffer.destroy();
    this.segBuffer.destroy();
    this.circleBuffer.destroy();
    this.maskTileBuffer.destroy();
    this.maskWordBuffer.destroy();
    this.colorVpUniform.buffer.destroy();
    this.pickVpUniform.buffer.destroy();
    this.runtime.syncVectorMaskVramBytes(0, 0, 0);
  }
}
