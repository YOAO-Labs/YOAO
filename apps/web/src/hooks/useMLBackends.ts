import { useQuery, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  mlBackendsApi,
  type MLBackendVariant,
  type ProjectMLBackendEnablementPayload,
} from "@/api/ml-backends";

function invalidateBackendQueries(qc: QueryClient, projectId: string) {
  qc.invalidateQueries({ queryKey: ["ml-backends", projectId] });
  qc.invalidateQueries({ queryKey: ["projects"] });
  qc.invalidateQueries({ queryKey: ["project", projectId] });
  qc.invalidateQueries({ queryKey: ["admin", "ml-integrations", "overview"] });
}

export function useMLBackends(projectId: string | undefined) {
  return useQuery({
    queryKey: ["ml-backends", projectId],
    queryFn: () => mlBackendsApi.list(projectId!),
    enabled: !!projectId,
  });
}

export function useAvailableMLBackends(projectId: string | undefined) {
  return useQuery({
    queryKey: ["ml-backends", projectId, "available"],
    queryFn: () => mlBackendsApi.listAvailable(projectId!),
    enabled: !!projectId,
  });
}

export function useSetMLBackendEnablement(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      registryId,
      payload,
    }: {
      registryId: string;
      payload: ProjectMLBackendEnablementPayload;
    }) => mlBackendsApi.setEnablement(projectId, registryId, payload),
    onSuccess: () => invalidateBackendQueries(qc, projectId),
  });
}

export function useMLBackendHealth(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (backendId: string) => mlBackendsApi.health(projectId, backendId),
    onSuccess: () => invalidateBackendQueries(qc, projectId),
  });
}
