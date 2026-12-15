import { useSearchParams } from "react-router-dom";
import { useState, type ReactNode } from "react";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Button } from "@/components/ui/Button";
import { SearchInput } from "@/components/ui/SearchInput";

export type TrainingListFilters = {
  q: string;
  status: string;
  framework: string;
  task: string;
  created_from: string;
  created_to: string;
};
const keys = ["q", "status", "framework", "task", "created_from", "created_to"] as const;
const dateInputClass =
  "h-(--sc-ctrl-h-sm) w-full min-w-0 rounded-md border border-border bg-card px-(--sc-ctrl-px-sm) py-0 text-sm leading-none text-foreground";
const frameworkOptions: FilterComboboxOption[] = [
  { value: "ultralytics", label: "Ultralytics" },
  { value: "libreyolo", label: "LibreYOLO" },
];

export function useTrainingListFilters(prefix: "run" | "data_list" | "model") {
  const [params, setParams] = useSearchParams();
  const filters = Object.fromEntries(
    keys.map((key) => [key, params.get(`${prefix}_${key}`) ?? ""]),
  ) as TrainingListFilters;
  const update = (values: Partial<TrainingListFilters>, reset = false) => {
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        for (const key of keys) {
          const value = reset ? "" : values[key];
          if (value === undefined) continue;
          if (value) next.set(`${prefix}_${key}`, value);
          else next.delete(`${prefix}_${key}`);
        }
        next.delete(`${prefix}_page`);
        next.delete(`${prefix}_page_size`);
        return next;
      },
      { replace: true },
    );
  };
  return { filters, update, reset: () => update({}, true) };
}

export function trainingListPath(
  projectId: string,
  kind: "experiments" | "data" | "models",
  params: URLSearchParams,
) {
  const next = new URLSearchParams(params);
  [
    "run",
    "return_run",
    "attempt",
    "dataset",
    "model",
    "model_view",
    "relation",
    "cursor",
    "before",
    "trail",
    "record_pages",
    "note_pages",
    "returnTo",
    "register_run",
    "register_attempt",
    "data_view",
    "data_class",
    "data_split",
    "data_kind",
    "data_page",
    "data_baseline",
    "data_change",
    "tab",
  ].forEach((key) => next.delete(key));
  return `/projects/${projectId}/learning/${kind}${next.size ? `?${next}` : ""}`;
}

export function trainingRecordPath(
  projectId: string,
  kind: "experiments" | "data" | "models",
  id: string,
  params: URLSearchParams,
) {
  const next = new URLSearchParams(params);
  ["run", "return_run", "dataset", "model", "register_run", "register_attempt"].forEach((key) =>
    next.delete(key),
  );
  return `/projects/${projectId}/learning/${kind}/${encodeURIComponent(id)}${next.size ? `?${next}` : ""}`;
}

export function TrainingListControls({
  kind,
  filters,
  onChange,
  onReset,
  statuses,
  children,
  hasExtraFilters = false,
}: {
  kind: "实验" | "数据版本" | "模型";
  filters: TrainingListFilters;
  onChange: (values: Partial<TrainingListFilters>) => void;
  onReset: () => void;
  statuses?: Record<string, string>;
  children?: ReactNode;
  hasExtraFilters?: boolean;
}) {
  const [filterOpen, setFilterOpen] = useState(false);
  const activePanelCount =
    Number(Boolean(filters.status)) +
    Number(Boolean(filters.framework)) +
    Number(Boolean(filters.created_from || filters.created_to));
  const hasAnyFilter = hasExtraFilters || keys.some((key) => filters[key]);
  const searchLabel = kind === "实验" ? "搜索实验名称或基础权重" : `搜索${kind}名称`;

  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-sm">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {kind === "实验" && (
          <SegmentedControl
            aria-label="实验任务筛选"
            value={filters.task}
            onValueChange={(value) => onChange({ task: value ?? "" })}
          >
            <SegmentedControlItem value="">全部任务</SegmentedControlItem>
            <SegmentedControlItem value="detect">目标检测</SegmentedControlItem>
            <SegmentedControlItem value="segment">实例分割</SegmentedControlItem>
          </SegmentedControl>
        )}
        {children}
      </div>
      <div className="flex w-full min-w-0 flex-wrap items-center justify-end gap-2 sm:w-auto">
        <SearchInput
          ariaLabel={searchLabel}
          placeholder={searchLabel}
          value={filters.q}
          onChange={(value) => onChange({ q: value })}
          width=""
          className="min-w-0 flex-1 sm:w-60 sm:flex-none"
        />
        <FilterPanel
          open={filterOpen}
          onOpenChange={setFilterOpen}
          trigger={<FilterTrigger count={activePanelCount} />}
          title={`筛选${kind}`}
          className="w-80"
          footer={
            hasAnyFilter ? (
              <div className="flex justify-end">
                <Button size="sm" variant="ghost" onClick={onReset}>
                  重置筛选
                </Button>
              </div>
            ) : undefined
          }
        >
          <div className="space-y-3">
            {statuses && (
              <FilterCombobox
                label={`${kind}状态筛选`}
                placeholder="全部状态"
                options={Object.entries(statuses).map(([value, label]) => ({ value, label }))}
                value={filters.status || null}
                emptyValue=""
                onValueChange={(next) => onChange({ status: next ?? "" })}
                className="w-full"
              />
            )}
            {kind !== "数据版本" && (
              <FilterCombobox
                label={`${kind}框架筛选`}
                placeholder="全部框架"
                options={frameworkOptions}
                value={filters.framework || null}
                emptyValue=""
                onValueChange={(next) => onChange({ framework: next ?? "" })}
                className="w-full"
              />
            )}
            <div className="space-y-1.5 border-t border-border pt-3">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>创建日期</span>
                <span>UTC 日期</span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="date"
                  aria-label={`${kind}开始日期`}
                  className={dateInputClass}
                  value={filters.created_from}
                  max={filters.created_to || undefined}
                  onChange={(event) => onChange({ created_from: event.target.value })}
                />
                <input
                  type="date"
                  aria-label={`${kind}结束日期`}
                  className={dateInputClass}
                  value={filters.created_to}
                  min={filters.created_from || undefined}
                  onChange={(event) => onChange({ created_to: event.target.value })}
                />
              </div>
            </div>
          </div>
        </FilterPanel>
        {hasAnyFilter && (
          <Button size="sm" variant="ghost" onClick={onReset}>
            重置筛选
          </Button>
        )}
      </div>
    </div>
  );
}
