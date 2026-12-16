import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startStage } from "./particleRenderer";
import { scenes } from "./particleModels";

const carIndex = scenes.findIndex((scene) => scene.name === "跑车");

type MockRect = { left: number; top: number; width: number; height: number };

function createRect(rect: MockRect): DOMRect {
  return {
    ...rect,
    x: rect.left,
    y: rect.top,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    toJSON: () => rect,
  };
}

function setupStageHarness(options: {
  reducedMotion?: boolean;
  canvasRect?: MockRect;
  anchorRect?: MockRect;
}) {
  const fillCalls: Array<[number, number, number, number]> = [];
  const clearCalls: Array<[number, number, number, number]> = [];
  let currentCanvasRect = options.canvasRect ?? { left: 0, top: 0, width: 1440, height: 900 };
  let currentAnchorRect = options.anchorRect ?? { left: 0, top: 0, width: 806, height: 900 };
  let resizeCallback: ResizeObserverCallback | null = null;
  let reduced = options.reducedMotion ?? false;
  const mediaListeners = new Set<EventListenerOrEventListenerObject>();

  const ctx = {
    globalCompositeOperation: "source-over",
    globalAlpha: 1,
    fillStyle: "#fff",
    strokeStyle: "#fff",
    lineWidth: 1,
    clearRect: vi.fn((x: number, y: number, w: number, h: number) => {
      clearCalls.push([x, y, w, h]);
    }),
    fillRect: vi.fn((x: number, y: number, w: number, h: number) => {
      fillCalls.push([x, y, w, h]);
    }),
    drawImage: vi.fn(),
    setTransform: vi.fn(),
    getTransform: vi.fn(() => ({ a: 1 })),
    createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    isPointInPath: vi.fn(() => false),
  };

  const spriteCtx = {
    setTransform() {},
    beginPath() {},
    lineTo() {},
    fill() {},
    stroke() {},
    fillRect() {},
    createRadialGradient: () => ({ addColorStop() {} }),
    createLinearGradient: () => ({ addColorStop() {} }),
    save() {},
    restore() {},
    createImageData: (width: number, height: number) => ({
      width,
      height,
      data: new Uint8ClampedArray(width * height * 4),
    }),
    putImageData() {},
  };

  const canvas = document.createElement("canvas");
  const anchor = document.createElement("button");
  canvas.getBoundingClientRect = () => createRect(currentCanvasRect);
  anchor.getBoundingClientRect = () => createRect(currentAnchorRect);

  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = vi.fn(function (this: HTMLCanvasElement) {
    return (this === canvas ? ctx : spriteCtx) as unknown as CanvasRenderingContext2D;
  }) as unknown as typeof HTMLCanvasElement.prototype.getContext;

  const originalResizeObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(cb: ResizeObserverCallback) {
      resizeCallback = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };

  const originalMatchMedia = window.matchMedia;
  window.matchMedia = vi.fn(
    (query: string): MediaQueryList => ({
      get matches() {
        return reduced;
      },
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn((_, fn) => mediaListeners.add(fn)),
      removeEventListener: vi.fn((_, fn) => mediaListeners.delete(fn)),
      dispatchEvent: vi.fn(() => false),
    }),
  );

  const rafQueue = new Map<number, FrameRequestCallback>();
  let nextFrameId = 1;
  const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    const id = nextFrameId++;
    rafQueue.set(id, cb);
    return id;
  });
  const cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    rafQueue.delete(id);
  });

  function flushFrame(now: number) {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) cb(now);
  }

  return {
    canvas,
    anchor,
    fillCalls,
    clearCalls,
    rafQueue,
    flushFrame,
    setRects(nextCanvas: MockRect, nextAnchor: MockRect) {
      currentCanvasRect = nextCanvas;
      currentAnchorRect = nextAnchor;
      resizeCallback?.([], {} as ResizeObserver);
    },
    setReducedMotion(next: boolean) {
      reduced = next;
      for (const listener of mediaListeners) {
        if (typeof listener === "function") listener(new Event("change"));
        else listener.handleEvent(new Event("change"));
      }
    },
    cleanup() {
      HTMLCanvasElement.prototype.getContext = originalGetContext;
      globalThis.ResizeObserver = originalResizeObserver;
      window.matchMedia = originalMatchMedia;
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    },
  };
}

