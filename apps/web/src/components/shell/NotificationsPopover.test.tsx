import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createAgent } from "@ui-sdk/react/agent";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authApi, DEFAULT_WORKBENCH_PREFERENCES, type MeResponse } from "@/api/auth";
import { asyncJobsApi, type AsyncJob } from "@/api/asyncJobs";
import { notificationsApi, type NotificationItem } from "@/api/notifications";
import type { GlobalJobProgress } from "@/hooks/useGlobalPreannotationJobs";
import * as preannotationHook from "@/hooks/useGlobalPreannotationJobs";
import { useAuthStore } from "@/stores/authStore";
import {
  FILTERS,
  buildUnifiedNotificationFeed,
  filterNotificationItems,
  groupNotificationItems,
  notificationPayloadRecord,
} from "./NotificationsPopover.helpers";
import { NotificationsPopover, jobSnippet } from "./NotificationsPopover";
import { TopBar } from "./TopBar";

vi.mock("@/components/jobs/AsyncJobDetailModal", () => ({
  AsyncJobDetailModal: ({ jobId, onClose }: { jobId: string; onClose: () => void }) => (
    <div role="dialog" aria-label="任务详情弹窗" data-testid={`job-detail-modal-${jobId}`}>
      <span>任务详情 {jobId}</span>
      <button type="button" onClick={onClose}>
        关闭详情
      </button>
    </div>
  ),
}));

const testUser: MeResponse = {
  id: "user-1",
  email: "admin@example.com",
  name: "李四",
  role: "super_admin",
  group_name: null,
  status: "active",
  created_at: "2026-05-10T00:00:00Z",
};

function makeNotification(overrides: Partial<NotificationItem>): NotificationItem {
  return {
    id: "n-1",
    type: "task.rejected",
    target_type: "task",
    target_id: "target-1",
    payload: {},
    read_at: null,
    created_at: "2026-05-24T08:00:00Z",
    ...overrides,
  };
}

function makeAsyncJob(overrides: Partial<AsyncJob>): AsyncJob {
  return {
    id: "job-1",
    kind: "batch_predict",
    project_id: "proj-1",
    user_id: "user-1",
    project_display_id: "P-101",
    project_name: "道路检测",
    status: "running",
    progress_pct: 25,
    payload: {},
    result: {},
    error_message: null,
    celery_task_id: "celery-1",
    started_at: "2026-05-24T08:00:00Z",
    completed_at: null,
    created_at: "2026-05-24T08:00:00Z",
    updated_at: "2026-05-24T08:00:00Z",
    ...overrides,
  };
}

function makeLiveProgress(overrides: Partial<GlobalJobProgress>): GlobalJobProgress {
  return {
    job_id: "job-1",
    project_id: "proj-1",
    project_name: "道路检测",
    status: "running",
    current: 12,
    total: 40,
    receivedAt: Date.parse("2026-05-24T08:01:00Z"),
    ...overrides,
  };
}

