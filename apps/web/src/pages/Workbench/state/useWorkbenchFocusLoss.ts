import { useEffect, useLayoutEffect, useRef, useCallback } from "react";
import { getDesktopBridge, shouldResetOnDesktopFocusEvent } from "@/api/desktopBridge";

export function useWorkbenchFocusLoss(cancel: () => void) {
  const latest = useRef(cancel);
  useLayoutEffect(() => {
    latest.current = cancel;
  });
  const reset = useCallback(() => latest.current(), []);
  useEffect(() => listenForWorkbenchFocusLoss(reset), [reset]);
  return reset;
}

export function listenForWorkbenchFocusLoss(reset: () => void) {
  const visibility = () => {
    if (document.hidden) reset();
  };
  window.addEventListener("blur", reset);
  window.addEventListener("pagehide", reset);
  document.addEventListener("visibilitychange", visibility);
  const bridge = getDesktopBridge();
  const unsubDesktop =
    typeof bridge?.onFocusState === "function"
      ? bridge.onFocusState((event) => {
          if (shouldResetOnDesktopFocusEvent(event)) reset();
        })
      : () => {};
  return () => {
    window.removeEventListener("blur", reset);
    window.removeEventListener("pagehide", reset);
    document.removeEventListener("visibilitychange", visibility);
    unsubDesktop();
  };
}
