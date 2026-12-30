import { readOriginalImageBody } from "@/utils/originalImageDisplay";
import { clearOpfsBinaryCache } from "@/utils/opfsBinaryCache";
import {
  clearDecodedOriginalImages,
  clearMemoryVerifiedBlobs,
  parseContentAddressedQuery,
  readVerifiedCachedBlob,
  readVerifiedResourceHint,
  writeVerifiedCachedBlob,
  writeVerifiedResourceHint,
} from "@/utils/verifiedAssetCache";
import {
  ASSET_TRANSPORT_MAX_FULL_ORIGINAL_BYTES,
  AssetTransportError,
  captureAssetAuthorization,
  executeAssetRead,
  getAssetAuthorizationSnapshot,
  isAssetAuthorizationCurrent,
  isVerifiedDesktopAssetUrl,
  registerAssetCacheInvalidator,
  syncAssetTransportPrincipal,
  type AssetAuthorizationPrincipal,
} from "./assetTransport";
import { apiClient, ApiError } from "./client";
import type { OriginalIdentity } from "@yoao/api-types";
import { hasLocalSessionBootstrapProvider } from "./localSession";
import { useAuthStore } from "@/stores/authStore";

export type { OriginalIdentity } from "@yoao/api-types";
export type OriginalResource =
  | { kind: "task"; taskId: string }
  | { kind: "item"; datasetId: string; itemId: string }
  | { kind: "camera"; taskId: string; linkId: string };
export interface OriginalOwner {
  userId: string;
  sessionId: string;
}
interface ReadOptions {
  signal?: AbortSignal;
  owner?: OriginalOwner;
  priority?: "active" | "prefetch";
  order?: number;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const uuid = new RegExp(`^${UUID}$`, "i");
const sha = /^[0-9a-f]{64}$/;
const MAX_BYTES = ASSET_TRANSPORT_MAX_FULL_ORIGINAL_BYTES;
const VERIFIED_CACHE_GEN_STORAGE_KEY = "yoao:verified-cache-gen";

function invalidPath(): never {
  throw new ApiError(409, "原件身份或读取路径无效，请刷新后重试");
}
function aborted(): DOMException {
  return new DOMException("原件读取已取消或登录会话已变更", "AbortError");
}
function identifier(value: string): string {
  if (!uuid.test(value)) invalidPath();
  return value.toLowerCase();
}

export function originalResourcePath(resource: OriginalResource): string {
  switch (resource.kind) {
    case "task":
      return `/files/tasks/${identifier(resource.taskId)}/original`;
    case "camera":
      return `/files/tasks/${identifier(resource.taskId)}/links/${identifier(resource.linkId)}/original`;
    case "item":
      return `/datasets/${identifier(resource.datasetId)}/items/${identifier(resource.itemId)}/original`;
    default:
      return invalidPath();
  }
}

export function captureOriginalOwner(): OriginalOwner | null {
  const auth = useAuthStore.getState();
  return auth.user?.id &&
    auth.sessionId &&
    auth.token &&
    auth.token === localStorage.getItem("token")
    ? { userId: auth.user.id, sessionId: auth.sessionId }
    : null;
}

export function isOriginalOwnerCurrent(owner: OriginalOwner | null): boolean {
  const current = captureOriginalOwner();
  return !!owner && current?.userId === owner.userId && current?.sessionId === owner.sessionId;
}

export function originalOwnerKey(): string {
  const auth = useAuthStore.getState();
  return JSON.stringify([auth.user?.id ?? null, auth.sessionId]);
}

function syncOwnerTransportPrincipal(): AssetAuthorizationPrincipal {
  const auth = useAuthStore.getState();
  return syncAssetTransportPrincipal({
    ownerKey: originalOwnerKey(),
    sessionId: auth.sessionId ?? "",
  });
}

export function resolveCurrentAssetPrincipal(): AssetAuthorizationPrincipal {
  return captureOriginalOwner() ? syncOwnerTransportPrincipal() : getAssetAuthorizationSnapshot();
}

function captureAuthorizedOriginal(owner: OriginalOwner): AssetAuthorizationPrincipal {
  return captureAssetAuthorization({
    ownerKey: JSON.stringify([owner.userId, owner.sessionId]),
    sessionId: owner.sessionId,
  });
}

function cacheGenerationKey(
  owner: OriginalOwner,
  scope: string,
  contentId: string,
  sha256: string,
): string {
  return `${VERIFIED_CACHE_GEN_STORAGE_KEY}:${owner.userId}:${owner.sessionId}:${scope}:${contentId}:${sha256}`;
}

function recordVerifiedCacheGeneration(
  principal: AssetAuthorizationPrincipal,
  owner: OriginalOwner,
  scope: string,
  contentId: string,
  sha256: string,
): void {
  try {
    sessionStorage.setItem(
      cacheGenerationKey(owner, scope, contentId, sha256),
      JSON.stringify([principal.authorizationGeneration, principal.rootHandleRevision]),
    );
  } catch {
    return;
  }
}

function isVerifiedCacheEntryCurrent(
  principal: AssetAuthorizationPrincipal,
  owner: OriginalOwner,
  scope: string,
  contentId: string,
  sha256: string,
): boolean {
  if (!isAssetAuthorizationCurrent(principal)) return false;
  try {
    const raw = sessionStorage.getItem(cacheGenerationKey(owner, scope, contentId, sha256));
    if (!raw) return principal.authorizationGeneration === 1 && principal.rootHandleRevision === 0;
    const parsed = JSON.parse(raw) as unknown;
    return (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      parsed[0] === principal.authorizationGeneration &&
      parsed[1] === principal.rootHandleRevision
    );
  } catch {
    return false;
  }
}

function purgeVerifiedCacheGenerationMarkers(): void {
  try {
    const prefix = `${VERIFIED_CACHE_GEN_STORAGE_KEY}:`;
    const toDelete: string[] = [];
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const key = sessionStorage.key(i);
      if (key && key.startsWith(prefix)) toDelete.push(key);
    }
    for (const key of toDelete) sessionStorage.removeItem(key);
  } catch {
    return;
  }
}

