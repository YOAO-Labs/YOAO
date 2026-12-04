import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { Tooltip } from "./Tooltip";

it("describes the first focused trigger without replacing it or losing its first activation", async () => {
  const user = userEvent.setup();
  const select = vi.fn();
  render(
    <>
      <span id="status">可编辑</span>
      <Tooltip name="选择" desc="选择当前目标" hotkey="V">
        <button aria-describedby="status" onClick={select}>
          选择工具
        </button>
      </Tooltip>
    </>,
  );
  const trigger = screen.getByRole("button", { name: "选择工具" });
  expect(screen.queryByRole("tooltip")).toBeNull();
  await user.tab();
  expect(trigger).toHaveAccessibleDescription("可编辑 选择 选择当前目标 V");
  await user.keyboard("{Enter}");
  expect(select).toHaveBeenCalledOnce();
  expect(await screen.findByRole("tooltip")).toHaveTextContent("选择当前目标");
  expect(trigger).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(trigger).toHaveFocus();
});
