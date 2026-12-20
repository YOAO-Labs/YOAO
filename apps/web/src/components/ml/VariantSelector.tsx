import { useId } from "react";
import { Radio, RadioGroup } from "@ui-sdk/react/radio";
import { ChevronDown } from "lucide-react";
import type {
  MLBackendSupportedVariantGroup,
  MLBackendSupportedVariantOption,
} from "@/api/ml-backends";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { cn } from "@/lib/utils";
import {
  VARIANT_FIELD_KEYS,
  isVariantField,
  type JsonSchemaField,
  type JsonSchemaObject,
} from "@/pages/Workbench/components/SchemaForm";
import styles from "./VariantSelector.module.css";

export type VariantSelectorPresentation = "select" | "cards";
type VariantAxisControlKind = "cards" | "pills" | "select";

const RADIO_CARDS_MAX_OPTIONS = 5;
const SEGMENTED_PILLS_MAX_OPTIONS = 8;
const SEGMENTED_PILL_MAX_LABEL_LENGTH = 14;

interface VariantSelectorProps {
  schema?: JsonSchemaObject;
  supportedVariants?: MLBackendSupportedVariantGroup[];
  variantCombinations?: string[][];
  defaults?: Record<string, string>;
  value: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  disabled?: boolean;
  compact?: boolean;
  presentation?: VariantSelectorPresentation;
}

interface NormalizedVariantField {
  key: string;
  title: string;
  description?: string;
  fallback: string;
  options: MLBackendSupportedVariantOption[];
}

function asField(raw: unknown): JsonSchemaField | null {
  return raw && typeof raw === "object" ? (raw as JsonSchemaField) : null;
}

function optionDisplayName(option: MLBackendSupportedVariantOption): string {
  return option.label ?? option.value;
}

function resolveAxisControlKind(
  field: NormalizedVariantField,
  presentation: VariantSelectorPresentation,
): VariantAxisControlKind {
  if (presentation !== "cards") return "select";
  if (field.options.length <= RADIO_CARDS_MAX_OPTIONS) return "cards";
  if (
    field.options.length <= SEGMENTED_PILLS_MAX_OPTIONS &&
    field.options.every(
      (opt) => optionDisplayName(opt).trim().length <= SEGMENTED_PILL_MAX_LABEL_LENGTH,
    )
  ) {
    return "pills";
  }
  return "select";
}

function tierLabel(tier: string) {
  if (tier === "fast") return "快速";
  if (tier === "balanced") return "均衡";
  if (tier === "accurate") return "精度";
  return tier;
}

function tierClass(tier: string | undefined) {
  if (tier === "fast") return styles.tierFast;
  if (tier === "balanced") return styles.tierBalanced;
  if (tier === "accurate") return styles.tierAccurate;
  return undefined;
}

function normalizeOptions(raw: MLBackendSupportedVariantOption[] | undefined) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is MLBackendSupportedVariantOption => {
    return item != null && typeof item === "object" && typeof item.value === "string";
  });
}

/**
 * 派生当前轴的可选项, 应用 variantCombinations 联动约束.
 * @param axisIndex 当前轴在 supportedVariants 中的下标
 * @param baseOptions 该轴的全部 metadata 选项
 * @param axes 完整 axis_key 顺序 (与 supportedVariants 同序)
 * @param value 当前已选值映射
 * @param combinations 合法组合 (可选)
 */
function filterByCombinations(
  axisIndex: number,
  baseOptions: MLBackendSupportedVariantOption[],
  axes: string[],
  value: Record<string, unknown>,
  combinations: string[][] | undefined,
): MLBackendSupportedVariantOption[] {
  if (!combinations || combinations.length === 0) return baseOptions;
  const allowed = new Set<string>();
  for (const combo of combinations) {
    let ok = true;
    for (let i = 0; i < axisIndex; i++) {
      const current = typeof value[axes[i]!] === "string" ? (value[axes[i]!] as string) : null;
      if (current && combo[i] !== current) {
        ok = false;
        break;
      }
    }
    if (ok && typeof combo[axisIndex] === "string") {
      allowed.add(combo[axisIndex]!);
    }
  }
  return baseOptions.filter((opt) => allowed.has(opt.value));
}

