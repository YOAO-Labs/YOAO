import { lazy, Suspense } from "react";
import type { VideoPropagateDirection } from "../state/videoTrackCommands";

const LazyVideoKeyframesPropagateDialogContent = lazy(
  () => import("./VideoKeyframesPropagateDialogContent"),
);

export interface VideoKeyframesPropagateSubmit {
  direction: VideoPropagateDirection;
  count: number;
  overwrite: boolean;
}

interface VideoKeyframesPropagateDialogProps {
  open: boolean;
  frameIndex: number;
  userId?: string | null;
  samplingStep?: number;
  overwriteOverride?: boolean | null;
  onCancel: () => void;
  onSubmit: (payload: VideoKeyframesPropagateSubmit) => void;
}

export function VideoKeyframesPropagateDialog(props: VideoKeyframesPropagateDialogProps) {
  if (!props.open) return null;
  return (
    <Suspense fallback={null}>
      <LazyVideoKeyframesPropagateDialogContent {...props} />
    </Suspense>
  );
}
