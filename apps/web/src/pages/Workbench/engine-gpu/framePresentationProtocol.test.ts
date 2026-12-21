import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FramePresentationCompositor,
  FramePresentationController,
  type ConfirmedPickSummary,
  type PresentationConfirmation,
  type PresentationTarget,
} from "./framePresentationProtocol";
import type { GpuViewportTransform } from "./schemas";

const BASE_VIEWPORT: GpuViewportTransform = {
  canvasWidth: 800,
  canvasHeight: 600,
  dpr: 1,
  panX: 0,
  panY: 0,
  scale: 1,
};

const RECT = { left: 0, top: 0, width: 800, height: 600 } as DOMRect;

function makePickSummary(
  version: PresentationTarget,
  hitId: string | null,
): ConfirmedPickSummary<string> {
  return {
    version,
    resolveHit: () => hitId,
  };
}

describe("FramePresentationProtocol invariants", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("operates cleanly in a DOM-free Worker scope", () => {
    vi.stubGlobal("window", undefined);
    vi.stubGlobal("document", undefined);

    const controller = new FramePresentationController<string>({
      sourceIdentity: "video-1",
      frameIndex: 0,
    });
    const compositor = new FramePresentationCompositor<string, string>();
    const target = controller.getTarget();
    compositor.setTarget(target);
    expect(
      compositor.stageDecodedFrame({
        sourceIdentity: target.sourceIdentity,
        generation: target.generation,
        frameIndex: target.frameIndex,
        width: 1280,
        height: 720,
        source: "bitmap-0",
        residentToken: "tok-0",
      }),
    ).toBe(true);
    expect(
      compositor.stageOverlay({
        sourceIdentity: target.sourceIdentity,
        generation: target.generation,
        frameIndex: target.frameIndex,
        overlayRevision: target.overlayRevision,
        payload: "overlay-0",
      }),
    ).toBe(true);
    expect(
      compositor.stageViewport({
        sourceIdentity: target.sourceIdentity,
        generation: target.generation,
        viewportRevision: target.viewportRevision,
        viewport: BASE_VIEWPORT,
        imageWidth: 1280,
        imageHeight: 720,
      }),
    ).toBe(true);

    const confirmation = compositor.trySubmit(() => ({
      ok: true,
      residentToken: "tok-0",
      backend: "webgpu",
    }));
    expect(confirmation).not.toBeNull();
    expect(controller.acceptConfirmation(confirmation!)).toBe(true);
    expect(controller.isEditable()).toBe(true);
  });

  it("1) rapid seek A -> B -> A advances generation and rejects stale A confirmation", () => {
    const controller = new FramePresentationController<string>({
      sourceIdentity: "video-seek",
      frameIndex: 10,
    });
    const targetA1 = controller.getTarget();

    const targetB = controller.advanceGeneration({
      sourceIdentity: "video-seek",
      frameIndex: 25,
      reason: "seek",
    });
    expect(targetB.generation).toBe(targetA1.generation + 1);
    expect(controller.isEditable()).toBe(false);

    const targetA2 = controller.advanceGeneration({
      sourceIdentity: "video-seek",
      frameIndex: 10,
      reason: "seek",
    });
    expect(targetA2.frameIndex).toBe(targetA1.frameIndex);
    expect(targetA2.generation).toBe(targetB.generation + 1);

    const onPreciseFramePainted = vi.fn();
    const onFramePresented = vi.fn();
    const staleA1Confirmation: PresentationConfirmation = {
      ...targetA1,
      residentToken: "tok-a1",
      backend: "webgpu",
    };
    expect(
      controller.acceptConfirmation(staleA1Confirmation, {
        onPreciseFramePainted,
        onFramePresented,
      }),
    ).toBe(false);
    expect(controller.isEditable()).toBe(false);
    expect(onPreciseFramePainted).not.toHaveBeenCalled();
    expect(onFramePresented).not.toHaveBeenCalled();

    const freshA2Confirmation: PresentationConfirmation = {
      ...targetA2,
      residentToken: "tok-a2",
      backend: "webgpu",
    };
    expect(
      controller.acceptConfirmation(freshA2Confirmation, {
        onPreciseFramePainted,
        onFramePresented,
      }),
    ).toBe(true);
    expect(controller.isEditable()).toBe(true);
    expect(onPreciseFramePainted).toHaveBeenCalledWith(10);
    expect(onFramePresented).toHaveBeenCalledWith(freshA2Confirmation);
  });

  it("2) task switch with identical frameIndex 0 -> 0 invalidates prior confirmation and blocks editing", () => {
    const controller = new FramePresentationController<string>({
      sourceIdentity: "task-A",
      frameIndex: 0,
    });
    const taskATarget = controller.getTarget();
    const taskAConfirmation: PresentationConfirmation = {
      ...taskATarget,
      residentToken: "tok-task-a-0",
      backend: "webgpu",
    };
    expect(
      controller.acceptConfirmation(taskAConfirmation, {
        pickSummary: makePickSummary(taskATarget, "ann-task-a"),
      }),
    ).toBe(true);
    expect(controller.isEditable()).toBe(true);
    expect(controller.pickImmediateAtClient(10, 10, RECT)).toBe("ann-task-a");

    const taskBTarget = controller.advanceGeneration({
      sourceIdentity: "task-B",
      frameIndex: 0,
      reason: "source-switch",
    });
    expect(taskBTarget.frameIndex).toBe(0);
    expect(taskBTarget.generation).toBeGreaterThan(taskATarget.generation);
    expect(controller.isEditable()).toBe(false);
    expect(controller.getEditableState().kind).toBe("waiting");
    expect(controller.pickImmediateAtClient(10, 10, RECT)).toBeNull();
    expect(controller.canReuseResidentBase("tok-task-a-0")).toBe(false);

    expect(controller.acceptConfirmation(taskAConfirmation)).toBe(false);
    expect(controller.isEditable()).toBe(false);

    const taskBConfirmation: PresentationConfirmation = {
      ...taskBTarget,
      residentToken: "tok-task-b-0",
      backend: "webgpu",
    };
    expect(
      controller.acceptConfirmation(taskBConfirmation, {
        pickSummary: makePickSummary(taskBTarget, "ann-task-b"),
      }),
    ).toBe(true);
    expect(controller.isEditable()).toBe(true);
    expect(controller.pickImmediateAtClient(10, 10, RECT)).toBe("ann-task-b");
  });

  it("3) rejects out-of-order decode vs overlay revision until all versions match active target", () => {
    const controller = new FramePresentationController<string>({
      sourceIdentity: "video-oo",
      frameIndex: 5,
      overlayRevision: 1,
      viewportRevision: 1,
    });
    const compositor = new FramePresentationCompositor<string, string>();
    const target = controller.advanceGeneration({
      sourceIdentity: "video-oo",
      frameIndex: 6,
      reason: "seek",
      overlayRevision: 3,
      viewportRevision: 2,
    });
    compositor.setTarget(target);

    expect(
      compositor.stageDecodedFrame({
        sourceIdentity: "video-oo",
        generation: target.generation - 1,
        frameIndex: 5,
        width: 1280,
        height: 720,
        source: "old-frame",
        residentToken: "old-tok",
      }),
    ).toBe(false);

    expect(
      compositor.stageOverlay({
        sourceIdentity: "video-oo",
        generation: target.generation,
        frameIndex: 6,
        overlayRevision: 2,
        payload: "stale-overlay-rev-2",
      }),
    ).toBe(false);

    expect(
      compositor.stageOverlay({
        sourceIdentity: "video-oo",
        generation: target.generation,
        frameIndex: 6,
        overlayRevision: 3,
        payload: "overlay-rev-3",
      }),
    ).toBe(true);
    expect(
      compositor.stageViewport({
        sourceIdentity: "video-oo",
        generation: target.generation,
        viewportRevision: 2,
        viewport: BASE_VIEWPORT,
        imageWidth: 1280,
        imageHeight: 720,
      }),
    ).toBe(true);

    expect(compositor.canCompositeActiveTarget()).toBe(false);
    expect(
      compositor.trySubmit(() => ({
        ok: true,
        residentToken: "should-not-run",
        backend: "webgpu",
      })),
    ).toBeNull();

    expect(
      compositor.stageDecodedFrame({
        sourceIdentity: "video-oo",
        generation: target.generation,
        frameIndex: 6,
        width: 1280,
        height: 720,
        source: "frame-6",
        residentToken: "tok-6",
      }),
    ).toBe(true);
    expect(compositor.canCompositeActiveTarget()).toBe(true);

    const submitSpy = vi.fn(() => ({
      ok: true,
      residentToken: "tok-6",
      backend: "webgpu" as const,
    }));
    const confirmed = compositor.trySubmit(submitSpy);
    expect(submitSpy).toHaveBeenCalledTimes(1);
    expect(confirmed).toMatchObject({
      sourceIdentity: "video-oo",
      generation: target.generation,
      frameIndex: 6,
      overlayRevision: 3,
      viewportRevision: 2,
      residentToken: "tok-6",
    });
  });

  it("4) paused pan/zoom and overlay edits reuse resident base, and resident invalidation forces re-decode", () => {
    const controller = new FramePresentationController<string>({
      sourceIdentity: "video-paused",
      frameIndex: 12,
      overlayRevision: 1,
      viewportRevision: 1,
    });
    const compositor = new FramePresentationCompositor<string, string>();
    const t0 = controller.getTarget();
    compositor.setTarget(t0);
    compositor.stageDecodedFrame({
      sourceIdentity: t0.sourceIdentity,
      generation: t0.generation,
      frameIndex: t0.frameIndex,
      width: 1280,
      height: 720,
      source: "decoded-12",
      residentToken: "res-12",
    });
    compositor.stageOverlay({
      sourceIdentity: t0.sourceIdentity,
      generation: t0.generation,
      frameIndex: t0.frameIndex,
      overlayRevision: t0.overlayRevision,
      payload: "ov-1",
    });
    compositor.stageViewport({
      sourceIdentity: t0.sourceIdentity,
      generation: t0.generation,
      viewportRevision: t0.viewportRevision,
      viewport: BASE_VIEWPORT,
      imageWidth: 1280,
      imageHeight: 720,
    });
    const c0 = compositor.trySubmit(() => ({
      ok: true,
      residentToken: "res-12",
      backend: "webgpu",
    }))!;
    expect(controller.acceptConfirmation(c0)).toBe(true);
    expect(controller.canReuseResidentBase("res-12")).toBe(true);

    const tPan = controller.updateViewport();
    expect(tPan.generation).toBe(t0.generation);
    expect(tPan.viewportRevision).toBe(2);
    expect(controller.isEditable()).toBe(false);
    expect(controller.canReuseResidentBase("res-12")).toBe(true);

    compositor.setTarget(tPan);
    compositor.stageViewport({
      sourceIdentity: tPan.sourceIdentity,
      generation: tPan.generation,
      viewportRevision: tPan.viewportRevision,
      viewport: { ...BASE_VIEWPORT, panX: 48, scale: 2 },
      imageWidth: 1280,
      imageHeight: 720,
    });
    const cPan = compositor.trySubmit((bundle) => {
      expect(bundle.base).toEqual({ kind: "resident", residentToken: "res-12" });
      return { ok: true, residentToken: "res-12", backend: "webgpu" };
    });
    expect(cPan).not.toBeNull();
    expect(controller.acceptConfirmation(cPan!)).toBe(true);
    expect(controller.isEditable()).toBe(true);

    const tOv = controller.updateOverlay();
    compositor.setTarget(tOv);
    compositor.stageOverlay({
      sourceIdentity: tOv.sourceIdentity,
      generation: tOv.generation,
      frameIndex: tOv.frameIndex,
      overlayRevision: tOv.overlayRevision,
      payload: "ov-2",
    });
    const cOv = compositor.trySubmit((bundle) => {
      expect(bundle.base).toEqual({ kind: "resident", residentToken: "res-12" });
      return { ok: true, residentToken: "res-12", backend: "webgpu" };
    });
    expect(controller.acceptConfirmation(cOv!)).toBe(true);

    controller.invalidateResident();
    compositor.invalidateResident();
    expect(controller.isEditable()).toBe(false);
    expect(controller.getEditableState()).toMatchObject({
      kind: "resident-invalidated",
      editable: false,
      invalidatedToken: "res-12",
    });
    expect(controller.canReuseResidentBase("res-12")).toBe(false);
    expect(compositor.canCompositeActiveTarget()).toBe(false);
    expect(
      controller.acceptConfirmation({
        ...controller.getTarget(),
        residentToken: "res-12",
        backend: "webgpu",
      }),
    ).toBe(false);

    const freshTarget = controller.getTarget();
    compositor.stageDecodedFrame({
      sourceIdentity: freshTarget.sourceIdentity,
      generation: freshTarget.generation,
      frameIndex: freshTarget.frameIndex,
      width: 1280,
      height: 720,
      source: "re-decoded-12",
      residentToken: "res-12-fresh",
    });
    const cFresh = compositor.trySubmit((bundle) => {
      expect(bundle.base.kind).toBe("decoded");
      return { ok: true, residentToken: "res-12-fresh", backend: "webgpu" };
    });
    expect(cFresh).not.toBeNull();
    expect(controller.acceptConfirmation(cFresh!)).toBe(true);
    expect(controller.isEditable()).toBe(true);
  });

  it("5) rejects late stale confirmation without opening editing or overwriting newer frame", () => {
    const controller = new FramePresentationController<string>({
      sourceIdentity: "video-late",
      frameIndex: 1,
    });
    const t1 = controller.getTarget();
    const t2 = controller.advanceGeneration({
      sourceIdentity: "video-late",
      frameIndex: 2,
      reason: "seek",
    });
    const c2: PresentationConfirmation = {
      ...t2,
      residentToken: "tok-2",
      backend: "webgpu",
    };
    expect(
      controller.acceptConfirmation(c2, {
        pickSummary: makePickSummary(t2, "ann-2"),
      }),
    ).toBe(true);

    const onPreciseFramePainted = vi.fn();
    const onFramePresented = vi.fn();
    const lateC1: PresentationConfirmation = {
      ...t1,
      residentToken: "tok-1",
      backend: "webgpu",
    };
    expect(
      controller.acceptConfirmation(lateC1, {
        onPreciseFramePainted,
        onFramePresented,
        pickSummary: makePickSummary(t1, "ann-1"),
      }),
    ).toBe(false);
    expect(onPreciseFramePainted).not.toHaveBeenCalled();
    expect(onFramePresented).not.toHaveBeenCalled();
    expect(controller.getConfirmedVersion()).toEqual(c2);
    expect(controller.getResidentBase()?.residentToken).toBe("tok-2");
    expect(controller.pickImmediateAtClient(50, 50, RECT)).toBe("ann-2");
  });

  it("6) invalidates pending confirmation when device is lost mid-submit", async () => {
    const controller = new FramePresentationController<string>({
      sourceIdentity: "video-loss",
      frameIndex: 7,
    });
    const compositor = new FramePresentationCompositor<string, string>();
    const target = controller.getTarget();
    compositor.setTarget(target);
    compositor.stageDecodedFrame({
      sourceIdentity: target.sourceIdentity,
      generation: target.generation,
      frameIndex: target.frameIndex,
      width: 1280,
      height: 720,
      source: "frame-7",
      residentToken: "tok-7",
    });
    compositor.stageOverlay({
      sourceIdentity: target.sourceIdentity,
      generation: target.generation,
      frameIndex: target.frameIndex,
      overlayRevision: target.overlayRevision,
      payload: "ov",
    });
    compositor.stageViewport({
      sourceIdentity: target.sourceIdentity,
      generation: target.generation,
      viewportRevision: target.viewportRevision,
      viewport: BASE_VIEWPORT,
      imageWidth: 1280,
      imageHeight: 720,
    });

    let finishSubmit!: () => void;
    const submitPromise = compositor.trySubmitAsync(
      () =>
        new Promise((resolve) => {
          finishSubmit = () =>
            resolve({
              ok: true,
              residentToken: "tok-7",
              backend: "webgpu",
            });
        }),
    );

    compositor.markDeviceLost();
    controller.handleDeviceLoss("webgpu-device-lost");
    finishSubmit();

    const maybeConfirm = await submitPromise;
    expect(maybeConfirm).toBeNull();
    expect(controller.isEditable()).toBe(false);
    expect(controller.getEditableState()).toMatchObject({
      kind: "failed",
      editable: false,
      reason: "webgpu-device-lost",
    });
    expect(
      controller.acceptConfirmation({
        ...target,
        residentToken: "tok-7",
        backend: "webgpu",
      }),
    ).toBe(false);
  });

  it("7) keeps synchronous pickImmediateAtClient < 1ms and strictly bound to confirmed presentation version", () => {
    const controller = new FramePresentationController<string>({
      sourceIdentity: "image-pick",
      frameIndex: 0,
      overlayRevision: 1,
      viewportRevision: 1,
    });
    const t1 = controller.getTarget();
    expect(controller.pickImmediateAtClient(100, 100, RECT)).toBeNull();

    expect(
      controller.acceptConfirmation(
        { ...t1, residentToken: null, backend: "webgpu" },
        { pickSummary: makePickSummary(t1, "box-v1") },
      ),
    ).toBe(true);

    const start = performance.now();
    const hit1 = controller.pickImmediateAtClient(100, 100, RECT);
    const elapsedMs = performance.now() - start;
    expect(hit1).toBe("box-v1");
    expect(elapsedMs).toBeLessThan(1);
    expect(controller.isCacheValidForVersion(t1)).toBe(true);

    const t2 = controller.updateViewport();
    expect(controller.isCacheValidForVersion(t1)).toBe(false);
    expect(controller.pickImmediateAtClient(100, 100, RECT)).toBeNull();
    expect(controller.publishPickSummary(makePickSummary(t1, "stale-v1"))).toBe(false);

    expect(
      controller.acceptConfirmation(
        { ...t2, residentToken: null, backend: "webgpu" },
        { pickSummary: makePickSummary(t2, "box-v2") },
      ),
    ).toBe(true);
    expect(controller.pickImmediateAtClient(100, 100, RECT)).toBe("box-v2");

    controller.advanceGeneration({
      sourceIdentity: "image-pick",
      frameIndex: 0,
      reason: "playback-toggle",
    });
    expect(controller.pickImmediateAtClient(100, 100, RECT)).toBeNull();
  });
});
