import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation, useNavigationType } from "react-router-dom";
import { type ReactNode } from "react";
import { Sidebar } from "@/components/shell/Sidebar";
import type { PageKey, PlatformRole } from "@/types";

let mockRole: PlatformRole = "super_admin";
const ALL_PAGES: PageKey[] = [
  "dashboard",
  "annotate",
  "review",
  "ai-pre",
  "model-market",
  "training",
  "datasets",
  "storage",
  "settings",
];
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({
    role: mockRole,
    allowedPages: ALL_PAGES,
    hasAnyPermission: () => false,
    canAccessPage: (page: PageKey) => ALL_PAGES.includes(page),
  }),
}));
vi.mock("@/hooks/useFailedPredictions", () => ({
  useFailedPredictions: () => ({ data: { total: 0 } }),
}));
vi.mock("@/hooks/useDashboard", () => ({
  useAdminStats: () => ({ data: { pre_annotated_batches: 0 } }),
}));

vi.mock("./ModelDirectoryPanel", () => ({
  ModelDirectoryPanel: () => <div data-testid="catalog-panel">模型面板</div>,
}));
vi.mock("./ProtocolCatalogPanel", () => ({
  ProtocolCatalogPanel: () => <div data-testid="protocol-panel">协议面板</div>,
}));
vi.mock("./RuntimeObservePanel", () => ({
  RuntimeObservePanel: () => <div data-testid="runtime-panel">运行时面板</div>,
}));
vi.mock("./RegisteredBackendsTab", () => ({
  RegisteredBackendsTab: () => <div data-testid="registry-panel">注册面板</div>,
}));

import { ModelMarketPage } from "./ModelMarketPage";

function LocationProbe(): ReactNode {
  const location = useLocation();
  const navigationType = useNavigationType();
  return (
    <div
      data-testid="location-probe"
      data-pathname={location.pathname}
      data-search={location.search}
      data-navigation-type={navigationType}
    />
  );
}

function renderPage(initialUrl = "/model-market"): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialUrl]}>
        <Sidebar reviewCount={0} />
        <Routes>
          <Route path="/model-market" element={<ModelMarketPage />} />
          <Route path="/ai-pre/jobs" element={null} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("ModelMarketPage 主 TAB（阶段一骨架）", () => {
  beforeEach(() => {
    localStorage.removeItem("anno.sidebar-layout");
    mockRole = "super_admin";
  });

  it("默认渲染能力目录 + 一个 H1，无全局统计卡（plan §3）", () => {
    renderPage();
    expect(screen.getByTestId("catalog-panel")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "模型市场" })).toBeInTheDocument();
    expect(screen.queryByText("模型条目")).not.toBeInTheDocument();
    expect(screen.queryByText("使用项目")).not.toBeInTheDocument();
  });

  it("?tab=registry 深链恢复注册管理", () => {
    renderPage("/model-market?tab=registry");
    expect(screen.getByTestId("registry-panel")).toBeInTheDocument();
    expect(screen.queryByTestId("catalog-panel")).not.toBeInTheDocument();
  });

  it("未知 tab 枚举回退目录并规范化 URL（删除 tab 键）", async () => {
    renderPage("/model-market?tab=bogus");
    expect(screen.getByTestId("catalog-panel")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId("location-probe").dataset.search).toBe("");
    });
  });

  it("通过二级边栏显式切换视图写入 URL 并 push 浏览器历史（plan §5）", async () => {
    const user = userEvent.setup();
    renderPage("/model-market");
    const nav = within(screen.getByRole("navigation", { name: "智能与模型" }));
    await user.click(nav.getByRole("link", { name: "注册管理" }));
    expect(screen.getByTestId("registry-panel")).toBeInTheDocument();
    expect(screen.getByTestId("location-probe").dataset.search).toBe("?tab=registry");
    expect(screen.getByTestId("location-probe").dataset.navigationType).toBe("PUSH");
    await user.click(nav.getByRole("link", { name: "模型目录" }));
    expect(screen.getByTestId("location-probe").dataset.search).toBe("");
  });

  it("?tab=runtime 深链对超管可用", () => {
    renderPage("/model-market?tab=runtime");
    expect(screen.getByTestId("runtime-panel")).toBeInTheDocument();
  });

  describe("项目管理员", () => {
    beforeEach(() => {
      mockRole = "project_admin";
    });

    it("?tab=runtime 回退能力目录并规范化 URL，不渲染运行时面板", async () => {
      renderPage("/model-market?tab=runtime");
      expect(screen.queryByTestId("runtime-panel")).not.toBeInTheDocument();
      expect(screen.getByTestId("catalog-panel")).toBeInTheDocument();
      await waitFor(() => {
        expect(screen.getByTestId("location-probe").dataset.search).toBe("");
      });
    });
  });

  it("旧书签 ?tab=failed 重定向到 /ai-pre/jobs?status=failed", async () => {
    renderPage("/model-market?tab=failed");
    await waitFor(() => {
      const destination = screen.getByTestId("location-probe").dataset;
      expect(destination.pathname).toBe("/ai-pre/jobs");
      expect(new URLSearchParams(destination.search).get("status")).toBe("failed");
      expect(destination.navigationType).toBe("REPLACE");
    });
  });

  it.each([
    ["task", "protocol", "protocol"],
    ["bogus", "models", "model"],
  ])("旧分组 %s 迁移后保留任务与搜索，丢弃过时条件", async (group, tab, prefix) => {
    renderPage(
      `/model-market?tab=catalog&catalog_group=${group}&catalog_task=detect&catalog_q=car&catalog_view=list`,
    );
    const nav = within(screen.getByRole("navigation", { name: "智能与模型" }));
    await waitFor(() => {
      expect(
        nav.getByRole("link", { name: tab === "protocol" ? "协议能力" : "模型目录" }),
      ).toHaveAttribute("aria-current", "page");
      const params = new URLSearchParams(screen.getByTestId("location-probe").dataset.search);
      expect(params.get("tab")).toBe(tab);
      expect(params.get(`${prefix}_task`)).toBe("detect");
      expect(params.get(`${prefix}_q`)).toBe("car");
      expect([...params.keys()].some((key) => key.startsWith("catalog_"))).toBe(false);
    });
    expect(screen.getByRole("status")).toHaveTextContent("原分组及卡片/列表显示设置已移除");
  });
});
