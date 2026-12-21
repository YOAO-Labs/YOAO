import type { TaskPointCloudManifestResponse } from "@/api/generated";
import {
  buildAuthorizedCacheKey,
  executeAssetRead,
  fetchAssetBlobWithTransport,
  isAssetAuthorizationCurrent,
  performAuthorizedTransportFetch,
  readAssetBlobBytes,
  registerAssetCacheInvalidator,
  resolveAssetTransport,
  validateControlledLodResourceUrl,
  validateTaskLodManifestUrl,
  withAuthorizedTransportFetch,
  type AssetAuthorizationPrincipal,
} from "@/api/assetTransport";
import {
  captureOriginalOwner,
  isOriginalDownloadPath,
  isOriginalOwnerCurrent,
  originalOwnerKey,
  promoteOriginalRead,
  readOriginalBytes,
  reprioritizeOriginalRead,
  resolveCurrentAssetPrincipal,
  type OriginalOwner,
} from "@/api/originals";
import { authSessionToken, useAuthStore } from "@/stores/authStore";
import { createOriginalImageAddress, typedOriginalImageBlob } from "@/utils/originalImageDisplay";
import {
  parseContentAddressedQuery,
  readVerifiedParsedPointCloud,
  writeVerifiedParsedPointCloud,
} from "@/utils/verifiedAssetCache";
import type { SensorCalibration } from "@/types";
import type { LidarAxisConvention } from "./geometry/axisConvention";
import type { GpuDepthRaster } from "./geometry/depthmap";
import {
  decodePointCloudFrameAsync,
  getPointCloudDepthSession,
} from "./geometry/pointCloudComputeSession";
import type { BinPointLayout, PointCloudFormat } from "./geometry/pointcloudDecoders";
import type { DecodedPointCloudFrame } from "./geometry/pointcloudFrame";
import { markPointCloudStage } from "./pointCloudTiming";
import { clearOpfsBinaryCache, readOpfsBinary, writeOpfsBinary } from "@/utils/opfsBinaryCache";
import {
  computePackedOctreeNodeByteLayout,
  octreeNodeOpfsCacheKey,
  parsePointCloudLodManifestV1,
  type AapPointCloudLodManifestV1,
  type AapPointCloudLodNodeV1,
} from "../../engine-gpu/octreeCullCompute";
import {
  getWorkbenchMediaBudget,
  registerExternalMediaCache,
  type ExternalMediaCacheHandle,
} from "../../stage/shared/workbenchMediaBudget";

type Lane = "shared" | "active" | "prefetch";
interface Entry<T> {
  promise: Promise<T>;
  controller: AbortController;
  ready: boolean;
  consumers: number;
  lane: Lane;
  value?: T;
  references: number;
  retired: boolean;
  bytes: number;
}
export const CAMERA_PREVIEW_MAX_WIDTH = 640;
const MAX_FRAME_CACHE_ENTRIES = 64;
const MAX_BLOB_CACHE_ENTRIES = 320;
const MAX_BLOB_CACHE_BYTES = 128 * 1024 * 1024;
const MAX_ADDRESS_CACHE_ENTRIES = 192;
const MAX_BITMAP_CACHE_ENTRIES = 48;
const MAX_PREVIEW_BITMAP_CACHE_ENTRIES = 240;

export interface DecodedCameraDisplayBitmap {
  bitmap: ImageBitmap;
  naturalWidth: number;
  naturalHeight: number;
}

interface ReadyCameraImageAddress {
  url: string;
  width: number;
  height: number;
  release(): void;
}
interface OwnerCache {
  key: string;
  owner: OriginalOwner | null;
  principal: AssetAuthorizationPrincipal;
  retired: boolean;
  buffers: Map<string, Entry<ArrayBuffer>>;
  frames: Map<string, Entry<DecodedPointCloudFrame>>;
  blobs: Map<string, Entry<Blob>>;
  addresses: Map<string, Entry<ReadyCameraImageAddress>>;
  bitmaps: Map<string, Entry<ImageBitmap>>;
  previewBitmaps: Map<string, Entry<DecodedCameraDisplayBitmap>>;
  depths: Map<string, Entry<GpuDepthRaster[]>>;
  octreeNodes: Map<string, Entry<Uint8Array>>;
  active: AbortController | null;
  prefetch: AbortController | null;
  windowKeys: Set<string>;
  recentWindowKeys: Set<string>;
  windowJobs: Map<string, AbortController>;
}
let current: OwnerCache | null = null;
let budgetHandle: ExternalMediaCacheHandle | null = null;

function sumCacheBytes(state: OwnerCache): number {
  let total = 0;
  for (const entry of state.frames.values()) {
    if (entry.ready) total += entry.bytes;
  }
  for (const entry of state.buffers.values()) {
    if (entry.ready) total += entry.bytes;
  }
  for (const entry of state.bitmaps.values()) {
    if (entry.ready) total += entry.bytes;
  }
  for (const entry of state.previewBitmaps.values()) {
    if (entry.ready) total += entry.bytes;
  }
  for (const entry of state.octreeNodes.values()) {
    if (entry.ready) total += entry.bytes;
  }
  return total;
}

function evictIdleFromMap<T>(
  cache: Map<string, Entry<T>>,
  targetBytes: number,
  protectedKeys?: ReadonlySet<string>,
  dispose?: (entry: Entry<T>) => void,
): number {
  let freed = 0;
  for (const [key, entry] of cache) {
    if (freed >= targetBytes) break;
    if (!entry.ready || entry.consumers || entry.references || protectedKeys?.has(key)) continue;
    cache.delete(key);
    entry.retired = true;
    freed += entry.bytes;
    dispose?.(entry);
  }
  return freed;
}

