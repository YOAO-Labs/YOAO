import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "@/stores/authStore";
import { createTestUser } from "@/test/auth";
import { LogoutButton } from "./LogoutButton";

const { logout, countDurably, drain } = vi.hoisted(() => ({
  logout: vi.fn(),
  countDurably: vi.fn(),
  drain: vi.fn(),
}));

vi.mock("@/api/auth", () => ({ authApi: { logout } }));
vi.mock(import("@/pages/Workbench/state/offlineQueue"), async (original) => ({
  ...(await original()),
  countDurably,
  drain,
}));

function renderLogout() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter(
    [
      { path: "/settings", element: <LogoutButton /> },
      { path: "/login", element: <h1>登录</h1> },
    ],
    { initialEntries: ["/settings"] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

async function openLogoutPrompt(input: UserEvent) {
  await input.click(screen.getByRole("button", { name: "退出登录" }));
  return screen.findByRole("alertdialog", { name: "退出前处理离线操作" });
}

describe("退出登录", () => {
  beforeEach(() => {
    useAuthStore.getState().setAuth("jwt", createTestUser());
    logout.mockReset().mockResolvedValue(undefined);
    countDurably.mockReset().mockResolvedValue(0);
    drain.mockReset().mockResolvedValue({ ok: 0, failed: 0 });
  });

  it("有离线操作时展示同步和保留选项，取消后焦点回到退出按钮", async () => {
    countDurably.mockResolvedValue(2);
    const input = userEvent.setup();
    renderLogout();
    const trigger = screen.getByRole("button", { name: "退出登录" });

    const prompt = await openLogoutPrompt(input);
    expect(prompt).toHaveTextContent("当前账号还有 2 条待同步操作");
    expect(within(prompt).getByRole("button", { name: "同步并退出" })).toBeEnabled();
    expect(within(prompt).getByRole("button", { name: "保留记录并退出" })).toBeEnabled();
    await input.click(within(prompt).getByRole("button", { name: "继续使用" }));
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(logout).not.toHaveBeenCalled();
  });

  it("无法读取离线队列时保留登录状态并允许取消", async () => {
    countDurably.mockRejectedValue(new Error("storage unavailable"));
    const input = userEvent.setup();
    renderLogout();

    const prompt = await openLogoutPrompt(input);
    expect(prompt).toHaveTextContent("暂时无法确认本机待同步记录");
    await input.click(within(prompt).getByRole("button", { name: "继续使用" }));
    expect(screen.getByRole("button", { name: "退出登录" })).toBeEnabled();
    expect(logout).not.toHaveBeenCalled();
  });

  it("选择保留记录并退出时不清空离线队列", async () => {
    countDurably.mockResolvedValue(1);
    const input = userEvent.setup();
    renderLogout();

    const prompt = await openLogoutPrompt(input);
    await input.click(within(prompt).getByRole("button", { name: "保留记录并退出" }));

    expect(await screen.findByRole("heading", { name: "登录" })).toBeVisible();
    expect(logout).toHaveBeenCalledOnce();
    expect(drain).not.toHaveBeenCalled();
    expect(useAuthStore.getState().user).toBeNull();
  });

  it("只有重新核对没有待同步记录后才完成同步退出", async () => {
    countDurably.mockResolvedValueOnce(2).mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    drain.mockResolvedValue({ ok: 1, failed: 0 });
    const input = userEvent.setup();
    renderLogout();

    const prompt = await openLogoutPrompt(input);
    const sync = within(prompt).getByRole("button", { name: "同步并退出" });
    await input.click(sync);
    expect(await within(prompt).findByRole("alert")).toHaveTextContent("仍有操作未同步");
    expect(logout).not.toHaveBeenCalled();
    await input.click(sync);
    expect(await screen.findByRole("heading", { name: "登录" })).toBeVisible();
    expect(logout).toHaveBeenCalledOnce();
  });

  it("同步失败时保留对话框并显示可重试错误", async () => {
    countDurably.mockResolvedValue(1);
    drain.mockRejectedValue(new Error("network unavailable"));
    const input = userEvent.setup();
    renderLogout();

    const prompt = await openLogoutPrompt(input);
    await input.click(within(prompt).getByRole("button", { name: "同步并退出" }));

    expect(await within(prompt).findByRole("alert")).toHaveTextContent("network unavailable");
    expect(within(prompt).getByRole("button", { name: "保留记录并退出" })).toBeEnabled();
    expect(logout).not.toHaveBeenCalled();
  });
});
