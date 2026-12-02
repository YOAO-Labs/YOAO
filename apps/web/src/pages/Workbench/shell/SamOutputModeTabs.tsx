import { lazy, Suspense } from "react";
import type { TextOutputMode } from "../state/useInteractiveAI";

const LazySamOutputModeControl = lazy(() => import("./SamOutputModeControl"));

export function SamOutputModeTabs({
  value,
  onChange,
}: {
  value: TextOutputMode;
  onChange: (mode: TextOutputMode) => void;
}) {
  return (
    <Suspense fallback={null}>
      <LazySamOutputModeControl value={value} onChange={onChange} />
    </Suspense>
  );
}
