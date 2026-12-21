import type { VideoPoint, VideoStageGeom } from "./videoStageTypes";
import type { VideoMaskRenderRecord } from "./videoMaskFrames";
import type { Keypoint, RotatedBboxGeometry, VideoRotatedBboxGeometry } from "@/types";
import type { AiBox } from "../state/transforms";
import type { PolygonRing } from "./shared/geometry/evenOddFill";
import type { VideoPixelSize } from "./videoKonvaCoordinates";
import { pickTopRasterMaskAt } from "./shared/rasterMaskRender";

export type VideoPickOptions = {
  padding?: number;
  size?: VideoPixelSize;
  scale?: number;
};

type Point2 = readonly [number, number];

function containsPoint(geom: VideoStageGeom, point: VideoPoint, padding: number) {
  return (
    point.x >= geom.x - padding &&
    point.x <= geom.x + geom.w + padding &&
    point.y >= geom.y - padding &&
    point.y <= geom.y + geom.h + padding
  );
}

function containsRotatedBbox(
  geom: Pick<VideoRotatedBboxGeometry | RotatedBboxGeometry, "cx" | "cy" | "w" | "h" | "angle">,
  point: VideoPoint,
  padding: number,
  size: VideoPixelSize,
) {
  const rad = (geom.angle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = (point.x - geom.cx) * size.w;
  const dy = (point.y - geom.cy) * size.h;
  const localX = dx * cos + dy * sin;
  const localY = -dx * sin + dy * cos;
  return (
    Math.abs(localX) <= (geom.w * size.w) / 2 + padding * size.w &&
    Math.abs(localY) <= (geom.h * size.h) / 2 + padding * size.h
  );
}

function containsKeypoint(
  points: readonly Keypoint[],
  point: VideoPoint,
  padding: number,
  size?: VideoPixelSize,
) {
  const px = size ? point.x * size.w : point.x;
  const py = size ? point.y * size.h : point.y;
  const radius = size ? Math.max(6, padding * Math.min(size.w, size.h)) : Math.max(0.008, padding);
  return points.some((item) => {
    if (item.v === 0) return false;
    const x = size ? item.x * size.w : item.x;
    const y = size ? item.y * size.h : item.y;
    return Math.hypot(px - x, py - y) <= radius;
  });
}

function pointInRingEvenOdd(px: number, py: number, ring: readonly Point2[]): boolean {
  let inside = false;
  const n = ring.length;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function pointInPolygonRingsEvenOdd(
  px: number,
  py: number,
  rings: readonly PolygonRing[],
): boolean {
  let parity = false;
  for (const ring of rings) {
    if (ring.points.length >= 3 && pointInRingEvenOdd(px, py, ring.points)) {
      parity = !parity;
    }
    if (ring.holes) {
      for (const hole of ring.holes) {
        if (hole.length >= 3 && pointInRingEvenOdd(px, py, hole)) {
          parity = !parity;
        }
      }
    }
  }
  return parity;
}

function distanceToSegmentSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const len2 = vx * vx + vy * vy;
  if (len2 <= 1e-12) return wx * wx + wy * wy;
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / len2));
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return dx * dx + dy * dy;
}

function nearSegments(
  ring: readonly Point2[],
  point: VideoPoint,
  closed: boolean,
  threshold: number,
  scaleX: number,
  scaleY: number,
): boolean {
  const count = closed ? ring.length : ring.length - 1;
  if (count <= 0) return false;
  const px = point.x * scaleX;
  const py = point.y * scaleY;
  const thresholdSq = threshold * threshold;
  for (let i = 0; i < count; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    if (
      distanceToSegmentSq(px, py, a[0] * scaleX, a[1] * scaleY, b[0] * scaleX, b[1] * scaleY) <=
      thresholdSq
    ) {
      return true;
    }
  }
  return false;
}

function containsPolyline(
  points: readonly Point2[],
  point: VideoPoint,
  padding: number,
  size?: VideoPixelSize,
  scale?: number,
): boolean {
  if (points.length < 2) return false;
  if (size) {
    const s = Math.max(scale ?? 1, 1e-3);
    const scaleX = size.w * s;
    const scaleY = size.h * s;
    const threshold = Math.max(5, padding * Math.min(scaleX, scaleY));
    return nearSegments(points, point, false, threshold, scaleX, scaleY);
  }
  return nearSegments(points, point, false, Math.max(0.008, padding), 1, 1);
}

