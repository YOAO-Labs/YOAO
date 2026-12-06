import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, createPath, RouterProvider } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockSetTheme } = vi.hoisted(() => ({ mockSetTheme: vi.fn() }));
vi.mock("@/hooks/useTheme", () => ({
  useTheme: () => ({ resolved: "light", setTheme: mockSetTheme }),
}));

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
  });

  it.each([false, true])(
    "leaves account and utility actions out of the header (compact=%s)",
    (compact) => {
      renderTopBar(compact);

      expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled();
      expect(
        screen.queryByRole("button", { name: /账户|退出登录|通知|后台任务|预标注/ }),
      ).not.toBeInTheDocument();
      expect(screen.queryByRole("link", { name: /个人资料/ })).not.toBeInTheDocument();
    },
  );

  it.each([false, true])(
    "keeps health and performance out of the admin top bar (compact=%s)",
    (compact) => {
      useAuthStore.getState().setAuth("jwt", { ...user, role: "super_admin" });
      renderTopBar(compact);
      expect(screen.queryByRole("button", { name: /系统健康|性能监控/ })).not.toBeInTheDocument();
      expect(screen.queryByRole("link", { name: /系统健康|性能监控/ })).not.toBeInTheDocument();
    },
  );

  it("renders the desktop sidebar toggle in the top bar and wires aria-expanded and aria-controls", () => {
    const onToggle = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          path: "*",
          element: (
            <TopBar
              showHamburger={false}
              sidebarToggle={{ collapsed: false, controlsId: "sidebar-panel", onToggle }}
            />
          ),
        },
      ],
      { initialEntries: [start] },
    );
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const toggle = screen.getByRole("button", { name: "收起侧边栏" });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveAttribute("aria-controls", "sidebar-panel");
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("passes the theme button element as transition origin and preserves focus on click", () => {
    renderTopBar();
    const themeBtn = screen.getByRole("button", { name: "当前日间，切到夜间" });
    themeBtn.focus();
    fireEvent.click(themeBtn);
    expect(mockSetTheme).toHaveBeenCalledWith("dark", { origin: themeBtn });
    expect(themeBtn).toHaveFocus();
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
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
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
      fireEvent.keyDown(input, { key: "Escape", isComposing: true, keyCode: 229 });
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