function mapTransportError(error: unknown): never {
  if (error instanceof AssetTransportError) {
    if (error.code === "size_limit_exceeded") {
      throw new ApiError(413, "原件超过当前完整下载的512MiB限制", { code: "content_too_large" });
    }
    if (error.code === "content_length_mismatch" || error.code === "content_digest_mismatch") {
      throw new ApiError(409, "原件响应大小与身份不符，请刷新后重试", { code: "content_mismatch" });
    }
    if (
      error.code === "desktop_capability_unannounced" ||
      error.code === "desktop_origin_mismatch"
    ) {
      throw new ApiError(403, error.message, { code: error.code });
    }
    invalidPath();
  }
  throw error;
}

function requireOwner(options: ReadOptions): OriginalOwner {
  const owner = options.owner ?? captureOriginalOwner();
  if (!owner || !isOriginalOwnerCurrent(owner)) throw aborted();
  options.signal?.throwIfAborted();
  return owner;
}

async function requestForOwner<T>(
  owner: OriginalOwner,
  signal: AbortSignal | undefined,
  request: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    if (!isOriginalOwnerCurrent(owner)) throw aborted();
    signal?.throwIfAborted();
    const token = useAuthStore.getState().token;
    let value: T | undefined;
    let failure: unknown;
    let failed = false;
    try {
      value = await request();
    } catch (error) {
      failed = true;
      failure = error;
    }
    if (
      failed &&
      attempt === 0 &&
      failure instanceof ApiError &&
      failure.status === 401 &&
      (hasLocalSessionBootstrapProvider() || useAuthStore.getState().user?.edition === "personal")
    ) {
      const refreshed = await useAuthStore.getState().refreshSession();
      signal?.throwIfAborted();
      if (refreshed && isOriginalOwnerCurrent(owner) && useAuthStore.getState().token !== token) {
        continue;
      }
      throw aborted();
    }
    if (!isOriginalOwnerCurrent(owner)) throw aborted();
    signal?.throwIfAborted();
    if (useAuthStore.getState().token !== token) {
      if (attempt === 0) continue;
      throw aborted();
    }
    if (failed) throw failure;
    return value as T;
  }
}

export function validateOriginalIdentity(
  resource: OriginalResource,
  identity: OriginalIdentity,
): OriginalIdentity {
  return validateIdentity(resource, identity);
}

function validateIdentity(
  resource: OriginalResource,
  identity: OriginalIdentity,
): OriginalIdentity {
  if (
    !identity ||
    !uuid.test(identity.content_id) ||
    !sha.test(identity.sha256) ||
    !Number.isSafeInteger(identity.size_bytes) ||
    identity.size_bytes < 0 ||
    !["dataset_asset", "task_original"].includes(identity.owner_kind) ||
    (resource.kind !== "task" && identity.owner_kind !== "dataset_asset") ||
    identity.verification_state !== "verified" ||
    identity.original_availability !== "unchecked" ||
    typeof identity.media_type !== "string" ||
    !identity.media_type
  )
    invalidPath();
  const expected = `/api/v1${originalResourcePath(resource)}?content_id=${identity.content_id}&sha256=${identity.sha256}`;
  if (identity.download_path !== expected) invalidPath();
  return identity;
}