function containsPolygonRings(
  rings: readonly PolygonRing[],
  point: VideoPoint,
  padding: number,
  size?: VideoPixelSize,
  scale?: number,
): boolean {
  if (pointInPolygonRingsEvenOdd(point.x, point.y, rings)) return true;
  let scaleX = 1;
  let scaleY = 1;
  let threshold = padding;
  if (size) {
    const s = Math.max(scale ?? 1, 1e-3);
    scaleX = size.w * s;
    scaleY = size.h * s;
    threshold = Math.max(2, padding * Math.min(scaleX, scaleY));
  }
  if (threshold <= 0) return false;
  for (const ring of rings) {
    if (
      ring.points.length >= 2 &&
      nearSegments(ring.points, point, true, threshold, scaleX, scaleY)
    ) {
      return true;
    }
    if (ring.holes) {
      for (const hole of ring.holes) {
        if (hole.length >= 2 && nearSegments(hole, point, true, threshold, scaleX, scaleY)) {
          return true;
        }
      }
    }
  }
  return false;
}

export function pickTopVideoEntryAt<
  T extends {
    geom: VideoStageGeom;
    points?: readonly Point2[];
    holes?: readonly (readonly Point2[])[];
    open?: boolean;
    rotatedBbox?: VideoRotatedBboxGeometry;
    keypoints?: Keypoint[];
  },
>(entries: readonly T[], point: VideoPoint, options: VideoPickOptions = {}): T | null {
  const padding = options.padding ?? 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (
      entry.rotatedBbox &&
      options.size &&
      containsRotatedBbox(entry.rotatedBbox, point, padding, options.size)
    )
      return entry;
    if (entry.rotatedBbox) continue;
    if (entry.keypoints && containsKeypoint(entry.keypoints, point, padding, options.size))
      return entry;
    if (entry.keypoints) continue;
    if (entry.points && entry.points.length >= (entry.open ? 2 : 3)) {
      const hit = entry.open
        ? containsPolyline(entry.points, point, padding, options.size, options.scale)
        : containsPolygonRings(
            [{ points: entry.points, holes: entry.holes }],
            point,
            padding,
            options.size,
            options.scale,
          );
      if (hit) return entry;
      continue;
    }
    if (containsPoint(entry.geom, point, padding)) return entry;
  }
  return null;
}

export function pickTopAiBoxAt(
  boxes: readonly AiBox[],
  point: VideoPoint,
  options: VideoPickOptions = {},
): AiBox | null {
  const padding = options.padding ?? 0;
  for (let i = boxes.length - 1; i >= 0; i--) {
    const box = boxes[i];
    if (box.geometry?.type === "video_track_mask") continue;
    if (box.geometry?.type === "rotated_bbox") {
      if (options.size && containsRotatedBbox(box.geometry, point, padding, options.size)) {
        return box;
      }
      continue;
    }
    if (box.polyline && box.polyline.length >= 2) {
      if (containsPolyline(box.polyline, point, padding, options.size, options.scale)) {
        return box;
      }
      continue;
    }
    if (box.multiPolygon && box.multiPolygon.length > 0) {
      if (containsPolygonRings(box.multiPolygon, point, padding, options.size, options.scale)) {
        return box;
      }
      continue;
    }
    if (box.polygon && box.polygon.length >= 3) {
      if (
        containsPolygonRings(
          [{ points: box.polygon, holes: box.holes }],
          point,
          padding,
          options.size,
          options.scale,
        )
      ) {
        return box;
      }
      continue;
    }
    if (containsPoint(box, point, padding)) return box;
  }
  return null;
}

export function pickTopVideoMaskAt(
  records: readonly VideoMaskRenderRecord[],
  point: VideoPoint,
): VideoMaskRenderRecord | null {
  return pickTopRasterMaskAt(records, point, (record) => ({
    sourceWidth: record.width,
    sourceHeight: record.height,
    crop: {
      x: 0,
      y: 0,
      width: record.width,
      height: record.height,
      alpha: record.alpha,
    },
  }));
}
