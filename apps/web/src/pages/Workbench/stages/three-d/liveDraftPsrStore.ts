import type { Psr } from "./geometry/triview";

export interface LiveDraftPsr {
  readonly id: string;
  readonly psr: Psr;
}

export interface LiveDraftPsrStore {
  get(): LiveDraftPsr | null;
  set(next: LiveDraftPsr | null): void;
  subscribe(listener: () => void): () => void;
}

export function createLiveDraftPsrStore(): LiveDraftPsrStore {
  let current: LiveDraftPsr | null = null;
  const listeners = new Set<() => void>();

  return {
    get() {
      return current;
    },
    set(next) {
      if (current === null && next === null) return;
      current = next;
      for (const listener of listeners) {
        listener();
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
