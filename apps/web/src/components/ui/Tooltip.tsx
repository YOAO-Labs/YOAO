import {
  cloneElement,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactElement,
  type ReactNode,
} from "react";

const TooltipPanel = lazy(() => import("./TooltipPanel"));

const TOOLTIP_WARM_WINDOW_MS = 300;

interface ActiveTooltip {
  id: symbol;
  dismissImmediately: () => void;
}

let activeTooltip: ActiveTooltip | null = null;
let warmTooltip = false;
let lastWarmTooltipId: symbol | null = null;
let coolTooltipTimer: number | undefined;

function isTooltipGroupWarm() {
  return activeTooltip !== null || warmTooltip;
}

function activateTooltip(id: symbol, dismissImmediately: () => void): boolean {
  window.clearTimeout(coolTooltipTimer);
  coolTooltipTimer = undefined;
  const instant = activeTooltip !== null || warmTooltip;
  if (activeTooltip && activeTooltip.id !== id) {
    activeTooltip.dismissImmediately();
  }
  activeTooltip = { id, dismissImmediately };
  lastWarmTooltipId = id;
  warmTooltip = true;
  return instant;
}

function deactivateTooltip(id: symbol) {
  if (activeTooltip?.id !== id) return;
  activeTooltip = null;
  lastWarmTooltipId = id;
  window.clearTimeout(coolTooltipTimer);
  coolTooltipTimer = window.setTimeout(() => {
    warmTooltip = false;
    lastWarmTooltipId = null;
    coolTooltipTimer = undefined;
  }, TOOLTIP_WARM_WINDOW_MS);
}

function releaseTooltip(id: symbol) {
  if (activeTooltip?.id === id) {
    activeTooltip = null;
  }
  if (activeTooltip === null && lastWarmTooltipId === id) {
    warmTooltip = false;
    lastWarmTooltipId = null;
    window.clearTimeout(coolTooltipTimer);
    coolTooltipTimer = undefined;
  }
}

type Side = "right" | "left" | "top" | "bottom";

type TooltipState =
  | { phase: "closed" }
  | { phase: "open"; anchor: HTMLElement; instant: boolean }
  | { phase: "closing"; anchor: HTMLElement };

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
  const entryId = useRef(Symbol("tooltip")).current;
  const [state, setState] = useState<TooltipState>({ phase: "closed" });
  const timer = useRef<number | undefined>(undefined);
  const panelMounted = useRef(false);

  const clearTimer = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
  }, []);

  const dismissImmediately = useCallback(() => {
    clearTimer();
    setState({ phase: "closed" });
  }, [clearTimer]);

  const openAt = useCallback(
    (target: HTMLElement) => {
      clearTimer();
      const instant = activateTooltip(entryId, dismissImmediately);
      setState({ phase: "open", anchor: target, instant });
    },
    [clearTimer, dismissImmediately, entryId],
  );

  const beginClose = useCallback(() => {
    clearTimer();
    deactivateTooltip(entryId);
    setState((prev) => {
      if (prev.phase !== "open") return prev;
      return panelMounted.current ? { phase: "closing", anchor: prev.anchor } : { phase: "closed" };
    });
  }, [clearTimer, entryId]);

  const finishClose = useCallback(() => {
    setState((prev) => (prev.phase === "closing" ? { phase: "closed" } : prev));
  }, []);

  const handlePanelMountedChange = useCallback((mounted: boolean) => {
    panelMounted.current = mounted;
  }, []);

  const handlePanelEnter = useCallback(() => {
    clearTimer();
    setState((prev) => {
      if (prev.phase !== "closing") return prev;
      const instant = activateTooltip(entryId, dismissImmediately);
      return { phase: "open", anchor: prev.anchor, instant };
    });
  }, [clearTimer, dismissImmediately, entryId]);

  const leave = useCallback(() => {
    clearTimer();
    timer.current = window.setTimeout(beginClose, 100);
  }, [beginClose, clearTimer]);

  useEffect(
    () => () => {
      clearTimer();
      releaseTooltip(entryId);
    },
    [clearTimer, entryId],
  );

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
          if (isTooltipGroupWarm() || delay <= 0) {
            openAt(target);
          } else {
            timer.current = window.setTimeout(() => openAt(target), delay);
          }
        },
        onPointerLeave(event) {
          props.onPointerLeave?.(event);
          if (!event.currentTarget.matches(":focus-visible")) leave();
        },
        onFocus(event) {
          props.onFocus?.(event);
          if (!event.defaultPrevented && event.currentTarget.matches(":focus-visible")) {
            openAt(event.currentTarget);
          }
        },
        onBlur(event) {
          props.onBlur?.(event);
          beginClose();
        },
        onPointerDown(event) {
          props.onPointerDown?.(event);
          beginClose();
        },
        onKeyDown(event) {
          props.onKeyDown?.(event);
          if (event.key === "Escape" && !event.nativeEvent.isComposing) beginClose();
        },
      } satisfies HTMLAttributes<HTMLElement>)}
      {needsDescription && (
        <div id={id} hidden>
          {descriptionName} {desc} {hotkey}
        </div>
      )}
      {state.phase !== "closed" && (
        <Suspense fallback={null}>
          <TooltipPanel
            anchor={state.anchor}
            side={side}
            open={state.phase === "open"}
            instant={state.phase === "open" && state.instant}
            onClose={beginClose}
            onCloseComplete={finishClose}
            onMountedChange={handlePanelMountedChange}
            onEnter={handlePanelEnter}
            onLeave={leave}
          >
            <div className="font-medium workbench:text-sm">{name}</div>
            {desc && <div className="text-muted-foreground">{desc}</div>}
            {hotkey && (
              <div className="mt-1 flex gap-1">
                {hotkey.split(/\s+/).map((key, index) => (
                  <kbd
                    key={`${index}-${key}`}
                    className="inline-flex items-center rounded border border-border bg-muted px-1 py-0.5 font-mono text-xs leading-none text-muted-foreground workbench:text-xs"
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
