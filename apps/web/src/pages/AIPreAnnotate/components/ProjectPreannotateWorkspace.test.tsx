import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { tasksApi, type TaskListResponse } from "@/api/tasks";
import { DecisionDialogHost } from "@/components/ui/DecisionDialogHost";
import { server } from "@/mocks/server";
import { createTestUser, resetAuthUser, seedAuthUser } from "@/test/auth";
import { createDataManagerTask } from "@/test/dataManagerApi";
import { renderWithProviders } from "@/test/renderWithProviders";
import { ProjectPreannotatePage } from "../ProjectPreannotatePage";
import { ProjectPreannotateWorkspace } from "./ProjectPreannotateWorkspace";

vi.mock("@/hooks/useReconnectingWebSocket", () => ({
  useReconnectingWebSocket: () => ({ state: "closed", retries: 0 }),
}));

const BACKEND_DET = "11111111-1111-4111-8111-111111111111";
const BACKEND_OCR = "22222222-2222-4222-8222-222222222222";

beforeEach(() => {
  localStorage.clear();
  seedAuthUser(createTestUser({ id: "u-admin", role: "super_admin" }));
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  await new Promise((resolve) => setTimeout(resolve, 0));
  resetAuthUser();
});

function installCommonMocks(options: {
  projectId: string;
  dataType: "image" | "video" | "lidar";
  typeKey: string;
  savedPipelines?: unknown[];
}) {
  const { projectId, dataType, typeKey, savedPipelines = [] } = options;
  const capturedDispatches: Array<{
    body: Record<string, unknown>;
    idempotencyKey: string | null;
  }> = [];

  server.use(
    http.get(`*/api/v1/projects/${projectId}`, () =>
      HttpResponse.json({
        id: projectId,
        name: "测试预标项目",
        display_id: "P-TEST",
        data_type: dataType,
        type_key: typeKey,
        ml_backend_id: BACKEND_DET,
        classes_config: { car: { alias: "car" }, plate: { alias: "plate" } },
        attribute_schema: { fields: [{ key: "plate_text", label: "车牌号" }] },
        video_sampling: { mode: "step", frame_step: 5 },
      }),
    ),
    http.get("*/api/v1/auth/me/preferences", () => HttpResponse.json({})),
    http.get("*/api/v1/project-pipelines", () => HttpResponse.json(savedPipelines)),
    http.get(`*/api/v1/projects/${projectId}/ml-backends`, () =>
      HttpResponse.json([
        { id: BACKEND_DET, name: "YOLO 服务" },
        { id: BACKEND_OCR, name: "OCR 服务" },
      ]),
    ),
    http.get(`*/api/v1/projects/${projectId}/model-catalog`, () =>
      HttpResponse.json({ items: [], has_more: false, next_cursor: null, current_release: null }),
    ),
    http.get(`*/api/v1/admin/projects/${projectId}/alias-frequency`, () =>
      HttpResponse.json({ frequency: {} }),
    ),
    http.get(`*/api/v1/projects/${projectId}/ml-backends/${BACKEND_DET}/setup`, () =>
      HttpResponse.json({ params: { type: "object", properties: {} } }),
    ),
    http.get(`*/api/v1/projects/${projectId}/ml-backends/${BACKEND_DET}/capabilities`, () =>
      HttpResponse.json({
        models:
          dataType === "video"
            ? [
                {
                  id: "bytetrack-v1",
                  display_name: "ByteTrack",
                  task: "tracker",
                  is_interactive: false,
                  supported_prompts: ["none"],
                },
                {
                  id: "yolo11m",
                  display_name: "YOLO11m",
                  task: "detect",
                  is_interactive: false,
                  supported_inputs: ["full_image"],
                  supported_prompts: ["none"],
                  supported_geometric_outputs: ["bbox"],
                },
              ]
            : [
                {
                  id: "yolo11m",
                  display_name: "YOLO11m",
                  task: "detect",
                  is_interactive: false,
                  supported_inputs: ["full_image"],
                  supported_prompts: ["none"],
                  supported_geometric_outputs: ["bbox"],
                  classes: [{ index: 0, name: "car" }],
                },
              ],
      }),
    ),
    http.get(`*/api/v1/projects/${projectId}/ml-backends/${BACKEND_OCR}/setup`, () =>
      HttpResponse.json({ params: { type: "object", properties: {} } }),
    ),
    http.get(`*/api/v1/projects/${projectId}/ml-backends/${BACKEND_OCR}/capabilities`, () =>
      HttpResponse.json({
        models: [
          {
            id: "ppocr-rec",
            display_name: "PP-OCR 识别",
            task: "ocr",
            composition: "atom",
            is_interactive: false,
            supported_inputs: ["crop"],
            output_attribute_types: ["text"],
            output_attribute_schema: [{ key: "plate_text", label: "车牌号", type: "text" }],
          },
        ],
      }),
    ),
    http.get(`*/api/v1/projects/${projectId}/batches`, () =>
      HttpResponse.json([
        {
          id: "batch-alpha",
          display_id: "B-ALPHA",
          name: "首批道路样本",
          status: "active",
          total_tasks: 2,
        },
      ]),
    ),
    http.get("*/api/v1/tasks/:taskId/video/frames/:frameIndex", () =>
      HttpResponse.json({ status: "ready", url: "https://example.test/frame-0.jpg" }),
    ),
    http.get("*/api/v1/tasks/:taskId", ({ params }) =>
      HttpResponse.json({
        id: String(params.taskId),
        project_id: projectId,
        display_id: "T-1",
        file_name: dataType === "video" ? "road_001.mp4" : "road_001.jpg",
        file_url: null,
        file_type: dataType === "video" ? "video" : "image",
        tags: [],
        status: "pending",
        assignee_id: null,
        assignee: null,
        reviewer: null,
        is_labeled: false,
        overlap: 1,
        total_annotations: 0,
        total_predictions: 0,
        batch_id: "batch-alpha",
        sequence_order: 1,
        image_width: 1920,
        image_height: 1080,
        thumbnail_url: null,
        blurhash: null,
        video_metadata: null,
        submitted_at: null,
        reviewer_id: null,
        reviewer_claimed_at: null,
        reviewed_at: null,
        reject_reason: null,
        skip_reason: null,
        skipped_at: null,
        reopened_count: 0,
        last_reopened_at: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: null,
      }),
    ),
    http.get("*/api/v1/tasks", ({ request }) => {
      const url = new URL(request.url);
      if (url.searchParams.get("unbatched") === "true") {
        return HttpResponse.json({ items: [], total: 0, has_more: false, next_cursor: null });
      }
      if (url.searchParams.get("status") === "pending") {
        return HttpResponse.json({ items: [], total: 1, has_more: false, next_cursor: null });
      }
      return HttpResponse.json({
        total: 2,
        has_more: false,
        next_cursor: null,
        items: [
          createDataManagerTask({
            id: "task-pending-1",
            project_id: projectId,
            display_id: "T-1",
            file_name: "road_001.jpg",
            batch_id: "batch-alpha",
            sequence_order: 1,
          }),
          createDataManagerTask({
            id: "task-review-2",
            project_id: projectId,
            display_id: "T-2",
            file_name: "road_002.jpg",
            status: "review",
            is_labeled: true,
            total_annotations: 3,
            total_predictions: 2,
            batch_id: "batch-alpha",
            sequence_order: 2,
          }),
        ],
      });
    }),
    http.get("*/api/v1/admin/preannotate-queue", () =>
      HttpResponse.json({ items: [], total: 0, has_more: false, next_cursor: null }),
    ),
    http.get("*/api/v1/async-jobs", () =>
      HttpResponse.json({ items: [], total: 0, has_more: false, next_cursor: null }),
    ),
    http.get("*/api/v1/admin/failed-predictions", () =>
      HttpResponse.json({ items: [], total: 0, has_more: false, next_cursor: null }),
    ),
    http.post(`*/api/v1/projects/${projectId}/preannotate`, async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>;
      capturedDispatches.push({
        body,
        idempotencyKey: request.headers.get("Idempotency-Key"),
      });
      return HttpResponse.json({
        job_id: "job-123",
        status: "pending",
        total_tasks: 1,
        warnings: [],
      });
    }),
    http.get("*/api/v1/async-jobs/job-123", () =>
      HttpResponse.json({
        id: "job-123",
        kind: "batch_predict",
        project_id: projectId,
        status: "running",
        progress_pct: 50,
        payload: {},
        result: {},
        error_message: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      }),
    ),
  );

  return { capturedDispatches };
}