function syncPointCloudBudget(state: OwnerCache | null): void {
  if (!state || state.retired) {
    budgetHandle?.syncBytes(0);
    return;
  }
  if (!budgetHandle) {
    budgetHandle = registerExternalMediaCache(getWorkbenchMediaBudget(), {
      owner: "pointcloud-asset-cache",
      category: "pointcloud-geometry",
      priority: 3,
      evictableBytes: () => (current && !current.retired ? sumCacheBytes(current) : 0),
      evict: (targetBytes) => {
        if (!current || current.retired) return 0;
        let freed = 0;
        freed += evictIdleFromMap(
          current.frames,
          Math.max(0, targetBytes - freed),
          current.windowKeys,
        );
        freed += evictIdleFromMap(
          current.buffers,
          Math.max(0, targetBytes - freed),
          current.windowKeys,
        );
        freed += evictIdleFromMap(
          current.bitmaps,
          Math.max(0, targetBytes - freed),
          current.windowKeys,
          (entry) => {
            if (entry.value && entry.references === 0) {
              entry.value.close();
              entry.value = undefined;
            }
          },
        );
        freed += evictIdleFromMap(
          current.previewBitmaps,
          Math.max(0, targetBytes - freed),
          current.windowKeys,
          (entry) => {
            if (entry.value && entry.references === 0) {
              entry.value.bitmap.close();
              entry.value = undefined;
            }
          },
        );
        freed += evictIdleFromMap(
          current.octreeNodes,
          Math.max(0, targetBytes - freed),
          current.windowKeys,
        );
        syncPointCloudBudget(current);
        return freed;
      },
    });
  }
  budgetHandle.syncBytes(sumCacheBytes(state));
}
const abortError = () => new DOMException("Point-cloud asset owner changed", "AbortError");
function check(state: OwnerCache, signal?: AbortSignal) {
  if (
    state.retired ||
    signal?.aborted ||
    state.key !== originalOwnerKey() ||
    (state.owner && !isOriginalOwnerCurrent(state.owner)) ||
    !isAssetAuthorizationCurrent(state.principal)
  )
    throw abortError();
}
function retire(state: OwnerCache) {
  state.retired = true;
  state.active?.abort();
  state.prefetch?.abort();
  for (const controller of state.windowJobs.values()) controller.abort();
  state.windowJobs.clear();
  state.windowKeys.clear();
  state.recentWindowKeys.clear();
  for (const cache of [
    state.buffers,
    state.frames,
    state.blobs,
    state.addresses,
    state.bitmaps,
    state.previewBitmaps,
    state.depths,
    state.octreeNodes,
  ]) {
    for (const entry of cache.values()) {
      entry.retired = true;
      entry.controller.abort();
    }
  }
  for (const entry of state.addresses.values()) {
    if (entry.value) {
      entry.value.release();
      entry.value = undefined;
    }
  }
  for (const entry of state.bitmaps.values()) {
    if (entry.value && entry.references === 0) {
      entry.value.close();
      entry.value = undefined;
    }
  }
  for (const entry of state.previewBitmaps.values()) {
    if (entry.value && entry.references === 0) {
      entry.value.bitmap.close();
      entry.value = undefined;
    }
  }
  state.buffers.clear();
  state.frames.clear();
  state.blobs.clear();
  state.addresses.clear();
  state.bitmaps.clear();
  state.previewBitmaps.clear();
  state.depths.clear();
  state.octreeNodes.clear();
  syncPointCloudBudget(null);
}
function stateForOwner(): OwnerCache {
  const key = originalOwnerKey();
  const owner = captureOriginalOwner();
  const principal = resolveCurrentAssetPrincipal();
  if (
    !current ||
    current.key !== key ||
    !isAssetAuthorizationCurrent(current.principal) ||
    (!current.owner && owner)
  ) {
    if (current) retire(current);
    current = {
      key,
      owner,
      principal,
      retired: false,
      buffers: new Map(),
      frames: new Map(),
      blobs: new Map(),
      addresses: new Map(),
      bitmaps: new Map(),
      previewBitmaps: new Map(),
      depths: new Map(),
      octreeNodes: new Map(),
      active: null,
      prefetch: null,
      windowKeys: new Set(),
      recentWindowKeys: new Set(),
      windowJobs: new Map(),
    };
  }
  return current;
}
const unsubscribe = useAuthStore.subscribe(() => {
  if (current && current.key !== originalOwnerKey()) {
    retire(current);
    current = null;
  }
});
const unsubscribeTransportInvalidator = registerAssetCacheInvalidator((event) => {
  if (current) {
    retire(current);
    current = null;
  }
  if (event.clearCaches) {
    void clearOpfsBinaryCache("pcd-decoded-v1").catch(() => undefined);
  }
});
function touch<T>(cache: Map<string, T>, key: string, value: T) {
  cache.delete(key);
  cache.set(key, value);
}
function trim<T>(
  cache: Map<string, Entry<T>>,
  limit: number,
  dispose?: (entry: Entry<T>) => void,
  protectedKeys?: ReadonlySet<string>,
) {
  for (const [key, entry] of cache) {
    if (cache.size <= limit) break;
    if (!entry.ready || entry.consumers || entry.references || protectedKeys?.has(key)) continue;
    cache.delete(key);
    entry.retired = true;
    dispose?.(entry);
  }
}
function wait<T>(
  state: OwnerCache,
  entry: Entry<T>,
  signal?: AbortSignal,
  lane: Lane = "shared",
): Promise<T> {
  check(state, signal);
  if (lane !== "prefetch") {
    entry.lane = lane;
    promoteOriginalRead(entry.controller.signal);
  }
  entry.consumers++;
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (error: unknown, value?: T) => {
      if (done) return;
      done = true;
      signal?.removeEventListener("abort", onAbort);
      entry.controller.signal.removeEventListener("abort", onAbort);
      entry.consumers--;
      if (!entry.ready && entry.consumers === 0) entry.controller.abort();
      if (error) reject(error);
      else resolve(value!);
    };
    const onAbort = () => finish(abortError());
    signal?.addEventListener("abort", onAbort, { once: true });
    entry.controller.signal.addEventListener("abort", onAbort, { once: true });
    void entry.promise.then(
      (value) => {
        try {
          check(state, signal);
          finish(null, value);
        } catch (error) {
          finish(error);
        }
      },
      (error) => finish(error),
    );
    if (signal?.aborted) onAbort();
  });
}
function request<T>(
  state: OwnerCache,
  cache: Map<string, Entry<T>>,
  key: string,
  limit: number,
  build: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
  lane: Lane = "shared",
  dispose?: (value: T) => void,
): { entry: Entry<T>; promise: Promise<T>; cacheHit: boolean } {
  check(state, signal);
  let entry = cache.get(key);
  const existingLive = !!entry && !entry.controller.signal.aborted;
  const cacheHit = existingLive && entry!.ready;
  if (!existingLive) {
    entry = {
      controller: new AbortController(),
      lane,
      ready: false,
      consumers: 0,
      references: 0,
      retired: false,
      bytes: 0,
      promise: null!,
    };
    const candidate = entry;
    candidate.promise = Promise.resolve()
      .then(() => {
        check(state, candidate.controller.signal);
        return build(candidate.controller.signal);
      })
      .then((value) => {
        try {
          check(state, candidate.controller.signal);
        } catch (error) {
          dispose?.(value);
          throw error;
        }
        candidate.value = value;
        candidate.ready = true;
        trim(
          cache,
          limit,
          (e) => {
            if (e.value) dispose?.(e.value);
          },
          state.windowKeys,
        );
        syncPointCloudBudget(state);
        return value;
      })
      .catch((error) => {
        if (cache.get(key) === candidate) cache.delete(key);
        throw error;
      });
    cache.set(key, candidate);
  } else touch(cache, key, entry!);
  const promise = wait(state, entry!, signal, lane).finally(() => {
    trim(
      cache,
      limit,
      (e) => {
        if (e.value) dispose?.(e.value);
      },
      state.windowKeys,
    );
  });
  return { entry: entry!, promise, cacheHit };
}

async function bytes(
  state: OwnerCache,
  url: string,
  signal: AbortSignal,
  lane: Lane,
  order = 0,
): Promise<Blob> {
  check(state, signal);
  if (isOriginalDownloadPath(url)) {
    if (!state.owner) throw abortError();
    const blob = await readOriginalBytes(url, {
      owner: state.owner,
      signal,
      priority: lane === "prefetch" ? "prefetch" : "active",
      order,
    });
    check(state, signal);
    return blob;
  }
  const transport = resolveAssetTransport(url);
  if (transport.kind === "web") {
    const parsed = new URL(url, window.location.href);
    if (parsed.pathname.startsWith("/api/")) {
      throw new Error("point_cloud_asset_uncontrolled_path");
    }
  }
  const { blob } = await fetchAssetBlobWithTransport(url, {
    principal: state.principal,
    cache: "force-cache",
    credentials: "omit",
    signal,
  });
  check(state, signal);
  return blob;
}
function bufferRequest(
  state: OwnerCache,
  url: string,
  signal?: AbortSignal,
  lane: Lane = "shared",
  order = 0,
) {
  return request(
    state,
    state.buffers,
    url,
    16,
    async (privateSignal) => {
      const blob = await bytes(
        state,
        url,
        privateSignal,
        state.buffers.get(url)?.lane ?? lane,
        order,
      );
      const buffer =
        typeof blob.arrayBuffer === "function"
          ? await blob.arrayBuffer()
          : ((await readAssetBlobBytes(blob)).buffer as ArrayBuffer);
      check(state, privateSignal);
      return buffer;
    },
    signal,
    lane,
  );
}
const MAX_FRAME_CACHE_BYTES = 384 * 1024 * 1024;
const MAX_IDB_PERSIST_FRAME_BYTES = 64 * 1024 * 1024;

