import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
  type InfiniteData,
} from "@tanstack/react-query";
import { ApiError } from "@/api/client";
import type { TaskListResponse } from "@/api/tasks";
import { ReviewPage } from "@/pages/Review/ReviewPage";
import { useAuthStore } from "@/stores/authStore";
import {
  ALL_ANNOTATIONS_BY_TASK,
  ASSIGNEE_FILTERED_TASKS,
  buildReviewerStats,
  EMPTY_BATCH_ID,
  LONG_BATCH_ID,
  LONG_TASKS,
  makeTaskPage,
  MANY_BATCHES,
  PRIMARY_BATCH_ID,
  PRIMARY_PROJECT_ID,
  PRIMARY_TASKS,
  STANDARD_BATCHES,
} from "./fixtures";
import "./switcher.css";

interface StateEntry {
  id: string;
  label: string;
  group: "批次总览" | "任务队列" | "网络连接";
  urlParams: { project?: string; batch?: string; assignee?: string };
  offline?: boolean;
  seed: (qc: QueryClient, userId: string | null) => void;
}

function seedPending(qc: QueryClient, queryKey: readonly unknown[]) {
  void qc.fetchQuery({
    queryKey,
    queryFn: () => new Promise(() => {}),
  });
}

function seedPendingInfinite(qc: QueryClient, queryKey: readonly unknown[]) {
  void qc.fetchInfiniteQuery({
    queryKey,
    queryFn: () => new Promise<TaskListResponse>(() => {}),
    initialPageParam: undefined as string | undefined,
  });
}

function seedError(qc: QueryClient, queryKey: readonly unknown[], error: Error) {
  const query = qc.getQueryCache().build(qc, { queryKey });
  query.setState({
    data: undefined,
    status: "error",
    error,
    errorUpdatedAt: Date.now(),
    fetchStatus: "idle",
    fetchFailureCount: 1,
    fetchFailureReason: error,
  });
}

function seedRefreshError<T>(qc: QueryClient, queryKey: readonly unknown[], data: T, error: Error) {
  const query = qc.getQueryCache().build(qc, { queryKey });
  query.setState({
    data,
    dataUpdatedAt: Date.now(),
    status: "error",
    error,
    errorUpdatedAt: Date.now(),
    fetchStatus: "idle",
    fetchFailureCount: 1,
    fetchFailureReason: error,
  });
}

function seedPausedInitial(qc: QueryClient, queryKey: readonly unknown[]) {
  const query = qc.getQueryCache().build(qc, { queryKey });
  query.setState({
    data: undefined,
    status: "pending",
    fetchStatus: "paused",
  });
}

function seedPausedRefresh<T>(qc: QueryClient, queryKey: readonly unknown[], data: T) {
  const query = qc.getQueryCache().build(qc, { queryKey });
  query.setState({
    data,
    dataUpdatedAt: Date.now(),
    status: "success",
    fetchStatus: "paused",
  });
}

function seedAllStandardBatchTasks(qc: QueryClient) {
  for (const batch of STANDARD_BATCHES) {
    const page =
      batch.batch_id === EMPTY_BATCH_ID
        ? makeTaskPage([], 0, false)
        : batch.batch_id === LONG_BATCH_ID
          ? makeTaskPage(LONG_TASKS, 128, true)
          : makeTaskPage(PRIMARY_TASKS, PRIMARY_TASKS.length, false);
    const data: InfiniteData<TaskListResponse, string | undefined> = {
      pages: [page],
      pageParams: [undefined],
    };
    qc.setQueryData(
      ["tasks", batch.project_id, { status: "review", limit: 50, batch_id: batch.batch_id }],
      data,
    );
  }
}

