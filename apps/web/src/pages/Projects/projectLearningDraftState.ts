import type { TrainingDatasetCreate } from "@/api/trainingDatasets";

export type DraftStorageState =
  | { kind: "checking" }
  | { kind: "ready" }
  | { kind: "corrupted"; message: string };

export type StoredDatasetDraftEntry = {
  body: TrainingDatasetCreate | null;
  storage: DraftStorageState;
};

export type CommitLifecycleState = "idle" | "committing_cleanup";

export const CHECKING_DRAFT_STATE: DraftStorageState = { kind: "checking" };
export const READY_DRAFT_STATE: DraftStorageState = { kind: "ready" };

export function toDraftStorageState(error: string | null): DraftStorageState {
  return error ? { kind: "corrupted", message: error } : READY_DRAFT_STATE;
}

export function isDraftStorageBlocked(state: DraftStorageState): boolean {
  return state.kind !== "ready";
}

export function isDatasetFormLocked(params: {
  preflightPending: boolean;
  createPending: boolean;
  commitLifecycle: CommitLifecycleState;
  hasPendingCreate: boolean;
  storage: DraftStorageState;
}): boolean {
  return (
    params.preflightPending ||
    params.createPending ||
    params.commitLifecycle === "committing_cleanup" ||
    params.hasPendingCreate ||
    isDraftStorageBlocked(params.storage)
  );
}
