import {
  Popover,
  PopoverContent as SdkPopoverContent,
  PopoverDescription as SdkPopoverDescription,
  PopoverTitle as SdkPopoverTitle,
  PopoverTrigger,
} from "@ui-sdk/react/popover";
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

function PopoverContent({
  className,
  align = "center",
  sideOffset = 4,
  ...props
}: Omit<ComponentProps<typeof SdkPopoverContent>, "className"> & { className?: string }) {
  return (
    <SdkPopoverContent
      align={align}
      sideOffset={sideOffset}
      className={cn(
        "z-popover w-72 origin-(--transform-origin) overscroll-contain rounded-md border bg-popover p-(--sc-pad-box-x) text-popover-foreground shadow-md outline-hidden sc-popover-surface",
        className,
      )}
      {...props}
    />
  );
}

function PopoverHeader({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="popover-header"
      className={cn("flex flex-col gap-1 text-sm", className)}
      {...props}
    />
  );
}

function PopoverTitle({ className, ...props }: ComponentProps<"h2">) {
  return <SdkPopoverTitle className={cn("font-medium", className)} {...props} />;
}

function PopoverDescription({ className, ...props }: ComponentProps<"p">) {
  return <SdkPopoverDescription className={cn("text-muted-foreground", className)} {...props} />;
}

export { Popover, PopoverTrigger, PopoverContent, PopoverHeader, PopoverTitle, PopoverDescription };
