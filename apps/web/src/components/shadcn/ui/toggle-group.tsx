"use client";

import * as React from "react";
import { type VariantProps } from "class-variance-authority";
import {
  SegmentedControl as SegmentedRoot,
  SegmentedControlItem as SegmentedItem,
} from "@ui-sdk/react/segmented-control";
import { ToggleGroup as ToggleGroupPrimitive } from "radix-ui";

import { cn } from "@/lib/utils";
import { toggleVariants } from "@/components/shadcn/ui/toggle";
import styles from "./toggle-group.module.css";

const groupClass =
  "inline-flex w-fit max-w-full items-center rounded-md border border-border bg-background p-0.5 data-[orientation=vertical]:flex-col";
const itemClass = "min-w-0 shrink-0 rounded-sm px-2.5 text-muted-foreground focus-visible:z-base";

type SegmentProps<P> = Omit<P, "className" | "render"> & { className?: string };

function SegmentedControl<T extends string>({
  className,
  ...props
}: SegmentProps<React.ComponentProps<typeof SegmentedRoot<T>>>) {
  return <SegmentedRoot<T> className={cn(groupClass, className)} {...props} />;
}

function SegmentedControlItem({
  className,
  ...props
}: SegmentProps<React.ComponentProps<typeof SegmentedItem>>) {
  return (
    <SegmentedItem
      className={cn(toggleVariants({ size: "sm" }), itemClass, className)}
      {...props}
    />
  );
}

const ToggleGroupContext = React.createContext<
  VariantProps<typeof toggleVariants> & {
    spacing?: number;
  }
>({
  size: "default",
  variant: "default",
  spacing: 0,
});

function ToggleGroup({
  className,
  variant,
  size,
  spacing = 0,
  children,
  ...props
}: React.ComponentProps<typeof ToggleGroupPrimitive.Root> &
  VariantProps<typeof toggleVariants> & {
    spacing?: number;
  }) {
  return (
    <ToggleGroupPrimitive.Root
      data-slot="toggle-group"
      data-variant={variant}
      data-size={size}
      data-spacing={spacing}
      // eslint-disable-next-line no-restricted-syntax -- spacing is a bounded CSS custom property consumed by the local module.
      style={{ "--toggle-group-gap": spacing } as React.CSSProperties}
      className={cn(groupClass, styles.root, className)}
      {...props}
    >
      <ToggleGroupContext.Provider value={{ variant, size, spacing }}>
        {children}
      </ToggleGroupContext.Provider>
    </ToggleGroupPrimitive.Root>
  );
}

function ToggleGroupItem({
  className,
  children,
  variant,
  size,
  ...props
}: React.ComponentProps<typeof ToggleGroupPrimitive.Item> & VariantProps<typeof toggleVariants>) {
  const context = React.useContext(ToggleGroupContext);

  return (
    <ToggleGroupPrimitive.Item
      data-slot="toggle-group-item"
      data-variant={context.variant || variant}
      data-size={context.size || size}
      data-spacing={context.spacing}
      className={cn(
        toggleVariants({
          variant: context.variant || variant,
          size: context.size || size,
        }),
        itemClass,
        className,
      )}
      {...props}
    >
      {children}
    </ToggleGroupPrimitive.Item>
  );
}

export { SegmentedControl, SegmentedControlItem, ToggleGroup, ToggleGroupItem };
