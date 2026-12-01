import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const mockUseAdminStats = vi.fn();
const mockUsePredictionCostStats = vi.fn();
const mockUseProjectPage = vi.fn();
const mockUseAuditLogs = vi.fn();
const mockUseFailedPredictions = vi.fn();

vi.mock("@/hooks/useDashboard", () => ({
  useAdminStats: () => mockUseAdminStats(),
  usePredictionCostStats: (...args: unknown[]) => mockUsePredictionCostStats(...args),
}));
vi.mock("@/hooks/useProjects", () => ({
  useProjectPage: (...args: unknown[]) => mockUseProjectPage(...args),
}));
vi.mock("@/hooks/useAudit", () => ({
  useAuditLogs: (...args: unknown[]) => mockUseAuditLogs(...args),
}));
vi.mock("@/hooks/useFailedPredictions", () => ({
  useFailedPredictions: (...args: unknown[]) => mockUseFailedPredictions(...args),
}));
vi.mock("@/components/projects/CreateProjectWizard", () => ({
  CreateProjectWizard: ({ open }: { open: boolean }) =>
    open ? <div data-testid="cp-wizard" /> : null,
}));
vi.mock("@/components/datasets/ImportDatasetWizard", () => ({
  ImportDatasetWizard: ({ open }: { open: boolean }) =>
    open ? <div data-testid="id-wizard" /> : null,
}));

import { AdminDashboard } from "./AdminDashboard";

const baseStats = {
  total_users: 25,
  active_users: 8,
  total_projects: 10,
  projects_in_progress: 4,
  projects_completed: 3,
  projects_pending_review: 2,
  projects_archived: 1,
  total_tasks: 1234,
  total_annotations: 5678,
  ml_backends_total: 0,
  ml_backends_connected: 0,
  role_distribution: { super_admin: 1, project_admin: 2, employee: 21, viewer: 1 },
  registration_by_day: [],
  pre_annotated_batches: 0,
};

function renderUI(initialPath = "/overview") {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <AdminDashboard />
    </MemoryRouter>,
  );
}

