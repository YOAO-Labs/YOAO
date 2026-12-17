import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { ApiError } from "@/api/client";
import type { VideoPlaybackIdentity } from "@/api/generated";
import {
  captureOriginalOwner,
  describeOriginal,
  isOriginalOwnerCurrent,
  originalResourcePath,
  type OriginalIdentity,
  type OriginalOwner,
} from "@/api/originals";
import {
  originalVideoBusyMessage,
  prepareOriginalVideo,
  probeOriginalVideo,
  type OriginalVideoLease,
  type VideoOriginalResource,
} from "@/api/originalVideo";
import { useAuthStore } from "@/stores/authStore";
import {
  deleteVerifiedResourceHint,
  readVerifiedResourceHint,
  writeVerifiedResourceHint,
} from "@/utils/verifiedAssetCache";

type Status = "idle" | "preparing" | "ready" | "refreshing" | "error";
interface Snapshot {
  mediaPath: string | undefined;
  identity: OriginalIdentity | null;
  contentKey: string | null;
  status: Status;
  error: string | null;
}
const idle: Snapshot = {
  mediaPath: undefined,
  identity: null,
  contentKey: null,
  status: "idle",
  error: null,
};
const liveSessions = new Set<VideoSession>();

interface WarmVideoEntry {
  owner: OriginalOwner;
  identity: OriginalIdentity;
  lease: OriginalVideoLease;
  token: string | null;
}

const MAX_WARM_VIDEO_LEASES = 4;
let activeWarmScopes = 0;
const warmVideoLeases = new Map<string, WarmVideoEntry>();
const inflightVideoPrefetch = new Map<
  string,
  {
    owner: OriginalOwner;
    token: string | null;
    controller: AbortController;
    promise: Promise<WarmVideoEntry | null>;
  }
>();

function warmVideoKey(owner: OriginalOwner, resource: VideoOriginalResource): string {
  return JSON.stringify([owner.userId, owner.sessionId, originalResourcePath(resource)]);
}

function clearWarmVideoLeases(onUnload = false): void {
  for (const job of inflightVideoPrefetch.values()) {
    job.controller.abort();
  }
  inflightVideoPrefetch.clear();
  for (const entry of warmVideoLeases.values()) {
    if (onUnload) entry.lease.retireOnUnload();
    else void entry.lease.release();
  }
  warmVideoLeases.clear();
}

export function retainOriginalVideoWarmScope(): () => void {
  activeWarmScopes += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeWarmScopes = Math.max(0, activeWarmScopes - 1);
    if (activeWarmScopes === 0) clearWarmVideoLeases(false);
  };
}

function stashWarmVideoLease(
  owner: OriginalOwner,
  resource: VideoOriginalResource,
  identity: OriginalIdentity,
  lease: OriginalVideoLease,
  token: string | null,
): boolean {
  if (
    !isOriginalOwnerCurrent(owner) ||
    !token ||
    token !== useAuthStore.getState().token ||
    lease.expiresAt <= Date.now() + 15_000
  ) {
    return false;
  }
  const key = warmVideoKey(owner, resource);
  const existing = warmVideoLeases.get(key);
  if (existing && existing.lease !== lease) {
    void existing.lease.release();
    warmVideoLeases.delete(key);
  }
  warmVideoLeases.set(key, { owner, identity, lease, token });
  while (warmVideoLeases.size > MAX_WARM_VIDEO_LEASES) {
    const oldest = warmVideoLeases.entries().next().value as [string, WarmVideoEntry] | undefined;
    if (!oldest) break;
    warmVideoLeases.delete(oldest[0]);
    void oldest[1].lease.release();
  }
  return true;
}

function takeWarmVideoLeaseSync(
  owner: OriginalOwner,
  resource: VideoOriginalResource,
): WarmVideoEntry | null {
  if (!isOriginalOwnerCurrent(owner)) return null;
  const key = warmVideoKey(owner, resource);
  const entry = warmVideoLeases.get(key);
  if (!entry) return null;
  warmVideoLeases.delete(key);
  if (
    !isOriginalOwnerCurrent(entry.owner) ||
    entry.lease.expiresAt <= Date.now() + 5_000 ||
    entry.token !== useAuthStore.getState().token
  ) {
    void entry.lease.release();
    return null;
  }
  return entry;
}

