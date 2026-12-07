import { createRef } from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppMotionProvider } from "@/components/motion/AppMotionProvider";
import { SelectionBar, SelectionCheckbox } from "./SelectionBar";

afterEach(cleanup);

describe("<SelectionBar />", () => {
  it("renders nothing when count is zero or negative", () => {
    const { container, rerender } = render(
      <SelectionBar count={0} label="已选 0 项" onClear={vi.fn()}>
        <button type="button">删除</button>
      </SelectionBar>,
    );
    expect(container.firstChild).toBeNull();
    expect(screen.queryByRole("region")).not.toBeInTheDocument();

    rerender(<SelectionBar count={-2} label="已选 0 项" />);
    expect(container.firstChild).toBeNull();
  });

  it("renders role, label, hint, actions, and clear button when count is positive", () => {
    render(
      <SelectionBar
        count={3}
        label="已选 3 项"
        hint="跨 2 页"
        onClear={vi.fn()}
        clearButtonProps={{ title: "取消当前多选", "data-clear-marker": "yes" }}
      >
        <button type="button">批量删除</button>
      </SelectionBar>,
    );

    const bar = screen.getByRole("region", { name: "批量操作" });
    expect(bar).toHaveAttribute("data-slot", "selection-bar");
    expect(bar).toHaveTextContent("已选 3 项");
    expect(bar).toHaveTextContent("跨 2 页");
    expect(screen.getByRole("button", { name: "批量删除" })).toBeInTheDocument();
    const clearButton = screen.getByRole("button", { name: "清除选择" });
    expect(clearButton).toHaveAttribute("title", "取消当前多选");
    expect(clearButton).toHaveAttribute("data-clear-marker", "yes");
  });

  it("omits clear button when onClear is absent and supports custom role and clear labels", () => {
    const { rerender } = render(
      <SelectionBar count={1} label="已选 1 项" role="toolbar" ariaLabel="选中操作">
        {false}
      </SelectionBar>,
    );

    const bar = screen.getByRole("toolbar", { name: "选中操作" });
    expect(bar).toHaveTextContent("已选 1 项");
    expect(within(bar).queryAllByRole("button")).toHaveLength(0);

    rerender(
      <SelectionBar
        count={1}
        label="已选 1 项"
        onClear={vi.fn()}
        clearLabel="清空"
        clearAriaLabel="清空当前选择"
      />,
    );

    const clearButton = screen.getByRole("button", { name: "清空当前选择" });
    expect(clearButton).toHaveTextContent("清空");
  });

  it("distinguishes dock and floating placement attributes and positioning classes", () => {
    const { rerender } = render(<SelectionBar count={2} label="已选 2 项" />);

    const dockBar = screen.getByRole("region", { name: "批量操作" });
    expect(dockBar).toHaveAttribute("data-placement", "dock");
    expect(dockBar.parentElement).toHaveClass("absolute", "inset-x-3", "bottom-3");
    expect(dockBar.parentElement).not.toHaveClass("fixed");

    rerender(<SelectionBar count={2} label="已选 2 项" placement="dock" compact />);
    expect(dockBar.parentElement).toHaveClass("absolute", "inset-x-2", "bottom-2");
    expect(dockBar).toHaveClass("gap-x-2", "px-2.5", "py-1");

    rerender(<SelectionBar count={2} label="已选 2 项" placement="floating" />);
    const floatingBar = screen.getByRole("region", { name: "批量操作" });
    expect(floatingBar).toHaveAttribute("data-placement", "floating");
    expect(floatingBar.parentElement).toHaveClass("fixed");
    expect(floatingBar.parentElement).not.toHaveClass("absolute");
  });

  it("clears selection on clear click and Escape inside the bar, but not outside", async () => {
    const user = userEvent.setup();
    const onClear = vi.fn();
    const onAncestorKeyDown = vi.fn();

    render(
      <div onKeyDown={onAncestorKeyDown}>
        <button type="button">列表外按钮</button>
        <SelectionBar count={2} label="已选 2 项" onClear={onClear}>
          <button type="button">批量导出</button>
        </SelectionBar>
      </div>,
    );

    screen.getByRole("button", { name: "列表外按钮" }).focus();
    await user.keyboard("{Escape}");
    expect(onClear).not.toHaveBeenCalled();
    expect(onAncestorKeyDown).toHaveBeenCalledTimes(1);

    screen.getByRole("button", { name: "批量导出" }).focus();
    await user.keyboard("{Escape}");
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(onAncestorKeyDown).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "清除选择" }));
    expect(onClear).toHaveBeenCalledTimes(2);
  });

  it("does not clear on Escape when clearDisabled is true or child prevents default", async () => {
    const user = userEvent.setup();
    const onClear = vi.fn();

    const { rerender } = render(
      <SelectionBar count={2} label="已选 2 项" onClear={onClear} clearDisabled>
        <button type="button">批量导出</button>
      </SelectionBar>,
    );

    expect(screen.getByRole("button", { name: "清除选择" })).toBeDisabled();
    screen.getByRole("button", { name: "批量导出" }).focus();
    await user.keyboard("{Escape}");
    expect(onClear).not.toHaveBeenCalled();

    rerender(
      <SelectionBar count={2} label="已选 2 项" onClear={onClear}>
        <button
          type="button"
          onKeyDown={(event) => {
            if (event.key === "Escape") event.preventDefault();
          }}
        >
          内部菜单
        </button>
      </SelectionBar>,
    );

    screen.getByRole("button", { name: "内部菜单" }).focus();
    await user.keyboard("{Escape}");
    expect(onClear).not.toHaveBeenCalled();
  });

  it("marks the bar inert while exiting and restores interactivity on immediate re-selection", () => {
    const onClear = vi.fn();
    const { rerender } = render(
      <AppMotionProvider>
        <SelectionBar count={2} label="已选 2 项" onClear={onClear}>
          <button type="button">批量删除</button>
        </SelectionBar>
      </AppMotionProvider>,
    );

    const bar = screen.getByRole("region", { name: "批量操作" });
    expect(bar).not.toHaveAttribute("inert");
    expect(bar).not.toHaveAttribute("data-exiting");

    rerender(
      <AppMotionProvider>
        <SelectionBar count={0} label="已选 0 项" onClear={onClear}>
          <button type="button">批量删除</button>
        </SelectionBar>
      </AppMotionProvider>,
    );

    expect(bar).toHaveAttribute("inert");
    expect(bar).toHaveAttribute("data-exiting");

    rerender(
      <AppMotionProvider>
        <SelectionBar count={1} label="已选 1 项" onClear={onClear}>
          <button type="button">批量删除</button>
        </SelectionBar>
      </AppMotionProvider>,
    );

    const restored = screen.getByRole("region", { name: "批量操作" });
    expect(restored).not.toHaveAttribute("inert");
    expect(restored).not.toHaveAttribute("data-exiting");
    expect(restored).toHaveTextContent("已选 1 项");
  });
});

