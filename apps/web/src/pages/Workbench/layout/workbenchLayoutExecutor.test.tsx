import { act, render } from "@testing-library/react";
import { DockviewReact, type DockviewApi, type IDockviewPanelProps } from "dockview-react";
import { describe, expect, it, vi } from "vitest";

import { createWorkbenchLayoutExecutor } from "./workbenchLayoutExecutor";
import { createWorkspacePreset } from "./workbenchLayoutPresets";
import {
  detachedPluginPanelId,
  type WorkspaceNode,
  type WorkspaceSnapshot,
} from "./workbenchLayoutSnapshot";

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

describe("floating workbench panels", () => {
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

describe("unavailable plugin panel layout", () => {
  it("retains floating placement and redock destination through compact mode", () => {
    const overlay = measureOverlay();
    const { api, executor, unmount } = mountExecutor();
    const position = { left: 120, top: 90, width: 440, height: 460 };
    try {
      act(() => {
        executor.tab("plugin-panel", "inspector");
        executor.float("plugin-panel", position);
      });
      const floating = executor.capture().layout.floatingGroups;
      act(() => {
        executor.setPluginPanelAvailable(false);
        executor.enterCompact();
        executor.exitCompact();
      });
      expect(executor.isVisible("plugin-panel")).toBe(false);
      expect(executor.capture().layout.floatingGroups).toEqual(floating);

      act(() => executor.setPluginPanelAvailable(true));
      expect(api.getPanel("plugin-panel")!.group.api.location.type).toBe("floating");
      act(() => executor.redock("plugin-panel"));
      expect(api.getPanel("plugin-panel")!.group).toBe(api.getPanel("inspector")!.group);
    } finally {
      unmount();
      overlay.mockRestore();
    }
  });

  it("keeps the saved dock across unrelated layout changes and a reload", () => {
    const original = mountExecutor();
    const reloaded = mountExecutor();
    try {
      act(() => {
        original.executor.hide("inspector");
        original.executor.show("plugin-panel");
      });
      const groupId = original.api.getPanel("plugin-panel")!.group.id;

      act(() => {
        original.executor.setPluginPanelAvailable(false);
        original.executor.hide("task-queue");
        original.executor.toggleCanvasMaximized();
      });
      expect(original.executor.isVisible("plugin-panel")).toBe(false);
      const persisted = JSON.parse(JSON.stringify(original.executor.capture()));
      act(() => {
        reloaded.executor.setPluginPanelAvailable(false);
        reloaded.executor.restore(persisted);
      });
      expect(reloaded.executor.isVisible("plugin-panel")).toBe(false);
      expect(reloaded.executor.isCanvasMaximized()).toBe(true);

      act(() => {
        reloaded.executor.setPluginPanelAvailable(true);
        reloaded.executor.toggleCanvasMaximized();
      });
      expect(reloaded.executor.isVisible("plugin-panel")).toBe(true);
      expect(reloaded.api.getPanel("plugin-panel")!.group.id).toBe(groupId);
      expect(reloaded.executor.isVisible("task-queue")).toBe(false);
    } finally {
      original.unmount();
      reloaded.unmount();
    }
  });

  it("uses the applied preset's tab intent while unavailable, not an earlier layout's intent", () => {
    const { api, executor, unmount } = mountExecutor();
    try {
      const closed = executor.capture();
      act(() => executor.tab("plugin-panel", "inspector"));
      const open = executor.capture();
      const returnMap = open.returns;
      act(() => {
        executor.setPluginPanelAvailable(false);
        executor.restore(closed);
        executor.setPluginPanelAvailable(true);
      });
      expect(executor.isVisible("plugin-panel")).toBe(false);

      act(() => {
        executor.setPluginPanelAvailable(false);
        executor.restore(open);
        executor.hide("task-queue");
      });
      expect(executor.isVisible("plugin-panel")).toBe(false);
      const savedAsNamed = executor.capture();
      expect(savedAsNamed.returns["plugin-panel"]).toEqual(returnMap["plugin-panel"]);

      act(() => {
        executor.restore(closed);
        executor.restore(savedAsNamed);
        executor.setPluginPanelAvailable(true);
      });
      expect(api.getPanel("plugin-panel")!.group).toBe(api.getPanel("inspector")!.group);
      expect(api.getPanel("plugin-panel")!.group.activePanel?.id).toBe("plugin-panel");
      expect(executor.isVisible("task-queue")).toBe(false);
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

describe("detached plugin panels (A4b)", () => {
  const KEY_A = "11111111-1111-1111-1111-111111111111:qc_summary";
  const KEY_B = "22222222-2222-2222-2222-222222222222:attr_audit";
  const KEY_C = "11111111-1111-1111-1111-111111111111:another";
  const idA = detachedPluginPanelId(KEY_A);
  const idB = detachedPluginPanelId(KEY_B);

  function inspectorColumn(snapshot: WorkspaceSnapshot) {
    function find(node: WorkspaceNode): WorkspaceNode | undefined {
      if (node.type === "leaf") return;
      if (
        node.data.some((child) => child.type === "leaf" && child.data.views.includes("inspector"))
      )
        return node;
      return node.data.map(find).find(Boolean);
    }
    const column = find(snapshot.layout.grid.root);
    if (!column || column.type !== "branch") throw new Error("Inspector split is missing");
    return column;
  }

  it("rebuilds the saved split around retained detached tabs on repeated preset replay", () => {
    const { executor, api, unmount } = mountExecutor();
    try {
      act(() => {
        executor.syncAvailablePluginPanelKeys([KEY_A, KEY_B]);
        executor.tab("plugin-panel", "inspector");
        executor.detachPluginPanel(KEY_A, "split");
      });
      const saved = executor.capture();
      const column = inspectorColumn(saved);
      expect(column.data.map((child) => child.type === "leaf" && child.data.views)).toEqual([
        ["inspector", "plugin-panel"],
        [idA],
        ["discussion", "history"],
      ]);
      const retained = api.getPanel(idA);
      act(() => {
        executor.restore(saved);
        executor.restore(saved);
      });
      expect(api.getPanel(idA)).toBe(retained);
      expect(inspectorColumn(executor.capture())).toEqual(column);
    } finally {
      unmount();
    }
  });

  it("retains return anchors during suspension but rebases them after closing the plugin", () => {
    const overlay = measureOverlay();
    const { executor, api, unmount } = mountExecutor();
    try {
      act(() => {
        executor.syncAvailablePluginPanelKeys([KEY_A, KEY_B]);
        executor.tab("plugin-panel", "inspector");
        executor.detachPluginPanel(KEY_A, "split");
        executor.float("discussion");
      });
      const saved = executor.capture().returns.discussion;
      expect(saved?.dock?.reference).toBe(idA);
      act(() => executor.syncAvailablePluginPanelKeys([KEY_B]));
      expect(api.getPanel(idA)).toBeUndefined();
      expect(executor.capture().returns.discussion).toEqual(saved);
      act(() => {
        executor.syncAvailablePluginPanelKeys([KEY_A, KEY_B]);
        executor.hide(idA);
      });
      const closed = executor.capture();
      expect(closed.returns.discussion?.dock?.anchors).not.toContain(idA);
      expect(closed.returns.discussion?.dock?.reference).not.toBe(idA);
      act(() => {
        executor.restore(closed);
        executor.redock("discussion");
      });
      expect(api.getPanel("discussion")?.group).toBe(api.getPanel("history")?.group);
    } finally {
      unmount();
      overlay.mockRestore();
    }
  });

  it("keeps nested split dimensions and later edits through partial project changes and reload", () => {
    const overlay = measureOverlay();
    const { api, executor, unmount } = mountExecutor();
    const reloaded = mountExecutor();
    try {
      act(() => {
        executor.syncAvailablePluginPanelKeys([KEY_A, KEY_B, KEY_C]);
        executor.tab("plugin-panel", "inspector");
        executor.detachPluginPanel(KEY_A, "split");
        executor.detachPluginPanel(KEY_B, "float");
        api.getPanel(idA)!.group.api.setSize({ height: 318 });
      });
      const initial = executor.capture();
      const host = { activePanelKey: KEY_C, tabOrder: [KEY_C, KEY_B, KEY_A] };
      act(() => executor.syncAvailablePluginPanelKeys([]));
      expect(executor.capture().layout.activeGroup).toBe(initial.layout.activeGroup);
      act(() => {
        executor.hide("task-queue");
        executor.show("class-palette");
        executor.setPluginHostState(host);
      });
      const preset = executor.capture();
      expect(inspectorColumn(preset)).toEqual(inspectorColumn(initial));
      expect(preset.layout.floatingGroups).toEqual(initial.layout.floatingGroups);
      expect(preset.layout.activeGroup).toBe(api.getPanel("class-palette")!.group.id);
      expect(preset.returns[idB]).toEqual(initial.returns[idB]);
      act(() => {
        reloaded.executor.syncAvailablePluginPanelKeys([]);
        reloaded.executor.restore(preset);
      });
      expect(reloaded.executor.listDetachedPluginPanelKeys()).toEqual([]);
      act(() => reloaded.executor.syncAvailablePluginPanelKeys([KEY_A, KEY_B, KEY_C]));
      expect(inspectorColumn(reloaded.executor.capture())).toEqual(inspectorColumn(initial));
      expect(reloaded.executor.isVisible("task-queue")).toBe(false);
      act(() => executor.syncAvailablePluginPanelKeys([KEY_A, KEY_C]));
      expect(executor.listDetachedPluginPanelKeys()).toEqual([KEY_A]);
      expect(executor.isVisible("task-queue")).toBe(false);
      expect(executor.capture().pluginHost).toEqual(host);
      act(() => {
        executor.redockPluginPanel(KEY_A);
        executor.syncAvailablePluginPanelKeys([KEY_B, KEY_C]);
      });
      expect(executor.listDetachedPluginPanelKeys()).toEqual([KEY_B]);
      expect(executor.capture().layout.panels[idA]).toBeUndefined();
      expect(executor.capture().layout.floatingGroups).toEqual(initial.layout.floatingGroups);
      expect(executor.isVisible("task-queue")).toBe(false);
    } finally {
      unmount();
      reloaded.unmount();
      overlay.mockRestore();
    }
  });

  it("restores a floated plugin to its split and keeps the nearest surviving dock after a project edit", () => {
    const overlay = measureOverlay();
    const { api, executor, unmount } = mountExecutor();
    try {
      act(() => {
        executor.syncAvailablePluginPanelKeys([KEY_A, KEY_B]);
        executor.tab("plugin-panel", "inspector");
        executor.detachPluginPanel(KEY_A, "split");
      });
      const group = api.getPanel(idA)!.group.id;
      act(() => executor.float(idA, { top: 64, left: 88, width: 430, height: 480 }));
      const saved = executor.capture();
      expect(saved.returns[idA]).toMatchObject({ group, dock: { direction: "below" } });
      act(() => {
        executor.restore(saved);
        executor.redock(idA);
      });
      expect(api.getPanel(idA)!.group.id).toBe(group);
      expect(inspectorColumn(executor.capture()).data[1]).toMatchObject({
        type: "leaf",
        data: { views: [idA] },
      });
      act(() => {
        executor.syncAvailablePluginPanelKeys([]);
        executor.hide("inspector");
        executor.hide("task-queue");
        executor.syncAvailablePluginPanelKeys([KEY_A]);
      });
      expect(executor.isVisible("inspector")).toBe(false);
      expect(executor.isVisible("task-queue")).toBe(false);
      expect(executor.isVisible("plugin-panel")).toBe(false);
      const grid = executor.capture().layout.grid.root;
      if (grid.type !== "branch") throw new Error("Missing desktop grid");
      const column = grid.data.find((child) => child.type === "branch");
      expect(column).toMatchObject({
        data: [
          { data: { views: ["plugin-panel"] } },
          { data: { views: [idA] } },
          { data: { views: ["discussion", "history"] } },
        ],
      });
    } finally {
      unmount();
      overlay.mockRestore();
    }
  });

  it("replaces suspended intent when applying a different preset and restores floating tab order", () => {
    const overlay = measureOverlay();
    const { api, executor, unmount } = mountExecutor();
    try {
      const closed = executor.capture();
      act(() => {
        executor.syncAvailablePluginPanelKeys([KEY_A, KEY_B, KEY_C]);
        executor.detachPluginPanel(KEY_A, "float");
        executor.detachPluginPanel(KEY_B, "split");
        api.getPanel(idB)!.api.moveTo({
          group: api.getPanel(idA)!.group,
          position: "center",
          index: 0,
        });
        api.getPanel(idB)!.api.setActive();
      });
      const before = executor.capture();
      expect(before.layout.floatingGroups?.[0].data?.views).toEqual([idB, idA]);
      act(() => executor.syncAvailablePluginPanelKeys([KEY_A]));
      expect(executor.capture().layout.floatingGroups).toEqual(before.layout.floatingGroups);
      act(() => executor.syncAvailablePluginPanelKeys([]));
      expect(executor.capture().layout.floatingGroups).toEqual(before.layout.floatingGroups);
      act(() => {
        executor.restore(closed);
        executor.syncAvailablePluginPanelKeys([KEY_A, KEY_B, KEY_C]);
      });
      expect(executor.listDetachedPluginPanelKeys()).toEqual([]);
      expect(executor.capture().layout.floatingGroups).toBeUndefined();
    } finally {
      unmount();
      overlay.mockRestore();
    }
  });

  it("keeps a suspended split collapsed when its sidebar is collapsed in another project", () => {
    const { api, executor, unmount } = mountExecutor();
    try {
      act(() => {
        executor.syncAvailablePluginPanelKeys([KEY_A, KEY_B]);
        executor.tab("plugin-panel", "inspector");
        executor.detachPluginPanel(KEY_A, "split");
        executor.syncAvailablePluginPanelKeys([KEY_B]);
        executor.toggleSide("right");
        executor.syncAvailablePluginPanelKeys([KEY_A, KEY_B]);
      });
      expect(executor.getSides().right).toBe("collapsed");
      expect(api.getPanel(idA)?.group.api.isVisible).toBe(false);
      act(() => executor.toggleSide("right"));
      expect(api.getPanel(idA)?.group.api.isVisible).toBe(true);
      expect(executor.isVisible("plugin-panel")).toBe(true);
    } finally {
      unmount();
    }
  });

  it("shows only the shared host in compact mode and restores only authorized splits on exit", () => {
    const { api, executor, unmount } = mountExecutor();
    try {
      act(() => {
        executor.syncAvailablePluginPanelKeys([KEY_A]);
        executor.show("plugin-panel");
        executor.detachPluginPanel(KEY_A, "split");
      });
      expect(executor.isVisible("plugin-panel")).toBe(false);
      act(() => {
        executor.enterCompact();
        executor.show("plugin-panel");
        executor.setPluginHostState({ activePanelKey: KEY_A, tabOrder: [KEY_A] });
      });
      expect(executor.isVisible("plugin-panel")).toBe(true);
      expect(api.getPanel(idA)).toBeUndefined();
      act(() => executor.exitCompact());
      expect(executor.listDetachedPluginPanelKeys()).toEqual([KEY_A]);
      expect(executor.isVisible("plugin-panel")).toBe(false);
      expect(executor.capture().pluginHost?.activePanelKey).toBe(KEY_A);
      act(() => {
        executor.enterCompact();
        executor.syncAvailablePluginPanelKeys([KEY_B]);
        executor.exitCompact();
      });
      expect(executor.listDetachedPluginPanelKeys()).toEqual([]);
      expect(executor.isVisible("plugin-panel")).toBe(true);
      act(() => executor.syncAvailablePluginPanelKeys([KEY_A]));
      expect(executor.listDetachedPluginPanelKeys()).toEqual([KEY_A]);
      expect(executor.isVisible("plugin-panel")).toBe(false);
      act(() => executor.redockPluginPanel(KEY_A));
      expect(executor.isVisible("plugin-panel")).toBe(true);
    } finally {
      unmount();
    }
  });

  it("focuses a visible detached plugin without reloading its local draft", () => {
    const { api, executor, unmount } = mountExecutor();
    try {
      act(() => {
        executor.syncAvailablePluginPanelKeys([KEY_A, KEY_B]);
        executor.detachPluginPanel(KEY_A, "split");
        api.getPanel("canvas")!.group.api.setActive();
      });
      const frame = document.createElement("iframe");
      document.querySelector(`[data-panel="${idA}"]`)!.appendChild(frame);
      frame.contentDocument!.body.textContent = "未保存的校对草稿";

      act(() => {
        executor.focusPluginPanel(KEY_A);
      });
      expect(api.activePanel?.id).toBe(idA);
      expect(frame.contentDocument!.body.textContent).toBe("未保存的校对草稿");
    } finally {
      unmount();
    }
  });

  it("detaches split and floating plugin panels without duplication and redocks cleanly", () => {
    const overlay = measureOverlay();
    const { api, executor, unmount } = mountExecutor();
    try {
      act(() => {
        executor.syncAvailablePluginPanelKeys([KEY_A, KEY_B]);
        executor.detachPluginPanel(KEY_A, "split");
      });
      expect(executor.listDetachedPluginPanelKeys()).toEqual([KEY_A]);
      expect(api.getPanel(`plugin-detached:${KEY_A}`)).toBeDefined();
      expect(api.getPanel(`plugin-detached:${KEY_A}`)!.group.api.location.type).toBe("grid");

      act(() => executor.detachPluginPanel(KEY_A, "split"));
      expect(executor.listDetachedPluginPanelKeys()).toEqual([KEY_A]);

      act(() => executor.detachPluginPanel(KEY_B, "float"));
      expect(executor.listDetachedPluginPanelKeys()).toEqual([KEY_A, KEY_B]);
      expect(api.getPanel(`plugin-detached:${KEY_B}`)!.group.api.location.type).toBe("floating");

      act(() => executor.redockPluginPanel(KEY_B));
      expect(executor.listDetachedPluginPanelKeys()).toEqual([KEY_A]);
      expect(api.getPanel(`plugin-detached:${KEY_B}`)).toBeUndefined();
      expect(executor.capture().layout.panels[`plugin-detached:${KEY_B}`]).toBeUndefined();
      expect(executor.capture().layout.panels[`plugin-detached:${KEY_A}`]).toBeDefined();
    } finally {
      unmount();
      overlay.mockRestore();
    }
  });

  it("suspends unavailable detached panels across projects without losing placement and restores on return", () => {
    const overlay = measureOverlay();
    const { api, executor, unmount } = mountExecutor();
    try {
      act(() => {
        executor.syncAvailablePluginPanelKeys([KEY_A, KEY_B]);
        executor.detachPluginPanel(KEY_A, "split");
        executor.detachPluginPanel(KEY_B, "float");
      });
      expect(executor.listDetachedPluginPanelKeys()).toEqual([KEY_A, KEY_B]);

      act(() => executor.syncAvailablePluginPanelKeys([]));
      expect(api.getPanel(`plugin-detached:${KEY_A}`)).toBeUndefined();
      expect(api.getPanel(`plugin-detached:${KEY_B}`)).toBeUndefined();
      expect(executor.listDetachedPluginPanelKeys()).toEqual([]);

      const savedWhileSuspended = executor.capture();
      expect(savedWhileSuspended.layout.panels[`plugin-detached:${KEY_A}`]).toBeDefined();
      expect(savedWhileSuspended.layout.panels[`plugin-detached:${KEY_B}`]).toBeDefined();

      act(() => executor.syncAvailablePluginPanelKeys([KEY_A, KEY_B]));
      expect(api.getPanel(`plugin-detached:${KEY_A}`)).toBeDefined();
      expect(api.getPanel(`plugin-detached:${KEY_B}`)).toBeDefined();
      expect(executor.listDetachedPluginPanelKeys().sort()).toEqual([KEY_A, KEY_B].sort());
    } finally {
      unmount();
      overlay.mockRestore();
    }
  });

  it("preserves detached plugin panels across compact mode transitions", () => {
    const { api, executor, unmount } = mountExecutor();
    try {
      act(() => {
        executor.syncAvailablePluginPanelKeys([KEY_A]);
        executor.detachPluginPanel(KEY_A, "split");
      });
      expect(api.getPanel(`plugin-detached:${KEY_A}`)).toBeDefined();
      act(() => {
        executor.enterCompact();
        executor.exitCompact();
      });
      expect(api.getPanel(`plugin-detached:${KEY_A}`)).toBeDefined();
      expect(executor.listDetachedPluginPanelKeys()).toEqual([KEY_A]);
    } finally {
      unmount();
    }
  });
});
