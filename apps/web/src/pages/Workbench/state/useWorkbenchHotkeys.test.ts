import { usePlaybackShortcuts } from "../playback/usePlaybackShortcuts";
import type { PlaybackDockModel } from "../playback/playbackDockModel";
import { act, cleanup, fireEvent, renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { AnnotationResponse } from "@/types";
import { useWorkbenchHotkeys, type UseWorkbenchHotkeysArgs } from "./useWorkbenchHotkeys";
import { useBboxNudges } from "./useBboxNudges";
import { confirmDialog } from "@/components/ui/decisionDialog";
import { EMPTY_OVERRIDES, resolveEffectiveCommands } from "./hotkeyBindings";
import {
  makeInteractivePresetKey,
  resolveInteractivePresetHotkeys,
  type ProjectInteractivePreset,
} from "./interactivePresets";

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

it("dispatches non-conflicting preset hotkeys in character and physical modes without adding extra keydown listeners or overriding fixed/user bindings", () => {
  const onSelectPreset = vi.fn();
  const setTool = vi.fn();
  const presets: ProjectInteractivePreset[] = [
    {
      key: makeInteractivePresetKey("backend-a", "mode-alt-p"),
      backendId: "backend-a",
      backendName: "SAM3",
      toolId: "smart-box",
      mode: {
        id: "mode-alt-p",
        label: "框选分割",
        prompt_family: "interactive_box",
        model_id: "sam3-interactive-seg",
        default_params: {},
        default_output_geometry: "polygon",
        icon: { kind: "host", id: "smart-box" },
        suggested_hotkey: "Alt+P",
      },
    },
    {
      key: makeInteractivePresetKey("backend-a", "mode-rebound-conflict"),
      backendId: "backend-a",
      backendName: "SAM3",
      toolId: "smart-point",
      mode: {
        id: "mode-rebound-conflict",
        label: "冲突预设",
        prompt_family: "point",
        model_id: "sam3-interactive-seg",
        default_params: {},
        default_output_geometry: "polygon",
        icon: { kind: "host", id: "smart-point" },
        suggested_hotkey: "Alt+Q",
      },
    },
  ];
  const effective = resolveEffectiveCommands({
    ...EMPTY_OVERRIDES,
    image: {
      "image.tool.box": [{ key: "q", modifiers: ["alt"] }],
    },
  });
  const presetHotkeys = resolveInteractivePresetHotkeys(presets, "image", effective, "character");

  const addSpy = vi.spyOn(window, "addEventListener");
  const baseArgs = () =>
    ({
      s: { tool: "select", selectedIds: [], selectedId: null, setTool },
      history: { undo: vi.fn(), redo: vi.fn() },
      classes: [],
      annotationsRef: { current: [] },
      aiBoxes: [],
      nudges: { apply: vi.fn(), flush: vi.fn() },
      polygonDraftPoints: [],
      stage: "image",
      shortcutsEffective: effective,
      aiInteractiveEnabled: true,
    }) as unknown as UseWorkbenchHotkeysArgs;

  const withoutPresets = renderHook(() => useWorkbenchHotkeys(baseArgs()));
  const baselineKeydownCount = addSpy.mock.calls.filter(([type]) => type === "keydown").length;
  withoutPresets.unmount();
  addSpy.mockClear();

  const withPresets = renderHook(
    ({ mode }: { mode: "character" | "physical" }) =>
      useWorkbenchHotkeys({
        ...baseArgs(),
        shortcutMode: mode,
        presetHotkeys,
        onSelectPreset,
      }),
    { initialProps: { mode: "character" as "character" | "physical" } },
  );
  const presetKeydownCount = addSpy.mock.calls.filter(([type]) => type === "keydown").length;
  expect(presetKeydownCount).toBe(baselineKeydownCount);

  fireEvent.keyDown(window, { key: "p", altKey: true });
  expect(onSelectPreset).toHaveBeenCalledTimes(1);
  expect(onSelectPreset).toHaveBeenLastCalledWith("backend-a", "mode-alt-p");

  fireEvent.keyDown(window, { key: "q", altKey: true });
  expect(setTool).toHaveBeenCalledWith("box");
  expect(onSelectPreset).toHaveBeenCalledTimes(1);

  withPresets.rerender({ mode: "physical" });
  fireEvent.keyDown(window, { key: "π", code: "KeyP", altKey: true });
  expect(onSelectPreset).toHaveBeenCalledTimes(2);
  expect(onSelectPreset).toHaveBeenLastCalledWith("backend-a", "mode-alt-p");
});

it("personal mode keeps E unbound for task completion while preserving Mask eraser E", () => {
  const handleSubmitTask = vi.fn();
  const setMode = vi.fn();
  const baseArgs = (overrides: Partial<UseWorkbenchHotkeysArgs> = {}) =>
    ({
      s: { tool: "select", selectedIds: [], selectedId: null },
      history: { undo: vi.fn(), redo: vi.fn() },
      classes: [],
      annotationsRef: { current: [] },
      aiBoxes: [],
      nudges: { apply: vi.fn(), flush: vi.fn() },
      polygonDraftPoints: [],
      stage: "image",
      handleSubmitTask,
      isPersonal: true,
      ...overrides,
    }) as unknown as UseWorkbenchHotkeysArgs;

  const hook = renderHook(
    (props: Partial<UseWorkbenchHotkeysArgs>) => useWorkbenchHotkeys(baseArgs(props)),
    { initialProps: {} as Partial<UseWorkbenchHotkeysArgs> },
  );

  fireEvent.keyDown(window, { key: "e" });
  expect(handleSubmitTask).not.toHaveBeenCalled();

  hook.rerender({ isPersonal: false });
  fireEvent.keyDown(window, { key: "e" });
  expect(handleSubmitTask).toHaveBeenCalledTimes(1);

  hook.rerender({
    isPersonal: true,
    s: {
      tool: "mask",
      selectedIds: [],
      selectedId: null,
    } as unknown as UseWorkbenchHotkeysArgs["s"],
    maskEditor: {
      active: true,
      mode: "brush",
      setMode,
      dirty: false,
      phase: "ready",
      canUndo: false,
      canRedo: false,
    } as unknown as UseWorkbenchHotkeysArgs["maskEditor"],
  });
  fireEvent.keyDown(window, { key: "e" });
  expect(setMode).toHaveBeenCalledWith("erase");
  expect(handleSubmitTask).toHaveBeenCalledTimes(1);
});

it("clears held Space pan and flushes arrow nudges on desktop dialog_open and suspend focus events", () => {
  const focusListeners: Array<
    (event: { focused: boolean; visible: boolean; inNativeDialog: boolean; reason: string }) => void
  > = [];
  (globalThis as { __YOAO_DESKTOP__?: unknown }).__YOAO_DESKTOP__ = {
    onFocusState: (
      listener: (event: {
        focused: boolean;
        visible: boolean;
        inNativeDialog: boolean;
        reason: string;
      }) => void,
    ) => {
      focusListeners.push(listener);
      return () => {};
    },
  };
  try {
    const { result, playback, unmount } = setup("video");
    down(" ");
    expect(result.current.spacePan).toBe(true);
    act(() => {
      focusListeners.forEach((fn) =>
        fn({ focused: true, visible: true, inNativeDialog: true, reason: "dialog_open" }),
      );
    });
    expect(result.current.spacePan).toBe(false);
    up(" ");
    expect(playback).not.toHaveBeenCalled();

    down(" ");
    expect(result.current.spacePan).toBe(true);
    act(() => {
      focusListeners.forEach((fn) =>
        fn({ focused: false, visible: false, inNativeDialog: false, reason: "suspend" }),
      );
    });
    expect(result.current.spacePan).toBe(false);
    up(" ");
    expect(playback).not.toHaveBeenCalled();
    unmount();
  } finally {
    delete (globalThis as { __YOAO_DESKTOP__?: unknown }).__YOAO_DESKTOP__;
  }
});
