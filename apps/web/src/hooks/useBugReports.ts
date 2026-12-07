import { useInfiniteQuery } from "@tanstack/react-query";
import { bugReportsApi, type BugReportListParams } from "@/api/bug-reports";
import { useAuthStore } from "@/stores/authStore";

export function useBugReports(params: Omit<BugReportListParams, "cursor"> = {}) {
  const ownerId = useAuthStore((state) => state.user?.id);
  return useInfiniteQuery({
    queryKey: ["bug-reports", "list", ownerId, params],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      bugReportsApi.list(pageParam ? { ...params, cursor: pageParam } : params, signal),
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
  });
}
