import { useSyncExternalStore } from "react";

interface LiveSceneFrame {
  sceneId: string;
  frame: number;
}

let current: LiveSceneFrame | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function publishLiveSceneFrame(sceneId: string | null, frame: number | null): void {
  if (!sceneId || frame == null) {
    if (current === null) return;
    current = null;
    notify();
    return;
  }
  if (current && current.sceneId === sceneId && current.frame === frame) return;
  current = { sceneId, frame };
  notify();
}

export function clearLiveSceneFrame(): void {
  if (current === null) return;
  current = null;
  notify();
}

export function useLiveSceneFrame(sceneId: string | null): number | null {
  return useSyncExternalStore(
    subscribe,
    () => (current && sceneId && current.sceneId === sceneId ? current.frame : null),
    () => null,
  );
}
