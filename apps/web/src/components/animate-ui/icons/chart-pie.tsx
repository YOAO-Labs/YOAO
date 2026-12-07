"use client";

import { m, type Variants } from "motion/react";
import { IconWrapper, useAnimateIconContext, useIconVariants, type IconProps } from "./icon";

type ChartPieProps = IconProps<keyof typeof animations>;

const animations = {
  default: {
    group: {},
    slice: {
      initial: { x: 0, y: 0 },
      animate: {
        x: [0, 1.1, 0],
        y: [0, -1.1, 0],
        transition: { duration: 0.55, ease: "easeInOut" },
      },
    },
    body: {
      initial: { scale: 1 },
      animate: {
        scale: [1, 0.96, 1],
        transition: { duration: 0.55, ease: "easeInOut" },
      },
    },
  } satisfies Record<string, Variants>,
} as const;

function IconComponent({ size = 18, ...props }: ChartPieProps) {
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
        d="M21 12c.552 0 1.005-.449.95-.998a10 10 0 0 0-8.953-8.951c-.55-.055-.998.398-.998.95v8a1 1 0 0 0 1 1z"
        variants={variants.slice}
        initial="initial"
        animate={controls}
      />
      <m.path
        d="M21.21 15.89A10 10 0 1 1 8 2.83"
        variants={variants.body}
        initial="initial"
        animate={controls}
      />
    </m.svg>
  );
}

function ChartPie(props: ChartPieProps) {
  return <IconWrapper icon={IconComponent} {...props} />;
}

export {
  animations,
  ChartPie,
  ChartPie as ChartPieIcon,
  type ChartPieProps,
  type ChartPieProps as ChartPieIconProps,
};
