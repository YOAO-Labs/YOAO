import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { Sidebar } from "@/components/shell/Sidebar";
import { useAuthStore } from "@/stores/authStore";
import { createTestUser } from "@/test/auth";
import { EmployeeDashboard } from "./EmployeeDashboard";

const useProjects = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/useProjects", () => ({
  useProjects,
  useProjectPage: () => ({ data: { items: [] } }),
}));
vi.mock("./AnnotatorDashboard", () => ({
  AnnotatorDashboard: () => <div data-testid="annotator-dashboard" />,
}));
vi.mock("./ReviewerDashboard", () => ({
  ReviewerDashboard: () => <div data-testid="reviewer-dashboard" />,
}));

function renderDashboard(initialUrl = "/dashboard") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialUrl]}>
        <Sidebar reviewCount={0} />
        <EmployeeDashboard />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("EmployeeDashboard", () => {
  beforeEach(() => {
    localStorage.removeItem("anno.sidebar-layout");
    useAuthStore.getState().setAuth("emp-token", createTestUser({ role: "employee" }));
    useProjects.mockReset();
  });

  it("无项目时展示等待分配项目", () => {
    useProjects.mockReturnValue({ isSuccess: true, data: [] });
    renderDashboard();
    expect(screen.getByText("等待分配项目")).toBeInTheDocument();
    expect(screen.queryByTestId("annotator-dashboard")).not.toBeInTheDocument();
  });

  it("默认展示标注工作，可通过二级边栏切换到质检工作", () => {
    useProjects.mockReturnValue({ isSuccess: true, data: [{ id: "p1" }] });
    renderDashboard();
    expect(screen.getByRole("link", { name: "查看标注批次" })).toHaveAttribute("href", "/annotate");
    expect(screen.getByRole("link", { name: "查看审核批次" })).toHaveAttribute("href", "/review");
    expect(screen.getByTestId("annotator-dashboard")).toBeInTheDocument();
    expect(screen.queryByTestId("reviewer-dashboard")).not.toBeInTheDocument();

    const nav = within(screen.getByRole("navigation", { name: "工作区" }));
    fireEvent.click(nav.getByRole("link", { name: "质检工作" }));
    expect(screen.getByTestId("reviewer-dashboard")).toBeInTheDocument();
    expect(screen.queryByTestId("annotator-dashboard")).not.toBeInTheDocument();
  });

  it("viewer-only 员工直接看到只读浏览项目列表", () => {
    useProjects.mockReturnValue({
      isSuccess: true,
      data: [{ id: "p1", name: "只读项目", my_project_role: "viewer" }],
    });
    renderDashboard();
    expect(screen.getByTestId("viewer-project-card")).toBeInTheDocument();
    expect(screen.getByText("只读项目")).toBeInTheDocument();
    expect(screen.queryByTestId("annotator-dashboard")).not.toBeInTheDocument();
  });

  it("混合职责员工可通过二级边栏切换到浏览项目", () => {
    useProjects.mockReturnValue({
      isSuccess: true,
      data: [
        { id: "p1", name: "标注项目", my_project_role: "annotator" },
        { id: "p2", name: "观察项目", my_project_role: "viewer" },
      ],
    });
    renderDashboard();
    expect(screen.getByTestId("annotator-dashboard")).toBeInTheDocument();

    const nav = within(screen.getByRole("navigation", { name: "工作区" }));
    fireEvent.click(nav.getByRole("link", { name: "浏览项目" }));
    expect(screen.getByTestId("viewer-project-card")).toBeInTheDocument();
    expect(screen.getByText("观察项目")).toBeInTheDocument();
  });
});
