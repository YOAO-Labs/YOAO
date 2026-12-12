import { useCallback, useMemo, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";

import type { SceneTimelineFrameSummary } from "@/api/generated";
import { tasksApi } from "@/api/tasks";
import { taskOptions } from "@/hooks/workbenchOpeningQueries";

import type { SceneMediaAdapter } from "../../playback/sceneMediaAdapter";

const MAX_CACHED_IMAGES = 32;

export interface ImageSceneMediaAdapter extends SceneMediaAdapter {
  getBufferedImage: (taskId: string) => HTMLImageElement | null;
}

export function useImageSceneMediaAdapter(): ImageSceneMediaAdapter {
  const queryClient = useQueryClient();
  const loadedRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const inFlightRef = useRef<Set<string>>(new Set());
  const listenersRef = useRef<Set<() => void>>(new Set());

  const notify = useCallback(() => {
    for (const listener of listenersRef.current) listener();
  }, []);

  const warmImage = useCallback(
    (targetTaskId: string, url: string | null | undefined) => {
      if (!url || loadedRef.current.has(targetTaskId) || inFlightRef.current.has(targetTaskId)) {
        return;
      }
      inFlightRef.current.add(targetTaskId);
      const img = new Image();
      img.decoding = "async";
      img.onload = () => {
        inFlightRef.current.delete(targetTaskId);
        loadedRef.current.set(targetTaskId, img);
        while (loadedRef.current.size > MAX_CACHED_IMAGES) {
          const oldest = loadedRef.current.keys().next().value;
          if (!oldest) break;
          loadedRef.current.delete(oldest);
        }
        notify();
      };
      img.onerror = () => {
        inFlightRef.current.delete(targetTaskId);
      };
      img.src = url;
    },
    [notify],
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
        warmImage(targetTaskId, task?.file_url);
      } catch {
        return;
      }
    },
    [queryClient, warmImage],
  );

  const syncWindow = useCallback(
    (summaries: readonly SceneTimelineFrameSummary[], activeTaskId: string) => {
      for (const summary of summaries) {
        const targetTaskId = summary.task_id;
        if (!targetTaskId) continue;
        const cachedTask = queryClient.getQueryData<Awaited<ReturnType<typeof tasksApi.get>>>(
          taskOptions(targetTaskId).queryKey,
        );
        if (cachedTask?.file_url) {
          warmImage(targetTaskId, cachedTask.file_url);
        } else {
          void queryClient
            .fetchQuery(taskOptions(targetTaskId))
            .then((task) => warmImage(targetTaskId, task?.file_url))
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
    [queryClient, warmImage],
  );

  const isBuffered = useCallback((summary: SceneTimelineFrameSummary) => {
    if (summary.state !== "available" || !summary.task_id) return false;
    return loadedRef.current.has(summary.task_id);
  }, []);

  const subscribeBufferUpdates = useCallback((listener: () => void) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const clearWindow = useCallback(() => {
    loadedRef.current.clear();
    inFlightRef.current.clear();
  }, []);

  const getBufferedImage = useCallback(
    (targetTaskId: string) => loadedRef.current.get(targetTaskId) ?? null,
    [],
  );

  return useMemo(
    () => ({
      syncWindow,
      prefetchFrame,
      isBuffered,
      subscribeBufferUpdates,
      clearWindow,
      getBufferedImage,
    }),
    [clearWindow, getBufferedImage, isBuffered, prefetchFrame, subscribeBufferUpdates, syncWindow],
  );
}
