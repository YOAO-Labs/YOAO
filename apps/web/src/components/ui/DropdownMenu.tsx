import {
  lazy,
  useCallback,
  useId,
  useRef,
  useState,
  type KeyboardEventHandler,
  type ReactNode,
  type RefObject,
} from "react";
import type { PopoverClose } from "@ui-sdk/react/popover";
import { DeferredPopup } from "./DeferredPopup";
import type { IconName } from "./Icon";

const ActionMenuPanel = lazy(() => import("./ActionMenuPanel"));
const DropdownFormPanel = lazy(() => import("./DropdownFormPanel"));

export interface DropdownItem {
  id: string;
  label: ReactNode;
  icon?: IconName;
  kbd?: string;
  active?: boolean;
  onSelect?: () => void;
  divider?: boolean;
  disabled?: boolean;
}

interface DropdownMenuBaseProps {
  trigger: (attributes: {
    ref: RefObject<HTMLButtonElement | null>;
    id: string;
    "aria-controls"?: string;
    "aria-expanded": boolean;
    "aria-haspopup": "menu" | "dialog";
    onClick: () => void;
    onKeyDown: KeyboardEventHandler<HTMLButtonElement>;
  }) => ReactNode;
  align?: "start" | "end";
  panelAriaLabel?: string;
  panelClassName?: string;
}

interface DropdownMenuItemsProps extends DropdownMenuBaseProps {
  items: DropdownItem[];
  content?: never;
  footer?: ReactNode;
}

interface DropdownMenuContentProps extends DropdownMenuBaseProps {
  items?: never;
  content: (ctx: { close: () => void; Close: typeof PopoverClose }) => ReactNode;
  footer?: never;
}

type DropdownMenuProps = DropdownMenuItemsProps | DropdownMenuContentProps;

type MenuState =
  | { phase: "closed" }
  | { phase: "open"; initialFocus: "first" | "last" }
  | { phase: "closing"; initialFocus: "first" | "last" };

export function DropdownMenu(props: DropdownMenuProps) {
  const [menu, setMenu] = useState<MenuState>({ phase: "closed" });
  const ref = useRef<HTMLButtonElement>(null);
  const panelMounted = useRef(false);
  const triggerId = useId();
  const panelId = useId();
  const open = menu.phase === "open";
  const hasForm = !!(props.content || props.footer);

  const cancelPending = useCallback(() => {
    setMenu({ phase: "closed" });
  }, []);

  const requestClose = useCallback(() => {
    setMenu((prev) => {
      if (prev.phase !== "open") return prev;
      return panelMounted.current
        ? { phase: "closing", initialFocus: prev.initialFocus }
        : { phase: "closed" };
    });
  }, []);

  const finishClose = useCallback(() => {
    setMenu((prev) => (prev.phase === "closing" ? { phase: "closed" } : prev));
  }, []);

  const handlePanelMountedChange = useCallback((mounted: boolean) => {
    panelMounted.current = mounted;
  }, []);

  return (
    <>
      {props.trigger({
        ref,
        id: triggerId,
        "aria-controls": open ? panelId : undefined,
        "aria-expanded": open,
        "aria-haspopup": hasForm ? "dialog" : "menu",
        onClick: () => {
          if (open) requestClose();
          else setMenu({ phase: "open", initialFocus: "first" });
        },
        onKeyDown(event) {
          if (hasForm || event.nativeEvent.isComposing || event.defaultPrevented) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setMenu({
              phase: "open",
              initialFocus: event.key === "ArrowDown" ? "first" : "last",
            });
          }
        },
      })}
      {menu.phase !== "closed" && (
        <DeferredPopup cancel={cancelPending} trigger={ref.current}>
          {hasForm ? (
            <DropdownFormPanel
              id={panelId}
              labelledBy={triggerId}
              label={props.panelAriaLabel}
              anchor={ref.current}
              align={props.align}
              className={props.panelClassName}
              open={open}
              onClose={requestClose}
              onCloseComplete={finishClose}
              onMountedChange={handlePanelMountedChange}
              content={props.content}
              items={props.items}
              footer={props.footer}
            />
          ) : (
            <ActionMenuPanel
              id={panelId}
              labelledBy={triggerId}
              label={props.panelAriaLabel}
              anchor={ref.current}
              trigger={ref.current}
              align={props.align}
              className={props.panelClassName}
              open={open}
              onClose={requestClose}
              onCloseComplete={finishClose}
              onMountedChange={handlePanelMountedChange}
              items={props.items ?? []}
              initialFocus={menu.initialFocus}
            />
          )}
        </DeferredPopup>
      )}
    </>
  );
}
