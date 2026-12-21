import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_ANNOTATION_VISUAL } from "../stage/annotationVisual";
import {
  DEFAULT_MEDIA_ENHANCE_ADVANCED,
  resolveMediaEnhanceFullParams,
} from "../stage/shared/mediaImageEnhancer";
import { MediaGpuUnderlay, type MediaGpuUnderlayProps } from "./MediaGpuUnderlay";
import type { WorkbenchRenderWorkerLike } from "./workbenchRenderWorkerClient";
import type {
  MainToRenderWorkerMessage,
  RenderWorkerToMainMessage,
} from "./workbenchRenderWorkerProtocol";

const device = vi.hoisted(() => ({ queue: { onSubmittedWorkDone: vi.fn(async () => {}) } }));
const gpu = vi.hoisted(() => ({
  draw: vi.fn(() => true),
  acquireSession: vi.fn(async () => ({
    device,
    generation: 1,
    adapterInfo: { architecture: "swiftshader" },
  })),
  listeners: new Set<() => void>(),
  subscribe: (listener: () => void) => {
    gpu.listeners.add(listener);
    return () => gpu.listeners.delete(listener);
  },
  getStatus: vi.fn((): { active: boolean; fallbackReason: string | null } => ({
    active: true,
    fallbackReason: null,
  })),
  webgpuDraw: vi.fn(() => true),
  syncScene: vi.fn(),
  cam3dSyncScene: vi.fn(),
  cam3dUpdateLiveDraft: vi.fn(() => true),
  cam3dDispose: vi.fn(),
  prepareViewport: vi.fn(async () => {}),
  setFallbackBackend: vi.fn(),
  recordFrameTelemetry: vi.fn(),
  recordPickTelemetry: vi.fn(),
  acquireExternalDomainLease: vi.fn(async (domain: string) => ({
    generation: 99,
    workbenchId: "wb-test",
    domain,
    leaseId: "lease-99",
  })),
  registerDomainRetirementHandler: vi.fn(() => () => {}),
  registerBuffers: vi.fn(() => ({ sync: vi.fn(), dispose: vi.fn() })),
  confirmExternalDomainRetirement: vi.fn(() => true),
  reportExternalDomainDeviceLoss: vi.fn(() => true),
}));
vi.mock("./runtime", () => ({ getWorkbenchGpuRuntime: () => gpu }));
vi.mock("./clahePipeline", () => ({
  WebGpuClaheSurfaceRenderer: class {
    renderFrame = gpu.webgpuDraw;
    dispose() {}
  },
}));
vi.mock("./VectorMaskGpuPass", () => ({
  VectorMaskGpuPass: class {
    syncScene = gpu.syncScene;
    getSceneRevisionKey() {
      return 1;
    }
    dispose() {}
  },
}));
vi.mock("./Camera3DProjectionGpuPass", () => ({
  Camera3DProjectionGpuPass: class {
    syncScene = gpu.cam3dSyncScene;
    updateLiveDraft = gpu.cam3dUpdateLiveDraft;
    dispose = gpu.cam3dDispose;
  },
}));
vi.mock("./gpuPicker", () => ({
  GpuR32UintPicker: class {
    prepareViewport = gpu.prepareViewport;
    invalidateHoverCache() {}
    dispose() {}
  },
}));
vi.mock("./webgl2ClaheFallback", () => ({
  WebGl2ClaheFallbackRenderer: class {
    renderFrame = gpu.draw;
    dispose() {}
  },
}));

