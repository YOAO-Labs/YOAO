import { lazy, Suspense } from "react";

const LazyVideoTrackComposeDialogContent = lazy(() => import("./VideoTrackComposeDialogContent"));

export type VideoTrackGapMode = "interpolate" | "outside";

interface VideoTrackComposeDialogProps {
  open: boolean;
  onCancel: () => void;
  onSubmit: (gapMode: VideoTrackGapMode) => void;
}

export function VideoTrackComposeDialog(props: VideoTrackComposeDialogProps) {
  if (!props.open) return null;
  return (
    <Suspense fallback={null}>
      <LazyVideoTrackComposeDialogContent {...props} />
    </Suspense>
  );
}
