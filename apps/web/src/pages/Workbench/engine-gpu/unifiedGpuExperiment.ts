import { useSyncExternalStore } from "react";
import { WORKBENCH_LOCAL_DEFAULTS } from "../state/workbenchLocalDefaults";

export const UNIFIED_WEBGPU_STORAGE_KEY = "aap.experiment.unifiedWebGpuEngine";
export const UNIFIED_WEBGPU_QUERY_PARAM = "unifiedGpu";

const listeners = new Set<() => void>();
let storageListenerBound = false;

function ensureStorageListener(): void {
  if (storageListenerBound || typeof window === "undefined") return;
  storageListenerBound = true;
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key === UNIFIED_WEBGPU_STORAGE_KEY) {
      listeners.forEach((fn) => fn());
    }
  });
}

function parseBooleanToken(raw: string | null): boolean | null {
  if (raw === null) return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "on") return true;
  if (normalized === "0" || normalized === "false" || normalized === "off") return false;
  return null;
}

export function readUnifiedWebGpuExperiment(
  search?: string,
  storage?: Pick<Storage, "getItem"> | null,
): boolean {
  const fallback = WORKBENCH_LOCAL_DEFAULTS["experiment.unifiedWebGpuEngine"];
  const queryString = search ?? (typeof window !== "undefined" ? window.location.search : "");
  if (queryString) {
    try {
      const params = new URLSearchParams(queryString);
      const fromQuery = parseBooleanToken(params.get(UNIFIED_WEBGPU_QUERY_PARAM));
      if (fromQuery !== null) return fromQuery;
    } catch {
      void 0;
    }
  }
  const store =
    storage !== undefined ? storage : typeof window !== "undefined" ? window.localStorage : null;
  if (!store) return fallback;
  try {
    const parsed = parseBooleanToken(store.getItem(UNIFIED_WEBGPU_STORAGE_KEY));
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function writeUnifiedWebGpuExperiment(value: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(UNIFIED_WEBGPU_STORAGE_KEY, value ? "1" : "0");
  } catch {
    void 0;
  }
  listeners.forEach((fn) => fn());
}

function subscribe(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export interface GpuCommittedLabelBadge {
  readonly id: string;
  readonly text: string;
  readonly color: string;
  readonly anchorXNorm: number;
  readonly anchorYNorm: number;
  readonly opacity: number;
}

export interface GpuDeclutteredLabelViewportQuery {
  readonly panX: number;
  readonly panY: number;
  readonly scale: number;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly hoveredId?: string | null;
}

export interface GpuStagePickController {
  readonly backend: "webgpu";
  readonly sceneRevision: number;
  prepareHover(signal: AbortSignal): Promise<void>;
  pickImmediateAtClient(clientX: number, clientY: number, containerRect: DOMRect): string | null;
  probeHoverAtClient(
    clientX: number,
    clientY: number,
    containerRect: DOMRect,
  ): Promise<string | null>;
  getDeclutteredLabels(query: GpuDeclutteredLabelViewportQuery): readonly GpuCommittedLabelBadge[];
}

export function useUnifiedWebGpuExperiment(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => readUnifiedWebGpuExperiment(),
    () => WORKBENCH_LOCAL_DEFAULTS["experiment.unifiedWebGpuEngine"],
  );
}
