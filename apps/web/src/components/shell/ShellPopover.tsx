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
  "flex h-11 shrink-0 items-center gap-2 border-b border-border px-3.5 text-xs";

export function ShellPopover({
  id,
  label,
  open,
  onOpenChange,
  trigger,
  children,
}: {
  id: "jobs" | "notifications";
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
    <Popover open={open} onOpenChange={onOpenChange} modal={false}>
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
        className="z-notification flex h-[min(480px,var(--available-height))] w-[min(420px,var(--available-width))] min-w-0 origin-(--transform-origin) flex-col overflow-hidden overscroll-contain rounded-md border border-border bg-popover text-popover-foreground shadow-lg outline-none sc-popover-surface"
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}
