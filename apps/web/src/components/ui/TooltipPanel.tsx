import { useEffect, useLayoutEffect, useRef, type ComponentProps, type ReactNode } from "react";
import { Tooltip, TooltipContent } from "@/components/shadcn/ui/tooltip";

export default function TooltipPanel({
  anchor,
  side,
  open = true,
  instant = false,
  onClose,
  onCloseComplete,
  onMountedChange,
  onEnter,
  onLeave,
  children,
}: {
  anchor: HTMLElement;
  side: ComponentProps<typeof TooltipContent>["side"];
  open?: boolean;
  instant?: boolean;
  onClose: () => void;
  onCloseComplete?: () => void;
  onMountedChange?: (mounted: boolean) => void;
  onEnter: () => void;
  onLeave: () => void;
  children: ReactNode;
}) {
  const wasOpen = useRef(open);

  useLayoutEffect(() => {
    onMountedChange?.(true);
    return () => onMountedChange?.(false);
  }, [onMountedChange]);

  useEffect(() => {
    if (open) {
      wasOpen.current = true;
    } else if (!wasOpen.current) {
      onCloseComplete?.();
    }
  }, [open, onCloseComplete]);

  return (
    <Tooltip
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      onOpenChangeComplete={(next) => {
        if (!next) onCloseComplete?.();
      }}
    >
      <TooltipContent
        anchor={anchor}
        side={side}
        instant={instant}
        onPointerEnter={onEnter}
        onPointerLeave={onLeave}
      >
        {children}
      </TooltipContent>
    </Tooltip>
  );
}
