import { useState, type ReactNode } from "react";
import { AnimatePresence, domAnimation, LazyMotion, m, useIsPresent } from "motion/react";
import { AnimateUIProvider } from "@animate-ui/react/provider";
import {
  blur,
  ReducedMotionConfig,
  scale,
  spring,
  transition,
  useShouldReduceMotion,
  useTempoTransition,
} from "@animate-ui/react/utils/motion";
import { Icon } from "@/components/ui/Icon";
import { BellIcon } from "@/components/animate-ui/icons/bell";
import { CheckIcon } from "@/components/animate-ui/icons/check";
import { AnimateIcon } from "@/components/animate-ui/icons/icon";
import { RefreshCwIcon } from "@/components/animate-ui/icons/refresh-cw";
import {
  AppMotionContext,
  type AnimateIconWrapperProps,
  type AppMotionRuntime,
  type CopyFeedbackIconProps,
  type SelectionBarMotionProps,
  type SidebarPanelMotionProps,
} from "./MotionRuntimeContext";

function CopyFeedbackIcon({ copied, size, copyClassName, checkClassName }: CopyFeedbackIconProps) {
  const swap = useTempoTransition(transition.swap);
  const pop = useTempoTransition(spring.pop);
  const reduced = useShouldReduceMotion();

  return (
    <span className="relative inline-grid place-items-center" aria-hidden="true">
      <AnimatePresence mode="popLayout" initial={false}>
        {copied ? (
          <m.span
            key="copied"
            className="inline-flex items-center justify-center [grid-area:1/1]"
            initial={
              reduced ? { opacity: 0 } : { opacity: 0, scale: scale.icon, filter: blur.icon }
            }
            animate={
              reduced
                ? { opacity: 1, transition: swap }
                : {
                    opacity: 1,
                    scale: 1,
                    filter: "blur(0px)",
                    transitionEnd: { filter: "none" },
                    transition: pop,
                  }
            }
            exit={
              reduced
                ? { opacity: 0, transition: swap }
                : { opacity: 0, scale: scale.icon, filter: blur.icon, transition: swap }
            }
          >
            <CheckIcon size={size} animate className={checkClassName} aria-hidden />
          </m.span>
        ) : (
          <m.span
            key="copy"
            className="inline-flex items-center justify-center [grid-area:1/1]"
            initial={
              reduced ? { opacity: 0 } : { opacity: 0, scale: scale.icon, filter: blur.icon }
            }
            animate={
              reduced
                ? { opacity: 1, transition: swap }
                : {
                    opacity: 1,
                    scale: 1,
                    filter: "blur(0px)",
                    transitionEnd: { filter: "none" },
                    transition: swap,
                  }
            }
            exit={
              reduced
                ? { opacity: 0, transition: swap }
                : { opacity: 0, scale: scale.icon, filter: blur.icon, transition: swap }
            }
          >
            <Icon name="copy" size={size} className={copyClassName} />
          </m.span>
        )}
      </AnimatePresence>
    </span>
  );
}

function SelectionBarMotionFrame({
  wrapperClassName,
  placement,
  role,
  ariaLabel,
  className,
  onKeyDown,
  children,
}: Omit<SelectionBarMotionProps, "open">) {
  const isPresent = useIsPresent();
  const enter = useTempoTransition(spring.pop);
  const exit = useTempoTransition(transition.popOut);
  const fade = useTempoTransition(transition.swap);
  const reduced = useShouldReduceMotion();
  const isInline = placement === "inline";

  return (
    <div className={wrapperClassName}>
      <m.div
        role={role}
        aria-label={ariaLabel}
        data-slot="selection-bar"
        data-placement={placement}
        data-exiting={!isPresent ? "" : undefined}
        inert={!isPresent || undefined}
        onKeyDown={onKeyDown}
        initial={
          reduced
            ? { opacity: 0 }
            : isInline
              ? { opacity: 0, y: -6 }
              : { opacity: 0, y: 14, scale: 0.96, filter: blur.icon }
        }
        animate={
          reduced
            ? { opacity: 1, transition: fade }
            : {
                opacity: 1,
                y: 0,
                scale: 1,
                filter: "blur(0px)",
                transitionEnd: { filter: "none" },
                transition: enter,
              }
        }
        exit={
          reduced
            ? { opacity: 0, transition: fade }
            : isInline
              ? { opacity: 0, y: -6, transition: exit }
              : { opacity: 0, y: 14, scale: 0.96, filter: blur.icon, transition: exit }
        }
        className={isPresent ? className : `${className} pointer-events-none`}
      >
        {children}
      </m.div>
    </div>
  );
}

function SelectionBarMotion({ open, ...rest }: SelectionBarMotionProps) {
  return (
    <AnimatePresence>
      {open ? <SelectionBarMotionFrame key="selection-bar" {...rest} /> : null}
    </AnimatePresence>
  );
}

function SidebarPanelMotion({ open, panelId, children }: SidebarPanelMotionProps) {
  const [prevOpen, setPrevOpen] = useState(open);
  const [exiting, setExiting] = useState(false);
  if (prevOpen !== open) {
    setPrevOpen(open);
    setExiting(prevOpen && !open);
  }
  const labelTransition = useTempoTransition(transition.collapseLabel);
  const reduced = useShouldReduceMotion();
  const hidden = !open && !exiting;

  return (
    <div
      id={panelId}
      hidden={hidden}
      inert={!open || undefined}
      className="min-h-0 min-w-0 flex-1 overflow-hidden"
    >
      <AnimatePresence initial={false} onExitComplete={() => setExiting(false)}>
        {open ? (
          <m.div
            key="sidebar-panel-content"
            className="h-full min-h-0 min-w-0"
            initial={reduced ? { opacity: 0 } : { opacity: 0, x: -6, filter: blur.icon }}
            animate={
              reduced
                ? { opacity: 1, transition: labelTransition }
                : {
                    opacity: 1,
                    x: 0,
                    filter: "blur(0px)",
                    transitionEnd: { filter: "none" },
                    transition: labelTransition,
                  }
            }
            exit={
              reduced
                ? { opacity: 0, transition: labelTransition }
                : { opacity: 0, x: -6, filter: blur.icon, transition: labelTransition }
            }
          >
            {children}
          </m.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

function AppAnimateIcon(props: AnimateIconWrapperProps) {
  if (props.asChild) {
    return (
      <AnimateIcon animateOnHover={props.animateOnHover} asChild>
        {props.children}
      </AnimateIcon>
    );
  }
  return <AnimateIcon animateOnHover={props.animateOnHover}>{props.children}</AnimateIcon>;
}

const RUNTIME: AppMotionRuntime = {
  AnimateIcon: AppAnimateIcon,
  BellIcon,
  RefreshCwIcon,
  CheckIcon,
  CopyFeedbackIcon,
  SelectionBarMotion,
  SidebarPanelMotion,
};

export function AppMotionProvider({ children }: { children: ReactNode }) {
  return (
    <AnimateUIProvider>
      <LazyMotion features={domAnimation} strict>
        <ReducedMotionConfig>
          <AppMotionContext.Provider value={RUNTIME}>{children}</AppMotionContext.Provider>
        </ReducedMotionConfig>
      </LazyMotion>
    </AnimateUIProvider>
  );
}
