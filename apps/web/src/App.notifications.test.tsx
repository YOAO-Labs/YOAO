import { useEffect } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const socketLifecycle = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }));
vi.mock("@/pages/Dashboard/DashboardPage", () => ({
  DashboardPage: () => <div data-testid="project-admin-dashboard" />,
}));
vi.mock("@/pages/Dashboard/AdminDashboard", () => ({
  AdminDashboard: () => <div data-testid="admin-overview" />,
}));
vi.mock("@/pages/Dashboard/AdminProjectsDashboard", () => ({
  AdminProjectsDashboard: () => <div data-testid="super-admin-dashboard" />,
}));
vi.mock("@/pages/Dashboard/ViewerDashboard", () => ({
  ViewerDashboard: () => <div data-testid="viewer-dashboard" />,
}));
vi.mock("@/pages/Dashboard/EmployeeDashboard", () => ({
  EmployeeDashboard: () => <div data-testid="employee-dashboard" />,
}));

vi.mock("@/hooks/useNotificationSocket", async () => {
  const { useEffect: useProbeEffect } = await import("react");
  return {
    useNotificationSocket: () => {
      useProbeEffect(() => {
        socketLifecycle.mounts += 1;
        return () => {
          socketLifecycle.unmounts += 1;
        };
      }, []);
    },
  };
});
vi.mock("@/components/shell/WorkspaceNavigation", () => ({
  WorkspaceNavigation: () => <header data-testid="shell-topbar" />,
}));
vi.mock("@/hooks/useHeartbeat", () => ({ useHeartbeat: () => {} }));
vi.mock("@/pages/Workbench/state/useUserPreferences", () => ({ useUserPreferences: () => ({}) }));
vi.mock("@/components/bugreport/BugReportFAB", () => ({ BugReportFAB: () => null }));
vi.mock("@/components/routing/WorkbenchOpening", () => ({ WorkbenchOpening: () => null }));
vi.mock("@/pages/Workbench/WorkbenchPage", () => ({
  WorkbenchPage: () => <div data-testid="workbench-page" />,
}));
vi.mock("@/hooks/useProjects", () => ({
  useProject: () => ({
    data: { id: "p1", name: "项目", display_id: "P-1", type_key: "image" },
    isLoading: false,
  }),
  useProjectStats: () => ({
    data: { total_data: 42, completed: 21, pending_review: 5, ai_rate: 30 },
  }),
}));
vi.mock("@/hooks/useProjectAccess", () => ({
  useProjectAccess: () => ({
    access: {
      project_id: "p1",
      user_id: "user-1",
      platform_role: "employee",
      project_role: "annotator",
      capabilities: ["project.read", "task.read", "annotation.write", "review.write"],
    },
    capabilities: new Set(["project.read", "task.read", "annotation.write", "review.write"]),
    hasCapability: () => true,
    projectRole: "annotator",
    membershipVersion: 1,
    isManager: false,
    isPending: false,
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
}));

import type { MeResponse } from "@/api/auth";
import { useAuthStore } from "@/stores/authStore";
import { App } from "@/App";

const user: MeResponse = {
  id: "user-1",
  email: "annotator@example.com",
  name: "Annotator",
  role: "employee",
  group_name: null,
  status: "active",
  created_at: "2026-05-10T00:00:00Z",
};

function RouteJumper({ targets }: { targets: { label: string; to: string }[] }) {
  const navigate = useNavigate();
  useEffect(() => {
    const holder = document.createElement("div");
    document.body.append(holder);
    return () => holder.remove();
  }, []);
  return (
    <>
      {targets.map((target) => (
        <button
          key={target.label}
          type="button"
          data-testid={`jump-${target.label}`}
          onClick={() => navigate(target.to)}
        >
          {target.label}
        </button>
      ))}
    </>
  );
}

function mountApp(initialEntry: string, targets: { label: string; to: string }[] = []) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <RouteJumper targets={targets} />
      <App />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  socketLifecycle.mounts = 0;
  socketLifecycle.unmounts = 0;
  useAuthStore.getState().setAuth("fixture-token", user);
});

describe("workbench entry on narrow screens", () => {
  it.each(["project", "session", "mode"] as const)(
    "requires desktop again after a %s change even if the previous editor was open",
    async (change) => {
      const search = "?batch=b&returnTo=%2F%2Foutside.invalid";
      const to = change === "project" ? "/projects/p2/annotate" : "/projects/p1/review";
      mountApp(`/projects/p1/annotate${search}`, [{ label: "next", to: `${to}${search}` }]);
      expect(await screen.findByTestId("workbench-page")).toBeInTheDocument();

      const media = window.matchMedia("");
      const viewport = vi.spyOn(window, "matchMedia").mockReturnValue({ ...media, matches: true });
      try {
        if (change === "session") {
          act(() => useAuthStore.getState().setAuth("new-session-token", user));
        } else {
          fireEvent.click(screen.getByTestId("jump-next"));
        }
        expect(await screen.findByRole("heading", { level: 1 })).toHaveFocus();
        expect(screen.queryByTestId("workbench-page")).not.toBeInTheDocument();
        expect(screen.getByRole("link", { name: /返回.*队列/ })).toHaveAttribute(
          "href",
          change === "mode" ? "/review?project=p1&batch=b" : "/annotate?batch=b",
        );
      } finally {
        viewport.mockRestore();
      }
    },
  );
});

