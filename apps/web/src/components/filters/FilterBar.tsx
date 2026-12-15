import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { useMemo, useState, type ReactNode } from "react";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
} from "@ui-sdk/react/command";

import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/shadcn/ui/popover";
import { Separator } from "@/components/shadcn/ui/separator";
import { Button } from "@/components/ui/Button";
import { ActiveFilterChip } from "./ActiveFilterChip";
import { FilterToggle } from "./FilterControls";
import { FilterPanel } from "./FilterPanel";
import { FilterTrigger } from "./FilterTrigger";
import type { FilterChip, FilterFieldDefinition, QuickFilter } from "@/lib/filters/types";

export type { FilterChip, QuickFilter };

export interface FilterBarProps {
  fields: FilterFieldDefinition[];
  chips?: FilterChip[];
  quickFilters?: QuickFilter[];
  onAdd: (field: FilterFieldDefinition) => void;
  onClear: () => void;
  clearLabel?: string;
  hasConditions?: boolean;
  showAddTrigger?: boolean;
  children?: ReactNode;
}

export function FilterFieldPicker({
  fields,
  onAdd,
  count,
  align = "start",
}: {
  fields: FilterFieldDefinition[];
  onAdd: (field: FilterFieldDefinition) => void;
  count?: number;
  align?: "start" | "center" | "end";
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [fieldQuery, setFieldQuery] = useState("");
  const fieldByKey = useMemo(() => new Map(fields.map((field) => [field.key, field])), [fields]);
  const groupedFields = useMemo(() => {
    const query = fieldQuery.trim().toLocaleLowerCase();
    const groups = new Map<string, FilterFieldDefinition[]>();
    for (const field of fields) {
      if (
        query &&
        !`${field.label} ${field.key} ${field.group}`.toLocaleLowerCase().includes(query)
      ) {
        continue;
      }
      const items = groups.get(field.group) ?? [];
      items.push(field);
      groups.set(field.group, items);
    }
    return [...groups.entries()];
  }, [fieldQuery, fields]);

  return (
    <FilterPanel
      open={pickerOpen}
      onOpenChange={(nextOpen) => {
        setPickerOpen(nextOpen);
        if (!nextOpen) setFieldQuery("");
      }}
      trigger={<FilterTrigger count={count} />}
      title="添加筛选"
      description="按名称或字段标识搜索。"
      align={align}
      className="w-80"
    >
      <Command
        filter={false}
        query={fieldQuery}
        onQueryChange={setFieldQuery}
        onAction={(key) => {
          const field = fieldByKey.get(key);
          if (!field) return;
          onAdd(field);
          setPickerOpen(false);
          setFieldQuery("");
        }}
      >
        <CommandInput
          placeholder="搜索筛选字段"
          aria-label="搜索筛选字段"
          className="my-2 h-8 w-full rounded-md border border-input bg-background px-2.5 text-sm text-foreground placeholder:text-muted-foreground"
        />
        <CommandList render={<ScrollArea />} className="max-h-80 overflow-y-auto">
          {groupedFields.map(([group, items]) => (
            <CommandGroup key={group} className="mb-2 last:mb-0">
              <CommandGroupLabel className="px-2 py-1 text-xs font-medium text-muted-foreground">
                {group}
              </CommandGroupLabel>
              {items.map((field) => (
                <CommandItem
                  key={field.key}
                  value={field.key}
                  label={`${field.label} ${field.key}`}
                  className="flex min-h-(--sc-ctrl-h-sm) w-full cursor-pointer items-center justify-between gap-3 rounded-sm px-2 py-1 text-left text-sm font-normal text-foreground data-highlighted:bg-accent data-highlighted:text-accent-foreground"
                >
                  <span>{field.label}</span>
                  <span className="truncate font-mono text-xs text-muted-foreground">
                    {field.key}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          ))}
          <CommandEmpty className="px-2 py-6 text-center text-sm text-muted-foreground">
            没有匹配字段
          </CommandEmpty>
        </CommandList>
      </Command>
    </FilterPanel>
  );
}

export function FilterBar({
  fields,
  chips = [],
  quickFilters = [],
  onAdd,
  onClear,
  clearLabel = "清除条件",
  hasConditions,
  showAddTrigger = true,
  children,
}: FilterBarProps) {
  const canClear =
    hasConditions ?? (chips.length > 0 || quickFilters.some((filter) => filter.active));
  const hasFollowing = chips.length > 0 || showAddTrigger || canClear;

  if (!quickFilters.length && !hasFollowing && !children) return null;

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {quickFilters.map((filter) => (
        <FilterToggle
          key={filter.key}
          active={filter.active}
          onClick={filter.onClick}
          className="h-8"
        >
          {filter.label}
        </FilterToggle>
      ))}
      {!!quickFilters.length && hasFollowing && (
        <Separator orientation="vertical" className="mx-0.5 data-[orientation=vertical]:h-6" />
      )}
      {chips.map((chip) => (
        <Popover key={chip.id}>
          <PopoverTrigger
            render={
              <ActiveFilterChip
                label={chip.label}
                value={chip.value}
                invalid={chip.invalid}
                onRemove={chip.onRemove}
                aria-label={`${chip.label} ${chip.value}${chip.invalid ? "（条件无效）" : ""}`}
              />
            }
          />
          <PopoverContent
            render={<ScrollArea />}
            align="start"
            sideOffset={8}
            collisionPadding={12}
            aria-label={chip.label}
            className="max-h-(--available-height) w-96 max-w-[calc(100vw-24px)] overflow-y-auto rounded-xl"
          >
            <PopoverHeader>
              <PopoverTitle>{chip.label}</PopoverTitle>
              <PopoverDescription>修改操作符或条件值。</PopoverDescription>
            </PopoverHeader>
            {chip.editor && <div className="mt-3">{chip.editor}</div>}
          </PopoverContent>
        </Popover>
      ))}
      {showAddTrigger && <FilterFieldPicker fields={fields} onAdd={onAdd} />}
      {canClear && (
        <Button
          size="sm"
          variant="ghost"
          className="h-8 text-muted-foreground"
          aria-label={clearLabel}
          onClick={onClear}
        >
          {clearLabel}
        </Button>
      )}
      {children}
    </div>
  );
}
