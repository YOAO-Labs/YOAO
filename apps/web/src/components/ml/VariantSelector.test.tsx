import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { VariantSelector } from "./VariantSelector";

describe("VariantSelector", () => {
  it("renders rich supported_variants metadata when available", () => {
    const onChange = vi.fn();
    render(
      <VariantSelector
        schema={{
          type: "object",
          properties: {
            sam_variant: {
              type: "string",
              enum: ["tiny", "small"],
              default: "tiny",
              title: "SAM 2 变体",
            },
          },
        }}
        supportedVariants={[
          {
            key: "sam_variant",
            title: "SAM 2",
            variants: [
              { value: "tiny", label: "SAM Tiny", vram_gb: 1.5, tier: "fast" },
              {
                value: "small",
                label: "SAM Small",
                vram_gb: 2.5,
                tier: "balanced",
                recommended: true,
                note: "推荐默认档",
              },
            ],
          },
        ]}
        value={{ sam_variant: "small" }}
        onChange={onChange}
      />,
    );

    expect(screen.getByTestId("ai-variant-selector")).toBeInTheDocument();
    expect(screen.getByText("显存约 2.5GB")).toBeInTheDocument();
    expect(screen.getByText("均衡")).toBeInTheDocument();
    expect(screen.queryByText("推荐")).not.toBeInTheDocument();
    expect(screen.queryByText("推荐默认档")).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId("ai-variant-sam_variant"), {
      target: { value: "tiny" },
    });
    expect(onChange).toHaveBeenCalledWith({ sam_variant: "tiny" });
  });

  it("falls back to params enum when rich metadata is absent", () => {
    render(
      <VariantSelector
        schema={{
          type: "object",
          properties: {
            dino_variant: {
              type: "string",
              enum: ["T", "B"],
              default: "T",
              title: "DINO 变体",
            },
          },
        }}
        value={{}}
        onChange={() => {}}
      />,
    );

    const select = screen.getByTestId("ai-variant-dino_variant") as HTMLSelectElement;
    expect(select.value).toBe("T");
    expect(screen.getByRole("option", { name: "B" })).toBeInTheDocument();
  });

  it("falls back to x-platform-role=modelVariant enum when rich metadata is absent", () => {
    render(
      <VariantSelector
        schema={{
          type: "object",
          properties: {
            encoder_profile: {
              type: "string",
              enum: ["sam3.1"],
              default: "sam3.1",
              "x-platform-role": "modelVariant",
            },
          },
        }}
        value={{}}
        onChange={() => {}}
      />,
    );

    const select = screen.getByTestId("ai-variant-encoder_profile") as HTMLSelectElement;
    expect(select.value).toBe("sam3.1");
  });

  it("renders nothing when no variant axis is declared", () => {
    const { container } = render(
      <VariantSelector
        schema={{
          type: "object",
          properties: {
            score_threshold: { type: "number", default: 0.5 },
          },
        }}
        supportedVariants={[]}
        value={{}}
        onChange={() => {}}
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  it("renders arbitrary axis_keys from supportedVariants (yolo series/size)", () => {
    render(
      <VariantSelector
        supportedVariants={[
          {
            key: "series",
            title: "版本系列",
            variants: [
              { value: "yolov8", label: "YOLOv8" },
              { value: "yolo11", label: "YOLO11", recommended: true },
            ],
          },
          {
            key: "size",
            title: "尺寸",
            variants: [
              { value: "n", label: "nano" },
              { value: "s", label: "small", recommended: true },
            ],
          },
        ]}
        defaults={{ series: "yolo11", size: "s" }}
        value={{}}
        onChange={() => {}}
      />,
    );

    expect(screen.getByTestId("ai-variant-series")).toBeInTheDocument();
    expect(screen.getByTestId("ai-variant-size")).toBeInTheDocument();
    const series = screen.getByTestId("ai-variant-series") as HTMLSelectElement;
    const size = screen.getByTestId("ai-variant-size") as HTMLSelectElement;
    expect(series.value).toBe("yolo11");
    expect(size.value).toBe("s");
  });

  it("renders single-option axis for sam3 model_variant", () => {
    render(
      <VariantSelector
        supportedVariants={[
          {
            key: "model_variant",
            title: "模型版本",
            variants: [{ value: "sam3.1", label: "SAM 3.1", recommended: true }],
          },
        ]}
        defaults={{ model_variant: "sam3.1" }}
        value={{}}
        onChange={() => {}}
      />,
    );

    const select = screen.getByTestId("ai-variant-model_variant") as HTMLSelectElement;
    expect(select.value).toBe("sam3.1");
    expect(select.options.length).toBe(1);
  });

  it("filters second axis options by variantCombinations (yolo non-cartesian)", () => {
    render(
      <VariantSelector
        supportedVariants={[
          {
            key: "series",
            variants: [{ value: "yolov8" }, { value: "yolov9" }],
          },
          {
            key: "size",
            variants: [
              { value: "n" },
              { value: "s" },
              { value: "m" },
              { value: "c" },
              { value: "e" },
              { value: "x" },
            ],
          },
        ]}
        variantCombinations={[
          ["yolov8", "n"],
          ["yolov8", "s"],
          ["yolov8", "m"],
          ["yolov8", "x"],
          ["yolov9", "s"],
          ["yolov9", "m"],
          ["yolov9", "c"],
          ["yolov9", "e"],
        ]}
        value={{ series: "yolov9" }}
        onChange={() => {}}
      />,
    );

    const sizeSelect = screen.getByTestId("ai-variant-size") as HTMLSelectElement;
    const sizeValues = Array.from(sizeSelect.options).map((opt) => opt.value);
    expect(sizeValues).toEqual(["s", "m", "c", "e"]);
    expect(sizeValues).not.toContain("n");
    expect(sizeValues).not.toContain("x");
  });

  it("clears downstream axis when series change makes current size illegal", () => {
    const onChange = vi.fn();
    render(
      <VariantSelector
        supportedVariants={[
          { key: "series", variants: [{ value: "yolov8" }, { value: "yolov9" }] },
          { key: "size", variants: [{ value: "n" }, { value: "c" }] },
        ]}
        variantCombinations={[
          ["yolov8", "n"],
          ["yolov9", "c"],
        ]}
        value={{ series: "yolov8", size: "n" }}
        onChange={onChange}
      />,
    );

    fireEvent.change(screen.getByTestId("ai-variant-series"), {
      target: { value: "yolov9" },
    });
    const lastCall = onChange.mock.calls[onChange.mock.calls.length - 1][0];
    expect(lastCall.series).toBe("yolov9");
    expect(lastCall.size).toBeUndefined();
  });

  it("uses defaults over schema.default for initial value", () => {
    render(
      <VariantSelector
        schema={{
          type: "object",
          properties: {
            sam_variant: {
              type: "string",
              enum: ["tiny", "large"],
              default: "tiny",
            },
          },
        }}
        supportedVariants={[
          {
            key: "sam_variant",
            variants: [{ value: "tiny" }, { value: "large" }],
          },
        ]}
        defaults={{ sam_variant: "large" }}
        value={{}}
        onChange={() => {}}
      />,
    );

    const select = screen.getByTestId("ai-variant-sam_variant") as HTMLSelectElement;
    expect(select.value).toBe("large");
  });

  it("keeps native select option labels concise without embedding metadata text", () => {
    render(
      <VariantSelector
        supportedVariants={[
          {
            key: "size",
            title: "尺寸",
            variants: [
              {
                value: "s",
                label: "Small",
                vram_gb: 2.5,
                tier: "balanced",
                recommended: true,
              },
            ],
          },
        ]}
        value={{ size: "s" }}
        onChange={() => {}}
      />,
    );

    const option = screen.getByRole("option", { name: "Small" });
    expect(option).toHaveTextContent("Small");
    expect(option.textContent).not.toContain("2.5GB");
    expect(option.textContent).not.toContain("推荐");
    expect(screen.getByText("显存约 2.5GB")).toBeInTheDocument();
  });

  it("renders horizontal radio cards in cards presentation when options <= 5 and supports selection", () => {
    const onChange = vi.fn();
    render(
      <VariantSelector
        presentation="cards"
        supportedVariants={[
          {
            key: "size",
            title: "尺寸",
            variants: [
              { value: "n", label: "Nano", vram_gb: 1.2, tier: "fast", note: "极速轻量" },
              {
                value: "s",
                label: "Small",
                vram_gb: 2.4,
                tier: "balanced",
                recommended: true,
                note: "日常均衡",
              },
              { value: "l", label: "Large", vram_gb: 6.0, tier: "accurate" },
            ],
          },
        ]}
        value={{ size: "s" }}
        onChange={onChange}
      />,
    );

    expect(screen.getByRole("radiogroup", { name: "尺寸" })).toBeInTheDocument();
    expect(screen.getByText("显存约 1.2GB")).toBeInTheDocument();
    expect(screen.queryByText("推荐")).not.toBeInTheDocument();
    expect(screen.queryByText("极速轻量")).not.toBeInTheDocument();
    expect(screen.queryByText("日常均衡")).not.toBeInTheDocument();

    const largeCard = screen.getByTestId("ai-variant-size-option-l");
    fireEvent.click(largeCard);
    expect(onChange).toHaveBeenCalledWith({ size: "l" });
  });

  it("renders segmented pills in cards presentation for 6–8 short-label options", () => {
    const onChange = vi.fn();
    render(
      <VariantSelector
        presentation="cards"
        supportedVariants={[
          {
            key: "series",
            title: "版本系列",
            variants: [
              { value: "v5", label: "YOLOv5" },
              { value: "v8", label: "YOLOv8" },
              { value: "v9", label: "YOLOv9" },
              { value: "v10", label: "YOLOv10" },
              { value: "v11", label: "YOLO11", vram_gb: 2.4, tier: "balanced", recommended: true },
              { value: "v12", label: "YOLO12" },
            ],
          },
        ]}
        value={{ series: "v11" }}
        onChange={onChange}
      />,
    );

    expect(screen.getByRole("radiogroup", { name: "版本系列" })).toBeInTheDocument();
    expect(screen.getAllByRole("radio")).toHaveLength(6);
    expect(screen.getByText("显存约 2.4GB")).toBeInTheDocument();
    expect(screen.getByText("均衡")).toBeInTheDocument();
    expect(screen.queryByText("推荐")).not.toBeInTheDocument();

    const v12Pill = screen.getByRole("radio", { name: "YOLO12" });
    fireEvent.click(v12Pill);
    expect(onChange).toHaveBeenCalledWith({ series: "v12" });
  });

  it("falls back to max-w-xs NativeSelect in cards presentation for >8 options or long labels", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <VariantSelector
        presentation="cards"
        supportedVariants={[
          {
            key: "series",
            title: "版本系列",
            variants: Array.from({ length: 9 }, (_, i) => ({
              value: `v${i + 1}`,
              label: `V${i + 1}`,
            })),
          },
        ]}
        value={{ series: "v3" }}
        onChange={onChange}
      />,
    );

    expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
    let select = screen.getByTestId("ai-variant-series") as HTMLSelectElement;
    expect(select.tagName).toBe("SELECT");
    expect(select.parentElement).toHaveClass("max-w-xs");
    expect(select.value).toBe("v3");
    fireEvent.change(select, { target: { value: "v7" } });
    expect(onChange).toHaveBeenCalledWith({ series: "v7" });

    rerender(
      <VariantSelector
        presentation="cards"
        supportedVariants={[
          {
            key: "series",
            title: "版本系列",
            variants: [
              { value: "a", label: "Short" },
              { value: "b", label: "Short B" },
              { value: "c", label: "Short C" },
              { value: "d", label: "Short D" },
              { value: "e", label: "Short E" },
              { value: "long", label: "Very Long Variant Name Exceeding Limit" },
            ],
          },
        ]}
        value={{ series: "a" }}
        onChange={onChange}
      />,
    );

    expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
    select = screen.getByTestId("ai-variant-series") as HTMLSelectElement;
    expect(select.tagName).toBe("SELECT");
    expect(select.parentElement).toHaveClass("max-w-xs");
  });
});