describe("dashboard navigation preserves the notification session", () => {
  it.each([
    ["super_admin", "super-admin-dashboard"],
    ["project_admin", "project-admin-dashboard"],
    ["employee", "employee-dashboard"],
    ["viewer", "viewer-dashboard"],
  ] as const)("按 %s 角色加载仪表盘且不重挂通知连接", async (role, testId) => {
    useAuthStore.getState().setAuth("fixture-token", { ...user, role });
    mountApp("/dashboard", [{ label: "workbench", to: "/projects/p1/annotate" }]);
    expect(await screen.findByTestId("shell-topbar")).toBeInTheDocument();
    expect(await screen.findByTestId(testId)).toBeInTheDocument();
    expect(socketLifecycle.mounts).toBe(1);
    expect(socketLifecycle.unmounts).toBe(0);

    fireEvent.click(screen.getByTestId("jump-workbench"));
    expect(await screen.findByTestId("workbench-page")).toBeInTheDocument();
    expect(fireEvent.keyDown(document.body, { key: "P", ctrlKey: true, shiftKey: true })).toBe(
      true,
    );
    expect(socketLifecycle.mounts).toBe(1);
    expect(socketLifecycle.unmounts).toBe(0);
  });

  it("超级管理员可直接加载平台概览", async () => {
    useAuthStore.getState().setAuth("fixture-token", { ...user, role: "super_admin" });
    mountApp("/overview");
    expect(await screen.findByTestId("admin-overview")).toBeInTheDocument();
    expect(socketLifecycle.mounts).toBe(1);
    expect(socketLifecycle.unmounts).toBe(0);
  });

  it.each(["project_admin", "employee", "viewer"] as const)(
    "%s 从根路由进入时可查看有权访问的项目统计",
    async (role) => {
      useAuthStore.getState().setAuth("fixture-token", { ...user, role });
      mountApp("/");
      expect(await screen.findByRole("heading", { name: "平台概览" })).toBeVisible();
      expect(screen.getByText("任务总量")).toBeVisible();
      expect(screen.getByText("42")).toBeVisible();
      expect(screen.getByRole("link", { name: "查看项目" })).toHaveAttribute("href", "/dashboard");
      expect(screen.queryByTestId("admin-overview")).not.toBeInTheDocument();
    },
  );
});

describe("notification socket application lifetime", () => {
  it("直接进入标注工作台也挂载通知连接", async () => {
    mountApp("/projects/p1/annotate");
    expect(await screen.findByTestId("workbench-page")).toBeInTheDocument();
    expect(socketLifecycle.mounts).toBe(1);
    expect(socketLifecycle.unmounts).toBe(0);
  });

  it("直接进入审核工作台同样挂载", async () => {
    mountApp("/projects/p1/review");
    expect(await screen.findByTestId("workbench-page")).toBeInTheDocument();
    expect(socketLifecycle.mounts).toBe(1);
    expect(socketLifecycle.unmounts).toBe(0);
  });

  it("主界面 shell 挂载一次，不因 AppShell 重复挂载", async () => {
    mountApp("/unauthorized");
    expect(await screen.findByTestId("shell-topbar")).toBeInTheDocument();
    expect(socketLifecycle.mounts).toBe(1);
  });

  it("工作台 ↔ 主界面切换不拆连接", async () => {
    mountApp("/projects/p1/annotate", [
      { label: "shell", to: "/unauthorized" },
      { label: "review", to: "/projects/p1/review" },
    ]);
    expect(socketLifecycle.mounts).toBe(1);

    fireEvent.click(screen.getByTestId("jump-shell"));
    expect(await screen.findByTestId("shell-topbar")).toBeInTheDocument();
    expect(socketLifecycle.mounts).toBe(1);
    expect(socketLifecycle.unmounts).toBe(0);

    fireEvent.click(screen.getByTestId("jump-review"));
    expect(await screen.findByTestId("workbench-page")).toBeInTheDocument();
    expect(socketLifecycle.mounts).toBe(1);
    expect(socketLifecycle.unmounts).toBe(0);
  });

  it("登出后重新渲染（token 变化）不产生第二个并存挂载", () => {
    const view = mountApp("/unauthorized");
    expect(socketLifecycle.mounts).toBe(1);
    useAuthStore.getState().logout();
    expect(socketLifecycle.mounts).toBe(1);
    expect(socketLifecycle.unmounts).toBe(0);
    view.unmount();
    expect(socketLifecycle.unmounts).toBe(1);
  });
});
