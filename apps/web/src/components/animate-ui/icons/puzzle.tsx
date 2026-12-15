"use client";

import { m, type Variants } from "motion/react";
import { IconWrapper, useAnimateIconContext, useIconVariants, type IconProps } from "./icon";

type PuzzleProps = IconProps<keyof typeof animations>;

const animations = {
  default: {
    group: {
      initial: { rotate: 0, scale: 1 },
      animate: {
        rotate: [0, -10, 6, 0],
        scale: [1, 0.94, 1.05, 1],
        transition: { duration: 0.55, ease: "easeInOut" },
      },
    },
    piece: {},
  } satisfies Record<string, Variants>,
} as const;

function IconComponent({ size = 18, ...props }: PuzzleProps) {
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
        d="M15.39 4.39a1 1 0 0 0 1.68-.474 2.5 2.5 0 1 1 3.014 3.015 1 1 0 0 0-.474 1.68l1.683 1.682a2.414 2.414 0 0 1 0 3.414L19.61 15.39a1 1 0 0 1-1.68-.474 2.5 2.5 0 1 0-3.014 3.015 1 1 0 0 1 .474 1.68l-1.683 1.682a2.414 2.414 0 0 1-3.414 0L8.61 19.61a1 1 0 0 0-1.68.474 2.5 2.5 0 1 1-3.014-3.015 1 1 0 0 0 .474-1.68l-1.683-1.682a2.414 2.414 0 0 1 0-3.414L4.39 8.61a1 1 0 0 1 1.68.474 2.5 2.5 0 1 0 3.014-3.015 1 1 0 0 1-.474-1.68l1.683-1.682a2.414 2.414 0 0 1 3.414 0z"
        variants={variants.piece}
        initial="initial"
        animate={controls}
      />
    </m.svg>
  );
}

function Puzzle(props: PuzzleProps) {
  return <IconWrapper icon={IconComponent} {...props} />;
}

export {
  animations,
  Puzzle,
  Puzzle as PuzzleIcon,
  type PuzzleProps,
  type PuzzleProps as PuzzleIconProps,
};
