import { useCallback, useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useToastStore } from "@/components/ui/Toast";
import { captureOriginalOwner, isOriginalOwnerCurrent, originalOwnerKey } from "@/api/originals";
import { predictionsApi } from "@/api/predictions";
import { projectsApi } from "@/api/projects";
import { tasksApi } from "@/api/tasks";
import { projectAccessQueryKey } from "@/hooks/useProjectAccess";
import { useAuthStore } from "@/stores/authStore";
import type { TaskResponse } from "@/types";
import { readOriginalImage } from "@/utils/originalImageCache";
import type { StageKind } from "../../stages/types";
import { imageTileDeviceBudget, singleImageFitsDecodedBudget } from "../../stage/imagePyramid";
import { loadAbortableImage } from "../../stage/useAbortableImage";
import { LARGE_IMAGE_TILES_ENABLED } from "../../stage/useWorkbenchImageSource";
import type { OfflineOp } from "../offlineQueue";
import { TASK_NAVIGATION_SETTLE_MS } from "../taskNavigation";
import type { useAnnotationHistory } from "../useAnnotationHistory";
import {
  useWorkbenchOfflineQueue,
  type FlushAuthorizationOutcome,
} from "../useWorkbenchOfflineQueue";
import { classifyAccessLookupError } from "../useWorkbenchShellModel.helpers";

export interface UseWorkbenchPrefetchAndOfflineParams {
  mode: "annotate" | "review";
  stageKind: StageKind;
  projectId: string | undefined;
  taskId: string | undefined;
  meUserId: string | undefined;
  tasks: TaskResponse[];
  debouncedConf: number;
  videoCollaborationEnabled: boolean;
  imageReadPending: boolean;
  history: ReturnType<typeof useAnnotationHistory>;
}

export function useWorkbenchPrefetchAndOffline({
  mode,
  stageKind,
  projectId,
  taskId,
  meUserId,
  tasks,
  debouncedConf,
  videoCollaborationEnabled,
  imageReadPending,
  history,
}: UseWorkbenchPrefetchAndOfflineParams) {
  const pushToast = useToastStore((state) => state.push);
  const queryClient = useQueryClient();

  useEffect(() => {
    const idx = tasks.findIndex((t) => t.id === taskId);
    if (idx < 0 || (stageKind === "image" && imageReadPending)) return;
    const controller = new AbortController();
    const imageOwner = captureOriginalOwner();
    const imageCurrent = () => !controller.signal.aborted && isOriginalOwnerCurrent(imageOwner);
    const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    const budget = imageTileDeviceBudget(memory).retainedBytes;
    const prefetch = (t: TaskResponse | undefined, next: boolean) => {
      if (!t) return;
      if (!videoCollaborationEnabled) {
        queryClient.prefetchQuery({
          queryKey: ["annotations", t.id],
          queryFn: () => tasksApi.getAnnotations(t.id, undefined, { signal: controller.signal }),
        });
      }
      queryClient.prefetchInfiniteQuery({
        queryKey: ["predictions", t.id, undefined, debouncedConf, 100],
        initialPageParam: null as string | null,
        queryFn: () =>
          predictionsApi.listByTask(t.id, undefined, debouncedConf, 100, null, {
            signal: controller.signal,
          }),
      });
      if (stageKind === "image" && t.image_pyramid && LARGE_IMAGE_TILES_ENABLED) {
        if (!imageCurrent()) return;
        void queryClient
          .fetchQuery({
            queryKey: ["image-pyramid", originalOwnerKey(), t.id, t.image_pyramid.generation],
            queryFn: ({ signal }) => tasksApi.getImagePyramid(t.id, { signal }),
            staleTime: 30_000,
          })
          .then((pyramid) => {
            if (!imageCurrent() || !pyramid.overview?.url) return;
            return loadAbortableImage(pyramid.overview.url, controller.signal);
          })
          .catch(() => {});
      } else if (
        mode === "annotate" &&
        stageKind === "image" &&
        t.file_type === "image" &&
        !t.image_pyramid &&
        t.storage_mode !== "reference" &&
        t.original_identity_path &&
        (next || !t.thumbnail_url) &&
        imageOwner &&
        imageCurrent() &&
        (!t.image_width ||
          !t.image_height ||
          singleImageFitsDecodedBudget(t.image_width, t.image_height, budget))
      ) {
        void readOriginalImage(
          { kind: "task", taskId: t.id },
          {
            owner: imageOwner,
            signal: controller.signal,
            priority: "prefetch",
          },
        ).catch(() => {});
      } else if (
        stageKind === "image" &&
        t.thumbnail_url &&
        !t.image_pyramid?.required &&
        imageCurrent()
      ) {
        void loadAbortableImage(t.thumbnail_url, controller.signal).catch(() => {});
      }
    };
    const timer = window.setTimeout(() => {
      prefetch(tasks[idx + 1], true);
      prefetch(tasks[idx - 1], false);
    }, TASK_NAVIGATION_SETTLE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    taskId,
    tasks,
    queryClient,
    debouncedConf,
    stageKind,
    videoCollaborationEnabled,
    mode,
    imageReadPending,
  ]);

  const authorizeOfflineFlush = useCallback(
    async (op: OfflineOp): Promise<FlushAuthorizationOutcome> => {
      const opProjectId = op.projectId ?? projectId;
      const owner = useAuthStore.getState().user?.id ?? null;
      if (!opProjectId || !owner) return { outcome: "denied" };
      try {
        const data = await queryClient.fetchQuery({
          queryKey: projectAccessQueryKey(opProjectId, owner),
          queryFn: ({ signal }) => projectsApi.getAccess(opProjectId, { signal }),
          staleTime: 0,
        });
        if (data.project_id !== opProjectId || data.user_id !== owner) {
          return { outcome: "denied" };
        }
        if ((useAuthStore.getState().user?.id ?? null) !== owner) {
          return { outcome: "denied" };
        }
        const capabilities = new Set(data.capabilities ?? []);
        const authorized = capabilities.has("annotation.write") || capabilities.has("review.write");
        return { outcome: authorized ? "authorized" : "denied" };
      } catch (error) {
        return { outcome: classifyAccessLookupError(error) };
      }
    },
    [projectId, queryClient],
  );

  return useWorkbenchOfflineQueue({
    history,
    queryClient,
    pushToast,
    userId: meUserId,
    taskId,
    authorizeFlush: authorizeOfflineFlush,
  });
}
