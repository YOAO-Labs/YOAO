"use client";

import { m, type Variants } from "motion/react";
import { IconWrapper, useAnimateIconContext, useIconVariants, type IconProps } from "./icon";

type RefreshCwProps = IconProps<keyof typeof animations>;

const animations = {
  default: {
    group: {
      initial: { rotate: 0 },
      animate: {
        rotate: 360,
        transition: { type: "spring", stiffness: 400, damping: 29 },
      },
    },
    arcTop: {},
    arrowTop: {},
    arcBottom: {},
    arrowBottom: {},
  } satisfies Record<string, Variants>,
} as const;

function IconComponent({ size = 15, ...props }: RefreshCwProps) {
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
      <m.path
        d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"
        variants={variants.arcTop}
        initial="initial"
        animate={controls}
      />
      <m.path d="M21 3v5h-5" variants={variants.arrowTop} initial="initial" animate={controls} />
      <m.path
        d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"
        variants={variants.arcBottom}
        initial="initial"
        animate={controls}
      />
      <m.path d="M8 16H3v5" variants={variants.arrowBottom} initial="initial" animate={controls} />
    </m.svg>
  );
}

function RefreshCw(props: RefreshCwProps) {
  return <IconWrapper icon={IconComponent} {...props} />;
}

export {
  animations,
  RefreshCw,
  RefreshCw as RefreshCwIcon,
  type RefreshCwProps,
  type RefreshCwProps as RefreshCwIconProps,
};
