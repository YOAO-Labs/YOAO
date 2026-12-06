import { useEffect, useRef } from "react";

import { cn } from "@/lib/utils";

interface ProgressBarProps {
  value: number;
  color?: string;
  neutral?: boolean;
  aiValue?: number;
  inProgressValue?: number;
  style?: React.CSSProperties;
}

function clampRatio(value: number): number {
  return Math.min(1, Math.max(0, value / 100));
}

const UNITLESS_STYLE_KEYS = new Set([
  "flex",
  "flexGrow",
  "flexShrink",
  "fontWeight",
  "lineHeight",
  "opacity",
  "order",
  "zIndex",
]);

function toCssPropertyName(key: string): string {
  if (key.startsWith("--")) return key;
  return key.replace(/[A-Z]/g, (match) => `-${match.toLowerCase()}`);
}

function serializeStyleValue(
  key: string,
  value: React.CSSProperties[keyof React.CSSProperties],
): string {
  if (value === null || value === undefined || typeof value === "boolean") return "";
  if (typeof value === "number" && value !== 0 && !UNITLESS_STYLE_KEYS.has(key)) {
    return `${value}px`;
  }
  return String(value);
}

export function ProgressBar({
  value,
  color = "var(--sc-chart-1)",
  neutral = false,
  aiValue,
  inProgressValue,
  style,
}: ProgressBarProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const callerStyleKeysRef = useRef<Array<keyof React.CSSProperties>>([]);
  const normalizedAiValue = aiValue ? Math.min(100, Math.max(0, aiValue)) : 0;
  const inProgressScale = inProgressValue !== undefined ? clampRatio(inProgressValue) : 0;
  const aiScale = clampRatio(normalizedAiValue);
  const manualScale = clampRatio(value - normalizedAiValue);

  useEffect(() => {
    const element = rootRef.current;
    if (!element) return;

    for (const key of callerStyleKeysRef.current) {
      if (!style || !(key in style)) {
        element.style.removeProperty(toCssPropertyName(String(key)));
      }
    }

    if (style) {
      for (const [key, value] of Object.entries(style)) {
        element.style.setProperty(toCssPropertyName(key), serializeStyleValue(key, value));
      }
      callerStyleKeysRef.current = Object.keys(style) as Array<keyof React.CSSProperties>;
    } else {
      callerStyleKeysRef.current = [];
    }
  }, [style]);

  const segBase = "sc-progress-fill rounded-[inherit]";

  return (
    <div ref={rootRef} className="relative h-1.5 overflow-hidden rounded-full bg-muted">
      {inProgressValue !== undefined && inProgressValue > 0 && (
        <i
          ref={(element) => {
            if (element) element.style.transform = `scaleX(${inProgressScale})`;
          }}
          className={cn(segBase, "bg-foreground/10", neutral && "transition-none")}
        />
      )}
      {aiValue !== undefined && aiValue > 0 && (
        <i
          ref={(element) => {
            if (element) element.style.transform = `scaleX(${aiScale})`;
          }}
          className={cn(segBase, neutral ? "bg-foreground/40 transition-none" : "bg-status-info")}
        />
      )}
      <i
        ref={(element) => {
          if (!element) return;
          element.style.transform =
            normalizedAiValue > 0
              ? `translateX(${aiScale * 100}%) scaleX(${manualScale})`
              : `scaleX(${manualScale})`;
          element.style.background = neutral ? "var(--sc-muted-foreground)" : color;
        }}
        className={cn(segBase, neutral && "transition-none")}
      />
    </div>
  );
}
