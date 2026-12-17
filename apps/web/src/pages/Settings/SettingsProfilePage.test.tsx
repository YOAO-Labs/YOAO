import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { server } from "@/mocks/server";
import { createTestUser, resetAuthUser, seedAuthUser } from "@/test/auth";
import { renderWithProviders } from "@/test/renderWithProviders";
import { SettingsProfilePage } from "./SettingsProfilePage";

beforeEach(() => {
  seedAuthUser(
    createTestUser({
      id: "u-profile-1",
      name: "张工程师",
      email: "zhang@example.test",
      role: "employee",
    }),
  );
});

afterEach(() => {
  cleanup();
  resetAuthUser();
});

describe("SettingsProfilePage", () => {
  it("renders in form width container, updates profile name, and validates password confirmation", async () => {
    const user = userEvent.setup();
    const capturedPatches: Array<Record<string, unknown>> = [];

    server.use(
      http.patch("*/api/v1/auth/me", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedPatches.push(body);
        return HttpResponse.json({
          id: "u-profile-1",
          name: body.name,
          email: "zhang@example.test",
          role: "employee",
          is_active: true,
        });
      }),
    );

    const { container } = renderWithProviders(<SettingsProfilePage />);
    expect(container.firstElementChild?.className).toContain("max-w-[1040px]");

    const nameInput = screen.getByLabelText("姓名");
    expect(nameInput).toHaveValue("张工程师");
    await user.clear(nameInput);
    await user.type(nameInput, "李工程师");
    await user.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(capturedPatches).toEqual([{ name: "李工程师" }]);
    });

    await user.type(screen.getByLabelText("原密码"), "OldPass123");
    await user.type(screen.getByLabelText("新密码"), "NewPass123");
    await user.type(screen.getByLabelText("再次输入新密码"), "Mismatch123");

    expect(screen.getByText("两次密码不一致")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "修改密码" })).toBeDisabled();
  });

  it("requires explicit acknowledgement before submitting account deactivation", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SettingsProfilePage />);

    await user.click(screen.getByRole("button", { name: "申请注销账号" }));
    const confirmBtn = screen.getByRole("button", { name: "确认申请注销" });
    expect(confirmBtn).toBeDisabled();

    await user.click(screen.getByRole("checkbox", { name: /我已知晓 7 天冷静期/ }));
    expect(confirmBtn).toBeEnabled();
  });
});
