"use client";

import { m, type Variants } from "motion/react";
import { IconWrapper, useAnimateIconContext, useIconVariants, type IconProps } from "./icon";

type LayoutGridProps = IconProps<keyof typeof animations>;

const animations = {
  default: {
    group: {},
    tile1: {
      initial: { scale: 1 },
      animate: {
        scale: [1, 0.85, 1.08, 1],
        transition: { duration: 0.45, ease: "easeInOut", delay: 0 },
      },
    },
    tile2: {
      initial: { scale: 1 },
      animate: {
        scale: [1, 0.85, 1.08, 1],
        transition: { duration: 0.45, ease: "easeInOut", delay: 0.06 },
      },
    },
    tile3: {
      initial: { scale: 1 },
      animate: {
        scale: [1, 0.85, 1.08, 1],
        transition: { duration: 0.45, ease: "easeInOut", delay: 0.12 },
      },
    },
    tile4: {
      initial: { scale: 1 },
      animate: {
        scale: [1, 0.85, 1.08, 1],
        transition: { duration: 0.45, ease: "easeInOut", delay: 0.18 },
      },
    },
  } satisfies Record<string, Variants>,
} as const;

function IconComponent({ size = 18, ...props }: LayoutGridProps) {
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
      <m.rect
        width="7"
        height="7"
        x="3"
        y="3"
        rx="1"
        variants={variants.tile1}
        initial="initial"
        animate={controls}
      />
      <m.rect
        width="7"
        height="7"
        x="14"
        y="3"
        rx="1"
        variants={variants.tile2}
        initial="initial"
        animate={controls}
      />
      <m.rect
        width="7"
        height="7"
        x="14"
        y="14"
        rx="1"
        variants={variants.tile3}
        initial="initial"
        animate={controls}
      />
      <m.rect
        width="7"
        height="7"
        x="3"
        y="14"
        rx="1"
        variants={variants.tile4}
        initial="initial"
        animate={controls}
      />
    </m.svg>
  );
}

function LayoutGrid(props: LayoutGridProps) {
  return <IconWrapper icon={IconComponent} {...props} />;
}

export {
  animations,
  LayoutGrid,
  LayoutGrid as LayoutGridIcon,
  type LayoutGridProps,
  type LayoutGridProps as LayoutGridIconProps,
};
