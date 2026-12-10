import { useSyncExternalStore } from "react";

let visibleIds: ReadonlySet<string> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setsEqual(a: ReadonlySet<string> | null, b: ReadonlySet<string> | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

export function publishViewportVisibleIds(next: ReadonlySet<string> | null): void {
  if (setsEqual(visibleIds, next)) return;
  visibleIds = next;
  notify();
}

export function clearViewportVisibleIds(): void {
  if (visibleIds === null) return;
  visibleIds = null;
  notify();
}

export function useViewportVisibleIds(): ReadonlySet<string> | null {
  return useSyncExternalStore(
    subscribe,
    () => visibleIds,
    () => null,
  );
}
