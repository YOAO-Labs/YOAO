import { lazy, Suspense } from "react";
import type { VideoTrackColorPickerProps } from "./VideoTrackColorPickerContent";

const LazyVideoTrackColorPickerContent = lazy(() => import("./VideoTrackColorPickerContent"));

export function VideoTrackColorPicker(props: VideoTrackColorPickerProps) {
  return (
    <Suspense fallback={null}>
      <LazyVideoTrackColorPickerContent {...props} />
    </Suspense>
  );
}
