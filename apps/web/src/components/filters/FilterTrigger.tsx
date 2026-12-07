import { forwardRef, useId, type ComponentPropsWithoutRef } from "react";

import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";

type FilterTriggerProps = Omit<ComponentPropsWithoutRef<typeof Button>, "children"> & {
  children?: React.ReactNode;
  label?: string;
  count?: number;
  countLabel?: string;
  compact?: boolean;
};

export const FilterTrigger = forwardRef<HTMLButtonElement, FilterTriggerProps>(
  function FilterTrigger(
    {
      children,
      label = "筛选",
      count = 0,
      countLabel = "筛选条件",
      compact = false,
      size = compact ? "xs" : "sm",
      className,
      title,
      "aria-label": ariaLabel,
      "aria-describedby": describedBy,
      ...props
    },
    ref,
  ) {
    const descriptionId = useId();
    const active = count > 0;
    const accessibleLabel =
      ariaLabel ?? (typeof children === "string" && children.trim() ? children.trim() : label);

    return (
      <Button
        ref={ref}
        type="button"
        size={size}
        title={title ?? accessibleLabel}
        aria-label={accessibleLabel}
        data-filter-trigger=""
        data-active={active}
        aria-describedby={
          [describedBy, active && descriptionId].filter(Boolean).join(" ") || undefined
        }
        className={cn(
          "sc-press relative shrink-0 justify-center px-0 enabled:data-[state=open]:border-strong enabled:data-[state=open]:bg-accent",
          compact ? "size-(--sc-ctrl-h-xs)" : "size-(--sc-ctrl-h-sm)",
          active && "border-strong bg-selected text-foreground enabled:hover:bg-selected",
          className,
        )}
        {...props}
      >
        <Icon name="slidersHorizontal" className={compact ? "size-3" : "size-3.5"} />
        {active && (
          <>
            <span
              aria-hidden="true"
              className="pointer-events-none absolute -top-1 -end-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-xs font-semibold leading-none tabular-nums text-primary-foreground ring-2 ring-card"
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
