import tgpu from "typegpu";
import * as d from "typegpu/data";
import type { SensorCalibration } from "@/types";
import {
  BOX_FRONT_FACE_DIAGONALS,
  BOX_FRONT_FACE_EDGES,
  psrToCorners,
} from "../stages/three-d/geometry/box3d";
import { BOX_EDGES } from "../stages/three-d/geometry/projection";
import type { LiveDraftPsr } from "../stages/three-d/liveDraftPsrStore";
import type { SceneBox } from "../stages/three-d/PointCloudScene";
import type {
  GpuBufferRegistrationHandle,
  GpuCoreReadySession,
  GpuSessionResourceHost,
} from "./gpuDeviceSessionCore";
import {
  GPU_BUFFER_USAGE,
  GPU_SHADER_STAGE,
  type GpuViewportTransform,
  type WorkbenchGpuDomain,
} from "./schemas";
import type { SharedPointPositionSnapshot } from "./sharedPointPositionBuffer";
import { parseCssColorToRgbBytes } from "./vectorPacker";

export const CAMERA_PROJECTION_NEAR_PLANE_Z = 0.1;
export const CAMERA_DISTORTION_MODEL = {
  NONE: 0,
  PLUMB_BOB: 1,
  FISHEYE: 2,
} as const;
export type CameraDistortionModel =
  (typeof CAMERA_DISTORTION_MODEL)[keyof typeof CAMERA_DISTORTION_MODEL];

export const CAMERA_POINT_COLOR_MODE = {
  DEPTH_HSL: 0,
  DEPTH_JET_BUCKET: 1,
} as const;
export type CameraPointColorMode =
  (typeof CAMERA_POINT_COLOR_MODE)[keyof typeof CAMERA_POINT_COLOR_MODE];

export const CAMERA_3D_BOX_SEGMENT_FLOATS = 12;
export const CAMERA_3D_BOX_SEGMENT_BYTES = CAMERA_3D_BOX_SEGMENT_FLOATS * 4;
export const SEGMENTS_PER_BOX_FULL =
  BOX_EDGES.length + BOX_FRONT_FACE_EDGES.length + BOX_FRONT_FACE_DIAGONALS.length;
export const SEGMENTS_PER_BOX_SOLID_ONLY = BOX_EDGES.length;

const INITIAL_BOX_SEGMENT_CAPACITY = 256;
const DUMMY_POINT_BUFFER_BYTES = 16;

export interface CameraDistortionParams {
  readonly model: CameraDistortionModel;
  readonly k1?: number;
  readonly k2?: number;
  readonly k3?: number;
  readonly k4?: number;
  readonly k5?: number;
  readonly k6?: number;
  readonly p1?: number;
  readonly p2?: number;
}

export interface Camera3DProjectionGpuSceneInput {
  readonly calibration: SensorCalibration | null | undefined;
  readonly distortion?: CameraDistortionParams | null;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly boxes: readonly SceneBox[];
  readonly highlightedIds: ReadonlySet<string>;
  readonly showBoxes: boolean;
  readonly liveDraft?: LiveDraftPsr | null;
  readonly sharedPointSnapshot: SharedPointPositionSnapshot | null;
  readonly pointDensity: number;
  readonly pointSizeCssPx?: number;
  readonly colorMode?: CameraPointColorMode;
  readonly maxDepthMeters?: number;
  readonly nearPlaneZ?: number;
  readonly disableNearClip?: boolean;
  readonly solidOnlyBoxes?: boolean;
  readonly boxLineWidthOverridePx?: number;
  readonly boxAlphaOverride?: number;
}

export interface ClippedProjectedSegment2D {
  readonly u0: number;
  readonly v0: number;
  readonly u1: number;
  readonly v1: number;
  readonly clippedAtNearPlane: boolean;
}

export interface NearClippedProjectedBox {
  readonly id: string;
  readonly color: string;
  readonly highlighted: boolean;
  readonly edges: readonly ClippedProjectedSegment2D[];
  readonly frontFaceEdges: readonly ClippedProjectedSegment2D[];
  readonly frontFaceDiagonals: readonly ClippedProjectedSegment2D[];
  readonly labelAnchor: { readonly x: number; readonly y: number; readonly text: string } | null;
}

export const CameraProjectionUniformsSchema = d.struct({
  camRow0: d.vec4f,
  camRow1: d.vec4f,
  camRow2: d.vec4f,
  kRow0: d.vec4f,
  kRow1: d.vec4f,
  kRow2: d.vec4f,
  distK0: d.vec4f,
  distK1: d.vec4f,
  canvasSize: d.vec2f,
  imageSize: d.vec2f,
  pan: d.vec2f,
  scale: d.f32,
  dpr: d.f32,
  pointCount: d.u32,
  pointStride: d.u32,
  colorMode: d.u32,
  distortionModel: d.u32,
  flags: d.u32,
  _pad0: d.u32,
  _pad1: d.u32,
  _pad2: d.u32,
});

export const Camera3DBoxSegmentSchema = d.struct({
  p0: d.vec4f,
  p1: d.vec4f,
  colorRgba: d.u32,
  lineWidthPx: d.f32,
  dashOnPx: d.f32,
  dashOffPx: d.f32,
});

export const CAMERA_PROJECTION_UNIFORM_BYTES = d.sizeOf(CameraProjectionUniformsSchema);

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

