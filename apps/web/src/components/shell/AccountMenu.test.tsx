import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createAgent } from "@ui-sdk/react/agent";
import { createMemoryRouter, createPath, RouterProvider } from "react-router-dom";
import { beforeEach, describe, expect, it } from "vitest";
import type { MeResponse } from "@/api/auth";
import { useAuthStore } from "@/stores/authStore";
import { AccountMenu } from "./AccountMenu";

const user: MeResponse = {
  id: "user-1",
  email: "annotator@example.com",
  name: "张三",
  role: "employee",
  group_name: null,
  status: "active",
  created_at: "2026-05-10T00:00:00Z",
};
const triggerName = "账户菜单，张三";
const agent = createAgent();

function renderAccountMenu() {
  const router = createMemoryRouter([{ path: "*", element: <AccountMenu /> }], {
    initialEntries: ["/dashboard"],
  });
  render(<RouterProvider router={router} />);
  return router;
}

describe("AccountMenu", () => {
  beforeEach(() => {
    useAuthStore.getState().setAuth("jwt", user);
  });

  it("通过账户按钮打开菜单，Escape 关闭后还原键盘焦点", async () => {
    const input = userEvent.setup();
    useAuthStore.getState().setUser({ ...user, role: "super_admin" });
    renderAccountMenu();
    const trigger = screen.getByRole("button", { name: triggerName });
    expect(trigger).toBeVisible();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    await input.tab();
    expect(trigger).toHaveFocus();
    await input.keyboard("{ArrowDown}");
    const menu = await screen.findByRole("menu");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(within(menu).getByText("张三")).toBeVisible();
    expect(within(menu).getByText("超级管理员")).toBeVisible();
    expect(within(menu).getByRole("menuitem", { name: "个人资料" })).toHaveFocus();
    await input.keyboard("{ArrowDown}");
    expect(within(menu).getByRole("menuitem", { name: "API 密钥" })).toHaveFocus();
    await input.keyboard("{Escape}");
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it.each(["super_admin", "project_admin", "employee", "viewer"] as const)(
    "%s 的头像小卡片展示个人快捷入口与退出登录，点击个人资料进入设置",
    async (role) => {
      const input = userEvent.setup();
      useAuthStore.getState().setUser({ ...user, role });
      const router = renderAccountMenu();
      await input.click(screen.getByRole("button", { name: triggerName }));
      const menu = await screen.findByRole("menu");
      expect(
        within(menu)
          .getAllByRole("menuitem")
          .map((item) => item.textContent),
      ).toEqual(["个人资料", "API 密钥", "退出登录"]);
      const item = within(menu).getByRole("menuitem", { name: "个人资料" });
      await input.click(item);
      expect(createPath(router.state.location)).toBe("/settings/profile");
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    },
  );

  it("代理可通过账户按钮的名称打开菜单并找到退出登录", async () => {
    renderAccountMenu();

    expect(agent.snapshot().some((entry) => !entry.offPage && entry.label === triggerName)).toBe(
      true,
    );
    await act(async () => {
      const result = await agent.act({ steps: [{ ref: triggerName, action: "press" }] });
      expect(result.ok, result.error?.message).toBe(true);
    });
    expect(await screen.findByRole("menuitem", { name: "退出登录" })).toBeVisible();
  });

  it("个人版在头像菜单中展示个人版标识而非团队角色", async () => {
    const input = userEvent.setup();
    useAuthStore.getState().setUser({ ...user, role: "super_admin", edition: "personal" });
    renderAccountMenu();
    await input.click(screen.getByRole("button", { name: triggerName }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByText("个人版")).toBeVisible();
    expect(within(menu).queryByText("超级管理员")).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: "个人资料" })).toBeVisible();
    expect(within(menu).getByRole("menuitem", { name: "API 密钥" })).toBeVisible();
  });
});
