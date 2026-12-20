import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import type { Annotation, Geometry, Keypoint, RotatedBboxGeometry } from "@/types";
import type { Tool } from "../../state/useWorkbenchState";
import { useWorkbenchFocusLoss } from "../../state/useWorkbenchFocusLoss";
import { isWorkbenchInteractionBlocked } from "../../state/workbenchInteractionGuards";
import type { Viewport } from "../../state/useViewportTransform";
import {
  canTranslateAnnotationGeometry,
  clamp01,
  translateGeometry,
} from "../../state/geometryTranslate";
import { canEditMask } from "../../state/canEditMask";
import type { UseMaskEditorReturn } from "../../state/useMaskEditor";
import { applyResize, applyRotatedResize } from "../ResizeHandles";
import { moveVertex, type Pt } from "../polygonGeom";
import { imageBoxFromDrag, isNormalizedImagePoint } from "../ImageStage.helpers";
import { useRafThrottle } from "../shared/useRafThrottle";
import type { Drag, Geom } from "./imageStageTypes";

function translatePolygon(points: Pt[], dx: number, dy: number): Pt[] {
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const cdx = Math.max(-minX, Math.min(1 - maxX, dx));
  const cdy = Math.max(-minY, Math.min(1 - maxY, dy));
  return points.map(([x, y]) => [x + cdx, y + cdy] as Pt);
}

function rotatedBboxChanged(before: RotatedBboxGeometry, after: RotatedBboxGeometry): boolean {
  return (
    before.cx !== after.cx ||
    before.cy !== after.cy ||
    before.w !== after.w ||
    before.h !== after.h ||
    before.angle !== after.angle
  );
}

export interface UseImageStagePointerDragParams {
  imageIdentity: string;
  readOnly: boolean;
  tool: Tool;
  imgW: number;
  imgH: number;
  setVp: Dispatch<SetStateAction<Viewport>>;
  userBoxes: Annotation[];
  userBoxesRef: MutableRefObject<Annotation[]>;
  primarySelectedBox?: Annotation;
  maskEditor?: UseMaskEditorReturn;
  maskCompareActive: boolean;
  canvasStroke: string;
  toImg: (clientX: number, clientY: number) => { x: number; y: number } | null;
  snapImagePoint: (
    point: { x: number; y: number },
    evt: Pick<MouseEvent, "altKey">,
    excludeId?: string,
  ) => { point: { x: number; y: number }; match: unknown };
  setSnapIndicator: Dispatch<SetStateAction<{ x: number; y: number } | null>>;
  updateMaskCursor: (point: { x: number; y: number } | null) => void;
  onCommitDrawing?: (geo: Geom) => void;
  onCommitRotatedBbox?: (geo: Geom) => void;
  onCommitRotateBbox?: (
    id: string,
    before: RotatedBboxGeometry,
    after: RotatedBboxGeometry,
  ) => void;
  onSamPrompt?: (
    prompt:
      | { kind: "point"; pt: [number, number]; alt: boolean }
      | { kind: "bbox"; bbox: [number, number, number, number] }
      | {
          kind: "scribble";
          points: [number, number][];
          alt: boolean;
          width: number;
        }
      | { kind: "exemplar"; bbox: [number, number, number, number]; alt: boolean },
  ) => void;
  onCommitMove?: (
    id: string,
    before: Geom,
    after: Geom,
    childMoves?: { id: string; before: Geometry; after: Geometry }[],
  ) => void;
  onCommitResize?: (id: string, before: Geom, after: Geom) => void;
  onCommitPolygonGeometry?: (id: string, before: Pt[], after: Pt[]) => void;
  onCommitKeypointGeometry?: (id: string, before: Keypoint[], after: Keypoint[]) => void;
  onCanvasStrokeCommit?: (points: number[], stroke: string) => void;
}