export const CAMERA_3D_PROJECTION_WGSL = tgpu.resolve({
  externals: {
    CameraProjectionUniforms: CameraProjectionUniformsSchema,
    Camera3DBoxSegment: Camera3DBoxSegmentSchema,
  },
  template: `
@group(0) @binding(0) var<uniform> params: CameraProjectionUniforms;
@group(0) @binding(1) var<storage, read> points: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> boxSegments: array<Camera3DBoxSegment>;

fn worldToRectCam(p: vec3<f32>) -> vec3<f32> {
  let wp = vec4<f32>(p, 1.0);
  return vec3<f32>(
    dot(params.camRow0, wp),
    dot(params.camRow1, wp),
    dot(params.camRow2, wp),
  );
}

fn applyOptionalDistortion(xn: f32, yn: f32) -> vec2<f32> {
  if (params.distortionModel == 0u) {
    return vec2<f32>(xn, yn);
  }
  if (params.distortionModel == 1u) {
    let r2 = xn * xn + yn * yn;
    let r4 = r2 * r2;
    let r6 = r4 * r2;
    let k1 = params.distK0.x;
    let k2 = params.distK0.y;
    let k3 = params.distK0.z;
    let k4 = params.distK0.w;
    let k5 = params.distK1.x;
    let k6 = params.distK1.y;
    let p1 = params.distK1.z;
    let p2 = params.distK1.w;
    let num = 1.0 + k1 * r2 + k2 * r4 + k3 * r6;
    let den = max(1e-6, 1.0 + k4 * r2 + k5 * r4 + k6 * r6);
    let radial = num / den;
    let dx = 2.0 * p1 * xn * yn + p2 * (r2 + 2.0 * xn * xn);
    let dy = p1 * (r2 + 2.0 * yn * yn) + 2.0 * p2 * xn * yn;
    return vec2<f32>(xn * radial + dx, yn * radial + dy);
  }
  let r = sqrt(xn * xn + yn * yn);
  if (r <= 1e-6) {
    return vec2<f32>(xn, yn);
  }
  let theta = atan(r);
  let t2 = theta * theta;
  let t4 = t2 * t2;
  let t6 = t4 * t2;
  let t8 = t4 * t4;
  let thetaD = theta * (1.0 + params.distK0.x * t2 + params.distK0.y * t4 + params.distK0.z * t6 + params.distK0.w * t8);
  let scale = thetaD / r;
  return vec2<f32>(xn * scale, yn * scale);
}

fn projectRectCamToPixel(cam: vec3<f32>) -> vec3<f32> {
  if (params.distortionModel == 0u) {
    let u = params.kRow0.x * cam.x + params.kRow0.y * cam.y + params.kRow0.z * cam.z;
    let v = params.kRow1.x * cam.x + params.kRow1.y * cam.y + params.kRow1.z * cam.z;
    let w = params.kRow2.x * cam.x + params.kRow2.y * cam.y + params.kRow2.z * cam.z;
    return vec3<f32>(u / w, v / w, w);
  }
  let invZ = 1.0 / cam.z;
  let dist = applyOptionalDistortion(cam.x * invZ, cam.y * invZ);
  let dc = vec3<f32>(dist.x * cam.z, dist.y * cam.z, cam.z);
  let u = params.kRow0.x * dc.x + params.kRow0.y * dc.y + params.kRow0.z * dc.z;
  let v = params.kRow1.x * dc.x + params.kRow1.y * dc.y + params.kRow1.z * dc.z;
  let w = params.kRow2.x * dc.x + params.kRow2.y * dc.y + params.kRow2.z * dc.z;
  return vec3<f32>(u / w, v / w, w);
}

fn screenPxToNdc(screenPx: vec2<f32>) -> vec4<f32> {
  return vec4<f32>(
    (screenPx.x / params.canvasSize.x) * 2.0 - 1.0,
    1.0 - (screenPx.y / params.canvasSize.y) * 2.0,
    0.0,
    1.0,
  );
}

fn hslToRgb(hDeg: f32, s: f32, l: f32) -> vec3<f32> {
  let hWrap = fract(hDeg / 360.0) * 6.0;
  let c = (1.0 - abs(2.0 * l - 1.0)) * s;
  let hMod2 = hWrap - floor(hWrap * 0.5) * 2.0;
  let x = c * (1.0 - abs(hMod2 - 1.0));
  let m = l - c * 0.5;
  var rgb = vec3<f32>(0.0);
  if (hWrap < 1.0) {
    rgb = vec3<f32>(c, x, 0.0);
  } else if (hWrap < 2.0) {
    rgb = vec3<f32>(x, c, 0.0);
  } else if (hWrap < 3.0) {
    rgb = vec3<f32>(0.0, c, x);
  } else if (hWrap < 4.0) {
    rgb = vec3<f32>(0.0, x, c);
  } else if (hWrap < 5.0) {
    rgb = vec3<f32>(x, 0.0, c);
  } else {
    rgb = vec3<f32>(c, 0.0, x);
  }
  return rgb + vec3<f32>(m);
}

fn depthJetBucketRgb(depth: f32) -> vec3<f32> {
  let bucket = min(15.0, floor(max(0.0, depth) / 2.5));
  let dVal = bucket * 2.5 + 1.25;
  let norm = clamp((dVal - 1.0) / 35.0, 0.0, 1.0);
  return vec3<f32>(
    clamp(1.5 - abs(4.0 * norm - 3.0), 0.0, 1.0),
    clamp(1.5 - abs(4.0 * norm - 2.0), 0.0, 1.0),
    clamp(1.5 - abs(4.0 * norm - 1.0), 0.0, 1.0),
  );
}

struct PointVsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) local: vec2<f32>,
  @location(1) @interpolate(flat) color: vec4<f32>,
};

@vertex
fn vsProjectPoints(@builtin(vertex_index) vid: u32) -> PointVsOut {
  var out: PointVsOut;
  let instanceIdx = vid / 3u;
  let cornerIdx = vid - instanceIdx * 3u;
  let pointIdx = instanceIdx * params.pointStride;
  if (pointIdx >= params.pointCount) {
    out.pos = vec4<f32>(2.0, 2.0, 0.0, 1.0);
    out.local = vec2<f32>(2.0, 2.0);
    out.color = vec4<f32>(0.0);
    return out;
  }
  let p = points[pointIdx].xyz;
  var cam = worldToRectCam(p);
  let nearZ = params.kRow0.w;
  let disableClip = (params.flags & 1u) != 0u;
  if (!disableClip && cam.z < nearZ) {
    out.pos = vec4<f32>(2.0, 2.0, 0.0, 1.0);
    out.local = vec2<f32>(2.0, 2.0);
    out.color = vec4<f32>(0.0);
    return out;
  }
  if (disableClip && abs(cam.z) < 1e-4) {
    cam.z = select(1e-4, -1e-4, cam.z < 0.0);
  }
  let proj = projectRectCamToPixel(cam);
  let depth = proj.z;
  if (!disableClip && depth < nearZ) {
    out.pos = vec4<f32>(2.0, 2.0, 0.0, 1.0);
    out.local = vec2<f32>(2.0, 2.0);
    out.color = vec4<f32>(0.0);
    return out;
  }
  if (
    proj.x < 0.0 ||
    proj.x >= params.imageSize.x ||
    proj.y < 0.0 ||
    proj.y >= params.imageSize.y
  ) {
    out.pos = vec4<f32>(2.0, 2.0, 0.0, 1.0);
    out.local = vec2<f32>(2.0, 2.0);
    out.color = vec4<f32>(0.0);
    return out;
  }

  var corners = array<vec2<f32>, 3>(
    vec2<f32>(-0.5, -0.5),
    vec2<f32>(1.5, -0.5),
    vec2<f32>(-0.5, 1.5),
  );
  let corner = corners[cornerIdx];
  let pointSizePx = params.kRow1.w;
  let centerPx = vec2<f32>(proj.x, proj.y) * params.scale + params.pan;
  let screenPx = centerPx + corner * pointSizePx;
  out.pos = screenPxToNdc(screenPx);
  out.local = corner;

  var rgb = vec3<f32>(0.0);
  if (params.colorMode == 1u) {
    rgb = depthJetBucketRgb(abs(depth));
  } else {
    let t = clamp(depth / max(1.0, params.kRow2.w), 0.0, 1.0);
    rgb = hslToRgb(220.0 * (1.0 - t), 0.9, 0.56);
  }
  out.color = vec4<f32>(rgb, 1.0);
  return out;
}

@fragment
fn fsProjectPoints(in: PointVsOut) -> @location(0) vec4<f32> {
  if (in.color.a <= 0.001 || abs(in.local.x) > 0.5 || abs(in.local.y) > 0.5) {
    discard;
  }
  return vec4<f32>(in.color.rgb * in.color.a, in.color.a);
}

struct BoxSegVsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) localPos: vec2<f32>,
  @location(1) @interpolate(flat) segLen: f32,
  @location(2) @interpolate(flat) halfWidthPx: f32,
  @location(3) @interpolate(flat) instanceIdx: u32,
};

@vertex
fn vsProjectBoxSegments(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32,
) -> BoxSegVsOut {
  var out: BoxSegVsOut;
  let seg = boxSegments[iid];
  var a = worldToRectCam(seg.p0.xyz);
  var b = worldToRectCam(seg.p1.xyz);
  let nearZ = params.kRow0.w;
  let disableClip = (params.flags & 1u) != 0u;

  if (!disableClip) {
    if (a.z < nearZ && b.z < nearZ) {
      out.pos = vec4<f32>(2.0, 2.0, 0.0, 1.0);
      out.localPos = vec2<f32>(0.0);
      out.segLen = 0.0;
      out.halfWidthPx = 0.0;
      out.instanceIdx = iid;
      return out;
    }
    if (a.z < nearZ) {
      let t = (nearZ - a.z) / (b.z - a.z);
      a = a + (b - a) * t;
      a.z = nearZ;
    } else if (b.z < nearZ) {
      let t = (nearZ - a.z) / (b.z - a.z);
      b = a + (b - a) * t;
      b.z = nearZ;
    }
  } else {
    if (abs(a.z) < 1e-4) {
      a.z = select(1e-4, -1e-4, a.z < 0.0);
    }
    if (abs(b.z) < 1e-4) {
      b.z = select(1e-4, -1e-4, b.z < 0.0);
    }
  }

  let p0 = projectRectCamToPixel(a);
  let p1 = projectRectCamToPixel(b);
  let s0 = vec2<f32>(p0.x, p0.y) * params.scale + params.pan;
  let s1 = vec2<f32>(p1.x, p1.y) * params.scale + params.pan;

  let diff = s1 - s0;
  let segLen = length(diff);
  let dir = select(vec2<f32>(1.0, 0.0), diff / max(segLen, 1e-5), segLen > 1e-5);
  let normal = vec2<f32>(-dir.y, dir.x);
  let halfW = max(0.5, seg.lineWidthPx * params.dpr * 0.5);
  let pad = halfW + 1.0;

  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, -1.0),
    vec2<f32>(1.0, -1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, -1.0),
    vec2<f32>(1.0, 1.0),
  );
  let c = corners[vid];
  let along = select(-pad, segLen + pad, c.x > 0.5);
  let across = c.y * pad;
  let screenPx = s0 + dir * along + normal * across;

  out.pos = screenPxToNdc(screenPx);
  out.localPos = vec2<f32>(along, across);
  out.segLen = segLen;
  out.halfWidthPx = halfW;
  out.instanceIdx = iid;
  return out;
}

@fragment
fn fsProjectBoxSegments(in: BoxSegVsOut) -> @location(0) vec4<f32> {
  if (in.halfWidthPx <= 0.0) {
    discard;
  }
  let seg = boxSegments[in.instanceIdx];
  let dx = max(max(-in.localPos.x, in.localPos.x - in.segLen), 0.0);
  let dist = length(vec2<f32>(dx, in.localPos.y));
  var cov = clamp(in.halfWidthPx + 0.5 - dist, 0.0, 1.0);
  if (seg.dashOnPx > 0.0 && cov > 0.0) {
    let period = max(1.0, (seg.dashOnPx + seg.dashOffPx) * params.dpr);
    let along = max(0.0, in.localPos.x);
    let phase = along - floor(along / period) * period;
    if (phase > seg.dashOnPx * params.dpr) {
      cov = 0.0;
    }
  }
  if (cov <= 0.001) {
    discard;
  }
  let col = unpack4x8unorm(seg.colorRgba);
  let alpha = col.a * cov;
  if (alpha <= 0.001) {
    discard;
  }
  return vec4<f32>(col.rgb * alpha, alpha);
}
`,
});

