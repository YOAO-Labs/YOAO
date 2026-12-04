import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { Select } from "./select";

it("announces labels before opening and commits only an enabled choice", async () => {
  const user = userEvent.setup();
  const select = vi.fn();
  const items = [
    { value: "one", label: "主服务池" },
    { value: "two", label: "不可用服务池", disabled: true },
    { value: "three", label: "备用服务池" },
  ];
  const { rerender } = render(
    <Select label="选择服务池" items={items} value="one" onValueChange={select} />,
  );
  const trigger = screen.getByRole("combobox", { name: "选择服务池" });
  expect(trigger).toHaveTextContent("主服务池");
  await user.tab();
  await user.keyboard("{ArrowDown}");
  expect(screen.getByRole("option", { name: "不可用服务池" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await user.keyboard("{End}{Enter}");
  expect(select.mock.calls).toEqual([["three"]]);
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(trigger).toHaveFocus();
  rerender(<Select label="选择服务池" items={items} value="three" onValueChange={select} />);
  expect(trigger).toHaveTextContent("备用服务池");
});
