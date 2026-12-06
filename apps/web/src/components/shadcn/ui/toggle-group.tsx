"use client";

import { useEffect, useRef } from "react";
import type { ComponentProps, ReactNode } from "react";
import {
  SegmentedControl as SegmentedRoot,
  SegmentedControlIndicator,
  SegmentedControlItem as SegmentedItem,
} from "@ui-sdk/react/segmented-control";

import { cn } from "@/lib/utils";

const groupClass =
  "sc-segmented inline-flex w-fit max-w-full flex-nowrap items-center overflow-x-auto rounded-[18px] border border-border bg-card p-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden data-[orientation=vertical]:flex-col";
const itemClass =
  "sc-segmented-item relative z-local-1 inline-flex h-7 min-w-0 shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-transparent px-2.5 text-sm font-normal text-muted-foreground hover:text-foreground aria-checked:font-medium aria-checked:text-foreground disabled:pointer-events-none disabled:opacity-50 focus-visible:z-base [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5";

type SegmentProps<P> = Omit<P, "className" | "render"> & { className?: string };

function SegmentedControl<T extends string>({
  children,
  className,
  ...props
}: Omit<SegmentProps<ComponentProps<typeof SegmentedRoot<T>>>, "children"> & {
  children?: ReactNode;
}) {
  const indicatorRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    let frame2 = 0;
    const frame1 = requestAnimationFrame(() => {
      frame2 = requestAnimationFrame(() => {
        indicatorRef.current?.setAttribute("data-indicator-ready", "");
      });
    });
    return () => {
      cancelAnimationFrame(frame1);
      cancelAnimationFrame(frame2);
    };
  }, []);

  return (
    <SegmentedRoot<T> className={cn(groupClass, className)} {...props}>
      <SegmentedControlIndicator ref={indicatorRef} className="sc-segmented-indicator" />
      {children}
    </SegmentedRoot>
  );
}

function SegmentedControlItem({
  className,
  ...props
}: SegmentProps<ComponentProps<typeof SegmentedItem>>) {
  return <SegmentedItem className={cn(itemClass, className)} {...props} />;
}

export { SegmentedControl, SegmentedControlItem };