function isTransientContentBusy(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  const { detailRaw: detail, status } = error;
  const code = detail && typeof detail === "object" && "code" in detail ? detail.code : error.code;
  return (
    (status === 429 && code === "snapshot_capacity_exceeded") ||
    (status === 409 && code === "content_busy")
  );
}

export async function describeOriginal(
  resource: OriginalResource,
  options: ReadOptions = {},
): Promise<OriginalIdentity> {
  const owner = requireOwner(options);
  for (let attempt = 0; ; attempt++) {
    try {
      const identity = await requestForOwner(owner, options.signal, () =>
        apiClient.silentGet<OriginalIdentity>(`${originalResourcePath(resource)}-identity`, {
          signal: options.signal,
          cache: "no-store",
        }),
      );
      return validateIdentity(resource, identity);
    } catch (error) {
      if (
        attempt >= 3 ||
        options.signal?.aborted ||
        !isOriginalOwnerCurrent(owner) ||
        !isTransientContentBusy(error)
      ) {
        throw error;
      }
      await delay(options.signal, 150 * 2 ** attempt);
    }
  }
}

interface ParsedDownloadPath {
  path: string;
  resource: OriginalResource | null;
  contentId: string;
  sha256: string;
  isDesktopAsset: boolean;
}

function parseDownloadPath(path: string): ParsedDownloadPath {
  if (typeof path !== "string") invalidPath();
  if (/^yoao-asset:/i.test(path)) {
    if (!isVerifiedDesktopAssetUrl(path)) invalidPath();
    const parsed = new URL(path);
    const contentId = parsed.searchParams.get("content_id") ?? "";
    const digest = parsed.searchParams.get("sha256") ?? "";
    if (!uuid.test(contentId) || !sha.test(digest)) invalidPath();
    return {
      path: parsed.href,
      resource: null,
      contentId,
      sha256: digest,
      isDesktopAsset: true,
    };
  }
  if (!path.startsWith("/api/v1/")) invalidPath();
  const url = new URL(path, "https://original.invalid");
  if (url.origin !== "https://original.invalid" || url.hash) invalidPath();
  const keys = [...url.searchParams.keys()];
  const contentId = url.searchParams.get("content_id") ?? "";
  const digest = url.searchParams.get("sha256") ?? "";
  if (
    keys.length !== 2 ||
    !keys.includes("content_id") ||
    !keys.includes("sha256") ||
    !uuid.test(contentId) ||
    !sha.test(digest)
  )
    invalidPath();
  const task = url.pathname.match(new RegExp(`^/api/v1/files/tasks/(${UUID})/original$`, "i"));
  const camera = url.pathname.match(
    new RegExp(`^/api/v1/files/tasks/(${UUID})/links/(${UUID})/original$`, "i"),
  );
  const item = url.pathname.match(
    new RegExp(`^/api/v1/datasets/(${UUID})/items/(${UUID})/original$`, "i"),
  );
  const resource: OriginalResource = task
    ? { kind: "task", taskId: task[1] }
    : camera
      ? { kind: "camera", taskId: camera[1], linkId: camera[2] }
      : item
        ? { kind: "item", datasetId: item[1], itemId: item[2] }
        : invalidPath();
  const expected = `/api/v1${originalResourcePath(resource)}?content_id=${contentId}&sha256=${digest}`;
  if (path !== expected) invalidPath();
  return {
    path: expected.slice("/api/v1".length),
    resource,
    contentId,
    sha256: digest,
    isDesktopAsset: false,
  };
}

export function isOriginalDownloadPath(path: string): boolean {
  try {
    parseDownloadPath(path);
    return true;
  } catch {
    return false;
  }
}

interface DownloadJob {
  owner: OriginalOwner;
  parent?: AbortSignal;
  controller: AbortController;
  priority: "active" | "prefetch";
  order: number;
  running: boolean;
  canceled: boolean;
  draining: boolean;
  start(): void;
  cancel(): void;
}
const downloads = new Set<DownloadJob>();
let active = 0;

