import type { TrainingParameterSchema } from "@/api/generated/types.gen";
import type { TrainingDatasetOut } from "@/api/trainingDatasets";
import type { ReusableSnapshot, TrainingReuseCandidate } from "@/api/trainingRecipes";
import type { TrainingRunCreate } from "@/api/trainingRuns";
import type { TrainingStudyCreate } from "@/api/trainingStudies";
import type { importConfiguration, ParameterDrafts } from "./trainingConfiguration";
import type { TrainingDraft } from "./trainingDraftStorage";

export type SwitchPreview = {
  snapshot: TrainingDraft;
  schema: TrainingParameterSchema;
  baseModel: string;
  retained: ParameterDrafts;
  discarded: string[];
  runtime: string;
};

export type ImportPreview = ReturnType<typeof importConfiguration> & { snapshot: TrainingDraft };

export type ReusePreview = {
  snapshot: TrainingDraft;
  candidate: TrainingReuseCandidate;
  before: ReusableSnapshot | null;
  schema: TrainingParameterSchema;
  runtime: string;
  intent?: string;
  intentOwner?: { intent: string; key: string };
};

export type DatasetHandoffPreview = {
  snapshot: TrainingDraft;
  dataset: TrainingDatasetOut;
  schema: TrainingParameterSchema;
  baseModel: string;
  runtime: string;
  keepConfiguration: boolean;
  intentOwner: object;
};

export type PendingRequest =
  | { kind: "run"; body: TrainingRunCreate }
  | { kind: "study"; body: TrainingStudyCreate };

export function getPendingRequest(draft: TrainingDraft): PendingRequest | null {
  if (draft.pending) return { kind: "run", body: draft.pending.body };
  if (draft.pendingStudy) return { kind: "study", body: draft.pendingStudy };
  return null;
}

export type ActiveWorkflow =
  | { kind: "idle" }
  | { kind: "checking"; controller: AbortController }
  | { kind: "creating" }
  | { kind: "creating_study" }
  | { kind: "switching" }
  | { kind: "switch_preview"; preview: SwitchPreview }
  | { kind: "reading_file"; sequence: number }
  | { kind: "import_preview"; preview: ImportPreview }
  | { kind: "reusing" }
  | { kind: "reuse_preview"; preview: ReusePreview; committing: boolean }
  | { kind: "handoff_loading"; controller: AbortController; intentOwner: object }
  | { kind: "handoff_preview"; preview: DatasetHandoffPreview; committing: boolean };

export const IDLE_WORKFLOW: ActiveWorkflow = { kind: "idle" };

export type ActiveWorkflowAction =
  | { type: "START_CHECKING"; controller: AbortController }
  | { type: "FINISH_CHECKING"; controller: AbortController }
  | { type: "START_CREATING" }
  | { type: "FINISH_CREATING" }
  | { type: "SET_STUDY_BUSY"; busy: boolean }
  | { type: "START_SWITCHING" }
  | { type: "SHOW_SWITCH_PREVIEW"; preview: SwitchPreview }
  | { type: "FINISH_SWITCHING" }
  | { type: "CLOSE_SWITCH_PREVIEW" }
  | { type: "START_READING_FILE"; sequence: number }
  | { type: "SHOW_IMPORT_PREVIEW"; sequence: number; preview: ImportPreview }
  | { type: "FINISH_READING_FILE"; sequence: number }
  | { type: "CLOSE_IMPORT_PREVIEW" }
  | { type: "START_REUSING" }
  | { type: "SHOW_REUSE_PREVIEW"; preview: ReusePreview }
  | { type: "FINISH_REUSING" }
  | { type: "START_COMMIT_REUSE" }
  | { type: "FINISH_COMMIT_REUSE"; accepted: boolean }
  | { type: "CLOSE_REUSE_PREVIEW" }
  | { type: "START_HANDOFF_LOADING"; controller: AbortController; intentOwner: object }
  | { type: "SHOW_HANDOFF_PREVIEW"; controller: AbortController; preview: DatasetHandoffPreview }
  | { type: "FINISH_HANDOFF_LOADING"; controller: AbortController }
  | { type: "START_COMMIT_HANDOFF" }
  | { type: "FINISH_COMMIT_HANDOFF"; accepted: boolean }
  | { type: "RESET_HANDOFF" }
  | { type: "CLEAR_REVIEW" };

