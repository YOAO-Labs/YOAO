import { describe, expect, it } from "vitest";

import {
  CHECKING_DRAFT_STATE,
  isDatasetFormLocked,
  isDraftStorageBlocked,
  READY_DRAFT_STATE,
  toDraftStorageState,
} from "./projectLearningDraftState";

describe("projectLearningDraftState", () => {
  it("separates checking status from corrupted errors while blocking edits until ready", () => {
    expect(CHECKING_DRAFT_STATE.kind).toBe("checking");
    expect(isDraftStorageBlocked(CHECKING_DRAFT_STATE)).toBe(true);

    const corrupted = toDraftStorageState("本地草稿已损坏");
    expect(corrupted).toEqual({ kind: "corrupted", message: "本地草稿已损坏" });
    expect(isDraftStorageBlocked(corrupted)).toBe(true);

    expect(toDraftStorageState(null)).toBe(READY_DRAFT_STATE);
    expect(isDraftStorageBlocked(READY_DRAFT_STATE)).toBe(false);
  });

  it("keeps the dataset form locked during committing_cleanup after mutation settles", () => {
    expect(
      isDatasetFormLocked({
        preflightPending: false,
        createPending: false,
        commitLifecycle: "committing_cleanup",
        hasPendingCreate: false,
        storage: READY_DRAFT_STATE,
      }),
    ).toBe(true);

    expect(
      isDatasetFormLocked({
        preflightPending: false,
        createPending: false,
        commitLifecycle: "idle",
        hasPendingCreate: false,
        storage: READY_DRAFT_STATE,
      }),
    ).toBe(false);
  });
});