function pickNextWaitingJob(): DownloadJob | undefined {
  let best: DownloadJob | undefined;
  for (const job of downloads) {
    if (job.running || job.canceled) continue;
    if (!best) {
      best = job;
      continue;
    }
    const jobTier = job.priority === "active" ? 0 : 1;
    const bestTier = best.priority === "active" ? 0 : 1;
    if (jobTier < bestTier || (jobTier === bestTier && job.order < best.order)) {
      best = job;
    }
  }
  return best;
}

function pump(): void {
  while (active < 6) {
    const next = pickNextWaitingJob();
    if (!next) return;
    next.start();
  }
}

export function promoteOriginalRead(signal: AbortSignal, order?: number): void {
  for (const job of downloads) {
    if (job.parent === signal) {
      job.priority = "active";
      if (order !== undefined && order < job.order) job.order = order;
    }
  }
  pump();
}

export function reprioritizeOriginalRead(
  downloadPath: string,
  priority: "active" | "prefetch",
  order: number,
): void {
  const owner = captureOriginalOwner();
  if (!owner) return;
  const principal = captureAuthorizedOriginal(owner);
  const dedupeKey = JSON.stringify([
    owner.userId,
    owner.sessionId,
    principal.authorizationGeneration,
    principal.rootHandleRevision,
    downloadPath,
  ]);
  const entry = inflightOriginalBytes.get(dedupeKey);
  if (!entry || entry.settled || entry.controller.signal.aborted) return;
  let changed = false;
  for (const job of downloads) {
    if (job.parent !== entry.controller.signal || job.running || job.canceled) continue;
    if (priority === "active" && job.priority !== "active") {
      job.priority = "active";
      changed = true;
    }
    if (order !== job.order && (job.priority === priority || order < job.order)) {
      job.order = order;
      changed = true;
    }
  }
  if (changed) pump();
}

const unbindOwner = useAuthStore.subscribe(() => {
  syncOwnerTransportPrincipal();
  for (const job of downloads) if (!isOriginalOwnerCurrent(job.owner)) job.cancel();
});
if (captureOriginalOwner()) {
  syncOwnerTransportPrincipal();
}
const unbindTransportInvalidator = registerAssetCacheInvalidator((event) => {
  for (const job of downloads) job.cancel();
  for (const entry of inflightOriginalBytes.values()) entry.controller.abort();
  inflightOriginalBytes.clear();
  if (event.clearCaches) {
    purgeVerifiedCacheGenerationMarkers();
    clearMemoryVerifiedBlobs();
    clearDecodedOriginalImages();
    void clearOpfsBinaryCache().catch(() => undefined);
  }
});
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    unbindOwner();
    unbindTransportInvalidator();
    for (const job of downloads) {
      job.controller.abort();
      job.cancel();
    }
  });
}

function delay(signal: AbortSignal | undefined, milliseconds: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(aborted());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

async function fetchBinary<T>(
  read: (signal: AbortSignal) => Promise<T>,
  owner: OriginalOwner,
  signal: AbortSignal,
  abandoned: () => boolean,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    if (abandoned()) throw aborted();
    try {
      return await requestForOwner(owner, signal, () => read(signal));
    } catch (error) {
      if (attempt >= 3 || abandoned() || !isTransientContentBusy(error)) throw error;
      await delay(signal, 250 * 2 ** attempt);
    }
  }
}

function scheduleDownload<T>(
  options: ReadOptions,
  read: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const owner = requireOwner(options);
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const cleanup = () => {
      downloads.delete(job);
      options.signal?.removeEventListener("abort", job.cancel);
    };
    const job: DownloadJob = {
      owner,
      parent: options.signal,
      controller,
      priority: options.priority ?? "active",
      order: options.order ?? 0,
      running: false,
      canceled: false,
      draining: false,
      cancel() {
        if (job.canceled) {
          return;
        }
        job.canceled = true;
        controller.abort();
        if (!job.running) {
          cleanup();
          reject(aborted());
          queueMicrotask(pump);
        }
      },
      start() {
        if (!isOriginalOwnerCurrent(owner) || options.signal?.aborted) return job.cancel();
        job.running = true;
        active++;
        void fetchBinary(read, owner, controller.signal, () => job.draining)
          .then(resolve, reject)
          .finally(() => {
            active--;
            cleanup();
            pump();
          });
      },
    };
    downloads.add(job);
    options.signal?.addEventListener("abort", job.cancel, { once: true });
    if (options.signal?.aborted) job.cancel();
    else pump();
  });
}

