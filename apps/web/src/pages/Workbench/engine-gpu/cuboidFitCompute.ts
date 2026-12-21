import * as THREE from "three";
import * as d from "typegpu/data";
import type { AoiBoxState } from "../stages/three-d/geometry/aoiBox";
import { fitBottom, fitSize, fitSizeAndBottom } from "../stages/three-d/geometry/autofit";
import type { PointMaskDepthGate } from "../stages/three-d/geometry/pointMaskOps";
import { MIN_SIZE, type Psr } from "../stages/three-d/geometry/triview";
import type { WorkbenchGpuReadySession, WorkbenchGpuRuntime } from "./runtime";
import { GPU_BUFFER_USAGE, GPU_MAP_MODE, GPU_SHADER_STAGE } from "./schemas";
import {
  SHARED_POINT_POSITION_BYTES_PER_POINT,
  SHARED_POINT_POSITION_FLOATS_PER_POINT,
  type SharedPointPositionBuffer,
} from "./sharedPointPositionBuffer";

export type CuboidFitMode = "size" | "bottom" | "size_and_bottom";

export interface CuboidFitComputeOptions {
  readonly padding?: number;
  readonly minWorldZ?: number | null;
}

export interface CuboidFitComputeResult {
  readonly psr: Psr;
  readonly interiorPointCount: number;
  readonly latencyMs: number;
  readonly mainSubmitMs: number;
  readonly gpuComputeMs: number | null;
  readonly backend: "webgpu" | "cpu";
}

export interface Brush3dComputeFilter {
  readonly hideGround: boolean;
  readonly groundFloorZ: number;
  readonly zSliceEnabled: boolean;
  readonly zMin: number;
  readonly zMax: number;
  readonly aoiBox: AoiBoxState | null;
  readonly depthGate: PointMaskDepthGate | null;
}

export interface Brush3dComputeQuery {
  readonly discCenterNdc: readonly [number, number];
  readonly discRadiusNdc: readonly [number, number];
  readonly viewProjMatrix: Float32Array;
  readonly cameraPosition: readonly [number, number, number];
  readonly pointIndexStride: number;
  readonly filter: Brush3dComputeFilter;
}

export interface Brush3dComputeResult {
  readonly pointIndices: number[];
  readonly latencyMs: number;
  readonly backend: "webgpu" | "cpu";
}

export const CuboidFitUniformsSchema = d.struct({
  center: d.vec3f,
  pointCount: d.u32,
  halfSize: d.vec3f,
  flags: d.u32,
  aabbMin: d.vec3f,
  workgroupCols: d.u32,
  aabbMax: d.vec3f,
  padding: d.f32,
  rotRow0: d.vec3f,
  minWorldZCutoff: d.f32,
  rotRow1: d.vec3f,
  minSize: d.f32,
  rotRow2: d.vec3f,
  _pad0: d.f32,
});

export const Brush3dUniformsSchema = d.struct({
  camPos: d.vec3f,
  pointCount: d.u32,
  aoiCenter: d.vec3f,
  pointIndexStride: d.u32,
  aoiHalf: d.vec3f,
  flags: d.u32,
  zFilters: d.vec4f,
  depthBounds: d.vec2f,
  discCenterNdc: d.vec2f,
  discInvRadiusNdc: d.vec2f,
  maxOutIndices: d.u32,
  workgroupCols: d.u32,
  vpCol0: d.vec4f,
  vpCol1: d.vec4f,
  vpCol2: d.vec4f,
  vpCol3: d.vec4f,
});

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

export function floatToSortableUint(value: number): number {
  f32Scratch[0] = value;
  const bits = u32Scratch[0];
  if ((bits & 0x80000000) !== 0) {
    return ~bits >>> 0;
  }
  return (bits ^ 0x80000000) >>> 0;
}

export function sortableUintToFloat(sortable: number): number {
  const s = sortable >>> 0;
  if ((s & 0x80000000) !== 0) {
    u32Scratch[0] = (s ^ 0x80000000) >>> 0;
  } else {
    u32Scratch[0] = ~s >>> 0;
  }
  return f32Scratch[0];
}

