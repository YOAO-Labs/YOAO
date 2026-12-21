import type { DatasetResponse } from "@/api/datasets";
import type { LidarAxisConvention } from "@/pages/Workbench/stages/three-d/geometry/axisConvention";
import type { QueueItem } from "@/utils/uploadQueue";
import { createInitialSourceDraft, type DatasetSourceFormDraft } from "./DatasetSourceConfigForm";
import type { SourceDatasetType } from "./datasetSourcePresets";

export type Step = 1 | 2 | 3;
export type UploadMode = "files" | "zip" | "source";

export interface ZipResult {
  added: number;
  deduped: number;
  skipped: number;
  errors: Array<{ name: string; error: string }>;
  total_in_zip: number;
  linked_tasks: number;
  scene_inference_notes: string[];
}

export interface DatasetMetadata {
  name: string;
  nameTouched: boolean;
  description: string;
  dataType: string;
  axisConvention: LidarAxisConvention;
  isTemporal: boolean;
}

export interface InitialDatasetContext {
  id: string;
  name?: string;
  dataType: string;
  isTemporal?: boolean;
  axisConvention?: LidarAxisConvention | null;
}

export type WizardSource =
  | { mode: "files"; files: File[] }
  | { mode: "zip"; zipFile: File | null }
  | { mode: "source"; draft: DatasetSourceFormDraft };

export type MountSource = Extract<WizardSource, { mode: "source" }>;

export type MountStage =
  | "probing"
  | "creating_dataset"
  | "creating_source"
  | "starting_scan"
  | "ready"
  | "error";

export type WizardState =
  | {
      step: 1;
      appendMode: boolean;
      source: WizardSource;
      metadata: DatasetMetadata;
      created: DatasetResponse | null;
      submitting: boolean;
    }
  | {
      step: 2;
      appendMode: boolean;
      source: WizardSource;
      metadata: DatasetMetadata;
      created: DatasetResponse | null;
      submitting: boolean;
    }
  | {
      step: 3;
      mode: "files";
      appendMode: boolean;
      files: File[];
      items: Record<string, QueueItem>;
      running: boolean;
      aborted: boolean;
      created: DatasetResponse | null;
      metadata: DatasetMetadata;
    }
  | {
      step: 3;
      mode: "zip";
      appendMode: boolean;
      zipFile: File;
      progress: number;
      running: boolean;
      aborted: boolean;
      result: ZipResult | null;
      error: string | null;
      created: DatasetResponse | null;
      metadata: DatasetMetadata;
    }
  | {
      step: 3;
      mode: "source";
      appendMode: boolean;
      draft: DatasetSourceFormDraft;
      sourceId: string | null;
      scanId: string | null;
      autoPreflightScanId: string | null;
      stage: MountStage;
      error: string | null;
      created: DatasetResponse | null;
      metadata: DatasetMetadata;
    };

export type WizardAction =
  | { type: "RESET"; initialDataset?: InitialDatasetContext }
  | { type: "SET_MODE"; mode: UploadMode }
  | { type: "ADD_FILES"; incoming: File[] }
  | { type: "REMOVE_FILE"; index: number }
  | { type: "SET_ZIP_FILE"; file: File | null }
  | { type: "SET_SOURCE_DRAFT"; draft: DatasetSourceFormDraft }
  | { type: "SET_NAME"; name: string }
  | { type: "SET_DESCRIPTION"; description: string }
  | { type: "SET_DATA_TYPE"; dataType: string }
  | { type: "SET_AXIS_CONVENTION"; axisConvention: LidarAxisConvention }
  | { type: "SET_IS_TEMPORAL"; isTemporal: boolean }
  | { type: "GO_TO_STEP_2" }
  | { type: "GO_TO_STEP_1" }
  | { type: "SET_SUBMITTING"; submitting: boolean }
  | { type: "SET_CREATED"; dataset: DatasetResponse }
  | { type: "BEGIN_FILES_UPLOAD"; items: Record<string, QueueItem> }
  | { type: "SYNC_FILES_PROGRESS"; items: Record<string, QueueItem> }
  | { type: "FINISH_FILES_UPLOAD"; items: Record<string, QueueItem>; aborted: boolean }
  | { type: "BEGIN_ZIP_UPLOAD" }
  | { type: "ZIP_PROGRESS"; progress: number }
  | { type: "ZIP_SUCCEEDED"; result: ZipResult }
  | { type: "ZIP_FAILED"; error: string; aborted: boolean }
  | { type: "BEGIN_MOUNT_SOURCE" }
  | { type: "MOUNT_SOURCE_STAGE"; stage: Exclude<MountStage, "ready" | "error"> }
  | { type: "MOUNT_SOURCE_CREATED"; sourceId: string }
  | { type: "MOUNT_SOURCE_READY"; scanId: string; autoPreflightScanId: string | null }
  | { type: "MOUNT_SOURCE_FAILED"; error: string }
  | { type: "MOUNT_BACK_TO_STEP_2" };

