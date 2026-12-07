import type { ComponentProps, ReactNode } from "react";
import { XIcon } from "lucide-react";
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose as SheetClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DrawerTrigger as SheetTrigger,
} from "@ui-sdk/react/drawer";

import { cn } from "@/lib/utils";
import { dialogContainer, DRAWER_BACKDROP_CLASS, SHEET_PHYSICS } from "./dialog-surface";

function Sheet({ container, side = "right", physics, ...props }: ComponentProps<typeof Drawer>) {
  return (
    <Drawer
      container={dialogContainer(container)}
      side={side}
      driver="pointer"
      physics={physics ?? SHEET_PHYSICS}
      {...props}
    />
  );
}

function SheetContent({
  className,
  children,
  showCloseButton = true,
  closeButtonLabel = "关闭",
  closeButtonClassName,
  ...props
}: ComponentProps<typeof DrawerContent> & {
  className?: string;
  children?: ReactNode;
  showCloseButton?: boolean;
  closeButtonLabel?: string;
  closeButtonClassName?: string;
}) {
  return (
    <>
      <DrawerBackdrop className={DRAWER_BACKDROP_CLASS} />
      <DrawerContent
        data-modal=""
        data-drawer-no-drag=""
        className={({ side }) =>
          cn(
            "z-modal m-0 flex flex-col gap-4 overscroll-contain bg-popover text-popover-foreground shadow-lg outline-none",
            side === "right" && "h-full w-3/4 border-l sm:max-w-sm",
            side === "left" && "h-full w-3/4 border-r sm:max-w-sm",
            side === "top" && "w-full border-b",
            side === "bottom" && "w-full border-t",
            className,
          )
        }
        {...props}
      >
        {children}
        {showCloseButton && (
          <SheetClose
            className={cn(
              "absolute top-4 right-4 rounded-xs text-muted-foreground transition-colors hover:text-foreground disabled:pointer-events-none",
              closeButtonClassName,
            )}
          >
            <XIcon className="size-4" />
            <span className="sr-only">{closeButtonLabel}</span>
          </SheetClose>
        )}
      </DrawerContent>
    </>
  );
}

function SheetHeader({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      className={cn("flex flex-col gap-1.5 p-4", className)}
      {...props}
    />
  );
}

function SheetFooter({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn("mt-auto flex flex-col gap-2 p-4", className)}
      {...props}
    />
  );
}

function SheetTitle({
  className,
  ...props
}: ComponentProps<typeof DrawerTitle> & { className?: string }) {
  return (
    <DrawerTitle
      className={cn("text-heading font-semibold text-foreground", className)}
      {...props}
    />
  );
}

function SheetDescription({
  className,
  ...props
}: ComponentProps<typeof DrawerDescription> & { className?: string }) {
  return (
    <DrawerDescription className={cn("text-sm text-muted-foreground", className)} {...props} />
  );
}

export {
  Sheet,
  SheetTrigger,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetFooter,
  SheetTitle,
  SheetDescription,
};
