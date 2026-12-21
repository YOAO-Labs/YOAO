import { useRef, useState } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ANNOTATION_VISUAL } from "../stage/annotationVisual";
import { useImageGpuHover } from "../stage/image/useImageGpuHover";
import {
  DEFAULT_MEDIA_ENHANCE_ADVANCED,
  resolveMediaEnhanceFullParams,
} from "../stage/shared/mediaImageEnhancer";
import type { VideoMaskRenderRecord } from "../stage/videoMaskFrames";
import { LazyVideoGpuUnderlay } from "./LazyVideoGpuUnderlay";
import { VideoGpuUnderlay, type VideoGpuUnderlayProps } from "./VideoGpuUnderlay";
import type { WebGpuSurfaceFrame } from "./clahePipeline";
import type { PackedBitMaskSceneBuffers } from "./maskBitTileShader";
import type { GpuStagePickController } from "./unifiedGpuExperiment";
import type { PackedVectorSceneBuffers } from "./vectorPacker";
import { getDirectVideoRenderChannel, getVideoFrameGpuSink } from "./videoFrameSinkRegistry";
import type { WorkbenchRenderWorkerLike } from "./workbenchRenderWorkerClient";
import type {
  MainToRenderWorkerMessage,
  RenderWorkerToMainMessage,
} from "./workbenchRenderWorkerProtocol";

const device = vi.hoisted(() => ({
  queue: { onSubmittedWorkDone: vi.fn(async () => {}) },
}));

const gpu = vi.hoisted(() => ({
  renderWebGpu: vi.fn((_frame: WebGpuSurfaceFrame) => true),
  renderWebGl2: vi.fn(() => true),
  syncScene: vi.fn(
    (_scene: {
      masks: PackedBitMaskSceneBuffers | null;
      vectors: PackedVectorSceneBuffers | null;
      imageWidth: number;
      imageHeight: number;
    }) => {},
  ),
  prepareViewport: vi.fn(async () => {}),
  pickAtScreenPoint: vi.fn(async () => ({
    annotationId: "hover-hit" as string | null,
    rawPickId: 2,
    latencyMs: 0.2,
    source: "r32uint-gpu" as const,
  })),
  invalidateHoverCache: vi.fn(),
  disposePicker: vi.fn(),
  listeners: new Set<() => void>(),
  session: null as {
    generation: number;
    device: typeof device;
    adapterInfo: { isFallbackAdapter?: boolean; architecture?: string };
  } | null,
}));

vi.mock("./runtime", () => {
  const runtime = {
    acquireSession: async () => gpu.session,
    getStatus: () => ({ fallbackReason: gpu.session ? null : "device-lost" }),
    subscribe: (listener: () => void) => {
      gpu.listeners.add(listener);
      return () => gpu.listeners.delete(listener);
    },
    setFallbackBackend: vi.fn(),
    recordFrameTelemetry: vi.fn(),
    recordVideoExternalTelemetry: vi.fn(),
    recordPickTelemetry: vi.fn(),
    acquireExternalDomainLease: vi.fn(async (domain: string) => ({
      generation: 77,
      workbenchId: "wb-video-test",
      domain,
      leaseId: "lease-77",
    })),
    registerDomainRetirementHandler: vi.fn(() => () => {}),
    registerBuffers: vi.fn(() => ({ sync: vi.fn(), dispose: vi.fn() })),
    confirmExternalDomainRetirement: vi.fn(() => true),
    reportExternalDomainDeviceLoss: vi.fn(() => true),
  };
  return { getWorkbenchGpuRuntime: () => runtime };
});
vi.mock("./clahePipeline", () => ({
  WebGpuClaheSurfaceRenderer: class {
    private retainedToken: string | number | null = null;

    renderFrame(frame: WebGpuSurfaceFrame) {
      const ok = gpu.renderWebGpu(frame);
      if (ok && !("overlayOnly" in frame) && !frame.retainedExternalFrame) {
        this.retainedToken = frame.externalVideo?.frameToken ?? null;
      }
      return ok;
    }

    hasRetainedExternalVideoFrame(_source: string, token: string | number) {
      return this.retainedToken === token;
    }

    dispose() {
      this.retainedToken = null;
    }
  },
}));
vi.mock("./VectorMaskGpuPass", () => ({
  VectorMaskGpuPass: class {
    private revision = 0;
    private masks: PackedBitMaskSceneBuffers | null = null;
    private vectors: PackedVectorSceneBuffers | null = null;

    syncScene(scene: {
      masks: PackedBitMaskSceneBuffers | null;
      vectors: PackedVectorSceneBuffers | null;
      imageWidth: number;
      imageHeight: number;
    }) {
      gpu.syncScene(scene);
      this.masks = scene.masks;
      this.vectors = scene.vectors;
      this.revision += 1;
    }

    getSceneRevisionKey() {
      return this.revision;
    }

    hasDrawablePrimitives() {
      return Boolean(this.masks?.tileCount || this.vectors?.shapeCount);
    }

    isActivePick(layer: "vectors" | "masks", pickId: number, annotationId: string) {
      return this[layer]?.pickIdToAnnotationId[pickId] === annotationId;
    }

    dispose() {}
  },
}));
vi.mock("./gpuPicker", () => ({
  GpuR32UintPicker: class {
    prepareViewport = gpu.prepareViewport;
    pickAtScreenPoint = gpu.pickAtScreenPoint;
    invalidateHoverCache = gpu.invalidateHoverCache;

    pickImmediateForPointerEvent(options: {
      normX: number;
      normY: number;
      imgW: number;
      imgH: number;
      scale: number;
      pass?: {
        isActivePick(layer: "vectors" | "masks", pickId: number, annotationId: string): boolean;
      } | null;
      vectorPacker: {
        pickExactAtNormalizedPoint(
          x: number,
          y: number,
          w: number,
          h: number,
          scale: number,
        ): { annotationId: string; pickId: number; drawRank: number } | null;
      };
      maskPacker: {
        pickExactAtNormalizedPoint(
          x: number,
          y: number,
          w: number,
          h: number,
        ): { annotationId: string; pickId: number; drawRank: number } | null;
      };
    }) {
      const vecHit = options.vectorPacker.pickExactAtNormalizedPoint(
        options.normX,
        options.normY,
        options.imgW,
        options.imgH,
        options.scale,
      );
      const maskHit = options.maskPacker.pickExactAtNormalizedPoint(
        options.normX,
        options.normY,
        options.imgW,
        options.imgH,
      );
      let winner =
        vecHit &&
        (!options.pass || options.pass.isActivePick("vectors", vecHit.pickId, vecHit.annotationId))
          ? vecHit
          : null;
      if (
        maskHit &&
        (!options.pass ||
          options.pass.isActivePick("masks", maskHit.pickId, maskHit.annotationId)) &&
        (!winner || maskHit.drawRank >= winner.drawRank)
      ) {
        winner = maskHit;
      }
      return {
        annotationId: winner?.annotationId ?? null,
        rawPickId: winner?.pickId ?? 0,
        latencyMs: 0.1,
        source: "packed-table-sync" as const,
      };
    }

    dispose() {
      gpu.disposePicker();
    }
  },
}));
vi.mock("./webgl2ClaheFallback", () => ({
  WebGl2ClaheFallbackRenderer: class {
    renderFrame = gpu.renderWebGl2;
    dispose() {}
  },
}));

const rafs = new Map<number, FrameRequestCallback>();

function stepPlayback() {
  act(() => {
    const callbacks = [...rafs.values()];
    rafs.clear();
    for (const callback of callbacks) callback(0);
  });
}

