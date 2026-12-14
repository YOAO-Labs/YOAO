vi.mock("./pointCloudAssetCache", () => ({
  acquireCameraImageAddress: async (url: string) => ({ url, release: vi.fn() }),
}));
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  isPsrFieldBad,
  isReadOnlyBlockedThreeDKey,
  loadCameraSample,
  parsePsrForm,
  psrFormToGeometry,
  resolveThreeDTransformModeKey,
  selectDeletableThreeDAnnotations,
} from "./ThreeDWorkbench.helpers";
import type { PsrField } from "./ThreeDWorkbench.helpers";
import type { AnnotationResponse, SensorCalibration } from "@/types";
import { dispatchKey } from "../../state/hotkeys";

afterEach(() => {
  vi.unstubAllGlobals();
});

const FULL_FORM: Record<PsrField, string> = {
  cx: "1",
  cy: "2",
  cz: "3",
  l: "4",
  w: "5",
  h: "6",
  yaw: "90",
  pitch: "0",
  roll: "0",
};

describe("loadCameraSample", () => {
  it("取消过期上色任务时立即停止相机图加载", async () => {
    class PendingImage {
      crossOrigin = "";
      naturalWidth = 0;
      naturalHeight = 0;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      src = "";
    }
    vi.stubGlobal("Image", PendingImage);
    const controller = new AbortController();
    const calibration = {
      extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      intrinsic: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    } as SensorCalibration;
    let settled = false;

    const sample = loadCameraSample(
      "https://assets.test/stale-colorize.jpg",
      calibration,
      controller.signal,
    ).then((result) => {
      settled = true;
      return result;
    });
    controller.abort();
    await vi.waitFor(() => expect(settled).toBe(true));

    expect(settled).toBe(true);
    await expect(sample).resolves.toBeNull();
  });
});

describe("isPsrFieldBad", () => {
  it("空字符串非法", () => expect(isPsrFieldBad("cx", "")).toBe(true));
  it("非数字非法", () => expect(isPsrFieldBad("cx", "abc")).toBe(true));
  it("尺寸字段 <= 0 非法", () => {
    expect(isPsrFieldBad("l", "0")).toBe(true);
    expect(isPsrFieldBad("w", "-1")).toBe(true);
  });
  it("中心/朝向字段允许 0 与负数", () => {
    expect(isPsrFieldBad("cx", "0")).toBe(false);
    expect(isPsrFieldBad("yaw", "-30")).toBe(false);
  });
  it("尺寸字段正数合法", () => expect(isPsrFieldBad("h", "1.5")).toBe(false));
});

describe("parsePsrForm", () => {
  it("全字段有效时 valid=true 并解析为数值", () => {
    const { values, valid } = parsePsrForm(FULL_FORM);
    expect(valid).toBe(true);
    expect(values.cx).toBe(1);
    expect(values.yaw).toBe(90);
  });
  it("尺寸为 0 时 valid=false", () => {
    expect(parsePsrForm({ ...FULL_FORM, l: "0" }).valid).toBe(false);
  });
  it("空字段时 valid=false", () => {
    expect(parsePsrForm({ ...FULL_FORM, cx: "" }).valid).toBe(false);
  });
  it("非有限数时 valid=false", () => {
    expect(parsePsrForm({ ...FULL_FORM, cz: "abc" }).valid).toBe(false);
  });
});

describe("psrFormToGeometry", () => {
  it("组装为 box_3d geometry,朝向°转弧度(rotation=[roll, pitch, yaw])", () => {
    const { values } = parsePsrForm(FULL_FORM);
    const deg = Math.PI / 180;
    expect(psrFormToGeometry(values, "raw")).toEqual({
      type: "box_3d",
      center: [1, 2, 3],
      size: [4, 5, 6],
      rotation: [0 * deg, 0 * deg, 90 * deg],
      convention_at_create: "raw",
    });
  });
});

