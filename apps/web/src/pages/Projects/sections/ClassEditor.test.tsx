import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ClassEditor, type ClassRow } from "./ClassEditor";

describe("<ClassEditor />", () => {
  it("删除类别前等待确认回调", async () => {
    const rows: ClassRow[] = [{ name: "car", color: "#ff0000" }];
    const onChange = vi.fn();
    const onConfirmDelete = vi.fn().mockResolvedValue(false);
    render(<ClassEditor value={rows} onChange={onChange} onConfirmDelete={onConfirmDelete} />);

    fireEvent.click(screen.getByTitle("删除"));

    await waitFor(() => {
      expect(onConfirmDelete).toHaveBeenCalledWith(rows[0]);
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("取消重命名保留原名，输入法确认不会提交，回车只提交一次", async () => {
    const user = userEvent.setup();
    const onRename = vi.fn();
    render(
      <ClassEditor
        value={[{ name: "car", color: "#ff0000" }]}
        onChange={vi.fn()}
        onRename={onRename}
      />,
    );
    const input = screen.getByRole("textbox", { name: "类别名：car" });
    await user.clear(input);
    await user.type(input, "bus{Escape}");
    expect(input).toHaveValue("car");
    expect(onRename).not.toHaveBeenCalled();
    await user.clear(input);
    await user.type(input, "汽车");
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(input).toHaveFocus();
    expect(onRename).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenCalledWith("car", "汽车");
  });

  it("把继承目标应用到打开选择器的那一行，关闭后焦点归还该行", async () => {
    const user = userEvent.setup();
    const onLink = vi.fn();
    const rows = [
      { name: "car", color: "#ff0000" },
      { name: "bus", color: "#00ff00" },
    ];
    render(
      <ClassEditor
        value={rows}
        onChange={vi.fn()}
        onLink={onLink}
        linkTargets={[{ unitId: "region", unitLabel: "区域", classRows: rows }]}
      />,
    );
    const trigger = screen.getByRole("button", { name: "继承来源：bus，不继承" });
    await user.click(trigger);
    await user.type(screen.getByRole("searchbox"), "car{Enter}");
    expect(onLink).toHaveBeenCalledTimes(1);
    expect(onLink).toHaveBeenCalledWith("bus", { tool_unit_id: "region", class_name: "car" });
    expect(trigger).toHaveFocus();
  });
});