describe("<SelectionCheckbox />", () => {
  it("syncs the DOM indeterminate property across transitions and forwards refs", () => {
    const objectRef = createRef<HTMLInputElement>();
    const { rerender } = render(
      <SelectionCheckbox ref={objectRef} aria-label="全选当前页" indeterminate={false} />,
    );

    const checkbox = screen.getByRole("checkbox", { name: "全选当前页" });
    expect(checkbox).toBeInstanceOf(HTMLInputElement);
    if (!(checkbox instanceof HTMLInputElement)) {
      throw new Error("expected checkbox input element");
    }
    expect(objectRef.current).toBe(checkbox);
    expect(checkbox.indeterminate).toBe(false);

    rerender(<SelectionCheckbox ref={objectRef} aria-label="全选当前页" indeterminate />);
    expect(checkbox.indeterminate).toBe(true);

    rerender(<SelectionCheckbox ref={objectRef} aria-label="全选当前页" indeterminate={false} />);
    expect(checkbox.indeterminate).toBe(false);

    const callbackRef = vi.fn();
    rerender(<SelectionCheckbox ref={callbackRef} aria-label="全选当前页" indeterminate />);
    expect(callbackRef).toHaveBeenCalledWith(checkbox);
    expect(checkbox.indeterminate).toBe(true);
  });
});
