import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, domAnimation, LazyMotion, m, useIsPresent } from "motion/react";
import { AnimateUIProvider } from "@animate-ui/react/provider";
import { CountingNumber } from "@animate-ui/react/primitives/texts/counting-number";
import {
  blur,
  ReducedMotionConfig,
  scale,
  shift,
  spring,
  transition,
  useShouldReduceMotion,
  useTempoTransition,
} from "@animate-ui/react/utils/motion";
import { cn } from "@/lib/utils";
import { Icon } from "@/components/ui/Icon";
import { ArchiveIcon } from "@/components/animate-ui/icons/archive";
import { BellIcon } from "@/components/animate-ui/icons/bell";
import { BrainIcon } from "@/components/animate-ui/icons/brain";
import { ChartPieIcon } from "@/components/animate-ui/icons/chart-pie";
import { CheckIcon } from "@/components/animate-ui/icons/check";
import { HouseIcon } from "@/components/animate-ui/icons/house";
import { AnimateIcon } from "@/components/animate-ui/icons/icon";
import { LayoutGridIcon } from "@/components/animate-ui/icons/layout-grid";
import { PuzzleIcon } from "@/components/animate-ui/icons/puzzle";
import { RefreshCwIcon } from "@/components/animate-ui/icons/refresh-cw";
import { SettingsIcon } from "@/components/animate-ui/icons/settings";
import {
  AppMotionContext,
  type AnimateIconWrapperProps,
  type AppMotionRuntime,
  type CopyFeedbackIconProps,
  type CountingValueMotionProps,
  type EmptyEntranceMotionProps,
  type SelectionBarMotionProps,
  type SidebarPanelMotionProps,
  type WizardActionMotionProps,
  type WizardStepMotionProps,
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
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [prevOpen, setPrevOpen] = useState(open);
  const [exiting, setExiting] = useState(false);
  if (prevOpen !== open) {
    setPrevOpen(open);
    setExiting(prevOpen && !open);
  }
  const labelTransition = useTempoTransition(transition.collapseLabel);
  const reduced = useShouldReduceMotion();
  const hidden = !open && !exiting;
  const rtl =
    typeof document !== "undefined" &&
    ((wrapperRef.current && getComputedStyle(wrapperRef.current).direction === "rtl") ||
      document.documentElement.dir === "rtl");
  const enterOffsetX = rtl ? 6 : -6;

  return (
    <div
      ref={wrapperRef}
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
            initial={reduced ? { opacity: 0 } : { opacity: 0, x: enterOffsetX, filter: blur.icon }}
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
                : { opacity: 0, x: enterOffsetX, filter: blur.icon, transition: labelTransition }
            }
          >
            {children}
          </m.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

function CountingValueMotion({
  number,
  decimals = 0,
  thousandSeparator,
  prefix = "",
  suffix = "",
  formatted,
}: CountingValueMotionProps) {
  if (!prefix && !suffix) {
    return (
      <span className="inline-flex items-baseline tabular-nums" data-slot="stat-counting-value">
        <CountingNumber
          number={number}
          decimalPlaces={decimals}
          thousandSeparator={thousandSeparator}
        />
      </span>
    );
  }

  return (
    <span className="inline-flex items-baseline tabular-nums" data-slot="stat-counting-value">
      <span aria-hidden="true" className="inline-flex items-baseline">
        {prefix ? <span>{prefix}</span> : null}
        <CountingNumber
          aria-hidden="true"
          number={number}
          decimalPlaces={decimals}
          thousandSeparator={thousandSeparator}
        />
        {suffix ? <span>{suffix}</span> : null}
      </span>
      <span className="sr-only">{formatted}</span>
    </span>
  );
}

function WizardStepPaneFrame({
  direction,
  focusHeading,
  headingText,
  paneClassName,
  children,
}: {
  direction: 1 | -1;
  focusHeading: boolean;
  headingText: string;
  paneClassName?: string;
  children: ReactNode;
}) {
  const isPresent = useIsPresent();
  const reduced = useShouldReduceMotion();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const panelOut = useTempoTransition(transition.panelOut);
  const panelIn = useTempoTransition(transition.panelIn);
  const fade = useTempoTransition(transition.swap);
  const rtlSign =
    typeof document !== "undefined" && document.documentElement.dir === "rtl" ? -1 : 1;
  const travel = direction * rtlSign * shift.step;

  useEffect(() => {
    if (focusHeading && isPresent) {
      headingRef.current?.focus({ preventScroll: true });
    }
  }, [focusHeading, isPresent]);

  return (
    <m.div
      data-slot="wizard-step-pane"
      data-exiting={!isPresent ? "" : undefined}
      inert={!isPresent || undefined}
      initial={reduced ? { opacity: 0 } : { opacity: 0, x: travel, filter: blur.panel }}
      animate={
        reduced
          ? { opacity: 1, transition: fade }
          : {
              opacity: 1,
              x: 0,
              filter: "blur(0px)",
              transitionEnd: { filter: "none" },
              transition: { ...panelIn, delay: 0.14 },
            }
      }
      exit={
        reduced
          ? { opacity: 0, transition: fade }
          : { opacity: 0, x: -travel, filter: blur.panel, transition: panelOut }
      }
      className={cn("w-full", paneClassName, !isPresent && "pointer-events-none")}
    >
      <h3 ref={headingRef} tabIndex={-1} className="sr-only focus:outline-none">
        {headingText}
      </h3>
      {children}
    </m.div>
  );
}

function WizardStepMotion({
  stepKey,
  direction,
  stepVersion,
  focusHeading,
  headingText,
  autoHeight = true,
  className,
  paneClassName,
  children,
}: WizardStepMotionProps) {
  const reduced = useShouldReduceMotion();
  const contentRef = useRef<HTMLDivElement>(null);
  const lastStepVersionRef = useRef(stepVersion);
  const [height, setHeight] = useState<number | "auto">("auto");
  const [isStepResize, setIsStepResize] = useState(false);

  const stepHeightTransition = useTempoTransition({
    ...transition.panelHeight,
    delay: 0.14,
  });
  const contentHeightTransition = useTempoTransition(spring.height);

  useLayoutEffect(() => {
    if (!autoHeight) return;
    const node = contentRef.current;
    if (!node) return;
    const measured = Math.ceil(node.offsetHeight);
    const changedStep = lastStepVersionRef.current !== stepVersion;
    if (changedStep) {
      lastStepVersionRef.current = stepVersion;
      setIsStepResize(true);
    }
    if (measured > 0) setHeight(measured);
  }, [autoHeight, stepVersion]);

  useEffect(() => {
    if (!autoHeight) return;
    const node = contentRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const next = Math.ceil(node.offsetHeight);
      if (next > 0) {
        setIsStepResize(false);
        setHeight(next);
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [autoHeight]);

  const pane = (
    <AnimatePresence mode="popLayout" initial={false}>
      <WizardStepPaneFrame
        key={stepKey}
        direction={direction}
        focusHeading={focusHeading}
        headingText={headingText}
        paneClassName={paneClassName}
      >
        {children}
      </WizardStepPaneFrame>
    </AnimatePresence>
  );

  return (
    <m.div
      data-slot="wizard-auto-height"
      className={cn(
        autoHeight ? "-mx-1 overflow-hidden" : "relative flex min-h-0 flex-1 flex-col",
        className,
      )}
      animate={autoHeight ? { height } : { height: "auto" }}
      transition={
        reduced || !autoHeight
          ? { duration: 0 }
          : isStepResize
            ? stepHeightTransition
            : contentHeightTransition
      }
    >
      <div
        ref={contentRef}
        className={cn("relative", autoHeight ? "p-1" : "flex min-h-0 flex-1 flex-col")}
      >
        {pane}
      </div>
    </m.div>
  );
}

function WizardActionMotion({ present, actionKey, children }: WizardActionMotionProps) {
  const reduced = useShouldReduceMotion();
  const swap = useTempoTransition(transition.swap);

  return (
    <AnimatePresence initial={false}>
      {present ? (
        <m.div
          key={actionKey}
          className="inline-flex"
          initial={
            reduced ? { opacity: 0 } : { opacity: 0, scale: scale.action, filter: blur.icon }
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
              : { opacity: 0, scale: scale.action, filter: blur.icon, transition: swap }
          }
        >
          {children}
        </m.div>
      ) : null}
    </AnimatePresence>
  );
}

function EmptyEntranceMotion({ className, children }: EmptyEntranceMotionProps) {
  const reduced = useShouldReduceMotion();
  const reveal = useTempoTransition(transition.reveal);
  const fade = useTempoTransition(transition.fade);

  return (
    <m.div
      data-slot="empty-motion"
      className={className}
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8, filter: blur.icon }}
      animate={
        reduced
          ? { opacity: 1, transition: fade }
          : {
              opacity: 1,
              y: 0,
              filter: "blur(0px)",
              transitionEnd: { filter: "none" },
              transition: reveal,
            }
      }
    >
      {children}
    </m.div>
  );
}

function AppAnimateIcon(props: AnimateIconWrapperProps) {
  if (props.asChild) {
    return (
      <AnimateIcon animate={props.animate} animateOnHover={props.animateOnHover} asChild>
        {props.children}
      </AnimateIcon>
    );
  }
  return (
    <AnimateIcon
      animate={props.animate}
      animateOnHover={props.animateOnHover}
      className={props.className}
    >
      {props.children}
    </AnimateIcon>
  );
}

const RUNTIME: AppMotionRuntime = {
  AnimateIcon: AppAnimateIcon,
  ArchiveIcon,
  BellIcon,
  BrainIcon,
  ChartPieIcon,
  HouseIcon,
  LayoutGridIcon,
  PuzzleIcon,
  RefreshCwIcon,
  SettingsIcon,
  CheckIcon,
  CopyFeedbackIcon,
  SelectionBarMotion,
  SidebarPanelMotion,
  CountingValueMotion,
  WizardStepMotion,
  WizardActionMotion,
  EmptyEntranceMotion,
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