function normalizeFields(
  schema: JsonSchemaObject | undefined,
  supportedVariants: MLBackendSupportedVariantGroup[] | undefined,
  defaults: Record<string, string> | undefined,
  variantCombinations: string[][] | undefined,
  value: Record<string, unknown>,
): NormalizedVariantField[] {
  const richList = (supportedVariants ?? []).filter(
    (g): g is MLBackendSupportedVariantGroup => g != null && typeof g.key === "string",
  );

  if (richList.length > 0) {
    const axes = richList.map((g) => g.key);
    const fields: NormalizedVariantField[] = [];
    richList.forEach((group, idx) => {
      const baseOptions = normalizeOptions(group.variants);
      if (baseOptions.length === 0) return;
      const filtered = filterByCombinations(idx, baseOptions, axes, value, variantCombinations);
      const options = filtered.length > 0 ? filtered : baseOptions;
      const schemaField = asField(schema?.properties?.[group.key]);
      const recommended = options.find((opt) => opt.recommended);
      const fallback =
        defaults?.[group.key] ??
        recommended?.value ??
        (typeof schemaField?.default === "string" ? schemaField.default : options[0]!.value);
      fields.push({
        key: group.key,
        title: group.title ?? schemaField?.title ?? group.key,
        description: group.description ?? schemaField?.description,
        fallback,
        options,
      });
    });
    return fields;
  }

  const fields: NormalizedVariantField[] = [];
  const seen = new Set<string>();
  const schemaEntries = Object.entries(schema?.properties ?? {});
  const keys = [
    ...VARIANT_FIELD_KEYS,
    ...schemaEntries
      .filter(([key, raw]) => isVariantField(key, asField(raw) ?? {}))
      .map(([key]) => key),
  ];
  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    const schemaField = asField(schema?.properties?.[key]);
    if (!Array.isArray(schemaField?.enum) || schemaField.enum.length === 0) continue;
    const options: MLBackendSupportedVariantOption[] = schemaField.enum.map((v) => ({
      value: String(v),
      label: String(v),
    }));
    const fallback =
      defaults?.[key] ??
      (typeof schemaField?.default === "string" ? schemaField.default : options[0]!.value);
    fields.push({
      key,
      title: schemaField?.title ?? key,
      description: schemaField?.description,
      fallback,
      options,
    });
  }
  return fields;
}