async function takeInflightVideoPrefetch(
  owner: OriginalOwner,
  resource: VideoOriginalResource,
  signal: AbortSignal,
): Promise<WarmVideoEntry | null> {
  const key = warmVideoKey(owner, resource);
  const job = inflightVideoPrefetch.get(key);
  if (!job || !isOriginalOwnerCurrent(job.owner)) return null;
  const entry = await new Promise<WarmVideoEntry | null>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    void job.promise.then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(null);
      },
    );
  });
  if (!entry) return null;
  const taken = takeWarmVideoLeaseSync(owner, resource);
  return taken ?? null;
}

function videoHintPath(resource: VideoOriginalResource): string {
  return `${originalResourcePath(resource)}-video`;
}

function saveVideoIdentityHint(
  owner: OriginalOwner,
  resource: VideoOriginalResource,
  identity: OriginalIdentity,
): void {
  if (identity.media_type !== "video") return;
  writeVerifiedResourceHint(owner, videoHintPath(resource), {
    ownerKind: identity.owner_kind,
    contentId: identity.content_id,
    sha256: identity.sha256,
    sizeBytes: identity.size_bytes,
    downloadPath: identity.download_path,
  });
}

function readVideoIdentityHint(
  owner: OriginalOwner,
  resource: VideoOriginalResource,
): OriginalIdentity | null {
  const hint = readVerifiedResourceHint(owner, videoHintPath(resource));
  if (!hint || typeof hint.downloadPath !== "string" || !hint.downloadPath) return null;
  return Object.freeze({
    owner_kind: hint.ownerKind,
    content_id: hint.contentId,
    sha256: hint.sha256,
    size_bytes: hint.sizeBytes,
    media_type: "video",
    verification_state: "verified",
    original_availability: "unchecked",
    download_path: hint.downloadPath,
  });
}

export function prefetchOriginalVideoLease(
  resource: VideoOriginalResource,
  owner: OriginalOwner,
): void {
  if (!isOriginalOwnerCurrent(owner)) return;
  const key = warmVideoKey(owner, resource);
  if (warmVideoLeases.has(key) || inflightVideoPrefetch.has(key)) return;
  const token = useAuthStore.getState().token;
  if (!token) return;
  const controller = new AbortController();
  const promise = (async (): Promise<WarmVideoEntry | null> => {
    try {
      const hinted = readVideoIdentityHint(owner, resource);
      let identity: OriginalIdentity;
      let lease: OriginalVideoLease;
      if (hinted) {
        try {
          identity = hinted;
          lease = await prepareOriginalVideo(resource, {
            owner,
            signal: controller.signal,
            identity,
          });
        } catch (error) {
          if (controller.signal.aborted || !isOriginalOwnerCurrent(owner)) return null;
          if (!(error instanceof ApiError) || error.status !== 409) throw error;
          deleteVerifiedResourceHint(owner, videoHintPath(resource));
          identity = Object.freeze({
            ...(await describeOriginal(resource, { owner, signal: controller.signal })),
          });
          if (controller.signal.aborted || !isOriginalOwnerCurrent(owner)) return null;
          saveVideoIdentityHint(owner, resource, identity);
          lease = await prepareOriginalVideo(resource, {
            owner,
            signal: controller.signal,
            identity,
          });
        }
      } else {
        identity = Object.freeze({
          ...(await describeOriginal(resource, { owner, signal: controller.signal })),
        });
        if (controller.signal.aborted || !isOriginalOwnerCurrent(owner)) return null;
        saveVideoIdentityHint(owner, resource, identity);
        lease = await prepareOriginalVideo(resource, {
          owner,
          signal: controller.signal,
          identity,
        });
      }
      if (
        controller.signal.aborted ||
        !isOriginalOwnerCurrent(owner) ||
        token !== useAuthStore.getState().token
      ) {
        void lease.release();
        return null;
      }
      if (!stashWarmVideoLease(owner, resource, identity, lease, token)) {
        void lease.release();
        return null;
      }
      return { owner, identity, lease, token };
    } catch {
      return null;
    } finally {
      if (inflightVideoPrefetch.get(key)?.controller === controller) {
        inflightVideoPrefetch.delete(key);
      }
    }
  })();
  inflightVideoPrefetch.set(key, { owner, token, controller, promise });
}

