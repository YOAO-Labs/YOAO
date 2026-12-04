import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import type { ProjectCreatePayload } from "@/api/projects";
import { projectTemplatesApi } from "@/api/projectTemplates";
import { server } from "@/mocks/server";
import * as stageColors from "@/pages/Workbench/stage/colors";
import { createTestUser, resetAuthUser, seedAuthUser } from "@/test/auth";
import { renderWithProviders } from "@/test/renderWithProviders";
import { CreateProjectWizard } from "./CreateProjectWizard";

function renderUI(props: Partial<ComponentProps<typeof CreateProjectWizard>> = {}) {
  return renderWithProviders(<CreateProjectWizard open onClose={vi.fn()} {...props} />);
}

describe("CreateProjectWizard", () => {
  const creates: ProjectCreatePayload[] = [];

  beforeEach(() => {
    creates.length = 0;
    seedAuthUser(createTestUser({ role: "project_admin" }));
    server.use(
      http.post("*/api/v1/projects", async ({ request }) => {
        const body = (await request.json()) as ProjectCreatePayload;
        creates.push(body);
        return HttpResponse.json({ ...body, id: "p-new", display_id: "P-1" }, { status: 201 });
      }),
      http.get("*/api/v1/datasets", () => HttpResponse.json({ items: [], total: 0 })),
    );
  });

  afterEach(() => {
    cleanup();
    resetAuthUser();
    vi.restoreAllMocks();
  });

  it("名称边界：空白和一个字符不能继续，两个非空字符可以无来源创建", async () => {
    renderUI();
    expect(screen.getByRole("dialog", { name: "新建项目" })).toBeVisible();
    const steps = within(screen.getByRole("list", { name: "创建项目步骤" }));
    expect(steps.getByRole("listitem", { current: "step" })).toHaveTextContent(
      /第 1 步，共 6 步\s*类型/,
    );
    const input = screen.getByRole("textbox", { name: "项目名称" });
    const next = screen.getByRole("button", { name: /下一步/ });
    expect(next).toBeDisabled();
    fireEvent.change(input, { target: { value: " A " } });
    expect(next).toBeDisabled();
    expect(input).toBeInvalid();
    expect(input).toHaveAccessibleDescription("名称需 2-60 字符");
    fireEvent.change(input, { target: { value: " AB " } });
    expect(input).toBeValid();
    expect(input).not.toHaveAccessibleDescription();
    expect(next).toBeEnabled();
    const due = screen.getByLabelText("截止日期（可空）");
    fireEvent.change(due, { target: { value: "2000-01-01" } });
    expect(due).toBeInvalid();
    expect(due).toHaveAccessibleDescription("截止日期不能早于今天");
    expect(next).toBeDisabled();
    fireEvent.change(due, { target: { value: "" } });
    expect(due).toBeValid();
    expect(next).toBeEnabled();
    fireEvent.click(next);
    expect(steps.getByRole("listitem", { current: "step" })).toHaveTextContent(
      /第 2 步，共 6 步\s*类别/,
    );
    expect(screen.getByRole("button", { name: /上一步/ })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: /下一步/ }));
    fireEvent.click(screen.getByRole("button", { name: /下一步/ }));
    fireEvent.click(screen.getByRole("button", { name: /^创建$/ }));
    await waitFor(() =>
      expect(creates).toMatchObject([{ name: "AB", template_id: null, source_project_id: null }]),
    );
  });

  it("方向键切换数据类型，保留兼容工具并清除视频不支持的 scene 模式", async () => {
    const user = userEvent.setup();
    renderUI();
    const types = within(screen.getByRole("radiogroup", { name: "数据类型" }));
    const image = types.getByRole("radio", { name: "图片" });
    const video = types.getByRole("radio", { name: "视频" });
    const lidar = types.getByRole("radio", { name: "3D 点云" });
    await user.click(image);
    await user.click(screen.getByRole("checkbox", { name: /折线/ }));
    const sceneMode = screen.getByRole("checkbox", { name: /scene 模式/ });
    await user.click(sceneMode);
    expect(sceneMode).toBeChecked();
    await user.tab({ shift: true });
    expect(image).toHaveFocus();

    await user.keyboard("{ArrowRight}");
    expect(types.getByRole("radio", { checked: true })).toBe(video);
    expect(screen.getByRole("checkbox", { name: /折线/ })).toBeChecked();
    expect(screen.queryByRole("checkbox", { name: /scene 模式/ })).not.toBeInTheDocument();

    await user.keyboard("{ArrowRight}");
    expect(types.getByRole("radio", { checked: true })).toBe(lidar);
    expect(screen.getByRole("checkbox", { name: /3D 立体框/ })).toBeChecked();
    expect(screen.queryByRole("checkbox", { name: /折线/ })).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /scene 模式/ })).not.toBeChecked();
  });

  it.each([
    { mode: "source", legacy: false },
    { mode: "source", legacy: true },
    { mode: "template", legacy: false },
    { mode: "template", legacy: true },
  ])("$mode legacy=$legacy 保留显式颜色并用类别默认色预填及提交", async ({ mode, legacy }) => {
    vi.spyOn(stageColors, "classColorForCanvas").mockImplementation((name) =>
      name === "person" ? "#123456" : "#abcdef",
    );
    const classes = [
      { name: "car", color: "#ff0000", order: 2 },
      { name: "bicycle", order: 1 },
      { name: "person", order: 0, alias: "pedestrian" },
      { name: "motorcycle", color: "#888888", order: 3 },
    ];
    const source = {
      name: "Source",
      type_key: "image-det",
      data_type: "image",
      ai_enabled: false,
      ...(legacy
        ? {
            classes: classes.map((c) => c.name),
            classes_config: Object.fromEntries(
              classes.map(({ name, ...config }) => [name, config]),
            ),
          }
        : { tool_bindings: { bbox: { enabled: true, classes } } }),
    };
    const route = mode === "source" ? "*/api/v1/projects/src1" : "*/api/v1/project-templates/t1";
    server.use(http.get(route, () => HttpResponse.json(source)));
    renderUI(mode === "source" ? { sourceProjectId: "src1" } : { templateId: "t1" });
    expect(
      screen.getByRole("dialog", { name: mode === "source" ? "复制项目配置" : "从模板创建项目" }),
    ).toBeVisible();
    await screen.findByText(mode === "source" ? /已用源项目配置预填表单/ : /已用模板字段预填表单/);
    fireEvent.change(screen.getByPlaceholderText(/智能门店货架/), {
      target: { value: "颜色复制测试" },
    });
    fireEvent.click(screen.getByRole("button", { name: /下一步/ }));

    const colorInputs = screen
      .getByRole("dialog")
      .querySelectorAll<HTMLInputElement>("input[type=color]");
    expect(Array.from(colorInputs, (input) => input.value)).toEqual([
      "#123456",
      "#abcdef",
      "#ff0000",
      "#888888",
    ]);
    expect(screen.getByDisplayValue("pedestrian")).toBeInTheDocument();
    fireEvent.change(colorInputs[1], { target: { value: "#654321" } });
    fireEvent.click(screen.getByRole("button", { name: /下一步/ }));
    fireEvent.click(screen.getByRole("button", { name: /下一步/ }));
    fireEvent.click(screen.getByRole("button", { name: /^创建$/ }));
    await waitFor(() => expect(creates).toHaveLength(1));
    const [payload] = creates;
    expect(payload).toMatchObject({
      source_project_id: mode === "source" ? "src1" : null,
      template_id: mode === "template" ? "t1" : null,
    });
    expect(payload).toHaveProperty("tool_bindings.bbox.classes", [
      { name: "person", color: "#123456", order: 0, alias: "pedestrian" },
      { name: "bicycle", color: "#654321", order: 1 },
      { name: "car", color: "#ff0000", order: 2 },
      { name: "motorcycle", color: "#888888", order: 3 },
    ]);
    expect(payload).toHaveProperty("classes_config.person", {
      color: "#123456",
      order: 0,
      alias: "pedestrian",
    });
    expect(payload).toHaveProperty("classes_config.bicycle", { color: "#654321", order: 1 });
  });

  it("模板向导关闭时既不展示表单，也不读取模板详情", () => {
    const readTemplate = vi.spyOn(projectTemplatesApi, "get");
    renderUI({ open: false, templateId: "t1" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(readTemplate).not.toHaveBeenCalled();
  });
});