function props(overrides: Partial<VideoGpuUnderlayProps> = {}): VideoGpuUnderlayProps {
  const video = document.createElement("video");
  Object.defineProperties(video, {
    readyState: { value: 2 },
    videoWidth: { value: 1280 },
    videoHeight: { value: 720 },
  });
  return {
    gpuSinkScopeKey: "video-test-scope",
    sourceIdentity: "source-1",
    canvasWidth: 200,
    canvasHeight: 100,
    panX: 0,
    panY: 0,
    scale: 1,
    videoEl: video,
    getPausedNativeFrame: () => null,
    displayFrame: null,
    frameIndex: 27,
    preciseFrameIndex: null,
    imageWidth: 1280,
    imageHeight: 720,
    isPlaybackActive: true,
    imageSmoothingEnabled: true,
    mediaEnhance: resolveMediaEnhanceFullParams("", DEFAULT_MEDIA_ENHANCE_ADVANCED),
    onPresentingChange: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  let nextRaf = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    rafs.set(++nextRaf, callback);
    return nextRaf;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => rafs.delete(id));
  gpu.session = { generation: 1, device, adapterInfo: {} };
  gpu.renderWebGpu.mockReset().mockReturnValue(true);
  gpu.renderWebGl2.mockReset().mockReturnValue(true);
  gpu.syncScene.mockClear();
  gpu.prepareViewport.mockReset().mockResolvedValue(undefined);
  gpu.pickAtScreenPoint.mockClear();
  gpu.invalidateHoverCache.mockClear();
  gpu.disposePicker.mockClear();
  device.queue.onSubmittedWorkDone.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  rafs.clear();
});

