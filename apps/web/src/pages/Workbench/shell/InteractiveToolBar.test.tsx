import { useState, type ComponentProps } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { JsonSchemaObject } from "../components/SchemaForm";
import {
  filterInteractiveParamsSchema,
  resolveInteractiveParamsValue,
} from "../state/interactiveParams";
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
});
