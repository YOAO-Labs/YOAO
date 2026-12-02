import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { projectsApi } from "@/api/projects";
import { tasksApi, type TaskListParams } from "@/api/tasks";

const TASK_PAGE_SIZE = 100;

export function projectOptions(id: string) {
  return queryOptions({
    queryKey: ["project", id],
    queryFn: () => projectsApi.get(id),
    enabled: !!id,
  });
}

export function taskOptions(id: string) {
  return queryOptions({
    queryKey: ["task", id],
    queryFn: ({ signal }) => tasksApi.get(id, { signal }),
    enabled: !!id,
  });
}

export function workbenchQueueParams(
  mode: "annotate" | "review" | undefined,
  batchId: string | null,
): TaskListParams {
  return {
    ...(mode === "review" ? { status: "review" as const } : {}),
    ...(batchId ? { batch_id: batchId } : {}),
  };
}

export function taskListOptions(projectId: string | undefined, params?: TaskListParams) {
  return infiniteQueryOptions({
    queryKey: ["tasks", projectId, params],
    queryFn: ({ pageParam, signal }: { pageParam: string | undefined; signal: AbortSignal }) =>
      tasksApi.listByProject(
        projectId!,
        { ...params, limit: params?.limit ?? TASK_PAGE_SIZE, cursor: pageParam },
        { signal },
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
    enabled: !!projectId,
  });
}
