import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { useLayoutEffect, type ReactNode, type RefObject } from "react";
import { Popover, PopoverContent } from "@/components/shadcn/ui/popover";
import { cn } from "@/lib/utils";
import styles from "./ContextToolbar.module.css";

interface Props {
  id: string;
  label: string;
  open: boolean;
  compact: boolean;
  anchor: HTMLElement | null;
  panelRef: RefObject<HTMLDivElement | null>;
  onReady: () => void;
  onClose: (restoreFocus: boolean) => void;
  children: ReactNode;
}

export default function ContextToolbarPanel({
  id,
  label,
  open,
  compact,
  anchor,
  panelRef,
  onReady,
  onClose,
  children,
}: Props) {
  useLayoutEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (panel && !panel.contains(panel.ownerDocument.activeElement)) {
      panel.focus({ preventScroll: true });
    }
    const stage = anchor?.offsetParent;
    const measure = () => {
      if (!panel || !anchor || !stage) return;
      const height =
        stage.getBoundingClientRect().bottom - anchor.getBoundingClientRect().bottom - 12;
      panel.style.setProperty("--toolbar-stage-height", `${Math.max(0, height)}px`);
    };
    measure();
    const observer = stage ? new ResizeObserver(measure) : null;
    if (stage) observer?.observe(stage);
    const frame = requestAnimationFrame(onReady);
    return () => {
      observer?.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [open, anchor, panelRef, onReady]);

  return (
    <Popover
      open={open}
      modal={false}
      onOpenChange={(next, details) => {
        if (next) return;
        const event = details.event;
        const outside = details.reason === "outside-press" || details.reason === "focus-out";
        const target =
          event instanceof FocusEvent && event.type === "focusout"
            ? event.relatedTarget
            : event?.target;
        const dialog =
          target instanceof Element
            ? target.closest('[data-modal], [role="dialog"], [role="alertdialog"]')
            : null;
        if (
          (outside && dialog && dialog !== panelRef.current) ||
          (event instanceof KeyboardEvent && (event.isComposing || event.keyCode === 229))
        ) {
          details.cancel();
          return;
        }
        onClose(!outside);
      }}
    >
      <PopoverContent
        render={<ScrollArea />}
        id={`${id}-settings-panel`}
        ref={panelRef}
        anchor={anchor}
        align="center"
        sideOffset={0}
        collisionPadding={12}
        initialFocus="none"
        finalFocus="none"
        aria-label={`${label} 设置`}
        aria-hidden={!open || undefined}
        inert={!open}
        data-workbench-context-toolbar
        data-testid={`${id}-toolbar`}
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        className={cn(
          "pointer-events-auto cursor-default z-workbench-top flex w-[min(42rem,calc(var(--anchor-width)-1.5rem))] max-w-(--available-width) max-h-[min(var(--available-height),var(--toolbar-stage-height,100dvh))] flex-col gap-3 overflow-y-auto overscroll-contain rounded-2xl border border-border bg-card px-3 py-3 shadow-lg",
          compact && "w-[min(28rem,calc(var(--anchor-width)-1.5rem))]",
          styles.panel,
        )}
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}
