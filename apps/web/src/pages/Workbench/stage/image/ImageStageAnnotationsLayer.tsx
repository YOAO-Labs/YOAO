import { useMemo, type ComponentProps } from "react";
import { Layer, Rect } from "react-konva";
import type Konva from "konva";
import type { Annotation, Keypoint, KeypointSchema, RotatedBboxGeometry } from "@/types";
import type { AiBox } from "../../state/transforms";
import type { GpuCommittedLabelBadge } from "../../engine-gpu/unifiedGpuExperiment";
import { buildLabelText, resolveAnnotationVisual, shouldShowLabel } from "../annotationVisual";
import { displayClassName } from "../colors";
import { resolveObjectColorForCanvas, useObjectColorMode } from "../../state/objectColorModeStore";
import { shouldRenderImageAnnotationShape } from "../ImageStage.helpers";
import {
  GpuCommittedLabelsBatchShape,
  KonvaBox,
  KonvaKeypoint,
  KonvaPolygon,
  KonvaPolyline,
  KonvaRotatedBox,
  SIBLING_HIGHLIGHT_COLOR,
} from "../ImageStageShapes";
import { isSelfIntersecting, isSelfIntersectingIncremental, type Pt } from "../polygonGeom";
import { RasterMaskVisual } from "../RasterMaskVisual";
import { supportsSingleRingPolygonEdit } from "../shared/geometry/geometryEditPolicy";
import type { RasterMaskRenderRecord } from "../shared/rasterMaskRender";
import { MaskCompareTileLayer } from "../overlays/MaskCompareTileLayer";
import type { MaskCompareTileStore } from "../shared/maskCompareTileStore";
import type { Drag, Geom } from "./imageStageTypes";

function ContentLayer({ empty, ...props }: ComponentProps<typeof Layer> & { empty: boolean }) {
  return empty ? null : <Layer {...props} />;
}

export interface ImageStageAnnotationsLayerProps {
  imgW: number;
  imgH: number;
  scale: number;
  readOnly: boolean;
  selectActive: boolean;
  userLayerListening: boolean;
  canEditSavedGeometry: boolean;
  hasBoundaryTrace: boolean;
  hasPolygonSliceSession: boolean;
  fadedOpacity: number;
  annotationVisual: ReturnType<typeof resolveAnnotationVisual>;
  aiBoxes: AiBox[];
  aiBoxById: ReadonlyMap<string, AiBox>;
  fadedAiIds?: Set<string>;
  visibleSortedUserBoxes: Annotation[];
  userBoxById: ReadonlyMap<string, Annotation>;
  siblingHighlightChildBoxes: Annotation[];
  displayedPredictionMaskRecords: readonly RasterMaskRenderRecord<"prediction">[];
  displayedRasterMaskRecords: readonly RasterMaskRenderRecord<"annotation">[];
  maskCompareStore?: MaskCompareTileStore | null;
  viewportBBox?: { minX: number; minY: number; maxX: number; maxY: number };
  selectedId: string | null;
  selSet: ReadonlySet<string>;
  drag: Drag | null;
  setDrag: (next: Drag | null) => void;
  keypointSchema?: KeypointSchema | null;
  overrideGeom: (id: string) => Geom | null;
  rotatedOverride: (id: string) => RotatedBboxGeometry | null;
  polyOverridePoints: (id: string) => Pt[] | null;
  kpOverridePoints: (id: string) => Keypoint[] | null;
  toImg: (clientX: number, clientY: number) => { x: number; y: number } | null;
  onSelectBox: (id: string | null, opts?: { shift?: boolean }) => void;
  onUserShapeClick: (id: string, evt?: Konva.KonvaEventObject<MouseEvent>) => void;
  onCommitPolygonGeometry?: (id: string, before: Pt[], after: Pt[]) => void;
  onCommitKeypointGeometry?: (id: string, before: Keypoint[], after: Keypoint[]) => void;
  konvaAnnotationIds: ReadonlySet<string> | null;
  gpuCommittedLabels?: readonly GpuCommittedLabelBadge[];
}

