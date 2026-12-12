import { useCallback, useEffect, useMemo, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";

import type { SceneTimelineFrameSummary } from "@/api/generated";
import { captureOriginalOwner } from "@/api/originals";
import { tasksApi } from "@/api/tasks";
import { taskOptions } from "@/hooks/workbenchOpeningQueries";
import type { TaskResponse } from "@/types";
import { loadOriginalImage } from "@/utils/originalImageLoad";

import type { SceneMediaAdapter } from "../../playback/sceneMediaAdapter";
import {
  isClientTiffCandidateUrl,
  probeClientTiffManifest,
  readClientTiffOverview,
} from "../../stage/clientTileFallback";
import type { ClientTiffProbe, ClientTiffSamples } from "../../stage/clientTileFallback.protocol";
import { LARGE_IMAGE_TILES_ENABLED } from "../../stage/useWorkbenchImageSource";

const MAX_CACHED_IMAGES = 32;

export interface BufferedClientTiff {
  url: string;
  probe: ClientTiffProbe;
  samples: ClientTiffSamples | null;
}

export interface ImageSceneMediaAdapter extends SceneMediaAdapter {
  getBufferedImage: (taskId: string) => HTMLImageElement | null;
  getBufferedTiff: (taskId: string) => BufferedClientTiff | null;
}

function putBounded<K, V>(map: Map<K, V>, key: K, value: V) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_CACHED_IMAGES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function useImageSceneMediaAdapter(): ImageSceneMediaAdapter {
  const queryClient = useQueryClient();
  const loadedRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const tiffRef = useRef<Map<string, BufferedClientTiff>>(new Map());
  const inFlightRef = useRef<Set<string>>(new Set());
  const controllersRef = useRef<Map<string, AbortController>>(new Map());
  const disposersRef = useRef<Map<string, () => void>>(new Map());
  const listenersRef = useRef<Set<() => void>>(new Set());

  const notify = useCallback(() => {
    for (const listener of listenersRef.current) listener();
  }, []);

  const clearInFlight = useCallback(() => {
    for (const controller of controllersRef.current.values()) controller.abort();
    controllersRef.current.clear();
    for (const dispose of disposersRef.current.values()) dispose();
    disposersRef.current.clear();
    inFlightRef.current.clear();
  }, []);

  useEffect(() => () => clearInFlight(), [clearInFlight]);

  const warmDirectImage = useCallback(
    (targetTaskId: string, url: string | null | undefined) => {
      if (
        !url ||
        loadedRef.current.has(targetTaskId) ||
        tiffRef.current.has(targetTaskId) ||
        inFlightRef.current.has(targetTaskId)
      ) {
        return;
      }
      inFlightRef.current.add(targetTaskId);
      const img = new Image();
      img.decoding = "async";
      img.onload = () => {
        inFlightRef.current.delete(targetTaskId);
        putBounded(loadedRef.current, targetTaskId, img);
        notify();
      };
      img.onerror = () => {
        inFlightRef.current.delete(targetTaskId);
      };
      img.src = url;
    },
    [notify],
  );

  const warmClientTiff = useCallback(
    (task: TaskResponse) => {
      const targetTaskId = task.id;
      const url = task.file_url;
      if (
        !url ||
        !LARGE_IMAGE_TILES_ENABLED ||
        task.storage_mode === "reference" ||
        tiffRef.current.has(targetTaskId) ||
        inFlightRef.current.has(targetTaskId)
      ) {
        return;
      }
      inFlightRef.current.add(targetTaskId);
      const controller = new AbortController();
      controllersRef.current.set(targetTaskId, controller);
      const fingerprint = task.dataset_item_id ?? targetTaskId;
      void (async () => {
        try {
          const probe = await probeClientTiffManifest(url, fingerprint, controller.signal);
          if (controller.signal.aborted || !probe) return;
          const samples = probe.scientific
            ? await readClientTiffOverview(url, controller.signal)
            : null;
          if (controller.signal.aborted) return;
          if (probe.scientific && !samples) return;
          putBounded(tiffRef.current, targetTaskId, { url, probe, samples });
          notify();
        } catch {
          return;
        } finally {
          if (controllersRef.current.get(targetTaskId) === controller) {
            controllersRef.current.delete(targetTaskId);
          }
          inFlightRef.current.delete(targetTaskId);
        }
      })();
    },
    [notify],
  );

  const warmTaskMedia = useCallback(
    (task: TaskResponse | null | undefined) => {
      if (!task?.id) return;
      const targetTaskId = task.id;
      if (
        loadedRef.current.has(targetTaskId) ||
        tiffRef.current.has(targetTaskId) ||
        inFlightRef.current.has(targetTaskId)
      ) {
        return;
      }
      const isTiff =
        isClientTiffCandidateUrl(task.file_name) || isClientTiffCandidateUrl(task.file_url);
      if (isTiff) {
        warmClientTiff(task);
        return;
      }
      if (LARGE_IMAGE_TILES_ENABLED && task.image_pyramid?.status === "ready") {
        void tasksApi
          .getImagePyramid(targetTaskId)
          .then((pyramid) => {
            if (pyramid.overview?.url) warmDirectImage(targetTaskId, pyramid.overview.url);
          })
          .catch(() => {});
        return;
      }
      if (task.storage_mode === "reference") return;
      const owner = captureOriginalOwner();
      if (owner) {
        inFlightRef.current.add(targetTaskId);
        const load = loadOriginalImage({ kind: "task", taskId: targetTaskId }, owner, "prefetch");
        disposersRef.current.set(targetTaskId, load.dispose);
        void load.ready
          .then((result) => {
            if (result?.image) {
              putBounded(loadedRef.current, targetTaskId, result.image);
              notify();
            }
          })
          .catch(() => {
            if (task.file_url && !loadedRef.current.has(targetTaskId)) {
              inFlightRef.current.delete(targetTaskId);
              warmDirectImage(targetTaskId, task.file_url);
            }
          })
          .finally(() => {
            if (disposersRef.current.get(targetTaskId) === load.dispose) {
              disposersRef.current.delete(targetTaskId);
            }
            inFlightRef.current.delete(targetTaskId);
          });
        return;
      }
      warmDirectImage(targetTaskId, task.file_url);
    },
    [notify, warmClientTiff, warmDirectImage],
  );

  const prefetchFrame = useCallback(
    async (summary: SceneTimelineFrameSummary, activeTaskId: string) => {
      if (summary.state !== "available" || !summary.task_id || summary.task_id === activeTaskId) {
        return;
      }
      const targetTaskId = summary.task_id;
      void queryClient
        .prefetchQuery({
          queryKey: ["annotations", targetTaskId],
          queryFn: ({ signal }) => tasksApi.getAnnotations(targetTaskId, undefined, { signal }),
          staleTime: 30_000,
        })
        .catch(() => {});
      try {
        const task = await queryClient.fetchQuery(taskOptions(targetTaskId));
        warmTaskMedia(task);
      } catch {
        return;
      }
    },
    [queryClient, warmTaskMedia],
  );

  const syncWindow = useCallback(
    (summaries: readonly SceneTimelineFrameSummary[], activeTaskId: string) => {
      for (const summary of summaries) {
        const targetTaskId = summary.task_id;
        if (!targetTaskId) continue;
        const cachedTask = queryClient.getQueryData<TaskResponse>(
          taskOptions(targetTaskId).queryKey,
        );
        if (cachedTask) {
          warmTaskMedia(cachedTask);
        } else {
          void queryClient
            .fetchQuery(taskOptions(targetTaskId))
            .then((task) => warmTaskMedia(task))
            .catch(() => {});
        }
        if (targetTaskId !== activeTaskId) {
          void queryClient
            .prefetchQuery({
              queryKey: ["annotations", targetTaskId],
              queryFn: ({ signal }) => tasksApi.getAnnotations(targetTaskId, undefined, { signal }),
              staleTime: 60_000,
            })
            .catch(() => {});
        }
      }
    },
    [queryClient, warmTaskMedia],
  );

  const isBuffered = useCallback((summary: SceneTimelineFrameSummary) => {
    if (summary.state !== "available" || !summary.task_id) return false;
    return loadedRef.current.has(summary.task_id) || tiffRef.current.has(summary.task_id);
  }, []);

  const subscribeBufferUpdates = useCallback((listener: () => void) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const clearWindow = useCallback(() => {
    loadedRef.current.clear();
    tiffRef.current.clear();
    clearInFlight();
  }, [clearInFlight]);

  const getBufferedImage = useCallback(
    (targetTaskId: string) => loadedRef.current.get(targetTaskId) ?? null,
    [],
  );

  const getBufferedTiff = useCallback(
    (targetTaskId: string) => tiffRef.current.get(targetTaskId) ?? null,
    [],
  );

  return useMemo(
    () => ({
      prefetchFrame,
      syncWindow,
      isBuffered,
      subscribeBufferUpdates,
      clearWindow,
      getBufferedImage,
      getBufferedTiff,
    }),
    [
      clearWindow,
      getBufferedImage,
      getBufferedTiff,
      isBuffered,
      prefetchFrame,
      subscribeBufferUpdates,
      syncWindow,
    ],
  );
}