describe("ProjectPreannotateWorkspace 项目预标工作区", () => {
  it.each(["清空范围", "手动挑选"])("%s后，迟到的未归批快选结果不能改写范围", async (action) => {
    const projectId = "proj-scope";
    const { capturedDispatches } = installCommonMocks({
      projectId,
      dataType: "image",
      typeKey: "image-det",
    });
    const page: TaskListResponse = {
      items: ["first", "second"].map((id) =>
        createDataManagerTask({
          id,
          project_id: projectId,
          display_id: id,
          file_name: `${id}.jpg`,
        }),
      ),
      total: 2,
      has_more: false,
      next_cursor: null,
    };
    let finishQuickSelection!: (page: TaskListResponse) => void;
    const pending = new Promise<TaskListResponse>((resolve) => {
      finishQuickSelection = resolve;
    });
    vi.spyOn(tasksApi, "listByProject").mockImplementation((_, params) =>
      params?.include_total === false ? pending : Promise.resolve(page),
    );

    const user = userEvent.setup();
    renderWithProviders(<ProjectPreannotateWorkspace projectId={projectId} standalone />);
    const batch = await screen.findByRole("checkbox", { name: "选择 首批道路样本" });
    await user.click(batch);
    const quick = await screen.findByRole("checkbox", { name: "选择未归批待处理任务" });
    await user.click(quick);
    expect(quick).toBeDisabled();
    if (action === "清空范围") {
      await user.click(screen.getByRole("button", { name: "清空范围" }));
    } else {
      await user.click(batch);
      await user.click(screen.getByRole("button", { name: "挑选未归批待处理任务" }));
      await user.click(await screen.findByRole("checkbox", { name: /选择任务 second/ }));
      await user.click(screen.getByRole("button", { name: "确认选择（1 题）" }));
    }
    await act(async () => {
      finishQuickSelection(page);
      await pending;
    });
    expect(quick).toBeEnabled();
    if (action === "清空范围") {
      expect(quick).not.toBeChecked();
      expect(screen.getByRole("button", { name: "开始预标注" })).toBeDisabled();
    } else {
      await user.click(await screen.findByRole("button", { name: /开始预标注（1 项入队）/ }));
      await waitFor(() => expect(capturedDispatches).toHaveLength(1));
      expect(capturedDispatches[0].body.task_ids).toEqual(["second"]);
    }
  });

  it("创建并去执行预标时使用新编排，即使编排列表尚未刷新", async () => {
    const projectId = "proj-create-run";
    const existing = {
      id: "old-pipeline",
      name: "旧编排",
      scope: "private",
      project_id: projectId,
      is_default: true,
      stages: [
        {
          stage: 0,
          ml_backend_id: BACKEND_DET,
          model_id: "old-model",
          task: "detect",
          source: { kind: "dataset", data_type: "image" },
        },
      ],
    };
    const { capturedDispatches } = installCommonMocks({
      projectId,
      dataType: "image",
      typeKey: "image-det",
    });
    const previous = [
      existing,
      { ...existing, id: "chosen-pipeline", name: "此前选用的编排", is_default: false },
    ];
    let releaseList!: () => void;
    const refreshing = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    let created: Record<string, unknown> | undefined;
    server.use(
      http.post("*/api/v1/project-pipelines", async ({ request }) => {
        created = { ...((await request.json()) as Record<string, unknown>), id: "new-pipeline" };
        return HttpResponse.json(created, { status: 201 });
      }),
      http.get("*/api/v1/project-pipelines", async () => {
        if (!created) return HttpResponse.json(previous);
        await refreshing;
        return HttpResponse.json([...previous.map((p) => ({ ...p, is_default: false })), created]);
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route path="/projects/:id/preannotate/:section" element={<ProjectPreannotatePage />} />
      </Routes>,
      { initialEntries: [`/projects/${projectId}/preannotate/run`] },
    );
    await user.selectOptions(await screen.findByLabelText("选用编排"), "chosen-pipeline");
    await user.click(screen.getByRole("button", { name: "管理流水线编排" }));
    await user.click(await screen.findByRole("button", { name: "新建编排" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("编排名称"), "新编排");
    await user.click(within(dialog).getByRole("button", { name: "创建并去执行预标" }));
    try {
      await user.click(await screen.findByRole("checkbox", { name: "选择 首批道路样本" }));
      await user.click(screen.getByRole("button", { name: /开始预标注（1 项入队）/ }));
      await waitFor(() => expect(capturedDispatches).toHaveLength(1));
      expect(capturedDispatches[0].body.pipeline_stages).toMatchObject([{ model_id: "yolo11m" }]);
    } finally {
      releaseList();
    }
    expect(await screen.findByLabelText("选用编排")).toHaveValue("new-pipeline");
  });

  it("图像项目自动加载默认多阶段编排，支持在批次内仅挑选待处理单题并发起多阶段请求", async () => {
    const projectId = "proj-img-1";
    const { capturedDispatches } = installCommonMocks({
      projectId,
      dataType: "image",
      typeKey: "image-det",
      savedPipelines: [
        {
          id: "pipe-default-1",
          name: "车辆检测转车牌识别",
          scope: "private",
          project_id: projectId,
          organization_id: null,
          is_default: true,
          usage_count: 3,
          stages: [
            {
              stage: 0,
              ml_backend_id: BACKEND_DET,
              model_id: "yolo11m",
              task: "detect",
              source: { kind: "dataset", data_type: "image" },
            },
            {
              stage: 1,
              parent_stage: 0,
              ml_backend_id: BACKEND_OCR,
              model_id: "ppocr-rec",
              task: "ocr",
              parent_class_filter: ["car"],
              roi: { mode: "crop", pad: 0.08 },
              write: { target: "attributes", keys: ["plate_text"] },
              on_failure: "drop_box",
            },
          ],
        },
      ],
    });

    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route
          path="/projects/:id/preannotate"
          element={<ProjectPreannotateWorkspace projectId={projectId} standalone />}
        />
      </Routes>,
      { initialEntries: [`/projects/${projectId}/preannotate`] },
    );

    expect(await screen.findByText(/车辆检测转车牌识别（共 2 个阶段）/)).toBeVisible();

    await user.click(await screen.findByRole("button", { name: "挑选批次 首批道路样本 下的任务" }));

    const dialog = await screen.findByRole("dialog");
    const pendingBox = await within(dialog).findByRole("checkbox", {
      name: "选择任务 T-1 road_001.jpg",
    });
    const reviewBox = within(dialog).getByRole("checkbox", {
      name: "选择任务 T-2 road_002.jpg",
    });
    expect(pendingBox).not.toBeDisabled();
    expect(reviewBox).toBeDisabled();

    await user.click(pendingBox);
    await user.click(within(dialog).getByRole("button", { name: "确认选择（1 题）" }));

    expect(await screen.findByText("已挑 1 题")).toBeVisible();

    const runButton = screen.getByRole("button", { name: /开始预标注（1 项入队）/ });
    expect(runButton).not.toBeDisabled();
    await user.click(runButton);

    await waitFor(() => expect(capturedDispatches).toHaveLength(1));
    expect(capturedDispatches[0].idempotencyKey).toBeTruthy();
    expect(capturedDispatches[0].body.batch_id).toBe("batch-alpha");
    expect(capturedDispatches[0].body.task_ids).toEqual(["task-pending-1"]);
    const stages = capturedDispatches[0].body.pipeline_stages as Array<Record<string, unknown>>;
    expect(stages).toMatchObject([
      { stage: 0, model_id: "yolo11m" },
      { stage: 1, parent_stage: 0, model_id: "ppocr-rec", on_failure: "drop_box" },
    ]);
  });

  it("视频项目切换至逐帧图像检测时，单阶段请求显式携带 pipeline_stages[0].source.execution_unit='frame'", async () => {
    const projectId = "proj-vid-1";
    const { capturedDispatches } = installCommonMocks({
      projectId,
      dataType: "video",
      typeKey: "video-track",
    });

    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route
          path="/projects/:id/preannotate"
          element={<ProjectPreannotateWorkspace projectId={projectId} standalone />}
        />
      </Routes>,
      { initialEntries: [`/projects/${projectId}/preannotate`] },
    );

    const frameToggle = await screen.findByRole("radio", { name: "逐帧图像检测" });
    await user.click(frameToggle);

    const batchCheckbox = await screen.findByRole("checkbox", { name: "选择 首批道路样本" });
    await user.click(batchCheckbox);

    const runButton = await screen.findByRole("button", { name: /开始预标注（1 项入队）/ });
    await waitFor(() => expect(runButton).not.toBeDisabled());
    await user.click(runButton);

    await waitFor(() => expect(capturedDispatches).toHaveLength(1));
    const stages = capturedDispatches[0].body.pipeline_stages as Array<{
      stage: number;
      task?: string;
      source?: { execution_unit?: string; data_type?: string };
    }>;
    expect(stages).toHaveLength(1);
    expect(stages[0].stage).toBe(0);
    expect(stages[0].task).toBe("detect");
    expect(stages[0].source).toEqual({
      kind: "dataset",
      data_type: "video",
      execution_unit: "frame",
    });
  });

  it("3D 点云项目提供外部预测导入、作业查询与清理入口", async () => {
    const projectId = "proj-lidar-1";
    installCommonMocks({
      projectId,
      dataType: "lidar",
      typeKey: "lidar",
    });

    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route path="/projects/:id/preannotate" element={<ProjectPreannotatePage />} />
        <Route path="/projects/:id/preannotate/:section" element={<ProjectPreannotatePage />} />
      </Routes>,
      { initialEntries: [`/projects/${projectId}/preannotate/run`] },
    );

    expect(await screen.findByText("通过外部预测文件接入 3D 框与多模态预标注")).toBeVisible();
    expect(screen.getByRole("button", { name: "导入 3D / 多模态预测 JSON" })).toBeVisible();

    await user.click(screen.getByRole("button", { name: "查看导入作业与就绪批次" }));
    expect(await screen.findByRole("heading", { name: "异步作业队列" })).toBeVisible();
    expect(await screen.findByRole("button", { name: "清理预测" })).toBeVisible();
  });

  it("支持含开集文本源阶段与纯分类下游服务的默认编排，补齐源阶段提示词并正常提交", async () => {
    const projectId = "proj-text-cls-1";
    const BACKEND_TEXT = "33333333-3333-4333-8333-333333333333";
    const BACKEND_CLS = "44444444-4444-4444-8444-444444444444";
    const { capturedDispatches } = installCommonMocks({
      projectId,
      dataType: "image",
      typeKey: "image-seg",
      savedPipelines: [
        {
          id: "pipe-text-cls",
          name: "开集分割转车辆分类",
          scope: "private",
          project_id: projectId,
          organization_id: null,
          is_default: true,
          usage_count: 1,
          stages: [
            {
              stage: 0,
              ml_backend_id: BACKEND_TEXT,
              model_id: "gsam2-seg",
              task: "segment",
              prompt_type: "text",
              source: { kind: "dataset", data_type: "image" },
            },
            {
              stage: 1,
              parent_stage: 0,
              ml_backend_id: BACKEND_CLS,
              model_id: "veh-cls",
              task: "classify",
              roi: { mode: "crop", pad: 0.05 },
              write: { target: "attributes", keys: ["vehicle_color"] },
            },
          ],
        },
      ],
    });

    server.use(
      http.get(`*/api/v1/projects/${projectId}/ml-backends`, () =>
        HttpResponse.json([
          { id: BACKEND_TEXT, name: "GSAM2 开集服务" },
          { id: BACKEND_CLS, name: "纯车辆分类服务" },
        ]),
      ),
      http.get(`*/api/v1/projects/${projectId}/ml-backends/${BACKEND_TEXT}/setup`, () =>
        HttpResponse.json({ params: { type: "object", properties: {} } }),
      ),
      http.get(`*/api/v1/projects/${projectId}/ml-backends/${BACKEND_TEXT}/capabilities`, () =>
        HttpResponse.json({
          models: [
            {
              id: "gsam2-seg",
              display_name: "GSAM2 文本分割",
              task: "segment",
              is_interactive: false,
              supported_inputs: ["full_image"],
              supported_prompts: ["text"],
              supported_text_outputs: ["box", "mask", "both"],
              supported_geometric_outputs: ["polygon"],
            },
          ],
        }),
      ),
      http.get(`*/api/v1/projects/${projectId}/ml-backends/${BACKEND_CLS}/setup`, () =>
        HttpResponse.json({ params: { type: "object", properties: {} } }),
      ),
      http.get(`*/api/v1/projects/${projectId}/ml-backends/${BACKEND_CLS}/capabilities`, () =>
        HttpResponse.json({
          models: [
            {
              id: "veh-cls",
              display_name: "车辆颜色分类",
              task: "classify",
              is_interactive: false,
              supported_inputs: ["crop"],
              output_attribute_types: ["class"],
              output_attribute_schema: [
                { key: "vehicle_color", label: "车身颜色", type: "select" },
              ],
            },
          ],
        }),
      ),
    );

    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route
          path="/projects/:id/preannotate"
          element={<ProjectPreannotateWorkspace projectId={projectId} standalone />}
        />
      </Routes>,
      { initialEntries: [`/projects/${projectId}/preannotate`] },
    );

    const promptInput = await screen.findByLabelText("源阶段提示词");
    await user.clear(promptInput);
    await user.type(promptInput, "car, truck");

    await user.click(await screen.findByRole("checkbox", { name: "选择 首批道路样本" }));
    const runBtn = screen.getByRole("button", { name: /开始预标注（1 项入队）/ });
    await waitFor(() => expect(runBtn).not.toBeDisabled());
    await user.click(runBtn);

    await waitFor(() => expect(capturedDispatches).toHaveLength(1));
    expect(capturedDispatches[0].body.prompt).toBe("car, truck");
    expect(capturedDispatches[0].body.output_mode).toBe("mask");
    const stages = capturedDispatches[0].body.pipeline_stages as Array<Record<string, unknown>>;
    expect(stages[0].prompt_type).toBe("text");
    expect(stages[1].model_id).toBe("veh-cls");
  });

  it("视频编排页在服务仅声明工作台交互式 tracker 时单次展示准确原因、不误显图像检测模型，切逐帧检测后立即可用", async () => {
    const projectId = "proj-vid-sam3";
    const BACKEND_SAM3 = "55555555-5555-4555-8555-555555555555";
    installCommonMocks({
      projectId,
      dataType: "video",
      typeKey: "video-track",
    });

    server.use(
      http.get(`*/api/v1/projects/${projectId}`, () =>
        HttpResponse.json({
          id: projectId,
          name: "抛洒物",
          display_id: "P-6",
          data_type: "video",
          type_key: "video-track",
          ml_backend_id: BACKEND_SAM3,
          classes_config: { litter: { alias: "litter" } },
          video_sampling: { mode: "step", frame_step: 5 },
        }),
      ),
      http.get(`*/api/v1/projects/${projectId}/ml-backends`, () =>
        HttpResponse.json([
          { id: BACKEND_SAM3, name: "sam3" },
          { id: BACKEND_OCR, name: "OCR 服务" },
          { id: BACKEND_DET, name: "yolo" },
        ]),
      ),
      http.get(`*/api/v1/projects/${projectId}/ml-backends/${BACKEND_SAM3}/setup`, () =>
        HttpResponse.json({
          params: {
            type: "object",
            properties: {
              score_threshold: { type: "number", title: "置信度阈值", default: 0.5 },
            },
          },
        }),
      ),
      http.get(`*/api/v1/projects/${projectId}/ml-backends/${BACKEND_SAM3}/capabilities`, () =>
        HttpResponse.json({
          models: [
            {
              id: "sam3-detection",
              display_name: "SAM 3 · 文本检测 (PCS)",
              task: "detect",
              is_interactive: false,
              resource_profile: { device: "gpu", batchable: true },
              supported_inputs: ["full_image", "crop"],
              supported_prompts: ["text"],
              supported_text_outputs: ["box"],
              supported_geometric_outputs: ["bbox"],
            },
            {
              id: "sam3-video-tracker",
              display_name: "SAM 3.1 · 视频文本追踪 (Multiplex)",
              task: "tracker",
              is_interactive: true,
              resource_profile: { device: "gpu", batchable: false },
              supported_inputs: ["video", "bbox_prompt"],
              supported_prompts: ["text"],
              supported_trackers: ["sam3_video"],
              text_driven_trackers: ["sam3_video"],
              max_window_frames: 16,
            },
          ],
        }),
      ),
    );

    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route
          path="/projects/:id/preannotate/pipeline/new"
          element={
            <ProjectPreannotatePage forcedSection="pipeline" initialPipelineModalMode="create" />
          }
        />
        <Route path="/projects/:id/preannotate/:section" element={<ProjectPreannotatePage />} />
      </Routes>,
      {
        initialEntries: [`/projects/${projectId}/preannotate/pipeline/new`],
        children: <DecisionDialogHost />,
      },
    );

    const warnings = await screen.findAllByText(/视频工作台.*AI 追踪.*batchable=false/);
    expect(warnings).toHaveLength(1);
    expect(screen.queryByText(/未声明视频追踪模型/)).not.toBeInTheDocument();

    const ribbonRegion = screen.getByRole("region", { name: "流水线拓扑步骤条" });
    expect(within(ribbonRegion).getAllByText("视频追踪")[0]).toBeVisible();
    expect(within(ribbonRegion).getAllByText(/无可用批量追踪模型/)[0]).toBeVisible();
    expect(within(ribbonRegion).queryByText(/SAM 3 · 文本检测/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText("提示词")).not.toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText(/源阶段模型服务/), BACKEND_OCR);
    const undeclaredWarnings = await screen.findAllByText(/当前模型服务未声明视频追踪模型/);
    expect(undeclaredWarnings).toHaveLength(1);

    await user.selectOptions(screen.getByLabelText(/源阶段模型服务/), BACKEND_SAM3);
    expect(await screen.findAllByText(/视频工作台.*AI 追踪.*batchable=false/)).toHaveLength(1);

    await user.click(screen.getByRole("radio", { name: "逐帧检测" }));

    await waitFor(() => {
      expect(screen.queryByText(/视频工作台.*AI 追踪.*batchable=false/)).not.toBeInTheDocument();
    });
    expect(within(ribbonRegion).getAllByText("目标检测")[0]).toBeVisible();
    expect(within(ribbonRegion).getAllByText(/SAM 3 · 文本检测 \(PCS\)/)[0]).toBeVisible();
    expect(await screen.findByLabelText("提示词")).toBeVisible();
  });

  it("项目编排使用卡片与拓扑图展示，设为默认就地更新不复制，并支持悬浮面板草稿续编", async () => {
    const projectId = "proj-img-sep";
    const updatedCalls: Array<{ id: string; body: Record<string, unknown> }> = [];
    const applyCalls: Array<Record<string, unknown>> = [];
    installCommonMocks({
      projectId,
      dataType: "image",
      typeKey: "image-det",
      savedPipelines: [
        {
          id: "pipe-default-sep",
          name: "车辆检测默认方案",
          scope: "private",
          project_id: projectId,
          organization_id: null,
          created_by: "u-admin",
          is_default: true,
          usage_count: 2,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
          stages: [
            {
              stage: 0,
              ml_backend_id: BACKEND_DET,
              model_id: "yolo11m",
              task: "detect",
              source: { kind: "dataset", data_type: "image" },
            },
          ],
        },
        {
          id: "pipe-alt-sep",
          name: "备用车牌识别方案",
          scope: "private",
          project_id: projectId,
          organization_id: null,
          created_by: "u-admin",
          is_default: false,
          usage_count: 0,
          created_at: "2026-01-02T00:00:00Z",
          updated_at: "2026-01-02T00:00:00Z",
          stages: [
            {
              stage: 0,
              ml_backend_id: BACKEND_DET,
              model_id: "yolo11m",
              task: "detect",
              source: { kind: "dataset", data_type: "image" },
            },
            {
              stage: 1,
              parent_stage: 0,
              ml_backend_id: BACKEND_OCR,
              model_id: "ppocr-rec",
              task: "ocr",
              roi: { mode: "crop", pad: 0.05 },
              write: { target: "attributes", keys: ["plate_text"] },
            },
          ],
        },
      ],
    });
    server.use(
      http.put("*/api/v1/project-pipelines/:id", async ({ params, request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        updatedCalls.push({ id: String(params.id), body });
        return HttpResponse.json({
          id: String(params.id),
          name: params.id === "pipe-alt-sep" ? "备用车牌识别方案" : "车辆检测默认方案",
          scope: "private",
          project_id: projectId,
          organization_id: null,
          is_default: Boolean(body.is_default),
          usage_count: 0,
          created_by: "u-admin",
          stages: [
            {
              stage: 0,
              ml_backend_id: BACKEND_DET,
              model_id: "yolo11m",
              task: "detect",
              source: { kind: "dataset", data_type: "image" },
            },
          ],
        });
      }),
      http.post(`*/api/v1/projects/${projectId}/pipelines/apply`, async ({ request }) => {
        applyCalls.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({}, { status: 201 });
      }),
    );

    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route
          path="/projects/:id/preannotate/pipeline/new"
          element={
            <ProjectPreannotatePage forcedSection="pipeline" initialPipelineModalMode="create" />
          }
        />
        <Route
          path="/projects/:id/preannotate/pipeline/:pipelineId/edit"
          element={
            <ProjectPreannotatePage forcedSection="pipeline" initialPipelineModalMode="edit" />
          }
        />
        <Route path="/projects/:id/preannotate/:section" element={<ProjectPreannotatePage />} />
      </Routes>,
      {
        initialEntries: [`/projects/${projectId}/preannotate/pipeline`],
        children: <DecisionDialogHost />,
      },
    );

    expect(
      await screen.findByRole("article", { name: "编排卡片：车辆检测默认方案" }),
    ).toBeVisible();
    expect(screen.getByRole("article", { name: "编排卡片：备用车牌识别方案" })).toBeVisible();
    expect(screen.getAllByRole("img", { name: /编排拓扑图/ })).toHaveLength(2);
    expect(screen.queryByRole("region", { name: "流水线拓扑步骤条" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "导入外部预测" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "将编排 备用车牌识别方案 设为项目默认" }));
    await waitFor(() => expect(updatedCalls).toHaveLength(1));
    expect(updatedCalls[0]).toEqual({ id: "pipe-alt-sep", body: { is_default: true } });
    expect(applyCalls).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "更多操作：车辆检测默认方案" }));
    await user.click(await screen.findByRole("menuitem", { name: "取消默认" }));
    await waitFor(() => expect(updatedCalls).toHaveLength(2));
    expect(updatedCalls[1]).toEqual({ id: "pipe-default-sep", body: { is_default: false } });

    await user.click(screen.getByRole("button", { name: "新建编排" }));
    let dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("region", { name: "流水线拓扑步骤条" })).toBeVisible();
    await user.type(within(dialog).getByLabelText("编排名称"), "项目新建草稿");
    await user.click(within(dialog).getByRole("button", { name: "暂存并关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: "继续新建编排" }));
    dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/已恢复上次未保存的草稿/)).toBeVisible();
    expect(within(dialog).getByLabelText("编排名称")).toHaveValue("项目新建草稿");
  });

  it("项目管理员另存只读公共模板时保留源模型、规格和类别筛选", async () => {
    seedAuthUser(createTestUser({ id: "u-pm", role: "project_admin" }));
    const projectId = "proj-edit-ro-1";
    const createdPayloads: Array<Record<string, unknown>> = [];
    const publicTemplate = {
      id: "pipe-pub-ro",
      name: "通用目标检测公共模板",
      scope: "public",
      project_id: null,
      organization_id: null,
      is_default: false,
      usage_count: 3,
      created_by: "u-super-admin",
      updated_at: "2026-06-02T00:00:00Z",
      stages: [
        {
          stage: 0,
          ml_backend_id: BACKEND_DET,
          model_id: "yolo-custom",
          model_variants: { size: "large" },
          class_filter: [1],
          task: "detect",
          source: { kind: "dataset", data_type: "image" },
        },
      ],
    };

    installCommonMocks({
      projectId,
      dataType: "image",
      typeKey: "image-det",
      savedPipelines: [publicTemplate],
    });
    server.use(
      http.get(`*/api/v1/projects/${projectId}/ml-backends/${BACKEND_DET}/capabilities`, () =>
        HttpResponse.json({
          models: [
            { id: "yolo11m", task: "detect", supported_prompts: ["none"] },
            {
              id: "yolo-custom",
              task: "detect",
              supported_prompts: ["none"],
              classes: [
                { index: 0, name: "car" },
                { index: 1, name: "plate" },
              ],
              supported_variants: [
                { key: "size", variants: [{ value: "small" }, { value: "large" }] },
              ],
              default_variants: { size: "small" },
            },
          ],
        }),
      ),
      http.patch("*/api/v1/auth/me/preferences", () => HttpResponse.json({})),
      http.get("*/api/v1/project-pipelines/pipe-pub-ro", () => HttpResponse.json(publicTemplate)),
      http.post("*/api/v1/project-pipelines", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        createdPayloads.push(body);
        return HttpResponse.json(
          {
            ...publicTemplate,
            id: "pipe-private-copy",
            name: body.name,
            scope: body.scope,
            project_id: body.project_id,
            is_default: body.is_default,
            created_by: "u-pm",
          },
          { status: 201 },
        );
      }),
    );

    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route
          path="/projects/:id/preannotate/pipeline/:pipelineId/edit"
          element={
            <ProjectPreannotatePage forcedSection="pipeline" initialPipelineModalMode="edit" />
          }
        />
        <Route path="/projects/:id/preannotate/:section" element={<ProjectPreannotatePage />} />
      </Routes>,
      {
        initialEntries: [`/projects/${projectId}/preannotate/pipeline/pipe-pub-ro/edit`],
        children: <DecisionDialogHost />,
      },
    );

    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("编辑编排：通用目标检测公共模板")).toBeVisible();
    expect(within(dialog).getByText(/此编排为只读共享模板/)).toBeVisible();
    expect(within(dialog).queryByText("未保存")).not.toBeInTheDocument();

    expect(
      await within(dialog).findByRole("button", { name: /plate/, pressed: true }),
    ).toBeVisible();
    const saveCopyBtn = within(dialog).getByRole("button", { name: "另存为本项目私有编排" });
    await user.click(saveCopyBtn);

    await waitFor(() => expect(createdPayloads).toHaveLength(1));
    expect(createdPayloads[0]).toMatchObject({
      name: "通用目标检测公共模板",
      scope: "private",
      project_id: projectId,
      is_default: true,
      stages: [{ model_id: "yolo-custom", model_variants: { size: "large" }, class_filter: [1] }],
    });
  });

  it("R9: keeps trial_backend pinned when projectQ resolves before backendsQ, and warns instead of falling back to default backend A when missing", async () => {
    const projectId = "proj-r9-trial";
    installCommonMocks({
      projectId,
      dataType: "image",
      typeKey: "object_detection",
      savedPipelines: [],
    });

    let releaseBackends!: () => void;
    const backendsGate = new Promise<void>((resolve) => {
      releaseBackends = resolve;
    });

    const requestedBackendCaps: string[] = [];
    server.use(
      http.get(`*/api/v1/projects/${projectId}/ml-backends`, async () => {
        await backendsGate;
        return HttpResponse.json([
          { id: BACKEND_DET, name: "YOLO 服务" },
          { id: BACKEND_OCR, name: "OCR 服务" },
        ]);
      }),
      http.get(`*/api/v1/projects/${projectId}/ml-backends/:bid/capabilities`, ({ params }) => {
        requestedBackendCaps.push(String(params.bid));
        return HttpResponse.json({
          models: [
            {
              id: params.bid === BACKEND_OCR ? "ocr-trial-model" : "yolo11m",
              display_name: params.bid === BACKEND_OCR ? "OCR 试用模型" : "YOLO11m",
              task: "detect",
              is_interactive: false,
              supported_inputs: ["full_image"],
              supported_prompts: ["none"],
              supported_geometric_outputs: ["bbox"],
              classes: [{ index: 0, name: "car" }],
            },
          ],
        });
      }),
    );

    const firstRender = renderWithProviders(
      <Routes>
        <Route path="/projects/:id/preannotate" element={<ProjectPreannotatePage />} />
      </Routes>,
      {
        initialEntries: [`/projects/${projectId}/preannotate?trial_backend=${BACKEND_OCR}`],
      },
    );

    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
      releaseBackends();
    });

    const matchedOcr = await screen.findAllByText("OCR 服务");
    expect(matchedOcr.length).toBeGreaterThan(0);
    expect(screen.queryByText(/指定试用的推理后端当前未在项目中启用/)).toBeNull();
    await waitFor(() => {
      expect(requestedBackendCaps).toContain(BACKEND_OCR);
    });
    expect(requestedBackendCaps).not.toContain(BACKEND_DET);
    firstRender.unmount();
  });

  it("R9: warns instead of falling back to default backend A when trial_backend is missing or revoked", async () => {
    const projectId = "proj-r9-trial-missing";
    installCommonMocks({
      projectId,
      dataType: "image",
      typeKey: "object_detection",
      savedPipelines: [],
    });

    renderWithProviders(
      <Routes>
        <Route path="/projects/:id/preannotate" element={<ProjectPreannotatePage />} />
      </Routes>,
      {
        initialEntries: [`/projects/${projectId}/preannotate?trial_backend=backend-revoked-c`],
      },
    );

    const cautionAlert = await screen.findByText(/指定试用的推理后端当前未在项目中启用或已被移除/);
    expect(cautionAlert).toBeVisible();
    const backendSelect = screen.getByLabelText(/推理服务|模型服务/) as HTMLSelectElement;
    expect(backendSelect.value).toBe("");
  });

  it("执行工作区将写入策略整合至右侧实时预览栏，并默认折叠空白类别筛选", async () => {
    const projectId = "proj-tighten-ui";
    const { capturedDispatches } = installCommonMocks({
      projectId,
      dataType: "image",
      typeKey: "image-det",
    });

    const user = userEvent.setup();
    renderWithProviders(<ProjectPreannotateWorkspace projectId={projectId} standalone />);

    expect(await screen.findByText("默认检出全部 1 类")).toBeVisible();
    expect(screen.getByRole("button", { name: "按需筛选类别" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.queryByRole("heading", { name: "3. 写入策略" })).not.toBeInTheDocument();

    const previewPanel = screen.getByTestId("preannotate-live-preview-panel");
    expect(
      within(previewPanel).getByRole("radiogroup", { name: "已有预测处理模式" }),
    ).toBeVisible();

    await user.click(within(previewPanel).getByRole("radio", { name: "覆盖已有预测" }));
    await user.click(await screen.findByRole("checkbox", { name: "选择 首批道路样本" }));
    await user.click(screen.getByRole("button", { name: /开始预标注（1 项入队）/ }));

    await waitFor(() => expect(capturedDispatches).toHaveLength(1));
    expect(capturedDispatches[0].body.predict_mode).toBe("overwrite");
  });
});
