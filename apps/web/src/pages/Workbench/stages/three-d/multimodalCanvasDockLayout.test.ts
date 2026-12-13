import { describe, expect, it } from "vitest";
import type { PointCloudCameraOut } from "@/types";
import {
  CANVAS_DOCK_3D_PANEL_ID,
  CANVAS_DOCK_COMPONENT_3D,
  CANVAS_DOCK_COMPONENT_CAMERA,
  CANVAS_DOCK_STORAGE_KEY,
  cameraPanelId,
  deriveCanvasDockState,
  isCameraPanelId,
  isSameCanvasDockState,
  parseCanvasDockPanelId,
  readCanvasDockLayout,
  sanitizeSerializedCanvasDockLayout,
  writeCanvasDockLayout,
  type CanvasDockSnapshot,
} from "./multimodalCanvasDockLayout";

const CAMERAS: PointCloudCameraOut[] = [
  { dataset_item_id: "1", role: "camera_front", name: "前视" },
  { dataset_item_id: "2", role: "camera_side", name: "侧视" },
  { dataset_item_id: "3", role: "camera_back", name: "后视" },
];

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

describe("multimodalCanvasDockLayout panel ID helpers", () => {
  it("builds and parses 3d and camera panel IDs strictly", () => {
    expect(cameraPanelId("camera_front")).toBe("camera:camera_front");
    expect(parseCanvasDockPanelId(CANVAS_DOCK_3D_PANEL_ID)).toEqual({ kind: "3d" });
    expect(parseCanvasDockPanelId("camera:camera_front")).toEqual({
      kind: "camera",
      role: "camera_front",
    });
    expect(parseCanvasDockPanelId("camera:")).toBeNull();
    expect(parseCanvasDockPanelId("unknown")).toBeNull();
    expect(parseCanvasDockPanelId("")).toBeNull();
    expect(parseCanvasDockPanelId(null)).toBeNull();
    expect(parseCanvasDockPanelId(undefined)).toBeNull();
    expect(isCameraPanelId("camera:camera_front")).toBe(true);
    expect(isCameraPanelId("3d")).toBe(false);
    expect(isCameraPanelId("camera:")).toBe(false);
  });
});

