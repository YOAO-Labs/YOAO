import { useRef, useState } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ClassInheritancePicker, type ClassLinkTargetGroup } from "./ClassInheritancePicker";
import type { ClassRefLite } from "./resolveClassVisual";

const className = "Truck␟A";
const original = { tool_unit_id: "bbox", class_name: className };
const sources = [
  { unitId: "bbox", unitLabel: "矩形框", classRows: [{ name: className }] },
  { unitId: "region", unitLabel: "区域", classRows: [{ name: className }] },
];

async function openPicker(
  targets: ClassLinkTargetGroup[] = sources,
  value: ClassRefLite | null = original,
) {
  const onApply = vi.fn();
  function Editor() {
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    return (
      <>
        <button ref={trigger} onClick={() => setOpen(true)}>
          选择继承来源
        </button>
        {open && (
          <ClassInheritancePicker
            rowName="车辆"
            value={value}
            targets={targets}
            returnFocusRef={trigger}
            onClose={() => setOpen(false)}
            onApply={(ref) => {
              onApply(ref);
              setOpen(false);
            }}
          />
        )}
      </>
    );
  }
  const user = userEvent.setup();
  render(<Editor />);
  const trigger = screen.getByRole("button", { name: "选择继承来源" });
  await user.click(trigger);
  const dialog = within(screen.getByRole("dialog", { name: /车辆/ }));
  const search = dialog.getByRole("searchbox", { name: "搜索类别或工具" });
  return { user, trigger, dialog, search, onApply };
}

describe("ClassInheritancePicker", () => {
  it("distinguishes sources with the same class name and preserves delimiter characters", async () => {
    const { user, dialog, search, onApply } = await openPicker();
    expect(search).toHaveFocus();
    expect(dialog.getByRole("button", { name: /Truck␟A 矩形框/ })).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(dialog.getByRole("button", { name: "Truck␟A 区域" })).toBeInTheDocument();
    await user.keyboard("区域");
    await user.tab();
    expect(dialog.getByRole("button", { name: "Truck␟A 区域" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onApply).toHaveBeenCalledWith({ tool_unit_id: "region", class_name: "Truck␟A" });
  });

  it("can unlink a saved source even if the tool is no longer available", async () => {
    const { user, dialog, onApply } = await openPicker([]);
    expect(dialog.getByText(/bbox \/ Truck␟A/)).toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "解除继承" }));
    expect(onApply).toHaveBeenCalledWith(null);
  });

  it.each(["取消", "Escape"])(
    "%s leaves the current link unchanged and returns focus",
    async (action) => {
      const { user, dialog, trigger, onApply } = await openPicker();
      await user.keyboard("区域");
      if (action === "取消") await user.click(dialog.getByRole("button", { name: "取消" }));
      else await user.keyboard("{Escape}");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(onApply).not.toHaveBeenCalled();
      expect(trigger).toHaveFocus();
    },
  );

  it("pages through a large source list and searches classes outside the current page", async () => {
    const classRows = Array.from({ length: 2000 }, (_, i) => ({ name: `Category ${i + 1}` }));
    const { user, dialog, search, onApply } = await openPicker(
      [{ unitId: "region", unitLabel: "区域", classRows }],
      null,
    );
    const list = within(dialog.getByRole("list", { name: "来源类别" }));
    const firstPage = list.getAllByRole("button");
    expect(firstPage.length).toBeLessThan(100);
    expect(firstPage[0]).toHaveTextContent("Category 1");
    await user.click(dialog.getByRole("button", { name: "下一页" }));
    expect(list.getAllByRole("button")[0]).toHaveAccessibleName(
      `Category ${firstPage.length + 1} 区域`,
    );
    expect(list.queryByRole("button", { name: "Category 2000 区域" })).not.toBeInTheDocument();
    await user.type(search, "category 2000");
    expect(list.getByRole("button", { name: "Category 2000 区域" })).toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(onApply).toHaveBeenCalledWith({ tool_unit_id: "region", class_name: "Category 2000" });
  });
});
