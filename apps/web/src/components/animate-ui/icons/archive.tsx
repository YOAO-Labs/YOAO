"use client";

import { m, type Variants } from "motion/react";
import { IconWrapper, useAnimateIconContext, useIconVariants, type IconProps } from "./icon";

type ArchiveProps = IconProps<keyof typeof animations>;

const animations = {
  default: {
    group: {},
    lid: {
      initial: { y: 0, rotate: 0 },
      animate: {
        y: [0, -1.6, 0],
        rotate: [0, -2.5, 0],
        transformOrigin: "bottom left",
        transition: { duration: 0.55, ease: "easeInOut" },
      },
    },
    box: {
      initial: { y: 0 },
      animate: {
        y: [0, 0.7, 0],
        transition: { duration: 0.55, ease: "easeInOut" },
      },
    },
    handle: {
      initial: { y: 0, scaleX: 1 },
      animate: {
        y: [0, 1, 0],
        scaleX: [1, 1.15, 1],
        transition: { duration: 0.55, ease: "easeInOut" },
      },
    },
  } satisfies Record<string, Variants>,
} as const;

function IconComponent({ size = 18, ...props }: ArchiveProps) {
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
        width="20"
        height="5"
        x="2"
        y="3"
        rx="1"
        variants={variants.lid}
        initial="initial"
        animate={controls}
      />
      <m.path
        d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"
        variants={variants.box}
        initial="initial"
        animate={controls}
      />
      <m.path d="M10 12h4" variants={variants.handle} initial="initial" animate={controls} />
    </m.svg>
  );
}

function Archive(props: ArchiveProps) {
  return <IconWrapper icon={IconComponent} {...props} />;
}

export {
  animations,
  Archive,
  Archive as ArchiveIcon,
  type ArchiveProps,
  type ArchiveProps as ArchiveIconProps,
};
