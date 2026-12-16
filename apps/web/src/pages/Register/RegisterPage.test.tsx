import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { apiClient } from "@/api/client";
import { VerifyEmailPage } from "../Login/VerifyEmailPage";
import { RegisterPage } from "./RegisterPage";

afterEach(() => vi.restoreAllMocks());

function renderRegister(path = "/register") {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <RegisterPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

it("自助注册要求确认密码，注册成功后提供邮件验证和返回登录入口", async () => {
  vi.spyOn(apiClient, "publicGet").mockResolvedValue({ open_registration_enabled: true });
  const submit = vi
    .spyOn(apiClient, "publicPost")
    .mockResolvedValue({ email_verification_required: true });
  renderRegister();
  const email = "new@example.test";
  const password = "Example123";
  fireEvent.change(await screen.findByLabelText("邮箱地址"), { target: { value: email } });
  fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "林一" } });
  fireEvent.change(screen.getByLabelText("密码"), { target: { value: password } });
  const button = screen.getByRole("button", { name: "注册" });
  expect(button).toBeDisabled();
  fireEvent.change(screen.getByLabelText("确认密码"), { target: { value: password } });
  fireEvent.click(screen.getByRole("button", { name: "显示确认密码" }));
  expect(screen.getByLabelText("密码")).toHaveAttribute("type", "password");
  expect(screen.getByLabelText("确认密码")).toHaveAttribute("type", "text");
  fireEvent.click(button);
  expect(await screen.findByRole("status")).toHaveTextContent(email);
  expect(submit).toHaveBeenCalledWith("/auth/register-open", {
    email,
    name: "林一",
    password,
    captcha_token: null,
  });
  expect(screen.getByRole("link", { name: "返回登录" })).toHaveAttribute("href", "/login");
});

it("邀请注册显示项目并为已有账号保留登录后的邀请地址", async () => {
  vi.spyOn(apiClient, "publicGet").mockResolvedValue({
    email: "invite@example.test",
    role: "annotator",
    project_name: "道路标注",
    expires_at: "2030-01-01T00:00:00Z",
  });
  renderRegister("/register?token=example");
  expect(await screen.findByText("道路标注")).toBeVisible();
  expect(screen.getByText("invite@example.test")).toBeVisible();
  expect(screen.getByRole("link", { name: "登录后确认加入" })).toHaveAttribute(
    "href",
    "/login?next=%2Fregister%3Ftoken%3Dexample",
  );
});

it("验证链接失效时显示原因并可返回登录", async () => {
  vi.spyOn(apiClient, "publicPost").mockRejectedValue(new Error("验证链接已过期"));
  render(
    <MemoryRouter initialEntries={["/verify-email?token=expired"]}>
      <VerifyEmailPage />
    </MemoryRouter>,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent("验证链接已过期");
  expect(screen.getByRole("link", { name: "返回登录" })).toHaveAttribute("href", "/login");
});