export function isSourceMountSupported(dataType: string, isTemporal: boolean): boolean {
  if (dataType === "image") return !isTemporal;
  return dataType === "video" || dataType === "point_cloud" || dataType === "multimodal";
}

export function toSourceDatasetType(dataType: string): SourceDatasetType {
  if (dataType === "video" || dataType === "point_cloud" || dataType === "multimodal") {
    return dataType;
  }
  return "image";
}

export function isMetadataValid(metadata: DatasetMetadata, appendMode = false): boolean {
  if (appendMode) return true;
  const trimmed = metadata.name.trim();
  return trimmed.length >= 2 && trimmed.length <= 60;
}

export function createInitialMetadata(initialDataset?: InitialDatasetContext): DatasetMetadata {
  if (initialDataset) {
    return {
      name: initialDataset.name ?? "",
      nameTouched: true,
      description: "",
      dataType: initialDataset.dataType,
      axisConvention: initialDataset.axisConvention ?? "iso_8855",
      isTemporal: Boolean(initialDataset.isTemporal),
    };
  }
  return {
    name: "",
    nameTouched: false,
    description: "",
    dataType: "image",
    axisConvention: "iso_8855",
    isTemporal: false,
  };
}

export function createSourceForMode(mode: UploadMode, dataType = "image"): WizardSource {
  if (mode === "files") return { mode: "files", files: [] };
  if (mode === "zip") return { mode: "zip", zipFile: null };
  return { mode: "source", draft: createInitialSourceDraft(toSourceDatasetType(dataType)) };
}

export function createInitialWizardState(initialDataset?: InitialDatasetContext): WizardState {
  const metadata = createInitialMetadata(initialDataset);
  const appendMode = Boolean(initialDataset);
  return {
    step: appendMode ? 2 : 1,
    appendMode,
    source: createSourceForMode("files", metadata.dataType),
    metadata,
    created: null,
    submitting: false,
  };
}

export function isSourceReady(source: WizardSource, mountValidationError?: string | null): boolean {
  if (source.mode === "files") return source.files.length > 0;
  if (source.mode === "zip") return source.zipFile !== null;
  return Boolean(source.draft.locationId && source.draft.nodeId) && !mountValidationError;
}

export function snapshotQueueItems(items: Map<string, QueueItem>): Record<string, QueueItem> {
  const snapshot: Record<string, QueueItem> = {};
  for (const [key, item] of items.entries()) {
    snapshot[key] = { ...item };
  }
  return snapshot;
}

function adaptSourceForModality(
  source: WizardSource,
  dataType: string,
  isTemporal: boolean,
): WizardSource {
  if (source.mode !== "source") return source;
  if (!isSourceMountSupported(dataType, isTemporal)) {
    return createSourceForMode("files", dataType);
  }
  const fresh = createInitialSourceDraft(toSourceDatasetType(dataType));
  return {
    mode: "source",
    draft: {
      ...fresh,
      locationId: source.draft.locationId,
      relativePath: source.draft.relativePath,
      nodeId: source.draft.nodeId,
      ownershipMode: source.draft.ownershipMode,
      recursive: source.draft.recursive,
      enablePeriodicSyncAfterConfirm: source.draft.enablePeriodicSyncAfterConfirm,
    },
  };
}

