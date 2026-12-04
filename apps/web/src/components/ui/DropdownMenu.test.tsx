import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DropdownMenu, type DropdownItem } from "./DropdownMenu";

const items: DropdownItem[] = [
  { id: "one", label: "One" },
  { id: "two", label: "Two" },
];

function Actions({ options = items }: { options?: DropdownItem[] }) {
  return <DropdownMenu items={options} trigger={(props) => <button {...props}>Actions</button>} />;
}

describe("DropdownMenu", () => {
  it("uses the first keyboard interaction and preserves the focused action on refresh", async () => {
    const user = userEvent.setup();
    const select = vi.fn();
    const options = [items[0], { ...items[1], onSelect: select }];
    const view = render(<Actions options={options} />);
    const trigger = screen.getByRole("button", { name: "Actions" });
    await user.tab();
    await user.keyboard("{ArrowUp}");
    const last = await screen.findByRole("menuitem", { name: "Two" });
    expect(trigger.getAttribute("aria-controls")).toBe(screen.getByRole("menu").id);
    expect(last).toHaveFocus();
    view.rerender(<Actions options={[items[0], { id: "extra", label: "Extra" }, options[1]]} />);
    expect(last).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(select).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("opens at the first available action; disabled actions never execute", async () => {
    const user = userEvent.setup();
    const disabled = vi.fn();
    render(
      <Actions
        options={[{ id: "off", label: "Disabled", disabled: true, onSelect: disabled }, ...items]}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Actions" });
    await user.click(trigger);
    const first = await screen.findByRole("menuitem", { name: "One" });
    expect(first).toHaveFocus();
    const off = screen.getByRole("menuitem", { name: "Disabled" });
    expect(off).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(off);
    expect(disabled).not.toHaveBeenCalled();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Two" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("does not steal focus after an outside click or an abandoned first open", async () => {
    const user = userEvent.setup();
    render(
      <>
        <Actions />
        <button>Outside</button>
      </>,
    );
    const trigger = screen.getByRole("button", { name: "Actions" });
    const outside = screen.getByRole("button", { name: "Outside" });
    fireEvent.click(trigger);
    await user.click(outside);
    expect(outside).toHaveFocus();
    await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
    await user.click(trigger);
    await screen.findByRole("menu");
    await user.click(outside);
    expect(outside).toHaveFocus();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("leaves text editing and composition in the named form, not in a menu", async () => {
    const user = userEvent.setup();
    render(
      <DropdownMenu
        trigger={(props) => <button {...props}>Settings</button>}
        content={({ Close }) => (
          <>
            <input autoFocus aria-label="Name" />
            <Close>Done</Close>
          </>
        )}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Settings" });
    await user.click(trigger);
    const input = await screen.findByRole("textbox", { name: "Name" });
    expect(screen.getByRole("dialog", { name: "Settings" })).toContainElement(input);
    expect(trigger.getAttribute("aria-controls")).toBe(screen.getByRole("dialog").id);
    expect(input).toHaveFocus();
    await user.keyboard("draft{Home}A");
    expect(input).toHaveValue("Adraft");
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    expect(input).toHaveFocus();
    await user.tab();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveFocus();
  });
});
