import type { ComponentProps } from "react";
import {
  ScrollArea as ScrollRoot,
  ScrollAreaContent,
  ScrollAreaScrollbar,
  ScrollAreaThumb,
  ScrollAreaViewport,
} from "@ui-sdk/react/scroll-area";

import { cn } from "@/lib/utils";

export function ScrollArea({ className, children, ...props }: ComponentProps<"div">) {
  return (
    <ScrollRoot type="hover" className={cn("relative", className)} {...props}>
      <ScrollAreaViewport className="size-full rounded-[inherit] outline-none focus-visible:ring-ring/50 focus-visible:ring-[3px]">
        <ScrollAreaContent>{children}</ScrollAreaContent>
      </ScrollAreaViewport>
      <ScrollAreaScrollbar className="h-full w-2.5 touch-none p-px opacity-0 transition-opacity select-none data-visible:opacity-100">
        <ScrollAreaThumb className="block w-full rounded-full bg-border" />
      </ScrollAreaScrollbar>
    </ScrollRoot>
  );
}