export function composeWorldToRectCameraMatrix(calibration: SensorCalibration): Float32Array {
  const e = calibration.extrinsic;
  const r = calibration.rect;
  const out = new Float32Array(12);
  if (!r) {
    for (let i = 0; i < 12; i += 1) {
      out[i] = e[i] ?? 0;
    }
    return out;
  }
  for (let row = 0; row < 3; row += 1) {
    const rOff = row * 4;
    for (let col = 0; col < 4; col += 1) {
      const m0 = r[rOff] * e[col];
      const m1 = r[rOff + 1] * e[4 + col];
      const m2 = r[rOff + 2] * e[8 + col];
      const m3 = r[rOff + 3] * (e[12 + col] ?? (col === 3 ? 1 : 0));
      out[row * 4 + col] = m0 + m1 + m2 + m3;
    }
  }
  return out;
}

export function applyDistortionCpu(
  xn: number,
  yn: number,
  distortion: CameraDistortionParams | null | undefined,
): readonly [number, number] {
  if (!distortion || distortion.model === CAMERA_DISTORTION_MODEL.NONE) {
    return [xn, yn];
  }
  if (distortion.model === CAMERA_DISTORTION_MODEL.PLUMB_BOB) {
    const r2 = xn * xn + yn * yn;
    const r4 = r2 * r2;
    const r6 = r4 * r2;
    const k1 = distortion.k1 ?? 0;
    const k2 = distortion.k2 ?? 0;
    const k3 = distortion.k3 ?? 0;
    const k4 = distortion.k4 ?? 0;
    const k5 = distortion.k5 ?? 0;
    const k6 = distortion.k6 ?? 0;
    const p1 = distortion.p1 ?? 0;
    const p2 = distortion.p2 ?? 0;
    const radial =
      (1 + k1 * r2 + k2 * r4 + k3 * r6) / Math.max(1e-6, 1 + k4 * r2 + k5 * r4 + k6 * r6);
    const dx = 2 * p1 * xn * yn + p2 * (r2 + 2 * xn * xn);
    const dy = p1 * (r2 + 2 * yn * yn) + 2 * p2 * xn * yn;
    return [xn * radial + dx, yn * radial + dy];
  }
  const r = Math.hypot(xn, yn);
  if (r <= 1e-6) return [xn, yn];
  const theta = Math.atan(r);
  const t2 = theta * theta;
  const t4 = t2 * t2;
  const t6 = t4 * t2;
  const t8 = t4 * t4;
  const thetaD =
    theta *
    (1 +
      (distortion.k1 ?? 0) * t2 +
      (distortion.k2 ?? 0) * t4 +
      (distortion.k3 ?? 0) * t6 +
      (distortion.k4 ?? 0) * t8);
  const scale = thetaD / r;
  return [xn * scale, yn * scale];
}

