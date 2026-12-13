import { memo, useEffect, useMemo, useRef } from "react";
import type Konva from "konva";
import { Layer, Shape } from "react-konva";
import type { SensorCalibration } from "@/types";
import { BOX_FRONT_FACE_DIAGONALS, BOX_FRONT_FACE_EDGES, psrToCorners } from "./geometry/box3d";
import { BOX_EDGES, projectPoints } from "./geometry/projection";
import type { LiveDraftPsr, LiveDraftPsrStore } from "./liveDraftPsrStore";
import type { SceneBox } from "./PointCloudScene";

export type ProjectedSegment = readonly [number, number, number, number];

export interface ProjectedBoxWireframe {
  id: string;
  color: string;
  highlighted: boolean;
  edges: ProjectedSegment[];
  frontFaceEdges: ProjectedSegment[];
  frontFaceDiagonals: ProjectedSegment[];
  labelAnchor: { x: number; y: number; text: string } | null;
}

export interface ProjectedPointPixel {
  u: number;
  v: number;
  depth: number;
}

export function projectSingleBoxToCameraPixels(
  box: SceneBox,
  calibration: SensorCalibration,
  highlighted: boolean,
): ProjectedBoxWireframe | null {
  const corners = psrToCorners(box.center, box.size, box.rotation);
  const result = projectPoints(corners, calibration);
  const visibleCorners: [number, number][] = [];
  for (let i = 0; i < result.pixels.length; i += 1) {
    const [u, v] = result.pixels[i];
    if (result.visible[i] && Number.isFinite(u) && Number.isFinite(v)) {
      visibleCorners.push([u, v]);
    }
  }
  if (visibleCorners.length === 0) return null;

  const collectSegments = (pairs: ReadonlyArray<readonly [number, number]>): ProjectedSegment[] => {
    const segments: ProjectedSegment[] = [];
    for (const [a, b] of pairs) {
      if (!result.visible[a] || !result.visible[b]) continue;
      const [u0, v0] = result.pixels[a];
      const [u1, v1] = result.pixels[b];
      if (
        !Number.isFinite(u0) ||
        !Number.isFinite(v0) ||
        !Number.isFinite(u1) ||
        !Number.isFinite(v1)
      ) {
        continue;
      }
      segments.push([u0, v0, u1, v1]);
    }
    return segments;
  };

  const edges = collectSegments(BOX_EDGES);
  if (edges.length === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  for (const [u, v] of visibleCorners) {
    if (u < minX) minX = u;
    if (v < minY) minY = v;
  }

  return {
    id: box.id,
    color: box.color || "#38bdf8",
    highlighted,
    edges,
    frontFaceEdges: collectSegments(BOX_FRONT_FACE_EDGES),
    frontFaceDiagonals: collectSegments(BOX_FRONT_FACE_DIAGONALS),
    labelAnchor:
      Number.isFinite(minX) && Number.isFinite(minY)
        ? { x: minX, y: minY, text: box.label || box.id }
        : null,
  };
}

export function projectBoxesToCameraPixels(
  boxes: readonly SceneBox[],
  calibration: SensorCalibration,
  highlightedIds: ReadonlySet<string>,
): ProjectedBoxWireframe[] {
  const projected: ProjectedBoxWireframe[] = [];
  for (const box of boxes) {
    const wf = projectSingleBoxToCameraPixels(box, calibration, highlightedIds.has(box.id));
    if (wf) projected.push(wf);
  }
  return projected;
}

export function resolveLiveProjectedWireframes(
  baseWireframes: readonly ProjectedBoxWireframe[],
  liveDraft: LiveDraftPsr | null,
  boxById: ReadonlyMap<string, SceneBox>,
  calibration: SensorCalibration,
  highlightedIds: ReadonlySet<string>,
): readonly ProjectedBoxWireframe[] {
  if (!liveDraft) return baseWireframes;
  const baseBox = boxById.get(liveDraft.id);
  if (!baseBox) return baseWireframes;
  const liveBox: SceneBox = {
    ...baseBox,
    center: [liveDraft.psr.center[0], liveDraft.psr.center[1], liveDraft.psr.center[2]],
    size: [
      Math.abs(liveDraft.psr.size[0]),
      Math.abs(liveDraft.psr.size[1]),
      Math.abs(liveDraft.psr.size[2]),
    ],
    rotation: [liveDraft.psr.rotation[0], liveDraft.psr.rotation[1], liveDraft.psr.rotation[2]],
  };
  const liveWf = projectSingleBoxToCameraPixels(
    liveBox,
    calibration,
    highlightedIds.has(liveDraft.id),
  );
  const next: ProjectedBoxWireframe[] = [];
  let replaced = false;
  for (const wf of baseWireframes) {
    if (wf.id === liveDraft.id) {
      if (liveWf) next.push(liveWf);
      replaced = true;
    } else {
      next.push(wf);
    }
  }
  if (!replaced && liveWf) {
    next.push(liveWf);
  }
  return next;
}

export function projectPointCloudToCameraPixels(
  positions: Float32Array,
  calibration: SensorCalibration,
  pointDensity: number,
  imageWidth: number,
  imageHeight: number,
  maxPoints = 10_000,
): ProjectedPointPixel[] {
  if (pointDensity <= 0 || positions.length < 3 || imageWidth <= 0 || imageHeight <= 0) {
    return [];
  }
  const totalPts = Math.floor(positions.length / 3);
  const densityFactor = Math.min(1, Math.max(0.05, pointDensity / 100));
  const desiredPts = Math.min(maxPoints, Math.max(1, Math.round(totalPts * densityFactor)));
  const step = Math.max(1, Math.floor(totalPts / desiredPts));
  const { extrinsic, intrinsic, rect } = calibration;
  const e0 = extrinsic[0],
    e1 = extrinsic[1],
    e2 = extrinsic[2],
    e3 = extrinsic[3],
    e4 = extrinsic[4],
    e5 = extrinsic[5],
    e6 = extrinsic[6],
    e7 = extrinsic[7],
    e8 = extrinsic[8],
    e9 = extrinsic[9],
    e10 = extrinsic[10],
    e11 = extrinsic[11];
  const k0 = intrinsic[0],
    k1 = intrinsic[1],
    k2 = intrinsic[2],
    k3 = intrinsic[3],
    k4 = intrinsic[4],
    k5 = intrinsic[5],
    k6 = intrinsic[6],
    k7 = intrinsic[7],
    k8 = intrinsic[8];

  const out: ProjectedPointPixel[] = [];
  for (let i = 0; i < totalPts; i += step) {
    const i3 = i * 3;
    const x = positions[i3];
    const y = positions[i3 + 1];
    const z = positions[i3 + 2];
    let cx = e0 * x + e1 * y + e2 * z + e3;
    let cy = e4 * x + e5 * y + e6 * z + e7;
    let cz = e8 * x + e9 * y + e10 * z + e11;
    if (rect) {
      const rx = rect[0] * cx + rect[1] * cy + rect[2] * cz + rect[3];
      const ry = rect[4] * cx + rect[5] * cy + rect[6] * cz + rect[7];
      const rz = rect[8] * cx + rect[9] * cy + rect[10] * cz + rect[11];
      cx = rx;
      cy = ry;
      cz = rz;
    }
    const w = k6 * cx + k7 * cy + k8 * cz;
    if (w <= 0.2) continue;
    const u = (k0 * cx + k1 * cy + k2 * cz) / w;
    const v = (k3 * cx + k4 * cy + k5 * cz) / w;
    if (!Number.isFinite(u) || !Number.isFinite(v)) continue;
    if (u < 0 || u > imageWidth || v < 0 || v > imageHeight) continue;
    out.push({ u, v, depth: w });
  }
  return out;
}

export interface Camera3DProjectionKonvaLayerProps {
  calibration: SensorCalibration | null | undefined;
  boxes: readonly SceneBox[];
  highlightedIds: ReadonlySet<string>;
  showBoxes: boolean;
  pointPositions: Float32Array | null;
  pointDensity: number;
  imageWidth: number;
  imageHeight: number;
  scale: number;
  liveDraftPsrStore?: LiveDraftPsrStore | null;
}

export const Camera3DProjectionKonvaLayer = memo(function Camera3DProjectionKonvaLayer({
  calibration,
  boxes,
  highlightedIds,
  showBoxes,
  pointPositions,
  pointDensity,
  imageWidth,
  imageHeight,
  scale,
  liveDraftPsrStore = null,
}: Camera3DProjectionKonvaLayerProps) {
  const layerRef = useRef<Konva.Layer | null>(null);
  const liveDraftRef = useRef<LiveDraftPsr | null>(liveDraftPsrStore?.get() ?? null);

  const boxById = useMemo(() => {
    const map = new Map<string, SceneBox>();
    for (const box of boxes) map.set(box.id, box);
    return map;
  }, [boxes]);

  const wireframes = useMemo(() => {
    if (!calibration || !showBoxes || boxes.length === 0) return [];
    return projectBoxesToCameraPixels(boxes, calibration, highlightedIds);
  }, [boxes, calibration, highlightedIds, showBoxes]);

  const projectedPoints = useMemo(() => {
    if (!calibration || !pointPositions || pointDensity <= 0) return [];
    return projectPointCloudToCameraPixels(
      pointPositions,
      calibration,
      pointDensity,
      imageWidth,
      imageHeight,
    );
  }, [calibration, imageHeight, imageWidth, pointDensity, pointPositions]);

  useEffect(() => {
    if (!liveDraftPsrStore) {
      liveDraftRef.current = null;
      return;
    }
    liveDraftRef.current = liveDraftPsrStore.get();
    return liveDraftPsrStore.subscribe(() => {
      liveDraftRef.current = liveDraftPsrStore.get();
      layerRef.current?.batchDraw();
    });
  }, [liveDraftPsrStore]);

  const canRenderBoxes = showBoxes && boxes.length > 0;
  if (
    !calibration ||
    (!canRenderBoxes && projectedPoints.length === 0) ||
    (!liveDraftPsrStore && wireframes.length === 0 && projectedPoints.length === 0)
  ) {
    return null;
  }

  const invScale = 1 / Math.max(scale, 0.05);

  return (
    <Layer ref={layerRef} name="camera-3d-projection" listening={false}>
      <Shape
        listening={false}
        perfectDrawEnabled={false}
        sceneFunc={(ctx) => {
          const raw = ctx._context;
          if (projectedPoints.length > 0) {
            const dotSize = Math.max(1.5, 2.2 * invScale);
            const halfDot = dotSize / 2;
            for (const pt of projectedPoints) {
              const t = Math.min(1, pt.depth / 50);
              raw.fillStyle = `hsl(${220 * (1 - t)}, 90%, 56%)`;
              raw.fillRect(pt.u - halfDot, pt.v - halfDot, dotSize, dotSize);
            }
          }

          const effectiveWireframes = canRenderBoxes
            ? resolveLiveProjectedWireframes(
                wireframes,
                liveDraftRef.current,
                boxById,
                calibration,
                highlightedIds,
              )
            : wireframes;

          if (effectiveWireframes.length > 0) {
            const dashOn = 6 * invScale;
            const dashOff = 4 * invScale;
            for (const wf of effectiveWireframes) {
              raw.save();
              raw.strokeStyle = wf.color;
              raw.globalAlpha = wf.highlighted ? 0.95 : 0.72;
              raw.lineWidth = (wf.highlighted ? 2.2 : 1.5) * invScale;
              raw.setLineDash([dashOn, dashOff]);
              raw.beginPath();
              for (const [x0, y0, x1, y1] of wf.edges) {
                raw.moveTo(x0, y0);
                raw.lineTo(x1, y1);
              }
              raw.stroke();

              if (wf.frontFaceEdges.length > 0) {
                raw.setLineDash([]);
                raw.lineWidth = (wf.highlighted ? 2.8 : 2) * invScale;
                raw.beginPath();
                for (const [x0, y0, x1, y1] of wf.frontFaceEdges) {
                  raw.moveTo(x0, y0);
                  raw.lineTo(x1, y1);
                }
                raw.stroke();
              }

              if (wf.frontFaceDiagonals.length > 0) {
                raw.globalAlpha = wf.highlighted ? 0.65 : 0.4;
                raw.lineWidth = 1 * invScale;
                raw.setLineDash([3 * invScale, 3 * invScale]);
                raw.beginPath();
                for (const [x0, y0, x1, y1] of wf.frontFaceDiagonals) {
                  raw.moveTo(x0, y0);
                  raw.lineTo(x1, y1);
                }
                raw.stroke();
              }

              if (wf.labelAnchor) {
                const fontSize = Math.max(9, 11 * invScale);
                raw.setLineDash([]);
                raw.globalAlpha = 0.92;
                raw.font = `500 ${fontSize}px sans-serif`;
                const text = wf.labelAnchor.text;
                const padX = 4 * invScale;
                const padY = 2 * invScale;
                const metrics = raw.measureText(text);
                const boxW = metrics.width + padX * 2;
                const boxH = fontSize + padY * 2;
                const bx = wf.labelAnchor.x;
                const by = Math.max(0, wf.labelAnchor.y - boxH - 2 * invScale);
                raw.fillStyle = "rgba(15, 23, 42, 0.72)";
                raw.fillRect(bx, by, boxW, boxH);
                raw.fillStyle = wf.color;
                raw.fillText(text, bx + padX, by + padY + fontSize * 0.82);
              }
              raw.restore();
            }
          }
        }}
      />
    </Layer>
  );
});
