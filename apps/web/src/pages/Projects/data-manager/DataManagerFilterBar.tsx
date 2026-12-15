import type { ReactNode } from "react";

import type { DataManagerFilterField } from "@/api/taskViews";
import { FilterBar, FilterFieldPicker } from "@/components/filters/FilterBar";
import type { FilterChip, QuickFilter } from "@/lib/filters/types";

export interface DataManagerFilterChip {
  id: FilterChip["id"];
  label: FilterChip["label"];
  value: FilterChip["value"];
  invalid?: boolean;
  editor: ReactNode;
  onRemove?: () => void;
}

export type DataManagerQuickFilter = QuickFilter;

export function DataManagerFilterTrigger({
  fields,
  count,
  onAdd,
}: {
  fields: DataManagerFilterField[];
  count?: number;
  onAdd: (field: DataManagerFilterField) => void;
}) {
  return (
    <FilterFieldPicker
      fields={fields}
      count={count}
      onAdd={(field) => onAdd(field as DataManagerFilterField)}
    />
  );
}

export function DataManagerFilterBar({
  fields,
  chips,
  quickFilters = [],
  onAdd,
  onClear,
  hasConditions,
  showAddTrigger = true,
}: {
  fields: DataManagerFilterField[];
  chips: DataManagerFilterChip[];
  quickFilters?: DataManagerQuickFilter[];
  onAdd: (field: DataManagerFilterField) => void;
  onClear: () => void;
  hasConditions?: boolean;
  showAddTrigger?: boolean;
}) {
  return (
    <FilterBar
      fields={fields}
      chips={chips}
      quickFilters={quickFilters}
      onAdd={(field) => onAdd(field as DataManagerFilterField)}
      onClear={onClear}
      clearLabel="清除条件"
      hasConditions={hasConditions}
      showAddTrigger={showAddTrigger}
    />
  );
}