export function projectWorldPointCpu(
  x: number,
  y: number,
  z: number,
  calibration: SensorCalibration,
  options?: {
    readonly nearPlaneZ?: number;
    readonly distortion?: CameraDistortionParams | null;
    readonly disableNearClip?: boolean;
  },
): { readonly u: number; readonly v: number; readonly depth: number } | null {
  const mat = composeWorldToRectCameraMatrix(calibration);
  const nearZ = options?.nearPlaneZ ?? CAMERA_PROJECTION_NEAR_PLANE_Z;
  const disableNearClip = options?.disableNearClip ?? false;
  const cx = mat[0] * x + mat[1] * y + mat[2] * z + mat[3];
  const cy = mat[4] * x + mat[5] * y + mat[6] * z + mat[7];
  let cz = mat[8] * x + mat[9] * y + mat[10] * z + mat[11];
  if (!disableNearClip && cz < nearZ) return null;
  if (disableNearClip && Math.abs(cz) < 1e-4) {
    cz = cz < 0 ? -1e-4 : 1e-4;
  }
  let dcx = cx;
  let dcy = cy;
  if (options?.distortion && options.distortion.model !== CAMERA_DISTORTION_MODEL.NONE) {
    const [dx, dy] = applyDistortionCpu(cx / cz, cy / cz, options.distortion);
    dcx = dx * cz;
    dcy = dy * cz;
  }
  const k = calibration.intrinsic;
  const u = k[0] * dcx + k[1] * dcy + k[2] * cz;
  const v = k[3] * dcx + k[4] * dcy + k[5] * cz;
  const w = k[6] * dcx + k[7] * dcy + k[8] * cz;
  if (!disableNearClip && w < nearZ) return null;
  if (Math.abs(w) <= 1e-6) return null;
  const pu = u / w;
  const pv = v / w;
  if (!Number.isFinite(pu) || !Number.isFinite(pv)) return null;
  return { u: pu, v: pv, depth: w };
}

export function clipAndProjectWorldSegmentCpu(
  p0: readonly [number, number, number],
  p1: readonly [number, number, number],
  calibration: SensorCalibration,
  options?: {
    readonly nearPlaneZ?: number;
    readonly distortion?: CameraDistortionParams | null;
    readonly disableNearClip?: boolean;
  },
): ClippedProjectedSegment2D | null {
  const mat = composeWorldToRectCameraMatrix(calibration);
  const nearZ = options?.nearPlaneZ ?? CAMERA_PROJECTION_NEAR_PLANE_Z;
  const disableNearClip = options?.disableNearClip ?? false;

  let ax = mat[0] * p0[0] + mat[1] * p0[1] + mat[2] * p0[2] + mat[3];
  let ay = mat[4] * p0[0] + mat[5] * p0[1] + mat[6] * p0[2] + mat[7];
  let az = mat[8] * p0[0] + mat[9] * p0[1] + mat[10] * p0[2] + mat[11];

  let bx = mat[0] * p1[0] + mat[1] * p1[1] + mat[2] * p1[2] + mat[3];
  let by = mat[4] * p1[0] + mat[5] * p1[1] + mat[6] * p1[2] + mat[7];
  let bz = mat[8] * p1[0] + mat[9] * p1[1] + mat[10] * p1[2] + mat[11];

  let clippedAtNearPlane = false;
  if (!disableNearClip) {
    if (az < nearZ && bz < nearZ) return null;
    if (az < nearZ || bz < nearZ) {
      const t = (nearZ - az) / (bz - az);
      const ix = ax + (bx - ax) * t;
      const iy = ay + (by - ay) * t;
      if (az < nearZ) {
        ax = ix;
        ay = iy;
        az = nearZ;
      } else {
        bx = ix;
        by = iy;
        bz = nearZ;
      }
      clippedAtNearPlane = true;
    }
  } else {
    if (Math.abs(az) < 1e-4) az = az < 0 ? -1e-4 : 1e-4;
    if (Math.abs(bz) < 1e-4) bz = bz < 0 ? -1e-4 : 1e-4;
  }

  const projectCam = (cx: number, cy: number, cz: number): readonly [number, number] | null => {
    let dcx = cx;
    let dcy = cy;
    if (options?.distortion && options.distortion.model !== CAMERA_DISTORTION_MODEL.NONE) {
      const [dx, dy] = applyDistortionCpu(cx / cz, cy / cz, options.distortion);
      dcx = dx * cz;
      dcy = dy * cz;
    }
    const k = calibration.intrinsic;
    const u = k[0] * dcx + k[1] * dcy + k[2] * cz;
    const v = k[3] * dcx + k[4] * dcy + k[5] * cz;
    const w = k[6] * dcx + k[7] * dcy + k[8] * cz;
    if (Math.abs(w) <= 1e-6) return null;
    const pu = u / w;
    const pv = v / w;
    if (!Number.isFinite(pu) || !Number.isFinite(pv)) return null;
    return [pu, pv];
  };

  const s0 = projectCam(ax, ay, az);
  const s1 = projectCam(bx, by, bz);
  if (!s0 || !s1) return null;
  return { u0: s0[0], v0: s0[1], u1: s1[0], v1: s1[1], clippedAtNearPlane };
}

