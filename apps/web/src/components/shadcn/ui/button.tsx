import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-(--sc-ctrl-gap-md) rounded-md text-sm leading-none font-medium whitespace-nowrap disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "sc-press bg-primary text-primary-foreground hover:bg-primary-hover",
        destructive: "sc-press bg-destructive text-destructive-foreground hover:bg-status-danger",
        outline:
          "sc-press border border-strong bg-transparent text-secondary-foreground hover:bg-accent hover:text-foreground",
        secondary: "sc-press bg-secondary text-secondary-foreground hover:bg-accent",
        ghost: "sc-press hover:bg-accent hover:text-accent-foreground",
        link: "text-foreground underline decoration-strong underline-offset-4 transition-colors hover:decoration-current",
      },
      size: {
        default: "h-(--sc-ctrl-h-md) px-(--sc-ctrl-px-md) has-[>svg]:px-(--sc-ctrl-px-md-icon)",
        xs: "h-(--sc-ctrl-h-xs) gap-(--sc-ctrl-gap-xs) rounded-md px-(--sc-ctrl-px-xs) text-xs workbench:text-sm has-[>svg]:px-(--sc-ctrl-px-xs-icon) [&_svg:not([class*='size-'])]:size-3",
        sm: "h-(--sc-ctrl-h-sm) gap-(--sc-ctrl-gap-sm) rounded-md px-(--sc-ctrl-px-sm) has-[>svg]:px-(--sc-ctrl-px-sm-icon) [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-(--sc-ctrl-h-lg) rounded-md px-(--sc-ctrl-px-lg) has-[>svg]:px-(--sc-ctrl-px-lg-icon)",
        icon: "size-(--sc-ctrl-h-md)",
        "icon-xs": "size-(--sc-ctrl-h-xs) rounded-md [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-(--sc-ctrl-h-sm) [&_svg:not([class*='size-'])]:size-3.5",
        "icon-lg": "size-(--sc-ctrl-h-lg)",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: React.ComponentProps<"button"> & VariantProps<typeof buttonVariants>) {
  return (
    <button
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export { Button, buttonVariants };
