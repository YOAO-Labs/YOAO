import { useReviewerTodayMini } from "@/hooks/useDashboard";

function formatSeconds(s: number | null): string {
  if (s === null || !Number.isFinite(s)) return "—";
  if (s < 60) return `${Math.round(s)} s`;
  const m = Math.floor(s / 60);
  const rest = Math.round(s - m * 60);
  return `${m}m ${rest}s`;
}

export function ReviewerMiniPanel() {
  const { data, isLoading } = useReviewerTodayMini();
  const approved = data?.approved_today ?? 0;
  const rejected = data?.rejected_today ?? 0;
  const avg = data?.avg_review_seconds ?? null;

  return (
    <dl
      data-testid="reviewer-mini-panel"
      aria-label="今日审核概览"
      className="inline-flex h-(--sc-ctrl-h-xs) items-center gap-2.5 whitespace-nowrap rounded-md border border-border bg-muted/40 px-2.5 font-sans text-xs tabular-nums"
    >
      <Stat label="今日通过" value={isLoading ? "…" : approved.toString()} accent="success" />
      <Stat label="今日退回" value={isLoading ? "…" : rejected.toString()} accent="danger" />
      <Stat label="平均耗时" value={isLoading ? "…" : formatSeconds(avg)} accent="muted" />
    </dl>
  );
}

function Stat({
  label,
  value,
  accent,
}: {
  label: string;
  value: string;
  accent: "success" | "danger" | "muted";
}) {
  const accentClass =
    accent === "success"
      ? "text-status-positive"
      : accent === "danger"
        ? "text-status-danger"
        : "text-muted-foreground";
  return (
    <div className="inline-flex items-baseline gap-1">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={`font-semibold ${accentClass}`}>{value}</dd>
    </div>
  );
}
