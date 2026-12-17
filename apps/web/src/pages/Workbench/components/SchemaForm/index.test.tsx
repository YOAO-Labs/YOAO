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
});
