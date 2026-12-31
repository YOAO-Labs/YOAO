import { apiClient, ApiError } from "./client";
import type { OriginalPlaybackLease, VideoPlaybackIdentity } from "@yoao/api-types";
import {
  captureOriginalOwner,
  describeOriginal,
  isOriginalOwnerCurrent,
  originalResourcePath,
  type OriginalIdentity,
  type OriginalOwner,
  type OriginalResource,
} from "./originals";
import { useAuthStore } from "@/stores/authStore";

export type VideoOriginalResource = Exclude<OriginalResource, { kind: "camera" }>;
export interface OriginalVideoLease {
  leaseId: string;
  mediaPath: string;
  expiresAt: number;
  identity: OriginalIdentity;
  owner: OriginalOwner;
  release(): Promise<void>;
  retireOnUnload(): void;
}
interface PrepareOptions {
  owner?: OriginalOwner;
  signal?: AbortSignal;
  identity?: OriginalIdentity;
  playback?: VideoPlaybackIdentity | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RETIREMENT_PREFIX = "yoao:original-video-retirement:";
const SHA = /^[0-9a-f]{64}$/;
const MAX_BYTES = 5 * 1024 ** 3;
const leases = new WeakMap<
  OriginalVideoLease,
  {
    released: boolean;
    token: string;
    representation: Pick<OriginalIdentity, "size_bytes" | "sha256">;
  }
>();
const attemptedRetirements = new Map<string, Promise<void> | null>();

export function originalVideoBusyMessage(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return;
  const detail =
    error.detailRaw && typeof error.detailRaw === "object" && "code" in error.detailRaw
      ? String((error.detailRaw as { code?: unknown }).code ?? "")
      : "";
  const code = error.code || detail;
  if (error.status === 409 && (code === "content_busy" || code === "storage_original_busy")) {
    return "原视频记录暂时繁忙，请稍后点击「重新准备视频」。";
  }
  if (error.status !== 429) return;
  switch (code) {
    case "video_playback_preparing":
      return "服务器正在核验这个视频，请稍后点击「重新准备视频」。";
    case "video_playback_capacity_exceeded":
    case "video_playback_lease_capacity_exceeded":
      return "视频播放名额已满。请关闭闲置的视频工作台，或稍后点击「重新准备视频」。";
    case "snapshot_capacity_exceeded":
      return "服务器正在读取其他原件，请稍后点击「重新准备视频」。";
  }
}

function invalid(): never {
  throw new ApiError(409, "原视频身份或播放路径无效，请刷新后重试");
}
function aborted(): DOMException {
  return new DOMException("原视频请求已取消或登录会话已变更", "AbortError");
}
function current(owner: OriginalOwner, signal?: AbortSignal): string {
  signal?.throwIfAborted();
  if (!isOriginalOwnerCurrent(owner)) throw aborted();
  return useAuthStore.getState().token!;
}
function resourcePath(resource: VideoOriginalResource): string {
  if (resource?.kind !== "task" && resource?.kind !== "item") invalid();
  const identifiers =
    resource.kind === "task" ? [resource.taskId] : [resource.datasetId, resource.itemId];
  if (identifiers.some((value) => typeof value !== "string" || !UUID.test(value))) invalid();
  return originalResourcePath(resource);
}
function validateIdentity(path: string, value: OriginalIdentity): OriginalIdentity {
  if (
    !value ||
    typeof value.content_id !== "string" ||
    !UUID.test(value.content_id) ||
    typeof value.sha256 !== "string" ||
    !SHA.test(value.sha256) ||
    !Number.isSafeInteger(value.size_bytes) ||
    value.size_bytes < 0 ||
    !["dataset_asset", "task_original"].includes(value.owner_kind) ||
    (!path.startsWith("/files/tasks/") && value.owner_kind !== "dataset_asset") ||
    value.verification_state !== "verified" ||
    value.original_availability !== "unchecked" ||
    typeof value.media_type !== "string" ||
    value.download_path !== `/api/v1${path}?content_id=${value.content_id}&sha256=${value.sha256}`
  )
    invalid();
  if (value.media_type !== "video") throw new ApiError(415, "仅视频原件支持原生播放");
  if (value.size_bytes > MAX_BYTES) throw new ApiError(413, "原视频超过 5 GiB 播放上限");
  return Object.freeze({ ...value });
}
function leaseId(value: unknown): string | null {
  return typeof value === "string" && UUID.test(value) ? value : null;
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

function retireLease(url: string, token: string, body: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    try {
      const request = new XMLHttpRequest();
      request.open("DELETE", url);
      request.setRequestHeader("Content-Type", "application/json");
      request.setRequestHeader("Authorization", `Bearer ${token}`);
      request.setRequestHeader("Prefer", "ignore-missing");
      request.timeout = 5_000;
      request.onloadend = () => resolve(request.status === 204);
      request.send(body);
    } catch {
      resolve(false);
    }
  });
}

