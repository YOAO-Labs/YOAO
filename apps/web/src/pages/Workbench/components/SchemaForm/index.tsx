import { useId, useMemo, useState } from "react";

import { Switch } from "@/components/shadcn/ui/switch";
import { Textarea } from "@/components/shadcn/ui/textarea";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { InfoHint } from "@/components/ui/InfoHint";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { cn } from "@/lib/utils";

export const PARAM_UI_WIDGETS = ["slider", "segmented", "select", "switch"] as const;
export type ParamUiWidget = (typeof PARAM_UI_WIDGETS)[number];

export function parseParamUiWidget(raw: unknown): ParamUiWidget | undefined {
  switch (raw) {
    case "slider":
    case "segmented":
    case "select":
    case "switch":
      return raw;
    default:
      return undefined;
  }
}

export interface JsonSchemaField {
  type?: "number" | "integer" | "boolean" | "string" | "array" | "object";
  title?: string;
  description?: string;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  enum?: Array<string | number>;
  items?: unknown;
  minItems?: number;
  maxItems?: number;
  properties?: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
  "x-platform-role"?:
    | "confidence"
    | "iou"
    | "maxDet"
    | "textThreshold"
    | "simplifyTolerance"
    | "modelVariant";
  "x-ui-scope"?: unknown;
  "x-ui-placement"?: unknown;
  "x-ui-widget"?: unknown;
  readOnly?: boolean;
}

export interface JsonSchemaObject {
  type?: string;
  properties?: Record<string, unknown>;
  required?: string[];
}

function asField(v: unknown): JsonSchemaField {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as JsonSchemaField;
  return {};
}

export function toJsonSchemaObject(
  raw: Record<string, unknown> | null | undefined,
): JsonSchemaObject | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rawProps = raw.properties;
  const properties =
    rawProps && typeof rawProps === "object" && !Array.isArray(rawProps)
      ? (rawProps as Record<string, unknown>)
      : undefined;
  const rawRequired = raw.required;
  const required = Array.isArray(rawRequired)
    ? rawRequired.filter((item): item is string => typeof item === "string")
    : undefined;
  return {
    type: typeof raw.type === "string" ? raw.type : undefined,
    properties,
    required,
  };
}

export const VARIANT_FIELD_KEYS = ["sam_variant", "dino_variant", "model_variant"] as const;
const VARIANT_FIELD_SET = new Set<string>(VARIANT_FIELD_KEYS);

const PLATFORM_ROLE_LABELS: Record<NonNullable<JsonSchemaField["x-platform-role"]>, string> = {
  confidence: "置信度阈值",
  iou: "IoU 阈值",
  maxDet: "最大检出数",
  textThreshold: "文本阈值",
  simplifyTolerance: "轮廓简化容差",
  modelVariant: "模型变体",
};

export function isVariantField(key: string, field: JsonSchemaField = {}): boolean {
  return VARIANT_FIELD_SET.has(key) || field["x-platform-role"] === "modelVariant";
}

function fieldTitle(name: string, field: JsonSchemaField): string {
  const role = field["x-platform-role"];
  return (role ? PLATFORM_ROLE_LABELS[role] : undefined) ?? field.title ?? name;
}

export type SchemaFormColumns = 1 | 2 | "auto";
export type SchemaFormDescriptionMode = "inline" | "hint";

export interface SchemaFormProps {
  schema: JsonSchemaObject | undefined;
  value: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  disabled?: boolean;
  columns?: SchemaFormColumns;
  descriptionMode?: SchemaFormDescriptionMode;
}

function isNonEnumNumericField(field: JsonSchemaField): boolean {
  return (field.type === "number" || field.type === "integer") && !Array.isArray(field.enum);
}

function resolveEffectiveColumns(
  columns: SchemaFormColumns,
  entries: ReadonlyArray<[string, unknown]>,
): 1 | 2 | 3 {
  if (columns === 1) return 1;
  if (columns === 2) return 2;
  if (entries.length === 3 && entries.every(([, raw]) => isNonEnumNumericField(asField(raw)))) {
    return 3;
  }
  return 2;
}

export function hasSchemaProperties(schema: JsonSchemaObject | undefined): boolean {
  if (!schema?.properties) return false;
  return Object.entries(schema.properties).some(([key, raw]) => !isVariantField(key, asField(raw)));
}

