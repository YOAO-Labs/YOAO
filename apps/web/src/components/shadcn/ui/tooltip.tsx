import {
  Tooltip as SdkTooltip,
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
  instant = false,
  children,
  ...props
}: Omit<ComponentProps<typeof SdkTooltipContent>, "className" | "children"> & {
  className?: string;
  instant?: boolean;
  children: ReactNode;
}) {
  return (
    <SdkTooltipContent
      data-tooltip-instant={instant ? "" : undefined}
      className={cn(
        "z-tooltip w-fit max-w-[min(24rem,var(--available-width))] origin-(--transform-origin) rounded-md border border-border bg-popover px-2 py-1 text-xs leading-snug text-balance text-popover-foreground shadow-md sc-tooltip-surface",
        className,
      )}
      {...props}
    >
      {children}
    </SdkTooltipContent>
  );
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
