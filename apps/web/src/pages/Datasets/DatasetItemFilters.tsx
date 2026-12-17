import { useId, useMemo, useState } from "react";
import type { DatasetItemFilters as Filters } from "@/api/datasets";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { Button } from "@/components/ui/Button";
import { SearchInput } from "@/components/ui/SearchInput";
import { DatasetSceneFilter } from "./DatasetSceneFilter";
import { availabilityLabels } from "./datasetsUrlState";

const inputClass =
  "h-(--sc-ctrl-h-sm) w-full rounded-md border border-input bg-card px-(--sc-ctrl-px-sm) py-0 text-sm leading-none text-foreground placeholder:text-muted-foreground aria-invalid:border-status-danger";
const labelClass = "block text-xs font-medium text-muted-foreground";
const rangeKeys = ["min_width", "max_width", "min_height", "max_height"] as const;
const rangeLabels: Record<(typeof rangeKeys)[number], string> = {
  min_width: "最小宽度",
  max_width: "最大宽度",
  min_height: "最小高度",
  max_height: "最大高度",
};
const moreKeys = ["media_type", "extension", "dimension_state", ...rangeKeys] as const;

const availabilityOptions: FilterComboboxOption[] = Object.entries(availabilityLabels).map(
  ([value, label]) => ({ value, label }),
);
const mediaTypeLabels: Record<string, string> = {
  image: "图片",
  video: "视频",
  point_cloud: "3D 点云",
  other: "其他文件",
};
const mediaTypeOptions: FilterComboboxOption[] = Object.entries(mediaTypeLabels).map(
  ([value, label]) => ({ value, label }),
);
const dimensionStateLabels: Record<string, string> = {
  known: "尺寸已知",
  unknown: "尺寸未知",
};
const dimensionStateOptions: FilterComboboxOption[] = Object.entries(dimensionStateLabels).map(
  ([value, label]) => ({ value, label }),
);

export function DatasetItemActiveFilterChips({
  filters,
  sources,
  onChange,
}: {
  filters: Filters;
  sources: { id: string; name: string }[];
  onChange: (filters: Filters) => void;
}) {
  const chips: Array<{ key: string; label: string; value: string; onRemove: () => void }> = [];
  if (filters.source_id) {
    const sourceName = sources.find((s) => s.id === filters.source_id)?.name ?? "指定来源";
    chips.push({
      key: "source_id",
      label: "来源",
      value: sourceName,
      onRemove: () => onChange({ ...filters, source_id: undefined }),
    });
  }
  if (filters.availability) {
    chips.push({
      key: "availability",
      label: "可用性",
      value: availabilityLabels[filters.availability] ?? filters.availability,
      onRemove: () => onChange({ ...filters, availability: undefined }),
    });
  }
  if (filters.scene_id) {
    chips.push({
      key: "scene_id",
      label: "Scene",
      value: filters.scene_id.slice(0, 8),
      onRemove: () => onChange({ ...filters, scene_id: undefined }),
    });
  }
  if (filters.media_type) {
    chips.push({
      key: "media_type",
      label: "媒体类型",
      value: mediaTypeLabels[filters.media_type] ?? filters.media_type,
      onRemove: () => onChange({ ...filters, media_type: undefined }),
    });
  }
  if (filters.dimension_state) {
    chips.push({
      key: "dimension_state",
      label: "尺寸状态",
      value: dimensionStateLabels[filters.dimension_state] ?? filters.dimension_state,
      onRemove: () => onChange({ ...filters, dimension_state: undefined }),
    });
  }
  if (filters.extension) {
    chips.push({
      key: "extension",
      label: "扩展名",
      value: `.${filters.extension}`,
      onRemove: () => onChange({ ...filters, extension: undefined }),
    });
  }
  if (filters.min_width != null || filters.max_width != null) {
    chips.push({
      key: "width",
      label: "宽度",
      value: `${filters.min_width ?? "不限"}–${filters.max_width ?? "不限"} px`,
      onRemove: () => onChange({ ...filters, min_width: undefined, max_width: undefined }),
    });
  }
  if (filters.min_height != null || filters.max_height != null) {
    chips.push({
      key: "height",
      label: "高度",
      value: `${filters.min_height ?? "不限"}–${filters.max_height ?? "不限"} px`,
      onRemove: () => onChange({ ...filters, min_height: undefined, max_height: undefined }),
    });
  }
  if (!chips.length && !filters.search) return null;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5 pb-2.5">
      {chips.map((chip) => (
        <ActiveFilterChip
          key={chip.key}
          label={chip.label}
          value={chip.value}
          onRemove={chip.onRemove}
        />
      ))}
      {(chips.length > 0 || filters.search) && (
        <Button size="xs" variant="ghost" onClick={() => onChange({})}>
          清除全部筛选
        </Button>
      )}
    </div>
  );
}

