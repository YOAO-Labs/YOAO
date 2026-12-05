import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";

const mockUseProjectPage = vi.fn();
const mockUseProjectStats = vi.fn();

vi.mock("@/hooks/useProjects", () => ({
  useProjectPage: (...args: unknown[]) => mockUseProjectPage(...args),
  useProjectStats: () => mockUseProjectStats(),
}));

vi.mock("@/api/maskFormats", () => ({
  maskFormatsApi: { list: async () => [] },
}));

vi.mock("@/components/projects/CreateProjectWizard", () => ({
  CreateProjectWizard: ({ open }: { open?: boolean }) =>
    open ? <div data-testid="cp-wizard" /> : null,
}));

vi.mock("@/components/datasets/ImportDatasetWizard", () => ({
  ImportDatasetWizard: ({ open }: { open?: boolean }) =>
    open ? <div data-testid="id-wizard" /> : null,
}));

vi.mock("./ProjectFilterControl", () => ({ ProjectFilterControl: () => null }));
vi.mock("./ProjectFilterSummary", () => ({ ProjectFilterSummary: () => null }));

vi.mock("./ExportModal", () => ({
  ExportModal: () => null,
}));

function pageResult(items: unknown[] = [], total = items.length, page = 1, pageSize = 20) {
  return { items, total, page, page_size: pageSize, pages: Math.ceil(total / pageSize) };
}

import { AdminProjectsDashboard } from "./AdminProjectsDashboard";

function renderUI(initialPath = "/dashboard", navigateTo?: string) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      {navigateTo ? <NavigateOnMount to={navigateTo} /> : null}
      <LocationProbe />
      <AdminProjectsDashboard />
    </MemoryRouter>,
  );
}

