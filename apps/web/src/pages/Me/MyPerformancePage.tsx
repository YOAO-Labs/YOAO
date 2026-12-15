import { useMemo, type CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Page, PageHeader } from "@/components/layout/Page";
import { NAV } from "@/components/shell/navigation";
import { StatCard, StatStrip } from "@/components/ui/StatCard";
import { dashboardApi } from "@/api/dashboard";
import { Icon, type IconName } from "@/components/ui/Icon";
import { useTheme } from "@/hooks/useTheme";
import { REJECT_REASON_TYPE_LABELS } from "@/pages/Review/rejectReasonTypes";
import styles from "./MyPerformancePage.module.css";

const PERIOD = "4w";

const WEEK_LABELS = ["前 3 周", "前 2 周", "上周", "本周"];

function cssVar(name: string): string {
  if (typeof window === "undefined") return "";
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export function MyPerformancePage() {
  const perfQ = useQuery({
    queryKey: ["me", "performance", PERIOD],
    queryFn: () => dashboardApi.getMyPerformance(PERIOD),
  });

  useTheme();
  const accent = cssVar("--sc-chart-1");
  const muted = cssVar("--sc-muted-foreground");
  const danger = cssVar("--sc-destructive");
  const gridColor = cssVar("--sc-border");
  const axisTick = useMemo(() => ({ fontSize: "var(--sc-text-xs)", fill: muted }), [muted]);
  const axisLine = useMemo(() => ({ stroke: gridColor }), [gridColor]);
  const tooltipContentStyle = useMemo<CSSProperties>(
    () => ({
      background: "var(--sc-card)",
      border: "1px solid var(--sc-border)",
      borderRadius: "var(--radius-md)",
      boxShadow: "var(--shadow-md)",
      color: "var(--sc-foreground)",
    }),
    [],
  );
  const tooltipLabelStyle = useMemo<CSSProperties>(
    () => ({ color: "var(--sc-foreground)", fontWeight: 600 }),
    [],
  );
  const tooltipItemStyle = useMemo<CSSProperties>(
    () => ({ color: "var(--sc-muted-foreground)" }),
    [],
  );

  const data = perfQ.data;

  const trendData = useMemo(() => {
    if (!data) return [];
    return WEEK_LABELS.map((label, i) => ({
      name: label,
      我的产出: data.trend_throughput[i] ?? 0,
      团队均线: data.team_trend_throughput[i] ?? 0,
    }));
  }, [data]);

  const histogramData = useMemo(() => {
    if (!data) return [];
    return data.duration_histogram.map((b) => ({
      name: `${Math.round(b.upper_ms / 1000)}s`,
      count: b.count,
    }));
  }, [data]);

  const rejectData = useMemo(() => {
    if (!data) return [];
    return data.reject_reason_breakdown.map((r) => ({
      name:
        REJECT_REASON_TYPE_LABELS[r.reason_type as keyof typeof REJECT_REASON_TYPE_LABELS] ??
        r.reason_type,
      value: r.count,
    }));
  }, [data]);

  const classData = useMemo(() => {
    if (!data) return [];
    return data.class_distribution.map((c) => ({ name: c.class_name, value: c.count }));
  }, [data]);

  const durationSampleCount = useMemo(() => {
    if (!data) return 0;
    return data.duration_histogram.reduce((sum, b) => sum + b.count, 0);
  }, [data]);

  const rejectTotal = useMemo(() => {
    if (!data) return 0;
    return data.reject_reason_breakdown.reduce((sum, r) => sum + r.count, 0);
  }, [data]);

  const avgQuality = useMemo(() => {
    if (!data || data.trend_quality.length === 0) return null;
    const sum = data.trend_quality.reduce((total, value) => total + value, 0);
    return Math.round(sum / data.trend_quality.length);
  }, [data]);

  const latestMine = data?.trend_throughput[WEEK_LABELS.length - 1] ?? null;
  const latestTeam = data?.team_trend_throughput[WEEK_LABELS.length - 1] ?? null;
  const topClass = classData[0];

  const otherClassPct = useMemo(() => {
    if (!data || data.class_distribution.length === 0) return 0;
    const sum = data.class_distribution.reduce((s, c) => s + c.pct, 0);
    return Math.max(0, 100 - sum);
  }, [data]);

  return (
    <Page>
      <PageHeader
        title={NAV.myPerformance.label}
        description="近 4 周个人产出与团队均线对比。"
        hints={[
          {
            kind: "help",
            label: "查看绩效统计口径",
            content: "默认按近 4 周滚动窗口实时统计个人吞吐、质量分与耗时分布。",
          },
        ]}
      />

      {perfQ.isError && <div className={styles.notReady}>绩效数据暂不可用，请稍后再试。</div>}

      {data && (
        <>
          <StatStrip className="lg:grid-cols-5">
            <StatCard
              icon="activity"
              label="本期产出"
              value={data.throughput}
              hint={`本周 ${formatMaybeNumber(latestMine)} / 团队 ${formatMaybeNumber(latestTeam)}`}
            />
            <StatCard
              icon="checkCircle"
              label="质量分"
              value={`${data.quality_score}/100`}
              hint={avgQuality === null ? "暂无趋势样本" : `4 周均值 ${avgQuality}`}
            />
            <StatCard
              icon="arrowRight"
              label="周环比"
              value={
                data.weekly_compare_pct === null
                  ? "—"
                  : `${data.weekly_compare_pct > 0 ? "+" : ""}${data.weekly_compare_pct}%`
              }
              trend={data.weekly_compare_pct ?? undefined}
              hint={data.weekly_compare_pct === null ? "暂无上周对比" : "相对上周产出"}
            />
            <StatCard
              icon="clock"
              label="耗时 p50 / p95"
              value={
                data.p50_duration_ms !== null
                  ? `${Math.round(data.p50_duration_ms / 1000)}s / ${Math.round(
                      (data.p95_duration_ms ?? 0) / 1000,
                    )}s`
                  : "—"
              }
              hint={`耗时样本 ${durationSampleCount.toLocaleString()} 次`}
            />
            <StatCard
              icon="shield"
              label="首过率"
              value={
                data.first_pass_yield === null ? "—" : `${Math.round(data.first_pass_yield * 100)}%`
              }
              hint={`Reject ${rejectTotal.toLocaleString()} 次`}
            />
          </StatStrip>

          <div className={styles.grid}>
            <div className={`${styles.card} ${styles.cardWide}`}>
              <div className={styles.cardHeader}>
                <div>
                  <h2 className={styles.cardTitle}>产出趋势 · 我 vs 团队均线（近 4 周）</h2>
                  <p className={styles.cardHint}>
                    本周个人 {formatMaybeNumber(latestMine)}，团队均线{" "}
                    {formatMaybeNumber(latestTeam)}
                  </p>
                </div>
                <span className={styles.cardBadge}>4 周</span>
              </div>
              <div className={styles.chartWrap}>
                <ResponsiveContainer width="100%" height={280}>
                  <LineChart data={trendData} margin={{ top: 8, right: 16, bottom: 8, left: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke={gridColor} />
                    <XAxis dataKey="name" tick={axisTick} axisLine={axisLine} tickLine={axisLine} />
                    <YAxis
                      tick={axisTick}
                      axisLine={axisLine}
                      tickLine={axisLine}
                      allowDecimals={false}
                    />
                    <Tooltip
                      contentStyle={tooltipContentStyle}
                      labelStyle={tooltipLabelStyle}
                      itemStyle={tooltipItemStyle}
                      cursor={{ stroke: gridColor, strokeDasharray: "4 4" }}
                    />
                    <Legend wrapperStyle={{ color: muted, fontSize: "var(--sc-text-xs)" }} />
                    <Line
                      type="monotone"
                      dataKey="我的产出"
                      stroke={accent}
                      strokeWidth={2}
                      dot={{ r: 3, strokeWidth: 2, fill: "var(--sc-card)" }}
                      activeDot={{ r: 5 }}
                    />
                    <Line
                      type="monotone"
                      dataKey="团队均线"
                      stroke={muted}
                      strokeWidth={2}
                      strokeDasharray="5 4"
                      dot={{ r: 2, strokeWidth: 2, fill: "var(--sc-card)" }}
                    />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className={styles.card}>
              <div className={styles.cardHeader}>
                <div>
                  <h2 className={styles.cardTitle}>标注耗时分布</h2>
                  <p className={styles.cardHint}>
                    样本 {durationSampleCount.toLocaleString()} 次，横轴为分桶上限
                  </p>
                </div>
              </div>
              {histogramData.length === 0 ? (
                <EmptyState icon="clock" text="所选范围内暂无耗时样本" />
              ) : (
                <div className={styles.chartWrap}>
                  <ResponsiveContainer width="100%" height={240}>
                    <BarChart
                      data={histogramData}
                      margin={{ top: 8, right: 8, bottom: 8, left: 0 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke={gridColor} />
                      <XAxis
                        dataKey="name"
                        tick={axisTick}
                        axisLine={axisLine}
                        tickLine={axisLine}
                      />
                      <YAxis
                        tick={axisTick}
                        axisLine={axisLine}
                        tickLine={axisLine}
                        allowDecimals={false}
                      />
                      <Tooltip
                        contentStyle={tooltipContentStyle}
                        labelStyle={tooltipLabelStyle}
                        itemStyle={tooltipItemStyle}
                        cursor={{ fill: "var(--sc-muted)" }}
                      />
                      <Bar dataKey="count" name="次数" fill={accent} radius={[3, 3, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>

            <div className={styles.card}>
              <div className={styles.cardHeader}>
                <div>
                  <h2 className={styles.cardTitle}>Reject 原因分布</h2>
                  <p className={styles.cardHint}>累计 {rejectTotal.toLocaleString()} 次驳回</p>
                </div>
              </div>
              {rejectData.length === 0 ? (
                <EmptyState icon="checkCircle" text="所选范围内无被驳回记录" />
              ) : (
                <div className={styles.chartWrap}>
                  <ResponsiveContainer width="100%" height={200}>
                    <BarChart
                      layout="vertical"
                      data={rejectData}
                      margin={{ top: 4, right: 12, bottom: 4, left: 0 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke={gridColor} horizontal={false} />
                      <XAxis
                        type="number"
                        tick={axisTick}
                        axisLine={axisLine}
                        tickLine={axisLine}
                        allowDecimals={false}
                      />
                      <YAxis
                        type="category"
                        dataKey="name"
                        width={72}
                        tick={axisTick}
                        axisLine={axisLine}
                        tickLine={axisLine}
                      />
                      <Tooltip
                        contentStyle={tooltipContentStyle}
                        labelStyle={tooltipLabelStyle}
                        itemStyle={tooltipItemStyle}
                        cursor={{ fill: "var(--sc-muted)" }}
                      />
                      <Bar dataKey="value" name="次数" fill={danger} radius={[0, 3, 3, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>

            <div className={styles.card}>
              <div className={styles.cardHeader}>
                <div>
                  <h2 className={styles.cardTitle}>类别覆盖(top {classData.length || ""})</h2>
                  <p className={styles.cardHint}>
                    {topClass
                      ? `最多：${topClass.name} · ${topClass.value.toLocaleString()} 次`
                      : "按标注数排序"}
                  </p>
                </div>
              </div>
              {classData.length === 0 ? (
                <EmptyState icon="tag" text="所选范围内暂无标注" />
              ) : (
                <div className={styles.chartWrap}>
                  <ResponsiveContainer width="100%" height={240}>
                    <BarChart
                      layout="vertical"
                      data={classData}
                      margin={{ top: 4, right: 12, bottom: 4, left: 0 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke={gridColor} horizontal={false} />
                      <XAxis
                        type="number"
                        tick={axisTick}
                        axisLine={axisLine}
                        tickLine={axisLine}
                        allowDecimals={false}
                      />
                      <YAxis
                        type="category"
                        dataKey="name"
                        width={90}
                        tick={axisTick}
                        axisLine={axisLine}
                        tickLine={axisLine}
                      />
                      <Tooltip
                        contentStyle={tooltipContentStyle}
                        labelStyle={tooltipLabelStyle}
                        itemStyle={tooltipItemStyle}
                        cursor={{ fill: "var(--sc-muted)" }}
                      />
                      <Bar dataKey="value" name="标注数" fill={accent} radius={[0, 3, 3, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
              {classData.length > 0 && otherClassPct > 0 && (
                <div className={styles.cardFooter}>其他类别合计 {otherClassPct}%</div>
              )}
            </div>
          </div>
        </>
      )}
    </Page>
  );
}

function formatMaybeNumber(value: number | null): string {
  if (value === null) return "—";
  return value.toLocaleString(undefined, { maximumFractionDigits: 1 });
}

function EmptyState({ icon, text }: { icon: IconName; text: string }) {
  return (
    <div className={styles.empty}>
      <Icon name={icon} size={18} className={styles.emptyIcon} />
      <span>{text}</span>
    </div>
  );
}
