import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { predictionsApi } from "@/api/predictions";
import { tasksApi } from "@/api/tasks";
import { videoTrackerApi } from "@/api/videoTracker";
import * as originalVideoPlayback from "@/hooks/useOriginalVideoPlayback";
import { useAuthStore } from "@/stores/authStore";
import type { TaskResponse } from "@/types";
import {
  markWorkbenchPrimaryAssetReady,
  resetWorkbenchPrimaryAssetReady,
} from "../workbenchReadySignal";
import { useWorkbenchPrefetchAndOffline } from "./useWorkbenchPrefetchAndOffline";

function makeTask(id: string, fileType: "image" | "video"): TaskResponse {
  return {
    id,
    display_id: `T-${id}`,
    project_id: "proj-1",
    file_name: fileType === "video" ? `${id}.mp4` : `${id}.png`,
    file_type: fileType,
    original_identity_path: `/files/tasks/${id}/original`,
    status: "pending",
    priority: 0,
    total_annotations: 0,
    total_predictions: 0,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  } as unknown as TaskResponse;
}

function Harness({ tasks, taskId }: { tasks: TaskResponse[]; taskId: string }) {
  useWorkbenchPrefetchAndOffline({
    mode: "annotate",
    stageKind: "video",
    projectId: "proj-1",
    taskId,
    meUserId: "user-1",
    tasks,
    debouncedConf: 0.5,
    videoCollaborationEnabled: false,
    imageReadPending: false,
    history: {
      push: vi.fn(),
      undo: vi.fn(),
      redo: vi.fn(),
      clear: vi.fn(),
      canUndo: false,
      canRedo: false,
    } as never,
  });
  return null;
}

describe("useWorkbenchPrefetchAndOffline mixed media guard", () => {
  beforeEach(() => {
    localStorage.setItem("token", "test-token");
    useAuthStore.setState({
      token: "test-token",
      sessionId: "sess-1",
      user: { id: "user-1" } as never,
    });
    markWorkbenchPrimaryAssetReady("video-1");
  });

  afterEach(() => {
    localStorage.removeItem("token");
    resetWorkbenchPrimaryAssetReady();
    vi.restoreAllMocks();
  });

  it("prefetches video manifest, lease, and segments only for neighboring video tasks, never neighboring image tasks", async () => {
    const manifestSpy = vi.spyOn(tasksApi, "getVideoManifest").mockResolvedValue({} as never);
    const segmentsSpy = vi.spyOn(videoTrackerApi, "segments").mockResolvedValue({
      collaboration_enabled: false,
      segments: [],
    } as never);
    const leaseSpy = vi
      .spyOn(originalVideoPlayback, "prefetchOriginalVideoLease")
      .mockImplementation(() => {});
    vi.spyOn(tasksApi, "getAnnotations").mockResolvedValue([] as never);
    vi.spyOn(predictionsApi, "listByTask").mockResolvedValue({
      items: [],
      next_cursor: null,
      has_more: false,
    } as never);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const view = render(
      <Harness
        taskId="video-1"
        tasks={[
          makeTask("image-prev", "image"),
          makeTask("video-1", "video"),
          makeTask("image-next", "image"),
          makeTask("video-next", "video"),
        ]}
      />,
      { wrapper },
    );

    await waitFor(() => {
      expect(manifestSpy).toHaveBeenCalledWith("video-next", expect.anything());
      expect(segmentsSpy).toHaveBeenCalledWith("video-next", expect.anything());
      expect(leaseSpy).toHaveBeenCalledWith(
        { kind: "task", taskId: "video-next" },
        { userId: "user-1", sessionId: "sess-1" },
      );
    });

    expect(manifestSpy).not.toHaveBeenCalledWith("image-prev", expect.anything());
    expect(manifestSpy).not.toHaveBeenCalledWith("image-next", expect.anything());
    expect(segmentsSpy).not.toHaveBeenCalledWith("image-prev", expect.anything());
    expect(segmentsSpy).not.toHaveBeenCalledWith("image-next", expect.anything());
    expect(leaseSpy).not.toHaveBeenCalledWith(
      { kind: "task", taskId: "image-prev" },
      expect.anything(),
    );
    expect(leaseSpy).not.toHaveBeenCalledWith(
      { kind: "task", taskId: "image-next" },
      expect.anything(),
    );
    view.unmount();
  });
});
