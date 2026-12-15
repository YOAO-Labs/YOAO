import type { ReactNode } from "react";
import { ArrowDown, ArrowUp, Columns3, LayoutGrid, List, RotateCcw } from "lucide-react";

import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { Button } from "@/components/shadcn/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/shadcn/ui/popover";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { SearchInput } from "@/components/ui/SearchInput";

export interface DataManagerColumnOption {
  key: string;
  label: string;
  locked?: boolean;
}

export function DataManagerLensToolbar({
  mobileViewLabel,
  mobileViewOptions,
  selectedViewKey,
  onSelectView,
  searchLabel,
  searchPlaceholder,
  searchValue,
  onSearchChange,
  filterTrigger,
  sortLabel,
  sortOptions,
  sortField,
  onSortFieldChange,
  sortDirection,
  onToggleSortDirection,
  layout,
  onLayoutChange,
  columns,
  visibleColumns,
  onToggleColumn,
  onResetColumns,
  children,
}: {
  mobileViewLabel: string;
  mobileViewOptions: FilterComboboxOption[];
  selectedViewKey: string;
  onSelectView: (key: string) => void;
  searchLabel: string;
  searchPlaceholder: string;
  searchValue: string;
  onSearchChange: (value: string) => void;
  filterTrigger?: ReactNode;
  sortLabel: string;
  sortOptions: FilterComboboxOption[];
  sortField: string;
  onSortFieldChange: (field: string) => void;
  sortDirection: "asc" | "desc";
  onToggleSortDirection: () => void;
  layout?: "list" | "gallery";
  onLayoutChange?: (layout: "list" | "gallery") => void;
  columns: DataManagerColumnOption[];
  visibleColumns: string[];
  onToggleColumn: (key: string) => void;
  onResetColumns: () => void;
  children?: ReactNode;
}) {
  const currentSortLabel =
    sortOptions.find((item) => item.value === sortField)?.label ?? "默认排序";

  return (
    <section className="flex shrink-0 flex-col gap-2 border-b border-border pb-2.5">
      <div className="flex flex-wrap items-center gap-2 max-sm:flex-col max-sm:items-stretch">
        <div className="hidden w-44 max-lg:block max-sm:w-full">
          <FilterCombobox
            label={mobileViewLabel}
            placeholder="选择视图"
            options={mobileViewOptions}
            value={selectedViewKey}
            clearable={false}
            onValueChange={(key) => {
              if (key) onSelectView(key);
            }}
            className="w-full"
          />
        </div>
        <div className="flex min-w-0 items-center gap-2 max-sm:w-full">
          <SearchInput
            ariaLabel={searchLabel}
            placeholder={searchPlaceholder}
            value={searchValue}
            onChange={onSearchChange}
            width=""
            className="w-60 min-w-0 max-sm:flex-1"
          />
          {filterTrigger}
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:ms-auto max-sm:w-full">
          <FilterCombobox
            label={sortLabel}
            placeholder="排序字段"
            options={sortOptions}
            value={sortField}
            clearable={false}
            onValueChange={(field) => {
              if (field) onSortFieldChange(field);
            }}
            className="w-40 max-sm:w-full"
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-label={`当前按${currentSortLabel}${sortDirection === "desc" ? "降序" : "升序"}，点击切换排序方向`}
            onClick={onToggleSortDirection}
          >
            {sortDirection === "desc" ? (
              <ArrowDown aria-hidden="true" className="size-3.5" />
            ) : (
              <ArrowUp aria-hidden="true" className="size-3.5" />
            )}
            {sortDirection === "desc" ? "降序" : "升序"}
          </Button>

          {layout && onLayoutChange && (
            <SegmentedControl
              aria-label="结果布局"
              size="sm"
              value={layout}
              onValueChange={(value) => {
                if (value === "list" || value === "gallery") onLayoutChange(value);
              }}
            >
              <SegmentedControlItem value="list" aria-label="列表视图">
                <List aria-hidden="true" className="size-3.5" />
              </SegmentedControlItem>
              <SegmentedControlItem value="gallery" aria-label="画廊视图">
                <LayoutGrid aria-hidden="true" className="size-3.5" />
              </SegmentedControlItem>
            </SegmentedControl>
          )}

          <Popover>
            <PopoverTrigger
              render={
                <Button type="button" size="sm" variant="outline">
                  <Columns3 aria-hidden="true" className="size-3.5" />
                  列设置
                </Button>
              }
            />
            <PopoverContent align="end" aria-label="列设置" className="w-64 p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-sm font-medium text-foreground">显示列</span>
                <Button type="button" size="xs" variant="ghost" onClick={onResetColumns}>
                  <RotateCcw aria-hidden="true" className="size-3" />
                  恢复默认
                </Button>
              </div>
              <div className="max-h-64 space-y-1 overflow-y-auto overscroll-contain">
                {columns.map((col) => (
                  <label
                    key={col.key}
                    className="flex min-h-7 cursor-pointer items-center gap-2 rounded-sm px-1 text-xs text-foreground hover:bg-muted"
                  >
                    <input
                      type="checkbox"
                      checked={visibleColumns.includes(col.key)}
                      disabled={col.locked}
                      onChange={() => onToggleColumn(col.key)}
                    />
                    <span>{col.label}</span>
                  </label>
                ))}
              </div>
            </PopoverContent>
          </Popover>
        </div>
      </div>
      {children}
    </section>
  );
}