describe("AdminDashboard", () => {
  beforeEach(() => {
    mockUseAdminStats.mockReset();
    mockUsePredictionCostStats.mockReset();
    mockUseProjectPage.mockReset();
    mockUseAuditLogs.mockReset();
    mockUseFailedPredictions.mockReset();
    mockUsePredictionCostStats.mockReturnValue({ data: undefined, isLoading: false });
    mockUseProjectPage.mockReturnValue({
      data: { items: [], total: 0, page: 1, page_size: 5, pages: 1 },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    });
    mockUseAuditLogs.mockReturnValue({ data: { items: [] } });
    mockUseFailedPredictions.mockReturnValue({ data: { total: 0, items: [] } });
  });

  it("isLoading=true 时保留页头并显示加载中，且 ?new=1 仍可打开向导", async () => {
    mockUseAdminStats.mockReturnValue({ data: undefined, isLoading: true });
    renderUI("/overview?new=1");
    expect(screen.getByRole("heading", { level: 1, name: "平台概览" })).toBeInTheDocument();
    expect(screen.getByText("加载中...")).toBeInTheDocument();
    expect(await screen.findByTestId("cp-wizard")).toBeInTheDocument();
  });

  it("统计请求失败时允许重新加载", () => {
    const refetch = vi.fn();
    mockUseAdminStats.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch,
    });
    renderUI();
    expect(screen.getByRole("alert")).toHaveTextContent("平台概览暂时无法加载");
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it("有 stats 时渲染核心指标条且全 0 待办不显示异常条", () => {
    mockUseAdminStats.mockReturnValue({ data: baseStats, isLoading: false });
    renderUI();
    expect(screen.getByRole("heading", { level: 1, name: "平台概览" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "项目进展" })).toBeInTheDocument();
    expect(screen.getByText("25")).toBeInTheDocument();
    expect(screen.getByText("8 在线")).toBeInTheDocument();
    expect(screen.getByText("10")).toBeInTheDocument();
    expect(screen.getByText("1,234")).toBeInTheDocument();
    expect(screen.getByText("5,678")).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "待处理事项" })).not.toBeInTheDocument();
  });

  it("存在待接管预标、失败预测或离线模型服务时展示对应待办跳转链接", () => {
    mockUseAdminStats.mockReturnValue({
      data: {
        ...baseStats,
        pre_annotated_batches: 3,
        ml_backends_total: 4,
        ml_backends_connected: 2,
      },
      isLoading: false,
    });
    mockUseFailedPredictions.mockReturnValue({ data: { total: 5, items: [] } });
    renderUI();
    const nav = screen.getByRole("navigation", { name: "待处理事项" });
    expect(nav).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /AI 预标注待接管/ })).toHaveAttribute(
      "href",
      "/ai-pre",
    );
    expect(screen.getByRole("link", { name: /失败预测待处理/ })).toHaveAttribute(
      "href",
      "/ai-pre/jobs?status=failed",
    );
    expect(screen.getByRole("link", { name: /模型服务离线/ })).toHaveAttribute(
      "href",
      "/model-market",
    );
  });

  it("后台刷新失败时保留统计和已打开向导，重试成功后更新统计", () => {
    const refetch = vi.fn();
    mockUseAdminStats.mockReturnValue({ data: baseStats, isLoading: false, refetch });
    const view = renderUI();
    fireEvent.click(screen.getByRole("button", { name: "导入数据集" }));
    mockUseAdminStats.mockReturnValue({
      data: baseStats,
      isLoading: false,
      isError: true,
      refetch,
    });
    view.rerender(
      <MemoryRouter>
        <AdminDashboard />
      </MemoryRouter>,
    );
    expect(screen.getByText("1,234")).toBeInTheDocument();
    expect(screen.getByTestId("id-wizard")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("刷新失败，当前显示上次成功加载的统计");
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    expect(refetch).toHaveBeenCalledOnce();

    mockUseAdminStats.mockReturnValue({
      data: { ...baseStats, total_tasks: 2345 },
      isLoading: false,
      isError: false,
      refetch,
    });
    view.rerender(
      <MemoryRouter>
        <AdminDashboard />
      </MemoryRouter>,
    );
    expect(screen.getByText("2,345")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByTestId("id-wizard")).toBeInTheDocument();
  });

  it("ML backend > 0 时展示 h2 分区、在线汇总、核心指标及按服务明细，并支持切换 7 天", () => {
    const s = { ...baseStats, ml_backends_total: 3, ml_backends_connected: 2 };
    mockUseAdminStats.mockReturnValue({ data: s, isLoading: false });
    mockUsePredictionCostStats.mockReturnValue({
      data: {
        range: "30d",
        total_predictions: 420,
        failed_predictions: 2,
        failure_rate: 0.0048,
        avg_inference_time_ms: 145.6,
        p50_inference_time_ms: 120,
        p95_inference_time_ms: 310.2,
        p99_inference_time_ms: 480,
        total_cost: 1.2345,
        total_tokens: 98000,
        by_backend: [
          {
            backend_id: "b1",
            backend_name: "YOLO-Det",
            predictions: 100,
            failures: 0,
            total_cost: 0.2,
            avg_inference_time_ms: 88,
          },
          {
            backend_id: "b2",
            backend_name: "SAM-Seg",
            predictions: 320,
            failures: 2,
            total_cost: 1.0345,
            avg_inference_time_ms: 164,
          },
        ],
      },
      isLoading: false,
    });
    renderUI();
    expect(
      screen.getByRole("heading", { level: 2, name: "模型服务与预测成本" }),
    ).toBeInTheDocument();
    expect(screen.getByText("2 / 3 在线")).toBeInTheDocument();
    expect(screen.getByText("本期调用数")).toBeInTheDocument();
    expect(screen.getByText("420")).toBeInTheDocument();
    expect(screen.getByText("P95 310 ms")).toBeInTheDocument();
    expect(screen.getByText("$1.2345")).toBeInTheDocument();
    const rows = screen.getAllByRole("row");
    expect(rows[1]).toHaveTextContent("SAM-Seg");
    expect(rows[2]).toHaveTextContent("YOLO-Det");

    fireEvent.click(screen.getByRole("radio", { name: "近 7 天" }));
    expect(mockUsePredictionCostStats).toHaveBeenLastCalledWith("7d");
  });

  it("无已注册模型服务但当前周期存在历史调用时仍展示预测成本指标", () => {
    mockUseAdminStats.mockReturnValue({ data: baseStats, isLoading: false });
    mockUsePredictionCostStats.mockReturnValue({
      data: {
        range: "30d",
        total_predictions: 15,
        failed_predictions: 0,
        failure_rate: 0,
        avg_inference_time_ms: 210,
        p50_inference_time_ms: 200,
        p95_inference_time_ms: 250,
        p99_inference_time_ms: 260,
        total_cost: 0.05,
        total_tokens: 1200,
        by_backend: [],
      },
      isLoading: false,
    });
    renderUI();
    expect(screen.getByText("本期调用数")).toBeInTheDocument();
    expect(screen.getByText("15")).toBeInTheDocument();
    expect(screen.getByText("$0.0500")).toBeInTheDocument();
  });

  it("注册来源 0 时折叠为单行说明，并展示团队角色占比与导航链接", () => {
    mockUseAdminStats.mockReturnValue({ data: baseStats, isLoading: false });
    renderUI();
    expect(screen.getByRole("heading", { level: 2, name: "团队构成与注册" })).toBeInTheDocument();
    expect(screen.getByText("过去 30 天暂无新注册")).toBeInTheDocument();
    expect(screen.getByText("21 人")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /标注员绩效/ })).toHaveAttribute(
      "href",
      "/admin/people",
    );
    expect(screen.getByRole("link", { name: /用户与权限/ })).toHaveAttribute("href", "/users");
  });

  it("注册来源有数据 → 显示总人数 + 邀请/开放分项", () => {
    const s = {
      ...baseStats,
      registration_by_day: [
        { date: "2026-01-01", invite_count: 3, open_count: 2 },
        { date: "2026-01-02", invite_count: 1, open_count: 4 },
      ],
    };
    mockUseAdminStats.mockReturnValue({ data: s, isLoading: false });
    renderUI();
    expect(screen.getByText("共 10 人 · 邀请 4 · 开放 6")).toBeInTheDocument();
  });

  it("项目列表 0 → 空态文案", () => {
    mockUseAdminStats.mockReturnValue({ data: baseStats, isLoading: false });
    renderUI();
    expect(screen.getByText("暂无项目，点击右上角「新建项目」开始")).toBeInTheDocument();
  });

  it("以分页参数请求最近 5 个项目并展示任务进度与状态筛选链接", () => {
    mockUseAdminStats.mockReturnValue({ data: baseStats, isLoading: false });
    mockUseProjectPage.mockReturnValue({
      data: {
        items: [
          {
            id: "p1",
            display_id: "P-1",
            name: "Demo",
            type_label: "图像检测",
            type_key: "image-det",
            data_type: "image",
            owner_name: "Alice",
            member_count: 5,
            status: "in_progress",
            total_tasks: 10,
            completed_tasks: 3,
            review_tasks: 1,
            ai_enabled: false,
          },
        ],
        total: 1,
        page: 1,
        page_size: 5,
        pages: 1,
      },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    });
    renderUI();
    expect(mockUseProjectPage).toHaveBeenCalledWith({ page: 1, page_size: 5 });
    expect(screen.getByText("Demo")).toBeInTheDocument();
    expect(screen.getByText("Alice")).toBeInTheDocument();
    expect(screen.getByText("5 名成员")).toBeInTheDocument();
    expect(screen.getByText("3 / 10")).toBeInTheDocument();
    expect(screen.getByText("30%")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /进行中/ })).toHaveAttribute(
      "href",
      "/dashboard?status=in_progress",
    );
    expect(screen.getByRole("button", { name: "Demo 项目设置" }).textContent).toBe("");
    expect(screen.getByRole("button", { name: "打开 Demo 工作台" }).textContent).toBe("");
  });

  it("点击「新建项目」→ wizard open", async () => {
    mockUseAdminStats.mockReturnValue({ data: baseStats, isLoading: false });
    renderUI();
    expect(screen.queryByTestId("cp-wizard")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("新建项目"));
    expect(await screen.findByTestId("cp-wizard")).toBeInTheDocument();
  });

  it("初始 ?new=1 → wizard 加载后 open", async () => {
    mockUseAdminStats.mockReturnValue({ data: baseStats, isLoading: false });
    renderUI("/overview?new=1");
    expect(await screen.findByTestId("cp-wizard")).toBeInTheDocument();
  });

  it("点击「导入数据集」→ import wizard open", () => {
    mockUseAdminStats.mockReturnValue({ data: baseStats, isLoading: false });
    renderUI();
    expect(screen.queryByTestId("id-wizard")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("导入数据集"));
    expect(screen.getByTestId("id-wizard")).toBeInTheDocument();
  });

  it("recentActivity 空 → 显示「暂无业务事件」", () => {
    mockUseAdminStats.mockReturnValue({ data: baseStats, isLoading: false });
    renderUI();
    expect(screen.getByText("暂无业务事件")).toBeInTheDocument();
  });

  it("近期审计默认过滤 auth.* 并显示中文动作与目标类型，仅含登录事件时提示并允许切换全部事件", () => {
    mockUseAdminStats.mockReturnValue({ data: baseStats, isLoading: false });
    mockUseAuditLogs.mockReturnValue({
      data: {
        items: [
          {
            id: "1",
            action: "auth.logout",
            actor_email: "qa@x.com",
            target_type: "user",
            target_id: "u2",
            created_at: new Date().toISOString(),
          },
        ],
      },
    });
    renderUI();
    expect(mockUseAuditLogs).toHaveBeenCalledWith({
      page: 1,
      page_size: 20,
      business_only: true,
    });
    expect(screen.getByRole("heading", { level: 2, name: "近期业务活动" })).toBeInTheDocument();
    expect(screen.getByText("最近 20 条记录均为登录或退出事件")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "查看全部事件" }));
    expect(screen.getByText("qa@x.com")).toBeInTheDocument();
    expect(screen.getByText("退出登录")).toBeInTheDocument();
    expect(screen.getByText("用户")).toBeInTheDocument();
  });

  it("关键变更模式下展示非 auth 业务事件并翻译目标类型", () => {
    mockUseAdminStats.mockReturnValue({ data: baseStats, isLoading: false });
    mockUseAuditLogs.mockReturnValue({
      data: {
        items: [
          {
            id: "1",
            action: "auth.login",
            actor_email: "noisy@x.com",
            target_type: "user",
            target_id: "u0",
            created_at: new Date().toISOString(),
          },
          {
            id: "2",
            action: "project.create",
            actor_email: "b@x.com",
            target_type: "project",
            target_id: "p1",
            created_at: new Date().toISOString(),
          },
        ],
      },
    });
    renderUI();
    expect(screen.queryByText("noisy@x.com")).not.toBeInTheDocument();
    expect(screen.getByText("b@x.com")).toBeInTheDocument();
    expect(screen.getByText("创建项目")).toBeInTheDocument();
    expect(screen.getByText("项目")).toBeInTheDocument();
  });
});
