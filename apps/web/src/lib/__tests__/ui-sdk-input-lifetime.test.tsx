import { StrictMode } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { expect, it, vi } from "vitest";

function Scope({ name }: { name: string }) {
  return (
    <SegmentedControl aria-label={name} defaultValue="private">
      <SegmentedControlItem value="private">Private</SegmentedControlItem>
      <SegmentedControlItem value="shared">Shared</SegmentedControlItem>
    </SegmentedControl>
  );
}

it("keeps a second selector usable and stops observing input when the last one leaves", async () => {
  const page = (first: boolean) => (
    <StrictMode>
      {first && <Scope name="First" />}
      <Scope name="Second" />
    </StrictMode>
  );
  const view = render(page(true));
  view.rerender(page(false));
  const scope = within(screen.getByRole("radiogroup", { name: "Second" }));
  const initial = scope.getByRole("radio", { name: "Private" });
  initial.focus();
  fireEvent.keyDown(initial, { key: "ArrowRight" });
  expect(scope.getByRole("radio", { name: "Shared" })).toBeChecked();
  view.unmount();
  await act(async () => {});

  for (const type of ["keydown", "keyup"]) {
    const event = new KeyboardEvent(type, { key: "Enter", bubbles: true });
    const read = vi.spyOn(event, "key", "get");
    document.body.dispatchEvent(event);
    expect(read).not.toHaveBeenCalled();
  }
});
