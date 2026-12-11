import { Suspense, lazy, useEffect } from "react";
import type { VideoGpuUnderlayProps } from "./VideoGpuUnderlay";

const AsyncVideoGpuUnderlay = lazy(() => import("./VideoGpuUnderlay"));

export interface LazyVideoGpuUnderlayProps extends VideoGpuUnderlayProps {
  readonly enabled: boolean;
}

export function LazyVideoGpuUnderlay({
  enabled,
  onPresentingChange,
  ...rest
}: LazyVideoGpuUnderlayProps) {
  useEffect(() => {
    if (!enabled) {
      onPresentingChange?.(false, "legacy-canvas2d");
    }
  }, [enabled, onPresentingChange]);

  if (!enabled) return null;

  return (
    <Suspense fallback={null}>
      <AsyncVideoGpuUnderlay {...rest} onPresentingChange={onPresentingChange} />
    </Suspense>
  );
}
