import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { DropdownMenu, DropdownMenuContent } from "@/components/shadcn/ui/dropdown-menu";

type Props = ComponentProps<typeof DropdownMenuContent> & {
  trigger: HTMLElement | null;
  open?: boolean;
  onClose: () => void;
  onCloseComplete?: () => void;
  onMountedChange?: (mounted: boolean) => void;
  initialFocus?: "first" | "last";
};

function swallowPairedMouseDown() {
  const swallow = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    cleanup();
  };
  const timer = window.setTimeout(cleanup, 0);
  function cleanup() {
    window.clearTimeout(timer);
    window.removeEventListener("mousedown", swallow, true);
    window.removeEventListener("pointerup", cleanup, true);
  }
  window.addEventListener("mousedown", swallow, true);
  window.addEventListener("pointerup", cleanup, true);
}

export function OpenMenuSurface({
  trigger,
  anchor,
  open,
  onClose,
  onCloseComplete,
  onMountedChange,
  initialFocus = "first",
  ...props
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

  useLayoutEffect(() => {
    if (!isOpen) return;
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
  }, [initialFocus, isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onOutsideCanvasPointerDown = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (panel.current?.contains(target)) return;
      if (anchor instanceof HTMLElement && anchor.contains(target)) return;
      if (
        target.closest("[data-workbench-canvas]") &&
        !target.closest(
          'button, [role="button"], [role="radio"], [role="tab"], a[href], input, textarea, select',
        )
      ) {
        event.preventDefault();
        event.stopPropagation();
        swallowPairedMouseDown();
      }
    };
    document.addEventListener("pointerdown", onOutsideCanvasPointerDown, true);
    return () => document.removeEventListener("pointerdown", onOutsideCanvasPointerDown, true);
  }, [anchor, isOpen]);

  return (
    <DropdownMenu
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
        if (controlled) onClose();
        else setSelfOpen(false);
      }}
      onOpenChangeComplete={(next) => {
        if (next) return;
        if (!controlled) onClose();
        onCloseComplete?.();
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