describe("deriveCanvasDockState", () => {
  it("derives single-group 3d state", () => {
    const snapshot: CanvasDockSnapshot = {
      groups: [
        {
          id: "g1",
          activePanelId: "3d",
          panelIds: ["3d", "camera:camera_front"],
          isActive: true,
          isVisible: true,
          isMaximized: false,
          width: 1000,
        },
      ],
      activeGroupId: "g1",
      activePanelId: "3d",
      hasMaximizedGroup: false,
      totalWidth: 1000,
    };
    const state = deriveCanvasDockState(snapshot);
    expect(state.canvasView).toEqual({ mode: "3d" });
    expect(state.isThreeDVisible).toBe(true);
    expect(state.activeSurface).toBe("3d");
    expect(state.activeCameraRole).toBeNull();
    expect([...state.visibleCameraRoles]).toEqual([]);
    expect(state.groupCount).toBe(1);
  });

  it("derives single-group camera-2d state", () => {
    const snapshot: CanvasDockSnapshot = {
      groups: [
        {
          id: "g1",
          activePanelId: "camera:camera_front",
          panelIds: ["3d", "camera:camera_front"],
          isActive: true,
          isVisible: true,
          isMaximized: false,
          width: 1000,
        },
      ],
      activeGroupId: "g1",
      activePanelId: "camera:camera_front",
      hasMaximizedGroup: false,
      totalWidth: 1000,
    };
    const state = deriveCanvasDockState(snapshot);
    expect(state.canvasView).toEqual({ mode: "camera-2d", role: "camera_front" });
    expect(state.isThreeDVisible).toBe(false);
    expect(state.activeSurface).toBe("camera-2d");
    expect(state.activeCameraRole).toBe("camera_front");
    expect([...state.visibleCameraRoles]).toEqual(["camera_front"]);
    expect(state.groupCount).toBe(1);
  });

  it("derives 2-pane split state for both 3d focus and camera focus", () => {
    const baseGroups: CanvasDockSnapshot["groups"] = [
      {
        id: "g1",
        activePanelId: "3d",
        panelIds: ["3d"],
        isActive: true,
        isVisible: true,
        isMaximized: false,
        width: 450,
      },
      {
        id: "g2",
        activePanelId: "camera:camera_front",
        panelIds: ["camera:camera_front", "camera:camera_side"],
        isActive: false,
        isVisible: true,
        isMaximized: false,
        width: 550,
      },
    ];

    const state3D = deriveCanvasDockState({
      groups: baseGroups,
      activeGroupId: "g1",
      activePanelId: "3d",
      hasMaximizedGroup: false,
      totalWidth: 1000,
    });
    expect(state3D.canvasView).toEqual({
      mode: "split",
      role: "camera_front",
      activeSurface: "3d",
      splitRatio: 0.45,
    });
    expect(state3D.isThreeDVisible).toBe(true);
    expect(state3D.activeSurface).toBe("3d");
    expect(state3D.activeCameraRole).toBe("camera_front");
    expect([...state3D.visibleCameraRoles]).toEqual(["camera_front"]);
    expect(state3D.groupCount).toBe(2);

    const state2D = deriveCanvasDockState({
      groups: [
        { ...baseGroups[0], isActive: false },
        { ...baseGroups[1], isActive: true },
      ],
      activeGroupId: "g2",
      activePanelId: "camera:camera_front",
      hasMaximizedGroup: false,
      totalWidth: 1000,
    });
    expect(state2D.canvasView).toEqual({
      mode: "split",
      role: "camera_front",
      activeSurface: "camera-2d",
      splitRatio: 0.45,
    });
    expect(state2D.activeSurface).toBe("camera-2d");
    expect(isSameCanvasDockState(state3D, state2D)).toBe(false);
  });

  it("derives 3-pane multi-camera split state with all visible camera roles", () => {
    const state = deriveCanvasDockState({
      groups: [
        {
          id: "g1",
          activePanelId: "3d",
          panelIds: ["3d"],
          isActive: false,
          isVisible: true,
          isMaximized: false,
          width: 400,
        },
        {
          id: "g2",
          activePanelId: "camera:camera_front",
          panelIds: ["camera:camera_front"],
          isActive: false,
          isVisible: true,
          isMaximized: false,
          width: 300,
        },
        {
          id: "g3",
          activePanelId: "camera:camera_side",
          panelIds: ["camera:camera_side"],
          isActive: true,
          isVisible: true,
          isMaximized: false,
          width: 300,
        },
      ],
      activeGroupId: "g3",
      activePanelId: "camera:camera_side",
      hasMaximizedGroup: false,
      totalWidth: 1000,
    });
    expect(state.isThreeDVisible).toBe(true);
    expect(state.activeSurface).toBe("camera-2d");
    expect(state.activeCameraRole).toBe("camera_side");
    expect([...state.visibleCameraRoles]).toEqual(["camera_front", "camera_side"]);
    expect(state.groupCount).toBe(3);
    expect(state.canvasView.mode).toBe("split");
  });

  it("marks 3d hidden when covered by a camera tab inside a 2-camera split", () => {
    const state = deriveCanvasDockState({
      groups: [
        {
          id: "g1",
          activePanelId: "camera:camera_front",
          panelIds: ["3d", "camera:camera_front"],
          isActive: true,
          isVisible: true,
          isMaximized: false,
          width: 500,
        },
        {
          id: "g2",
          activePanelId: "camera:camera_side",
          panelIds: ["camera:camera_side"],
          isActive: false,
          isVisible: true,
          isMaximized: false,
          width: 500,
        },
      ],
      activeGroupId: "g1",
      activePanelId: "camera:camera_front",
      hasMaximizedGroup: false,
      totalWidth: 1000,
    });
    expect(state.isThreeDVisible).toBe(false);
    expect(state.activeSurface).toBe("camera-2d");
    expect(state.activeCameraRole).toBe("camera_front");
    expect([...state.visibleCameraRoles]).toEqual(["camera_front", "camera_side"]);
    expect(state.canvasView).toEqual({
      mode: "split",
      role: "camera_front",
      activeSurface: "camera-2d",
      splitRatio: 0.48,
    });
  });

  it("reports only the maximized group as visible while preserving groupCount", () => {
    const state = deriveCanvasDockState({
      groups: [
        {
          id: "g1",
          activePanelId: "3d",
          panelIds: ["3d"],
          isActive: false,
          isVisible: false,
          isMaximized: false,
          width: 500,
        },
        {
          id: "g2",
          activePanelId: "camera:camera_front",
          panelIds: ["camera:camera_front"],
          isActive: true,
          isVisible: true,
          isMaximized: true,
          width: 1000,
        },
      ],
      activeGroupId: "g2",
      activePanelId: "camera:camera_front",
      hasMaximizedGroup: true,
      totalWidth: 1000,
    });
    expect(state.isThreeDVisible).toBe(false);
    expect([...state.visibleCameraRoles]).toEqual(["camera_front"]);
    expect(state.canvasView).toEqual({ mode: "camera-2d", role: "camera_front" });
    expect(state.groupCount).toBe(2);
  });
});

