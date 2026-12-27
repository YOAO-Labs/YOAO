import type { ProjectStatsResponse } from "@/api/projects";
import { Sparkline } from "@/components/ui/Sparkline";
import { usePermissions } from "@/hooks/usePermissions";
import { statSeriesHint, statSparkValues, statTrendFromSeries } from "@/utils/projectStatsSeries";

export function ProjectDirectorySummary({ stats }: { stats: ProjectStatsResponse | undefined }) {
  const { isPersonal } = usePermissions();
  const completionRate = stats?.total_data
    ? Math.round((stats.completed / stats.total_data) * 100)
    : undefined;
  const cards = [
    {
      label: "任务总量",
      value: stats?.total_data.toLocaleString(),
      series: stats?.total_data_series,
      color: "var(--sc-chart-1)",
    },
    {
      label: "已完成任务",
      value: stats?.completed.toLocaleString(),
      detail: completionRate === undefined ? undefined : `完成度 ${completionRate}%`,
      series: stats?.completed_series,
      color: "var(--sc-chart-2)",
    },
    {
      label: "AI 派生标注率",
      value: stats ? `${stats.ai_rate}%` : undefined,
      series: stats?.ai_rate_series,
      color: "var(--sc-chart-4)",
    },
    ...(isPersonal
      ? []
      : [
          {
            label: "待审核任务",
            value: stats?.pending_review.toLocaleString(),
            series: stats?.pending_review_series,
            color: "var(--sc-caution)",
          },
        ]),
  ];

  return (
    <dl
      aria-label="可访问项目的任务概览"
      data-slot="stat-strip"
      className={
        isPersonal
          ? "mb-3.5 grid grid-cols-1 gap-3 sm:grid-cols-3"
          : "mb-3.5 grid grid-cols-2 gap-3 md:grid-cols-4"
      }
    >
      {cards.map(({ label, value, detail, series, color }) => {
        const values = statSparkValues(series);
        const trend = statTrendFromSeries(series);
        return (
          <div
            key={label}
            className="min-w-0 rounded-lg border border-border bg-card px-(--sc-pad-box-x) py-(--sc-pad-box-y)"
          >
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="mt-0.5 flex flex-wrap items-baseline gap-x-2 tabular-nums">
              <span className="wrap-anywhere text-heading font-semibold">{value ?? "—"}</span>
              {detail && <span className="text-xs text-muted-foreground">{detail}</span>}
            </dd>
            {values && (
              <dd className="mt-1 flex flex-wrap items-center justify-between gap-x-2 text-xs text-muted-foreground tabular-nums">
                <span className="flex flex-wrap items-baseline gap-x-1.5">
                  <span>{statSeriesHint(series)}</span>
                  {trend !== undefined && (
                    <span>
                      {trend >= 0 ? "↑" : "↓"} {Math.abs(trend)}%
                    </span>
                  )}
                </span>
                <span aria-hidden="true">
                  <Sparkline values={values} color={color} width={48} height={14} />
                </span>
              </dd>
            )}
          </div>
        );
      })}
    </dl>
  );
}
