import { useLayoutEffect, useRef, type ComponentProps } from "react";
import { DropdownMenu, DropdownMenuContent } from "@/components/shadcn/ui/dropdown-menu";

type Props = ComponentProps<typeof DropdownMenuContent> & {
  trigger: HTMLElement | null;
  onClose: () => void;
  initialFocus?: "first" | "last";
};

export function OpenMenuSurface({
  trigger,
  anchor,
  onClose,
  initialFocus = "first",
  ...props
}: Props) {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = panel.current;
    if (!node) return;
    const items = node.querySelectorAll<HTMLElement>(
      '[role^="menuitem"]:not([aria-disabled="true"])',
    );
    const target =
      initialFocus === "last"
        ? items[items.length - 1]
        : (node.querySelector<HTMLElement>('[data-active]:not([aria-disabled="true"])') ??
          items[0]);
    (target ?? node).focus({ preventScroll: true });
  }, [initialFocus]);

  return (
    <DropdownMenu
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
          anchor instanceof HTMLElement &&
          target instanceof Node &&
          anchor.contains(target)
        ) {
          details.cancel();
          return;
        }
        if (
          (details.reason === "escape-key" ||
            details.reason === "item-press" ||
            (details.event instanceof KeyboardEvent && details.event.key === "Tab")) &&
          panel.current?.contains(document.activeElement)
        ) {
          trigger?.focus({ preventScroll: true });
        }
        onClose();
      }}
    >
      <DropdownMenuContent
        ref={panel}
        anchor={anchor}
        finalFocus={trigger ?? "none"}
        collisionPadding={8}
        data-workbench-tool-menu=""
        {...props}
      />
    </DropdownMenu>
  );
}
