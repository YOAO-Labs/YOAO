import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import {
  Select as SdkSelect,
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/react/select";
import { CheckIcon, ChevronDownIcon } from "lucide-react";

import { cn } from "@/lib/utils";

interface SelectProps<T extends string> {
  label: string;
  items: { value: T; label: string; disabled?: boolean }[];
  value: T | null;
  onValueChange: (value: T) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}

export function Select<T extends string>({
  label,
  items,
  value,
  onValueChange,
  placeholder,
  disabled,
  className,
}: SelectProps<T>) {
  return (
    <SdkSelect<T>
      items={items}
      value={value}
      onValueChange={(next) => {
        if (next !== null) onValueChange(next);
      }}
      placeholder={placeholder}
      disabled={disabled}
    >
      <SelectTrigger
        aria-label={label}
        className={cn(
          "flex h-9 w-fit items-center justify-between gap-2 rounded-md border border-input bg-card px-3 py-2 text-sm whitespace-nowrap enabled:hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive data-placeholder:text-muted-foreground",
          className,
        )}
      >
        <SelectValue className="truncate" />
        <ChevronDownIcon aria-hidden className="size-4 shrink-0 text-muted-foreground opacity-50" />
      </SelectTrigger>
      <SelectContent
        render={<ScrollArea />}
        alignItemWithTrigger
        className="z-dropdown max-h-(--available-height) min-w-[max(8rem,var(--anchor-width))] origin-(--transform-origin) overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md motion-safe:data-open:animate-in motion-safe:data-open:fade-in-0 motion-safe:data-open:zoom-in-95 motion-safe:data-closed:animate-out motion-safe:data-closed:fade-out-0"
      >
        {items.map((item) => (
          <SelectItem
            key={item.value}
            value={item.value}
            disabled={item.disabled}
            className="relative flex w-full cursor-default items-center rounded-sm py-1.5 pr-8 pl-2 text-sm outline-hidden select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:opacity-50"
          >
            {item.label}
            <SelectItemIndicator className="absolute right-2">
              <CheckIcon aria-hidden className="size-4" />
            </SelectItemIndicator>
          </SelectItem>
        ))}
      </SelectContent>
    </SdkSelect>
  );
}