export function DatasetItemFilters({
  filters,
  datasetId,
  hasScenes,
  sources,
  onChange,
}: {
  filters: Filters;
  datasetId: string;
  hasScenes: boolean;
  sources: { id: string; name: string }[];
  onChange: (filters: Filters) => void;
}) {
  const idPrefix = useId();
  const [panelOpen, setPanelOpen] = useState(false);
  const [draft, setDraft] = useState(() =>
    Object.fromEntries(moreKeys.map((key) => [key, String(filters[key] ?? "")])),
  );
  const [error, setError] = useState("");
  const sourceOptions = useMemo<FilterComboboxOption[]>(
    () => sources.map((s) => ({ value: s.id, label: s.name })),
    [sources],
  );
  const activeMoreCount = moreKeys.filter((key) => filters[key] != null).length;
  const activeCount =
    Number(Boolean(filters.source_id)) +
    Number(Boolean(filters.availability)) +
    Number(Boolean(filters.scene_id)) +
    activeMoreCount;

  const field = (key: string, value: string) => {
    setDraft((old) => ({ ...old, [key]: value }));
    setError("");
  };

  return (
    <div className="flex min-w-[200px] flex-1 items-center justify-end gap-2 sm:min-w-0 sm:flex-initial">
      <SearchInput
        ariaLabel="搜索样本"
        placeholder="搜索文件名…"
        maxLength={200}
        value={filters.search ?? ""}
        onChange={(value) => onChange({ ...filters, search: value || undefined })}
        width={undefined}
        className="min-w-0 flex-1 sm:w-44 sm:flex-initial"
      />
      <FilterPanel
        open={panelOpen}
        onOpenChange={setPanelOpen}
        trigger={<FilterTrigger label="筛选样本" count={activeCount} />}
        title="筛选样本"
        className="w-[min(26rem,calc(100vw-2rem))]"
      >
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <span className={labelClass}>来源</span>
              <FilterCombobox
                label="来源筛选"
                placeholder="全部来源"
                options={sourceOptions}
                value={filters.source_id ?? null}
                emptyValue={null}
                selectedFallbackLabel={filters.source_id ? "指定来源" : undefined}
                onValueChange={(next) => onChange({ ...filters, source_id: next || undefined })}
                className="w-full"
              />
            </div>
            <div className="space-y-1.5">
              <span className={labelClass}>原图可用性</span>
              <FilterCombobox
                label="可用性筛选"
                placeholder="全部可用性"
                options={availabilityOptions}
                value={filters.availability ?? null}
                emptyValue={null}
                onValueChange={(next) =>
                  onChange({
                    ...filters,
                    availability: (next as Filters["availability"]) || undefined,
                  })
                }
                className="w-full"
              />
            </div>
          </div>
          {(hasScenes || filters.scene_id) && (
            <DatasetSceneFilter
              datasetId={datasetId}
              sceneId={filters.scene_id}
              onChange={(scene_id) => onChange({ ...filters, scene_id })}
            />
          )}
          <form
            noValidate
            className="space-y-3 border-t border-border pt-3"
            onSubmit={(e) => {
              e.preventDefault();
              const next: Filters = { ...filters };
              for (const key of rangeKeys) {
                const value = draft[key] ? Number(draft[key]) : undefined;
                if (
                  value !== undefined &&
                  (!Number.isInteger(value) || value < 1 || value > 10_000_000)
                ) {
                  setError("尺寸须为 1–10000000 的整数");
                  return;
                }
                next[key] = value;
              }
              if (
                (next.min_width && next.max_width && next.min_width > next.max_width) ||
                (next.min_height && next.max_height && next.min_height > next.max_height)
              ) {
                setError("最小尺寸不能大于最大尺寸");
                return;
              }
              if (
                draft.dimension_state === "unknown" &&
                rangeKeys.some((key) => next[key] !== undefined)
              ) {
                setError("尺寸未知不能与宽高范围同时使用");
                return;
              }
              if (draft.extension && !/^\.?[a-zA-Z0-9]{1,19}$/.test(draft.extension.trim())) {
                setError("扩展名仅支持字母和数字，例如 jpg");
                return;
              }
              onChange({
                ...next,
                media_type: (draft.media_type as Filters["media_type"]) || undefined,
                extension: draft.extension.trim().replace(/^\./, "").toLowerCase() || undefined,
                dimension_state: (draft.dimension_state as Filters["dimension_state"]) || undefined,
              });
              setPanelOpen(false);
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <span className={labelClass}>媒体类型</span>
                <FilterCombobox
                  label="媒体类型"
                  placeholder="全部类型"
                  options={mediaTypeOptions}
                  value={draft.media_type || null}
                  emptyValue=""
                  onValueChange={(next) => field("media_type", next ?? "")}
                  className="w-full"
                />
              </div>
              <div className="space-y-1.5">
                <span className={labelClass}>尺寸状态</span>
                <FilterCombobox
                  label="尺寸状态"
                  placeholder="全部尺寸"
                  options={dimensionStateOptions}
                  value={draft.dimension_state || null}
                  emptyValue=""
                  onValueChange={(next) => field("dimension_state", next ?? "")}
                  className="w-full"
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <label htmlFor={`${idPrefix}-ext`} className={labelClass}>
                文件扩展名
              </label>
              <input
                id={`${idPrefix}-ext`}
                placeholder="例如 jpg"
                className={inputClass}
                maxLength={20}
                value={draft.extension}
                onChange={(e) => field("extension", e.target.value)}
                aria-describedby={`${idPrefix}-ext-hint`}
              />
              <p
                id={`${idPrefix}-ext-hint`}
                className="text-xs leading-relaxed text-muted-foreground"
              >
                按文件名后缀筛选；jpg 与 jpeg 归为一组。
              </p>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              {rangeKeys.map((key) => {
                const label = rangeLabels[key];
                const inputId = `${idPrefix}-${key}`;
                return (
                  <div key={key} className="space-y-1">
                    <label htmlFor={inputId} className={labelClass}>
                      {label}（px）
                    </label>
                    <input
                      id={inputId}
                      placeholder="不限"
                      className={inputClass}
                      type="number"
                      min={1}
                      max={10_000_000}
                      step={1}
                      value={draft[key]}
                      aria-describedby={`${idPrefix}-range-hint`}
                      onChange={(e) => field(key, e.target.value)}
                    />
                  </div>
                );
              })}
            </div>
            {error && (
              <p role="alert" className="text-xs text-status-danger">
                {error}
              </p>
            )}
            <p id={`${idPrefix}-range-hint`} className="text-xs text-muted-foreground">
              宽高单位为像素；范围仅匹配尺寸已知的样本。
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                size="sm"
                variant="ghost"
                type="button"
                onClick={() => {
                  setDraft(Object.fromEntries(moreKeys.map((key) => [key, ""])));
                  setError("");
                  onChange({
                    search: filters.search,
                    source_id: filters.source_id,
                    scene_id: filters.scene_id,
                    availability: filters.availability,
                  });
                }}
              >
                重置更多条件
              </Button>
              <Button size="sm" variant="primary" type="submit">
                应用筛选
              </Button>
            </div>
          </form>
        </div>
      </FilterPanel>
    </div>
  );
}
