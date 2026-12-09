import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";

import type { SceneTimelineFrameSummary } from "@/api/generated";
import { originalOwnerKey } from "@/api/originals";
import { pointCloudManifestQueryKey } from "@/api/pointCloudOriginals";
import { tasksApi } from "@/api/tasks";
import { taskOptions } from "@/hooks/workbenchOpeningQueries";

import type { SceneMediaAdapter } from "../../playback/sceneMediaAdapter";
import {
  clearSceneBufferWindow,
  isPointCloudFrameCachedSync,
  prefetchPointCloudFrameAssets,
  subscribePointCloudBufferUpdates,
  syncSceneBufferWindow,
  type SceneBufferWindowFrame,
} from "./pointCloudAssetCache";
import { useOriginalAssetOwner } from "./useOriginalAssetOwner";

export interface PointCloudSceneMediaAdapterOptions {
  prefetchDepthRasters?: boolean;
  prefetchDecimateThreshold?: number;
  visibleCameraRoles?: ReadonlySet<string>;
}

export function usePointCloudSceneMediaAdapter({
  prefetchDepthRasters = false,
  prefetchDecimateThreshold,
  visibleCameraRoles,
}: PointCloudSceneMediaAdapterOptions): SceneMediaAdapter {
  const queryClient = useQueryClient();
  const originalOwner = useOriginalAssetOwner();

  const prefetchFrame = useCallback(
    (summary: SceneTimelineFrameSummary, activeTaskId: string) => {
      if (summary.state !== "available" || !summary.task_id || summary.task_id === activeTaskId) {
        return Promise.resolve();
      }
      const targetTaskId = summary.task_id;
      void queryClient.prefetchQuery(taskOptions(targetTaskId)).catch(() => {});
      void queryClient
        .prefetchQuery({
          queryKey: ["annotations", targetTaskId],
          queryFn: ({ signal }) => tasksApi.getAnnotations(targetTaskId, undefined, { signal }),
          staleTime: 30_000,
        })
        .catch(() => {});
      return queryClient
        .fetchQuery({
          queryKey: pointCloudManifestQueryKey(targetTaskId),
          queryFn: ({ signal }) => tasksApi.getPointCloudManifest(targetTaskId, { signal }),
          staleTime: 5 * 60 * 1000,
        })
        .then((manifest) =>
          originalOwner !== originalOwnerKey()
            ? undefined
            : prefetchPointCloudFrameAssets(manifest, {
                depthRasters: prefetchDepthRasters,
                visibleCameraRoles,
                ...(prefetchDecimateThreshold === undefined
                  ? {}
                  : { decimateThreshold: prefetchDecimateThreshold }),
              }),
        )
        .catch(() => {});
    },
    [
      originalOwner,
      prefetchDecimateThreshold,
      prefetchDepthRasters,
      queryClient,
      visibleCameraRoles,
    ],
  );

  const syncWindow = useCallback(
    (summaries: readonly SceneTimelineFrameSummary[], activeTaskId: string) => {
      const syncOptions = {
        depthRasters: prefetchDepthRasters,
        colorizeWithCamera: prefetchDepthRasters,
        visibleCameraRoles,
        ...(prefetchDecimateThreshold === undefined
          ? {}
          : { decimateThreshold: prefetchDecimateThreshold }),
      };

      const syncFromCache = () => {
        if (originalOwner !== originalOwnerKey()) return;
        const resolved: SceneBufferWindowFrame[] = [];
        for (const summary of summaries) {
          if (!summary.task_id) continue;
          const cached = queryClient.getQueryData<
            Awaited<ReturnType<typeof tasksApi.getPointCloudManifest>>
          >(pointCloudManifestQueryKey(summary.task_id));
          if (cached) {
            resolved.push({ manifest: cached, frameIndex: summary.frame_index });
          }
        }
        if (resolved.length > 0) {
          syncSceneBufferWindow(resolved, syncOptions);
        }
      };

      syncFromCache();

      for (const summary of summaries) {
        const targetTaskId = summary.task_id;
        if (!targetTaskId) continue;
        if (targetTaskId !== activeTaskId) {
          void queryClient.prefetchQuery(taskOptions(targetTaskId)).catch(() => {});
          void queryClient
            .prefetchQuery({
              queryKey: ["annotations", targetTaskId],
              queryFn: ({ signal }) => tasksApi.getAnnotations(targetTaskId, undefined, { signal }),
              staleTime: 60_000,
            })
            .catch(() => {});
        }
        const hasManifest = Boolean(
          queryClient.getQueryData(pointCloudManifestQueryKey(targetTaskId)),
        );
        if (!hasManifest) {
          void queryClient
            .fetchQuery({
              queryKey: pointCloudManifestQueryKey(targetTaskId),
              queryFn: ({ signal }) => tasksApi.getPointCloudManifest(targetTaskId, { signal }),
              staleTime: 5 * 60 * 1000,
            })
            .then(() => {
              syncFromCache();
            })
            .catch(() => {});
        }
      }
    },
    [
      originalOwner,
      prefetchDecimateThreshold,
      prefetchDepthRasters,
      queryClient,
      visibleCameraRoles,
    ],
  );

  const isBuffered = useCallback(
    (summary: SceneTimelineFrameSummary) => {
      if (summary.state !== "available" || !summary.task_id) return false;
      const manifest = queryClient.getQueryData<
        Awaited<ReturnType<typeof tasksApi.getPointCloudManifest>>
      >(pointCloudManifestQueryKey(summary.task_id));
      if (!manifest?.point_cloud_url) return false;
      return isPointCloudFrameCachedSync(
        manifest.point_cloud_url,
        manifest.axis_convention ?? "iso_8855",
        prefetchDecimateThreshold ?? 500_000,
      );
    },
    [prefetchDecimateThreshold, queryClient],
  );

  return useMemo(
    () => ({
      syncWindow,
      prefetchFrame,
      isBuffered,
      subscribeBufferUpdates: subscribePointCloudBufferUpdates,
      clearWindow: clearSceneBufferWindow,
    }),
    [isBuffered, prefetchFrame, syncWindow],
  );
}
