import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { Page, PageHeader } from "@/components/layout/Page";
import { NAV } from "@/components/shell/navigation";
import { CopyableError } from "@/components/ui/CopyableError";
import { InfoHint } from "@/components/ui/InfoHint";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";

import { useMemo, useState, type CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import { useElementStyle } from "@/components/ui/useElementStyle";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { adminAnalyticsApi } from "@/api/adminAnalytics";
import { useTheme } from "@/hooks/useTheme";
import { REJECT_REASON_TYPE_LABELS } from "@/pages/Review/rejectReasonTypes";

function cssVar(name: string): string {
  if (typeof window === "undefined") return "";
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

const RANGE_OPTIONS = [
  { value: 7, label: "近 7 天" },
  { value: 30, label: "近 30 天" },
  { value: 90, label: "近 90 天" },
];

const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const HOURS = Array.from({ length: 24 }, (_, h) => h);

const CARD_CLASS = "rounded-md border border-border bg-card p-4";
const TITLE_CLASS = "text-sm font-semibold";
const TITLE_ROW_CLASS = "mb-2 flex items-center gap-1.5";
const EMPTY_CLASS = "py-2 text-xs text-muted-foreground";

export function AnalyticsPage() {
  const [days, setDays] = useState(30);
  const { resolved } = useTheme();

  const throughputQ = useQuery({
    queryKey: ["admin", "analytics", "throughput", days],
    queryFn: () => adminAnalyticsApi.throughputDaily(days),
  });
  const rejectQ = useQuery({
    queryKey: ["admin", "analytics", "reject", days],
    queryFn: () => adminAnalyticsApi.rejectRateByType(days),
  });
  const durationQ = useQuery({
    queryKey: ["admin", "analytics", "duration", days],
    queryFn: () => adminAnalyticsApi.durationDist(days),
  });
  const heatmapQ = useQuery({
    queryKey: ["admin", "analytics", "heatmap", days],
    queryFn: () => adminAnalyticsApi.activityHeatmap(days),
  });

  const accent = useMemo(() => {
    void resolved;
    return cssVar("--sc-chart-1");
  }, [resolved]);
  const gridColor = useMemo(() => {
    void resolved;
    return cssVar("--sc-border");
  }, [resolved]);

  const aggThroughput = useMemo(() => {
    const data = throughputQ.data?.data ?? [];
    const byDay = new Map<string, number>();
    for (const r of data) {
      byDay.set(r.day, (byDay.get(r.day) ?? 0) + r.event_count);
    }
    return Array.from(byDay.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([day, n]) => ({ day: day.slice(0, 10), n }));
  }, [throughputQ.data]);

  const rejectData = useMemo(() => {
    return (rejectQ.data?.data ?? []).map((r) => ({
      name:
        REJECT_REASON_TYPE_LABELS[r.reason_type as keyof typeof REJECT_REASON_TYPE_LABELS] ??
        r.reason_type,
      count: r.count,
    }));
  }, [rejectQ.data]);

  const heatmap = useMemo(() => {
    const cells = heatmapQ.data?.data ?? [];
    const byKey = new Map<string, number>();
    let max = 0;
    for (const c of cells) {
      byKey.set(`${c.weekday}-${c.hour}`, c.count);
      if (c.count > max) max = c.count;
    }
    return { byKey, max };
  }, [heatmapQ.data]);

  return (
    <Page>
      <PageHeader
        title={NAV.adminAnalytics.label}
        actions={
          <SegmentedControl
            aria-label="时间范围"
            data-testid="analytics-range-select"
            value={String(days)}
            onValueChange={(value) => {
              if (value) setDays(Number(value));
            }}
          >
            {RANGE_OPTIONS.map((o) => (
              <SegmentedControlItem key={o.value} value={String(o.value)}>
                {o.label}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        }
      />

      <div className="grid grid-cols-[repeat(auto-fit,minmax(320px,1fr))] gap-4">
        <div className={CARD_CLASS} data-testid="panel-throughput">
          <div className={TITLE_ROW_CLASS}>
            <div className={TITLE_CLASS}>团队日吞吐</div>
            <InfoHint
              kind="help"
              label="查看团队日吞吐口径"
              content="按天统计全团队标注提交事件数。"
            />
          </div>
          {throughputQ.isError && <NotReady error={throughputQ.error} />}
          {!throughputQ.isError && aggThroughput.length === 0 && (
            <div className={EMPTY_CLASS}>所选范围内暂无数据</div>
          )}
          {aggThroughput.length > 0 && (
            <div className="w-full">
              <ResponsiveContainer width="100%" height={240}>
                <LineChart data={aggThroughput} margin={{ top: 8, right: 16, bottom: 8, left: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke={gridColor} />
                  <XAxis dataKey="day" tick={{ fontSize: "var(--sc-text-xs)" }} />
                  <YAxis tick={{ fontSize: "var(--sc-text-xs)" }} allowDecimals={false} />
                  <Tooltip />
                  <Line
                    type="monotone"
                    dataKey="n"
                    name="提交数"
                    stroke={accent}
                    strokeWidth={2}
                    dot={{ r: 2 }}
                  />
                </LineChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        <div className={CARD_CLASS} data-testid="panel-reject-rate">
          <div className={TITLE_ROW_CLASS}>
            <div className={TITLE_CLASS}>驳回原因分布</div>
            <InfoHint
              kind="help"
              label="查看驳回原因统计口径"
              content="分母仅计入已填写驳回原因类型的记录。"
            />
          </div>
          {rejectQ.isError && <NotReady error={rejectQ.error} />}
          {!rejectQ.isError && rejectData.length === 0 && (
            <div className={EMPTY_CLASS}>所选范围内无 reject 记录</div>
          )}
          {rejectData.length > 0 && (
            <div className="w-full">
              <ResponsiveContainer width="100%" height={240}>
                <BarChart
                  layout="vertical"
                  data={rejectData}
                  margin={{ top: 4, right: 12, bottom: 4, left: 0 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke={gridColor} horizontal={false} />
                  <XAxis
                    type="number"
                    tick={{ fontSize: "var(--sc-text-xs)" }}
                    allowDecimals={false}
                  />
                  <YAxis
                    type="category"
                    dataKey="name"
                    width={84}
                    tick={{ fontSize: "var(--sc-text-xs)" }}
                  />
                  <Tooltip />
                  <Bar dataKey="count" name="次数" fill={accent} radius={[0, 3, 3, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        <div className={CARD_CLASS} data-testid="panel-duration">
          <div className={TITLE_ROW_CLASS}>
            <div className={TITLE_CLASS}>标注耗时分布</div>
            <InfoHint
              kind="help"
              label="查看标注耗时统计口径"
              content="统计任务从领取到提交的耗时分布。"
            />
          </div>
          {durationQ.isError && <NotReady error={durationQ.error} />}
          {!durationQ.isError && durationQ.data && (
            <div className="grid grid-cols-[80px_1fr] gap-x-3 gap-y-1.5 text-sm">
              <span className="text-muted-foreground">样本数</span>
              <span className="font-semibold tabular-nums">{durationQ.data.data.n}</span>
              <span className="text-muted-foreground">中位 (p50)</span>
              <span className="font-semibold tabular-nums">
                {(durationQ.data.data.p50 / 1000).toFixed(1)}s
              </span>
              <span className="text-muted-foreground">p95</span>
              <span className="font-semibold tabular-nums">
                {(durationQ.data.data.p95 / 1000).toFixed(1)}s
              </span>
              <span className="text-muted-foreground">均值</span>
              <span className="font-semibold tabular-nums">
                {(durationQ.data.data.mean / 1000).toFixed(1)}s
              </span>
            </div>
          )}
        </div>

        <div className={`${CARD_CLASS} col-span-full`} data-testid="panel-heatmap">
          <div className={TITLE_ROW_CLASS}>
            <div className={TITLE_CLASS}>工时热力图</div>
            <InfoHint
              kind="help"
              label="查看工时热力图口径"
              content="按星期与小时展示该时段标注提交占比，颜色越深占比越高。"
            />
          </div>
          {heatmapQ.isError && <NotReady error={heatmapQ.error} />}
          {!heatmapQ.isError && heatmap.max === 0 && (
            <div className={EMPTY_CLASS}>所选范围内暂无工时数据</div>
          )}
          {!heatmapQ.isError && heatmap.max > 0 && (
            <ScrollArea className="flex flex-col gap-1 overflow-x-auto">
              {WEEKDAY_LABELS.map((label, weekday) => (
                <div
                  key={weekday}
                  className="grid grid-cols-[36px_repeat(24,1fr)] items-center gap-1"
                >
                  <span className="whitespace-nowrap text-xs text-muted-foreground">{label}</span>
                  {HOURS.map((hour) => {
                    const count = heatmap.byKey.get(`${weekday}-${hour}`) ?? 0;
                    const intensity = count > 0 ? Math.max(0.06, count / heatmap.max) : 0.06;
                    return (
                      <HeatCell
                        key={hour}
                        intensity={intensity}
                        title={`${label} ${String(hour).padStart(2, "0")}:00 · ${count}`}
                      />
                    );
                  })}
                </div>
              ))}
              <div className="mt-0.5 grid grid-cols-[36px_repeat(24,1fr)] gap-1">
                <span className="text-xs text-muted-foreground" />
                {HOURS.map((hour) => (
                  <span key={hour} className="text-left text-xs text-muted-foreground">
                    {hour % 6 === 0 ? hour : ""}
                  </span>
                ))}
              </div>
            </ScrollArea>
          )}
        </div>
      </div>
    </Page>
  );
}

function HeatCell({ intensity, title }: { intensity: number; title: string }) {
  const ref = useElementStyle<HTMLDivElement>({
    "--heat-opacity": String(intensity),
  } as CSSProperties);
  return (
    <div
      ref={ref}
      className="h-4 min-w-3 rounded-[2px] border border-border bg-chart-1 opacity-[var(--heat-opacity)]"
      title={title}
    />
  );
}

function NotReady({ error }: { error: unknown }) {
  const msg =
    error && typeof error === "object" && "message" in error
      ? String((error as { message: unknown }).message)
      : "数据初始化中（Celery beat 尚未首次同步）。";
  return (
    <div className="py-3 text-xs text-muted-foreground">
      {error ? <CopyableError message={msg} /> : msg}
    </div>
  );
}