function imageProps(): MediaGpuUnderlayProps {
  return {
    sourceIdentity: "image",
    canvasWidth: 800,
    canvasHeight: 600,
    panX: 0,
    panY: 0,
    scale: 1,
    baseImage: document.createElement("canvas"),
    imageWidth: 4096,
    imageHeight: 2160,
    imageSmoothingEnabled: true,
    mediaEnhance: resolveMediaEnhanceFullParams("", DEFAULT_MEDIA_ENHANCE_ADVANCED),
    onPresentingChange: vi.fn(),
    onVectorBackendChange: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function vectorInput() {
  return {
    imgW: 4096,
    imgH: 2160,
    visual: DEFAULT_ANNOTATION_VISUAL,
    fadedOpacity: 0.35,
    objectColorState: { mode: "class" as const, seed: 1 },
    colorConfig: {},
    aiBoxes: [],
    visibleSortedUserBoxes: [],
    excludedIds: new Set<string>(),
  };
}

it("waits for a slow first frame and skips canceled hover preparations", async () => {
  gpu.acquireSession.mockResolvedValueOnce({
    generation: 2,
    adapterInfo: { architecture: "ampere" },
    device,
  });
  let finish!: () => void;
  device.queue.onSubmittedWorkDone.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const publish = vi.fn<NonNullable<MediaGpuUnderlayProps["onPickControllerChange"]>>();
  const view = render(
    <MediaGpuUnderlay
      {...imageProps()}
      panX={32}
      vectorSceneInput={vectorInput()}
      onPickControllerChange={publish}
    />,
  );
  await view.findByTestId("workbench-media-gpu-underlay");
  const controller = publish.mock.calls[0][0]!;
  const old = new AbortController();
  const canceled = controller.prepareHover(old.signal);
  old.abort();
  const current = controller.prepareHover(new AbortController().signal);
  expect(gpu.prepareViewport).not.toHaveBeenCalled();
  finish();
  await Promise.all([canceled, current]);
  expect(gpu.prepareViewport).toHaveBeenCalledOnce();
  expect(gpu.prepareViewport).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ panX: 32 }),
  );
  expect(device.queue.onSubmittedWorkDone).toHaveBeenCalledOnce();
});

it("leaves the WebGL2 image untouched while Konva edits annotations, but redraws for tiles and view changes", async () => {
  const props = imageProps();
  const view = render(<MediaGpuUnderlay {...props} />);
  expect(await view.findByTestId("workbench-media-gpu-underlay")).toHaveAttribute(
    "data-gpu-backend",
    "webgl2-media-fallback",
  );
  expect(props.onVectorBackendChange).toHaveBeenLastCalledWith("fallback");
  expect(props.onPresentingChange).toHaveBeenLastCalledWith(true, "webgl2-media-fallback");
  const vectors = vectorInput();
  for (let i = 0; i < 40; i++) {
    view.rerender(
      <MediaGpuUnderlay
        {...props}
        vectorSceneInput={{ ...vectors, excludedIds: new Set([String(i)]) }}
      />,
    );
  }
  expect(gpu.draw).toHaveBeenCalledTimes(1);
  view.rerender(<MediaGpuUnderlay {...props} panX={45} />);
  view.rerender(<MediaGpuUnderlay {...props} panX={45} tileRevision={2} />);
  expect(gpu.draw).toHaveBeenCalledTimes(3);
});

it("ignores stale sessions during loss and adopts a recovered device only once", async () => {
  const adapterInfo = { architecture: "ampere" };
  let ready!: () => void;
  gpu.acquireSession.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        ready = () => resolve({ generation: 1, adapterInfo, device });
      }),
  );
  const props = imageProps();
  const view = render(<MediaGpuUnderlay {...props} />);
  function notify() {
    for (const listener of gpu.listeners) listener();
  }
  gpu.getStatus.mockReturnValue({ active: false, fallbackReason: "webgpu-device-lost" });
  await act(async () => {
    notify();
    ready();
  });
  expect(gpu.webgpuDraw).not.toHaveBeenCalled();
  const fallback = view.getByTestId("workbench-media-gpu-underlay");
  expect(fallback).toHaveAttribute("data-gpu-backend", "webgl2-media-fallback");
  act(notify);
  expect(gpu.draw).toHaveBeenCalledOnce();
  gpu.acquireSession.mockResolvedValueOnce({ generation: 3, adapterInfo, device });
  gpu.getStatus.mockReturnValue({ active: true, fallbackReason: null });
  await act(async () => {
    notify();
    notify();
  });
  expect(gpu.webgpuDraw).toHaveBeenCalledOnce();
  expect(fallback).not.toBeInTheDocument();
  expect(props.onPresentingChange).toHaveBeenLastCalledWith(true, "webgpu");
});

