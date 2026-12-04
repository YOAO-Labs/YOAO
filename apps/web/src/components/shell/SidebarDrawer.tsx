import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { useEffect, type CSSProperties, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { Drawer, DrawerBackdrop, DrawerContent } from "@ui-sdk/react/drawer";

import { useElementStyle } from "../ui/useElementStyle";

interface SidebarDrawerProps {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  width?: number;
}

export function SidebarDrawer({ open, onClose, children, width = 240 }: SidebarDrawerProps) {
  const location = useLocation();
  const panelRef = useElementStyle<HTMLDivElement>({
    "--sidebar-drawer-width": width,
  } as CSSProperties);

  useEffect(() => {
    if (open) onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname]);

  return (
    <Drawer
      open={open}
      side="left"
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DrawerBackdrop className="fixed inset-0 z-app-drawer-backdrop bg-black/40 transition-opacity duration-[220ms] ease-out" />
      <DrawerContent
        render={<ScrollArea />}
        ref={panelRef}
        aria-label="导航菜单"
        className="fixed left-0 top-0 z-app-drawer h-screen w-[var(--sidebar-drawer-width)] overflow-auto border-r border-border bg-background shadow-xl outline-none"
      >
        {children}
      </DrawerContent>
    </Drawer>
  );
}
