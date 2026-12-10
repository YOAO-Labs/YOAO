import { describe, expect, it } from "vitest";
import {
  WORKBENCH_CROSSHAIR_CURSOR,
  WORKBENCH_CROSSHAIR_CURSOR_SVG,
  WORKBENCH_SELECT_CURSOR,
  WORKBENCH_SELECT_CURSOR_SVG,
} from "./workbenchToolCursor";

describe("workbenchToolCursor", () => {
  it("formats the toolbar-style select pointer cursor with tip hotspot at (4, 4)", () => {
    expect(WORKBENCH_SELECT_CURSOR_SVG).toContain("<path ");
    expect(WORKBENCH_SELECT_CURSOR).toMatch(/^url\("data:image\/svg\+xml,.+"\) 4 4, default$/);
  });

  it("formats the precision crosshair cursor without a bottom-right tool badge", () => {
    expect(WORKBENCH_CROSSHAIR_CURSOR_SVG).not.toContain("<rect ");
    expect(WORKBENCH_CROSSHAIR_CURSOR).toMatch(
      /^url\("data:image\/svg\+xml,.+"\) 10 10, crosshair$/,
    );
  });
});
