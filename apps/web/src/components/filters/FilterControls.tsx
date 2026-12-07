import {
  forwardRef,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
} from "react";

import { badgeVariants } from "@/components/shadcn/ui/badge";
import { Icon } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";

export function FilterGroup({
  label = "筛选",
  compact = false,
  hideLabel = false,
  className,
  children,
  ...props
}: HTMLAttributes<HTMLDivElement> & { label?: string; compact?: boolean; hideLabel?: boolean }) {
  return (
    <div
      role="group"
      aria-label={label}
      data-filter-group=""
      className={cn("flex min-w-0 flex-wrap items-center gap-2", compact && "gap-1.5", className)}
      {...props}
    >
      {!hideLabel && (
        <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground workbench:text-sm">
          <Icon name="slidersHorizontal" className={compact ? "size-3" : "size-4"} />
          {label}
        </span>
      )}
      {children}
    </div>
  );
}

export function FilterSection({
  title,
  children,
  className,
}: {
  title: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <fieldset className={cn("min-w-0 space-y-2 border-0 p-0", className)}>
      <legend className="mb-2 text-xs font-medium text-muted-foreground workbench:text-sm">
        {title}
      </legend>
      {children}
    </fieldset>
  );
}

export const FilterToggle = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & { active: boolean }
>(function FilterToggle({ active, className, children, ...props }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      aria-pressed={active}
      data-filter-option=""
      className={cn(
        badgeVariants({ variant: "outline" }),
        "min-w-0 cursor-pointer bg-transparent text-sm text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50",
        active && "border-strong bg-selected text-foreground",
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
});

export const FilterSelect = forwardRef<
  HTMLSelectElement,
  SelectHTMLAttributes<HTMLSelectElement> & { compact?: boolean }
>(function FilterSelect({ compact = false, className, children, ...props }, ref) {
  return (
    <select
      ref={ref}
      data-filter-select=""
      className={cn(
        "h-(--sc-ctrl-h-sm) min-w-0 max-w-full cursor-pointer rounded-md border border-input bg-background px-(--sc-ctrl-px-sm-icon) py-0 text-sm leading-none text-foreground transition-colors enabled:hover:border-strong enabled:hover:bg-accent disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground",
        compact && "h-(--sc-ctrl-h-xs)",
        className,
      )}
      {...props}
    >
      {children}
    </select>
  );
});
