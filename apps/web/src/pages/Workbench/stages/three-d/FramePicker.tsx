import { lazy, Suspense } from "react";
import type { FramePickerContentProps } from "./FramePickerContent";

const LazyFramePickerContent = lazy(() => import("./FramePickerContent"));

export type FramePickerMode = "propagate" | "interpolate";

export function FramePicker(props: FramePickerContentProps) {
  return (
    <Suspense fallback={null}>
      <LazyFramePickerContent {...props} />
    </Suspense>
  );
}