const STATES: StateEntry[] = [
  {
    id: "batches-overview",
    label: "常规批次总览",
    group: "批次总览",
    urlParams: {},
    seed: (qc, userId) => {
      qc.setQueryData(["dashboard", "reviewer", userId], buildReviewerStats(STANDARD_BATCHES));
      seedAllStandardBatchTasks(qc);
    },
  },
  {
    id: "batches-many",
    label: "长列表虚拟化 (26 批)",
    group: "批次总览",
    urlParams: {},
    seed: (qc, userId) => {
      qc.setQueryData(["dashboard", "reviewer", userId], buildReviewerStats(MANY_BATCHES));
    },
  },
  {
    id: "batches-loading",
    label: "批次首次加载中",
    group: "批次总览",
    urlParams: {},
    seed: (qc, userId) => {
      seedPending(qc, ["dashboard", "reviewer", userId]);
    },
  },
  {
    id: "batches-empty",
    label: "暂无待审核批次",
    group: "批次总览",
    urlParams: {},
    seed: (qc, userId) => {
      qc.setQueryData(["dashboard", "reviewer", userId], buildReviewerStats([]));
    },
  },
  {
    id: "batches-error",
    label: "批次首次加载失败",
    group: "批次总览",
    urlParams: {},
    seed: (qc, userId) => {
      seedError(
        qc,
        ["dashboard", "reviewer", userId],
        new ApiError(503, "质检批次汇总服务响应超时"),
      );
    },
  },
  {
    id: "batches-refresh-error",
    label: "批次后台刷新失败",
    group: "批次总览",
    urlParams: {},
    seed: (qc, userId) => {
      seedRefreshError(
        qc,
        ["dashboard", "reviewer", userId],
        buildReviewerStats(STANDARD_BATCHES),
        new ApiError(502, "网关暂时不可用"),
      );
      seedAllStandardBatchTasks(qc);
    },
  },
  {
    id: "batch-tasks",
    label: "批次任务队列 (12 题)",
    group: "任务队列",
    urlParams: { project: PRIMARY_PROJECT_ID, batch: PRIMARY_BATCH_ID },
    seed: (qc, userId) => {
      qc.setQueryData(["dashboard", "reviewer", userId], buildReviewerStats(STANDARD_BATCHES));
      seedAllStandardBatchTasks(qc);
    },
  },
  {
    id: "batch-tasks-long",
    label: "大队列分页 (32/128)",
    group: "任务队列",
    urlParams: { project: "proj-battery", batch: LONG_BATCH_ID },
    seed: (qc, userId) => {
      qc.setQueryData(["dashboard", "reviewer", userId], buildReviewerStats(STANDARD_BATCHES));
      seedAllStandardBatchTasks(qc);
    },
  },
  {
    id: "batch-tasks-assignee",
    label: "按标注员筛选",
    group: "任务队列",
    urlParams: { project: PRIMARY_PROJECT_ID, batch: PRIMARY_BATCH_ID, assignee: "u-lin" },
    seed: (qc, userId) => {
      qc.setQueryData(["dashboard", "reviewer", userId], buildReviewerStats(STANDARD_BATCHES));
      seedAllStandardBatchTasks(qc);
      qc.setQueryData<InfiniteData<TaskListResponse, string | undefined>>(
        [
          "tasks",
          PRIMARY_PROJECT_ID,
          { status: "review", limit: 50, batch_id: PRIMARY_BATCH_ID, assignee_id: "u-lin" },
        ],
        {
          pages: [makeTaskPage(ASSIGNEE_FILTERED_TASKS, ASSIGNEE_FILTERED_TASKS.length, false)],
          pageParams: [undefined],
        },
      );
    },
  },
  {
    id: "batch-tasks-loading",
    label: "任务列表加载中",
    group: "任务队列",
    urlParams: { project: PRIMARY_PROJECT_ID, batch: PRIMARY_BATCH_ID },
    seed: (qc, userId) => {
      qc.setQueryData(["dashboard", "reviewer", userId], buildReviewerStats(STANDARD_BATCHES));
      seedPendingInfinite(qc, [
        "tasks",
        PRIMARY_PROJECT_ID,
        { status: "review", limit: 50, batch_id: PRIMARY_BATCH_ID },
      ]);
    },
  },
  {
    id: "batch-tasks-empty",
    label: "批次下无待审任务",
    group: "任务队列",
    urlParams: { project: PRIMARY_PROJECT_ID, batch: EMPTY_BATCH_ID },
    seed: (qc, userId) => {
      qc.setQueryData(["dashboard", "reviewer", userId], buildReviewerStats(STANDARD_BATCHES));
      seedAllStandardBatchTasks(qc);
    },
  },
  {
    id: "batch-tasks-error",
    label: "任务列表权限/服务错误",
    group: "任务队列",
    urlParams: { project: PRIMARY_PROJECT_ID, batch: PRIMARY_BATCH_ID },
    seed: (qc, userId) => {
      qc.setQueryData(["dashboard", "reviewer", userId], buildReviewerStats(STANDARD_BATCHES));
      seedError(
        qc,
        ["tasks", PRIMARY_PROJECT_ID, { status: "review", limit: 50, batch_id: PRIMARY_BATCH_ID }],
        new ApiError(403, "当前账号缺少该项目审核权限"),
      );
    },
  },
  {
    id: "batch-tasks-refresh-error",
    label: "任务列表刷新失败",
    group: "任务队列",
    urlParams: { project: PRIMARY_PROJECT_ID, batch: PRIMARY_BATCH_ID },
    seed: (qc, userId) => {
      qc.setQueryData(["dashboard", "reviewer", userId], buildReviewerStats(STANDARD_BATCHES));
      seedRefreshError<InfiniteData<TaskListResponse, string | undefined>>(
        qc,
        ["tasks", PRIMARY_PROJECT_ID, { status: "review", limit: 50, batch_id: PRIMARY_BATCH_ID }],
        {
          pages: [makeTaskPage(PRIMARY_TASKS, PRIMARY_TASKS.length, false)],
          pageParams: [undefined],
        },
        new ApiError(500, "同步待审核队列失败"),
      );
    },
  },
  {
    id: "offline-initial",
    label: "断网首次进入",
    group: "网络连接",
    urlParams: {},
    offline: true,
    seed: (qc, userId) => {
      seedPausedInitial(qc, ["dashboard", "reviewer", userId]);
    },
  },
  {
    id: "offline-refresh",
    label: "断网保留缓存数据",
    group: "网络连接",
    urlParams: { project: PRIMARY_PROJECT_ID, batch: PRIMARY_BATCH_ID },
    offline: true,
    seed: (qc, userId) => {
      seedPausedRefresh(
        qc,
        ["dashboard", "reviewer", userId],
        buildReviewerStats(STANDARD_BATCHES),
      );
      seedPausedRefresh<InfiniteData<TaskListResponse, string | undefined>>(
        qc,
        ["tasks", PRIMARY_PROJECT_ID, { status: "review", limit: 50, batch_id: PRIMARY_BATCH_ID }],
        {
          pages: [makeTaskPage(PRIMARY_TASKS, PRIMARY_TASKS.length, false)],
          pageParams: [undefined],
        },
      );
    },
  },
];