async function retireLeaseOnUnload(url: string, token: string, body: string): Promise<boolean> {
  try {
    const response = await fetch(url, {
      method: "DELETE",
      keepalive: true,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        Prefer: "ignore-missing",
      },
      body,
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
    });
    return response.status === 204;
  } catch {
    return false;
  }
}

interface Retirement extends OriginalOwner {
  resource: VideoOriginalResource;
  expiresAt: number;
}

function forgetRetirement(key: string): void {
  try {
    sessionStorage.removeItem(key);
  } catch {
    attemptedRetirements.set(key, null);
    return;
  }
  attemptedRetirements.delete(key);
}

function recoverRetirements(owner: OriginalOwner, token: string): Promise<void[]> | undefined {
  const recovering: Promise<void>[] = [];
  let keys: string[];
  try {
    keys = Object.keys(sessionStorage);
  } catch {
    return;
  }
  for (const key of keys) {
    if (!key.startsWith(RETIREMENT_PREFIX)) continue;
    const id = leaseId(key.slice(RETIREMENT_PREFIX.length));
    if (!id) continue;
    let record: Partial<Retirement> | null;
    try {
      const raw = sessionStorage.getItem(key);
      if (raw === null) continue;
      record = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!record || typeof record.expiresAt !== "number" || !Number.isFinite(record.expiresAt))
      continue;
    if (record.expiresAt <= Date.now()) {
      forgetRetirement(key);
      continue;
    }
    if (record.userId !== owner.userId || record.sessionId !== owner.sessionId || !record.resource)
      continue;
    let path: string;
    try {
      path = resourcePath(record.resource);
    } catch {
      continue;
    }
    const pending = attemptedRetirements.get(key);
    if (pending === null) continue;
    const attempt =
      pending ??
      retireLease(
        `/api/v1${path}-playback/${id}`,
        token,
        JSON.stringify({ session_id: owner.sessionId }),
      ).then((acknowledged) => {
        if (acknowledged) forgetRetirement(key);
        else if (attemptedRetirements.has(key)) attemptedRetirements.set(key, null);
      });
    attemptedRetirements.set(key, attempt);
    recovering.push(attempt);
  }
  if (recovering.length) return Promise.all(recovering);
}

interface Releaser {
  release(): Promise<void>;
  retireOnUnload(): void;
}

function releaser(path: string, id: string, token: string, record: Retirement): Releaser {
  const url = `/api/v1${path}-playback/${id}`;
  const body = JSON.stringify({ session_id: record.sessionId });
  const key = `${RETIREMENT_PREFIX}${id}`;
  let pending: Promise<void> | undefined;
  let settled = false;
  let unloading = false;
  const remember = () => {
    if (!Number.isFinite(record.expiresAt) || record.expiresAt <= Date.now()) return;
    try {
      sessionStorage.setItem(key, JSON.stringify(record));
    } catch {
      return;
    }
    attemptedRetirements.set(key, null);
  };
  const conclude = (acknowledged: boolean) => {
    if (!acknowledged) return;
    settled = true;
    forgetRetirement(key);
  };
  const authToken = () =>
    isOriginalOwnerCurrent(record) ? (useAuthStore.getState().token ?? token) : token;
  return {
    release: () => {
      if (!pending) {
        if (settled) return Promise.resolve();
        remember();
        pending = retireLease(url, authToken(), body).then(conclude);
      }
      return pending;
    },
    retireOnUnload: () => {
      if (settled || unloading) return;
      unloading = true;
      remember();
      void retireLeaseOnUnload(url, authToken(), body).then(conclude);
    },
  };
}

