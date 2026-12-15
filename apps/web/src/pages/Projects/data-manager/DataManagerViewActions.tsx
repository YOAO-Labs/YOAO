import { RefreshCw, Save } from "lucide-react";

import { Button } from "@/components/shadcn/ui/button";

export function DataManagerViewActions({
  onRefresh,
  refreshDisabled,
  onSave,
  saveDisabled,
}: {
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
