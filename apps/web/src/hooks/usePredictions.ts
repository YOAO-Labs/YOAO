import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { predictionsApi, type TaskPredictionPage } from "@/api/predictions";

const PAGE_SIZE = 100;

export function usePredictions(
  taskId: string | undefined,
  modelVersion?: string,
  minConfidence?: number,
  pageSize: number = PAGE_SIZE,
) {
  return useInfiniteQuery({
    queryKey: ["predictions", taskId, modelVersion, minConfidence, pageSize],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      predictionsApi.listByTask(taskId!, modelVersion, minConfidence, pageSize, pageParam, {
        signal,
      }),
    getNextPageParam: (lastPage: TaskPredictionPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
    enabled: !!taskId,
    gcTime: 30_000,
  });
}

export function useAcceptPrediction(taskId: string, videoSegmentId?: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: {
      predictionId: string;
      shapeIndex?: number;
      overrideClassName?: string;
      attributeOverrides?: Record<string, unknown>;
      idempotencyKey: string;
    }) => {
      return predictionsApi.accept(
        taskId,
        vars.predictionId,
        vars.shapeIndex,
        vars.overrideClassName,
        vars.attributeOverrides,
        videoSegmentId,
        vars.idempotencyKey,
      );
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["predictions", taskId] });
      qc.invalidateQueries({
        queryKey: videoSegmentId
          ? ["annotations", taskId, videoSegmentId]
          : ["annotations", taskId],
      });
    },
  });
}

export function useRejectPrediction(taskId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { predictionId: string; shapeIndex?: number }) =>
      predictionsApi.reject(taskId, vars.predictionId, vars.shapeIndex),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["predictions", taskId] });
    },
  });
}