const GROUPS: Array<StateEntry["group"]> = ["批次总览", "任务队列", "网络连接"];

function GroupArrowIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3 3v4a3 3 0 0 0 3 3h7" />
      <path d="m10 7 3 3-3 3" />
    </svg>
  );
}

function SelectChevronIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m4 6 4 4 4-4" />
    </svg>
  );
}

export function ReviewQueueStatesPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [hidden, setHidden] = useState(false);
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const activeButtonRef = useRef<HTMLButtonElement | null>(null);

  const requestedState = searchParams.get("__state");
  const activeEntry = useMemo(
    () => STATES.find((item) => item.id === requestedState) ?? STATES[0],
    [requestedState],
  );

  const selectState = (entry: StateEntry) => {
    const next = new URLSearchParams();
    next.set("__state", entry.id);
    if (entry.urlParams.project) next.set("project", entry.urlParams.project);
    if (entry.urlParams.batch) next.set("batch", entry.urlParams.batch);
    if (entry.urlParams.assignee) next.set("assignee", entry.urlParams.assignee);
    setSearchParams(next, { replace: true });
  };

  useEffect(() => {
    const needsStateParam = requestedState !== activeEntry.id;
    const expectedProject = activeEntry.urlParams.project ?? "";
    const expectedBatch = activeEntry.urlParams.batch ?? "";
    const expectedAssignee = activeEntry.urlParams.assignee ?? "";
    if (
      needsStateParam ||
      (searchParams.get("project") ?? "") !== expectedProject ||
      (searchParams.get("batch") ?? "") !== expectedBatch ||
      (searchParams.get("assignee") ?? "") !== expectedAssignee
    ) {
      selectState(activeEntry);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeEntry.id, requestedState]);

  useEffect(() => {
    activeButtonRef.current?.scrollIntoView({ block: "nearest" });
  }, [activeEntry.id]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.key === "h" || event.key === "H") {
        event.preventDefault();
        setHidden((prev) => !prev);
        return;
      }
      if (
        event.key === "ArrowDown" ||
        event.key === "ArrowRight" ||
        event.key === "ArrowUp" ||
        event.key === "ArrowLeft"
      ) {
        event.preventDefault();
        const currentIndex = STATES.findIndex((item) => item.id === activeEntry.id);
        const delta = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1;
        const nextIndex = (currentIndex + delta + STATES.length) % STATES.length;
        selectState(STATES[nextIndex]);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeEntry.id]);

  useLayoutEffect(() => {
    onlineManager.setOnline(!activeEntry.offline);
    return () => {
      onlineManager.setOnline(true);
    };
  }, [activeEntry.offline]);

  const project = searchParams.get("project");
  const batch = searchParams.get("batch");
  const assignee = searchParams.get("assignee");
  const category = searchParams.get("class")?.trim();
  const queryClient = useMemo(() => {
    onlineManager.setOnline(!activeEntry.offline);
    const qc = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          retryOnMount: false,
          refetchOnMount: false,
          refetchOnWindowFocus: false,
          refetchOnReconnect: false,
          staleTime: Number.POSITIVE_INFINITY,
          gcTime: Number.POSITIVE_INFINITY,
        },
      },
    });
    activeEntry.seed(qc, userId);
    if (project && batch && (category || assignee)) {
      const params = { status: "review", limit: 50, batch_id: batch };
      const source = qc.getQueryData<InfiniteData<TaskListResponse>>(["tasks", project, params]);
      if (source) {
        const items = source.pages
          .flatMap((page) => page.items)
          .filter(
            (task) =>
              (!assignee || task.assignee_id === assignee) &&
              (!category ||
                ALL_ANNOTATIONS_BY_TASK[task.id]?.some(
                  (annotation) => annotation.class_name === category,
                )),
          );
        qc.setQueryData(
          [
            "tasks",
            project,
            {
              ...params,
              ...(category ? { class_name: category } : {}),
              ...(assignee ? { assignee_id: assignee } : {}),
            },
          ],
          { pages: [makeTaskPage(items, items.length)], pageParams: [undefined] },
        );
      }
    }
    return qc;
  }, [activeEntry, userId, project, batch, category, assignee]);

  return (
    <div className="state-page" data-switcher-hidden={hidden || undefined}>
      <div className="state-layout">
        <nav className="state-switcher" aria-label="States">
          {GROUPS.map((group) => {
            const headingId = `states-${group}`;
            const entries = STATES.filter((item) => item.group === group);
            return (
              <div
                key={group}
                className="state-switcher-group"
                role="group"
                aria-labelledby={headingId}
              >
                <span className="state-switcher-heading" id={headingId}>
                  <GroupArrowIcon />
                  {group}
                </span>
                {entries.map((entry) => {
                  const isActive = entry.id === activeEntry.id;
                  return (
                    <button
                      key={entry.id}
                      ref={isActive ? activeButtonRef : undefined}
                      type="button"
                      data-state={entry.id}
                      aria-pressed={isActive}
                      onClick={() => selectState(entry)}
                    >
                      {entry.label}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </nav>

        <div className="state-switcher-select">
          <select
            aria-label="State"
            value={activeEntry.id}
            onChange={(event) => {
              const found = STATES.find((item) => item.id === event.target.value);
              if (found) selectState(found);
            }}
          >
            {GROUPS.map((group) => (
              <optgroup key={group} label={group}>
                {STATES.filter((item) => item.group === group).map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          <SelectChevronIcon />
        </div>

        <div className="state-stage">
          <QueryClientProvider
            key={JSON.stringify([activeEntry.id, userId, project, batch, category, assignee])}
            client={queryClient}
          >
            <ReviewPage />
          </QueryClientProvider>
        </div>
      </div>
    </div>
  );
}
