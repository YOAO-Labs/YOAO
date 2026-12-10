import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-(--sc-ctrl-gap-md) rounded-md text-sm leading-none font-medium whitespace-nowrap [--sc-icon-stroke:1.75] disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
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
        default:
          "sc-button-optical h-(--sc-ctrl-h-md) px-(--sc-ctrl-px-md) [--sc-button-icon-padding:var(--sc-ctrl-px-md-icon)]",
        xs: "sc-button-optical h-(--sc-ctrl-h-xs) gap-(--sc-ctrl-gap-xs) rounded-md px-(--sc-ctrl-px-xs) text-xs workbench:text-sm [--sc-button-icon-padding:var(--sc-ctrl-px-xs-icon)] [&_svg:not([class*='size-'])]:size-3",
        sm: "sc-button-optical h-(--sc-ctrl-h-sm) gap-(--sc-ctrl-gap-sm) rounded-md px-(--sc-ctrl-px-sm) [--sc-button-icon-padding:var(--sc-ctrl-px-sm-icon)] [&_svg:not([class*='size-'])]:size-3.5",
        lg: "sc-button-optical h-(--sc-ctrl-h-lg) rounded-md px-(--sc-ctrl-px-lg) [--sc-button-icon-padding:var(--sc-ctrl-px-lg-icon)]",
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

function buttonTextEdges(children: React.ReactNode) {
  if (children == null || typeof children !== "object") return undefined;
  let firstIsText: boolean | undefined;
  let lastIsText = false;
  function visit(child: React.ReactNode) {
    if (Array.isArray(child)) {
      child.forEach(visit);
    } else if (
      React.isValidElement<{ children?: React.ReactNode }>(child) &&
      child.type === React.Fragment
    ) {
      visit(child.props.children);
    } else if (child != null && typeof child !== "boolean" && child !== "") {
      lastIsText =
        typeof child === "string" || typeof child === "number" || typeof child === "bigint";
      firstIsText ??= lastIsText;
    }
  }
  visit(children);
  if (firstIsText) return lastIsText ? "start end" : "start";
  return lastIsText ? "end" : undefined;
}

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
      data-text-edges={buttonTextEdges(props.children)}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export { Button, buttonTextEdges, buttonVariants };
