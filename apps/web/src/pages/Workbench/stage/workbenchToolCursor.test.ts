import { describe, expect, it } from "vitest";
import {
  buildWorkbenchToolCursorSvg,
  isWorkbenchCursorToolId,
  resolveWorkbenchToolCursor,
} from "./workbenchToolCursor";

describe("workbenchToolCursor", () => {
  it("recognizes 2D, video, and 3D drawing tool ids", () => {
    expect(isWorkbenchCursorToolId("box")).toBe(true);
    expect(isWorkbenchCursorToolId("polygon")).toBe(true);
    expect(isWorkbenchCursorToolId("smart-point")).toBe(true);
    expect(isWorkbenchCursorToolId("track")).toBe(true);
    expect(isWorkbenchCursorToolId("3d-box")).toBe(true);
    expect(isWorkbenchCursorToolId("3d-measure")).toBe(true);
    expect(isWorkbenchCursorToolId("select")).toBe(false);
    expect(isWorkbenchCursorToolId("hand")).toBe(false);
  });

  it("formats a cached SVG data-URI cursor with hotspot at (9, 9) and crosshair fallback", () => {
    const first = resolveWorkbenchToolCursor("polygon");
    const second = resolveWorkbenchToolCursor("polygon");
    expect(first).toBe(second);
    expect(first).toMatch(/^url\("data:image\/svg\+xml,.+"\) 9 9, crosshair$/);
  });

  it("differentiates smart-point positive and negative polarity cursors", () => {
    const positive = buildWorkbenchToolCursorSvg("smart-point", { polarity: "positive" });
    const negative = buildWorkbenchToolCursorSvg("smart-point", { polarity: "negative" });
    expect(positive).not.toBe(negative);
    expect(resolveWorkbenchToolCursor("smart-point", { polarity: "positive" })).not.toBe(
      resolveWorkbenchToolCursor("smart-point", { polarity: "negative" }),
    );
  });

  it("differentiates mask subtools such as lasso, magic wand, fill, and slice", () => {
    const lasso = buildWorkbenchToolCursorSvg("mask", { maskSubtool: "lasso" });
    const wand = buildWorkbenchToolCursorSvg("mask", { maskSubtool: "magic_wand" });
    const fill = buildWorkbenchToolCursorSvg("mask", { maskSubtool: "fill" });
    const slice = buildWorkbenchToolCursorSvg("mask", { maskSubtool: "slice_mask" });
    expect(new Set([lasso, wand, fill, slice]).size).toBe(4);
  });
});
