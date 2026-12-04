import {
  Tooltip as SdkTooltip,
  TooltipArrow,
  TooltipContent as SdkTooltipContent,
  TooltipTrigger,
} from "@ui-sdk/react/tooltip";
import { createContext, useContext, type ComponentProps, type ReactNode } from "react";

import { cn } from "@/lib/utils";

const TooltipDelay = createContext(0);

function TooltipProvider({ delay = 0, children }: { delay?: number; children: ReactNode }) {
  return <TooltipDelay.Provider value={delay}>{children}</TooltipDelay.Provider>;
}

function Tooltip(props: ComponentProps<typeof SdkTooltip>) {
  const delay = useContext(TooltipDelay);
  return <SdkTooltip delay={delay} {...props} />;
}

function TooltipContent({
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof SdkTooltipContent>, "className" | "children"> & {
  className?: string;
  children: ReactNode;
}) {
  return (
    <SdkTooltipContent
      className={cn(
        "z-tooltip w-fit max-w-[min(24rem,var(--available-width))] origin-(--transform-origin) rounded-md border border-border bg-popover px-3 py-1.5 text-xs text-balance text-popover-foreground shadow-md motion-safe:data-open:animate-in motion-safe:data-open:fade-in-0 motion-safe:data-open:zoom-in-95 motion-safe:data-closed:animate-out motion-safe:data-closed:fade-out-0",
        className,
      )}
      {...props}
    >
      {children}
      <TooltipArrow className="size-2 rotate-45 border border-border bg-popover" />
    </SdkTooltipContent>
  );
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
