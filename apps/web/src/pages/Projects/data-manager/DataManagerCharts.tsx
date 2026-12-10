import { useMemo } from "react";

import type {
  DataManagerEntityFacets,
  DataManagerEntityScope,
  DataManagerFilterField,
  DataManagerSummary,
} from "@/api/taskViews";
import { Skeleton } from "@/components/shadcn/ui/skeleton";
import { ProgressBar } from "@/components/ui/ProgressBar";
import {
  ANNOTATION_SOURCE_LABELS,
  CONFIDENCE_BUCKET_LABELS,
  GEOMETRY_LABELS,
  TASK_STATUS_LABELS,
  TRACK_QUALITY_LABELS,
  getTaskStatusMeta,
} from "./dataManagerLabels";

function rows(
  values: Record<string, number>,
  labels: Record<string, string> = {},
  order?: string[],
) {
  return Object.entries(values)
    .filter(([, value]) => value > 0)
    .sort((a, b) => (order ? order.indexOf(a[0]) - order.indexOf(b[0]) : b[1] - a[1]))
    .slice(0, 8)
    .map(([key, value]) => ({ key, name: labels[key] ?? key, value }));
}

interface ChartSpec {
  title: string;
  description: string;
  data: Array<{ key: string; name: string; value: number }>;
  kind?: "status";
  filterField?: string;
}

function chartAria(spec: ChartSpec) {
  return `${spec.title}：${spec.data.map((item) => `${item.name} ${item.value}`).join("，")}`;
}

