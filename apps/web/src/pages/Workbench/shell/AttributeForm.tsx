import { Badge } from "@/components/ui/Badge";
import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState } from "react";
import type { AttributeField, AttributeSchema } from "@/api/projects";
import type { AttributesMeta, AttributeMetaEntry } from "@/types";
import { WorkbenchSwitch } from "../components/WorkbenchSwitch";
import type { DirtyTracker } from "../state/useDirtyTracker";

const LazyAttributeDescriptionPopover = lazy(() => import("./AttributeDescriptionPopover"));

const INPUT_CLASS =
  "appearance-none rounded-[3px] border border-border bg-card px-1.5 py-1 text-sm text-foreground";
const COMPACT_INPUT_CLASS =
  "h-(--sc-ctrl-h-xs) min-w-0 w-full appearance-none rounded-sm border border-border bg-card px-1.5 py-0 text-xs leading-none text-foreground focus-visible:outline-2 focus-visible:outline-ring";

export interface AttributeFormProps {
  schema: AttributeSchema | undefined;
  className: string;
  attributes: Record<string, unknown> | undefined;
  onChange: (next: Record<string, unknown>) => void;
  readOnly?: boolean;
  immediate?: boolean;
  batchCount?: number;
  context?: "image" | "video";
  dirtyTracker?: DirtyTracker;
  annotationId?: string;
  hideHeading?: boolean;
  compact?: boolean;
  attributesMeta?: AttributesMeta | null;
  shortcutRegion?: boolean;
}

function aiChipTitle(entry: AttributeMetaEntry | undefined): string {
  const ref = entry?.model_ref;
  const parts: string[] = [];
  if (ref?.model_id) parts.push(`模型 ${ref.model_id}`);
  if (ref?.backend_id) parts.push(`后端 ${ref.backend_id}`);
  return parts.length > 0 ? `AI 填充 · ${parts.join(" · ")}` : "AI 填充";
}

function isVisible(
  field: AttributeField,
  className: string,
  values: Record<string, unknown>,
): boolean {
  const applies = field.applies_to ?? "*";
  if (applies !== "*") {
    if (!Array.isArray(applies) || !applies.includes(className)) return false;
  }
  if (field.visible_if) {
    const cur = values[field.visible_if.key];
    if (cur !== field.visible_if.equals) return false;
  }
  return true;
}

export function getMissingRequired(
  schema: AttributeSchema | undefined,
  className: string,
  attributes: Record<string, unknown> | undefined,
): string[] {
  if (!schema) return [];
  const values = attributes ?? {};
  const missing: string[] = [];
  for (const f of schema.fields ?? []) {
    if (!f.required) continue;
    if (!isVisible(f, className, values)) continue;
    const v = values[f.key];
    const empty = v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
    if (empty) missing.push(f.key);
  }
  return missing;
}

function cn(...xs: Array<string | false | null | undefined>): string {
  return xs.filter(Boolean).join(" ");
}

