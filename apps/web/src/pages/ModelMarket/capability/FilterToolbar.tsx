import { useState } from "react";
import { FilterCombobox } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { Button } from "@/components/ui/Button";
import type { UrlStateIssue } from "@/hooks/useUrlFilterState";

import { infraLabel, modalityLabel, taskLabel } from "./labels";

interface FilterToolbarProps {
  facets: { tasks: string[]; families: string[]; infras: string[]; modalities: string[] };
  taskFilter: Set<string>;
  familyFilter: Set<string>;
  infraFilter: Set<string>;
  modalityFilter: Set<string>;
  onSetTask: (values: string[]) => void;
  onSetFamily: (values: string[]) => void;
  onSetInfra: (values: string[]) => void;
  onSetModality: (values: string[]) => void;
  onToggleTask: (v: string) => void;
  onToggleFamily: (v: string) => void;
  onToggleInfra: (v: string) => void;
  onToggleModality: (v: string) => void;
  hasActiveFilter: boolean;
  onClear: () => void;
  issues?: UrlStateIssue[];
  onDismissIssue: (key: string) => void;
  matchedCount: number;
  totalCount: number;
  categoryCount: number | null;
  triggerOnly?: boolean;
  summaryOnly?: boolean;
}

export function FilterToolbar(p: FilterToolbarProps) {
  const [open, setOpen] = useState(false);
  const groups: {
    label: string;
    placeholder: string;
    values: string[];
    active: Set<string>;
    setValues: (values: string[]) => void;
    toggle: (v: string) => void;
    render: (v: string) => string;
  }[] = [
    {
      label: "任务",
      placeholder: "筛选任务",
      values: p.facets.tasks,
      active: p.taskFilter,
      setValues: p.onSetTask,
      toggle: p.onToggleTask,
      render: taskLabel,
    },
    {
      label: "模态",
      placeholder: "筛选模态",
      values: p.facets.modalities,
      active: p.modalityFilter,
      setValues: p.onSetModality,
      toggle: p.onToggleModality,
      render: modalityLabel,
    },
    {
      label: "模型族",
      placeholder: "筛选模型族",
      values: p.facets.families,
      active: p.familyFilter,
      setValues: p.onSetFamily,
      toggle: p.onToggleFamily,
      render: (v) => v,
    },
    {
      label: "推理框架",
      placeholder: "筛选推理框架",
      values: p.facets.infras,
      active: p.infraFilter,
      setValues: p.onSetInfra,
      toggle: p.onToggleInfra,
      render: infraLabel,
    },
  ];

  const anyFacet = groups.some((group) => group.values.length > 0);
  const activeCount = groups.filter((group) => group.active.size > 0).length;

  const panel = anyFacet ? (
    <FilterPanel
      open={open}
      onOpenChange={setOpen}
      trigger={<FilterTrigger count={activeCount}>更多筛选</FilterTrigger>}
      title="模型筛选"
      description="按任务、模态、模型族或推理框架筛选。"
      align="end"
      className="w-80"
      footer={
        <div className="flex items-center justify-between gap-2">
          {p.hasActiveFilter ? (
            <Button size="sm" variant="ghost" onClick={p.onClear}>
              清除条件
            </Button>
          ) : (
            <span />
          )}
          <Button size="sm" onClick={() => setOpen(false)}>
            完成
          </Button>
        </div>
      }
    >
      <div className="space-y-3">
        {groups
          .filter((group) => group.values.length > 0)
          .map((group) => (
            <FilterCombobox
              key={group.label}
              mode="multiple"
              label={group.label}
              placeholder={group.placeholder}
              options={group.values.map((value) => ({
                value,
                label: group.render(value),
                keywords: [value],
              }))}
              value={[...group.active]}
              onValueChange={group.setValues}
              className="w-full"
            />
          ))}
      </div>
    </FilterPanel>
  ) : null;

  if (p.triggerOnly) return panel;
  if (!anyFacet && !p.issues?.length) return null;

  return (
    <div className="space-y-2 border-b border-border pb-3">
      {!p.summaryOnly && panel && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {panel}
          {p.hasActiveFilter && (
            <Button size="sm" variant="ghost" onClick={p.onClear}>
              清除条件
            </Button>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="text-xs text-muted-foreground" data-testid="catalog-result-count">
          {p.categoryCount != null && <span>{p.categoryCount} 类协议能力 · </span>}
          匹配 {p.matchedCount} / 总计 {p.totalCount} 个模型条目
        </span>
        {p.issues && p.issues.length > 0 && (
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="无效的目录条件"
          >
            {p.issues.map((issue) => (
              <ActiveFilterChip
                key={issue.key}
                label={issue.message}
                invalid
                onRemove={() => p.onDismissIssue(issue.key)}
              />
            ))}
          </div>
        )}
        {p.hasActiveFilter && (
          <Button size="xs" variant="ghost" onClick={p.onClear}>
            清除条件
          </Button>
        )}
      </div>
      {(p.taskFilter.size > 0 ||
        p.modalityFilter.size > 0 ||
        p.familyFilter.size > 0 ||
        p.infraFilter.size > 0) && (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="已应用的模型筛选">
          {groups
            .filter((group) => group.active.size > 0)
            .flatMap((group) =>
              [...group.active].map((value) => (
                <ActiveFilterChip
                  key={`${group.label}:${value}`}
                  label={group.label}
                  value={group.render(value)}
                  onRemove={() => group.toggle(value)}
                />
              )),
            )}
        </div>
      )}
    </div>
  );
}
