import { describe, expect, it, vi } from "vitest";

import { createWorkbenchCursorStore } from "./workbenchCursorStore";

describe("createWorkbenchCursorStore", () => {
  it("coalesces rapid cursor updates into one notification per animation frame", () => {
    const callbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      callbacks.push(cb);
      return callbacks.length;
    });
    const store = createWorkbenchCursorStore();
    const listener = vi.fn();
    const unsub = store.subscribe(listener);

    store.setCursor({ x: 0.1, y: 0.2 });
    store.setCursor({ x: 0.3, y: 0.4 });
    store.setCursor({ x: 0.5, y: 0.6 });

    expect(listener).toHaveBeenCalledTimes(0);
    expect(callbacks).toHaveLength(1);

    callbacks[0](16);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).toEqual({ x: 0.5, y: 0.6 });

    unsub();
    store.dispose();
    vi.restoreAllMocks();
  });
});