export const CUBOID_FIT_COMPUTE_WGSL = `
struct CuboidFitUniforms {
  center: vec3<f32>,
  pointCount: u32,
  halfSize: vec3<f32>,
  flags: u32,
  aabbMin: vec3<f32>,
  workgroupCols: u32,
  aabbMax: vec3<f32>,
  padding: f32,
  rotRow0: vec3<f32>,
  minWorldZCutoff: f32,
  rotRow1: vec3<f32>,
  minSize: f32,
  rotRow2: vec3<f32>,
  _pad0: f32,
};

struct DerivedBoxState {
  center: vec3<f32>,
  valid: u32,
  halfSize: vec3<f32>,
  _pad0: u32,
  aabbMin: vec3<f32>,
  _pad1: u32,
  aabbMax: vec3<f32>,
  _pad2: u32,
};

@group(0) @binding(0) var<uniform> params: CuboidFitUniforms;
@group(0) @binding(1) var<storage, read> positions: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> fitAtomics: array<atomic<u32>, 12>;
@group(0) @binding(3) var<storage, read_write> derivedBox: DerivedBoxState;
@group(0) @binding(4) var<storage, read_write> chunkBounds: array<f32>;

const SORTABLE_MIN_ID: u32 = 0xffffffffu;
const SORTABLE_MAX_ID: u32 = 0x00000000u;

var<workgroup> wgChunkActive: u32;
var<workgroup> wgCount: array<u32, 256>;
var<workgroup> wgMinLx: array<u32, 256>;
var<workgroup> wgMaxLx: array<u32, 256>;
var<workgroup> wgMinLy: array<u32, 256>;
var<workgroup> wgMaxLy: array<u32, 256>;
var<workgroup> wgMinLz: array<u32, 256>;
var<workgroup> wgMaxLz: array<u32, 256>;
var<workgroup> wgMinWz: array<u32, 256>;

var<workgroup> wgBMinX: array<f32, 256>;
var<workgroup> wgBMinY: array<f32, 256>;
var<workgroup> wgBMinZ: array<f32, 256>;
var<workgroup> wgBMaxX: array<f32, 256>;
var<workgroup> wgBMaxY: array<f32, 256>;
var<workgroup> wgBMaxZ: array<f32, 256>;

fn floatToSortable(v: f32) -> u32 {
  let bits = bitcast<u32>(v);
  return select(bits ^ 0x80000000u, ~bits, (bits & 0x80000000u) != 0u);
}

fn sortableToFloat(s: u32) -> f32 {
  let bits = select(~s, s ^ 0x80000000u, (s & 0x80000000u) != 0u);
  return bitcast<f32>(bits);
}

@compute @workgroup_size(256)
fn csBuildChunkBounds(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let lane = lid.x;
  let wgLinear = wid.y * params.workgroupCols + wid.x;
  let baseIdx = wgLinear * 2048u + lane;

  var loX = 1e30;
  var loY = 1e30;
  var loZ = 1e30;
  var hiX = -1e30;
  var hiY = -1e30;
  var hiZ = -1e30;

  for (var step = 0u; step < 8u; step = step + 1u) {
    let idx = baseIdx + step * 256u;
    if (idx < params.pointCount) {
      let p = positions[idx];
      loX = min(loX, p.x);
      loY = min(loY, p.y);
      loZ = min(loZ, p.z);
      hiX = max(hiX, p.x);
      hiY = max(hiY, p.y);
      hiZ = max(hiZ, p.z);
    }
  }

  wgBMinX[lane] = loX;
  wgBMinY[lane] = loY;
  wgBMinZ[lane] = loZ;
  wgBMaxX[lane] = hiX;
  wgBMaxY[lane] = hiY;
  wgBMaxZ[lane] = hiZ;
  workgroupBarrier();

  for (var stride = 128u; stride > 0u; stride = stride >> 1u) {
    if (lane < stride) {
      let other = lane + stride;
      wgBMinX[lane] = min(wgBMinX[lane], wgBMinX[other]);
      wgBMinY[lane] = min(wgBMinY[lane], wgBMinY[other]);
      wgBMinZ[lane] = min(wgBMinZ[lane], wgBMinZ[other]);
      wgBMaxX[lane] = max(wgBMaxX[lane], wgBMaxX[other]);
      wgBMaxY[lane] = max(wgBMaxY[lane], wgBMaxY[other]);
      wgBMaxZ[lane] = max(wgBMaxZ[lane], wgBMaxZ[other]);
    }
    workgroupBarrier();
  }

  if (lane == 0u) {
    let outBase = wgLinear * 6u;
    chunkBounds[outBase] = wgBMinX[0];
    chunkBounds[outBase + 1u] = wgBMinY[0];
    chunkBounds[outBase + 2u] = wgBMinZ[0];
    chunkBounds[outBase + 3u] = wgBMaxX[0];
    chunkBounds[outBase + 4u] = wgBMaxY[0];
    chunkBounds[outBase + 5u] = wgBMaxZ[0];
  }
}

@compute @workgroup_size(1)
fn csResetCuboidFit() {
  atomicStore(&fitAtomics[0], 0u);
  atomicStore(&fitAtomics[1], SORTABLE_MIN_ID);
  atomicStore(&fitAtomics[2], SORTABLE_MAX_ID);
  atomicStore(&fitAtomics[3], SORTABLE_MIN_ID);
  atomicStore(&fitAtomics[4], SORTABLE_MAX_ID);
  atomicStore(&fitAtomics[5], SORTABLE_MIN_ID);
  atomicStore(&fitAtomics[6], SORTABLE_MAX_ID);
  atomicStore(&fitAtomics[7], SORTABLE_MIN_ID);
  atomicStore(&fitAtomics[8], 0u);
  atomicStore(&fitAtomics[9], SORTABLE_MIN_ID);
  atomicStore(&fitAtomics[10], 0u);
  atomicStore(&fitAtomics[11], 0u);
  derivedBox.valid = 0u;
}

@compute @workgroup_size(256)
fn csReduceObbPass1(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let lane = lid.x;
  let wgLinear = wid.y * params.workgroupCols + wid.x;
  let checkZ = (params.flags & 1u) != 0u;
  if (lane == 0u) {
    let cb = wgLinear * 6u;
    let cMinX = chunkBounds[cb];
    let cMinY = chunkBounds[cb + 1u];
    let cMinZ = chunkBounds[cb + 2u];
    let cMaxX = chunkBounds[cb + 3u];
    let cMaxY = chunkBounds[cb + 4u];
    let cMaxZ = chunkBounds[cb + 5u];
    let overlaps =
      (!checkZ || cMaxZ >= params.minWorldZCutoff) &&
      cMaxX >= params.aabbMin.x && cMinX <= params.aabbMax.x &&
      cMaxY >= params.aabbMin.y && cMinY <= params.aabbMax.y &&
      cMaxZ >= params.aabbMin.z && cMinZ <= params.aabbMax.z;
    wgChunkActive = select(0u, 1u, overlaps);
  }
  if (workgroupUniformLoad(&wgChunkActive) == 0u) {
    return;
  }

  let baseIdx = wgLinear * 2048u + lane;

  var hit = 0u;
  var sMinLx = SORTABLE_MIN_ID;
  var sMaxLx = SORTABLE_MAX_ID;
  var sMinLy = SORTABLE_MIN_ID;
  var sMaxLy = SORTABLE_MAX_ID;
  var sMinLz = SORTABLE_MIN_ID;
  var sMaxLz = SORTABLE_MAX_ID;
  var sMinWz = SORTABLE_MIN_ID;

  for (var step = 0u; step < 8u; step = step + 1u) {
    let idx = baseIdx + step * 256u;
    if (idx < params.pointCount) {
      let p = positions[idx];
      let px = p.x;
      if (px >= params.aabbMin.x && px <= params.aabbMax.x) {
        let py = p.y;
        if (py >= params.aabbMin.y && py <= params.aabbMax.y) {
          let pz = p.z;
          if (
            (!checkZ || pz >= params.minWorldZCutoff) &&
            pz >= params.aabbMin.z &&
            pz <= params.aabbMax.z
          ) {
            let dVec = p.xyz - params.center;
            let lx = dot(params.rotRow0, dVec);
            if (abs(lx) <= params.halfSize.x) {
              let ly = dot(params.rotRow1, dVec);
              if (abs(ly) <= params.halfSize.y) {
                let lz = dot(params.rotRow2, dVec);
                if (abs(lz) <= params.halfSize.z) {
                  hit = hit + 1u;
                  let slx = floatToSortable(lx);
                  let sly = floatToSortable(ly);
                  let slz = floatToSortable(lz);
                  sMinLx = min(sMinLx, slx);
                  sMaxLx = max(sMaxLx, slx);
                  sMinLy = min(sMinLy, sly);
                  sMaxLy = max(sMaxLy, sly);
                  sMinLz = min(sMinLz, slz);
                  sMaxLz = max(sMaxLz, slz);
                  sMinWz = min(sMinWz, floatToSortable(pz));
                }
              }
            }
          }
        }
      }
    }
  }

  wgCount[lane] = hit;
  wgMinLx[lane] = sMinLx;
  wgMaxLx[lane] = sMaxLx;
  wgMinLy[lane] = sMinLy;
  wgMaxLy[lane] = sMaxLy;
  wgMinLz[lane] = sMinLz;
  wgMaxLz[lane] = sMaxLz;
  wgMinWz[lane] = sMinWz;
  workgroupBarrier();

  for (var stride = 128u; stride > 0u; stride = stride >> 1u) {
    if (lane < stride) {
      let other = lane + stride;
      wgCount[lane] = wgCount[lane] + wgCount[other];
      wgMinLx[lane] = min(wgMinLx[lane], wgMinLx[other]);
      wgMaxLx[lane] = max(wgMaxLx[lane], wgMaxLx[other]);
      wgMinLy[lane] = min(wgMinLy[lane], wgMinLy[other]);
      wgMaxLy[lane] = max(wgMaxLy[lane], wgMaxLy[other]);
      wgMinLz[lane] = min(wgMinLz[lane], wgMinLz[other]);
      wgMaxLz[lane] = max(wgMaxLz[lane], wgMaxLz[other]);
      wgMinWz[lane] = min(wgMinWz[lane], wgMinWz[other]);
    }
    workgroupBarrier();
  }

  if (lane == 0u && wgCount[0] > 0u) {
    atomicAdd(&fitAtomics[0], wgCount[0]);
    atomicMin(&fitAtomics[1], wgMinLx[0]);
    atomicMax(&fitAtomics[2], wgMaxLx[0]);
    atomicMin(&fitAtomics[3], wgMinLy[0]);
    atomicMax(&fitAtomics[4], wgMaxLy[0]);
    atomicMin(&fitAtomics[5], wgMinLz[0]);
    atomicMax(&fitAtomics[6], wgMaxLz[0]);
    atomicMin(&fitAtomics[7], wgMinWz[0]);
  }
}

@compute @workgroup_size(1)
fn csDeriveFittedBox() {
  let c1 = atomicLoad(&fitAtomics[0]);
  if (c1 < 3u) {
    derivedBox.valid = 0u;
    atomicStore(&fitAtomics[10], 0u);
    return;
  }
  let minLx = sortableToFloat(atomicLoad(&fitAtomics[1]));
  let maxLx = sortableToFloat(atomicLoad(&fitAtomics[2]));
  let minLy = sortableToFloat(atomicLoad(&fitAtomics[3]));
  let maxLy = sortableToFloat(atomicLoad(&fitAtomics[4]));
  let minLz = sortableToFloat(atomicLoad(&fitAtomics[5]));
  let maxLz = sortableToFloat(atomicLoad(&fitAtomics[6]));

  let cxLocal = (minLx + maxLx) * 0.5;
  let cyLocal = (minLy + maxLy) * 0.5;
  let czLocal = (minLz + maxLz) * 0.5;

  let offset = vec3<f32>(
    params.rotRow0.x * cxLocal + params.rotRow1.x * cyLocal + params.rotRow2.x * czLocal,
    params.rotRow0.y * cxLocal + params.rotRow1.y * cyLocal + params.rotRow2.y * czLocal,
    params.rotRow0.z * cxLocal + params.rotRow1.z * cyLocal + params.rotRow2.z * czLocal,
  );
  let nextCenter = params.center + offset;
  let nextSize = vec3<f32>(
    max(params.minSize, maxLx - minLx + 2.0 * params.padding),
    max(params.minSize, maxLy - minLy + 2.0 * params.padding),
    max(params.minSize, maxLz - minLz + 2.0 * params.padding),
  );
  let nextHalf = nextSize * 0.5;
  let ext = vec3<f32>(
    abs(params.rotRow0.x) * nextHalf.x + abs(params.rotRow1.x) * nextHalf.y + abs(params.rotRow2.x) * nextHalf.z + 1e-6,
    abs(params.rotRow0.y) * nextHalf.x + abs(params.rotRow1.y) * nextHalf.y + abs(params.rotRow2.y) * nextHalf.z + 1e-6,
    abs(params.rotRow0.z) * nextHalf.x + abs(params.rotRow1.z) * nextHalf.y + abs(params.rotRow2.z) * nextHalf.z + 1e-6,
  );

  derivedBox.center = nextCenter;
  derivedBox.halfSize = nextHalf;
  derivedBox.aabbMin = nextCenter - ext;
  derivedBox.aabbMax = nextCenter + ext;
  derivedBox.valid = 1u;
  atomicStore(&fitAtomics[10], 1u);
}

@compute @workgroup_size(256)
fn csReduceBottomPass2(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let lane = lid.x;
  let wgLinear = wid.y * params.workgroupCols + wid.x;
  let checkZ = (params.flags & 1u) != 0u;
  if (lane == 0u) {
    if (derivedBox.valid == 0u) {
      wgChunkActive = 0u;
    } else {
      let cb = wgLinear * 6u;
      let cMinX = chunkBounds[cb];
      let cMinY = chunkBounds[cb + 1u];
      let cMinZ = chunkBounds[cb + 2u];
      let cMaxX = chunkBounds[cb + 3u];
      let cMaxY = chunkBounds[cb + 4u];
      let cMaxZ = chunkBounds[cb + 5u];
      let overlaps =
        (!checkZ || cMaxZ >= params.minWorldZCutoff) &&
        cMaxX >= derivedBox.aabbMin.x && cMinX <= derivedBox.aabbMax.x &&
        cMaxY >= derivedBox.aabbMin.y && cMinY <= derivedBox.aabbMax.y &&
        cMaxZ >= derivedBox.aabbMin.z && cMinZ <= derivedBox.aabbMax.z;
      wgChunkActive = select(0u, 1u, overlaps);
    }
  }
  if (workgroupUniformLoad(&wgChunkActive) == 0u) {
    return;
  }

  let baseIdx = wgLinear * 2048u + lane;
  var hit = 0u;
  var sMinWz = SORTABLE_MIN_ID;

  let bMin = derivedBox.aabbMin;
  let bMax = derivedBox.aabbMax;
  let bCenter = derivedBox.center;
  let bHalf = derivedBox.halfSize;
  for (var step = 0u; step < 8u; step = step + 1u) {
    let idx = baseIdx + step * 256u;
    if (idx < params.pointCount) {
      let p = positions[idx];
      let px = p.x;
      if (px >= bMin.x && px <= bMax.x) {
        let py = p.y;
        if (py >= bMin.y && py <= bMax.y) {
          let pz = p.z;
          if ((!checkZ || pz >= params.minWorldZCutoff) && pz >= bMin.z && pz <= bMax.z) {
            let dVec = p.xyz - bCenter;
            let lx = dot(params.rotRow0, dVec);
            if (abs(lx) <= bHalf.x) {
              let ly = dot(params.rotRow1, dVec);
              if (abs(ly) <= bHalf.y) {
                let lz = dot(params.rotRow2, dVec);
                if (abs(lz) <= bHalf.z) {
                  hit = hit + 1u;
                  sMinWz = min(sMinWz, floatToSortable(pz));
                }
              }
            }
          }
        }
      }
    }
  }

  wgCount[lane] = hit;
  wgMinWz[lane] = sMinWz;
  workgroupBarrier();

  for (var stride = 128u; stride > 0u; stride = stride >> 1u) {
    if (lane < stride) {
      let other = lane + stride;
      wgCount[lane] = wgCount[lane] + wgCount[other];
      wgMinWz[lane] = min(wgMinWz[lane], wgMinWz[other]);
    }
    workgroupBarrier();
  }

  if (lane == 0u && wgCount[0] > 0u) {
    atomicAdd(&fitAtomics[8], wgCount[0]);
    atomicMin(&fitAtomics[9], wgMinWz[0]);
  }
}
`;