function trimByBytes<T>(
  cache: Map<string, Entry<T>>,
  maxBytes: number,
  dispose?: (entry: Entry<T>) => void,
  protectedKeys?: ReadonlySet<string>,
) {
  let totalBytes = 0;
  for (const entry of cache.values()) {
    if (entry.ready) totalBytes += entry.bytes;
  }
  if (totalBytes <= maxBytes) return;
  for (const [key, entry] of cache) {
    if (totalBytes <= maxBytes || cache.size <= 1) break;
    if (!entry.ready || entry.consumers || entry.references || protectedKeys?.has(key)) continue;
    cache.delete(key);
    entry.retired = true;
    totalBytes = Math.max(0, totalBytes - entry.bytes);
    dispose?.(entry);
  }
}

function frameCacheKey(
  url: string,
  convention: LidarAxisConvention,
  threshold: number,
  format?: PointCloudFormat,
  binLayout?: BinPointLayout | null,
): string {
  const fmt = format ?? "pcd";
  const layout = fmt === "bin" ? (binLayout ?? "") : "";
  return `${url}\n${convention}\n${threshold}\n${fmt}\n${layout}`;
}

function frameRequest(
  state: OwnerCache,
  url: string,
  convention: LidarAxisConvention,
  threshold: number,
  signal?: AbortSignal,
  lane: Lane = "shared",
  order = 0,
  format?: PointCloudFormat,
  binLayout?: BinPointLayout | null,
) {
  if (lane !== "prefetch") {
    reprioritizeOriginalRead(url, "active", order);
  }
  const key = frameCacheKey(url, convention, threshold, format, binLayout);
  const useIdbCache = (!format || format === "pcd") && !binLayout;
  return request(
    state,
    state.frames,
    key,
    MAX_FRAME_CACHE_ENTRIES,
    async (privateSignal) => {
      const contentRef =
        useIdbCache && state.owner && isOriginalDownloadPath(url)
          ? parseContentAddressedQuery(url)
          : null;
      if (state.owner && contentRef) {
        const cached = await readVerifiedParsedPointCloud(
          state.owner,
          contentRef.contentId,
          contentRef.sha256,
          convention,
          threshold,
        );
        check(state, privateSignal);
        if (cached) return cached;
      }
      const buffer = await bufferRequest(
        state,
        url,
        privateSignal,
        state.frames.get(key)?.lane ?? lane,
        order,
      ).promise;
      check(state, privateSignal);
      const frame = await decodePointCloudFrameAsync(buffer, convention, threshold, {
        lane: state.frames.get(key)?.lane ?? lane,
        signal: privateSignal,
        format,
        binLayout,
      });
      check(state, privateSignal);
      const frameEntry = state.frames.get(key);
      const frameBytes =
        frame.positions.byteLength +
        frame.heightColors.byteLength +
        (frame.intensities?.byteLength ?? 0) +
        (frame.nativeRgb?.byteLength ?? 0);
      if (frameEntry) frameEntry.bytes = frameBytes;
      const rawBuf = state.buffers.get(url);
      if (rawBuf && rawBuf.ready && rawBuf.consumers === 0 && rawBuf.references === 0) {
        state.buffers.delete(url);
        rawBuf.retired = true;
      }
      trimByBytes(state.frames, MAX_FRAME_CACHE_BYTES, undefined, state.windowKeys);
      if (state.owner && contentRef && frameBytes <= MAX_IDB_PERSIST_FRAME_BYTES) {
        writeVerifiedParsedPointCloud(
          state.owner,
          contentRef.contentId,
          contentRef.sha256,
          convention,
          threshold,
          frame,
        );
      }
      return frame;
    },
    signal,
    lane,
  );
}
export function getDecodedPointCloudFrameSync(
  url: string | null | undefined,
  convention: LidarAxisConvention = "iso_8855",
  threshold = 500_000,
  format?: PointCloudFormat,
  binLayout?: BinPointLayout | null,
): DecodedPointCloudFrame | null {
  if (
    !url ||
    !current ||
    current.retired ||
    current.key !== originalOwnerKey() ||
    !isAssetAuthorizationCurrent(current.principal)
  ) {
    return null;
  }
  if (current.owner && !isOriginalOwnerCurrent(current.owner)) return null;
  const key = frameCacheKey(url, convention, threshold, format, binLayout);
  const entry = current.frames.get(key);
  if (!entry?.ready || !entry.value) return null;
  touch(current.frames, key, entry);
  return entry.value;
}
export function loadDecodedPointCloudFrame(
  url: string,
  convention: LidarAxisConvention,
  threshold: number,
  options: {
    signal?: AbortSignal;
    format?: PointCloudFormat;
    binLayout?: BinPointLayout | null;
  } = {},
): Promise<DecodedPointCloudFrame> {
  return frameRequest(
    stateForOwner(),
    url,
    convention,
    threshold,
    options.signal,
    "shared",
    0,
    options.format,
    options.binLayout,
  ).promise;
}
export async function loadTimedDecodedPointCloudFrame(
  url: string,
  convention: LidarAxisConvention,
  threshold: number,
  options: { format?: PointCloudFormat; binLayout?: BinPointLayout | null } = {},
): Promise<DecodedPointCloudFrame> {
  const state = stateForOwner();
  state.active?.abort();
  const controller = new AbortController();
  state.active = controller;
  const startedAt = performance.now();
  reprioritizeOriginalRead(url, "active", 0);
  const result = frameRequest(
    state,
    url,
    convention,
    threshold,
    controller.signal,
    "active",
    0,
    options.format,
    options.binLayout,
  );
  try {
    const frame = await result.promise;
    check(state, controller.signal);
    markPointCloudStage("pcd-frame-ready", url, startedAt, result.cacheHit);
    return frame;
  } finally {
    if (state.active === controller) state.active = null;
  }
}
export function cancelPointCloudFramePrefetch(): void {
  current?.prefetch?.abort();
  if (current) current.prefetch = null;
}
export function cancelActivePointCloudFrameLoad(): void {
  current?.active?.abort();
  if (current) current.active = null;
}
function blobRequest(
  state: OwnerCache,
  url: string,
  signal?: AbortSignal,
  lane: Lane = "shared",
  order = 10_000,
) {
  return request(
    state,
    state.blobs,
    url,
    MAX_BLOB_CACHE_ENTRIES,
    async (privateSignal) => {
      const blob = await bytes(
        state,
        url,
        privateSignal,
        state.blobs.get(url)?.lane ?? lane,
        order,
      );
      const entry = state.blobs.get(url);
      if (entry) entry.bytes = blob.size;
      trimByBytes(state.blobs, MAX_BLOB_CACHE_BYTES, undefined, state.windowKeys);
      return blob;
    },
    signal,
    lane,
  );
}
async function buildReadyCameraImageAddress(
  state: OwnerCache,
  url: string,
  signal: AbortSignal,
  lane: Lane,
  order = 10_000,
): Promise<ReadyCameraImageAddress> {
  const blob = await blobRequest(state, url, signal, lane, order).promise;
  check(state, signal);
  const address = await createOriginalImageAddress(blob, signal);
  let image: HTMLImageElement | null = null;
  const onAbort = () => {
    if (image) image.src = "";
  };
  try {
    check(state, signal);
    let width = 0;
    let height = 0;
    if (typeof Image !== "undefined") {
      image = new Image();
      image.decoding = "async";
      signal.addEventListener("abort", onAbort, { once: true });
      image.src = address.url;
      if (typeof image.decode === "function") {
        await image.decode().catch(() => undefined);
      }
      width = image.naturalWidth || 0;
      height = image.naturalHeight || 0;
    }
    check(state, signal);
    return {
      url: address.url,
      width,
      height,
      release: address.release,
    };
  } catch (error) {
    address.release();
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
    image = null;
  }
}
export function getReadyCameraImageAddressSync(
  url: string,
): { url: string; width: number; height: number } | null {
  if (
    !current ||
    current.retired ||
    current.key !== originalOwnerKey() ||
    !isAssetAuthorizationCurrent(current.principal)
  ) {
    return null;
  }
  if (current.owner && !isOriginalOwnerCurrent(current.owner)) return null;
  const entry = current.addresses.get(url);
  if (!entry?.ready || !entry.value) return null;
  touch(current.addresses, url, entry);
  return { url: entry.value.url, width: entry.value.width, height: entry.value.height };
}
export async function acquireReadyCameraImageAddress(
  url: string,
  signal?: AbortSignal,
  lane: Lane = "active",
  order = 10_000,
): Promise<{ url: string; width: number; height: number; release(): void }> {
  const state = stateForOwner();
  if (lane !== "prefetch") {
    reprioritizeOriginalRead(url, "active", order);
  }
  const result = request(
    state,
    state.addresses,
    url,
    MAX_ADDRESS_CACHE_ENTRIES,
    (privateSignal) =>
      buildReadyCameraImageAddress(
        state,
        url,
        privateSignal,
        state.addresses.get(url)?.lane ?? lane,
        order,
      ),
    signal,
    lane,
    (addr) => addr.release(),
  );
  const entry = result.entry;
  entry.references++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    entry.references--;
    if (entry.retired && entry.references === 0 && entry.value) {
      entry.value.release();
      entry.value = undefined;
    }
    trim(state.addresses, MAX_ADDRESS_CACHE_ENTRIES, (e) => e.value?.release(), state.windowKeys);
  };
  try {
    const value = await result.promise;
    check(state, signal);
    return { url: value.url, width: value.width, height: value.height, release };
  } catch (error) {
    release();
    throw error;
  }
}
export function prefetchCameraImageAddresses(urls: readonly string[], lane: Lane = "active"): void {
  const state = stateForOwner();
  for (const url of urls) {
    if (!url || !isOriginalDownloadPath(url)) continue;
    const existing = state.addresses.get(url);
    if (existing && !existing.controller.signal.aborted) continue;
    void acquireReadyCameraImageAddress(url, undefined, lane)
      .then((handle) => handle.release())
      .catch(() => undefined);
  }
}
export async function acquireCameraImageAddress(
  url: string,
  signal?: AbortSignal,
  lane: Lane = "active",
) {
  return acquireReadyCameraImageAddress(url, signal, lane);
}
async function decodeBitmap(state: OwnerCache, blob: Blob, signal: AbortSignal) {
  const typed = await typedOriginalImageBlob(blob, signal);
  check(state, signal);
  if (typed.type !== "image/svg+xml") return checkedBitmap(state, typed, signal);

  const address = await createOriginalImageAddress(typed, signal);
  let image: HTMLImageElement | null = null;
  const onAbort = () => {
    if (image) image.src = "";
  };
  try {
    check(state, signal);
    image = new Image();
    image.decoding = "async";
    signal.addEventListener("abort", onAbort, { once: true });
    check(state, signal);
    image.src = address.url;
    await image.decode();
    check(state, signal);
    return await checkedBitmap(state, image, signal);
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (image) image.src = "";
    address.release();
  }
}
async function checkedBitmap(
  state: OwnerCache,
  source: ImageBitmapSource,
  signal: AbortSignal,
  resizeWidth?: number,
) {
  const bitmap =
    resizeWidth && resizeWidth > 0
      ? await createImageBitmap(source, { resizeWidth, resizeQuality: "medium" })
      : await createImageBitmap(source);
  try {
    check(state, signal);
    return bitmap;
  } catch (error) {
    bitmap.close();
    throw error;
  }
}
export interface AcquiredCameraBitmap {
  bitmap: ImageBitmap;
  cacheReady: boolean;
  release(): void;
}
export async function acquireCameraBitmap(
  url: string,
  signal?: AbortSignal,
  lane: Lane = "active",
  order = 10_000,
): Promise<AcquiredCameraBitmap> {
  const state = stateForOwner();
  if (lane !== "prefetch") {
    reprioritizeOriginalRead(url, "active", order);
  }
  const result = request(
    state,
    state.bitmaps,
    url,
    MAX_BITMAP_CACHE_ENTRIES,
    async (privateSignal) => {
      const blob = await blobRequest(
        state,
        url,
        privateSignal,
        state.bitmaps.get(url)?.lane ?? lane,
        order,
      ).promise;
      check(state, privateSignal);
      const bitmap = await decodeBitmap(state, blob, privateSignal);
      const bitmapEntry = state.bitmaps.get(url);
      if (bitmapEntry) bitmapEntry.bytes = bitmap.width * bitmap.height * 4;
      return bitmap;
    },
    signal,
    lane,
    (bitmap) => bitmap.close(),
  );
  const entry = result.entry;
  const cacheReady = result.cacheHit && entry.ready;
  entry.references++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    entry.references--;
    if (entry.retired && entry.references === 0 && entry.value) {
      entry.value.close();
      entry.value = undefined;
    }
    trim(state.bitmaps, MAX_BITMAP_CACHE_ENTRIES, (e) => e.value?.close(), state.windowKeys);
  };
  try {
    const bitmap = await result.promise;
    check(state, signal);
    return { bitmap, cacheReady, release };
  } catch (error) {
    release();
    throw error;
  }
}

