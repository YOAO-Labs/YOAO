import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mockCfg: any = {
  backendId: "bk2",
  paramsValue: {},
  selectedClassIdx: new Set<number>(),
  configReady: true,
  buildArgs: () => ({ ml_backend_id: "bk2", params: {} }),
  capabilitiesQ: { isLoading: false, data: { models: [] } },
  selectableModels: [],
  selectedModelId: null,
  selectTaskModel: vi.fn(),
};

vi.mock("./usePreannotateConfig", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePreannotateConfig: () => mockCfg,
}));
vi.mock("./PreannotateConfigForm", () => ({
  PreannotateConfigForm: () => <div data-testid="cfg-form" />,
}));

import { StageCard } from "./StageCard";

function renderCard(props: Partial<Record<string, unknown>> = {}) {
  return render(
    <StageCard
      id="s1"
      displayIndex={2}
      projectId="p1"
      backends={[
        { id: "bk1", name: "det" },
        { id: "bk2", name: "cls" },
      ]}
      projectMlBackendId="bk1"
      sourceBackendId="bk1"
      projectClasses={["car", "person"]}
      projectAttributeKeys={["color", "vehicle_type"]}
      onChange={() => {}}
      onRemove={() => {}}
      {...(props as any)}
    />,
  );
}

describe("StageCard 阶段配置与运行态", () => {
  beforeEach(() => {
    mockCfg.capabilitiesQ = { isLoading: false, data: { models: [] } };
    mockCfg.configReady = true;
    mockCfg.currentVariantSlice = {};
    mockCfg.selectableModels = [];
    mockCfg.selectedModelId = null;
    mockCfg.selectTaskModel = vi.fn();
    mockCfg.buildArgs = () => ({ ml_backend_id: "bk2", params: {} });
  });

  it("父框类别包含项目类别，可搜索后用键盘选择", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderCard({ onChange });
    const input = await screen.findByRole("combobox", { name: /^父框类别/ });
    await user.type(input, "per");
    expect(await screen.findByRole("option", { name: "person" })).toBeVisible();
    expect(screen.queryByRole("option", { name: "car" })).toBeNull();
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onChange.mock.lastCall?.[1].parent_class_filter).toEqual(["person"]);
  });

  it("按属性键搜索 schema 选项，只提交键并保留并行冲突提示", async () => {
    mockCfg.capabilitiesQ = {
      isLoading: false,
      data: {
        models: [
          {
            output_attribute_schema: [{ key: "vehicle_color", label: "车辆颜色", type: "select" }],
          },
        ],
      },
    };
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderCard({ onChange, conflictKeys: new Set(["vehicle_color"]) });
    const input = await screen.findByRole("combobox", { name: /^写回属性键/ });
    await user.type(input, "vehicle");
    await user.click(await screen.findByRole("option", { name: "车辆颜色" }));
    expect(onChange.mock.lastCall?.[1].write.keys).toEqual(["vehicle_color"]);
    expect(screen.getByTitle("属性键 vehicle_color 与其它并行阶段冲突")).toBeVisible();
    await user.type(input, "新属性");
    expect(screen.queryByRole("option", { name: /添加/ })).toBeNull();
    await user.keyboard("{Enter}{Escape}");
    expect(onChange.mock.lastCall?.[1].write.keys).toEqual(["vehicle_color"]);
  });

  it("模型未声明输出属性时，写回键回落项目属性", async () => {
    renderCard();
    await userEvent.type(await screen.findByRole("combobox", { name: /^写回属性键/ }), "color");
    expect(await screen.findByRole("option", { name: "color" })).toBeVisible();
  });

  it("运行态徽标 + 计数: running 显「运行中」+ 成功/失败/几何跳过", () => {
    renderCard({
      runState: "running",
      stat: { stage: 1, targeted: 5, ok: 3, failed: 1, skipped_geometry: 1 },
    });
    expect(screen.getByText("运行中")).toBeInTheDocument();
    expect(screen.getByText("目标")).toBeInTheDocument();
    expect(screen.getByText("5")).toBeInTheDocument();
    expect(screen.getByText("3")).toBeInTheDocument();
    expect(screen.getByText("几何跳过")).toBeInTheDocument();
  });

  it("未跑时徽标为「待运行」, 无计数行", () => {
    renderCard();
    expect(screen.getByText("待运行")).toBeInTheDocument();
    expect(screen.queryByText(/目标/)).toBeNull();
  });

  it("backend 有纯分类 model 时, 下游 payload 用分类 model_id + 显示提示", () => {
    mockCfg.buildArgs = () => ({
      ml_backend_id: "bk2",
      params: {},
      class_filter: [2],
      model_variants: { series: "n" },
    });
    mockCfg.currentVariantSlice = { conf_size: "L", series: "n" };
    mockCfg.capabilitiesQ = {
      isLoading: false,
      data: {
        models: [
          { id: "vehicle-attr", task: "detect", display_name: "检测+分类" },
          {
            id: "vehicle-attr-classify",
            task: "classify",
            display_name: "纯分类·吃 ROI",
            supported_variants: [{ key: "conf_size", variants: [{ value: "L" }] }],
            output_attribute_schema: [{ key: "color", label: "颜色", type: "select" }],
          },
        ],
      },
    };
    const onChange = vi.fn();
    renderCard({ onChange });
    expect(screen.getByText(/纯分类，跳过检测/)).toBeInTheDocument();
    const calls = onChange.mock.calls;
    const lastPayload = calls[calls.length - 1]?.[1];
    expect(lastPayload?.model_id).toBe("vehicle-attr-classify");
    expect(lastPayload?.task).toBe("classify");
    expect(lastPayload?.class_filter).toBeUndefined();
    expect(lastPayload?.model_variants).toEqual({ conf_size: "L" });
  });

  it("backend 暴露 box-seg 时, 走 geometry 下游: payload 直构 (无需 prompt) + 隐藏属性字段", () => {
    mockCfg.configReady = false;
    mockCfg.currentVariantSlice = { sam_variant: "tiny", dino_variant: "T" };
    mockCfg.capabilitiesQ = {
      isLoading: false,
      data: {
        models: [
          {
            id: "grounded-sam2-box-seg",
            task: "segment",
            display_name: "框→分割",
            is_interactive: false,
            supported_prompts: ["bbox"],
            supported_variants: [{ key: "sam_variant", variants: [{ value: "tiny" }] }],
          },
        ],
      },
    };
    const onChange = vi.fn();
    renderCard({ onChange });
    expect(screen.getByText(/框→分割：消费上游检测框/)).toBeInTheDocument();
    expect(screen.queryByText(/写回属性键/)).toBeNull();
    expect(screen.queryByText(/ROI 扩展 pad/)).toBeNull();
    const calls = onChange.mock.calls;
    const lastPayload = calls[calls.length - 1]?.[1];
    expect(lastPayload?.model_id).toBe("grounded-sam2-box-seg");
    expect(lastPayload?.task).toBe("segment");
    expect(lastPayload?.roi?.mode).toBe("geometry");
    expect(lastPayload?.write?.target).toBe("geometry");
    expect(lastPayload?.model_variants).toEqual({ sam_variant: "tiny" });
  });

  it("分类阶段有「子物体命名」输入, 填了 → payload 带 label 前缀", () => {
    const onChange = vi.fn();
    renderCard({ onChange });
    const labelInput = screen.getByPlaceholderText("留空=不加前缀");
    fireEvent.change(labelInput, { target: { value: "hat" } });
    const calls = onChange.mock.calls;
    const lastPayload = calls[calls.length - 1]?.[1];
    expect(lastPayload?.label).toBe("hat");
    expect(lastPayload?.write?.target).toBe("attributes");
  });

  it("选 detection 下游 → crop-detect 几何 payload (crop 投递 + 回映)", () => {
    mockCfg.currentVariantSlice = { size: "s" };
    mockCfg.capabilitiesQ = {
      isLoading: false,
      data: {
        models: [
          {
            id: "hat-detector",
            task: "detect",
            display_name: "帽子检测",
            is_interactive: false,
            supported_variants: [{ key: "size", variants: [{ value: "s" }] }],
          },
        ],
      },
    };
    const onChange = vi.fn();
    renderCard({ onChange });
    expect(screen.getByText(/在父框 crop 上检测子物体/)).toBeInTheDocument();
    const calls = onChange.mock.calls;
    const lastPayload = calls[calls.length - 1]?.[1];
    expect(lastPayload?.model_id).toBe("hat-detector");
    expect(lastPayload?.task).toBe("detect");
    expect(lastPayload?.roi?.mode).toBe("crop");
    expect(lastPayload?.input?.mode).toBe("crop");
    expect(lastPayload?.write?.target).toBe("geometry");
    expect(lastPayload?.model_variants).toEqual({ size: "s" });
  });

  it("仅裁剪 OCR 无需整图表单 ready 或切换模型", () => {
    mockCfg.configReady = false;
    mockCfg.buildArgs = vi.fn();
    mockCfg.capabilitiesQ = {
      isLoading: false,
      data: {
        models: [
          {
            id: "ocr-rec",
            task: "ocr",
            composition: "atom",
            is_interactive: false,
            display_name: "文本识别（原子）",
            supported_inputs: ["crop"],
            supported_variants: [
              { key: "version", variants: [{ value: "v5" }] },
              { key: "size", variants: [{ value: "mobile" }] },
              { key: "lang", variants: [{ value: "universal" }] },
            ],
            output_attribute_types: ["text", "orientation", "language"],
            output_attribute_schema: [{ key: "text", label: "识别文本", type: "text" }],
          },
        ],
      },
    };
    const onChange = vi.fn();
    renderCard({ onChange });
    expect(screen.getByText("识别")).toBeInTheDocument();
    expect(screen.getByText(/在父框 crop 上识别文本/)).toBeInTheDocument();
    expect(screen.queryByText(/不产类别属性/)).toBeNull();
    expect(mockCfg.selectTaskModel).not.toHaveBeenCalled();
    expect(mockCfg.buildArgs).not.toHaveBeenCalled();
    const calls = onChange.mock.calls;
    const lastPayload = calls[calls.length - 1]?.[1];
    expect(lastPayload?.model_id).toBe("ocr-rec");
    expect(lastPayload?.task).toBe("ocr");
    expect(lastPayload?.roi?.mode).toBe("crop");
    expect(lastPayload?.write?.target).toBe("attributes");
    expect(lastPayload?.model_variants).toEqual({
      version: "v5",
      size: "mobile",
      lang: "universal",
    });
  });

  it("仅接受整图输入的 OCR 不能作为裁剪下游", () => {
    mockCfg.capabilitiesQ = {
      isLoading: false,
      data: { models: [{ id: "ocr-e2e", task: "ocr", supported_inputs: ["full_image"] }] },
    };
    mockCfg.buildArgs = () => ({
      ml_backend_id: "bk2",
      model_id: "ocr-e2e",
      task: "ocr",
      params: {},
    });
    const onChange = vi.fn();
    renderCard({ onChange });
    expect(screen.queryByText("识别")).toBeNull();
    expect(onChange).toHaveBeenLastCalledWith("s1", null);
  });

  it("优先使用上游类别，自定义类名须明确添加，移除或清空保留原有语义", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderCard({ onChange, parentClassOptions: ["truck"] });
    const input = await screen.findByRole("combobox", { name: /^父框类别/ });
    await user.type(input, "truck");
    await user.click(await screen.findByRole("option", { name: "truck" }));
    await user.type(input, "叉车");
    await user.click(await screen.findByRole("option", { name: "添加“叉车”" }));
    expect(onChange.mock.lastCall?.[1].parent_class_filter).toEqual(["truck", "叉车"]);
    await user.click(screen.getByRole("button", { name: "移除叉车" }));
    expect(onChange.mock.lastCall?.[1].parent_class_filter).toEqual(["truck"]);
    await user.click(screen.getByRole("button", { name: "清空" }));
    expect(onChange.mock.lastCall?.[1].parent_class_filter).toBeUndefined();
  });

  it("确认中文输入法、Escape 或移走焦点均不创建类名", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderCard({ onChange });
    const input = await screen.findByRole("combobox", { name: /^父框类别/ });
    await user.type(input, "叉车");
    await user.keyboard("{ArrowDown}");
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229, isComposing: true });
    fireEvent.compositionEnd(input, { data: "叉车" });
    expect(onChange.mock.lastCall?.[1].parent_class_filter).toBeUndefined();
    await user.keyboard("{Escape}");
    expect(input).toHaveFocus();
    await user.type(input, "货车");
    await user.tab();
    expect(onChange.mock.lastCall?.[1].parent_class_filter).toBeUndefined();
  });
});
