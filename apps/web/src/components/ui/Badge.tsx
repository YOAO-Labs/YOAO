import { forwardRef } from "react";
import type { HTMLAttributes, ReactNode } from "react";

import { badgeVariants } from "@/components/shadcn/ui/badge";
import { cn } from "@/lib/utils";

import { useElementStyle } from "./useElementStyle";

interface BadgeProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children"> {
  variant?: "default" | "success" | "warning" | "danger" | "accent" | "ai" | "outline";
  dot?: boolean;
  children: ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

const variantClassNames: Record<NonNullable<BadgeProps["variant"]>, string> = {
  default: "bg-muted text-muted-foreground",
  success: "bg-status-positive-soft text-status-positive",
  warning: "bg-status-caution-soft text-status-caution",
  danger: "bg-status-danger-soft text-status-danger",
  accent: "bg-status-info-alt-soft text-status-info-alt",
  ai: "bg-status-info-soft text-status-info",
  outline: "border-border text-foreground",
};

export const Badge = forwardRef<HTMLSpanElement, BadgeProps>(function Badge(
  { variant = "default", dot, children, className, style, ...spanProps },
  forwardedRef,
) {
  const styleRef = useElementStyle<HTMLSpanElement>(style, forwardedRef);
  return (
    <span
      data-slot="badge"
      {...spanProps}
      ref={styleRef}
      className={cn(badgeVariants({ variant: "ghost" }), variantClassNames[variant], className)}
    >
      {dot && <span className="size-1.5 rounded-full bg-current opacity-90" />}
      {children}
    </span>
  );
});
