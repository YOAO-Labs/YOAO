"use client";

import { m, type Variants } from "motion/react";
import { IconWrapper, useAnimateIconContext, useIconVariants, type IconProps } from "./icon";

type HouseProps = IconProps<keyof typeof animations>;

const animations = {
  default: {
    group: {
      initial: { y: 0, scale: 1 },
      animate: {
        y: [0, -1.2, 0],
        scale: [1, 1.04, 1],
        transition: { duration: 0.5, ease: "easeInOut" },
      },
    },
    door: {
      initial: { scaleY: 1 },
      animate: {
        scaleY: [1, 0.8, 1.05, 1],
        transformOrigin: "bottom center",
        transition: { duration: 0.55, ease: "easeInOut" },
      },
    },
    walls: {},
  } satisfies Record<string, Variants>,
} as const;

function IconComponent({ size = 18, ...props }: HouseProps) {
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
        d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"
        variants={variants.door}
        initial="initial"
        animate={controls}
      />
      <m.path
        d="M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"
        variants={variants.walls}
        initial="initial"
        animate={controls}
      />
    </m.svg>
  );
}

function House(props: HouseProps) {
  return <IconWrapper icon={IconComponent} {...props} />;
}

export {
  animations,
  House,
  House as HouseIcon,
  type HouseProps,
  type HouseProps as HouseIconProps,
};
