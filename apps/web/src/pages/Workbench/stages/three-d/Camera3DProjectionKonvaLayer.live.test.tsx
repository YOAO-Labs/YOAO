import { createRef, forwardRef, useImperativeHandle } from "react";
import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SensorCalibration } from "@/types";
import { createLiveDraftPsrStore } from "./liveDraftPsrStore";
import type { SceneBox } from "./PointCloudScene";

const batchDrawSpy = vi.fn();
let capturedSceneFunc: ((ctx: { _context: CanvasRenderingContext2D }) => void) | null = null;

vi.mock("react-konva", () => ({
  Layer: forwardRef(function MockLayer(
    { children }: { children?: React.ReactNode },
    ref: React.ForwardedRef<{ batchDraw: () => void }>,
  ) {
    useImperativeHandle(ref, () => ({ batchDraw: batchDrawSpy }), []);
    return <div data-testid="mock-konva-layer">{children}</div>;
  }),
  Shape: function MockShape({
    sceneFunc,
  }: {
    sceneFunc: (ctx: { _context: CanvasRenderingContext2D }) => void;
  }) {
    capturedSceneFunc = sceneFunc;
    return <div data-testid="mock-konva-shape" />;
  },
}));

import { Camera3DProjectionKonvaLayer } from "./Camera3DProjectionKonvaLayer";

const PINHOLE_CALIBRATION: SensorCalibration = {
  extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  intrinsic: [1000, 0, 640, 0, 1000, 360, 0, 0, 1],
};

function makeFakeCanvasContext() {
  const moves: Array<[number, number]> = [];
  const raw = {
    save: vi.fn(),
    restore: vi.fn(),
    setLineDash: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn((x: number, y: number) => {
      moves.push([x, y]);
    }),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    fillRect: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn(() => ({ width: 32 })),
    strokeStyle: "",
    fillStyle: "",
    globalAlpha: 1,
    lineWidth: 1,
    font: "",
  } as unknown as CanvasRenderingContext2D;
  return { raw, moves };
}

describe("Camera3DProjectionKonvaLayer live 3D drag subscription", () => {
  it("triggers layer batchDraw and draws updated coordinates without React re-render or mutating boxes", () => {
    batchDrawSpy.mockClear();
    capturedSceneFunc = null;

    const store = createLiveDraftPsrStore();
    const committedBox: SceneBox = {
      id: "box-1",
      center: [0, 0, 10],
      size: [2, 2, 2],
      rotation: [0, 0, 0],
      color: "#38bdf8",
      selected: true,
      label: "Car",
    };
    const boxes: readonly SceneBox[] = [committedBox];
    const highlightedIds = new Set(["box-1"]);
    const pick = createRef<(x: number, y: number) => string | null>();

    render(
      <Camera3DProjectionKonvaLayer
        pickRef={pick}
        calibration={PINHOLE_CALIBRATION}
        boxes={boxes}
        highlightedIds={highlightedIds}
        showBoxes
        pointPositions={null}
        pointDensity={0}
        imageWidth={1280}
        imageHeight={720}
        scale={1}
        liveDraftPsrStore={store}
      />,
    );

    expect(capturedSceneFunc).not.toBeNull();
    const before = makeFakeCanvasContext();
    capturedSceneFunc!({ _context: before.raw });
    const beforeMinX = Math.min(...before.moves.map(([x]) => x));
    expect(pick.current?.(640, 360)).toBe("box-1");

    store.set({
      id: "box-1",
      psr: {
        center: [2, 0, 10],
        size: [2, 2, 2],
        rotation: [0, 0, 0],
      },
    });

    expect(batchDrawSpy).toHaveBeenCalledTimes(1);
    expect(committedBox.center).toEqual([0, 0, 10]);

    const duringDrag = makeFakeCanvasContext();
    capturedSceneFunc!({ _context: duringDrag.raw });
    const dragMinX = Math.min(...duringDrag.moves.map(([x]) => x));
    expect(dragMinX).toBeGreaterThan(beforeMinX + 150);
    expect(pick.current?.(640, 360)).toBeNull();
    expect(pick.current?.(840, 360)).toBe("box-1");

    store.set(null);
    expect(batchDrawSpy).toHaveBeenCalledTimes(2);

    const afterCommitClear = makeFakeCanvasContext();
    capturedSceneFunc!({ _context: afterCommitClear.raw });
    const afterMinX = Math.min(...afterCommitClear.moves.map(([x]) => x));
    expect(afterMinX).toBeCloseTo(beforeMinX, 4);
  });
});