interface InflightOriginalBytes {
  owner: OriginalOwner;
  principal: AssetAuthorizationPrincipal;
  controller: AbortController;
  consumers: number;
  settled: boolean;
  promise: Promise<Blob>;
}

const inflightOriginalBytes = new Map<string, InflightOriginalBytes>();

export async function readOriginalBytes(
  downloadPath: string,
  options: ReadOptions = {},
): Promise<Blob> {
  const parsed = parseDownloadPath(downloadPath);
  const owner = requireOwner(options);
  const principal = captureAuthorizedOriginal(owner);
  const addressed = parseContentAddressedQuery(downloadPath);
  if (
    addressed &&
    isVerifiedCacheEntryCurrent(
      principal,
      owner,
      "original-bytes",
      addressed.contentId,
      addressed.sha256,
    )
  ) {
    const cached = await readVerifiedCachedBlob(owner, addressed.contentId, addressed.sha256);
    if (cached) {
      if (!isOriginalOwnerCurrent(owner) || !isAssetAuthorizationCurrent(principal)) {
        throw aborted();
      }
      options.signal?.throwIfAborted();
      return cached;
    }
  }
  const dedupeKey = JSON.stringify([
    owner.userId,
    owner.sessionId,
    principal.authorizationGeneration,
    principal.rootHandleRevision,
    downloadPath,
  ]);
  let entry = inflightOriginalBytes.get(dedupeKey);
  if (
    !entry ||
    entry.controller.signal.aborted ||
    !isOriginalOwnerCurrent(entry.owner) ||
    !isAssetAuthorizationCurrent(entry.principal)
  ) {
    const controller = new AbortController();
    const created: InflightOriginalBytes = {
      owner,
      principal,
      controller,
      consumers: 0,
      settled: false,
      promise: null!,
    };
    created.promise = scheduleDownload(
      { ...options, owner, signal: controller.signal },
      async (signal) => {
        try {
          const result = await executeAssetRead({
            kind: "full-original",
            url: parsed.isDesktopAsset ? parsed.path : `/api/v1${parsed.path}`,
            principal,
            expected: {
              contentId: parsed.contentId,
              sha256: parsed.sha256,
              verificationState: "verified",
            },
            maxBytes: MAX_BYTES,
            signal,
            ...(parsed.isDesktopAsset
              ? {}
              : {
                  fetchImpl: (_input, init) => apiClient.silentGetResponse(parsed.path, init),
                }),
          });
          return result.blob;
        } catch (error) {
          mapTransportError(error);
        }
      },
    )
      .then((blob) => {
        if (addressed && isOriginalOwnerCurrent(owner) && isAssetAuthorizationCurrent(principal)) {
          writeVerifiedCachedBlob(owner, addressed.contentId, addressed.sha256, blob);
          recordVerifiedCacheGeneration(
            principal,
            owner,
            "original-bytes",
            addressed.contentId,
            addressed.sha256,
          );
        }
        return blob;
      })
      .finally(() => {
        created.settled = true;
        if (inflightOriginalBytes.get(dedupeKey) === created) {
          inflightOriginalBytes.delete(dedupeKey);
        }
      });
    inflightOriginalBytes.set(dedupeKey, created);
    entry = created;
  } else if (options.priority !== "prefetch") {
    promoteOriginalRead(entry.controller.signal, options.order);
  } else if (options.order !== undefined) {
    reprioritizeOriginalRead(downloadPath, "prefetch", options.order);
  }

  const shared = entry;
  shared.consumers += 1;
  return new Promise<Blob>((resolve, reject) => {
    let done = false;
    const finish = (err: unknown, value?: Blob) => {
      if (done) return;
      done = true;
      options.signal?.removeEventListener("abort", onAbort);
      shared.consumers = Math.max(0, shared.consumers - 1);
      if (!shared.settled && shared.consumers === 0) {
        shared.controller.abort();
        if (inflightOriginalBytes.get(dedupeKey) === shared) {
          inflightOriginalBytes.delete(dedupeKey);
        }
      }
      if (err) reject(err);
      else resolve(value!);
    };
    const onAbort = () => finish(aborted());
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    void shared.promise.then(
      (blob) => {
        if (!isOriginalOwnerCurrent(owner) || !isAssetAuthorizationCurrent(principal)) {
          finish(aborted());
        } else {
          finish(null, blob);
        }
      },
      (error) => finish(error),
    );
  });
}

