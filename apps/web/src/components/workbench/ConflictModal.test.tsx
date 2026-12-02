import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ConflictModal } from "./ConflictModal";

describe("ConflictModal", () => {
  it("renders nothing while closed", () => {
    render(
      <ConflictModal open={false} onReload={vi.fn()} onOverwrite={vi.fn()} onClose={vi.fn()} />,
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("exposes alertdialog semantics and dismisses on Escape", async () => {
    const user = userEvent.setup();
    const onReload = vi.fn();
    const onOverwrite = vi.fn();
    const onClose = vi.fn();
    render(<ConflictModal open onReload={onReload} onOverwrite={onOverwrite} onClose={onClose} />);

    const dialog = await screen.findByRole("alertdialog", { name: "编辑冲突" });
    expect(dialog).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "强制覆盖" }));
    expect(onOverwrite).toHaveBeenCalledOnce();

    await user.click(screen.getByRole("button", { name: "重载（放弃本地）" }));
    expect(onReload).toHaveBeenCalledOnce();

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
  });
});
