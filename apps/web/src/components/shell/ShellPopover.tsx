import { lazy, Suspense } from "react";
import type { ShellPopoverPanelProps } from "./ShellPopoverPanel";

const LazyShellPopoverPanel = lazy(() => import("./ShellPopoverPanel"));

export const SHELL_POPOVER_HEADER_CLASS =
  "flex h-11 shrink-0 items-center gap-2 border-b border-border px-3.5 text-xs";

export function ShellPopover(props: ShellPopoverPanelProps) {
  return (
    <Suspense fallback={null}>
      <LazyShellPopoverPanel {...props} />
    </Suspense>
  );
}
