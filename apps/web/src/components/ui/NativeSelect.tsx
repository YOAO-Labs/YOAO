import type { ComponentProps } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

export function NativeSelect({
  className,
  wrapperClassName,
  ...props
}: Omit<ComponentProps<"select">, "multiple" | "size"> & { wrapperClassName?: string }) {
  return (
    <span className={cn("relative inline-flex min-w-0", wrapperClassName)}>
      <select
        {...props}
        className={cn(
          "min-w-0 flex-1 appearance-none rounded-md border border-border bg-background py-2 pr-7 pl-2.5 text-sm text-foreground",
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
