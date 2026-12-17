import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { server } from "@/mocks/server";
import { createTestUser, resetAuthUser, seedAuthUser } from "@/test/auth";
import { renderWithProviders } from "@/test/renderWithProviders";
import GlobalPipelineLibraryPage from "./GlobalPipelineLibraryPage";

const BACKEND_DET = "11111111-1111-4111-8111-111111111111";
const BACKEND_OCR = "22222222-2222-4222-8222-222222222222";

beforeEach(() => {
  seedAuthUser(createTestUser({ id: "u-admin", role: "super_admin" }));
});

afterEach(() => {
  cleanup();
  resetAuthUser();
});

describe("GlobalPipelineLibraryPage (/ai-pre/pipelines) 顶栏拓扑编排与模板库治理", () => {
  it("支持加载既有公共编排、添加下游阶段并覆盖更新 (PUT)，以及套用到目标项目", async () => {
    const updatedPayloads: Array<Record<string, unknown>> = [];
    const appliedCalls: Array<{ projectId: string; body: Record<string, unknown> }> = [];

    server.use(
      http.get("*/api/v1/auth/me/preferences", () => HttpResponse.json({})),
      http.get("*/api/v1/ml-capabilities/instances", () =>
        HttpResponse.json({
          instances: [
            {
              backend_id: BACKEND_DET,
              state: "ready",
              source: "manual",
              name: "YOLO 服务",
              infra: "gpu",
              models: [
                {
                  id: "yolo11m",
                  display_name: "YOLO11m 检测",
                  task: "detect",
                  infra: "gpu",
                  is_interactive: false,
                  supported_prompts: ["none"],
                  supported_inputs: ["full_image"],
                  supported_geometric_outputs: ["bbox"],
                  supported_trackers: [],
                  modality: "image",
                  classes: [{ index: 0, name: "car" }],
                },
              ],
            },
            {
              backend_id: BACKEND_OCR,
              state: "ready",
              source: "manual",
              name: "OCR 服务",
              infra: "gpu",
              models: [
                {
                  id: "ppocr-rec",
                  display_name: "PP-OCR 文本识别",
                  task: "ocr",
                  composition: "atom",
                  infra: "gpu",
                  is_interactive: false,
                  supported_prompts: [],
                  supported_inputs: ["crop"],
                  supported_geometric_outputs: [],
                  supported_trackers: [],
                  modality: "image",
                  output_attribute_types: ["text"],
                  output_attribute_schema: [{ key: "plate_text", label: "车牌号", type: "text" }],
                },
              ],
            },
          ],
        }),
      ),
      http.get("*/api/v1/project-pipelines", () =>
        HttpResponse.json([
          {
            id: "pipe-pub-1",
            name: "道路车辆基础检测",
            scope: "public",
            project_id: null,
            organization_id: null,
            is_default: false,
            usage_count: 5,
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
        ]),
      ),
      http.get("*/api/v1/admin/preannotate-summary", () =>
        HttpResponse.json({
          items: [
            {
              project_id: "proj-target-1",
              project_name: "城市卡口项目",
              project_display_id: "P-CITY",
            },
          ],
        }),
      ),
      http.put("*/api/v1/project-pipelines/pipe-pub-1", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        updatedPayloads.push(body);
        return HttpResponse.json({
          id: "pipe-pub-1",
          name: body.name,
          scope: body.scope ?? "public",
          project_id: null,
          organization_id: null,
          is_default: false,
          usage_count: 5,
          stages: body.stages,
        });
      }),
      http.post("*/api/v1/projects/proj-target-1/pipelines/apply", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        appliedCalls.push({ projectId: "proj-target-1", body });
        return HttpResponse.json({
          id: "pipe-priv-copy",
          name: "道路车辆基础检测",
          scope: "private",
          project_id: "proj-target-1",
          organization_id: null,
          is_default: true,
          usage_count: 6,
          stages: [],
        });
      }),
    );

    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route path="/ai-pre/pipelines" element={<GlobalPipelineLibraryPage />} />
        <Route path="/projects/:id/preannotate" element={<div>已跳转至项目预标页</div>} />
      </Routes>,
      { initialEntries: ["/ai-pre/pipelines"] },
    );

    expect(await screen.findByText("道路车辆基础检测")).toBeVisible();

    await user.click(
      screen.getByRole("button", { name: "加载编排 道路车辆基础检测 到工作台编辑" }),
    );
    expect(await screen.findByDisplayValue("道路车辆基础检测")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "在阶段 #1 后新增子阶段" }));

    const stage2Select = await screen.findByRole("combobox", { name: "阶段 2 模型" });
    await user.selectOptions(stage2Select, `${BACKEND_OCR}::ppocr-rec`);

    await user.click(screen.getByRole("radio", { name: "丢弃父框" }));

    const overwriteBtn = screen.getByRole("button", { name: "覆盖更新" });
    await waitFor(() => expect(overwriteBtn).not.toBeDisabled());
    await user.click(overwriteBtn);

    await waitFor(() => expect(updatedPayloads).toHaveLength(1));
    const savedStages = updatedPayloads[0].stages as Array<Record<string, unknown>>;
    expect(savedStages).toHaveLength(2);
    expect(savedStages[0].stage).toBe(0);
    expect(savedStages[1].stage).toBe(1);
    expect(savedStages[1].parent_stage).toBe(0);
    expect(savedStages[1].on_failure).toBe("drop_box");

    await user.click(screen.getByRole("button", { name: "将编排 道路车辆基础检测 套用到项目" }));
    const modal = await screen.findByRole("dialog");
    await user.click(within(modal).getByRole("button", { name: "仅设为默认" }));

    await waitFor(() => expect(appliedCalls).toHaveLength(1));
    expect(appliedCalls[0]).toEqual({
      projectId: "proj-target-1",
      body: { pipeline_id: "pipe-pub-1", set_default: true },
    });
  });
});
