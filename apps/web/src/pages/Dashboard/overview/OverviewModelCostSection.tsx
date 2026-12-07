import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { useState } from "react";
import { Link } from "react-router-dom";
import { PageSection } from "@/components/layout/PageSection";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Icon } from "@/components/ui/Icon";
import { StatCard, StatStrip } from "@/components/ui/StatCard";
import { listStyles } from "@/components/ui/listStyles";
import { usePredictionCostStats } from "@/hooks/useDashboard";

export interface OverviewModelCostSectionProps {
  backendsTotal: number;
  backendsConnected: number;
}

const ACTION_LINK_CLASS =
  "inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

export function OverviewModelCostSection({
  backendsTotal,
  backendsConnected,
}: OverviewModelCostSectionProps) {
  const [range, setRange] = useState<"7d" | "30d">("30d");
  const { data: cost, isLoading } = usePredictionCostStats(range);

  const totalCalls = cost?.total_predictions ?? 0;
  const failedCalls = cost?.failed_predictions ?? 0;
  const hasActivity = totalCalls > 0 || failedCalls > 0;
  const showEmpty = !isLoading && backendsTotal === 0 && !hasActivity;

  const failureRatePct = cost ? (cost.failure_rate * 100).toFixed(1) : "—";
  const avgMs = cost?.avg_inference_time_ms ?? null;
  const p95Ms = cost?.p95_inference_time_ms ?? null;
  const totalCost = cost?.total_cost ?? 0;
  const topBackends = [...(cost?.by_backend ?? [])]
    .sort((a, b) => b.predictions - a.predictions || b.failures - a.failures)
    .slice(0, 5);

  return (
    <PageSection
      title="模型服务与预测成本"
      badge={
        <Badge variant={backendsConnected > 0 ? "success" : "outline"}>
          {backendsConnected} / {backendsTotal} 在线
        </Badge>
      }
      actions={
        <>
          <Link to="/ai-pre/jobs?status=failed" className={ACTION_LINK_CLASS}>
            失败记录
            <Icon name="chevRight" size={11} />
          </Link>
          <Link to="/model-market" className={ACTION_LINK_CLASS}>
            模型市场
            <Icon name="chevRight" size={11} />
          </Link>
          <SegmentedControl
            aria-label="统计时间范围"
            value={range}
            onValueChange={(next) => {
              if (next === "7d" || next === "30d") setRange(next);
            }}
          >
            {(["7d", "30d"] as const).map((r) => (
              <SegmentedControlItem key={r} value={r}>
                {r === "7d" ? "近 7 天" : "近 30 天"}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </>
      }
    >
      {showEmpty ? (
        <div className="flex flex-wrap items-center gap-2.5 border-y border-border py-5 text-sm text-muted-foreground">
          <Icon name="bot" size={16} className="shrink-0" />
          <span>暂无已注册的模型服务，当前周期内也无预测调用记录，可在模型市场注册服务。</span>
        </div>
      ) : (
        <>
          <StatStrip className="mb-0">
            <StatCard
              icon="activity"
              label="本期调用数"
              value={isLoading ? "…" : totalCalls.toLocaleString()}
              animateValue
            />
            <StatCard
              icon="clock"
              label="平均耗时"
              value={isLoading ? "…" : avgMs !== null ? `${Math.round(avgMs)} ms` : "—"}
              animateValue
              hint={p95Ms !== null && !isLoading ? `P95 ${Math.round(p95Ms)} ms` : undefined}
            />
            <StatCard
              icon="warning"
              label="失败率"
              value={isLoading ? "…" : `${failureRatePct}%`}
              animateValue
              hint={cost ? `${cost.failed_predictions.toLocaleString()} 次失败` : undefined}
            />
            <StatCard
              icon="sparkles"
              label="总成本"
              value={isLoading ? "…" : `$${totalCost.toFixed(4)}`}
              animateValue
              hint={cost ? `${cost.total_tokens.toLocaleString()} tokens` : undefined}
            />
          </StatStrip>

          {!isLoading && topBackends.length > 0 && (
            <ScrollArea className="mt-4 overflow-x-auto border-b border-border">
              <table className={listStyles.table}>
                <thead>
                  <tr>
                    <th className="pl-0">模型服务</th>
                    <th className="text-right">调用数</th>
                    <th className="text-right">失败</th>
                    <th className="text-right">平均耗时</th>
                    <th className="pr-0 text-right">成本</th>
                  </tr>
                </thead>
                <tbody>
                  {topBackends.map((item, index) => {
                    const name = item.backend_name?.trim() || "已移除服务";
                    return (
                      <tr key={item.backend_id ?? `removed-${index}`}>
                        <td className="pl-0">
                          <div className="max-w-[320px] truncate font-medium" title={name}>
                            {name}
                          </div>
                        </td>
                        <td className="text-right tabular-nums">
                          {item.predictions.toLocaleString()}
                        </td>
                        <td
                          className={`text-right tabular-nums ${item.failures > 0 ? "text-status-danger" : "text-muted-foreground"}`}
                        >
                          {item.failures.toLocaleString()}
                        </td>
                        <td className="text-right tabular-nums text-muted-foreground">
                          {item.avg_inference_time_ms !== null
                            ? `${Math.round(item.avg_inference_time_ms)} ms`
                            : "—"}
                        </td>
                        <td className="pr-0 text-right tabular-nums">
                          ${item.total_cost.toFixed(4)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </ScrollArea>
          )}
        </>
      )}
    </PageSection>
  );
}
