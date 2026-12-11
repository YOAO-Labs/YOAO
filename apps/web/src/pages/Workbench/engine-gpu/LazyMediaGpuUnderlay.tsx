import { Suspense, lazy, useEffect } from "react";
import type { MediaGpuUnderlayProps } from "./MediaGpuUnderlay";

const AsyncMediaGpuUnderlay = lazy(() => import("./MediaGpuUnderlay"));

export interface LazyMediaGpuUnderlayProps extends MediaGpuUnderlayProps {
  readonly enabled: boolean;
}

export function LazyMediaGpuUnderlay({
  enabled,
  onPresentingChange,
  ...rest
}: LazyMediaGpuUnderlayProps) {
  useEffect(() => {
    if (!enabled) {
      onPresentingChange?.(false, "legacy-canvas2d");
    }
  }, [enabled, onPresentingChange]);

  if (!enabled) return null;

  return (
    <Suspense fallback={null}>
      <AsyncMediaGpuUnderlay {...rest} onPresentingChange={onPresentingChange} />
    </Suspense>
  );
}
