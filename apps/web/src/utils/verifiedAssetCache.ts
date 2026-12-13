import { isOriginalOwnerCurrent, type OriginalIdentity, type OriginalOwner } from "@/api/originals";
import { useAuthStore } from "@/stores/authStore";
import { clearOpfsBinaryCache } from "./opfsBinaryCache";

const CACHE_PREFIX = "yoao-verified-asset-v1:";
const MAX_PERSIST_BYTES = 64 * 1024 * 1024;
const MAX_DECODED_IMAGES = 16;
const MAX_DECODED_BYTES = 256 * 1024 * 1024;
const MAX_MEMORY_BLOBS = 360;
const MAX_MEMORY_BLOB_BYTES = 160 * 1024 * 1024;

interface MemoryBlobEntry {
  owner: OriginalOwner;
  blob: Blob;
}

const memoryBlobLru = new Map<string, MemoryBlobEntry>();
let memoryBlobBytes = 0;

function memoryBlobKey(owner: OriginalOwner, contentId: string, sha256: string): string {
  return JSON.stringify([owner.userId, owner.sessionId, contentId, sha256]);
}

export function getMemoryVerifiedBlob(
  owner: OriginalOwner,
  contentId: string,
  sha256: string,
  expectedSize?: number,
): Blob | null {
  if (!isOriginalOwnerCurrent(owner)) return null;
  const key = memoryBlobKey(owner, contentId, sha256);
  const entry = memoryBlobLru.get(key);
  if (!entry) return null;
  if (
    !isOriginalOwnerCurrent(entry.owner) ||
    (expectedSize !== undefined && entry.blob.size !== expectedSize)
  ) {
    memoryBlobLru.delete(key);
    memoryBlobBytes = Math.max(0, memoryBlobBytes - entry.blob.size);
    return null;
  }
  memoryBlobLru.delete(key);
  memoryBlobLru.set(key, entry);
  return entry.blob;
}

export function putMemoryVerifiedBlob(
  owner: OriginalOwner,
  contentId: string,
  sha256: string,
  blob: Blob,
): void {
  if (!isOriginalOwnerCurrent(owner) || blob.size > MAX_MEMORY_BLOB_BYTES) return;
  const key = memoryBlobKey(owner, contentId, sha256);
  const prev = memoryBlobLru.get(key);
  if (prev) {
    memoryBlobLru.delete(key);
    memoryBlobBytes = Math.max(0, memoryBlobBytes - prev.blob.size);
  }
  memoryBlobLru.set(key, { owner, blob });
  memoryBlobBytes += blob.size;
  while (
    memoryBlobLru.size > MAX_MEMORY_BLOBS ||
    (memoryBlobBytes > MAX_MEMORY_BLOB_BYTES && memoryBlobLru.size > 1)
  ) {
    const oldest = memoryBlobLru.entries().next().value as [string, MemoryBlobEntry] | undefined;
    if (!oldest) break;
    memoryBlobLru.delete(oldest[0]);
    memoryBlobBytes = Math.max(0, memoryBlobBytes - oldest[1].blob.size);
  }
}

export function clearMemoryVerifiedBlobs(): void {
  memoryBlobLru.clear();
  memoryBlobBytes = 0;
}

export interface DecodedOriginalImageEntry {
  owner: OriginalOwner;
  identity: OriginalIdentity;
  url: string;
  image: HTMLImageElement;
  estimatedBytes: number;
}

const decodedImageLru = new Map<string, DecodedOriginalImageEntry>();
let decodedImageBytes = 0;

function decodedKey(owner: OriginalOwner, resourcePath: string): string {
  return JSON.stringify([owner.userId, owner.sessionId, resourcePath]);
}

function releaseDecodedEntry(entry: DecodedOriginalImageEntry): void {
  decodedImageBytes = Math.max(0, decodedImageBytes - entry.estimatedBytes);
  try {
    entry.image.src = "";
  } catch {
    void 0;
  }
  if (entry.url.startsWith("blob:")) {
    URL.revokeObjectURL(entry.url);
  }
}

export function getDecodedOriginalImage(
  owner: OriginalOwner,
  resourcePath: string,
): DecodedOriginalImageEntry | null {
  if (!isOriginalOwnerCurrent(owner)) return null;
  const key = decodedKey(owner, resourcePath);
  const entry = decodedImageLru.get(key);
  if (!entry) return null;
  if (!isOriginalOwnerCurrent(entry.owner)) {
    decodedImageLru.delete(key);
    releaseDecodedEntry(entry);
    return null;
  }
  decodedImageLru.delete(key);
  decodedImageLru.set(key, entry);
  return entry;
}

