import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { PopoverClose } from "@ui-sdk/react/popover";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Popover, PopoverContent } from "@/components/shadcn/ui/popover";
import { cn } from "@/lib/utils";
import type { DropdownItem } from "./DropdownMenu";
import { ActionLabel } from "./ActionLabel";

interface Props {
  id: string;
  labelledBy: string;
  label?: string;
  anchor: HTMLElement | null;
  align?: "start" | "end";
  className?: string;
  open?: boolean;
  onClose: () => void;
  onCloseComplete?: () => void;
  onMountedChange?: (mounted: boolean) => void;
  content?: (ctx: { close: () => void; Close: typeof PopoverClose }) => ReactNode;
  items?: DropdownItem[];
  footer?: ReactNode;
}

export default function DropdownFormPanel({
  id,
  labelledBy,
  label,
  anchor,
  align = "end",
  className,
  open,
  onClose,
  onCloseComplete,
  onMountedChange,
  content,
  items,
  footer,
}: Props) {
  const [selfOpen, setSelfOpen] = useState(true);
  const controlled = open !== undefined;
  const isOpen = controlled ? open : selfOpen;
  const panel = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(isOpen);

  useLayoutEffect(() => {
    onMountedChange?.(true);
    return () => onMountedChange?.(false);
  }, [onMountedChange]);

  useEffect(() => {
    if (isOpen) {
      wasOpen.current = true;
    } else if (!wasOpen.current) {
      if (!controlled) onClose();
      onCloseComplete?.();
    }
  }, [controlled, isOpen, onClose, onCloseComplete]);

  const requestClose = () => {
    if (controlled) onClose();
    else setSelfOpen(false);
  };

  const close = () => {
    if (panel.current?.contains(document.activeElement)) anchor?.focus({ preventScroll: true });
    requestClose();
  };

  return (
    <Popover
      open={isOpen}
      modal={false}
      onOpenChange={(next, details) => {
        if (next) return;
        const event = details.event;
        if (event instanceof KeyboardEvent && (event.isComposing || event.keyCode === 229)) {
          details.cancel();
          return;
        }
        const target = event?.target;
        if (
          (details.reason === "outside-press" || details.reason === "focus-out") &&
          target instanceof Node &&
          anchor?.contains(target)
        ) {
          details.cancel();
          return;
        }
        if (details.reason === "escape-key" || details.reason === "close-press") close();
        else requestClose();
      }}
      onOpenChangeComplete={(next) => {
        if (next) return;
        if (!controlled) onClose();
        onCloseComplete?.();
      }}
    >
      <PopoverContent
        render={<ScrollArea />}
        ref={panel}
        id={id}
        anchor={anchor}
        align={align}
        collisionPadding={8}
        aria-label={label}
        aria-labelledby={label ? undefined : labelledBy}
        finalFocus={anchor ?? "none"}
        data-workbench-tool-menu=""
        className={cn(
          "w-auto min-w-[180px] max-h-(--available-height) overflow-y-auto p-1",
          className,
        )}
      >
        {content
          ? content({ close, Close: PopoverClose })
          : items?.map((item) =>
              item.divider ? (
                <hr key={item.id} className="my-1 border-border" />
              ) : (
                <PopoverClose
                  key={item.id}
                  disabled={item.disabled}
                  onClick={() => item.onSelect?.()}
                  className={cn(
                    "flex min-h-(--sc-ctrl-h-sm) w-full items-center gap-2 rounded-sm px-(--sc-ctrl-px-sm) py-1 text-left text-sm text-muted-foreground enabled:hover:bg-accent disabled:opacity-50",
                    item.active && "bg-selected font-semibold text-foreground",
                  )}
                >
                  <ActionLabel item={item} />
                </PopoverClose>
              ),
            )}
        {footer}
      </PopoverContent>
    </Popover>
  );
}
