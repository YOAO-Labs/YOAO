import { lazy, Suspense } from "react";
import type { OfflineQueueDrawerProps } from "./OfflineQueueDrawerContent";

const LazyOfflineQueueDrawerContent = lazy(() => import("./OfflineQueueDrawerContent"));

export function OfflineQueueDrawer(props: OfflineQueueDrawerProps) {
  if (!props.open) return null;
  return (
    <Suspense fallback={null}>
      <LazyOfflineQueueDrawerContent {...props} />
    </Suspense>
  );
}
