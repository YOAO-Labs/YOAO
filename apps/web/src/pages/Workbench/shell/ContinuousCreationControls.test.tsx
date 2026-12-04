import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { TaskQueuePanel } from "./TaskQueuePanel";

type ContinuousCreation = NonNullable<ComponentProps<typeof TaskQueuePanel>["continuousCreation"]>;

function makeProps(overrides: Partial<ContinuousCreation> = {}): ContinuousCreation {
  return {
    enabled: false,
    toolUnitId: "bbox",
    units: [
      { id: "bbox", label: "矩形框", classes: ["车辆", "行人"] },
      { id: "region", label: "多边形", classes: ["车辆", "道路"] },
    ],
    activeClass: "车辆",
    onEnabledChange: vi.fn(),
    onSelectUnit: vi.fn(),
    onPickClass: vi.fn(),
    ...overrides,
  };
}

function palette(continuousCreation: ContinuousCreation) {
  const unit = continuousCreation.units.find(({ id }) => id === continuousCreation.toolUnitId)!;
  return (
    <TaskQueuePanel
      open
      floatingSection="palette"
      classes={unit.classes}
      toolLabel={unit.label}
      toolIcon={unit.id === "bbox" ? "rect" : "polygon"}
      activeClass={continuousCreation.activeClass}
      tasks={[]}
      taskId={undefined}
      taskIdx={0}
      hasNextPage={false}
      isFetchingNextPage={false}
      onFetchNextPage={vi.fn()}
      onSelectTask={vi.fn()}
      selectedBatchId={null}
      width={240}
      onResize={vi.fn()}
      continuousCreation={continuousCreation}
    />
  );
}

describe("ContinuousCreationControls", () => {
  it("非矩形框工具也可从类别面板开启连续创建", async () => {
    const props = makeProps({ toolUnitId: "region" });
    render(palette(props));
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    const toggle = screen.getByRole("switch", { name: "连续创建" });
    expect(toggle).not.toBeChecked();
    expect(screen.getByText("车辆")).toBeInTheDocument();
    await userEvent.setup().click(screen.getByText("车辆"));
    expect(props.onPickClass).not.toHaveBeenCalled();
    await userEvent.setup().click(toggle);
    expect(props.onEnabledChange).toHaveBeenCalledTimes(1);
    expect(props.onEnabledChange).toHaveBeenCalledWith(true);
    expect(props.onPickClass).not.toHaveBeenCalled();
  });

  it("聚焦连续创建时 Enter 请求一次切换，等待所有者回传新值", async () => {
    const props = makeProps();
    const user = userEvent.setup();
    const { rerender } = render(palette(props));
    const toggle = screen.getByRole("switch", { name: "连续创建" });
    toggle.focus();
    await user.keyboard("{Enter}");
    expect(props.onEnabledChange).toHaveBeenCalledTimes(1);
    expect(props.onEnabledChange).toHaveBeenCalledWith(true);
    expect(toggle).not.toBeChecked();
    rerender(palette({ ...props, enabled: true }));
    expect(toggle).toBeChecked();
    await user.keyboard(" ");
    expect(props.onEnabledChange).toHaveBeenCalledTimes(2);
    expect(props.onEnabledChange).toHaveBeenLastCalledWith(false);
  });

  it("工具单元选择与类别选择分开回调，同名类别保持单位边界", async () => {
    const user = userEvent.setup();
    const props = makeProps({ enabled: true });
    const { rerender } = render(palette(props));
    await user.selectOptions(screen.getByRole("combobox", { name: "创建工具单元" }), "region");
    expect(props.onSelectUnit).toHaveBeenCalledTimes(1);
    expect(props.onSelectUnit).toHaveBeenCalledWith("region");
    expect(props.onPickClass).not.toHaveBeenCalled();

    rerender(palette({ ...props, toolUnitId: "region" }));
    expect(screen.queryByRole("button", { name: "行人" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "道路" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "车辆" }));
    expect(props.onPickClass).toHaveBeenCalledTimes(1);
    expect(props.onPickClass).toHaveBeenCalledWith("车辆");
  });

  it("类别使用原生按钮，键盘可选且报告当前类别", async () => {
    const props = makeProps({ enabled: true });
    render(palette(props));
    const current = screen.getByRole("button", { name: "车辆" });
    expect(current).toHaveAttribute("aria-pressed", "true");
    const next = screen.getByRole("button", { name: "行人" });
    next.focus();
    await userEvent.setup().keyboard("{Enter}");
    expect(props.onPickClass).toHaveBeenCalledTimes(1);
    expect(props.onPickClass).toHaveBeenCalledWith("行人");
  });

  it("只读状态禁用模式、工具和类别入口", async () => {
    const props = makeProps({ enabled: true, readOnly: true });
    render(palette(props));
    expect(screen.getByRole("switch")).toBeDisabled();
    expect(screen.getByRole("combobox")).toBeDisabled();
    const cls = screen.getByRole("button", { name: "车辆" });
    expect(cls).toBeDisabled();
    await userEvent.setup().click(cls);
    expect(props.onEnabledChange).not.toHaveBeenCalled();
    expect(props.onSelectUnit).not.toHaveBeenCalled();
    expect(props.onPickClass).not.toHaveBeenCalled();
  });

  it("切换单位后不残留上个单位的搜索条件", async () => {
    const user = userEvent.setup();
    const props = makeProps({
      enabled: true,
      units: [
        { id: "bbox", label: "矩形框", classes: Array.from({ length: 10 }, (_, i) => `类别 ${i}`) },
        { id: "region", label: "多边形", classes: ["道路"] },
      ],
    });
    const { rerender } = render(palette(props));
    await user.type(screen.getByRole("textbox", { name: "搜索创建类别" }), "类别 9");
    expect(screen.getAllByRole("button")).toHaveLength(1);
    rerender(palette({ ...props, toolUnitId: "region" }));
    expect(screen.getByRole("button", { name: "道路" })).toBeInTheDocument();
  });
});