export function AttributeForm({
  schema,
  className,
  attributes,
  onChange,
  readOnly,
  immediate = false,
  context = "image",
  dirtyTracker,
  annotationId,
  batchCount,
  hideHeading,
  compact = false,
  attributesMeta,
  shortcutRegion = false,
}: AttributeFormProps) {
  const id = useId();
  const [draft, setDraft] = useState<Record<string, unknown>>(attributes ?? {});
  const [regionActive, setRegionActive] = useState(false);
  const regionRef = useRef<HTMLDivElement>(null);
  const lastFromUpstream = useRef<Record<string, unknown>>(attributes ?? {});
  const draftRef = useRef(draft);
  const immediateRef = useRef(immediate);
  immediateRef.current = immediate;
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    const next = attributes ?? {};
    if (JSON.stringify(next) !== JSON.stringify(lastFromUpstream.current)) {
      lastFromUpstream.current = next;
      draftRef.current = next;
      setDraft(next);
    }
  }, [attributes]);

  const debounceRef = useRef<number | null>(null);
  const useDirty = !immediate && !!(dirtyTracker && annotationId);

  useEffect(() => {
    if (immediate && debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
  }, [immediate]);

  const scheduleCommit = (next: Record<string, unknown>) => {
    draftRef.current = next;
    setDraft(next);
    if (immediate) {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
      onChange(next);
      return;
    }
    if (useDirty) {
      dirtyTracker!.markDirty(annotationId!, "attributes");
      return;
    }
    if (debounceRef.current) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      onChange(next);
      debounceRef.current = null;
    }, 400) as unknown as number;
  };

  const handleFormBlur = (e: React.FocusEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    if (useDirty) {
      dirtyTracker!.flush(annotationId!, () => {
        onChange(draftRef.current);
      });
      return;
    }
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
      if (!immediateRef.current) onChangeRef.current(draftRef.current);
    }
  };

  useEffect(
    () => () => {
      if (debounceRef.current) {
        window.clearTimeout(debounceRef.current);
        debounceRef.current = null;
        if (!immediateRef.current) onChangeRef.current(draftRef.current);
      }
    },
    [],
  );

  const visible = useMemo(
    () => (schema?.fields ?? []).filter((f) => isVisible(f, className, draft)),
    [schema, className, draft],
  );

  if (!schema || visible.length === 0) return null;

  const missing = getMissingRequired(schema, className, draft);

  const hotkeyBadgeTitle = (hotkey: string) =>
    shortcutRegion
      ? `聚焦「属性快捷键」区域后按 ${hotkey} 切换该属性`
      : `属性快捷键 ${hotkey}：在图片选中卡聚焦「属性快捷键」区域后生效`;

  const fieldsList = visible.map((f) => {
    const v = draft[f.key];
    const isMissing = f.required && missing.includes(f.key);
    const switchId = f.type === "boolean" ? `${id}-${f.key}` : undefined;
    const setValue = (newV: unknown) => scheduleCommit({ ...draft, [f.key]: newV });
    const inputClass = compact
      ? cn(COMPACT_INPUT_CLASS, isMissing && "border-status-danger")
      : INPUT_CLASS;
    return (
      <label
        key={f.key}
        htmlFor={switchId}
        className={cn(
          compact
            ? cn(
                "min-w-0",
                f.type === "boolean"
                  ? "flex h-(--sc-ctrl-h-xs) items-center justify-between gap-2"
                  : f.type === "multiselect"
                    ? "flex flex-col gap-0.5"
                    : "grid grid-cols-[minmax(0,68px)_minmax(0,1fr)] items-center gap-1.5",
              )
            : cn(
                "flex flex-col gap-1 rounded border border-transparent px-1.5 py-1",
                f.type === "boolean" && "flex-row items-center justify-between gap-2",
                isMissing && "border-rose-400/60 bg-status-danger-soft",
              ),
        )}
      >
        <span
          className={cn(
            "inline-flex min-w-0 items-center gap-1",
            compact
              ? cn("truncate text-xs", isMissing ? "text-status-danger" : "text-muted-foreground")
              : "flex-wrap gap-1.5 text-sm text-foreground",
          )}
          title={f.label}
        >
          <span className={compact ? "truncate" : "[overflow-wrap:anywhere]"}>{f.label}</span>
          {f.required && <span className={cn("text-status-danger", !compact && "ml-1")}>*</span>}
          {!compact && attributesMeta?.[f.key]?.origin === "ai" && (
            <Badge
              variant="ai"
              title={aiChipTitle(attributesMeta[f.key])}
              data-testid={`attr-ai-origin-${f.key}`}
            >
              ✦ AI
            </Badge>
          )}
          {compact && attributesMeta?.[f.key]?.origin === "ai" && (
            <span
              className="shrink-0 text-xs text-status-info"
              title={aiChipTitle(attributesMeta[f.key])}
              data-testid={`attr-ai-origin-${f.key}`}
            >
              ✦
            </span>
          )}
          {context === "video" && f.mutable === true && (
            <Badge
              variant="warning"
              title="逐 keyframe 可变（mutable）"
              data-testid={`attr-mutable-badge-${f.key}`}
            >
              逐帧
            </Badge>
          )}
          {f.description && <DescriptionPopover description={f.description} />}
          {f.hotkey && (f.type === "boolean" || f.type === "select") && (
            <span
              className="inline-flex items-center rounded-[3px] border border-b-2 border-strong bg-secondary px-1.5 py-0.5 font-mono text-xs leading-none font-semibold text-foreground"
              title={hotkeyBadgeTitle(f.hotkey)}
            >
              ⌨ {f.hotkey}
            </span>
          )}
        </span>
        {f.type === "text" && (
          <input
            type="text"
            value={(v as string) ?? ""}
            disabled={readOnly}
            onChange={(e) => setValue(e.target.value)}
            data-attribute-key={f.key}
            className={inputClass}
          />
        )}
        {f.type === "number" && (
          <input
            type="number"
            value={(v as number | string | undefined) ?? ""}
            min={f.min ?? undefined}
            max={f.max ?? undefined}
            disabled={readOnly}
            onChange={(e) => {
              const n = e.target.value === "" ? undefined : Number(e.target.value);
              setValue(n);
            }}
            data-attribute-key={f.key}
            className={inputClass}
          />
        )}
        {f.type === "boolean" && (
          <WorkbenchSwitch
            id={switchId}
            aria-label={f.label}
            checked={!!v}
            disabled={readOnly}
            onCheckedChange={setValue}
            data-attribute-key={f.key}
          />
        )}
        {f.type === "select" && (
          <select
            value={(v as string) ?? ""}
            disabled={readOnly}
            onChange={(e) => setValue(e.target.value || undefined)}
            data-attribute-key={f.key}
            className={`${inputClass} cursor-pointer`}
          >
            <option value="">—</option>
            {f.options?.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        )}
        {f.type === "multiselect" && (
          <select
            multiple
            value={Array.isArray(v) ? (v as string[]) : []}
            disabled={readOnly}
            onChange={(e) => {
              const arr = Array.from(e.target.selectedOptions).map((o) => o.value);
              setValue(arr);
            }}
            data-attribute-key={f.key}
            className={cn(inputClass, "h-16 py-1")}
          >
            {f.options?.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        )}
        {f.type === "range" && (
          <div className="flex min-w-0 items-center gap-1.5">
            <input
              type="range"
              min={f.min ?? 0}
              max={f.max ?? 100}
              value={typeof v === "number" ? v : (f.min ?? 0)}
              disabled={readOnly}
              onChange={(e) => setValue(Number(e.target.value))}
              data-attribute-key={f.key}
              className="min-w-0 flex-1 accent-primary"
            />
            <span className="min-w-[2.5ch] text-right text-xs tabular-nums text-muted-foreground">
              {typeof v === "number" ? v : (f.min ?? 0)}
            </span>
          </div>
        )}
      </label>
    );
  });

  return (
    <div
      className={
        compact
          ? "flex flex-col gap-1"
          : "flex flex-col gap-1.5 border-t border-border px-3 pb-2.5 pt-2"
      }
      onBlur={handleFormBlur}
    >
      {batchCount && batchCount > 1 && (
        <div
          className={
            compact
              ? "text-xs text-status-caution"
              : "rounded border border-amber-500 bg-status-caution-soft px-2.5 py-1.5 text-sm text-status-caution"
          }
          data-testid="attribute-form-batch-banner"
          role="status"
        >
          {compact ? (
            <>修改将应用到已选 {batchCount} 个标注</>
          ) : (
            <>
              <b>{batchCount}</b> 个标注被选中, 修改将应用到全部
            </>
          )}
        </div>
      )}
      {!hideHeading && (
        <div className="text-sm font-semibold uppercase tracking-[0.4px] text-muted-foreground">
          属性{" "}
          {missing.length > 0 && (
            <span className="text-status-danger">· {missing.length} 项必填未填</span>
          )}
        </div>
      )}
      {shortcutRegion ? (
        <div className="flex flex-col gap-1">
          <button
            type="button"
            data-testid="attribute-shortcut-region-heading"
            onClick={() => regionRef.current?.focus()}
            className="w-fit appearance-none rounded-sm bg-transparent p-0 text-sm font-semibold uppercase tracking-[0.4px] text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            title="点击启用属性快捷键；焦点离开区域自动停用"
          >
            属性快捷键
          </button>
          <div
            ref={regionRef}
            tabIndex={0}
            data-attribute-shortcut-region=""
            data-region-active={regionActive || undefined}
            data-testid="attribute-shortcut-region"
            role="group"
            aria-label="属性快捷键区域"
            onFocus={(e) => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
              setRegionActive(true);
            }}
            onBlur={(e) => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
              setRegionActive(false);
            }}
            className={cn(
              "flex flex-col gap-0.5 rounded-md border px-1 py-0.5 outline-none transition-none",
              regionActive
                ? "border-strong shadow-[inset_2px_0_0_var(--sc-foreground)]"
                : "border-dashed border-border",
            )}
          >
            {fieldsList}
            <span
              className="px-1 pb-0.5 text-xs"
              role="status"
              data-testid="attribute-shortcut-region-hint"
            >
              {regionActive ? (
                <span className="text-foreground">属性快捷键已启用 · 数字键切换属性，Esc 退出</span>
              ) : (
                <span className="text-muted-foreground">
                  点击此区域启用后，数字键切换属性；画布数字键仍切换类别
                </span>
              )}
            </span>
          </div>
        </div>
      ) : (
        fieldsList
      )}
    </div>
  );
}

function DescriptionPopover({ description }: { description: string }) {
  const [engaged, setEngaged] = useState(false);

  const fallbackButton = (
    <button
      type="button"
      onMouseEnter={() => setEngaged(true)}
      onClick={(e) => {
        e.stopPropagation();
        setEngaged(true);
      }}
      aria-label={`查看说明：${description.slice(0, 50)}`}
      className="inline-flex size-5 shrink-0 cursor-help appearance-none items-center justify-center rounded-full border border-border bg-muted p-0 text-sm font-semibold text-muted-foreground"
    >
      i
    </button>
  );

  if (!engaged) {
    return <span className="relative inline-flex">{fallbackButton}</span>;
  }

  return (
    <Suspense fallback={<span className="relative inline-flex">{fallbackButton}</span>}>
      <LazyAttributeDescriptionPopover description={description} initialOpen />
    </Suspense>
  );
}
