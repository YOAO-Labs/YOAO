import {
  RasterResourceCoordinator,
  type RasterResourceCategory,
  type RasterResourceDeviceBudget,
  type RasterResourceEvictor,
  type RasterResourcePressureReason,
  type RasterResourcePriority,
  type RasterResourceReservation,
} from "./rasterResourceCoordinator";

export interface ExternalMediaCacheHandle {
  syncBytes(bytes: number): void;
  dispose(): void;
}

export interface ExternalMediaCacheOptions {
  owner: string;
  category: RasterResourceCategory;
  priority: RasterResourcePriority;
  evictableBytes: () => number;
  evict: (targetBytes: number, reason: RasterResourcePressureReason) => Promise<number> | number;
  pausePrefetch?: (reason: RasterResourcePressureReason) => void;
  resumePrefetch?: (generation: number) => void;
}

let sharedCoordinator: RasterResourceCoordinator | null = null;
let lifecycleBound = false;

function readDeviceMemory(): number | null {
  if (typeof navigator === "undefined") return null;
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  return typeof mem === "number" && Number.isFinite(mem) ? mem : null;
}

function bindLifecycle(coordinator: RasterResourceCoordinator): void {
  if (lifecycleBound || typeof document === "undefined" || typeof window === "undefined") return;
  lifecycleBound = true;
  const onVisibility = () => {
    coordinator.setVisible(document.visibilityState !== "hidden");
  };
  const onPageHide = (event: PageTransitionEvent) => {
    if (event.persisted) coordinator.handlePageHide(true);
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) coordinator.handlePageShow(true);
  };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);
}

export function createWorkbenchMediaBudget(options?: {
  budget?: RasterResourceDeviceBudget;
  deviceMemory?: number | null;
}): RasterResourceCoordinator {
  return new RasterResourceCoordinator({
    budget: options?.budget,
    deviceMemory: options?.deviceMemory ?? readDeviceMemory(),
  });
}

export function getWorkbenchMediaBudget(): RasterResourceCoordinator {
  if (!sharedCoordinator) {
    sharedCoordinator = createWorkbenchMediaBudget();
    bindLifecycle(sharedCoordinator);
  }
  return sharedCoordinator;
}

export function resetWorkbenchMediaBudgetForTests(): void {
  sharedCoordinator?.dispose();
  sharedCoordinator = null;
  lifecycleBound = false;
}

export function registerExternalMediaCache(
  coordinator: RasterResourceCoordinator,
  options: ExternalMediaCacheOptions,
): ExternalMediaCacheHandle {
  let reservation: RasterResourceReservation | null = null;
  let disposed = false;

  const evictor: RasterResourceEvictor = {
    owner: options.owner,
    evictableBytes: options.evictableBytes,
    evict: options.evict,
    pausePrefetch: options.pausePrefetch,
    resumePrefetch: options.resumePrefetch,
  };
  const unregister = coordinator.registerEvictor(evictor);

  const syncBytes = (rawBytes: number) => {
    if (disposed) return;
    const clamped = Math.max(0, Math.min(Math.floor(rawBytes), coordinator.hardBudgetBytes));
    if (clamped <= 0) {
      reservation?.release();
      reservation = null;
      return;
    }
    if (reservation && reservation.state === "committed") {
      if (reservation.bytes === clamped) return;
      if (reservation.update({ bytes: clamped })) return;
      reservation.release();
      reservation = null;
    }
    const next = coordinator.tryReserve({
      owner: options.owner,
      category: options.category,
      priority: options.priority,
      bytes: clamped,
      reconstructible: true,
      pinned: false,
    });
    if (next && next.commit(clamped)) {
      reservation = next;
    } else {
      next?.release();
    }
  };

  return {
    syncBytes,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      reservation?.release();
      reservation = null;
      unregister();
    },
  };
}
