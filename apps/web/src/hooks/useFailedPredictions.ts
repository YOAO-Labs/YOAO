import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { failedPredictionsApi, type FailedPredictionListParams } from "@/api/failed-predictions";

export function useFailedPredictions(params: FailedPredictionListParams = {}, enabled = true) {
  return useQuery({
    queryKey: ["admin", "failed-predictions", params],
    queryFn: ({ signal }) => failedPredictionsApi.list(params, signal),
    enabled,
  });
}
