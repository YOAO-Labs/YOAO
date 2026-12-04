import { lazy } from "react";
import { DeferredPopup } from "./DeferredPopup";
import type { DropdownItem } from "./DropdownMenu";

const ActionMenuPanel = lazy(() => import("./ActionMenuPanel"));

interface ContextMenuProps {
  open: boolean;
  x: number;
  y: number;
  items: DropdownItem[];
  trigger: HTMLElement | null;
  onClose: () => void;
}

export function ContextMenu({ open, x, y, items, trigger, onClose }: ContextMenuProps) {
  if (!open) return null;
  return (
    <DeferredPopup cancel={onClose}>
      <ActionMenuPanel
        anchor={{ x, y }}
        trigger={trigger}
        label="画布操作"
        align="start"
        sideOffset={0}
        className="z-overlay-high min-w-[190px]"
        items={items}
        onClose={onClose}
      />
    </DeferredPopup>
  );
}
