import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DropdownMenu, type DropdownItem } from "./DropdownMenu";

function createPendingAnimation(duration = 250) {
  let resolve!: () => void;
  const finished = new Promise<void>((res) => {
    resolve = res;
  });
  const animation = {
    finished,
    timeline: null,
    effect: { getComputedTiming: () => ({ endTime: duration, localTime: 0 }) },
    cancel: vi.fn(),
    finish: vi.fn(),
  } as unknown as Animation;
  return { animation, resolve };
}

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

  it("keeps the menu mounted through exit animation, returns focus, and retargets cleanly if reopened mid-exit", async () => {
    const user = userEvent.setup();
    render(<Actions />);
    const trigger = screen.getByRole("button", { name: "Actions" });

    await user.click(trigger);
    const menu = await screen.findByRole("menu");
    const firstExit = createPendingAnimation(250);
    const originalGetAnimations = menu.getAnimations;
    menu.getAnimations = () => [firstExit.animation];

    try {
      await user.keyboard("{Escape}");
      expect(trigger).toHaveFocus();
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      expect(menu).toBeInTheDocument();
      expect(menu).toHaveAttribute("data-ending-style", "");
      expect(menu).toHaveAttribute("inert", "");

      await user.click(trigger);
      expect(trigger).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByRole("menu")).toBe(menu);

      await act(async () => {
        firstExit.resolve();
        await firstExit.animation.finished;
      });
      expect(screen.getByRole("menu")).toBe(menu);

      const secondExit = createPendingAnimation(250);
      menu.getAnimations = () => [secondExit.animation];
      await user.keyboard("{Escape}");
      expect(trigger).toHaveFocus();
      expect(menu).toHaveAttribute("data-ending-style", "");

      await act(async () => {
        secondExit.resolve();
        await secondExit.animation.finished;
      });
      expect(screen.queryByRole("menu")).toBeNull();
      expect(trigger).toHaveFocus();
    } finally {
      menu.getAnimations = originalGetAnimations;
    }
  });
});
