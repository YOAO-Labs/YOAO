import type { ComponentProps, ReactNode } from "react";
import { XIcon } from "lucide-react";
import {
  Dialog as DialogRoot,
  DialogBackdrop,
  DialogClose,
  DialogContent as Content,
  DialogDescription as Description,
  DialogTitle as Title,
  DialogTrigger,
} from "@ui-sdk/react/dialog";

import { cn } from "@/lib/utils";
import { Button } from "@/components/shadcn/ui/button";
import { dialogContainer, DIALOG_BACKDROP_CLASS, type DialogSurfaceRole } from "./dialog-surface";

function Dialog({ container, ...props }: ComponentProps<typeof DialogRoot>) {
  return <DialogRoot container={dialogContainer(container)} {...props} />;
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  surfaceRole = "modal",
  overlayProps,
  ...props
}: ComponentProps<typeof Content> & {
  className?: string;
  children?: ReactNode;
  showCloseButton?: boolean;
  surfaceRole?: DialogSurfaceRole;
  overlayProps?: ComponentProps<"div"> & { [key: `data-${string}`]: string };
}) {
  return (
    <>
      <DialogBackdrop
        {...overlayProps}
        data-surface-role={surfaceRole}
        className={cn(DIALOG_BACKDROP_CLASS, overlayProps?.className)}
      />
      <Content
        data-modal=""
        data-surface-role={surfaceRole}
        className={cn(
          "fixed inset-auto top-1/2 left-1/2 z-modal m-0 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-3 rounded-lg border bg-popover p-(--sc-pad-panel) text-popover-foreground shadow-lg outline-none sc-dialog-surface sm:max-w-lg",
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogClose className="absolute top-3 right-3 rounded-xs text-muted-foreground transition-colors hover:text-foreground disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4">
            <XIcon />
            <span className="sr-only">关闭</span>
          </DialogClose>
        )}
      </Content>
    </>
  );
}

function DialogHeader({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-2 text-center sm:text-left", className)}
      {...props}
    />
  );
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: ComponentProps<"div"> & {
  showCloseButton?: boolean;
}) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", className)}
      {...props}
    >
      {children}
      {showCloseButton && <DialogClose render={<Button variant="outline" />}>关闭</DialogClose>}
    </div>
  );
}

function DialogTitle({
  className,
  ...props
}: ComponentProps<typeof Title> & { className?: string }) {
  return (
    <Title
      className={cn("text-heading font-semibold workbench:leading-none", className)}
      {...props}
    />
  );
}

function DialogDescription({
  className,
  ...props
}: ComponentProps<typeof Description> & { className?: string }) {
  return <Description className={cn("text-sm text-body", className)} {...props} />;
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
};
