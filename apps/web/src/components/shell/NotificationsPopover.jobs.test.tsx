import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import type { MeResponse } from "@/api/auth";
import { useAuthStore } from "@/stores/authStore";
import { ApiError } from "@/api/client";
import { RailContext, type RailUtility } from "./RailUtilities";

class ProgressSocket {
  static readonly OPEN = 1;
  static readonly CONNECTING = 0;
  static instances: ProgressSocket[] = [];
  readyState = ProgressSocket.OPEN;
  onmessage: ((event: MessageEvent) => void) | null = null;
  close = vi.fn();

  constructor(readonly url: string) {
    ProgressSocket.instances.push(this);
  }

  sendProgress(
    job: {
      job_id: string;
      project_id: string;
      project_name: string;
      current: number;
      total: number;
    },
    receivedAt: number,
  ) {
    const clock = vi.spyOn(Date, "now").mockReturnValue(receivedAt);
    try {
      this.onmessage?.(
        new MessageEvent("message", { data: JSON.stringify({ status: "running", ...job }) }),
      );
    } finally {
      clock.mockRestore();
    }
  }
}

const aiHeading = "AI 预标注进行中";
const alpha = {
  job_id: "job-a",
  project_id: "alpha",
  project_name: "Alpha",
  current: 2,
  total: 5,
};
const beta = {
  job_id: "job-b",
  project_id: "beta",
  project_name: "Beta",
  current: 7,
  total: 10,
};

const mockList = vi.fn();
const mockCancel = vi.fn();
const mockGet = vi.fn();
vi.mock("@/api/asyncJobs", () => ({
  CANCELLABLE_ASYNC_JOB_KINDS: new Set([
    "export",
    "batch_predict",
    "dataset_import",
    "mask_qc",
    "mask_repair",
    "mask_format_import",
    "storage_migration_inventory",
    "storage_migration_copy",
  ]),
  asyncJobsApi: {
    list: (params: unknown, init?: RequestInit) => mockList(params, init),
    cancel: (id: string) => mockCancel(id),
    get: (id: string) => mockGet(id),
  },
}));

vi.mock("@/hooks/useNotifications", () => ({
  useNotifications: () => ({
    data: { pages: [{ items: [], total: 0, unread: 0, has_more: false, next_cursor: null }] },
    hasNextPage: false,
    isPending: false,
    isError: false,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
  }),
  useUnreadCount: () => ({ data: { unread: 0 } }),
  useMarkRead: () => ({ mutate: vi.fn(), isPending: false }),
  useMarkAllRead: () => ({ mutate: vi.fn(), isPending: false }),
  useClearReadNotifications: () => ({ mutate: vi.fn(), isPending: false }),
  useDeleteNotification: () => ({ mutate: vi.fn(), isPending: false }),
}));

import { NotificationsPopover } from "./NotificationsPopover";

function CurrentLocation() {
  const { pathname, search } = useLocation();
  return <span data-testid="current-location">{`${pathname}${search}`}</span>;
}

function RailHarness({ children }: { children: ReactNode }) {
  const [active, setActive] = useState<RailUtility | null>(null);
  const [notifications, setNotifications] = useState<HTMLDivElement | null>(null);
  const [account, setAccount] = useState<HTMLDivElement | null>(null);
  return (
    <RailContext.Provider
      value={{
        mode: "rail",
        active,
        slots: { notifications, account },
        drawerBody: null,
        setUtility: (id, open) => setActive(open ? id : (prev) => (prev === id ? null : prev)),
        dismissNavigation: () => setActive(null),
      }}
    >
      <div ref={setNotifications} />
      <div ref={setAccount} />
      {children}
    </RailContext.Provider>
  );
}

function renderUnifiedBell(mode: "rail" | "standalone" = "rail") {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchInterval: false } },
  });
  const body =
    mode === "rail" ? (
      <RailHarness>
        <NotificationsPopover />
      </RailHarness>
    ) : (
      <NotificationsPopover compact />
    );
  const view = render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        {body}
        <CurrentLocation />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, client: qc };
}

