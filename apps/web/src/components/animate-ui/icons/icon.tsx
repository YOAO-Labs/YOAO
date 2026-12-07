"use client";

import {
  cloneElement,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ComponentType,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  m,
  useAnimation,
  type HTMLMotionProps,
  type LegacyAnimationControls,
  type SVGMotionProps,
  type Transition,
  type Variants,
} from "motion/react";
import {
  ReducedMotionConfig,
  useMotionTokens,
  useShouldReduceMotion,
} from "@animate-ui/react/utils/motion";

interface AnimateIconContextValue {
  controls: LegacyAnimationControls | undefined;
  animation: string;
  speed: number;
}

const AnimateIconContext = createContext<AnimateIconContextValue | null>(null);

export function useAnimateIconContext(): AnimateIconContextValue {
  const context = useContext(AnimateIconContext);
  if (!context) {
    return {
      controls: undefined,
      animation: "default",
      speed: 1,
    };
  }
  return context;
}

type PointerHandlers = {
  onPointerEnter?: (event: PointerEvent<HTMLElement>) => void;
  onPointerLeave?: (event: PointerEvent<HTMLElement>) => void;
};

export type AnimateIconProps =
  | ({
      asChild: true;
      children: ReactElement;
      animate?: boolean;
      animateOnHover?: boolean;
      animation?: string;
      speed?: number;
    } & Omit<PointerHandlers, "children">)
  | ({
      asChild?: false;
      children: ReactNode;
      animate?: boolean;
      animateOnHover?: boolean;
      animation?: string;
      speed?: number;
    } & HTMLMotionProps<"span">);

function AnimateIconRoot({
  asChild = false,
  animate,
  animateOnHover = false,
  animation = "default",
  speed = 1,
  children,
  onPointerEnter,
  onPointerLeave,
  ...rest
}: AnimateIconProps) {
  const controls = useAnimation();
  const reduceMotion = useShouldReduceMotion();
  const [hovered, setHovered] = useState(false);

  const isControlled = animate !== undefined;
  const active = isControlled ? Boolean(animate) : hovered;

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      if (cancelled) return;
      try {
        if (reduceMotion) {
          if (isControlled && active) {
            await controls.start("animate", { duration: 0 });
          } else {
            controls.set("initial");
          }
          return;
        }
        if (active) {
          await controls.start("animate");
        } else {
          await controls.start("initial");
        }
      } catch {
        return;
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [active, controls, isControlled, reduceMotion]);

  const childElement = asChild && isValidElement<PointerHandlers>(children) ? children : null;
  const childPointerEnter = childElement?.props.onPointerEnter;
  const childPointerLeave = childElement?.props.onPointerLeave;

  const handlePointerEnter = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      childPointerEnter?.(event);
      onPointerEnter?.(event);
      if (animateOnHover && event.pointerType !== "touch") {
        setHovered(true);
      }
    },
    [animateOnHover, childPointerEnter, onPointerEnter],
  );

  const handlePointerLeave = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      childPointerLeave?.(event);
      onPointerLeave?.(event);
      if (animateOnHover) {
        setHovered(false);
      }
    },
    [animateOnHover, childPointerLeave, onPointerLeave],
  );

  const value = useMemo<AnimateIconContextValue>(
    () => ({ controls, animation, speed }),
    [controls, animation, speed],
  );

  const content = childElement ? (
    cloneElement(childElement, {
      onPointerEnter: handlePointerEnter,
      onPointerLeave: handlePointerLeave,
    })
  ) : (
    <m.span
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      {...(rest as HTMLMotionProps<"span">)}
    >
      {children}
    </m.span>
  );

  return <AnimateIconContext.Provider value={value}>{content}</AnimateIconContext.Provider>;
}

export function AnimateIcon(props: AnimateIconProps) {
  return (
    <ReducedMotionConfig>
      <AnimateIconRoot {...props} />
    </ReducedMotionConfig>
  );
}

export type IconProps<T extends string = string> = Omit<
  SVGMotionProps<SVGSVGElement>,
  "animate"
> & {
  size?: number;
  animate?: boolean;
  animateOnHover?: boolean;
  animation?: T;
  speed?: number;
};

interface IconWrapperProps<T extends string> extends IconProps<T> {
  icon: ComponentType<IconProps<T>>;
}

export function IconWrapper<T extends string>({
  icon: IconComponent,
  size = 24,
  animate,
  animateOnHover,
  animation,
  speed,
  ...props
}: IconWrapperProps<T>) {
  const context = useContext(AnimateIconContext);
  if (context && animate === undefined && animateOnHover === undefined) {
    return <IconComponent size={size} {...props} />;
  }
  return (
    <AnimateIcon
      animate={animate}
      animateOnHover={animateOnHover}
      animation={animation ?? context?.animation ?? "default"}
      speed={speed ?? context?.speed ?? 1}
      className="inline-flex items-center justify-center"
    >
      <IconComponent size={size} {...props} />
    </AnimateIcon>
  );
}

function scaleTransition(
  transition: Transition | undefined,
  factor: number,
): Transition | undefined {
  if (!transition || factor === 1) return transition;
  const scaled: Record<string, unknown> = { ...transition };
  if (typeof scaled.duration === "number") scaled.duration = scaled.duration * factor;
  if (typeof scaled.delay === "number") scaled.delay = scaled.delay * factor;
  return scaled as Transition;
}

export function useIconVariants<V extends Record<string, Variants>, T extends Record<string, V>>(
  animations: T,
): V {
  const { animation, speed } = useAnimateIconContext();
  const { tempo } = useMotionTokens();
  const factor = tempo / speed;
  return useMemo(() => {
    const selected = (animations[animation] ??
      animations.default ??
      Object.values(animations)[0]) as V;
    if (factor === 1) return selected;
    const scaled = {} as Record<string, Variants>;
    for (const [part, variant] of Object.entries(selected)) {
      const next: Variants = {};
      for (const [state, target] of Object.entries(variant)) {
        if (
          target &&
          typeof target === "object" &&
          !Array.isArray(target) &&
          "transition" in target
        ) {
          next[state] = {
            ...target,
            transition: scaleTransition(target.transition as Transition | undefined, factor),
          };
        } else {
          next[state] = target;
        }
      }
      scaled[part] = next;
    }
    return scaled as V;
  }, [animation, animations, factor]);
}