describe("NotificationsPopover helpers", () => {
  it.each([null, [], "legacy", 42, true])(
    "treats non-object payload %j as having no UI fields",
    (payload) => {
      expect(notificationPayloadRecord(payload)).toEqual({});
      expect(
        jobSnippet(makeNotification({ type: "job.completed", target_type: "async_job", payload })),
      ).toBe("");
    },
  );

  it("returns object payloads for existing UI fields without copying them", () => {
    const payload = { project_id: "project-1", reason: "all_predicted", skipped_count: 32 };
    expect(notificationPayloadRecord(payload)).toBe(payload);
    expect(
      jobSnippet(makeNotification({ type: "job.completed", target_type: "async_job", payload })),
    ).toBe("已全部预标，跳过 32 个");
  });

  it("exposes unified filter options and groups export under async_job filter", () => {
    expect(FILTERS.map((item) => item.label)).toEqual([
      "全部",
      "后台任务",
      "任务",
      "批次",
      "标注评论",
      "问题",
      "反馈",
    ]);

    const items = [
      makeNotification({ id: "task", target_type: "task" }),
      makeNotification({ id: "batch", target_type: "batch" }),
      makeNotification({ id: "feedback", target_type: "feedback" }),
      makeNotification({ id: "comment", target_type: "annotation_comment" }),
      makeNotification({ id: "bug", target_type: "bug_report" }),
      makeNotification({ id: "job", target_type: "async_job" }),
      makeNotification({ id: "export", target_type: "export", type: "export.ready" }),
    ];

    expect(filterNotificationItems(items, "all")).toHaveLength(7);
    expect(filterNotificationItems(items, "batch").map((item) => item.id)).toEqual(["batch"]);
    expect(filterNotificationItems(items, "feedback").map((item) => item.id)).toEqual(["feedback"]);
    expect(filterNotificationItems(items, "annotation_comment").map((item) => item.id)).toEqual([
      "comment",
    ]);
    expect(filterNotificationItems(items, "bug_report").map((item) => item.id)).toEqual(["bug"]);
    expect(filterNotificationItems(items, "async_job").map((item) => item.id)).toEqual([
      "job",
      "export",
    ]);
  });

  it("groups notifications into today, this week and earlier", () => {
    const now = new Date("2026-05-24T12:00:00");
    const grouped = groupNotificationItems(
      [
        makeNotification({ id: "today", created_at: "2026-05-24T01:00:00" }),
        makeNotification({ id: "week", created_at: "2026-05-20T01:00:00" }),
        makeNotification({ id: "earlier", created_at: "2026-05-10T01:00:00" }),
      ],
      now,
    );

    expect(grouped.today.map((item) => item.id)).toEqual(["today"]);
    expect(grouped.week.map((item) => item.id)).toEqual(["week"]);
    expect(grouped.earlier.map((item) => item.id)).toEqual(["earlier"]);
  });

  it("jobSnippet formats skipped, success/failed, and created_tasks summaries", () => {
    const allPredicted = makeNotification({
      type: "job.completed",
      payload: { reason: "all_predicted", skipped_count: 32, success_count: 0 },
    });
    expect(jobSnippet(allPredicted)).toBe("已全部预标，跳过 32 个");

    const normal = makeNotification({
      type: "job.completed",
      payload: { success_count: 30, failed_count: 2 },
    });
    expect(jobSnippet(normal)).toBe("成功 30 / 失败 2");

    const createTasks = makeNotification({
      type: "job.completed",
      payload: { kind: "create_tasks", created_tasks: 120, total: 150 },
    });
    expect(jobSnippet(createTasks)).toBe("已建任务 120 / 150");
  });
});

