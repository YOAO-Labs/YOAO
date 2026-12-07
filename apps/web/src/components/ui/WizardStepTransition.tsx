import { useEffect, useRef, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import {
  useAppMotion,
  type WizardActionMotionProps,
  type WizardStepMotionProps,
} from "@/components/motion/MotionRuntimeContext";

export function WizardStepTransition(props: WizardStepMotionProps) {
  const motion = useAppMotion();
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!motion && props.focusHeading) {
      headingRef.current?.focus({ preventScroll: true });
    }
  }, [motion, props.focusHeading, props.stepKey]);

  if (motion) {
    return <motion.WizardStepMotion {...props} />;
  }

  return (
    <div
      data-slot="wizard-step-pane"
      className={cn("w-full", props.className, props.paneClassName)}
    >
      <h3 ref={headingRef} tabIndex={-1} className="sr-only focus:outline-none">
        {props.headingText}
      </h3>
      {props.children}
    </div>
  );
}

export function WizardActionTransition({
  present,
  actionKey,
  children,
}: WizardActionMotionProps): ReactNode {
  const motion = useAppMotion();

  if (motion) {
    return (
      <motion.WizardActionMotion present={present} actionKey={actionKey}>
        {children}
      </motion.WizardActionMotion>
    );
  }

  return present ? children : null;
}