function previewBitmapKey(url: string, maxWidth: number): string {
  return `${url}\npreview:${maxWidth}`;
}

export interface AcquiredCameraDisplayBitmap extends DecodedCameraDisplayBitmap {
  cacheReady: boolean;
  release(): void;
}

export function getCameraDisplayBitmapSync(
  url: string,
  options: { maxWidth?: number } = {},
): DecodedCameraDisplayBitmap | null {
  if (
    !url ||
    !current ||
    current.retired ||
    current.key !== originalOwnerKey() ||
    !isAssetAuthorizationCurrent(current.principal)
  ) {
    return null;
  }
  if (current.owner && !isOriginalOwnerCurrent(current.owner)) return null;
  const fullEntry = current.bitmaps.get(url);
  if (fullEntry?.ready && fullEntry.value) {
    touch(current.bitmaps, url, fullEntry);
    return {
      bitmap: fullEntry.value,
      naturalWidth: fullEntry.value.width,
      naturalHeight: fullEntry.value.height,
    };
  }
  const maxWidth = options.maxWidth;
  if (maxWidth && maxWidth > 0) {
    const key = previewBitmapKey(url, maxWidth);
    const previewEntry = current.previewBitmaps.get(key);
    if (previewEntry?.ready && previewEntry.value) {
      touch(current.previewBitmaps, key, previewEntry);
      return previewEntry.value;
    }
  }
  return null;
}

