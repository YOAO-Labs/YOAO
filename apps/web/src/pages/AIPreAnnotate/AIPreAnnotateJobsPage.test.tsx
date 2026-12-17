import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { server } from "@/mocks/server";
import { createTestUser, resetAuthUser, seedAuthUser } from "@/test/auth";
import { renderWithProviders } from "@/test/renderWithProviders";
import AIPreAnnotateJobsPage from "./AIPreAnnotateJobsPage";
import AIPreAnnotatePage from "./AIPreAnnotatePage";

beforeEach(() => {
  seedAuthUser(createTestUser({ id: "u-admin", role: "super_admin" }));
});

afterEach(async () => {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
  resetAuthUser();
});

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="dest-url">{`${loc.pathname}${loc.search}`}</div>;
}

describe("AIPreAnnotate 全局作业队列归并与项目路由收敛", () => {
  it("将 /ai-pre?project= 与附加参数统一重定向至项目独立子路由 /projects/:id/preannotate/:section", async () => {
    renderWithProviders(
      <Routes>
        <Route path="/ai-pre" element={<AIPreAnnotatePage />} />
        <Route path="/projects/:id/preannotate/:section" element={<LocationProbe />} />
      </Routes>,
      { initialEntries: ["/ai-pre?project=proj-video-6&tab=jobs&batch=b-1"] },
    );

    expect(await screen.findByTestId("dest-url")).toHaveTextContent(
      "/projects/proj-video-6/preannotate/jobs?batch_id=b-1",
    );
  });

  it("全局作业队列同时汇总批量预标与外部导入，暴露错误原因、区分单题重试与整单重发，并在详情弹窗展示完整长提示词", async () => {
    const longPrompt =
      "abandoned cardboard box, scattered gravel debris, fallen traffic cone on expressway lane";
    const capturedKinds: string[][] = [];
    let retriedJobId: string | null = null;

    const failedItemJob = {
      id: "job-partial-fail",
      kind: "batch_predict",
      project_id: "proj-v6",
      project_name: "抛洒物",
      project_display_id: "P-6",
      status: "failed",
      progress_pct: 71,
      payload: {
        batch_id: "batch-road-01",
        batch_display_id: "B-01",
        model_label: "SAM3",
        prompt: longPrompt,
        total_tasks: 5,
      },
      result: {
        failed_count: 2,
        failed_prediction_ids: ["fp-1", "fp-2"],
        duration_ms: 820,
      },
      error_message: "frame_worker_failed:AttributeError",
      created_at: "2026-01-01T00:00:00Z",
      started_at: "2026-01-01T00:00:01Z",
      completed_at: "2026-01-01T00:00:02Z",
      updated_at: "2026-01-01T00:00:02Z",
    };

    const crashedJob = {
      id: "job-crash",
      kind: "batch_predict",
      project_id: "proj-v6",
      project_name: "抛洒物",
      project_display_id: "P-6",
      status: "failed",
      progress_pct: 0,
      payload: {
        total_tasks: 5,
      },
      result: {
        failed_count: 0,
      },
      error_message: "video_input_preparation_failed",
      created_at: "2026-01-01T00:00:00Z",
      started_at: "2026-01-01T00:00:01Z",
      completed_at: "2026-01-01T00:00:02Z",
      updated_at: "2026-01-01T00:00:02Z",
    };

    const importJob = {
      id: "job-import-3d",
      kind: "predictions_import",
      project_id: "proj-lidar-1",
      project_name: "点云路口",
      project_display_id: "P-3D",
      status: "completed",
      progress_pct: 100,
      payload: {
        file_name: "lidar_boxes.json",
        total_tasks: 12,
      },
      result: {
        imported_predictions: 48,
      },
      error_message: null,
      created_at: "2026-01-01T00:00:00Z",
      started_at: "2026-01-01T00:00:01Z",
      completed_at: "2026-01-01T00:00:03Z",
      updated_at: "2026-01-01T00:00:03Z",
    };

    server.use(
      http.get("*/api/v1/projects", () => HttpResponse.json([])),
      http.get("*/api/v1/async-jobs", ({ request }) => {
        const url = new URL(request.url);
        capturedKinds.push(url.searchParams.getAll("kind"));
        return HttpResponse.json({
          items: [failedItemJob, crashedJob, importJob],
          total: 3,
          has_more: false,
          next_cursor: null,
        });
      }),
      http.get("*/api/v1/async-jobs/job-partial-fail", () => HttpResponse.json(failedItemJob)),
      http.post("*/api/v1/async-jobs/job-partial-fail/retry-failed", () => {
        retriedJobId = "job-partial-fail";
        return HttpResponse.json({ queued: 2, skipped: 0 });
      }),
    );

    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route path="/ai-pre/jobs" element={<AIPreAnnotateJobsPage />} />
      </Routes>,
      { initialEntries: ["/ai-pre/jobs?tab=image"] },
    );

    expect(await screen.findByRole("radio", { name: "批量预标与导入" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("radio", { name: "工作台视频追踪" })).toBeVisible();
    expect(screen.getByRole("radio", { name: "已预标就绪批次" })).toBeVisible();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(await screen.findByText("lidar_boxes.json")).toBeVisible();
    expect(capturedKinds[0]).toEqual(["batch_predict", "prediction_retry", "predictions_import"]);

    expect(screen.getByText("frame_worker_failed:AttributeError")).toBeVisible();
    expect(screen.getByText("video_input_preparation_failed")).toBeVisible();

    const retryBtn = screen.getByRole("button", { name: "重试作业 B-01 的失败项" });
    expect(screen.getByRole("button", { name: "前往项目重新发起预标 指定任务集" })).toBeVisible();
    await user.click(retryBtn);
    expect(retriedJobId).toBe("job-partial-fail");

    await user.click(screen.getByRole("button", { name: "查看作业 B-01 详情" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText(longPrompt)).toBeVisible();
    expect(within(dialog).getByText("batch-road-01")).toBeVisible();
  });

  it("接口失败时显式展示可重试错误告警而非伪装为空态，筛选无匹配时提供清除筛选出口", async () => {
    let shouldFail = true;
    server.use(
      http.get("*/api/v1/projects", () => HttpResponse.json([])),
      http.get("*/api/v1/async-jobs", () => {
        if (shouldFail) {
          return HttpResponse.json({ detail: "server error" }, { status: 500 });
        }
        return HttpResponse.json({ items: [], total: 0, has_more: false, next_cursor: null });
      }),
    );

    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route path="/ai-pre/jobs" element={<AIPreAnnotateJobsPage />} />
      </Routes>,
      { initialEntries: ["/ai-pre/jobs?status=failed"] },
    );

    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("作业列表加载失败")).toBeVisible();
    expect(screen.queryByText("暂无批量预标或导入作业")).not.toBeInTheDocument();

    shouldFail = false;
    await user.click(within(alert).getByRole("button", { name: "重新加载" }));

    expect(await screen.findByText("当前筛选条件下没有匹配的作业")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(await screen.findByText("暂无批量预标或导入作业")).toBeVisible();
  });
});