export function putDecodedOriginalImage(
  owner: OriginalOwner,
  resourcePath: string,
  entry: Omit<DecodedOriginalImageEntry, "owner" | "estimatedBytes">,
): DecodedOriginalImageEntry {
  const key = decodedKey(owner, resourcePath);
  const prev = decodedImageLru.get(key);
  if (prev) {
    decodedImageLru.delete(key);
    if (prev.url !== entry.url) releaseDecodedEntry(prev);
    else decodedImageBytes = Math.max(0, decodedImageBytes - prev.estimatedBytes);
  }
  const w = entry.image.naturalWidth || 1024;
  const h = entry.image.naturalHeight || 1024;
  const estimatedBytes = Math.max(entry.identity.size_bytes, w * h * 4);
  const full: DecodedOriginalImageEntry = {
    owner,
    identity: entry.identity,
    url: entry.url,
    image: entry.image,
    estimatedBytes,
  };
  decodedImageLru.set(key, full);
  decodedImageBytes += estimatedBytes;

  while (
    decodedImageLru.size > MAX_DECODED_IMAGES ||
    (decodedImageBytes > MAX_DECODED_BYTES && decodedImageLru.size > 1)
  ) {
    const oldest = decodedImageLru.entries().next().value as
      | [string, DecodedOriginalImageEntry]
      | undefined;
    if (!oldest) break;
    decodedImageLru.delete(oldest[0]);
    releaseDecodedEntry(oldest[1]);
  }
  return full;
}

export function clearDecodedOriginalImages(): void {
  for (const entry of decodedImageLru.values()) {
    releaseDecodedEntry(entry);
  }
  decodedImageLru.clear();
  decodedImageBytes = 0;
}

function cacheNameForUser(userId: string): string {
  return `${CACHE_PREFIX}${userId}`;
}

function cacheRequestUrl(contentId: string, sha256: string): string {
  return `https://yoao-verified.local/${encodeURIComponent(contentId)}/${encodeURIComponent(sha256)}`;
}

function hasCacheStorage(): boolean {
  return typeof caches !== "undefined" && typeof caches.open === "function";
}

export async function readVerifiedCachedBlob(
  owner: OriginalOwner,
  contentId: string,
  sha256: string,
  expectedSize?: number,
): Promise<Blob | null> {
  const mem = getMemoryVerifiedBlob(owner, contentId, sha256, expectedSize);
  if (mem) return mem;
  if (!hasCacheStorage() || !isOriginalOwnerCurrent(owner)) return null;
  try {
    const cache = await caches.open(cacheNameForUser(owner.userId));
    const response = await cache.match(cacheRequestUrl(contentId, sha256));
    if (!response || !isOriginalOwnerCurrent(owner)) return null;
    const blob = await response.blob();
    if (!isOriginalOwnerCurrent(owner)) return null;
    if (expectedSize !== undefined && blob.size !== expectedSize) {
      void cache.delete(cacheRequestUrl(contentId, sha256)).catch(() => {});
      return null;
    }
    putMemoryVerifiedBlob(owner, contentId, sha256, blob);
    return blob;
  } catch {
    return null;
  }
}

export function writeVerifiedCachedBlob(
  owner: OriginalOwner,
  contentId: string,
  sha256: string,
  blob: Blob,
): void {
  putMemoryVerifiedBlob(owner, contentId, sha256, blob);
  if (!hasCacheStorage() || !isOriginalOwnerCurrent(owner) || blob.size > MAX_PERSIST_BYTES) {
    return;
  }
  void caches
    .open(cacheNameForUser(owner.userId))
    .then(async (cache) => {
      if (!isOriginalOwnerCurrent(owner)) return;
      const headers = new Headers({
        "Content-Type": blob.type || "application/octet-stream",
        "X-Content-SHA256": sha256,
        "X-Original-Content-Id": contentId,
      });
      await cache.put(cacheRequestUrl(contentId, sha256), new Response(blob, { headers }));
    })
    .catch(() => {});
}

export interface VerifiedResourceHint {
  contentId: string;
  sha256: string;
  ownerKind: "dataset_asset" | "task_original";
  sizeBytes: number;
  downloadPath?: string;
}

const HINT_STORAGE_PREFIX = "yoao-verified-hint-v1:";

function hintKey(userId: string, resourcePath: string): string {
  return `${HINT_STORAGE_PREFIX}${userId}:${resourcePath}`;
}

