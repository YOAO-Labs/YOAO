import type { ComponentProps } from "react";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/shadcn/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import type { DropdownItem } from "./DropdownMenu";
import { ActionLabel } from "./ActionLabel";
import { OpenMenuSurface } from "./OpenMenuSurface";

export default function ActionMenuPanel({
  label,
  labelledBy,
  items,
  className,
  align = "end",
  ...props
}: ComponentProps<typeof OpenMenuSurface> & {
  label?: string;
  labelledBy?: string;
  items: DropdownItem[];
}) {
  return (
    <OpenMenuSurface
      aria-label={label}
      aria-labelledby={label ? undefined : labelledBy}
      align={align}
      className={cn("z-popover min-w-[180px]", className)}
      {...props}
    >
      {items.map((item) =>
        item.divider ? (
          <DropdownMenuSeparator key={item.id} />
        ) : (
          <DropdownMenuItem
            key={item.id}
            value={item.id}
            label={typeof item.label === "string" ? item.label : undefined}
            data-active={item.active || undefined}
            disabled={item.disabled}
            onSelect={() => item.onSelect?.()}
            className={cn(
              "px-2.5 py-2 text-muted-foreground",
              item.active && "bg-selected font-semibold text-foreground",
            )}
          >
            <ActionLabel item={item} />
          </DropdownMenuItem>
        ),
      )}
    </OpenMenuSurface>
  );
}
