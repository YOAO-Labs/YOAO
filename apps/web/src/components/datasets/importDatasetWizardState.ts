import type { DatasetResponse } from "@/api/datasets";
import type { LidarAxisConvention } from "@/pages/Workbench/stages/three-d/geometry/axisConvention";
import type { QueueItem } from "@/utils/uploadQueue";
import type { ImportTextDraft } from "./storageNavigation";

export type Step = 1 | 2 | 3;
export type UploadMode = "files" | "zip" | "connection";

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

export type WizardSource =
  | { mode: "files"; files: File[] }
  | { mode: "zip"; zipFile: File | null }
  | {
      mode: "connection";
      connectionId: string;
      sourcePath: string;
      recursive: boolean;
      includeGlobs: string;
    };

export type ConnectionSource = Extract<WizardSource, { mode: "connection" }>;

export type WizardState =
  | {
      step: 1;
      source: WizardSource;
      metadata: DatasetMetadata;
      created: DatasetResponse | null;
      submitting: boolean;
    }
  | {
      step: 2;
      source: WizardSource;
      metadata: DatasetMetadata;
      created: DatasetResponse | null;
      submitting: boolean;
    }
  | {
      step: 3;
      mode: "files";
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
      mode: "connection";
      source: ConnectionSource;
      jobId: string | null;
      submitError: string | null;
      retryable: boolean;
      running: boolean;
      created: DatasetResponse | null;
      metadata: DatasetMetadata;
    };

export type WizardAction =
  | { type: "RESET" }
  | { type: "APPLY_DRAFT"; draft: ImportTextDraft }
  | { type: "SET_MODE"; mode: UploadMode }
  | { type: "ADD_FILES"; incoming: File[] }
  | { type: "REMOVE_FILE"; index: number }
  | { type: "SET_ZIP_FILE"; file: File | null }
  | { type: "SET_CONNECTION_ID"; connectionId: string }
  | { type: "SET_SOURCE_PATH"; sourcePath: string; autoFillName: boolean }
  | { type: "SET_RECURSIVE"; recursive: boolean }
  | { type: "SET_INCLUDE_GLOBS"; includeGlobs: string }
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
  | { type: "BEGIN_CONNECTION_IMPORT" }
  | { type: "CONNECTION_JOB_CREATED"; jobId: string }
  | { type: "CONNECTION_SUBMIT_FAILED"; error: string; retryable: boolean }
  | { type: "CONNECTION_SETTLED" };

export function lastPathSegment(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? "";
}

export function createInitialMetadata(): DatasetMetadata {
  return {
    name: "",
    nameTouched: false,
    description: "",
    dataType: "image",
    axisConvention: "iso_8855",
    isTemporal: false,
  };
}

export function createSourceForMode(mode: UploadMode): WizardSource {
  if (mode === "files") return { mode: "files", files: [] };
  if (mode === "zip") return { mode: "zip", zipFile: null };
  return {
    mode: "connection",
    connectionId: "",
    sourcePath: "",
    recursive: true,
    includeGlobs: "",
  };
}

export function createInitialWizardState(): WizardState {
  return {
    step: 1,
    source: createSourceForMode("files"),
    metadata: createInitialMetadata(),
    created: null,
    submitting: false,
  };
}

export function isSourceReady(source: WizardSource): boolean {
  if (source.mode === "files") return source.files.length > 0;
  if (source.mode === "zip") return source.zipFile !== null;
  return Boolean(source.connectionId);
}

export function snapshotQueueItems(items: Map<string, QueueItem>): Record<string, QueueItem> {
  const snapshot: Record<string, QueueItem> = {};
  for (const [key, item] of items.entries()) {
    snapshot[key] = { ...item };
  }
  return snapshot;
}

