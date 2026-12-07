import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { useId, useMemo, useState, type ReactNode } from "react";
import {
  Combobox,
  ComboboxClear,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxItemIndicator,
  ComboboxLabel,
  ComboboxList,
  ComboboxStatus,
  ComboboxTrigger,
} from "@ui-sdk/react/combobox";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";

export interface AsyncComboboxOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
  keywords?: string[];
}

export interface AsyncPaginatedComboboxProps {
  id?: string;
  label: string;
  value: string | null;
  onValueChange: (value: string | null) => void;
  options: AsyncComboboxOption[];
  staticOptions?: AsyncComboboxOption[];
  selectedFallbackLabel?: string;
  placeholder?: string;
  emptyText?: string;
  disabled?: boolean;
  clearable?: boolean;
  clearLabel?: string;
  describedBy?: string;
  search?: string;
  onSearchChange?: (query: string) => void;
  loading?: boolean;
  loadingMore?: boolean;
  hasMore?: boolean;
  onLoadMore?: () => void;
  loadMoreLabel?: string;
  page?: number;
  pageCount?: number;
  total?: number;
  onPageChange?: (nextPage: number) => void;
  previousPageLabel?: string;
  nextPageLabel?: string;
  error?: string | null;
  onRetry?: () => void;
  className?: string;
  inputClassName?: string;
  trailing?: ReactNode;
  hideLabel?: boolean;
  size?: "sm" | "md";
}

