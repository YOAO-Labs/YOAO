import { ChartNoAxesCombined, RefreshCw, Save } from "lucide-react";

import { Button } from "@/components/shadcn/ui/button";

export function DataManagerViewActions({
  analyticsOpen,
  onToggleAnalytics,
  onRefresh,
  refreshDisabled,
  onSave,
  saveDisabled,
}: {
  analyticsOpen: boolean;
  onToggleAnalytics: () => void;
  onRefresh: () => void;
  refreshDisabled: boolean;
  onSave: () => void;
  saveDisabled: boolean;
}) {
  return (
    <div
      role="group"
      aria-label="视图操作"
      className="flex shrink-0 items-center justify-end gap-1.5"
    >
      <Button
        type="button"
        size="sm"
        variant={analyticsOpen ? "secondary" : "outline"}
        aria-pressed={analyticsOpen}
        onClick={onToggleAnalytics}
      >
        <ChartNoAxesCombined aria-hidden="true" className="size-3.5" />
        统计
      </Button>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={onRefresh}
        disabled={refreshDisabled}
      >
        <RefreshCw aria-hidden="true" className="size-3.5" />
        刷新
      </Button>
      <Button type="button" size="sm" variant="default" onClick={onSave} disabled={saveDisabled}>
        <Save aria-hidden="true" className="size-3.5" />
        保存视图
      </Button>
    </div>
  );
}
