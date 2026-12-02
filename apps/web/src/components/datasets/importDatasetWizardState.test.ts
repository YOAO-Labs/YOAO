import { describe, expect, it } from "vitest";

import {
  createInitialWizardState,
  importDatasetWizardReducer,
  type WizardState,
} from "./importDatasetWizardState";

describe("importDatasetWizardReducer", () => {
  it("ignores BEGIN_ZIP_UPLOAD when zipFile is null (prevents null payload in step 3)", () => {
    let state = createInitialWizardState();
    state = importDatasetWizardReducer(state, { type: "SET_MODE", mode: "zip" });
    const next = importDatasetWizardReducer(state, { type: "BEGIN_ZIP_UPLOAD" });
    expect(next).toBe(state);
    expect(next.step).toBe(1);
  });

  it("binds non-null zipFile into step 3 zip state and allows retry after failure", () => {
    const zip = new File(["zip"], "archive.zip", { type: "application/zip" });
    let state: WizardState = createInitialWizardState();
    state = importDatasetWizardReducer(state, { type: "SET_MODE", mode: "zip" });
    state = importDatasetWizardReducer(state, { type: "SET_ZIP_FILE", file: zip });
    state = importDatasetWizardReducer(state, { type: "BEGIN_ZIP_UPLOAD" });

    expect(state.step).toBe(3);
    if (state.step === 3 && state.mode === "zip") {
      expect(state.zipFile).toBe(zip);
      expect(state.running).toBe(true);
    }

    state = importDatasetWizardReducer(state, { type: "ZIP_PROGRESS", progress: 42 });
    state = importDatasetWizardReducer(state, {
      type: "ZIP_FAILED",
      error: "上传已取消",
      aborted: true,
    });
    expect(state.step === 3 && state.mode === "zip" && state.running).toBe(false);
    expect(state.step === 3 && state.mode === "zip" && state.aborted).toBe(true);

    state = importDatasetWizardReducer(state, { type: "BEGIN_ZIP_UPLOAD" });
    expect(state.step === 3 && state.mode === "zip" && state.running).toBe(true);
    expect(state.step === 3 && state.mode === "zip" && state.error).toBeNull();
  });

  it("ignores cross-mode or stale step transitions idempotently", () => {
    const file = new File(["img"], "a.jpg", { type: "image/jpeg" });
    let state = createInitialWizardState();
    state = importDatasetWizardReducer(state, { type: "ADD_FILES", incoming: [file] });
    state = importDatasetWizardReducer(state, {
      type: "BEGIN_FILES_UPLOAD",
      items: { "0": { id: "0", status: "pending", progress: 0 } },
    });

    expect(importDatasetWizardReducer(state, { type: "GO_TO_STEP_1" })).toBe(state);
    expect(importDatasetWizardReducer(state, { type: "SET_MODE", mode: "zip" })).toBe(state);
    expect(importDatasetWizardReducer(state, { type: "ZIP_PROGRESS", progress: 50 })).toBe(state);
  });

  it("clears previous mode payload when switching modes on step 1", () => {
    const file = new File(["img"], "a.jpg", { type: "image/jpeg" });
    let state = createInitialWizardState();
    state = importDatasetWizardReducer(state, { type: "ADD_FILES", incoming: [file] });
    state = importDatasetWizardReducer(state, { type: "SET_MODE", mode: "connection" });
    expect(state.step === 1 && state.source.mode === "connection").toBe(true);
    state = importDatasetWizardReducer(state, { type: "SET_MODE", mode: "files" });
    expect(state.step === 1 && state.source.mode === "files" && state.source.files.length).toBe(0);
  });
});
