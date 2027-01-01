import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "@/stores/authStore";
import { useWorkbenchImageSource } from "./useWorkbenchImageSource";

type HookTask = NonNullable<Parameters<typeof useWorkbenchImageSource>[0]>;

const verifiedCalls: Array<string | null> = [];
const referenceDigest = "a".repeat(64);
const managedDigest = "b".repeat(64);
let verifiedPath: string | null = null;

vi.mock("@/hooks/useVerifiedImage", () => ({
  formatVerifiedContentErrorReceipt: () => null,
  useVerifiedImage: (path: string | null) => {
    verifiedCalls.push(path);
    const ready = !!path && path === verifiedPath;
    return {
      url: ready ? "blob:reference" : null,
      image: null,
      ready,
      error: path && !ready ? "图片格式或大小超出当前原地引用支持范围" : null,
      errorReceipt: null,
      retry: vi.fn(),
    };
  },
}));

vi.mock("@/hooks/useOriginalImage", () => ({
  useOriginalImage: (resource: unknown) => ({
    url: resource ? "blob:managed" : null,
    sha256: resource ? managedDigest : null,
    image: null,
    ready: !!resource,
    error: null,
    errorReceipt: null,
    version: 0,
    retry: vi.fn(),
  }),
}));

function makeWrapper() {
  useAuthStore.setState({ user: { id: "user-1" } as never, sessionId: "session-1" });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

function makeTask(fileType: "image" | "video" | "point_cloud"): HookTask {
  return {
    id: `task-${fileType}`,
    project_id: "proj-1",
    dataset_item_id: `item-${fileType}`,
    file_name:
      fileType === "video" ? "sample.mp4" : fileType === "point_cloud" ? "frame.ply" : "photo.jpg",
    file_path: "__aap_reference__/abc",
    file_type: fileType,
    storage_mode: "reference",
    content_sha256: referenceDigest,
    status: "pending",
    version: 1,
    created_at: "2026-12-21T00:00:00Z",
    updated_at: "2026-12-21T00:00:00Z",
  } as unknown as HookTask;
}

describe("useWorkbenchImageSource reference modality gating", () => {
  const { user, sessionId } = useAuthStore.getState();
  afterEach(() => {
    cleanup();
    verifiedPath = null;
    useAuthStore.setState({ user, sessionId });
  });

  it("binds only to a ready reference read or the managed original's own verified digest", () => {
    const reference = makeTask("image");
    const { result, rerender } = renderHook((task: HookTask) => useWorkbenchImageSource(task), {
      initialProps: reference,
      wrapper: makeWrapper(),
    });
    expect(result.current.verifiedSha256).toBeNull();
    verifiedPath = `/files/tasks/task-image/content?sha256=${referenceDigest}`;
    rerender(reference);
    expect(result.current.verifiedSha256).toBe(referenceDigest);
    rerender({ ...reference, content_sha256: "c".repeat(64) });
    expect(result.current.verifiedSha256).toBeNull();

    rerender({ ...reference, storage_mode: "managed" });
    expect(result.current.verifiedSha256).toBe(managedDigest);
    expect(result.current.source).toMatchObject({ kind: "single", url: "blob:managed" });
  });

  it("does not request image /content or block stage for reference video and point_cloud tasks", () => {
    verifiedCalls.length = 0;

    const { result: videoRes } = renderHook(
      () => useWorkbenchImageSource(makeTask("video"), "owner-1", "task-video", "task-video"),
      { wrapper: makeWrapper() },
    );
    expect(videoRes.current.contentBlockedReason).toBeNull();
    expect(videoRes.current.contentPending).toBe(false);

    const { result: pcRes } = renderHook(
      () =>
        useWorkbenchImageSource(
          makeTask("point_cloud"),
          "owner-2",
          "task-point_cloud",
          "task-point_cloud",
        ),
      { wrapper: makeWrapper() },
    );
    expect(pcRes.current.contentBlockedReason).toBeNull();
    expect(pcRes.current.contentPending).toBe(false);
    expect(verifiedCalls.every((call) => call === null)).toBe(true);

    renderHook(
      () => useWorkbenchImageSource(makeTask("image"), "owner-3", "task-image", "task-image"),
      { wrapper: makeWrapper() },
    );
    expect(verifiedCalls.some((call) => call?.includes("/files/tasks/task-image/content"))).toBe(
      true,
    );
  });
});
