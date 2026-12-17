import * as React from "react";
import { describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import type Konva from "konva";
import type { LiveVideoDragListener } from "./videoKonvaInteraction";
import type { VideoDragState } from "./videoStageTypes";

const mocks = vi.hoisted(() => {
  const batchDraw = vi.fn();
  const fakeLayer = { batchDraw };
  const linePoints = vi.fn();
  let lastLineProps: Record<string, unknown> | null = null;
  return {
    batchDraw,
    fakeLayer,
    linePoints,
    getLastLineProps: () => lastLineProps,
    setLastLineProps: (props: Record<string, unknown> | null) => {
      lastLineProps = props;
    },
  };
});

vi.mock("react-konva", () => {
  const Group = React.forwardRef<unknown, { children?: React.ReactNode }>(({ children }, ref) => {
    React.useImperativeHandle(ref, () => ({ getLayer: () => mocks.fakeLayer }));
    return React.createElement("div", { "data-konva": "Group" }, children);
  });
  const Line = React.forwardRef<unknown, Record<string, unknown>>((props, ref) => {
    mocks.setLastLineProps(props);
    React.useImperativeHandle(ref, () => ({ points: mocks.linePoints }));
    return React.createElement("div", { "data-konva": "Line" });
  });
  const passthrough = (name: string) =>
    React.forwardRef<unknown, { children?: React.ReactNode }>(({ children }, ref) => {
      React.useImperativeHandle(ref, () => ({ setAttrs: vi.fn(), points: vi.fn() }));
      return React.createElement("div", { "data-konva": name }, children);
    });
  return {
    Group,
    Line,
    Rect: passthrough("Rect"),
    Circle: passthrough("Circle"),
  };
});

import {
  VideoKonvaInteractionLayer,
  type VideoPolyEditPreview,
} from "./VideoKonvaInteractionLayer";

type Point = [number, number];

function captureSubpaths(sceneFunc: (ctx: Konva.Context, shape: Konva.Shape) => void) {
  const rings: Point[][] = [];
  let current: Point[] | null = null;
  const ctx = {
    beginPath: () => {
      rings.length = 0;
      current = null;
    },
    moveTo: (x: number, y: number) => {
      current = [[x, y]];
      rings.push(current);
    },
    lineTo: (x: number, y: number) => {
      current?.push([x, y]);
    },
    closePath: () => {
      current = null;
    },
    fillShape: vi.fn(),
    strokeShape: vi.fn(),
  };
  sceneFunc(ctx as unknown as Konva.Context, {} as Konva.Shape);
  return { rings, fillShape: ctx.fillShape, strokeShape: ctx.strokeShape };
}

describe("VideoKonvaInteractionLayer polygon live drag preview", () => {
  const size = { w: 1000, h: 500 };
  const originPoints: Point[] = [
    [0.18, 0.2],
    [0.48, 0.2],
    [0.48, 0.48],
    [0.18, 0.48],
  ];
  const originHoles: Point[][] = [
    [
      [0.27, 0.27],
      [0.31, 0.27],
      [0.31, 0.32],
      [0.27, 0.32],
    ],
  ];
  const movedPoints: Point[] = originPoints.map(([x, y]) => [x + 0.18, y + 0.14]);
  const movedHoles: Point[][] = originHoles.map((ring) =>
    ring.map(([x, y]) => [x + 0.18, y + 0.14]),
  );

  it("keeps live outer ring and hole preview across mid-drag rerenders and resets on new drag", () => {
    mocks.batchDraw.mockClear();
    mocks.linePoints.mockClear();
    mocks.setLastLineProps(null);

    const listeners = new Set<LiveVideoDragListener>();
    const subscribeLiveDrag = (listener: LiveVideoDragListener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    };
    const emit = (live: VideoDragState) => {
      act(() => {
        for (const listener of listeners) listener(live);
      });
    };

    const dragSession: VideoDragState = {
      kind: "polyMove",
      id: "poly-1",
      frameIndex: 2,
      start: { x: 0.22, y: 0.25 },
      origin: originPoints,
      current: originPoints,
      originHoles,
      currentHoles: originHoles,
    };
    const preview = (): VideoPolyEditPreview => ({
      id: "poly-1",
      points: originPoints,
      holes: originHoles,
      open: false,
      color: "#22c55e",
    });

    const { rerender } = render(
      <VideoKonvaInteractionLayer
        size={size}
        scale={1}
        drag={dragSession}
        subscribeLiveDrag={subscribeLiveDrag}
        handleBox={null}
        preview={null}
        polyEditPreview={preview()}
        onResizeHandlePointerDown={vi.fn()}
      />,
    );

    const initialProps = mocks.getLastLineProps()!;
    const initialSceneFunc = initialProps.sceneFunc as (
      ctx: Konva.Context,
      shape: Konva.Shape,
    ) => void;
    expect(captureSubpaths(initialSceneFunc).rings[0][0]).toEqual([180, 100]);

    emit({
      ...dragSession,
      current: movedPoints,
      currentHoles: movedHoles,
    });

    expect(mocks.linePoints).toHaveBeenLastCalledWith(
      movedPoints.flatMap(([x, y]) => [x * size.w, y * size.h]),
    );
    expect(mocks.batchDraw).toHaveBeenCalled();

    const liveDraw = captureSubpaths(initialSceneFunc);
    expect(liveDraw.rings[0][0][0]).toBeCloseTo(360, 6);
    expect(liveDraw.rings[0][0][1]).toBeCloseTo(170, 6);
    expect(liveDraw.rings[1][0][0]).toBeCloseTo(450, 6);
    expect(liveDraw.rings[1][0][1]).toBeCloseTo(205, 6);

    rerender(
      <VideoKonvaInteractionLayer
        size={size}
        scale={1}
        drag={dragSession}
        subscribeLiveDrag={subscribeLiveDrag}
        handleBox={null}
        preview={null}
        polyEditPreview={preview()}
        onResizeHandlePointerDown={vi.fn()}
      />,
    );

    const rerenderedProps = mocks.getLastLineProps()!;
    expect(rerenderedProps.sceneFunc).toBe(initialSceneFunc);
    expect(rerenderedProps.points).toEqual(
      movedPoints.flatMap(([x, y]) => [x * size.w, y * size.h]),
    );
    const postRerenderDraw = captureSubpaths(
      rerenderedProps.sceneFunc as (ctx: Konva.Context, shape: Konva.Shape) => void,
    );
    expect(postRerenderDraw.rings[0][0][0]).toBeCloseTo(360, 6);
    expect(postRerenderDraw.rings[1][0][0]).toBeCloseTo(450, 6);

    const nextDragSession: VideoDragState = {
      ...dragSession,
      start: { x: 0.3, y: 0.3 },
    };
    rerender(
      <VideoKonvaInteractionLayer
        size={size}
        scale={1}
        drag={nextDragSession}
        subscribeLiveDrag={subscribeLiveDrag}
        handleBox={null}
        preview={null}
        polyEditPreview={preview()}
        onResizeHandlePointerDown={vi.fn()}
      />,
    );

    const resetProps = mocks.getLastLineProps()!;
    expect(resetProps.points).toEqual(originPoints.flatMap(([x, y]) => [x * size.w, y * size.h]));
    const resetDraw = captureSubpaths(
      resetProps.sceneFunc as (ctx: Konva.Context, shape: Konva.Shape) => void,
    );
    expect(resetDraw.rings[0][0]).toEqual([180, 100]);
    expect(resetDraw.rings[1][0]).toEqual([270, 135]);
  });

  it("updates outer ring while preserving holes during polyVertex live drag", () => {
    mocks.setLastLineProps(null);
    const listeners = new Set<LiveVideoDragListener>();
    const subscribeLiveDrag = (listener: LiveVideoDragListener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    };

    const vertexDrag: VideoDragState = {
      kind: "polyVertex",
      id: "poly-1",
      frameIndex: 2,
      vidx: 0,
      start: { x: 0.18, y: 0.2 },
      origin: originPoints,
      current: originPoints,
    };

    render(
      <VideoKonvaInteractionLayer
        size={size}
        scale={1}
        drag={vertexDrag}
        subscribeLiveDrag={subscribeLiveDrag}
        handleBox={null}
        preview={null}
        polyEditPreview={{
          id: "poly-1",
          points: originPoints,
          holes: originHoles,
          open: false,
          color: "#22c55e",
        }}
        onResizeHandlePointerDown={vi.fn()}
      />,
    );

    const updatedPoints: Point[] = [[0.13, 0.15], ...originPoints.slice(1)];
    act(() => {
      for (const listener of listeners) {
        listener({ ...vertexDrag, current: updatedPoints });
      }
    });

    const sceneFunc = mocks.getLastLineProps()!.sceneFunc as (
      ctx: Konva.Context,
      shape: Konva.Shape,
    ) => void;
    const draw = captureSubpaths(sceneFunc);
    expect(draw.rings[0][0]).toEqual([130, 75]);
    expect(draw.rings[1][0]).toEqual([270, 135]);
  });
});
