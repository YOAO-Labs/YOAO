import { Suspense, lazy, useEffect } from "react";
import type { MediaGpuUnderlayProps } from "./MediaGpuUnderlay";

const AsyncMediaGpuUnderlay = lazy(() => import("./MediaGpuUnderlay"));

export interface LazyMediaGpuUnderlayProps extends MediaGpuUnderlayProps {
  readonly enabled: boolean;
}

export function LazyMediaGpuUnderlay({
  enabled,
  onPresentingChange,
  onPickControllerChange,
  ...rest
}: LazyMediaGpuUnderlayProps) {
  useEffect(() => {
    if (!enabled) {
      onPresentingChange?.(false, "legacy-canvas2d");
      onPickControllerChange?.(null);
    }
  }, [enabled, onPickControllerChange, onPresentingChange]);

  if (!enabled) return null;

  return (
    <Suspense fallback={null}>
      <AsyncMediaGpuUnderlay
        {...rest}
        onPresentingChange={onPresentingChange}
        onPickControllerChange={onPickControllerChange}
      />
    </Suspense>
  );
}
