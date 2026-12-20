import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { SchemaForm, deriveDefaults, missingRequiredFields, type JsonSchemaObject } from "./index";

describe("SchemaForm defaults, required checks, and defaultless controls", () => {
  it("seeds false for required defaultless booleans and accepts falsy values (0, false)", () => {
    const schema: JsonSchemaObject = {
      type: "object",
      properties: {
        strict_mode: { type: "boolean", title: "严格模式" },
        optional_flag: { type: "boolean", title: "可选开关" },
        frame_base: { type: "integer", title: "帧基准" },
      },
      required: ["strict_mode", "frame_base"],
    };

    const defaults = deriveDefaults(schema);
    expect(defaults).toEqual({ strict_mode: false });
    expect(missingRequiredFields(schema, defaults)).toEqual(["frame_base"]);
    expect(missingRequiredFields(schema, { strict_mode: false, frame_base: 0 })).toEqual([]);
  });

  it("renders defaultless string and integer enums blank and fires onChange when selecting enum[0]", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const schema: JsonSchemaObject = {
      type: "object",
      properties: {
        mode: { type: "string", title: "模式", enum: ["fast", "full"] },
        base: { type: "integer", title: "帧号基准", enum: [0, 1] },
      },
    };

    function Harness() {
      const [value, setValue] = useState<Record<string, unknown>>({});
      return (
        <SchemaForm
          schema={schema}
          value={value}
          onChange={(next) => {
            onChange(next);
            setValue(next);
          }}
        />
      );
    }

    render(<Harness />);

    const modeSelect = screen.getByLabelText("模式");
    const baseSelect = screen.getByLabelText("帧号基准");
    expect(modeSelect).toHaveValue("");
    expect(baseSelect).toHaveValue("");

    await user.selectOptions(modeSelect, "fast");
    await user.selectOptions(baseSelect, "0");

    expect(onChange).toHaveBeenNthCalledWith(1, { mode: "fast" });
    expect(onChange).toHaveBeenNthCalledWith(2, { mode: "fast", base: 0 });
    expect(modeSelect).toHaveValue("fast");
    expect(baseSelect).toHaveValue("0");
  });

  it("uses number input for defaultless bounded numbers and range input when default exists", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const schema: JsonSchemaObject = {
      type: "object",
      properties: {
        quality: { type: "integer", title: "质量", minimum: 1, maximum: 100 },
        threshold: { type: "number", title: "阈值", minimum: 0, maximum: 1, default: 0.5 },
      },
      required: ["quality"],
    };

    function Harness() {
      const [value, setValue] = useState<Record<string, unknown>>(deriveDefaults(schema));
      return (
        <SchemaForm
          schema={schema}
          value={value}
          onChange={(next) => {
            onChange(next);
            setValue(next);
          }}
        />
      );
    }

    render(<Harness />);

    const qualityInput = screen.getByLabelText("质量");
    const thresholdInput = screen.getByLabelText("阈值");
    expect(qualityInput).toHaveAttribute("type", "number");
    expect(qualityInput).toHaveValue(null);
    expect(thresholdInput).toHaveAttribute("type", "range");
    expect(thresholdInput).toHaveValue("0.5");

    await user.type(qualityInput, "1");
    expect(onChange).toHaveBeenLastCalledWith({ threshold: 0.5, quality: 1 });
    expect(qualityInput).toHaveAttribute("type", "number");
    expect(qualityInput).toHaveValue(1);
  });

  it("pairs bounded range sliders with numeric input, syncs bidirectionally, and clamps out-of-range values on blur", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const schema: JsonSchemaObject = {
      type: "object",
      properties: {
        confidence: {
          type: "number",
          title: "置信度",
          minimum: 0,
          maximum: 1,
          default: 0.5,
        },
        max_det: {
          type: "integer",
          title: "最大检出数",
          minimum: 1,
          maximum: 500,
          default: 100,
        },
      },
    };

    function Harness() {
      const [value, setValue] = useState<Record<string, unknown>>(deriveDefaults(schema));
      return (
        <SchemaForm
          schema={schema}
          value={value}
          columns={2}
          onChange={(next) => {
            onChange(next);
            setValue(next);
          }}
        />
      );
    }

    render(<Harness />);

    expect(screen.getByTestId("schema-form")).toHaveAttribute("data-columns", "2");

    const slider = screen.getByLabelText("置信度");
    const numeric = screen.getByLabelText("置信度数值");
    expect(slider).toHaveAttribute("type", "range");
    expect(numeric).toHaveAttribute("type", "number");
    expect(numeric).toHaveValue(0.5);

    await user.clear(numeric);
    await user.type(numeric, "0.25");
    expect(slider).toHaveValue("0.25");
    expect(onChange).toHaveBeenLastCalledWith({ confidence: 0.25, max_det: 100 });

    await user.clear(numeric);
    await user.type(numeric, "1.8");
    await user.tab();
    expect(numeric).toHaveValue(1);
    expect(slider).toHaveValue("1");
    expect(onChange).toHaveBeenLastCalledWith({ confidence: 1, max_det: 100 });

    const maxDetNumeric = screen.getByLabelText("最大检出数数值");
    await user.clear(maxDetNumeric);
    await user.type(maxDetNumeric, "0");
    await user.keyboard("{Enter}");
    expect(maxDetNumeric).toHaveValue(1);
    expect(onChange).toHaveBeenLastCalledWith({ confidence: 1, max_det: 1 });
  });

  it("resolves columns='auto' to 3 columns for 3 non-enum numeric fields and 2 otherwise", () => {
    const threeNumerics: JsonSchemaObject = {
      type: "object",
      properties: {
        confidence: { type: "number", title: "置信度", minimum: 0, maximum: 1, default: 0.5 },
        iou: { type: "number", title: "IoU", minimum: 0, maximum: 1, default: 0.45 },
        max_det: { type: "integer", title: "最大检出数", minimum: 1, maximum: 500, default: 100 },
      },
    };
    const twoNumerics: JsonSchemaObject = {
      type: "object",
      properties: {
        confidence: { type: "number", title: "置信度", minimum: 0, maximum: 1, default: 0.5 },
        iou: { type: "number", title: "IoU", minimum: 0, maximum: 1, default: 0.45 },
      },
    };
    const mixedThree: JsonSchemaObject = {
      type: "object",
      properties: {
        confidence: { type: "number", title: "置信度", minimum: 0, maximum: 1, default: 0.5 },
        iou: { type: "number", title: "IoU", minimum: 0, maximum: 1, default: 0.45 },
        device: { type: "string", title: "设备", enum: ["gpu", "cpu"], default: "gpu" },
      },
    };

    const { rerender } = render(
      <SchemaForm
        schema={threeNumerics}
        value={deriveDefaults(threeNumerics)}
        columns="auto"
        onChange={() => {}}
      />,
    );
    expect(screen.getByTestId("schema-form")).toHaveAttribute("data-columns", "3");
    expect(screen.getByLabelText("置信度数值")).toHaveClass("w-18");

    rerender(
      <SchemaForm
        schema={twoNumerics}
        value={deriveDefaults(twoNumerics)}
        columns="auto"
        onChange={() => {}}
      />,
    );
    expect(screen.getByTestId("schema-form")).toHaveAttribute("data-columns", "2");
    expect(screen.getByLabelText("置信度数值")).toHaveClass("w-20");

    rerender(
      <SchemaForm
        schema={mixedThree}
        value={deriveDefaults(mixedThree)}
        columns="auto"
        onChange={() => {}}
      />,
    );
    expect(screen.getByTestId("schema-form")).toHaveAttribute("data-columns", "2");
  });

  it("hides inline descriptions and renders InfoHint triggers in descriptionMode='hint'", async () => {
    const user = userEvent.setup();
    const schema: JsonSchemaObject = {
      type: "object",
      properties: {
        confidence: {
          type: "number",
          title: "置信度阈值",
          description: "低于该分数的预测框将被丢弃，调低可提高召回率但可能引入误检。",
          minimum: 0,
          maximum: 1,
          default: 0.25,
        },
        strict_mode: {
          type: "boolean",
          title: "严格模式",
          description: "仅保留高置信度结果。",
          default: false,
        },
      },
    };

    render(
      <SchemaForm
        schema={schema}
        value={deriveDefaults(schema)}
        columns="auto"
        descriptionMode="hint"
        onChange={() => {}}
      />,
    );

    const confField = screen.getByTestId("schema-field-confidence");
    const boolField = screen.getByTestId("schema-field-strict_mode");
    expect(confField.querySelector("span[id$='-desc']")).toBeNull();
    expect(boolField.querySelector("span[id$='-desc']")).toBeNull();
    expect(
      screen.queryByText("低于该分数的预测框将被丢弃，调低可提高召回率但可能引入误检。"),
    ).not.toBeVisible();
    expect(screen.queryByText("仅保留高置信度结果。")).not.toBeVisible();

    expect(screen.getByLabelText("置信度阈值")).not.toHaveAttribute("aria-describedby");
    expect(screen.getByLabelText("置信度阈值数值")).not.toHaveAttribute("aria-describedby");
    expect(screen.getByLabelText("严格模式")).not.toHaveAttribute("aria-describedby");

    const confHintTrigger = screen.getByRole("button", { name: "置信度阈值说明" });
    await user.click(confHintTrigger);
    expect(
      await screen.findByText("低于该分数的预测框将被丢弃，调低可提高召回率但可能引入误检。"),
    ).toBeVisible();

    const boolHintTrigger = screen.getByRole("button", { name: "严格模式说明" });
    await user.click(boolHintTrigger);
    expect(await screen.findByText("仅保留高置信度结果。")).toBeVisible();
  });
});
