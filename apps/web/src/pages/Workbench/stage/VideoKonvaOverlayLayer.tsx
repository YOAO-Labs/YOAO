import { memo, useEffect, useMemo, useRef } from "react";
import { Group, Rect, Label, Tag, Text, Shape } from "react-konva";
import type Konva from "konva";
import { classColor, colorToHex, hexToRgba } from "./colors";
import { fillAlpha, strokeWidthFor, type AnnotationVisualConfig } from "./annotationVisual";
import { screenToWorld } from "./shared/viewport/scaleCancel";
import { BOX_LABEL_FONT_FAMILY, BOX_LABEL_PAD_PX, labelOffsetWorld } from "./boxVisual";
import type { VideoPixelSize } from "./videoKonvaCoordinates";
import type { VideoLabelView } from "./videoFrameViews";
import type { VideoStageGeom } from "./videoStageTypes";

interface VideoKonvaOverlayLayerProps {
  pendingDraft?: { geom: VideoStageGeom; className: string } | null;
  labels: VideoLabelView[];
  size: VideoPixelSize;
  scale: number;
  visual: AnnotationVisualConfig;
  isPlaybackActive?: boolean;
  useBatchLabels?: boolean;
}

const playbackTextWidthCache = new Map<string, number>();

function measureCachedTextWidth(ctx: CanvasRenderingContext2D, font: string, text: string): number {
  const key = `${font}\0${text}`;
  const cached = playbackTextWidthCache.get(key);
  if (cached !== undefined) return cached;
  const width = ctx.measureText(text).width;
  if (playbackTextWidthCache.size > 2048) playbackTextWidthCache.clear();
  playbackTextWidthCache.set(key, width);
  return width;
}

function VideoKonvaOverlayLayerComponent({
  pendingDraft,
  labels,
  size,
  scale,
  visual,
  isPlaybackActive = false,
  useBatchLabels = false,
}: VideoKonvaOverlayLayerProps) {
  const labelFontSize = visual.labelFontSize / scale;
  const draftDash = useMemo(() => [6 / scale, 4 / scale], [scale]);
  const playbackGroupRef = useRef<Konva.Group>(null);
  const playbackDataRef = useRef({ labels, size, scale, visual, labelFontSize });
  playbackDataRef.current = { labels, size, scale, visual, labelFontSize };
  const batchActive = isPlaybackActive || useBatchLabels;

  useEffect(() => {
    if (batchActive) {
      playbackGroupRef.current?.getLayer()?.batchDraw();
    }
  }, [batchActive, labels, size, scale, visual, labelFontSize]);

  if (batchActive) {
    return (
      <Group ref={playbackGroupRef} name="overlay" listening={false}>
        {!isPlaybackActive &&
          pendingDraft &&
          (() => {
            const hex = colorToHex(classColor(pendingDraft.className));
            const g = pendingDraft.geom;
            return (
              <Rect
                name="video-pending-draft"
                x={g.x * size.w}
                y={g.y * size.h}
                width={g.w * size.w}
                height={g.h * size.h}
                stroke={hex}
                strokeWidth={screenToWorld(strokeWidthFor(false, visual), scale)}
                dash={draftDash}
                fill={hexToRgba(hex, fillAlpha(false, visual))}
                opacity={0.9}
                perfectDrawEnabled={false}
                shadowForStrokeEnabled={false}
                listening={false}
              />
            );
          })()}
        <Shape
          name="video-playback-labels-batch"
          listening={false}
          perfectDrawEnabled={false}
          sceneFunc={(context) => {
            const {
              labels: curLabels,
              size: curSize,
              scale: curScale,
              visual: curVisual,
              labelFontSize: fontSize,
            } = playbackDataRef.current;
            if (curLabels.length === 0) return;
            const ctx = context._context;
            const pad = BOX_LABEL_PAD_PX / curScale;
            const yOffset = labelOffsetWorld(curVisual.labelFontSize, curScale);
            const font = `${fontSize}px ${BOX_LABEL_FONT_FAMILY}`;
            const boxH = fontSize + pad * 2;
            ctx.save();
            ctx.font = font;
            ctx.textBaseline = "top";
            for (let i = 0; i < curLabels.length; i += 1) {
              const label = curLabels[i];
              const tw = measureCachedTextWidth(ctx, font, label.text);
              const x = label.geom.x * curSize.w;
              const y = label.geom.y * curSize.h - yOffset;
              const alpha = label.opacity ?? 1;
              if (alpha !== 1) ctx.globalAlpha = alpha;
              ctx.fillStyle = colorToHex(label.color);
              ctx.fillRect(x, y, tw + pad * 2, boxH);
              ctx.fillStyle = "#ffffff";
              ctx.fillText(label.text, x + pad, y + pad);
              if (alpha !== 1) ctx.globalAlpha = 1;
            }
            ctx.restore();
          }}
        />
      </Group>
    );
  }

  return (
    <Group name="overlay" listening={false}>
      {pendingDraft &&
        (() => {
          const hex = colorToHex(classColor(pendingDraft.className));
          const g = pendingDraft.geom;
          return (
            <Rect
              name="video-pending-draft"
              x={g.x * size.w}
              y={g.y * size.h}
              width={g.w * size.w}
              height={g.h * size.h}
              stroke={hex}
              strokeWidth={screenToWorld(strokeWidthFor(false, visual), scale)}
              dash={draftDash}
              fill={hexToRgba(hex, fillAlpha(false, visual))}
              opacity={0.9}
              perfectDrawEnabled={false}
              shadowForStrokeEnabled={false}
              listening={false}
            />
          );
        })()}
      {labels.map((label) => {
        const hex = colorToHex(label.color);
        return (
          <Label
            key={label.key}
            name="video-label"
            x={label.geom.x * size.w}
            y={label.geom.y * size.h - labelOffsetWorld(visual.labelFontSize, scale)}
            opacity={label.opacity ?? 1}
            listening={false}
          >
            <Tag fill={hex} cornerRadius={3 / scale} perfectDrawEnabled={false} />
            <Text
              text={label.text}
              fill="white"
              fontSize={labelFontSize}
              padding={BOX_LABEL_PAD_PX / scale}
              fontFamily={BOX_LABEL_FONT_FAMILY}
              perfectDrawEnabled={false}
            />
          </Label>
        );
      })}
    </Group>
  );
}

export const VideoKonvaOverlayLayer = memo(VideoKonvaOverlayLayerComponent);
