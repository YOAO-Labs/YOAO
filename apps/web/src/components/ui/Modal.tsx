import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { useRef, type ReactNode, type RefObject } from "react";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/shadcn/ui/dialog";
import type { DialogSurfaceRole } from "@/components/shadcn/ui/dialog-surface";
import { Icon } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";
import { useElementStyle } from "./useElementStyle";

interface ModalProps {
  open: boolean;
  onClose: () => void;
  onOpenChangeComplete?: (open: boolean) => void;
  surfaceRole?: DialogSurfaceRole;
  title?: ReactNode;
  width?: number;
  backdropBlur?: boolean;
  container?: HTMLElement | null;
  containerRef?: RefObject<HTMLElement | null>;
  stopEscapePropagation?: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  footer?: ReactNode;
  children: ReactNode;
}

export function Modal({
  open,
  onClose,
  onOpenChangeComplete,
  surfaceRole = "modal",
  title,
  width = 560,
  backdropBlur = true,
  container,
  containerRef,
  stopEscapePropagation = false,
  returnFocusRef,
  initialFocusRef,
  footer,
  children,
}: ModalProps) {
  const contentRef = useElementStyle<HTMLDivElement>({ width });
  const backdropRef = useRef<HTMLDivElement>(null);
  const portalContainer = containerRef?.current ?? container;

  return (
    <Dialog
      open={open}
      container={portalContainer}
      onOpenChangeComplete={onOpenChangeComplete}
      onOpenChange={(next, details) => {
        if (next) return;
        if (details.reason === "escape-key" && stopEscapePropagation) {
          details.event?.stopPropagation();
        }
        const target = details.event?.target;
        if (
          details.reason === "outside-press" &&
          target instanceof Element &&
          target !== backdropRef.current &&
          target.closest('[role="dialog"], [role="alertdialog"]')
        ) {
          details.cancel();
          return;
        }
        onClose();
      }}
    >
      <DialogContent
        ref={contentRef}
        showCloseButton={false}
        surfaceRole={surfaceRole}
        initialFocus={initialFocusRef && (() => initialFocusRef.current)}
        finalFocus={returnFocusRef && (() => returnFocusRef.current)}
        overlayProps={{
          ref: backdropRef,
          "data-testid": "modal-overlay",
          className: cn("bg-black/40", backdropBlur && "backdrop-blur-overlay"),
        }}
        className="flex max-h-[calc(100vh-48px)] max-w-[calc(100%-48px)] flex-col gap-0 overflow-hidden rounded-xl border-border p-0 sm:max-w-[calc(100%-48px)]"
      >
        {title !== undefined ? (
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-(--sc-pad-panel) py-(--sc-pad-panel-bar-y)">
            <DialogTitle className="min-w-0 break-words text-foreground workbench:leading-[var(--sc-leading-md)]">
              {title}
            </DialogTitle>
            <DialogClose
              aria-label="关闭"
              className="inline-flex size-7 shrink-0 appearance-none items-center justify-center rounded-md border-0 bg-transparent p-0 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <Icon name="x" size={16} />
            </DialogClose>
          </div>
        ) : (
          <DialogTitle className="sr-only">对话框</DialogTitle>
        )}
        <ScrollArea className="min-h-0 overflow-y-auto overscroll-contain p-(--sc-pad-panel)">
          {children}
        </ScrollArea>
        {footer != null && (
          <div className="shrink-0 border-t border-border px-(--sc-pad-panel) py-(--sc-pad-panel-bar-y)">
            {footer}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
