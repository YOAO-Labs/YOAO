import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getProjectMock = vi.fn();
const getAccessMock = vi.fn();
const getPreferencesMock = vi.fn();
const getTaskMock = vi.fn();
const getAnnotationsMock = vi.fn();
const getPointCloudManifestMock = vi.fn();
const readOriginalBytesMock = vi.fn();

vi.mock("@/api/projects", () => ({
  projectsApi: {
    get: (...args: unknown[]) => getProjectMock(...args),
    getAccess: (...args: unknown[]) => getAccessMock(...args),
  },
}));

vi.mock("@/api/auth", () => ({
  authApi: {
    getPreferences: (...args: unknown[]) => getPreferencesMock(...args),
  },
}));

vi.mock("@/api/tasks", () => ({
  tasksApi: {
    get: (...args: unknown[]) => getTaskMock(...args),
    getAnnotations: (...args: unknown[]) => getAnnotationsMock(...args),
    getPointCloudManifest: (...args: unknown[]) => getPointCloudManifestMock(...args),
  },
}));

vi.mock("@/api/originals", () => ({
  captureOriginalOwner: () => ({ userId: "user-1", sessionId: "session-1" }),
  isOriginalOwnerCurrent: () => true,
  isOriginalDownloadPath: (path: string) => path.startsWith("/api/v1/files/tasks/"),
  originalResourcePath: () => "/files/tasks/00000000-0000-4000-8000-000000000001/original",
  readOriginalBytes: (...args: unknown[]) => readOriginalBytesMock(...args),
}));

vi.mock("@/api/pointCloudOriginals", () => ({
  pointCloudManifestQueryKey: (taskId: string | null) => ["task-point-cloud-manifest", taskId],
}));

vi.mock("@/pages/Workbench/stages/stageModules", () => ({
  preloadStageKind: vi.fn(),
  readCachedProjectStageKind: () => null,
  writeCachedProjectStageKind: vi.fn(),
}));

import { startWorkbenchRoutePrefetch } from "./workbenchBootstrap";

const PROJECT_ID = "00000000-0000-4000-8000-000000000010";
const TASK_ID = "00000000-0000-4000-8000-000000000001";
const ORIGINAL_URL = `/api/v1/files/tasks/${TASK_ID}/original?content_id=00000000-0000-4000-8000-000000000002&sha256=${"a".repeat(64)}`;

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

describe("startWorkbenchRoutePrefetch 3D point cloud LOD guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getProjectMock.mockResolvedValue({ id: PROJECT_ID, type_key: "lidar" });
    getAccessMock.mockResolvedValue({ capabilities: ["task.read"] });
    getPreferencesMock.mockResolvedValue({ preferences: {} });
    getTaskMock.mockResolvedValue({
      id: TASK_ID,
      project_id: PROJECT_ID,
      file_type: "point_cloud",
    });
    getAnnotationsMock.mockResolvedValue([]);
    readOriginalBytesMock.mockResolvedValue(new Blob());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips eager raw original download when point_cloud_lod_url is available", async () => {
    getPointCloudManifestMock.mockResolvedValue({
      task_id: TASK_ID,
      point_cloud_url: ORIGINAL_URL,
      point_cloud_lod_url: `yoao-asset://local/tasks/${TASK_ID}/point-cloud/lod?permit=prm_1`,
      cameras: [],
    });

    const queryClient = new QueryClient();
    const stop = startWorkbenchRoutePrefetch(queryClient, {
      projectId: PROJECT_ID,
      mode: "annotate",
      search: `?task=${TASK_ID}`,
    });
    await flushMicrotasks();
    stop();

    expect(getPointCloudManifestMock).toHaveBeenCalledWith(TASK_ID, expect.any(Object));
    expect(readOriginalBytesMock).not.toHaveBeenCalled();
  });

  it("prefetches raw original bytes when point_cloud_lod_url is absent", async () => {
    getPointCloudManifestMock.mockResolvedValue({
      task_id: TASK_ID,
      point_cloud_url: ORIGINAL_URL,
      point_cloud_lod_url: null,
      cameras: [],
    });

    const queryClient = new QueryClient();
    const stop = startWorkbenchRoutePrefetch(queryClient, {
      projectId: PROJECT_ID,
      mode: "annotate",
      search: `?task=${TASK_ID}`,
    });
    await flushMicrotasks();
    stop();

    expect(readOriginalBytesMock).toHaveBeenCalledWith(ORIGINAL_URL, {
      owner: { userId: "user-1", sessionId: "session-1" },
      priority: "active",
    });
  });
});
