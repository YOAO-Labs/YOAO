import type { ComponentProps } from "react";
import {
  AlertDialog as AlertRoot,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent as Content,
  AlertDialogDescription as Description,
  AlertDialogTitle as Title,
  AlertDialogTrigger,
} from "@ui-sdk/react/alert-dialog";

import { cn } from "@/lib/utils";
import { buttonTextEdges, buttonVariants, type Button } from "@/components/shadcn/ui/button";
import { dialogContainer, DIALOG_BACKDROP_CLASS } from "./dialog-surface";

function AlertDialog({ container, ...props }: ComponentProps<typeof AlertRoot>) {
  return <AlertRoot container={dialogContainer(container)} {...props} />;
}

function AlertDialogContent({
  className,
  size = "default",
  overlayProps,
  ...props
}: ComponentProps<typeof Content> & {
  className?: string;
  size?: "default" | "sm";
  overlayProps?: ComponentProps<"div">;
}) {
  return (
    <>
      <AlertDialogBackdrop
        {...overlayProps}
        data-surface-role="modal"
        className={cn(DIALOG_BACKDROP_CLASS, overlayProps?.className)}
      />
      <Content
        data-modal=""
        data-surface-role="modal"
        data-size={size}
        className={cn(
          "group/alert-dialog-content fixed inset-auto top-1/2 left-1/2 z-modal m-0 grid max-h-[85dvh] w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-3 overflow-y-auto overscroll-contain rounded-lg border bg-popover p-(--sc-pad-panel) text-popover-foreground shadow-lg outline-none sc-dialog-surface data-[size=sm]:max-w-xs data-[size=default]:sm:max-w-lg",
          className,
        )}
        {...props}
      />
    </>
  );
}

function AlertDialogHeader({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-header"
      className={cn(
        "grid grid-rows-[auto_1fr] place-items-center gap-1.5 text-center has-data-[slot=alert-dialog-media]:grid-rows-[auto_auto_1fr] has-data-[slot=alert-dialog-media]:gap-x-6 sm:group-data-[size=default]/alert-dialog-content:place-items-start sm:group-data-[size=default]/alert-dialog-content:text-left sm:group-data-[size=default]/alert-dialog-content:has-data-[slot=alert-dialog-media]:grid-rows-[auto_1fr]",
        className,
      )}
      {...props}
    />
  );
}

function AlertDialogFooter({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 group-data-[size=sm]/alert-dialog-content:grid group-data-[size=sm]/alert-dialog-content:grid-cols-2 sm:flex-row sm:justify-end",
        className,
      )}
      {...props}
    />
  );
}

function AlertDialogTitle({
  className,
  ...props
}: ComponentProps<typeof Title> & { className?: string }) {
  return (
    <Title
      className={cn(
        "text-heading font-semibold sm:group-data-[size=default]/alert-dialog-content:group-has-data-[slot=alert-dialog-media]/alert-dialog-content:col-start-2",
        className,
      )}
      {...props}
    />
  );
}

function AlertDialogDescription({
  className,
  ...props
}: ComponentProps<typeof Description> & { className?: string }) {
  return <Description className={cn("text-sm text-body", className)} {...props} />;
}

function AlertDialogMedia({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-media"
      className={cn(
        "mb-2 inline-flex size-16 items-center justify-center rounded-md bg-muted sm:group-data-[size=default]/alert-dialog-content:row-span-2 *:[svg:not([class*='size-'])]:size-8",
        className,
      )}
      {...props}
    />
  );
}

type AnswerProps = ComponentProps<typeof AlertDialogClose> &
  Pick<ComponentProps<typeof Button>, "className" | "variant" | "size">;

function AlertDialogAction({
  className,
  variant = "default",
  size = "default",
  ...props
}: AnswerProps) {
  return (
    <AlertDialogClose
      value="confirm"
      data-text-edges={
        typeof props.children !== "function" ? buttonTextEdges(props.children) : undefined
      }
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}

function AlertDialogCancel({
  className,
  variant = "outline",
  size = "default",
  ...props
}: AnswerProps) {
  return (
    <AlertDialogClose
      data-text-edges={
        typeof props.children !== "function" ? buttonTextEdges(props.children) : undefined
      }
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}

export {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
  AlertDialogTrigger,
};
