import { useQuery } from "@tanstack/react-query";
import { annotationHistoryApi } from "@/api/annotationHistory";

export const historyKeys = {
  annotation: (id: string | null) => ["annotation-history", id] as const,
  task: (id: string | null) => ["task-audit-history", id] as const,
};

export function useAnnotationAuditHistory(annotationId: string | null) {
  return useQuery({
    queryKey: historyKeys.annotation(annotationId),
    queryFn: () => annotationHistoryApi.get(annotationId as string),
    enabled: !!annotationId,
    staleTime: 30 * 1000,
  });
}

export function useTaskAuditHistory(taskId: string | null, enabled = true) {
  return useQuery({
    queryKey: historyKeys.task(taskId),
    queryFn: () => annotationHistoryApi.getByTask(taskId as string),
    enabled: enabled && !!taskId,
    staleTime: 30 * 1000,
  });
}