export const BRUSH_3D_MASK_COMPUTE_WGSL = `
struct Brush3dUniforms {
  camPos: vec3<f32>,
  pointCount: u32,
  aoiCenter: vec3<f32>,
  pointIndexStride: u32,
  aoiHalf: vec3<f32>,
  flags: u32,
  zFilters: vec4<f32>,
  depthBounds: vec2<f32>,
  discCenterNdc: vec2<f32>,
  discInvRadiusNdc: vec2<f32>,
  maxOutIndices: u32,
  workgroupCols: u32,
  vpCol0: vec4<f32>,
  vpCol1: vec4<f32>,
  vpCol2: vec4<f32>,
  vpCol3: vec4<f32>,
};

@group(0) @binding(0) var<uniform> params: Brush3dUniforms;
@group(0) @binding(1) var<storage, read> positions: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> outCounter: array<atomic<u32>, 4>;
@group(0) @binding(3) var<storage, read_write> outIndices: array<u32>;

@compute @workgroup_size(256)
fn csSelectPointMaskDisc(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let idx = (wid.y * params.workgroupCols + wid.x) * 256u + lid.x;
  if (idx >= params.pointCount) {
    return;
  }

  let p = positions[idx];
  let px = p.x;
  let py = p.y;
  let pz = p.z;

  if ((params.flags & 1u) != 0u && pz < params.zFilters.x) {
    return;
  }
  if ((params.flags & 2u) != 0u && (pz < params.zFilters.y || pz > params.zFilters.z)) {
    return;
  }
  if ((params.flags & 4u) != 0u) {
    if (
      abs(px - params.aoiCenter.x) > params.aoiHalf.x ||
      abs(py - params.aoiCenter.y) > params.aoiHalf.y ||
      abs(pz - params.aoiCenter.z) > params.aoiHalf.z
    ) {
      return;
    }
  }
  if ((params.flags & 8u) != 0u) {
    let dist = distance(vec3<f32>(px, py, pz), params.camPos);
    if (dist < params.depthBounds.x || dist > params.depthBounds.y) {
      return;
    }
  }

  let clip =
    params.vpCol0 * px +
    params.vpCol1 * py +
    params.vpCol2 * pz +
    params.vpCol3;
  if (clip.w <= 0.0) {
    return;
  }
  let invW = 1.0 / clip.w;
  let ndcX = clip.x * invW;
  let ndcY = clip.y * invW;
  let dx = (ndcX - params.discCenterNdc.x) * params.discInvRadiusNdc.x;
  let dy = (ndcY - params.discCenterNdc.y) * params.discInvRadiusNdc.y;
  if (dx * dx + dy * dy <= 1.0) {
    let slot = atomicAdd(&outCounter[0], 1u);
    if (slot < params.maxOutIndices) {
      outIndices[slot] = idx * params.pointIndexStride;
    }
  }
}
`;

