import { beforeEach, describe, expect, it } from "vitest";
import { classColor } from "../stage/colors";
import {
  getFocusSelectionBehavior,
  getObjectColorModeState,
  resetObjectColorModeCacheForTests,
  reshuffleObjectColorSeed,
  resolveEffectiveFocusSelectionMode,
  resolveObjectColor,
  seededObjectColor,
  setFocusSelectionBehavior,
  setObjectColorMode,
  toggleOrReshuffleObjectColorMode,
} from "./objectColorModeStore";

describe("objectColorModeStore", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetObjectColorModeCacheForTests();
  });

  it("defaults to class mode and delegates to classColor", () => {
    expect(getObjectColorModeState()).toEqual({ mode: "class", seed: 1 });
    expect(resolveObjectColor("obj-1", "car")).toBe(classColor("car"));
  });

  it("produces stable per-object colors for the same id and seed and changes on reshuffle", () => {
    setObjectColorMode("random");
    const first = resolveObjectColor("trk-42", "car");
    const second = resolveObjectColor("trk-42", "car");
    const other = resolveObjectColor("trk-43", "car");
    expect(first).toBe(second);
    expect(first).not.toBe(other);
    expect(first).toBe(seededObjectColor("trk-42", 1));

    reshuffleObjectColorSeed();
    expect(getObjectColorModeState()).toEqual({ mode: "random", seed: 2 });
    expect(resolveObjectColor("trk-42", "car")).not.toBe(first);
  });

  it("switches to random on first toggle and reshuffles on subsequent toggles", () => {
    toggleOrReshuffleObjectColorMode();
    expect(getObjectColorModeState()).toEqual({ mode: "random", seed: 1 });
    toggleOrReshuffleObjectColorMode();
    expect(getObjectColorModeState()).toEqual({ mode: "random", seed: 2 });
  });

  it("persists focus selection behavior and combines with enabled flag", () => {
    expect(getFocusSelectionBehavior()).toBe("zoom");
    expect(resolveEffectiveFocusSelectionMode(false, "zoom")).toBe("off");
    setFocusSelectionBehavior("center");
    expect(getFocusSelectionBehavior()).toBe("center");
    expect(resolveEffectiveFocusSelectionMode(true, "center")).toBe("center");
  });
});