function NavigateOnMount({ to }: { to: string }) {
  const navigate = useNavigate();
  useEffect(() => {
    navigate(to, { replace: true });
  }, [navigate, to]);
  return null;
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

describe("AdminProjectsDashboard", () => {
  beforeEach(() => {
    mockUseProjectPage.mockReset();
    mockUseProjectStats.mockReset();
    mockUseProjectPage.mockReturnValue({ data: pageResult([]), isLoading: false });
    mockUseProjectStats.mockReturnValue({ data: undefined });
  });

  it("renders a super-admin project management surface", () => {
    renderUI();
    expect(screen.getByRole("heading", { name: "项目管理" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "项目列表" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "全部项目" })).not.toBeInTheDocument();
    expect(screen.queryByText("我的项目")).not.toBeInTheDocument();
  });

  it("uses real stat series instead of mocked trend hints", () => {
    mockUseProjectStats.mockReturnValue({
      data: {
        total_data: 97,
        completed: 0,
        ai_rate: 0,
        pending_review: 0,
        total_data_series: [40, 44, 48, 50, 55, 60, 66, 70, 76, 82, 90, 97],
        completed_series: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        ai_rate_series: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        pending_review_series: [2, 2, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0],
      },
    });
    renderUI();
    expect(screen.getByText("97")).toBeInTheDocument();
    expect(screen.getByText("AI 派生标注率")).toBeInTheDocument();
    expect(screen.getAllByText("近 12 周").length).toBeGreaterThan(0);
    expect(screen.queryByText("↑ 12%")).not.toBeInTheDocument();
  });

  it("enters project settings from the name and keeps separate menu and workbench routes", async () => {
    mockUseProjectPage.mockReturnValue({
      data: pageResult([
        {
          id: "p1",
          display_id: "P-1",
          name: "Demo项目",
          type_label: "图像 · 目标检测",
          type_key: "image-det",
          data_type: "image",
          owner_id: "u1",
          owner_name: "Alice",
          member_count: 2,
          status: "in_progress",
          total_tasks: 10,
          completed_tasks: 5,
          review_tasks: 0,
          in_progress_tasks: 0,
          ai_enabled: false,
        },
      ]),
      isLoading: false,
    });
    const user = userEvent.setup();
    renderUI("/dashboard?q=demo");
    const location = screen.getByTestId("location");
    fireEvent.click(screen.getByText("Alice"));
    expect(location).toHaveTextContent(/^\/dashboard\?q=demo$/);
    fireEvent.click(screen.getByRole("link", { name: "打开工作台：Demo项目" }));
    expect(location).toHaveTextContent(
      /^\/projects\/p1\/annotate\?returnTo=%2Fdashboard%3Fq%3Ddemo$/,
    );

    const projectLink = screen.getByRole("link", { name: "Demo项目" });
    projectLink.focus();
    await user.keyboard("{Enter}");
    expect(location).toHaveTextContent(/^\/projects\/p1\/settings$/);
    expect(screen.getByRole("link", { name: "查看批次分派" })).toHaveAttribute(
      "href",
      "/projects/p1/settings?section=batches",
    );
    const menu = screen.getByRole("button", { name: "Demo项目的更多操作" });
    expect(screen.queryByRole("button", { name: "数据管理" })).not.toBeInTheDocument();
    fireEvent.click(menu);
    fireEvent.click(await screen.findByRole("menuitem", { name: "项目设置" }));
    expect(location).toHaveTextContent(/^\/projects\/p1\/settings$/);

    fireEvent.click(menu);
    fireEvent.click(await screen.findByRole("menuitem", { name: "数据管理" }));
    expect(location).toHaveTextContent(/^\/projects\/p1\/data-manager\?section=overview$/);
  });

  it("keeps the filtered directory URL as the review workbench return destination", () => {
    mockUseProjectPage.mockReturnValue({
      data: pageResult(
        [
          {
            id: "p1",
            name: "待审项目",
            data_type: "video",
            my_project_role: "reviewer",
            total_tasks: 10,
            completed_tasks: 5,
            review_tasks: 2,
          },
        ],
        30,
        2,
      ),
      isLoading: false,
    });
    renderUI("/dashboard?q=demo&status=pending_review&page=2");
    const entry = screen.getByRole<HTMLAnchorElement>("link", { name: "打开工作台：待审项目" });
    const url = new URL(entry.href);
    expect(url.pathname).toBe("/projects/p1/review");
    expect(url.searchParams.get("returnTo")).toBe("/dashboard?q=demo&status=pending_review&page=2");
  });

  it("restores status from the URL and tab changes the query", () => {
    renderUI("/dashboard?status=pending_review&new=1&from=p1&layout=grid");
    expect(mockUseProjectPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "pending_review" }),
    );
    fireEvent.click(screen.getByRole("radio", { name: "已完成" }));
    expect(screen.getByTestId("location").textContent).toContain("status=completed");
    expect(screen.getByTestId("location").textContent).toContain("new=1");
    expect(screen.getByTestId("location").textContent).toContain("from=p1");
    expect(mockUseProjectPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "completed" }),
    );
  });

  it("applies q and status together after external URL navigation", async () => {
    renderUI("/dashboard?q=old&status=in_progress", "/dashboard?q=new&status=pending_review");
    await waitFor(() => {
      expect(mockUseProjectPage).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: "pending_review", search: "new" }),
      );
    });
    expect(
      mockUseProjectPage.mock.calls.some(
        ([params]) => params.status === "pending_review" && params.search === "old",
      ),
    ).toBe(false);
  });

  it("keeps the pending search draft when the wizard opens before debounce", async () => {
    vi.useFakeTimers();
    renderUI();
    const input = screen.getByPlaceholderText("搜索项目...");
    fireEvent.change(input, { target: { value: "car" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("new-project-btn"));
    });
    expect(screen.getByTestId("cp-wizard")).toBeInTheDocument();
    expect(input).toHaveValue("car");
    expect(screen.getByTestId("location").textContent).toContain("new=1");

    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    expect(input).toHaveValue("car");
    expect(mockUseProjectPage).toHaveBeenLastCalledWith(expect.objectContaining({ search: "car" }));
    const search = screen.getByTestId("location").textContent ?? "";
    expect(search).toContain("q=car");
    expect(search).toContain("new=1");
  });
});