it("coalesces pan events until GPU completion without blocking another image", async () => {
  gpu.acquireSession.mockResolvedValueOnce({
    generation: 4,
    adapterInfo: { architecture: "ampere" },
    device,
  });
  const frames: Array<() => void> = [];
  device.queue.onSubmittedWorkDone.mockImplementation(
    () => new Promise<void>((resolve) => frames.push(resolve)),
  );
  const props = imageProps();
  const view = render(<MediaGpuUnderlay {...props} />);
  await view.findByTestId("workbench-media-gpu-underlay");
  for (let panX = 1; panX <= 40; panX++) view.rerender(<MediaGpuUnderlay {...props} panX={panX} />);
  expect(gpu.webgpuDraw).toHaveBeenCalledOnce();
  await act(async () => frames[0]());
  expect(gpu.webgpuDraw).toHaveBeenCalledTimes(2);
  expect(gpu.webgpuDraw).toHaveBeenLastCalledWith(
    expect.objectContaining({ viewport: expect.objectContaining({ panX: 40 }) }),
  );
  view.rerender(<MediaGpuUnderlay {...props} panX={45} />);
  view.rerender(<MediaGpuUnderlay {...props} sourceIdentity="another" />);
  expect(gpu.webgpuDraw).toHaveBeenCalledTimes(3);
  await act(async () => frames[1]());
  expect(gpu.webgpuDraw).toHaveBeenCalledTimes(3);
  view.rerender(<MediaGpuUnderlay {...props} sourceIdentity="another" panX={10} />);
  view.unmount();
  await act(async () => frames[2]());
  expect(gpu.webgpuDraw).toHaveBeenCalledTimes(3);
  device.queue.onSubmittedWorkDone.mockResolvedValue(undefined);
});

it("releases the failed layer and shows the enhancement warning without changing preferences", async () => {
  const props = imageProps();
  gpu.draw.mockReturnValueOnce(false);
  const view = render(
    <MediaGpuUnderlay {...props} mediaEnhance={{ ...props.mediaEnhance, gamma: 1.8 }} />,
  );
  expect(await view.findByRole("status")).toHaveTextContent("画面增强暂不可用");
  expect(view.queryByTestId("workbench-media-gpu-underlay")).toBeNull();
  view.rerender(<MediaGpuUnderlay {...props} />);
  expect(view.queryByRole("status")).toBeNull();
});

it("skips scene repack during pans when vectorSceneInput wrapper is recreated with equal fields", async () => {
  gpu.acquireSession.mockResolvedValueOnce({
    generation: 5,
    adapterInfo: { architecture: "ampere" },
    device,
  });
  const baseProps = imageProps();
  const shapes = [
    {
      id: "b1",
      cls: "car",
      source: "manual" as const,
      conf: 1,
      x: 0.1,
      y: 0.1,
      w: 0.2,
      h: 0.2,
      zOrder: 0,
    },
  ];
  const makeInput = () => ({
    ...vectorInput(),
    visibleSortedUserBoxes: shapes,
    excludedIds: new Set<string>(),
    objectColorState: { mode: "class" as const, seed: 1 },
  });
  const publish = vi.fn<NonNullable<MediaGpuUnderlayProps["onPickControllerChange"]>>();
  const view = render(
    <MediaGpuUnderlay
      {...baseProps}
      vectorSceneInput={makeInput()}
      onPickControllerChange={publish}
    />,
  );
  await view.findByTestId("workbench-media-gpu-underlay");
  expect(gpu.syncScene).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledTimes(1);

  for (let panX = 10; panX <= 40; panX += 10) {
    await act(async () => {
      view.rerender(
        <MediaGpuUnderlay
          {...baseProps}
          panX={panX}
          vectorSceneInput={makeInput()}
          onPickControllerChange={publish}
        />,
      );
    });
  }
  expect(gpu.syncScene).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledTimes(1);
});

