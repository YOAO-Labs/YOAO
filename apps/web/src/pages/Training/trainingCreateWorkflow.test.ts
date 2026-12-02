import { describe, expect, it } from "vitest";

import {
  activeWorkflowReducer,
  getPendingRequest,
  IDLE_WORKFLOW,
  isFormLocked,
  isStepNavigationBlocked,
  type ActiveWorkflow,
} from "./trainingCreateWorkflow";
import { emptyTrainingDraft } from "./trainingDraftStorage";

describe("trainingCreateWorkflow", () => {
  it("enforces mutual exclusion across checking, creating, study, switching, and reuse", () => {
    const controller = new AbortController();
    let wf: ActiveWorkflow = activeWorkflowReducer(IDLE_WORKFLOW, {
      type: "START_CHECKING",
      controller,
    });
    expect(wf.kind).toBe("checking");
    expect(isStepNavigationBlocked(wf)).toBe(false);

    expect(activeWorkflowReducer(wf, { type: "START_CREATING" })).toBe(wf);
    expect(activeWorkflowReducer(wf, { type: "SET_STUDY_BUSY", busy: true })).toBe(wf);
    expect(activeWorkflowReducer(wf, { type: "START_SWITCHING" })).toBe(wf);
    expect(activeWorkflowReducer(wf, { type: "START_REUSING" })).toBe(wf);
    expect(activeWorkflowReducer(wf, { type: "START_READING_FILE", sequence: 1 })).toBe(wf);

    const other = new AbortController();
    expect(activeWorkflowReducer(wf, { type: "FINISH_CHECKING", controller: other })).toBe(wf);

    wf = activeWorkflowReducer(wf, { type: "FINISH_CHECKING", controller });
    expect(wf).toBe(IDLE_WORKFLOW);
    expect(isStepNavigationBlocked(wf)).toBe(false);
  });

  it("ignores study release when another workflow is active", () => {
    const creating = activeWorkflowReducer(IDLE_WORKFLOW, { type: "START_CREATING" });
    expect(activeWorkflowReducer(creating, { type: "SET_STUDY_BUSY", busy: false })).toBe(creating);
    expect(isFormLocked(creating, null)).toBe(true);
    expect(isStepNavigationBlocked(creating)).toBe(true);
  });

  it("unifies pending and pendingStudy into a single PendingRequest", () => {
    const baseDraft = emptyTrainingDraft("user:proj");
    expect(getPendingRequest(baseDraft)).toBeNull();

    const runBody = {
      name: "r1",
      task: "detect" as const,
      dataset_id: "d1",
      framework: "ultralytics" as const,
      base_model: "yolo11n",
      request_id: "req-1",
      configuration: { schema_id: "s1", schema_digest: "d1", values: {} },
    };
    const withRun = { ...baseDraft, pending: { body: runBody } };
    expect(getPendingRequest(withRun)).toEqual({ kind: "run", body: runBody });
    expect(isFormLocked(IDLE_WORKFLOW, getPendingRequest(withRun))).toBe(true);

    const studyBody = {
      base: runBody,
      grid: { lr0: [0.01] },
      budgets: { max_trials: 1, max_planned_epochs: 10, max_native_seconds: 60 },
      objective: "metrics/mAP50" as const,
      direction: "maximize" as const,
    };
    const withStudy = { ...baseDraft, pendingStudy: studyBody };
    expect(getPendingRequest(withStudy)).toEqual({ kind: "study", body: studyBody });
    expect(isFormLocked(IDLE_WORKFLOW, getPendingRequest(withStudy))).toBe(true);
  });

  it("blocks closing reuse or handoff preview while committing", () => {
    const preview = { snapshot: emptyTrainingDraft("u:p") } as any;
    let wf: ActiveWorkflow = activeWorkflowReducer(IDLE_WORKFLOW, { type: "START_REUSING" });
    wf = activeWorkflowReducer(wf, { type: "SHOW_REUSE_PREVIEW", preview });
    wf = activeWorkflowReducer(wf, { type: "START_COMMIT_REUSE" });
    expect(activeWorkflowReducer(wf, { type: "CLOSE_REUSE_PREVIEW" })).toBe(wf);

    wf = activeWorkflowReducer(wf, { type: "FINISH_COMMIT_REUSE", accepted: false });
    expect(wf.kind).toBe("reuse_preview");
    expect(activeWorkflowReducer(wf, { type: "CLOSE_REUSE_PREVIEW" })).toBe(IDLE_WORKFLOW);
  });
});
