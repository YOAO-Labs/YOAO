import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { OriginalIdentity, OriginalOwner } from "@/api/originals";
import type { OriginalVideoLease, VideoOriginalResource } from "@/api/originalVideo";

const TASK_A = "11111111-1111-4111-8111-111111111111";
const TASK_B = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";
const SESSION_ID = "44444444-4444-4444-8444-444444444444";

const apiMocks = vi.hoisted(() => ({
  describeOriginal: vi.fn(),
  prepareOriginalVideo: vi.fn(),
  probeOriginalVideo: vi.fn(),
}));

vi.mock("@/api/originals", async () => {
  const actual = await vi.importActual<typeof import("@/api/originals")>("@/api/originals");
  return {
    ...actual,
    describeOriginal: apiMocks.describeOriginal,
  };
});

vi.mock("@/api/originalVideo", async () => {
  const actual = await vi.importActual<typeof import("@/api/originalVideo")>("@/api/originalVideo");
  return {
    ...actual,
    prepareOriginalVideo: apiMocks.prepareOriginalVideo,
    probeOriginalVideo: apiMocks.probeOriginalVideo,
  };
});

import { useAuthStore } from "@/stores/authStore";
import {
  prefetchOriginalVideoLease,
  retainOriginalVideoWarmScope,
  useOriginalVideoPlayback,
} from "./useOriginalVideoPlayback";

function makeIdentity(taskId: string): OriginalIdentity {
  const contentId = taskId;
  const sha = "a".repeat(64);
  return {
    content_id: contentId,
    sha256: sha,
    size_bytes: 1024,
    owner_kind: "task_original",
    verification_state: "verified",
    original_availability: "unchecked",
    media_type: "video",
    download_path: `/api/v1/files/tasks/${taskId}/original?content_id=${contentId}&sha256=${sha}`,
  };
}

function makeLease(
  leaseId: string,
  taskId: string,
  owner: OriginalOwner,
): OriginalVideoLease & { release: ReturnType<typeof vi.fn> } {
  const release = vi.fn().mockResolvedValue(undefined);
  return {
    leaseId,
    mediaPath: `/api/v1/media/original-playback/${leaseId}`,
    expiresAt: Date.now() + 120_000,
    identity: makeIdentity(taskId),
    owner,
    release,
    retireOnUnload: vi.fn(),
  };
}

function setAuth(token: string) {
  localStorage.setItem("token", token);
  useAuthStore.setState({
    token,
    sessionId: SESSION_ID,
    user: { id: USER_ID } as never,
  });
}

