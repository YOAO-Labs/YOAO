import { memo, useEffect, useMemo, useRef } from "react";
import { Line, Circle, Rect, Ellipse, Group, Text, Shape } from "react-konva";
import type Konva from "konva";
import type { KeypointSchema } from "@/types";
import { useTheme } from "@/hooks/useTheme";
import { colorToHex, cssVarToHex, hexToRgba } from "./colors";
import { fillAlpha, strokeWidthFor, type AnnotationVisualConfig } from "./annotationVisual";
import { screenToWorld } from "./shared/viewport/scaleCancel";
import { VideoKonvaTrackShape } from "./VideoKonvaTrackShape";
import type { VideoPixelSize } from "./videoKonvaCoordinates";
import type { VideoEntryView, VideoGhostView, VideoTrackPreviewView } from "./videoFrameViews";
import type { VideoDragState } from "./videoStageTypes";
import { keypointColorByIndex } from "./ImageStageShapes";

const TRACK_KEYFRAME_DOT_RADIUS = 0.0038;
const TRACK_OCCLUDED_DOT_RADIUS = 0.0052;

interface VideoKonvaTracksLayerProps {
  entries: VideoEntryView[];
  pointDrag?: Extract<VideoDragState, { kind: "polyMove" | "polyVertex" }> | null;
  hiddenEntryId?: string | null;
  previews: VideoTrackPreviewView[];
  ghost: VideoGhostView | null;
  carryOverGhosts?: VideoGhostView[];
  size: VideoPixelSize;
  scale: number;
  visual: AnnotationVisualConfig;
  keypointSchema?: KeypointSchema | null;
  isPlaybackActive?: boolean;
}