useAuthStore.subscribe(() => {
  const currentToken = useAuthStore.getState().token;
  for (const [key, entry] of warmVideoLeases) {
    if (!isOriginalOwnerCurrent(entry.owner) || entry.token !== currentToken) {
      warmVideoLeases.delete(key);
      void entry.lease.release();
    }
  }
  for (const [key, job] of inflightVideoPrefetch) {
    if (!isOriginalOwnerCurrent(job.owner) || job.token !== currentToken) {
      job.controller.abort();
      inflightVideoPrefetch.delete(key);
    }
  }
});

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => clearWarmVideoLeases(true));
}
const BACKGROUND_IDLE_MS = 10 * 60_000;

function sourceMatches(video: HTMLVideoElement, path: string): boolean {
  const source = video.getAttribute("src");
  return source === path || source === new URL(path, window.location.href).href;
}
function detach(video: HTMLVideoElement | null, path: string | undefined): void {
  if (!video || !path || !sourceMatches(video, path)) return;
  video.pause();
  video.removeAttribute("src");
  video.load();
}
function message(error: unknown): string {
  const busy = originalVideoBusyMessage(error);
  if (busy) return busy;
  if (error instanceof ApiError)
    return error.message || "原视频播放准备失败，请检查权限或连接后重试";
  if (error instanceof Error && error.name === "AbortError") return "原视频请求已取消，请重试";
  return "原视频播放准备失败，请检查连接后重试";
}

class VideoSession {
  snapshot: Snapshot = idle;
  video: HTMLVideoElement | null = null;
  private lease: OriginalVideoLease | null = null;
  private retiring = new Set<OriginalVideoLease>();
  private closing = false;
  private disposed = false;
  private operation: Promise<void> | null = null;
  private probe: Promise<void> | null = null;
  private request: AbortController | null = null;
  private probeRequest: AbortController | null = null;
  private renewTimer: ReturnType<typeof setTimeout> | undefined;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private backgroundTimer: ReturnType<typeof setTimeout> | undefined;
  private waitingForVisibility = false;
  private playbackActive = false;
  private renewNotBefore = 0;
  private resumeWanted = false;
  private cancelRevision = 0;
  private operationCancelRevision = 0;
  private recoveryAttempts = 0;
  private preparedToken: string | null = null;
  private unsubscribe: () => void;