function buildRotationInverseRows(psr: Psr): {
  readonly q: THREE.Quaternion;
  readonly r0: readonly [number, number, number];
  readonly r1: readonly [number, number, number];
  readonly r2: readonly [number, number, number];
  readonly half: readonly [number, number, number];
  readonly aabbMin: readonly [number, number, number];
  readonly aabbMax: readonly [number, number, number];
} {
  const q = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(psr.rotation[0], psr.rotation[1], psr.rotation[2], "XYZ"),
  );
  const qInv = q.clone().invert();
  const mat = new THREE.Matrix4().makeRotationFromQuaternion(qInv);
  const e = mat.elements;
  const r0: readonly [number, number, number] = [e[0], e[4], e[8]];
  const r1: readonly [number, number, number] = [e[1], e[5], e[9]];
  const r2: readonly [number, number, number] = [e[2], e[6], e[10]];
  const hx = psr.size[0] * 0.5;
  const hy = psr.size[1] * 0.5;
  const hz = psr.size[2] * 0.5;
  const ax = Math.abs(r0[0]) * hx + Math.abs(r1[0]) * hy + Math.abs(r2[0]) * hz + 1e-6;
  const ay = Math.abs(r0[1]) * hx + Math.abs(r1[1]) * hy + Math.abs(r2[1]) * hz + 1e-6;
  const az = Math.abs(r0[2]) * hx + Math.abs(r1[2]) * hy + Math.abs(r2[2]) * hz + 1e-6;
  return {
    q,
    r0,
    r1,
    r2,
    half: [hx, hy, hz],
    aabbMin: [psr.center[0] - ax, psr.center[1] - ay, psr.center[2] - az],
    aabbMax: [psr.center[0] + ax, psr.center[1] + ay, psr.center[2] + az],
  };
}

export function fitCuboidLimitsCpuFallback(
  positions: Float32Array,
  psr: Psr,
  mode: CuboidFitMode,
  options?: CuboidFitComputeOptions,
): CuboidFitComputeResult {
  const t0 = performance.now();
  const padding = options?.padding ?? 0.05;
  const minWorldZ = options?.minWorldZ;
  let filteredPositions = positions;

  if (typeof minWorldZ === "number" && Number.isFinite(minWorldZ)) {
    const n = Math.floor(positions.length / 3);
    const kept: number[] = [];
    for (let i = 0; i < n; i += 1) {
      const i3 = i * 3;
      if (positions[i3 + 2] >= minWorldZ) {
        kept.push(positions[i3], positions[i3 + 1], positions[i3 + 2]);
      }
    }
    filteredPositions = new Float32Array(kept);
  }

  let nextPsr: Psr;
  if (mode === "size") {
    nextPsr = fitSize(filteredPositions, psr, padding);
  } else if (mode === "bottom") {
    nextPsr = fitBottom(filteredPositions, psr);
  } else {
    nextPsr = fitSizeAndBottom(filteredPositions, psr, padding);
  }

  const elapsed = performance.now() - t0;
  return {
    psr: nextPsr,
    interiorPointCount: Math.floor(filteredPositions.length / 3),
    latencyMs: elapsed,
    mainSubmitMs: elapsed,
    gpuComputeMs: null,
    backend: "cpu",
  };
}

const MAX_BRUSH_GPU_OUTPUT_INDICES = 1_048_576;
const STANDALONE_PACK_CHUNK_POINTS = 262_144;

type PositionBufferBinding =
  | { readonly kind: "none" }
  | {
      readonly kind: "shared";
      readonly owner: SharedPointPositionBuffer;
      readonly buffer: GPUBuffer;
      readonly generation: number;
      readonly pointCount: number;
    }
  | {
      readonly kind: "owned";
      readonly buffer: GPUBuffer;
      readonly capacityPoints: number;
      readonly pointCount: number;
      readonly sourceRef: Float32Array;
      readonly sourceKey: string;
    };

export class GpuCuboidFitCompute {
  private readonly runtime: WorkbenchGpuRuntime;
  private readonly session: WorkbenchGpuReadySession;

  private readonly fitBgl: GPUBindGroupLayout;
  private readonly buildChunksPipeline: GPUComputePipeline;
  private readonly resetFitPipeline: GPUComputePipeline;
  private readonly reducePass1Pipeline: GPUComputePipeline;
  private readonly deriveBoxPipeline: GPUComputePipeline;
  private readonly reducePass2Pipeline: GPUComputePipeline;

  private readonly brushBgl: GPUBindGroupLayout;
  private readonly brushPipeline: GPUComputePipeline;

  private readonly fitUniform;
  private readonly brushUniform;
  private readonly fitAtomicsBuf: GPUBuffer;
  private readonly fitReadbackBuf: GPUBuffer;
  private readonly derivedBoxBuf: GPUBuffer;
  private readonly timestampQuerySet: GPUQuerySet | null;
  private readonly timestampResolveBuf: GPUBuffer | null;

  private readonly brushCounterBuf: GPUBuffer;
  private readonly brushCounterReadbackBuf: GPUBuffer;
  private brushOutBuf: GPUBuffer | null = null;
  private brushReadbackBuf: GPUBuffer | null = null;
  private brushOutCapacity = 0;

  private ownedPositionsBuf: GPUBuffer | null = null;
  private ownedPositionsCapacityPoints = 0;
  private standalonePackChunk: Float32Array | null = null;
  private boundSharedOwner: SharedPointPositionBuffer | null = null;
  private positionBinding: PositionBufferBinding = { kind: "none" };
  private chunkBoundsBuf: GPUBuffer | null = null;
  private fitBindGroup: GPUBindGroup | null = null;
  private fitBindGroupPositionsBuf: GPUBuffer | null = null;
  private chunkCapacityCount = 0;
  private cpuUploadCount = 0;
  private opChain: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private invalidated = false;

