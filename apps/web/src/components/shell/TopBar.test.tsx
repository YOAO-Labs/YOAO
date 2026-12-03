import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, createPath, RouterProvider } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockAuthApi = vi.hoisted(() => ({
  logout: vi.fn(),
}));
const mockOfflineQueue = vi.hoisted(() => ({
  count: vi.fn(),
  drain: vi.fn(),
  replaceAnnotationId: vi.fn(),
}));
const mockTasksApi = vi.hoisted(() => ({
  createAnnotation: vi.fn(),
  updateAnnotation: vi.fn(),
  deleteAnnotation: vi.fn(),
}));

vi.mock("@/api/auth", () => ({ authApi: mockAuthApi }));
vi.mock("@/api/tasks", () => ({ tasksApi: mockTasksApi }));
vi.mock("@/pages/Workbench/state/offlineQueue", () => ({
  ...mockOfflineQueue,
  countDurably: mockOfflineQueue.count,
}));
vi.mock("@/hooks/useTheme", () => ({
  useTheme: () => ({ resolved: "light", setTheme: vi.fn() }),
}));
vi.mock("./NotificationsPopover", () => ({
  NotificationsPopover: () => <button type="button">通知</button>,
}));
vi.mock("./PreannotateJobsBadge", () => ({ PreannotateJobsBadge: () => null }));
vi.mock("./JobsBell", () => ({ JobsBell: () => null }));

import type { MeResponse } from "@/api/auth";
import { searchApi, type SearchResponse } from "@/api/search";
import { useAuthStore } from "@/stores/authStore";
import { TopBar } from "./TopBar";

const user: MeResponse = {
  id: "user-1",
  email: "annotator@example.com",
  name: "Annotator",
  role: "employee",
  group_name: null,
  status: "active",
  created_at: "2026-05-10T00:00:00Z",
};

const start = "/dashboard?scope=mine";
const noResults: SearchResponse = { projects: [], tasks: [], datasets: [], members: [] };
const search = vi.spyOn(searchApi, "query");

