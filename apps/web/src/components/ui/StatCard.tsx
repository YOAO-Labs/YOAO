import { cn } from "@/lib/utils";
import { useAppMotion } from "@/components/motion/MotionRuntimeContext";

import { Icon, type IconName } from "./Icon";
import { Sparkline } from "./Sparkline";

interface StatCardProps {
  icon?: IconName;
  label: string;
  value: string | number;
  animateValue?: boolean;
  trend?: number;
  sparkValues?: number[];
  sparkColor?: string;
  hint?: string;
}

interface ParsedStatNumber {
  number: number;
  decimals: number;
  thousandSeparator?: string;
  prefix: string;
  suffix: string;
  formatted: string;
}

const NUMERIC_VALUE_RE = /^([$¥€£]?)(-?(?:\d{1,3}(?:,\d{3})+|\d+))(?:\.(\d+))?(%|\s*ms|s|m|天)?$/;

function parseAnimatedStatValue(value: string | number): ParsedStatNumber | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const str = String(value);
    const dotIndex = str.indexOf(".");
    const decimals = dotIndex >= 0 ? str.length - dotIndex - 1 : 0;
    return {
      number: value,
      decimals,
      thousandSeparator: ",",
      prefix: "",
      suffix: "",
      formatted: value.toLocaleString(),
    };
  }

  const trimmed = value.trim();
  const match = NUMERIC_VALUE_RE.exec(trimmed);
  if (!match) return null;

  const prefix = match[1] ?? "";
  const rawInt = match[2] ?? "0";
  const rawFrac = match[3];
  const suffix = match[4] ?? "";
  const normalized = `${rawInt.replace(/,/g, "")}${rawFrac ? `.${rawFrac}` : ""}`;
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return null;

  const hasComma = rawInt.includes(",");
  const absDigits = rawInt.replace(/[-,]/g, "").length;
  return {
    number: parsed,
    decimals: rawFrac ? rawFrac.length : 0,
    thousandSeparator: hasComma || absDigits >= 4 ? "," : undefined,
    prefix,
    suffix,
    formatted: trimmed,
  };
}

export function StatCard({
  icon,
  label,
  value,
  animateValue = false,
  trend,
  sparkValues,
  sparkColor,
  hint,
}: StatCardProps) {
  const motion = useAppMotion();
  const parsed = animateValue && motion ? parseAnimatedStatValue(value) : null;
  const displayValue = typeof value === "number" ? value.toLocaleString() : value;

  return (
    <div className="min-w-0 px-(--sc-pad-box-x) py-(--sc-pad-box-y) first:pl-0 last:pr-0">
      <div className="mb-1.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
        {icon && <Icon name={icon} size={13} className="shrink-0" />}
        <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
          {label}
        </span>
        {hint && (
          <span className="w-full text-xs text-muted-foreground sm:ml-auto sm:w-auto">{hint}</span>
        )}
      </div>
      <div className="flex flex-wrap items-baseline gap-x-1.5">
        <span className="break-words font-sans text-heading font-semibold tabular-nums">
          {parsed && motion ? (
            <motion.CountingValueMotion
              number={parsed.number}
              decimals={parsed.decimals}
              thousandSeparator={parsed.thousandSeparator}
              prefix={parsed.prefix}
              suffix={parsed.suffix}
              formatted={parsed.formatted}
            />
          ) : (
            displayValue
          )}
        </span>
        {trend !== undefined && (
          <span
            className={cn(
              "font-sans text-xs font-medium tabular-nums",
              trend >= 0 ? "text-status-positive" : "text-status-danger",
            )}
          >
            {trend >= 0 ? "↑" : "↓"} {Math.abs(trend)}%
          </span>
        )}
      </div>
      {sparkValues && (
        <div className="mt-2 h-7">
          <Sparkline values={sparkValues} color={sparkColor} width={240} />
        </div>
      )}
    </div>
  );
}

export function StatStrip({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      data-slot="stat-strip"
      className={cn(
        "mb-3.5 grid grid-cols-2 divide-border border-y border-border max-lg:[&>*:nth-child(even)]:pr-0 max-lg:[&>*:nth-child(odd)]:pl-0 sm:divide-x lg:grid-cols-4",
        className,
      )}
    >
      {children}
    </div>
  );
}
