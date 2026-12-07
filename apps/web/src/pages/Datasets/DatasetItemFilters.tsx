import { useMemo, useState } from "react";
import type { DatasetItemFilters as Filters } from "@/api/datasets";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { Button } from "@/components/ui/Button";
import { SearchInput } from "@/components/ui/SearchInput";
import { DatasetSceneFilter } from "./DatasetSceneFilter";
import { availabilityLabels } from "./datasetsUrlState";

const inputClass =
  "h-(--sc-ctrl-h-sm) w-full rounded-md border border-input bg-card px-(--sc-ctrl-px-sm) py-0 text-sm leading-none text-foreground placeholder:text-muted-foreground";
const rangeKeys = ["min_width", "max_width", "min_height", "max_height"] as const;
const moreKeys = ["media_type", "extension", "dimension_state", ...rangeKeys] as const;

const availabilityOptions: FilterComboboxOption[] = Object.entries(availabilityLabels).map(
  ([value, label]) => ({ value, label }),
);
const mediaTypeOptions: FilterComboboxOption[] = [
  { value: "image", label: "图片" },
  { value: "video", label: "视频" },
  { value: "point_cloud", label: "点云" },
  { value: "other", label: "其他文件" },
];
const dimensionStateOptions: FilterComboboxOption[] = [
  { value: "known", label: "尺寸已知" },
  { value: "unknown", label: "尺寸未知" },
];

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
    <div className="flex flex-wrap items-center justify-end gap-2">
      <SearchInput
        ariaLabel="搜索样本"
        placeholder="搜索文件名…"
        maxLength={200}
        value={filters.search ?? ""}
        onChange={(value) => onChange({ ...filters, search: value || undefined })}
        width={260}
      />
      <FilterPanel
        open={panelOpen}
        onOpenChange={setPanelOpen}
        trigger={<FilterTrigger label="更多筛选" count={activeCount} />}
        title="筛选样本"
        className="w-[26rem]"
      >
        <div className="space-y-3">
          <div className="grid gap-2.5 sm:grid-cols-2">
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
          {(hasScenes || filters.scene_id) && (
            <DatasetSceneFilter
              datasetId={datasetId}
              sceneId={filters.scene_id}
              onChange={(scene_id) => onChange({ ...filters, scene_id })}
            />
          )}
          <form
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
            <div className="grid gap-2.5 sm:grid-cols-2">
              <FilterCombobox
                label="媒体类型"
                placeholder="全部类型"
                options={mediaTypeOptions}
                value={draft.media_type || null}
                emptyValue=""
                onValueChange={(next) => field("media_type", next ?? "")}
                className="w-full"
              />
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
            <div className="space-y-1">
              <input
                id="dataset-extension"
                aria-label="文件扩展名"
                placeholder="文件扩展名，如 jpg"
                className={inputClass}
                maxLength={20}
                value={draft.extension}
                onChange={(e) => field("extension", e.target.value)}
                aria-describedby="dataset-extension-hint"
              />
              <p
                id="dataset-extension-hint"
                className="text-xs leading-relaxed text-muted-foreground"
              >
                按文件名后缀筛选；jpg 与 jpeg 归为一组。
              </p>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {rangeKeys.map((key, index) => {
                const label = ["最小宽度", "最大宽度", "最小高度", "最大高度"][index];
                return (
                  <input
                    key={key}
                    aria-label={label}
                    placeholder={`${label} (px)`}
                    className={inputClass}
                    type="number"
                    min={1}
                    max={10_000_000}
                    step={1}
                    value={draft[key]}
                    onChange={(e) => field(key, e.target.value)}
                  />
                );
              })}
            </div>
            {error && (
              <p role="alert" className="text-xs text-status-danger">
                {error}
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              宽高单位为像素；范围只匹配尺寸已知的样本。
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="primary" type="submit">
                应用筛选
              </Button>
              <Button
                size="sm"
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
                清除更多条件
              </Button>
            </div>
          </form>
        </div>
      </FilterPanel>
    </div>
  );
}
