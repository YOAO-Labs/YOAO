"use client";

import type { ComponentProps } from "react";
import { Switch as SwitchRoot, SwitchThumb } from "@ui-sdk/react/switch";

import { cn } from "@/lib/utils";
import { switchThumbClass, switchTrackClass, type SwitchSize } from "./switch-appearance";

function Switch({
  className,
  size = "default",
  ...props
}: Omit<ComponentProps<typeof SwitchRoot>, "children" | "className"> & {
  className?: string;
  size?: SwitchSize;
}) {
  return (
    <SwitchRoot data-size={size} className={cn(switchTrackClass, className)} {...props}>
      <SwitchThumb className={switchThumbClass} />
    </SwitchRoot>
  );
}

export { Switch };