export function readVerifiedResourceHint(
  owner: OriginalOwner,
  resourcePath: string,
): VerifiedResourceHint | null {
  if (!isOriginalOwnerCurrent(owner)) return null;
  try {
    const raw = sessionStorage.getItem(hintKey(owner.userId, resourcePath));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as VerifiedResourceHint;
    if (
      parsed &&
      typeof parsed.contentId === "string" &&
      typeof parsed.sha256 === "string" &&
      parsed.sha256.length === 64 &&
      (parsed.ownerKind === "dataset_asset" || parsed.ownerKind === "task_original") &&
      Number.isSafeInteger(parsed.sizeBytes) &&
      parsed.sizeBytes >= 0
    ) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

export function writeVerifiedResourceHint(
  owner: OriginalOwner,
  resourcePath: string,
  hint: VerifiedResourceHint,
): void {
  if (!isOriginalOwnerCurrent(owner)) return;
  try {
    sessionStorage.setItem(hintKey(owner.userId, resourcePath), JSON.stringify(hint));
  } catch {
    return;
  }
}

export function deleteVerifiedResourceHint(owner: OriginalOwner, resourcePath: string): void {
  try {
    sessionStorage.removeItem(hintKey(owner.userId, resourcePath));
  } catch {
    return;
  }
}

function purgeResourceHints(keepUserId: string | null): void {
  try {
    const keepPrefix = keepUserId ? `${HINT_STORAGE_PREFIX}${keepUserId}:` : null;
    const toRemove: string[] = [];
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const key = sessionStorage.key(i);
      if (
        key &&
        key.startsWith(HINT_STORAGE_PREFIX) &&
        (!keepPrefix || !key.startsWith(keepPrefix))
      ) {
        toRemove.push(key);
      }
    }
    for (const key of toRemove) sessionStorage.removeItem(key);
  } catch {
    return;
  }
}

export function parseContentAddressedQuery(
  downloadPath: string,
): { contentId: string; sha256: string } | null {
  try {
    const url = new URL(downloadPath, "https://original.invalid");
    const contentId = url.searchParams.get("content_id");
    const sha256 = url.searchParams.get("sha256");
    if (contentId && sha256 && sha256.length === 64) {
      return { contentId, sha256 };
    }
  } catch {
    return null;
  }
  return null;
}

const PCD_IDB_PREFIX_BASE = "yoao-parsed-pcd-";
const PCD_IDB_PREFIX = `${PCD_IDB_PREFIX_BASE}v2:`;
const PCD_IDB_STORE = "frames";
const MAX_PCD_IDB_ENTRIES = 16;

export interface CachedParsedPointCloudFrame {
  positions: Float32Array;
  heightColors: Float32Array;
  intensities: Float32Array | null;
  nativeRgb: Float32Array | null;
  totalPoints: number;
  renderedPoints: number;
  decimateStride: number;
  viewCenter: [number, number, number];
  viewRadius: number;
  groundZ: number;
  zMin: number;
  zMax: number;
  overviewBox?: {
    center: readonly [number, number, number];
    size: readonly [number, number, number];
    rotation: readonly [number, number, number];
  } | null;
}

const pcdDbPromises = new Map<string, Promise<IDBDatabase | null>>();

function hasIndexedDb(): boolean {
  return typeof indexedDB !== "undefined" && typeof indexedDB.open === "function";
}

function pcdDbNameForUser(userId: string): string {
  return `${PCD_IDB_PREFIX}${userId}`;
}

function openPcdDb(userId: string): Promise<IDBDatabase | null> {
  if (!hasIndexedDb()) return Promise.resolve(null);
  const name = pcdDbNameForUser(userId);
  let promise = pcdDbPromises.get(name);
  if (!promise) {
    promise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open(name, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(PCD_IDB_STORE)) {
            db.createObjectStore(PCD_IDB_STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    pcdDbPromises.set(name, promise);
  }
  return promise;
}

export async function readVerifiedParsedPointCloud(
  owner: OriginalOwner,
  contentId: string,
  sha256: string,
  convention: string,
  threshold: number,
): Promise<CachedParsedPointCloudFrame | null> {
  if (!hasIndexedDb() || !isOriginalOwnerCurrent(owner)) return null;
  const db = await openPcdDb(owner.userId);
  if (!db || !isOriginalOwnerCurrent(owner)) return null;
  const key = `${contentId}:${sha256}:${convention}:${threshold}`;
  return new Promise<CachedParsedPointCloudFrame | null>((resolve) => {
    try {
      const tx = db.transaction(PCD_IDB_STORE, "readonly");
      const req = tx.objectStore(PCD_IDB_STORE).get(key);
      req.onsuccess = () => {
        if (!isOriginalOwnerCurrent(owner)) {
          resolve(null);
          return;
        }
        const value = req.result as { frame?: CachedParsedPointCloudFrame } | undefined;
        const frame = value?.frame;
        if (
          frame &&
          frame.positions instanceof Float32Array &&
          frame.heightColors instanceof Float32Array &&
          (frame.intensities === null || frame.intensities instanceof Float32Array) &&
          (frame.nativeRgb === null || frame.nativeRgb instanceof Float32Array) &&
          Number.isFinite(frame.renderedPoints) &&
          Number.isFinite(frame.zMin) &&
          Number.isFinite(frame.zMax)
        ) {
          resolve(frame);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export function writeVerifiedParsedPointCloud(
  owner: OriginalOwner,
  contentId: string,
  sha256: string,
  convention: string,
  threshold: number,
  frame: CachedParsedPointCloudFrame,
): void {
  if (!hasIndexedDb() || !isOriginalOwnerCurrent(owner)) return;
  const key = `${contentId}:${sha256}:${convention}:${threshold}`;
  void openPcdDb(owner.userId)
    .then((db) => {
      if (!db || !isOriginalOwnerCurrent(owner)) return;
      const tx = db.transaction(PCD_IDB_STORE, "readwrite");
      const store = tx.objectStore(PCD_IDB_STORE);
      store.put({ frame, at: Date.now() }, key);
      const countReq = store.count();
      countReq.onsuccess = () => {
        if (countReq.result <= MAX_PCD_IDB_ENTRIES) return;
        const keysReq = store.getAllKeys();
        keysReq.onsuccess = () => {
          const allKeys = keysReq.result;
          const excess = allKeys.length - MAX_PCD_IDB_ENTRIES;
          for (let i = 0; i < excess; i += 1) {
            if (allKeys[i] !== key) store.delete(allKeys[i]!);
          }
        };
      };
    })
    .catch(() => {});
}

async function purgeParsedPointCloudDbs(keepUserId: string | null): Promise<void> {
  const keepName = keepUserId ? pcdDbNameForUser(keepUserId) : null;
  for (const [name, promise] of pcdDbPromises) {
    if (name !== keepName) {
      pcdDbPromises.delete(name);
      void promise
        .then((db) => {
          db?.close();
          if (hasIndexedDb()) indexedDB.deleteDatabase(name);
        })
        .catch(() => {});
    }
  }
  if (!hasIndexedDb()) return;
  try {
    const dbsFn = (
      indexedDB as IDBFactory & { databases?: () => Promise<Array<{ name?: string }>> }
    ).databases;
    if (typeof dbsFn === "function") {
      const list = await dbsFn.call(indexedDB);
      for (const entry of list) {
        if (entry.name && entry.name.startsWith(PCD_IDB_PREFIX_BASE) && entry.name !== keepName) {
          indexedDB.deleteDatabase(entry.name);
        }
      }
    }
  } catch {
    return;
  }
}

let lastAuthUserId: string | null = useAuthStore.getState().user?.id ?? null;
let lastAuthSessionId: string | null = useAuthStore.getState().sessionId ?? null;

async function purgeUserCaches(keepUserId: string | null): Promise<void> {
  if (!hasCacheStorage()) return;
  try {
    const names = await caches.keys();
    await Promise.all(
      names
        .filter(
          (name) =>
            name.startsWith(CACHE_PREFIX) &&
            name !== (keepUserId ? cacheNameForUser(keepUserId) : ""),
        )
        .map((name) => caches.delete(name)),
    );
  } catch {
    return;
  }
}

const unbindAuth = useAuthStore.subscribe((state) => {
  const nextUserId = state.token && state.user?.id ? state.user.id : null;
  const nextSessionId = state.sessionId ?? null;
  if (nextUserId !== lastAuthUserId || nextSessionId !== lastAuthSessionId) {
    clearDecodedOriginalImages();
    clearMemoryVerifiedBlobs();
  }
  if (nextUserId !== lastAuthUserId) {
    lastAuthUserId = nextUserId;
    purgeResourceHints(nextUserId);
    void purgeUserCaches(nextUserId);
    void purgeParsedPointCloudDbs(nextUserId);
    void clearOpfsBinaryCache();
  }
  lastAuthSessionId = nextSessionId;
});

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    unbindAuth();
    clearDecodedOriginalImages();
  });
}
