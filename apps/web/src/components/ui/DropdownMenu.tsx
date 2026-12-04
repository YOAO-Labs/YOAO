import {
  lazy,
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

export function DropdownMenu(props: DropdownMenuProps) {
  const [initialFocus, setInitialFocus] = useState<"first" | "last" | null>(null);
  const ref = useRef<HTMLButtonElement>(null);
  const triggerId = useId();
  const panelId = useId();
  const open = initialFocus !== null;
  const hasForm = !!(props.content || props.footer);
  const close = () => setInitialFocus(null);

  return (
    <>
      {props.trigger({
        ref,
        id: triggerId,
        "aria-controls": open ? panelId : undefined,
        "aria-expanded": open,
        "aria-haspopup": hasForm ? "dialog" : "menu",
        onClick: () => setInitialFocus(open ? null : "first"),
        onKeyDown(event) {
          if (hasForm || event.nativeEvent.isComposing || event.defaultPrevented) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setInitialFocus(event.key === "ArrowDown" ? "first" : "last");
          }
        },
      })}
      {open && (
        <DeferredPopup cancel={close} trigger={ref.current}>
          {hasForm ? (
            <DropdownFormPanel
              id={panelId}
              labelledBy={triggerId}
              label={props.panelAriaLabel}
              anchor={ref.current}
              align={props.align}
              className={props.panelClassName}
              onClose={close}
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
              onClose={close}
              items={props.items ?? []}
              initialFocus={initialFocus}
            />
          )}
        </DeferredPopup>
      )}
    </>
  );
}
