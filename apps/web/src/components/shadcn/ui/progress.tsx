import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

export function Progress({ className, max = 100, ...props }: ComponentProps<"progress">) {
  return (
    <progress
      data-slot="progress"
      max={max}
      className={cn(
        "h-2 w-full appearance-none overflow-hidden rounded-full border-0 bg-primary/20 [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-transparent [&::-webkit-progress-value]:bg-primary",
        className,
      )}
      {...props}
    />
  );
}