it("increments canvasKey deterministically and replaces the canvas element on WebGPU fallback and recovery", async () => {
  const adapterInfo = { architecture: "ampere" };
  gpu.acquireSession.mockResolvedValueOnce({ generation: 10, adapterInfo, device });
  let rejectSubmit!: (error: Error) => void;
  device.queue.onSubmittedWorkDone.mockImplementationOnce(
    () =>
      new Promise<void>((_resolve, reject) => {
        rejectSubmit = reject;
      }),
  );

  const props = imageProps();
  const view = render(<MediaGpuUnderlay {...props} />);
  const firstCanvas = await view.findByTestId("workbench-media-gpu-underlay");
  expect(firstCanvas).toHaveAttribute("data-gpu-backend", "webgpu");
  const firstKey = Number(firstCanvas.getAttribute("data-canvas-key"));
  expect(firstKey).toBeGreaterThan(0);

  await act(async () => {
    rejectSubmit(new Error("device-lost-mid-submit"));
    await Promise.resolve();
  });

  const fallbackCanvas = view.getByTestId("workbench-media-gpu-underlay");
  expect(fallbackCanvas).not.toBe(firstCanvas);
  expect(fallbackCanvas).toHaveAttribute("data-gpu-backend", "webgl2-media-fallback");
  const secondKey = Number(fallbackCanvas.getAttribute("data-canvas-key"));
  expect(secondKey).toBeGreaterThan(firstKey);

  gpu.getStatus.mockReturnValue({ active: false, fallbackReason: "webgpu-device-lost" });
  act(() => {
    gpu.listeners.forEach((listener) => listener());
  });
  gpu.acquireSession.mockResolvedValueOnce({ generation: 11, adapterInfo, device });
  gpu.getStatus.mockReturnValue({ active: true, fallbackReason: null });
  await act(async () => {
    gpu.listeners.forEach((listener) => listener());
  });

  const recoveredCanvas = view.getByTestId("workbench-media-gpu-underlay");
  expect(recoveredCanvas).not.toBe(fallbackCanvas);
  expect(recoveredCanvas).toHaveAttribute("data-gpu-backend", "webgpu");
  expect(Number(recoveredCanvas.getAttribute("data-canvas-key"))).toBeGreaterThan(secondKey);
  device.queue.onSubmittedWorkDone.mockResolvedValue(undefined);
});

it("keeps 3d-multimodal strictly on main thread while running 2d-media in render worker with crash fallback", async () => {
  const originalTransfer = HTMLCanvasElement.prototype.transferControlToOffscreen;
  HTMLCanvasElement.prototype.transferControlToOffscreen = vi.fn(
    () => ({ width: 800, height: 600 }) as unknown as OffscreenCanvas,
  );
  try {
    const unusedWorkerFactory = vi.fn<() => WorkbenchRenderWorkerLike>();
    gpu.acquireSession.mockResolvedValueOnce({
      generation: 20,
      adapterInfo: { architecture: "ampere" },
      device,
    });
    const view3d = render(
      <MediaGpuUnderlay
        {...imageProps()}
        gpuDomain="3d-multimodal"
        renderWorkerFactory={unusedWorkerFactory}
      />,
    );
    const canvas3d = await view3d.findByTestId("workbench-media-gpu-underlay");
    expect(canvas3d).toHaveAttribute("data-gpu-thread", "main");
    expect(unusedWorkerFactory).not.toHaveBeenCalled();
    view3d.unmount();

    const workerMessages: MainToRenderWorkerMessage[] = [];
    let workerInstance: WorkbenchRenderWorkerLike | null = null;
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
      workerInstance = worker;
      return worker;
    });

    const props = imageProps();
    const view2d = render(
      <MediaGpuUnderlay {...props} gpuDomain="2d-media" renderWorkerFactory={workerFactory} />,
    );
    const workerCanvas = await view2d.findByTestId("workbench-media-gpu-underlay");
    expect(workerCanvas).toHaveAttribute("data-gpu-thread", "worker");
    expect(workerFactory).toHaveBeenCalledTimes(1);
    expect(gpu.acquireExternalDomainLease).toHaveBeenCalledWith("2d-media", {
      workbenchId: undefined,
    });
    const workerCanvasKey = Number(workerCanvas.getAttribute("data-canvas-key"));

    await act(async () => {
      workerInstance?.onerror?.({ message: "worker-crash" });
      await Promise.resolve();
    });

    expect(gpu.reportExternalDomainDeviceLoss).toHaveBeenCalledWith(
      99,
      expect.stringContaining("worker-crash"),
    );
    const fallbackCanvas = view2d.getByTestId("workbench-media-gpu-underlay");
    expect(fallbackCanvas).not.toBe(workerCanvas);
    expect(fallbackCanvas).toHaveAttribute("data-gpu-backend", "webgl2-media-fallback");
    expect(fallbackCanvas).toHaveAttribute("data-gpu-thread", "main");
    expect(Number(fallbackCanvas.getAttribute("data-canvas-key"))).toBeGreaterThan(workerCanvasKey);
    expect(workerMessages.some((m) => m.kind === "init")).toBe(true);
  } finally {
    HTMLCanvasElement.prototype.transferControlToOffscreen = originalTransfer;
  }
});

