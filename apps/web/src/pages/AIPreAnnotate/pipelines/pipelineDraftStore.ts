import { useEffect, useState } from "react";

import type { ProjectPipelineScope } from "@/api/projectPipelines";
import type { PipelineStagePayload } from "@/hooks/usePreannotation";
import { ROOT_SID, SOURCE_SID, type StageEntry } from "../utils/pipelineGraph";

const DRAFT_STORAGE_PREFIX = "yoao:pipeline-draft:v1:";
const DRAFT_EVENT = "yoao:pipeline-drafts-changed";

export interface PipelineDraftRecord {
  version: 1;
  updatedAt: number;
  baseUpdatedAt: string | null;
  name: string;
  scope: ProjectPipelineScope;
  setAsDefaultOnCreate?: boolean;
  srcDataType?: "image" | "video";
  srcExecUnit?: "video" | "frame";
  selectedBackendId?: string | null;
  selectedSid: string;
  graph: StageEntry[];
  sourceSeed: PipelineStagePayload | null;
  downstreamSeeds: Record<string, PipelineStagePayload | null>;
}

export type PipelineDraftInput = Omit<PipelineDraftRecord, "version" | "updatedAt">;

export function globalCreateDraftKey(fromId?: string | null): string {
  return fromId ? `global:create:from:${fromId}` : "global:create";
}

export function globalEditDraftKey(pipelineId: string): string {
  return `global:edit:${pipelineId}`;
}

export function projectCreateDraftKey(projectId: string, fromId?: string | null): string {
  return fromId ? `project:${projectId}:create:from:${fromId}` : `project:${projectId}:create`;
}

export function projectEditDraftKey(projectId: string, pipelineId: string): string {
  return `project:${projectId}:edit:${pipelineId}`;
}

function getStorage(): Storage | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function emitDraftsChanged() {
  try {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(DRAFT_EVENT));
    }
  } catch {
    return;
  }
}

function isValidGraph(value: unknown): value is StageEntry[] {
  if (!Array.isArray(value) || value.length < 2) return false;
  const hasRoot = value.some(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      (entry as StageEntry).sid === ROOT_SID &&
      (entry as StageEntry).parentSid === null,
  );
  const hasSource = value.some(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      (entry as StageEntry).sid === SOURCE_SID &&
      (entry as StageEntry).parentSid === ROOT_SID,
  );
  return (
    hasRoot &&
    hasSource &&
    value.every(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        typeof (entry as StageEntry).sid === "string" &&
        ((entry as StageEntry).parentSid === null ||
          typeof (entry as StageEntry).parentSid === "string"),
    )
  );
}

export function readPipelineDraft(key: string): PipelineDraftRecord | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(`${DRAFT_STORAGE_PREFIX}${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PipelineDraftRecord>;
    if (
      !parsed ||
      parsed.version !== 1 ||
      typeof parsed.updatedAt !== "number" ||
      typeof parsed.name !== "string" ||
      !isValidGraph(parsed.graph) ||
      typeof parsed.downstreamSeeds !== "object" ||
      parsed.downstreamSeeds === null
    ) {
      storage.removeItem(`${DRAFT_STORAGE_PREFIX}${key}`);
      return null;
    }
    return {
      version: 1,
      updatedAt: parsed.updatedAt,
      baseUpdatedAt: typeof parsed.baseUpdatedAt === "string" ? parsed.baseUpdatedAt : null,
      name: parsed.name,
      scope:
        parsed.scope === "private" || parsed.scope === "organization" || parsed.scope === "public"
          ? parsed.scope
          : "private",
      setAsDefaultOnCreate:
        typeof parsed.setAsDefaultOnCreate === "boolean" ? parsed.setAsDefaultOnCreate : undefined,
      srcDataType:
        parsed.srcDataType === "video" || parsed.srcDataType === "image"
          ? parsed.srcDataType
          : undefined,
      srcExecUnit:
        parsed.srcExecUnit === "frame" || parsed.srcExecUnit === "video"
          ? parsed.srcExecUnit
          : undefined,
      selectedBackendId:
        typeof parsed.selectedBackendId === "string" ? parsed.selectedBackendId : null,
      selectedSid: typeof parsed.selectedSid === "string" ? parsed.selectedSid : SOURCE_SID,
      graph: parsed.graph,
      sourceSeed:
        parsed.sourceSeed && typeof parsed.sourceSeed === "object" ? parsed.sourceSeed : null,
      downstreamSeeds: parsed.downstreamSeeds as Record<string, PipelineStagePayload | null>,
    };
  } catch {
    return null;
  }
}

export function writePipelineDraft(key: string, input: PipelineDraftInput): PipelineDraftRecord {
  const record: PipelineDraftRecord = {
    ...input,
    version: 1,
    updatedAt: Date.now(),
  };
  const storage = getStorage();
  if (storage) {
    try {
      storage.setItem(`${DRAFT_STORAGE_PREFIX}${key}`, JSON.stringify(record));
      emitDraftsChanged();
    } catch {
      return record;
    }
  }
  return record;
}

export function clearPipelineDraft(key: string): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    if (storage.getItem(`${DRAFT_STORAGE_PREFIX}${key}`) !== null) {
      storage.removeItem(`${DRAFT_STORAGE_PREFIX}${key}`);
      emitDraftsChanged();
    }
  } catch {
    return;
  }
}

export function hasPipelineDraft(key: string): boolean {
  return readPipelineDraft(key) !== null;
}

export function usePipelineDraftVersion(): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const bump = () => setVersion((n) => n + 1);
    const onStorage = (e: StorageEvent) => {
      if (!e.key || e.key.startsWith(DRAFT_STORAGE_PREFIX)) bump();
    };
    window.addEventListener(DRAFT_EVENT, bump);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(DRAFT_EVENT, bump);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  return version;
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sourceStageSig(payload: PipelineStagePayload): string {
  return stableJson({
    ml_backend_id: payload.ml_backend_id,
    model_id: payload.model_id ?? null,
    task: payload.task ?? null,
    model_variants: payload.model_variants ?? {},
    class_filter: payload.class_filter ?? [],
  });
}

export function downstreamStageSig(payload: PipelineStagePayload): string {
  return stableJson({
    ml_backend_id: payload.ml_backend_id,
    model_id: payload.model_id ?? null,
    task: payload.task ?? null,
    model_variants: payload.model_variants ?? {},
    parent_class_filter: payload.parent_class_filter ?? [],
    roi: payload.roi ?? null,
    write: payload.write ?? null,
    label: payload.label ?? "",
    on_failure: payload.on_failure ?? "keep_parent",
  });
}
