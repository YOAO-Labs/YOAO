import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Sidebar } from "@/components/shell/Sidebar";
import { useAuthStore } from "@/stores/authStore";
import { createTestUser } from "@/test/auth";
import AIPreAnnotateLayout from "./AIPreAnnotateLayout";

vi.mock("@/hooks/useFailedPredictions", () => ({
  useFailedPredictions: () => ({ data: { total: 0 } }),
}));
vi.mock("@/hooks/useDashboard", () => ({
  useAdminStats: () => ({ data: { pre_annotated_batches: 0 } }),
}));

function setup(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Sidebar reviewCount={0} />
        <Routes>
          <Route path="/ai-pre" element={<AIPreAnnotateLayout />}>
            <Route index element={<p>项目内容</p>} />
            <Route path="pipelines" element={<p>编排内容</p>} />
            <Route path="pipelines/new" element={<p>新建编排内容</p>} />
            <Route path="pipelines/:pipelineId/edit" element={<p>编辑编排内容</p>} />
            <Route path="jobs" element={<p>历史内容</p>} />
            <Route path="failures" element={<p>失败内容</p>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("AI preannotation page shell", () => {
  beforeEach(() => {
    localStorage.removeItem("anno.sidebar-layout");
    useAuthStore.getState().setAuth("ai-token", createTestUser({ role: "super_admin" }));
  });

  it.each([
    ["/ai-pre", "执行预标"],
    ["/ai-pre/pipelines", "流水线编排"],
    ["/ai-pre/pipelines/new", "流水线编排"],
    ["/ai-pre/pipelines/pipe-1/edit", "流水线编排"],
    ["/ai-pre/jobs?tab=video&project_id=p1", "队列与历史"],
    ["/ai-pre/failures", "失败与导入"],
  ])(
    "shows the active view in secondary sidebar dropdown and header badge for %s without in-page tablist",
    (path, active) => {
      setup(path);
      expect(screen.getByRole("heading", { level: 1, name: "AI 预标注" })).toBeVisible();
      expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
      expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
      const nav = screen.getByRole("navigation", { name: "智能与模型" });
      expect(within(nav).getByRole("link", { name: active, current: "page" })).toBeVisible();
    },
  );

  it("navigates through the 4 secondary sidebar sub-routes while keeping a fixed heading", () => {
    setup("/ai-pre");
    const nav = screen.getByRole("navigation", { name: "智能与模型" });
    fireEvent.click(within(nav).getByRole("link", { name: "流水线编排" }));
    expect(screen.getByText("编排内容")).toBeVisible();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("AI 预标注");
    fireEvent.click(within(nav).getByRole("link", { name: "队列与历史" }));
    expect(screen.getByText("历史内容")).toBeVisible();
    fireEvent.click(within(nav).getByRole("link", { name: "失败与导入" }));
    expect(screen.getByText("失败内容")).toBeVisible();
    expect(within(nav).getByRole("link", { name: "执行预标" })).not.toHaveAttribute("aria-current");
  });
});
