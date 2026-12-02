import { lazy, Suspense, type ReactNode } from "react";

const LazyShellPopoverPanel = lazy(() => import("./ShellPopoverPanel"));

export const SHELL_POPOVER_HEADER_CLASS =
  "flex h-11 shrink-0 items-center gap-2 border-b border-border px-3.5 text-xs";

export function ShellPopover({
  id,
  label,
  onClose,
  children,
}: {
  id: "performance" | "jobs" | "notifications";
  label: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Suspense fallback={null}>
      <LazyShellPopoverPanel id={id} label={label} onClose={onClose}>
        {children}
      </LazyShellPopoverPanel>
    </Suspense>
  );
}
