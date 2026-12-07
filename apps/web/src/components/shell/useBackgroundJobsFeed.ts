import { useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useToastStore } from "@/components/ui/Toast";
import { asyncJobsApi, type AsyncJob, type AsyncJobStatus } from "@/api/asyncJobs";
import { ApiError } from "@/api/client";
import { isCurrentAuthOwner, useAuthStore } from "@/stores/authStore";
import { getAuthSessionRevision } from "@/stores/authSession";
import { useSessionRevision } from "@/hooks/useSessionGuard";
import {
  useGlobalPreannotationJobs,
  type GlobalJobProgress,
} from "@/hooks/useGlobalPreannotationJobs";

const POLL_INTERVAL_MS = 5000;
const FILTER_KEY = "wb:jobsbell:filter";
const DISMISSED_KEY = "wb:jobsbell:dismissed";

export type JobFilter = "all" | "active";

const TERMINAL_STATUSES: AsyncJobStatus[] = ["completed", "failed", "cancelled"];

export function isTerminalJobStatus(status: AsyncJobStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

export const JOB_STATUS_LABEL: Record<AsyncJobStatus, string> = {
  pending: "等待中",
  running: "进行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

const EXPORT_TARGET_LABELS: Record<string, string> = {
  native_json: "原生 JSON",
  aap_json: "原生 JSON",
  "yolo-det": "YOLO DET",
  "yolo-obb": "YOLO OBB",
  "yolo-seg": "YOLO SEG",
  "binary-png": "BINARY PNG",
  "indexed-png": "INDEXED PNG",
  "label-studio-brush": "LABEL STUDIO",
};

function exportTargetLabel(target: string): string {
  return EXPORT_TARGET_LABELS[target] ?? target.replace(/_/g, " ").toUpperCase();
}

export function jobDetail(job: AsyncJob): string | null {
  const payload = job.payload || {};
  const display =
    job.project_name ??
    job.project_display_id ??
    (typeof payload.project_display_id === "string" ? payload.project_display_id : null);
  const dataset = typeof payload.dataset_name === "string" ? payload.dataset_name : null;
  const targets = Array.isArray(payload.targets)
    ? payload.targets.filter((target): target is string => typeof target === "string")
    : [];
  const fmt =
    targets.length > 0
      ? targets.map(exportTargetLabel).join(" + ")
      : typeof payload.format === "string"
        ? exportTargetLabel(payload.format)
        : null;
  const parts = [display, dataset, fmt].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

export function exportResultDetail(result: Record<string, unknown>): string | null {
  const fileCount = typeof result.file_count === "number" ? result.file_count : null;
  const sizeBytes = typeof result.size_bytes === "number" ? result.size_bytes : null;
  if (fileCount === null && sizeBytes === null) return null;
  const parts = [fileCount === null ? null : `${fileCount} 个文件`];
  if (sizeBytes !== null) {
    const units = ["B", "KB", "MB", "GB"];
    let value = Math.max(0, sizeBytes);
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    parts.push(`${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`);
  }
  return parts.filter(Boolean).join(" · ");
}

function scopedStorageKey(key: string, userId: string | null): string {
  return `${key}:${userId ?? "anonymous"}`;
}

function readFilter(userId: string | null): JobFilter {
  try {
    return localStorage.getItem(scopedStorageKey(FILTER_KEY, userId)) === "active"
      ? "active"
      : "all";
  } catch {
    return "all";
  }
}

function persistFilter(filter: JobFilter, userId: string | null) {
  try {
    localStorage.setItem(scopedStorageKey(FILTER_KEY, userId), filter);
  } catch {
    return;
  }
}

function readDismissed(userId: string | null): Set<string> {
  try {
    const raw = localStorage.getItem(scopedStorageKey(DISMISSED_KEY, userId));
    if (!raw) return new Set();
    const arr: unknown = JSON.parse(raw);
    return Array.isArray(arr)
      ? new Set(arr.filter((x): x is string => typeof x === "string"))
      : new Set();
  } catch {
    return new Set();
  }
}

function persistDismissed(set: Set<string>, userId: string | null) {
  try {
    localStorage.setItem(scopedStorageKey(DISMISSED_KEY, userId), JSON.stringify([...set]));
  } catch {
    return;
  }
}

interface AuthOwner {
  userId: string | null;
  token: string | null;
  role: string | null;
  revision: number;
}

function captureAuthOwner(): AuthOwner {
  const auth = useAuthStore.getState();
  return {
    userId: auth.user?.id ?? null,
    token: auth.token,
    role: auth.user?.role ?? null,
    revision: getAuthSessionRevision(),
  };
}

function isCurrentOwner(owner: AuthOwner): boolean {
  return (
    !!owner.userId &&
    !!owner.token &&
    isCurrentAuthOwner(owner.userId) &&
    useAuthStore.getState().token === owner.token &&
    useAuthStore.getState().user?.role === owner.role &&
    getAuthSessionRevision() === owner.revision
  );
}

export function useBackgroundJobsOwnerKey(): {
  ownerKey: string;
  userId: string | null;
  signedIn: boolean;
} {
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const token = useAuthStore((state) => state.token);
  const role = useAuthStore((state) => state.user?.role);
  const revision = useSessionRevision();
  return {
    ownerKey: `${userId ?? "anonymous"}:${token ?? "none"}:${role ?? "none"}:${revision}`,
    userId,
    signedIn: Boolean(userId && token),
  };
}

export interface BackgroundJobsFeed {
  ownerKey: string;
  jobs: AsyncJob[];
  visibleJobs: AsyncJob[];
  visibleTerminalCount: number;
  runningPreannotationJobs: GlobalJobProgress[];
  activeJobsCount: number;
  hasActiveJobs: boolean;
  total: number | null;
  filter: JobFilter;
  setFilter: (next: JobFilter) => void;
  dismissOne: (id: string) => void;
  dismissAllTerminal: () => void;
  cancelJob: (id: string) => void;
  cancelingJobId: string | null;
  denied: boolean;
  isError: boolean;
  isPending: boolean;
  isPaused: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  fetchNextPage: () => Promise<unknown>;
  refetch: () => Promise<unknown>;
}

export function useBackgroundJobsFeed({
  ownerKey,
  userId,
  signedIn,
  open,
  trackInBackground,
}: {
  ownerKey: string;
  userId: string | null;
  signedIn: boolean;
  open: boolean;
  trackInBackground: boolean;
}): BackgroundJobsFeed {
  const [permissionDenied, setPermissionDenied] = useState(false);
  const queryClient = useQueryClient();
  const pushToast = useToastStore((state) => state.push);

  const queryEnabled = signedIn && !permissionDenied && (trackInBackground || open);
  const { runningJobs } = useGlobalPreannotationJobs(queryEnabled);
  const jobsQuery = useInfiniteQuery({
    queryKey: ["async-jobs", "recent", ownerKey],
    queryFn: ({ pageParam, signal }) =>
      asyncJobsApi.list({ limit: 20, ...(pageParam ? { cursor: pageParam } : {}) }, { signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    enabled: queryEnabled,
    refetchInterval: queryEnabled ? POLL_INTERVAL_MS : false,
    refetchIntervalInBackground: false,
  });

  const accessDenied =
    jobsQuery.error instanceof ApiError && [401, 403].includes(jobsQuery.error.status);
  const denied = permissionDenied || accessDenied;
  useEffect(() => {
    if (accessDenied) setPermissionDenied(true);
  }, [accessDenied]);

  const data = denied ? undefined : jobsQuery.data;

  const jobs = useMemo(
    () => [
      ...new Map(
        data?.pages.flatMap((page) => page.items).map((job) => [job.id, job]) ?? [],
      ).values(),
    ],
    [data],
  );

  const activeAsyncJobsCount = useMemo(
    () => jobs.filter((job) => !isTerminalJobStatus(job.status)).length,
    [jobs],
  );
  const activeJobsCount = runningJobs.length + activeAsyncJobsCount;
  const hasActiveJobs = activeJobsCount > 0;

  const [filter, setFilterState] = useState<JobFilter>(() => readFilter(userId));
  const [dismissed, setDismissed] = useState<Set<string>>(() => readDismissed(userId));

  const cancelMut = useMutation({
    mutationFn: (jobId: string) => asyncJobsApi.cancel(jobId),
    onMutate: () => ({ owner: captureAuthOwner() }),
    onSuccess: (result, _jobId, context) => {
      if (!context || !isCurrentOwner(context.owner)) return;
      pushToast({
        msg: result.status === "cancel_requested" ? "已请求取消后台任务" : "后台任务已取消",
        kind: "success",
      });
      queryClient.invalidateQueries({ queryKey: ["async-jobs"] });
    },
    onError: (error, _jobId, context) => {
      if (!context || !isCurrentOwner(context.owner)) return;
      pushToast({ msg: "取消后台任务失败", sub: (error as Error).message, kind: "error" });
    },
  });

  const setFilter = (next: JobFilter) => {
    setFilterState(next);
    persistFilter(next, userId);
  };

  const dismissOne = (id: string) => {
    setDismissed((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev).add(id);
      persistDismissed(next, userId);
      return next;
    });
  };

  useEffect(() => {
    if (!data) return;
    setDismissed((prev) => {
      if (prev.size === 0) return prev;
      const windowIds = new Set(jobs.map((job) => job.id));
      const next = new Set([...prev].filter((id) => windowIds.has(id)));
      if (next.size === prev.size) return prev;
      persistDismissed(next, userId);
      return next;
    });
  }, [data, jobs, userId]);

  const visibleJobs = useMemo(
    () =>
      jobs.filter((job) => {
        if (filter === "active" && isTerminalJobStatus(job.status)) return false;
        if (isTerminalJobStatus(job.status) && dismissed.has(job.id)) return false;
        return true;
      }),
    [jobs, filter, dismissed],
  );

  const visibleTerminalIds = useMemo(
    () => visibleJobs.filter((job) => isTerminalJobStatus(job.status)).map((job) => job.id),
    [visibleJobs],
  );

  const dismissAllTerminal = () => {
    if (visibleTerminalIds.length === 0) return;
    setDismissed((prev) => {
      const next = new Set(prev);
      visibleTerminalIds.forEach((id) => next.add(id));
      persistDismissed(next, userId);
      return next;
    });
  };

  const firstPageTotal = data?.pages[0]?.total;
  const total = typeof firstPageTotal === "number" ? firstPageTotal : null;

  return {
    ownerKey,
    jobs,
    visibleJobs,
    visibleTerminalCount: visibleTerminalIds.length,
    runningPreannotationJobs: runningJobs,
    activeJobsCount,
    hasActiveJobs,
    total,
    filter,
    setFilter,
    dismissOne,
    dismissAllTerminal,
    cancelJob: (jobId: string) => cancelMut.mutate(jobId),
    cancelingJobId: cancelMut.isPending ? (cancelMut.variables ?? null) : null,
    denied,
    isError: jobsQuery.isError,
    isPending: jobsQuery.isPending,
    isPaused: jobsQuery.fetchStatus === "paused",
    hasNextPage: !denied && Boolean(jobsQuery.hasNextPage),
    isFetchingNextPage: jobsQuery.isFetchingNextPage,
    isFetchNextPageError: jobsQuery.isFetchNextPageError,
    fetchNextPage: () => jobsQuery.fetchNextPage(),
    refetch: () => jobsQuery.refetch(),
  };
}
