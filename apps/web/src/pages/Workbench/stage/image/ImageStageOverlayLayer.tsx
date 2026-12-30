import type { ProposalCandidateItemV1 } from "@/api/pluginUi";
import { PluginProposalOverlay } from "../PluginProposalOverlay";
import { useEffect, useRef, useState, type MouseEventHandler, type RefObject } from "react";
import {
  Circle,
  Group,
  Image as KonvaImage,
  Label,
  Layer,
  Line,
  Rect,
  Shape,
  Tag,
  Text,
} from "react-konva";
import type Konva from "konva";
import type { KeypointSchema } from "@/types";
import type { PendingDrawing, Tool } from "../../state/useWorkbenchState";
import type { UseMaskEditorReturn } from "../../state/useMaskEditor";
import { fillAlpha, resolveAnnotationVisual } from "../annotationVisual";
import { BOX_LABEL_FONT_FAMILY } from "../boxVisual";
import { classColorForCanvas, hexToRgba } from "../colors";
import { keypointColorByIndex } from "../ImageStageShapes";
import type { KeypointDraftHandle, PolygonDraftHandle } from "../tools";
import { CLOSE_DISTANCE } from "../tools/PolygonTool";
import type { RasterMaskRenderRecord } from "../shared/rasterMaskRender";
import type { usePolygonBoundaryTrace } from "../usePolygonBoundaryTrace";
import type { usePolygonSlice } from "../usePolygonSlice";
import styles from "../ImageStage.module.css";
import type { Drag, Geom, SamCandidateShape } from "./imageStageTypes";

const SAM_CANDIDATE_STROKE = "#a855f7";
const SAM_DASH: [number, number] = [6, 4];
const SAM_DASH_PERIOD = SAM_DASH[0] + SAM_DASH[1];
const SAM_FLOW_SPEED = 22;

export function SamRefineButton({
  left,
  top,
  onClick,
}: {
  left: number;
  top: number;
  onClick: MouseEventHandler<HTMLButtonElement>;
}) {
  const ref = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.setProperty("--sam-refine-left", `${left}px`);
    el.style.setProperty("--sam-refine-top", `${top - 32}px`);
  }, [left, top]);

  return (
    <button
      ref={ref}
      type="button"
      onClick={onClick}
      data-testid="sam-candidate-refine"
      className={styles.samRefineButton}
      title="精修 SAM 候选 (R)"
    >
      ✎ 精修 <kbd className={styles.samRefineKey}>R</kbd>
    </button>
  );
}

