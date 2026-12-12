import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MEDIA_ENHANCE_ADVANCED,
  resolveMediaEnhanceFullParams,
} from "../stage/shared/mediaImageEnhancer";
import { VideoGpuUnderlay, type VideoGpuUnderlayProps } from "./VideoGpuUnderlay";
import type { WebGpuClaheFrameRequest } from "./clahePipeline";
import { getVideoFrameGpuSink } from "./videoFrameSinkRegistry";

const gpu = vi.hoisted(() => ({
  renderWebGpu: vi.fn((_frame: WebGpuClaheFrameRequest) => true),
  renderWebGl2: vi.fn(() => true),
  listeners: new Set<() => void>(),
  session: { generation: 1 } as { generation: number } | null,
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

    renderFrame(frame: WebGpuClaheFrameRequest) {
      const ok = gpu.renderWebGpu(frame);
      if (ok && !frame.retainedExternalFrame) {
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
  gpu.session = { generation: 1 };
  gpu.renderWebGpu.mockReset().mockReturnValue(true);
  gpu.renderWebGl2.mockReset().mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  rafs.clear();
});

describe("GPU video presentation", () => {
  it.each([
    { fallback: false, backend: "webgpu", attempt: gpu.renderWebGpu },
    { fallback: true, backend: "webgl2-media-fallback", attempt: gpu.renderWebGl2 },
  ])(
    "reveals native playback after a failed $backend frame and recovers",
    async ({ fallback, backend, attempt }) => {
      const input = props({ forceWebGl2Fallback: fallback });
      const view = render(<VideoGpuUnderlay {...input} />);
      const canvas = await view.findByTestId("workbench-video-gpu-underlay");
      await waitFor(() => expect(rafs.size).toBe(1));

      stepPlayback();
      expect(input.onPresentingChange).toHaveBeenLastCalledWith(true, backend);
      attempt.mockReturnValueOnce(false);
      stepPlayback();
      expect(input.onPresentingChange).toHaveBeenLastCalledWith(false, "legacy-canvas2d");
      expect(canvas).not.toBeVisible();

      stepPlayback();
      expect(input.onPresentingChange).toHaveBeenLastCalledWith(true, backend);
      expect(canvas).toBeVisible();
    },
  );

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
      gpu.session = { generation: 3 };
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
});
