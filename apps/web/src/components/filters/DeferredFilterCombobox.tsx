import { lazy, Suspense, useMemo, useState } from "react";
import { Icon } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";
import type { FilterComboboxProps } from "./FilterCombobox";

const LazyFilterCombobox = lazy(() =>
  import("./FilterCombobox").then((module) => ({ default: module.FilterCombobox })),
);

export function DeferredFilterCombobox(props: FilterComboboxProps) {
  const [activated, setActivated] = useState(false);

  const {
    label,
    options,
    size = "sm",
    placeholder = `选择${label}`,
    disabled = false,
    clearable = true,
    clearLabel,
    className,
    testId,
  } = props;

  const isMultiple = props.mode === "multiple";
  const emptyValue = !isMultiple ? (props.emptyValue ?? null) : null;
  const hasActiveValue = isMultiple
    ? props.value.length > 0
    : props.value !== null && props.value !== "" && props.value !== emptyValue;

  const displayLabel = useMemo(() => {
    const labelMap = new Map(options.map((opt) => [opt.value, opt.label]));
    if (isMultiple) {
      if (props.value.length === 0) return placeholder;
      const first = labelMap.get(props.value[0]) ?? props.value[0];
      return props.value.length === 1 ? first : `${first} +${props.value.length - 1}`;
    }
    if (!hasActiveValue || props.value == null) return placeholder;
    return labelMap.get(props.value) ?? props.selectedFallbackLabel ?? props.value;
  }, [hasActiveValue, isMultiple, options, placeholder, props]);

  const heightClass = size === "md" ? "h-(--sc-ctrl-h-md)" : "h-(--sc-ctrl-h-sm)";
  const padClass =
    size === "md"
      ? "ps-(--sc-ctrl-px-md) pe-(--sc-ctrl-px-md-icon)"
      : "ps-(--sc-ctrl-px-sm) pe-(--sc-ctrl-px-sm-icon)";

  const serializedValue = isMultiple ? props.value.join(",") : (props.value ?? "");

  const placeholderTrigger = (
    <div
      data-filter-combobox=""
      data-active={hasActiveValue ? "true" : undefined}
      data-value={serializedValue}
      data-testid={testId}
      className={cn(
        "surface-shadow-sm inline-flex min-w-0 max-w-full items-center gap-(--sc-ctrl-gap-xs) rounded-md border border-input bg-card text-sm leading-none transition-colors duration-200 hover:border-strong",
        hasActiveValue && "border-strong/70",
        disabled && "cursor-not-allowed opacity-50",
        heightClass,
        padClass,
        className,
      )}
    >
      <button
        type="button"
        disabled={disabled}
        aria-label={`${label}：${displayLabel}`}
        aria-haspopup="listbox"
        aria-expanded={false}
        onClick={() => setActivated(true)}
        onKeyDown={(event) => {
          if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) {
            event.preventDefault();
            setActivated(true);
          }
        }}
        className="flex h-full min-w-0 flex-1 cursor-pointer appearance-none items-center border-0 bg-transparent p-0 text-start text-sm leading-none disabled:cursor-not-allowed"
      >
        {isMultiple && hasActiveValue ? (
          <span className="inline-flex h-5 max-w-28 shrink-0 items-center truncate rounded-sm bg-selected px-1.5 text-xs font-medium leading-none tabular-nums text-foreground">
            {displayLabel}
          </span>
        ) : (
          <span
            className={cn(
              "min-w-0 truncate",
              hasActiveValue ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {displayLabel}
          </span>
        )}
      </button>
      {clearable && hasActiveValue && !disabled && (
        <button
          type="button"
          aria-label={clearLabel ?? `清空${label}`}
          onClick={() => {
            if (isMultiple) props.onValueChange([]);
            else props.onValueChange(emptyValue);
          }}
          className="sc-press inline-flex size-5 cursor-pointer appearance-none items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Icon name="x" size={12} stroke={1.75} absoluteStrokeWidth />
        </button>
      )}
      <Icon
        name="chevDown"
        size={14}
        stroke={1.75}
        absoluteStrokeWidth
        className="shrink-0 text-muted-foreground"
      />
    </div>
  );

  if (!activated) return placeholderTrigger;

  return (
    <Suspense fallback={placeholderTrigger}>
      <LazyFilterCombobox {...props} autoOpen />
    </Suspense>
  );
}
