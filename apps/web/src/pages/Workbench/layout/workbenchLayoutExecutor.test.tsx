import { act, render } from "@testing-library/react";
import { DockviewReact, type DockviewApi, type IDockviewPanelProps } from "dockview-react";
import { describe, expect, it, vi } from "vitest";

import { createWorkbenchLayoutExecutor } from "./workbenchLayoutExecutor";
import { createWorkspacePreset } from "./workbenchLayoutPresets";

const BOUNDS = { width: 1600, height: 900 };

function mountExecutor() {
  let api: DockviewApi | null = null;
  const components = {
    "workbench-panel": ({ api: panelApi }: IDockviewPanelProps) => <div data-panel={panelApi.id} />,
  };
  const view = render(
    <div>
      <DockviewReact
        components={components}
        onReady={(event) => {
          api = event.api;
          event.api.layout(BOUNDS.width, BOUNDS.height);
        }}
      />
    </div>,
  );
  if (!api) throw new Error("Dockview did not initialize");
  const resolvedApi = api as DockviewApi;
  const executor = createWorkbenchLayoutExecutor(resolvedApi, () => BOUNDS);
  const preset = createWorkspacePreset("standard", BOUNDS, "annotate:3d");
  act(() => {
    executor.setPresentation(preset);
    resolvedApi.fromJSON(structuredClone(preset.layout), { reuseExistingPanels: true });
    executor.setReturns(preset.returns, preset);
    const canvas = resolvedApi.groups.find((group) => group.id === "canvas");
    if (canvas) {
      canvas.api.locked = true;
      canvas.header.hidden = true;
    }
    const parking = resolvedApi.groups.find((group) => group.id === "parking");
    if (parking) {
      parking.api.locked = "no-drop-target";
      parking.header.hidden = true;
      parking.api.setVisible(false);
    }
  });
  return { api: resolvedApi, executor, unmount: view.unmount };
}

describe("floating workbench panels", () => {
  function measureOverlay() {
    const measure = HTMLElement.prototype.getBoundingClientRect;
    return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (!this.classList.contains("dv-resize-container")) return measure.call(this);
      const { left, top, width, height } = this.style;
      return new DOMRect(parseFloat(left), parseFloat(top), parseFloat(width), parseFloat(height));
    });
  }

  it("returns a detached tab to its group and preserves its siblings", () => {
    const overlay = measureOverlay();
    const { api, executor, unmount } = mountExecutor();
    try {
      act(() => executor.tab("tri-view", "discussion"));
      const group = api.getPanel("discussion")!.group;
      const order = group.panels.map((panel) => panel.id);
      expect(group.activePanel?.id).toBe("tri-view");
      act(() => executor.float("tri-view"));
      expect(api.getPanel("tri-view")!.group.api.location.type).toBe("floating");
      expect(executor.isVisible("history")).toBe(true);
      act(() => executor.redock("tri-view"));
      expect(group.panels.map((panel) => panel.id)).toEqual(order);
      expect(group.activePanel?.id).toBe("tri-view");
      expect(executor.capture().layout.floatingGroups).toBeUndefined();
    } finally {
      unmount();
      overlay.mockRestore();
    }
  });

  it("restores a standalone dock after saving and reloading a floating layout", () => {
    const overlay = measureOverlay();
    const { api, executor, unmount } = mountExecutor();
    try {
      const original = api.getPanel("task-queue")!.group.id;
      act(() => executor.float("task-queue"));
      const snapshot = executor.capture();
      act(() => executor.restore(snapshot));
      act(() => executor.redock("task-queue"));
      expect(api.getPanel("task-queue")!.group.id).toBe(original);
      expect(api.getPanel("task-queue")!.group.api.location.type).toBe("grid");
      expect(executor.isVisible("class-palette")).toBe(true);
      expect(executor.capture().layout.floatingGroups).toBeUndefined();
    } finally {
      unmount();
      overlay.mockRestore();
    }
  });

  it("adds hidden cameras to the selected group without creating a separate dock", () => {
    const { api, executor, unmount } = mountExecutor();
    try {
      const group = api.getPanel("inspector")!.group;
      act(() => executor.tab("camera-view", "inspector"));
      expect(executor.getCameraDisplayState()).toBe("docked");
      expect(group.activePanel?.id).toBe("camera-view");
      act(() => executor.setCameraPresentation("floating"));
      expect(executor.getCameraDisplayState()).toBe("floating");
      expect(group.activePanel?.id).toBe("inspector");
      act(() => executor.setCameraPresentation("docked"));
      expect(group.activePanel?.id).toBe("camera-view");
    } finally {
      unmount();
    }
  });
});

