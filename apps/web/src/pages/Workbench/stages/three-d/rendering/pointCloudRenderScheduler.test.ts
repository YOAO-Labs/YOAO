import { describe, expect, it, vi } from "vitest";

import {
  POINT_CLOUD_RENDER_ALL,
  POINT_CLOUD_RENDER_MAIN,
  POINT_CLOUD_RENDER_TRI,
  PointCloudRenderScheduler,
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

describe("PointCloudRenderScheduler pause and resume", () => {
  it("cancels pending frames while paused and flushes accumulated dirty mask on resume", () => {
    let nextId = 1;
    const queued = new Map<number, FrameRequestCallback>();
    const requestFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextId++;
      queued.set(id, cb);
      return id;
    });
    const cancelFrame = vi.fn((id: number) => {
      queued.delete(id);
    });
    const render = vi.fn();

    const scheduler = new PointCloudRenderScheduler(render, requestFrame, cancelFrame);
    scheduler.invalidate(POINT_CLOUD_RENDER_MAIN);
    expect(requestFrame).toHaveBeenCalledTimes(1);

    scheduler.setPaused(true);
    expect(cancelFrame).toHaveBeenCalledTimes(1);
    expect(queued.size).toBe(0);

    scheduler.invalidate(POINT_CLOUD_RENDER_TRI);
    expect(requestFrame).toHaveBeenCalledTimes(1);
    expect(render).not.toHaveBeenCalled();

    scheduler.setPaused(false);
    expect(requestFrame).toHaveBeenCalledTimes(2);
    for (const cb of queued.values()) cb(16);
    expect(render).toHaveBeenCalledWith(POINT_CLOUD_RENDER_ALL);
  });
});
