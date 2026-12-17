import { memo, useCallback, useEffect, useMemo, useRef } from "react";
import { Rect, Group, Circle, Line } from "react-konva";
import type Konva from "konva";
import type { Keypoint, VideoPolygonGeometry, VideoRotatedBboxGeometry } from "@/types";
import { colorToHex, hexToRgba } from "./colors";
import { BOX_HANDLE_SCREEN_PX } from "./boxVisual";
import { screenToWorld } from "./shared/viewport/scaleCancel";
import { drawEvenOddShape } from "./shared/geometry/evenOddFill";
import type { VideoPixelSize } from "./videoKonvaCoordinates";
import type { ResizeDirection } from "./ResizeHandles";
import type { VideoDragState, VideoStageGeom } from "./videoStageTypes";
import { normalizeGeom } from "./videoStageGeometry";
import type { LiveVideoDragListener } from "./videoKonvaInteraction";

const HANDLE_DIRECTIONS: { dir: ResizeDirection; cx: number; cy: number; cursor: string }[] = [
  { dir: "nw", cx: 0, cy: 0, cursor: "nwse-resize" },
  { dir: "n", cx: 0.5, cy: 0, cursor: "ns-resize" },
  { dir: "ne", cx: 1, cy: 0, cursor: "nesw-resize" },
  { dir: "e", cx: 1, cy: 0.5, cursor: "ew-resize" },
  { dir: "se", cx: 1, cy: 1, cursor: "nwse-resize" },
  { dir: "s", cx: 0.5, cy: 1, cursor: "ns-resize" },
  { dir: "sw", cx: 0, cy: 1, cursor: "nesw-resize" },
  { dir: "w", cx: 0, cy: 0.5, cursor: "ew-resize" },
];

export type VideoHandleBox = { id: string; geom: VideoStageGeom; color: string };
export type VideoPreviewBox = { geom: VideoStageGeom; color: string };
export type VideoHandleObb = { id: string; geometry: VideoRotatedBboxGeometry; color: string };
export type VideoPreviewObb = { geometry: VideoRotatedBboxGeometry; color: string };
export type VideoHandleKeypoints = { id: string; points: Keypoint[]; color: string };
export type VideoPolyEditPreview = {
  id: string;
  points: [number, number][];
  holes?: VideoPolygonGeometry["holes"];
  open: boolean;
  color: string;
};

interface VideoKonvaInteractionLayerProps {
  size: VideoPixelSize;
  scale: number;
  drag: VideoDragState;
  subscribeLiveDrag?: (listener: LiveVideoDragListener) => () => void;
  handleBox: VideoHandleBox | null;
  preview: VideoPreviewBox | null;
  handleObb?: VideoHandleObb | null;
  previewObb?: VideoPreviewObb | null;
  handleKeypoints?: VideoHandleKeypoints | null;
  polyEditPreview?: VideoPolyEditPreview | null;
  onResizeHandlePointerDown: (
    dir: ResizeDirection,
    entryId: string,
    geom: VideoStageGeom,
    e: Konva.KonvaEventObject<PointerEvent>,
  ) => void;
  onObbResizePointerDown?: (
    dir: ResizeDirection,
    entryId: string,
    geometry: VideoRotatedBboxGeometry,
    e: Konva.KonvaEventObject<PointerEvent>,
  ) => void;
  onObbRotatePointerDown?: (
    entryId: string,
    geometry: VideoRotatedBboxGeometry,
    e: Konva.KonvaEventObject<PointerEvent>,
  ) => void;
  onKeypointPointerDown?: (
    entryId: string,
    nodeIdx: number,
    points: Keypoint[],
    e: Konva.KonvaEventObject<PointerEvent>,
  ) => void;
}

