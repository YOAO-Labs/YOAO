import { forwardRef, useId, type ComponentPropsWithoutRef } from "react";

import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";

type FilterTriggerProps = Omit<ComponentPropsWithoutRef<typeof Button>, "children"> & {
  children?: React.ReactNode;
  count?: number;
  countLabel?: string;
  compact?: boolean;
};

export const FilterTrigger = forwardRef<HTMLButtonElement, FilterTriggerProps>(
  function FilterTrigger(
    {
      children = "筛选",
      count = 0,
      countLabel = "筛选条件",
      compact = false,
      size = compact ? "xs" : "sm",
      className,
      "aria-describedby": describedBy,
      ...props
    },
    ref,
  ) {
    const descriptionId = useId();
    const active = count > 0;
    return (
      <Button
        ref={ref}
        type="button"
        size={size}
        data-filter-trigger=""
        data-active={active}
        aria-describedby={
          [describedBy, active && descriptionId].filter(Boolean).join(" ") || undefined
        }
        className={cn(
          "relative gap-1.5 hover:translate-y-0 active:scale-100 enabled:data-[state=open]:bg-accent enabled:data-[state=open]:border-strong",
          active &&
            "enabled:bg-selected enabled:text-foreground enabled:hover:bg-selected enabled:after:absolute enabled:after:inset-x-2 enabled:after:bottom-0 enabled:after:h-px enabled:after:bg-foreground enabled:after:content-['']",
          className,
        )}
        {...props}
      >
        <Icon name="slidersHorizontal" className={compact ? "size-3" : "size-3.5"} />
        {children}
        {active && (
          <>
            <span
              aria-hidden="true"
              className="inline-flex h-4 min-w-4 items-center justify-center rounded-sm bg-secondary px-1 text-xs tabular-nums text-secondary-foreground"
            >
              {count}
            </span>
            <span id={descriptionId} hidden>
              {count} 项{countLabel}
            </span>
          </>
        )}
      </Button>
    );
  },
);
