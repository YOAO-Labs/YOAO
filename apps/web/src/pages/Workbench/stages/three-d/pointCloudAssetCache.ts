import type { TaskPointCloudManifestResponse } from "@/api/generated";
import {
  captureOriginalOwner,
  isOriginalDownloadPath,
  isOriginalOwnerCurrent,
  originalOwnerKey,
  promoteOriginalRead,
  readOriginalBytes,
  type OriginalOwner,
} from "@/api/originals";
import { useAuthStore } from "@/stores/authStore";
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
import type { DecodedPointCloudFrame } from "./geometry/pointcloudFrame";
import { markPointCloudStage } from "./pointCloudTiming";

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
interface ReadyCameraImageAddress {
  url: string;
  width: number;
  height: number;
  release(): void;
}
interface OwnerCache {
  key: string;
  owner: OriginalOwner | null;
  retired: boolean;
  buffers: Map<string, Entry<ArrayBuffer>>;
  frames: Map<string, Entry<DecodedPointCloudFrame>>;
  blobs: Map<string, Entry<Blob>>;
  addresses: Map<string, Entry<ReadyCameraImageAddress>>;
  bitmaps: Map<string, Entry<ImageBitmap>>;
  depths: Map<string, Entry<GpuDepthRaster[]>>;
  active: AbortController | null;
  prefetch: AbortController | null;
}
let current: OwnerCache | null = null;
const abortError = () => new DOMException("Point-cloud asset owner changed", "AbortError");
function check(state: OwnerCache, signal?: AbortSignal) {
  if (
    state.retired ||
    signal?.aborted ||
    state.key !== originalOwnerKey() ||
    (state.owner && !isOriginalOwnerCurrent(state.owner))
  )
    throw abortError();
}
function retire(state: OwnerCache) {
  state.retired = true;
  state.active?.abort();
  state.prefetch?.abort();
  for (const cache of [
    state.buffers,
    state.frames,
    state.blobs,
    state.addresses,
    state.bitmaps,
    state.depths,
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
  state.buffers.clear();
  state.frames.clear();
  state.blobs.clear();
  state.addresses.clear();
  state.bitmaps.clear();
  state.depths.clear();
}
function stateForOwner(): OwnerCache {
  const key = originalOwnerKey();
  const owner = captureOriginalOwner();
  if (!current || current.key !== key || (!current.owner && owner)) {
    if (current) retire(current);
    current = {
      key,
      owner,
      retired: false,
      buffers: new Map(),
      frames: new Map(),
      blobs: new Map(),
      addresses: new Map(),
      bitmaps: new Map(),
      depths: new Map(),
      active: null,
      prefetch: null,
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
function touch<T>(cache: Map<string, T>, key: string, value: T) {
  cache.delete(key);
  cache.set(key, value);
}
function trim<T>(cache: Map<string, Entry<T>>, limit: number, dispose?: (entry: Entry<T>) => void) {
  for (const [key, entry] of cache) {
    if (cache.size <= limit) break;
    if (!entry.ready || entry.consumers || entry.references) continue;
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
  const cacheHit = !!entry && !entry.controller.signal.aborted;
  if (!cacheHit) {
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
        trim(cache, limit, (e) => {
          if (e.value) dispose?.(e.value);
        });
        return value;
      })
      .catch((error) => {
        if (cache.get(key) === candidate) cache.delete(key);
        throw error;
      });
    cache.set(key, candidate);
  } else touch(cache, key, entry!);
  const promise = wait(state, entry!, signal, lane).finally(() => {
    trim(cache, limit, (e) => {
      if (e.value) dispose?.(e.value);
    });
  });
  return { entry: entry!, promise, cacheHit };
}

async function bytes(
  state: OwnerCache,
  url: string,
  signal: AbortSignal,
  lane: Lane,
): Promise<Blob> {
  check(state, signal);
  if (isOriginalDownloadPath(url)) {
    if (!state.owner) throw abortError();
    const blob = await readOriginalBytes(url, {
      owner: state.owner,
      signal,
      priority: lane === "prefetch" ? "prefetch" : "active",
    });
    check(state, signal);
    return blob;
  }
  const parsed = new URL(url, window.location.href);
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.pathname.startsWith("/api/")
  )
    throw new Error("point_cloud_asset_uncontrolled_path");
  const response = await fetch(url, { cache: "force-cache", credentials: "omit", signal });
  check(state, signal);
  if (!response.ok) throw new Error(`资源加载失败: ${response.status}`);
  const blob = await response.blob();
  check(state, signal);
  return blob;
}
function bufferRequest(
  state: OwnerCache,
  url: string,
  signal?: AbortSignal,
  lane: Lane = "shared",
) {
  return request(
    state,
    state.buffers,
    url,
    12,
    async (privateSignal) => {
      const blob = await bytes(state, url, privateSignal, state.buffers.get(url)?.lane ?? lane);
      const buffer = await blob.arrayBuffer();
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
) {
  let totalBytes = 0;
  for (const entry of cache.values()) {
    if (entry.ready) totalBytes += entry.bytes;
  }
  if (totalBytes <= maxBytes) return;
  for (const [key, entry] of cache) {
    if (totalBytes <= maxBytes || cache.size <= 1) break;
    if (!entry.ready || entry.consumers || entry.references) continue;
    cache.delete(key);
    entry.retired = true;
    totalBytes = Math.max(0, totalBytes - entry.bytes);
    dispose?.(entry);
  }
}

function frameRequest(
  state: OwnerCache,
  url: string,
  convention: LidarAxisConvention,
  threshold: number,
  signal?: AbortSignal,
  lane: Lane = "shared",
) {
  if (lane !== "prefetch") {
    const buffer = state.buffers.get(url);
    if (buffer) promoteOriginalRead(buffer.controller.signal);
  }
  const key = `${url}\n${convention}\n${threshold}`;
  return request(
    state,
    state.frames,
    key,
    16,
    async (privateSignal) => {
      const contentRef =
        state.owner && isOriginalDownloadPath(url) ? parseContentAddressedQuery(url) : null;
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
      ).promise;
      check(state, privateSignal);
      const frame = await decodePointCloudFrameAsync(buffer, convention, threshold, {
        lane: state.frames.get(key)?.lane ?? lane,
        signal: privateSignal,
      });
      check(state, privateSignal);
      const frameEntry = state.frames.get(key);
      const frameBytes = frame.positions.byteLength + frame.heightColors.byteLength;
      if (frameEntry) frameEntry.bytes = frameBytes;
      const rawBuf = state.buffers.get(url);
      if (rawBuf && rawBuf.ready && rawBuf.consumers === 0 && rawBuf.references === 0) {
        state.buffers.delete(url);
        rawBuf.retired = true;
      }
      trimByBytes(state.frames, MAX_FRAME_CACHE_BYTES);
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
export function loadDecodedPointCloudFrame(
  url: string,
  convention: LidarAxisConvention,
  threshold: number,
  options: { signal?: AbortSignal } = {},
): Promise<DecodedPointCloudFrame> {
  return frameRequest(stateForOwner(), url, convention, threshold, options.signal).promise;
}
export async function loadTimedDecodedPointCloudFrame(
  url: string,
  convention: LidarAxisConvention,
  threshold: number,
): Promise<DecodedPointCloudFrame> {
  const state = stateForOwner();
  state.active?.abort();
  const controller = new AbortController();
  state.active = controller;
  const startedAt = performance.now();
  const result = frameRequest(state, url, convention, threshold, controller.signal, "active");
  state.prefetch?.abort();
  state.prefetch = null;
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
function blobRequest(state: OwnerCache, url: string, signal?: AbortSignal, lane: Lane = "shared") {
  return request(
    state,
    state.blobs,
    url,
    64,
    (privateSignal) => bytes(state, url, privateSignal, state.blobs.get(url)?.lane ?? lane),
    signal,
    lane,
  );
}
async function buildReadyCameraImageAddress(
  state: OwnerCache,
  url: string,
  signal: AbortSignal,
  lane: Lane,
): Promise<ReadyCameraImageAddress> {
  const blob = await blobRequest(state, url, signal, lane).promise;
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
  if (!current || current.retired || current.key !== originalOwnerKey()) return null;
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
): Promise<{ url: string; width: number; height: number; release(): void }> {
  const state = stateForOwner();
  if (lane !== "prefetch") {
    const blob = state.blobs.get(url);
    if (blob) promoteOriginalRead(blob.controller.signal);
  }
  const result = request(
    state,
    state.addresses,
    url,
    36,
    (privateSignal) =>
      buildReadyCameraImageAddress(
        state,
        url,
        privateSignal,
        state.addresses.get(url)?.lane ?? lane,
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
    trim(state.addresses, 36, (e) => e.value?.release());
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
async function checkedBitmap(state: OwnerCache, source: ImageBitmapSource, signal: AbortSignal) {
  const bitmap = await createImageBitmap(source);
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
): Promise<AcquiredCameraBitmap> {
  const state = stateForOwner();
  if (lane !== "prefetch") {
    const blob = state.blobs.get(url);
    if (blob) promoteOriginalRead(blob.controller.signal);
  }
  const result = request(
    state,
    state.bitmaps,
    url,
    18,
    async (privateSignal) => {
      const blob = await blobRequest(
        state,
        url,
        privateSignal,
        state.bitmaps.get(url)?.lane ?? lane,
      ).promise;
      check(state, privateSignal);
      return decodeBitmap(state, blob, privateSignal);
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
    trim(state.bitmaps, 18, (e) => e.value?.close());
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
    8,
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
    if (current) retire(current);
    current = null;
  });
