import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuItemIndicator,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
  MenuTrigger,
} from "@ui-sdk/react/menu";
import { ChevronRightIcon, CircleIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "@/lib/utils";

const PANEL =
  "z-dropdown max-h-(--available-height) min-w-32 origin-(--transform-origin) overflow-y-auto overscroll-contain rounded-md border bg-popover p-1 text-popover-foreground shadow-md outline-hidden sc-menu-surface";
const ITEM =
  "relative flex min-h-(--sc-ctrl-h-sm) w-full cursor-default items-center gap-2 rounded-sm px-2 py-1 text-left text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-highlighted:bg-accent data-disabled:opacity-50 [&_svg]:shrink-0";

type StyleProps<T> = Omit<T, "className"> & { className?: string };

export function DropdownMenuContent({
  className,
  sideOffset = 4,
  ...props
}: StyleProps<ComponentProps<typeof MenuContent>>) {
  return (
    <MenuContent
      render={<ScrollArea />}
      className={cn(PANEL, className)}
      sideOffset={sideOffset}
      {...props}
    />
  );
}

export function DropdownMenuItem({
  className,
  ...props
}: StyleProps<ComponentProps<typeof MenuItem>>) {
  return <MenuItem className={cn(ITEM, className)} {...props} />;
}

export function DropdownMenuRadioItem({
  children,
  ...props
}: Omit<ComponentProps<typeof MenuRadioItem>, "children"> & { children: ReactNode }) {
  return (
    <MenuRadioItem className={cn(ITEM, "pl-8")} closeOnSelect {...props}>
      <MenuItemIndicator className="absolute left-2">
        <CircleIcon aria-hidden className="size-2 fill-current" />
      </MenuItemIndicator>
      {children}
    </MenuRadioItem>
  );
}

export function DropdownMenuSeparator() {
  return <MenuSeparator className="-mx-1 my-1 h-px bg-border" />;
}

export function DropdownMenuSubTrigger({
  children,
  ...props
}: Omit<ComponentProps<typeof MenuSubTrigger>, "children"> & { children: ReactNode }) {
  return (
    <MenuSubTrigger className={ITEM} {...props}>
      {children}
      <ChevronRightIcon aria-hidden className="ml-auto size-4" />
    </MenuSubTrigger>
  );
}

export function DropdownMenuSubContent(props: ComponentProps<typeof MenuSubContent>) {
  return <MenuSubContent render={<ScrollArea />} className={PANEL} {...props} />;
}

export {
  Menu as DropdownMenu,
  MenuRadioGroup as DropdownMenuRadioGroup,
  MenuSub as DropdownMenuSub,
  MenuTrigger as DropdownMenuTrigger,
};
