import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { http, HttpResponse } from "msw";
import { createMemoryRouter, createPath, RouterProvider } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/App";
import { adminSystemHealthApi, type SystemHealthResponse } from "@/api/adminSystemHealth";
import { ApiError } from "@/api/client";
import { server } from "@/mocks/server";
import { useAuthStore } from "@/stores/authStore";
import { createTestUser } from "@/test/auth";
import { createTestQueryClient } from "@/test/queryClient";

import { Sidebar } from "@/components/shell/Sidebar";

vi.mock("@/hooks/useNotificationSocket", () => ({ useNotificationSocket: () => {} }));
vi.mock("@/hooks/useHeartbeat", () => ({ useHeartbeat: () => {} }));
vi.mock("@/components/shell/WorkspaceNavigation", () => ({
  WorkspaceNavigation: () => <Sidebar reviewCount={0} />,
}));
vi.mock("@/components/shell/WhatsNewDialog", () => ({ WhatsNewDialog: () => null }));

class StatsSocket {
  static connections: StatsSocket[] = [];
  onmessage: ((e: MessageEvent<string>) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) {
    StatsSocket.connections.push(this);
  }
  report(node: string) {
    this.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({
          timestamp: "2026-01-01T03:00:00Z",
          backends: [{ backend_id: "sam", backend_name: "SAM", state: "ok", node_id: node }],
        }),
      }),
    );
  }
}

const health = vi.spyOn(adminSystemHealthApi, "get");
const sample: SystemHealthResponse = {
  status: "ok",
  version: "version-A",
  celery: { active_count: 1, workers: [], queues: [] },
  components: [{ name: "db", label: "PostgreSQL", status: "ok", latency_ms: 1.2, detail: null }],
};
const admin = createTestUser({ role: "super_admin" });

