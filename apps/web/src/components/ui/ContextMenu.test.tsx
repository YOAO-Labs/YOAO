import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { openCanvasMenuFromKey } from "@/pages/Workbench/stage/useCanvasContextMenu";
import { ContextMenu } from "./ContextMenu";

function Canvas({ select }: { select: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  return (
    <>
      <button
        ref={ref}
        onContextMenu={(event) => {
          event.preventDefault();
          setPoint({ x: event.clientX, y: event.clientY });
        }}
        onKeyDown={(event) => openCanvasMenuFromKey(event, (x, y) => setPoint({ x, y }))}
      >
        Canvas
      </button>
      {point && (
        <ContextMenu
          open
          {...point}
          trigger={ref.current}
          onClose={() => setPoint(null)}
          items={[
            { id: "mark", label: "Mark", onSelect: select },
            { id: "off", label: "Unavailable", disabled: true, onSelect: select },
          ]}
        />
      )}
    </>
  );
}

describe("canvas context menu", () => {
  it("positions at the requested point and invokes only enabled actions", async () => {
    const user = userEvent.setup();
    const select = vi.fn();
    render(<Canvas select={select} />);
    const viewport = vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1024);
    const height = vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(768);
    try {
      fireEvent.contextMenu(screen.getByRole("button"), { clientX: 120, clientY: 170 });
      const menu = await screen.findByRole("menu", { name: "画布操作" });
      await waitFor(() => expect(menu).toHaveStyle({ left: "120px", top: "170px" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Unavailable" }));
      expect(select).not.toHaveBeenCalled();
      await user.click(screen.getByRole("menuitem", { name: "Mark" }));
      expect(select).toHaveBeenCalledOnce();
      expect(menu).not.toBeInTheDocument();
    } finally {
      viewport.mockRestore();
      height.mockRestore();
    }
  });

  it("keeps actions inside the viewport when the point is at its bottom-right edge", async () => {
    const width = vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(200);
    const height = vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(140);
    const menuWidth = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100);
    const menuHeight = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(60);
    try {
      render(<Canvas select={vi.fn()} />);
      fireEvent.contextMenu(screen.getByRole("button"), { clientX: 190, clientY: 130 });
      const menu = await screen.findByRole("menu");
      await waitFor(() => {
        const x = Number.parseFloat(menu.style.left);
        const y = Number.parseFloat(menu.style.top);
        expect(x).toBeGreaterThanOrEqual(0);
        expect(y).toBeGreaterThanOrEqual(0);
        expect(x + menu.offsetWidth).toBeLessThanOrEqual(200);
        expect(y + menu.offsetHeight).toBeLessThanOrEqual(130);
      });
    } finally {
      menuHeight.mockRestore();
      menuWidth.mockRestore();
      height.mockRestore();
      width.mockRestore();
    }
  });

  it.each(["{Shift>}{F10}{/Shift}", "{ContextMenu}"])(
    "opens from the canvas keyboard and restores focus: %s",
    async (keys) => {
      const user = userEvent.setup();
      render(<Canvas select={vi.fn()} />);
      const stage = screen.getByRole("button");
      await user.tab();
      await user.keyboard(keys);
      expect(await screen.findByRole("menuitem", { name: "Mark" })).toHaveFocus();
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("menu")).toBeNull();
      expect(stage).toHaveFocus();
    },
  );
});
