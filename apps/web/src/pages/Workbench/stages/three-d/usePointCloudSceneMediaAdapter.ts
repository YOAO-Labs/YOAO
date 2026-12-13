import { useCallback, useEffect, useMemo, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";

import type { SceneTimelineFrameSummary } from "@/api/generated";
import { originalOwnerKey } from "@/api/originals";
import { pointCloudManifestQueryKey } from "@/api/pointCloudOriginals";
import { tasksApi } from "@/api/tasks";
import { annotationQueryKey } from "@/hooks/useTasks";
import { taskOptions } from "@/hooks/workbenchOpeningQueries";

import type { SceneMediaAdapter } from "../../playback/sceneMediaAdapter";
import {
  clearSceneBufferWindow,
  isPointCloudFrameCachedSync,
  prefetchPointCloudFrameAssets,
  subscribePointCloudBufferUpdates,
  syncSceneBufferWindow,
  type SceneBufferWindowFrame,
  type SceneBufferWindowOptions,
} from "./pointCloudAssetCache";
import { useOriginalAssetOwner } from "./useOriginalAssetOwner";

const MAX_MANIFEST_PREFETCH_CONCURRENCY = 3;
const MAX_ANNOTATION_PREFETCH_CONCURRENCY = 1;
const ANNOTATION_PREFETCH_WINDOW = 6;
const ANNOTATION_STALE_MS = 60_000;
const MANIFEST_STALE_MS = 5 * 60 * 1000;
const FAILED_PREFETCH_COOLDOWN_MS = 10_000;

interface ActiveMetadataWindow {
  summaries: readonly SceneTimelineFrameSummary[];
  activeTaskId: string;
  playbackActive: boolean;
  syncOptions: SceneBufferWindowOptions;
}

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
  const activeWindowRef = useRef<ActiveMetadataWindow | null>(null);
  const inFlightManifestsRef = useRef<Set<string>>(new Set());
  const inFlightAnnotationsRef = useRef<Set<string>>(new Set());
  const failedManifestsRef = useRef<Map<string, number>>(new Map());
  const failedAnnotationsRef = useRef<Map<string, number>>(new Map());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeWindowRef.current = null;
    };
  }, []);

  const syncFromCache = useCallback(() => {
    const windowState = activeWindowRef.current;
    if (!windowState || !mountedRef.current || originalOwner !== originalOwnerKey()) return;
    const resolved: SceneBufferWindowFrame[] = [];
    for (const summary of windowState.summaries) {
      if (!summary.task_id) continue;
      const cached = queryClient.getQueryData<
        Awaited<ReturnType<typeof tasksApi.getPointCloudManifest>>
      >(pointCloudManifestQueryKey(summary.task_id));
      if (cached) {
        resolved.push({ manifest: cached, frameIndex: summary.frame_index });
      }
    }
    if (resolved.length > 0) {
      syncSceneBufferWindow(resolved, windowState.syncOptions);
    }
  }, [originalOwner, queryClient]);

  const pumpAnnotations = useCallback(() => {
    const windowState = activeWindowRef.current;
    if (!windowState || !mountedRef.current || originalOwner !== originalOwnerKey()) return;
    const now = Date.now();
    const limit = Math.min(windowState.summaries.length, ANNOTATION_PREFETCH_WINDOW + 1);
    while (inFlightAnnotationsRef.current.size < MAX_ANNOTATION_PREFETCH_CONCURRENCY) {
      let nextTaskId: string | null = null;
      for (let i = 0; i < limit; i += 1) {
        const targetTaskId = windowState.summaries[i]?.task_id;
        if (!targetTaskId || targetTaskId === windowState.activeTaskId) continue;
        if (inFlightAnnotationsRef.current.has(targetTaskId)) continue;
        const failedAt = failedAnnotationsRef.current.get(targetTaskId);
        if (failedAt !== undefined && now - failedAt < FAILED_PREFETCH_COOLDOWN_MS) continue;
        const state = queryClient.getQueryState(annotationQueryKey(targetTaskId, null, true));
        if (state?.data !== undefined && now - state.dataUpdatedAt < ANNOTATION_STALE_MS) {
          continue;
        }
        nextTaskId = targetTaskId;
        break;
      }
      if (!nextTaskId) break;
      inFlightAnnotationsRef.current.add(nextTaskId);
      const taskId = nextTaskId;
      void queryClient
        .fetchQuery({
          queryKey: annotationQueryKey(taskId, null, true),
          queryFn: ({ signal }) =>
            tasksApi.getAnnotations(taskId, { includeCameraMembers: true }, { signal }),
          staleTime: ANNOTATION_STALE_MS,
        })
        .then(() => {
          failedAnnotationsRef.current.delete(taskId);
        })
        .catch(() => {
          failedAnnotationsRef.current.set(taskId, Date.now());
        })
        .finally(() => {
          inFlightAnnotationsRef.current.delete(taskId);
          pumpAnnotations();
        });
    }
  }, [originalOwner, queryClient]);

  const pumpManifests = useCallback(() => {
    const windowState = activeWindowRef.current;
    if (!windowState || !mountedRef.current || originalOwner !== originalOwnerKey()) return;
    const now = Date.now();
    while (inFlightManifestsRef.current.size < MAX_MANIFEST_PREFETCH_CONCURRENCY) {
      let nextTaskId: string | null = null;
      for (const summary of windowState.summaries) {
        const targetTaskId = summary.task_id;
        if (!targetTaskId) continue;
        if (inFlightManifestsRef.current.has(targetTaskId)) continue;
        const failedAt = failedManifestsRef.current.get(targetTaskId);
        if (failedAt !== undefined && now - failedAt < FAILED_PREFETCH_COOLDOWN_MS) continue;
        const hasManifest = Boolean(
          queryClient.getQueryData(pointCloudManifestQueryKey(targetTaskId)),
        );
        if (!hasManifest) {
          nextTaskId = targetTaskId;
          break;
        }
      }
      if (!nextTaskId) break;
      inFlightManifestsRef.current.add(nextTaskId);
      const taskId = nextTaskId;
      void queryClient
        .fetchQuery({
          queryKey: pointCloudManifestQueryKey(taskId),
          queryFn: ({ signal }) => tasksApi.getPointCloudManifest(taskId, { signal }),
          staleTime: MANIFEST_STALE_MS,
        })
        .then(() => {
          failedManifestsRef.current.delete(taskId);
          syncFromCache();
        })
        .catch(() => {
          failedManifestsRef.current.set(taskId, Date.now());
        })
        .finally(() => {
          inFlightManifestsRef.current.delete(taskId);
          pumpManifests();
        });
    }
  }, [originalOwner, queryClient, syncFromCache]);

  const prefetchFrame = useCallback(
    (summary: SceneTimelineFrameSummary, activeTaskId: string) => {
      if (summary.state !== "available" || !summary.task_id || summary.task_id === activeTaskId) {
        return Promise.resolve();
      }
      const targetTaskId = summary.task_id;
      void queryClient.prefetchQuery(taskOptions(targetTaskId)).catch(() => {});
      void queryClient
        .prefetchQuery({
          queryKey: annotationQueryKey(targetTaskId, null, true),
          queryFn: ({ signal }) =>
            tasksApi.getAnnotations(targetTaskId, { includeCameraMembers: true }, { signal }),
          staleTime: 30_000,
        })
        .catch(() => {});
      return queryClient
        .fetchQuery({
          queryKey: pointCloudManifestQueryKey(targetTaskId),
          queryFn: ({ signal }) => tasksApi.getPointCloudManifest(targetTaskId, { signal }),
          staleTime: MANIFEST_STALE_MS,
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
    (
      summaries: readonly SceneTimelineFrameSummary[],
      activeTaskId: string,
      options: { playbackActive: boolean },
    ) => {
      const syncOptions: SceneBufferWindowOptions = {
        depthRasters: prefetchDepthRasters,
        colorizeWithCamera: prefetchDepthRasters,
        visibleCameraRoles,
        ...(prefetchDecimateThreshold === undefined
          ? {}
          : { decimateThreshold: prefetchDecimateThreshold }),
      };

      activeWindowRef.current = {
        summaries,
        activeTaskId,
        playbackActive: options.playbackActive,
        syncOptions,
      };

      syncFromCache();

      if (!options.playbackActive) {
        for (const summary of summaries) {
          if (summary.task_id && summary.task_id !== activeTaskId) {
            void queryClient.prefetchQuery(taskOptions(summary.task_id)).catch(() => {});
          }
        }
      }

      pumpManifests();
      pumpAnnotations();
    },
    [
      prefetchDecimateThreshold,
      prefetchDepthRasters,
      pumpAnnotations,
      pumpManifests,
      queryClient,
      syncFromCache,
      visibleCameraRoles,
    ],
  );

  const clearWindow = useCallback(() => {
    activeWindowRef.current = null;
    failedManifestsRef.current.clear();
    failedAnnotationsRef.current.clear();
    clearSceneBufferWindow();
  }, []);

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
      clearWindow,
    }),
    [clearWindow, isBuffered, prefetchFrame, syncWindow],
  );
}