export function DataManagerCharts({
  scope,
  summary,
  facets,
  fields,
  isLoading = false,
  onSelect,
}: {
  scope: DataManagerEntityScope;
  summary?: DataManagerSummary;
  facets?: DataManagerEntityFacets;
  fields?: DataManagerFilterField[];
  isLoading?: boolean;
  onSelect?: (field: string, value: string) => void;
}) {
  const specs = useMemo<ChartSpec[]>(() => {
    if (scope === "tasks" && summary) {
      const base: ChartSpec[] = [
        {
          title: "任务状态",
          description: "当前筛选范围内的任务状态分布",
          data: rows(summary.task_status, TASK_STATUS_LABELS),
          kind: "status",
          filterField: "task.status",
        },
        {
          title: "标注来源",
          description: "当前有效标注按来源统计",
          data: rows(summary.annotations.by_source, ANNOTATION_SOURCE_LABELS),
          filterField: "annotation.source",
        },
        {
          title: "标注类别",
          description: "数量最多的前 8 个类别",
          data: rows(summary.annotations.by_class),
          filterField: "annotation.class_name",
        },
        {
          title: "待审模型版本",
          description: "仅统计当前仍待审的 AI 检测候选",
          data: rows(summary.ai_review.by_model_version),
        },
        {
          title: "待审置信度",
          description: "候选级分布，低于 50% 计为低置信",
          data: rows(summary.ai_review.confidence_buckets, CONFIDENCE_BUCKET_LABELS, [
            "lt_025",
            "025_049",
            "050_074",
            "gte_075",
          ]),
        },
      ];
      const attributeSpecs: ChartSpec[] = (summary.attributes ?? [])
        .filter((attr) => Object.keys(attr.values).length > 0)
        .map((attr) => {
          const fieldKey = `annotation.attribute.${attr.tool_unit_id}.${attr.key}`;
          const field = fields?.find((item) => item.key === fieldKey);
          const valueLabels = Object.fromEntries(
            (field?.options ?? []).map((option) => [option.value, option.label]),
          );
          return {
            title: attr.label,
            description: `「${attr.label}」属性值分布 · 点击或回车下钻`,
            data: rows(attr.values, valueLabels),
            filterField: field ? fieldKey : undefined,
          };
        });
      return [...base, ...attributeSpecs];
    }
    if (!facets) return [];
    return [
      {
        title: scope === "objects" ? "对象来源" : "轨迹来源",
        description: "当前筛选结果按标注来源统计",
        data: rows(facets.by_source, ANNOTATION_SOURCE_LABELS),
        filterField: "annotation.source",
      },
      {
        title: scope === "objects" ? "对象类别" : "轨迹类别",
        description: "数量最多的前 8 个类别",
        data: rows(facets.by_class),
        filterField: "annotation.class_name",
      },
      {
        title: scope === "tracks" ? "质量异常" : "几何类型",
        description: scope === "tracks" ? "需要进一步审阅的轨迹异常" : "对象按几何类型统计",
        data:
          scope === "tracks"
            ? rows(facets.by_quality, TRACK_QUALITY_LABELS)
            : rows(facets.by_type, GEOMETRY_LABELS),
        filterField: scope === "objects" ? "annotation.annotation_type" : undefined,
      },
    ];
  }, [facets, fields, scope, summary]);

  const barColor = (spec: ChartSpec, key: string) =>
    spec.kind === "status" ? getTaskStatusMeta(key).chartColorVar : "var(--sc-chart-1)";

  return (
    <section aria-label="标注统计图表" className="grid gap-x-6 gap-y-5 lg:grid-cols-2">
      {(isLoading
        ? Array.from({ length: scope === "tasks" ? 5 : 3 }, (_, index) => index)
        : specs
      ).map((spec) => (
        <div key={typeof spec === "number" ? spec : spec.title} className="min-w-0">
          {typeof spec === "number" ? (
            <Skeleton className="h-40 w-full" />
          ) : (
            <>
              <div className="mb-2">
                <h3 className="text-sm font-medium text-foreground">{spec.title}</h3>
                <p className="mt-0.5 text-xs text-muted-foreground">{spec.description}</p>
              </div>
              {spec.data.length === 0 ? (
                <div className="flex min-h-[2.5rem] items-center text-xs text-muted-foreground">
                  当前筛选范围暂无可绘制数据
                </div>
              ) : (
                (() => {
                  const max = Math.max(...spec.data.map((entry) => entry.value), 1);
                  const interactive = Boolean(spec.filterField && onSelect);
                  if (interactive) {
                    return (
                      <ul aria-label={chartAria(spec)} className="space-y-1.5">
                        {spec.data.map((entry) => {
                          const pct = Math.round((entry.value / max) * 100);
                          return (
                            <li key={entry.key}>
                              <button
                                type="button"
                                onClick={() =>
                                  spec.filterField && onSelect?.(spec.filterField, entry.key)
                                }
                                aria-label={`${spec.title}：${entry.name} ${entry.value.toLocaleString()}，点击按此筛选`}
                                className="block w-full rounded-md px-2 py-1.5 text-start transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                              >
                                <div className="flex items-center justify-between gap-2 text-xs">
                                  <span className="min-w-0 truncate text-foreground">
                                    {entry.name}
                                  </span>
                                  <span className="shrink-0 font-sans tabular-nums text-muted-foreground">
                                    {entry.value.toLocaleString()}
                                  </span>
                                </div>
                                <div className="mt-1">
                                  <ProgressBar value={pct} color={barColor(spec, entry.key)} />
                                </div>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    );
                  }
                  return (
                    <div role="img" aria-label={chartAria(spec)} className="space-y-1.5">
                      {spec.data.map((entry) => {
                        const pct = Math.round((entry.value / max) * 100);
                        return (
                          <div key={entry.key} className="px-2 py-1">
                            <div className="flex items-center justify-between gap-2 text-xs">
                              <span className="min-w-0 truncate text-foreground">{entry.name}</span>
                              <span className="shrink-0 font-sans tabular-nums text-muted-foreground">
                                {entry.value.toLocaleString()}
                              </span>
                            </div>
                            <div className="mt-1">
                              <ProgressBar value={pct} color={barColor(spec, entry.key)} />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                })()
              )}
            </>
          )}
        </div>
      ))}
    </section>
  );
}