function openBookmark(path: string) {
  const router = createMemoryRouter([{ path: "*", element: <App /> }], {
    initialEntries: ["/unauthorized", path],
  });
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

function shortcut(target: Element | Window, extra: KeyboardEventInit = {}) {
  return fireEvent.keyDown(target, {
    key: "P",
    ctrlKey: true,
    shiftKey: true,
    bubbles: true,
    cancelable: true,
    ...extra,
  });
}

beforeEach(() => {
  localStorage.removeItem("anno.sidebar-layout");
  useAuthStore.getState().setAuth("token-A", admin);
  StatsSocket.connections = [];
  vi.stubGlobal("WebSocket", StatsSocket);
  health.mockReset().mockResolvedValue(sample);
});

describe("system health navigation", () => {
  it("replaces a short services bookmark, preserves other parameters and restores each view with Back and Forward", async () => {
    const router = openBookmark("/health?source=one&source=two&tab=services");
    expect(await screen.findByText("PostgreSQL")).toBeVisible();
    expect(createPath(router.state.location)).toBe(
      "/admin/health?source=one&source=two&tab=services",
    );
    const perf = screen.getByRole("link", { name: "性能监控" });
    expect(perf).toHaveAttribute("href", "/admin/health?source=one&source=two&tab=performance");
    expect(StatsSocket.connections).toHaveLength(0);
    fireEvent.click(perf);
    expect(await screen.findByRole("heading", { name: "推理资源" })).toBeVisible();
    expect(screen.getByRole("link", { name: "性能监控", current: "page" })).toBeVisible();
    const [first] = StatsSocket.connections;
    expect(first.url).toContain("/ws/ml-backend-stats");
    expect(health).toHaveBeenCalledOnce();
    await act(() => router.navigate(-1));
    expect(await screen.findByText("PostgreSQL")).toBeVisible();
    expect(first.close).toHaveBeenCalledOnce();
    await act(() => router.navigate(1));
    expect(await screen.findByRole("heading", { name: "推理资源" })).toBeVisible();
    expect(
      StatsSocket.connections.filter((socket) => !socket.close.mock.calls.length),
    ).toHaveLength(1);
    await act(() => router.navigate(-1));
    await act(() => router.navigate(-1));
    expect(router.state.location.pathname).toBe("/unauthorized");
  });

  it.each([
    "/admin/health?via=bookmark",
    "/admin/health?via=bookmark&tab=services",
    "/health?via=bookmark&tab=invalid",
  ])("replaces the project administrator's %s without probing services", async (path) => {
    useAuthStore.getState().setUser({ ...admin, role: "project_admin" });
    const router = openBookmark(path);
    expect(await screen.findByRole("heading", { name: "推理资源" })).toBeVisible();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("系统健康");
    expect(screen.getByText("性能监控")).toBeVisible();
    expect(createPath(router.state.location)).toBe("/admin/health?via=bookmark&tab=performance");
    expect(screen.queryByRole("navigation", { name: "系统健康视图" })).not.toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "系统健康" })).not.toBeInTheDocument();
    expect(screen.queryByText(/version-A/)).not.toBeInTheDocument();
    expect(health).not.toHaveBeenCalled();
    expect(StatsSocket.connections).toHaveLength(1);
    await act(() => router.navigate(-1));
    expect(router.state.location.pathname).toBe("/unauthorized");
    expect(StatsSocket.connections[0].close).toHaveBeenCalledOnce();
  });

  it("does not show the last successful probe when the server revokes access", async () => {
    openBookmark("/admin/health");
    await screen.findByText(/版本 version-A/);
    health.mockRejectedValueOnce(new ApiError(403, "Forbidden"));
    fireEvent.click(screen.getByRole("button", { name: "立即刷新" }));
    expect(await screen.findByRole("heading", { name: "无权访问此页面" })).toBeVisible();
    expect(screen.queryByText(/版本 version-A/)).not.toBeInTheDocument();
    expect(StatsSocket.connections).toHaveLength(0);
  });

  it("opens performance from another shell page for a project administrator", async () => {
    useAuthStore.getState().setUser({ ...admin, role: "project_admin" });
    const router = openBookmark("/unauthorized?from=another-page");
    await screen.findByRole("heading", { name: "无权访问此页面" });
    expect(shortcut(document.body)).toBe(false);
    expect(await screen.findByRole("heading", { name: "推理资源" })).toBeVisible();
    expect(createPath(router.state.location)).toBe("/admin/health?tab=performance");
    expect(health).not.toHaveBeenCalled();
  });

  it.each([
    ["employee", "/admin/health"],
    ["viewer", "/health?tab=performance"],
  ])("denies %s direct entry and leaves the shortcut alone", async (role, path) => {
    useAuthStore.getState().setUser({ ...admin, role });
    const router = openBookmark(path);
    expect(await screen.findByRole("heading", { name: "无权访问此页面" })).toBeVisible();
    expect(shortcut(document.body)).toBe(true);
    expect(router.state.location.pathname).toBe("/unauthorized");
    expect(StatsSocket.connections).toHaveLength(0);
    expect(health).not.toHaveBeenCalled();
  });

  it("waits for login before opening the requested performance bookmark", async () => {
    useAuthStore.getState().logout();
    server.use(
      http.get("*/api/v1/auth/registration-status", () =>
        HttpResponse.json({ open_registration_enabled: false }),
      ),
      http.get("*/api/v1/auth/me", () => HttpResponse.json(admin)),
    );
    const router = openBookmark("/health?tab=performance&via=shared");
    expect(await screen.findByRole("heading", { name: "登录" })).toBeVisible();
    expect(StatsSocket.connections).toHaveLength(0);
    expect(health).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("账号"), { target: { value: "admin" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "password" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(await screen.findByRole("heading", { name: "推理资源" })).toBeVisible();
    expect(createPath(router.state.location)).toBe("/admin/health?tab=performance&via=shared");
    expect(health).not.toHaveBeenCalled();
    expect(StatsSocket.connections).toHaveLength(1);
  });

  it("never presents a previous administrator's cached probe as the new session's last success", async () => {
    openBookmark("/admin/health");
    expect(await screen.findByText(/版本 version-A/)).toBeVisible();
    health.mockRejectedValueOnce(new Error("offline"));
    act(() => useAuthStore.getState().setAuth("token-B", { ...admin, id: "admin-B" }));
    expect(screen.queryByText(/version-A/)).not.toBeInTheDocument();
    expect(await screen.findByText(/未能取得服务健康数据/)).toBeVisible();
    expect(screen.queryByRole("table", { name: "基础服务探测" })).not.toBeInTheDocument();
    health.mockResolvedValueOnce({ ...sample, version: "version-B" });
    fireEvent.click(screen.getByRole("button", { name: "重试探测" }));
    expect(await screen.findByText(/版本 version-B/)).toBeVisible();
    act(() => useAuthStore.getState().setUser({ ...admin, id: "admin-B", role: "project_admin" }));
    expect(await screen.findByRole("heading", { name: "推理资源" })).toBeVisible();
    expect(screen.queryByText(/version-B/)).not.toBeInTheDocument();
    expect(health).toHaveBeenCalledTimes(3);
  });

  it("drops the last performance frame and closes its connection on role, account and access changes", async () => {
    openBookmark("/admin/health?tab=performance");
    await screen.findByRole("heading", { name: "推理资源" });
    const [first] = StatsSocket.connections;
    act(() => first.report("node-super"));
    expect(screen.getByRole("heading", { name: "node-super" })).toBeVisible();
    await act(async () => useAuthStore.getState().setUser({ ...admin, role: "project_admin" }));
    expect(first.close).toHaveBeenCalledOnce();
    expect(screen.queryByText("node-super")).not.toBeInTheDocument();
    const second = StatsSocket.connections[1];
    act(() => second.report("node-project"));
    expect(screen.getByRole("heading", { name: "node-project" })).toBeVisible();
    await act(async () =>
      useAuthStore
        .getState()
        .setAuth("token-B", { ...admin, role: "project_admin", id: "account-B" }),
    );
    expect(second.close).toHaveBeenCalledOnce();
    expect(screen.queryByText("node-project")).not.toBeInTheDocument();
    const third = StatsSocket.connections[2];
    act(() => useAuthStore.getState().setUser({ ...admin, role: "viewer", id: "account-B" }));
    expect(await screen.findByRole("heading", { name: "无权访问此页面" })).toBeVisible();
    expect(third.close).toHaveBeenCalledOnce();
    expect(health).not.toHaveBeenCalled();
  });

  it("opens performance with Ctrl+Shift+P without stealing typing, IME or dialog events", async () => {
    const router = openBookmark("/admin/health?via=shortcut");
    await screen.findByText("PostgreSQL");
    const fields = render(
      <>
        <input aria-label="文本" />
        <textarea aria-label="备注" />
        <select aria-label="范围">
          <option>全部</option>
        </select>
        <div contentEditable suppressContentEditableWarning>
          <span>编辑器</span>
        </div>
      </>,
    );
    for (const field of [
      screen.getByLabelText("文本"),
      screen.getByLabelText("备注"),
      screen.getByLabelText("范围"),
      screen.getByText("编辑器"),
    ]) {
      expect(shortcut(field)).toBe(true);
    }
    screen.getByLabelText("文本").focus();
    expect(shortcut(window)).toBe(true);
    fields.unmount();
    expect(shortcut(document.body, { isComposing: true })).toBe(true);
    expect(shortcut(document.body, { keyCode: 229 })).toBe(true);
    const dialog = render(<div role="alertdialog" aria-label="确认操作" />);
    expect(shortcut(document.body)).toBe(true);
    dialog.unmount();
    expect(StatsSocket.connections).toHaveLength(0);
    expect(shortcut(document.body)).toBe(false);
    await waitFor(() =>
      expect(createPath(router.state.location)).toBe("/admin/health?via=shortcut&tab=performance"),
    );
    expect(await screen.findByRole("heading", { name: "推理资源" })).toBeVisible();
    expect(screen.getByRole("link", { name: "性能监控", current: "page" })).toBeVisible();
    await act(() => router.navigate(-1));
    expect(createPath(router.state.location)).toBe("/admin/health?via=shortcut");
    expect(screen.getByRole("link", { name: "服务健康", current: "page" })).toBeVisible();
  });
});
