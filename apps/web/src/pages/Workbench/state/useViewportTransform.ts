import { createStore, type StoreApi } from "zustand";
import type { Viewport } from "../stage/shared/useViewportTransform";

export * from "../stage/shared/useViewportTransform";

export type ImageViewportStore = StoreApi<Viewport>;

export function createImageViewportStore(): ImageViewportStore {
  return createStore<Viewport>(() => ({ scale: 1, tx: 0, ty: 0 }));
}