export function ImageStageAnnotationsLayer({
  imgW,
  imgH,
  scale,
  readOnly,
  selectActive,
  userLayerListening,
  canEditSavedGeometry,
  hasBoundaryTrace,
  hasPolygonSliceSession,
  fadedOpacity,
  annotationVisual,
  aiBoxes,
  aiBoxById,
  fadedAiIds,
  visibleSortedUserBoxes,
  userBoxById,
  siblingHighlightChildBoxes,
  displayedPredictionMaskRecords,
  displayedRasterMaskRecords,
  maskCompareStore,
  viewportBBox,
  selectedId,
  selSet,
  drag,
  setDrag,
  keypointSchema,
  overrideGeom,
  rotatedOverride,
  polyOverridePoints,
  kpOverridePoints,
  toImg,
  onSelectBox,
  onUserShapeClick,
  onCommitPolygonGeometry,
  onCommitKeypointGeometry,
  konvaAnnotationIds,
  gpuCommittedLabels = [],
}: ImageStageAnnotationsLayerProps) {
  const objectColorState = useObjectColorMode();
  const konvaPredMasks = useMemo(
    () =>
      konvaAnnotationIds
        ? konvaAnnotationIds.size === 0
          ? []
          : displayedPredictionMaskRecords.filter((record) => konvaAnnotationIds.has(record.id))
        : displayedPredictionMaskRecords,
    [displayedPredictionMaskRecords, konvaAnnotationIds],
  );
  const konvaRasterMasks = useMemo(
    () =>
      konvaAnnotationIds
        ? konvaAnnotationIds.size === 0
          ? []
          : displayedRasterMaskRecords.filter((record) => konvaAnnotationIds.has(record.id))
        : displayedRasterMaskRecords,
    [displayedRasterMaskRecords, konvaAnnotationIds],
  );
  const konvaAiBoxes = useMemo(() => {
    if (!konvaAnnotationIds) return aiBoxes.filter(shouldRenderImageAnnotationShape);
    if (konvaAnnotationIds.size === 0) return [];
    if (konvaAnnotationIds.size > 64) {
      return aiBoxes.filter(
        (box) => konvaAnnotationIds.has(box.id) && shouldRenderImageAnnotationShape(box),
      );
    }
    const picked: AiBox[] = [];
    for (const id of konvaAnnotationIds) {
      const box = aiBoxById.get(id);
      if (box && shouldRenderImageAnnotationShape(box)) picked.push(box);
    }
    return picked;
  }, [aiBoxById, aiBoxes, konvaAnnotationIds]);
  const konvaUserBoxes = useMemo(() => {
    if (!konvaAnnotationIds) return visibleSortedUserBoxes;
    if (konvaAnnotationIds.size === 0) return [];
    if (konvaAnnotationIds.size <= 64) {
      const picked: Annotation[] = [];
      for (const id of konvaAnnotationIds) {
        const found = userBoxById.get(id);
        if (found && !found.is_hidden) picked.push(found);
      }
      picked.sort((a, c) => (a.z_order ?? 0) - (c.z_order ?? 0));
      return picked;
    }
    return visibleSortedUserBoxes.filter((box) => konvaAnnotationIds.has(box.id));
  }, [konvaAnnotationIds, visibleSortedUserBoxes, userBoxById]);
  const konvaSiblingBoxes = konvaAnnotationIds ? [] : siblingHighlightChildBoxes;

  return (
    <>
      <ContentLayer
        empty={!konvaPredMasks.length && !konvaRasterMasks.length}
        name="image-mask"
        listening={false}
        imageSmoothingEnabled={false}
      >
        {konvaPredMasks.map((record) => {
          const candidate = aiBoxById.get(record.id);
          if (!candidate) return null;
          const color = resolveObjectColorForCanvas(candidate.id, candidate.cls, objectColorState);
          return (
            <RasterMaskVisual
              key={record.cacheKey}
              id={record.id}
              source="prediction"
              image={record.image}
              bounds={record.bounds}
              sourceWidth={imgW}
              sourceHeight={imgH}
              scale={scale}
              color={color}
              selected={record.selected}
              opacityScale={fadedAiIds?.has(record.id) ? fadedOpacity : 1}
              visual={annotationVisual}
              labelText={buildLabelText(
                {
                  className: displayClassName(candidate.cls),
                  confidence: candidate.conf,
                  attributes: candidate.attributes,
                },
                annotationVisual.labelContent.single,
              )}
              showLabel={shouldShowLabel(record.selected, annotationVisual.labelVisibility)}
            />
          );
        })}
        {konvaRasterMasks.map((record) => {
          const annotation = userBoxById.get(record.id);
          const color = resolveObjectColorForCanvas(
            record.id,
            annotation?.cls ?? "mask",
            objectColorState,
          );
          return (
            <RasterMaskVisual
              key={record.cacheKey}
              id={record.id}
              image={record.image}
              bounds={record.bounds}
              sourceWidth={imgW}
              sourceHeight={imgH}
              scale={scale}
              color={color}
              selected={record.selected}
              visual={annotationVisual}
              labelText={
                annotation
                  ? buildLabelText(
                      {
                        className: displayClassName(annotation.cls),
                        confidence: annotation.conf,
                        attributes: annotation.attributes,
                      },
                      annotationVisual.labelContent.single,
                    )
                  : null
              }
              showLabel={shouldShowLabel(record.selected, annotationVisual.labelVisibility)}
            />
          );
        })}
      </ContentLayer>

      <MaskCompareTileLayer
        store={maskCompareStore}
        enabled={konvaAnnotationIds === null}
        viewport={
          viewportBBox
            ? {
                x: viewportBBox.minX * imgW,
                y: viewportBBox.minY * imgH,
                width: (viewportBBox.maxX - viewportBBox.minX) * imgW,
                height: (viewportBBox.maxY - viewportBBox.minY) * imgH,
              }
            : null
        }
      />

      <ContentLayer empty={!gpuCommittedLabels.length} name="gpu-labels" listening={false}>
        <GpuCommittedLabelsBatchShape
          labels={gpuCommittedLabels}
          imgW={imgW}
          imgH={imgH}
          scale={scale}
          visual={annotationVisual}
        />
      </ContentLayer>

      <ContentLayer
        empty={!konvaAiBoxes.length}
        name="ai"
        listening={selectActive && !hasPolygonSliceSession}
      >
        {konvaAiBoxes.map((b) =>
          b.polyline && b.polyline.length >= 2 ? (
            <KonvaPolyline
              key={b.id}
              b={b}
              isAi
              selected={selSet.has(b.id)}
              faded={fadedAiIds?.has(b.id) ?? false}
              fadedOpacity={fadedOpacity}
              visual={annotationVisual}
              imgW={imgW}
              imgH={imgH}
              scale={scale}
              points={b.polyline as Pt[]}
              onClick={(evt) => onSelectBox(b.id, { shift: !!evt?.evt?.shiftKey })}
            />
          ) : b.polygon && b.polygon.length >= 3 ? (
            <KonvaPolygon
              key={b.id}
              b={b}
              isAi
              selected={selSet.has(b.id)}
              faded={fadedAiIds?.has(b.id) ?? false}
              fadedOpacity={fadedOpacity}
              visual={annotationVisual}
              imgW={imgW}
              imgH={imgH}
              scale={scale}
              onClick={(evt) => onSelectBox(b.id, { shift: !!evt?.evt?.shiftKey })}
            />
          ) : (
            <KonvaBox
              key={b.id}
              b={b}
              isAi
              selected={selSet.has(b.id)}
              faded={fadedAiIds?.has(b.id) ?? false}
              fadedOpacity={fadedOpacity}
              visual={annotationVisual}
              editable={!readOnly}
              imgW={imgW}
              imgH={imgH}
              scale={scale}
              onClick={(evt) => onSelectBox(b.id, { shift: !!evt?.evt?.shiftKey })}
              onMoveStart={null}
              onResizeStart={null}
            />
          ),
        )}
      </ContentLayer>

      <ContentLayer
        empty={!konvaUserBoxes.length && !konvaSiblingBoxes.length}
        name="user"
        listening={userLayerListening && !hasBoundaryTrace && !hasPolygonSliceSession}
      >
        {konvaUserBoxes.map((b) => {
          if (!shouldRenderImageAnnotationShape(b)) return null;
          const ov = overrideGeom(b.id);
          const display: Annotation = ov ? { ...b, ...ov } : b;
          const renderKey = b.render_key ?? b.id;
          if (b.geometry?.type === "rotated_bbox") {
            const g = b.geometry;
            const rotPending = rotatedOverride(b.id);
            const liveGeometry =
              (drag?.kind === "resizeRotatedBox" || drag?.kind === "moveRotatedBox") &&
              drag.id === b.id
                ? drag.cur
                : (rotPending ?? g);
            const liveAngle =
              drag?.kind === "rotateBox" && drag.id === b.id ? drag.cur : liveGeometry.angle;
            const isPrimarySingleSelect =
              selectedId === b.id && selSet.size === 1 && canEditSavedGeometry && !b.is_locked;
            return (
              <KonvaRotatedBox
                key={renderKey}
                b={b}
                annotationId={b.id}
                geometry={liveGeometry}
                angle={liveAngle}
                isAi={false}
                selected={selSet.has(b.id)}
                editable={isPrimarySingleSelect}
                faded={false}
                fadedOpacity={fadedOpacity}
                visual={annotationVisual}
                occluded={!!b.occluded}
                imgW={imgW}
                imgH={imgH}
                scale={scale}
                onClick={(evt) => onUserShapeClick(b.id, evt)}
                onMoveStart={
                  isPrimarySingleSelect
                    ? (e) => {
                        const pt = toImg(e.evt.clientX, e.evt.clientY);
                        if (!pt) return;
                        setDrag({
                          kind: "moveRotatedBox",
                          id: b.id,
                          start: liveGeometry,
                          sx: pt.x,
                          sy: pt.y,
                          cur: liveGeometry,
                        });
                      }
                    : null
                }
                onRotateStart={
                  isPrimarySingleSelect
                    ? (e) => {
                        const pt = toImg(e.evt.clientX, e.evt.clientY);
                        if (!pt) return;
                        setDrag({
                          kind: "rotateBox",
                          id: b.id,
                          cx: g.cx,
                          cy: g.cy,
                          startAngle: g.angle,
                          cur: g.angle,
                        });
                      }
                    : null
                }
                onResizeStart={
                  isPrimarySingleSelect
                    ? (dir, e) => {
                        const pt = toImg(e.evt.clientX, e.evt.clientY);
                        if (!pt) return;
                        setDrag({
                          kind: "resizeRotatedBox",
                          id: b.id,
                          start: g,
                          sx: pt.x,
                          sy: pt.y,
                          dir,
                          cur: g,
                        });
                      }
                    : null
                }
              />
            );
          }
          if (display.polyline && display.polyline.length >= 2) {
            const polyOv = polyOverridePoints(b.id);
            const livePoints = polyOv ?? (display.polyline as Pt[]);
            const isOnlySelected =
              selectedId === b.id && selSet.size === 1 && canEditSavedGeometry && !b.is_locked;
            return (
              <KonvaPolyline
                key={renderKey}
                b={display}
                annotationId={b.id}
                isAi={false}
                selected={selSet.has(b.id)}
                faded={false}
                fadedOpacity={fadedOpacity}
                visual={annotationVisual}
                imgW={imgW}
                imgH={imgH}
                scale={scale}
                points={livePoints}
                editable={isOnlySelected}
                occluded={!!b.occluded}
                onClick={(evt) => onUserShapeClick(b.id, evt)}
                onVertexMouseDown={(vidx, e) => {
                  const cur = (polyOverridePoints(b.id) ?? (b.polyline as Pt[])).slice();
                  if (e.evt.shiftKey) {
                    if (cur.length <= 2) return;
                    const next = cur.slice();
                    next.splice(vidx, 1);
                    onCommitPolygonGeometry?.(b.id, cur, next);
                    return;
                  }
                  setDrag({ kind: "polyVertex", id: b.id, vidx, start: cur, cur });
                }}
                onEdgeMouseDown={(edgeIdx, e) => {
                  if (!e.evt.altKey) return;
                  const pt = toImg(e.evt.clientX, e.evt.clientY);
                  if (!pt) return;
                  const cur = (polyOverridePoints(b.id) ?? (b.polyline as Pt[])).slice();
                  const next = cur.slice();
                  next.splice(edgeIdx + 1, 0, [pt.x, pt.y]);
                  onCommitPolygonGeometry?.(b.id, cur, next);
                }}
                onBodyMouseDown={
                  isOnlySelected
                    ? (e) => {
                        const pt = toImg(e.evt.clientX, e.evt.clientY);
                        if (!pt) return;
                        const cur = (polyOverridePoints(b.id) ?? (b.polyline as Pt[])).slice();
                        setDrag({
                          kind: "polyMove",
                          id: b.id,
                          start: cur,
                          sx: pt.x,
                          sy: pt.y,
                          cur,
                        });
                      }
                    : null
                }
              />
            );
          }
          if (b.geometry?.type === "keypoint") {
            const kpOv = kpOverridePoints(b.id);
            const liveKps = kpOv ?? b.keypoints ?? [];
            const isKpEditable =
              selectedId === b.id && selSet.size === 1 && canEditSavedGeometry && !b.is_locked;
            return (
              <KonvaKeypoint
                key={renderKey}
                b={kpOv ? { ...display, keypoints: liveKps } : display}
                annotationId={b.id}
                isAi={false}
                selected={selSet.has(b.id)}
                faded={false}
                fadedOpacity={fadedOpacity}
                visual={annotationVisual}
                imgW={imgW}
                imgH={imgH}
                scale={scale}
                schema={keypointSchema}
                editable={isKpEditable}
                onClick={(evt) => onUserShapeClick(b.id, evt)}
                onNodeMouseDown={(nidx) => {
                  const cur = (kpOverridePoints(b.id) ?? b.keypoints ?? []).slice();
                  setDrag({ kind: "kpNode", id: b.id, nidx, start: cur, cur });
                }}
                onToggleVisibility={(nidx) => {
                  const cur = (b.keypoints ?? []).slice();
                  const p = cur[nidx];
                  if (!p) return;
                  const nextV = (p.v === 2 ? 1 : p.v === 1 ? 0 : 2) as Keypoint["v"];
                  const next = cur.map((kp, i) => (i === nidx ? { ...kp, v: nextV } : kp));
                  onCommitKeypointGeometry?.(b.id, cur, next);
                }}
              />
            );
          }
          if (display.polygon && display.polygon.length >= 3) {
            const polyOv = polyOverridePoints(b.id);
            const livePoints = polyOv ?? (display.polygon as Pt[]);
            const geometrySupportsDirectEdit = b.geometry
              ? supportsSingleRingPolygonEdit(b.geometry)
              : !(display.holes?.length || display.multiPolygon?.length);
            const isOnlySelected =
              geometrySupportsDirectEdit &&
              selectedId === b.id &&
              selSet.size === 1 &&
              canEditSavedGeometry &&
              !b.is_locked;
            const draggingThisVertex =
              drag?.kind === "polyVertex" && drag.id === b.id ? drag.vidx : -1;
            const intersects =
              isOnlySelected &&
              (draggingThisVertex >= 0
                ? !isSelfIntersectingIncremental(livePoints, draggingThisVertex).ok
                : !isSelfIntersecting(livePoints).ok);
            return (
              <KonvaPolygon
                key={renderKey}
                b={display}
                annotationId={b.id}
                isAi={false}
                selected={selSet.has(b.id)}
                faded={false}
                fadedOpacity={fadedOpacity}
                visual={annotationVisual}
                imgW={imgW}
                imgH={imgH}
                scale={scale}
                points={livePoints}
                selfIntersect={intersects}
                viewportBBox={viewportBBox}
                editable={isOnlySelected}
                occluded={!!b.occluded}
                onClick={(evt) => onUserShapeClick(b.id, evt)}
                onVertexMouseDown={(vidx, e) => {
                  const cur = (polyOverridePoints(b.id) ?? (b.polygon as Pt[])).slice();
                  if (e.evt.shiftKey) {
                    if (cur.length <= 3) return;
                    const next = cur.slice();
                    next.splice(vidx, 1);
                    onCommitPolygonGeometry?.(b.id, cur, next);
                    return;
                  }
                  setDrag({ kind: "polyVertex", id: b.id, vidx, start: cur, cur });
                }}
                onEdgeMouseDown={(edgeIdx, e) => {
                  if (!e.evt.altKey) return;
                  const pt = toImg(e.evt.clientX, e.evt.clientY);
                  if (!pt) return;
                  const cur = (polyOverridePoints(b.id) ?? (b.polygon as Pt[])).slice();
                  const next = cur.slice();
                  next.splice(edgeIdx + 1, 0, [pt.x, pt.y]);
                  onCommitPolygonGeometry?.(b.id, cur, next);
                }}
                onBodyMouseDown={
                  isOnlySelected
                    ? (e) => {
                        const pt = toImg(e.evt.clientX, e.evt.clientY);
                        if (!pt) return;
                        const cur = (polyOverridePoints(b.id) ?? (b.polygon as Pt[])).slice();
                        setDrag({
                          kind: "polyMove",
                          id: b.id,
                          start: cur,
                          sx: pt.x,
                          sy: pt.y,
                          cur,
                        });
                      }
                    : null
                }
              />
            );
          }
          const isPrimarySingleSelect =
            selectedId === b.id && selSet.size === 1 && canEditSavedGeometry && !b.is_locked;
          return (
            <KonvaBox
              key={renderKey}
              b={display}
              annotationId={b.id}
              isAi={false}
              selected={selSet.has(b.id)}
              faded={false}
              fadedOpacity={fadedOpacity}
              visual={annotationVisual}
              editable={canEditSavedGeometry && !b.is_locked}
              occluded={!!b.occluded}
              imgW={imgW}
              imgH={imgH}
              scale={scale}
              onClick={(evt) => onUserShapeClick(b.id, evt)}
              onMoveStart={
                isPrimarySingleSelect
                  ? (e) => {
                      const pt = toImg(e.evt.clientX, e.evt.clientY);
                      if (!pt) return;
                      setDrag({
                        kind: "move",
                        id: b.id,
                        start: { x: b.x, y: b.y, w: b.w, h: b.h },
                        sx: pt.x,
                        sy: pt.y,
                        cur: { x: b.x, y: b.y, w: b.w, h: b.h },
                        alt: e.evt.altKey,
                      });
                    }
                  : null
              }
              onResizeStart={
                isPrimarySingleSelect
                  ? (dir, e) => {
                      const pt = toImg(e.evt.clientX, e.evt.clientY);
                      if (!pt) return;
                      setDrag({
                        kind: "resize",
                        id: b.id,
                        start: { x: b.x, y: b.y, w: b.w, h: b.h },
                        sx: pt.x,
                        sy: pt.y,
                        dir,
                        cur: { x: b.x, y: b.y, w: b.w, h: b.h },
                      });
                    }
                  : null
              }
            />
          );
        })}
        {konvaSiblingBoxes.map((b) => (
          <Rect
            key={`sibling-${b.id}`}
            x={b.x * imgW - 6 / scale}
            y={b.y * imgH - 6 / scale}
            width={b.w * imgW + 12 / scale}
            height={b.h * imgH + 12 / scale}
            stroke={SIBLING_HIGHLIGHT_COLOR}
            strokeWidth={2 / scale}
            dash={[2 / scale, 2 / scale]}
            cornerRadius={2 / scale}
            fill="transparent"
            listening={false}
          />
        ))}
      </ContentLayer>
    </>
  );
}