export function missingRequiredFields(
  schema: JsonSchemaObject | undefined,
  value: Record<string, unknown>,
): string[] {
  if (!schema?.properties || !Array.isArray(schema.required) || schema.required.length === 0) {
    return [];
  }
  const missing: string[] = [];
  for (const key of schema.required) {
    const raw = schema.properties[key];
    if (!raw) continue;
    const field = asField(raw);
    if (isVariantField(key, field) || field.readOnly) continue;
    const current = value[key];
    if (current === undefined || current === null) {
      missing.push(key);
      continue;
    }
    if (field.type === "string" && String(current).trim() === "") {
      missing.push(key);
      continue;
    }
    if (
      (field.type === "integer" || field.type === "number") &&
      (typeof current !== "number" || Number.isNaN(current))
    ) {
      missing.push(key);
    }
  }
  return missing;
}

export function deriveDefaults(schema: JsonSchemaObject | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!schema?.properties) return out;
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
  for (const [key, raw] of Object.entries(schema.properties)) {
    const field = asField(raw);
    if (isVariantField(key, field)) continue;
    if (field.readOnly) continue;
    if (field.default !== undefined) {
      out[key] = field.default;
    } else if (field.type === "boolean" && requiredSet.has(key)) {
      out[key] = false;
    }
  }
  return out;
}

export function SchemaForm({
  schema,
  value,
  onChange,
  disabled = false,
  columns = 1,
  descriptionMode = "hint",
}: SchemaFormProps) {
  const entries = useMemo(
    () =>
      schema?.properties
        ? Object.entries(schema.properties).filter(
            ([key, raw]) => !isVariantField(key, asField(raw)),
          )
        : [],
    [schema],
  );
  const requiredSet = useMemo(
    () => new Set(Array.isArray(schema?.required) ? schema.required : []),
    [schema],
  );
  if (entries.length === 0) {
    return (
      <div
        data-testid="schema-form-empty"
        className="py-1.5 text-xs text-muted-foreground workbench:text-sm"
      >
        当前后端无可配置参数
      </div>
    );
  }
  const effectiveColumns = resolveEffectiveColumns(columns, entries);
  const setField = (key: string, next: unknown) => {
    if (next === undefined) {
      const rest = { ...value };
      delete rest[key];
      onChange(rest);
      return;
    }
    onChange({ ...value, [key]: next });
  };
  return (
    <div
      data-testid="schema-form"
      data-columns={effectiveColumns}
      className={cn(
        effectiveColumns === 3
          ? "grid grid-cols-1 items-start gap-x-4 gap-y-3 sm:grid-cols-2 xl:grid-cols-3"
          : effectiveColumns === 2
            ? "grid grid-cols-1 items-start gap-x-4 gap-y-3 sm:grid-cols-2"
            : "flex flex-col gap-3",
        "workbench:[overflow-wrap:anywhere]",
      )}
    >
      {entries.map(([key, raw]) => (
        <SchemaField
          key={key}
          name={key}
          field={asField(raw)}
          value={value[key]}
          required={requiredSet.has(key)}
          disabled={disabled}
          descriptionMode={descriptionMode}
          compactNumberInput={effectiveColumns === 3}
          onChange={(v) => setField(key, v)}
        />
      ))}
    </div>
  );
}

interface SchemaFieldProps {
  name: string;
  field: JsonSchemaField;
  value: unknown;
  required: boolean;
  disabled: boolean;
  descriptionMode: SchemaFormDescriptionMode;
  compactNumberInput: boolean;
  onChange: (next: unknown) => void;
}

const CONTROL_CLASS =
  "h-(--sc-ctrl-h-sm) appearance-none border border-input rounded-[var(--radius-sm)] bg-card text-foreground text-sm leading-none px-(--sc-ctrl-px-sm) workbench:min-w-0 workbench:text-sm";
const LABEL_CLASS = "text-xs font-medium leading-4 text-muted-foreground";

