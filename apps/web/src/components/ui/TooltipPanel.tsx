import type { ComponentProps, ReactNode } from "react";
import { Tooltip, TooltipContent } from "@/components/shadcn/ui/tooltip";

export default function TooltipPanel({
  anchor,
  side,
  onClose,
  onEnter,
  onLeave,
  children,
}: {
  anchor: HTMLElement;
  side: ComponentProps<typeof TooltipContent>["side"];
  onClose: () => void;
  onEnter: () => void;
  onLeave: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <TooltipContent anchor={anchor} side={side} onPointerEnter={onEnter} onPointerLeave={onLeave}>
        {children}
      </TooltipContent>
    </Tooltip>
  );
}
