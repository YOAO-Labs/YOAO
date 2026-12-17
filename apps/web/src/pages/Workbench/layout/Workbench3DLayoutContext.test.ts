import { describe, expect, it } from "vitest";
import { SHARED_3D_OVERLAY_ATTR, acquireShared3dOverlayHost } from "./Workbench3DLayoutContext";

describe("acquireShared3dOverlayHost", () => {
  it("sets and clears the shared-3d root attribute across overlapping hosts and duplicate releases", () => {
    const root = document.createElement("div");

    const releaseFirst = acquireShared3dOverlayHost(root);
    expect(root.getAttribute(SHARED_3D_OVERLAY_ATTR)).toBe("true");

    const releaseSecond = acquireShared3dOverlayHost(root);
    releaseFirst();
    releaseFirst();
    expect(root.getAttribute(SHARED_3D_OVERLAY_ATTR)).toBe("true");

    releaseSecond();
    expect(root.hasAttribute(SHARED_3D_OVERLAY_ATTR)).toBe(false);
  });
});
