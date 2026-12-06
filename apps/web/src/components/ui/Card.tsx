import type { ReactNode, CSSProperties, MouseEvent } from "react";

import { cn } from "@/lib/utils";

import { useElementStyle } from "./useElementStyle";

interface CardProps {
  children: ReactNode;
  style?: CSSProperties;
  className?: string;
  onClick?: (e: MouseEvent<HTMLDivElement>) => void;
}

export function Card({ children, style, className, onClick }: CardProps) {
  const styleRef = useElementStyle<HTMLDivElement>(style);
  return (
    <div
      ref={styleRef}
      className={cn(
        "surface-shadow-sm rounded-lg border border-border bg-card",
        onClick && "sc-card-interactive",
        className,
      )}
      onClick={onClick}
    >
      {children}
    </div>
  );
}
