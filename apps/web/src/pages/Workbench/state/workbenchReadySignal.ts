import { useEffect, useState, useSyncExternalStore } from "react";

let readyTaskId: string | null = null;
let readyGeneration = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function markWorkbenchPrimaryAssetReady(taskId: string | null | undefined): void {
  if (!taskId) return;
  if (readyTaskId === taskId) return;
  readyTaskId = taskId;
  readyGeneration += 1;
  notify();
}

export function resetWorkbenchPrimaryAssetReady(): void {
  if (readyTaskId === null) return;
  readyTaskId = null;
  readyGeneration += 1;
  notify();
}

export function isWorkbenchPrimaryAssetReady(taskId: string | null | undefined): boolean {
  return Boolean(taskId && readyTaskId === taskId);
}

export function useWorkbenchPrimaryReady(taskId: string | null | undefined): boolean {
  const current = useSyncExternalStore(
    subscribe,
    () => readyTaskId,
    () => null,
  );
  return Boolean(taskId && current === taskId);
}

export function useWorkbenchSecondaryReady(
  taskId: string | null | undefined,
  fallbackMs = 1500,
): boolean {
  const primaryReady = useWorkbenchPrimaryReady(taskId);
  const [timedOutFor, setTimedOutFor] = useState<string | null>(null);

  useEffect(() => {
    if (!taskId || primaryReady) return;
    const timer = window.setTimeout(() => {
      setTimedOutFor(taskId);
    }, fallbackMs);
    return () => window.clearTimeout(timer);
  }, [taskId, primaryReady, fallbackMs]);

  return primaryReady || (Boolean(taskId) && timedOutFor === taskId);
}

export function getWorkbenchReadyGeneration(): number {
  return readyGeneration;
}