export function projectSingleBoxToCameraPixelsNearClipped(
  box: SceneBox,
  calibration: SensorCalibration,
  highlighted: boolean,
  nearPlaneZ = CAMERA_PROJECTION_NEAR_PLANE_Z,
): NearClippedProjectedBox | null {
  const corners = psrToCorners(box.center, box.size, box.rotation);
  const cornerCoords = corners.map((c) => [c.x, c.y, c.z] as const);

  const collect = (
    pairs: ReadonlyArray<readonly [number, number]>,
  ): ClippedProjectedSegment2D[] => {
    const out: ClippedProjectedSegment2D[] = [];
    for (const [ia, ib] of pairs) {
      const seg = clipAndProjectWorldSegmentCpu(cornerCoords[ia], cornerCoords[ib], calibration, {
        nearPlaneZ,
      });
      if (seg) out.push(seg);
    }
    return out;
  };

  const edges = collect(BOX_EDGES);
  if (edges.length === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  for (const seg of edges) {
    if (seg.u0 < minX) minX = seg.u0;
    if (seg.u1 < minX) minX = seg.u1;
    if (seg.v0 < minY) minY = seg.v0;
    if (seg.v1 < minY) minY = seg.v1;
  }

  return {
    id: box.id,
    color: box.color || "#38bdf8",
    highlighted,
    edges,
    frontFaceEdges: collect(BOX_FRONT_FACE_EDGES),
    frontFaceDiagonals: collect(BOX_FRONT_FACE_DIAGONALS),
    labelAnchor:
      Number.isFinite(minX) && Number.isFinite(minY)
        ? { x: minX, y: minY, text: box.label || box.id }
        : null,
  };
}

export function pickNearClippedProjectedBox(
  boxes: readonly SceneBox[],
  liveDraft: LiveDraftPsr | null,
  calibration: SensorCalibration,
  x: number,
  y: number,
  nearPlaneZ = CAMERA_PROJECTION_NEAR_PLANE_Z,
): string | null {
  let picked: string | null = null;
  let smallestArea = Infinity;

  for (const baseBox of boxes) {
    const effectiveBox: SceneBox =
      liveDraft && liveDraft.id === baseBox.id
        ? {
            ...baseBox,
            center: [liveDraft.psr.center[0], liveDraft.psr.center[1], liveDraft.psr.center[2]],
            size: [
              Math.abs(liveDraft.psr.size[0]),
              Math.abs(liveDraft.psr.size[1]),
              Math.abs(liveDraft.psr.size[2]),
            ],
            rotation: [
              liveDraft.psr.rotation[0],
              liveDraft.psr.rotation[1],
              liveDraft.psr.rotation[2],
            ],
          }
        : baseBox;
    const projected = projectSingleBoxToCameraPixelsNearClipped(
      effectiveBox,
      calibration,
      false,
      nearPlaneZ,
    );
    if (!projected) continue;
    let left = Infinity;
    let right = -Infinity;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const seg of projected.edges) {
      const { u0: x0, v0: y0, u1: x1, v1: y1 } = seg;
      minX = Math.min(minX, x0, x1);
      maxX = Math.max(maxX, x0, x1);
      minY = Math.min(minY, y0, y1);
      maxY = Math.max(maxY, y0, y1);
      if (y < Math.min(y0, y1) || y > Math.max(y0, y1)) continue;
      if (y0 === y1) {
        left = Math.min(left, x0, x1);
        right = Math.max(right, x0, x1);
      } else {
        const crossing = x0 + ((y - y0) * (x1 - x0)) / (y1 - y0);
        left = Math.min(left, crossing);
        right = Math.max(right, crossing);
      }
    }
    if (x < left || x > right) continue;
    const area = (maxX - minX) * (maxY - minY);
    if (area < smallestArea) {
      smallestArea = area;
      picked = effectiveBox.id;
    }
  }
  return picked;
}

export function computePointProjectionStride(pointDensity: number): number {
  if (!Number.isFinite(pointDensity) || pointDensity <= 0) return 0;
  if (pointDensity >= 100) return 1;
  return Math.max(1, Math.round(100 / Math.max(1, pointDensity)));
}

function packStraightRgbaU32(cssColor: string, alpha01: number): number {
  const rgb = parseCssColorToRgbBytes(cssColor);
  const aByte = Math.round(Math.max(0, Math.min(1, alpha01)) * 255);
  return (
    ((rgb[0] & 0xff) |
      ((rgb[1] & 0xff) << 8) |
      ((rgb[2] & 0xff) << 16) |
      ((aByte & 0xff) << 24)) >>>
    0
  );
}

function writeBoxSegmentsToArray(
  box: SceneBox,
  highlighted: boolean,
  f32: Float32Array,
  u32: Uint32Array,
  startSegmentIndex: number,
  options?: {
    readonly solidOnly?: boolean;
    readonly lineWidthOverridePx?: number;
    readonly alphaOverride?: number;
  },
): number {
  const corners = psrToCorners(box.center, box.size, box.rotation);
  const color = box.color || "#38bdf8";
  let segIndex = startSegmentIndex;

  const pushPair = (
    ia: number,
    ib: number,
    rgba: number,
    lineWidthPx: number,
    dashOnPx: number,
    dashOffPx: number,
  ) => {
    const off = segIndex * CAMERA_3D_BOX_SEGMENT_FLOATS;
    const a = corners[ia];
    const b = corners[ib];
    f32[off] = a.x;
    f32[off + 1] = a.y;
    f32[off + 2] = a.z;
    f32[off + 3] = 1;
    f32[off + 4] = b.x;
    f32[off + 5] = b.y;
    f32[off + 6] = b.z;
    f32[off + 7] = 1;
    u32[off + 8] = rgba;
    f32[off + 9] = lineWidthPx;
    f32[off + 10] = dashOnPx;
    f32[off + 11] = dashOffPx;
    segIndex += 1;
  };

  if (options?.solidOnly) {
    const rgba = packStraightRgbaU32(color, options.alphaOverride ?? 1);
    const width = options.lineWidthOverridePx ?? 2;
    for (const [ia, ib] of BOX_EDGES) {
      pushPair(ia, ib, rgba, width, 0, 0);
    }
    return segIndex;
  }

  const outerRgba = packStraightRgbaU32(
    color,
    options?.alphaOverride ?? (highlighted ? 0.95 : 0.72),
  );
  const outerWidth = options?.lineWidthOverridePx ?? (highlighted ? 2.2 : 1.5);
  for (const [ia, ib] of BOX_EDGES) {
    pushPair(ia, ib, outerRgba, outerWidth, 6, 4);
  }

  const frontRgba = packStraightRgbaU32(
    color,
    options?.alphaOverride ?? (highlighted ? 0.95 : 0.72),
  );
  const frontWidth = options?.lineWidthOverridePx ?? (highlighted ? 2.8 : 2.0);
  for (const [ia, ib] of BOX_FRONT_FACE_EDGES) {
    pushPair(ia, ib, frontRgba, frontWidth, 0, 0);
  }

  const diagRgba = packStraightRgbaU32(color, options?.alphaOverride ?? (highlighted ? 0.65 : 0.4));
  for (const [ia, ib] of BOX_FRONT_FACE_DIAGONALS) {
    pushPair(ia, ib, diagRgba, 1.0, 3, 3);
  }

  return segIndex;
}

export interface Camera3DProjectionGpuPassOptions {
  readonly label?: string;
  readonly domain?: WorkbenchGpuDomain;
}

export interface Camera3DProjectionPassStats {
  readonly boundPointBuffer: GPUBuffer | null;
  readonly sharedPointCount: number;
  readonly drawnPointCount: number;
  readonly pointStride: number;
  readonly boxSegmentCount: number;
  readonly ownedVramBytes: number;
  readonly liveDraftUpdateCount: number;
}

