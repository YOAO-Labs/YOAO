import { EventEmitter, once } from "node:events";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { use, useRef, useState } from "react";
import { expect, it } from "vitest";
import { DeferredPopup } from "./DeferredPopup";

it("does not focus a late panel after the user starts editing somewhere else", async () => {
  const user = userEvent.setup();
  const download = new EventEmitter();
  const loading = once(download, "ready");
  function Panel() {
    use(loading);
    return <input autoFocus aria-label="Panel field" />;
  }
  function Owner() {
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    return (
      <>
        <button ref={trigger} onClick={() => setOpen(!open)}>
          Open
        </button>
        {open && (
          <DeferredPopup cancel={() => setOpen(false)} trigger={trigger.current}>
            <Panel />
          </DeferredPopup>
        )}
        <input aria-label="Draft" />
      </>
    );
  }
  render(<Owner />);
  await user.click(screen.getByRole("button", { name: "Open" }));
  const draft = screen.getByRole("textbox", { name: "Draft" });
  await user.type(draft, "草稿");
  await act(async () => {
    download.emit("ready");
    await loading;
  });
  expect(draft).toHaveFocus();
  expect(draft).toHaveValue("草稿");
  expect(screen.queryByRole("textbox", { name: "Panel field" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Open" }));
  expect(await screen.findByRole("textbox", { name: "Panel field" })).toHaveFocus();
});