function SchemaField({
  name,
  field,
  value,
  required,
  disabled,
  descriptionMode,
  compactNumberInput,
  onChange,
}: SchemaFieldProps) {
  const baseId = useId();
  const inputId = `${baseId}-${name}`;
  const title = fieldTitle(name, field);
  const ro = disabled || field.readOnly === true;
  const widget = parseParamUiWidget(field["x-ui-widget"]);
  const useHintDesc = descriptionMode === "hint" && Boolean(field.description);
  const descId = !useHintDesc && field.description ? `${inputId}-desc` : undefined;
  const desc =
    !useHintDesc && field.description ? (
      <span
        id={descId}
        className="text-xs leading-relaxed text-muted-foreground workbench:leading-[var(--sc-leading-xs)]"
      >
        {field.description}
      </span>
    ) : null;
  const hint =
    useHintDesc && field.description ? (
      <InfoHint kind="help" label={`${title}说明`} content={field.description} className="size-5" />
    ) : null;

  if (field.type === "boolean") {
    const v = typeof value === "boolean" ? value : Boolean(field.default ?? false);
    if (widget === "switch") {
      return (
        <div data-testid={`schema-field-${name}`} className="flex flex-col gap-1">
          <div className="flex min-h-(--sc-ctrl-h-xs) items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1">
              <label
                htmlFor={inputId}
                className={cn(LABEL_CLASS, ro ? "cursor-not-allowed" : "cursor-pointer")}
              >
                {title}
              </label>
              {hint}
            </div>
            <Switch
              id={inputId}
              size="sm"
              checked={v}
              disabled={ro}
              aria-describedby={descId}
              onCheckedChange={(next) => onChange(next)}
            />
          </div>
          {desc}
        </div>
      );
    }
    return (
      <div data-testid={`schema-field-${name}`} className="flex flex-col gap-1">
        <div className="flex min-h-5 items-center gap-1">
          <label
            htmlFor={inputId}
            className={`flex items-center gap-1.5 cursor-pointer ${ro ? "cursor-not-allowed" : ""}`}
          >
            <input
              id={inputId}
              type="checkbox"
              checked={v}
              disabled={ro}
              aria-describedby={descId}
              onChange={(e) => onChange(e.target.checked)}
            />
            <span className={LABEL_CLASS}>{title}</span>
          </label>
          {hint}
        </div>
        {desc}
      </div>
    );
  }

  if (
    (field.type === "string" || field.type === "integer") &&
    Array.isArray(field.enum) &&
    field.enum.length > 0
  ) {
    const isInt = field.type === "integer";
    const resolved =
      value !== undefined && value !== null
        ? value
        : field.default !== undefined
          ? field.default
          : undefined;
    const stringValue = resolved === undefined ? "" : String(resolved);
    if (widget === "segmented") {
      return (
        <div data-testid={`schema-field-${name}`} className="flex min-w-0 flex-col gap-1.5">
          <div className="flex min-h-5 items-center gap-1">
            <span className={LABEL_CLASS}>{title}</span>
            {hint}
          </div>
          <SegmentedControl
            value={resolved === undefined ? null : stringValue}
            disabled={ro}
            aria-label={title}
            aria-describedby={descId}
            onValueChange={(next) => {
              if (next === null || next === "") return;
              onChange(isInt ? Number(next) : next);
            }}
          >
            {field.enum.map((opt) => (
              <SegmentedControlItem key={String(opt)} value={String(opt)}>
                {String(opt)}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
          {desc}
        </div>
      );
    }
    return (
      <div data-testid={`schema-field-${name}`} className="flex flex-col gap-1.5">
        <div className="flex min-h-5 items-center gap-1">
          <label htmlFor={inputId} className={LABEL_CLASS}>
            {title}
          </label>
          {hint}
        </div>
        <NativeSelect
          id={inputId}
          size="sm"
          wrapperClassName="w-full"
          value={stringValue}
          disabled={ro}
          required={required}
          aria-describedby={descId}
          onChange={(e) => {
            const raw = e.target.value;
            if (raw === "") {
              onChange(undefined);
              return;
            }
            onChange(isInt ? Number(raw) : raw);
          }}
          className="rounded-[var(--radius-sm)] workbench:text-sm"
        >
          {stringValue === "" && <option value="" disabled hidden />}
          {field.enum.map((opt) => (
            <option key={String(opt)} value={String(opt)}>
              {String(opt)}
            </option>
          ))}
        </NativeSelect>
        {desc}
      </div>
    );
  }

  if (field.type === "number" || field.type === "integer") {
    return (
      <NumericSchemaField
        name={name}
        inputId={inputId}
        descId={descId}
        title={title}
        desc={desc}
        hint={hint}
        compactNumberInput={compactNumberInput}
        field={field}
        widget={widget}
        value={value}
        required={required}
        disabled={ro}
        onChange={onChange}
      />
    );
  }

  if (field.type === "array" || field.type === "object") {
    return (
      <StructuredSchemaField
        key={field.type}
        name={name}
        field={field}
        kind={field.type}
        value={value}
        required={required}
        disabled={ro}
        inputId={inputId}
        descId={descId}
        title={title}
        desc={desc}
        hint={hint}
        onChange={onChange}
      />
    );
  }

  const v = typeof value === "string" ? value : String(field.default ?? "");
  return (
    <div data-testid={`schema-field-${name}`} className="flex flex-col gap-1.5">
      <div className="flex min-h-5 items-center gap-1">
        <label htmlFor={inputId} className={LABEL_CLASS}>
          {title}
        </label>
        {hint}
      </div>
      <input
        id={inputId}
        type="text"
        value={v}
        disabled={ro}
        required={required}
        aria-describedby={descId}
        onChange={(e) => onChange(e.target.value)}
        className={CONTROL_CLASS}
      />
      {desc}
    </div>
  );
}

function structuredValueError(
  field: JsonSchemaField,
  value: unknown,
  path = "$",
): string | undefined {
  switch (field.type) {
    case "array": {
      if (!Array.isArray(value)) return `${path} 必须是数组。`;
      if (field.minItems !== undefined && value.length < field.minItems) {
        return `${path} 至少需要 ${field.minItems} 项。`;
      }
      if (field.maxItems !== undefined && value.length > field.maxItems) {
        return `${path} 最多允许 ${field.maxItems} 项。`;
      }
      const itemSchema = asField(field.items);
      for (let i = 0; i < value.length; i++) {
        const error = structuredValueError(itemSchema, value[i], `${path}[${i}]`);
        if (error) return error;
      }
      return;
    }
    case "object": {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return `${path} 必须是对象。`;
      }
      for (const key of field.required ?? []) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) return `${path}.${key} 为必填项。`;
      }
      const record = value as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        const property =
          field.properties && Object.prototype.hasOwnProperty.call(field.properties, key)
            ? field.properties[key]
            : undefined;
        if (!property && field.additionalProperties === false) {
          return `${path}.${key} 不在允许的字段中。`;
        }
        const error = structuredValueError(asField(property), record[key], `${path}.${key}`);
        if (error) return error;
      }
      return;
    }
    case "string":
      if (typeof value !== "string") return `${path} 必须是字符串。`;
      return;
    case "boolean":
      if (typeof value !== "boolean") return `${path} 必须是布尔值。`;
      return;
    case "integer":
      if (!Number.isInteger(value)) return `${path} 必须是整数。`;
      return;
    case "number":
      if (!Number.isFinite(value)) return `${path} 必须是有限数字。`;
      return;
  }
}

