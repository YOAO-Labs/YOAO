import { Suspense, lazy, useEffect } from "react";
import type { VideoGpuUnderlayProps } from "./VideoGpuUnderlay";

const AsyncVideoGpuUnderlay = lazy(() => import("./VideoGpuUnderlay"));

export interface LazyVideoGpuUnderlayProps extends VideoGpuUnderlayProps {
  readonly enabled: boolean;
}

export function LazyVideoGpuUnderlay({
  enabled,
  onPresentingChange,
  onPickControllerChange,
  ...rest
}: LazyVideoGpuUnderlayProps) {
  useEffect(() => {
    if (!enabled) {
      onPresentingChange?.("none");
      onPickControllerChange?.(null);
    }
  }, [enabled, onPickControllerChange, onPresentingChange]);

  if (!enabled) return null;

  return (
    <Suspense fallback={null}>
      <AsyncVideoGpuUnderlay
        {...rest}
        onPresentingChange={onPresentingChange}
        onPickControllerChange={onPickControllerChange}
      />
    </Suspense>
  );
}