  constructor(
    readonly key: string,
    private resource: VideoOriginalResource,
    private identityPath: string,
    private owner: OriginalOwner,
    private publish: (value: Snapshot) => void,
    private invalidated: () => void,
    private playback?: VideoPlaybackIdentity | null,
  ) {
    liveSessions.add(this);
    this.unsubscribe = useAuthStore.subscribe(this.checkOwner);
    window.addEventListener("storage", this.onStorage);
    window.addEventListener("focus", this.foreground);
    window.addEventListener("pagehide", this.onPageHide);
    document.addEventListener("visibilitychange", this.onVisibilityChange);

    if (
      !this.playback &&
      this.identityPath === `/api/v1${originalResourcePath(this.resource)}-identity`
    ) {
      const warm = takeWarmVideoLeaseSync(this.owner, this.resource);
      if (warm) {
        this.lease = warm.lease;
        this.preparedToken = warm.token;
        this.snapshot = {
          identity: warm.identity,
          contentKey: JSON.stringify([
            this.owner.userId,
            this.owner.sessionId,
            this.resource,
            warm.identity.content_id,
            warm.identity.sha256,
          ]),
          mediaPath: warm.lease.mediaPath,
          status: "ready",
          error: null,
        };
        this.schedule(warm.lease, undefined);
      }
    }
  }
  private alive(): boolean {
    return !this.disposed && !this.closing && isOriginalOwnerCurrent(this.owner);
  }
  private checkOwner = (): void => {
    if (!this.alive()) {
      this.dispose();
      this.invalidated();
    }
  };
  private onStorage = (event: StorageEvent): void => {
    if (event.storageArea && event.storageArea !== localStorage) return;
    if (event.key === null || event.key === "token" || event.key === "auth-storage")
      this.checkOwner();
  };
  private update(fields: Partial<Snapshot>): void {
    if (!this.alive()) return;
    this.snapshot = { ...this.snapshot, ...fields };
    this.publish(this.snapshot);
  }
  private clearTimers(): void {
    clearTimeout(this.renewTimer);
    clearTimeout(this.expiryTimer);
    this.renewTimer = undefined;
    this.expiryTimer = undefined;
  }
  private releaseCurrent(rememberPlaying = true): void {
    const lease = this.lease;
    if (!lease) return;
    if (
      rememberPlaying &&
      this.cancelRevision === this.operationCancelRevision &&
      this.video &&
      sourceMatches(this.video, lease.mediaPath)
    )
      this.resumeWanted = !this.video.paused && !this.video.ended;
    detach(this.video, lease.mediaPath);
    this.lease = null;
    this.clearTimers();
    if (this.closing) {
      lease.retireOnUnload();
      return;
    }
    this.retiring.add(lease);
    void lease.release().finally(() => this.retiring.delete(lease));
  }
  private onPageHide = (event: PageTransitionEvent): void => {
    if (event.persisted || this.closing) return;
    this.closing = true;
    this.request?.abort();
    this.probeRequest?.abort();
    detach(this.video, this.lease?.mediaPath);
    const leases = this.lease ? [...this.retiring, this.lease] : [...this.retiring];
    this.lease = null;
    this.retiring.clear();
    clearTimeout(this.backgroundTimer);
    this.clearTimers();
    for (const lease of leases) lease.retireOnUnload();
  };
  private fail(error: unknown): void {
    this.releaseCurrent();
    this.update({ mediaPath: undefined, status: "error", error: message(error) });
  }
  bind(video: HTMLVideoElement | null): void {
    if (this.video === video) return;
    this.video?.removeEventListener("leavepictureinpicture", this.checkBackground);
    detach(this.video, this.lease?.mediaPath);
    this.video = video;
    if (this.disposed) {
      detach(video, this.snapshot.mediaPath);
      return;
    }
    video?.addEventListener("leavepictureinpicture", this.checkBackground);
  }
  setPlaybackActive(active: boolean): void {
    this.playbackActive = active;
    this.checkBackground();
  }
  private backgroundIdle(): boolean {
    return (
      document.visibilityState === "hidden" &&
      !this.playbackActive &&
      (!this.video || (this.video.paused && document.pictureInPictureElement !== this.video))
    );
  }
  private deferUntilVisible(): void {
    this.waitingForVisibility = true;
    this.releaseCurrent();
    this.update({ status: "preparing", mediaPath: undefined, error: null });
  }
  private checkBackground = (): void => {
    clearTimeout(this.backgroundTimer);
    if (!this.backgroundIdle() || !this.alive() || !this.lease) return;
    this.backgroundTimer = setTimeout(() => {
      if (this.alive() && this.lease && this.backgroundIdle()) this.deferUntilVisible();
    }, BACKGROUND_IDLE_MS);
  };
  private onVisibilityChange = (): void => {
    this.checkBackground();
    this.foreground();
  };
  private assertCurrent(signal: AbortSignal): void {
    signal.throwIfAborted();
    if (!this.alive()) throw new DOMException("登录会话已变更", "AbortError");
  }
  prepare = (): void => {
    void this.start();
  };
  private start(refreshIdentity = false): Promise<void> {
    if (!this.alive() || this.operation) return this.operation ?? Promise.resolve();
    if (this.backgroundIdle()) {
      this.deferUntilVisible();
      return Promise.resolve();
    }
    this.waitingForVisibility = false;
    const controller = new AbortController();
    this.request = controller;
    const revision = this.cancelRevision;
    this.operationCancelRevision = revision;
    this.update({ status: this.lease ? "refreshing" : "preparing", error: null });
    const operation = (async () => {
      await Promise.resolve();
      let candidate: OriginalVideoLease | null = null;
      try {
        this.assertCurrent(controller.signal);
        if (this.identityPath !== `/api/v1${originalResourcePath(this.resource)}-identity`)
          throw new ApiError(409, "原视频身份查询路径无效，请刷新任务后重试");
        if (!this.playback && !refreshIdentity && !this.lease) {
          const warm =
            takeWarmVideoLeaseSync(this.owner, this.resource) ??
            (await takeInflightVideoPrefetch(this.owner, this.resource, controller.signal));
          this.assertCurrent(controller.signal);
          if (warm) {
            this.lease = warm.lease;
            this.preparedToken = warm.token;
            this.update({
              identity: warm.identity,
              contentKey: JSON.stringify([
                this.owner.userId,
                this.owner.sessionId,
                this.resource,
                warm.identity.content_id,
                warm.identity.sha256,
              ]),
              mediaPath: warm.lease.mediaPath,
              status: "ready",
              error: null,
            });
            this.schedule(warm.lease, undefined);
            this.checkBackground();
            return;
          }
        }
        let identity = this.snapshot.identity;
        if (!identity || refreshIdentity) {
          identity = await describeOriginal(this.resource, {
            owner: this.owner,
            signal: controller.signal,
          });
          this.assertCurrent(controller.signal);
          identity = Object.freeze({ ...identity });
          saveVideoIdentityHint(this.owner, this.resource, identity);
          this.update({
            identity,
            contentKey: JSON.stringify([
              this.owner.userId,
              this.owner.sessionId,
              this.resource,
              identity.content_id,
              identity.sha256,
              ...(this.playback ? [this.playback.generation_id] : []),
            ]),
          });
        }
        candidate = await prepareOriginalVideo(this.resource, {
          owner: this.owner,
          signal: controller.signal,
          identity,
          playback: this.playback,
        });
        this.assertCurrent(controller.signal);
        if (this.waitingForVisibility && this.backgroundIdle()) {
          void candidate.release();
          return;
        }
        const previousExpiry = this.lease?.expiresAt;
        this.releaseCurrent(this.cancelRevision === revision);
        this.lease = candidate;
        candidate = null;
        this.preparedToken = useAuthStore.getState().token;
        this.update({ mediaPath: this.lease.mediaPath, status: "ready", error: null });
        this.schedule(this.lease, previousExpiry);
        this.checkBackground();
      } catch (error) {
        if (candidate) {
          if (this.closing) candidate.retireOnUnload();
          else void candidate.release();
        }
        if (!controller.signal.aborted && this.alive() && !this.waitingForVisibility) {
          if (
            !refreshIdentity &&
            this.lease &&
            this.lease.expiresAt > Date.now() &&
            this.preparedToken === useAuthStore.getState().token &&
            originalVideoBusyMessage(error)
          ) {
            this.renewNotBefore = this.lease.expiresAt;
            this.update({ status: "ready" });
          } else this.fail(error);
        }
      } finally {
        if (this.request === controller) {
          this.request = null;
          this.operation = null;
        }
      }
    })();
    this.operation = operation;
    return operation;
  }
  private schedule(lease: OriginalVideoLease, previousExpiry?: number): void {
    this.clearTimers();
    const now = Date.now();
    const capped =
      lease.expiresAt - now <= 30_000 ||
      (previousExpiry !== undefined && lease.expiresAt <= previousExpiry + 1000);
    this.renewNotBefore = capped ? lease.expiresAt : lease.expiresAt - 30_000;
    this.renewTimer = setTimeout(
      () => {
        if (this.alive() && this.lease === lease) void this.start();
      },
      Math.max(1, this.renewNotBefore - now),
    );
    this.expiryTimer = setTimeout(
      () => {
        if (!this.alive() || this.lease !== lease) return;
        this.releaseCurrent();
        this.update({ mediaPath: undefined, status: "preparing" });
        void this.start();
      },
      Math.max(1, lease.expiresAt - now),
    );
  }
  private foreground = (): void => {
    if (document.visibilityState === "hidden" || !this.alive()) return;
    if (this.waitingForVisibility) {
      this.waitingForVisibility = false;
      void this.start();
      return;
    }
    if (!this.lease) return;
    if (Date.now() < this.renewNotBefore) return;
    if (Date.now() >= this.lease.expiresAt) {
      if (!this.operation) this.operationCancelRevision = this.cancelRevision;
      this.releaseCurrent();
      this.update({ mediaPath: undefined, status: "preparing" });
    }
    void this.start();
  };
  recover = (): void => {
    if (!this.alive() || this.operation || this.probe || !this.lease) return;
    const lease = this.lease;
    const controller = new AbortController();
    this.probeRequest = controller;
    const tokenChanged = this.preparedToken !== useAuthStore.getState().token;
    const operation = (async () => {
      await Promise.resolve();
      try {
        this.assertCurrent(controller.signal);
        const result = tokenChanged
          ? "expired"
          : await probeOriginalVideo(lease, { signal: controller.signal });
        this.assertCurrent(controller.signal);
        if (this.lease !== lease) return;
        if (result === "valid")
          throw new ApiError(415, "原视频已通过内容校验，但浏览器无法解码或播放此视频");
        if (this.recoveryAttempts >= 2)
          throw new ApiError(410, "原视频租约连续失效，请检查服务状态后手动重试");
        this.recoveryAttempts++;
        this.operationCancelRevision = this.cancelRevision;
        this.releaseCurrent();
        this.update({ mediaPath: undefined, status: "preparing", error: null });
        await this.start();
      } catch (error) {
        if (!controller.signal.aborted && this.alive() && this.lease === lease) {
          if (this.preparedToken !== useAuthStore.getState().token && this.recoveryAttempts < 2) {
            this.recoveryAttempts++;
            this.operationCancelRevision = this.cancelRevision;
            this.releaseCurrent();
            this.update({ mediaPath: undefined, status: "preparing", error: null });
            await this.start();
          } else this.fail(error);
        }
      } finally {
        if (this.probeRequest === controller) {
          this.probeRequest = null;
          this.probe = null;
        }
      }
    })();
    this.probe = operation;
  };
  retry = (): void => {
    if (!this.alive() || this.operation || this.probe) return;
    this.recoveryAttempts = 0;
    void this.start(true);
  };
  cancelResume = (): void => {
    this.cancelRevision++;
    this.resumeWanted = false;
  };
  isSourceReady = (): boolean => {
    const lease = this.lease;
    const video = this.video;
    return !!(
      this.alive() &&
      lease &&
      lease.expiresAt > Date.now() &&
      video &&
      !video.error &&
      video.readyState >= 2 &&
      sourceMatches(video, lease.mediaPath) &&
      video.currentSrc === new URL(lease.mediaPath, window.location.href).href
    );
  };
  onPrimed = (): void => {
    if (!this.isSourceReady()) return;
    this.recoveryAttempts = 0;
    if (!this.resumeWanted || !this.video) return;
    this.resumeWanted = false;
    void this.video.play().catch(() => undefined);
  };
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.request?.abort();
    this.probeRequest?.abort();
    clearTimeout(this.backgroundTimer);
    this.video?.removeEventListener("leavepictureinpicture", this.checkBackground);
    this.clearTimers();
    const stashed =
      activeWarmScopes > 0 &&
      !this.closing &&
      this.lease &&
      this.snapshot.identity &&
      isOriginalOwnerCurrent(this.owner) &&
      this.preparedToken === useAuthStore.getState().token &&
      stashWarmVideoLease(
        this.owner,
        this.resource,
        this.snapshot.identity,
        this.lease,
        this.preparedToken,
      );
    if (stashed) {
      if (this.video) {
        this.video.removeAttribute("src");
        this.video.load();
      }
      this.lease = null;
    } else {
      this.releaseCurrent(false);
    }
    this.unsubscribe();
    window.removeEventListener("storage", this.onStorage);
    window.removeEventListener("focus", this.foreground);
    window.removeEventListener("pagehide", this.onPageHide);
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    liveSessions.delete(this);
  }
}

