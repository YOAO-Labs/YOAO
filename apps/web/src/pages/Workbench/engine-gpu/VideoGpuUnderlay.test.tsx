import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ANNOTATION_VISUAL } from "../stage/annotationVisual";
import {
  DEFAULT_MEDIA_ENHANCE_ADVANCED,
  resolveMediaEnhanceFullParams,
} from "../stage/shared/mediaImageEnhancer";
import { VideoGpuUnderlay, type VideoGpuUnderlayProps } from "./VideoGpuUnderlay";
import type { WebGpuSurfaceFrame } from "./clahePipeline";
import { getVideoFrameGpuSink } from "./videoFrameSinkRegistry";

const gpu = vi.hoisted(() => ({
  renderWebGpu: vi.fn((_frame: WebGpuSurfaceFrame) => true),
  renderWebGl2: vi.fn(() => true),
  listeners: new Set<() => void>(),
  session: null as {
    generation: number;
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
    syncScene() {}
    dispose() {}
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
  gpu.session = { generation: 1, adapterInfo: {} };
  gpu.renderWebGpu.mockReset().mockReturnValue(true);
  gpu.renderWebGl2.mockReset().mockReturnValue(true);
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
      gpu.session = { generation: 1, adapterInfo };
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
      gpu.session = { generation: 3, adapterInfo: {} };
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
      gpu.session = { generation: 3, adapterInfo: {} };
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
});
