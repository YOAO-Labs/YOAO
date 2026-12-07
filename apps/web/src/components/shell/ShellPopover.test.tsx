import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestUser } from "@/test/auth";
import { useAuthStore } from "@/stores/authStore";
import { WorkspaceNavigation } from "./WorkspaceNavigation";

const fixture = vi.hoisted(() => ({ unread: 0 }));
vi.mock("@/hooks/useProjects", () => ({
  useProjectPage: () => ({ data: { items: [] } }),
}));
vi.mock("@/hooks/useGlobalPreannotationJobs", () => ({
  useGlobalPreannotationJobs: () => ({ runningJobs: [] }),
}));

vi.mock("@/api/asyncJobs", () => ({
  CANCELLABLE_ASYNC_JOB_KINDS: new Set(),
  asyncJobsApi: {
    list: async () => ({ items: [], total: 0, has_more: false, next_cursor: null }),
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
  useUnreadCount: () => ({ data: { unread: fixture.unread } }),
  useMarkRead: () => ({ mutate: vi.fn(), isPending: false }),
  useMarkAllRead: () => ({ mutate: vi.fn(), isPending: false }),
  useClearReadNotifications: () => ({ mutate: vi.fn(), isPending: false }),
  useDeleteNotification: () => ({ mutate: vi.fn(), isPending: false }),
}));

function CurrentLocation() {
  const { pathname, search } = useLocation();
  return (
    <output aria-label="当前位置">
      {pathname}
      {search}
    </output>
  );
}

function renderPanels(compact = false) {
  const outsideClick = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/dashboard"]}>
        <button onClick={outsideClick}>正文操作</button>
        <WorkspaceNavigation compact={compact} />
        <CurrentLocation />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return outsideClick;
}

const panels = [{ trigger: "通知，0 条未读", label: "通知" }];

describe("管理界面一级导航", () => {
  beforeEach(() => {
    fixture.unread = 0;
    localStorage.removeItem("anno.sidebar-layout");
    useAuthStore
      .getState()
      .setAuth("fixture-token", createTestUser({ name: "李明", role: "viewer" }));
  });

  it.each(panels)(
    "$trigger keeps inside clicks and closes on outside interaction",
    async ({ trigger, label }) => {
      const outsideClick = renderPanels();
      fireEvent.click(await screen.findByRole("button", { name: trigger }));
      const panel = await screen.findByRole("dialog", { name: label });
      fireEvent.pointerDown(panel);
      fireEvent.click(panel);
      expect(panel).toBeInTheDocument();

      const outside = screen.getByRole("button", { name: "正文操作" });
      fireEvent.pointerDown(outside);
      fireEvent.click(outside);
      expect(screen.queryByRole("dialog", { name: label })).not.toBeInTheDocument();
      expect(outsideClick).toHaveBeenCalledOnce();
    },
  );

  it.each(panels)(
    "$trigger toggles off on its trigger and Escape restores focus",
    async ({ trigger, label }) => {
      renderPanels();
      const button = await screen.findByRole("button", { name: trigger });
      fireEvent.click(button);
      await screen.findByRole("dialog", { name: label });
      fireEvent.pointerDown(button);
      fireEvent.click(button);
      expect(screen.queryByRole("dialog", { name: label })).not.toBeInTheDocument();

      fireEvent.click(button);
      fireEvent.keyDown(await screen.findByRole("dialog", { name: label }), { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: label })).not.toBeInTheDocument();
      expect(button).toHaveFocus();
    },
  );

  it.each(panels)("键盘可从 $trigger 进入面板操作并返回原按钮", async ({ trigger, label }) => {
    const keyboard = userEvent.setup();
    renderPanels();
    const opener = await screen.findByRole("button", { name: trigger });
    opener.focus();
    await keyboard.keyboard("{Enter}");
    const panel = await screen.findByRole("dialog", { name: label });
    await keyboard.tab();
    expect(within(panel).getByRole("button", { name: "通知偏好设置" })).toHaveFocus();
    await keyboard.tab();
    expect(within(panel).getByRole("tab", { name: "通知" })).toHaveFocus();
    await keyboard.keyboard("{Escape}");
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("通知与后台任务在统一面板中以页签切换", async () => {
    const input = userEvent.setup();
    renderPanels();
    await input.click(await screen.findByRole("button", { name: "通知，0 条未读" }));
    const dialog = await screen.findByRole("dialog", { name: "通知" });
    expect(within(dialog).getByRole("tab", { name: "通知", selected: true })).toBeVisible();
    await input.click(within(dialog).getByRole("tab", { name: "后台任务" }));
    expect(await within(dialog).findByText("暂无后台任务")).toBeVisible();
  });
  it("收起项目导航仍可从一级栏打开设置与账户，支持 Ctrl+B 切换，顶栏没有重复入口", async () => {
    const input = userEvent.setup();
    renderPanels();
    const rail = within(screen.getByRole("group", { name: "通知、设置与账户" }));
    await rail.findByRole("button", { name: "通知，0 条未读" });
    expect(rail.queryByTestId("notifications-unread-badge")).toBeNull();
    expect(rail.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual([
      "通知，0 条未读",
      "账户菜单，李明",
    ]);
    expect(rail.getByRole("link", { name: "设置" })).toHaveAttribute("href", "/settings");
    expect(
      within(screen.getByRole("banner")).queryByRole("button", { name: /账户|退出|后台任务|通知/ }),
    ).toBeNull();
    fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    expect(screen.getByRole("button", { name: "展开侧边栏" })).toBeVisible();
    await input.click(rail.getByRole("button", { name: "通知，0 条未读" }));
    await screen.findByRole("dialog", { name: "通知" });
    await input.click(rail.getByRole("button", { name: "账户菜单，李明" }));
    expect(await screen.findByRole("menuitem", { name: "退出登录" })).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "通知" })).toBeNull();
  });

  it("窄屏通知与账户共用一个抽屉，可在抽屉内切换后台任务页签并还原焦点", async () => {
    fixture.unread = 128;
    const input = userEvent.setup();
    renderPanels(true);
    const hamburger = screen.getByRole("button", { name: "打开导航菜单" });
    await input.click(hamburger);
    const navigation = await screen.findByRole("dialog", { name: "导航菜单" });
    const notifications = await within(navigation).findByRole("button", {
      name: "通知，128 条未读",
    });
    expect(within(notifications).getByText("99+")).toBeVisible();
    await input.click(notifications);
    expect(await screen.findByRole("dialog", { name: "通知" })).toBe(navigation);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "返回导航" })).toHaveFocus();
    await input.click(within(navigation).getByRole("tab", { name: "后台任务" }));
    expect(await within(navigation).findByText("暂无后台任务")).toBeVisible();
    await input.keyboard("{Escape}");
    await waitFor(() => expect(notifications).toHaveFocus());
    await input.keyboard("{Escape}");
    await waitFor(() => expect(hamburger).toHaveFocus());
    await input.click(hamburger);
    await input.click(await screen.findByRole("button", { name: "账户菜单，李明" }));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.queryByRole("menu")).toBeNull();
    await input.click(screen.getByRole("link", { name: "个人资料" }));
    expect(screen.getByLabelText("当前位置")).toHaveTextContent("/settings");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