export function useImageStagePointerDrag({
  imageIdentity,
  readOnly,
  tool,
  imgW,
  imgH,
  setVp,
  userBoxes,
  userBoxesRef,
  primarySelectedBox,
  maskEditor,
  maskCompareActive,
  canvasStroke,
  toImg,
  snapImagePoint,
  setSnapIndicator,
  updateMaskCursor,
  onCommitDrawing,
  onCommitRotatedBbox,
  onCommitRotateBbox,
  onSamPrompt,
  onCommitMove,
  onCommitResize,
  onCommitPolygonGeometry,
  onCommitKeypointGeometry,
  onCanvasStrokeCommit,
}: UseImageStagePointerDragParams) {
  const [drag, setDragState] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const setDrag = useCallback((update: SetStateAction<Drag | null>) => {
    const next = typeof update === "function" ? update(dragRef.current) : update;
    dragRef.current = next;
    setDragState(next);
  }, []);
  const { schedule, flush, cancel } = useRafThrottle();
  useWorkbenchFocusLoss(() => {
    if (dragRef.current?.kind !== "pan") return;
    cancel();
    setDrag(null);
  });

  useEffect(() => {
    const cancelDrawing = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isWorkbenchInteractionBlocked(event)) return;
      if (dragRef.current?.kind !== "draw" && dragRef.current?.kind !== "maskSlice") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      dragRef.current = null;
      setDrag(null);
    };
    window.addEventListener("keydown", cancelDrawing, true);
    return () => window.removeEventListener("keydown", cancelDrawing, true);
  }, [setDrag]);

  useLayoutEffect(() => {
    if (dragRef.current?.kind !== "maskSlice") return;
    dragRef.current = null;
    setDrag(null);
  }, [
    imageIdentity,
    primarySelectedBox?.id,
    primarySelectedBox?.version,
    setDrag,
    maskEditor?.buffer,
    maskEditor?.tool,
    tool,
    readOnly,
  ]);

  const dragging = !!drag;
  useEffect(() => {
    if (!dragging) cancel();
  }, [cancel, dragging]);

  const dragOwnerRef = useRef({ imageIdentity, readOnly, tool });
  useLayoutEffect(() => {
    const previous = dragOwnerRef.current;
    if (
      previous.imageIdentity === imageIdentity &&
      previous.readOnly === readOnly &&
      previous.tool === tool
    ) {
      return;
    }
    dragOwnerRef.current = { imageIdentity, readOnly, tool };
    cancel();
    if (dragRef.current?.kind === "maskBrush") maskEditor?.endStroke();
    setDrag(null);
    setSnapIndicator(null);
  }, [cancel, imageIdentity, maskEditor, readOnly, setDrag, setSnapIndicator, tool]);

  useEffect(() => {
    if (!dragging) return;

    const onMove = (e: PointerEvent | MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      if (d.kind === "pan") {
        const dx = e.movementX;
        const dy = e.movementY;
        schedule(() => setVp((cur) => ({ ...cur, tx: cur.tx + dx, ty: cur.ty + dy })));
        return;
      }
      const pt =
        d.kind === "maskSlice"
          ? toImg(Math.floor(e.clientX), Math.floor(e.clientY))
          : toImg(e.clientX, e.clientY);
      if (!pt) return;
      if (d.kind === "maskBrush" || d.kind === "maskLasso") {
        const inImage = isNormalizedImagePoint(pt);
        if (d.kind === "maskBrush") updateMaskCursor(inImage ? pt : null);
        if (!inImage) {
          if (d.kind === "maskBrush") {
            d.lastX = Number.NaN;
            d.lastY = Number.NaN;
          }
          return;
        }
      }
      if (d.kind === "draw") {
        schedule(() =>
          setDrag((cur) => (cur && cur.kind === "draw" ? { ...cur, cx: pt.x, cy: pt.y } : cur)),
        );
      } else if (d.kind === "samProbe") {
        schedule(() =>
          setDrag((cur) => (cur && cur.kind === "samProbe" ? { ...cur, cx: pt.x, cy: pt.y } : cur)),
        );
      } else if (d.kind === "samScribble") {
        const last = d.points[d.points.length - 1];
        const nextPoint: [number, number] = [
          Math.max(0, Math.min(1, pt.x)),
          Math.max(0, Math.min(1, pt.y)),
        ];
        if (last && Math.hypot(nextPoint[0] - last[0], nextPoint[1] - last[1]) >= 0.002) {
          if (d.points.length >= 8192) return;
          const nextDrag: Drag = { ...d, points: [...d.points, nextPoint] };
          dragRef.current = nextDrag;
          schedule(() => {
            const latest = dragRef.current;
            setDrag(latest?.kind === "samScribble" ? latest : null);
          });
        }
      } else if (d.kind === "move") {
        schedule(() =>
          setDrag((cur) => {
            if (!cur || cur.kind !== "move") return cur;
            const dx = pt.x - cur.sx;
            const dy = pt.y - cur.sy;
            return {
              ...cur,
              cur: {
                ...cur.start,
                x: Math.max(0, Math.min(1 - cur.start.w, cur.start.x + dx)),
                y: Math.max(0, Math.min(1 - cur.start.h, cur.start.y + dy)),
              },
            };
          }),
        );
      } else if (d.kind === "resize") {
        const shiftKey = e.shiftKey;
        const altKey = e.altKey;
        schedule(() =>
          setDrag((cur) => {
            if (!cur || cur.kind !== "resize") return cur;
            const next = applyResize(
              { ...cur.start, id: "", cls: "", conf: 1, source: "manual" } as Annotation,
              { x: cur.sx, y: cur.sy },
              pt,
              cur.dir,
              { shiftKey, altKey },
            );
            return { ...cur, cur: next };
          }),
        );
      } else if (d.kind === "moveRotatedBox") {
        schedule(() =>
          setDrag((cur) => {
            if (!cur || cur.kind !== "moveRotatedBox") return cur;
            return {
              ...cur,
              cur: {
                ...cur.start,
                cx: clamp01(cur.start.cx + pt.x - cur.sx),
                cy: clamp01(cur.start.cy + pt.y - cur.sy),
              },
            };
          }),
        );
      } else if (d.kind === "resizeRotatedBox") {
        const shiftKey = e.shiftKey;
        const altKey = e.altKey;
        schedule(() =>
          setDrag((cur) => {
            if (!cur || cur.kind !== "resizeRotatedBox") return cur;
            const next = applyRotatedResize(
              cur.start,
              { x: cur.sx, y: cur.sy },
              pt,
              cur.dir,
              { w: imgW, h: imgH },
              { shiftKey, altKey },
            );
            return { ...cur, cur: next };
          }),
        );
      } else if (d.kind === "polyVertex") {
        const snapped = snapImagePoint(pt, e, d.id);
        setSnapIndicator(snapped.match ? snapped.point : null);
        schedule(() =>
          setDrag((cur) => {
            if (!cur || cur.kind !== "polyVertex") return cur;
            return {
              ...cur,
              cur: moveVertex(cur.cur, cur.vidx, [snapped.point.x, snapped.point.y]),
            };
          }),
        );
      } else if (d.kind === "polyMove") {
        setSnapIndicator(null);
        schedule(() =>
          setDrag((cur) => {
            if (!cur || cur.kind !== "polyMove") return cur;
            return { ...cur, cur: translatePolygon(cur.start, pt.x - cur.sx, pt.y - cur.sy) };
          }),
        );
      } else if (d.kind === "kpNode") {
        const cx = Math.max(0, Math.min(1, pt.x));
        const cy = Math.max(0, Math.min(1, pt.y));
        schedule(() =>
          setDrag((cur) => {
            if (!cur || cur.kind !== "kpNode") return cur;
            const next = cur.cur.map((kp, i) => (i === cur.nidx ? { ...kp, x: cx, y: cy } : kp));
            return { ...cur, cur: next };
          }),
        );
      } else if (d.kind === "canvasStroke") {
        schedule(() =>
          setDrag((cur) => {
            if (!cur || cur.kind !== "canvasStroke") return cur;
            return { ...cur, points: [...cur.points, pt.x, pt.y] };
          }),
        );
      } else if (d.kind === "maskBrush") {
        if (!maskEditor || maskCompareActive) return;
        const phase =
          maskEditor.phase ?? (maskEditor.dirty ? "dirty" : maskEditor.active ? "ready" : "idle");
        if (
          !canEditMask({
            taskReadOnly: readOnly,
            annotationLocked: !!primarySelectedBox?.is_locked,
            trackLocked: false,
            segmentLocked: false,
            editorPhase: phase,
          })
        )
          return;
        const px = pt.x * imgW;
        const py = pt.y * imgH;
        if (!Number.isFinite(d.lastX) || !Number.isFinite(d.lastY)) {
          maskEditor.paintAt(px, py);
          d.lastX = px;
          d.lastY = py;
          return;
        }
        const dx = px - d.lastX;
        const dy = py - d.lastY;
        const dist = Math.hypot(dx, dy);
        const step = Math.max(1, maskEditor.radius / 2);
        const n = Math.max(1, Math.floor(dist / step));
        for (let i = 1; i <= n; i++) {
          const t = i / n;
          maskEditor.paintAt(d.lastX + dx * t, d.lastY + dy * t);
        }
        d.lastX = px;
        d.lastY = py;
      } else if (d.kind === "maskSlice") {
        if (maskCompareActive) return;
        d.end = [Math.max(0, Math.min(1, pt.x)), Math.max(0, Math.min(1, pt.y))];
        setDrag({ ...d });
      } else if (d.kind === "maskLasso") {
        if (maskCompareActive) return;
        const px = pt.x * imgW;
        const py = pt.y * imgH;
        const previous = d.points[d.points.length - 1];
        if (!previous || Math.hypot(px - previous[0], py - previous[1]) >= 1) {
          d.points.push([px, py]);
          setDrag({ ...d, points: [...d.points] });
        }
      } else if (d.kind === "rotateBox") {
        schedule(() =>
          setDrag((cur) => {
            if (!cur || cur.kind !== "rotateBox") return cur;
            const dx = (pt.x - cur.cx) * imgW;
            const dy = (pt.y - cur.cy) * imgH;
            let deg = (Math.atan2(dx, -dy) * 180) / Math.PI;
            deg = ((deg % 360) + 360) % 360;
            return { ...cur, cur: deg };
          }),
        );
      }
    };

    const onUp = (event: PointerEvent | MouseEvent) => {
      flush();
      const d = dragRef.current;
      if (d) {
        if (d.kind === "draw") {
          const end = toImg(event.clientX, event.clientY);
          const { x, y, w, h } = imageBoxFromDrag(end ? { ...d, cx: end.x, cy: end.y } : d);
          if (Math.max(w * imgW, h * imgH) >= 3) {
            if (tool === "rotated-box") onCommitRotatedBbox?.({ x, y, w, h });
            else onCommitDrawing?.({ x, y, w, h });
          }
        } else if (d.kind === "rotateBox") {
          const target = userBoxes.find((bx) => bx.id === d.id);
          const g = target?.geometry;
          if (g && g.type === "rotated_bbox" && d.cur !== d.startAngle) {
            onCommitRotateBbox?.(d.id, g, { ...g, angle: d.cur });
          }
        } else if (d.kind === "samProbe") {
          if (d.mode === "point") {
            onSamPrompt?.({ kind: "point", pt: [d.sx, d.sy], alt: d.alt });
          } else {
            const x1 = Math.min(d.sx, d.cx);
            const y1 = Math.min(d.sy, d.cy);
            const x2 = Math.max(d.sx, d.cx);
            const y2 = Math.max(d.sy, d.cy);
            if (x2 - x1 > 0.005 && y2 - y1 > 0.005) {
              if (d.mode === "exemplar") {
                onSamPrompt?.({ kind: "exemplar", bbox: [x1, y1, x2, y2], alt: d.alt });
              } else {
                onSamPrompt?.({ kind: "bbox", bbox: [x1, y1, x2, y2] });
              }
            }
          }
        } else if (d.kind === "samScribble") {
          if (d.points.length >= 2) {
            onSamPrompt?.({
              kind: "scribble",
              points: d.points,
              alt: d.alt,
              width: 0.008,
            });
          }
        } else if (d.kind === "move") {
          if (d.cur.x !== d.start.x || d.cur.y !== d.start.y) {
            let childMoves: { id: string; before: Geometry; after: Geometry }[] | undefined;
            if (d.alt) {
              const dx = d.cur.x - d.start.x;
              const dy = d.cur.y - d.start.y;
              childMoves = userBoxesRef.current
                .filter((c) => c.parent_annotation_id === d.id && c.geometry)
                .filter(canTranslateAnnotationGeometry)
                .map((c) => ({
                  id: c.id,
                  before: c.geometry as Geometry,
                  after: translateGeometry(c, dx, dy).geometry,
                }));
              if (childMoves.length === 0) childMoves = undefined;
            }
            onCommitMove?.(d.id, d.start, d.cur, childMoves);
          }
        } else if (d.kind === "resize") {
          if (
            d.cur.w > 0.005 &&
            d.cur.h > 0.005 &&
            (d.cur.x !== d.start.x ||
              d.cur.y !== d.start.y ||
              d.cur.w !== d.start.w ||
              d.cur.h !== d.start.h)
          ) {
            onCommitResize?.(d.id, d.start, d.cur);
          }
        } else if (d.kind === "moveRotatedBox") {
          if (rotatedBboxChanged(d.start, d.cur)) {
            onCommitRotateBbox?.(d.id, d.start, d.cur);
          }
        } else if (d.kind === "resizeRotatedBox") {
          if (d.cur.w > 0.005 && d.cur.h > 0.005 && rotatedBboxChanged(d.start, d.cur)) {
            onCommitRotateBbox?.(d.id, d.start, d.cur);
          }
        } else if (d.kind === "polyVertex" || d.kind === "polyMove") {
          const before = d.start;
          const after = d.cur;
          const changed =
            before.length !== after.length ||
            before.some((p, i) => p[0] !== after[i][0] || p[1] !== after[i][1]);
          if (changed) onCommitPolygonGeometry?.(d.id, before, after);
        } else if (d.kind === "kpNode") {
          const before = d.start;
          const after = d.cur;
          const moved = before.some((p, i) => p.x !== after[i].x || p.y !== after[i].y);
          if (moved) onCommitKeypointGeometry?.(d.id, before, after);
        } else if (d.kind === "canvasStroke") {
          if (d.points.length >= 4) onCanvasStrokeCommit?.(d.points, canvasStroke);
        } else if (
          d.kind === "maskSlice" &&
          maskEditor &&
          !maskCompareActive &&
          !readOnly &&
          !primarySelectedBox?.is_locked
        ) {
          const end = toImg(Math.floor(event.clientX), Math.floor(event.clientY));
          const finalPoint: [number, number] = end
            ? [Math.max(0, Math.min(1, end.x)), Math.max(0, Math.min(1, end.y))]
            : d.end;
          void maskEditor.runInstanceOperation("slice_mask", {
            type: "slice_mask",
            cutPath: [d.start, finalPoint],
          });
        } else if (
          d.kind === "maskLasso" &&
          d.points.length >= 3 &&
          maskEditor &&
          !maskCompareActive
        ) {
          void maskEditor.runOperation(maskEditor.tool, {
            type: "polygon",
            points: d.points,
            value: maskEditor.tool === "lasso_subtract" ? 0 : 255,
          });
        }
        if (d.kind === "maskBrush") {
          maskEditor?.endStroke();
        }
      }
      dragRef.current = null;
      setDrag(null);
      setSnapIndicator(null);
    };

    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("mousemove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("mouseup", onUp, true);
    return () => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("mousemove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("mouseup", onUp, true);
    };
  }, [
    dragging,
    flush,
    schedule,
    setDrag,
    setSnapIndicator,
    setVp,
    toImg,
    onCommitDrawing,
    onCommitRotatedBbox,
    onCommitRotateBbox,
    tool,
    userBoxes,
    userBoxesRef,
    onCommitMove,
    onCommitResize,
    onCommitPolygonGeometry,
    onCommitKeypointGeometry,
    onCanvasStrokeCommit,
    canvasStroke,
    onSamPrompt,
    maskEditor,
    maskCompareActive,
    imgW,
    imgH,
    snapImagePoint,
    readOnly,
    primarySelectedBox?.is_locked,
    updateMaskCursor,
  ]);

  useEffect(() => {
    if (!maskCompareActive) return;
    const currentDrag = dragRef.current;
    if (currentDrag?.kind === "maskBrush") maskEditor?.endStroke();
    if (
      currentDrag?.kind === "maskBrush" ||
      currentDrag?.kind === "maskLasso" ||
      currentDrag?.kind === "maskSlice"
    ) {
      dragRef.current = null;
      setDrag(null);
    }
    updateMaskCursor(null);
  }, [maskCompareActive, maskEditor, setDrag, updateMaskCursor]);

  return { drag, setDrag };
}