export class Camera3DProjectionGpuPass {
  private readonly session: GpuCoreReadySession;
  private readonly bufferBudget: GpuBufferRegistrationHandle;
  private readonly uniformBuffer: GPUBuffer;
  private readonly uniformData = new ArrayBuffer(CAMERA_PROJECTION_UNIFORM_BYTES);
  private readonly uniformF32 = new Float32Array(this.uniformData);
  private readonly uniformU32 = new Uint32Array(this.uniformData);
  private readonly dummyPointBuffer: GPUBuffer;
  private boxSegmentBuffer: GPUBuffer;
  private boxSegmentCapacity = INITIAL_BOX_SEGMENT_CAPACITY;
  private boxSegmentStagingF32 = new Float32Array(
    INITIAL_BOX_SEGMENT_CAPACITY * CAMERA_3D_BOX_SEGMENT_FLOATS,
  );
  private boxSegmentStagingU32 = new Uint32Array(this.boxSegmentStagingF32.buffer);

  private readonly bgl: GPUBindGroupLayout;
  private readonly pointsSwapPipeline: GPURenderPipeline;
  private readonly pointsRgbaPipeline: GPURenderPipeline;
  private readonly boxSwapPipeline: GPURenderPipeline;
  private readonly boxRgbaPipeline: GPURenderPipeline;

  private bindGroup: GPUBindGroup | null = null;
  private boundPointBuffer: GPUBuffer | null = null;
  private boundBoxBuffer: GPUBuffer | null = null;

  private calibration: SensorCalibration | null = null;
  private worldToRectMat = new Float32Array(12);
  private distortion: CameraDistortionParams | null = null;
  private imageWidth = 1;
  private imageHeight = 1;
  private sharedPointCount = 0;
  private pointDensity = 0;
  private pointStride = 0;
  private drawnPointCount = 0;
  private pointSizeCssPx = 2.2;
  private colorMode: CameraPointColorMode = CAMERA_POINT_COLOR_MODE.DEPTH_HSL;
  private maxDepthMeters = 50;
  private nearPlaneZ = CAMERA_PROJECTION_NEAR_PLANE_Z;
  private disableNearClip = false;
  private solidOnlyBoxes = false;
  private boxLineWidthOverridePx: number | undefined;
  private boxAlphaOverride: number | undefined;

  private showBoxes = false;
  private boxSegmentCount = 0;
  private baseBoxes: readonly SceneBox[] = [];
  private highlightedIds: ReadonlySet<string> = new Set();
  private boxSlotById = new Map<
    string,
    { readonly startSegment: number; readonly box: SceneBox }
  >();
  private activeLiveDraftId: string | null = null;
  private liveDraftUpdateCount = 0;
  private disposed = false;

  constructor(
    runtime: GpuSessionResourceHost,
    session: GpuCoreReadySession,
    options?: Camera3DProjectionGpuPassOptions,
  ) {
    this.session = session;
    const { device, preferredFormat } = session;
    const labelPrefix = options?.label ?? "camera-3d-projection";

    this.uniformBuffer = device.createBuffer({
      label: `${labelPrefix}-uniforms`,
      size: CAMERA_PROJECTION_UNIFORM_BYTES,
      usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.dummyPointBuffer = device.createBuffer({
      label: `${labelPrefix}-dummy-points`,
      size: DUMMY_POINT_BUFFER_BYTES,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.boxSegmentBuffer = device.createBuffer({
      label: `${labelPrefix}-box-segments`,
      size: this.boxSegmentCapacity * CAMERA_3D_BOX_SEGMENT_BYTES,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
    });

    const shaderMod = device.createShaderModule({
      label: `${labelPrefix}-shader`,
      code: CAMERA_3D_PROJECTION_WGSL,
    });

    this.bgl = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPU_SHADER_STAGE.VERTEX | GPU_SHADER_STAGE.FRAGMENT,
          buffer: { type: "uniform" },
        },
        {
          binding: 1,
          visibility: GPU_SHADER_STAGE.VERTEX,
          buffer: { type: "read-only-storage" },
        },
        {
          binding: 2,
          visibility: GPU_SHADER_STAGE.VERTEX | GPU_SHADER_STAGE.FRAGMENT,
          buffer: { type: "read-only-storage" },
        },
      ],
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.bgl] });

    const makePointPipeline = (format: GPUTextureFormat) =>
      device.createRenderPipeline({
        layout,
        vertex: { module: shaderMod, entryPoint: "vsProjectPoints" },
        fragment: {
          module: shaderMod,
          entryPoint: "fsProjectPoints",
          targets: [{ format, blend: PREMULTIPLIED_ALPHA_BLEND }],
        },
        primitive: { topology: "triangle-list" },
      });

    const makeBoxPipeline = (format: GPUTextureFormat) =>
      device.createRenderPipeline({
        layout,
        vertex: { module: shaderMod, entryPoint: "vsProjectBoxSegments" },
        fragment: {
          module: shaderMod,
          entryPoint: "fsProjectBoxSegments",
          targets: [{ format, blend: PREMULTIPLIED_ALPHA_BLEND }],
        },
        primitive: { topology: "triangle-list" },
      });

    this.pointsSwapPipeline = makePointPipeline(preferredFormat);
    this.pointsRgbaPipeline = makePointPipeline("rgba8unorm");
    this.boxSwapPipeline = makeBoxPipeline(preferredFormat);
    this.boxRgbaPipeline = makeBoxPipeline("rgba8unorm");