export async function acquireCameraDisplayBitmap(
  url: string,
  options: {
    signal?: AbortSignal;
    lane?: Lane;
    order?: number;
    maxWidth?: number;
    naturalWidth?: number | null;
    naturalHeight?: number | null;
  } = {},
): Promise<AcquiredCameraDisplayBitmap> {
  const lane = options.lane ?? "active";
  const order = options.order ?? 10_000;
  const maxWidth = options.maxWidth;
  const state = stateForOwner();

  const existingFull = state.bitmaps.get(url);
  const hasKnownNaturalSize =
    typeof options.naturalWidth === "number" &&
    options.naturalWidth > 0 &&
    typeof options.naturalHeight === "number" &&
    options.naturalHeight > 0;
  const shouldResize = Boolean(
    maxWidth && maxWidth > 0 && hasKnownNaturalSize && options.naturalWidth! > maxWidth,
  );

  if (!shouldResize || (existingFull && !existingFull.controller.signal.aborted)) {
    const acquired = await acquireCameraBitmap(url, options.signal, lane, order);
    return {
      bitmap: acquired.bitmap,
      naturalWidth: acquired.bitmap.width,
      naturalHeight: acquired.bitmap.height,
      cacheReady: acquired.cacheReady,
      release: acquired.release,
    };
  }

  if (lane !== "prefetch") {
    reprioritizeOriginalRead(url, "active", order);
  }
  const key = previewBitmapKey(url, maxWidth!);
  const naturalWidth = options.naturalWidth!;
  const naturalHeight = options.naturalHeight!;
  const result = request(
    state,
    state.previewBitmaps,
    key,
    MAX_PREVIEW_BITMAP_CACHE_ENTRIES,
    async (privateSignal) => {
      const blob = await blobRequest(
        state,
        url,
        privateSignal,
        state.previewBitmaps.get(key)?.lane ?? lane,
        order,
      ).promise;
      check(state, privateSignal);
      const typed = await typedOriginalImageBlob(blob, privateSignal);
      check(state, privateSignal);
      if (typed.type === "image/svg+xml") {
        const bitmap = await decodeBitmap(state, typed, privateSignal);
        const previewEntry = state.previewBitmaps.get(key);
        if (previewEntry) previewEntry.bytes = bitmap.width * bitmap.height * 4;
        return { bitmap, naturalWidth: bitmap.width, naturalHeight: bitmap.height };
      }
      const bitmap = await checkedBitmap(state, typed, privateSignal, maxWidth);
      const previewEntry = state.previewBitmaps.get(key);
      if (previewEntry) previewEntry.bytes = bitmap.width * bitmap.height * 4;
      return { bitmap, naturalWidth, naturalHeight };
    },
    options.signal,
    lane,
    (decoded) => decoded.bitmap.close(),
  );
  const entry = result.entry;
  const cacheReady = result.cacheHit && entry.ready;
  entry.references++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    entry.references--;
    if (entry.retired && entry.references === 0 && entry.value) {
      entry.value.bitmap.close();
      entry.value = undefined;
    }
    trim(
      state.previewBitmaps,
      MAX_PREVIEW_BITMAP_CACHE_ENTRIES,
      (e) => e.value?.bitmap.close(),
      state.windowKeys,
    );
  };
  try {
    const value = await result.promise;
    check(state, options.signal);
    return { ...value, cacheReady, release };
  } catch (error) {
    release();
    throw error;
  }
}
export interface CameraDepthRasterInput {
  calibration: SensorCalibration;
  width: number;
  height: number;
}
export interface LoadedPointCloudDepthRasters {
  rasters: GpuDepthRaster[];
  cacheHit: boolean;
}
export function loadPointCloudDepthRasters(
  pointCloudUrl: string,
  positions: Float32Array,
  cameras: readonly CameraDepthRasterInput[],
  options: { signal?: AbortSignal; lane?: Lane } = {},
): Promise<LoadedPointCloudDepthRasters> {
  const state = stateForOwner();
  const lane = options.lane ?? "shared";
  const key = JSON.stringify([
    pointCloudUrl,
    positions.length,
    cameras.map((c) => [
      c.width,
      c.height,
      c.calibration.extrinsic,
      c.calibration.intrinsic,
      c.calibration.rect ?? null,
    ]),
  ]);
  const result = request(
    state,
    state.depths,
    key,
    48,
    async (signal) => {
      const rasters = await getPointCloudDepthSession(lane).buildDepthRasters(
        positions,
        cameras.map((c) => ({ calib: c.calibration, width: c.width, height: c.height })),
        { signal, terminateWorkerOnAbort: lane !== "shared" },
      );
      check(state, signal);
      return rasters;
    },
    options.signal,
    lane,
  );
  return result.promise.then((rasters) => {
    check(state, options.signal);
    result.entry.bytes = rasters.reduce((n, r) => n + r.depth.byteLength, 0);
    let total = [...state.depths.values()].reduce((n, e) => n + e.bytes, 0);
    for (const [k, e] of state.depths) {
      if (total <= 8 * 1024 * 1024) break;
      if (!e.ready) continue;
      state.depths.delete(k);
      total -= e.bytes;
    }
    return { rasters, cacheHit: result.cacheHit };
  });
}
export interface PointCloudFramePrefetchOptions {
  decimateThreshold?: number;
  depthRasters?: boolean;
  visibleCameraRoles?: ReadonlySet<string>;
}
export async function prefetchPointCloudFrameAssets(
  manifest: TaskPointCloudManifestResponse,
  options: PointCloudFramePrefetchOptions = {},
): Promise<void> {
  const state = stateForOwner();
  state.prefetch?.abort();
  const controller = new AbortController();
  state.prefetch = controller;
  const signal = controller.signal;
  const handles: AcquiredCameraBitmap[] = [];
  try {
    const frame = manifest.point_cloud_url
      ? await frameRequest(
          state,
          manifest.point_cloud_url,
          manifest.axis_convention ?? "iso_8855",
          options.decimateThreshold ?? 500_000,
          signal,
          "prefetch",
          0,
          manifest.point_cloud_format as PointCloudFormat | undefined,
          manifest.bin_layout as BinPointLayout | null | undefined,
        ).promise.catch(() => null)
      : null;
    check(state, signal);
    const camerasToPrefetch = options.depthRasters
      ? manifest.cameras
      : options.visibleCameraRoles && options.visibleCameraRoles.size > 0
        ? manifest.cameras.filter((camera) => options.visibleCameraRoles!.has(camera.role))
        : [];
    if (camerasToPrefetch.length === 0) return;
    const cameras = await Promise.all(
      camerasToPrefetch.map(async (camera) => {
        if (!camera.image_url) return null;
        try {
          const addrHandle = await acquireReadyCameraImageAddress(
            camera.image_url,
            signal,
            "prefetch",
          );
          addrHandle.release();
          if (!options.depthRasters || typeof createImageBitmap === "undefined") {
            return null;
          }
          const handle = await acquireCameraBitmap(camera.image_url, signal, "prefetch");
          handles.push(handle);
          return camera.calibration
            ? {
                calibration: camera.calibration,
                width: handle.bitmap.width,
                height: handle.bitmap.height,
              }
            : null;
        } catch {
          return null;
        }
      }),
    );
    check(state, signal);
    const usable = cameras.filter((camera): camera is CameraDepthRasterInput => camera !== null);
    if (
      options.depthRasters &&
      frame &&
      manifest.point_cloud_url &&
      usable.length > 0 &&
      usable.length <= 6
    )
      await loadPointCloudDepthRasters(manifest.point_cloud_url, frame.positions, usable, {
        signal,
        lane: "prefetch",
      });
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "AbortError")) throw error;
  } finally {
    handles.forEach((handle) => handle.release());
    if (state.prefetch === controller) state.prefetch = null;
  }
}
export interface SceneBufferWindowFrame {
  manifest: TaskPointCloudManifestResponse;
  frameIndex: number;
}

