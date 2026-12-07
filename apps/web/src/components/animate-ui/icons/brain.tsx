"use client";

import { m, type Variants } from "motion/react";
import { IconWrapper, useAnimateIconContext, useIconVariants, type IconProps } from "./icon";

type BrainProps = IconProps<keyof typeof animations>;

const animations = {
  default: {
    group: {
      initial: { scale: 1 },
      animate: {
        scale: [1, 0.95, 1.05, 1],
        transition: { duration: 0.65, ease: "easeInOut" },
      },
    },
    stem: {
      initial: { pathLength: 1, opacity: 1 },
      animate: {
        pathLength: [1, 0.35, 1],
        opacity: [1, 0.65, 1],
        transition: { duration: 0.6, ease: "easeInOut" },
      },
    },
    synapse: {
      initial: { pathLength: 1, opacity: 1 },
      animate: {
        pathLength: [1, 0.25, 1],
        opacity: [1, 0.6, 1],
        transition: { duration: 0.6, ease: "easeInOut", delay: 0.08 },
      },
    },
    lobeTop: {},
    lobeRightTop: {
      initial: { opacity: 1 },
      animate: {
        opacity: [1, 0.6, 1],
        transition: { duration: 0.5, ease: "easeInOut", delay: 0.06 },
      },
    },
    lobeRightBottom: {
      initial: { opacity: 1 },
      animate: {
        opacity: [1, 0.6, 1],
        transition: { duration: 0.5, ease: "easeInOut", delay: 0.12 },
      },
    },
    lobeBottom: {},
    lobeLeftBottom: {
      initial: { opacity: 1 },
      animate: {
        opacity: [1, 0.6, 1],
        transition: { duration: 0.5, ease: "easeInOut", delay: 0.12 },
      },
    },
    lobeLeftTop: {
      initial: { opacity: 1 },
      animate: {
        opacity: [1, 0.6, 1],
        transition: { duration: 0.5, ease: "easeInOut", delay: 0.06 },
      },
    },
  } satisfies Record<string, Variants>,
} as const;

function IconComponent({ size = 18, ...props }: BrainProps) {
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
      <m.path d="M12 18V5" variants={variants.stem} initial="initial" animate={controls} />
      <m.path
        d="M15 13a4.17 4.17 0 0 1-3-4 4.17 4.17 0 0 1-3 4"
        variants={variants.synapse}
        initial="initial"
        animate={controls}
      />
      <m.path
        d="M17.598 6.5A3 3 0 1 0 12 5a3 3 0 1 0-5.598 1.5"
        variants={variants.lobeTop}
        initial="initial"
        animate={controls}
      />
      <m.path
        d="M17.997 5.125a4 4 0 0 1 2.526 5.77"
        variants={variants.lobeRightTop}
        initial="initial"
        animate={controls}
      />
      <m.path
        d="M18 18a4 4 0 0 0 2-7.464"
        variants={variants.lobeRightBottom}
        initial="initial"
        animate={controls}
      />
      <m.path
        d="M19.967 17.483A4 4 0 1 1 12 18a4 4 0 1 1-7.967-.517"
        variants={variants.lobeBottom}
        initial="initial"
        animate={controls}
      />
      <m.path
        d="M6 18a4 4 0 0 1-2-7.464"
        variants={variants.lobeLeftBottom}
        initial="initial"
        animate={controls}
      />
      <m.path
        d="M6.003 5.125a4 4 0 0 0-2.526 5.77"
        variants={variants.lobeLeftTop}
        initial="initial"
        animate={controls}
      />
    </m.svg>
  );
}

function Brain(props: BrainProps) {
  return <IconWrapper icon={IconComponent} {...props} />;
}

export {
  animations,
  Brain,
  Brain as BrainIcon,
  type BrainProps,
  type BrainProps as BrainIconProps,
};