describe("buildUnifiedNotificationFeed", () => {
  it("fuses running AsyncJob with live /ws/prediction-jobs progress without duplicate rows", () => {
    const runningJob = makeAsyncJob({ id: "job-running", status: "running", progress_pct: 10 });
    const wsOnlyJob = makeLiveProgress({
      job_id: "job-ws-only",
      project_name: "点云预标",
      current: 3,
      total: 10,
    });
    const liveMap = new Map<string, GlobalJobProgress>([
      ["job-running", makeLiveProgress({ job_id: "job-running", current: 15, total: 30 })],
      ["job-ws-only", wsOnlyJob],
    ]);

    const feed = buildUnifiedNotificationFeed(
      [makeNotification({ id: "n-task", created_at: "2026-05-24T09:00:00Z" })],
      [runningJob],
      liveMap,
    );

    expect(feed.map((entry) => entry.key)).toEqual([
      "ws-job:job-ws-only",
      "job:job-running",
      "notif:n-task",
    ]);
    const fused = feed.find((entry) => entry.key === "job:job-running");
    expect(fused?.kind).toBe("job");
    if (fused?.kind === "job") {
      expect(fused.liveProgress?.current).toBe(15);
      expect(fused.liveProgress?.total).toBe(30);
    }
  });

  it("deduplicates terminal AsyncJob in-place when NotificationItem arrives and guards suppressed historical jobs", () => {
    const settledWithNotice = makeAsyncJob({
      id: "job-notified",
      status: "completed",
      completed_at: "2026-05-24T08:05:00Z",
    });
    const transientSettled = makeAsyncJob({
      id: "job-transient",
      status: "completed",
      completed_at: "2026-05-24T08:06:00Z",
    });
    const clearedOldJob = makeAsyncJob({
      id: "job-cleared-old",
      status: "completed",
      completed_at: "2026-05-20T08:00:00Z",
    });
    const notification = makeNotification({
      id: "n-job",
      type: "job.completed",
      target_type: "async_job",
      target_id: "job-notified",
      payload: { kind: "batch_predict", success_count: 8, failed_count: 0 },
      created_at: "2026-05-24T08:05:00Z",
    });

    const beforeNoticeForTransient = buildUnifiedNotificationFeed(
      [notification],
      [settledWithNotice, transientSettled, clearedOldJob],
      null,
      { terminalFallbackJobIds: new Set(["job-notified", "job-transient"]) },
    );
    expect(beforeNoticeForTransient.map((entry) => entry.key)).toEqual([
      "job:job-transient",
      "notif:n-job",
    ]);

    const afterTransientNoticeArrives = buildUnifiedNotificationFeed(
      [
        makeNotification({
          id: "n-transient",
          type: "job.completed",
          target_type: "async_job",
          target_id: "job-transient",
          created_at: "2026-05-24T08:06:01Z",
        }),
        notification,
      ],
      [settledWithNotice, transientSettled, clearedOldJob],
      null,
      { terminalFallbackJobIds: new Set(["job-notified", "job-transient"]) },
    );
    expect(afterTransientNoticeArrives.map((entry) => entry.key)).toEqual([
      "notif:n-transient",
      "notif:n-job",
    ]);
  });

  it("filters across status (all / unread / active) and type (async_job / task)", () => {
    const activeJob = makeAsyncJob({ id: "job-active", status: "running" });
    const unreadTask = makeNotification({
      id: "n-unread-task",
      target_type: "task",
      read_at: null,
      created_at: "2026-05-24T08:10:00Z",
    });
    const readExport = makeNotification({
      id: "n-read-export",
      type: "export.ready",
      target_type: "export",
      target_id: "job-export-1",
      read_at: "2026-05-24T08:12:00Z",
      created_at: "2026-05-24T08:09:00Z",
    });

    expect(
      buildUnifiedNotificationFeed([unreadTask, readExport], [activeJob], null, {
        statusFilter: "active",
      }).map((entry) => entry.key),
    ).toEqual(["job:job-active"]);

    expect(
      buildUnifiedNotificationFeed([unreadTask, readExport], [activeJob], null, {
        statusFilter: "unread",
      }).map((entry) => entry.key),
    ).toEqual(["notif:n-unread-task"]);

    expect(
      buildUnifiedNotificationFeed([unreadTask, readExport], [activeJob], null, {
        statusFilter: "all",
        typeFilter: "async_job",
      }).map((entry) => entry.key),
    ).toEqual(["job:job-active", "notif:n-read-export"]);

    expect(
      buildUnifiedNotificationFeed([unreadTask, readExport], [activeJob], null, {
        statusFilter: "active",
        typeFilter: "task",
      }),
    ).toEqual([]);
  });
});

