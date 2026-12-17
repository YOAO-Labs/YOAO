import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { server } from "@/mocks/server";
import { createTestUser, resetAuthUser, seedAuthUser } from "@/test/auth";
import { renderWithProviders } from "@/test/renderWithProviders";
import { ProjectJobsHistoryTab } from "./ProjectJobsHistoryTab";

beforeEach(() => {
  seedAuthUser(createTestUser({ id: "u-admin", role: "super_admin" }));
});

afterEach(async () => {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
  resetAuthUser();
});

describe("ProjectJobsHistoryTab 三分段视图统一行为", () => {
  it("视频项目三个分段页提供一致的标题、搜索、刷新入口，并在项目维度隐藏已就绪批次的项目列", async () => {
    const projectId = "proj-video-6";
    let asyncJobsCalls = 0;
    let videoJobsCalls = 0;
    let queueCalls = 0;

    server.use(
      http.get("*/api/v1/async-jobs", () => {
        asyncJobsCalls += 1;
        return HttpResponse.json({ items: [], total: 0, has_more: false, next_cursor: null });
      }),
      http.get("*/api/v1/video-tracker-jobs", () => {
        videoJobsCalls += 1;
        return HttpResponse.json({
          items: [],
          has_more: false,
          next_cursor: null,
          counts: {
            queued: 0,
            running: 0,
            completed: 0,
            failed: 0,
            cancelled: 0,
            pending_review: 0,
            partially_reviewed: 0,
            accepted: 0,
            discarded: 0,
          },
        });
      }),
      http.get("*/api/v1/admin/preannotate-queue", () => {
        queueCalls += 1;
        return HttpResponse.json({
          items: [
            {
              batch_id: "batch-1",
              batch_name: "道路样本批次 A",
              batch_status: "pre_annotated",
              project_id: projectId,
              project_name: "抛洒物",
              project_display_id: "P-6",
              total_tasks: 12,
              prediction_count: 10,
              failed_count: 1,
              last_run_at: "2026-12-17T08:00:00Z",
              can_retry: true,
            },
          ],
          total: 1,
          has_more: false,
          next_cursor: null,
        });
      }),
    );

    const onOpenFailuresTab = vi.fn();
    const user = userEvent.setup();

    renderWithProviders(
      <Routes>
        <Route
          path="/projects/:id/preannotate/jobs"
          element={
            <ProjectJobsHistoryTab
              projectId={projectId}
              dataType="video"
              onOpenFailuresTab={onOpenFailuresTab}
            />
          }
        />
      </Routes>,
      { initialEntries: [`/projects/${projectId}/preannotate/jobs`] },
    );

    expect(await screen.findByRole("heading", { name: "异步作业队列" })).toBeVisible();
    expect(await screen.findByText("暂无批量预标或导入作业")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "刷新作业队列" }));
    await waitFor(() => expect(asyncJobsCalls).toBeGreaterThanOrEqual(2));

    await user.click(screen.getByRole("radio", { name: "工作台视频追踪" }));
    expect(await screen.findByRole("heading", { name: "视频追踪任务" })).toBeVisible();
    expect(await screen.findByText("暂无视频追踪任务")).toBeVisible();
    expect(screen.queryByLabelText("关键状态计数")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "刷新视频追踪任务" }));
    await waitFor(() => expect(videoJobsCalls).toBeGreaterThanOrEqual(2));

    await user.click(screen.getByRole("radio", { name: "已预标就绪批次" }));
    expect(await screen.findByRole("heading", { name: "已预标就绪批次" })).toBeVisible();
    expect(await screen.findByText("道路样本批次 A")).toBeVisible();
    expect(screen.queryByRole("columnheader", { name: "项目" })).not.toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "批次" })).toBeVisible();

    await user.click(screen.getByRole("button", { name: "重试 道路样本批次 A 的失败预测" }));
    expect(onOpenFailuresTab).toHaveBeenCalledWith("batch-1");

    await user.click(screen.getByRole("button", { name: "刷新已就绪批次" }));
    await waitFor(() => expect(queueCalls).toBeGreaterThanOrEqual(2));

    const searchInput = screen.getByRole("searchbox", { name: "搜索已就绪批次" });
    await user.type(searchInput, "不存在的批次");
    expect(await screen.findByText("当前搜索条件下没有匹配的批次")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "清除搜索" }));
    expect(await screen.findByText("道路样本批次 A")).toBeVisible();
  });

  it("已预标就绪批次接口失败时显式展示错误告警并支持重新加载恢复", async () => {
    const projectId = "proj-video-err";
    let shouldFail = true;

    server.use(
      http.get("*/api/v1/async-jobs", () =>
        HttpResponse.json({ items: [], total: 0, has_more: false, next_cursor: null }),
      ),
      http.get("*/api/v1/admin/preannotate-queue", () => {
        if (shouldFail) {
          return HttpResponse.json({ detail: "boom" }, { status: 500 });
        }
        return HttpResponse.json({ items: [], total: 0, has_more: false, next_cursor: null });
      }),
    );

    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route
          path="/projects/:id/preannotate/jobs"
          element={
            <ProjectJobsHistoryTab
              projectId={projectId}
              dataType="video"
              onOpenFailuresTab={vi.fn()}
            />
          }
        />
      </Routes>,
      { initialEntries: [`/projects/${projectId}/preannotate/jobs`] },
    );

    await user.click(await screen.findByRole("radio", { name: "已预标就绪批次" }));
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("已就绪批次加载失败")).toBeVisible();
    expect(screen.queryByText("暂无已预标就绪批次")).not.toBeInTheDocument();

    shouldFail = false;
    await user.click(within(alert).getByRole("button", { name: "重新加载" }));
    expect(await screen.findByText("暂无已预标就绪批次")).toBeVisible();
  });

  it("视频追踪任务存在数据时展示关键状态计数，且仅输入模型关键词不渲染空筛选芯片栏", async () => {
    const projectId = "proj-video-data";

    server.use(
      http.get("*/api/v1/async-jobs", () =>
        HttpResponse.json({ items: [], total: 0, has_more: false, next_cursor: null }),
      ),
      http.get("*/api/v1/video-tracker-jobs", () =>
        HttpResponse.json({
          items: [
            {
              id: "vt-1",
              project_id: projectId,
              project_name: "抛洒物",
              project_display_id: "P-6",
              task_id: "task-1",
              annotation_id: "ann-1",
              status: "pending_review",
              model_key: "sam2-video",
              from_frame: 0,
              to_frame: 32,
              direction: "forward",
              started_at: "2026-12-17T08:00:00Z",
              error_message: null,
            },
          ],
          has_more: false,
          next_cursor: null,
          counts: {
            queued: 0,
            running: 0,
            completed: 0,
            failed: 0,
            cancelled: 0,
            pending_review: 1,
            partially_reviewed: 0,
            accepted: 0,
            discarded: 0,
          },
        }),
      ),
    );

    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route
          path="/projects/:id/preannotate/jobs"
          element={
            <ProjectJobsHistoryTab
              projectId={projectId}
              dataType="video"
              onOpenFailuresTab={vi.fn()}
            />
          }
        />
      </Routes>,
      { initialEntries: [`/projects/${projectId}/preannotate/jobs`] },
    );

    await user.click(await screen.findByRole("radio", { name: "工作台视频追踪" }));
    expect(await screen.findByText("sam2-video")).toBeVisible();
    expect(screen.getByLabelText("关键状态计数")).toHaveTextContent("待审阅 1");

    await user.type(screen.getByRole("searchbox", { name: "筛选追踪模型" }), "sam2");
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "清除筛选" })).not.toBeInTheDocument();
    });
  });
});