describe("GPU video presentation", () => {
  it.each([false, true])(
    "leaves ordinary playback on the native plane (WebGL fallback: %s)",
    async (fallback) => {
      const input = props({ forceWebGl2Fallback: fallback });
      const view = render(<VideoGpuUnderlay {...input} />);
      const canvas = await view.findByTestId("workbench-video-gpu-underlay");
      stepPlayback();
      view.rerender(<VideoGpuUnderlay {...input} frameIndex={28} />);
      stepPlayback();
      expect(canvas).not.toBeVisible();
      expect(gpu.renderWebGpu).not.toHaveBeenCalled();
      expect(gpu.renderWebGl2).not.toHaveBeenCalled();
    },
  );

  it.each([{ isFallbackAdapter: true }, { architecture: "swiftshader" }])(
    "keeps software adapters off the video path and still honors Gamma (%o)",
    async (adapterInfo) => {
      gpu.session = { generation: 1, device, adapterInfo };
      const input = props();
      const view = render(<VideoGpuUnderlay {...input} />);
      await act(async () => {});
      expect(getVideoFrameGpuSink(input.gpuSinkScopeKey)).toBeUndefined();
      expect(view.queryByTestId("workbench-video-gpu-underlay")).toBeNull();
      view.rerender(
        <VideoGpuUnderlay {...input} mediaEnhance={{ ...input.mediaEnhance, gamma: 1.5 }} />,
      );
      const canvas = await view.findByTestId("workbench-video-gpu-underlay");
      stepPlayback();
      expect(gpu.renderWebGpu).not.toHaveBeenCalled();
      expect(gpu.renderWebGl2).toHaveBeenCalledTimes(1);
      expect(canvas).toBeVisible();
      view.rerender(<VideoGpuUnderlay {...input} />);
      await waitFor(() => expect(canvas).not.toBeInTheDocument());
    },
  );

  it("keeps annotations on transparent WebGPU over native playback until the last one leaves", async () => {
    const input = props({
      videoVectorInput: {
        imgW: 1280,
        imgH: 720,
        visual: DEFAULT_ANNOTATION_VISUAL,
        entries: [],
        previews: [],
        ghost: {
          id: "ghost",
          color: "#ff0000",
          labelText: "",
          geom: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
        },
        occludedDotFillHex: "#ffffff",
        excludedIds: new Set(),
      },
    });
    const view = render(<VideoGpuUnderlay {...input} />);
    const canvas = await view.findByTestId("workbench-video-gpu-underlay");
    stepPlayback();
    expect(canvas).toBeVisible();
    const first = gpu.renderWebGpu.mock.lastCall?.[0];
    expect(first).toMatchObject({ overlayOnly: true, vectorMaskOverlay: expect.anything() });
    expect(first?.externalVideo).toBeUndefined();
    expect(input.onPresentingChange).toHaveBeenLastCalledWith("webgpu-overlay");
    view.rerender(
      <VideoGpuUnderlay {...input} mediaEnhance={{ ...input.mediaEnhance, gamma: 1.5 }} />,
    );
    stepPlayback();
    expect(gpu.renderWebGpu.mock.lastCall?.[0].externalVideo?.source).toBe(input.videoEl);
    expect(input.onPresentingChange).toHaveBeenLastCalledWith("webgpu");
    view.rerender(<VideoGpuUnderlay {...input} frameIndex={28} />);
    stepPlayback();
    expect(gpu.renderWebGpu.mock.lastCall?.[0].externalVideo).toBeUndefined();
    expect(input.onPresentingChange).toHaveBeenLastCalledWith("webgpu-overlay");
    view.rerender(<VideoGpuUnderlay {...input} videoVectorInput={null} />);
    stepPlayback();
    expect(gpu.renderWebGpu).toHaveBeenCalledTimes(3);
    expect(canvas).not.toBeVisible();
    expect(input.onPresentingChange).toHaveBeenLastCalledWith("none");
  });

  it("hands mask rendering back to Konva on device loss and restores a transparent overlay", async () => {
    const input = props({
      videoMaskInput: {
        imgW: 1280,
        imgH: 720,
        visual: DEFAULT_ANNOTATION_VISUAL,
        fadedOpacity: 0.35,
        objectColorState: { mode: "class", seed: 1 },
        excludedIds: new Set(),
        compareTiles: [
          {
            key: "diff",
            x: 5,
            y: 3,
            width: 2,
            height: 1,
            sampleStep: 1,
            rasterWidth: 2,
            rasterHeight: 1,
            codes: new Uint8Array([1, 2]),
          },
        ],
      },
    });
    const view = render(<VideoGpuUnderlay {...input} />);
    await view.findByTestId("workbench-video-gpu-underlay");
    stepPlayback();
    expect(input.onPresentingChange).toHaveBeenLastCalledWith("webgpu-overlay");
    act(() => {
      gpu.session = null;
      gpu.listeners.forEach((listener) => listener());
    });
    stepPlayback();
    expect(input.onPresentingChange).toHaveBeenLastCalledWith("none");
    expect(view.getByTestId("workbench-video-gpu-underlay")).not.toBeVisible();
    expect(gpu.renderWebGl2).not.toHaveBeenCalled();
    await act(async () => {
      gpu.session = { generation: 3, device, adapterInfo: {} };
      gpu.listeners.forEach((listener) => listener());
    });
    stepPlayback();
    expect(input.onPresentingChange).toHaveBeenLastCalledWith("webgpu-overlay");
    expect(gpu.renderWebGpu).toHaveBeenCalledTimes(2);
    expect(gpu.renderWebGpu.mock.calls.every(([request]) => !request.externalVideo)).toBe(true);
  });

  it("draws only once per frame or viewport change and cancels stale draws", async () => {
    const input = props();
    const enhanced = { ...input, mediaEnhance: { ...input.mediaEnhance, gamma: 1.5 } };
    const view = render(<VideoGpuUnderlay {...enhanced} />);
    await view.findByTestId("workbench-video-gpu-underlay");
    stepPlayback();
    stepPlayback();
    expect(gpu.renderWebGpu).toHaveBeenCalledTimes(1);
    view.rerender(<VideoGpuUnderlay {...enhanced} frameIndex={28} />);
    view.rerender(<VideoGpuUnderlay {...enhanced} frameIndex={29} />);
    stepPlayback();
    expect(gpu.renderWebGpu).toHaveBeenCalledTimes(2);
    expect(gpu.renderWebGpu.mock.lastCall?.[0].externalVideo?.frameToken).toBe("live:29");
    view.rerender(<VideoGpuUnderlay {...enhanced} frameIndex={29} panX={17} />);
    stepPlayback();
    expect(gpu.renderWebGpu.mock.lastCall?.[0].viewport.panX).toBe(17);
    view.rerender(<VideoGpuUnderlay {...enhanced} frameIndex={30} />);
    view.rerender(<VideoGpuUnderlay {...enhanced} frameIndex={30} isPlaybackActive={false} />);
    stepPlayback();
    expect(gpu.renderWebGpu).toHaveBeenCalledTimes(3);
  });

  it.each([
    { fallback: false, backend: "webgpu", attempt: gpu.renderWebGpu },
    { fallback: true, backend: "webgl2-media-fallback", attempt: gpu.renderWebGl2 },
  ])(
    "reveals native playback after a failed $backend frame and recovers",
    async ({ fallback, backend, attempt }) => {
      const input = props({
        forceWebGl2Fallback: fallback,
        mediaEnhance: resolveMediaEnhanceFullParams("", {
          ...DEFAULT_MEDIA_ENHANCE_ADVANCED,
          gamma: 1.5,
        }),
      });
      const view = render(<VideoGpuUnderlay {...input} />);
      const canvas = await view.findByTestId("workbench-video-gpu-underlay");
      await waitFor(() => expect(rafs.size).toBe(1));

      stepPlayback();
      expect(input.onPresentingChange).toHaveBeenLastCalledWith(backend);
      attempt.mockReturnValueOnce(false);
      view.rerender(<VideoGpuUnderlay {...input} frameIndex={28} />);
      stepPlayback();
      expect(input.onPresentingChange).toHaveBeenLastCalledWith("none");
      expect(canvas).not.toBeVisible();

      view.rerender(<VideoGpuUnderlay {...input} frameIndex={29} />);
      stepPlayback();
      expect(input.onPresentingChange).toHaveBeenLastCalledWith(backend);
      expect(canvas).toBeVisible();
    },
  );

  it("stops repeated failures, restores native video and reports unavailable enhancement", async () => {
    const input = props();
    const enhanced = { ...input, mediaEnhance: { ...input.mediaEnhance, gamma: 1.5 } };
    const view = render(<VideoGpuUnderlay {...enhanced} />);
    await view.findByTestId("workbench-video-gpu-underlay");
    stepPlayback();
    gpu.renderWebGpu.mockReturnValue(false);
    gpu.renderWebGl2.mockReturnValue(false);
    for (let frame = 28; frame <= 34; frame++) {
      view.rerender(<VideoGpuUnderlay {...enhanced} frameIndex={frame} />);
      stepPlayback();
    }
    expect(gpu.renderWebGpu).toHaveBeenCalledTimes(3);
    expect(gpu.renderWebGl2).toHaveBeenCalledTimes(2);
    expect(input.onPresentingChange).toHaveBeenLastCalledWith("none");
    expect(view.getByRole("status")).toHaveTextContent("画面增强暂不可用");
    expect(rafs.size).toBe(0);
    view.rerender(<VideoGpuUnderlay {...input} />);
    expect(view.queryByRole("status")).toBeNull();
  });

  it("retires the paused GPU token on loss and presents only the recovered pixels", async () => {
    const markPainted = vi.fn();
    const notifyPresented = vi.fn();
    const input = props({
      isPlaybackActive: false,
      preciseFrameIndex: 27,
      onPreciseFramePainted: markPainted,
      onFramePresented: notifyPresented,
    });
    const view = render(<VideoGpuUnderlay {...input} />);
    await view.findByTestId("workbench-video-gpu-underlay");
    const firstSink = getVideoFrameGpuSink(input.gpuSinkScopeKey);
    if (!firstSink) throw new Error("WebGPU did not register");
    const close = vi.fn();
    vi.stubGlobal(
      "VideoFrame",
      class {
        close = close;
      },
    );
    const raw = new VideoFrame(document.createElement("canvas"), { timestamp: 900_000 });
    const residency = firstSink.ingest({
      frameIndex: 27,
      videoFrame: raw,
      width: 1280,
      height: 720,
    });
    if (!residency) throw new Error("Precise frame was not uploaded");
    const displayFrame = {
      frameIndex: 27,
      gpuResident: true,
      bitmap: null,
      residency,
      width: 1280,
      height: 720,
    } satisfies VideoGpuUnderlayProps["displayFrame"];
    const framePresentation = {
      requestId: 1,
      frameIndex: 27,
      source: "webcodecs",
      image: null,
      gpuResident: true,
      isCurrent: residency.isCurrent,
    } satisfies NonNullable<VideoGpuUnderlayProps["framePresentation"]>;
    view.rerender(
      <VideoGpuUnderlay
        {...input}
        displayFrame={displayFrame}
        framePresentation={framePresentation}
      />,
    );
    expect(close).toHaveBeenCalledTimes(1);
    expect(view.getByTestId("workbench-video-gpu-underlay")).toBeVisible();
    expect(notifyPresented).toHaveBeenCalledWith(framePresentation);
    expect(markPainted).toHaveBeenCalledWith(27);

    markPainted.mockClear();
    notifyPresented.mockClear();
    act(() => {
      gpu.session = null;
      gpu.listeners.forEach((listener) => listener());
    });
    expect(view.getByTestId("workbench-video-gpu-underlay")).not.toBeVisible();
    expect(residency.isCurrent()).toBe(false);
    expect(gpu.renderWebGl2).not.toHaveBeenCalled();
    expect(markPainted).not.toHaveBeenCalled();
    expect(notifyPresented).not.toHaveBeenCalled();

    gpu.renderWebGpu.mockClear();
    await act(async () => {
      gpu.session = { generation: 3, device, adapterInfo: {} };
      gpu.listeners.forEach((listener) => listener());
    });
    expect(view.getByTestId("workbench-video-gpu-underlay")).toHaveAttribute(
      "data-gpu-backend",
      "webgpu",
    );
    expect(gpu.renderWebGpu).not.toHaveBeenCalled();

    vi.stubGlobal(
      "ImageBitmap",
      class {
        width = 1280;
        height = 720;
      },
    );
    const bitmap = new ImageBitmap();
    const recoveredPresentation = {
      ...framePresentation,
      image: bitmap,
      gpuResident: undefined,
      isCurrent: () => true,
    };
    view.rerender(
      <VideoGpuUnderlay
        {...input}
        displayFrame={{ frameIndex: 27, bitmap, width: 1280, height: 720 }}
        framePresentation={recoveredPresentation}
      />,
    );
    expect(gpu.renderWebGpu).toHaveBeenLastCalledWith(
      expect.objectContaining({ baseImage: bitmap }),
    );
    expect(view.getByTestId("workbench-video-gpu-underlay")).toBeVisible();
    expect(notifyPresented.mock.calls).toEqual([[recoveredPresentation]]);
    expect(markPainted.mock.calls).toEqual([[27]]);
  });

  it("uses the native fallback only after evidence for the requested paused frame", async () => {
    const input = props({ isPlaybackActive: false, forceWebGl2Fallback: true });
    const notifyPresented = vi.fn();
    const video = input.videoEl;
    if (!video) throw new Error("Missing native video fixture");
    video.currentTime = 0.91;
    const presentation = {
      requestId: 1,
      frameIndex: 27,
      source: "video-element",
      image: video,
      isCurrent: () => true,
    } satisfies NonNullable<VideoGpuUnderlayProps["framePresentation"]>;
    const view = render(
      <VideoGpuUnderlay
        {...input}
        framePresentation={presentation}
        onFramePresented={notifyPresented}
      />,
    );
    expect(await view.findByTestId("workbench-video-gpu-underlay")).not.toBeVisible();
    expect(gpu.renderWebGl2).not.toHaveBeenCalled();
    expect(notifyPresented).not.toHaveBeenCalled();

    view.rerender(
      <VideoGpuUnderlay
        {...input}
        getPausedNativeFrame={() => ({ frameIndex: 27, mediaTime: 0.9, video, ownerEpoch: 1 })}
        framePresentation={presentation}
        onFramePresented={notifyPresented}
      />,
    );
    expect(gpu.renderWebGl2).toHaveBeenLastCalledWith(
      expect.objectContaining({ baseImage: video }),
    );
    expect(view.getByTestId("workbench-video-gpu-underlay")).toBeVisible();
    expect(notifyPresented.mock.calls).toEqual([[presentation]]);
  });

  it("sets retainFrame: false during active enhanced playback while keeping paused frames retained", async () => {
    const base = props({ isPlaybackActive: true });
    const enhanced = { ...base.mediaEnhance, gamma: 1.5 };
    const input = { ...base, mediaEnhance: enhanced };
    const view = render(<VideoGpuUnderlay {...input} />);
    await view.findByTestId("workbench-video-gpu-underlay");
    stepPlayback();
    expect(gpu.renderWebGpu).toHaveBeenLastCalledWith(
      expect.objectContaining({
        externalVideo: expect.objectContaining({ retainFrame: false }),
      }),
    );

    gpu.renderWebGpu.mockClear();
    const pausedVideo = input.videoEl!;
    pausedVideo.currentTime = 1.0;
    const pausedPresentation = {
      requestId: 2,
      frameIndex: 30,
      source: "video-element" as const,
      image: pausedVideo,
      isCurrent: () => true,
    };
    view.rerender(
      <VideoGpuUnderlay
        {...input}
        isPlaybackActive={false}
        framePresentation={pausedPresentation}
        getPausedNativeFrame={() => ({
          frameIndex: 30,
          mediaTime: 1.0,
          video: pausedVideo,
          ownerEpoch: 1,
        })}
      />,
    );
    expect(gpu.renderWebGpu).toHaveBeenCalled();
    const calls = gpu.renderWebGpu.mock.calls;
    const lastCall = calls[calls.length - 1]?.[0] as
      | { externalVideo?: { retainFrame?: boolean } | null }
      | undefined;
    expect(lastCall?.externalVideo?.retainFrame).toBeUndefined();
  });

  it("keeps enhanced video visible across pause to resume and reuses pending playback rAF", async () => {
    const cancelSpy = vi.fn((id: number) => rafs.delete(id));
    vi.stubGlobal("cancelAnimationFrame", cancelSpy);
    const onPresentingChange = vi.fn();
    const base = props({ isPlaybackActive: false, onPresentingChange });
    const video = base.videoEl!;
    video.currentTime = 1.0;
    const enhanced = {
      ...base,
      mediaEnhance: { ...base.mediaEnhance, gamma: 1.5 },
      getPausedNativeFrame: () => ({
        frameIndex: 27,
        mediaTime: 1.0,
        video,
        ownerEpoch: 1,
      }),
    };
    const view = render(<VideoGpuUnderlay {...enhanced} />);
    const canvas = await view.findByTestId("workbench-video-gpu-underlay");
    expect(canvas).toBeVisible();
    expect(onPresentingChange).toHaveBeenLastCalledWith("webgpu");

    onPresentingChange.mockClear();
    cancelSpy.mockClear();
    view.rerender(<VideoGpuUnderlay {...enhanced} isPlaybackActive={true} frameIndex={28} />);
    expect(canvas).toBeVisible();
    expect(onPresentingChange).not.toHaveBeenCalledWith("none");
    expect(rafs.size).toBe(1);

    view.rerender(<VideoGpuUnderlay {...enhanced} isPlaybackActive={true} frameIndex={29} />);
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(rafs.size).toBe(1);

    stepPlayback();
    expect(gpu.renderWebGpu.mock.lastCall?.[0].externalVideo?.frameToken).toBe("live:29");
    expect(canvas).toBeVisible();
  });

  it("repacks video vectors with startingPickId = packedMasks.nextPickId and invalidates cache when masks change", async () => {
    const base = props({ isPlaybackActive: false, canvasWidth: 400, canvasHeight: 400 });
    const video = base.videoEl!;
    const maskRecord: VideoMaskRenderRecord = {
      id: "mask-a",
      source: "annotation",
      image: {} as CanvasImageSource,
      alpha: Uint8Array.from([255, 255, 255, 255]),
      width: 2,
      height: 2,
      geom: { x: 0, y: 0, w: 1, h: 1 },
      color: "#22c55e",
      zOrder: 0,
      selected: false,
      isTrack: true,
      cacheKey: "mask-a",
    };
    const vectorInput: VideoGpuUnderlayProps["videoVectorInput"] = {
      imgW: 1280,
      imgH: 720,
      visual: DEFAULT_ANNOTATION_VISUAL,
      entries: [
        {
          key: "trk-1",
          id: "trk-1",
          geom: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 },
          color: "#ef4444",
          selected: false,
          dashed: false,
          occluded: false,
          predicted: false,
          labelText: "",
          className: "car",
        },
      ],
      previews: [],
      ghost: null,
      occludedDotFillHex: "#ffffff",
      excludedIds: new Set(),
    };
    const pausedProps: VideoGpuUnderlayProps = {
      ...base,
      getPausedNativeFrame: () => ({ frameIndex: 27, mediaTime: 0.9, video, ownerEpoch: 1 }),
      videoVectorInput: vectorInput,
      videoMaskInput: null,
    };
    const view = render(<VideoGpuUnderlay {...pausedProps} />);
    await view.findByTestId("workbench-video-gpu-underlay");
    expect(gpu.syncScene).toHaveBeenCalledTimes(1);
    expect(gpu.syncScene.mock.lastCall?.[0].vectors?.pickIdToAnnotationId).toEqual(["", "trk-1"]);

    await act(async () => {
      await Promise.resolve();
    });
    gpu.invalidateHoverCache.mockClear();
    view.rerender(
      <VideoGpuUnderlay
        {...pausedProps}
        videoMaskInput={{
          imgW: 1280,
          imgH: 720,
          visual: DEFAULT_ANNOTATION_VISUAL,
          fadedOpacity: 0.35,
          objectColorState: { mode: "class", seed: 1 },
          videoMaskRecords: [maskRecord],
          excludedIds: new Set(),
        }}
      />,
    );
    expect(gpu.syncScene).toHaveBeenCalledTimes(2);
    const synced = gpu.syncScene.mock.lastCall?.[0];
    expect(synced?.masks?.pickIdToAnnotationId).toEqual(["", "mask-a"]);
    expect(synced?.vectors?.pickIdToAnnotationId).toEqual(["", "", "trk-1"]);
    expect(gpu.invalidateHoverCache).toHaveBeenCalled();
  });

  it("forbids prepareHover and probeHoverAtClient GPU readbacks during playback while preserving pickImmediateAtClient", async () => {
    const publish = vi.fn<NonNullable<VideoGpuUnderlayProps["onPickControllerChange"]>>();
    const input = props({
      isPlaybackActive: true,
      canvasWidth: 1000,
      canvasHeight: 1000,
      imageWidth: 1000,
      imageHeight: 1000,
      scale: 1,
      onPickControllerChange: publish,
      videoVectorInput: {
        imgW: 1000,
        imgH: 1000,
        visual: DEFAULT_ANNOTATION_VISUAL,
        entries: [
          {
            key: "v-1",
            id: "v-1",
            geom: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 },
            color: "#ef4444",
            selected: false,
            dashed: false,
            occluded: false,
            predicted: false,
            labelText: "",
            className: "car",
          },
        ],
        previews: [],
        ghost: null,
        occludedDotFillHex: "#ffffff",
        excludedIds: new Set(),
      },
    });
    const view = render(<VideoGpuUnderlay {...input} />);
    await view.findByTestId("workbench-video-gpu-underlay");
    stepPlayback();
    const controller = publish.mock.lastCall?.[0];
    expect(controller).not.toBeNull();

    await controller!.prepareHover(new AbortController().signal);
    const rect = { left: 0, top: 0, width: 1000, height: 1000 } as DOMRect;
    const hoverHit = await controller!.probeHoverAtClient(400, 400, rect);
    expect(gpu.prepareViewport).not.toHaveBeenCalled();
    expect(gpu.pickAtScreenPoint).not.toHaveBeenCalled();
    expect(hoverHit).toBeNull();
    expect(controller!.pickImmediateAtClient(400, 400, rect)).toBe("v-1");
    expect(controller!.pickImmediateAtClient(50, 50, rect)).toBeNull();
  });

  it("waits on the inFlight GPU fence for paused prepareHover, skips playback transitions, and cleans up on fallback or unmount", async () => {
    let finishFrame!: () => void;
    device.queue.onSubmittedWorkDone.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishFrame = resolve;
        }),
    );
    const publish = vi.fn<NonNullable<VideoGpuUnderlayProps["onPickControllerChange"]>>();
    const base = props({
      isPlaybackActive: false,
      canvasWidth: 800,
      canvasHeight: 600,
      imageWidth: 800,
      imageHeight: 600,
      panX: 24,
      onPickControllerChange: publish,
      videoVectorInput: {
        imgW: 800,
        imgH: 600,
        visual: DEFAULT_ANNOTATION_VISUAL,
        entries: [
          {
            key: "v-1",
            id: "v-1",
            geom: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
            color: "#ef4444",
            selected: false,
            dashed: false,
            occluded: false,
            predicted: false,
            labelText: "",
            className: "car",
          },
        ],
        previews: [],
        ghost: null,
        occludedDotFillHex: "#ffffff",
        excludedIds: new Set(),
      },
    });
    const video = base.videoEl!;
    const pausedProps: VideoGpuUnderlayProps = {
      ...base,
      getPausedNativeFrame: () => ({ frameIndex: 27, mediaTime: 0.9, video, ownerEpoch: 1 }),
    };
    const view = render(<VideoGpuUnderlay {...pausedProps} />);
    await view.findByTestId("workbench-video-gpu-underlay");
    const controller = publish.mock.lastCall?.[0] ?? null;
    if (!controller) throw new Error("Expected pick controller");

    const aborted = new AbortController();
    const canceledPrep = controller.prepareHover(aborted.signal);
    aborted.abort();
    const activePrep = controller.prepareHover(new AbortController().signal);
    expect(gpu.prepareViewport).not.toHaveBeenCalled();

    finishFrame();
    await Promise.all([canceledPrep, activePrep]);
    expect(gpu.prepareViewport).toHaveBeenCalledOnce();
    expect(gpu.prepareViewport).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ panX: 24 }),
    );

    gpu.prepareViewport.mockClear();
    let finishSecond!: () => void;
    device.queue.onSubmittedWorkDone.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSecond = resolve;
        }),
    );
    view.rerender(<VideoGpuUnderlay {...pausedProps} panX={48} />);
    const interruptedPrep = controller.prepareHover(new AbortController().signal);
    view.rerender(<VideoGpuUnderlay {...pausedProps} panX={48} isPlaybackActive={true} />);
    finishSecond();
    await interruptedPrep;
    expect(gpu.prepareViewport).not.toHaveBeenCalled();

    act(() => {
      gpu.session = null;
      gpu.listeners.forEach((listener) => listener());
    });
    expect(publish).toHaveBeenLastCalledWith(null);
    expect(gpu.disposePicker).toHaveBeenCalled();

    view.unmount();
  });

  it("invalidates picker cache across paused Effect, WebCodecs sink, and playback rAF paths", async () => {
    const publish = vi.fn<NonNullable<VideoGpuUnderlayProps["onPickControllerChange"]>>();
    const base = props({
      isPlaybackActive: false,
      onPickControllerChange: publish,
      videoVectorInput: {
        imgW: 1280,
        imgH: 720,
        visual: DEFAULT_ANNOTATION_VISUAL,
        entries: [],
        previews: [],
        ghost: {
          id: "g-1",
          color: "#ff0000",
          labelText: "",
          geom: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
        },
        occludedDotFillHex: "#ffffff",
        excludedIds: new Set(),
      },
    });
    const view = render(<VideoGpuUnderlay {...base} />);
    await view.findByTestId("workbench-video-gpu-underlay");

    vi.stubGlobal(
      "VideoFrame",
      class {
        close = vi.fn();
      },
    );
    const sink = getVideoFrameGpuSink(base.gpuSinkScopeKey);
    expect(sink).toBeDefined();
    gpu.invalidateHoverCache.mockClear();
    const frame = new VideoFrame(document.createElement("canvas"), { timestamp: 900_000 });
    sink!.ingest({ frameIndex: 27, videoFrame: frame, width: 1280, height: 720 });
    expect(gpu.invalidateHoverCache).toHaveBeenCalled();
    expect(publish.mock.lastCall?.[0]).not.toBeNull();

    gpu.invalidateHoverCache.mockClear();
    view.rerender(<VideoGpuUnderlay {...base} isPlaybackActive={true} frameIndex={28} />);
    stepPlayback();
    expect(gpu.invalidateHoverCache).toHaveBeenCalled();

    gpu.invalidateHoverCache.mockClear();
    const video = base.videoEl!;
    view.rerender(
      <VideoGpuUnderlay
        {...base}
        isPlaybackActive={false}
        frameIndex={29}
        panX={15}
        getPausedNativeFrame={() => ({ frameIndex: 29, mediaTime: 1.0, video, ownerEpoch: 1 })}
      />,
    );
    expect(gpu.invalidateHoverCache).toHaveBeenCalled();
  });

  it("clears the pick controller when LazyVideoGpuUnderlay is disabled", () => {
    const onPickControllerChange = vi.fn();
    const onPresentingChange = vi.fn();
    render(
      <LazyVideoGpuUnderlay
        {...props({ onPresentingChange, onPickControllerChange })}
        enabled={false}
      />,
    );
    expect(onPresentingChange).toHaveBeenCalledWith("none");
    expect(onPickControllerChange).toHaveBeenCalledWith(null);
  });

  it("warms hover pick map only in paused state after 100ms settle and never during playback", async () => {
    vi.useFakeTimers();
    try {
      const base = props({
        isPlaybackActive: true,
        canvasWidth: 800,
        canvasHeight: 600,
        imageWidth: 800,
        imageHeight: 600,
        videoVectorInput: {
          imgW: 800,
          imgH: 600,
          visual: DEFAULT_ANNOTATION_VISUAL,
          entries: [
            {
              key: "v-1",
              id: "v-1",
              geom: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
              color: "#ef4444",
              selected: false,
              dashed: false,
              occluded: false,
              predicted: false,
              labelText: "",
              className: "car",
            },
          ],
          previews: [],
          ghost: null,
          occludedDotFillHex: "#ffffff",
          excludedIds: new Set(),
        },
      });
      const video = base.videoEl!;

      function Harness({ playing }: { readonly playing: boolean }) {
        const containerRef = useRef<HTMLDivElement>(null);
        const [controller, setController] = useState<GpuStagePickController | null>(null);
        useImageGpuHover(
          playing ? null : controller,
          containerRef,
          `${base.sourceIdentity}#f${base.frameIndex}`,
          { scale: 1, tx: 0, ty: 0 },
          { w: 800, h: 600 },
        );
        return (
          <div ref={containerRef}>
            <VideoGpuUnderlay
              {...base}
              isPlaybackActive={playing}
              getPausedNativeFrame={() => ({
                frameIndex: 27,
                mediaTime: 0.9,
                video,
                ownerEpoch: 1,
              })}
              onPickControllerChange={setController}
            />
          </div>
        );
      }

      const view = render(<Harness playing={true} />);
      await act(async () => {
        await Promise.resolve();
      });
      stepPlayback();
      await act(async () => {
        vi.advanceTimersByTime(500);
        await Promise.resolve();
      });
      expect(gpu.prepareViewport).not.toHaveBeenCalled();

      view.rerender(<Harness playing={false} />);
      await act(async () => {
        vi.advanceTimersByTime(50);
        await Promise.resolve();
      });
      expect(gpu.prepareViewport).not.toHaveBeenCalled();

      await act(async () => {
        vi.advanceTimersByTime(60);
        await Promise.resolve();
      });
      expect(gpu.prepareViewport).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("increments canvasKey deterministically and mounts a fresh canvas across WebGPU -> WebGL2 -> WebGPU loss cycles", async () => {
    const base = props({
      isPlaybackActive: false,
      mediaEnhance: resolveMediaEnhanceFullParams("", {
        ...DEFAULT_MEDIA_ENHANCE_ADVANCED,
        gamma: 1.5,
      }),
    });
    const video = base.videoEl!;
    const pausedProps: VideoGpuUnderlayProps = {
      ...base,
      getPausedNativeFrame: () => ({ frameIndex: 27, mediaTime: 0.9, video, ownerEpoch: 1 }),
    };

    const view = render(<VideoGpuUnderlay {...pausedProps} />);
    const firstCanvas = await view.findByTestId("workbench-video-gpu-underlay");
    expect(firstCanvas).toHaveAttribute("data-gpu-backend", "webgpu");
    const firstKey = Number(firstCanvas.getAttribute("data-canvas-key"));
    expect(firstKey).toBeGreaterThan(0);

    await act(async () => {
      gpu.session = null;
      gpu.listeners.forEach((listener) => listener());
    });
    const fallbackCanvas = view.getByTestId("workbench-video-gpu-underlay");
    expect(fallbackCanvas).not.toBe(firstCanvas);
    expect(fallbackCanvas).toHaveAttribute("data-gpu-backend", "webgl2-media-fallback");
    const secondKey = Number(fallbackCanvas.getAttribute("data-canvas-key"));
    expect(secondKey).toBeGreaterThan(firstKey);

    await act(async () => {
      gpu.session = { generation: 4, device, adapterInfo: {} };
      gpu.listeners.forEach((listener) => listener());
    });
    const recoveredCanvas = view.getByTestId("workbench-video-gpu-underlay");
    expect(recoveredCanvas).not.toBe(fallbackCanvas);
    expect(recoveredCanvas).toHaveAttribute("data-gpu-backend", "webgpu");
    const thirdKey = Number(recoveredCanvas.getAttribute("data-canvas-key"));
    expect(thirdKey).toBeGreaterThan(secondKey);

    let rejectSubmit!: (error: Error) => void;
    device.queue.onSubmittedWorkDone.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSubmit = reject;
        }),
    );
    view.rerender(<VideoGpuUnderlay {...pausedProps} panX={12} />);
    await act(async () => {
      rejectSubmit(new Error("device-lost-mid-submit"));
      await Promise.resolve();
    });
    const secondFallbackCanvas = view.getByTestId("workbench-video-gpu-underlay");
    expect(secondFallbackCanvas).not.toBe(recoveredCanvas);
    expect(secondFallbackCanvas).toHaveAttribute("data-gpu-backend", "webgl2-media-fallback");
    expect(Number(secondFallbackCanvas.getAttribute("data-canvas-key"))).toBeGreaterThan(thirdKey);
  });

  it("uses render worker for unenhanced overlay playback & direct seek channel, switches to main-thread HTMLVideoElement for enhanced playback without createImageBitmap, and falls back on worker crash", async () => {
    const originalTransfer = HTMLCanvasElement.prototype.transferControlToOffscreen;
    HTMLCanvasElement.prototype.transferControlToOffscreen = vi.fn(
      () => ({ width: 200, height: 100 }) as unknown as OffscreenCanvas,
    );
    const createBitmapSpy = vi.fn();
    vi.stubGlobal("createImageBitmap", createBitmapSpy);

    try {
      const workerMessages: MainToRenderWorkerMessage[] = [];
      let activeWorker: WorkbenchRenderWorkerLike | null = null;
      const workerFactory = vi.fn<() => WorkbenchRenderWorkerLike>(() => {
        const worker: WorkbenchRenderWorkerLike = {
          onmessage: null,
          onerror: null,
          onmessageerror: null,
          postMessage(msg) {
            workerMessages.push(msg);
            if (msg.kind === "init") {
              worker.onmessage?.({
                data: {
                  kind: "ready",
                  leaseGeneration: msg.leaseGeneration,
                  adapterInfo: {
                    vendor: "nvidia",
                    architecture: "ampere",
                    device: "rtx-3090",
                    description: "RTX 3090",
                    isFallbackAdapter: false,
                  },
                  hasTimestampQuery: true,
                  preferredFormat: "rgba8unorm",
                  viewportTransport: "post-message",
                },
              } as MessageEvent<RenderWorkerToMainMessage>);
            } else if (msg.kind === "set-target" && msg.overlayOnly) {
              worker.onmessage?.({
                data: {
                  kind: "presented",
                  leaseGeneration: msg.leaseGeneration,
                  confirmation: {
                    ...msg.target,
                    residentToken: null,
                    backend: "webgpu",
                  },
                  mainSubmitMs: 0.4,
                  gpuPassMs: 0.2,
                  overlayOnly: true,
                  allocatedVramBytes: 1024,
                  presentedNewContentFrames: 1,
                  rafIntervalMs: 16,
                },
              } as MessageEvent<RenderWorkerToMainMessage>);
            } else if (msg.kind === "retire") {
              worker.onmessage?.({
                data: {
                  kind: "retired",
                  leaseGeneration: msg.leaseGeneration,
                  reason: msg.reason,
                  retiredBytes: 0,
                  leakedVideoFrames: 0,
                  videoFrameStats: {
                    received: 0,
                    closed: 0,
                    transferred: 0,
                    presented: 0,
                    droppedStale: 0,
                    droppedSuperseded: 0,
                    droppedCancelled: 0,
                    droppedSendFailed: 0,
                    droppedRenderError: 0,
                    droppedPortClosed: 0,
                    droppedRetiring: 0,
                    inFlightCount: 0,
                    pendingCount: 0,
                    liveEstimate: 0,
                  },
                },
              } as MessageEvent<RenderWorkerToMainMessage>);
            }
          },
          terminate: vi.fn(),
        };
        activeWorker = worker;
        return worker;
      });

      const base = props({
        isPlaybackActive: true,
        renderWorkerFactory: workerFactory,
        videoVectorInput: {
          imgW: 1280,
          imgH: 720,
          visual: DEFAULT_ANNOTATION_VISUAL,
          entries: [],
          previews: [],
          ghost: {
            id: "ghost-w",
            color: "#22c55e",
            labelText: "",
            geom: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
          },
          occludedDotFillHex: "#ffffff",
          excludedIds: new Set(),
        },
      });

      const view = render(<VideoGpuUnderlay {...base} />);
      const workerCanvas = await view.findByTestId("workbench-video-gpu-underlay");
      expect(workerCanvas).toHaveAttribute("data-gpu-thread", "worker");
      expect(getDirectVideoRenderChannel(base.gpuSinkScopeKey)).toBeDefined();
      await waitFor(() => {
        expect(
          workerMessages.some((msg) => msg.kind === "set-target" && msg.overlayOnly === true),
        ).toBe(true);
      });
      expect(base.onPresentingChange).toHaveBeenLastCalledWith("webgpu-overlay");
      expect(createBitmapSpy).not.toHaveBeenCalled();

      view.rerender(
        <VideoGpuUnderlay
          {...base}
          isPlaybackActive={true}
          mediaEnhance={{ ...base.mediaEnhance, gamma: 1.5 }}
        />,
      );
      await waitFor(() => {
        expect(view.getByTestId("workbench-video-gpu-underlay")).toHaveAttribute(
          "data-gpu-thread",
          "main",
        );
      });
      expect(workerMessages.some((msg) => msg.kind === "retire")).toBe(true);
      stepPlayback();
      expect(gpu.renderWebGpu.mock.lastCall?.[0].externalVideo?.source).toBe(base.videoEl);
      expect(createBitmapSpy).not.toHaveBeenCalled();

      view.rerender(<VideoGpuUnderlay {...base} isPlaybackActive={false} />);
      const restartedWorkerCanvas = await waitFor(() => {
        const el = view.getByTestId("workbench-video-gpu-underlay");
        expect(el).toHaveAttribute("data-gpu-thread", "worker");
        return el;
      });
      const beforeCrashKey = Number(restartedWorkerCanvas.getAttribute("data-canvas-key"));

      await act(async () => {
        activeWorker?.onerror?.({ message: "video-worker-crash" });
        await Promise.resolve();
      });

      const fallbackCanvas = view.getByTestId("workbench-video-gpu-underlay");
      expect(fallbackCanvas).not.toBe(restartedWorkerCanvas);
      expect(fallbackCanvas).toHaveAttribute("data-gpu-backend", "webgl2-media-fallback");
      expect(fallbackCanvas).toHaveAttribute("data-gpu-thread", "main");
      expect(Number(fallbackCanvas.getAttribute("data-canvas-key"))).toBeGreaterThan(
        beforeCrashKey,
      );
    } finally {
      HTMLCanvasElement.prototype.transferControlToOffscreen = originalTransfer;
    }
  });

  it("invalidates direct-channel residency on rapid A -> B -> A seek so frame A recovers cleanly", async () => {
    const originalTransfer = HTMLCanvasElement.prototype.transferControlToOffscreen;
    HTMLCanvasElement.prototype.transferControlToOffscreen = vi.fn(
      () => ({ width: 640, height: 360 }) as unknown as OffscreenCanvas,
    );
    const originalCreateImageBitmap = globalThis.createImageBitmap;
    globalThis.createImageBitmap = vi.fn(
      async () => ({ width: 1280, height: 720, close: vi.fn() }) as unknown as ImageBitmap,
    );

    try {
      const workerMessages: MainToRenderWorkerMessage[] = [];
      let activeWorker: WorkbenchRenderWorkerLike | null = null;
      const workerFactory = vi.fn<() => WorkbenchRenderWorkerLike>(() => {
        const worker: WorkbenchRenderWorkerLike = {
          onmessage: null,
          onerror: null,
          onmessageerror: null,
          postMessage(msg) {
            workerMessages.push(msg);
            if (msg.kind === "init") {
              worker.onmessage?.({
                data: {
                  kind: "ready",
                  leaseGeneration: msg.leaseGeneration,
                  adapterInfo: {
                    vendor: "nvidia",
                    architecture: "ampere",
                    device: "rtx-3090",
                    description: "RTX 3090",
                    isFallbackAdapter: false,
                  },
                  hasTimestampQuery: true,
                  preferredFormat: "rgba8unorm",
                  viewportTransport: "post-message",
                },
              } as MessageEvent<RenderWorkerToMainMessage>);
            } else if (msg.kind === "submit-image-frame") {
              worker.onmessage?.({
                data: {
                  kind: "presented",
                  leaseGeneration: msg.leaseGeneration,
                  confirmation: {
                    sourceIdentity: msg.sourceIdentity,
                    generation: msg.generation,
                    frameIndex: msg.frameIndex,
                    overlayRevision: 1,
                    viewportRevision: 0,
                    residentToken: msg.residentToken,
                    backend: "webgpu",
                  },
                  mainSubmitMs: 0.4,
                  gpuPassMs: 0.2,
                  overlayOnly: false,
                  allocatedVramBytes: 1024,
                  presentedNewContentFrames: 1,
                  rafIntervalMs: 16,
                },
              } as MessageEvent<RenderWorkerToMainMessage>);
            } else if (msg.kind === "retire") {
              worker.onmessage?.({
                data: {
                  kind: "retired",
                  leaseGeneration: msg.leaseGeneration,
                  reason: msg.reason,
                  retiredBytes: 0,
                  leakedVideoFrames: 0,
                  videoFrameStats: {
                    received: 0,
                    closed: 0,
                    transferred: 0,
                    presented: 0,
                    droppedStale: 0,
                    droppedSuperseded: 0,
                    droppedCancelled: 0,
                    droppedSendFailed: 0,
                    droppedRenderError: 0,
                    droppedPortClosed: 0,
                    droppedRetiring: 0,
                    inFlightCount: 0,
                    pendingCount: 0,
                    liveEstimate: 0,
                  },
                },
              } as MessageEvent<RenderWorkerToMainMessage>);
            }
          },
          terminate: vi.fn(),
        };
        activeWorker = worker;
        return worker;
      });

      const notifyPresented = vi.fn();
      const base = props({
        isPlaybackActive: false,
        frameIndex: 4,
        preciseFrameIndex: 4,
        renderWorkerFactory: workerFactory,
        onFramePresented: notifyPresented,
      });

      const view = render(<VideoGpuUnderlay {...base} />);
      await view.findByTestId("workbench-video-gpu-underlay");
      await act(async () => {
        await Promise.resolve();
      });

      const channel = getDirectVideoRenderChannel(base.gpuSinkScopeKey);
      expect(channel).toBeDefined();
      const targetA = channel!.getActiveTarget();
      expect(targetA?.frameIndex).toBe(4);

      const residencyA = channel!.registerDirectResidency(4, targetA!.generation, 123);
      expect(residencyA).not.toBeNull();
      const onInvalidated = vi.fn();
      residencyA!.subscribe(onInvalidated);

      const displayA = {
        frameIndex: 4,
        bitmap: null,
        gpuResident: true as const,
        residency: residencyA!,
        width: 1280,
        height: 720,
      };
      const presentationA1 = {
        requestId: 1,
        frameIndex: 4,
        source: "webcodecs" as const,
        image: null,
        gpuResident: true,
        isCurrent: residencyA!.isCurrent,
      };

      view.rerender(
        <VideoGpuUnderlay {...base} displayFrame={displayA} framePresentation={presentationA1} />,
      );
      expect(notifyPresented).not.toHaveBeenCalled();
      const lastTargetMsgA = [...workerMessages]
        .reverse()
        .find(
          (m): m is Extract<MainToRenderWorkerMessage, { kind: "set-target" }> =>
            m.kind === "set-target",
        )!;
      const confirm = (residentToken: number) =>
        act(() => {
          activeWorker?.onmessage?.({
            data: {
              kind: "presented",
              leaseGeneration: lastTargetMsgA.leaseGeneration,
              confirmation: {
                ...lastTargetMsgA.target,
                residentToken,
                backend: "webgpu",
              },
              mainSubmitMs: 0.4,
              gpuPassMs: 0.2,
              overlayOnly: false,
              allocatedVramBytes: 1024,
              presentedNewContentFrames: 1,
              rafIntervalMs: 16,
            },
          } as MessageEvent<RenderWorkerToMainMessage>);
        });
      confirm(122);
      expect(notifyPresented).not.toHaveBeenCalled();
      confirm(123);
      expect(residencyA!.isCurrent()).toBe(true);
      expect(notifyPresented).toHaveBeenCalledWith(presentationA1);

      residencyA!.invalidate();
      confirm(124);
      const early = channel!.registerDirectResidency(4, targetA!.generation, 124)!;
      const earlyRequest = { ...presentationA1, requestId: 3, isCurrent: early.isCurrent };
      view.rerender(
        <VideoGpuUnderlay
          {...base}
          displayFrame={{ ...displayA, residency: early }}
          framePresentation={earlyRequest}
        />,
      );
      expect(notifyPresented).toHaveBeenLastCalledWith(earlyRequest);

      view.rerender(
        <VideoGpuUnderlay
          {...base}
          frameIndex={5}
          preciseFrameIndex={5}
          displayFrame={null}
          framePresentation={null}
        />,
      );
      expect(early.isCurrent()).toBe(false);
      expect(onInvalidated).toHaveBeenCalledTimes(1);

      const recoveredBitmap = {
        width: 1280,
        height: 720,
        close: vi.fn(),
      } as unknown as ImageBitmap;
      const recoveredPresentation = {
        requestId: 2,
        frameIndex: 4,
        source: "webcodecs" as const,
        image: recoveredBitmap,
        isCurrent: () => true,
      };
      view.rerender(
        <VideoGpuUnderlay
          {...base}
          frameIndex={4}
          preciseFrameIndex={4}
          displayFrame={{ frameIndex: 4, bitmap: recoveredBitmap, width: 1280, height: 720 }}
          framePresentation={recoveredPresentation}
        />,
      );
      await waitFor(() => {
        expect(notifyPresented).toHaveBeenCalledWith(recoveredPresentation);
      });
    } finally {
      HTMLCanvasElement.prototype.transferControlToOffscreen = originalTransfer;
      globalThis.createImageBitmap = originalCreateImageBitmap;
    }
  });

  it("promptly confirms a new framePresentation request for an already-presented worker frame with unchanged viewport and overlay", async () => {
    const originalTransfer = HTMLCanvasElement.prototype.transferControlToOffscreen;
    HTMLCanvasElement.prototype.transferControlToOffscreen = vi.fn(
      () => ({ width: 640, height: 360 }) as unknown as OffscreenCanvas,
    );
    const originalCreateImageBitmap = globalThis.createImageBitmap;
    globalThis.createImageBitmap = vi.fn(
      async () => ({ width: 1280, height: 720, close: vi.fn() }) as unknown as ImageBitmap,
    );

    try {
      let submitCount = 0;
      const workerFactory = vi.fn<() => WorkbenchRenderWorkerLike>(() => {
        const worker: WorkbenchRenderWorkerLike = {
          onmessage: null,
          onerror: null,
          onmessageerror: null,
          postMessage(msg) {
            if (msg.kind === "init") {
              worker.onmessage?.({
                data: {
                  kind: "ready",
                  leaseGeneration: msg.leaseGeneration,
                  adapterInfo: {
                    vendor: "nvidia",
                    architecture: "ampere",
                    device: "rtx-3090",
                    description: "RTX 3090",
                    isFallbackAdapter: false,
                  },
                  hasTimestampQuery: true,
                  preferredFormat: "rgba8unorm",
                  viewportTransport: "post-message",
                },
              } as MessageEvent<RenderWorkerToMainMessage>);
            } else if (msg.kind === "submit-image-frame") {
              submitCount += 1;
              worker.onmessage?.({
                data: {
                  kind: "presented",
                  leaseGeneration: msg.leaseGeneration,
                  confirmation: {
                    sourceIdentity: msg.sourceIdentity,
                    generation: msg.generation,
                    frameIndex: msg.frameIndex,
                    overlayRevision: 1,
                    viewportRevision: 0,
                    residentToken: msg.residentToken,
                    backend: "webgpu",
                  },
                  mainSubmitMs: 0.4,
                  gpuPassMs: 0.2,
                  overlayOnly: false,
                  allocatedVramBytes: 1024,
                  presentedNewContentFrames: submitCount,
                  rafIntervalMs: 16,
                },
              } as MessageEvent<RenderWorkerToMainMessage>);
            } else if (msg.kind === "retire") {
              worker.onmessage?.({
                data: {
                  kind: "retired",
                  leaseGeneration: msg.leaseGeneration,
                  reason: msg.reason,
                  retiredBytes: 0,
                  leakedVideoFrames: 0,
                  videoFrameStats: {
                    received: 0,
                    closed: 0,
                    transferred: 0,
                    presented: 0,
                    droppedStale: 0,
                    droppedSuperseded: 0,
                    droppedCancelled: 0,
                    droppedSendFailed: 0,
                    droppedRenderError: 0,
                    droppedPortClosed: 0,
                    droppedRetiring: 0,
                    inFlightCount: 0,
                    pendingCount: 0,
                    liveEstimate: 0,
                  },
                },
              } as MessageEvent<RenderWorkerToMainMessage>);
            }
          },
          terminate: vi.fn(),
        };
        return worker;
      });

      const notifyPresented = vi.fn();
      const bitmap = { width: 1280, height: 720, close: vi.fn() } as unknown as ImageBitmap;
      const displayFrame = { frameIndex: 27, bitmap, width: 1280, height: 720 };
      const presentation1 = {
        requestId: 1,
        frameIndex: 27,
        source: "webcodecs" as const,
        image: bitmap,
        isCurrent: () => true,
      };
      const base = props({
        isPlaybackActive: false,
        frameIndex: 27,
        preciseFrameIndex: 27,
        displayFrame,
        framePresentation: presentation1,
        onFramePresented: notifyPresented,
        renderWorkerFactory: workerFactory,
      });

      const view = render(<VideoGpuUnderlay {...base} />);
      await view.findByTestId("workbench-video-gpu-underlay");
      await waitFor(() => {
        expect(notifyPresented).toHaveBeenCalledWith(presentation1);
      });
      expect(submitCount).toBe(1);

      const presentation2 = {
        requestId: 2,
        frameIndex: 27,
        source: "webcodecs" as const,
        image: bitmap,
        isCurrent: () => true,
      };
      view.rerender(<VideoGpuUnderlay {...base} framePresentation={presentation2} />);

      expect(notifyPresented).toHaveBeenCalledWith(presentation2);
      expect(notifyPresented).toHaveBeenCalledTimes(2);
      expect(submitCount).toBe(1);

      const replacement = { ...bitmap } as ImageBitmap;
      const presentation3 = { ...presentation2, requestId: 3, image: replacement };
      view.rerender(
        <VideoGpuUnderlay
          {...base}
          displayFrame={{ ...displayFrame, bitmap: replacement }}
          framePresentation={presentation3}
        />,
      );
      expect(notifyPresented).not.toHaveBeenCalledWith(presentation3);
      await waitFor(() => expect(notifyPresented).toHaveBeenCalledWith(presentation3));
      expect(submitCount).toBe(2);

      const channel = getDirectVideoRenderChannel(base.gpuSinkScopeKey)!;
      const residency = channel.registerDirectResidency(
        27,
        channel.getActiveTarget()!.generation,
        39,
      )!;
      const direct = { ...presentation3, requestId: 4, image: null, gpuResident: true };
      view.rerender(
        <VideoGpuUnderlay
          {...base}
          displayFrame={{ ...displayFrame, bitmap: null, gpuResident: true, residency }}
          framePresentation={direct}
        />,
      );
      expect(notifyPresented).not.toHaveBeenCalledWith(direct);
    } finally {
      HTMLCanvasElement.prototype.transferControlToOffscreen = originalTransfer;
      globalThis.createImageBitmap = originalCreateImageBitmap;
    }
  });

  it("falls back immediately with incremented canvasKey when VideoGpuUnderlay worker startup throws", async () => {
    const originalTransfer = HTMLCanvasElement.prototype.transferControlToOffscreen;
    try {
      HTMLCanvasElement.prototype.transferControlToOffscreen = vi.fn(() => {
        throw new Error("canvas-transfer-failed");
      });
      const onPresenting1 = vi.fn();
      const view1 = render(
        <VideoGpuUnderlay
          {...props({
            isPlaybackActive: false,
            onPresentingChange: onPresenting1,
            renderWorkerFactory: () => {
              throw new Error("should-not-create-worker");
            },
          })}
        />,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const canvas1 = view1.getByTestId("workbench-video-gpu-underlay");
      expect(canvas1).toHaveAttribute("data-gpu-backend", "webgl2-media-fallback");
      expect(canvas1).toHaveAttribute("data-gpu-thread", "main");
      expect(Number(canvas1.getAttribute("data-canvas-key"))).toBeGreaterThan(1);
      view1.unmount();

      HTMLCanvasElement.prototype.transferControlToOffscreen = vi.fn(
        () => ({ width: 640, height: 360 }) as unknown as OffscreenCanvas,
      );
      const onPresenting2 = vi.fn();
      const view2 = render(
        <VideoGpuUnderlay
          {...props({
            isPlaybackActive: false,
            onPresentingChange: onPresenting2,
            renderWorkerFactory: () => {
              throw new Error("worker-ctor-failed");
            },
          })}
        />,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const canvas2 = view2.getByTestId("workbench-video-gpu-underlay");
      expect(canvas2).toHaveAttribute("data-gpu-backend", "webgl2-media-fallback");
      expect(canvas2).toHaveAttribute("data-gpu-thread", "main");
      expect(Number(canvas2.getAttribute("data-canvas-key"))).toBeGreaterThan(1);
    } finally {
      HTMLCanvasElement.prototype.transferControlToOffscreen = originalTransfer;
    }
  });
});
