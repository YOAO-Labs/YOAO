import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./dropdown-menu";

it("opens a submenu with Right, returns with Left, and selects the nested action once", async () => {
  const user = userEvent.setup();
  const exportFile = vi.fn();
  render(
    <DropdownMenu>
      <DropdownMenuTrigger>文件</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>导出</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuItem onSelect={exportFile}>PNG</DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  await user.tab();
  await user.keyboard("{ArrowDown}{ArrowRight}");
  expect(screen.getByRole("menuitem", { name: "PNG" })).toHaveFocus();
  await user.keyboard("{ArrowLeft}");
  expect(screen.getByRole("menuitem", { name: "导出" })).toHaveFocus();
  await user.keyboard("{ArrowRight}{Enter}");
  expect(exportFile).toHaveBeenCalledOnce();
  expect(screen.queryByRole("menu")).toBeNull();
  expect(screen.getByRole("button", { name: "文件" })).toHaveFocus();
});