describe("sanitizeSerializedCanvasDockLayout and sessionStorage roundtrip", () => {
  const sampleSplitLayout = {
    grid: {
      root: {
        type: "branch",
        data: [
          {
            type: "leaf",
            data: { id: "g1", views: ["3d"], activeView: "3d" },
            size: 500,
          },
          {
            type: "leaf",
            data: {
              id: "g2",
              views: ["camera:camera_front", "camera:camera_missing"],
              activeView: "camera:camera_missing",
            },
            size: 500,
          },
          {
            type: "leaf",
            data: {
              id: "g3",
              views: ["camera:only_missing"],
              activeView: "camera:only_missing",
            },
            size: 300,
          },
        ],
        size: 800,
      },
      width: 1000,
      height: 800,
      orientation: "HORIZONTAL",
    },
    panels: {
      "3d": { id: "3d", contentComponent: "stale" },
      "camera:camera_front": { id: "camera:camera_front", contentComponent: "stale" },
      "camera:camera_missing": { id: "camera:camera_missing", contentComponent: "stale" },
      "camera:only_missing": { id: "camera:only_missing", contentComponent: "stale" },
    },
    activeGroup: "g3",
    floatingGroups: [{ position: { top: 0, left: 0, width: 100, height: 100 } }],
  };

  it("prunes missing cameras, drops empty groups, normalizes components, and strips floats", () => {
    const sanitized = sanitizeSerializedCanvasDockLayout(sampleSplitLayout, CAMERAS, true);
    expect(sanitized).not.toBeNull();
    expect(sanitized?.floatingGroups).toBeUndefined();
    expect(sanitized?.activeGroup).toBe("g1");
    expect(Object.keys(sanitized!.panels).sort()).toEqual(["3d", "camera:camera_front"]);
    expect(sanitized?.panels["3d"].contentComponent).toBe(CANVAS_DOCK_COMPONENT_3D);
    expect(sanitized?.panels["camera:camera_front"]).toMatchObject({
      contentComponent: CANVAS_DOCK_COMPONENT_CAMERA,
      title: "前视",
      params: { role: "camera_front" },
    });
    expect(sanitized?.grid.root.type).toBe("branch");
    const rootChildren = Array.isArray(sanitized?.grid.root.data) ? sanitized.grid.root.data : [];
    expect(rootChildren).toHaveLength(2);
    const secondLeaf = rootChildren[1];
    expect(secondLeaf.type).toBe("leaf");
    if (secondLeaf.type === "leaf" && !Array.isArray(secondLeaf.data)) {
      expect(secondLeaf.data.views).toEqual(["camera:camera_front"]);
      expect(secondLeaf.data.activeView).toBe("camera:camera_front");
    }
  });

  it("collapses multi-group serialized layouts into one group when canSplit is false", () => {
    const layout = {
      ...sampleSplitLayout,
      activeGroup: "g2",
      grid: {
        ...sampleSplitLayout.grid,
        root: {
          ...sampleSplitLayout.grid.root,
          data: [
            sampleSplitLayout.grid.root.data[0],
            {
              type: "leaf",
              data: {
                id: "g2",
                views: ["camera:camera_front"],
                activeView: "camera:camera_front",
              },
              size: 500,
            },
          ],
        },
      },
    };
    const sanitized = sanitizeSerializedCanvasDockLayout(layout, CAMERAS, false);
    expect(sanitized).not.toBeNull();
    const rootChildren = Array.isArray(sanitized?.grid.root.data) ? sanitized.grid.root.data : [];
    expect(rootChildren).toHaveLength(1);
    const onlyLeaf = rootChildren[0];
    expect(onlyLeaf.type).toBe("leaf");
    if (onlyLeaf.type === "leaf" && !Array.isArray(onlyLeaf.data)) {
      expect(onlyLeaf.data.views).toEqual(["3d", "camera:camera_front"]);
      expect(onlyLeaf.data.activeView).toBe("camera:camera_front");
    }
  });

  it("rejects layouts missing 3d or malformed envelopes and roundtrips via storage", () => {
    const storage = createMemoryStorage();
    const valid = sanitizeSerializedCanvasDockLayout(sampleSplitLayout, CAMERAS, true)!;
    writeCanvasDockLayout("scene:s1", valid, storage);
    expect(storage.getItem(CANVAS_DOCK_STORAGE_KEY)).toBeTruthy();

    expect(readCanvasDockLayout("scene:s1", CAMERAS, true, storage)).toEqual(valid);
    expect(readCanvasDockLayout("scene:s2", CAMERAS, true, storage)).toBeNull();

    storage.setItem(CANVAS_DOCK_STORAGE_KEY, "{invalid-json");
    expect(readCanvasDockLayout("scene:s1", CAMERAS, true, storage)).toBeNull();

    const missing3D = {
      ...valid,
      grid: {
        ...valid.grid,
        root: {
          type: "branch",
          data: [
            {
              type: "leaf",
              data: { id: "g2", views: ["camera:camera_front"], activeView: "camera:camera_front" },
            },
          ],
        },
      },
      panels: { "camera:camera_front": valid.panels["camera:camera_front"] },
    };
    expect(sanitizeSerializedCanvasDockLayout(missing3D, CAMERAS, true)).toBeNull();
  });
});
