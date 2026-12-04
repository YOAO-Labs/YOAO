import {
  cloneElement,
  lazy,
  Suspense,
  useEffect,
  useId,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactElement,
  type ReactNode,
} from "react";

const TooltipPanel = lazy(() => import("./TooltipPanel"));

type Side = "right" | "left" | "top" | "bottom";

interface TooltipProps {
  name: ReactNode;
  desc?: ReactNode;
  hotkey?: string;
  side?: Side;
  delay?: number;
  children: ReactElement<HTMLAttributes<HTMLElement>>;
}

export function Tooltip({
  name,
  desc,
  hotkey,
  side = "right",
  delay = 200,
  children,
}: TooltipProps) {
  const id = useId();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const clearTimer = () => window.clearTimeout(timer.current);
  const hide = () => {
    clearTimer();
    setAnchor(null);
  };
  const leave = () => {
    clearTimer();
    timer.current = window.setTimeout(() => setAnchor(null), 100);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const props = children.props;
  const descriptionName = props["aria-label"] === name ? undefined : name;
  const needsDescription = !!(descriptionName || desc || hotkey);
  return (
    <>
      {cloneElement(children, {
        "aria-describedby": needsDescription
          ? [props["aria-describedby"], id].filter(Boolean).join(" ")
          : props["aria-describedby"],
        onPointerEnter(event) {
          props.onPointerEnter?.(event);
          if (event.defaultPrevented || event.pointerType === "touch" || event.buttons) return;
          const target = event.currentTarget;
          clearTimer();
          timer.current = window.setTimeout(() => setAnchor(target), delay);
        },
        onPointerLeave(event) {
          props.onPointerLeave?.(event);
          if (!event.currentTarget.matches(":focus-visible")) leave();
        },
        onFocus(event) {
          props.onFocus?.(event);
          if (!event.defaultPrevented && event.currentTarget.matches(":focus-visible")) {
            clearTimer();
            setAnchor(event.currentTarget);
          }
        },
        onBlur(event) {
          props.onBlur?.(event);
          hide();
        },
        onPointerDown(event) {
          props.onPointerDown?.(event);
          hide();
        },
        onKeyDown(event) {
          props.onKeyDown?.(event);
          if (event.key === "Escape" && !event.nativeEvent.isComposing) hide();
        },
      } satisfies HTMLAttributes<HTMLElement>)}
      {needsDescription && (
        <div id={id} hidden>
          {descriptionName} {desc} {hotkey}
        </div>
      )}
      {anchor && (
        <Suspense fallback={null}>
          <TooltipPanel
            anchor={anchor}
            side={side}
            onClose={hide}
            onEnter={clearTimer}
            onLeave={leave}
          >
            <div className="font-medium workbench:text-sm">{name}</div>
            {desc && <div className="text-muted-foreground">{desc}</div>}
            {hotkey && (
              <div className="mt-1 flex gap-1">
                {hotkey.split(/\s+/).map((key, index) => (
                  <kbd
                    key={`${index}-${key}`}
                    className="rounded border border-border bg-muted px-1 text-2xs leading-tight text-muted-foreground workbench:text-xs"
                  >
                    {key}
                  </kbd>
                ))}
              </div>
            )}
          </TooltipPanel>
        </Suspense>
      )}
    </>
  );
}