export function AsyncPaginatedCombobox({
  id,
  label,
  value,
  onValueChange,
  options,
  staticOptions = [],
  selectedFallbackLabel,
  placeholder = "输入搜索或选择…",
  emptyText = "无匹配选项",
  disabled = false,
  clearable = false,
  clearLabel = "清空选择",
  describedBy,
  search,
  onSearchChange,
  loading = false,
  loadingMore = false,
  hasMore = false,
  onLoadMore,
  loadMoreLabel = "加载更多",
  page,
  pageCount,
  total,
  onPageChange,
  previousPageLabel = "上一页",
  nextPageLabel = "下一页",
  error,
  onRetry,
  className,
  inputClassName,
  trailing,
  hideLabel = false,
  size = "md",
}: AsyncPaginatedComboboxProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const [anchorEl, setAnchorEl] = useState<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [typingQuery, setTypingQuery] = useState<string | null>(null);
  const isServerSearch = onSearchChange !== undefined;

  const mergedOptions = useMemo(() => {
    const list: AsyncComboboxOption[] = [...staticOptions];
    const seen = new Set(list.map((opt) => opt.value));
    if (
      value != null &&
      value !== "" &&
      !seen.has(value) &&
      !options.some((o) => o.value === value)
    ) {
      list.push({
        value,
        label: selectedFallbackLabel ?? value,
      });
      seen.add(value);
    }
    for (const opt of options) {
      if (seen.has(opt.value)) continue;
      list.push(opt);
      seen.add(opt.value);
    }
    return list;
  }, [options, selectedFallbackLabel, staticOptions, value]);

  const labelMap = useMemo(
    () => new Map(mergedOptions.map((opt) => [opt.value, opt.label])),
    [mergedOptions],
  );

  const selectedLabel =
    value != null ? (labelMap.get(value) ?? selectedFallbackLabel ?? value) : "";
  const inputQuery = typingQuery !== null ? typingQuery : selectedLabel;

  const status = error ? "error" : loading || loadingMore ? "loading" : "idle";

  const showPager =
    onPageChange !== undefined && page !== undefined && pageCount !== undefined && pageCount > 1;

  return (
    <div className={cn("min-w-0", className)}>
      <Combobox
        open={open}
        onOpenChange={(nextOpen, details) => {
          setOpen(nextOpen);
          if (!nextOpen && details.reason !== "input-change") {
            setTypingQuery(null);
            if (isServerSearch && search) onSearchChange("");
          }
        }}
        value={value}
        onValueChange={(next, details) => {
          if (details.reason === "input-change") {
            details.cancel();
            return;
          }
          onValueChange(next ?? null);
          setTypingQuery(null);
          if (isServerSearch && search) onSearchChange("");
        }}
        filter={isServerSearch ? false : undefined}
        query={inputQuery}
        onQueryChange={(next, details) => {
          if (details.composing) return;
          if (details.reason === "input-change") {
            setOpen(true);
            setTypingQuery(next);
            if (isServerSearch) onSearchChange(next);
          } else if (details.reason === "clear-press") {
            setTypingQuery(null);
            if (isServerSearch && search) onSearchChange("");
          }
        }}
        itemToLabel={(val) => labelMap.get(val) ?? selectedFallbackLabel ?? val}
        status={status}
        disabled={disabled}
        onLoadMore={hasMore && onLoadMore && !loadingMore ? onLoadMore : undefined}
      >
        <ComboboxLabel
          htmlFor={inputId}
          className={hideLabel ? "sr-only" : "mb-1 block text-xs font-medium text-muted-foreground"}
        >
          {label}
        </ComboboxLabel>
        <div className="flex items-center gap-2">
          <div
            ref={setAnchorEl}
            className="surface-shadow-sm relative flex min-w-0 flex-1 items-center rounded-md border border-input bg-card has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-ring"
          >
            <ComboboxInput
              id={inputId}
              aria-label={label}
              aria-describedby={describedBy}
              placeholder={placeholder}
              className={cn(
                size === "sm"
                  ? "h-(--sc-ctrl-h-sm) pl-(--sc-ctrl-px-sm)"
                  : "h-(--sc-ctrl-h-md) pl-(--sc-ctrl-px-md-icon)",
                "w-full min-w-0 border-0 bg-transparent py-0 pr-12 text-sm leading-none text-foreground outline-none focus-visible:outline-none! placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50",
                inputClassName,
              )}
            />
            <div className="absolute right-1.5 flex items-center gap-0.5">
              {clearable && value != null && value !== "" && !disabled && (
                <ComboboxClear
                  aria-label={clearLabel}
                  className="inline-flex size-6 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <Icon name="x" size={12} />
                </ComboboxClear>
              )}
              <ComboboxTrigger
                aria-label={`展开${label}`}
                className="inline-flex size-6 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
              >
                <Icon name="chevDown" size={14} />
              </ComboboxTrigger>
            </div>
          </div>
          {trailing}
        </div>
        <ComboboxContent
          data-slot="combobox-content"
          anchor={anchorEl ?? undefined}
          sideOffset={4}
          collisionPadding={8}
          className="z-popover flex max-h-[min(320px,var(--available-height))] w-[var(--anchor-width)] origin-(--transform-origin) flex-col overflow-hidden overscroll-contain rounded-md border border-border bg-popover p-1 shadow-md sc-menu-surface"
        >
          <ComboboxStatus className="px-2 py-1 text-xs text-muted-foreground">
            {loading ? "正在加载选项…" : loadingMore ? "正在加载更多…" : null}
          </ComboboxStatus>
          <ComboboxList render={<ScrollArea />} className="min-h-0 flex-1 overflow-y-auto">
            {mergedOptions.map((opt) => (
              <ComboboxItem
                key={opt.value}
                value={opt.value}
                label={opt.label}
                disabled={opt.disabled}
                keywords={opt.keywords}
                className="flex min-h-(--sc-ctrl-h-sm) cursor-pointer items-center justify-between gap-2 rounded-sm px-(--sc-ctrl-px-sm) py-1 text-sm text-popover-foreground data-disabled:cursor-not-allowed data-disabled:opacity-50 not-data-disabled:data-selected:bg-selected not-data-disabled:data-highlighted:bg-accent not-data-disabled:data-highlighted:text-accent-foreground"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{opt.label}</span>
                  {opt.description && (
                    <span className="block truncate text-xs text-muted-foreground">
                      {opt.description}
                    </span>
                  )}
                </span>
                <ComboboxItemIndicator className="shrink-0 text-foreground">
                  <Icon name="check" size={12} />
                </ComboboxItemIndicator>
              </ComboboxItem>
            ))}
          </ComboboxList>
          <ComboboxEmpty className="px-2.5 py-4 text-center text-xs text-muted-foreground">
            {loading ? "正在加载…" : emptyText}
          </ComboboxEmpty>
          {error && (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 border-t border-border px-2.5 py-1.5 text-xs text-status-danger"
            >
              <span className="truncate">{error}</span>
              {onRetry && (
                <Button type="button" size="xs" variant="ghost" onClick={onRetry}>
                  重试
                </Button>
              )}
            </div>
          )}
          {hasMore && onLoadMore && (
            <div className="border-t border-border p-1">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="w-full"
                disabled={loadingMore}
                onClick={onLoadMore}
              >
                {loadingMore ? "加载中…" : loadMoreLabel}
              </Button>
            </div>
          )}
          {showPager && (
            <div className="flex items-center justify-between gap-2 border-t border-border px-2 py-1.5 text-xs text-muted-foreground">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={page <= 0 || loading}
                onClick={() => onPageChange(Math.max(0, page - 1))}
              >
                {previousPageLabel}
              </Button>
              <span className="tabular-nums">
                第 {page + 1} / {pageCount} 页{total != null ? ` · 共 ${total}` : ""}
              </span>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={page + 1 >= pageCount || loading}
                onClick={() => onPageChange(page + 1)}
              >
                {nextPageLabel}
              </Button>
            </div>
          )}
        </ComboboxContent>
      </Combobox>
    </div>
  );
}