if (import.meta.hot)
  import.meta.hot.dispose(() => {
    for (const session of liveSessions) session.dispose();
  });

export function useOriginalVideoPlayback({
  resource,
  identityPath,
  playback,
  video,
  playbackActive,
}: {
  resource: VideoOriginalResource | null;
  identityPath: string | null | undefined;
  playback?: VideoPlaybackIdentity | null;
  video: HTMLVideoElement | null;
  playbackActive: boolean;
}) {
  const userId = useAuthStore((state) => state.user?.id);
  const sessionId = useAuthStore((state) => state.sessionId);
  const token = useAuthStore((state) => state.token);
  const [revision, setRevision] = useState(0);
  const owner = captureOriginalOwner();
  const resourceKey =
    resource?.kind === "task"
      ? JSON.stringify(["task", resource.taskId])
      : resource?.kind === "item"
        ? JSON.stringify(["item", resource.datasetId, resource.itemId])
        : "null";
  const enabled = !!resource && !!identityPath && !!owner && !!token;
  const key = JSON.stringify([
    userId,
    sessionId,
    resourceKey,
    identityPath,
    playback,
    enabled,
    revision,
  ]);
  const session = useRef<VideoSession | null>(null);
  const [rendered, setRendered] = useState<{ key: string; value: Snapshot }>({ key, value: idle });

  useLayoutEffect(() => {
    if (!enabled) return;
    const captured = captureOriginalOwner();
    if (!captured || !resource || !identityPath) return;
    const ownedResource: VideoOriginalResource =
      resource.kind === "task"
        ? { kind: "task", taskId: resource.taskId }
        : { kind: "item", datasetId: resource.datasetId, itemId: resource.itemId };
    const owned = new VideoSession(
      key,
      ownedResource,
      identityPath,
      { ...captured },
      (value) => {
        if (session.current === owned) setRendered({ key, value });
      },
      () => setRevision((value) => value + 1),
      playback,
    );
    session.current = owned;
    owned.bind(video);
    if (owned.snapshot.status === "ready") {
      setRendered({ key, value: owned.snapshot });
    } else {
      owned.prepare();
    }
    return () => {
      if (session.current === owned) session.current = null;
      owned.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const value = rendered.key === key && enabled ? rendered.value : idle;
  useLayoutEffect(() => {
    session.current?.bind(video);
  }, [video, value.mediaPath]);
  useLayoutEffect(() => {
    session.current?.setPlaybackActive(playbackActive);
  }, [key, playbackActive]);
  const invoke = useCallback(
    (action: "retry" | "recover" | "onPrimed" | "cancelResume") => {
      const current = session.current;
      if (current?.key === key) current[action]();
    },
    [key],
  );
  const retry = useCallback(() => invoke("retry"), [invoke]);
  const recover = useCallback(() => invoke("recover"), [invoke]);
  const onPrimed = useCallback(() => invoke("onPrimed"), [invoke]);
  const cancelResume = useCallback(() => invoke("cancelResume"), [invoke]);
  const isSourceReady = useCallback(
    () => session.current?.key === key && session.current.isSourceReady(),
    [key],
  );
  return { ...value, retry, recover, onPrimed, cancelResume, isSourceReady };
}