describe("workbenchLayoutExecutor camera dock and sidebar alignment", () => {
  it("tracks docked-collapsed state across right sidebar collapse and expand without leaking floating cameras", () => {
    const { api, executor, unmount } = mountExecutor();
    try {
      expect(executor.getCameraDisplayState()).toBe("hidden");
      expect(executor.getSides().right).toBe("open");

      act(() => executor.show("camera-view"));
      expect(executor.getCameraDisplayState()).toBe("floating");

      act(() => executor.setCameraPresentation("docked"));
      expect(executor.getCameraPresentation()).toBe("docked");
      expect(executor.getCameraDisplayState()).toBe("docked");
      expect(executor.isVisible("camera-view")).toBe(true);
      const dockedWidth = api.getPanel("camera-view")!.group.api.width;
      expect(dockedWidth).toBeGreaterThan(100);

      act(() => executor.toggleSide("right"));
      expect(executor.getSides().right).toBe("collapsed");
      expect(executor.getCameraPresentation()).toBe("docked");
      expect(executor.getCameraDisplayState()).toBe("docked-collapsed");
      expect(executor.isVisible("camera-view")).toBe(false);

      act(() => executor.toggleSide("right"));
      expect(executor.getSides().right).toBe("open");
      expect(executor.getCameraDisplayState()).toBe("docked");
      expect(executor.isVisible("camera-view")).toBe(true);
      expect(
        Math.abs(api.getPanel("camera-view")!.group.api.width - dockedWidth),
      ).toBeLessThanOrEqual(1);
    } finally {
      unmount();
    }
  });

  it("floats a collapsed docked camera panel without corrupting saved dock width and reveals the whole side when re-docked", () => {
    const { api, executor, unmount } = mountExecutor();
    try {
      act(() => executor.setCameraPresentation("docked"));
      const dockedWidth = api.getPanel("camera-view")!.group.api.width;
      act(() => executor.toggleSide("right"));
      expect(executor.getSides().right).toBe("collapsed");

      act(() => executor.setCameraPresentation("floating"));
      expect(executor.getCameraPresentation()).toBe("floating");
      expect(executor.getCameraDisplayState()).toBe("floating");
      expect(executor.getSides().right).toBe("collapsed");
      const captured = executor.capture();
      expect(captured.returns["camera-view"]?.dock?.width).toBeGreaterThan(100);

      act(() => executor.setCameraPresentation("docked"));
      expect(executor.getSides().right).toBe("open");
      expect(executor.getCameraDisplayState()).toBe("docked");
      expect(executor.isVisible("camera-view")).toBe(true);
      expect(executor.isVisible("inspector")).toBe(true);
      expect(
        Math.abs(api.getPanel("camera-view")!.group.api.width - dockedWidth),
      ).toBeLessThanOrEqual(1);
    } finally {
      unmount();
    }
  });

  it("reveals collapsed sibling panels when docking cameras onto a collapsed side for the first time", () => {
    const { executor, unmount } = mountExecutor();
    try {
      act(() => executor.toggleSide("right"));
      expect(executor.getSides().right).toBe("collapsed");
      expect(executor.isVisible("inspector")).toBe(false);

      act(() => executor.setCameraPresentation("docked"));
      expect(executor.getSides().right).toBe("open");
      expect(executor.getCameraDisplayState()).toBe("docked");
      expect(executor.isVisible("camera-view")).toBe(true);
      expect(executor.isVisible("inspector")).toBe(true);
    } finally {
      unmount();
    }
  });

  it("expands a collapsed sidebar when clicking docked mode while camera-view is docked-collapsed", () => {
    const { executor, unmount } = mountExecutor();
    try {
      act(() => executor.setCameraPresentation("docked"));
      act(() => executor.toggleSide("right"));
      expect(executor.getCameraDisplayState()).toBe("docked-collapsed");

      act(() => executor.setCameraPresentation("docked"));
      expect(executor.getSides().right).toBe("open");
      expect(executor.getCameraDisplayState()).toBe("docked");
      expect(executor.isVisible("camera-view")).toBe(true);
      expect(executor.isVisible("inspector")).toBe(true);
    } finally {
      unmount();
    }
  });

  it("reports hidden state when closing a docked camera tab and restores cleanly on re-dock", () => {
    const { executor, unmount } = mountExecutor();
    try {
      act(() => executor.setCameraPresentation("docked"));
      act(() => executor.hide("camera-view"));
      expect(executor.getCameraDisplayState()).toBe("hidden");
      expect(executor.isVisible("camera-view")).toBe(false);

      act(() => executor.setCameraPresentation("docked"));
      expect(executor.getCameraDisplayState()).toBe("docked");
      expect(executor.isVisible("camera-view")).toBe(true);
    } finally {
      unmount();
    }
  });

  it("preserves collapsed docked camera widths across snapshot hydration", () => {
    const { api, executor, unmount } = mountExecutor();
    let savedSnapshot;
    let savedWidth = 0;
    try {
      act(() => executor.setCameraPresentation("docked"));
      savedWidth = api.getPanel("camera-view")!.group.api.width;
      act(() => executor.toggleSide("right"));
      savedSnapshot = executor.capture();
    } finally {
      unmount();
    }

    const hydrated = mountExecutor();
    try {
      act(() => {
        hydrated.executor.setPresentation(savedSnapshot);
        hydrated.api.fromJSON(structuredClone(savedSnapshot.layout), { reuseExistingPanels: true });
        hydrated.executor.setReturns(savedSnapshot.returns, savedSnapshot);
      });
      expect(hydrated.executor.getSides().right).toBe("collapsed");
      expect(hydrated.executor.getCameraDisplayState()).toBe("docked-collapsed");

      act(() => hydrated.executor.toggleSide("right"));
      expect(hydrated.executor.getSides().right).toBe("open");
      expect(hydrated.executor.getCameraDisplayState()).toBe("docked");
      expect(
        Math.abs(hydrated.api.getPanel("camera-view")!.group.api.width - savedWidth),
      ).toBeLessThanOrEqual(1);
    } finally {
      hydrated.unmount();
    }
  });
});