export function activeWorkflowReducer(
  state: ActiveWorkflow,
  action: ActiveWorkflowAction,
): ActiveWorkflow {
  switch (action.type) {
    case "START_CHECKING":
      return state.kind === "idle" ? { kind: "checking", controller: action.controller } : state;

    case "FINISH_CHECKING":
      return state.kind === "checking" && state.controller === action.controller
        ? IDLE_WORKFLOW
        : state;

    case "START_CREATING":
      return state.kind === "idle" ? { kind: "creating" } : state;

    case "FINISH_CREATING":
      return state.kind === "creating" ? IDLE_WORKFLOW : state;

    case "SET_STUDY_BUSY":
      if (action.busy) {
        return state.kind === "idle" ? { kind: "creating_study" } : state;
      }
      return state.kind === "creating_study" ? IDLE_WORKFLOW : state;

    case "START_SWITCHING":
      return state.kind === "idle" ? { kind: "switching" } : state;

    case "SHOW_SWITCH_PREVIEW":
      return state.kind === "switching"
        ? { kind: "switch_preview", preview: action.preview }
        : state;

    case "FINISH_SWITCHING":
      return state.kind === "switching" ? IDLE_WORKFLOW : state;

    case "CLOSE_SWITCH_PREVIEW":
      return state.kind === "switch_preview" ? IDLE_WORKFLOW : state;

    case "START_READING_FILE":
      return state.kind === "idle" ? { kind: "reading_file", sequence: action.sequence } : state;

    case "SHOW_IMPORT_PREVIEW":
      return state.kind === "reading_file" && state.sequence === action.sequence
        ? { kind: "import_preview", preview: action.preview }
        : state;

    case "FINISH_READING_FILE":
      return state.kind === "reading_file" && state.sequence === action.sequence
        ? IDLE_WORKFLOW
        : state;

    case "CLOSE_IMPORT_PREVIEW":
      return state.kind === "import_preview" ? IDLE_WORKFLOW : state;

    case "START_REUSING":
      return state.kind === "idle" ? { kind: "reusing" } : state;

    case "SHOW_REUSE_PREVIEW":
      return state.kind === "reusing"
        ? { kind: "reuse_preview", preview: action.preview, committing: false }
        : state;

    case "FINISH_REUSING":
      return state.kind === "reusing" ? IDLE_WORKFLOW : state;

    case "START_COMMIT_REUSE":
      return state.kind === "reuse_preview" && !state.committing
        ? { ...state, committing: true }
        : state;

    case "FINISH_COMMIT_REUSE":
      if (state.kind !== "reuse_preview") return state;
      return action.accepted ? IDLE_WORKFLOW : { ...state, committing: false };

    case "CLOSE_REUSE_PREVIEW":
      return state.kind === "reuse_preview" && !state.committing ? IDLE_WORKFLOW : state;

    case "START_HANDOFF_LOADING":
      return state.kind === "idle"
        ? {
            kind: "handoff_loading",
            controller: action.controller,
            intentOwner: action.intentOwner,
          }
        : state;

    case "SHOW_HANDOFF_PREVIEW":
      return state.kind === "handoff_loading" && state.controller === action.controller
        ? { kind: "handoff_preview", preview: action.preview, committing: false }
        : state;

    case "FINISH_HANDOFF_LOADING":
      return state.kind === "handoff_loading" && state.controller === action.controller
        ? IDLE_WORKFLOW
        : state;

    case "START_COMMIT_HANDOFF":
      return state.kind === "handoff_preview" && !state.committing
        ? { ...state, committing: true }
        : state;

    case "FINISH_COMMIT_HANDOFF":
      if (state.kind !== "handoff_preview") return state;
      return action.accepted ? IDLE_WORKFLOW : { ...state, committing: false };

    case "RESET_HANDOFF":
      if (state.kind === "handoff_loading") return IDLE_WORKFLOW;
      if (state.kind === "handoff_preview" && !state.committing) return IDLE_WORKFLOW;
      return state;

    case "CLEAR_REVIEW":
      if (
        state.kind === "checking" ||
        state.kind === "reading_file" ||
        state.kind === "import_preview"
      ) {
        return IDLE_WORKFLOW;
      }
      return state;
  }
}

export function isFormLocked(
  workflow: ActiveWorkflow,
  pendingRequest: PendingRequest | null,
): boolean {
  if (pendingRequest) return true;
  switch (workflow.kind) {
    case "creating":
    case "creating_study":
    case "switching":
    case "reusing":
    case "reuse_preview":
    case "handoff_loading":
    case "handoff_preview":
      return true;
    case "idle":
    case "checking":
    case "switch_preview":
    case "reading_file":
    case "import_preview":
      return false;
  }
}

export function isStepNavigationBlocked(workflow: ActiveWorkflow): boolean {
  return workflow.kind !== "idle" && workflow.kind !== "checking";
}