export function importDatasetWizardReducer(state: WizardState, action: WizardAction): WizardState {
  switch (action.type) {
    case "RESET":
      return createInitialWizardState();

    case "APPLY_DRAFT": {
      if (state.step === 3) return state;
      const { draft } = action;
      const source: WizardSource =
        draft.mode === "connection"
          ? {
              mode: "connection",
              connectionId: draft.connectionId,
              sourcePath: draft.sourcePath,
              recursive: draft.recursive,
              includeGlobs: draft.includeGlobs,
            }
          : createSourceForMode(draft.mode);
      return {
        ...state,
        source,
        metadata: {
          name: draft.name,
          nameTouched: draft.nameTouched,
          description: draft.description,
          dataType: draft.dataType,
          axisConvention: draft.axisConvention as LidarAxisConvention,
          isTemporal: draft.isTemporal,
        },
      };
    }

    case "SET_MODE": {
      if (state.step !== 1 || state.submitting) return state;
      if (state.source.mode === action.mode) return state;
      return {
        ...state,
        source: createSourceForMode(action.mode),
      };
    }

    case "ADD_FILES": {
      if (state.step !== 1 || state.source.mode !== "files" || state.submitting) return state;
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
      if (state.step !== 1 || state.source.mode !== "files" || state.submitting) return state;
      return {
        ...state,
        source: {
          mode: "files",
          files: state.source.files.filter((_, i) => i !== action.index),
        },
      };
    }

    case "SET_ZIP_FILE": {
      if (state.step !== 1 || state.source.mode !== "zip" || state.submitting) return state;
      return {
        ...state,
        source: { mode: "zip", zipFile: action.file },
      };
    }

    case "SET_CONNECTION_ID": {
      if (state.step !== 1 || state.source.mode !== "connection" || state.submitting) return state;
      return {
        ...state,
        source: { ...state.source, connectionId: action.connectionId },
      };
    }

    case "SET_SOURCE_PATH": {
      if (state.step !== 1 || state.source.mode !== "connection" || state.submitting) return state;
      const seg = lastPathSegment(action.sourcePath);
      const nextMetadata =
        action.autoFillName && !state.metadata.nameTouched && seg
          ? { ...state.metadata, name: seg }
          : state.metadata;
      return {
        ...state,
        source: { ...state.source, sourcePath: action.sourcePath },
        metadata: nextMetadata,
      };
    }

    case "SET_RECURSIVE": {
      if (state.step !== 1 || state.source.mode !== "connection" || state.submitting) return state;
      return {
        ...state,
        source: { ...state.source, recursive: action.recursive },
      };
    }

    case "SET_INCLUDE_GLOBS": {
      if (state.step !== 1 || state.source.mode !== "connection" || state.submitting) return state;
      return {
        ...state,
        source: { ...state.source, includeGlobs: action.includeGlobs },
      };
    }

    case "SET_NAME": {
      if (state.step === 3 || state.submitting) return state;
      return {
        ...state,
        metadata: { ...state.metadata, name: action.name, nameTouched: true },
      };
    }

    case "SET_DESCRIPTION": {
      if (state.step === 3 || state.submitting) return state;
      return {
        ...state,
        metadata: { ...state.metadata, description: action.description },
      };
    }

    case "SET_DATA_TYPE": {
      if (state.step === 3 || state.submitting) return state;
      return {
        ...state,
        metadata: { ...state.metadata, dataType: action.dataType, isTemporal: false },
      };
    }

    case "SET_AXIS_CONVENTION": {
      if (state.step === 3 || state.submitting) return state;
      return {
        ...state,
        metadata: { ...state.metadata, axisConvention: action.axisConvention },
      };
    }

    case "SET_IS_TEMPORAL": {
      if (state.step === 3 || state.submitting) return state;
      return {
        ...state,
        metadata: { ...state.metadata, isTemporal: action.isTemporal },
      };
    }

    case "GO_TO_STEP_2": {
      if (state.step !== 1 || state.submitting || !isSourceReady(state.source)) return state;
      return {
        step: 2,
        source: state.source,
        metadata: state.metadata,
        created: state.created,
        submitting: false,
      };
    }

    case "GO_TO_STEP_1": {
      if (state.step !== 2 || state.submitting) return state;
      return {
        step: 1,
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
      if (state.step === 3) return state;
      if (state.source.mode !== "files" || state.source.files.length === 0) return state;
      return {
        step: 3,
        mode: "files",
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
      if (state.source.mode !== "zip" || !state.source.zipFile) return state;
      return {
        step: 3,
        mode: "zip",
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

    case "BEGIN_CONNECTION_IMPORT": {
      if (state.step === 3) {
        if (state.mode !== "connection" || state.running) return state;
        return {
          ...state,
          jobId: null,
          submitError: null,
          retryable: false,
          running: true,
        };
      }
      if (state.source.mode !== "connection" || !state.source.connectionId) return state;
      return {
        step: 3,
        mode: "connection",
        source: state.source,
        jobId: null,
        submitError: null,
        retryable: false,
        running: true,
        created: state.created,
        metadata: state.metadata,
      };
    }

    case "CONNECTION_JOB_CREATED": {
      if (state.step !== 3 || state.mode !== "connection") return state;
      return {
        ...state,
        jobId: action.jobId,
        submitError: null,
        retryable: false,
      };
    }

    case "CONNECTION_SUBMIT_FAILED": {
      if (state.step !== 3 || state.mode !== "connection") return state;
      return {
        ...state,
        submitError: action.error,
        retryable: action.retryable,
        running: false,
      };
    }

    case "CONNECTION_SETTLED": {
      if (state.step !== 3 || state.mode !== "connection") return state;
      return {
        ...state,
        running: false,
      };
    }
  }
}
