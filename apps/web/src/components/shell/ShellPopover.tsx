import {
  cloneElement,
  useContext,
  type ComponentPropsWithRef,
  type ReactElement,
  type ReactNode,
} from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@ui-sdk/react/popover";
import { RailContext, RailDrawerPage } from "./RailUtilities";

export const SHELL_POPOVER_HEADER_CLASS =
  "flex h-11 shrink-0 items-center gap-2 border-b border-border px-(--sc-pad-panel) text-sm";

function isInsideNestedCombobox(event?: Event): boolean {
  if (!event) return false;
  if (typeof event.composedPath === "function") {
    for (const node of event.composedPath()) {
      if (node instanceof Element && node.closest('[data-slot="combobox-content"]')) return true;
    }
  }
  return (
    event.target instanceof Element &&
    Boolean(event.target.closest('[data-slot="combobox-content"]'))
  );
}

export function ShellPopover({
  id,
  label,
  open,
  onOpenChange,
  trigger,
  children,
}: {
  id: "notifications";
  label: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactElement<ComponentPropsWithRef<"button">>;
  children: ReactNode;
}) {
  const mode = useContext(RailContext)?.mode;
  if (mode === "drawer") {
    return (
      <>
        {cloneElement(trigger, { onClick: () => onOpenChange(!open) })}
        {open && <RailDrawerPage>{children}</RailDrawerPage>}
      </>
    );
  }
  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen, details) => {
        if (
          !nextOpen &&
          (details.reason === "outside-press" || details.reason === "focus-out") &&
          (isInsideNestedCombobox(details.event) ||
            (details.reason === "focus-out" &&
              document.activeElement?.closest('[data-slot="combobox-content"]')))
        ) {
          details.cancel();
          return;
        }
        onOpenChange(nextOpen);
      }}
      modal={false}
    >
      <PopoverTrigger render={trigger}>{trigger.props.children}</PopoverTrigger>
      <PopoverContent
        container={document.body}
        side={mode === "rail" ? "right" : "bottom"}
        align="end"
        sideOffset={8}
        collisionPadding={12}
        aria-label={label}
        data-shell-popover={id}
        initialFocus="content"
        className="z-notification flex h-[min(540px,var(--available-height))] w-[min(440px,var(--available-width))] min-w-0 origin-(--transform-origin) flex-col overflow-hidden overscroll-contain rounded-lg border border-transparent bg-popover text-popover-foreground outline-none surface-shadow-popover sc-popover-surface"
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}
