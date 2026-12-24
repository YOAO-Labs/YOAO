import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttributeField } from "@/api/projects";
import { CapabilityWarningsPopover } from "./CapabilityWarningsPopover";

afterEach(() => {
  cleanup();
});

describe("CapabilityWarningsPopover", () => {
  it("renders nothing when there are no warnings", () => {
    const { container } = render(<CapabilityWarningsPopover warnings={[]} testId="cap-warnings" />);
    expect(container).toBeEmptyDOMElement();
  });

  it("hides warning text behind an icon trigger and reveals details + fill action on click", async () => {
    const user = userEvent.setup();
    const onFillAttribute = vi.fn();
    const fillable: AttributeField = {
      key: "text",
      label: "识别文本",
      type: "text",
      required: false,
    };

    render(
      <CapabilityWarningsPopover
        testId="cap-warnings"
        onFillAttribute={onFillAttribute}
        warnings={[
          {
            key: "geom-polygon",
            message: "模型输出多边形，但当前项目未启用对应工具。",
          },
          {
            key: "attr-text",
            message: "模型输出文本属性，缺少对应字段。",
            fillable,
          },
        ]}
      />,
    );

    const trigger = screen.getByTestId("cap-warnings");
    expect(trigger).toHaveAccessibleName("查看 2 条模型能力提示");
    expect(screen.queryByText("模型输出多边形，但当前项目未启用对应工具。")).toBeNull();

    await user.click(trigger);

    const content = await screen.findByTestId("cap-warnings-content");
    expect(content).toHaveTextContent("模型能力提示（2）");
    expect(content).toHaveTextContent("模型输出多边形，但当前项目未启用对应工具。");
    expect(content).toHaveTextContent("模型输出文本属性，缺少对应字段。");

    await user.click(screen.getByRole("button", { name: "一键补全" }));
    expect(onFillAttribute).toHaveBeenCalledWith(fillable);
  });
});
