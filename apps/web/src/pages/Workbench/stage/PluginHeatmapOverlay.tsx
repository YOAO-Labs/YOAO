import { memo, useMemo } from "react";
import { Image as KonvaImage } from "react-konva";
import type { ActivePluginHeatmap } from "../state/useWorkbenchPluginBridge";
import { computeHeatmapPlacement, renderHeatmapToCanvas } from "./pluginHeatmapRender";

interface SingleHeatmapItemProps {
  item: ActivePluginHeatmap;
  imgW: number;
  imgH: number;
}

const SinglePluginHeatmap = memo(function SinglePluginHeatmap({
  item,
  imgW,
  imgH,
}: SingleHeatmapItemProps) {
  const rendered = useMemo(() => {
    try {
      const placement = computeHeatmapPlacement(
        item.heatmap.transform,
        item.heatmap.width,
        item.heatmap.height,
      );
      const canvas = renderHeatmapToCanvas(item.heatmap, item.display.colormap);
      return { placement, canvas };
    } catch {
      return null;
    }
  }, [item.heatmap, item.display.colormap]);

  if (!rendered || !item.display.visible || item.display.opacity <= 0) return null;
  const { placement, canvas } = rendered;
  const scaleToStageX = imgW > 0 ? imgW / item.heatmap.transform.source_width : 1;
  const scaleToStageY = imgH > 0 ? imgH / item.heatmap.transform.source_height : 1;

  return (
    <KonvaImage
      name={`plugin-heatmap-${item.resultRef}`}
      image={canvas}
      x={placement.dstX * scaleToStageX}
      y={placement.dstY * scaleToStageY}
      width={placement.dstW * scaleToStageX}
      height={placement.dstH * scaleToStageY}
      crop={{
        x: placement.srcX,
        y: placement.srcY,
        width: placement.srcW,
        height: placement.srcH,
      }}
      opacity={Math.min(1, Math.max(0, item.display.opacity))}
      listening={false}
      perfectDrawEnabled={false}
    />
  );
});

export interface PluginHeatmapOverlayProps {
  heatmaps: readonly ActivePluginHeatmap[];
  width: number;
  height: number;
}

export const PluginHeatmapOverlay = memo(function PluginHeatmapOverlay({
  heatmaps,
  width,
  height,
}: PluginHeatmapOverlayProps) {
  if (heatmaps.length === 0 || width <= 0 || height <= 0) return null;
  return (
    <>
      {heatmaps.map((item) => (
        <SinglePluginHeatmap key={item.resultRef} item={item} imgW={width} imgH={height} />
      ))}
    </>
  );
});