it("updates Camera3DProjectionGpuPass and redraws on liveDraftPsrStore changes with zero React re-renders", async () => {
  const { createLiveDraftPsrStore } = await import("../stages/three-d/liveDraftPsrStore");
  gpu.acquireSession.mockResolvedValueOnce({
    generation: 12,
    adapterInfo: { architecture: "ampere" },
    device,
  });
  const store = createLiveDraftPsrStore();
  const onCamera3DBackend = vi.fn();
  let renderCount = 0;

  function Harness() {
    renderCount += 1;
    return (
      <MediaGpuUnderlay
        {...imageProps()}
        gpuDomain="3d-multimodal"
        camera3dProjectionInput={{
          calibration: {
            extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
            intrinsic: [1000, 0, 640, 0, 1000, 360, 0, 0, 1],
          },
          boxes: [
            {
              id: "box-live-1",
              label: "car",
              color: "#38bdf8",
              selected: true,
              center: [0, 0, 10],
              size: [2, 2, 2],
              rotation: [0, 0, 0],
            },
          ],
          highlightedIds: new Set(["box-live-1"]),
          showBoxes: true,
          sharedPointSnapshot: null,
          pointDensity: 100,
          liveDraftPsrStore: store,
        }}
        onCamera3DProjectionBackendChange={onCamera3DBackend}
      />
    );
  }

  const view = render(<Harness />);
  await view.findByTestId("workbench-media-gpu-underlay");
  await act(async () => {
    await Promise.resolve();
  });

  expect(onCamera3DBackend).toHaveBeenLastCalledWith("active");
  expect(gpu.cam3dSyncScene).toHaveBeenCalledTimes(1);
  expect(gpu.webgpuDraw).toHaveBeenCalledTimes(1);
  const rendersBeforeDrag = renderCount;

  await act(async () => {
    store.set({
      id: "box-live-1",
      psr: { center: [1.5, 0, 10], size: [2, 2, 2], rotation: [0, 0, 0.1] },
    });
    await Promise.resolve();
  });

  expect(renderCount).toBe(rendersBeforeDrag);
  expect(gpu.cam3dUpdateLiveDraft).toHaveBeenCalledTimes(1);
  expect(gpu.webgpuDraw).toHaveBeenCalledTimes(2);
  expect(gpu.webgpuDraw).toHaveBeenLastCalledWith(
    expect.objectContaining({ camera3dProjectionOverlay: expect.anything() }),
  );

  view.unmount();
  expect(gpu.cam3dDispose).toHaveBeenCalled();
});