describe("useOriginalVideoPlayback warm lease lifecycle", () => {
  const owner: OriginalOwner = { userId: USER_ID, sessionId: SESSION_ID };

  beforeEach(() => {
    vi.clearAllMocks();
    setAuth("token-1");
    retainOriginalVideoWarmScope()();
  });

  afterEach(() => {
    retainOriginalVideoWarmScope()();
    localStorage.clear();
  });

  it("reuses warm leases during in-workbench task switching and releases all leases when leaving the scope", async () => {
    const leaseA = makeLease("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", TASK_A, owner);
    const leaseB = makeLease("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", TASK_B, owner);
    apiMocks.describeOriginal.mockImplementation(async (resource: VideoOriginalResource) =>
      makeIdentity(resource.kind === "task" ? resource.taskId : TASK_A),
    );
    apiMocks.prepareOriginalVideo.mockImplementation(async (resource: VideoOriginalResource) =>
      resource.kind === "task" && resource.taskId === TASK_B ? leaseB : leaseA,
    );

    const releaseScope = retainOriginalVideoWarmScope();
    try {
      const first = renderHook(() =>
        useOriginalVideoPlayback({
          resource: { kind: "task", taskId: TASK_A },
          identityPath: `/api/v1/files/tasks/${TASK_A}/original-identity`,
          video: null,
          playbackActive: false,
        }),
      );
      await waitFor(() => expect(first.result.current.mediaPath).toBe(leaseA.mediaPath));

      prefetchOriginalVideoLease({ kind: "task", taskId: TASK_B }, owner);
      await waitFor(() => expect(apiMocks.prepareOriginalVideo).toHaveBeenCalledTimes(2));

      first.unmount();
      expect(leaseA.release).not.toHaveBeenCalled();

      const reopened = renderHook(() =>
        useOriginalVideoPlayback({
          resource: { kind: "task", taskId: TASK_A },
          identityPath: `/api/v1/files/tasks/${TASK_A}/original-identity`,
          video: null,
          playbackActive: false,
        }),
      );
      expect(reopened.result.current.mediaPath).toBe(leaseA.mediaPath);
      expect(apiMocks.prepareOriginalVideo).toHaveBeenCalledTimes(2);

      reopened.unmount();
      expect(leaseA.release).not.toHaveBeenCalled();
      expect(leaseB.release).not.toHaveBeenCalled();
    } finally {
      releaseScope();
    }

    expect(leaseA.release).toHaveBeenCalledTimes(1);
    expect(leaseB.release).toHaveBeenCalledTimes(1);
  });

  it("releases leases immediately on unmount outside any warm scope or after token refresh", async () => {
    const leaseA = makeLease("cccccccc-cccc-4ccc-8ccc-cccccccccccc", TASK_A, owner);
    const leaseB = makeLease("dddddddd-dddd-4ddd-8ddd-dddddddddddd", TASK_B, owner);
    apiMocks.describeOriginal.mockImplementation(async (resource: VideoOriginalResource) =>
      makeIdentity(resource.kind === "task" ? resource.taskId : TASK_A),
    );
    apiMocks.prepareOriginalVideo.mockImplementation(async (resource: VideoOriginalResource) =>
      resource.kind === "task" && resource.taskId === TASK_B ? leaseB : leaseA,
    );

    const standalone = renderHook(() =>
      useOriginalVideoPlayback({
        resource: { kind: "task", taskId: TASK_A },
        identityPath: `/api/v1/files/tasks/${TASK_A}/original-identity`,
        video: null,
        playbackActive: false,
      }),
    );
    await waitFor(() => expect(standalone.result.current.mediaPath).toBe(leaseA.mediaPath));
    standalone.unmount();
    expect(leaseA.release).toHaveBeenCalledTimes(1);

    const releaseScope = retainOriginalVideoWarmScope();
    try {
      const active = renderHook(() =>
        useOriginalVideoPlayback({
          resource: { kind: "task", taskId: TASK_B },
          identityPath: `/api/v1/files/tasks/${TASK_B}/original-identity`,
          video: null,
          playbackActive: false,
        }),
      );
      await waitFor(() => expect(active.result.current.mediaPath).toBe(leaseB.mediaPath));

      act(() => {
        setAuth("token-2");
      });
      active.unmount();
      expect(leaseB.release).toHaveBeenCalledTimes(1);
    } finally {
      releaseScope();
    }
  });

  it("retires stashed warm leases and aborts inflight prefetches when the auth token refreshes", async () => {
    const leaseA = makeLease("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", TASK_A, owner);
    let aborted = false;
    apiMocks.describeOriginal.mockImplementation(
      async (resource: VideoOriginalResource, options?: { signal?: AbortSignal }) => {
        if (resource.kind === "task" && resource.taskId === TASK_B) {
          return new Promise<OriginalIdentity>((_resolve, reject) => {
            options?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        return makeIdentity(TASK_A);
      },
    );
    apiMocks.prepareOriginalVideo.mockResolvedValue(leaseA);

    prefetchOriginalVideoLease({ kind: "task", taskId: TASK_A }, owner);
    await waitFor(() => expect(apiMocks.prepareOriginalVideo).toHaveBeenCalledTimes(1));

    prefetchOriginalVideoLease({ kind: "task", taskId: TASK_B }, owner);
    await waitFor(() => expect(apiMocks.describeOriginal).toHaveBeenCalledTimes(2));

    act(() => {
      setAuth("token-2");
    });

    expect(leaseA.release).toHaveBeenCalledTimes(1);
    expect(aborted).toBe(true);
  });
});