function SamCandidateOverlay({
  candidates,
  activeIdx,
  imgW,
  imgH,
  scale,
  tool,
}: {
  candidates: SamCandidateShape[];
  activeIdx: number;
  imgW: number;
  imgH: number;
  scale: number;
  tool: string;
}) {
  const hasCandidates = candidates.length > 0;
  const [dashOffset, setDashOffset] = useState(0);
  useEffect(() => {
    if (!hasCandidates) return;
    let raf = 0;
    let start: number | null = null;
    const loop = (t: number) => {
      if (start === null) start = t;
      setDashOffset(-(((t - start) / 1000) * SAM_FLOW_SPEED) % SAM_DASH_PERIOD);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [hasCandidates]);

  if (!hasCandidates) return null;

  const dash = [SAM_DASH[0] / scale, SAM_DASH[1] / scale];
  const offset = dashOffset / scale;

  return (
    <>
      {candidates.map((c, idx) => {
        const isActive = idx === activeIdx;
        const strokeWidth = (isActive ? 3.5 : 2.5) / scale;
        const fillRgba = hexToRgba(SAM_CANDIDATE_STROKE, isActive ? 0.18 : 0.08);
        const opacity = isActive ? 1 : 0.7;
        const common = {
          stroke: SAM_CANDIDATE_STROKE,
          strokeWidth,
          dash,
          dashOffset: offset,
          fill: fillRgba,
          opacity,
          listening: false as const,
        };

        if (tool === "magic-box" && c.points && c.points.length >= 3) {
          let minX = Infinity,
            minY = Infinity,
            maxX = -Infinity,
            maxY = -Infinity;
          for (const [x, y] of c.points) {
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
          }
          if (!isFinite(minX)) return null;
          return (
            <Rect
              key={c.id}
              x={minX * imgW}
              y={minY * imgH}
              width={(maxX - minX) * imgW}
              height={(maxY - minY) * imgH}
              {...common}
            />
          );
        }
        if (c.type === "rectanglelabels" && c.bbox) {
          return (
            <Rect
              key={c.id}
              x={c.bbox.x * imgW}
              y={c.bbox.y * imgH}
              width={c.bbox.width * imgW}
              height={c.bbox.height * imgH}
              {...common}
            />
          );
        }
        if (!c.points || c.points.length < 3) return null;
        const flat: number[] = [];
        for (const [x, y] of c.points) flat.push(x * imgW, y * imgH);
        return <Line key={c.id} points={flat} closed {...common} />;
      })}
    </>
  );
}

export interface ImageStageOverlayLayerProps {
  imgW: number;
  imgH: number;
  scale: number;
  tool: Tool;
  activeClass: string;
  pendingColor: string;
  annotationVisual: ReturnType<typeof resolveAnnotationVisual>;
  boundaryTrace: ReturnType<typeof usePolygonBoundaryTrace>;
  polygonSlice: ReturnType<typeof usePolygonSlice>;
  polygonDraft?: PolygonDraftHandle;
  polygonCursor: { x: number; y: number } | null;
  snapIndicator: { x: number; y: number } | null;
  keypointDraft?: KeypointDraftHandle;
  keypointSchema?: KeypointSchema | null;
  drawingPreview: Geom | null;
  samPreview: Geom | null;
  drag: Drag | null;
  maskCompareActive: boolean;
  maskEditor?: UseMaskEditorReturn;
  pluginCandidates?: readonly ProposalCandidateItemV1[];
  samCandidates?: SamCandidateShape[];
  samActiveIdx: number;
  displayedSamMaskRecords: readonly RasterMaskRenderRecord<"interactive">[];
  samSubTool?: "point" | "bbox" | "scribble" | "text" | "exemplar" | null;
  samSessionPoints?: { pt: [number, number]; polarity: 1 | 0 }[];
  samSessionScribbles?: {
    points: [number, number][];
    polarity: 1 | 0;
    width: number;
  }[];
  samSessionExemplars?: { bbox: [number, number, number, number]; polarity: 1 | 0 }[];
  pendingDrawing?: PendingDrawing;
  customMaskCursorActive: boolean;
  maskCursorNodeRef: RefObject<Konva.Circle | null>;
  maskCursorVisible: boolean;
}

export function ImageStageOverlayLayer({
  imgW,
  imgH,
  scale,
  tool,
  activeClass,
  pendingColor,
  annotationVisual,
  boundaryTrace,
  polygonSlice,
  polygonDraft,
  polygonCursor,
  snapIndicator,
  keypointDraft,
  keypointSchema,
  drawingPreview,
  samPreview,
  drag,
  maskCompareActive,
  maskEditor,
  pluginCandidates,
  samCandidates,
  samActiveIdx,
  displayedSamMaskRecords,
  samSubTool,
  samSessionPoints,
  samSessionScribbles,
  samSessionExemplars,
  pendingDrawing,
  customMaskCursorActive,
  maskCursorNodeRef,
  maskCursorVisible,
}: ImageStageOverlayLayerProps) {
  return (
    <Layer name="overlay" listening={false}>
      {boundaryTrace.trace?.start && (
        <>
          {boundaryTrace.trace.paths && (
            <Line
              points={boundaryTrace.trace.paths[boundaryTrace.trace.direction].points.flatMap(
                ([x, y]) => [x * imgW, y * imgH],
              )}
              stroke={pendingColor}
              strokeWidth={3 / scale}
              dash={[8 / scale, 4 / scale]}
              lineJoin="round"
            />
          )}
          <Circle
            x={boundaryTrace.trace.start.point[0] * imgW}
            y={boundaryTrace.trace.start.point[1] * imgH}
            radius={5 / scale}
            stroke={pendingColor}
            strokeWidth={2 / scale}
            fill="white"
          />
        </>
      )}
      {polygonSlice.session && (
        <Group listening={false}>
          {polygonSlice.session.preview?.map((part, index) => (
            <Line
              key={`slice-${index}`}
              closed
              points={part.points.flatMap(([x, y]) => [x * imgW, y * imgH])}
              stroke={classColorForCanvas(index === 0 ? "slice-kept" : "slice-new")}
              fill={hexToRgba(classColorForCanvas(index === 0 ? "slice-kept" : "slice-new"), 0.28)}
              strokeWidth={2 / scale}
            />
          ))}
          <Line
            points={polygonSlice.session.points.flatMap(([x, y]) => [x * imgW, y * imgH])}
            stroke={pendingColor}
            strokeWidth={3 / scale}
            dash={[8 / scale, 4 / scale]}
          />
          {polygonSlice.session.points.map(([x, y], i) => (
            <Circle
              key={`slice-point-${i}`}
              x={x * imgW}
              y={y * imgH}
              radius={4 / scale}
              stroke={pendingColor}
              strokeWidth={2 / scale}
              fill="white"
            />
          ))}
        </Group>
      )}
      {polygonDraft &&
        polygonDraft.points.length > 0 &&
        (() => {
          const isPolyline = polygonDraft.closed === false;
          const ps = polygonDraft.points;
          const flat: number[] = [];
          for (const [px, py] of ps) flat.push(px * imgW, py * imgH);
          if (polygonCursor) flat.push(polygonCursor.x * imgW, polygonCursor.y * imgH);
          const draftColor = classColorForCanvas(
            activeClass || (isPolyline ? "polyline" : "polygon"),
          );
          const canClose =
            !isPolyline &&
            ps.length >= 3 &&
            polygonCursor &&
            Math.hypot(polygonCursor.x - ps[0][0], polygonCursor.y - ps[0][1]) <= CLOSE_DISTANCE;
          return (
            <>
              <Line
                points={flat}
                closed={!isPolyline}
                stroke={draftColor}
                strokeWidth={1.5 / scale}
                dash={[4 / scale, 3 / scale]}
                lineCap="round"
                lineJoin="round"
                fill={isPolyline ? undefined : hexToRgba(draftColor, annotationVisual.fillOpacity)}
              />
              {ps.length > 500 ? (
                <Shape
                  sceneFunc={(ctx) => {
                    ctx.setAttr("fillStyle", "white");
                    ctx.setAttr("strokeStyle", draftColor);
                    ctx.setAttr("lineWidth", 1.5 / scale);
                    ctx.beginPath();
                    for (const [px, py] of ps.slice(1)) {
                      const x = px * imgW;
                      const y = py * imgH;
                      ctx.moveTo(x + 3 / scale, y);
                      ctx.arc(x, y, 3 / scale, 0, Math.PI * 2);
                    }
                    ctx.fill();
                    ctx.stroke();
                    ctx.beginPath();
                    ctx.arc(ps[0][0] * imgW, ps[0][1] * imgH, 4.5 / scale, 0, Math.PI * 2);
                    ctx.setAttr("fillStyle", canClose ? draftColor : "white");
                    ctx.fill();
                    ctx.stroke();
                  }}
                />
              ) : (
                ps.map(([px, py], i) => (
                  <Circle
                    key={i}
                    x={px * imgW}
                    y={py * imgH}
                    radius={(i === 0 ? 4.5 : 3) / scale}
                    fill={i === 0 && canClose ? draftColor : "white"}
                    stroke={draftColor}
                    strokeWidth={1.5 / scale}
                  />
                ))
              )}
            </>
          );
        })()}
      {snapIndicator && (
        <Circle
          x={snapIndicator.x * imgW}
          y={snapIndicator.y * imgH}
          radius={5 / scale}
          fill={hexToRgba(pendingColor, 0.16)}
          stroke={pendingColor}
          strokeWidth={1.5 / scale}
          listening={false}
        />
      )}
      {tool === "keypoint" &&
        keypointDraft &&
        keypointDraft.nodeCount > 0 &&
        (() => {
          const placed = keypointDraft.points;
          const nextIdx = placed.length;
          const done = nextIdx >= keypointDraft.nodeCount;
          const nextNode = keypointSchema?.nodes[nextIdx];
          const nextName = nextNode
            ? nextNode.sublabel
              ? `${nextNode.name}·${nextNode.sublabel}`
              : nextNode.name
            : `#${nextIdx + 1}`;
          return (
            <>
              {placed.map((p, i) => {
                if (p.v === 0) {
                  return (
                    <Circle
                      key={`d-${i}`}
                      x={p.x * imgW}
                      y={p.y * imgH}
                      radius={2.5 / scale}
                      fill={hexToRgba(keypointColorByIndex(i, keypointSchema), 0.3)}
                    />
                  );
                }
                const c = keypointColorByIndex(i, keypointSchema);
                return (
                  <Circle
                    key={`d-${i}`}
                    x={p.x * imgW}
                    y={p.y * imgH}
                    radius={4 / scale}
                    fill={p.v === 2 ? c : "white"}
                    stroke={c}
                    strokeWidth={1.5 / scale}
                  />
                );
              })}
              {!done && polygonCursor && (
                <>
                  <Circle
                    x={polygonCursor.x * imgW}
                    y={polygonCursor.y * imgH}
                    radius={5 / scale}
                    fill={hexToRgba(keypointColorByIndex(nextIdx, keypointSchema), 0.25)}
                    stroke={keypointColorByIndex(nextIdx, keypointSchema)}
                    strokeWidth={1.5 / scale}
                    dash={[3 / scale, 2 / scale]}
                  />
                  <Label
                    x={polygonCursor.x * imgW + 8 / scale}
                    y={polygonCursor.y * imgH - 8 / scale}
                  >
                    <Tag
                      fill={keypointColorByIndex(nextIdx, keypointSchema)}
                      cornerRadius={3 / scale}
                    />
                    <Text
                      text={`${nextName} (${nextIdx + 1}/${keypointDraft.nodeCount})`}
                      fill="white"
                      fontSize={10.5 / scale}
                      padding={4 / scale}
                      fontFamily={BOX_LABEL_FONT_FAMILY}
                    />
                  </Label>
                </>
              )}
            </>
          );
        })()}
      {drawingPreview && drawingPreview.w > 0 && (
        <Rect
          x={drawingPreview.x * imgW}
          y={drawingPreview.y * imgH}
          width={drawingPreview.w * imgW}
          height={drawingPreview.h * imgH}
          stroke={pendingColor}
          strokeWidth={1.5 / scale}
          dash={[4 / scale, 3 / scale]}
          fill={hexToRgba(pendingColor, 0.12)}
          listening={false}
        />
      )}
      {samPreview && samPreview.w > 0 && (
        <Rect
          x={samPreview.x * imgW}
          y={samPreview.y * imgH}
          width={samPreview.w * imgW}
          height={samPreview.h * imgH}
          stroke="#a855f7"
          strokeWidth={1.5 / scale}
          dash={[6 / scale, 4 / scale]}
          fill={hexToRgba("#a855f7", 0.08)}
          listening={false}
        />
      )}
      {drag?.kind === "samScribble" && drag.points.length > 1 && (
        <Line
          points={drag.points.flatMap(([x, y]) => [x * imgW, y * imgH])}
          stroke={drag.alt ? "#ef4444" : "#22c55e"}
          strokeWidth={Math.max(2 / scale, 0.008 * Math.min(imgW, imgH))}
          lineCap="round"
          lineJoin="round"
          opacity={0.85}
          listening={false}
        />
      )}
      {!maskCompareActive && drag?.kind === "maskLasso" && drag.points.length > 1 && (
        <Line
          points={drag.points.flatMap(([x, y]) => [x, y])}
          stroke={maskEditor?.tool === "lasso_subtract" ? "#f97316" : "#22c55e"}
          strokeWidth={2 / scale}
          dash={[5 / scale, 3 / scale]}
          lineCap="round"
          lineJoin="round"
          listening={false}
        />
      )}
      {!maskCompareActive &&
        tool === "mask" &&
        (drag?.kind === "maskSlice" || maskEditor?.instanceOperationPreview?.plan.cutPath) && (
          <Line
            points={(drag?.kind === "maskSlice"
              ? [drag.start, drag.end]
              : (maskEditor?.instanceOperationPreview?.plan.cutPath ?? [])
            ).flatMap(([x, y]) => [x * imgW, y * imgH])}
            stroke={classColorForCanvas("mask-slice-cut")}
            strokeWidth={2 / scale}
            dash={[6 / scale, 4 / scale]}
            listening={false}
          />
        )}
      {pluginCandidates && pluginCandidates.length > 0 && (
        <PluginProposalOverlay
          candidates={pluginCandidates}
          width={imgW}
          height={imgH}
          scale={scale}
        />
      )}
      {samCandidates && samCandidates.length > 0 && (
        <SamCandidateOverlay
          candidates={samCandidates}
          activeIdx={samActiveIdx}
          imgW={imgW}
          imgH={imgH}
          scale={scale}
          tool={tool}
        />
      )}
      {displayedSamMaskRecords.map((record) => {
        const { bounds } = record;
        return (
          <Group
            key={record.cacheKey}
            id={record.id}
            name="sam-native-mask-candidate"
            listening={false}
          >
            <KonvaImage
              image={record.image}
              x={bounds.x * imgW}
              y={bounds.y * imgH}
              width={bounds.w * imgW}
              height={bounds.h * imgH}
              opacity={fillAlpha(record.selected, annotationVisual)}
              imageSmoothingEnabled={false}
              listening={false}
            />
            {record.selected && (
              <Rect
                x={bounds.x * imgW}
                y={bounds.y * imgH}
                width={bounds.w * imgW}
                height={bounds.h * imgH}
                stroke="#a855f7"
                strokeWidth={2 / scale}
                dash={[6 / scale, 4 / scale]}
                listening={false}
              />
            )}
          </Group>
        );
      })}

      {samSubTool === "point" &&
        samSessionPoints &&
        samSessionPoints.length > 0 &&
        samSessionPoints.map((sp, idx) => {
          const cx = sp.pt[0] * imgW;
          const cy = sp.pt[1] * imgH;
          const r = 5 / scale;
          if (sp.polarity === 1) {
            return (
              <Circle
                key={`sam-pt-${idx}`}
                x={cx}
                y={cy}
                radius={r}
                fill="#22c55e"
                stroke="#ffffff"
                strokeWidth={1.5 / scale}
                listening={false}
              />
            );
          }
          const arm = r;
          return (
            <Group key={`sam-pt-${idx}`} listening={false}>
              <Line
                points={[cx - arm, cy - arm, cx + arm, cy + arm]}
                stroke="#ef4444"
                strokeWidth={2 / scale}
                lineCap="round"
                listening={false}
              />
              <Line
                points={[cx - arm, cy + arm, cx + arm, cy - arm]}
                stroke="#ef4444"
                strokeWidth={2 / scale}
                lineCap="round"
                listening={false}
              />
            </Group>
          );
        })}

      {samSubTool === "scribble" &&
        samSessionScribbles &&
        samSessionScribbles.length > 0 &&
        samSessionScribbles.map((stroke, idx) => (
          <Line
            key={`sam-scribble-${idx}`}
            points={stroke.points.flatMap(([x, y]) => [x * imgW, y * imgH])}
            stroke={stroke.polarity === 1 ? "#22c55e" : "#ef4444"}
            strokeWidth={Math.max(2 / scale, stroke.width * Math.min(imgW, imgH))}
            lineCap="round"
            lineJoin="round"
            opacity={0.85}
            listening={false}
          />
        ))}

      {samSubTool === "exemplar" &&
        samSessionExemplars &&
        samSessionExemplars.length > 0 &&
        samSessionExemplars.map((se, idx) => {
          const [x1, y1, x2, y2] = se.bbox;
          const positive = se.polarity === 1;
          return (
            <Rect
              key={`sam-ex-${idx}`}
              x={x1 * imgW}
              y={y1 * imgH}
              width={(x2 - x1) * imgW}
              height={(y2 - y1) * imgH}
              stroke={positive ? "#22c55e" : "#ef4444"}
              strokeWidth={2 / scale}
              dash={positive ? undefined : [6 / scale, 4 / scale]}
              listening={false}
            />
          );
        })}

      {pendingDrawing && (
        <>
          {(pendingDrawing.kind === "polygon" || pendingDrawing.kind === "polyline") && (
            <Line
              points={pendingDrawing.points.flatMap(([x, y]) => [x * imgW, y * imgH])}
              closed={pendingDrawing.kind === "polygon"}
              stroke="oklch(0.65 0.18 75)"
              strokeWidth={2 / scale}
              dash={[5 / scale, 3 / scale]}
              fill={
                pendingDrawing.kind === "polygon"
                  ? hexToRgba("#f59e0b", annotationVisual.fillOpacity)
                  : undefined
              }
              lineCap="round"
              lineJoin="round"
              listening={false}
            />
          )}
          {pendingDrawing.kind === "keypoint" &&
            pendingDrawing.points
              .filter((point) => point.v > 0)
              .map((point, index) => (
                <Circle
                  key={`pending-keypoint-${index}`}
                  x={point.x * imgW}
                  y={point.y * imgH}
                  radius={4 / scale}
                  fill={hexToRgba("#f59e0b", 0.25)}
                  stroke="oklch(0.65 0.18 75)"
                  strokeWidth={2 / scale}
                  listening={false}
                />
              ))}
          {pendingDrawing.kind !== "polygon" &&
            pendingDrawing.kind !== "polyline" &&
            pendingDrawing.kind !== "keypoint" &&
            pendingDrawing.kind !== "raster_mask" && (
              <Rect
                x={pendingDrawing.geom.x * imgW}
                y={pendingDrawing.geom.y * imgH}
                width={pendingDrawing.geom.w * imgW}
                height={pendingDrawing.geom.h * imgH}
                stroke="oklch(0.65 0.18 75)"
                strokeWidth={2 / scale}
                dash={[5 / scale, 3 / scale]}
                fill={hexToRgba("#f59e0b", 0.1)}
                shadowColor="oklch(0.65 0.18 75)"
                shadowBlur={6 / scale}
                shadowOpacity={0.5}
                listening={false}
              />
            )}
          <Label
            x={pendingDrawing.geom.x * imgW}
            y={pendingDrawing.geom.y * imgH - 22 / scale}
            listening={false}
          >
            <Tag fill="oklch(0.65 0.18 75)" cornerRadius={3 / scale} />
            <Text
              text="? 待选类别"
              fill="white"
              fontSize={10.5 / scale}
              padding={4 / scale}
              fontFamily={BOX_LABEL_FONT_FAMILY}
            />
          </Label>
        </>
      )}
      {customMaskCursorActive && maskEditor && (
        <Group clipX={0} clipY={0} clipWidth={imgW} clipHeight={imgH} listening={false}>
          <Circle
            ref={maskCursorNodeRef}
            x={0}
            y={0}
            visible={maskCursorVisible}
            radius={maskEditor.radius}
            stroke={maskEditor.mode === "erase" ? "#64748b" : "#dc2626"}
            strokeWidth={1.5 / scale}
            dash={[4 / scale, 3 / scale]}
            listening={false}
          />
        </Group>
      )}
    </Layer>
  );
}
