import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { datasetQualityApi, type QualityRun } from "@/api/datasetQuality";
import { useDatasetOwner } from "./useDatasets";
export const qualityActive = (run?: QualityRun) =>
  !!run && ["pending", "running"].includes(run.status);
export function useQualityRuns(id: string, limit: number, enabled: boolean) {
  const owner = useDatasetOwner();
  return useInfiniteQuery({
    queryKey: ["dataset-quality", id, "runs", limit, ...owner.key],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      owner.assert(signal);
      const value = await datasetQualityApi.list(id, { limit, cursor: pageParam }, signal);
      owner.assert(signal);
      return value;
    },
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    enabled: enabled && owner.enabled,
    refetchInterval: (q) =>
      q.state.data?.pages.some((page) => page.items.some(qualityActive)) ? 2500 : false,
  });
}
export function useQualityRun(id: string, run: string | undefined, enabled: boolean) {
  const owner = useDatasetOwner();
  return useQuery({
    queryKey: ["dataset-quality", id, "run", run, ...owner.key],
    queryFn: async ({ signal }) => {
      owner.assert(signal);
      const value = await datasetQualityApi.get(id, run!, signal);
      owner.assert(signal);
      if (value.dataset_id !== id || value.id !== run) throw new Error("质量运行归属已变化");
      return value;
    },
    enabled: !!run && enabled && owner.enabled,
    refetchInterval: (q) => (qualityActive(q.state.data) ? 2500 : false),
  });
}
export function useQualityResults(
  id: string,
  run: QualityRun | undefined,
  params: URLSearchParams,
) {
  const owner = useDatasetOwner();
  const baseQuery = params.toString();
  return useInfiniteQuery({
    queryKey: [
      "dataset-quality",
      id,
      "results",
      run?.id,
      run?.status,
      run?.processed,
      baseQuery,
      ...owner.key,
    ],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      owner.assert(signal);
      const requestParams = new URLSearchParams(baseQuery);
      if (pageParam) requestParams.set("cursor", pageParam);
      const value = await datasetQualityApi.results(id, run!.id, requestParams, signal);
      owner.assert(signal);
      if (value.items.some((row) => row.run_id !== run!.id)) throw new Error("质量结果归属已变化");
      return value;
    },
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    enabled: !!run && owner.enabled,
    refetchInterval: qualityActive(run) ? 2500 : false,
  });
}
