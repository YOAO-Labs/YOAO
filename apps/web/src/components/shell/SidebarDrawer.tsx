import type { ReactNode } from "react";
import { Drawer, DrawerBackdrop, DrawerContent } from "@ui-sdk/react/drawer";
import { SHEET_PHYSICS } from "@/components/shadcn/ui/dialog-surface";

interface SidebarDrawerProps {
  open: boolean;
  onClose: () => void;
  onBack?: () => void;
  label: string;
  children: ReactNode;
}

export function SidebarDrawer({ open, onClose, onBack, label, children }: SidebarDrawerProps) {
  return (
    <Drawer
      open={open}
      side="left"
      driver="pointer"
      physics={SHEET_PHYSICS}
      onOpenChange={(next, details) => {
        if (next) return;
        if (details.reason === "escape-key" && onBack) {
          details.cancel();
          onBack();
        } else {
          onClose();
        }
      }}
    >
      <DrawerBackdrop className="fixed inset-0 z-app-drawer-backdrop m-0 h-full w-full border-0 bg-black/40 p-0" />
      <DrawerContent
        id="shell-navigation-drawer"
        aria-label={label}
        finalFocus="#shell-navigation-trigger"
        className="z-app-drawer h-dvh w-80 max-w-full overflow-hidden overscroll-contain bg-card shadow-xl outline-none"
      >
        {children}
      </DrawerContent>
    </Drawer>
  );
}
