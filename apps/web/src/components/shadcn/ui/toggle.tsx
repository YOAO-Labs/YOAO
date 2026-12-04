import type { ComponentProps } from "react";
import type { VariantProps } from "class-variance-authority";
import { Toggle as ToggleRoot } from "@ui-sdk/react/toggle";

import { cn } from "@/lib/utils";
import { toggleVariants } from "./toggle-variants";

type ToggleProps = Omit<ComponentProps<typeof ToggleRoot>, "className"> &
  VariantProps<typeof toggleVariants> & { className?: string };

function Toggle({ className, variant, size, ...props }: ToggleProps) {
  return <ToggleRoot className={cn(toggleVariants({ variant, size, className }))} {...props} />;
}

export { Toggle };
