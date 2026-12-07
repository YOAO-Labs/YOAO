import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { failedPredictionsApi, type FailedPredictionListParams } from "@/api/failed-predictions";

export function useFailedPredictions(params: FailedPredictionListParams = {}, enabled = true) {
  return useQuery({
    queryKey: ["admin", "failed-predictions", params],
    queryFn: ({ signal }) => failedPredictionsApi.list(params, signal),
    enabled,
  });
}

export function useRetryFailedPrediction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (failedId: string) => failedPredictionsApi.retry(failedId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin", "failed-predictions"] });
    },
  });
}

export function useDismissFailedPrediction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (failedId: string) => failedPredictionsApi.dismiss(failedId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin", "failed-predictions"] });
    },
  });
}

export function useRestoreFailedPrediction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (failedId: string) => failedPredictionsApi.restore(failedId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin", "failed-predictions"] });
    },
  });
}
