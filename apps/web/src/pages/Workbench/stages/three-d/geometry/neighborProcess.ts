import * as THREE from "three";

import { cullPointsInBoxes } from "./cullDynamicPoints";
import {
  alignNeighborPointsPerObject,
  type AlignNeighborBox,
  type AlignPsr,
} from "./perObjectAlign";

export interface NeighborProcessFrameInput {
  positions: Float32Array;
  matrixElements: readonly number[];
  dir: "past" | "future";
  distance: number;
  neighborBoxes: readonly AlignNeighborBox[];
}

export interface NeighborProcessBoxInput {
  center: [number, number, number];
  size: [number, number, number];
  rotation: [number, number, number];
}

export interface NeighborProcessRequest {
  mode: "cull" | "align";
  frames: NeighborProcessFrameInput[];
  boxes: NeighborProcessBoxInput[];
  currentBoxesByTrack: ReadonlyArray<readonly [string, AlignPsr]>;
}

export interface NeighborProcessFrameOutput {
  positions: Float32Array;
  useIdentityMatrix: boolean;
  matrixElements: number[];
  dir: "past" | "future";
  distance: number;
}

export interface NeighborProcessResult {
  frames: NeighborProcessFrameOutput[];
  culledTotal: number;
  movedTotal: number;
}

export function processNeighborFramesSync(request: NeighborProcessRequest): NeighborProcessResult {
  const { mode, frames, boxes, currentBoxesByTrack } = request;
  const trackMap = mode === "align" ? new Map(currentBoxesByTrack) : null;
  let culledTotal = 0;
  let movedTotal = 0;
  const out: NeighborProcessFrameOutput[] = [];

  for (const frame of frames) {
    const matrix = new THREE.Matrix4().fromArray(frame.matrixElements);
    if (mode === "align" && trackMap && trackMap.size > 0) {
      const res = alignNeighborPointsPerObject(
        frame.positions,
        matrix,
        frame.neighborBoxes as AlignNeighborBox[],
        trackMap,
      );
      movedTotal += res.movedCount;
      out.push({
        positions: res.aligned,
        useIdentityMatrix: true,
        matrixElements: [...frame.matrixElements],
        dir: frame.dir,
        distance: frame.distance,
      });
      continue;
    }
    if (mode === "cull" && boxes.length > 0) {
      const res = cullPointsInBoxes(frame.positions, matrix, boxes);
      culledTotal += res.culledCount;
      out.push({
        positions: res.kept,
        useIdentityMatrix: false,
        matrixElements: [...frame.matrixElements],
        dir: frame.dir,
        distance: frame.distance,
      });
      continue;
    }
    out.push({
      positions: frame.positions,
      useIdentityMatrix: false,
      matrixElements: [...frame.matrixElements],
      dir: frame.dir,
      distance: frame.distance,
    });
  }

  return { frames: out, culledTotal, movedTotal };
}