function requireDownloadSize(size: number): void {
  if (size > MAX_BYTES) {
    throw new ApiError(413, "原件超过当前完整下载的512MiB限制", { code: "content_too_large" });
  }
}

function checkLength(blob: Blob, identity: OriginalIdentity): void {
  if (blob.size !== identity.size_bytes) {
    throw new ApiError(409, "原件响应大小与身份不符，请刷新后重试", { code: "content_mismatch" });
  }
}

export async function readTaskOriginalImage(
  resource: Extract<OriginalResource, { kind: "task" }>,
  options: ReadOptions = {},
): Promise<{ identity: OriginalIdentity; blob: Blob }> {
  const path = originalResourcePath(resource);
  const imagePath = `${path}-image`;
  const owner = requireOwner(options);
  const principal = captureAuthorizedOriginal(owner);
  const rawHint = readVerifiedResourceHint(owner, imagePath);
  const hint =
    rawHint &&
    isVerifiedCacheEntryCurrent(principal, owner, "task-image", rawHint.contentId, rawHint.sha256)
      ? rawHint
      : null;
  const cachedBlob = hint
    ? await readVerifiedCachedBlob(owner, hint.contentId, hint.sha256, hint.sizeBytes)
    : null;
  if (!isOriginalOwnerCurrent(owner) || !isAssetAuthorizationCurrent(principal)) {
    throw aborted();
  }
  options.signal?.throwIfAborted();

  return scheduleDownload({ ...options, owner }, async (signal) => {
    let lastRequestId: string | null = null;
    try {
      const result = await executeAssetRead({
        kind: "conditional-read",
        url: `/api/v1${imagePath}`,
        principal,
        cached:
          hint && cachedBlob
            ? {
                blob: cachedBlob,
                identity: {
                  ownerKind: hint.ownerKind,
                  contentId: hint.contentId,
                  sha256: hint.sha256,
                  sizeBytes: hint.sizeBytes,
                  verificationState: "verified",
                },
              }
            : null,
        expectedOwnerKinds: ["dataset_asset", "task_original"],
        maxBytes: MAX_BYTES,
        signal,
        fetchImpl: async (_input, init) => {
          const response = await apiClient.silentGetResponse(imagePath, init);
          lastRequestId = response.headers.get("x-request-id");
          return response;
        },
        readBody: readOriginalImageBody,
        onVerifiedCacheWrite: ({ blob, identity }) => {
          if (!isOriginalOwnerCurrent(owner) || !isAssetAuthorizationCurrent(principal)) return;
          writeVerifiedCachedBlob(owner, identity.contentId, identity.sha256, blob);
          writeVerifiedResourceHint(owner, imagePath, {
            contentId: identity.contentId,
            sha256: identity.sha256,
            ownerKind: identity.ownerKind,
            sizeBytes: identity.sizeBytes,
          });
          recordVerifiedCacheGeneration(
            principal,
            owner,
            "task-image",
            identity.contentId,
            identity.sha256,
          );
        },
      });
      const identity = validateIdentity(resource, {
        content_id: result.identity.contentId,
        owner_kind: result.identity.ownerKind,
        sha256: result.identity.sha256,
        size_bytes: result.identity.sizeBytes,
        media_type: "image",
        verification_state: "verified",
        original_availability: "unchecked",
        download_path: `/api/v1${path}?content_id=${result.identity.contentId}&sha256=${result.identity.sha256}`,
      });
      checkLength(result.blob, identity);
      return { identity, blob: result.blob };
    } catch (error) {
      let mapped: unknown = error;
      try {
        mapTransportError(error);
      } catch (converted) {
        mapped = converted;
      }
      if (mapped instanceof ApiError) {
        mapped.requestPath = imagePath;
        if (lastRequestId) mapped.headers = { "x-request-id": lastRequestId };
      }
      throw mapped;
    }
  });
}

export async function readOriginal(
  resource: OriginalResource,
  options: ReadOptions & { identity?: OriginalIdentity } = {},
): Promise<{ identity: OriginalIdentity; blob: Blob }> {
  const owner = requireOwner(options);
  const identity = options.identity
    ? validateIdentity(resource, options.identity)
    : await describeOriginal(resource, { ...options, owner });
  requireDownloadSize(identity.size_bytes);
  const blob = await readOriginalBytes(identity.download_path, { ...options, owner });
  if (!isOriginalOwnerCurrent(owner)) throw aborted();
  options.signal?.throwIfAborted();
  checkLength(blob, identity);
  return { identity, blob };
}
