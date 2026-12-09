export type WorkbenchCursorPoint = { x: number; y: number } | null;

export interface WorkbenchCursorStore {
  getSnapshot: () => WorkbenchCursorPoint;
  subscribe: (listener: () => void) => () => void;
  setCursor: (point: WorkbenchCursorPoint) => void;
  dispose: () => void;
}

export function createWorkbenchCursorStore(): WorkbenchCursorStore {
  let current: WorkbenchCursorPoint = null;
  let pending: WorkbenchCursorPoint = null;
  let hasPending = false;
  let rafId: number | null = null;
  const listeners = new Set<() => void>();

  const emit = () => {
    rafId = null;
    if (!hasPending) return;
    hasPending = false;
    const next = pending;
    if (current === next || (current && next && current.x === next.x && current.y === next.y)) {
      return;
    }
    current = next;
    for (const listener of listeners) listener();
  };

  return {
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setCursor: (point) => {
      pending = point;
      hasPending = true;
      if (listeners.size === 0) {
        current = point;
        hasPending = false;
        return;
      }
      if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
        emit();
        return;
      }
      if (rafId === null) {
        rafId = window.requestAnimationFrame(emit);
      }
    },
    dispose: () => {
      if (rafId !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(rafId);
      }
      rafId = null;
      hasPending = false;
      listeners.clear();
    },
  };
}
