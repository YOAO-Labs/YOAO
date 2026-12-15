import type { ComponentProps } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

export function NativeSelect({
  className,
  wrapperClassName,
  size = "md",
  ...props
}: Omit<ComponentProps<"select">, "multiple" | "size"> & {
  wrapperClassName?: string;
  size?: "sm" | "md";
}) {
  return (
    <span className={cn("relative inline-flex min-w-0", wrapperClassName)}>
      <select
        {...props}
        className={cn(
          size === "sm"
            ? "h-(--sc-ctrl-h-sm) min-w-0 flex-1 appearance-none rounded-md border border-input bg-card py-0 pr-7 pl-(--sc-ctrl-px-sm-icon) text-sm leading-none text-foreground"
            : "h-(--sc-ctrl-h-md) min-w-0 flex-1 appearance-none rounded-md border border-input bg-card py-0 pr-7 pl-(--sc-ctrl-px-md-icon) text-sm leading-none text-foreground",
          className,
        )}
      />
      <ChevronDown
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 right-2 size-3.5 -translate-y-1/2 text-muted-foreground"
      />
    </span>
  );
}
