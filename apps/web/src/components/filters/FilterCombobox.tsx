import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Combobox,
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
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";

export interface FilterComboboxOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
  keywords?: string[];
}

interface FilterComboboxBaseProps {
  id?: string;
  label: string;
  options: FilterComboboxOption[];
  size?: "sm" | "md";
  placeholder?: string;
  emptyText?: string;
  disabled?: boolean;
  clearable?: boolean;
  clearLabel?: string;
  searchable?: boolean;
  describedBy?: string;
  className?: string;
  contentClassName?: string;
  testId?: string;
  autoOpen?: boolean;
}

export interface SingleFilterComboboxProps extends FilterComboboxBaseProps {
  mode?: "single";
  value: string | null;
  emptyValue?: string | null;
  onValueChange: (value: string | null) => void;
  selectedFallbackLabel?: string;
}

export interface MultipleFilterComboboxProps extends FilterComboboxBaseProps {
  mode: "multiple";
  value: string[];
  onValueChange: (value: string[]) => void;
}

export interface AsyncFilterComboboxProps extends FilterComboboxBaseProps {
  mode: "async";
  value: string | null;
  emptyValue?: string | null;
  onValueChange: (value: string | null) => void;
  selectedFallbackLabel?: string;
  search: string;
  onSearchChange: (query: string) => void;
  loading?: boolean;
  loadingMore?: boolean;
  hasMore?: boolean;
  onLoadMore?: () => void;
  loadMoreLabel?: string;
  error?: string | null;
  onRetry?: () => void;
}

export type FilterComboboxProps =
  | SingleFilterComboboxProps
  | MultipleFilterComboboxProps
  | AsyncFilterComboboxProps;

function normalizeOptions(
  options: FilterComboboxOption[],
  selectedValues: string[],
  fallbackLabel?: string,
): FilterComboboxOption[] {
  const seen = new Set<string>();
  const merged: FilterComboboxOption[] = [];
  for (const opt of options) {
    if (seen.has(opt.value)) continue;
    seen.add(opt.value);
    merged.push(opt);
  }
  for (const val of selectedValues) {
    if (!val || seen.has(val)) continue;
    seen.add(val);
    merged.unshift({ value: val, label: fallbackLabel ?? val });
  }
  return merged;
}