export async function prepareOriginalVideo(
  resource: VideoOriginalResource,
  options: PrepareOptions = {},
): Promise<OriginalVideoLease> {
  const path = resourcePath(resource);
  const ownedResource: VideoOriginalResource =
    resource.kind === "task"
      ? { kind: "task", taskId: resource.taskId }
      : { kind: "item", datasetId: resource.datasetId, itemId: resource.itemId };
  const captured = options.owner ?? captureOriginalOwner();
  if (!captured || !UUID.test(captured.sessionId)) throw aborted();
  const owner = Object.freeze({ ...captured });
  current(owner, options.signal);
  const identity = validateIdentity(
    path,
    options.identity ?? (await describeOriginal(ownedResource, { owner, signal: options.signal })),
  );
  const playback = options.playback && Object.freeze({ ...options.playback });
  if (
    playback &&
    (resource.kind !== "task" ||
      !UUID.test(playback.generation_id) ||
      !SHA.test(playback.sha256) ||
      !Number.isSafeInteger(playback.size_bytes) ||
      playback.size_bytes <= 0 ||
      playback.size_bytes > MAX_BYTES)
  )
    invalid();
  const recovery = recoverRetirements(owner, current(owner, options.signal));
  if (recovery) await recovery;
  let tokenRetries = 0;
  let capacityRetries = 0;
  for (;;) {
    const token = current(owner, options.signal);
    let result: OriginalPlaybackLease | undefined;
    let failure: unknown;
    try {
      result = await apiClient.silentPost<OriginalPlaybackLease>(
        `${path}-playback`,
        {
          content_id: identity.content_id,
          sha256: identity.sha256,
          session_id: owner.sessionId,
          playback_generation_id: playback?.generation_id,
        },
        {
          cache: "no-store",
          redirect: "error",
          credentials: "same-origin",
        },
      );
    } catch (error) {
      failure = error;
    }
    const id = leaseId(result?.lease_id);
    const expiresAt = typeof result?.expires_at === "string" ? Date.parse(result.expires_at) : NaN;
    const release = id
      ? releaser(path, id, token, {
          userId: owner.userId,
          sessionId: owner.sessionId,
          resource: ownedResource,
          expiresAt,
        })
      : undefined;
    let latest: string;
    try {
      latest = current(owner, options.signal);
    } catch (error) {
      if (release) void release.release();
      throw error;
    }
    if (latest !== token) {
      if (release) void release.release();
      if (tokenRetries++ === 0) continue;
      throw aborted();
    }
    if (failure !== undefined) {
      if (originalVideoBusyMessage(failure) && capacityRetries < 3) {
        const baseDelayMs = failure instanceof ApiError && failure.status === 409 ? 150 : 1000;
        await delay(options.signal, baseDelayMs * 2 ** capacityRetries++);
        continue;
      }
      throw failure;
    }
    if (
      !id ||
      result?.media_path !== `/api/v1/media/original-playback/${id}` ||
      !Number.isFinite(expiresAt) ||
      expiresAt <= Date.now()
    ) {
      if (release) void release.release();
      invalid();
    }
    const state = { released: false, token, representation: playback ?? identity };
    const lease: OriginalVideoLease = Object.freeze({
      leaseId: id,
      mediaPath: result.media_path,
      expiresAt,
      identity,
      owner,
      release: () => {
        state.released = true;
        return release!.release();
      },
      retireOnUnload: () => {
        state.released = true;
        release!.retireOnUnload();
      },
    });
    leases.set(lease, state);
    return lease;
  }
}

export async function probeOriginalVideo(
  lease: OriginalVideoLease,
  options: { signal?: AbortSignal } = {},
): Promise<"valid" | "expired"> {
  const state = leases.get(lease);
  if (!state) invalid();
  const token = current(lease.owner, options.signal);
  if (state.released || state.token !== token) return "expired";
  const response = await fetch(lease.mediaPath, {
    method: "HEAD",
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    signal: options.signal,
  });
  if (current(lease.owner, options.signal) !== token) throw aborted();
  if (state.released || response.status === 410) return "expired";
  if (response.status !== 200)
    throw new ApiError(response.status, "原视频播放校验失败，请检查访问权限后重试");
  if (
    response.headers.get("Content-Length") !== String(state.representation.size_bytes) ||
    response.headers.get("X-Content-SHA256") !== state.representation.sha256 ||
    response.headers.get("ETag") !== `"sha256:${state.representation.sha256}"`
  )
    throw new ApiError(409, "原视频播放内容身份不匹配，请刷新后重试");
  return "valid";
}
