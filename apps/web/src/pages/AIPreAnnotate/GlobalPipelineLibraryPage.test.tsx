import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DecisionDialogHost } from "@/components/ui/DecisionDialogHost";
import { server } from "@/mocks/server";
import { createTestUser, resetAuthUser, seedAuthUser } from "@/test/auth";
import { renderWithProviders } from "@/test/renderWithProviders";
import { GlobalPipelineLibraryPage } from "./GlobalPipelineLibraryPage";

const BACKEND_DET = "11111111-1111-4111-8111-111111111111";

const SAMPLE_PIPELINE = {
  id: "pipe-global-1",
  name: "道路车辆基础检测",
  scope: "public" as const,
  project_id: null,
  organization_id: null,
  is_default: false,
  usage_count: 4,
  created_by: "u-admin",
  created_by_name: "超级管理员",
  updated_at: "2026-06-01T10:00:00Z",
  stages: [
    {
      stage: 0,
      ml_backend_id: BACKEND_DET,
      model_id: "yolo11m",
      task: "detect",
      source: { kind: "dataset", data_type: "image" },
    },
  ],
};

function installGlobalMocks(handlers?: {
  pipelines?: Array<typeof SAMPLE_PIPELINE>;
  onUpdate?: (id: string, body: Record<string, unknown>) => void;
  onCreate?: (body: Record<string, unknown>) => void;
  onDelete?: (id: string) => void;
}) {
  const pipelines = handlers?.pipelines ?? [SAMPLE_PIPELINE];

  server.use(
    http.get("*/api/v1/project-pipelines", () => HttpResponse.json(pipelines)),
    http.get("*/api/v1/project-pipelines/:id", ({ params }) => {
      const found = pipelines.find((p) => p.id === params.id);
      if (!found) return HttpResponse.json({ detail: "not found" }, { status: 404 });
      return HttpResponse.json(found);
    }),
    http.put("*/api/v1/project-pipelines/:id", async ({ params, request }) => {
      const body = (await request.json()) as Record<string, unknown>;
      handlers?.onUpdate?.(String(params.id), body);
      return HttpResponse.json({
        ...SAMPLE_PIPELINE,
        id: String(params.id),
        name: String(body.name ?? SAMPLE_PIPELINE.name),
        stages: body.stages ?? SAMPLE_PIPELINE.stages,
      });
    }),
    http.post("*/api/v1/project-pipelines", async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>;
      handlers?.onCreate?.(body);
      return HttpResponse.json(
        {
          ...SAMPLE_PIPELINE,
          id: "pipe-created-1",
          name: String(body.name ?? "新编排"),
          stages: body.stages ?? [],
        },
        { status: 201 },
      );
    }),
    http.delete("*/api/v1/project-pipelines/:id", ({ params }) => {
      handlers?.onDelete?.(String(params.id));
      return new HttpResponse(null, { status: 204 });
    }),
    http.get("*/api/v1/ml-capabilities/instances", () =>
      HttpResponse.json({
        instances: [
          {
            backend_id: BACKEND_DET,
            name: "YOLO 推理实例",
            state: "ready",
            models: [
              {
                id: "yolo11m",
                display_name: "YOLO11m 检测",
                task: "detect",
                is_interactive: false,
                supported_inputs: ["full_image"],
                supported_prompts: ["none"],
                supported_geometric_outputs: ["bbox"],
                classes: [{ index: 0, name: "car" }],
              },
            ],
          },
        ],
      }),
    ),
    http.get("*/api/v1/ai-pre/projects/summary", () =>
      HttpResponse.json({
        items: [
          {
            project_id: "proj-road-1",
            project_name: "道路车辆项目",
            display_id: "P-1",
            data_type: "image",
          },
        ],
      }),
    ),
  );
}

beforeEach(() => {
  localStorage.clear();
  seedAuthUser(createTestUser({ id: "u-admin", role: "super_admin" }));
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetAuthUser();
});

