import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { datasetQualityReviewApi as api, type ReviewBatch } from "@/api/datasetQualityReview";
import { useDatasetOwner } from "./useDatasets";

export const reviewBatchActive = (batch?: ReviewBatch) =>
  !!batch && ["pending", "running"].includes(batch.status);

export function useReviewBatches(dataset: string, run: string | undefined, limit: number) {
  const owner = useDatasetOwner();
  return useInfiniteQuery({
    queryKey: ["dataset-quality-review", dataset, run, "history", limit, ...owner.key],
    initialPageParam: undefined as string | undefined,
    enabled: !!run && owner.enabled,
    queryFn: async ({ pageParam, signal }) => {
      owner.assert(signal);
      const value = await api.list(dataset, run!, { limit, cursor: pageParam }, signal);
      owner.assert(signal);
      if (value.items.some((row) => row.quality_run_id !== run))
        throw new Error("批量复核归属已变化");
      return value;
    },
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    refetchInterval: (q) =>
      q.state.data?.pages.some((page) => page.items.some(reviewBatchActive)) ? 2500 : false,
  });
}

export function useReviewBatch(dataset: string, run: string | undefined, batch: string | null) {
  const owner = useDatasetOwner();
  return useQuery({
    queryKey: ["dataset-quality-review", dataset, run, "batch", batch, ...owner.key],
    enabled: !!run && !!batch && owner.enabled,
    queryFn: async ({ signal }) => {
      owner.assert(signal);
      const value = await api.get(dataset, run!, batch!, signal);
      owner.assert(signal);
      if (value.quality_run_id !== run || value.id !== batch) throw new Error("批量复核归属已变化");
      return value;
    },
    refetchInterval: (q) => (reviewBatchActive(q.state.data) ? 1500 : false),
  });
}

export function useReviewMembers(
  dataset: string,
  run: string | undefined,
  batch: ReviewBatch | undefined,
  limit: number,
) {
  const owner = useDatasetOwner();
  return useInfiniteQuery({
    queryKey: [
      "dataset-quality-review",
      dataset,
      run,
      "members",
      batch?.id,
      batch?.status,
      batch?.processed,
      limit,
      ...owner.key,
    ],
    initialPageParam: undefined as string | undefined,
    enabled: !!run && !!batch && owner.enabled,
    queryFn: async ({ pageParam, signal }) => {
      owner.assert(signal);
      const value = await api.members(
        dataset,
        run!,
        batch!.id,
        { limit, cursor: pageParam },
        signal,
      );
      owner.assert(signal);
      return value;
    },
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    refetchInterval: reviewBatchActive(batch) ? 1500 : false,
  });
}