describe("多模态相机切换与切题键位归属", () => {
  it.each([
    ["ArrowLeft", "prev"],
    ["ArrowRight", "next"],
  ] as const)("Mod+%s 只切题，Alt+[ / Alt+] 切换相机标签页", (key, taskDirection) => {
    for (const modifier of ["ctrlKey", "metaKey"] as const) {
      const event = new KeyboardEvent("keydown", { key, [modifier]: true });
      expect(
        dispatchKey(event, {
          stage: "threed",
          isInputFocused: false,
          hasSelection: true,
          pendingActive: false,
        }),
      ).toEqual({ type: "navigateTask", dir: taskDirection });
    }
    expect(
      dispatchKey(new KeyboardEvent("keydown", { key: "[", altKey: true }), {
        stage: "threed",
        isInputFocused: false,
        hasSelection: true,
        pendingActive: false,
      }),
    ).toEqual({ type: "multimodalCycleCamera", dir: -1 });
    expect(
      dispatchKey(new KeyboardEvent("keydown", { key: "]", altKey: true }), {
        stage: "threed",
        isInputFocused: false,
        hasSelection: true,
        pendingActive: false,
      }),
    ).toEqual({ type: "multimodalCycleCamera", dir: 1 });
    expect(
      dispatchKey(new KeyboardEvent("keydown", { key: "0", altKey: true }), {
        stage: "threed",
        isInputFocused: false,
        hasSelection: true,
        pendingActive: false,
      }),
    ).toEqual({ type: "multimodalView3D" });
  });
});

describe("3D Phase 0 键位与删除辅助规则", () => {
  it("resolveThreeDTransformModeKey maps G/R/T without claiming W/E or modified browser chords", () => {
    expect(
      resolveThreeDTransformModeKey({ key: "g", ctrlKey: false, metaKey: false, altKey: false }),
    ).toBe("translate");
    expect(
      resolveThreeDTransformModeKey({ key: "G", ctrlKey: false, metaKey: false, altKey: false }),
    ).toBe("translate");
    expect(
      resolveThreeDTransformModeKey({ key: "r", ctrlKey: false, metaKey: false, altKey: false }),
    ).toBe("rotate");
    expect(
      resolveThreeDTransformModeKey({ key: "t", ctrlKey: false, metaKey: false, altKey: false }),
    ).toBe("scale");
    expect(
      resolveThreeDTransformModeKey({ key: "w", ctrlKey: false, metaKey: false, altKey: false }),
    ).toBeNull();
    expect(
      resolveThreeDTransformModeKey({ key: "e", ctrlKey: false, metaKey: false, altKey: false }),
    ).toBeNull();
    expect(
      resolveThreeDTransformModeKey({ key: "r", ctrlKey: true, metaKey: false, altKey: false }),
    ).toBeNull();
    expect(
      resolveThreeDTransformModeKey({ key: "t", ctrlKey: false, metaKey: true, altKey: false }),
    ).toBeNull();
  });

  it("isReadOnlyBlockedThreeDKey allows plain ArrowLeft/ArrowRight navigation while blocking Shift propagate and G/R/T edits", () => {
    expect(
      isReadOnlyBlockedThreeDKey({
        key: "ArrowLeft",
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
      }),
    ).toBe(false);
    expect(
      isReadOnlyBlockedThreeDKey({
        key: "ArrowRight",
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
      }),
    ).toBe(false);
    expect(
      isReadOnlyBlockedThreeDKey({
        key: "ArrowRight",
        ctrlKey: false,
        metaKey: false,
        shiftKey: true,
      }),
    ).toBe(true);
    expect(
      isReadOnlyBlockedThreeDKey({
        key: "ArrowLeft",
        ctrlKey: true,
        metaKey: false,
        shiftKey: true,
      }),
    ).toBe(true);
    expect(
      isReadOnlyBlockedThreeDKey({ key: "g", ctrlKey: false, metaKey: false, shiftKey: false }),
    ).toBe(true);
    expect(
      isReadOnlyBlockedThreeDKey({ key: "t", ctrlKey: false, metaKey: false, shiftKey: false }),
    ).toBe(true);
    for (const key of "wasdqe") {
      for (const shiftKey of [false, true]) {
        expect(isReadOnlyBlockedThreeDKey({ key, ctrlKey: false, metaKey: false, shiftKey })).toBe(
          false,
        );
      }
    }
    expect(
      isReadOnlyBlockedThreeDKey({ key: "z", ctrlKey: false, metaKey: false, shiftKey: false }),
    ).toBe(true);
  });

  it("selectDeletableThreeDAnnotations includes unlocked box_3d and point_mask_3d while excluding locked items", () => {
    const anns = [
      { id: "b1", is_locked: false, geometry: { type: "box_3d" } },
      { id: "m1", is_locked: false, geometry: { type: "point_mask_3d" } },
      { id: "m2", is_locked: true, geometry: { type: "point_mask_3d" } },
    ] as unknown as AnnotationResponse[];

    expect(selectDeletableThreeDAnnotations(anns, [], "m1").map((a) => a.id)).toEqual(["m1"]);
    expect(
      selectDeletableThreeDAnnotations(anns, ["b1", "m1", "m2"], "b1").map((a) => a.id),
    ).toEqual(["b1", "m1"]);
    expect(selectDeletableThreeDAnnotations(anns, [], "m2")).toEqual([]);
  });
});
