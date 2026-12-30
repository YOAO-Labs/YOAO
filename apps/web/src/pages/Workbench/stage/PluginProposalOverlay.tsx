import { memo } from "react";
import { Shape } from "react-konva";
import type { ProposalCandidateItemV1 } from "../../../api/pluginUi";

interface Props {
  candidates: readonly ProposalCandidateItemV1[];
  width: number;
  height: number;
  scale: number;
}

export const PluginProposalOverlay = memo(function PluginProposalOverlay({
  candidates,
  width,
  height,
  scale,
}: Props) {
  return (
    <Shape
      name="plugin-proposal-preview"
      listening={false}
      perfectDrawEnabled={false}
      stroke="#a855f7"
      strokeWidth={2.5 / scale}
      dash={[6 / scale, 4 / scale]}
      fill="rgba(168, 85, 247, 0.08)"
      sceneFunc={(ctx, shape) => {
        ctx.beginPath();
        for (const { geometry } of candidates) {
          if (geometry.type === "bbox") {
            ctx.rect(
              geometry.x * width,
              geometry.y * height,
              geometry.w * width,
              geometry.h * height,
            );
          } else if (geometry.type === "polygon") {
            const { points } = geometry;
            ctx.moveTo(points[0][0] * width, points[0][1] * height);
            for (let i = 1; i < points.length; i++) {
              ctx.lineTo(points[i][0] * width, points[i][1] * height);
            }
            ctx.closePath();
          }
        }
        ctx.fillStrokeShape(shape);
      }}
    />
  );
});
