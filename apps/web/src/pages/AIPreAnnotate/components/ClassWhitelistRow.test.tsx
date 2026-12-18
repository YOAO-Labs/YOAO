import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { ClassWhitelistRow } from "./ClassWhitelistRow";

const CLASSES = [
  { index: 0, name: "person" },
  { index: 1, name: "car" },
  { index: 2, name: "bus" },
  { index: 3, name: "truck" },
  { index: 4, name: "bicycle" },
];

function CollapsibleHarness({ initialSelected = [] }: { initialSelected?: number[] }) {
  const [selected, setSelected] = useState<Set<number>>(() => new Set(initialSelected));
  return (
    <ClassWhitelistRow classes={CLASSES} selected={selected} onChange={setSelected} collapsible />
  );
}

describe("ClassWhitelistRow", () => {
  it("starts collapsed when empty in collapsible mode, expands to pick classes, and collapses with summary", async () => {
    const user = userEvent.setup();
    render(<CollapsibleHarness />);

    expect(screen.getByText("默认检出全部 5 类")).toBeVisible();
    const expandBtn = screen.getByRole("button", { name: "按需筛选类别" });
    expect(expandBtn).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("group", { name: "类别白名单" })).not.toBeInTheDocument();

    await user.click(expandBtn);
    expect(screen.getByRole("group", { name: "类别白名单" })).toBeVisible();
    expect(screen.getByRole("button", { name: "收起" })).toHaveAttribute("aria-expanded", "true");

    for (const name of ["person", "car", "bus", "truck", "bicycle"]) {
      await user.click(screen.getByRole("button", { name: new RegExp(name) }));
    }

    await user.click(screen.getByRole("button", { name: "收起" }));
    expect(screen.queryByRole("group", { name: "类别白名单" })).not.toBeInTheDocument();
    expect(screen.getByText("已选 5 / 5 类")).toBeVisible();
    expect(screen.getByText("person")).toBeVisible();
    expect(screen.getByText("+1")).toBeVisible();
    expect(screen.getByRole("button", { name: "调整筛选" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );

    await user.click(screen.getByRole("button", { name: "清空" }));
    expect(screen.getByText("默认检出全部 5 类")).toBeVisible();
  });

  it("auto-expands in collapsible mode when initial selection is non-empty", () => {
    render(<CollapsibleHarness initialSelected={[1]} />);

    expect(screen.getByRole("group", { name: "类别白名单" })).toBeVisible();
    expect(screen.getByRole("button", { name: /car/, pressed: true })).toBeVisible();
    expect(screen.getByRole("button", { name: "收起" })).toHaveAttribute("aria-expanded", "true");
  });
});
