import { useState } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ShellPopover } from "@/components/shell/ShellPopover";
import { FilterCombobox, type FilterComboboxOption } from "./FilterCombobox";
import { DeferredFilterCombobox } from "./DeferredFilterCombobox";

const TYPE_OPTIONS: FilterComboboxOption[] = [
  { value: "all", label: "全部类型" },
  { value: "task", label: "任务" },
  { value: "batch", label: "批次" },
  { value: "bug_report", label: "反馈" },
  { value: "feedback", label: "问题" },
  { value: "annotation_comment", label: "标注评论" },
  { value: "async_job", label: "后台任务" },
  { value: "export", label: "导出" },
];

describe("FilterCombobox", () => {
  it("supports single selection, typing search, and inline clear back to emptyValue", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    function Harness() {
      const [val, setVal] = useState<string | null>("all");
      return (
        <FilterCombobox
          label="类型"
          options={TYPE_OPTIONS}
          value={val}
          emptyValue="all"
          onValueChange={(next) => {
            onValueChange(next);
            setVal(next);
          }}
        />
      );
    }

    const { container } = render(<Harness />);
    const input = screen.getByRole("combobox", { name: "类型" });
    expect(input).toHaveAttribute("placeholder", "选择类型");
    expect(input).toHaveValue("");
    const shell = container.querySelector<HTMLElement>("[data-filter-combobox]");
    expect(shell).not.toBeNull();
    expect(within(shell!).queryByText("类型")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "清空类型" })).not.toBeInTheDocument();

    await user.click(input);
    await user.type(input, "标注");
    await user.click(await screen.findByRole("option", { name: "标注评论" }));
    expect(onValueChange).toHaveBeenLastCalledWith("annotation_comment");
    expect(input).toHaveValue("标注评论");

    await user.click(screen.getByRole("button", { name: "展开类型" }));
    expect(await screen.findByRole("option", { name: "导出" })).toBeInTheDocument();

    await user.clear(input);
    await user.type(input, "不存在");
    await user.keyboard("{Escape}");
    expect(onValueChange).toHaveBeenLastCalledWith("annotation_comment");
    expect(input).toHaveValue("标注评论");

    const clearBtn = screen.getByRole("button", { name: "清空类型" });
    await user.click(clearBtn);
    expect(onValueChange).toHaveBeenLastCalledWith("all");
    expect(input).toHaveValue("");
  });

  it("supports multiple selection and clear all", async () => {
    const user = userEvent.setup();
    function Harness() {
      const [values, setValues] = useState<string[]>([]);
      return (
        <FilterCombobox
          mode="multiple"
          label="状态"
          options={[
            { value: "running", label: "进行中" },
            { value: "failed", label: "失败" },
            { value: "completed", label: "已完成" },
          ]}
          value={values}
          onValueChange={setValues}
        />
      );
    }

    render(<Harness />);
    const input = screen.getByRole("combobox", { name: "状态" });
    await user.click(input);
    await user.click(await screen.findByRole("option", { name: "进行中" }));
    await user.click(screen.getByRole("option", { name: "失败" }));
    expect(screen.getByRole("button", { name: "清空状态" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "清空状态" }));
    expect(screen.queryByRole("button", { name: "清空状态" })).not.toBeInTheDocument();
  });

  it("does not fire async search while IME composition is active", () => {
    const onSearchChange = vi.fn();
    render(
      <FilterCombobox
        mode="async"
        label="操作人"
        options={[]}
        value={null}
        onValueChange={vi.fn()}
        search=""
        onSearchChange={onSearchChange}
      />,
    );
    const input = screen.getByRole("combobox", { name: "操作人" });
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "zhang" } });
    expect(onSearchChange).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input, { target: { value: "张" } });
    expect(onSearchChange).toHaveBeenCalledWith("张");
  });

  it("selecting an option inside ShellPopover does not close the outer popover", async () => {
    const user = userEvent.setup();
    function NestedHarness() {
      const [open, setOpen] = useState(false);
      const [filter, setFilter] = useState<string | null>("all");
      return (
        <ShellPopover
          id="notifications"
          label="通知"
          open={open}
          onOpenChange={setOpen}
          trigger={<button type="button">打开通知</button>}
        >
          <div className="p-3">
            <FilterCombobox
              label="类型"
              options={TYPE_OPTIONS}
              value={filter}
              emptyValue="all"
              onValueChange={setFilter}
            />
            <output data-testid="selected-filter">{filter}</output>
          </div>
        </ShellPopover>
      );
    }

    render(<NestedHarness />);
    await user.click(screen.getByRole("button", { name: "打开通知" }));
    const dialog = await screen.findByRole("dialog", { name: "通知" });
    expect(dialog).toBeInTheDocument();

    const input = screen.getByRole("combobox", { name: "类型" });
    await user.click(input);
    const exportOption = await screen.findByRole("option", { name: "导出" });
    fireEvent.pointerDown(exportOption);
    await user.click(exportOption);

    expect(screen.getByTestId("selected-filter")).toHaveTextContent("export");
    expect(screen.getByRole("dialog", { name: "通知" })).toBeInTheDocument();
  });

  it("DeferredFilterCombobox mounts lazy combobox on first interaction", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <DeferredFilterCombobox
        label="类型"
        placeholder="筛选类型"
        options={TYPE_OPTIONS}
        value="all"
        emptyValue="all"
        onValueChange={onChange}
      />,
    );
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "类型：筛选类型" }));
    expect(await screen.findByRole("combobox", { name: "类型" })).toBeInTheDocument();
  });
});
