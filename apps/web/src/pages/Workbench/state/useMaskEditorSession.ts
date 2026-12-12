import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { choiceDialog } from "@/components/ui/decisionDialog";
import {
  useMaskEditor,
  type UseMaskEditorOptions,
  type UseMaskEditorReturn,
} from "./useMaskEditor";
import type { CocoRle } from "../stage/shared/geometry/maskRle";
import type { MaskOperationSpec } from "../stage/shared/geometry/maskOperations";
import type { MaskInstanceOperationSpec } from "../stage/shared/geometry/maskInstanceOperations";
import type { MaskEditorPhase } from "./canEditMask";
import {
  INITIAL_MASK_SESSION_STATE,
  maskSessionReducer,
  type MaskSessionAction,
  type MaskSessionState,
} from "./maskSessionState";

export type { MaskSessionAction, MaskSessionState } from "./maskSessionState";
export { INITIAL_MASK_SESSION_STATE, maskSessionReducer } from "./maskSessionState";

export interface MaskSessionKey {
  taskId: string | undefined;
  frameIndex: number;
  toolKey?: string;
  routeKey?: string;
  selectionKey: string;
  annotationVersion: number | undefined;
}

export type MaskSessionGuardChoice = "save" | "discard" | "continue";

export async function promptMaskLeaveChoice(): Promise<MaskSessionGuardChoice> {
  const key = await choiceDialog({
    title: "Mask 尚未保存",
    description: "是否保存后离开？也可以丢弃稿件，或继续编辑。",
    options: [
      { key: "save", label: "保存后离开" },
      { key: "discard", label: "丢弃并离开", tone: "danger" },
      { key: "continue", label: "继续编辑" },
    ],
  });
  return key === "save" || key === "discard" ? key : "continue";
}

export interface UseMaskEditorSessionOptions extends UseMaskEditorOptions {
  sessionKey: MaskSessionKey;
  suspended: boolean;
  onLeaveDirty?: (key: MaskSessionKey, nextKey: MaskSessionKey) => Promise<MaskSessionGuardChoice>;
}

export interface MaskSaveResult {
  ok: boolean;
  retryable: boolean;
  error?: unknown;
}

export interface UseMaskEditorSessionReturn extends UseMaskEditorReturn {
  sessionState: MaskSessionState;
  phase: MaskEditorPhase;
  sessionId: string;
  acceptedSessionId: string | null;
  generation: number;
  lastSaveError: unknown;
  saveInFlight: boolean;
  loadRle: (gen: number, rle: CocoRle) => void;
  loadBlank: (gen: number) => void;
  failLoad: (gen: number, error: unknown) => void;
  markReady: (gen: number) => void;
  save: (commit: () => Promise<MaskSaveResult>) => Promise<MaskSaveResult>;
  recoverFromError: () => void;
  rebaseSession: (nextKey: MaskSessionKey) => number;
}

function serializeKey(key: MaskSessionKey): string {
  return `${key.taskId ?? "?"}|f${key.frameIndex}|t${key.toolKey ?? "?"}|r${key.routeKey ?? "?"}|s${key.selectionKey}|v${key.annotationVersion ?? "?"}`;
}