async function openJobsTab() {
  fireEvent.click(await screen.findByTestId("notifications-trigger"));
  fireEvent.click(await screen.findByTestId("notifications-tab-jobs"));
}

const baseRow = {
  id: "j1",
  kind: "batch_predict",
  project_id: "p1",
  user_id: "u1",
  project_display_id: null,
  project_name: null,
  status: "running" as const,
  progress_pct: 42,
  payload: {},
  result: {},
  error_message: null,
  celery_task_id: "c1",
  started_at: "2026-05-19T10:00:00Z",
  completed_at: null,
  created_at: "2026-05-19T09:59:00Z",
  updated_at: "2026-05-19T10:00:30Z",
};

describe("NotificationsPopover · 后台任务页签", () => {
  beforeEach(() => {
    ProgressSocket.instances = [];
    vi.stubGlobal("WebSocket", ProgressSocket);
    localStorage.clear();
    useAuthStore.getState().setAuth("jobs-u1-token", { id: "u1", role: "employee" } as MeResponse);
    mockList.mockReset();
    mockCancel.mockReset();
    mockGet.mockReset();
    mockCancel.mockResolvedValue({ status: "cancel_requested", id: "j1" });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("工作台独立模式关闭时不轮询后台任务，打开面板后才按需拉取", async () => {
    mockList.mockResolvedValue({ items: [baseRow], total: 1, has_more: false, next_cursor: null });
    renderUnifiedBell("standalone");
    await screen.findByTestId("notifications-trigger");
    expect(mockList).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("notifications-trigger"));
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByTestId("notifications-tab-jobs"));
    expect(await screen.findByTestId("job-row-j1")).toBeInTheDocument();
  });

  it("迁移清单显示未知总量并接入共享取消", async () => {
    useAuthStore
      .getState()
      .setAuth("migration-token", { id: "u1", role: "super_admin" } as MeResponse);
    mockList.mockResolvedValue({
      items: [{ ...baseRow, kind: "storage_migration_inventory", project_id: null }],
      total: 1,
      has_more: false,
      next_cursor: null,
    });
    renderUnifiedBell();
    await openJobsTab();
    expect(await screen.findByText("配置源迁移清单")).toBeInTheDocument();
    expect(screen.getByText(/清单总量未知/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("job-cancel-j1"));
    await waitFor(() => expect(mockCancel).toHaveBeenCalledWith("j1"));
  });

  it.each(["storage_migration_inventory", "storage_migration_copy"])(
    "同账号降权立即清除%s任务行、计数与已选详情",
    async (kind) => {
      useAuthStore
        .getState()
        .setAuth("migration-token", { id: "u1", role: "super_admin" } as MeResponse);
      const row = { ...baseRow, kind, project_id: null };
      mockList.mockResolvedValue({ items: [row], total: 1, has_more: false, next_cursor: null });
      mockGet.mockResolvedValue(row);
      renderUnifiedBell();
      await openJobsTab();
      fireEvent.click(await screen.findByRole("button", { name: /^查看.+详情$/ }));
      await screen.findByRole("dialog", { name: "后台任务详情" });
      mockList.mockResolvedValue({ items: [], total: 0, has_more: false, next_cursor: null });
      act(() => useAuthStore.getState().setUser({ id: "u1", role: "project_admin" } as MeResponse));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.queryByTestId("job-row-j1")).not.toBeInTheDocument();
      expect(screen.queryByTestId("jobs-activity-badge")).not.toBeInTheDocument();
      await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
    },
  );

  it.each(["role", "session"])("%s 变更后旧迁移列表晚返回不能重现", async (change) => {
    useAuthStore
      .getState()
      .setAuth("migration-token", { id: "u1", role: "super_admin" } as MeResponse);
    let resolve!: (value: unknown) => void;
    let signal!: AbortSignal;
    mockList
      .mockImplementationOnce((_params: unknown, init?: RequestInit) => {
        signal = init?.signal as AbortSignal;
        return new Promise((done) => {
          resolve = done;
        });
      })
      .mockResolvedValue({ items: [], total: 0, has_more: false, next_cursor: null });
    renderUnifiedBell();
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(1));
    act(() => {
      if (change === "role")
        useAuthStore.getState().setUser({ id: "u1", role: "project_admin" } as MeResponse);
      else {
        useAuthStore.getState().logout();
        useAuthStore
          .getState()
          .setAuth("migration-token", { id: "u1", role: "super_admin" } as MeResponse);
      }
    });
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
    expect(signal.aborted).toBe(true);
    await act(async () =>
      resolve({
        items: [{ ...baseRow, kind: "storage_migration_inventory" }],
        total: 1,
        has_more: false,
        next_cursor: null,
      }),
    );
    await openJobsTab();
    expect(screen.queryByTestId("job-row-j1")).not.toBeInTheDocument();
    expect(screen.queryByTestId("jobs-activity-badge")).not.toBeInTheDocument();
  });

  it("同账号降权后的迟到取消响应不刷新新权限列表", async () => {
    useAuthStore
      .getState()
      .setAuth("migration-token", { id: "u1", role: "super_admin" } as MeResponse);
    let resolve!: (value: unknown) => void;
    mockList.mockResolvedValue({
      items: [{ ...baseRow, kind: "storage_migration_inventory" }],
      total: 1,
      has_more: false,
      next_cursor: null,
    });
    mockCancel.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    renderUnifiedBell();
    await openJobsTab();
    fireEvent.click(await screen.findByTestId("job-cancel-j1"));
    mockList.mockResolvedValue({ items: [], total: 0, has_more: false, next_cursor: null });
    act(() => useAuthStore.getState().setUser({ id: "u1", role: "project_admin" } as MeResponse));
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
    await act(async () => resolve({ status: "cancelled", id: "j1" }));
    expect(mockList).toHaveBeenCalledTimes(2);
  });

  it("服务端撤权清空旧任务，后续网络错误不恢复私密行", async () => {
    mockList.mockResolvedValue({
      items: [{ ...baseRow, kind: "storage_migration_inventory" }],
      total: 1,
      has_more: false,
      next_cursor: null,
    });
    const { client } = renderUnifiedBell();
    await openJobsTab();
    await screen.findByTestId("job-row-j1");
    mockList.mockRejectedValueOnce(new ApiError(403, "denied"));
    await act(() => client.invalidateQueries({ queryKey: ["async-jobs"] }));
    await waitFor(() => expect(screen.queryByTestId("job-row-j1")).not.toBeInTheDocument());
    mockList.mockRejectedValue(new Error("network"));
    const calls = mockList.mock.calls.length;
    await act(() => client.invalidateQueries({ queryKey: ["async-jobs"] }));
    expect(mockList).toHaveBeenCalledTimes(calls);
    expect(screen.queryByTestId("job-row-j1")).not.toBeInTheDocument();
    client.clear();
  });

  it("空列表时没有活动标记，打开任务页签显示空态", async () => {
    mockList.mockResolvedValue({ items: [], total: 0, has_more: false, next_cursor: null });
    renderUnifiedBell();
    await openJobsTab();
    await screen.findByText("暂无后台任务");
    expect(screen.queryByTestId("jobs-activity-badge")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: aiHeading })).not.toBeInTheDocument();
    expect(ProgressSocket.instances).toHaveLength(0);
  });

  it.each(["running", "pending"])("有 %s 异步任务时按钮提示有任务进行中", async (status) => {
    mockList.mockResolvedValue({
      items: [{ ...baseRow, status }],
      total: 1,
      has_more: false,
      next_cursor: null,
    });
    renderUnifiedBell();
    const trigger = await screen.findByRole("button", {
      name: "通知，0 条未读，有 1 个后台任务进行中",
    });
    expect(screen.getByTestId("jobs-activity-badge")).toBeVisible();
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId("notifications-tab-jobs"));
    expect(await screen.findByTestId("job-row-j1")).toBeInTheDocument();
  });

  it("仅有 AI 预标注时同一入口打开进度，最近更新的项目排在前面且可直达", async () => {
    useAuthStore
      .getState()
      .setAuth("admin-token", { id: "u1", role: "project_admin" } as MeResponse);
    mockList.mockResolvedValue({ items: [], total: 0, has_more: false, next_cursor: null });
    renderUnifiedBell();
    expect(ProgressSocket.instances).toHaveLength(1);
    const socket = ProgressSocket.instances[0];
    expect(socket.url).toContain("/ws/prediction-jobs");
    act(() => {
      socket.sendProgress(alpha, 1);
      socket.sendProgress(beta, 2);
    });

    const trigger = screen.getByRole("button", {
      name: "通知，0 条未读，有 2 个后台任务进行中",
    });
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId("notifications-tab-jobs"));
    await screen.findByRole("heading", { name: aiHeading });
    const projects = screen.getAllByRole("link");
    expect(projects.map((project) => project.getAttribute("href"))).toEqual([
      "/ai-pre?project_id=beta",
      "/ai-pre?project_id=alpha",
    ]);
    expect(projects[0]).toHaveTextContent("7/10 · 70%");
    expect(screen.getByRole("progressbar", { name: "Beta 预标进度" })).toHaveAttribute(
      "aria-valuenow",
      "70",
    );
    fireEvent.click(projects[0]);
    expect(screen.getByTestId("current-location")).toHaveTextContent("/ai-pre?project_id=beta");
    expect(screen.queryByRole("dialog", { name: "通知" })).not.toBeInTheDocument();
    expect(ProgressSocket.instances).toHaveLength(1);
  });

  it("两种任务同时进行时合并活动计数并在任务页签内分开呈现", async () => {
    useAuthStore.getState().setAuth("admin-token", { id: "u1", role: "super_admin" } as MeResponse);
    mockList.mockResolvedValue({
      items: [baseRow],
      total: 1,
      has_more: false,
      next_cursor: null,
    });
    renderUnifiedBell();
    act(() => ProgressSocket.instances[0].sendProgress(alpha, 1));

    const trigger = await screen.findByRole("button", {
      name: "通知，0 条未读，有 2 个后台任务进行中",
    });
    expect(screen.getByTestId("jobs-activity-badge")).toBeVisible();
    fireEvent.click(trigger);
    const jobsTab = await screen.findByTestId("notifications-tab-jobs");
    expect(jobsTab).toHaveTextContent("后台任务");
    expect(jobsTab).toHaveTextContent("2");
    fireEvent.click(jobsTab);
    expect(await screen.findByRole("heading", { name: aiHeading })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Alpha/ })).toBeInTheDocument();
    expect(await screen.findByTestId("job-row-j1")).toBeInTheDocument();
  });

  it("切换到另一管理员时不展示上一账号的预标项目", async () => {
    useAuthStore
      .getState()
      .setAuth("admin-token", { id: "u1", role: "project_admin" } as MeResponse);
    mockList.mockResolvedValue({ items: [], total: 0, has_more: false, next_cursor: null });
    renderUnifiedBell();
    const formerSocket = ProgressSocket.instances[0];
    act(() => formerSocket.sendProgress(alpha, 1));
    await openJobsTab();
    await screen.findByRole("link", { name: /Alpha/ });

    act(() =>
      useAuthStore
        .getState()
        .setAuth("other-token", { id: "u2", role: "project_admin" } as MeResponse),
    );
    expect(formerSocket.close).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("jobs-activity-badge")).not.toBeInTheDocument();
    await openJobsTab();
    await screen.findByText("暂无后台任务");
    expect(screen.queryByRole("link", { name: /Alpha/ })).not.toBeInTheDocument();
    expect(ProgressSocket.instances).toHaveLength(2);
    act(() => ProgressSocket.instances[1].sendProgress(beta, 2));
    expect(await screen.findByRole("link", { name: /Beta/ })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Alpha/ })).not.toBeInTheDocument();
  });

  it("只有已结束的任务时不显示活动标记", async () => {
    mockList.mockResolvedValue({
      items: [
        { ...baseRow, status: "completed", progress_pct: 100 },
        { ...baseRow, id: "j2", status: "failed", error_message: "boom" },
      ],
      total: 2,
      has_more: false,
      next_cursor: null,
    });
    renderUnifiedBell();
    await openJobsTab();
    await screen.findByTestId("job-row-j1");
    expect(screen.queryByTestId("jobs-activity-badge")).not.toBeInTheDocument();
  });

  it("游标翻页自动加载更早记录后可直达指定作业，跨页重复记录只显示一次且无手动加载按钮", async () => {
    let observerCallback: IntersectionObserverCallback | null = null;
    const originalIO = globalThis.IntersectionObserver;
    class MockIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = "";
      readonly thresholds = [];
      constructor(cb: IntersectionObserverCallback) {
        observerCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
    try {
      mockList.mockImplementation(({ cursor }: { cursor?: string }) =>
        !cursor
          ? { items: [baseRow], total: 3, has_more: true, next_cursor: "cur-2" }
          : {
              items: [
                baseRow,
                { ...baseRow, id: "older", kind: "dataset_import", status: "completed" },
              ],
              total: null,
              has_more: false,
              next_cursor: null,
            },
      );
      mockGet.mockResolvedValue({
        ...baseRow,
        id: "older",
        kind: "dataset_import",
        status: "completed",
        result: { imported: 6, skipped: 0 },
      });
      renderUnifiedBell();
      await openJobsTab();
      expect(await screen.findByTestId("job-row-j1")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "加载更早任务" })).not.toBeInTheDocument();
      expect(observerCallback).not.toBeNull();
      await act(async () => {
        observerCallback?.(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
      expect(await screen.findByTestId("job-row-older")).toBeInTheDocument();
      expect(screen.getAllByTestId("job-row-j1")).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "查看数据集导入详情" }));
      expect(await screen.findByText("导入 6 / 跳过 0")).toBeInTheDocument();
      expect(mockGet).toHaveBeenCalledWith("older");
      expect(mockList).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 20, cursor: "cur-2" }),
        {
          signal: expect.any(AbortSignal),
        },
      );
    } finally {
      vi.stubGlobal("IntersectionObserver", originalIO);
    }
  });

  it("查询失败显示重试，不误报没有后台任务", async () => {
    mockList.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({
      items: [baseRow],
      total: 1,
      has_more: false,
      next_cursor: null,
    });
    renderUnifiedBell();
    await openJobsTab();
    expect(await screen.findByRole("alert")).toHaveTextContent("后台任务加载失败");
    expect(screen.queryByText("暂无后台任务")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    expect(await screen.findByTestId("job-row-j1")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each(["native_json", "aap_json"])("导出作业保留 %s 的格式摘要与下载", async (target) => {
    mockList.mockResolvedValue({
      items: [
        {
          ...baseRow,
          kind: "export",
          status: "completed" as const,
          progress_pct: 100,
          payload: { project_display_id: "P-DEMO", targets: ["coco", "yolo-det", target] },
          result: {
            download_url: "https://download.example/export.zip",
            file_count: 3,
            size_bytes: 1536,
            expires_at: "2099-01-01T00:00:00Z",
          },
        },
      ],
      total: 1,
      has_more: false,
      next_cursor: null,
    });
    renderUnifiedBell();
    await openJobsTab();
    const row = await screen.findByTestId("job-row-j1");
    expect(row).toHaveTextContent("P-DEMO · COCO + YOLO DET + 原生 JSON");
    expect(row).toHaveTextContent("ZIP · 3 个文件 · 1.5 KB");
    expect(screen.getByTestId("job-download-j1")).toHaveAttribute(
      "href",
      "https://download.example/export.zip",
    );
  });

  it("仅为运行中的可取消 kind 展示取消入口并调用统一取消 API", async () => {
    mockList.mockResolvedValue({
      items: [
        baseRow,
        { ...baseRow, id: "j2", kind: "export" },
        { ...baseRow, id: "j3", kind: "predictions_import" },
        { ...baseRow, id: "j4", kind: "audit_archive" },
      ],
      total: 4,
      has_more: false,
      next_cursor: null,
    });
    renderUnifiedBell();
    await openJobsTab();
    fireEvent.click(await screen.findByTestId("job-cancel-j1"));
    await waitFor(() => expect(mockCancel).toHaveBeenCalledWith("j1"));
    fireEvent.click(screen.getByTestId("job-cancel-j2"));
    await waitFor(() => expect(mockCancel).toHaveBeenCalledWith("j2"));
    expect(screen.queryByTestId("job-cancel-j3")).toBeNull();
    expect(screen.queryByTestId("job-cancel-j4")).toBeNull();
  });

  const mixedRows = {
    items: [
      { ...baseRow, id: "run1", status: "running" as const },
      { ...baseRow, id: "done1", status: "completed" as const, progress_pct: 100 },
      { ...baseRow, id: "fail1", status: "failed" as const, error_message: "boom" },
    ],
    total: 3,
    has_more: false,
    next_cursor: null,
  };

  it("进行中筛选只显示 pending/running，剔除终态", async () => {
    mockList.mockResolvedValue(mixedRows);
    renderUnifiedBell();
    await openJobsTab();
    expect(await screen.findByTestId("job-row-done1")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("jobs-bell-filter-active"));
    expect(screen.getByTestId("job-row-run1")).toBeInTheDocument();
    expect(screen.queryByTestId("job-row-done1")).toBeNull();
    expect(screen.queryByTestId("job-row-fail1")).toBeNull();
  });

  it("dismiss 一条终态任务后消失；进行中无 ✕ 且不被「清空已结束」移除", async () => {
    mockList.mockResolvedValue(mixedRows);
    renderUnifiedBell();
    await openJobsTab();
    expect(screen.queryByTestId("job-dismiss-run1")).toBeNull();
    fireEvent.click(await screen.findByTestId("job-dismiss-done1"));
    expect(screen.queryByTestId("job-row-done1")).toBeNull();
    fireEvent.click(screen.getByTestId("jobs-bell-clear-terminal"));
    expect(screen.queryByTestId("job-row-fail1")).toBeNull();
    expect(screen.getByTestId("job-row-run1")).toBeInTheDocument();
    expect(screen.queryByTestId("jobs-bell-clear-terminal")).toBeNull();
  });

  it("filter 与 dismiss 持久化，重挂载后保留", async () => {
    mockList.mockResolvedValue(mixedRows);
    const first = renderUnifiedBell();
    await openJobsTab();
    fireEvent.click(await screen.findByTestId("job-dismiss-done1"));
    fireEvent.click(screen.getByTestId("jobs-bell-filter-active"));
    expect(localStorage.getItem("wb:jobsbell:filter:u1")).toBe("active");
    expect(JSON.parse(localStorage.getItem("wb:jobsbell:dismissed:u1") ?? "[]")).toContain("done1");

    first.unmount();
    renderUnifiedBell();
    await openJobsTab();
    expect(screen.getByTestId("jobs-bell-filter-active").getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByTestId("jobs-bell-filter-all"));
    expect(await screen.findByTestId("job-row-fail1")).toBeInTheDocument();
    expect(screen.queryByTestId("job-row-done1")).toBeNull();
  });

  it("dismiss 集合收敛：滑出窗口的 id 从 localStorage 清掉", async () => {
    localStorage.setItem("wb:jobsbell:dismissed:u1", JSON.stringify(["done1", "slid-out-id"]));
    mockList.mockResolvedValue({
      items: [{ ...baseRow, id: "done1", status: "completed" as const, progress_pct: 100 }],
      total: 1,
      has_more: false,
      next_cursor: null,
    });
    renderUnifiedBell();
    await screen.findByTestId("notifications-trigger");
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem("wb:jobsbell:dismissed:u1") ?? "[]")).toEqual([
        "done1",
      ]);
    });
  });

  it("切换账号时旧列表迟到响应不会泄露到新账号", async () => {
    let resolveFirst!: (value: unknown) => void;
    mockList
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({ items: [], total: 0, has_more: false, next_cursor: null });
    renderUnifiedBell();
    await waitFor(() =>
      expect(mockList).toHaveBeenCalledWith(expect.objectContaining({ limit: 20 }), {
        signal: expect.any(AbortSignal),
      }),
    );

    act(() =>
      useAuthStore
        .getState()
        .setAuth("jobs-u2-token", { id: "u2", role: "employee" } as MeResponse),
    );
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
    await act(async () =>
      resolveFirst({
        items: [{ ...baseRow, id: "alice-job" }],
        total: 1,
        has_more: false,
        next_cursor: null,
      }),
    );
    expect(screen.queryByTestId("job-row-alice-job")).not.toBeInTheDocument();
  });

  it("同一账号切换 token epoch 时旧列表迟到响应不会泄露", async () => {
    let resolveFirst!: (value: unknown) => void;
    let firstSignal!: AbortSignal;
    mockList
      .mockImplementationOnce((_params: unknown, init?: RequestInit) => {
        firstSignal = init?.signal as AbortSignal;
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      })
      .mockResolvedValueOnce({ items: [], total: 0, has_more: false, next_cursor: null });
    renderUnifiedBell();
    await waitFor(() =>
      expect(mockList).toHaveBeenCalledWith(expect.objectContaining({ limit: 20 }), {
        signal: expect.any(AbortSignal),
      }),
    );

    act(() =>
      useAuthStore
        .getState()
        .setAuth("jobs-u1-token-2", { id: "u1", role: "employee" } as MeResponse),
    );
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
    expect(firstSignal.aborted).toBe(true);
    await act(async () =>
      resolveFirst({
        items: [{ ...baseRow, id: "old-token-job" }],
        total: 1,
        has_more: false,
        next_cursor: null,
      }),
    );
    expect(screen.queryByTestId("job-row-old-token-job")).not.toBeInTheDocument();
  });

  it("切换账号时已选详情立即关闭，不保留旧账号作业", async () => {
    mockList.mockResolvedValue({
      items: [{ ...baseRow, status: "completed" as const, progress_pct: 100 }],
      total: 1,
      has_more: false,
      next_cursor: null,
    });
    mockGet.mockResolvedValue({ ...baseRow, status: "completed" as const, progress_pct: 100 });
    renderUnifiedBell();
    await openJobsTab();
    fireEvent.click(await screen.findByRole("button", { name: "查看批量预标详情" }));
    expect(await screen.findByRole("dialog", { name: "后台任务详情" })).toBeInTheDocument();

    act(() =>
      useAuthStore
        .getState()
        .setAuth("jobs-u2-token", { id: "u2", role: "employee" } as MeResponse),
    );
    expect(screen.queryByRole("dialog", { name: "后台任务详情" })).not.toBeInTheDocument();
  });

  it("取消响应迟到到另一账号时不提示成功也不触发新账号刷新", async () => {
    let resolveCancel!: (value: unknown) => void;
    mockList.mockResolvedValue({ items: [baseRow], total: 1, has_more: false, next_cursor: null });
    mockCancel.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCancel = resolve;
        }),
    );
    renderUnifiedBell();
    await openJobsTab();
    fireEvent.click(await screen.findByTestId("job-cancel-j1"));
    act(() =>
      useAuthStore
        .getState()
        .setAuth("jobs-u2-token", { id: "u2", role: "employee" } as MeResponse),
    );
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
    await act(async () => resolveCancel({ status: "cancelled", id: "j1" }));
    expect(mockList).toHaveBeenCalledTimes(2);
  });

  it("通知偏好设置入口关闭弹层并跳转到通知设置页", async () => {
    mockList.mockResolvedValue({ items: [], total: 0, has_more: false, next_cursor: null });
    renderUnifiedBell();
    fireEvent.click(await screen.findByTestId("notifications-trigger"));
    fireEvent.click(await screen.findByRole("button", { name: "通知偏好设置" }));
    expect(screen.getByTestId("current-location")).toHaveTextContent(
      "/settings?section=notifications",
    );
    expect(screen.queryByRole("dialog", { name: "通知" })).not.toBeInTheDocument();
  });
});