describe("GlobalPipelineLibraryPage 卡片式展示、拓扑图与居中悬浮面板", () => {
  it("以卡片式网格展示编排与拓扑图，详情与编辑共用居中悬浮面板且支持原地切换并 PUT 更新", async () => {
    const updatedCalls: Array<{ id: string; body: Record<string, unknown> }> = [];
    installGlobalMocks({
      onUpdate: (id, body) => updatedCalls.push({ id, body }),
    });

    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route path="/ai-pre/pipelines" element={<GlobalPipelineLibraryPage />} />
      </Routes>,
      { initialEntries: ["/ai-pre/pipelines"], children: <DecisionDialogHost /> },
    );

    expect(await screen.findByText("道路车辆基础检测")).toBeVisible();
    expect(screen.getByRole("article", { name: "编排卡片：道路车辆基础检测" })).toBeVisible();
    expect(screen.getByRole("img", { name: /编排拓扑图：图像，共 1 个阶段/ })).toBeVisible();
    expect(screen.queryByRole("region", { name: "全局编排拓扑步骤条" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "道路车辆基础检测" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("阶段拓扑图")).toBeVisible();
    expect(within(dialog).getByText("阶段参数明细")).toBeVisible();

    await user.click(within(dialog).getByRole("button", { name: "编辑编排" }));
    const editDialog = await screen.findByRole("dialog");
    const nameInput = within(editDialog).getByLabelText("编排名称");
    expect(nameInput).toHaveValue("道路车辆基础检测");
    expect(within(editDialog).queryByText("未保存")).not.toBeInTheDocument();

    await user.clear(nameInput);
    await user.type(nameInput, "道路车辆检测-升级版");
    await user.click(within(editDialog).getByRole("button", { name: "保存修改" }));

    await waitFor(() => expect(updatedCalls).toHaveLength(1));
    expect(updatedCalls[0].id).toBe("pipe-global-1");
    expect(updatedCalls[0].body.name).toBe("道路车辆检测-升级版");
  });

  it("新建悬浮面板在误关闭后自动暂存草稿，下次打开自动恢复并支持放弃草稿与提交校验", async () => {
    installGlobalMocks();

    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route path="/ai-pre/pipelines" element={<GlobalPipelineLibraryPage />} />
      </Routes>,
      { initialEntries: ["/ai-pre/pipelines"], children: <DecisionDialogHost /> },
    );

    expect(await screen.findByText("道路车辆基础检测")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "新建编排" }));
    let dialog = await screen.findByRole("dialog");
    const nameInput = within(dialog).getByLabelText("编排名称");
    await user.type(nameInput, "未写完的草稿编排");
    await user.click(within(dialog).getByRole("button", { name: "暂存并关闭" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByText("有未保存新建草稿")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "继续新建编排" }));
    dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/已恢复上次未保存的草稿/)).toBeVisible();
    expect(within(dialog).getByLabelText("编排名称")).toHaveValue("未写完的草稿编排");

    await user.click(within(dialog).getByRole("button", { name: "放弃草稿并重置" }));
    const resetNameInput = within(dialog).getByLabelText("编排名称");
    expect(resetNameInput).toHaveValue("");

    await user.click(within(dialog).getByRole("button", { name: "创建编排" }));
    expect(resetNameInput).toHaveAttribute("aria-invalid", "true");
    expect(resetNameInput).toHaveFocus();
    expect(within(dialog).getByText("阶段 #1 尚未选择源模型")).toBeVisible();
  });

  it("删除编排需经危险确认弹窗，且 project_admin 对公共模板仅见复制与套用", async () => {
    const deletedIds: string[] = [];
    installGlobalMocks({ onDelete: (id) => deletedIds.push(id) });

    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route path="/ai-pre/pipelines" element={<GlobalPipelineLibraryPage />} />
      </Routes>,
      { initialEntries: ["/ai-pre/pipelines"], children: <DecisionDialogHost /> },
    );

    expect(await screen.findByText("道路车辆基础检测")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "更多操作：道路车辆基础检测" }));
    await user.click(await screen.findByRole("menuitem", { name: "删除编排" }));

    const confirm = await screen.findByRole("alertdialog");
    await user.click(within(confirm).getByRole("button", { name: "取消" }));
    expect(deletedIds).toHaveLength(0);

    cleanup();
    seedAuthUser(createTestUser({ id: "u-pm", role: "project_admin" }));
    renderWithProviders(
      <Routes>
        <Route path="/ai-pre/pipelines" element={<GlobalPipelineLibraryPage />} />
      </Routes>,
      { initialEntries: ["/ai-pre/pipelines"], children: <DecisionDialogHost /> },
    );

    expect(await screen.findByRole("button", { name: "选择项目新建编排" })).toBeVisible();
    expect(
      await screen.findByRole("button", { name: "复制编排 道路车辆基础检测 为新编排" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "编辑编排 道路车辆基础检测" }),
    ).not.toBeInTheDocument();
  });
});