function VideoKonvaTracksLayerComponent({
  entries,
  pointDrag,
  hiddenEntryId = null,
  previews,
  ghost,
  carryOverGhosts,
  size,
  scale,
  visual,
  keypointSchema,
  isPlaybackActive = false,
}: VideoKonvaTracksLayerProps) {
  const { resolved: theme } = useTheme();
  const occludedDotFill = useMemo(() => cssVarToHex("--sc-canvas-surface", theme), [theme]);
  const previewDash = useMemo(() => [4 / scale, 4 / scale], [scale]);
  const ghostDash = useMemo(() => [6 / scale, 4 / scale], [scale]);
  const uncertaintyDash = useMemo(() => [3 / scale, 5 / scale], [scale]);
  const playbackGroupRef = useRef<Konva.Group>(null);
  const playbackDataRef = useRef({
    entries,
    previews,
    size,
    scale,
    visual,
    keypointSchema,
    occludedDotFill,
  });
  playbackDataRef.current = {
    entries,
    previews,
    size,
    scale,
    visual,
    keypointSchema,
    occludedDotFill,
  };

  useEffect(() => {
    if (isPlaybackActive) {
      playbackGroupRef.current?.getLayer()?.batchDraw();
    }
  }, [isPlaybackActive, entries, previews, size, scale, visual, keypointSchema, occludedDotFill]);

  const flattenedPreviews = useMemo(
    () =>
      isPlaybackActive
        ? []
        : previews.map((preview) => ({
            preview,
            flatPoints: preview.points.flatMap((p) => [p.x * size.w, p.y * size.h]),
          })),
    [isPlaybackActive, previews, size.w, size.h],
  );

  if (isPlaybackActive) {
    return (
      <Group ref={playbackGroupRef} name="tracks" listening={false}>
        <Shape
          name="video-playback-tracks-batch"
          listening={false}
          perfectDrawEnabled={false}
          sceneFunc={(context) => {
            const {
              entries: curEntries,
              previews: curPreviews,
              size: curSize,
              scale: curScale,
              visual: curVisual,
              keypointSchema: curSchema,
            } = playbackDataRef.current;
            const ctx = context._context;
            const w = curSize.w;
            const h = curSize.h;
            const invScale = curScale > 0 ? 1 / curScale : 1;

            for (let i = 0; i < curPreviews.length; i += 1) {
              const pv = curPreviews[i];
              const pts = pv.points;
              if (pts.length === 0 || (pts.length === 1 && !pv.selected)) continue;
              const hex = colorToHex(pv.color);
              ctx.save();
              ctx.beginPath();
              ctx.moveTo(pts[0].x * w, pts[0].y * h);
              for (let j = 1; j < pts.length; j += 1) {
                ctx.lineTo(pts[j].x * w, pts[j].y * h);
              }
              ctx.strokeStyle = hex;
              ctx.lineWidth = (pv.selected ? 2.5 : 1.5) * invScale;
              ctx.lineCap = "round";
              ctx.lineJoin = "round";
              ctx.globalAlpha = pv.selected ? 0.82 : 0.42;
              if (!pv.selected) ctx.setLineDash([4 * invScale, 4 * invScale]);
              ctx.stroke();
              ctx.restore();
            }

            const normalSw = screenToWorld(strokeWidthFor(false, curVisual), curScale);
            const selectedSw = screenToWorld(strokeWidthFor(true, curVisual), curScale);
            const dashArr = [6 * invScale, 4 * invScale];
            for (let i = 0; i < curEntries.length; i += 1) {
              const e = curEntries[i];
              const hex = colorToHex(e.color);
              const sw = e.selected ? selectedSw : normalSw;
              if (e.rotatedBbox) {
                const g = e.rotatedBbox;
                const rw = g.w * w;
                const rh = g.h * h;
                ctx.save();
                ctx.translate(g.cx * w, g.cy * h);
                ctx.rotate((g.angle * Math.PI) / 180);
                ctx.fillStyle = hexToRgba(
                  hex,
                  e.selected ? curVisual.fillOpacitySelected : curVisual.fillOpacity,
                );
                ctx.strokeStyle = hex;
                ctx.lineWidth = sw;
                ctx.fillRect(-rw / 2, -rh / 2, rw, rh);
                ctx.strokeRect(-rw / 2, -rh / 2, rw, rh);
                ctx.restore();
                continue;
              }
              if (e.keypoints) {
                const edges = curSchema?.edges ?? [];
                ctx.save();
                ctx.strokeStyle = hex;
                ctx.lineWidth = sw;
                for (let k = 0; k < edges.length; k += 1) {
                  const [from, to] = edges[k];
                  const a = e.keypoints[from];
                  const b = e.keypoints[to];
                  if (!a || !b || a.v === 0 || b.v === 0) continue;
                  ctx.globalAlpha = a.v === 1 || b.v === 1 ? 0.6 : 1;
                  ctx.beginPath();
                  ctx.moveTo(a.x * w, a.y * h);
                  ctx.lineTo(b.x * w, b.y * h);
                  ctx.stroke();
                }
                ctx.globalAlpha = 1;
                const radius = (e.selected ? 5 : 4) * invScale;
                for (let k = 0; k < e.keypoints.length; k += 1) {
                  const pt = e.keypoints[k];
                  const kpColor = keypointColorByIndex(k, curSchema);
                  ctx.beginPath();
                  ctx.arc(pt.x * w, pt.y * h, pt.v === 0 ? radius * 0.6 : radius, 0, Math.PI * 2);
                  ctx.fillStyle =
                    pt.v === 2 ? kpColor : pt.v === 1 ? "white" : hexToRgba(kpColor, 0.25);
                  ctx.fill();
                  if (pt.v !== 0) {
                    ctx.strokeStyle = kpColor;
                    ctx.lineWidth = 1.5 * invScale;
                    ctx.stroke();
                  }
                }
                ctx.restore();
                continue;
              }
              if (e.points && e.points.length >= (e.open ? 2 : 3)) {
                ctx.save();
                ctx.beginPath();
                ctx.moveTo(e.points[0][0] * w, e.points[0][1] * h);
                for (let p = 1; p < e.points.length; p += 1) {
                  ctx.lineTo(e.points[p][0] * w, e.points[p][1] * h);
                }
                if (!e.open) {
                  ctx.closePath();
                  ctx.fillStyle = hexToRgba(hex, fillAlpha(e.selected, curVisual));
                  ctx.fill();
                }
                ctx.strokeStyle = hex;
                ctx.lineWidth = sw;
                ctx.lineCap = "round";
                ctx.lineJoin = "round";
                if (e.dashed) ctx.setLineDash(dashArr);
                ctx.stroke();
                ctx.restore();
                continue;
              }
              const rx = e.geom.x * w;
              const ry = e.geom.y * h;
              const rw = e.geom.w * w;
              const rh = e.geom.h * h;
              ctx.fillStyle = hexToRgba(hex, fillAlpha(e.selected, curVisual));
              ctx.fillRect(rx, ry, rw, rh);
              ctx.strokeStyle = hex;
              ctx.lineWidth = sw;
              if (e.dashed) {
                ctx.save();
                ctx.setLineDash(dashArr);
                ctx.strokeRect(rx, ry, rw, rh);
                ctx.restore();
              } else {
                ctx.strokeRect(rx, ry, rw, rh);
              }
              if (e.predicted) {
                const badge = 6 * invScale;
                ctx.fillStyle = "#8b5cf6";
                ctx.fillRect(rx, ry, badge, badge);
              }
            }
          }}
        />
      </Group>
    );
  }

  return (
    <Group name="tracks" listening={false}>
      {flattenedPreviews.map(({ preview, flatPoints }) => {
        if (preview.points.length === 0) return null;
        if (preview.points.length === 1 && !preview.selected) return null;
        const hex = colorToHex(preview.color);
        return (
          <Line
            key={`preview-line-${preview.key}`}
            name="video-track-path-preview"
            points={flatPoints}
            stroke={hex}
            strokeWidth={(preview.selected ? 2.5 : 1.5) / scale}
            dash={preview.selected ? undefined : previewDash}
            lineCap="round"
            lineJoin="round"
            opacity={preview.selected ? 0.82 : 0.42}
            perfectDrawEnabled={false}
            shadowForStrokeEnabled={false}
            listening={false}
          />
        );
      })}
      {previews.flatMap((preview) =>
        preview.selected
          ? preview.points.map((p) => {
              const hex = colorToHex(preview.color);
              return (
                <Circle
                  key={`kf-${preview.key}-${p.frame}`}
                  name="video-track-keyframe-dot"
                  x={p.x * size.w}
                  y={p.y * size.h}
                  radius={
                    (p.occluded ? TRACK_OCCLUDED_DOT_RADIUS : TRACK_KEYFRAME_DOT_RADIUS) * size.w
                  }
                  fill={p.occluded ? occludedDotFill : hex}
                  stroke={hex}
                  strokeWidth={1.5 / scale}
                  opacity={0.82}
                  listening={false}
                />
              );
            })
          : [],
      )}
      {entries.map((entry) => {
        if (hiddenEntryId && entry.id === hiddenEntryId) return null;
        if (entry.rotatedBbox) {
          const geometry = entry.rotatedBbox;
          const hex = colorToHex(entry.color);
          return (
            <Group
              key={entry.key}
              name="video-rotated-box"
              x={geometry.cx * size.w}
              y={geometry.cy * size.h}
              rotation={geometry.angle}
            >
              <Rect
                x={-(geometry.w * size.w) / 2}
                y={-(geometry.h * size.h) / 2}
                width={geometry.w * size.w}
                height={geometry.h * size.h}
                stroke={hex}
                strokeWidth={screenToWorld(strokeWidthFor(entry.selected, visual), scale)}
                fill={hexToRgba(
                  hex,
                  entry.selected ? visual.fillOpacitySelected : visual.fillOpacity,
                )}
                shadowEnabled={entry.selected}
                shadowColor={hex}
                shadowBlur={8 / scale}
                listening={false}
              />
            </Group>
          );
        }
        if (entry.keypoints) {
          const edges = keypointSchema?.edges ?? [];
          return (
            <Group key={entry.key} name="video-keypoints" listening={false}>
              {edges.map(([from, to], index) => {
                const a = entry.keypoints?.[from];
                const b = entry.keypoints?.[to];
                if (!a || !b || a.v === 0 || b.v === 0) return null;
                return (
                  <Line
                    key={`edge-${index}`}
                    points={[a.x * size.w, a.y * size.h, b.x * size.w, b.y * size.h]}
                    stroke={colorToHex(entry.color)}
                    strokeWidth={screenToWorld(strokeWidthFor(entry.selected, visual), scale)}
                    opacity={a.v === 1 || b.v === 1 ? 0.6 : 1}
                  />
                );
              })}
              {entry.keypoints.map((point, index) => {
                const color = keypointColorByIndex(index, keypointSchema);
                const radius = (entry.selected ? 5 : 4) / scale;
                return (
                  <Group key={`point-${index}`}>
                    <Circle
                      x={point.x * size.w}
                      y={point.y * size.h}
                      radius={point.v === 0 ? radius * 0.6 : radius}
                      fill={
                        point.v === 2 ? color : point.v === 1 ? "white" : hexToRgba(color, 0.25)
                      }
                      stroke={point.v === 0 ? undefined : color}
                      strokeWidth={1.5 / scale}
                      shadowEnabled={entry.selected && point.v > 0}
                      shadowColor={color}
                      shadowBlur={6 / scale}
                    />
                    {entry.selected && point.v > 0 && keypointSchema?.nodes[index]?.name && (
                      <Text
                        x={point.x * size.w + radius + 2 / scale}
                        y={point.y * size.h - visual.labelFontSize / (2 * scale)}
                        text={keypointSchema.nodes[index].name}
                        fill={color}
                        fontSize={(visual.labelFontSize - 1) / scale}
                      />
                    )}
                  </Group>
                );
              })}
            </Group>
          );
        }
        const editing = pointDrag?.id === entry.id ? pointDrag : null;
        return (
          <VideoKonvaTrackShape
            key={entry.key}
            geom={entry.geom}
            points={editing?.current ?? entry.points}
            holes={editing?.kind === "polyMove" ? editing.currentHoles : entry.holes}
            open={entry.open}
            color={entry.color}
            dashed={!!editing || entry.dashed}
            predicted={entry.predicted}
            selected={entry.selected}
            size={size}
            scale={scale}
            visual={visual}
          />
        );
      })}
      {ghost && ghost.points && (
        <Line
          name="video-track-ghost"
          points={ghost.points.flatMap(([px, py]) => [px * size.w, py * size.h])}
          closed={!ghost.open}
          stroke={colorToHex(ghost.color)}
          strokeWidth={screenToWorld(strokeWidthFor(false, visual), scale)}
          dash={ghostDash}
          lineCap="round"
          lineJoin="round"
          fill={ghost.open ? undefined : hexToRgba(colorToHex(ghost.color), 0.05)}
          opacity={0.6}
          perfectDrawEnabled={false}
          shadowForStrokeEnabled={false}
          listening={false}
        />
      )}
      {ghost &&
        !ghost.points &&
        (() => {
          const hex = colorToHex(ghost.color);
          const stroke = screenToWorld(strokeWidthFor(false, visual), scale);
          const cx = (ghost.geom.x + ghost.geom.w / 2) * size.w;
          const cy = (ghost.geom.y + ghost.geom.h / 2) * size.h;
          const ellipse = ghost.uncertainty ? (
            <Ellipse
              name="video-track-ghost-uncertainty"
              x={cx}
              y={cy}
              radiusX={(ghost.geom.w / 2) * size.w + 2 * ghost.uncertainty.sx * size.w}
              radiusY={(ghost.geom.h / 2) * size.h + 2 * ghost.uncertainty.sy * size.h}
              stroke={hex}
              strokeWidth={stroke}
              dash={uncertaintyDash}
              opacity={0.3}
              perfectDrawEnabled={false}
              shadowForStrokeEnabled={false}
              listening={false}
            />
          ) : null;
          return (
            <>
              {ellipse}
              <Rect
                name="video-track-ghost"
                x={ghost.geom.x * size.w}
                y={ghost.geom.y * size.h}
                width={ghost.geom.w * size.w}
                height={ghost.geom.h * size.h}
                stroke={hex}
                strokeWidth={stroke}
                dash={ghostDash}
                fill={hexToRgba(hex, 0.05)}
                opacity={0.6}
                perfectDrawEnabled={false}
                shadowForStrokeEnabled={false}
                listening={false}
              />
            </>
          );
        })()}
      {(carryOverGhosts ?? []).map((g) => {
        const hex = colorToHex(g.color);
        const stroke = screenToWorld(strokeWidthFor(false, visual), scale);
        if (g.points) {
          return (
            <Line
              key={`carryover-${g.id}`}
              name="video-track-carryover-ghost"
              points={g.points.flatMap(([px, py]) => [px * size.w, py * size.h])}
              closed={!g.open}
              stroke={hex}
              strokeWidth={stroke}
              dash={uncertaintyDash}
              lineCap="round"
              lineJoin="round"
              opacity={0.34}
              perfectDrawEnabled={false}
              shadowForStrokeEnabled={false}
              listening={false}
            />
          );
        }
        return (
          <Rect
            key={`carryover-${g.id}`}
            name="video-track-carryover-ghost"
            x={g.geom.x * size.w}
            y={g.geom.y * size.h}
            width={g.geom.w * size.w}
            height={g.geom.h * size.h}
            stroke={hex}
            strokeWidth={stroke}
            dash={uncertaintyDash}
            opacity={0.34}
            perfectDrawEnabled={false}
            shadowForStrokeEnabled={false}
            listening={false}
          />
        );
      })}
    </Group>
  );
}

export const VideoKonvaTracksLayer = memo(VideoKonvaTracksLayerComponent);
