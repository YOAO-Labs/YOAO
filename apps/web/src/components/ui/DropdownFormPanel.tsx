import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { PopoverClose } from "@ui-sdk/react/popover";
import { useRef, type ReactNode } from "react";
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
  onClose: () => void;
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
  onClose,
  content,
  items,
  footer,
}: Props) {
  const panel = useRef<HTMLDivElement>(null);
  const close = () => {
    if (panel.current?.contains(document.activeElement)) anchor?.focus({ preventScroll: true });
    onClose();
  };
  return (
    <Popover
      open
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
        else onClose();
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
                    "flex w-full items-center gap-2 rounded-sm px-2.5 py-2 text-left text-sm text-muted-foreground enabled:hover:bg-accent disabled:opacity-50",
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