export function importDatasetWizardReducer(state: WizardState, action: WizardAction): WizardState {
  switch (action.type) {
    case "RESET":
      return createInitialWizardState(action.initialDataset);

    case "SET_MODE": {
      if (state.step !== 2 || state.submitting) return state;
      if (
        action.mode === "source" &&
        !isSourceMountSupported(state.metadata.dataType, state.metadata.isTemporal)
      ) {
        return state;
      }
      if (state.source.mode === action.mode) return state;
      return {
        ...state,
        source: createSourceForMode(action.mode, state.metadata.dataType),
      };
    }

    case "ADD_FILES": {
      if (state.step !== 2 || state.source.mode !== "files" || state.submitting) return state;
      const valid = action.incoming.filter((f) => f.size > 0);
      if (valid.length === 0) return state;
      const seen = new Set(state.source.files.map((f) => `${f.name}::${f.size}`));
      const merged = [...state.source.files];
      for (const file of valid) {
        const key = `${file.name}::${file.size}`;
        if (!seen.has(key)) {
          seen.add(key);
          merged.push(file);
        }
      }
      return {
        ...state,
        source: { mode: "files", files: merged },
      };
    }

    case "REMOVE_FILE": {
      if (state.step !== 2 || state.source.mode !== "files" || state.submitting) return state;
      return {
        ...state,
        source: {
          mode: "files",
          files: state.source.files.filter((_, i) => i !== action.index),
        },
      };
    }

    case "SET_ZIP_FILE": {
      if (state.step !== 2 || state.source.mode !== "zip" || state.submitting) return state;
      return {
        ...state,
        source: { mode: "zip", zipFile: action.file },
      };
    }

    case "SET_SOURCE_DRAFT": {
      if (state.step !== 2 || state.source.mode !== "source" || state.submitting) return state;
      return {
        ...state,
        source: { mode: "source", draft: action.draft },
      };
    }

    case "SET_NAME": {
      if (state.step !== 1 || state.appendMode || state.submitting || state.created !== null) {
        return state;
      }
      return {
        ...state,
        metadata: { ...state.metadata, name: action.name, nameTouched: true },
      };
    }

    case "SET_DESCRIPTION": {
      if (state.step !== 1 || state.appendMode || state.submitting || state.created !== null) {
        return state;
      }
      return {
        ...state,
        metadata: { ...state.metadata, description: action.description },
      };
    }

    case "SET_DATA_TYPE": {
      if (state.step !== 1 || state.appendMode || state.submitting || state.created !== null) {
        return state;
      }
      return {
        ...state,
        metadata: { ...state.metadata, dataType: action.dataType, isTemporal: false },
        source: adaptSourceForModality(state.source, action.dataType, false),
      };
    }

    case "SET_AXIS_CONVENTION": {
      if (state.step !== 1 || state.appendMode || state.submitting || state.created !== null) {
        return state;
      }
      return {
        ...state,
        metadata: { ...state.metadata, axisConvention: action.axisConvention },
      };
    }

    case "SET_IS_TEMPORAL": {
      if (state.step !== 1 || state.appendMode || state.submitting || state.created !== null) {
        return state;
      }
      return {
        ...state,
        metadata: { ...state.metadata, isTemporal: action.isTemporal },
        source: adaptSourceForModality(state.source, state.metadata.dataType, action.isTemporal),
      };
    }

    case "GO_TO_STEP_2": {
      if (
        state.step !== 1 ||
        state.submitting ||
        !isMetadataValid(state.metadata, state.appendMode)
      ) {
        return state;
      }
      return {
        step: 2,
        appendMode: state.appendMode,
        source: adaptSourceForModality(
          state.source,
          state.metadata.dataType,
          state.metadata.isTemporal,
        ),
        metadata: state.metadata,
        created: state.created,
        submitting: false,
      };
    }

    case "GO_TO_STEP_1": {
      if (state.step !== 2 || state.appendMode || state.submitting || state.created !== null) {
        return state;
      }
      return {
        step: 1,
        appendMode: false,
        source: state.source,
        metadata: state.metadata,
        created: state.created,
        submitting: false,
      };
    }

    case "SET_SUBMITTING": {
      if (state.step === 3) return state;
      return { ...state, submitting: action.submitting };
    }

    case "SET_CREATED": {
      return { ...state, created: action.dataset };
    }

    case "BEGIN_FILES_UPLOAD": {
      if (state.step !== 2) return state;
      if (state.source.mode !== "files" || state.source.files.length === 0) return state;
      return {
        step: 3,
        mode: "files",
        appendMode: state.appendMode,
        files: state.source.files,
        items: action.items,
        running: true,
        aborted: false,
        created: state.created,
        metadata: state.metadata,
      };
    }

    case "SYNC_FILES_PROGRESS": {
      if (state.step !== 3 || state.mode !== "files") return state;
      return {
        ...state,
        items: action.items,
      };
    }

    case "FINISH_FILES_UPLOAD": {
      if (state.step !== 3 || state.mode !== "files") return state;
      return {
        ...state,
        items: action.items,
        running: false,
        aborted: action.aborted,
      };
    }

    case "BEGIN_ZIP_UPLOAD": {
      if (state.step === 3) {
        if (state.mode !== "zip" || state.running) return state;
        return {
          ...state,
          progress: 0,
          running: true,
          aborted: false,
          result: null,
          error: null,
        };
      }
      if (state.step !== 2 || state.source.mode !== "zip" || !state.source.zipFile) return state;
      return {
        step: 3,
        mode: "zip",
        appendMode: state.appendMode,
        zipFile: state.source.zipFile,
        progress: 0,
        running: true,
        aborted: false,
        result: null,
        error: null,
        created: state.created,
        metadata: state.metadata,
      };
    }

    case "ZIP_PROGRESS": {
      if (state.step !== 3 || state.mode !== "zip" || !state.running) return state;
      return {
        ...state,
        progress: action.progress,
      };
    }

    case "ZIP_SUCCEEDED": {
      if (state.step !== 3 || state.mode !== "zip") return state;
      return {
        ...state,
        result: action.result,
        error: null,
        running: false,
        aborted: false,
      };
    }

    case "ZIP_FAILED": {
      if (state.step !== 3 || state.mode !== "zip") return state;
      return {
        ...state,
        error: action.error,
        running: false,
        aborted: action.aborted,
      };
    }

    case "BEGIN_MOUNT_SOURCE": {
      if (state.step === 3) {
        if (state.mode !== "source" || state.stage !== "error") return state;
        return {
          ...state,
          stage: state.sourceId ? "starting_scan" : "probing",
          error: null,
        };
      }
      if (
        state.step !== 2 ||
        state.source.mode !== "source" ||
        !state.source.draft.locationId ||
        !state.source.draft.nodeId
      ) {
        return state;
      }
      return {
        step: 3,
        mode: "source",
        appendMode: state.appendMode,
        draft: state.source.draft,
        sourceId: null,
        scanId: null,
        autoPreflightScanId: null,
        stage: "probing",
        error: null,
        created: state.created,
        metadata: state.metadata,
      };
    }

    case "MOUNT_SOURCE_STAGE": {
      if (state.step !== 3 || state.mode !== "source") return state;
      return {
        ...state,
        stage: action.stage,
        error: null,
      };
    }

    case "MOUNT_SOURCE_CREATED": {
      if (state.step !== 3 || state.mode !== "source") return state;
      return {
        ...state,
        sourceId: action.sourceId,
      };
    }

    case "MOUNT_SOURCE_READY": {
      if (state.step !== 3 || state.mode !== "source") return state;
      return {
        ...state,
        scanId: action.scanId,
        autoPreflightScanId: action.autoPreflightScanId,
        stage: "ready",
        error: null,
      };
    }

    case "MOUNT_SOURCE_FAILED": {
      if (state.step !== 3 || state.mode !== "source") return state;
      return {
        ...state,
        stage: "error",
        error: action.error,
      };
    }

    case "MOUNT_BACK_TO_STEP_2": {
      if (
        state.step !== 3 ||
        state.mode !== "source" ||
        state.stage !== "error" ||
        state.sourceId
      ) {
        return state;
      }
      return {
        step: 2,
        appendMode: state.appendMode,
        source: { mode: "source", draft: state.draft },
        metadata: state.metadata,
        created: state.created,
        submitting: false,
      };
    }
  }
}