describe("Unified NotificationsDrawer and TopBar integration", () => {
  beforeEach(() => {
    useAuthStore.getState().setAuth("jwt-token", testUser);
    vi.spyOn(notificationsApi, "unreadCount").mockResolvedValue({ unread: 2 });
    vi.spyOn(notificationsApi, "markRead").mockResolvedValue({ ok: true });
    vi.spyOn(notificationsApi, "markAllRead").mockResolvedValue({ updated: 2 });
    vi.spyOn(notificationsApi, "clearRead").mockResolvedValue({ deleted: 1 });
    vi.spyOn(notificationsApi, "delete").mockResolvedValue({ ok: true });
    vi.spyOn(notificationsApi, "list").mockResolvedValue({
      items: [
        makeNotification({
          id: "n-task-1",
          type: "task.approved",
          target_type: "task",
          target_id: "task-1",
          payload: { actor_name: "王五", task_display_id: "T-01", title: "路口帧" },
          read_at: null,
          created_at: new Date().toISOString(),
        }),
        makeNotification({
          id: "n-export-1",
          type: "export.ready",
          target_type: "export",
          target_id: "job-export-1",
          payload: {
            project_display_id: "P-01",
            format: "yolo-det",
            file_count: 12,
            download_url: "https://example.com/export.zip",
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          },
          read_at: new Date().toISOString(),
          created_at: new Date(Date.now() - 30_000).toISOString(),
        }),
      ],
      total: 2,
      unread: 1,
      has_more: false,
      next_cursor: null,
    });
    vi.spyOn(asyncJobsApi, "list").mockResolvedValue({
      items: [
        makeAsyncJob({
          id: "job-live-1",
          kind: "batch_predict",
          status: "running",
          progress_pct: 20,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }),
      ],
      total: 1,
      has_more: false,
      next_cursor: null,
    });
    vi.spyOn(asyncJobsApi, "cancel").mockResolvedValue({
      id: "job-live-1",
      status: "cancel_requested",
    });
    vi.spyOn(preannotationHook, "useGlobalPreannotationJobs").mockReturnValue({
      runningJobs: [
        makeLiveProgress({
          job_id: "job-live-1",
          project_name: "道路检测",
          current: 12,
          total: 40,
          receivedAt: Date.now(),
        }),
      ],
      byProject: {},
      connected: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function renderWithProviders(element: React.ReactElement) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter([{ path: "*", element }], {
      initialEntries: ["/dashboard"],
    });
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    return { router, queryClient };
  }

  it("renders notification bell in TopBar right actions on narrow screens and opens right-edge z-notification drawer", async () => {
    const input = userEvent.setup();
    vi.spyOn(authApi, "getPreferences").mockResolvedValue({
      workbench: DEFAULT_WORKBENCH_PREFERENCES,
      ai: {},
      ui: {},
    });
    renderWithProviders(<TopBar showHamburger drawerOpen={false} onOpenDrawer={() => {}} />);

    const topbar = document.querySelector("header[data-app-topbar]");
    expect(topbar).not.toBeNull();
    const trigger = await within(topbar as HTMLElement).findByTestId("notifications-trigger");
    expect(trigger).toHaveClass("size-(--sc-ctrl-h-sm)");
    await waitFor(() =>
      expect(within(trigger).getByTestId("notifications-unread-badge")).toHaveTextContent("2"),
    );
    expect(within(trigger).getByTestId("jobs-activity-badge")).toBeInTheDocument();

    await input.click(trigger);

    const drawer = await screen.findByTestId("notifications-drawer");
    const backdrop = screen.getByTestId("notifications-drawer-backdrop");
    expect(drawer).toHaveClass("z-notification", "h-dvh", "rounded-none", "border-s");
    expect(drawer).not.toHaveClass("z-modal");
    expect(backdrop).toHaveClass("z-notification-backdrop");
    expect(backdrop).not.toHaveClass("z-modal");

    expect(within(drawer).queryByRole("tablist")).not.toBeInTheDocument();
    expect(within(drawer).getByTestId("notification-read-all")).toBeVisible();
    expect(within(drawer).getByTestId("notification-read-unread")).toBeVisible();
    expect(within(drawer).getByTestId("notification-read-active")).toBeVisible();

    await input.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByTestId("notifications-drawer")).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("较新的任务都已结束时，仍能在全部和进行中找到并取消较早的导出", async () => {
    const input = userEvent.setup();
    const running = makeAsyncJob({ id: "old-export", kind: "export" });
    const pending = makeAsyncJob({
      id: "queued-import",
      kind: "dataset_import",
      status: "pending",
    });
    const recent = Array.from({ length: 20 }, (_, index) =>
      makeAsyncJob({ id: `done-${index}`, status: "completed" }),
    );
    vi.mocked(preannotationHook.useGlobalPreannotationJobs).mockReturnValue({
      runningJobs: [],
      byProject: {},
      connected: true,
    });
    vi.mocked(asyncJobsApi.list).mockImplementation(async ({ status, cursor } = {}) => {
      if (!status) return { items: recent, has_more: true, next_cursor: "history" };
      if (cursor === "next-active" && status.includes("pending")) {
        return { items: [pending], has_more: false, next_cursor: null };
      }
      return { items: [running], total: 2, has_more: true, next_cursor: "next-active" };
    });
    vi.mocked(notificationsApi.list).mockResolvedValueOnce({
      items: [makeNotification({ type: "task.approved" })],
      total: 2,
      unread: 1,
      has_more: true,
      next_cursor: "next-notification",
    });
    renderWithProviders(<NotificationsPopover />);
    await input.click(await screen.findByTestId("notifications-trigger"));
    expect(await screen.findByTestId("job-row-old-export")).toBeVisible();
    expect(await screen.findByText("通过了任务")).toBeVisible();
    await input.click(screen.getByRole("button", { name: "加载更多" }));
    expect(await screen.findByTestId("job-row-queued-import")).toBeVisible();
    await input.click(screen.getByRole("button", { name: "加载更多" }));
    expect(await screen.findByTestId("job-download-job-export-1")).toBeVisible();
    await input.click(screen.getByTestId("notification-read-active"));
    expect(screen.queryByText("通过了任务")).not.toBeInTheDocument();
    await input.click(screen.getByTestId("job-cancel-old-export"));
    await waitFor(() => expect(asyncJobsApi.cancel).toHaveBeenCalledWith("old-export"));
  });

  it("keeps drawer open when selecting DeferredFilterCombobox option and closes drawer before opening AsyncJobDetailModal", async () => {
    const input = userEvent.setup();
    renderWithProviders(<NotificationsPopover />);

    const trigger = await screen.findByTestId("notifications-trigger");
    await input.click(trigger);

    const drawer = await screen.findByTestId("notifications-drawer");
    await waitFor(() => expect(within(drawer).getByText("通过了任务")).toBeVisible());
    expect(within(drawer).getByText(/12\/40 · 30%/)).toBeVisible();
    expect(within(drawer).getByTestId("job-download-job-export-1")).toHaveAttribute(
      "href",
      "https://example.com/export.zip",
    );

    const comboTrigger = within(drawer).getByRole("button", { name: "通知类型：筛选类型" });
    await input.click(comboTrigger);

    const comboboxPopup = await waitFor(() => {
      const el = document.querySelector('[data-slot="combobox-content"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    const jobsOption = within(comboboxPopup).getByText("后台任务");
    await input.click(jobsOption);

    expect(screen.getByTestId("notifications-drawer")).toBeVisible();
    await waitFor(() => expect(within(drawer).queryByText("通过了任务")).not.toBeInTheDocument());
    expect(within(drawer).getByTestId("job-row-job-live-1")).toBeVisible();
    expect(within(drawer).getByTestId("job-download-job-export-1")).toBeVisible();

    await input.click(within(drawer).getByRole("button", { name: "查看批量预标详情" }));

    await waitFor(() =>
      expect(screen.queryByTestId("notifications-drawer")).not.toBeInTheDocument(),
    );
    expect(await screen.findByTestId("job-detail-modal-job-live-1")).toBeVisible();
  });

  it("is discoverable and operable by ui-sdk createAgent", async () => {
    const agent = createAgent();
    renderWithProviders(<NotificationsPopover />);

    await screen.findByRole("button", { name: /通知，2 条未读/ });
    const entry = agent
      .snapshot()
      .find((node) => !node.offPage && node.label?.startsWith("通知，"));
    expect(entry).toBeDefined();

    await act(async () => {
      const result = await agent.act({ steps: [{ ref: entry!.label!, action: "press" }] });
      expect(result.ok, result.error?.message).toBe(true);
    });
    expect(await screen.findByTestId("notifications-drawer")).toBeVisible();
  });
});