interface SchemaFieldControlProps extends Omit<
  SchemaFieldProps,
  "compactNumberInput" | "descriptionMode"
> {
  inputId: string;
  descId: string | undefined;
  title: string;
  desc: React.ReactNode;
  hint: React.ReactNode;
}

function StructuredSchemaField({
  name,
  inputId,
  descId,
  title,
  desc,
  hint,
  field,
  kind,
  value,
  required,
  disabled,
  onChange,
}: SchemaFieldControlProps & { kind: "array" | "object" }) {
  const [draft, setDraft] = useState<{ text: string; value: unknown; error: string | undefined }>();
  const currentDraft = draft && Object.is(draft.value, value) ? draft : undefined;
  const currentValue = value === undefined && field.readOnly ? field.default : value;
  const text = currentDraft?.text ?? JSON.stringify(currentValue, null, 2) ?? "";
  const error = currentDraft
    ? currentDraft.error
    : currentValue === undefined
      ? undefined
      : structuredValueError(field, currentValue);
  const formatId = `${inputId}-format`;

  return (
    <div data-testid={`schema-field-${name}`} className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-h-5 items-center gap-1">
        <label htmlFor={inputId} className={LABEL_CLASS}>
          {title}
        </label>
        {hint}
      </div>
      <Textarea
        id={inputId}
        name={name}
        value={text}
        placeholder={kind === "array" ? "[]" : "{}"}
        spellCheck={false}
        disabled={disabled}
        required={required}
        aria-invalid={error ? true : undefined}
        aria-describedby={descId ? `${descId} ${formatId}` : formatId}
        ref={(input) => input?.setCustomValidity(error ?? "")}
        className="rounded-[var(--radius-sm)] font-mono"
        onChange={(event) => {
          const nextText = event.target.value;
          let nextValue: unknown;
          let nextError: string | undefined;
          if (nextText.trim()) {
            try {
              nextValue = JSON.parse(nextText);
            } catch {
              nextError = "请输入有效的 JSON。";
            }
            nextError ??= structuredValueError(field, nextValue);
          }
          if (nextError) nextValue = undefined;
          setDraft({ text: nextText, value: nextValue, error: nextError });
          if (!Object.is(nextValue, value)) onChange(nextValue);
        }}
      />
      <span
        id={formatId}
        className={cn("text-xs", error ? "text-status-danger" : "text-muted-foreground")}
      >
        {error ?? (kind === "array" ? "输入 JSON 数组。" : "输入 JSON 对象。")}
      </span>
      {desc}
    </div>
  );
}

function formatBoundedValue(value: number, isInt: boolean): string {
  if (isInt) return String(Math.round(value));
  return String(Number(value.toFixed(4)));
}

