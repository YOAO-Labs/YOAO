import { useEffect, useLayoutEffect, useRef, useCallback } from "react";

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
  return () => {
    window.removeEventListener("blur", reset);
    window.removeEventListener("pagehide", reset);
    document.removeEventListener("visibilitychange", visibility);
  };
}