    this.bufferBudget = runtime.registerBuffers(
      "media",
      options?.domain ?? "3d-multimodal",
      session.generation,
    );
    this.syncOwnedVramAccounting();
  }

  private getOwnedVramBytesInternal(): number {
    if (this.disposed) return 0;
    return (
      CAMERA_PROJECTION_UNIFORM_BYTES +
      DUMMY_POINT_BUFFER_BYTES +
      this.boxSegmentCapacity * CAMERA_3D_BOX_SEGMENT_BYTES
    );
  }

  private syncOwnedVramAccounting(): void {
    if (this.disposed) return;
    this.bufferBudget.sync({
      kind: "media",
      bytes: this.getOwnedVramBytesInternal(),
    });
  }

  private ensureBoxSegmentCapacity(neededSegments: number): void {
    if (neededSegments <= this.boxSegmentCapacity) return;
    let nextCap = this.boxSegmentCapacity;
    while (nextCap < neededSegments) nextCap *= 2;
    this.boxSegmentBuffer.destroy();
    this.boxSegmentCapacity = nextCap;
    this.boxSegmentBuffer = this.session.device.createBuffer({
      label: "camera-3d-projection-box-segments",
      size: nextCap * CAMERA_3D_BOX_SEGMENT_BYTES,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.boxSegmentStagingF32 = new Float32Array(nextCap * CAMERA_3D_BOX_SEGMENT_FLOATS);
    this.boxSegmentStagingU32 = new Uint32Array(this.boxSegmentStagingF32.buffer);
    this.bindGroup = null;
    this.boundBoxBuffer = null;
    this.syncOwnedVramAccounting();
  }

  private ensureBindGroup(): GPUBindGroup {
    const activePointBuf = this.boundPointBuffer ?? this.dummyPointBuffer;
    if (
      this.bindGroup &&
      this.boundBoxBuffer === this.boxSegmentBuffer &&
      activePointBuf === (this.boundPointBuffer ?? this.dummyPointBuffer)
    ) {
      return this.bindGroup;
    }
    this.bindGroup = this.session.device.createBindGroup({
      layout: this.bgl,
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer } },
        { binding: 1, resource: { buffer: activePointBuf } },
        { binding: 2, resource: { buffer: this.boxSegmentBuffer } },
      ],
    });
    this.boundBoxBuffer = this.boxSegmentBuffer;
    return this.bindGroup;
  }

  syncScene(scene: Camera3DProjectionGpuSceneInput): void {
    if (this.disposed) return;

    this.calibration = scene.calibration ?? null;
    this.distortion = scene.distortion ?? null;
    this.imageWidth = Math.max(1, scene.imageWidth);
    this.imageHeight = Math.max(1, scene.imageHeight);
    this.pointDensity = scene.pointDensity;
    this.pointSizeCssPx = scene.pointSizeCssPx ?? 2.2;
    this.colorMode = scene.colorMode ?? CAMERA_POINT_COLOR_MODE.DEPTH_HSL;
    this.maxDepthMeters = scene.maxDepthMeters ?? 50;
    this.nearPlaneZ = scene.nearPlaneZ ?? CAMERA_PROJECTION_NEAR_PLANE_Z;
    this.disableNearClip = scene.disableNearClip ?? false;
    this.solidOnlyBoxes = scene.solidOnlyBoxes ?? false;
    this.boxLineWidthOverridePx = scene.boxLineWidthOverridePx;
    this.boxAlphaOverride = scene.boxAlphaOverride;
    this.showBoxes = Boolean(scene.showBoxes && this.calibration);

    if (this.calibration) {
      this.worldToRectMat = composeWorldToRectCameraMatrix(this.calibration);
    }

    const snapshot =
      scene.sharedPointSnapshot &&
      scene.sharedPointSnapshot.device === this.session.device &&
      scene.sharedPointSnapshot.pointCount > 0
        ? scene.sharedPointSnapshot
        : null;
    const nextPointBuffer = snapshot?.buffer ?? null;
    if (nextPointBuffer !== this.boundPointBuffer) {
      this.boundPointBuffer = nextPointBuffer;
      this.bindGroup = null;
    }
    this.sharedPointCount = snapshot?.pointCount ?? 0;
    this.pointStride = computePointProjectionStride(this.pointDensity);
    this.drawnPointCount =
      this.calibration && this.boundPointBuffer && this.sharedPointCount > 0 && this.pointStride > 0
        ? Math.ceil(this.sharedPointCount / this.pointStride)
        : 0;

    this.baseBoxes = scene.boxes;
    this.highlightedIds = scene.highlightedIds;
    this.boxSlotById.clear();
    this.activeLiveDraftId = null;

    if (!this.showBoxes || scene.boxes.length === 0) {
      this.boxSegmentCount = 0;
      return;
    }

    const perBox = this.solidOnlyBoxes ? SEGMENTS_PER_BOX_SOLID_ONLY : SEGMENTS_PER_BOX_FULL;
    const totalSegments = scene.boxes.length * perBox;
    this.ensureBoxSegmentCapacity(totalSegments);

    let cursor = 0;
    const f32 = this.boxSegmentStagingF32;
    const u32 = this.boxSegmentStagingU32;
    const liveDraft = scene.liveDraft ?? null;

    for (const baseBox of scene.boxes) {
      this.boxSlotById.set(baseBox.id, { startSegment: cursor, box: baseBox });
      const effectiveBox: SceneBox =
        liveDraft && liveDraft.id === baseBox.id
          ? {
              ...baseBox,
              center: [liveDraft.psr.center[0], liveDraft.psr.center[1], liveDraft.psr.center[2]],
              size: [
                Math.abs(liveDraft.psr.size[0]),
                Math.abs(liveDraft.psr.size[1]),
                Math.abs(liveDraft.psr.size[2]),
              ],
              rotation: [
                liveDraft.psr.rotation[0],
                liveDraft.psr.rotation[1],
                liveDraft.psr.rotation[2],
              ],
            }
          : baseBox;
      if (liveDraft && liveDraft.id === baseBox.id) {
        this.activeLiveDraftId = baseBox.id;
      }
      cursor = writeBoxSegmentsToArray(
        effectiveBox,
        this.highlightedIds.has(baseBox.id),
        f32,
        u32,
        cursor,
        {
          solidOnly: this.solidOnlyBoxes,
          lineWidthOverridePx: this.boxLineWidthOverridePx,
          alphaOverride: this.boxAlphaOverride,
        },
      );
    }

    this.boxSegmentCount = cursor;
    if (cursor > 0) {
      this.session.device.queue.writeBuffer(
        this.boxSegmentBuffer,
        0,
        f32.buffer,
        0,
        cursor * CAMERA_3D_BOX_SEGMENT_BYTES,
      );
    }
  }

  updateLiveDraft(liveDraft: LiveDraftPsr | null): boolean {
    if (this.disposed || !this.showBoxes || this.boxSegmentCount === 0) return false;
    const f32 = this.boxSegmentStagingF32;
    const u32 = this.boxSegmentStagingU32;
    const perBox = this.solidOnlyBoxes ? SEGMENTS_PER_BOX_SOLID_ONLY : SEGMENTS_PER_BOX_FULL;
    let mutated = false;

    const writeSlot = (boxId: string, box: SceneBox) => {
      const slot = this.boxSlotById.get(boxId);
      if (!slot) return;
      writeBoxSegmentsToArray(box, this.highlightedIds.has(boxId), f32, u32, slot.startSegment, {
        solidOnly: this.solidOnlyBoxes,
        lineWidthOverridePx: this.boxLineWidthOverridePx,
        alphaOverride: this.boxAlphaOverride,
      });
      const byteOffset = slot.startSegment * CAMERA_3D_BOX_SEGMENT_BYTES;
      this.session.device.queue.writeBuffer(
        this.boxSegmentBuffer,
        byteOffset,
        f32.buffer,
        byteOffset,
        perBox * CAMERA_3D_BOX_SEGMENT_BYTES,
      );
      mutated = true;
    };

    const prevId = this.activeLiveDraftId;
    if (prevId && prevId !== liveDraft?.id) {
      const prevSlot = this.boxSlotById.get(prevId);
      if (prevSlot) {
        writeSlot(prevId, prevSlot.box);
      }
      this.activeLiveDraftId = null;
    }

    if (liveDraft) {
      const targetSlot = this.boxSlotById.get(liveDraft.id);
      if (targetSlot) {
        const draftBox: SceneBox = {
          ...targetSlot.box,
          center: [liveDraft.psr.center[0], liveDraft.psr.center[1], liveDraft.psr.center[2]],
          size: [
            Math.abs(liveDraft.psr.size[0]),
            Math.abs(liveDraft.psr.size[1]),
            Math.abs(liveDraft.psr.size[2]),
          ],
          rotation: [
            liveDraft.psr.rotation[0],
            liveDraft.psr.rotation[1],
            liveDraft.psr.rotation[2],
          ],
        };
        writeSlot(liveDraft.id, draftBox);
        this.activeLiveDraftId = liveDraft.id;
      }
    }

    if (mutated) {
      this.liveDraftUpdateCount += 1;
    }
    return mutated;
  }

  hasDrawablePrimitives(): boolean {
    if (this.disposed || !this.calibration) return false;
    return this.drawnPointCount > 0 || (this.showBoxes && this.boxSegmentCount > 0);
  }

  getBoundPointBuffer(): GPUBuffer | null {
    return this.disposed ? null : this.boundPointBuffer;
  }

  getAllocatedVramBytes(): number {
    return this.getOwnedVramBytesInternal();
  }

  getStats(): Camera3DProjectionPassStats {
    return {
      boundPointBuffer: this.getBoundPointBuffer(),
      sharedPointCount: this.sharedPointCount,
      drawnPointCount: this.drawnPointCount,
      pointStride: this.pointStride,
      boxSegmentCount: this.boxSegmentCount,
      ownedVramBytes: this.getOwnedVramBytesInternal(),
      liveDraftUpdateCount: this.liveDraftUpdateCount,
    };
  }

  prepareOverlay(viewport: GpuViewportTransform): boolean {
    if (!this.hasDrawablePrimitives() || !this.calibration) return false;
    const physW = Math.max(1, Math.round(viewport.canvasWidth * viewport.dpr));
    const physH = Math.max(1, Math.round(viewport.canvasHeight * viewport.dpr));
    const f32 = this.uniformF32;
    const u32 = this.uniformU32;
    const m = this.worldToRectMat;
    const k = this.calibration.intrinsic;

    f32[0] = m[0];
    f32[1] = m[1];
    f32[2] = m[2];
    f32[3] = m[3];
    f32[4] = m[4];
    f32[5] = m[5];
    f32[6] = m[6];
    f32[7] = m[7];
    f32[8] = m[8];
    f32[9] = m[9];
    f32[10] = m[10];
    f32[11] = m[11];

    f32[12] = k[0] ?? 1;
    f32[13] = k[1] ?? 0;
    f32[14] = k[2] ?? 0;
    f32[15] = this.nearPlaneZ;

    f32[16] = k[3] ?? 0;
    f32[17] = k[4] ?? 1;
    f32[18] = k[5] ?? 0;
    f32[19] = Math.max(1, this.pointSizeCssPx * viewport.dpr);

    f32[20] = k[6] ?? 0;
    f32[21] = k[7] ?? 0;
    f32[22] = k[8] ?? 1;
    f32[23] = this.maxDepthMeters;

    const dist = this.distortion;
    f32[24] = dist?.k1 ?? 0;
    f32[25] = dist?.k2 ?? 0;
    f32[26] = dist?.k3 ?? 0;
    f32[27] = dist?.k4 ?? 0;
    f32[28] = dist?.k5 ?? 0;
    f32[29] = dist?.k6 ?? 0;
    f32[30] = dist?.p1 ?? 0;
    f32[31] = dist?.p2 ?? 0;

    f32[32] = physW;
    f32[33] = physH;
    f32[34] = this.imageWidth;
    f32[35] = this.imageHeight;
    f32[36] = viewport.panX * viewport.dpr;
    f32[37] = viewport.panY * viewport.dpr;
    f32[38] = viewport.scale * viewport.dpr;
    f32[39] = viewport.dpr;

    u32[40] = this.sharedPointCount >>> 0;
    u32[41] = Math.max(1, this.pointStride) >>> 0;
    u32[42] = this.colorMode >>> 0;
    u32[43] = (dist?.model ?? CAMERA_DISTORTION_MODEL.NONE) >>> 0;
    u32[44] = this.disableNearClip ? 1 : 0;
    u32[45] = 0;
    u32[46] = 0;
    u32[47] = 0;

    this.session.device.queue.writeBuffer(this.uniformBuffer, 0, this.uniformData);
    this.ensureBindGroup();
    return true;
  }

  encodeIntoPass(pass: GPURenderPassEncoder, useRgba8Format: boolean): void {
    if (!this.hasDrawablePrimitives()) return;
    const bg = this.ensureBindGroup();
    if (this.drawnPointCount > 0) {
      pass.setPipeline(useRgba8Format ? this.pointsRgbaPipeline : this.pointsSwapPipeline);
      pass.setBindGroup(0, bg);
      pass.draw(this.drawnPointCount * 3);
    }
    if (this.showBoxes && this.boxSegmentCount > 0) {
      pass.setPipeline(useRgba8Format ? this.boxRgbaPipeline : this.boxSwapPipeline);
      pass.setBindGroup(0, bg);
      pass.draw(6, this.boxSegmentCount);
    }
  }

  encodeStandalonePass(
    encoder: GPUCommandEncoder,
    targetView: GPUTextureView,
    viewport: GpuViewportTransform,
    options?: {
      readonly useRgba8Format?: boolean;
      readonly clear?: boolean;
      readonly clearColor?: GPUColor;
      readonly timestampWrites?: GPURenderPassTimestampWrites;
    },
  ): boolean {
    const useRgba8Format = options?.useRgba8Format ?? false;
    const ready = this.prepareOverlay(viewport);
    if (!ready && !options?.clear) return false;
    const passDescriptor: GPURenderPassDescriptor = {
      colorAttachments: [
        {
          view: targetView,
          clearValue: options?.clearColor ?? { r: 0, g: 0, b: 0, a: 0 },
          loadOp: options?.clear ? "clear" : "load",
          storeOp: "store",
        },
      ],
      ...(options?.timestampWrites ? { timestampWrites: options.timestampWrites } : {}),
    };
    const pass = encoder.beginRenderPass(passDescriptor);
    if (ready) {
      this.encodeIntoPass(pass, useRgba8Format);
    }
    pass.end();
    return ready;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.bindGroup = null;
    this.boundPointBuffer = null;
    this.boundBoxBuffer = null;
    this.boxSlotById.clear();
    this.baseBoxes = [];
    this.boxSegmentCount = 0;
    this.drawnPointCount = 0;
    this.sharedPointCount = 0;
    this.bufferBudget.dispose();
    try {
      this.uniformBuffer.destroy();
    } catch {
      void 0;
    }
    try {
      this.dummyPointBuffer.destroy();
    } catch {
      void 0;
    }
    try {
      this.boxSegmentBuffer.destroy();
    } catch {
      return;
    }
  }
}