export function useMaskEditorSession({
  sessionKey,
  suspended,
  onLeaveDirty,
  ...editorOpts
}: UseMaskEditorSessionOptions): UseMaskEditorSessionReturn {
  const editor = useMaskEditor(editorOpts);
  const editorBeginBlank = editor.beginBlank;
  const editorCancel = editor.cancel;
  const editorClearDirty = editor.clearDirty;
  const editorInitFromPolygon = editor.initFromPolygon;
  const editorInitFromRle = editor.initFromRle;
  const editorMaterializeFromRle = editor.materializeFromRle;
  const editorRunOperation = editor.runOperation;
  const editorRunInstanceOperation = editor.runInstanceOperation;
  const [sessionState, rawDispatch] = useReducer(maskSessionReducer, INITIAL_MASK_SESSION_STATE);
  const sessionStateRef = useRef<MaskSessionState>(sessionState);
  const dispatch = useCallback((action: MaskSessionAction): MaskSessionState => {
    const next = maskSessionReducer(sessionStateRef.current, action);
    sessionStateRef.current = next;
    rawDispatch(action);
    return next;
  }, []);

  const sessionId = useMemo(() => serializeKey(sessionKey), [sessionKey]);
  const savePromiseRef = useRef<Promise<MaskSaveResult> | null>(null);
  const transitionTokenRef = useRef(0);
  const lastKeyRef = useRef<string | null>(null);
  const onLeaveDirtyRef = useRef(onLeaveDirty);
  useEffect(() => {
    onLeaveDirtyRef.current = onLeaveDirty;
  }, [onLeaveDirty]);
  const editorActiveRef = useRef(editor.active);
  editorActiveRef.current = editor.active;
  const hasPendingDraft =
    editor.dirty || editor.operationPreview !== null || editor.instanceOperationPreview !== null;
  const editorDirtyRef = useRef(hasPendingDraft);
  editorDirtyRef.current = hasPendingDraft;
  const requestedKeyRef = useRef(sessionKey);
  requestedKeyRef.current = sessionKey;
  const requestedSessionId = suspended ? null : sessionId;
  const requestedSessionIdRef = useRef(requestedSessionId);
  requestedSessionIdRef.current = requestedSessionId;
  const acceptedKeyRef = useRef<MaskSessionKey | null>(null);

  const acceptTransition = useCallback(
    (serialized: string, key: MaskSessionKey) => {
      lastKeyRef.current = serialized;
      acceptedKeyRef.current = key;
      savePromiseRef.current = null;
      dispatch({ type: "ACCEPT_TRANSITION", sessionId: serialized });
    },
    [dispatch],
  );

  useEffect(() => {
    const serialized = requestedSessionId;
    if (serialized === null || lastKeyRef.current === serialized) return;
    const nextKey = requestedKeyRef.current;
    if (lastKeyRef.current === null) {
      acceptTransition(serialized, nextKey);
      return;
    }
    const previousPhase = sessionStateRef.current.kind;
    const needsGuard =
      editorActiveRef.current &&
      (editorDirtyRef.current || previousPhase === "saving" || previousPhase === "error");
    const guard = onLeaveDirtyRef.current;
    if (!needsGuard || !guard) {
      acceptTransition(serialized, nextKey);
      return;
    }

    const token = ++transitionTokenRef.current;
    const previousKey = acceptedKeyRef.current ?? nextKey;
    void guard(previousKey, nextKey)
      .catch(() => "continue" as const)
      .then((choice) => {
        if (token !== transitionTokenRef.current) return;
        if (requestedSessionIdRef.current !== serialized) return;
        if (choice === "continue") return;
        if (choice === "discard") editorCancel();
        acceptTransition(serialized, requestedKeyRef.current);
      });
  }, [acceptTransition, editorCancel, requestedSessionId]);

  const loadRle = useCallback(
    (gen: number, rle: CocoRle) => {
      if (gen !== sessionStateRef.current.generation) return;
      editorInitFromRle(rle);
      dispatch({ type: "LOAD_SUCCEEDED", generation: gen });
    },
    [dispatch, editorInitFromRle],
  );

  const loadBlank = useCallback(
    (gen: number) => {
      if (gen !== sessionStateRef.current.generation) return;
      editorBeginBlank();
      dispatch({ type: "LOAD_SUCCEEDED", generation: gen });
    },
    [dispatch, editorBeginBlank],
  );

  const failLoad = useCallback(
    (gen: number, error: unknown) => {
      if (gen !== sessionStateRef.current.generation) return;
      dispatch({ type: "LOAD_FAILED", generation: gen, error });
    },
    [dispatch],
  );

  const markReady = useCallback(
    (gen: number) => {
      if (gen !== sessionStateRef.current.generation || !editorActiveRef.current) return;
      dispatch({ type: "MARK_READY", generation: gen, dirty: editorDirtyRef.current });
    },
    [dispatch],
  );

  useEffect(() => {
    dispatch({ type: "SYNC_DRAFT", hasPendingDraft });
  }, [dispatch, hasPendingDraft]);

  const beginBlank = useCallback(() => {
    editorBeginBlank();
    dispatch({ type: "BEGIN_EDIT", dirty: false });
  }, [dispatch, editorBeginBlank]);

  const initFromPolygon = useCallback(
    (points: ReadonlyArray<readonly [number, number]>) => {
      editorInitFromPolygon(points);
      dispatch({ type: "BEGIN_EDIT", dirty: false });
    },
    [dispatch, editorInitFromPolygon],
  );

  const initFromRle = useCallback(
    (rle: CocoRle) => {
      editorInitFromRle(rle);
      dispatch({ type: "BEGIN_EDIT", dirty: false });
    },
    [dispatch, editorInitFromRle],
  );

  const materializeFromRle = useCallback(
    (rle: CocoRle) => {
      editorMaterializeFromRle(rle);
      dispatch({ type: "BEGIN_EDIT", dirty: true });
    },
    [dispatch, editorMaterializeFromRle],
  );

  const runOperation = useCallback(
    (name: string, operation: MaskOperationSpec) => {
      const id = requestedSessionIdRef.current;
      if (id === null) return Promise.resolve(false);
      return editorRunOperation(name, operation, {
        sessionId: id,
        generation: sessionStateRef.current.generation,
      });
    },
    [editorRunOperation],
  );

  const runInstanceOperation = useCallback(
    (name: string, operation: MaskInstanceOperationSpec) => {
      const id = requestedSessionIdRef.current;
      if (id === null) return Promise.resolve(false);
      return editorRunInstanceOperation(name, operation, {
        sessionId: id,
        generation: sessionStateRef.current.generation,
      });
    },
    [editorRunInstanceOperation],
  );

  const cancel = useCallback(() => {
    transitionTokenRef.current += 1;
    editorCancel();
    savePromiseRef.current = null;
    dispatch({ type: "CANCEL" });
  }, [dispatch, editorCancel]);

  const save = useCallback(
    (commit: () => Promise<MaskSaveResult>): Promise<MaskSaveResult> => {
      if (savePromiseRef.current) return savePromiseRef.current;
      dispatch({ type: "SAVE_STARTED" });
      const gen = sessionStateRef.current.generation;
      let commitPromise: Promise<MaskSaveResult>;
      try {
        commitPromise = commit();
      } catch (error: unknown) {
        commitPromise = Promise.reject(error);
      }
      const promise = commitPromise
        .then((result) => {
          if (gen !== sessionStateRef.current.generation) {
            if (savePromiseRef.current === promise) savePromiseRef.current = null;
            return result;
          }
          if (savePromiseRef.current === promise) savePromiseRef.current = null;
          if (result.ok) {
            editorClearDirty();
            editorDirtyRef.current = false;
            dispatch({ type: "SAVE_SUCCEEDED", generation: gen, active: editorActiveRef.current });
          } else {
            dispatch({ type: "SAVE_FAILED", generation: gen, error: result.error });
          }
          return result;
        })
        .catch((error: unknown) => {
          if (gen !== sessionStateRef.current.generation) {
            if (savePromiseRef.current === promise) savePromiseRef.current = null;
            throw error;
          }
          if (savePromiseRef.current === promise) savePromiseRef.current = null;
          dispatch({ type: "SAVE_FAILED", generation: gen, error });
          throw error;
        });
      savePromiseRef.current = promise;
      return promise;
    },
    [dispatch, editorClearDirty],
  );

  const recoverFromError = useCallback(() => {
    dispatch({ type: "RECOVER_ERROR", hasPendingDraft });
  }, [dispatch, hasPendingDraft]);

  const rebaseSession = useCallback(
    (nextKey: MaskSessionKey) => {
      const serialized = serializeKey(nextKey);
      transitionTokenRef.current += 1;
      if (lastKeyRef.current !== serialized) {
        acceptTransition(serialized, nextKey);
      }
      return sessionStateRef.current.generation;
    },
    [acceptTransition],
  );

  const publicPhase: MaskEditorPhase = editor.commitInFlight ? "saving" : sessionState.kind;
  const lastSaveError = sessionState.kind === "error" ? sessionState.error : undefined;
  const saveInFlight = sessionState.kind === "saving";

  return {
    ...editor,
    beginBlank,
    initFromPolygon,
    initFromRle,
    materializeFromRle,
    runOperation,
    runInstanceOperation,
    cancel,
    sessionState,
    phase: suspended && publicPhase !== "saving" && publicPhase !== "error" ? "idle" : publicPhase,
    sessionId,
    acceptedSessionId: sessionState.acceptedSessionId,
    generation: sessionState.generation,
    lastSaveError,
    saveInFlight,
    loadRle,
    loadBlank,
    failLoad,
    markReady,
    save,
    recoverFromError,
    rebaseSession,
  };
}