function renderTopBar(compact = false) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter([{ path: "*", element: <TopBar showHamburger={compact} /> }], {
    initialEntries: [start],
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { ...view, router };
}

describe("TopBar", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    search.mockReset().mockResolvedValue(noResults);
    useAuthStore.getState().setAuth("jwt", user);
    mockAuthApi.logout.mockResolvedValue(undefined);
    mockOfflineQueue.count.mockResolvedValue(0);
    mockOfflineQueue.drain.mockResolvedValue({ ok: 0, failed: 0 });
    mockOfflineQueue.replaceAnnotationId.mockResolvedValue(undefined);
  });

  it("keeps the shell available while notifications load", async () => {
    renderTopBar();

    expect(screen.getByRole("button", { name: "通知加载中" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled();
    expect(await screen.findByRole("button", { name: "通知" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "通知加载中" })).not.toBeInTheDocument();
  });

  it.each([false, true])(
    "keeps health and performance out of the admin top bar (compact=%s)",
    async (compact) => {
      useAuthStore.getState().setAuth("jwt", { ...user, role: "super_admin" });
      renderTopBar(compact);
      expect(await screen.findByRole("button", { name: "通知" })).toBeEnabled();
      expect(screen.queryByRole("button", { name: /系统健康|性能监控/ })).not.toBeInTheDocument();
      expect(screen.queryByRole("link", { name: /系统健康|性能监控/ })).not.toBeInTheDocument();
    },
  );

  it("有离线操作时先展示同步或保留记录的明确选择", async () => {
    mockOfflineQueue.count.mockResolvedValue(2);
    renderTopBar();

    fireEvent.click(screen.getByTitle("退出登录"));

    await waitFor(() => expect(screen.getByTestId("logout-offline-prompt")).toBeInTheDocument());
    expect(screen.getByTestId("logout-sync-queue")).toHaveTextContent("同步并退出");
    expect(screen.getByTestId("logout-keep-queue")).toHaveTextContent("保留记录并退出");
    expect(mockAuthApi.logout).not.toHaveBeenCalled();
  });

  it("选择保留记录并退出时不清空离线队列", async () => {
    mockOfflineQueue.count.mockResolvedValue(1);
    renderTopBar();

    fireEvent.click(screen.getByTitle("退出登录"));
    await waitFor(() => expect(screen.getByTestId("logout-keep-queue")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("logout-keep-queue"));

    await waitFor(() => expect(mockAuthApi.logout).toHaveBeenCalledOnce());
    expect(mockOfflineQueue.drain).not.toHaveBeenCalled();
    expect(useAuthStore.getState().user).toBeNull();
  });

  it("同步失败时保留对话框并显示可重试错误", async () => {
    mockOfflineQueue.count.mockResolvedValue(1);
    mockOfflineQueue.drain.mockRejectedValue(new Error("network unavailable"));
    renderTopBar();

    fireEvent.click(screen.getByTitle("退出登录"));
    await waitFor(() => expect(screen.getByTestId("logout-sync-queue")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("logout-sync-queue"));

    await waitFor(() => expect(screen.getByTestId("logout-sync-error")).toBeInTheDocument());
    expect(screen.getByTestId("logout-sync-error")).toHaveTextContent("network unavailable");
    expect(screen.getByTestId("logout-keep-queue")).toBeInTheDocument();
    expect(mockAuthApi.logout).not.toHaveBeenCalled();
  });

  it.each(["Control", "Meta"])("%s+K 打开后聚焦搜索框，Escape 将焦点还给原按钮", async (key) => {
    const keyboard = userEvent.setup();
    const { router, unmount } = renderTopBar();
    const opener = screen.getByRole("button", { name: "刷新" });
    opener.focus();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(search).not.toHaveBeenCalled();

    await keyboard.keyboard(`{${key}>}k{/${key}}`);
    const input = await screen.findByRole("combobox", { name: "搜索项目、任务、数据集、成员" });
    expect(input).toHaveFocus();
    expect(screen.getByRole("dialog", { name: "全局搜索" })).toBeInTheDocument();
    expect(search).not.toHaveBeenCalled();
    await keyboard.type(input, "无结果");
    expect(await screen.findByText("没有找到结果")).toBeVisible();
    await keyboard.keyboard("{Escape}");
    await waitFor(() => expect(opener).toHaveFocus());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(createPath(router.state.location)).toBe(start);
    unmount();
    expect(fireEvent.keyDown(document.body, { key: "k", ctrlKey: true, cancelable: true })).toBe(
      true,
    );
  });

  it("紧凑布局保留搜索按钮，关闭后不会在后台执行等待中的搜索", async () => {
    const pointer = userEvent.setup();
    renderTopBar(true);
    const trigger = screen.getByRole("button", { name: "全局搜索" });
    await pointer.click(trigger);
    const input = await screen.findByRole("combobox");
    expect(input).toHaveFocus();
    expect(screen.getByText("开始输入以搜索")).toBeVisible();
    vi.useFakeTimers();
    try {
      fireEvent.input(input, { target: { value: "后台查询" } });
      fireEvent.keyDown(input, { key: "Escape" });
      await act(() => vi.advanceTimersByTimeAsync(500));
      expect(trigger).toHaveFocus();
      expect(search).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("方向键选择服务端结果，Enter 只写入一个准确的历史记录", async () => {
    search.mockResolvedValue({
      ...noResults,
      projects: [
        {
          id: "p-1",
          name: "街道",
          display_id: "P01",
          type_key: "image",
          data_type: "image",
          type_label: "图像",
        },
      ],
      datasets: [{ id: "d-2", name: "采集样本", data_type: "video" }],
    });
    const keyboard = userEvent.setup();
    const { router } = renderTopBar();
    await keyboard.keyboard("{Control>}k{/Control}");
    const input = await screen.findByRole("combobox");
    await keyboard.type(input, "D02");
    const dataset = await screen.findByRole("option", { name: /采集样本/ });
    expect(search).toHaveBeenCalledWith("D02", 5, { signal: expect.any(AbortSignal) });
    expect(screen.getByRole("listbox", { name: "搜索结果" })).toHaveAttribute(
      "id",
      input.getAttribute("aria-controls"),
    );
    expect(screen.queryByText("没有找到结果")).not.toBeInTheDocument();
    await keyboard.keyboard("{ArrowDown}");
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute("aria-activedescendant", dataset.id);
    expect(router.state.location.pathname).toBe("/dashboard");
    await keyboard.keyboard("{Enter}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(createPath(router.state.location)).toBe("/datasets/d-2");
    await act(() => router.navigate(-1));
    expect(createPath(router.state.location)).toBe(start);
  });

  it("输入法确认不执行命令；提交后可点击结果打开任务原链接", async () => {
    search.mockResolvedValue({
      ...noResults,
      tasks: [
        {
          id: "t-7",
          display_id: "T07",
          file_name: "街道.png",
          project_id: "p-8",
          project_name: "采集",
        },
      ],
    });
    const pointer = userEvent.setup();
    const { router } = renderTopBar();
    await pointer.click(screen.getByRole("button", { name: "全局搜索" }));
    const input = await screen.findByRole("combobox");
    await pointer.type(input, "图");
    await screen.findByRole("option", { name: /街道/ });
    vi.useFakeTimers();
    try {
      fireEvent.compositionStart(input);
      fireEvent.input(input, { target: { value: "图片" }, isComposing: true });
      fireEvent.keyDown(input, { key: "Enter", isComposing: true, keyCode: 229 });
      await act(() => vi.advanceTimersByTimeAsync(500));
      expect(search).toHaveBeenCalledOnce();
      expect(input).toHaveFocus();
      expect(createPath(router.state.location)).toBe(start);
    } finally {
      vi.useRealTimers();
    }
    fireEvent.compositionEnd(input, { data: "片" });
    await waitFor(() => expect(search).toHaveBeenCalledWith("图片", 5, expect.anything()));
    await pointer.click(await screen.findByRole("option", { name: /街道/ }));
    expect(createPath(router.state.location)).toBe("/projects/p-8/annotate?task=t-7");
  });

  it("先输入的慢请求不能替换新结果或留下可跳转的旧行", async () => {
    let finishSlow!: (response: SearchResponse) => void;
    const slow = new Promise<SearchResponse>((resolve) => {
      finishSlow = resolve;
    });
    search.mockImplementation((q) =>
      q === "旧"
        ? slow
        : Promise.resolve({
            ...noResults,
            members: [{ id: "m-3", name: "新成员", email: "member@example.com", role: "employee" }],
          }),
    );
    const pointer = userEvent.setup();
    const { router } = renderTopBar();
    await pointer.click(screen.getByRole("button", { name: "全局搜索" }));
    const input = await screen.findByRole("combobox");
    await pointer.type(input, "旧");
    await waitFor(() => expect(search).toHaveBeenCalledWith("旧", 5, expect.anything()));
    await pointer.clear(input);
    await pointer.type(input, "新");
    await screen.findByRole("option", { name: /新成员/ });
    await act(async () => {
      finishSlow({ ...noResults, datasets: [{ id: "old", name: "旧数据集", data_type: "image" }] });
      await slow;
    });
    expect(screen.queryByRole("option", { name: /旧数据集/ })).not.toBeInTheDocument();
    fireEvent.input(input, { target: { value: "另一位成员" } });
    expect(screen.queryByRole("option")).not.toBeInTheDocument();
    await pointer.keyboard("{Enter}");
    expect(router.state.location.pathname).toBe("/dashboard");
    await pointer.click(await screen.findByRole("option", { name: /新成员/ }));
    expect(createPath(router.state.location)).toBe("/users?focus=m-3");
  });
});
