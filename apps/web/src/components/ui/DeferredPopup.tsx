import { Suspense, useLayoutEffect, type ReactNode } from "react";

interface PendingPopupProps {
  cancel: () => void;
  trigger?: HTMLElement | null;
}

function PendingPopup({ cancel, trigger }: PendingPopupProps) {
  useLayoutEffect(() => {
    const abort = new AbortController();
    const options = { capture: true, signal: abort.signal };
    const cancelOutsideTrigger = (event: Event) => {
      if (event.target instanceof Node && trigger?.contains(event.target)) return;
      cancel();
    };
    document.addEventListener("pointerdown", cancelOutsideTrigger, options);
    document.addEventListener("focusin", cancelOutsideTrigger, options);
    document.addEventListener("keydown", cancel, options);
    return () => abort.abort();
  }, [cancel, trigger]);
  return null;
}

export function DeferredPopup({
  children,
  ...pending
}: PendingPopupProps & { children: ReactNode }) {
  return <Suspense fallback={<PendingPopup {...pending} />}>{children}</Suspense>;
}