function clampNumericValue(value: number, min: number, max: number, isInt: boolean): number {
  const clamped = Math.min(max, Math.max(min, value));
  return isInt ? Math.round(clamped) : clamped;
}

interface NumericSchemaFieldProps extends SchemaFieldControlProps {
  compactNumberInput: boolean;
  widget: ParamUiWidget | undefined;
}

function NumericSchemaField({
  name,
  inputId,
  descId,
  title,
  desc,
  hint,
  compactNumberInput,
  field,
  widget,
  value,
  required,
  disabled,
  onChange,
}: NumericSchemaFieldProps) {
  const [draftText, setDraftText] = useState<string | null>(null);
  const isInt = field.type === "integer";
  const def = typeof field.default === "number" ? field.default : undefined;
  const v = typeof value === "number" ? value : def;
  const min = field.minimum;
  const max = field.maximum;
  const step = isInt ? 1 : max != null && min != null ? (max - min) / 100 : 0.01;
  const hasRange =
    min != null && max != null && (def !== undefined || (widget === "slider" && v !== undefined));

  const commitDraft = () => {
    if (draftText === null || min == null || max == null) {
      setDraftText(null);
      return;
    }
    const trimmed = draftText.trim();
    if (trimmed === "") {
      setDraftText(null);
      return;
    }
    const parsed = isInt ? parseInt(trimmed, 10) : parseFloat(trimmed);
    if (!Number.isFinite(parsed)) {
      setDraftText(null);
      return;
    }
    const next = clampNumericValue(parsed, min, max, isInt);
    setDraftText(null);
    onChange(next);
  };

  if (hasRange && v !== undefined && min != null && max != null) {
    const numberInputValue = draftText ?? formatBoundedValue(v, isInt);
    return (
      <div data-testid={`schema-field-${name}`} className="flex min-w-0 flex-col gap-1.5">
        <div className="flex min-h-5 items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1">
            <label htmlFor={inputId} className={LABEL_CLASS}>
              {title}
            </label>
            {hint}
          </div>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {min}–{max}
          </span>
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <input
            id={inputId}
            type="range"
            min={min}
            max={max}
            step={step}
            value={v}
            disabled={disabled}
            aria-describedby={descId}
            onChange={(e) => {
              setDraftText(null);
              onChange(isInt ? parseInt(e.target.value, 10) : parseFloat(e.target.value));
            }}
            className="min-h-6 min-w-0 flex-1 accent-primary"
          />
          <input
            type="number"
            aria-label={`${title}数值`}
            min={min}
            max={max}
            step={step}
            inputMode={isInt ? "numeric" : "decimal"}
            value={numberInputValue}
            disabled={disabled}
            aria-describedby={descId}
            onChange={(e) => {
              const raw = e.target.value;
              setDraftText(raw);
              if (raw.trim() === "") return;
              const parsed = isInt ? parseInt(raw, 10) : parseFloat(raw);
              if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
                onChange(isInt ? Math.round(parsed) : parsed);
              }
            }}
            onBlur={commitDraft}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitDraft();
              if (e.key === "Escape") setDraftText(null);
            }}
            className={cn(
              "h-(--sc-ctrl-h-sm) shrink-0 rounded-[var(--radius-sm)] border border-input bg-card px-2 text-right text-sm leading-none text-foreground tabular-nums workbench:w-16 workbench:px-1.5 workbench:text-sm",
              compactNumberInput ? "w-18" : "w-20",
            )}
          />
        </div>
        {desc}
      </div>
    );
  }

  return (
    <div data-testid={`schema-field-${name}`} className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-h-5 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1">
          <label htmlFor={inputId} className={LABEL_CLASS}>
            {title}
          </label>
          {hint}
        </div>
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {v === undefined ? "—" : isInt ? v : Number(v).toFixed(2)}
        </span>
      </div>
      <input
        id={inputId}
        type="number"
        min={min}
        max={max}
        step={step}
        value={draftText ?? v ?? ""}
        disabled={disabled}
        required={required}
        aria-describedby={descId}
        onChange={(e) => {
          const raw = e.target.value;
          if (raw === "") {
            setDraftText("");
            onChange(undefined);
            return;
          }
          const parsed = isInt ? parseInt(raw, 10) : parseFloat(raw);
          if (Number.isFinite(parsed)) {
            setDraftText(null);
            onChange(parsed);
            return;
          }
          setDraftText(raw);
        }}
        onBlur={() => setDraftText(null)}
        className={CONTROL_CLASS}
      />
      {desc}
    </div>
  );
}
