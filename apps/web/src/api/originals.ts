import { readOriginalImageBody } from "@/utils/originalImageDisplay";
import {
  parseContentAddressedQuery,
  readVerifiedCachedBlob,
  readVerifiedResourceHint,
  writeVerifiedCachedBlob,
  writeVerifiedResourceHint,
} from "@/utils/verifiedAssetCache";
import { apiClient, ApiError } from "./client";
import type { OriginalIdentity } from "./generated";
import { useAuthStore } from "@/stores/authStore";

export type { OriginalIdentity } from "./generated";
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
const MAX_BYTES = 512 * 1024 ** 2;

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

function parseDownloadPath(path: string): { path: string; resource: OriginalResource } {
  if (typeof path !== "string" || !path.startsWith("/api/v1/")) invalidPath();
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
  return { path: expected.slice("/api/v1".length), resource };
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
  const dedupeKey = JSON.stringify([owner.userId, owner.sessionId, downloadPath]);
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
  for (const job of downloads) if (!isOriginalOwnerCurrent(job.owner)) job.cancel();
});
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    unbindOwner();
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
  const { path } = parseDownloadPath(downloadPath);
  const owner = requireOwner(options);
  const addressed = parseContentAddressedQuery(downloadPath);
  if (addressed) {
    const cached = await readVerifiedCachedBlob(owner, addressed.contentId, addressed.sha256);
    if (cached) {
      if (!isOriginalOwnerCurrent(owner)) throw aborted();
      options.signal?.throwIfAborted();
      return cached;
    }
  }
  const dedupeKey = JSON.stringify([owner.userId, owner.sessionId, downloadPath]);
  let entry = inflightOriginalBytes.get(dedupeKey);
  if (!entry || entry.controller.signal.aborted || !isOriginalOwnerCurrent(entry.owner)) {
    const controller = new AbortController();
    const created: InflightOriginalBytes = {
      owner,
      controller,
      consumers: 0,
      settled: false,
      promise: null!,
    };
    created.promise = scheduleDownload({ ...options, owner, signal: controller.signal }, (signal) =>
      apiClient.silentGetBlob(path, { signal, cache: "no-store" }),
    )
      .then((blob) => {
        if (addressed) {
          writeVerifiedCachedBlob(owner, addressed.contentId, addressed.sha256, blob);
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
        if (!isOriginalOwnerCurrent(owner)) finish(aborted());
        else finish(null, blob);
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
  const hint = readVerifiedResourceHint(owner, imagePath);
  const cachedBlob = hint
    ? await readVerifiedCachedBlob(owner, hint.contentId, hint.sha256, hint.sizeBytes)
    : null;
  const conditionalHeaders: Record<string, string> =
    hint && cachedBlob
      ? {
          "If-None-Match": `"sha256:${hint.sha256}"`,
          "X-If-Original-Content-Id": hint.contentId,
        }
      : {};

  return scheduleDownload({ ...options, owner }, async (signal) => {
    const response = await apiClient.silentGetResponse(imagePath, {
      signal,
      cache: "no-store",
      redirect: "error",
      headers: conditionalHeaders,
    });
    try {
      const ownerKind = response.headers.get("X-Original-Owner-Kind");
      const contentId = response.headers.get("X-Original-Content-Id") ?? "";
      const sha256 = response.headers.get("X-Content-SHA256") ?? "";
      if (response.status === 304 && hint && cachedBlob) {
        const sizeHeader = response.headers.get("X-Original-Size-Bytes") ?? String(hint.sizeBytes);
        if (
          (ownerKind !== "dataset_asset" && ownerKind !== "task_original") ||
          contentId !== hint.contentId ||
          sha256 !== hint.sha256 ||
          !/^\d+$/.test(sizeHeader)
        )
          invalidPath();
        const identity = validateIdentity(resource, {
          content_id: contentId,
          owner_kind: ownerKind,
          sha256,
          size_bytes: Number(sizeHeader),
          media_type: "image",
          verification_state: "verified",
          original_availability: "unchecked",
          download_path: `/api/v1${path}?content_id=${contentId}&sha256=${sha256}`,
        });
        checkLength(cachedBlob, identity);
        return { identity, blob: cachedBlob };
      }
      const length = response.headers.get("Content-Length");
      if (
        response.status !== 200 ||
        (ownerKind !== "dataset_asset" && ownerKind !== "task_original") ||
        length === null ||
        !/^\d+$/.test(length)
      )
        invalidPath();
      const identity = validateIdentity(resource, {
        content_id: contentId,
        owner_kind: ownerKind,
        sha256,
        size_bytes: Number(length),
        media_type: "image",
        verification_state: "verified",
        original_availability: "unchecked",
        download_path: `/api/v1${path}?content_id=${contentId}&sha256=${sha256}`,
      });
      requireDownloadSize(identity.size_bytes);
      const blob = await readOriginalImageBody(response, identity.size_bytes);
      checkLength(blob, identity);
      writeVerifiedCachedBlob(owner, identity.content_id, identity.sha256, blob);
      writeVerifiedResourceHint(owner, imagePath, {
        contentId: identity.content_id,
        sha256: identity.sha256,
        ownerKind: identity.owner_kind as "dataset_asset" | "task_original",
        sizeBytes: identity.size_bytes,
      });
      return { identity, blob };
    } catch (error) {
      if (error instanceof ApiError) {
        error.requestPath = imagePath;
        const requestId = response.headers.get("x-request-id");
        if (requestId) error.headers = { "x-request-id": requestId };
      }
      throw error;
    } finally {
      if (!response.bodyUsed) await response.body?.cancel();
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