export interface SceneBufferWindowOptions {
  decimateThreshold?: number;
  depthRasters?: boolean;
  colorizeWithCamera?: boolean;
  visibleCameraRoles?: ReadonlySet<string>;
}

const bufferUpdateListeners = new Set<() => void>();
const BUFFER_NOTIFY_COALESCE_MS = 80;
let bufferNotifyTimer: ReturnType<typeof setTimeout> | null = null;
let lastBufferNotifyAt = 0;

function flushBufferUpdate() {
  bufferNotifyTimer = null;
  lastBufferNotifyAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  for (const listener of bufferUpdateListeners) listener();
}

function notifyBufferUpdate() {
  if (bufferUpdateListeners.size === 0) return;
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  const elapsed = now - lastBufferNotifyAt;
  if (elapsed >= BUFFER_NOTIFY_COALESCE_MS && bufferNotifyTimer === null) {
    flushBufferUpdate();
    return;
  }
  if (bufferNotifyTimer === null) {
    bufferNotifyTimer = setTimeout(
      flushBufferUpdate,
      Math.max(16, BUFFER_NOTIFY_COALESCE_MS - elapsed),
    );
  }
}

export function subscribePointCloudBufferUpdates(listener: () => void): () => void {
  bufferUpdateListeners.add(listener);
  return () => {
    bufferUpdateListeners.delete(listener);
  };
}

export function isPointCloudFrameCachedSync(
  url: string | null | undefined,
  convention: LidarAxisConvention = "iso_8855",
  threshold = 500_000,
): boolean {
  if (
    !url ||
    !current ||
    current.retired ||
    current.key !== originalOwnerKey() ||
    !isAssetAuthorizationCurrent(current.principal)
  ) {
    return false;
  }
  if (current.owner && !isOriginalOwnerCurrent(current.owner)) return false;
  const key = `${url}\n${convention}\n${threshold}`;
  return Boolean(current.frames.get(key)?.ready);
}

export function clearSceneBufferWindow(): void {
  if (!current) return;
  for (const controller of current.windowJobs.values()) controller.abort();
  current.windowJobs.clear();
  current.windowKeys.clear();
  current.recentWindowKeys.clear();
}

