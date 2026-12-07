import { useState, type ComponentType, type ReactNode } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectPageParams, ProjectResponse } from "@/api/projects";

const mockInfinite = vi.fn();
const retry = vi.fn();
const fetchNextPage = vi.fn();

vi.mock("@/hooks/useProjects", () => ({
  useProjectsInfinite: (params: Omit<ProjectPageParams, "cursor">) => mockInfinite(params),
  useProjectStats: () => ({ data: undefined }),
}));
vi.mock("@/hooks/useAudit", () => ({ useAuditLogs: () => ({ data: { items: [] } }) }));
vi.mock("@/stores/authStore", () => ({
  useAuthStore: (selector: (state: unknown) => unknown) =>
    selector({ user: { id: "u1", role: "project_admin" } }),
}));
vi.mock("@/components/guards/Can", () => ({
  Can: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/projects/CreateProjectWizard", () => ({ CreateProjectWizard: () => null }));
vi.mock("@/components/datasets/ImportDatasetWizard", () => ({ ImportDatasetWizard: () => null }));
vi.mock("./ExportModal", () => ({ ExportModal: () => null }));
vi.mock("./ProjectFilterSummary", () => ({ ProjectFilterSummary: () => null }));
vi.mock("./ProjectFilterControl", () => ({
  ProjectFilterControl: ({ onApply }: { onApply: (filters: unknown) => void }) => (
    <button onClick={() => onApply({ data_type: ["video"] })}>测试视频筛选</button>
  ),
}));

import { AdminProjectsDashboard } from "./AdminProjectsDashboard";
import { DashboardPage } from "./DashboardPage";

const projects = Array.from({ length: 12 }, (_, index) => ({
  id: `p${index + 1}`,
  display_id: `P-${index + 1}`,
  name: `Project ${String(index + 1).padStart(2, "0")}`,
  type_key: "image-det",
  data_type: "image",
  owner_id: "u1",
  owner_name: "Owner",
  status: "in_progress",
  member_count: 0,
  total_tasks: 0,
  completed_tasks: 0,
  review_tasks: 0,
  ai_enabled: false,
})) as ProjectResponse[];

function result(params: Omit<ProjectPageParams, "cursor">, loadedCount = 6, total = 12) {
  const matching = projects.filter((p) => !params.search || p.name.includes(params.search));
  const items = matching.slice(0, loadedCount);
  const count = params.search ? matching.length : total;
  const hasMore = items.length < count;
  return {
    data: {
      pages: [
        {
          items,
          next_cursor: hasMore ? "cur-2" : null,
          has_more: hasMore,
          total: count,
        },
      ],
      pageParams: [undefined],
    },
    isLoading: false,
    isFetching: false,
    isError: false,
    isFetchNextPageError: false,
    hasNextPage: hasMore,
    isFetchingNextPage: false,
    fetchNextPage,
    refetch: retry,
  };
}

function Harness({ Page }: { Page: ComponentType }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [, rerender] = useState(0);
  return (
    <>
      <output data-testid="url">{location.search}</output>
      <button onClick={() => navigate(-1)}>测试后退</button>
      <button onClick={() => navigate("/dashboard?q=Project&status=completed")}>
        测试外部导航
      </button>
      <button onClick={() => rerender((value) => value + 1)}>测试刷新结果</button>
      <Page />
    </>
  );
}

function renderPage(Page: ComponentType, path = "/dashboard") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Harness Page={Page} />
    </MemoryRouter>,
  );
}

describe.each([
  ["super admin", AdminProjectsDashboard],
  ["project admin", DashboardPage],
] as const)("%s project virtual infinite list", (_role, Page) => {
  beforeEach(() => {
    mockInfinite
      .mockReset()
      .mockImplementation((params: Omit<ProjectPageParams, "cursor">) => result(params));
    retry.mockClear();
    fetchNextPage.mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it("loads next cursor page and preserves unrelated params across list/grid toggle", () => {
    renderPage(Page, "/dashboard?from=p1&keep=1");
    expect(screen.getByText("已加载 6 / 共 12 条")).toBeInTheDocument();
    expect(screen.getByText("Project 01")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(fetchNextPage).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTitle("切换到网格视图"));
    expect(screen.getByTestId("url")).toHaveTextContent("layout=grid");
    expect(screen.getByTestId("url")).toHaveTextContent("from=p1");
    expect(screen.getByTestId("url")).toHaveTextContent("keep=1");
    expect(screen.getByText("Project 01")).toBeInTheDocument();
  });

  it("applies search after debounce and updates advanced filters", async () => {
    vi.useFakeTimers();
    renderPage(Page);
    fireEvent.change(screen.getByPlaceholderText("搜索项目..."), {
      target: { value: "Project 01" },
    });
    expect(mockInfinite).toHaveBeenLastCalledWith(
      expect.objectContaining({ limit: 20, search: undefined }),
    );
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    expect(mockInfinite).toHaveBeenLastCalledWith(
      expect.objectContaining({ limit: 20, search: "Project 01" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "测试视频筛选" }));
    expect(mockInfinite).toHaveBeenLastCalledWith(
      expect.objectContaining({ limit: 20, data_type: ["video"] }),
    );
  });

  it("discards pending search draft on external navigation", async () => {
    vi.useFakeTimers();
    renderPage(Page, "/dashboard?q=Project");
    fireEvent.change(screen.getByPlaceholderText("搜索项目..."), {
      target: { value: "obsolete draft" },
    });
    fireEvent.click(screen.getByRole("button", { name: "测试外部导航" }));
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.getByPlaceholderText("搜索项目...")).toHaveValue("Project");
    expect(mockInfinite).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: "Project", status: "completed" }),
    );
    expect(screen.getByTestId("url")).not.toHaveTextContent("obsolete");
  });

  it("preserves loaded projects and exposes retry on next-page failure", () => {
    mockInfinite.mockImplementation((params: Omit<ProjectPageParams, "cursor">) => ({
      ...result(params),
      isError: true,
      isFetchNextPageError: true,
    }));
    renderPage(Page);
    expect(screen.getByText("Project 01")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试加载" }));
    expect(fetchNextPage).toHaveBeenCalledOnce();
  });

  it("exposes reload banner when cached data fails to refresh", () => {
    mockInfinite.mockImplementation((params: Omit<ProjectPageParams, "cursor">) => ({
      ...result(params),
      isError: true,
      isFetchNextPageError: false,
    }));
    renderPage(Page);
    expect(screen.getByRole("alert")).toHaveTextContent("刷新失败");
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "重新加载" }));
    expect(retry).toHaveBeenCalledOnce();
  });
});
