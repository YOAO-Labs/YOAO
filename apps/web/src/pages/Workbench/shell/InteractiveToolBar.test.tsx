import { useState, type ComponentProps } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { JsonSchemaObject } from "../components/SchemaForm";
import {
  filterInteractiveParamsSchema,
  mergeInteractiveParamPrefs,
  resolveInteractiveParamsValue,
} from "../state/interactiveParams";
import {
  makeInteractivePresetKey,
  type ActiveInteractivePreset,
  type ProjectInteractivePreset,
} from "../state/interactivePresets";
import { InteractiveToolBar } from "./InteractiveToolBar";

const RAW_PARAMS_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: {
    sam_variant: {
      type: "string",
      title: "SAM 变体",
      enum: ["base", "large"],
      default: "base",
    },
    score_threshold: {
      type: "number",
      title: "置信度阈值",
      minimum: 0,
      maximum: 1,
      default: 0.5,
    },
    simplify_tolerance: {
      type: "number",
      title: "轮廓简化容差",
      "x-platform-role": "simplifyTolerance",
      minimum: 0,
      maximum: 10,
      default: 1.5,
    },
    refine_holes: {
      type: "boolean",
      title: "保留孔洞",
      default: false,
    },
  },
};

function baseProps(
  overrides: Partial<ComponentProps<typeof InteractiveToolBar>> = {},
): ComponentProps<typeof InteractiveToolBar> {
  return {
    tool: "smart-point",
    backendName: "SAM Service",
    capability: {
      name: "SAM Service",
      version: "1.0.0",
      supported_prompts: ["point", "interactive_box", "exemplar"],
    },
    samPolarity: "positive",
    onSetSamPolarity: vi.fn(),
    isLoading: false,
    isError: false,
    ...overrides,
  };
}

async function openAdvancedSection() {
  fireEvent.click(screen.getByTestId("interactive-settings-trigger"));
  fireEvent.click(screen.getByRole("button", { name: "更多 AI 工具" }));
  const toggle = await screen.findByTestId("interactive-toolbar-advanced-toggle");
  fireEvent.click(toggle);
  return screen.getByTestId("interactive-toolbar-advanced");
}

