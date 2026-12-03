import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { Popover, PopoverContent } from "@ui-sdk/react/popover";

const OPEN_EVENT = "shell:popover-open";

export interface ShellPopoverPanelProps {
  id: "performance" | "jobs" | "notifications";
  label: string;
  onClose: () => void;
  children: ReactNode;
}

export default function ShellPopoverPanel({
  id,
  label,
  onClose,
  children,
}: ShellPopoverPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const topbar = document.querySelector("[data-app-topbar]");
  const closeRef = useRef(onClose);

  useLayoutEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const onAnotherOpen = (event: Event) => {
      if ((event as CustomEvent<HTMLElement>).detail !== panel) closeRef.current();
    };
    document.addEventListener(OPEN_EVENT, onAnotherOpen);
    document.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: panel }));
    return () => {
      document.removeEventListener(OPEN_EVENT, onAnotherOpen);
    };
  }, [id]);

  return (
    <Popover
      open
      modal={false}
      onOpenChange={(next, details) => {
        if (next) return;
        if (details.reason === "focus-out") {
          details.cancel();
          return;
        }
        const trigger = document.querySelector<HTMLButtonElement>(
          `[data-shell-popover-trigger="${id}"]`,
        );
        const target = details.event?.target;
        if (
          details.reason === "outside-press" &&
          target instanceof Node &&
          trigger?.contains(target)
        ) {
          details.cancel();
          return;
        }
        closeRef.current();
        if (details.reason === "escape-key") {
          trigger?.focus();
        }
      }}
    >
      <PopoverContent
        ref={panelRef}
        container={document.body}
        anchor={topbar ?? undefined}
        align="end"
        sideOffset={12}
        collisionPadding={12}
        id={`shell-popover-${id}`}
        aria-label={label}
        data-shell-popover={id}
        initialFocus="none"
        finalFocus={`[data-shell-popover-trigger="${id}"]`}
        className={`z-notification flex w-[min(420px,calc(100vw-24px))] min-w-0 flex-col overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-lg outline-none ${
          topbar
            ? "h-[min(480px,var(--available-height))]"
            : "fixed right-3 top-[60px] h-[min(480px,calc(100dvh-72px))]"
        }`}
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}
