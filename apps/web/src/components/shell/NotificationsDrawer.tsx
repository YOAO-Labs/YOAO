import type { ComponentPropsWithRef, ReactElement, ReactNode } from "react";
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerTitle,
  DrawerTrigger,
} from "@ui-sdk/react/drawer";
import { dialogContainer, SHEET_PHYSICS } from "@/components/shadcn/ui/dialog-surface";
import { Icon } from "@/components/ui/Icon";

export const NOTIFICATIONS_DRAWER_HEADER_CLASS =
  "flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-(--sc-pad-panel) text-sm";

export function isInsideNestedCombobox(event?: Event): boolean {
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

export function NotificationsDrawer({
  id,
  label,
  open,
  onOpenChange,
  trigger,
  headerActions,
  children,
}: {
  id: "notifications";
  label: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactElement<ComponentPropsWithRef<"button">>;
  headerActions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Drawer
      open={open}
      side="right"
      driver="pointer"
      physics={SHEET_PHYSICS}
      container={dialogContainer()}
      onOpenChange={(nextOpen, details) => {
        if (
          !nextOpen &&
          details.reason === "outside-press" &&
          (isInsideNestedCombobox(details.event) ||
            Boolean(document.activeElement?.closest('[data-slot="combobox-content"]')))
        ) {
          details.cancel();
          return;
        }
        onOpenChange(nextOpen);
      }}
    >
      <DrawerTrigger render={trigger}>{trigger.props.children}</DrawerTrigger>
      <DrawerBackdrop
        data-testid="notifications-drawer-backdrop"
        className="fixed inset-0 z-notification-backdrop m-0 h-full w-full border-0 bg-black/40 p-0"
      />
      <DrawerContent
        data-shell-popover={id}
        data-testid="notifications-drawer"
        data-drawer-no-drag=""
        className="z-notification m-0 flex h-dvh w-[min(420px,100vw)] sm:max-w-[420px] flex-col gap-0 overflow-hidden overscroll-contain rounded-none border-s border-border bg-popover p-0 text-popover-foreground shadow-xl outline-none"
      >
        <div className={NOTIFICATIONS_DRAWER_HEADER_CLASS}>
          <DrawerTitle className="m-0 text-sm font-semibold text-foreground">{label}</DrawerTitle>
          <div className="flex shrink-0 items-center gap-1">
            {headerActions}
            <DrawerClose
              aria-label="关闭通知"
              title="关闭通知"
              data-testid="notifications-drawer-close"
              className="inline-flex size-7 shrink-0 cursor-pointer appearance-none items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <Icon name="x" size={14} />
            </DrawerClose>
          </div>
        </div>
        {children}
      </DrawerContent>
    </Drawer>
  );
}