export function FilterCombobox(props: FilterComboboxProps) {
  const {
    id,
    label,
    options,
    size = "sm",
    placeholder = "全部",
    emptyText = "无匹配选项",
    disabled = false,
    clearable = true,
    clearLabel,
    describedBy,
    className,
    contentClassName,
    testId,
    autoOpen = false,
  } = props;

  const autoId = useId();
  const inputId = id ?? autoId;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const [anchorEl, setAnchorEl] = useState<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(autoOpen);
  const [typingQuery, setTypingQuery] = useState<string | null>(null);

  const isMultiple = props.mode === "multiple";
  const isAsync = props.mode === "async";
  const emptyValue = !isMultiple ? (props.emptyValue ?? null) : null;
  const fallbackLabel = !isMultiple ? props.selectedFallbackLabel : undefined;

  const selectedList = useMemo(
    () => (isMultiple ? props.value : props.value != null ? [props.value] : []),
    [isMultiple, props.value],
  );

  const mergedOptions = useMemo(
    () => normalizeOptions(options, selectedList, fallbackLabel),
    [fallbackLabel, options, selectedList],
  );

  const labelMap = useMemo(
    () => new Map(mergedOptions.map((opt) => [opt.value, opt.label])),
    [mergedOptions],
  );

  useEffect(() => {
    if (autoOpen && inputRef.current) {
      inputRef.current.focus();
    }
  }, [autoOpen]);

  const hasActiveValue = isMultiple
    ? props.value.length > 0
    : props.value !== null && props.value !== "" && props.value !== emptyValue;

  const closedDisplayLabel = useMemo(() => {
    if (isMultiple) {
      if (props.value.length === 0) return "";
      const first = labelMap.get(props.value[0]) ?? props.value[0];
      return props.value.length === 1 ? first : `${first} +${props.value.length - 1}`;
    }
    if (props.value == null || props.value === "") return "";
    return labelMap.get(props.value) ?? fallbackLabel ?? props.value;
  }, [fallbackLabel, isMultiple, labelMap, props.value]);

  const inputQuery = typingQuery !== null ? typingQuery : closedDisplayLabel;
  const loading = isAsync ? Boolean(props.loading) : false;
  const loadingMore = isAsync ? Boolean(props.loadingMore) : false;
  const error = isAsync ? props.error : null;
  const status = error ? "error" : loading || loadingMore ? "loading" : "idle";

  const heightClass = size === "md" ? "h-(--sc-ctrl-h-md)" : "h-(--sc-ctrl-h-sm)";
  const padClass =
    size === "md"
      ? "ps-(--sc-ctrl-px-md) pe-(--sc-ctrl-px-md-icon)"
      : "ps-(--sc-ctrl-px-sm) pe-(--sc-ctrl-px-sm-icon)";

  const resetSearch = () => {
    setTypingQuery(null);
    if (isAsync && props.search) props.onSearchChange("");
  };

  const handleClear = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    resetSearch();
    if (isMultiple) {
      props.onValueChange([]);
    } else {
      props.onValueChange(emptyValue);
    }
  };

  const renderInner = () => (
    <>
      <ComboboxLabel htmlFor={inputId} className="sr-only">
        {label}
      </ComboboxLabel>
      <div
        ref={setAnchorEl}
        data-filter-combobox=""
        data-active={hasActiveValue ? "true" : undefined}
        data-testid={testId}
        onClick={() => {
          if (disabled) return;
          inputRef.current?.focus();
          if (!open) setOpen(true);
        }}
        className={cn(
          "relative inline-flex min-w-0 max-w-full cursor-pointer items-center gap-(--sc-ctrl-gap-xs) rounded-md border border-border bg-card text-sm leading-none transition-colors hover:border-strong hover:bg-accent/50 has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-ring",
          hasActiveValue && "border-strong bg-selected hover:bg-selected",
          disabled && "cursor-not-allowed opacity-50",
          heightClass,
          padClass,
          className,
        )}
      >
        <span
          aria-hidden="true"
          className="shrink-0 whitespace-nowrap text-xs font-normal text-muted-foreground"
        >
          {label}
        </span>
        <ComboboxInput
          ref={inputRef}
          id={inputId}
          aria-label={label}
          aria-describedby={describedBy}
          placeholder={placeholder}
          onFocus={() => {
            if (open && typingQuery === null) setTypingQuery("");
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            const committed = event.currentTarget.value;
            setOpen(true);
            setTypingQuery(committed);
            if (isAsync) props.onSearchChange(committed);
          }}
          className="h-full min-w-[4.5rem] flex-1 cursor-pointer border-0 bg-transparent py-0 text-sm leading-none font-medium text-foreground outline-none placeholder:font-normal placeholder:text-muted-foreground disabled:cursor-not-allowed"
        />
        <div className="flex shrink-0 items-center gap-0.5">
          {clearable && hasActiveValue && !disabled && (
            <button
              type="button"
              aria-label={clearLabel ?? `清空${label}`}
              title={clearLabel ?? `清空${label}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={handleClear}
              className="sc-press inline-flex size-5 cursor-pointer appearance-none items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Icon name="x" size={12} stroke={1.75} absoluteStrokeWidth />
            </button>
          )}
          <ComboboxTrigger
            aria-label={`展开${label}`}
            className="inline-flex size-5 cursor-pointer appearance-none items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground hover:text-foreground disabled:opacity-50"
          >
            <Icon name="chevDown" size={14} stroke={1.75} absoluteStrokeWidth />
          </ComboboxTrigger>
        </div>
      </div>

      <ComboboxContent
        data-slot="combobox-content"
        container={document.body}
        anchor={anchorEl ?? undefined}
        sideOffset={4}
        collisionPadding={8}
        className={cn(
          "z-notification flex max-h-[min(320px,var(--available-height))] min-w-[max(11rem,var(--anchor-width))] origin-(--transform-origin) flex-col overflow-hidden overscroll-contain rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md sc-menu-surface",
          contentClassName,
        )}
      >
        {isAsync && (loading || loadingMore) && (
          <ComboboxStatus className="px-2 py-1 text-xs text-muted-foreground">
            {loading ? "正在加载选项…" : "正在加载更多…"}
          </ComboboxStatus>
        )}
        <ComboboxList
          render={<ScrollArea />}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        >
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
                <Icon name="check" size={14} stroke={2} absoluteStrokeWidth />
              </ComboboxItemIndicator>
            </ComboboxItem>
          ))}
        </ComboboxList>
        <ComboboxEmpty className="px-2.5 py-4 text-center text-xs text-muted-foreground">
          {loading ? "正在加载…" : emptyText}
        </ComboboxEmpty>
        {isAsync && error && (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 border-t border-border px-2.5 py-1.5 text-xs text-status-danger"
          >
            <span className="truncate">{error}</span>
            {props.onRetry && (
              <Button type="button" size="xs" variant="ghost" onClick={props.onRetry}>
                重试
              </Button>
            )}
          </div>
        )}
        {isAsync && props.hasMore && props.onLoadMore && (
          <div className="border-t border-border p-1">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="w-full"
              disabled={loadingMore}
              onClick={props.onLoadMore}
            >
              {loadingMore ? "加载中…" : (props.loadMoreLabel ?? "加载更多")}
            </Button>
          </div>
        )}
      </ComboboxContent>
    </>
  );

  if (isMultiple) {
    return (
      <Combobox<string, true>
        multiple
        open={open}
        onOpenChange={(nextOpen, details) => {
          setOpen(nextOpen);
          if (!nextOpen && details.reason !== "input-change") {
            setTypingQuery(null);
          }
        }}
        value={props.value}
        onValueChange={(next, details) => {
          if (details.reason === "input-change") {
            details.cancel();
            return;
          }
          props.onValueChange(next);
          setTypingQuery("");
        }}
        query={inputQuery}
        onQueryChange={(next, details) => {
          if (details.composing || composingRef.current) {
            setTypingQuery(next);
            return;
          }
          if (details.reason === "input-change") {
            setOpen(true);
            setTypingQuery(next);
          } else if (details.reason === "clear-press") {
            setTypingQuery(null);
          }
        }}
        itemToLabel={(val) => labelMap.get(val) ?? val}
        disabled={disabled}
      >
        {renderInner()}
      </Combobox>
    );
  }

  return (
    <Combobox<string, false>
      open={open}
      onOpenChange={(nextOpen, details) => {
        setOpen(nextOpen);
        if (nextOpen && typingQuery === null) {
          setTypingQuery("");
        } else if (!nextOpen && details.reason !== "input-change") {
          resetSearch();
        }
      }}
      value={props.value}
      onValueChange={(next, details) => {
        if (details.reason === "input-change") {
          details.cancel();
          return;
        }
        props.onValueChange(next ?? emptyValue);
        resetSearch();
      }}
      filter={isAsync ? false : undefined}
      query={inputQuery}
      onQueryChange={(next, details) => {
        if (details.composing || composingRef.current) {
          setTypingQuery(next);
          return;
        }
        if (details.reason === "input-change") {
          setOpen(true);
          setTypingQuery(next);
          if (isAsync) props.onSearchChange(next);
        } else if (details.reason === "clear-press") {
          resetSearch();
        }
      }}
      itemToLabel={(val) => labelMap.get(val) ?? fallbackLabel ?? val}
      status={status}
      disabled={disabled}
      onLoadMore={
        isAsync && props.hasMore && props.onLoadMore && !loadingMore ? props.onLoadMore : undefined
      }
    >
      {renderInner()}
    </Combobox>
  );
}
