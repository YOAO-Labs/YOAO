import type { QueryClient } from "@tanstack/react-query";
import { authApi } from "@/api/auth";
import {
  captureOriginalOwner,
  isOriginalDownloadPath,
  isOriginalOwnerCurrent,
  originalResourcePath,
  readOriginalBytes,
} from "@/api/originals";
import { pointCloudManifestQueryKey } from "@/api/pointCloudOriginals";
import { projectsApi } from "@/api/projects";
import { tasksApi } from "@/api/tasks";
import { videoDerivativeOwnerKey } from "@/api/videoDerivatives";
import { videoTrackerApi } from "@/api/videoTracker";
import { prefetchOriginalVideoLease } from "@/hooks/useOriginalVideoPlayback";
import { projectAccessQueryKey } from "@/hooks/useProjectAccess";
import { annotationQueryKey } from "@/hooks/useTasks";
import {
  projectOptions,
  taskListOptions,
  taskOptions,
  workbenchQueueParams,
} from "@/hooks/workbenchOpeningQueries";
import type { WorkbenchMode } from "@/pages/Workbench/modes/types";
import { NARROW_WORKBENCH_QUERY } from "@/utils/workbenchNavigation";
import {
  preloadStageKind,
  readCachedProjectStageKind,
  writeCachedProjectStageKind,
} from "@/pages/Workbench/stages/stageModules";
import type { StageKind } from "@/pages/Workbench/stages/types";
import { userPreferencesQueryKey } from "@/pages/Workbench/state/useUserPreferences";
import type { TaskResponse } from "@/types";
import { loadOriginalImage } from "@/utils/originalImageLoad";
import { readVerifiedResourceHint } from "@/utils/verifiedAssetCache";
import { parseWorkbenchDiscussionRequest } from "@/utils/workbenchNavigation";

export const loadWorkbenchPage = () =>
  import("@/pages/Workbench/WorkbenchPage").then((m) => ({ default: m.WorkbenchPage }));

function stageKindFromProjectType(typeKey: string | undefined): StageKind {
  return typeKey === "lidar" ? "3d" : typeKey === "video-track" ? "video" : "image";
}

function isDirectVerifiedImageTask(item: TaskResponse, projectId: string): boolean {
  return (
    item.project_id === projectId &&
    item.file_type === "image" &&
    item.storage_mode !== "reference" &&
    !item.image_pyramid &&
    Boolean(item.original_identity_path)
  );
}

