import { within } from "@testing-library/react";
import { tabs } from "@ui-sdk/core/tabs";
import { mount } from "@ui-sdk/core/testing";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

it("classifies tab activations and stops reading keystrokes after unmount", async () => {
  if (typeof PointerEvent === "undefined") {
    vi.stubGlobal(
      "PointerEvent",
      class extends MouseEvent {
        readonly pointerType: string;
        constructor(type: string, init: PointerEventInit) {
          super(type, init);
          this.pointerType = init.pointerType ?? "";
        }
      },
    );
  }
  const changes: string[] = [];
  const view = mount(
    tabs,
    {
      defaultValue: "one",
      activation: "manual",
      onValueChange: (value, { source }) => changes.push(`${value}:${source}`),
    },
    `<root><list><tab as="button" value="one">One</tab><tab as="button" value="two">Two</tab></list></root>`,
  );
  const one = within(view.root).getByRole("tab", { name: "One" });
  try {
    one.focus();
    await view.keys("ArrowRight", "Enter");
    await view.click(one);
    view.api.select("two");
    expect(changes).toEqual(["two:keyboard", "one:mouse", "two:programmatic"]);
  } finally {
    view.unmount();
  }

  for (const target of [document.body, one]) {
    for (const type of ["keydown", "keyup"]) {
      const event = new KeyboardEvent(type, { key: "Enter", bubbles: true });
      const read = vi.spyOn(event, "key", "get");
      target.dispatchEvent(event);
      expect(read).not.toHaveBeenCalled();
    }
  }
});
