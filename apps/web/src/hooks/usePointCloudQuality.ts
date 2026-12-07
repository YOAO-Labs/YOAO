import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  pointCloudQualityApi,
  type PointCloudQualityConfig,
  type PointCloudQualityReviewVerdict,
  type PointCloudQualityRunScope,
  type PointCloudQualitySeverity,
  type PointCloudQualityStatus,
} from "@/api/pointCloudQuality";

export const POINT_CLOUD_QUALITY_QUERY_KEY = "point-cloud-quality-issues";

export function usePointCloudQualityIssues(params: {
  projectId: string;
  sceneId?: string;
  taskId?: string;
  status?: PointCloudQualityStatus;
  severity?: PointCloudQualitySeverity;
  code?: string;
}) {
  return useQuery({
    queryKey: [
      POINT_CLOUD_QUALITY_QUERY_KEY,
      params.projectId,
      params.sceneId ?? null,
      params.taskId ?? null,
      params.status ?? null,
      params.severity ?? null,
      params.code ?? null,
    ],
    queryFn: ({ signal }) => pointCloudQualityApi.issues(params.projectId, params, signal),
    enabled: !!params.projectId && (!!params.sceneId || !!params.taskId),
    staleTime: 5_000,
  });
}

export function useInfinitePointCloudQualityIssues(params: {
  projectId: string;
  sceneId?: string;
  taskId?: string;
  status?: PointCloudQualityStatus;
  severity?: PointCloudQualitySeverity;
  code?: string;
  limit?: number;
}) {
  return useInfiniteQuery({
    queryKey: [
      POINT_CLOUD_QUALITY_QUERY_KEY,
      params.projectId,
      "infinite",
      params.sceneId ?? null,
      params.taskId ?? null,
      params.status ?? null,
      params.severity ?? null,
      params.code ?? null,
      params.limit ?? 50,
    ],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      pointCloudQualityApi.issues(
        params.projectId,
        {
          sceneId: params.sceneId,
          taskId: params.taskId,
          status: params.status,
          severity: params.severity,
          code: params.code,
          limit: params.limit ?? 50,
          ...(pageParam ? { cursor: pageParam } : {}),
        },
        signal,
      ),
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
    enabled: !!params.projectId && (!!params.sceneId || !!params.taskId),
    staleTime: 5_000,
  });
}

export function useRunPointCloudQuality(projectId: string, scope: PointCloudQualityRunScope) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => pointCloudQualityApi.runScope(projectId, scope),
    onSuccess: (run) => {
      queryClient.setQueryData(["point-cloud-quality-run", projectId, run.id], run);
    },
  });
}

export function usePointCloudQualityRun(projectId: string, runId: string | null) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: ["point-cloud-quality-run", projectId, runId],
    queryFn: ({ signal }) => pointCloudQualityApi.run(projectId, runId!, signal),
    enabled: !!projectId && !!runId,
    refetchInterval: (query) => {
      const value = query.state.data;
      if (!value || ["pending", "running"].includes(value.status)) return 1_500;
      void queryClient.invalidateQueries({ queryKey: [POINT_CLOUD_QUALITY_QUERY_KEY, projectId] });
      return false;
    },
  });
}

export function usePatchPointCloudQualityIssue(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (value: {
      issueId: string;
      status: "open" | "resolved" | "wont_fix";
      reason?: string;
      reviewVerdict?: PointCloudQualityReviewVerdict;
      reviewNote?: string;
    }) =>
      pointCloudQualityApi.patchIssue(value.issueId, {
        status: value.status,
        reason: value.reason,
        review_verdict: value.reviewVerdict,
        review_note: value.reviewNote,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: [POINT_CLOUD_QUALITY_QUERY_KEY, projectId],
      });
    },
  });
}

export function usePointCloudQualityEvaluations(projectId: string, enabled = true) {
  return useQuery({
    queryKey: ["point-cloud-quality-evaluations", projectId],
    queryFn: ({ signal }) => pointCloudQualityApi.evaluations(projectId, signal),
    enabled: enabled && !!projectId,
    staleTime: 5_000,
  });
}

export function useInfinitePointCloudQualityEvaluations(
  projectId: string,
  enabled = true,
  limit = 20,
) {
  return useInfiniteQuery({
    queryKey: ["point-cloud-quality-evaluations", projectId, "infinite", limit],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      pointCloudQualityApi.evaluations(projectId, signal, {
        limit,
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
    enabled: enabled && !!projectId,
    staleTime: 5_000,
  });
}

export function useCreatePointCloudQualityEvaluation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (candidateConfig: PointCloudQualityConfig) =>
      pointCloudQualityApi.createEvaluation(projectId, candidateConfig),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["point-cloud-quality-evaluations", projectId],
      });
      void queryClient.invalidateQueries({ queryKey: ["project", projectId] });
    },
  });
}

export function usePromotePointCloudQualityEvaluation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (evaluationId: string) =>
      pointCloudQualityApi.promoteEvaluation(projectId, evaluationId),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["point-cloud-quality-evaluations", projectId],
      });
      void queryClient.invalidateQueries({ queryKey: ["project", projectId] });
    },
  });
}
