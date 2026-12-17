import {
  createContext,
  useCallback,
  useContext,
  useState,
  type ComponentPropsWithRef,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Tooltip } from "@/components/ui/Tooltip";
import { cn } from "@/lib/utils";

export type RailUtility = "account";

interface RailContextValue {
  mode: "rail" | "drawer";
  active: RailUtility | null;
  slots: Record<RailUtility, HTMLDivElement | null>;
  drawerBody: HTMLDivElement | null;
  setUtility: (id: RailUtility, open: boolean) => void;
  dismissNavigation: () => void;
}

export const RailContext = createContext<RailContextValue | null>(null);

export interface RailUtilityState {
  mode: "standalone" | RailContextValue["mode"];
  open: boolean;
  setOpen: (open: boolean) => void;
  dismissNavigation: () => void;
}

export function useRailUtility(id: RailUtility): RailUtilityState {
  const rail = useContext(RailContext);
  const [standaloneOpen, setStandaloneOpen] = useState(false);
  const setUtility = rail?.setUtility;
  const setOpen = useCallback(
    (open: boolean) => (setUtility ? setUtility(id, open) : setStandaloneOpen(open)),
    [id, setUtility],
  );
  const closeStandalone = useCallback(() => setStandaloneOpen(false), []);
  return {
    mode: rail?.mode ?? "standalone",
    open: rail ? rail.active === id : standaloneOpen,
    setOpen,
    dismissNavigation: rail?.dismissNavigation ?? closeStandalone,
  };
}

interface RailUtilityTriggerProps extends ComponentPropsWithRef<"button"> {
  utility: RailUtility;
  label: string;
  shortLabel: string;
  open: boolean;
  active?: boolean;
  hasPopup?: "menu" | "dialog";
}

export function RailUtilityTrigger({
  utility,
  label,
  shortLabel,
  open,
  active = false,
  hasPopup = "dialog",
  children,
  className,
  ...buttonProps
}: RailUtilityTriggerProps) {
  const rail = useContext(RailContext);
  const drawer = rail?.mode === "drawer";
  const rtl = typeof document !== "undefined" && document.documentElement.dir === "rtl";
  const button = (
    <button
      type="button"
      aria-label={label}
      aria-haspopup={drawer ? undefined : hasPopup}
      aria-expanded={open}
      aria-controls={open && drawer ? "shell-utility-page" : undefined}
      data-shell-popover-trigger={utility}
      className={cn(
        "sc-press relative flex size-10 shrink-0 flex-col items-center justify-center gap-0.5 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
        drawer && "h-auto min-h-12 min-w-12 w-full px-1 py-1",
        (open || active) && "bg-selected text-foreground",
        active &&
          (drawer
            ? "before:absolute before:inset-y-2 before:start-0 before:w-0.5 before:rounded-full before:bg-foreground"
            : "before:absolute before:inset-y-2 before:-start-2 before:w-0.5 before:rounded-full before:bg-foreground"),
        className,
      )}
      {...buttonProps}
    >
      {children}
      {drawer && <span className="text-xs leading-none">{shortLabel}</span>}
    </button>
  );
  const triggerNode = drawer ? (
    button
  ) : (
    <Tooltip name={label} side={rtl ? "left" : "right"}>
      {button}
    </Tooltip>
  );
  if (!rail) return triggerNode;
  const slot = rail.slots[utility];
  return slot && createPortal(triggerNode, slot);
}

export function RailDrawerPage({ children }: { children: ReactNode }) {
  const target = useContext(RailContext)?.drawerBody;
  return target ? createPortal(children, target) : null;
}