export function syncSceneBufferWindow(
  frames: readonly SceneBufferWindowFrame[],
  options: SceneBufferWindowOptions = {},
): void {
  const state = stateForOwner();
  const threshold = options.decimateThreshold ?? 500_000;
  const colorize = Boolean(options.colorizeWithCamera);
  const depthRasters = Boolean(options.depthRasters);
  const visibleRoles = options.visibleCameraRoles;
  const useBitmapDisplay = typeof createImageBitmap === "function";
  const newWindowKeys = new Set<string>();
  const desiredJobs = new Map<string, (signal: AbortSignal) => void>();

  frames.forEach((entry, offset) => {
    const { manifest } = entry;
    const lane: Lane = offset === 0 ? "active" : "prefetch";
    const downloadPriority: "active" | "prefetch" = lane === "active" ? "active" : "prefetch";
    const pcUrl = manifest.point_cloud_url;
    const convention = manifest.axis_convention ?? "iso_8855";
    const pcOrder =
      offset === 0 ? 0 : offset <= 2 ? offset : offset <= 6 ? 40 + offset : 140 + offset;
    const frameKey = pcUrl ? `${pcUrl}\n${convention}\n${threshold}` : null;

    if (pcUrl && frameKey) {
      newWindowKeys.add(pcUrl);
      newWindowKeys.add(frameKey);
      reprioritizeOriginalRead(pcUrl, downloadPriority, pcOrder);
      const jobKey = `pcd:${frameKey}`;
      desiredJobs.set(jobKey, (signal) => {
        const existing = state.frames.get(frameKey);
        if (existing?.ready) {
          state.windowJobs.delete(jobKey);
          return;
        }
        void frameRequest(state, pcUrl, convention, threshold, signal, lane, pcOrder)
          .promise.then(() => {
            notifyBufferUpdate();
          })
          .catch(() => undefined)
          .finally(() => {
            if (state.windowJobs.get(jobKey)?.signal === signal) {
              state.windowJobs.delete(jobKey);
            }
          });
      });
    }

    const camerasToFetch =
      colorize || depthRasters
        ? offset <= 6
          ? manifest.cameras
          : []
        : visibleRoles && visibleRoles.size > 0 && offset <= 8
          ? manifest.cameras.filter((camera) => visibleRoles.has(camera.role))
          : [];

    camerasToFetch.forEach((camera, camIndex) => {
      const imgUrl = camera.image_url;
      if (!imgUrl) return;
      newWindowKeys.add(imgUrl);
      const camOrder =
        offset === 0
          ? 1 + camIndex
          : offset <= 2
            ? 10 + offset * 10 + camIndex
            : offset <= 6
              ? 60 + offset * 10 + camIndex
              : 180 + offset * 10 + camIndex;
      reprioritizeOriginalRead(imgUrl, downloadPriority, camOrder);

      if (useBitmapDisplay) {
        if (colorize || depthRasters) {
          const fullJobKey = `cam-bmp:${imgUrl}`;
          desiredJobs.set(fullJobKey, (signal) => {
            const existing = state.bitmaps.get(imgUrl);
            if (existing?.ready) {
              state.windowJobs.delete(fullJobKey);
              return;
            }
            void acquireCameraBitmap(imgUrl, signal, lane, camOrder)
              .then((handle) => {
                handle.release();
                notifyBufferUpdate();
              })
              .catch(() => undefined)
              .finally(() => {
                if (state.windowJobs.get(fullJobKey)?.signal === signal) {
                  state.windowJobs.delete(fullJobKey);
                }
              });
          });
        } else {
          const previewKey = previewBitmapKey(imgUrl, CAMERA_PREVIEW_MAX_WIDTH);
          newWindowKeys.add(previewKey);
          const previewJobKey = `cam-preview:${previewKey}`;
          desiredJobs.set(previewJobKey, (signal) => {
            const existing = state.previewBitmaps.get(previewKey) ?? state.bitmaps.get(imgUrl);
            if (existing?.ready) {
              state.windowJobs.delete(previewJobKey);
              return;
            }
            void acquireCameraDisplayBitmap(imgUrl, {
              signal,
              lane,
              order: camOrder,
              maxWidth: CAMERA_PREVIEW_MAX_WIDTH,
              naturalWidth: camera.width,
              naturalHeight: camera.height,
            })
              .then((handle) => {
                handle.release();
                notifyBufferUpdate();
              })
              .catch(() => undefined)
              .finally(() => {
                if (state.windowJobs.get(previewJobKey)?.signal === signal) {
                  state.windowJobs.delete(previewJobKey);
                }
              });
          });
        }
      } else {
        const blobJobKey = `cam-blob:${imgUrl}`;
        desiredJobs.set(blobJobKey, (signal) => {
          const existing = state.blobs.get(imgUrl);
          if (existing?.ready) {
            state.windowJobs.delete(blobJobKey);
            return;
          }
          void blobRequest(state, imgUrl, signal, lane, camOrder)
            .promise.catch(() => undefined)
            .finally(() => {
              if (state.windowJobs.get(blobJobKey)?.signal === signal) {
                state.windowJobs.delete(blobJobKey);
              }
            });
        });

        if (offset <= 4) {
          const addrJobKey = `cam-addr:${imgUrl}`;
          desiredJobs.set(addrJobKey, (signal) => {
            const existing = state.addresses.get(imgUrl);
            if (existing?.ready) {
              state.windowJobs.delete(addrJobKey);
              return;
            }
            void acquireReadyCameraImageAddress(imgUrl, signal, lane, camOrder)
              .then((handle) => {
                handle.release();
                notifyBufferUpdate();
              })
              .catch(() => undefined)
              .finally(() => {
                if (state.windowJobs.get(addrJobKey)?.signal === signal) {
                  state.windowJobs.delete(addrJobKey);
                }
              });
          });
        }
      }
    });

    if (
      (colorize || depthRasters) &&
      useBitmapDisplay &&
      pcUrl &&
      frameKey &&
      offset > 0 &&
      offset <= 3
    ) {
      const calibCams = manifest.cameras.filter((camera) => camera.calibration && camera.image_url);
      if (calibCams.length > 0 && calibCams.length <= 6) {
        const depthJobKey = `cam-depth:${frameKey}`;
        desiredJobs.set(depthJobKey, (signal) => {
          void (async () => {
            const handles: AcquiredCameraBitmap[] = [];
            try {
              const frame = await frameRequest(
                state,
                pcUrl,
                convention,
                threshold,
                signal,
                "prefetch",
                pcOrder,
              ).promise;
              check(state, signal);
              const inputs = (
                await Promise.all(
                  calibCams.map(async (camera, camIndex) => {
                    try {
                      const handle = await acquireCameraBitmap(
                        camera.image_url!,
                        signal,
                        "prefetch",
                        offset * 32 + 1 + camIndex,
                      );
                      handles.push(handle);
                      return {
                        calibration: camera.calibration!,
                        width: handle.bitmap.width,
                        height: handle.bitmap.height,
                      };
                    } catch {
                      return null;
                    }
                  }),
                )
              ).filter((item): item is CameraDepthRasterInput => item !== null);
              check(state, signal);
              if (inputs.length > 0) {
                await loadPointCloudDepthRasters(pcUrl, frame.positions, inputs, {
                  signal,
                  lane: "prefetch",
                });
              }
            } catch {
              return;
            } finally {
              handles.forEach((handle) => handle.release());
              if (state.windowJobs.get(depthJobKey)?.signal === signal) {
                state.windowJobs.delete(depthJobKey);
              }
            }
          })();
        });
      }
    }
  });

  const prevWindowKeys = state.recentWindowKeys;
  const protectedKeys = new Set<string>(newWindowKeys);
  for (const key of prevWindowKeys) protectedKeys.add(key);

  for (const [jobKey, controller] of state.windowJobs) {
    if (desiredJobs.has(jobKey)) continue;
    const colonIdx = jobKey.indexOf(":");
    const assetKey = colonIdx >= 0 ? jobKey.slice(colonIdx + 1) : jobKey;
    if (prevWindowKeys.has(assetKey)) continue;
    controller.abort();
    state.windowJobs.delete(jobKey);
  }
  state.recentWindowKeys = newWindowKeys;
  state.windowKeys = protectedKeys;

  for (const [jobKey, start] of desiredJobs) {
    if (state.windowJobs.has(jobKey)) continue;
    const controller = new AbortController();
    state.windowJobs.set(jobKey, controller);
    start(controller.signal);
  }
}

export type OctreeLodFetch = (
  url: string,
  init: RequestInit & { headers: Record<string, string> },
) => Promise<Response>;

export interface OctreeNodeLoadOptions {
  readonly chunkUrl?: string;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: OctreeLodFetch;
}

export function createTaskPointCloudLodFetcher(
  manifestUrl: string,
  taskId: string,
): OctreeLodFetch {
  const binding = validateTaskLodManifestUrl(manifestUrl, taskId);
  const principal = resolveCurrentAssetPrincipal();
  const owner = binding.transport.kind === "web" ? captureOriginalOwner() : null;
  if (binding.transport.kind === "web" && !owner) throw abortError();
  return async (input, init) => {
    if (!isAssetAuthorizationCurrent(principal)) throw abortError();
    const url = validateControlledLodResourceUrl(binding, input);
    const resolvedTransport = resolveAssetTransport(url.href, {
      fetchImpl:
        binding.transport.kind === "desktop-yoao-asset" ? binding.transport.fetchImpl : undefined,
    });
    if (resolvedTransport.kind === "desktop-yoao-asset") {
      return performAuthorizedTransportFetch(resolvedTransport, {
        principal,
        signal: init.signal ?? undefined,
        headers: init.headers,
        credentials: "omit",
      });
    }
    const token = owner ? authSessionToken(owner) : null;
    if (!token) throw abortError();
    const requestHeaders: Record<string, string> = {};
    if (init.headers) {
      for (const [key, value] of Object.entries(init.headers)) {
        requestHeaders[key] = value;
      }
    }
    requestHeaders.Authorization = `Bearer ${token}`;
    return performAuthorizedTransportFetch(resolvedTransport, {
      principal,
      signal: init.signal ?? undefined,
      headers: requestHeaders,
      credentials: "same-origin",
    });
  };
}

