import { useElementStyle } from "@/components/ui/useElementStyle";
import { confidenceTone } from "./IdentityHeader";

const TONE_TRACK_CLASS: Record<string, string> = {
  high: "bg-emerald-500",
  mid: "bg-amber-500",
  low: "bg-chart-1",
};

const TONE_VALUE_CLASS: Record<string, string> = {
  high: "text-chart-emerald",
  mid: "text-chart-amber",
  low: "text-chart-1",
};

export interface ConfidenceBarProps {
  value: number;
}

export function ConfidenceBar({ value }: ConfidenceBarProps) {
  const pct = Math.round(value * 100);
  const scale = Math.min(1, Math.max(0, pct / 100));
  const tone = confidenceTone(value);
  const fillRef = useElementStyle<HTMLDivElement>({ transform: `scaleX(${scale})` });

  return (
    <div className="flex items-center gap-2">
      <span className="flex-none text-sm text-muted-foreground">置信度</span>
      <div className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
        <div ref={fillRef} className={`sc-progress-fill rounded-full ${TONE_TRACK_CLASS[tone]}`} />
      </div>
      <span className={`flex-none text-xs font-semibold tabular-nums ${TONE_VALUE_CLASS[tone]}`}>
        {pct}%
      </span>
    </div>
  );
}
