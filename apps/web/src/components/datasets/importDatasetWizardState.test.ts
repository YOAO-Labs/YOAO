import { describe, expect, it } from "vitest";

import {
  createInitialWizardState,
  importDatasetWizardReducer,
  isSourceMountSupported,
  isSourceReady,
  type WizardState,
} from "./importDatasetWizardState";

describe("importDatasetWizardReducer (Slice 4 unified metadata-first flow)", () => {
  it("starts on step 1 for creation and enforces valid name before moving to step 2", () => {
    let state = createInitialWizardState();
    expect(state.step).toBe(1);
    expect(state.appendMode).toBe(false);

    state = importDatasetWizardReducer(state, { type: "SET_NAME", name: "a" });
    expect(importDatasetWizardReducer(state, { type: "GO_TO_STEP_2" })).toBe(state);

    state = importDatasetWizardReducer(state, { type: "SET_NAME", name: "车载视频数据集" });
    state = importDatasetWizardReducer(state, { type: "SET_DATA_TYPE", dataType: "video" });
    state = importDatasetWizardReducer(state, { type: "GO_TO_STEP_2" });
    expect(state.step).toBe(2);
    expect(state.metadata.dataType).toBe("video");
  });

  it("skips step 1 in append mode and inherits existing modality without defaulting to image", () => {
    let state = createInitialWizardState({
      id: "ds-lidar-1",
      name: "点云批次 A",
      dataType: "point_cloud",
      isTemporal: true,
      axisConvention: "ros_rep103",
    });
    expect(state.step).toBe(2);
    expect(state.appendMode).toBe(true);
    expect(state.metadata.dataType).toBe("point_cloud");
    expect(state.metadata.isTemporal).toBe(true);
    expect(state.metadata.axisConvention).toBe("ros_rep103");

    expect(importDatasetWizardReducer(state, { type: "GO_TO_STEP_1" })).toBe(state);

    state = importDatasetWizardReducer(state, { type: "SET_MODE", mode: "source" });
    expect(state.step === 2 && state.source.mode === "source").toBe(true);
    if (state.step === 2 && state.source.mode === "source") {
      expect(state.source.draft.cachePolicy).toBe("none");
      expect(state.source.draft.includeGlobs.some((g) => g.includes("pP"))).toBe(true);
    }
  });

  it("adapts or falls back mount source when going back to step 1 and changing modality", () => {
    let state = createInitialWizardState();
    state = importDatasetWizardReducer(state, { type: "SET_NAME", name: "多模态测试" });
    state = importDatasetWizardReducer(state, { type: "GO_TO_STEP_2" });
    state = importDatasetWizardReducer(state, { type: "SET_MODE", mode: "source" });
    if (state.step === 2 && state.source.mode === "source") {
      state = importDatasetWizardReducer(state, {
        type: "SET_SOURCE_DRAFT",
        draft: {
          ...state.source.draft,
          locationId: "loc-1",
          nodeId: "worker-1",
          relativePath: "clips",
        },
      });
    }

    state = importDatasetWizardReducer(state, { type: "GO_TO_STEP_1" });
    state = importDatasetWizardReducer(state, { type: "SET_DATA_TYPE", dataType: "video" });
    expect(state.step).toBe(1);
    if (state.step === 1 && state.source.mode === "source") {
      expect(state.source.draft.locationId).toBe("loc-1");
      expect(state.source.draft.nodeId).toBe("worker-1");
      expect(state.source.draft.cachePolicy).toBe("none");
      expect(state.source.draft.includeGlobs.some((g) => g.includes("mM"))).toBe(true);
    }

    state = importDatasetWizardReducer(state, { type: "SET_DATA_TYPE", dataType: "other" });
    expect(isSourceMountSupported("other", false)).toBe(false);
    expect(state.step !== 3 && state.source.mode === "files").toBe(true);

    state = importDatasetWizardReducer(state, { type: "GO_TO_STEP_2" });
    expect(importDatasetWizardReducer(state, { type: "SET_MODE", mode: "source" })).toBe(state);
  });

  it("tracks mount source probe failure, back navigation, and retry without losing created sourceId", () => {
    let state = createInitialWizardState();
    state = importDatasetWizardReducer(state, { type: "SET_NAME", name: "点云挂载" });
    state = importDatasetWizardReducer(state, { type: "SET_DATA_TYPE", dataType: "point_cloud" });
    state = importDatasetWizardReducer(state, { type: "GO_TO_STEP_2" });
    state = importDatasetWizardReducer(state, { type: "SET_MODE", mode: "source" });

    expect(state.step === 2 && isSourceReady(state.source)).toBe(false);
    expect(importDatasetWizardReducer(state, { type: "BEGIN_MOUNT_SOURCE" })).toBe(state);

    if (state.step === 2 && state.source.mode === "source") {
      state = importDatasetWizardReducer(state, {
        type: "SET_SOURCE_DRAFT",
        draft: { ...state.source.draft, locationId: "loc-1", nodeId: "worker-a" },
      });
    }
    expect(state.step === 2 && isSourceReady(state.source)).toBe(true);
    expect(state.step === 2 && isSourceReady(state.source, "节点不可用")).toBe(false);

    state = importDatasetWizardReducer(state, { type: "BEGIN_MOUNT_SOURCE" });
    expect(state.step === 3 && state.mode === "source" && state.stage === "probing").toBe(true);
    state = importDatasetWizardReducer(state, {
      type: "MOUNT_SOURCE_FAILED",
      error: "探活失败",
    });
    const backState = importDatasetWizardReducer(state, { type: "MOUNT_BACK_TO_STEP_2" });
    expect(backState.step).toBe(2);

    state = importDatasetWizardReducer(state, { type: "BEGIN_MOUNT_SOURCE" });
    state = importDatasetWizardReducer(state, {
      type: "MOUNT_SOURCE_STAGE",
      stage: "creating_source",
    });
    state = importDatasetWizardReducer(state, {
      type: "MOUNT_SOURCE_CREATED",
      sourceId: "src-123",
    });
    state = importDatasetWizardReducer(state, {
      type: "MOUNT_SOURCE_FAILED",
      error: "启动扫描超时",
    });
    expect(importDatasetWizardReducer(state, { type: "MOUNT_BACK_TO_STEP_2" })).toBe(state);

    state = importDatasetWizardReducer(state, { type: "BEGIN_MOUNT_SOURCE" });
    expect(state.step === 3 && state.mode === "source" && state.stage === "starting_scan").toBe(
      true,
    );
    if (state.step === 3 && state.mode === "source") {
      expect(state.sourceId).toBe("src-123");
    }

    state = importDatasetWizardReducer(state, {
      type: "MOUNT_SOURCE_READY",
      scanId: "scan-1",
      autoPreflightScanId: "scan-1",
    });
    expect(state.step === 3 && state.mode === "source" && state.stage === "ready").toBe(true);
    if (state.step === 3 && state.mode === "source") {
      expect(state.scanId).toBe("scan-1");
      expect(state.autoPreflightScanId).toBe("scan-1");
    }
  });

  it("ignores BEGIN_ZIP_UPLOAD when zipFile is null and binds non-null zipFile into step 3 with retry", () => {
    const zip = new File(["zip"], "archive.zip", { type: "application/zip" });
    let state: WizardState = createInitialWizardState();
    state = importDatasetWizardReducer(state, { type: "SET_NAME", name: "ZIP 测试" });
    state = importDatasetWizardReducer(state, { type: "GO_TO_STEP_2" });
    state = importDatasetWizardReducer(state, { type: "SET_MODE", mode: "zip" });
    expect(importDatasetWizardReducer(state, { type: "BEGIN_ZIP_UPLOAD" })).toBe(state);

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
    state = importDatasetWizardReducer(state, { type: "BEGIN_ZIP_UPLOAD" });
    expect(state.step === 3 && state.mode === "zip" && state.running).toBe(true);
    expect(state.step === 3 && state.mode === "zip" && state.error).toBeNull();
  });

  it("ignores stale step transitions idempotently and clears mode payload on switch", () => {
    const file = new File(["img"], "a.jpg", { type: "image/jpeg" });
    let state = createInitialWizardState();
    state = importDatasetWizardReducer(state, { type: "SET_NAME", name: "本地上传测试" });
    state = importDatasetWizardReducer(state, { type: "GO_TO_STEP_2" });
    state = importDatasetWizardReducer(state, { type: "ADD_FILES", incoming: [file] });
    state = importDatasetWizardReducer(state, { type: "SET_MODE", mode: "source" });
    expect(state.step === 2 && state.source.mode === "source").toBe(true);
    state = importDatasetWizardReducer(state, { type: "SET_MODE", mode: "files" });
    expect(state.step === 2 && state.source.mode === "files" && state.source.files.length).toBe(0);

    state = importDatasetWizardReducer(state, { type: "ADD_FILES", incoming: [file] });
    state = importDatasetWizardReducer(state, {
      type: "BEGIN_FILES_UPLOAD",
      items: { "0": { id: "0", status: "pending", progress: 0 } },
    });
    expect(importDatasetWizardReducer(state, { type: "GO_TO_STEP_1" })).toBe(state);
    expect(importDatasetWizardReducer(state, { type: "SET_MODE", mode: "zip" })).toBe(state);
    expect(importDatasetWizardReducer(state, { type: "ZIP_PROGRESS", progress: 50 })).toBe(state);
  });

  it("locks basic metadata once dataset is persisted even if source creation fails and user returns to step 2", () => {
    let state = createInitialWizardState();
    state = importDatasetWizardReducer(state, { type: "SET_NAME", name: "已创建点云集" });
    state = importDatasetWizardReducer(state, { type: "SET_DATA_TYPE", dataType: "point_cloud" });
    state = importDatasetWizardReducer(state, {
      type: "SET_AXIS_CONVENTION",
      axisConvention: "ros_rep103",
    });
    state = importDatasetWizardReducer(state, { type: "GO_TO_STEP_2" });
    state = importDatasetWizardReducer(state, { type: "SET_MODE", mode: "source" });
    if (state.step === 2 && state.source.mode === "source") {
      state = importDatasetWizardReducer(state, {
        type: "SET_SOURCE_DRAFT",
        draft: { ...state.source.draft, locationId: "loc-1", nodeId: "worker-a" },
      });
    }
    state = importDatasetWizardReducer(state, { type: "BEGIN_MOUNT_SOURCE" });
    state = importDatasetWizardReducer(state, {
      type: "SET_CREATED",
      dataset: {
        id: "ds-saved",
        display_id: "DS-0001",
        name: "已创建点云集",
        description: "",
        data_type: "point_cloud",
        file_count: 0,
        created_by: "u-1",
        created_at: "2026-12-21T00:00:00Z",
        updated_at: "2026-12-21T00:00:00Z",
      },
    });
    state = importDatasetWizardReducer(state, {
      type: "MOUNT_SOURCE_FAILED",
      error: "创建来源失败",
    });
    state = importDatasetWizardReducer(state, { type: "MOUNT_BACK_TO_STEP_2" });
    expect(state.step).toBe(2);
    expect(state.created?.id).toBe("ds-saved");
    expect(importDatasetWizardReducer(state, { type: "GO_TO_STEP_1" })).toBe(state);
  });
});
