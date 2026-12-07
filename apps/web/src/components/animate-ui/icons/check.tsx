"use client";

import { m, type Variants } from "motion/react";
import { IconWrapper, useAnimateIconContext, useIconVariants, type IconProps } from "./icon";

type CheckProps = IconProps<keyof typeof animations>;

const animations = {
  default: {
    group: {
      initial: { scale: 0.85 },
      animate: {
        scale: 1,
        transition: { type: "spring", stiffness: 400, damping: 29 },
      },
    },
    tick: {
      initial: { pathLength: 0, opacity: 0 },
      animate: {
        pathLength: 1,
        opacity: 1,
        transition: { duration: 0.26, ease: [0, 0, 0.58, 1] },
      },
    },
  } satisfies Record<string, Variants>,
} as const;

function IconComponent({ size = 12, ...props }: CheckProps) {
  const { controls } = useAnimateIconContext();
  const variants = useIconVariants(animations);

  return (
    <m.svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      variants={variants.group}
      initial="initial"
      animate={controls}
      {...props}
    >
      <m.path d="M20 6 9 17l-5-5" variants={variants.tick} initial="initial" animate={controls} />
    </m.svg>
  );
}

function Check(props: CheckProps) {
  return <IconWrapper icon={IconComponent} {...props} />;
}

export {
  animations,
  Check,
  Check as CheckIcon,
  type CheckProps,
  type CheckProps as CheckIconProps,
};
