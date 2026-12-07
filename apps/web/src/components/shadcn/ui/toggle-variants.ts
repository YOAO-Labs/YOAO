import { cva } from "class-variance-authority";

export const toggleVariants = cva(
  "inline-flex items-center justify-center gap-(--sc-ctrl-gap-sm) rounded-md text-sm leading-none font-medium whitespace-nowrap transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive toggle-on:bg-selected toggle-on:text-foreground toggle-on:inset-ring-1 toggle-on:inset-ring-foreground [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-transparent",
        outline:
          "border border-input bg-transparent shadow-xs hover:bg-accent hover:text-accent-foreground",
      },
      size: {
        default: "h-(--sc-ctrl-h-md) min-w-(--sc-ctrl-h-md) px-2",
        sm: "h-(--sc-ctrl-h-sm) min-w-(--sc-ctrl-h-sm) px-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-(--sc-ctrl-h-lg) min-w-(--sc-ctrl-h-lg) px-2.5",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);
