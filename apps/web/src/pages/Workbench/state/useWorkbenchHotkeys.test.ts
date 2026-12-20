import { usePlaybackShortcuts } from "../playback/usePlaybackShortcuts";
import type { PlaybackDockModel } from "../playback/playbackDockModel";
import { act, cleanup, fireEvent, renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { AnnotationResponse } from "@/types";
import { useWorkbenchHotkeys, type UseWorkbenchHotkeysArgs } from "./useWorkbenchHotkeys";
import { useBboxNudges } from "./useBboxNudges";
import { confirmDialog } from "@/components/ui/decisionDialog";

vi.mock("@/components/ui/decisionDialog", () => ({ confirmDialog: vi.fn() }));
vi.mock("@/hooks/useTasks", () => ({
  isOfflineMutationQueued: (error: unknown) => error === "queued",
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setup(mode: "video" | "image" | "scene" = "image") {
  const playback = vi.fn();
  const pushBatch = vi.fn();
  const history = {
    pushBatch,
    push: vi.fn(),
    replaceAnnotationId: vi.fn(),
    undo: vi.fn(),
    redo: vi.fn(),
    canUndo: true,
    canRedo: true,
    busy: false,
  };
  const update = vi.fn().mockResolvedValue({});
  const warn = vi.fn();
  const annotationsRef = {
    current: ["a", "b"].map(
      (id) =>
        ({
          task_id: "one",
          id,
          geometry: { type: "bbox", x: 0.1, y: 0.3, w: 0.2, h: 0.3 },
        }) as AnnotationResponse,
    ),
  };
  const props = {
    taskId: "one",
    ownerKey: "session",
    canWrite: true,
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    selectedIds: ["a"],
    disabled: false,
    tool: "select",
  };
  const hook = renderHook(
    (p: typeof props) => {
      const nudges = useBboxNudges({
        ...p,
        annotationsRef,
        update,
        history,
        warn,
        stageGeom: { imgW: 100, imgH: 100 },
      });
      const hotkeys = useWorkbenchHotkeys({
        ...p,
        s: { tool: p.tool, selectedIds: p.selectedIds, selectedId: p.selectedIds[0] },
        videoMode: mode === "video",
        sceneMode: mode === "scene",
        aiBoxes: [],
        annotationsRef,
        nudges,
        history: nudges.history,
        videoControlsRef: { current: { togglePlayback: playback } },
        onToggleScenePlayback: playback,
        polygonDraftPoints: [],
      } as unknown as UseWorkbenchHotkeysArgs);
      return { ...hotkeys, ...nudges };
    },
    { initialProps: props, wrapper: StrictMode },
  );
  return { ...hook, props, playback, history, pushBatch, update, warn, annotationsRef };
}

const down = (key: string, repeat = false) => fireEvent.keyDown(window, { key, repeat });
const up = (key: string) => fireEvent.keyUp(window, { key });
const blur = () => window.dispatchEvent(new Event("blur"));

it.each(["scene", "video"] as const)(
  "toggles %s only after a complete tap, never after drag or lost focus",
  (mode) => {
    const { result, playback, rerender, props, unmount } = setup(mode);
    down(" ");
    expect(result.current.spacePan).toBe(true);
    down(" ", true);
    up(" ");
    up(" ");
    expect(playback).toHaveBeenCalledTimes(1);
    down(" ");
    result.current.markSpacePanDrag();
    up(" ");
    for (const cancel of [
      blur,
      () => window.dispatchEvent(new Event("pagehide")),
      () => rerender({ ...props, disabled: true }),
      () => rerender({ ...props, taskId: "two" }),
      () => rerender({ ...props, tool: "box" }),
      () => {
        vi.spyOn(document, "hidden", "get").mockReturnValueOnce(true);
        document.dispatchEvent(new Event("visibilitychange"));
      },
    ]) {
      rerender(props);
      down(" ");
      act(() => {
        cancel();
      });
      expect(result.current.spacePan).toBe(false);
      down(" ", true);
      expect(result.current.spacePan).toBe(false);
      up(" ");
    }
    down(" ");
    unmount();
    up(" ");
    expect(playback).toHaveBeenCalledTimes(1);
  },
);

it("drains one multi-selection batch on blur, late keyup and concurrent leave", async () => {
  const { props, rerender, result, update, pushBatch } = setup();
  rerender({ ...props, selectedIds: ["a", "b"] });
  let resolve!: () => void;
  update.mockImplementationOnce(
    () =>
      new Promise<void>((done) => {
        resolve = done;
      }),
  );
  act(() => {
    down("ArrowRight");
    down("ArrowRight", true);
    blur();
    blur();
    up("ArrowRight");
  });
  let leaving!: Promise<boolean>;
  await act(async () => {
    leaving = result.current.beforeLeave();
  });
  expect(update).toHaveBeenCalledTimes(1);
  expect(pushBatch).not.toHaveBeenCalled();
  expect(result.current.preview.get("a")?.x).toBeCloseTo(0.12);
  await act(async () => {
    resolve();
    expect(await leaving).toBe(true);
  });
  expect(update.mock.calls.map(([input]) => input.annotationId)).toEqual(["a", "b"]);
  expect(pushBatch).toHaveBeenCalledTimes(1);
  expect(pushBatch.mock.calls[0][0]).toHaveLength(2);
  expect(result.current.preview.size).toBe(0);
  down("ArrowRight", true);
  up("ArrowRight");
  expect(update).toHaveBeenCalledTimes(2);
});

it("retains only failed moves, treating a durable offline write as saved locally", async () => {
  const { props, rerender, result, update, pushBatch, warn } = setup();
  rerender({ ...props, selectedIds: ["a", "b"] });
  update.mockRejectedValueOnce("queued").mockRejectedValueOnce(new Error("failed"));
  down("ArrowLeft");
  await act(async () => {
    up("ArrowLeft");
  });
  expect([...result.current.preview.keys()]).toEqual(["b"]);
  expect(result.current.failed).toBe(true);
  expect(warn).toHaveBeenCalledOnce();
  expect(
    pushBatch.mock.calls[0][0].map((item: { annotationId: string }) => item.annotationId),
  ).toEqual(["a"]);
  await act(async () => {
    expect(await result.current.beforeLeave()).toBe(true);
  });
  expect(update.mock.calls.map(([input]) => input.annotationId)).toEqual(["a", "b", "b"]);
  expect(result.current.preview.size).toBe(0);
});

it.each(["lock", "selection", "expiry", "changed box", "locked box"])(
  "blocks writes after a change of %s and asks before discarding",
  async (change) => {
    const { props, rerender, result, annotationsRef, update } = setup();
    down("ArrowUp");
    if (change === "lock") rerender({ ...props, canWrite: false });
    if (change === "selection") rerender({ ...props, selectedIds: ["b"] });
    if (change === "expiry") rerender({ ...props, expiresAt: new Date(0).toISOString() });
    if (change === "changed box")
      annotationsRef.current[0].geometry = { type: "bbox", x: 0.45, y: 0.21, w: 0.25, h: 0.3 };
    if (change === "locked box") annotationsRef.current[0].is_locked = true;
    await act(async () => {
      up("ArrowUp");
    });
    vi.mocked(confirmDialog).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await act(async () => {
      expect(await result.current.beforeLeave()).toBe(false);
    });
    expect(result.current.preview.size).toBe(1);
    await act(async () => {
      expect(await result.current.beforeLeave()).toBe(true);
    });
    expect(update).not.toHaveBeenCalled();
    expect(result.current.preview.size).toBe(0);
  },
);

it("does not publish late history or send the next object after a task change", async () => {
  const { props, rerender, result, update, pushBatch } = setup();
  rerender({ ...props, selectedIds: ["a", "b"] });
  let resolve!: () => void;
  update.mockImplementationOnce(
    () =>
      new Promise<void>((done) => {
        resolve = done;
      }),
  );
  down("ArrowRight");
  await act(async () => {
    up("ArrowRight");
  });
  rerender({ ...props, taskId: "two" });
  await act(async () => {
    resolve();
  });
  expect(result.current.preview.size).toBe(0);
  expect(pushBatch).not.toHaveBeenCalled();
  expect(update).toHaveBeenCalledTimes(1);
});

it("waits until all held arrows are released", async () => {
  const { update, result } = setup();
  down("ArrowRight");
  down("ArrowUp");
  await act(async () => {
    up("ArrowRight");
  });
  expect(update).not.toHaveBeenCalled();
  expect(result.current.preview.get("a")?.y).toBeCloseTo(0.29);
  await act(async () => {
    up("ArrowUp");
  });
  expect(update).toHaveBeenCalledOnce();
});

it("keeps a second tap while the previous save is in flight", async () => {
  const { update, result, annotationsRef, pushBatch } = setup();
  let finish!: () => void;
  update.mockImplementationOnce(
    ({ payload }) =>
      new Promise<void>((done) => {
        finish = () => {
          annotationsRef.current[0].geometry = payload.geometry;
          done();
        };
      }),
  );
  down("ArrowRight");
  await act(async () => {
    up("ArrowRight");
  });
  down("ArrowRight");
  up("ArrowRight");
  expect(result.current.preview.get("a")?.x).toBeCloseTo(0.12);
  expect(update).toHaveBeenCalledOnce();
  await act(async () => {
    finish();
  });
  expect(update.mock.calls[1][0].payload.geometry.x).toBeCloseTo(0.12);
  expect(pushBatch.mock.calls[1][0][0].before.geometry.x).toBeCloseTo(0.11);
  expect(result.current.preview.size).toBe(0);
});

it("runs the separate 3D playback shortcut once, ignoring repeats and composition", () => {
  const play = vi.fn();
  const model = {
    axis: { frameCount: 5 },
    lanes: [],
    phase: "paused",
    commands: { play },
    playBlockedReason: null,
  } as unknown as PlaybackDockModel;
  renderHook(() => usePlaybackShortcuts({ enabled: true, model }));
  fireEvent.keyDown(document.body, { key: " ", isComposing: true });
  fireEvent.keyDown(document.body, { key: " ", keyCode: 229 });
  down(" ");
  down(" ", true);
  up(" ");
  expect(play).toHaveBeenCalledOnce();
});

it("ignores a late failure after the first box was saved in a previous session", async () => {
  const { props, rerender, result, update, pushBatch, warn } = setup();
  rerender({ ...props, selectedIds: ["a", "b"] });
  let reject!: () => void;
  update.mockResolvedValueOnce({}).mockImplementationOnce(
    () =>
      new Promise((_done, fail) => {
        reject = () => fail(new Error("late failure"));
      }),
  );
  down("ArrowRight");
  await act(async () => {
    up("ArrowRight");
  });
  expect(update).toHaveBeenCalledTimes(2);
  rerender({ ...props, ownerKey: "another-session" });
  await act(async () => {
    reject();
  });
  expect(result.current.preview.size).toBe(0);
  expect(result.current.failed).toBe(false);
  expect(pushBatch).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
});

it("blocks shortcut and toolbar history until the nudge is recorded", async () => {
  const { result, update, history } = setup();
  let acknowledge!: () => void;
  update.mockReturnValueOnce(
    new Promise<void>((done) => {
      acknowledge = done;
    }),
  );
  const toolbar = result.current.history;
  const shortcut = (key: string) => fireEvent.keyDown(window, { key, ctrlKey: true });
  down("ArrowRight");
  expect(result.current.history.canUndo).toBe(false);
  await act(async () => {
    up("ArrowRight");
  });
  expect(update).toHaveBeenCalledTimes(1);
  expect(result.current.history.canRedo).toBe(false);
  shortcut("z");
  shortcut("y");
  await toolbar.undo();
  await toolbar.redo();
  expect(history.undo).not.toHaveBeenCalled();
  expect(history.redo).not.toHaveBeenCalled();
  expect(history.pushBatch).not.toHaveBeenCalled();

  await act(async () => {
    acknowledge();
    await result.current.flush();
  });
  expect(history.pushBatch).toHaveBeenCalledOnce();
  expect(result.current.history.canUndo).toBe(true);
  expect(result.current.history.canRedo).toBe(true);
  shortcut("z");
  shortcut("y");
  expect(history.undo).toHaveBeenCalledOnce();
  expect(history.redo).toHaveBeenCalledOnce();
});