describe("InteractiveToolBar custom schema parameters", () => {
  it("renders SchemaForm inside interactive-toolbar-advanced and emits onParamsChange edits", async () => {
    const user = userEvent.setup();
    const onParamsChange = vi.fn();
    const schema = filterInteractiveParamsSchema(RAW_PARAMS_SCHEMA, {
      omitScoreThreshold: false,
    });

    function Harness() {
      const [value, setValue] = useState<Record<string, unknown>>(
        resolveInteractiveParamsValue(schema, undefined),
      );
      return (
        <InteractiveToolBar
          {...baseProps({
            paramsSchema: schema,
            paramsValue: value,
            onParamsChange: (next) => {
              onParamsChange(next);
              setValue(next);
            },
          })}
        />
      );
    }

    render(<Harness />);
    const advanced = await openAdvancedSection();
    const paramsBox = within(advanced).getByTestId("interactive-toolbar-params");

    expect(within(paramsBox).getByTestId("schema-field-simplify_tolerance")).toBeVisible();
    expect(within(paramsBox).getByTestId("schema-field-refine_holes")).toBeVisible();
    expect(within(paramsBox).getByTestId("schema-field-score_threshold")).toBeVisible();
    expect(within(paramsBox).queryByTestId("schema-field-sam_variant")).toBeNull();

    const holeCheckbox = within(paramsBox).getByLabelText("保留孔洞");
    await user.click(holeCheckbox);
    expect(onParamsChange).toHaveBeenLastCalledWith({
      score_threshold: 0.5,
      simplify_tolerance: 1.5,
      refine_holes: true,
    });

    const simplifyNumeric = within(paramsBox).getByLabelText("轮廓简化容差数值");
    await user.clear(simplifyNumeric);
    await user.type(simplifyNumeric, "3");
    expect(onParamsChange).toHaveBeenLastCalledWith({
      score_threshold: 0.5,
      simplify_tolerance: 3,
      refine_holes: true,
    });
  });

  it("hides interactive-toolbar-params when schema has only variant fields or capabilityRecoveryOnly is true", async () => {
    const variantOnlySchema: JsonSchemaObject = {
      type: "object",
      properties: {
        sam_variant: { type: "string", enum: ["base", "large"], default: "base" },
      },
    };
    const { rerender } = render(
      <InteractiveToolBar
        {...baseProps({
          paramsSchema: variantOnlySchema,
          paramsValue: {},
          onParamsChange: vi.fn(),
        })}
      />,
    );

    const advanced = await openAdvancedSection();
    expect(within(advanced).queryByTestId("interactive-toolbar-params")).toBeNull();

    rerender(
      <InteractiveToolBar
        {...baseProps({
          capabilityRecoveryOnly: true,
          paramsSchema: filterInteractiveParamsSchema(RAW_PARAMS_SCHEMA, {
            omitScoreThreshold: false,
          }),
          paramsValue: { simplify_tolerance: 1.5 },
          onParamsChange: vi.fn(),
        })}
      />,
    );
    expect(screen.queryByTestId("interactive-toolbar-params")).toBeNull();
  });

  it("avoids duplicate score_threshold controls on exemplar tool when filtered with omitScoreThreshold", async () => {
    const exemplarSchema = filterInteractiveParamsSchema(RAW_PARAMS_SCHEMA, {
      omitScoreThreshold: true,
    });

    render(
      <InteractiveToolBar
        {...baseProps({
          tool: "exemplar",
          exemplarThreshold: 0.6,
          exemplarThresholdDefault: 0.5,
          onSetExemplarThreshold: vi.fn(),
          paramsSchema: exemplarSchema,
          paramsValue: resolveInteractiveParamsValue(exemplarSchema, undefined),
          onParamsChange: vi.fn(),
        })}
      />,
    );

    const advanced = await openAdvancedSection();
    const toolbar = screen.getByTestId("interactive-toolbar");
    expect(within(toolbar).getByTestId("exemplar-threshold")).toBeVisible();

    const paramsBox = within(advanced).getByTestId("interactive-toolbar-params");
    expect(within(paramsBox).getByTestId("schema-field-simplify_tolerance")).toBeVisible();
    expect(within(paramsBox).queryByTestId("schema-field-score_threshold")).toBeNull();
  });

  it("disables schema param inputs while inference or candidate confirmation is pending", async () => {
    const schema = filterInteractiveParamsSchema(RAW_PARAMS_SCHEMA, {
      omitScoreThreshold: false,
    });

    render(
      <InteractiveToolBar
        {...baseProps({
          isRunning: true,
          paramsSchema: schema,
          paramsValue: resolveInteractiveParamsValue(schema, undefined),
          onParamsChange: vi.fn(),
        })}
      />,
    );

    const advanced = await openAdvancedSection();
    const paramsBox = within(advanced).getByTestId("interactive-toolbar-params");
    expect(within(paramsBox).getByLabelText("保留孔洞")).toBeDisabled();
    expect(within(paramsBox).getByLabelText("轮廓简化容差数值")).toBeDisabled();
  });

  it("collapses capability warnings into a click-to-open icon beside the advanced header", async () => {
    const user = userEvent.setup();
    render(
      <InteractiveToolBar
        {...baseProps({
          capabilityWarnings: [
            {
              key: "geom-polygon",
              message: "模型输出多边形，但当前项目未启用对应工具。",
            },
            {
              key: "geom-mask",
              message: "模型输出掩码，但当前项目未启用对应工具。",
            },
          ],
        })}
      />,
    );

    fireEvent.click(screen.getByTestId("interactive-settings-trigger"));
    fireEvent.click(screen.getByRole("button", { name: "更多 AI 工具" }));
    const toolbar = await screen.findByTestId("interactive-toolbar");
    const trigger = within(toolbar).getByTestId("ai-tool-capability-warnings");
    expect(trigger).toHaveAccessibleName("查看 2 条模型能力提示");
    expect(screen.queryByText("模型输出多边形，但当前项目未启用对应工具。")).toBeNull();

    await user.click(trigger);

    const popover = await screen.findByTestId("ai-tool-capability-warnings-content");
    expect(popover).toHaveTextContent("模型输出多边形，但当前项目未启用对应工具。");
    expect(popover).toHaveTextContent("模型输出掩码，但当前项目未启用对应工具。");
    expect(screen.getByTestId("interactive-toolbar")).toBeVisible();
  });

  it("renders primary params in both quick capsule and expanded primary area, keeps advanced params in 模型与参数, and preserves values across cross-partition edits", async () => {
    const user = userEvent.setup();
    const onParamsChange = vi.fn();
    const hintedSchema: JsonSchemaObject = {
      type: "object",
      properties: {
        precision_mode: {
          type: "string",
          title: "精度模式",
          enum: ["fast", "accurate"],
          default: "fast",
          "x-ui-scope": ["point", "interactive_box"],
          "x-ui-placement": "primary",
          "x-ui-widget": "segmented",
        },
        refine_holes: {
          type: "boolean",
          title: "保留孔洞",
          default: false,
          "x-ui-scope": ["point"],
          "x-ui-placement": "primary",
          "x-ui-widget": "switch",
        },
        simplify_tolerance: {
          type: "number",
          title: "轮廓简化容差",
          minimum: 0,
          maximum: 10,
          default: 1.5,
          "x-ui-placement": "advanced",
        },
        text_only_param: {
          type: "number",
          title: "文本阈值",
          default: 0.3,
          "x-ui-scope": ["text"],
          "x-ui-placement": "primary",
        },
      },
    };

    function Harness() {
      const [saved, setSaved] = useState<Record<string, unknown>>({
        ...resolveInteractiveParamsValue(hintedSchema, undefined),
        text_only_param: 0.42,
      });
      return (
        <InteractiveToolBar
          {...baseProps({
            tool: "smart-point",
            paramsSchema: hintedSchema,
            paramsValue: saved,
            onParamsChange: (next, editedSchema) => {
              onParamsChange(next, editedSchema);
              setSaved((prev) =>
                mergeInteractiveParamPrefs(prev, editedSchema ?? hintedSchema, next),
              );
            },
          })}
        />
      );
    }

    render(<Harness />);

    fireEvent.click(screen.getByTestId("interactive-settings-trigger"));
    const quickDisclosure = screen.getByTestId("interactive-quick-disclosure");
    const quickPrimary = within(quickDisclosure).getByTestId("interactive-toolbar-primary-params");
    expect(within(quickPrimary).getByTestId("schema-field-precision_mode")).toBeVisible();
    expect(within(quickPrimary).getByTestId("schema-field-refine_holes")).toBeVisible();
    expect(within(quickPrimary).queryByTestId("schema-field-simplify_tolerance")).toBeNull();
    expect(within(quickPrimary).queryByTestId("schema-field-text_only_param")).toBeNull();

    await user.click(within(quickPrimary).getByRole("switch", { name: "保留孔洞" }));
    expect(onParamsChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        precision_mode: "fast",
        refine_holes: true,
        simplify_tolerance: 1.5,
        text_only_param: 0.42,
      }),
      expect.objectContaining({
        properties: expect.objectContaining({
          precision_mode: expect.anything(),
          refine_holes: expect.anything(),
        }),
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "更多 AI 工具" }));
    const toolbar = await screen.findByTestId("interactive-toolbar");
    const expandedPrimary = within(toolbar).getByTestId("interactive-toolbar-primary-params");
    expect(within(expandedPrimary).getByRole("switch", { name: "保留孔洞" })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    await user.click(within(expandedPrimary).getByRole("radio", { name: "accurate" }));
    expect(onParamsChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        precision_mode: "accurate",
        refine_holes: true,
        simplify_tolerance: 1.5,
        text_only_param: 0.42,
      }),
      expect.anything(),
    );

    fireEvent.click(within(toolbar).getByTestId("interactive-toolbar-advanced-toggle"));
    const advanced = within(toolbar).getByTestId("interactive-toolbar-advanced");
    const advancedParams = within(advanced).getByTestId("interactive-toolbar-params");
    expect(within(advancedParams).getByTestId("schema-field-simplify_tolerance")).toBeVisible();
    expect(within(advancedParams).queryByTestId("schema-field-precision_mode")).toBeNull();
    expect(within(advancedParams).queryByTestId("schema-field-refine_holes")).toBeNull();

    const simplifyNumeric = within(advancedParams).getByLabelText("轮廓简化容差数值");
    await user.clear(simplifyNumeric);
    await user.type(simplifyNumeric, "4");
    expect(onParamsChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        precision_mode: "accurate",
        refine_holes: true,
        simplify_tolerance: 4,
        text_only_param: 0.42,
      }),
      expect.objectContaining({
        properties: expect.objectContaining({
          simplify_tolerance: expect.anything(),
        }),
      }),
    );
  });

  it("updates partitioned fields when switching tools and avoids duplicate exemplar score_threshold even when marked primary", async () => {
    const scopedSchema: JsonSchemaObject = {
      type: "object",
      properties: {
        score_threshold: {
          type: "number",
          title: "置信度阈值",
          minimum: 0,
          maximum: 1,
          default: 0.5,
          "x-ui-placement": "primary",
        },
        point_only: {
          type: "boolean",
          title: "点专属开关",
          default: false,
          "x-ui-scope": ["point"],
          "x-ui-placement": "primary",
          "x-ui-widget": "switch",
        },
        box_only: {
          type: "string",
          title: "框专属模式",
          enum: ["tight", "loose"],
          default: "tight",
          "x-ui-scope": ["interactive_box"],
          "x-ui-placement": "primary",
          "x-ui-widget": "segmented",
        },
        exemplar_only: {
          type: "boolean",
          title: "示例去重",
          default: true,
          "x-ui-scope": ["exemplar"],
          "x-ui-placement": "primary",
          "x-ui-widget": "switch",
        },
        shared_advanced: {
          type: "number",
          title: "通用容差",
          minimum: 0,
          maximum: 10,
          default: 1.5,
        },
      },
    };

    const { rerender } = render(
      <InteractiveToolBar
        {...baseProps({
          tool: "smart-point",
          paramsSchema: scopedSchema,
          paramsValue: resolveInteractiveParamsValue(scopedSchema, undefined),
          onParamsChange: vi.fn(),
        })}
      />,
    );

    fireEvent.click(screen.getByTestId("interactive-settings-trigger"));
    fireEvent.click(screen.getByRole("button", { name: "更多 AI 工具" }));
    let toolbar = await screen.findByTestId("interactive-toolbar");
    let primaryParams = within(toolbar).getByTestId("interactive-toolbar-primary-params");
    expect(within(primaryParams).getByTestId("schema-field-point_only")).toBeVisible();
    expect(within(primaryParams).getByTestId("schema-field-score_threshold")).toBeVisible();
    expect(within(primaryParams).queryByTestId("schema-field-box_only")).toBeNull();
    expect(within(primaryParams).queryByTestId("schema-field-exemplar_only")).toBeNull();

    rerender(
      <InteractiveToolBar
        {...baseProps({
          tool: "smart-box",
          paramsSchema: scopedSchema,
          paramsValue: resolveInteractiveParamsValue(scopedSchema, undefined),
          onParamsChange: vi.fn(),
        })}
      />,
    );
    fireEvent.click(screen.getByTestId("interactive-settings-trigger"));
    fireEvent.click(screen.getByRole("button", { name: "更多 AI 工具" }));
    toolbar = await screen.findByTestId("interactive-toolbar");
    primaryParams = within(toolbar).getByTestId("interactive-toolbar-primary-params");
    expect(within(primaryParams).getByTestId("schema-field-box_only")).toBeVisible();
    expect(within(primaryParams).queryByTestId("schema-field-point_only")).toBeNull();
    expect(within(primaryParams).queryByTestId("schema-field-exemplar_only")).toBeNull();

    rerender(
      <InteractiveToolBar
        {...baseProps({
          tool: "exemplar",
          exemplarThreshold: 0.6,
          exemplarThresholdDefault: 0.5,
          onSetExemplarThreshold: vi.fn(),
          paramsSchema: scopedSchema,
          paramsValue: resolveInteractiveParamsValue(scopedSchema, undefined),
          onParamsChange: vi.fn(),
        })}
      />,
    );
    const advanced = await openAdvancedSection();
    toolbar = screen.getByTestId("interactive-toolbar");
    expect(within(toolbar).getAllByTestId("exemplar-threshold")).toHaveLength(1);
    primaryParams = within(toolbar).getByTestId("interactive-toolbar-primary-params");
    expect(within(primaryParams).getByTestId("schema-field-exemplar_only")).toBeVisible();
    expect(within(primaryParams).queryByTestId("schema-field-score_threshold")).toBeNull();
    expect(within(primaryParams).queryByTestId("schema-field-point_only")).toBeNull();
    expect(within(primaryParams).queryByTestId("schema-field-box_only")).toBeNull();

    const advancedParams = within(advanced).getByTestId("interactive-toolbar-params");
    expect(within(advancedParams).getByTestId("schema-field-shared_advanced")).toBeVisible();
    expect(within(advancedParams).queryByTestId("schema-field-score_threshold")).toBeNull();
  });

  it("keeps plugins without x-ui-* hints unchanged with no primary params block", async () => {
    const schema = filterInteractiveParamsSchema(RAW_PARAMS_SCHEMA, {
      omitScoreThreshold: false,
    });
    render(
      <InteractiveToolBar
        {...baseProps({
          paramsSchema: schema,
          paramsValue: resolveInteractiveParamsValue(schema, undefined),
          onParamsChange: vi.fn(),
        })}
      />,
    );

    const advanced = await openAdvancedSection();
    const toolbar = screen.getByTestId("interactive-toolbar");
    expect(within(toolbar).queryByTestId("interactive-toolbar-primary-params")).toBeNull();
    const paramsBox = within(advanced).getByTestId("interactive-toolbar-params");
    expect(within(paramsBox).getByTestId("schema-field-score_threshold")).toBeVisible();
    expect(within(paramsBox).getByTestId("schema-field-simplify_tolerance")).toBeVisible();
    expect(within(paramsBox).getByTestId("schema-field-refine_holes")).toBeVisible();
  });

  it("renders preset selector in quick capsule and expanded panel, triggers reset and exit, and falls back to host icon on plugin_svg load error", async () => {
    const user = userEvent.setup();
    const onSelectPreset = vi.fn();
    const onExitPreset = vi.fn();
    const onResetPresetParams = vi.fn();
    const svgUrl = `/api/v1/plugins/icons/${"c".repeat(64)}.svg`;
    const presetA: ProjectInteractivePreset = {
      key: makeInteractivePresetKey("backend-a", "sam3-box-polygon"),
      backendId: "backend-a",
      backendName: "SAM3 Service",
      toolId: "smart-box",
      mode: {
        id: "sam3-box-polygon",
        label: "框选分割",
        description: "拖框生成多边形候选",
        prompt_family: "interactive_box",
        model_id: "sam3-interactive-seg",
        default_params: { simplify_tolerance: 1.5 },
        default_output_geometry: "polygon",
        icon: { kind: "plugin_svg", path: "box.svg", icon_url: svgUrl },
        suggested_hotkey: "Alt+P",
      },
    };
    const presetB: ProjectInteractivePreset = {
      key: makeInteractivePresetKey("backend-b", "sam3-point-mask"),
      backendId: "backend-b",
      backendName: "SAM3 Backup",
      toolId: "smart-point",
      mode: {
        id: "sam3-point-mask",
        label: "点选掩码",
        description: "点选生成原生掩码",
        prompt_family: "point",
        model_id: "sam3-interactive-seg",
        default_params: {},
        default_output_geometry: "mask",
        icon: { kind: "host", id: "smart-point" },
        suggested_hotkey: null,
      },
    };
    const activePreset: ActiveInteractivePreset = {
      projectId: "proj-1",
      ...presetA,
      tempParams: { simplify_tolerance: 3.0 },
    };

    render(
      <InteractiveToolBar
        {...baseProps({
          tool: "smart-box",
          presets: [presetA, presetB],
          activePreset,
          hasPresetTempEdits: true,
          presetHotkeys: { [presetA.key]: "Alt+P" },
          onSelectPreset,
          onExitPreset,
          onResetPresetParams,
        })}
      />,
    );

    const trigger = screen.getByTestId("interactive-settings-trigger");
    expect(within(trigger).getByTestId("interactive-summary-preset")).toHaveTextContent("框选分割");
    const summaryProbe = trigger.querySelector("[data-preset-icon-probe]") as HTMLImageElement;
    expect(summaryProbe).not.toBeNull();
    fireEvent.error(summaryProbe);
    expect(trigger.querySelector('[data-tool-icon="smart-box"]')).not.toBeNull();

    fireEvent.click(trigger);
    const quick = screen.getByTestId("interactive-quick-disclosure");
    const quickSelect = within(quick).getByTestId("interactive-preset-select");
    expect(quickSelect).toHaveValue(presetA.key);
    await user.click(within(quick).getByTestId("interactive-preset-reset"));
    expect(onResetPresetParams).toHaveBeenCalledTimes(1);
    await user.click(within(quick).getByTestId("interactive-preset-exit"));
    expect(onExitPreset).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "更多 AI 工具" }));
    const toolbar = await screen.findByTestId("interactive-toolbar");
    expect(toolbar).toHaveTextContent("框选分割");
    expect(toolbar).toHaveTextContent("预设 · 已微调");
    expect(toolbar).toHaveTextContent("Alt+P");
    const panelSelect = within(toolbar).getByTestId("interactive-preset-select");
    await user.selectOptions(panelSelect, presetB.key);
    expect(onSelectPreset).toHaveBeenCalledWith("backend-b", "sam3-point-mask");
  });
});
