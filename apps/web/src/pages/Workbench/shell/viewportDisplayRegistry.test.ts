import { describe, expect, it } from "vitest";
import {
  controlsForSurface,
  defaultPinsForSurface,
  loadViewportDisplayPins,
  resolveViewportDisplayPins,
  saveViewportDisplayPins,
  selectVisibleControlIds,
  type ViewportDisplayPinMigration,
} from "./viewportDisplayRegistry";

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

describe("viewportDisplayRegistry", () => {
  it("resolves defaults when storage is absent or corrupt", () => {
    const defaults = defaultPinsForSurface("image");
    expect(resolveViewportDisplayPins(null, "image")).toEqual(defaults);
    expect(resolveViewportDisplayPins("corrupt", "image")).toEqual(defaults);
    expect(resolveViewportDisplayPins({ version: 1, surfaces: {} }, "image")).toEqual(defaults);
  });

  it("applies additive migrations only for unset keys and preserves explicit user unpins", () => {
    const migrations: ViewportDisplayPinMigration[] = [
      { version: 2, surface: "3d", addDefaultPins: ["threeDGridAxis", "pointSize"] },
    ];
    const stored = {
      version: 1,
      surfaces: {
        "3d": {
          pointSize: false,
        },
      },
    };
    const resolved = resolveViewportDisplayPins(stored, "3d", migrations);
    expect(resolved.pointSize).toBe(false);
    expect(resolved.threeDGridAxis).toBe(true);
  });

  it("round-trips per-user and per-surface pins without clobbering sibling surfaces", () => {
    const storage = createMemoryStorage();
    saveViewportDisplayPins(
      "u1",
      "image",
      { ...defaultPinsForSurface("image"), gridOverlay: true },
      storage,
    );
    saveViewportDisplayPins(
      "u1",
      "3d",
      { ...defaultPinsForSurface("3d"), threeDGridAxis: true },
      storage,
    );

    expect(loadViewportDisplayPins("u1", "image", storage).gridOverlay).toBe(true);
    expect(loadViewportDisplayPins("u1", "3d", storage).threeDGridAxis).toBe(true);
    expect(loadViewportDisplayPins("u2", "image", storage).gridOverlay).toBe(false);
  });

  it("retains highest-priority pinned controls while preserving canonical bar order on overflow", () => {
    const controls = controlsForSurface("3d");
    const allPinned: Record<string, boolean> = {};
    for (const c of controls) allPinned[c.id] = true;

    const visible = selectVisibleControlIds(controls, allPinned, 3);
    expect(visible).toEqual(["pointSize", "pointColor", "cameraPanels"]);
  });

  it("exposes objectColorMode across all surfaces (pinned by default), keeps gridOverlay image-only, and excludes trailing navigation placeholders", () => {
    expect(controlsForSurface("image").some((c) => c.id === "objectColorMode")).toBe(true);
    expect(controlsForSurface("video").some((c) => c.id === "objectColorMode")).toBe(true);
    expect(controlsForSurface("3d").some((c) => c.id === "objectColorMode")).toBe(true);
    expect(defaultPinsForSurface("3d").objectColorMode).toBe(true);
    expect(controlsForSurface("video").some((c) => c.id === "gridOverlay")).toBe(false);
    expect(controlsForSurface("image").some((c) => c.id === "gridOverlay")).toBe(true);
    expect(controlsForSurface("video").some((c) => c.id === "mediaEnhance")).toBe(true);
    expect(controlsForSurface("video").some((c) => c.id === "pixelSampling")).toBe(true);
  });

  it("fuses 3D-camera controls with Image display controls on the camera-2d surface", () => {
    const controls = controlsForSurface("camera-2d");
    const ids = new Set(controls.map((c) => c.id));
    for (const id of [
      "camera3DProjection",
      "cameraPointDensity",
      "cameraSeed3D",
      "cameraAlign3D",
      "cameraCalibration",
      "fillOpacity",
      "strokeWidth",
      "objectColorMode",
      "labelOverlay",
      "mediaEnhance",
      "pixelSampling",
      "gridOverlay",
      "focusSelection",
      "minimap",
    ] as const) {
      expect(ids.has(id)).toBe(true);
    }
    const defaults = defaultPinsForSurface("camera-2d");
    expect(defaults.camera3DProjection).toBe(true);
    expect(defaults.cameraPointDensity).toBe(true);
    expect(defaults.cameraSeed3D).toBe(true);
    expect(defaults.fillOpacity).toBe(true);
    expect(defaults.mediaEnhance).toBe(true);
    expect(selectVisibleControlIds(controls, defaults, 3)).toEqual([
      "camera3DProjection",
      "cameraPointDensity",
      "cameraSeed3D",
    ]);
    expect(controls.filter((c) => c.group === "camera3d").map((c) => c.id)).toEqual([
      "camera3DProjection",
      "cameraPointDensity",
      "cameraSeed3D",
      "cameraAlign3D",
      "cameraCalibration",
    ]);
  });

  it("assigns unique icons within every workbench scene and across multimodal 3D + camera-2d split panes", () => {
    const reservedChromeIcons = new Set([
      "SlidersHorizontal",
      "ZoomIn",
      "ZoomOut",
      "Maximize",
      "RotateCcw",
      "Box",
      "Image",
      "Plus",
      "Columns2",
      "MoreHorizontal",
    ]);

    for (const surface of ["image", "video", "3d", "camera-2d"] as const) {
      const specs = controlsForSurface(surface);
      const seen = new Map<string, string>();
      for (const spec of specs) {
        expect(
          reservedChromeIcons.has(spec.iconName),
          `${surface}:${spec.id} collides with chrome icon ${spec.iconName}`,
        ).toBe(false);
        expect(
          seen.has(spec.iconName),
          `${surface}:${spec.id} duplicates icon ${spec.iconName} already used by ${seen.get(spec.iconName)}`,
        ).toBe(false);
        seen.set(spec.iconName, spec.id);
      }
    }

    const threeDOnlyIcons = new Map(
      controlsForSurface("3d")
        .filter((c) => !c.surfaces.includes("camera-2d"))
        .map((c) => [c.iconName, c.id]),
    );
    for (const camSpec of controlsForSurface("camera-2d").filter(
      (c) => !c.surfaces.includes("3d"),
    )) {
      expect(
        threeDOnlyIcons.has(camSpec.iconName),
        `split view collision: camera-2d:${camSpec.id} shares ${camSpec.iconName} with 3d:${threeDOnlyIcons.get(camSpec.iconName)}`,
      ).toBe(false);
    }
  });
});
