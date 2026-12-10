import { describe, expect, it } from "vitest";

import {
  POINT_CLOUD_RENDER_ALL,
  POINT_CLOUD_RENDER_MAIN,
  POINT_CLOUD_RENDER_TRI,
  resolvePointCloudRenderPlan,
} from "./pointCloudRenderScheduler";

describe("resolvePointCloudRenderPlan", () => {
  it("tracks mainDirty and triDirty independently", () => {
    expect(resolvePointCloudRenderPlan(POINT_CLOUD_RENDER_MAIN, false)).toEqual({
      renderMain: true,
      renderTri: true,
      mainDirty: true,
      triDirty: false,
    });
    expect(resolvePointCloudRenderPlan(POINT_CLOUD_RENDER_TRI, false)).toEqual({
      renderMain: true,
      renderTri: true,
      mainDirty: false,
      triDirty: true,
    });
    expect(resolvePointCloudRenderPlan(0, false)).toEqual({
      renderMain: false,
      renderTri: false,
      mainDirty: false,
      triDirty: false,
    });
  });

  it("supports partial composite skipping unchanged passes", () => {
    expect(
      resolvePointCloudRenderPlan(POINT_CLOUD_RENDER_MAIN, false, { partialComposite: true }),
    ).toEqual({
      renderMain: true,
      renderTri: false,
      mainDirty: true,
      triDirty: false,
    });
    expect(
      resolvePointCloudRenderPlan(POINT_CLOUD_RENDER_TRI, false, { partialComposite: true }),
    ).toEqual({
      renderMain: false,
      renderTri: true,
      mainDirty: false,
      triDirty: true,
    });
    expect(
      resolvePointCloudRenderPlan(POINT_CLOUD_RENDER_ALL, false, { partialComposite: true }),
    ).toEqual({
      renderMain: true,
      renderTri: true,
      mainDirty: true,
      triDirty: true,
    });
  });
});
