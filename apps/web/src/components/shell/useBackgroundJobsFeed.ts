import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
const IDLE_PROBE_INTERVAL_MS = 30_000;
const TRANSIENT_TERMINAL_WINDOW_MS = 60_000;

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

async function loadJobsPage(cursor: string | undefined, signal: AbortSignal) {
  const recent = cursor
    ? undefined
    : await asyncJobsApi.list({ limit: 20, include_total: false }, { signal });
  if (recent && !recent.has_more) return { ...recent, activeTotal: undefined };

  const active = await asyncJobsApi.list(
    { status: ["pending", "running"], limit: 20, cursor, include_total: !cursor },
    { signal },
  );
  const terminal = recent?.items.filter((job) => isTerminalJobStatus(job.status)) ?? [];
  return { ...active, items: [...active.items, ...terminal], activeTotal: active.total };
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
  livePreannotationMap: ReadonlyMap<string, GlobalJobProgress>;
  terminalFallbackJobIds: ReadonlySet<string>;
  clearTerminalFallback: (jobId?: string) => void;
  activeJobsCount: number;
  hasActiveJobs: boolean;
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
  signedIn,
  open,
}: {
  ownerKey: string;
  signedIn: boolean;
  open: boolean;
}): BackgroundJobsFeed {
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [observedActiveIds, setObservedActiveIds] = useState<Set<string>>(() => new Set());
  const [suppressedFallbackIds, setSuppressedFallbackIds] = useState<Set<string>>(() => new Set());
  const prevActiveLoadedCountRef = useRef(0);
  const queryClient = useQueryClient();
  const pushToast = useToastStore((state) => state.push);

  const baseEnabled = signedIn && !permissionDenied;
  const { runningJobs } = useGlobalPreannotationJobs(baseEnabled);

  const activeProbeQuery = useQuery({
    queryKey: ["async-jobs", "active-probe", ownerKey],
    queryFn: ({ signal }) =>
      asyncJobsApi.list(
        { status: ["pending", "running"], limit: 1, include_total: true },
        { signal },
      ),
    enabled: baseEnabled && !open,
    refetchInterval: !open ? IDLE_PROBE_INTERVAL_MS : false,
    refetchOnWindowFocus: !open,
    refetchIntervalInBackground: false,
    retry: false,
  });

  const probeAccessDenied =
    activeProbeQuery.error instanceof ApiError &&
    [401, 403].includes(activeProbeQuery.error.status);

  const probeActiveCount = useMemo(() => {
    if (probeAccessDenied || !activeProbeQuery.data) return 0;
    if (typeof activeProbeQuery.data.total === "number") return activeProbeQuery.data.total;
    return activeProbeQuery.data.items.length;
  }, [activeProbeQuery.data, probeAccessDenied]);

  const shouldPollRecent = baseEnabled && (open || probeActiveCount > 0 || runningJobs.length > 0);

  const jobsQuery = useInfiniteQuery({
    queryKey: ["async-jobs", "recent", ownerKey],
    queryFn: ({ pageParam, signal }) => loadJobsPage(pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    enabled: shouldPollRecent,
    refetchInterval: (query) => {
      const hasLoadedActive =
        query.state.data?.pages.some((page) =>
          page.items.some((job) => !isTerminalJobStatus(job.status)),
        ) ?? false;
      return shouldPollRecent || hasLoadedActive ? POLL_INTERVAL_MS : false;
    },
    refetchIntervalInBackground: false,
    retry: false,
  });

  const recentAccessDenied =
    jobsQuery.error instanceof ApiError && [401, 403].includes(jobsQuery.error.status);
  const accessDenied = probeAccessDenied || recentAccessDenied;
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

  const livePreannotationMap = useMemo(() => {
    const map = new Map<string, GlobalJobProgress>();
    for (const liveJob of runningJobs) {
      map.set(liveJob.job_id, liveJob);
    }
    return map;
  }, [runningJobs]);

  const activeAsyncJobIds = useMemo(
    () => new Set(jobs.filter((job) => !isTerminalJobStatus(job.status)).map((job) => job.id)),
    [jobs],
  );

  useEffect(() => {
    if (activeAsyncJobIds.size === 0 && runningJobs.length === 0) return;
    setObservedActiveIds((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const id of activeAsyncJobIds) {
        if (!next.has(id)) {
          next.add(id);
          changed = true;
        }
      }
      for (const liveJob of runningJobs) {
        if (!next.has(liveJob.job_id)) {
          next.add(liveJob.job_id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [activeAsyncJobIds, runningJobs]);

  useEffect(() => {
    const prevCount = prevActiveLoadedCountRef.current;
    const currentCount = activeAsyncJobIds.size;
    prevActiveLoadedCountRef.current = currentCount;
    if (prevCount > currentCount) {
      void queryClient.invalidateQueries({ queryKey: ["notifications"] });
      if (currentCount === 0) {
        void queryClient.invalidateQueries({ queryKey: ["async-jobs", "active-probe", ownerKey] });
      }
    }
  }, [activeAsyncJobIds.size, ownerKey, queryClient]);

  const activeJobsCount = useMemo(() => {
    if (jobs.length > 0) {
      const mergedActive = new Set(activeAsyncJobIds);
      for (const liveJob of runningJobs) {
        const loaded = jobs.find((item) => item.id === liveJob.job_id);
        if (!loaded || !isTerminalJobStatus(loaded.status)) {
          mergedActive.add(liveJob.job_id);
        }
      }
      return Math.max(data?.pages[0]?.activeTotal ?? 0, mergedActive.size);
    }
    return Math.max(probeActiveCount, runningJobs.length);
  }, [activeAsyncJobIds, data, jobs, probeActiveCount, runningJobs]);

  const hasActiveJobs = activeJobsCount > 0;

  const terminalFallbackJobIds = useMemo(() => {
    const nowMs = Date.now();
    const eligible = new Set<string>();
    for (const job of jobs) {
      if (!isTerminalJobStatus(job.status)) continue;
      if (suppressedFallbackIds.has(job.id)) continue;
      const finishedMs = Date.parse(job.completed_at ?? job.updated_at);
      const isRecent =
        Number.isFinite(finishedMs) &&
        Math.max(0, nowMs - finishedMs) <= TRANSIENT_TERMINAL_WINDOW_MS;
      if (observedActiveIds.has(job.id) || isRecent) {
        eligible.add(job.id);
      }
    }
    return eligible;
  }, [jobs, observedActiveIds, suppressedFallbackIds]);

  const clearTerminalFallback = useCallback(
    (jobId?: string) => {
      if (jobId) {
        setSuppressedFallbackIds((prev) => (prev.has(jobId) ? prev : new Set(prev).add(jobId)));
        setObservedActiveIds((prev) => {
          if (!prev.has(jobId)) return prev;
          const next = new Set(prev);
          next.delete(jobId);
          return next;
        });
        return;
      }
      setSuppressedFallbackIds((prev) => {
        const next = new Set(prev);
        for (const job of jobs) {
          if (isTerminalJobStatus(job.status)) next.add(job.id);
        }
        return next;
      });
      setObservedActiveIds((prev) => {
        const next = new Set(prev);
        for (const job of jobs) {
          if (isTerminalJobStatus(job.status)) next.delete(job.id);
        }
        return next;
      });
    },
    [jobs],
  );

  const cancelMut = useMutation({
    mutationFn: (jobId: string) => asyncJobsApi.cancel(jobId),
    onMutate: () => ({ owner: captureAuthOwner() }),
    onSuccess: (result, _jobId, context) => {
      if (!context || !isCurrentOwner(context.owner)) return;
      pushToast({
        msg: result.status === "cancel_requested" ? "已请求取消后台任务" : "后台任务已取消",
        kind: "success",
      });
      void queryClient.invalidateQueries({ queryKey: ["async-jobs"] });
      void queryClient.invalidateQueries({ queryKey: ["notifications"] });
    },
    onError: (error, _jobId, context) => {
      if (!context || !isCurrentOwner(context.owner)) return;
      pushToast({ msg: "取消后台任务失败", sub: (error as Error).message, kind: "error" });
    },
  });

  return {
    ownerKey,
    jobs,
    livePreannotationMap,
    terminalFallbackJobIds,
    clearTerminalFallback,
    activeJobsCount,
    hasActiveJobs,
    cancelJob: (jobId: string) => cancelMut.mutate(jobId),
    cancelingJobId: cancelMut.isPending ? (cancelMut.variables ?? null) : null,
    denied,
    isError: shouldPollRecent ? jobsQuery.isError : activeProbeQuery.isError,
    isPending: shouldPollRecent ? jobsQuery.isPending : false,
    isPaused: jobsQuery.fetchStatus === "paused",
    hasNextPage: !denied && Boolean(jobsQuery.hasNextPage),
    isFetchingNextPage: jobsQuery.isFetchingNextPage,
    isFetchNextPageError: jobsQuery.isFetchNextPageError,
    fetchNextPage: () => jobsQuery.fetchNextPage(),
    refetch: () => (shouldPollRecent ? jobsQuery.refetch() : activeProbeQuery.refetch()),
  };
}
