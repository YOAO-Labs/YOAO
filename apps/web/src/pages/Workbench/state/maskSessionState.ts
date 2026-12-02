import type { MaskEditorPhase } from "./canEditMask";
import type {
  MaskInstanceOperationPreview,
  MaskOperationPreview,
  MaskOperationStatus,
} from "./useMaskEditor";

export type MaskOperationState =
  | { readonly kind: "idle" }
  | { readonly kind: "computing"; readonly operationId: number }
  | { readonly kind: "region_preview"; readonly preview: MaskOperationPreview }
  | { readonly kind: "instance_preview"; readonly preview: MaskInstanceOperationPreview }
  | { readonly kind: "error"; readonly error: unknown };

export type MaskOperationAction =
  | { readonly type: "START_COMPUTING"; readonly operationId: number }
  | { readonly type: "SET_REGION_PREVIEW"; readonly preview: MaskOperationPreview }
  | { readonly type: "SET_INSTANCE_PREVIEW"; readonly preview: MaskInstanceOperationPreview }
  | { readonly type: "FAIL"; readonly error: unknown }
  | { readonly type: "RESET" };

export const INITIAL_MASK_OPERATION_STATE: MaskOperationState = { kind: "idle" };

export function maskOperationReducer(
  state: MaskOperationState,
  action: MaskOperationAction,
): MaskOperationState {
  switch (action.type) {
    case "START_COMPUTING":
      return { kind: "computing", operationId: action.operationId };
    case "SET_REGION_PREVIEW":
      return { kind: "region_preview", preview: action.preview };
    case "SET_INSTANCE_PREVIEW":
      return { kind: "instance_preview", preview: action.preview };
    case "FAIL":
      return { kind: "error", error: action.error };
    case "RESET":
      return state.kind === "idle" ? state : INITIAL_MASK_OPERATION_STATE;
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

export function maskOperationStatusOf(state: MaskOperationState): MaskOperationStatus {
  switch (state.kind) {
    case "idle":
      return "idle";
    case "computing":
      return "computing";
    case "region_preview":
    case "instance_preview":
      return "preview";
    case "error":
      return "error";
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

export function maskRegionPreviewOf(state: MaskOperationState): MaskOperationPreview | null {
  return state.kind === "region_preview" ? state.preview : null;
}

export function maskInstancePreviewOf(
  state: MaskOperationState,
): MaskInstanceOperationPreview | null {
  return state.kind === "instance_preview" ? state.preview : null;
}

export function maskOperationErrorOf(state: MaskOperationState): unknown {
  return state.kind === "error" ? state.error : undefined;
}

export type MaskSessionState =
  | {
      readonly kind: "idle";
      readonly acceptedSessionId: string | null;
      readonly generation: number;
    }
  | {
      readonly kind: "loading";
      readonly acceptedSessionId: string;
      readonly generation: number;
    }
  | {
      readonly kind: "ready";
      readonly acceptedSessionId: string | null;
      readonly generation: number;
    }
  | {
      readonly kind: "dirty";
      readonly acceptedSessionId: string | null;
      readonly generation: number;
    }
  | {
      readonly kind: "saving";
      readonly acceptedSessionId: string | null;
      readonly generation: number;
    }
  | {
      readonly kind: "error";
      readonly acceptedSessionId: string | null;
      readonly generation: number;
      readonly error: unknown;
    };

export type MaskSessionAction =
  | { readonly type: "ACCEPT_TRANSITION"; readonly sessionId: string }
  | { readonly type: "LOAD_SUCCEEDED"; readonly generation: number }
  | { readonly type: "LOAD_FAILED"; readonly generation: number; readonly error: unknown }
  | { readonly type: "MARK_READY"; readonly generation: number; readonly dirty: boolean }
  | { readonly type: "BEGIN_EDIT"; readonly dirty: boolean }
  | { readonly type: "SYNC_DRAFT"; readonly hasPendingDraft: boolean }
  | { readonly type: "SAVE_STARTED" }
  | { readonly type: "SAVE_SUCCEEDED"; readonly generation: number; readonly active: boolean }
  | { readonly type: "SAVE_FAILED"; readonly generation: number; readonly error: unknown }
  | { readonly type: "RECOVER_ERROR"; readonly hasPendingDraft: boolean }
  | { readonly type: "CANCEL" };

export const INITIAL_MASK_SESSION_STATE: MaskSessionState = {
  kind: "idle",
  acceptedSessionId: null,
  generation: 0,
};

export function maskSessionReducer(
  state: MaskSessionState,
  action: MaskSessionAction,
): MaskSessionState {
  switch (action.type) {
    case "ACCEPT_TRANSITION":
      return {
        kind: "loading",
        acceptedSessionId: action.sessionId,
        generation: state.generation + 1,
      };
    case "LOAD_SUCCEEDED":
      if (action.generation !== state.generation) return state;
      return {
        kind: "ready",
        acceptedSessionId: state.acceptedSessionId,
        generation: state.generation,
      };
    case "LOAD_FAILED":
      if (action.generation !== state.generation) return state;
      return {
        kind: "error",
        acceptedSessionId: state.acceptedSessionId,
        generation: state.generation,
        error: action.error,
      };
    case "MARK_READY": {
      if (action.generation !== state.generation) return state;
      const nextKind = action.dirty ? "dirty" : "ready";
      if (state.kind === nextKind) return state;
      return {
        kind: nextKind,
        acceptedSessionId: state.acceptedSessionId,
        generation: state.generation,
      };
    }
    case "BEGIN_EDIT": {
      const nextKind = action.dirty ? "dirty" : "ready";
      if (state.kind === nextKind) return state;
      return {
        kind: nextKind,
        acceptedSessionId: state.acceptedSessionId,
        generation: state.generation,
      };
    }
    case "SYNC_DRAFT": {
      if (state.kind !== "ready" && state.kind !== "dirty") return state;
      const nextKind = action.hasPendingDraft ? "dirty" : "ready";
      if (state.kind === nextKind) return state;
      return {
        kind: nextKind,
        acceptedSessionId: state.acceptedSessionId,
        generation: state.generation,
      };
    }
    case "SAVE_STARTED":
      if (state.kind === "saving") return state;
      return {
        kind: "saving",
        acceptedSessionId: state.acceptedSessionId,
        generation: state.generation,
      };
    case "SAVE_SUCCEEDED": {
      if (action.generation !== state.generation) return state;
      const nextKind = action.active ? "ready" : "idle";
      return {
        kind: nextKind,
        acceptedSessionId: state.acceptedSessionId,
        generation: state.generation,
      };
    }
    case "SAVE_FAILED":
      if (action.generation !== state.generation) return state;
      return {
        kind: "error",
        acceptedSessionId: state.acceptedSessionId,
        generation: state.generation,
        error: action.error,
      };
    case "RECOVER_ERROR":
      return {
        kind: action.hasPendingDraft ? "dirty" : "ready",
        acceptedSessionId: state.acceptedSessionId,
        generation: state.generation,
      };
    case "CANCEL":
      if (state.kind === "idle") return state;
      return {
        kind: "idle",
        acceptedSessionId: state.acceptedSessionId,
        generation: state.generation,
      };
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

export function maskSessionPhaseOf(state: MaskSessionState): MaskEditorPhase {
  return state.kind;
}

export type MaskPrimaryOwnerState =
  | { readonly kind: "idle" }
  | { readonly kind: "running" }
  | {
      readonly kind: "confirming_empty";
      readonly owner: object;
      readonly previewId: number;
      readonly revision: number;
    };

export type MaskPrimaryOwnerAction =
  | { readonly type: "START" }
  | { readonly type: "FINISH" }
  | {
      readonly type: "REQUEST_EMPTY_CONFIRM";
      readonly owner: object;
      readonly previewId: number;
      readonly revision: number;
    }
  | { readonly type: "CLOSE_EMPTY_CONFIRM" };

export const INITIAL_MASK_PRIMARY_OWNER_STATE: MaskPrimaryOwnerState = { kind: "idle" };

export function maskPrimaryOwnerReducer(
  state: MaskPrimaryOwnerState,
  action: MaskPrimaryOwnerAction,
): MaskPrimaryOwnerState {
  switch (action.type) {
    case "START":
      return { kind: "running" };
    case "FINISH":
      return state.kind === "running" ? INITIAL_MASK_PRIMARY_OWNER_STATE : state;
    case "REQUEST_EMPTY_CONFIRM":
      return {
        kind: "confirming_empty",
        owner: action.owner,
        previewId: action.previewId,
        revision: action.revision,
      };
    case "CLOSE_EMPTY_CONFIRM":
      return state.kind === "confirming_empty" ? INITIAL_MASK_PRIMARY_OWNER_STATE : state;
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}