function VideoKonvaInteractionLayerComponent({
  size,
  scale,
  drag,
  subscribeLiveDrag,
  handleBox,
  preview,
  handleObb,
  previewObb,
  handleKeypoints,
  polyEditPreview,
  onResizeHandlePointerDown,
  onObbResizePointerDown,
  onObbRotatePointerDown,
  onKeypointPointerDown,
}: VideoKonvaInteractionLayerProps) {
  const groupRef = useRef<Konva.Group>(null);
  const previewRectRef = useRef<Konva.Rect>(null);
  const handleRectRefs = useRef<(Konva.Rect | null)[]>([]);
  const previewObbGroupRef = useRef<Konva.Group>(null);
  const previewObbRectRef = useRef<Konva.Rect>(null);
  const handleObbGroupRef = useRef<Konva.Group>(null);
  const handleObbRectRefs = useRef<(Konva.Rect | null)[]>([]);
  const handleObbStemRef = useRef<Konva.Line>(null);
  const handleObbKnobRef = useRef<Konva.Circle>(null);
  const keypointHandleRefs = useRef<(Konva.Circle | null)[]>([]);
  const polyLineRef = useRef<Konva.Line>(null);
  const polyDragSessionRef = useRef<VideoDragState>(null);
  const livePolyRef = useRef<{
    id: string;
    points: [number, number][];
    holes?: VideoPolygonGeometry["holes"];
  } | null>(null);
  if (drag !== polyDragSessionRef.current) {
    polyDragSessionRef.current = drag;
    livePolyRef.current = null;
  }
  const polyEditPreviewRef = useRef<VideoPolyEditPreview | null>(polyEditPreview ?? null);
  polyEditPreviewRef.current = polyEditPreview ?? null;

  const isDragging = Boolean(drag && drag.kind !== "pan");
  const handleSize = screenToWorld(BOX_HANDLE_SCREEN_PX, scale);
  const previewDash = useMemo(() => [screenToWorld(6, scale), screenToWorld(4, scale)], [scale]);
  const previewHex = preview ? colorToHex(preview.color) : "";
  const activeLivePoly =
    polyEditPreview && livePolyRef.current?.id === polyEditPreview.id ? livePolyRef.current : null;
  const effectivePolyPoints = activeLivePoly?.points ?? polyEditPreview?.points ?? null;
  const polyPointsFlat = useMemo(
    () =>
      effectivePolyPoints
        ? effectivePolyPoints.flatMap(([px, py]) => [px * size.w, py * size.h])
        : null,
    [effectivePolyPoints, size.w, size.h],
  );
  const hasPolyHoles = Boolean(
    polyEditPreview && !polyEditPreview.open && polyEditPreview.holes?.length,
  );
  const polySceneFunc = useCallback(
    (context: Konva.Context, shape: Konva.Shape) => {
      const previewState = polyEditPreviewRef.current;
      if (!previewState || previewState.open) return;
      const active = livePolyRef.current?.id === previewState.id ? livePolyRef.current : null;
      const points = active?.points ?? previewState.points;
      const holes = active?.holes ?? previewState.holes;
      if (!holes?.length) return;
      drawEvenOddShape(context, shape, [{ points, holes }], size.w, size.h);
    },
    [size.w, size.h],
  );

  useEffect(() => {
    if (!subscribeLiveDrag || !isDragging) return;
    return subscribeLiveDrag((live) => {
      if (!live) return;
      const layer = groupRef.current?.getLayer();
      if (!layer) return;

      if (live.kind === "move" || live.kind === "resize") {
        const g = live.current;
        const px = g.x * size.w;
        const py = g.y * size.h;
        const pw = g.w * size.w;
        const ph = g.h * size.h;
        previewRectRef.current?.setAttrs({ x: px, y: py, width: pw, height: ph });
        if (handleBox && handleBox.id === live.id) {
          const half = handleSize / 2;
          for (let i = 0; i < HANDLE_DIRECTIONS.length; i += 1) {
            const node = handleRectRefs.current[i];
            if (!node) continue;
            const d = HANDLE_DIRECTIONS[i];
            node.setAttrs({ x: px + pw * d.cx - half, y: py + ph * d.cy - half });
          }
        }
        layer.batchDraw();
        return;
      }

      if (live.kind === "draw" || live.kind === "samProbe") {
        if (live.kind === "samProbe" && live.mode !== "bbox" && live.mode !== "exemplar") return;
        const g = normalizeGeom(live.start, live.current);
        previewRectRef.current?.setAttrs({
          x: g.x * size.w,
          y: g.y * size.h,
          width: g.w * size.w,
          height: g.h * size.h,
        });
        layer.batchDraw();
        return;
      }

      if (live.kind === "obbMove" || live.kind === "obbResize" || live.kind === "obbRotate") {
        const g = live.current;
        const width = g.w * size.w;
        const height = g.h * size.h;
        const halfWidth = width / 2;
        const halfHeight = height / 2;
        const gx = g.cx * size.w;
        const gy = g.cy * size.h;
        previewObbGroupRef.current?.setAttrs({ x: gx, y: gy, rotation: g.angle });
        previewObbRectRef.current?.setAttrs({
          x: -halfWidth,
          y: -halfHeight,
          width,
          height,
        });
        if (handleObb && handleObb.id === live.id) {
          handleObbGroupRef.current?.setAttrs({ x: gx, y: gy, rotation: g.angle });
          const halfHandle = handleSize / 2;
          for (let i = 0; i < HANDLE_DIRECTIONS.length; i += 1) {
            const node = handleObbRectRefs.current[i];
            if (!node) continue;
            const d = HANDLE_DIRECTIONS[i];
            node.setAttrs({
              x: -halfWidth + width * d.cx - halfHandle,
              y: -halfHeight + height * d.cy - halfHandle,
            });
          }
          const rotationY = -halfHeight - screenToWorld(18, scale);
          handleObbStemRef.current?.points([0, -halfHeight, 0, rotationY]);
          handleObbKnobRef.current?.setAttrs({ x: 0, y: rotationY });
        }
        layer.batchDraw();
        return;
      }

      if (live.kind === "keypointNode") {
        if (handleKeypoints && handleKeypoints.id === live.id) {
          const pt = live.current[live.nodeIdx];
          const node = keypointHandleRefs.current[live.nodeIdx];
          if (pt && node) {
            node.setAttrs({ x: pt.x * size.w, y: pt.y * size.h });
          }
        }
        layer.batchDraw();
        return;
      }

      if (live.kind === "polyMove" || live.kind === "polyVertex") {
        livePolyRef.current = {
          id: live.id,
          points: live.current,
          holes: live.kind === "polyMove" ? live.currentHoles : polyEditPreviewRef.current?.holes,
        };
        const line = polyLineRef.current;
        if (line) {
          const pts = live.current;
          const flat = new Array<number>(pts.length * 2);
          for (let i = 0; i < pts.length; i += 1) {
            flat[i * 2] = pts[i][0] * size.w;
            flat[i * 2 + 1] = pts[i][1] * size.h;
          }
          line.points(flat);
        }
        layer.batchDraw();
      }
    });
  }, [
    subscribeLiveDrag,
    isDragging,
    size.w,
    size.h,
    scale,
    handleSize,
    handleBox,
    handleObb,
    handleKeypoints,
  ]);

  return (
    <Group ref={groupRef} name="interaction" listening={!isDragging}>
      {preview && (
        <Rect
          ref={previewRectRef}
          name={drag?.kind === "draw" ? "video-pending-draft" : "video-drag-preview"}
          x={preview.geom.x * size.w}
          y={preview.geom.y * size.h}
          width={preview.geom.w * size.w}
          height={preview.geom.h * size.h}
          stroke={previewHex}
          strokeWidth={screenToWorld(2, scale)}
          dash={previewDash}
          fill={hexToRgba(previewHex, 0.06)}
          perfectDrawEnabled={false}
          shadowForStrokeEnabled={false}
          listening={false}
        />
      )}
      {polyEditPreview && polyPointsFlat && (
        <Line
          ref={polyLineRef}
          name="video-poly-drag-preview"
          points={polyPointsFlat}
          closed={!polyEditPreview.open}
          fillRule={hasPolyHoles ? "evenodd" : undefined}
          sceneFunc={hasPolyHoles ? polySceneFunc : undefined}
          stroke={colorToHex(polyEditPreview.color)}
          strokeWidth={screenToWorld(2, scale)}
          dash={previewDash}
          fill={
            polyEditPreview.open ? undefined : hexToRgba(colorToHex(polyEditPreview.color), 0.14)
          }
          lineCap="round"
          lineJoin="round"
          perfectDrawEnabled={false}
          shadowForStrokeEnabled={false}
          listening={false}
        />
      )}
      {previewObb && (
        <Group
          ref={previewObbGroupRef}
          name="video-obb-drag-preview"
          x={previewObb.geometry.cx * size.w}
          y={previewObb.geometry.cy * size.h}
          rotation={previewObb.geometry.angle}
          listening={false}
        >
          <Rect
            ref={previewObbRectRef}
            x={-(previewObb.geometry.w * size.w) / 2}
            y={-(previewObb.geometry.h * size.h) / 2}
            width={previewObb.geometry.w * size.w}
            height={previewObb.geometry.h * size.h}
            stroke={colorToHex(previewObb.color)}
            strokeWidth={screenToWorld(2, scale)}
            dash={previewDash}
            fill={hexToRgba(colorToHex(previewObb.color), 0.06)}
            perfectDrawEnabled={false}
            shadowForStrokeEnabled={false}
          />
        </Group>
      )}
      {handleBox &&
        HANDLE_DIRECTIONS.map(({ dir, cx, cy, cursor }, idx) => (
          <Rect
            key={dir}
            ref={(el) => {
              handleRectRefs.current[idx] = el;
            }}
            name="video-resize-handle"
            x={(handleBox.geom.x + handleBox.geom.w * cx) * size.w - handleSize / 2}
            y={(handleBox.geom.y + handleBox.geom.h * cy) * size.h - handleSize / 2}
            width={handleSize}
            height={handleSize}
            fill="white"
            stroke={colorToHex(handleBox.color)}
            strokeWidth={screenToWorld(1.5, scale)}
            cornerRadius={screenToWorld(2, scale)}
            hitStrokeWidth={screenToWorld(6, scale)}
            perfectDrawEnabled={false}
            shadowForStrokeEnabled={false}
            onPointerDown={(e: Konva.KonvaEventObject<PointerEvent>) =>
              onResizeHandlePointerDown(dir, handleBox.id, handleBox.geom, e)
            }
            onMouseEnter={(e: Konva.KonvaEventObject<MouseEvent>) => {
              const stage = e.target.getStage();
              if (stage) stage.container().style.cursor = cursor;
            }}
            onMouseLeave={(e: Konva.KonvaEventObject<MouseEvent>) => {
              const stage = e.target.getStage();
              if (stage) stage.container().style.cursor = "";
            }}
          />
        ))}
      {handleObb &&
        (() => {
          const geometry = handleObb.geometry;
          const width = geometry.w * size.w;
          const height = geometry.h * size.h;
          const halfWidth = width / 2;
          const halfHeight = height / 2;
          const color = colorToHex(handleObb.color);
          const rotationY = -halfHeight - screenToWorld(18, scale);
          return (
            <Group
              ref={handleObbGroupRef}
              name="video-obb-handles"
              x={geometry.cx * size.w}
              y={geometry.cy * size.h}
              rotation={geometry.angle}
            >
              {HANDLE_DIRECTIONS.map(({ dir, cx, cy, cursor }, idx) => (
                <Rect
                  key={dir}
                  ref={(el) => {
                    handleObbRectRefs.current[idx] = el;
                  }}
                  x={-halfWidth + width * cx - handleSize / 2}
                  y={-halfHeight + height * cy - handleSize / 2}
                  width={handleSize}
                  height={handleSize}
                  fill="white"
                  stroke={color}
                  strokeWidth={screenToWorld(1.5, scale)}
                  cornerRadius={screenToWorld(2, scale)}
                  hitStrokeWidth={screenToWorld(6, scale)}
                  perfectDrawEnabled={false}
                  shadowForStrokeEnabled={false}
                  onPointerDown={(e) => onObbResizePointerDown?.(dir, handleObb.id, geometry, e)}
                  onMouseEnter={(e) => {
                    const stage = e.target.getStage();
                    if (stage) stage.container().style.cursor = cursor;
                  }}
                  onMouseLeave={(e) => {
                    const stage = e.target.getStage();
                    if (stage) stage.container().style.cursor = "";
                  }}
                />
              ))}
              <Line
                ref={handleObbStemRef}
                points={[0, -halfHeight, 0, rotationY]}
                stroke={color}
                strokeWidth={screenToWorld(1.5, scale)}
                perfectDrawEnabled={false}
                shadowForStrokeEnabled={false}
                listening={false}
              />
              <Circle
                ref={handleObbKnobRef}
                x={0}
                y={rotationY}
                radius={handleSize / 2}
                hitStrokeWidth={handleSize}
                fill="white"
                stroke={color}
                strokeWidth={screenToWorld(1.5, scale)}
                perfectDrawEnabled={false}
                shadowForStrokeEnabled={false}
                onPointerDown={(e) => onObbRotatePointerDown?.(handleObb.id, geometry, e)}
                onMouseEnter={(e) => {
                  const stage = e.target.getStage();
                  if (stage) stage.container().style.cursor = "grab";
                }}
                onMouseLeave={(e) => {
                  const stage = e.target.getStage();
                  if (stage) stage.container().style.cursor = "";
                }}
              />
            </Group>
          );
        })()}
      {handleKeypoints?.points.map((point, index) =>
        point.v === 0 ? null : (
          <Circle
            key={`keypoint-handle-${index}`}
            ref={(el) => {
              keypointHandleRefs.current[index] = el;
            }}
            name="video-keypoint-handle"
            x={point.x * size.w}
            y={point.y * size.h}
            radius={5 / scale}
            hitStrokeWidth={10 / scale}
            fill={point.v === 2 ? colorToHex(handleKeypoints.color) : "white"}
            stroke={colorToHex(handleKeypoints.color)}
            strokeWidth={1.5 / scale}
            perfectDrawEnabled={false}
            shadowForStrokeEnabled={false}
            onPointerDown={(e) =>
              onKeypointPointerDown?.(handleKeypoints.id, index, handleKeypoints.points, e)
            }
            onMouseEnter={(e) => {
              const stage = e.target.getStage();
              if (stage) stage.container().style.cursor = e.evt.altKey ? "pointer" : "grab";
            }}
            onMouseLeave={(e) => {
              const stage = e.target.getStage();
              if (stage) stage.container().style.cursor = "";
            }}
          />
        ),
      )}
    </Group>
  );
}

export const VideoKonvaInteractionLayer = memo(VideoKonvaInteractionLayerComponent);