export function startWorkbenchRoutePrefetch(
  queryClient: QueryClient,
  options: {
    projectId: string;
    mode: WorkbenchMode;
    search: string;
    releaseOnDispose?: boolean;
  },
): () => void {
  const { projectId, mode, search, releaseOnDispose = true } = options;
  let active = true;
  const disposers: Array<() => void> = [];
  void loadWorkbenchPage().catch(() => undefined);

  const params = new URLSearchParams(search);
  const task = params.get("task");
  const batch = params.get("batch");
  const discussion = parseWorkbenchDiscussionRequest(params);
  const owner = captureOriginalOwner();
  const startedAssets = new Set<string>();
  const prefetchedAnnotations = new Set<string>();

  if (owner) {
    void queryClient
      .prefetchQuery({
        queryKey: projectAccessQueryKey(projectId, owner.userId),
        queryFn: ({ signal }) => projectsApi.getAccess(projectId, { signal }),
        staleTime: 30_000,
      })
      .catch(() => undefined);
    void queryClient
      .prefetchQuery({
        queryKey: userPreferencesQueryKey(owner.userId),
        queryFn: () => authApi.getPreferences(),
        staleTime: 5 * 60 * 1000,
      })
      .catch(() => undefined);
  }

  const prefetchAnnotations = (taskId: string | null, includeCameraMembers = false) => {
    const key = `${taskId ?? ""}:${includeCameraMembers ? "mm" : "base"}`;
    if (!active || !taskId || prefetchedAnnotations.has(key)) return;
    prefetchedAnnotations.add(key);
    void queryClient
      .prefetchQuery({
        queryKey: annotationQueryKey(taskId, null, includeCameraMembers),
        queryFn: ({ signal }) =>
          includeCameraMembers
            ? tasksApi.getAnnotations(taskId, { includeCameraMembers: true }, { signal })
            : tasksApi.getAnnotations(taskId, undefined, { signal }),
        staleTime: 30_000,
      })
      .catch(() => undefined);
  };

  const startStageAssets = (
    kind: StageKind,
    taskIdForAsset: string | null,
    verifiedImageOk: boolean,
  ) => {
    preloadStageKind(kind);
    if (!active || !taskIdForAsset || !owner || discussion.status === "invalid") return;
    const assetKey = `${kind}:${taskIdForAsset}`;
    if (startedAssets.has(assetKey)) return;

    if (kind === "image" && mode !== "review" && discussion.status === "none") {
      if (!verifiedImageOk) return;
      startedAssets.add(assetKey);
      const load = loadOriginalImage({ kind: "task", taskId: taskIdForAsset }, owner);
      if (releaseOnDispose) {
        disposers.push(() => load.dispose());
      } else {
        void load.ready.finally(() => load.dispose()).catch(() => undefined);
      }
      void load.ready.catch(() => undefined);
      return;
    }

    if (kind === "video") {
      startedAssets.add(assetKey);
      const videoOwnerKey = videoDerivativeOwnerKey();
      if (videoOwnerKey) {
        void queryClient
          .prefetchQuery({
            queryKey: ["task-video-manifest", videoOwnerKey, taskIdForAsset],
            queryFn: ({ signal }) => tasksApi.getVideoManifest(taskIdForAsset, { signal }),
            staleTime: 60_000,
          })
          .catch(() => undefined);
      }
      prefetchOriginalVideoLease({ kind: "task", taskId: taskIdForAsset }, owner);
      void queryClient
        .prefetchQuery({
          queryKey: ["video-segments", taskIdForAsset],
          queryFn: ({ signal }) => videoTrackerApi.segments(taskIdForAsset, { signal }),
          staleTime: 30_000,
        })
        .catch(() => undefined);
      return;
    }

    if (kind === "3d") {
      if (typeof document !== "undefined" && document.querySelector("[data-scene-playback]")) {
        return;
      }
      startedAssets.add(assetKey);
      void queryClient
        .fetchQuery({
          queryKey: pointCloudManifestQueryKey(taskIdForAsset),
          queryFn: ({ signal }) => tasksApi.getPointCloudManifest(taskIdForAsset, { signal }),
          staleTime: 60_000,
        })
        .then((manifest) => {
          if (!active || !isOriginalOwnerCurrent(owner)) return;
          if (
            !manifest.point_cloud_lod_url &&
            manifest.point_cloud_url &&
            isOriginalDownloadPath(manifest.point_cloud_url)
          ) {
            void readOriginalBytes(manifest.point_cloud_url, {
              owner,
              priority: "active",
            }).catch(() => undefined);
          }
          const orderedCameras = [...(manifest.cameras ?? [])].sort((a, b) => {
            const rank = (role: string) =>
              role.includes("front_left")
                ? 0
                : role === "camera_front" || role.endsWith("_front")
                  ? 1
                  : role.includes("front")
                    ? 2
                    : 3;
            return rank(a.role ?? "") - rank(b.role ?? "");
          });
          const cameraUrls = orderedCameras
            .map((cam) => cam.image_url)
            .filter((url): url is string => Boolean(url && isOriginalDownloadPath(url)))
            .slice(0, 2);
          if (cameraUrls.length > 0) {
            void import("@/pages/Workbench/stages/three-d/pointCloudAssetCache")
              .then(({ prefetchCameraImageAddresses }) => {
                if (active && isOriginalOwnerCurrent(owner)) {
                  prefetchCameraImageAddresses(cameraUrls, "active");
                }
              })
              .catch(() => undefined);
          }
        })
        .catch(() => undefined);
    }
  };

  const cachedKind = readCachedProjectStageKind(projectId);
  if (cachedKind) {
    const hasImageHint =
      cachedKind === "image" &&
      Boolean(
        task &&
        owner &&
        readVerifiedResourceHint(
          owner,
          `${originalResourcePath({ kind: "task", taskId: task })}-image`,
        ),
      );
    startStageAssets(cachedKind, task, hasImageHint);
    if (cachedKind !== "video" && task && discussion.status !== "invalid") {
      prefetchAnnotations(task, cachedKind === "3d");
    }
  }

  const projectPromise = queryClient.fetchQuery(projectOptions(projectId));
  let taskPromise: Promise<TaskResponse | undefined> | null = null;
  let queueFirstTaskPromise: Promise<TaskResponse | undefined> | null = null;

  if (task && discussion.status !== "invalid") {
    taskPromise = queryClient.fetchQuery(taskOptions(task)).catch(() => undefined);
  } else if (!task) {
    queueFirstTaskPromise = queryClient
      .fetchInfiniteQuery(taskListOptions(projectId, workbenchQueueParams(mode, batch)))
      .then((data) => {
        const first = data.pages[0]?.items[0];
        if (!active || !first) return undefined;
        if (cachedKind) {
          if (cachedKind !== "video") prefetchAnnotations(first.id, cachedKind === "3d");
          startStageAssets(
            cachedKind,
            first.id,
            cachedKind === "image" && isDirectVerifiedImageTask(first, projectId),
          );
        }
        return first;
      })
      .catch(() => undefined);
  }

  void projectPromise
    .then((projectData) => {
      if (!active) return;
      const kind = stageKindFromProjectType(projectData.type_key);
      writeCachedProjectStageKind(projectId, kind);
      if (kind !== "video" && task && discussion.status !== "invalid") {
        prefetchAnnotations(task, kind === "3d");
      }
      if (kind !== "image") {
        if (task) {
          startStageAssets(kind, task, false);
        } else if (queueFirstTaskPromise) {
          void queueFirstTaskPromise
            .then((first) => {
              if (!active || !first) return;
              if (kind !== "video") prefetchAnnotations(first.id, kind === "3d");
              startStageAssets(kind, first.id, false);
            })
            .catch(() => undefined);
        }
      } else if (task && taskPromise) {
        void taskPromise
          .then((item) => {
            if (
              !active ||
              !item ||
              item.id !== task ||
              !isDirectVerifiedImageTask(item, projectId)
            ) {
              return;
            }
            startStageAssets("image", task, true);
          })
          .catch(() => undefined);
      } else if (!task && queueFirstTaskPromise) {
        void queueFirstTaskPromise
          .then((first) => {
            if (!active || !first) return;
            prefetchAnnotations(first.id);
            if (isDirectVerifiedImageTask(first, projectId)) {
              startStageAssets("image", first.id, true);
            }
          })
          .catch(() => undefined);
      }
    })
    .catch(() => undefined);

  return () => {
    active = false;
    for (const dispose of disposers) dispose();
  };
}

const WORKBENCH_ROUTE_RE = /^\/projects\/([^/]+)\/(annotate|review)(?:\/|$)/;

export function bootstrapWorkbenchRoute(queryClient: QueryClient): void {
  if (typeof window === "undefined") return;
  if (
    typeof window.matchMedia === "function" &&
    window.matchMedia(NARROW_WORKBENCH_QUERY).matches
  ) {
    return;
  }
  const match = WORKBENCH_ROUTE_RE.exec(window.location.pathname);
  if (!match) return;
  const owner = captureOriginalOwner();
  if (!owner) return;
  const [, projectId, rawMode] = match;
  startWorkbenchRoutePrefetch(queryClient, {
    projectId,
    mode: rawMode === "review" ? "review" : "annotate",
    search: window.location.search,
    releaseOnDispose: false,
  });
}