export async function loadPointCloudLodManifestV1(
  manifestOrUrl: string | AapPointCloudLodManifestV1,
  signal?: AbortSignal,
  fetchImpl?: OctreeLodFetch,
  options?: {
    readonly taskId?: string;
    readonly expectedSourceContentId?: string;
    readonly expectedSourceSha256?: string;
  },
): Promise<AapPointCloudLodManifestV1> {
  signal?.throwIfAborted();
  if (typeof manifestOrUrl !== "string") {
    const parsed = parsePointCloudLodManifestV1(manifestOrUrl);
    if (!parsed) {
      throw new Error("Invalid aap-pointcloud-lod/v1 manifest payload");
    }
    return parsed;
  }
  const principal = resolveCurrentAssetPrincipal();
  if (options?.taskId) {
    const result = await executeAssetRead({
      kind: "lod-manifest",
      url: manifestOrUrl,
      taskId: options.taskId,
      principal,
      expectedSourceContentId: options.expectedSourceContentId,
      expectedSourceSha256: options.expectedSourceSha256,
      signal,
      fetchImpl: fetchImpl
        ? (input, init) =>
            fetchImpl(input, {
              ...init,
              headers: (init.headers as Record<string, string> | undefined) ?? {},
            })
        : undefined,
      parseManifest: parsePointCloudLodManifestV1,
    });
    return result.manifest;
  }
  const transport = resolveAssetTransport(manifestOrUrl, {
    fetchImpl: fetchImpl
      ? (input, init) =>
          fetchImpl(input, {
            ...init,
            headers: (init.headers as Record<string, string> | undefined) ?? {},
          })
      : undefined,
  });
  return withAuthorizedTransportFetch(
    transport,
    {
      principal,
      signal,
      headers: { Accept: "application/json" },
    },
    async (response, fetchSignal) => {
      if (!response.ok) {
        throw new Error(`Failed to fetch octree LOD manifest: HTTP ${response.status}`);
      }
      const raw: unknown = await response.json();
      fetchSignal.throwIfAborted();
      if (!isAssetAuthorizationCurrent(principal)) throw abortError();
      const parsed = parsePointCloudLodManifestV1(raw);
      if (!parsed) {
        throw new Error("Invalid aap-pointcloud-lod/v1 manifest JSON");
      }
      const chunkUrl = parsed.chunk_file.url;
      if (!chunkUrl) return parsed;
      const base = new URL(response.url || manifestOrUrl, location.href);
      return {
        ...parsed,
        chunk_file: { ...parsed.chunk_file, url: new URL(chunkUrl, base).href },
      };
    },
  );
}

const OCTREE_READ_CONCURRENCY = 6;

export async function loadOctreeLodNodes(
  manifest: AapPointCloudLodManifestV1,
  nodes: readonly AapPointCloudLodNodeV1[],
  options: OctreeNodeLoadOptions,
) {
  const state = stateForOwner();
  check(state, options.signal);
  const batch = new AbortController();
  const abort = () => batch.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", abort, { once: true });
  const request = { ...options, signal: batch.signal };
  const slices = new Array<{ node: AapPointCloudLodNodeV1; packedBytes: Uint8Array }>(nodes.length);
  let next = 0;
  const read = async () => {
    while (next < nodes.length) {
      check(state, batch.signal);
      const index = next++;
      const node = nodes[index];
      const { bytes } = await loadOctreeLodNodeBytes(manifest, node, request);
      slices[index] = { node, packedBytes: bytes };
    }
  };
  try {
    await Promise.all(
      Array.from({ length: Math.min(nodes.length, OCTREE_READ_CONCURRENCY) }, read),
    );
    check(state, batch.signal);
    return slices;
  } catch (error) {
    batch.abort();
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}

export async function loadOctreeLodNodeBytes(
  manifest: AapPointCloudLodManifestV1,
  node: AapPointCloudLodNodeV1,
  options: OctreeNodeLoadOptions = {},
): Promise<{ readonly bytes: Uint8Array; readonly source: "memory" | "opfs" | "range-http" }> {
  options.signal?.throwIfAborted();
  const { totalByteLength } = computePackedOctreeNodeByteLayout(
    node.point_count,
    manifest.attributes.includes("intensity"),
    manifest.attributes.includes("rgb"),
  );
  if (node.byte_length !== totalByteLength) {
    throw new Error(`Invalid packed size for octree node ${node.id}`);
  }
  if (totalByteLength === 0) return { bytes: new Uint8Array(0), source: "memory" };
  const state = stateForOwner();
  const opfsKey = buildAuthorizedCacheKey(
    state.principal,
    "pcd-decoded-v1",
    `${state.owner?.userId ?? "public"}:${octreeNodeOpfsCacheKey(manifest, node.id)}`,
  );
  const existing = state.octreeNodes.get(opfsKey);
  if (existing?.ready && existing.value) {
    touch(state.octreeNodes, opfsKey, existing);
    return { bytes: existing.value, source: "memory" };
  }

  let resolvedSource: "memory" | "opfs" | "range-http" = "range-http";
  const req = request(
    state,
    state.octreeNodes,
    opfsKey,
    64,
    async (signal) => {
      check(state, signal);
      const opfsHit = await readOpfsBinary("pcd-decoded-v1", opfsKey);
      check(state, signal);
      if (opfsHit && opfsHit.byteLength === node.byte_length) {
        resolvedSource = "opfs";
        return opfsHit;
      }
      const chunkUrl = options.chunkUrl ?? manifest.chunk_file.url;
      if (!chunkUrl) {
        throw new Error(`Missing chunk_file URL for octree node ${node.id}`);
      }
      const start = node.byte_offset;
      const end = node.byte_offset + node.byte_length - 1;
      const customFetch = options.fetchImpl;
      const rangeResult = await executeAssetRead({
        kind: "byte-range",
        url: chunkUrl,
        principal: state.principal,
        start,
        end,
        expectedTotalBytes: manifest.chunk_file.size_bytes,
        integrity: {
          kind: "immutable-verified-version",
          sourceIdentity: manifest.source_fingerprint,
          versionToken: `${manifest.generation}:${manifest.chunk_file.content_id}:${manifest.chunk_file.sha256}`,
        },
        signal,
        fetchImpl: customFetch
          ? (input, init) =>
              customFetch(input, {
                ...init,
                headers: (init.headers as Record<string, string> | undefined) ?? {},
              })
          : undefined,
      });
      check(state, signal);
      resolvedSource = "range-http";
      void writeOpfsBinary("pcd-decoded-v1", opfsKey, rangeResult.bytes);
      return rangeResult.bytes;
    },
    options.signal,
    "active",
  );
  if (req.cacheHit) resolvedSource = "memory";
  const loadedBytes = await req.promise;
  req.entry.bytes = loadedBytes.byteLength;
  syncPointCloudBudget(state);
  return { bytes: loadedBytes, source: resolvedSource };
}

export interface PointCloudAssetCacheDiagnostics {
  pointCloudBuffers: number;
  decodedFrames: number;
  cameraBlobs: number;
  cameraBitmaps: number;
  cameraBitmapReferences: number;
  depthRasters: number;
  depthRasterBytes: number;
  depthRasterInFlight: number;
}
export function getPointCloudAssetCacheDiagnostics(): PointCloudAssetCacheDiagnostics {
  const state = stateForOwner();
  return {
    pointCloudBuffers: state.buffers.size,
    decodedFrames: state.frames.size,
    cameraBlobs: state.blobs.size,
    cameraBitmaps: state.bitmaps.size,
    cameraBitmapReferences: [...state.bitmaps.values()].reduce((n, e) => n + e.references, 0),
    depthRasters: state.depths.size,
    depthRasterBytes: [...state.depths.values()].reduce((n, e) => n + e.bytes, 0),
    depthRasterInFlight: [...state.depths.values()].filter((e) => !e.ready).length,
  };
}
if (import.meta.env.DEV && typeof window !== "undefined")
  (
    window as Window & {
      __pointCloudAssetCacheDiagnostics?: typeof getPointCloudAssetCacheDiagnostics;
    }
  ).__pointCloudAssetCacheDiagnostics = getPointCloudAssetCacheDiagnostics;

if (import.meta.hot)
  import.meta.hot.dispose(() => {
    unsubscribe();
    unsubscribeTransportInvalidator();
    if (current) retire(current);
    current = null;
  });
