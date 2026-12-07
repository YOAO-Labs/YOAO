import { Link } from "react-router-dom";
import { Icon, type IconName } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";

export interface OverviewAttentionBarProps {
  preAnnotatedBatches: number;
  failedPredictions: number;
  mlBackendsTotal: number;
  mlBackendsConnected: number;
}

type AttentionTone = "info" | "danger" | "caution";

interface AttentionItem {
  key: string;
  to: string;
  icon: IconName;
  label: string;
  countText: string;
  tone: AttentionTone;
}

const TONE_CLASS: Record<AttentionTone, string> = {
  info: "bg-status-info-soft text-status-info hover:opacity-90",
  danger: "bg-status-danger-soft text-status-danger hover:opacity-90",
  caution: "bg-status-caution-soft text-status-caution hover:opacity-90",
};

export function OverviewAttentionBar({
  preAnnotatedBatches,
  failedPredictions,
  mlBackendsTotal,
  mlBackendsConnected,
}: OverviewAttentionBarProps) {
  const offlineBackends = Math.max(0, mlBackendsTotal - mlBackendsConnected);
  const items: AttentionItem[] = [];

  if (preAnnotatedBatches > 0) {
    items.push({
      key: "pre-annotated",
      to: "/ai-pre",
      icon: "wandSparkles",
      label: "AI 预标注待接管",
      countText: `${preAnnotatedBatches} 批`,
      tone: "info",
    });
  }
  if (failedPredictions > 0) {
    items.push({
      key: "failed-predictions",
      to: "/ai-pre/jobs?status=failed",
      icon: "warning",
      label: "失败预测待处理",
      countText: `${failedPredictions} 条`,
      tone: "danger",
    });
  }
  if (offlineBackends > 0) {
    items.push({
      key: "offline-backends",
      to: "/model-market",
      icon: "bot",
      label: "模型服务离线",
      countText: `${offlineBackends} / ${mlBackendsTotal}`,
      tone: "caution",
    });
  }

  if (items.length === 0) return null;

  return (
    <nav aria-label="待处理事项" className="mb-6 flex flex-wrap items-center gap-2">
      {items.map((item) => (
        <Link
          key={item.key}
          to={item.to}
          className={cn(
            "inline-flex h-(--sc-ctrl-h-sm) items-center gap-(--sc-ctrl-gap-sm) rounded-md px-(--sc-ctrl-px-sm) py-0 text-sm leading-none font-medium no-underline transition-opacity focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
            TONE_CLASS[item.tone],
          )}
        >
          <Icon name={item.icon} size={14} className="shrink-0" />
          <span>{item.label}</span>
          <span className="font-semibold tabular-nums">{item.countText}</span>
          <Icon name="chevRight" size={12} className="shrink-0 opacity-75" />
        </Link>
      ))}
    </nav>
  );
}