  constructor(runtime: WorkbenchGpuRuntime, session: WorkbenchGpuReadySession) {
    this.runtime = runtime;
    this.session = session;
    const { device, root } = session;

    this.fitUniform = root.createUniform(CuboidFitUniformsSchema);
    this.brushUniform = root.createUniform(Brush3dUniformsSchema);

    this.fitBgl = device.createBindGroupLayout({
      label: "cuboid-fit-bgl",
      entries: [
        { binding: 0, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "storage" } },
        { binding: 3, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "storage" } },
        { binding: 4, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "storage" } },
      ],
    });
    const fitLayout = device.createPipelineLayout({ bindGroupLayouts: [this.fitBgl] });
    const fitModule = device.createShaderModule({
      label: "cuboid-fit-wgsl",
      code: CUBOID_FIT_COMPUTE_WGSL,
    });
    this.buildChunksPipeline = device.createComputePipeline({
      label: "cuboid-fit-build-chunks",
      layout: fitLayout,
      compute: { module: fitModule, entryPoint: "csBuildChunkBounds" },
    });
    this.resetFitPipeline = device.createComputePipeline({
      label: "cuboid-fit-reset",
      layout: fitLayout,
      compute: { module: fitModule, entryPoint: "csResetCuboidFit" },
    });
    this.reducePass1Pipeline = device.createComputePipeline({
      label: "cuboid-fit-pass1",
      layout: fitLayout,
      compute: { module: fitModule, entryPoint: "csReduceObbPass1" },
    });
    this.deriveBoxPipeline = device.createComputePipeline({
      label: "cuboid-fit-derive",
      layout: fitLayout,
      compute: { module: fitModule, entryPoint: "csDeriveFittedBox" },
    });
    this.reducePass2Pipeline = device.createComputePipeline({
      label: "cuboid-fit-pass2",
      layout: fitLayout,
      compute: { module: fitModule, entryPoint: "csReduceBottomPass2" },
    });

    this.brushBgl = device.createBindGroupLayout({
      label: "brush-3d-mask-bgl",
      entries: [
        { binding: 0, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "storage" } },
        { binding: 3, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "storage" } },
      ],
    });
    const brushModule = device.createShaderModule({
      label: "brush-3d-mask-wgsl",
      code: BRUSH_3D_MASK_COMPUTE_WGSL,
    });
    this.brushPipeline = device.createComputePipeline({
      label: "brush-3d-mask-pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.brushBgl] }),
      compute: { module: brushModule, entryPoint: "csSelectPointMaskDisc" },
    });

    this.fitAtomicsBuf = device.createBuffer({
      label: "cuboid-fit-atomics",
      size: 48,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_SRC,
    });
    this.fitReadbackBuf = device.createBuffer({
      label: "cuboid-fit-readback",
      size: 64,
      usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.derivedBoxBuf = device.createBuffer({
      label: "cuboid-fit-derived-box",
      size: 64,
      usage: GPU_BUFFER_USAGE.STORAGE,
    });
    if (session.hasTimestampQuery && typeof device.createQuerySet === "function") {
      this.timestampQuerySet = device.createQuerySet({
        type: "timestamp",
        count: 2,
      });
      this.timestampResolveBuf = device.createBuffer({
        label: "cuboid-fit-ts-resolve",
        size: 16,
        usage: GPU_BUFFER_USAGE.QUERY_RESOLVE | GPU_BUFFER_USAGE.COPY_SRC,
      });
    } else {
      this.timestampQuerySet = null;
      this.timestampResolveBuf = null;
    }

    this.brushCounterBuf = device.createBuffer({
      label: "brush-3d-counter",
      size: 16,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.COPY_SRC,
    });
    this.brushCounterReadbackBuf = device.createBuffer({
      label: "brush-3d-counter-readback",
      size: 16,
      usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
    });
  }

  getAllocatedBytes(): number {
    if (this.disposed || this.invalidated) return 0;
    const posBytes = this.ownedPositionsCapacityPoints * SHARED_POINT_POSITION_BYTES_PER_POINT;
    const chunkBytes = this.chunkCapacityCount * 24;
    const brushBytes = this.brushOutCapacity * 8;
    return (
      posBytes + chunkBytes + brushBytes + 48 + 64 + 64 + 32 + (this.timestampResolveBuf ? 16 : 0)
    );
  }

  private isDeviceUsable(): boolean {
    if (this.disposed || this.invalidated) return false;
    if (this.runtime.getCircuitState().kind !== "open") return false;
    const activeGen = this.runtime.getActiveGeneration();
    if (activeGen !== null && activeGen !== this.session.generation) return false;
    if (this.boundSharedOwner?.isInvalidated()) return false;
    return true;
  }

  invalidate(): void {
    this.invalidated = true;
    this.dispose();
  }

  getActivePositionBuffer(): GPUBuffer | null {
    if (this.disposed || this.invalidated) return null;
    if (this.positionBinding.kind === "none") return null;
    return this.positionBinding.buffer;
  }

  getCpuUploadCount(): number {
    return this.cpuUploadCount;
  }

  bindSharedPositionBuffer(shared: SharedPointPositionBuffer | null): boolean {
    if (this.disposed) return false;
    if (!shared) {
      this.boundSharedOwner = null;
      if (this.positionBinding.kind === "shared") {
        this.positionBinding = { kind: "none" };
        this.fitBindGroup = null;
        this.fitBindGroupPositionsBuf = null;
      }
      return false;
    }
    if (shared.session.device !== this.session.device) {
      return false;
    }
    if (this.ownedPositionsBuf) {
      this.ownedPositionsBuf.destroy();
      this.ownedPositionsBuf = null;
      this.ownedPositionsCapacityPoints = 0;
      this.standalonePackChunk = null;
      if (this.positionBinding.kind === "owned") {
        this.positionBinding = { kind: "none" };
        this.fitBindGroup = null;
        this.fitBindGroupPositionsBuf = null;
      }
    }
    this.boundSharedOwner = shared;
    return this.syncBoundSharedPositionBuffer();
  }

  private ensureChunkBoundsAndFitBindGroup(positionsBuf: GPUBuffer, pointCount: number): number {
    const { device } = this.session;
    const chunkCount = Math.max(1, Math.ceil(pointCount / 2048));
    let recreatedBindGroup = this.fitBindGroupPositionsBuf !== positionsBuf;

    if (!this.chunkBoundsBuf || this.chunkCapacityCount < chunkCount) {
      this.chunkBoundsBuf?.destroy();
      const capChunks = Math.max(64, Math.ceil(chunkCount / 64) * 64);
      this.chunkBoundsBuf = device.createBuffer({
        label: "pointcloud-compute-chunk-bounds",
        size: capChunks * 24,
        usage: GPU_BUFFER_USAGE.STORAGE,
      });
      this.chunkCapacityCount = capChunks;
      recreatedBindGroup = true;
    }

    if (recreatedBindGroup || !this.fitBindGroup) {
      this.fitBindGroup = device.createBindGroup({
        layout: this.fitBgl,
        entries: [
          {
            binding: 0,
            resource: { buffer: this.session.root.unwrap(this.fitUniform.buffer) },
          },
          { binding: 1, resource: { buffer: positionsBuf } },
          { binding: 2, resource: { buffer: this.fitAtomicsBuf } },
          { binding: 3, resource: { buffer: this.derivedBoxBuf } },
          { binding: 4, resource: { buffer: this.chunkBoundsBuf } },
        ],
      });
      this.fitBindGroupPositionsBuf = positionsBuf;
    }

    return chunkCount;
  }

  private dispatchBuildChunkBounds(pointCount: number, chunkCount: number): void {
    const { device } = this.session;
    const wgCols = Math.min(32768, chunkCount);
    const wgRows = Math.ceil(chunkCount / wgCols);
    this.fitUniform.write({
      center: d.vec3f(0, 0, 0),
      pointCount,
      halfSize: d.vec3f(0, 0, 0),
      flags: 0,
      aabbMin: d.vec3f(0, 0, 0),
      workgroupCols: wgCols,
      aabbMax: d.vec3f(0, 0, 0),
      padding: 0,
      rotRow0: d.vec3f(1, 0, 0),
      minWorldZCutoff: 0,
      rotRow1: d.vec3f(0, 1, 0),
      minSize: MIN_SIZE,
      rotRow2: d.vec3f(0, 0, 1),
      _pad0: 0,
    });
    const buildEnc = device.createCommandEncoder({ label: "cuboid-build-chunk-bounds" });
    const buildPass = buildEnc.beginComputePass();
    buildPass.setPipeline(this.buildChunksPipeline);
    buildPass.setBindGroup(0, this.fitBindGroup!);
    buildPass.dispatchWorkgroups(wgCols, wgRows, 1);
    buildPass.end();
    device.queue.submit([buildEnc.finish()]);
  }

  private syncBoundSharedPositionBuffer(): boolean {
    if (this.disposed || !this.boundSharedOwner) return false;
    const snap = this.boundSharedOwner.getSnapshot();
    if (!snap || snap.pointCount <= 0) {
      if (this.positionBinding.kind === "shared") {
        this.positionBinding = { kind: "none" };
        this.fitBindGroup = null;
        this.fitBindGroupPositionsBuf = null;
      }
      return false;
    }
    if (
      this.positionBinding.kind === "shared" &&
      this.positionBinding.owner === this.boundSharedOwner &&
      this.positionBinding.buffer === snap.buffer &&
      this.positionBinding.generation === snap.generation &&
      this.positionBinding.pointCount === snap.pointCount &&
      this.fitBindGroup
    ) {
      return true;
    }

    const chunkCount = this.ensureChunkBoundsAndFitBindGroup(snap.buffer, snap.pointCount);
    this.dispatchBuildChunkBounds(snap.pointCount, chunkCount);
    this.positionBinding = {
      kind: "shared",
      owner: this.boundSharedOwner,
      buffer: snap.buffer,
      generation: snap.generation,
      pointCount: snap.pointCount,
    };
    return true;
  }

  private ensureActivePositions(sourceKey: string, positions: Float32Array): boolean {
    if (this.boundSharedOwner) {
      return this.syncBoundSharedPositionBuffer();
    }
    return this.syncPointPositions(sourceKey, positions);
  }

  syncPointPositions(sourceKey: string, positions: Float32Array): boolean {
    if (this.disposed) return false;
    this.boundSharedOwner = null;
    const pointCount = Math.floor(positions.length / 3);
    if (pointCount <= 0) {
      this.positionBinding = { kind: "none" };
      return false;
    }
    if (
      this.positionBinding.kind === "owned" &&
      this.ownedPositionsBuf &&
      this.positionBinding.pointCount === pointCount &&
      (this.positionBinding.sourceRef === positions ||
        (sourceKey.length > 0 && this.positionBinding.sourceKey === sourceKey))
    ) {
      return true;
    }

    const { device } = this.session;
    const neededBytes = pointCount * SHARED_POINT_POSITION_BYTES_PER_POINT;
    const maxStorage = device.limits?.maxStorageBufferBindingSize ?? 134_217_728;
    const maxBuffer = device.limits?.maxBufferSize ?? 268_435_456;
    const maxBytes = Math.min(maxStorage, maxBuffer);
    if (neededBytes > maxBytes) {
      return false;
    }

    if (!this.ownedPositionsBuf || this.ownedPositionsCapacityPoints < pointCount) {
      this.ownedPositionsBuf?.destroy();
      const capPoints = Math.min(
        Math.floor(maxBytes / SHARED_POINT_POSITION_BYTES_PER_POINT),
        Math.ceil(pointCount / 4096) * 4096,
      );
      const capBytes = Math.max(neededBytes, capPoints * SHARED_POINT_POSITION_BYTES_PER_POINT);
      this.ownedPositionsBuf = device.createBuffer({
        label: "pointcloud-compute-positions-vec4",
        size: capBytes,
        usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
      });
      this.ownedPositionsCapacityPoints = Math.floor(
        capBytes / SHARED_POINT_POSITION_BYTES_PER_POINT,
      );
    }

    const chunkPoints = Math.min(pointCount, STANDALONE_PACK_CHUNK_POINTS);
    const chunkFloats = chunkPoints * SHARED_POINT_POSITION_FLOATS_PER_POINT;
    if (!this.standalonePackChunk || this.standalonePackChunk.length < chunkFloats) {
      this.standalonePackChunk = new Float32Array(chunkFloats);
    }
    const staging = this.standalonePackChunk;
    for (let offsetPoints = 0; offsetPoints < pointCount; offsetPoints += chunkPoints) {
      const count = Math.min(chunkPoints, pointCount - offsetPoints);
      for (let i = 0; i < count; i += 1) {
        const src = (offsetPoints + i) * 3;
        const dst = i * 4;
        staging[dst] = positions[src];
        staging[dst + 1] = positions[src + 1];
        staging[dst + 2] = positions[src + 2];
        staging[dst + 3] = 1;
      }
      device.queue.writeBuffer(
        this.ownedPositionsBuf,
        offsetPoints * SHARED_POINT_POSITION_BYTES_PER_POINT,
        staging.buffer,
        staging.byteOffset,
        count * SHARED_POINT_POSITION_BYTES_PER_POINT,
      );
    }

    const chunkCount = this.ensureChunkBoundsAndFitBindGroup(this.ownedPositionsBuf, pointCount);
    this.dispatchBuildChunkBounds(pointCount, chunkCount);

    this.cpuUploadCount += 1;
    this.positionBinding = {
      kind: "owned",
      buffer: this.ownedPositionsBuf,
      capacityPoints: this.ownedPositionsCapacityPoints,
      pointCount,
      sourceRef: positions,
      sourceKey,
    };
    return true;
  }

  private enqueueOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(fn, fn);
    this.opChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async fitCuboidLimits(
    positions: Float32Array,
    psr: Psr,
    mode: CuboidFitMode,
    options?: CuboidFitComputeOptions,
    sourceKey = "",
    signal?: AbortSignal,
  ): Promise<CuboidFitComputeResult> {
    if (signal?.aborted || !this.isDeviceUsable()) {
      throw new DOMException("Cuboid fit device invalidated", "AbortError");
    }
    return this.enqueueOp(() =>
      this.fitCuboidLimitsSerial(positions, psr, mode, options, sourceKey, signal),
    );
  }

  private async fitCuboidLimitsSerial(
    positions: Float32Array,
    psr: Psr,
    mode: CuboidFitMode,
    options?: CuboidFitComputeOptions,
    sourceKey = "",
    signal?: AbortSignal,
  ): Promise<CuboidFitComputeResult> {
    if (signal?.aborted || !this.isDeviceUsable()) {
      throw new DOMException("Cuboid fit device invalidated", "AbortError");
    }
    if (
      !this.ensureActivePositions(sourceKey, positions) ||
      !this.fitBindGroup ||
      this.positionBinding.kind === "none"
    ) {
      return fitCuboidLimitsCpuFallback(positions, psr, mode, options);
    }

    const activePointCount = this.positionBinding.pointCount;
    const t0 = performance.now();
    const { device } = this.session;
    const padding = options?.padding ?? 0.05;
    const minWorldZ = options?.minWorldZ;
    const hasMinZ = typeof minWorldZ === "number" && Number.isFinite(minWorldZ);
    const boxTf = buildRotationInverseRows(psr);

    const totalWg = Math.max(1, Math.ceil(activePointCount / 2048));
    const wgCols = Math.min(32768, totalWg);
    const wgRows = Math.ceil(totalWg / wgCols);

    this.fitUniform.write({
      center: d.vec3f(psr.center[0], psr.center[1], psr.center[2]),
      pointCount: activePointCount,
      halfSize: d.vec3f(boxTf.half[0], boxTf.half[1], boxTf.half[2]),
      flags: hasMinZ ? 1 : 0,
      aabbMin: d.vec3f(boxTf.aabbMin[0], boxTf.aabbMin[1], boxTf.aabbMin[2]),
      workgroupCols: wgCols,
      aabbMax: d.vec3f(boxTf.aabbMax[0], boxTf.aabbMax[1], boxTf.aabbMax[2]),
      padding,
      rotRow0: d.vec3f(boxTf.r0[0], boxTf.r0[1], boxTf.r0[2]),
      minWorldZCutoff: hasMinZ ? minWorldZ! : -1e9,
      rotRow1: d.vec3f(boxTf.r1[0], boxTf.r1[1], boxTf.r1[2]),
      minSize: MIN_SIZE,
      rotRow2: d.vec3f(boxTf.r2[0], boxTf.r2[1], boxTf.r2[2]),
      _pad0: 0,
    });

    const bg = this.fitBindGroup;

    const enc = device.createCommandEncoder({ label: "cuboid-fit-encoder" });
    const tsSet = this.timestampQuerySet;
    const tsResolve = this.timestampResolveBuf;
    const endSinglePass = mode !== "size_and_bottom";

    const p0 = enc.beginComputePass(
      tsSet
        ? {
            timestampWrites: {
              querySet: tsSet,
              beginningOfPassWriteIndex: 0,
            },
          }
        : undefined,
    );
    p0.setPipeline(this.resetFitPipeline);
    p0.setBindGroup(0, bg);
    p0.dispatchWorkgroups(1);
    p0.end();

    const p1 = enc.beginComputePass(
      tsSet && endSinglePass
        ? {
            timestampWrites: {
              querySet: tsSet,
              endOfPassWriteIndex: 1,
            },
          }
        : undefined,
    );
    p1.setPipeline(this.reducePass1Pipeline);
    p1.setBindGroup(0, bg);
    p1.dispatchWorkgroups(wgCols, wgRows, 1);
    p1.end();

    if (!endSinglePass) {
      const p2 = enc.beginComputePass();
      p2.setPipeline(this.deriveBoxPipeline);
      p2.setBindGroup(0, bg);
      p2.dispatchWorkgroups(1);
      p2.end();

      const p3 = enc.beginComputePass(
        tsSet
          ? {
              timestampWrites: {
                querySet: tsSet,
                endOfPassWriteIndex: 1,
              },
            }
          : undefined,
      );
      p3.setPipeline(this.reducePass2Pipeline);
      p3.setBindGroup(0, bg);
      p3.dispatchWorkgroups(wgCols, wgRows, 1);
      p3.end();
    }

    enc.copyBufferToBuffer(this.fitAtomicsBuf, 0, this.fitReadbackBuf, 0, 48);
    if (tsSet && tsResolve) {
      enc.resolveQuerySet(tsSet, 0, 2, tsResolve, 0);
      enc.copyBufferToBuffer(tsResolve, 0, this.fitReadbackBuf, 48, 16);
    }
    if (signal?.aborted || !this.isDeviceUsable()) {
      throw new DOMException("Cuboid fit device invalidated", "AbortError");
    }
    device.queue.submit([enc.finish()]);
    const mainSubmitMs = performance.now() - t0;

    if (signal?.aborted || !this.isDeviceUsable()) {
      throw new DOMException("Cuboid fit device invalidated", "AbortError");
    }
    const mapLen = tsSet && tsResolve ? 64 : 48;
    await this.fitReadbackBuf.mapAsync(GPU_MAP_MODE.READ, 0, mapLen);
    let words: Uint32Array;
    let gpuComputeMs: number | null = null;
    try {
      if (signal?.aborted || !this.isDeviceUsable()) {
        throw new DOMException("Cuboid fit device invalidated", "AbortError");
      }
      const mapped = this.fitReadbackBuf.getMappedRange(0, mapLen);
      words = new Uint32Array(mapped, 0, 12).slice();
      if (mapLen === 64) {
        const ts64 = new BigUint64Array(mapped, 48, 2);
        if (ts64[1] >= ts64[0]) {
          gpuComputeMs = Number(ts64[1] - ts64[0]) / 1_000_000;
        }
      }
    } finally {
      if (!this.invalidated && this.fitReadbackBuf.mapState !== "unmapped") {
        this.fitReadbackBuf.unmap();
      }
    }

    const count1 = words[0];
    let resultPsr: Psr = {
      center: psr.center,
      size: psr.size,
      rotation: psr.rotation,
    };

    if (mode === "bottom") {
      if (count1 > 0) {
        const zMin = sortableUintToFloat(words[7]);
        resultPsr = {
          center: [psr.center[0], psr.center[1], zMin + psr.size[2] * 0.5],
          size: psr.size,
          rotation: psr.rotation,
        };
      }
    } else if (mode === "size") {
      if (count1 >= 3) {
        const minLx = sortableUintToFloat(words[1]);
        const maxLx = sortableUintToFloat(words[2]);
        const minLy = sortableUintToFloat(words[3]);
        const maxLy = sortableUintToFloat(words[4]);
        const minLz = sortableUintToFloat(words[5]);
        const maxLz = sortableUintToFloat(words[6]);
        const offset = new THREE.Vector3(
          (minLx + maxLx) * 0.5,
          (minLy + maxLy) * 0.5,
          (minLz + maxLz) * 0.5,
        ).applyQuaternion(boxTf.q);
        resultPsr = {
          center: [psr.center[0] + offset.x, psr.center[1] + offset.y, psr.center[2] + offset.z],
          size: [
            Math.max(MIN_SIZE, maxLx - minLx + 2 * padding),
            Math.max(MIN_SIZE, maxLy - minLy + 2 * padding),
            Math.max(MIN_SIZE, maxLz - minLz + 2 * padding),
          ],
          rotation: psr.rotation,
        };
      }
    } else {
      if (count1 >= 3) {
        const minLx = sortableUintToFloat(words[1]);
        const maxLx = sortableUintToFloat(words[2]);
        const minLy = sortableUintToFloat(words[3]);
        const maxLy = sortableUintToFloat(words[4]);
        const minLz = sortableUintToFloat(words[5]);
        const maxLz = sortableUintToFloat(words[6]);
        const offset = new THREE.Vector3(
          (minLx + maxLx) * 0.5,
          (minLy + maxLy) * 0.5,
          (minLz + maxLz) * 0.5,
        ).applyQuaternion(boxTf.q);
        const fittedSize: readonly [number, number, number] = [
          Math.max(MIN_SIZE, maxLx - minLx + 2 * padding),
          Math.max(MIN_SIZE, maxLy - minLy + 2 * padding),
          Math.max(MIN_SIZE, maxLz - minLz + 2 * padding),
        ];
        const fittedCx = psr.center[0] + offset.x;
        const fittedCy = psr.center[1] + offset.y;
        const count2 = words[8];
        const fittedCz =
          count2 > 0
            ? sortableUintToFloat(words[9]) + fittedSize[2] * 0.5
            : psr.center[2] + offset.z;
        resultPsr = {
          center: [fittedCx, fittedCy, fittedCz],
          size: fittedSize,
          rotation: psr.rotation,
        };
      } else if (count1 > 0) {
        const zMin = sortableUintToFloat(words[7]);
        resultPsr = {
          center: [psr.center[0], psr.center[1], zMin + psr.size[2] * 0.5],
          size: psr.size,
          rotation: psr.rotation,
        };
      }
    }

    const latencyMs = performance.now() - t0;
    this.runtime.recordCuboidFitTelemetry(gpuComputeMs ?? latencyMs);
    return {
      psr: resultPsr,
      interiorPointCount: count1,
      latencyMs,
      mainSubmitMs,
      gpuComputeMs,
      backend: "webgpu",
    };
  }

  private ensureBrushOutputCapacity(pointCount: number): number {
    const targetCap = Math.min(
      MAX_BRUSH_GPU_OUTPUT_INDICES,
      Math.max(16_384, Math.min(pointCount, 262_144)),
    );
    if (this.brushOutBuf && this.brushReadbackBuf && this.brushOutCapacity >= targetCap) {
      return this.brushOutCapacity;
    }
    this.brushOutBuf?.destroy();
    this.brushReadbackBuf?.destroy();
    const { device } = this.session;
    const byteSize = targetCap * 4;
    this.brushOutBuf = device.createBuffer({
      label: "brush-3d-out-indices",
      size: byteSize,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_SRC,
    });
    this.brushReadbackBuf = device.createBuffer({
      label: "brush-3d-readback-indices",
      size: byteSize,
      usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.brushOutCapacity = targetCap;
    return targetCap;
  }

  async selectPointMaskInScreenDisc(
    positions: Float32Array,
    query: Brush3dComputeQuery,
    sourceKey = "",
    signal?: AbortSignal,
  ): Promise<Brush3dComputeResult> {
    if (signal?.aborted || !this.isDeviceUsable()) {
      throw new DOMException("Brush 3D compute device invalidated", "AbortError");
    }
    return this.enqueueOp(() => {
      signal?.throwIfAborted();
      return this.selectPointMaskInScreenDiscSerial(positions, query, sourceKey, signal);
    });
  }

  private async selectPointMaskInScreenDiscSerial(
    positions: Float32Array,
    query: Brush3dComputeQuery,
    sourceKey = "",
    signal?: AbortSignal,
  ): Promise<Brush3dComputeResult> {
    if (signal?.aborted || !this.isDeviceUsable()) {
      throw new DOMException("Brush 3D compute device invalidated", "AbortError");
    }
    if (!this.ensureActivePositions(sourceKey, positions) || this.positionBinding.kind === "none") {
      return selectPointMaskInScreenDiscCpu(positions, query);
    }

    const activePointCount = this.positionBinding.pointCount;
    const activePositionsBuf = this.positionBinding.buffer;
    const t0 = performance.now();
    const { device, root } = this.session;
    const maxOut = this.ensureBrushOutputCapacity(activePointCount);

    device.queue.writeBuffer(this.brushCounterBuf, 0, new Uint32Array([0, 0, 0, 0]));

    const { filter, viewProjMatrix: vp } = query;
    const aoiActive = Boolean(
      filter.aoiBox && filter.aoiBox.active && filter.aoiBox.hideSurroundings,
    );
    const depthActive = Boolean(filter.depthGate?.enabled);
    const flags =
      (filter.hideGround ? 1 : 0) |
      (filter.zSliceEnabled ? 2 : 0) |
      (aoiActive ? 4 : 0) |
      (depthActive ? 8 : 0);

    const zLo = Math.min(filter.zMin, filter.zMax);
    const zHi = Math.max(filter.zMin, filter.zMax);
    const dMin = depthActive
      ? Math.min(filter.depthGate!.minDepthM, filter.depthGate!.maxDepthM)
      : 0;
    const dMax = depthActive
      ? Math.max(filter.depthGate!.minDepthM, filter.depthGate!.maxDepthM)
      : 1e9;
    const invRx = query.discRadiusNdc[0] > 1e-6 ? 1 / query.discRadiusNdc[0] : 0;
    const invRy = query.discRadiusNdc[1] > 1e-6 ? 1 / query.discRadiusNdc[1] : 0;

    const totalWg = Math.max(1, Math.ceil(activePointCount / 256));
    const wgCols = Math.min(32768, totalWg);
    const wgRows = Math.ceil(totalWg / wgCols);

    this.brushUniform.write({
      camPos: d.vec3f(query.cameraPosition[0], query.cameraPosition[1], query.cameraPosition[2]),
      pointCount: activePointCount,
      aoiCenter: filter.aoiBox
        ? d.vec3f(filter.aoiBox.center[0], filter.aoiBox.center[1], filter.aoiBox.center[2])
        : d.vec3f(0, 0, 0),
      pointIndexStride: Math.max(1, Math.floor(query.pointIndexStride)),
      aoiHalf: filter.aoiBox
        ? d.vec3f(
            Math.max(0.5, filter.aoiBox.size[0] * 0.5),
            Math.max(0.5, filter.aoiBox.size[1] * 0.5),
            Math.max(0.5, filter.aoiBox.size[2] * 0.5),
          )
        : d.vec3f(1e9, 1e9, 1e9),
      flags,
      zFilters: d.vec4f(filter.groundFloorZ, zLo, zHi, 0),
      depthBounds: d.vec2f(dMin, dMax),
      discCenterNdc: d.vec2f(query.discCenterNdc[0], query.discCenterNdc[1]),
      discInvRadiusNdc: d.vec2f(invRx, invRy),
      maxOutIndices: maxOut,
      workgroupCols: wgCols,
      vpCol0: d.vec4f(vp[0], vp[1], vp[2], vp[3]),
      vpCol1: d.vec4f(vp[4], vp[5], vp[6], vp[7]),
      vpCol2: d.vec4f(vp[8], vp[9], vp[10], vp[11]),
      vpCol3: d.vec4f(vp[12], vp[13], vp[14], vp[15]),
    });

    const bg = device.createBindGroup({
      layout: this.brushBgl,
      entries: [
        { binding: 0, resource: { buffer: root.unwrap(this.brushUniform.buffer) } },
        { binding: 1, resource: { buffer: activePositionsBuf } },
        { binding: 2, resource: { buffer: this.brushCounterBuf } },
        { binding: 3, resource: { buffer: this.brushOutBuf! } },
      ],
    });

    const enc = device.createCommandEncoder({ label: "brush-3d-mask-encoder" });
    const pass = enc.beginComputePass();
    pass.setPipeline(this.brushPipeline);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(wgCols, wgRows, 1);
    pass.end();

    enc.copyBufferToBuffer(this.brushCounterBuf, 0, this.brushCounterReadbackBuf, 0, 16);
    enc.copyBufferToBuffer(this.brushOutBuf!, 0, this.brushReadbackBuf!, 0, maxOut * 4);
    if (signal?.aborted || !this.isDeviceUsable()) {
      throw new DOMException("Brush 3D compute device invalidated", "AbortError");
    }
    device.queue.submit([enc.finish()]);

    if (signal?.aborted || !this.isDeviceUsable()) {
      throw new DOMException("Brush 3D compute device invalidated", "AbortError");
    }

    const readback = this.brushReadbackBuf!;
    const pointIndices: number[] = [];
    try {
      await Promise.all([
        this.brushCounterReadbackBuf.mapAsync(GPU_MAP_MODE.READ, 0, 16),
        readback.mapAsync(GPU_MAP_MODE.READ, 0, maxOut * 4),
      ]);
      if (signal?.aborted || !this.isDeviceUsable()) {
        throw new DOMException("Brush 3D compute device invalidated", "AbortError");
      }
      const count = new Uint32Array(this.brushCounterReadbackBuf.getMappedRange(0, 16))[0];
      if (count > maxOut) return selectPointMaskInScreenDiscCpu(positions, query);
      if (count > 0) {
        const raw = new Uint32Array(readback.getMappedRange(0, count * 4));
        for (const index of raw) pointIndices.push(index);
        pointIndices.sort((a, b) => a - b);
      }
    } finally {
      if (!this.invalidated) {
        if (this.brushCounterReadbackBuf.mapState !== "unmapped")
          this.brushCounterReadbackBuf.unmap();
        if (readback.mapState !== "unmapped") readback.unmap();
      }
    }

    return {
      pointIndices,
      latencyMs: performance.now() - t0,
      backend: "webgpu",
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ownedPositionsBuf?.destroy();
    this.ownedPositionsBuf = null;
    this.ownedPositionsCapacityPoints = 0;
    this.standalonePackChunk = null;
    this.boundSharedOwner = null;
    this.positionBinding = { kind: "none" };
    this.chunkBoundsBuf?.destroy();
    this.chunkBoundsBuf = null;
    this.fitBindGroup = null;
    this.fitBindGroupPositionsBuf = null;
    this.chunkCapacityCount = 0;
    this.fitUniform.buffer.destroy();
    this.brushUniform.buffer.destroy();
    this.fitAtomicsBuf.destroy();
    this.fitReadbackBuf.destroy();
    this.derivedBoxBuf.destroy();
    this.timestampQuerySet?.destroy();
    this.timestampResolveBuf?.destroy();
    this.brushCounterBuf.destroy();
    this.brushCounterReadbackBuf.destroy();
    this.brushOutBuf?.destroy();
    this.brushReadbackBuf?.destroy();
    this.brushOutBuf = null;
    this.brushReadbackBuf = null;
    this.brushOutCapacity = 0;
  }
}

export function selectPointMaskInScreenDiscCpu(
  positions: Float32Array,
  query: Brush3dComputeQuery,
): Brush3dComputeResult {
  const t0 = performance.now();
  const n = Math.floor(positions.length / 3);
  const { filter, viewProjMatrix: vp } = query;
  const aoi = filter.aoiBox;
  const aoiActive = Boolean(aoi && aoi.active && aoi.hideSurroundings);
  const aoiHx = aoi ? Math.max(0.5, aoi.size[0] * 0.5) : 0;
  const aoiHy = aoi ? Math.max(0.5, aoi.size[1] * 0.5) : 0;
  const aoiHz = aoi ? Math.max(0.5, aoi.size[2] * 0.5) : 0;
  const zLo = Math.min(filter.zMin, filter.zMax);
  const zHi = Math.max(filter.zMin, filter.zMax);
  const depthActive = Boolean(filter.depthGate?.enabled);
  const dMin = depthActive ? Math.min(filter.depthGate!.minDepthM, filter.depthGate!.maxDepthM) : 0;
  const dMax = depthActive
    ? Math.max(filter.depthGate!.minDepthM, filter.depthGate!.maxDepthM)
    : Infinity;
  const [camX, camY, camZ] = query.cameraPosition;
  const [cx, cy] = query.discCenterNdc;
  const invRx = query.discRadiusNdc[0] > 1e-6 ? 1 / query.discRadiusNdc[0] : 0;
  const invRy = query.discRadiusNdc[1] > 1e-6 ? 1 / query.discRadiusNdc[1] : 0;
  const stride = Math.max(1, Math.floor(query.pointIndexStride));

  const pointIndices: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const i3 = i * 3;
    const px = positions[i3];
    const py = positions[i3 + 1];
    const pz = positions[i3 + 2];
    if (filter.hideGround && pz < filter.groundFloorZ) continue;
    if (filter.zSliceEnabled && (pz < zLo || pz > zHi)) continue;
    if (
      aoiActive &&
      aoi &&
      (Math.abs(px - aoi.center[0]) > aoiHx ||
        Math.abs(py - aoi.center[1]) > aoiHy ||
        Math.abs(pz - aoi.center[2]) > aoiHz)
    ) {
      continue;
    }
    if (depthActive) {
      const dist = Math.hypot(px - camX, py - camY, pz - camZ);
      if (dist < dMin || dist > dMax) continue;
    }
    const w = vp[3] * px + vp[7] * py + vp[11] * pz + vp[15];
    if (w <= 0) continue;
    const invW = 1 / w;
    const ndcX = (vp[0] * px + vp[4] * py + vp[8] * pz + vp[12]) * invW;
    const ndcY = (vp[1] * px + vp[5] * py + vp[9] * pz + vp[13]) * invW;
    const dx = (ndcX - cx) * invRx;
    const dy = (ndcY - cy) * invRy;
    if (dx * dx + dy * dy <= 1) {
      pointIndices.push(i * stride);
    }
  }

  return {
    pointIndices,
    latencyMs: performance.now() - t0,
    backend: "cpu",
  };
}
