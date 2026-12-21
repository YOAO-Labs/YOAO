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
  onVectorBackendChange,
  onCamera3DProjectionBackendChange,
  ...rest
}: LazyMediaGpuUnderlayProps) {
  useEffect(() => {
    if (!enabled) {
      onPresentingChange?.(false, "legacy-canvas2d");
      onPickControllerChange?.(null);
      onVectorBackendChange?.("fallback");
      onCamera3DProjectionBackendChange?.("fallback");
    }
  }, [
    enabled,
    onCamera3DProjectionBackendChange,
    onPickControllerChange,
    onPresentingChange,
    onVectorBackendChange,
  ]);

  if (!enabled) return null;

  return (
    <Suspense fallback={null}>
      <AsyncMediaGpuUnderlay
        key={rest.forceWebGl2Fallback ? "webgl2" : "auto"}
        {...rest}
        onPresentingChange={onPresentingChange}
        onPickControllerChange={onPickControllerChange}
        onVectorBackendChange={onVectorBackendChange}
        onCamera3DProjectionBackendChange={onCamera3DProjectionBackendChange}
      />
    </Suspense>
  );
}
