import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClassRow } from "./ClassEditor";
import { ClassRowViewport } from "./ClassRowViewport";

const classes = Array.from({ length: 100 }, (_, i) => ({ name: `Class ${i}`, color: "#123456" }));

function Editor({
  rows = classes,
  pinnedName,
}: {
  rows?: readonly ClassRow[];
  pinnedName?: string;
}) {
  return (
    <>
      <button>Before</button>
      <ClassRowViewport rows={rows} pinnedName={pinnedName}>
        {(row, index) => (
          <div>
            <span>{index + 1}</span>
            <input aria-label={row.name} />
          </div>
        )}
      </ClassRowViewport>
      <button>After</button>
    </>
  );
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.hasAttribute("data-overlayscrollbars-initialize")) return 180;
    return this instanceof HTMLLIElement ? 48 : 0;
  });
});

afterEach(() => vi.restoreAllMocks());

it("keeps the active draft and both Tab directions in order after scrolling away", async () => {
  const user = userEvent.setup();
  render(<Editor />);
  const edit = screen.getByLabelText("Class 3");
  await user.type(edit, "draft");
  expect(screen.getByLabelText("Class 1")).toBeInTheDocument();
  fireEvent.scroll(screen.getByRole("list").parentElement!, { target: { scrollTop: 2400 } });
  expect(screen.queryByLabelText("Class 1")).not.toBeInTheDocument();
  expect(edit).toHaveFocus();
  expect(edit).toHaveValue("draft");

  for (const index of [4, 5]) {
    await user.tab();
    expect(screen.getByLabelText(`Class ${index}`)).toHaveFocus();
  }
  for (const index of [4, 3, 2, 1]) {
    await user.tab({ shift: true });
    expect(screen.getByLabelText(`Class ${index}`)).toHaveFocus();
  }

  await user.click(screen.getByRole("button", { name: "After" }));
  await user.tab({ shift: true });
  expect(screen.getByLabelText("Class 99")).toHaveFocus();
  await user.tab({ shift: true });
  expect(screen.getByLabelText("Class 98")).toHaveFocus();
  await user.click(screen.getByRole("button", { name: "Before" }));
  await user.tab();
  expect(screen.getByLabelText("Class 0")).toHaveFocus();
});

it("keeps the dialog source and focused row by name across reorder and shrink", async () => {
  const user = userEvent.setup();
  const view = render(<Editor pinnedName="Class 60" />);
  const source = screen.getByLabelText("Class 60");
  expect(source.closest("li")).toHaveAttribute("aria-posinset", "61");
  expect(source.closest("li")).toHaveAttribute("aria-setsize", "100");

  const reordered = [...classes.slice(40), ...classes.slice(0, 40)];
  view.rerender(<Editor rows={reordered} pinnedName="Class 60" />);
  expect(source.closest("li")).toHaveAttribute("aria-posinset", "21");
  expect(source.closest("li")).toHaveTextContent("21");
  act(() => source.focus());
  expect(source).toHaveFocus();
  view.rerender(<Editor rows={classes} />);
  expect(source).toHaveFocus();
  await user.tab();
  const next = screen.getByLabelText("Class 61");
  expect(next).toHaveFocus();

  view.rerender(<Editor rows={[classes[61], classes[0]]} />);
  expect(next).toHaveFocus();
  expect(next.closest("li")).toHaveAttribute("aria-posinset", "1");
  expect(next.closest("li")).toHaveAttribute("aria-setsize", "2");
  view.rerender(<Editor rows={[]} />);
  expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
});
