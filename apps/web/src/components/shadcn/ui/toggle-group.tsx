"use client";

import type { ComponentProps } from "react";
import {
  SegmentedControl as SegmentedRoot,
  SegmentedControlItem as SegmentedItem,
} from "@ui-sdk/react/segmented-control";

import { cn } from "@/lib/utils";
import { toggleVariants } from "./toggle-variants";

const groupClass =
  "inline-flex w-fit max-w-full items-center rounded-md border border-border bg-background p-0.5 data-[orientation=vertical]:flex-col";
const itemClass = "min-w-0 shrink-0 rounded-sm px-2.5 text-muted-foreground focus-visible:z-base";

type SegmentProps<P> = Omit<P, "className" | "render"> & { className?: string };

function SegmentedControl<T extends string>({
  className,
  ...props
}: SegmentProps<ComponentProps<typeof SegmentedRoot<T>>>) {
  return <SegmentedRoot<T> className={cn(groupClass, className)} {...props} />;
}

function SegmentedControlItem({
  className,
  ...props
}: SegmentProps<ComponentProps<typeof SegmentedItem>>) {
  return (
    <SegmentedItem
      className={cn(toggleVariants({ size: "sm" }), itemClass, className)}
      {...props}
    />
  );
}

export { SegmentedControl, SegmentedControlItem };
