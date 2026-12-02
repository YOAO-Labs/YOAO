import { describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import type { AnnotationResponse } from "@/types";
import type { RasterMaskWorkerPool } from "../stage/shared/rasterMaskWorkerPool";
import {
  INITIAL_MASK_OPERATION_STATE,
  INITIAL_MASK_PRIMARY_OWNER_STATE,
  INITIAL_MASK_SESSION_STATE,
  maskInstancePreviewOf,
  maskOperationErrorOf,
  maskOperationReducer,
  maskOperationStatusOf,
  maskPrimaryOwnerReducer,
  maskRegionPreviewOf,
  maskSessionReducer,
} from "./maskSessionState";
import { useMaskEditor } from "./useMaskEditor";
import { useMaskEditorSession, type MaskSessionKey } from "./useMaskEditorSession";
import { useMaskMutationWorkflows } from "./useMaskMutationWorkflows";

describe("maskSessionReducer", () => {
  it("transitions across loading, ready, dirty, saving, error, and idle with generation fences", () => {
    let state = INITIAL_MASK_SESSION_STATE;
    state = maskSessionReducer(state, { type: "ACCEPT_TRANSITION", sessionId: "s1" });
    expect(state).toEqual({ kind: "loading", acceptedSessionId: "s1", generation: 1 });

    expect(maskSessionReducer(state, { type: "LOAD_SUCCEEDED", generation: 99 })).toBe(state);
    state = maskSessionReducer(state, { type: "LOAD_SUCCEEDED", generation: 1 });
    expect(state.kind).toBe("ready");

    state = maskSessionReducer(state, { type: "SYNC_DRAFT", hasPendingDraft: true });
    expect(state.kind).toBe("dirty");

    state = maskSessionReducer(state, { type: "SAVE_STARTED" });
    expect(state.kind).toBe("saving");
    expect(maskSessionReducer(state, { type: "SYNC_DRAFT", hasPendingDraft: false })).toBe(state);

    state = maskSessionReducer(state, { type: "SAVE_SUCCEEDED", generation: 1, active: true });
    expect(state.kind).toBe("ready");

    state = maskSessionReducer(state, { type: "SAVE_STARTED" });
    const err = new Error("conflict");
    state = maskSessionReducer(state, { type: "SAVE_FAILED", generation: 1, error: err });
    expect(state).toEqual({ kind: "error", acceptedSessionId: "s1", generation: 1, error: err });

    state = maskSessionReducer(state, { type: "RECOVER_ERROR", hasPendingDraft: true });
    expect(state.kind).toBe("dirty");

    state = maskSessionReducer(state, { type: "CANCEL" });
    expect(state.kind).toBe("idle");
  });
});

describe("maskOperationReducer", () => {
  it("keeps region preview and instance preview mutually exclusive", () => {
    const regionPreview = {
      id: 1,
      name: "erode",
      sourceRevision: 1,
      alpha: new Uint8Array(4),
      report: {
        beforeArea: 2,
        afterArea: 1,
        changedPixels: 1,
        beforeComponents: 1,
        afterComponents: 1,
        beforeHoles: 0,
        afterHoles: 0,
        bounds: null,
      },
    };
    const instancePreview = {
      id: 2,
      name: "split_components",
      sourceRevision: 1,
      plan: {
        kind: "split_components" as const,
        sourceCount: 1,
        resultCount: 2,
        sourceAreas: [4],
        resultAreas: [2, 2],
        primary: new Uint8Array(4),
        created: [new Uint8Array(4)],
        focusAlpha: new Uint8Array(4),
      },
    };

    let state = maskOperationReducer(INITIAL_MASK_OPERATION_STATE, {
      type: "START_COMPUTING",
      operationId: 1,
    });
    expect(maskOperationStatusOf(state)).toBe("computing");

    state = maskOperationReducer(state, { type: "SET_REGION_PREVIEW", preview: regionPreview });
    expect(maskOperationStatusOf(state)).toBe("preview");
    expect(maskRegionPreviewOf(state)).toBe(regionPreview);
    expect(maskInstancePreviewOf(state)).toBeNull();

    state = maskOperationReducer(state, { type: "SET_INSTANCE_PREVIEW", preview: instancePreview });
    expect(maskRegionPreviewOf(state)).toBeNull();
    expect(maskInstancePreviewOf(state)).toBe(instancePreview);

    const err = new Error("budget");
    state = maskOperationReducer(state, { type: "FAIL", error: err });
    expect(maskOperationStatusOf(state)).toBe("error");
    expect(maskOperationErrorOf(state)).toBe(err);
    expect(maskInstancePreviewOf(state)).toBeNull();

    state = maskOperationReducer(state, { type: "RESET" });
    expect(state).toBe(INITIAL_MASK_OPERATION_STATE);
  });
});

describe("maskPrimaryOwnerReducer", () => {
  it("isolates running and empty confirmation phases", () => {
    const owner = {};
    let state = maskPrimaryOwnerReducer(INITIAL_MASK_PRIMARY_OWNER_STATE, {
      type: "REQUEST_EMPTY_CONFIRM",
      owner,
      previewId: 3,
      revision: 2,
    });
    expect(state.kind).toBe("confirming_empty");
    state = maskPrimaryOwnerReducer(state, { type: "CLOSE_EMPTY_CONFIRM" });
    expect(state.kind).toBe("idle");
    state = maskPrimaryOwnerReducer(state, { type: "START" });
    expect(state.kind).toBe("running");
    state = maskPrimaryOwnerReducer(state, { type: "FINISH" });
    expect(state.kind).toBe("idle");
  });
});

describe("ISM-14 hook regressions", () => {
  it("SAVE_SUCCEEDED atomically clears dirty without bouncing phase back to dirty", async () => {
    const key: MaskSessionKey = {
      taskId: "t1",
      frameIndex: 0,
      selectionKey: "ann-1",
      annotationVersion: 1,
    };
    const { result } = renderHook(() =>
      useMaskEditorSession({ width: 16, height: 16, sessionKey: key }),
    );
    act(() => result.current.loadBlank(result.current.generation));
    act(() => result.current.paintAt(4, 4));
    expect(result.current.dirty).toBe(true);
    expect(result.current.phase).toBe("dirty");

    await act(async () => {
      const res = await result.current.save(async () => ({ ok: true, retryable: false }));
      expect(res.ok).toBe(true);
    });
    expect(result.current.dirty).toBe(false);
    expect(result.current.phase).toBe("ready");
    expect(result.current.sessionState.kind).toBe("ready");
  });

  it("isolates tiled viewportError from morphological operationError", async () => {
    const viewportFailure = new Error("tile decode failed");
    const backend = {
      registerSession: vi.fn(),
      releaseSession: vi.fn(),
      decodeTile: vi.fn(async () => {
        throw viewportFailure;
      }),
      mergeTiles: vi.fn(),
      morphologyRoi: vi.fn(),
    } as unknown as RasterMaskWorkerPool;

    const { result } = renderHook(() =>
      useMaskEditor({ width: 4097, height: 512, workerPool: backend }),
    );
    act(() => {
      result.current.beginBlank();
      result.current.setViewport({ x: 0, y: 0, width: 512, height: 512 });
    });

    await waitFor(() => expect(result.current.viewportError).toBe(viewportFailure));
    expect(result.current.operationStatus).toBe("idle");
    expect(result.current.operationError).toBeUndefined();
  });

  it("discards pendingVideoMaskIntent when maskEditor enters error phase", async () => {
    const videoAnnotation = {
      id: "v1",
      task_id: "t1",
      version: 1,
      class_name: "car",
      is_locked: false,
      is_active: true,
      geometry: {
        type: "video_track_mask",
        track_id: "trk_1",
        keyframes: [],
        outside: [],
      },
    } as unknown as AnnotationResponse;

    const setSelectedId = vi.fn();
    const setVideoTool = vi.fn();
    const runInstanceOperation = vi.fn(async () => false);
    const makeEditor = (phase: "loading" | "error" | "ready") =>
      ({
        dirty: false,
        buffer: { data: new Uint8Array(9), height: 3, width: 3 },
        connectivity: 4,
        phase,
        sessionId: "s1",
        acceptedSessionId: "s1",
        generation: 1,
        instanceOperationPreview: null,
        commitToRle: vi.fn(() => null),
        runInstanceOperation,
        previewInstanceOperation: vi.fn(() => true),
        materializeFromRle: vi.fn(),
        save: vi.fn(async (fn: () => Promise<unknown>) => fn()),
        cancel: vi.fn(),
        cancelOperation: vi.fn(),
        rebaseSession: vi.fn(),
        initFromRle: vi.fn(),
      }) as unknown as ReturnType<typeof useMaskEditorSession>;

    const baseS = {
      selectedId: "v1",
      selectedIds: [],
      lockedVideoTrackIds: new Set<string>(),
      videoFrameIndex: 0,
      videoTool: "mask-track" as const,
      setSelectedId,
      setTool: vi.fn(),
      setVideoTool,
    };

    const { result, rerender } = renderHook(
      ({ phase }: { phase: "loading" | "error" | "ready" }) =>
        useMaskMutationWorkflows({
          taskId: "t1",
          isVideoTask: true,
          s: baseS,
          currentVideoSegment: { id: "seg-1" },
          maskEditor: makeEditor(phase),
          maskSessionContextRef: {
            current: {
              key: {
                taskId: "t1",
                frameIndex: 0,
                selectionKey: "v1",
                annotationVersion: 1,
              },
              generation: 1,
            },
          },
          currentTaskIdRef: { current: "t1" },
          annotationsRef: { current: [videoAnnotation] },
          refetchAnnotations: vi.fn(async () => ({
            data: [videoAnnotation],
            isError: false,
            error: null,
          })),
          annotationQueryKey: ["annotations", "t1"],
          history: { push: vi.fn() },
          pushToast: vi.fn(),
          queryClient: new QueryClient(),
          sliceWriteOwner: { current: { taskId: "t1", canWrite: true } },
          maskEditorSize: { width: 3, height: 3 },
          transitionInFlightRef: { current: false },
        }),
      { initialProps: { phase: "loading" as "loading" | "error" | "ready" } },
    );

    act(() => {
      result.current.videoMaskKeyframeActions.splitCurrentComponents(videoAnnotation);
    });
    rerender({ phase: "error" });
    rerender({ phase: "ready" });
    await act(async () => {
      await Promise.resolve();
    });
    expect(runInstanceOperation).not.toHaveBeenCalled();
  });
});