describe("particleRenderer 生命周期与全幅画布", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("零尺寸挂载期间收到 pointermove 不会污染首帧，尺寸就绪后立即绘制跑车", () => {
    const harness = setupStageHarness({
      canvasRect: { left: 0, top: 0, width: 0, height: 0 },
      anchorRect: { left: 0, top: 0, width: 0, height: 0 },
    });
    const onSceneChange = vi.fn();
    const stage = startStage({
      canvas: harness.canvas,
      anchor: harness.anchor,
      onSceneChange,
    });

    stage?.goTo(carIndex);
    const moveEvent = new Event("pointermove") as PointerEvent;
    Object.defineProperty(moveEvent, "pointerType", { value: "mouse" });
    Object.defineProperty(moveEvent, "offsetX", { value: 120 });
    Object.defineProperty(moveEvent, "offsetY", { value: 240 });
    harness.anchor.dispatchEvent(moveEvent);

    harness.flushFrame(16);
    expect(harness.fillCalls).toHaveLength(0);

    harness.setRects(
      { left: 0, top: 0, width: 1440, height: 900 },
      { left: 0, top: 0, width: 806, height: 900 },
    );
    harness.flushFrame(32);

    expect(harness.fillCalls.length).toBeGreaterThan(1000);
    expect(harness.fillCalls.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y))).toBe(
      true,
    );

    stage?.destroy();
    harness.cleanup();
  });

  it("prefers-reduced-motion 开启时不启动 30 秒自动切幕，手动切换仍正常工作", () => {
    const harness = setupStageHarness({ reducedMotion: true });
    const onSceneChange = vi.fn();
    const stage = startStage({
      canvas: harness.canvas,
      anchor: harness.anchor,
      onSceneChange,
    });

    harness.flushFrame(16);
    expect(harness.rafQueue.size).toBe(0);

    vi.advanceTimersByTime(60_000);
    expect(onSceneChange).not.toHaveBeenCalled();

    stage?.advance(1);
    expect(onSceneChange).toHaveBeenCalledWith(1);
    stage?.goTo(3);
    expect(onSceneChange).toHaveBeenCalledWith(3);
    harness.flushFrame(32);
    expect(harness.rafQueue.size).toBe(0);

    stage?.destroy();
    harness.cleanup();
  });

  it("路口初始和切回时不显示框，悬停车辆后保留标注，空白处可清空", () => {
    const harness = setupStageHarness({ reducedMotion: true });
    const onHoverChange = vi.fn();
    const stage = startStage({
      canvas: harness.canvas,
      anchor: harness.anchor,
      onSceneChange: vi.fn(),
      onHoverChange,
    });
    const ctx = harness.canvas.getContext("2d")!;
    const boxes: string[] = [];
    let edges = 0;
    vi.mocked(ctx.beginPath).mockImplementation(() => {
      edges = 0;
    });
    vi.mocked(ctx.lineTo).mockImplementation(() => {
      edges++;
    });
    vi.mocked(ctx.stroke).mockImplementation(() => {
      if (edges === 12) boxes.push(String(ctx.strokeStyle));
    });
    harness.flushFrame(16);
    expect(boxes).toHaveLength(0);
    expect(onHoverChange).not.toHaveBeenCalled();

    const move = new Event("pointermove");
    Object.defineProperties(move, {
      pointerType: { value: "mouse" },
      offsetX: { value: 240 },
      offsetY: { value: 645 },
    });
    harness.anchor.dispatchEvent(move);
    harness.flushFrame(48);
    expect(onHoverChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ label: expect.stringContaining("轿车") }),
    );
    const color = onHoverChange.mock.lastCall?.[0].color;
    expect(boxes).toEqual([color]);
    boxes.length = 0;
    harness.anchor.dispatchEvent(new Event("pointerleave"));
    harness.flushFrame(64);
    expect(boxes).toEqual([color]);

    boxes.length = 0;
    const click = new MouseEvent("click", { detail: 1 });
    Object.defineProperties(click, { offsetX: { value: 600 }, offsetY: { value: 580 } });
    stage?.select(click);
    harness.flushFrame(80);
    expect(boxes).toHaveLength(0);

    harness.anchor.dispatchEvent(move);
    harness.flushFrame(96);
    expect(boxes).toEqual([color]);
    stage?.goTo(carIndex);
    harness.flushFrame(112);
    boxes.length = 0;
    stage?.goTo(0);
    harness.flushFrame(128);
    expect(boxes).toHaveLength(0);
    stage?.destroy();
    harness.cleanup();
  });

  it("左右拖动时近处车辆跟手移动，松手不清框，复位回到原机位", () => {
    const harness = setupStageHarness({ reducedMotion: true });
    const { canvas, anchor, flushFrame } = harness;
    const stage = startStage({ canvas, anchor, onSceneChange: vi.fn() });
    const xs: number[] = [];
    vi.mocked(canvas.getContext("2d")!.moveTo).mockImplementation((x) => {
      xs.push(x);
    });
    function center(now: number) {
      xs.length = 0;
      flushFrame(now);
      expect(xs).toHaveLength(12);
      return (Math.min(...xs) + Math.max(...xs)) / 2;
    }
    function drag(to: number) {
      for (const [type, x] of [
        ["pointerdown", 400],
        ["pointermove", to],
        ["pointerup", to],
      ] as const) {
        const event = new MouseEvent(type, { clientX: x, clientY: 400 });
        Object.defineProperties(event, {
          pointerId: { value: 1 },
          pointerType: { value: "mouse" },
        });
        anchor.dispatchEvent(event);
      }
      stage?.select(new MouseEvent("click", { detail: 1 }));
    }
    flushFrame(16);
    const hover = new MouseEvent("pointermove", { clientX: 240, clientY: 645 });
    Object.defineProperty(hover, "pointerType", { value: "mouse" });
    anchor.dispatchEvent(hover);
    const home = center(32);
    drag(475);
    expect(center(48)).toBeGreaterThan(home);
    stage?.resetView();
    expect(center(64)).toBeCloseTo(home);
    drag(325);
    expect(center(80)).toBeLessThan(home);
    stage?.destroy();
    harness.cleanup();
  });

  it("暂停按钮停止持续动画与自动切幕，恢复后继续播放", () => {
    const harness = setupStageHarness({});
    const onSceneChange = vi.fn();
    const onPauseChange = vi.fn();
    const stage = startStage({
      canvas: harness.canvas,
      anchor: harness.anchor,
      onSceneChange,
      onPauseChange,
    });

    harness.flushFrame(16);
    expect(harness.rafQueue.size).toBe(1);

    stage?.togglePause();
    expect(onPauseChange).toHaveBeenCalledWith(true);
    harness.flushFrame(32);
    expect(harness.rafQueue.size).toBe(0);

    vi.advanceTimersByTime(60_000);
    expect(onSceneChange).not.toHaveBeenCalled();

    stage?.togglePause();
    expect(onPauseChange).toHaveBeenCalledWith(false);
    harness.flushFrame(48);
    expect(harness.rafQueue.size).toBe(1);

    stage?.destroy();
    harness.cleanup();
  });

  it("粒子爆炸时允许越过左侧舞台边界在全幅画布上自由扩散", () => {
    const harness = setupStageHarness({
      canvasRect: { left: 0, top: 0, width: 1440, height: 900 },
      anchorRect: { left: 0, top: 0, width: 806, height: 900 },
    });
    const stage = startStage({
      canvas: harness.canvas,
      anchor: harness.anchor,
      onSceneChange: vi.fn(),
    });

    harness.flushFrame(16);
    expect(harness.fillCalls.every(([x]) => x <= 806)).toBe(true);

    stage?.advance(1);
    harness.fillCalls.length = 0;
    for (let step = 1; step <= 20; step++) {
      harness.flushFrame(16 + step * 16);
    }
    expect(harness.fillCalls.some(([x]) => x > 806)).toBe(true);

    stage?.destroy();
    harness.cleanup();
  });

  it("暂停态从后台切回可见时会重新绘制画布", () => {
    const harness = setupStageHarness({});
    const stage = startStage({
      canvas: harness.canvas,
      anchor: harness.anchor,
      onSceneChange: vi.fn(),
    });

    harness.flushFrame(16);
    stage?.advance(3);
    stage?.togglePause();
    harness.flushFrame(32);
    expect(harness.rafQueue.size).toBe(0);

    harness.fillCalls.length = 0;
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    harness.flushFrame(3000);

    expect(harness.fillCalls.length).toBeGreaterThan(1000);

    stage?.destroy();
    harness.cleanup();
  });

  it("街区场景支持手动 360 度旋转并在拖拽后不误触发选中", () => {
    const harness = setupStageHarness({ reducedMotion: true });
    const stage = startStage({
      canvas: harness.canvas,
      anchor: harness.anchor,
      onSceneChange: vi.fn(),
    });

    harness.flushFrame(16);
    stage?.goTo(scenes.findIndex((scene) => scene.name === "街区"));
    harness.flushFrame(32);
    const before = harness.fillCalls.slice(-100).map(([x, y]) => [x, y]);

    stage?.rotate(Math.PI / 2);
    harness.flushFrame(48);
    const afterRotate = harness.fillCalls.slice(-100).map(([x, y]) => [x, y]);
    expect(afterRotate).not.toEqual(before);

    const downEvent = new Event("pointerdown") as PointerEvent;
    Object.defineProperty(downEvent, "pointerType", { value: "mouse" });
    Object.defineProperty(downEvent, "button", { value: 0 });
    Object.defineProperty(downEvent, "pointerId", { value: 1 });
    Object.defineProperty(downEvent, "clientX", { value: 300 });
    Object.defineProperty(downEvent, "clientY", { value: 400 });
    harness.anchor.dispatchEvent(downEvent);

    const moveEvent = new Event("pointermove") as PointerEvent;
    Object.defineProperty(moveEvent, "pointerType", { value: "mouse" });
    Object.defineProperty(moveEvent, "pointerId", { value: 1 });
    Object.defineProperty(moveEvent, "clientX", { value: 420 });
    Object.defineProperty(moveEvent, "clientY", { value: 410 });
    harness.anchor.dispatchEvent(moveEvent);

    const upEvent = new Event("pointerup") as PointerEvent;
    Object.defineProperty(upEvent, "pointerId", { value: 1 });
    harness.anchor.dispatchEvent(upEvent);

    harness.fillCalls.length = 0;
    harness.flushFrame(64);
    const afterDrag = harness.fillCalls.slice(-100).map(([x, y]) => [x, y]);
    expect(afterDrag).not.toEqual(afterRotate);

    stage?.destroy();
    harness.cleanup();
  });

  it("鼠标悬停到物体上以展开描边动效生成持续标注框，离开后保留且点击可取消", () => {
    const harness = setupStageHarness({});
    const onHoverChange = vi.fn();
    const strokes: string[] = [];
    const lineTargets: Array<[number, number]> = [];
    const ctx = harness.canvas.getContext("2d") as unknown as {
      strokeStyle: string;
      stroke: ReturnType<typeof vi.fn>;
      lineTo: ReturnType<typeof vi.fn>;
    };
    ctx.stroke.mockImplementation(() => {
      strokes.push(ctx.strokeStyle);
    });
    ctx.lineTo.mockImplementation((x: number, y: number) => {
      lineTargets.push([x, y]);
    });

    const stage = startStage({
      canvas: harness.canvas,
      anchor: harness.anchor,
      onSceneChange: vi.fn(),
      onHoverChange,
    });

    stage?.goTo(carIndex);
    harness.flushFrame(16);
    expect(strokes).toHaveLength(0);

    const hoverEvent = new Event("pointermove") as PointerEvent;
    Object.defineProperty(hoverEvent, "pointerType", { value: "mouse" });
    Object.defineProperty(hoverEvent, "offsetX", { value: 403 });
    Object.defineProperty(hoverEvent, "offsetY", { value: 450 });
    harness.anchor.dispatchEvent(hoverEvent);

    harness.flushFrame(32);
    expect(onHoverChange).toHaveBeenLastCalledWith({
      id: 0,
      label: "Aventador · 3D",
      color: "#bdd6f6",
    });
    expect(strokes.length).toBeGreaterThan(0);
    expect(strokes.every((color) => color === "#bdd6f6")).toBe(true);
    expect(lineTargets).toHaveLength(24);
    const initialXs = lineTargets.map(([x]) => x);
    const initialSpan = Math.max(...initialXs) - Math.min(...initialXs);

    for (let step = 1; step <= 8; step++) {
      lineTargets.length = 0;
      strokes.length = 0;
      harness.flushFrame(32 + step * 60);
    }
    expect(lineTargets).toHaveLength(12);
    const settledXs = lineTargets.map(([x]) => x);
    const settledSpan = Math.max(...settledXs) - Math.min(...settledXs);
    expect(settledSpan).toBeGreaterThan(initialSpan * 1.2);

    strokes.length = 0;
    harness.anchor.dispatchEvent(new Event("pointerleave"));
    harness.flushFrame(600);
    expect(onHoverChange).toHaveBeenLastCalledWith(null);
    expect(strokes.length).toBeGreaterThan(0);
    expect(strokes.every((color) => color === "#bdd6f6")).toBe(true);

    harness.anchor.dispatchEvent(hoverEvent);
    harness.flushFrame(616);
    strokes.length = 0;
    const clickEvent = new MouseEvent("click", { detail: 1 });
    Object.defineProperty(clickEvent, "offsetX", { value: 403 });
    Object.defineProperty(clickEvent, "offsetY", { value: 450 });
    stage?.select(clickEvent);
    harness.flushFrame(632);
    harness.flushFrame(648);
    expect(strokes).toHaveLength(0);
    expect(onHoverChange).toHaveBeenLastCalledWith(null);

    harness.anchor.dispatchEvent(new Event("pointerleave"));
    harness.flushFrame(664);
    harness.anchor.dispatchEvent(hoverEvent);
    harness.flushFrame(680);
    expect(strokes.length).toBeGreaterThan(0);

    stage?.destroy();
    harness.cleanup();
  });

  it("prefers-reduced-motion 开启时悬停立即生成完整持续标注框", () => {
    const harness = setupStageHarness({ reducedMotion: true });
    const strokes: string[] = [];
    const lineTargets: Array<[number, number]> = [];
    const ctx = harness.canvas.getContext("2d") as unknown as {
      strokeStyle: string;
      stroke: ReturnType<typeof vi.fn>;
      lineTo: ReturnType<typeof vi.fn>;
    };
    ctx.stroke.mockImplementation(() => {
      strokes.push(ctx.strokeStyle);
    });
    ctx.lineTo.mockImplementation((x: number, y: number) => {
      lineTargets.push([x, y]);
    });

    const stage = startStage({
      canvas: harness.canvas,
      anchor: harness.anchor,
      onSceneChange: vi.fn(),
    });

    stage?.goTo(carIndex);
    harness.flushFrame(16);
    const hoverEvent = new Event("pointermove") as PointerEvent;
    Object.defineProperty(hoverEvent, "pointerType", { value: "mouse" });
    Object.defineProperty(hoverEvent, "offsetX", { value: 403 });
    Object.defineProperty(hoverEvent, "offsetY", { value: 450 });
    harness.anchor.dispatchEvent(hoverEvent);

    harness.flushFrame(32);
    expect(strokes.length).toBeGreaterThan(0);
    expect(lineTargets).toHaveLength(12);

    strokes.length = 0;
    harness.anchor.dispatchEvent(new Event("pointerleave"));
    harness.flushFrame(48);
    expect(strokes.length).toBeGreaterThan(0);

    stage?.destroy();
    harness.cleanup();
  });

  it("山景场景仅拾取月亮与山林轮廓，不将湖面作为分割对象", () => {
    const harness = setupStageHarness({ reducedMotion: true });
    const onHoverChange = vi.fn();
    const ctx = harness.canvas.getContext("2d") as unknown as {
      isPointInPath: ReturnType<typeof vi.fn>;
    };
    const originalPath2D = globalThis.Path2D;
    globalThis.Path2D = class {
      moveTo() {}
      lineTo() {}
      closePath() {}
    } as unknown as typeof Path2D;

    const stage = startStage({
      canvas: harness.canvas,
      anchor: harness.anchor,
      onSceneChange: vi.fn(),
      onHoverChange,
    });

    stage?.goTo(scenes.findIndex((scene) => scene.name === "山景"));
    harness.flushFrame(16);
    ctx.isPointInPath.mockClear();

    const hoverLake = new Event("pointermove") as PointerEvent;
    Object.defineProperty(hoverLake, "pointerType", { value: "mouse" });
    Object.defineProperty(hoverLake, "offsetX", { value: 403 });
    Object.defineProperty(hoverLake, "offsetY", { value: 640 });
    harness.anchor.dispatchEvent(hoverLake);

    expect(ctx.isPointInPath).toHaveBeenCalledTimes(4);
    harness.flushFrame(32);
    expect(ctx.isPointInPath).toHaveBeenCalledTimes(8);
    expect(onHoverChange).not.toHaveBeenCalled();

    globalThis.Path2D = originalPath2D;
    stage?.destroy();
    harness.cleanup();
  });
});
