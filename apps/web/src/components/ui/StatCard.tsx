import { cn } from "@/lib/utils";

import { Icon, type IconName } from "./Icon";
import { Sparkline } from "./Sparkline";

interface StatCardProps {
  icon?: IconName;
  label: string;
  value: string | number;
  trend?: number;
  sparkValues?: number[];
  sparkColor?: string;
  hint?: string;
}

export function StatCard({
  icon,
  label,
  value,
  trend,
  sparkValues,
  sparkColor,
  hint,
}: StatCardProps) {
  return (
    <div className="min-w-0 px-4 py-3 first:pl-0 last:pr-0">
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
        <span className="break-words text-xl font-semibold tabular-nums sm:text-2xl">
          {typeof value === "number" ? value.toLocaleString() : value}
        </span>
        {trend !== undefined && (
          <span
            className={cn(
              "text-xs font-medium tabular-nums",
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
        "mb-5 grid grid-cols-2 divide-border border-y border-border sm:divide-x lg:grid-cols-4",
        className,
      )}
    >
      {children}
    </div>
  );
}