export function VariantSelector({
  schema,
  supportedVariants,
  variantCombinations,
  defaults,
  value,
  onChange,
  disabled = false,
  compact = false,
  presentation = "select",
}: VariantSelectorProps) {
  const idPrefix = useId();
  const fields = normalizeFields(schema, supportedVariants, defaults, variantCombinations, value);
  if (fields.length === 0) return null;

  const handleChange = (axisKey: string, nextValue: string) => {
    const next: Record<string, unknown> = { ...value, [axisKey]: nextValue };
    if (variantCombinations && variantCombinations.length > 0) {
      const axes = fields.map((f) => f.key);
      const idx = axes.indexOf(axisKey);
      for (let k = idx + 1; k < axes.length; k++) {
        const filtered = filterByCombinations(
          k,
          normalizeOptions(supportedVariants?.[k]?.variants),
          axes,
          next,
          variantCombinations,
        );
        const cur = typeof next[axes[k]!] === "string" ? (next[axes[k]!] as string) : null;
        if (cur && !filtered.find((o) => o.value === cur)) {
          delete next[axes[k]!];
        }
      }
    }
    onChange(next);
  };

  if (compact) {
    return (
      <>
        {fields.map((field) => {
          const current =
            typeof value[field.key] === "string" ? (value[field.key] as string) : field.fallback;
          const selected =
            field.options.find((option) => option.value === current) ?? field.options[0]!;
          return (
            <div key={field.key} className="flex shrink-0 items-center gap-1">
              <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground workbench:text-sm">
                {field.title}
              </span>
              <span className="relative inline-flex items-center">
                <select
                  data-testid={`ai-variant-${field.key}`}
                  value={selected.value}
                  disabled={disabled}
                  onChange={(e) => handleChange(field.key, e.target.value)}
                  className="cursor-pointer appearance-none rounded-sm border border-border bg-muted py-1 pr-5 pl-1.5 text-xs text-foreground workbench:text-sm"
                  title={field.title}
                >
                  {field.options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {optionDisplayName(option)}
                    </option>
                  ))}
                </select>
                <ChevronDown
                  aria-hidden="true"
                  className="pointer-events-none absolute right-1 size-3 text-muted-foreground"
                />
              </span>
            </div>
          );
        })}
      </>
    );
  }

  return (
    <div data-testid="ai-variant-selector" className={styles.root}>
      {fields.map((field) => {
        const current =
          typeof value[field.key] === "string" ? (value[field.key] as string) : field.fallback;
        const selected =
          field.options.find((option) => option.value === current) ?? field.options[0]!;
        const controlKind = resolveAxisControlKind(field, presentation);
        const selectId = `${idPrefix}-${field.key}`;
        const labelId = `${selectId}-label`;
        const noteId = `${selectId}-note`;
        const note = selected.note ?? field.description;
        const hasMeta =
          selected.vram_gb != null || Boolean(selected.tier) || Boolean(selected.recommended);

        switch (controlKind) {
          case "cards":
            return (
              <div key={field.key} className={styles.field}>
                <div className={styles.fieldHeader}>
                  <span id={labelId} className={styles.label}>
                    {field.title}
                  </span>
                </div>
                <RadioGroup
                  aria-labelledby={labelId}
                  aria-describedby={field.description ? noteId : undefined}
                  data-testid={`ai-variant-${field.key}`}
                  value={selected.value}
                  disabled={disabled}
                  onValueChange={(next) => {
                    if (next) handleChange(field.key, next);
                  }}
                  className={cn(
                    styles.cardGrid,
                    field.options.length <= 2 && styles.cardGridCompact,
                  )}
                >
                  {field.options.map((option) => {
                    const isChecked = option.value === selected.value;
                    const hasOptionMeta = option.vram_gb != null || Boolean(option.tier);
                    return (
                      <Radio
                        key={option.value}
                        value={option.value}
                        disabled={disabled}
                        data-testid={`ai-variant-${field.key}-option-${option.value}`}
                        className={cn(styles.cardOption, isChecked && styles.cardOptionSelected)}
                      >
                        <div className={styles.cardTopRow}>
                          <span
                            aria-hidden="true"
                            className={cn(styles.radioDot, isChecked && styles.radioDotChecked)}
                          >
                            {isChecked && <span className={styles.radioDotInner} />}
                          </span>
                          <span className={styles.cardTitle}>{optionDisplayName(option)}</span>
                          {option.recommended && (
                            <span className={cn(styles.pill, styles.recommended)}>推荐</span>
                          )}
                        </div>
                        {hasOptionMeta && (
                          <div className={styles.metaRow}>
                            {option.vram_gb != null && (
                              <span className={styles.pill}>显存约 {option.vram_gb}GB</span>
                            )}
                            {option.tier && (
                              <span className={cn(styles.pill, tierClass(option.tier))}>
                                {tierLabel(option.tier)}
                              </span>
                            )}
                          </div>
                        )}
                        {option.note && <span className={styles.cardNote}>{option.note}</span>}
                      </Radio>
                    );
                  })}
                </RadioGroup>
                {field.description && (
                  <span id={noteId} className={styles.note}>
                    {field.description}
                  </span>
                )}
              </div>
            );

          case "pills":
            return (
              <div key={field.key} className={styles.field}>
                <div className={styles.fieldHeader}>
                  <span id={labelId} className={styles.label}>
                    {field.title}
                  </span>
                  {hasMeta && (
                    <div className={styles.metaRow}>
                      {selected.vram_gb != null && (
                        <span className={styles.pill}>显存约 {selected.vram_gb}GB</span>
                      )}
                      {selected.tier && (
                        <span className={cn(styles.pill, tierClass(selected.tier))}>
                          {tierLabel(selected.tier)}
                        </span>
                      )}
                      {selected.recommended && (
                        <span className={cn(styles.pill, styles.recommended)}>推荐</span>
                      )}
                    </div>
                  )}
                </div>
                <SegmentedControl
                  aria-labelledby={labelId}
                  aria-describedby={note ? noteId : undefined}
                  data-testid={`ai-variant-${field.key}`}
                  value={selected.value}
                  disabled={disabled}
                  onValueChange={(next) => {
                    if (next) handleChange(field.key, next);
                  }}
                >
                  {field.options.map((option) => (
                    <SegmentedControlItem
                      key={option.value}
                      value={option.value}
                      data-testid={`ai-variant-${field.key}-option-${option.value}`}
                    >
                      {optionDisplayName(option)}
                    </SegmentedControlItem>
                  ))}
                </SegmentedControl>
                {note && (
                  <span id={noteId} className={styles.note}>
                    {note}
                  </span>
                )}
              </div>
            );

          case "select":
            return (
              <div key={field.key} className={styles.field}>
                <div className={styles.fieldHeader}>
                  <label htmlFor={selectId} className={styles.label}>
                    {field.title}
                  </label>
                </div>
                <NativeSelect
                  id={selectId}
                  size="sm"
                  wrapperClassName={presentation === "cards" ? "w-full max-w-xs" : "w-full"}
                  data-testid={`ai-variant-${field.key}`}
                  value={selected.value}
                  disabled={disabled}
                  aria-describedby={note ? noteId : undefined}
                  onChange={(e) => handleChange(field.key, e.target.value)}
                >
                  {field.options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {optionDisplayName(option)}
                    </option>
                  ))}
                </NativeSelect>
                {hasMeta && (
                  <div className={styles.metaRow}>
                    {selected.vram_gb != null && (
                      <span className={styles.pill}>显存约 {selected.vram_gb}GB</span>
                    )}
                    {selected.tier && (
                      <span className={cn(styles.pill, tierClass(selected.tier))}>
                        {tierLabel(selected.tier)}
                      </span>
                    )}
                    {selected.recommended && (
                      <span className={cn(styles.pill, styles.recommended)}>推荐</span>
                    )}
                  </div>
                )}
                {note && (
                  <span id={noteId} className={styles.note}>
                    {note}
                  </span>
                )}
              </div>
            );

          default: {
            const _exhaustive: never = controlKind;
            return _exhaustive;
          }
        }
      })}
    </div>
  );
}
