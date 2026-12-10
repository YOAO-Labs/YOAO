import { useId, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check, ChevronDown, Pencil, Plus, Trash2, X } from "lucide-react";
import type { AttributeField, AttributeFieldType } from "@/api/projects";
import { Button } from "@/components/shadcn/ui/button";
import { Input } from "@/components/shadcn/ui/input";
import { Switch as ShadcnSwitch } from "@/components/shadcn/ui/switch";
import { Badge } from "@/components/ui/Badge";
import { Modal } from "@/components/ui/Modal";
import { listStyles } from "@/components/ui/listStyles";
import { cn } from "@/lib/utils";
import { AttributeOptionsEditor } from "./AttributeOptionsEditor";
import type { ClassRow } from "./ClassEditor";
import { FORM_HINT_CLASS, FORM_LABEL_CLASS, SELECT_CONTROL_CLASS } from "./settingsPrimitives";

const FIELD_TYPES: ReadonlyArray<{ value: AttributeFieldType; label: string }> = [
  { value: "text", label: "文本" },
  { value: "number", label: "数字" },
  { value: "boolean", label: "开关" },
  { value: "select", label: "下拉单选" },
  { value: "multiselect", label: "下拉多选" },
  { value: "range", label: "区间滑杆" },
];

const FIELD_TYPE_LABEL = Object.fromEntries(FIELD_TYPES.map((t) => [t.value, t.label])) as Record<
  AttributeFieldType,
  string
>;

export function newAttributeField(): AttributeField {
  return { key: "", label: "", type: "text", required: false };
}

function summarizeRules(field: AttributeField): string[] {
  const parts: string[] = [];
  if (field.type === "select" || field.type === "multiselect") {
    const opts = field.options ?? [];
    if (opts.length === 0) {
      parts.push("未配置选项");
    } else {
      const preview = opts
        .slice(0, 3)
        .map((o) => o.label)
        .join("、");
      parts.push(`${opts.length} 个选项（${preview}${opts.length > 3 ? "…" : ""}）`);
    }
  }
  if (field.type === "number" || field.type === "range") {
    if (field.min != null || field.max != null) {
      parts.push(`范围 ${field.min ?? "不限"}–${field.max ?? "不限"}`);
    }
  }
  if (Array.isArray(field.applies_to) && field.applies_to.length > 0) {
    parts.push(`仅限 ${field.applies_to.join("、")}`);
  } else {
    parts.push("全部类别");
  }
  return parts;
}

interface Props {
  value: AttributeField[];
  onChange: (next: AttributeField[]) => void;
  classRows?: readonly ClassRow[];
  emptyHint?: string;
  onConfirmDelete?: (field: AttributeField) => boolean | Promise<boolean>;
  recommendedFields?: readonly AttributeField[];
}

export function AttributeSchemaEditor({
  value,
  onChange,
  classRows = [],
  emptyHint = "尚未配置任何属性",
  onConfirmDelete,
  recommendedFields = [],
}: Props) {
  const [modalMode, setModalMode] = useState<
    { kind: "create" } | { kind: "edit"; index: number } | null
  >(null);
  const returnFocusRef = useRef<HTMLButtonElement | null>(null);

  const moveField = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= value.length) return;
    const out = value.slice();
    [out[i], out[j]] = [out[j], out[i]];
    onChange(out);
  };

  const removeField = async (i: number) => {
    const field = value[i];
    if (!field) return;
    if (onConfirmDelete) {
      const ok = await onConfirmDelete(field);
      if (!ok) return;
    }
    onChange(value.filter((_, idx) => idx !== i));
  };

  return (
    <div className={listStyles.surface}>
      {value.length > 0 && (
        <div
          aria-hidden="true"
          className="hidden border-b border-border bg-muted/50 px-3 py-2 text-xs font-medium text-muted-foreground sm:grid sm:grid-cols-[2rem_minmax(0,1.2fr)_6rem_minmax(0,1.5fr)_auto] sm:items-center sm:gap-3"
        >
          <span className="text-end">#</span>
          <span>属性</span>
          <span>类型</span>
          <span>规则与适用范围</span>
          <span className="w-[148px] text-end">操作</span>
        </div>
      )}

      {value.length === 0 ? (
        <div className={listStyles.empty}>
          <p className="text-sm font-medium text-foreground">{emptyHint}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            为标注目标附加遮挡状态、朝向、识别文本等结构化字段，可新增或导入配置。
          </p>
        </div>
      ) : (
        <ul className="divide-y divide-border" aria-label="对象属性列表">
          {value.map((field, index) => {
            const displayName = field.label.trim() || field.key || "未命名属性";
            const rules = summarizeRules(field);
            return (
              <li
                key={`${field.key}-${index}`}
                className="flex flex-col gap-2 px-3 py-2.5 transition-colors hover:bg-muted/40 sm:grid sm:grid-cols-[2rem_minmax(0,1.2fr)_6rem_minmax(0,1.5fr)_auto] sm:items-center sm:gap-3"
              >
                <span className="hidden text-end text-xs text-muted-foreground tabular-nums sm:inline">
                  {index + 1}
                </span>

                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="w-4 shrink-0 text-xs text-muted-foreground tabular-nums sm:hidden">
                      {index + 1}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        returnFocusRef.current = e.currentTarget;
                        setModalMode({ kind: "edit", index });
                      }}
                      className="min-w-0 truncate rounded-sm text-start text-sm font-medium text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    >
                      {displayName}
                    </button>
                  </div>
                  <div
                    className={`ps-6 text-xs text-muted-foreground sm:ps-0${field.key ? " font-mono" : ""}`}
                  >
                    {field.key || "（未填标识）"}
                  </div>
                </div>

                <div className="ps-6 sm:ps-0">
                  <Badge variant="outline">{FIELD_TYPE_LABEL[field.type]}</Badge>
                </div>

                <div className="flex min-w-0 flex-wrap items-center gap-1.5 ps-6 text-xs text-muted-foreground sm:ps-0">
                  {field.required && <Badge variant="warning">必填</Badge>}
                  {field.type === "boolean" && field.style_occluded && (
                    <Badge variant="accent">遮挡样式</Badge>
                  )}
                  <span className="min-w-0 wrap-anywhere">{rules.join(" · ")}</span>
                </div>

                <div className="flex items-center justify-end gap-0.5 ps-6 sm:ps-0">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={`编辑属性 ${displayName}`}
                    onClick={(e) => {
                      returnFocusRef.current = e.currentTarget;
                      setModalMode({ kind: "edit", index });
                    }}
                    className="px-2 text-xs text-muted-foreground hover:text-foreground"
                  >
                    <Pencil aria-hidden="true" className="size-3.5" />
                    编辑
                  </Button>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`上移属性 ${displayName}`}
                    title="上移"
                    disabled={index === 0}
                    onClick={() => moveField(index, -1)}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <ArrowUp aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`下移属性 ${displayName}`}
                    title="下移"
                    disabled={index === value.length - 1}
                    onClick={() => moveField(index, 1)}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <ArrowDown aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`删除属性 ${displayName}`}
                    title="删除"
                    onClick={() => void removeField(index)}
                    className="text-muted-foreground hover:bg-status-danger-soft hover:text-status-danger"
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-3 py-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={(e) => {
            returnFocusRef.current = e.currentTarget;
            setModalMode({ kind: "create" });
          }}
        >
          <Plus aria-hidden="true" />
          新增属性
        </Button>

        {recommendedFields.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-muted-foreground">模型推荐：</span>
            {recommendedFields.map((rf) => (
              <Button
                key={rf.key}
                type="button"
                size="xs"
                variant="outline"
                onClick={() => onChange([...value, rf])}
                className="border-dashed"
              >
                <Plus aria-hidden="true" />
                <span>{rf.label || rf.key}</span>
                <span className="font-mono text-muted-foreground">{rf.key}</span>
              </Button>
            ))}
          </div>
        )}
      </div>

      {modalMode && (
        <AttributeEditModal
          mode={modalMode.kind}
          initialField={modalMode.kind === "edit" ? value[modalMode.index]! : newAttributeField()}
          otherFields={
            modalMode.kind === "edit" ? value.filter((_, idx) => idx !== modalMode.index) : value
          }
          classRows={classRows}
          returnFocusRef={returnFocusRef}
          onClose={() => setModalMode(null)}
          onSubmit={(nextField) => {
            if (modalMode.kind === "create") {
              onChange([...value, nextField]);
            } else {
              onChange(value.map((f, idx) => (idx === modalMode.index ? nextField : f)));
            }
            setModalMode(null);
          }}
        />
      )}
    </div>
  );
}

function AttributeEditModal({
  mode,
  initialField,
  otherFields,
  classRows,
  returnFocusRef,
  onClose,
  onSubmit,
}: {
  mode: "create" | "edit";
  initialField: AttributeField;
  otherFields: readonly AttributeField[];
  classRows: readonly ClassRow[];
  returnFocusRef: React.RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onSubmit: (next: AttributeField) => void;
}) {
  const idPrefix = useId();
  const labelRef = useRef<HTMLInputElement>(null);
  const keyRef = useRef<HTMLInputElement>(null);

  const [draft, setDraft] = useState<AttributeField>({
    ...initialField,
    options: initialField.options ? initialField.options.map((o) => ({ ...o })) : undefined,
    applies_to: Array.isArray(initialField.applies_to)
      ? [...initialField.applies_to]
      : initialField.applies_to,
  });
  const [manualApplies, setManualApplies] = useState(
    Array.isArray(initialField.applies_to) ? initialField.applies_to.join(", ") : "",
  );
  const [error, setError] = useState("");

  const patch = (changes: Partial<AttributeField>) => {
    setDraft((prev) => ({ ...prev, ...changes }));
    if (error) setError("");
  };

  const selectedClasses = Array.isArray(draft.applies_to) ? draft.applies_to : [];
  const knownNames = new Set(classRows.map((c) => c.name));
  const extraSelectedClasses = selectedClasses.filter((name) => !knownNames.has(name));

  const toggleAppliesTo = (className: string) => {
    const next = selectedClasses.includes(className)
      ? selectedClasses.filter((n) => n !== className)
      : [...selectedClasses, className];
    patch({ applies_to: next.length > 0 ? next : undefined });
  };

  const handleSave = () => {
    const appliesFromManual =
      classRows.length === 0
        ? manualApplies
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : selectedClasses;

    const cleaned: AttributeField = {
      ...draft,
      key: draft.key.trim(),
      label: draft.label.trim() || draft.key.trim(),
      style_occluded: draft.type === "boolean" ? draft.style_occluded : undefined,
      options:
        draft.type === "select" || draft.type === "multiselect" ? (draft.options ?? []) : undefined,
      min: draft.type === "number" || draft.type === "range" ? draft.min : undefined,
      max: draft.type === "number" || draft.type === "range" ? draft.max : undefined,
      applies_to: appliesFromManual.length > 0 ? appliesFromManual : undefined,
    };

    if (
      (cleaned.type === "number" || cleaned.type === "range") &&
      cleaned.min != null &&
      cleaned.max != null &&
      cleaned.min > cleaned.max
    ) {
      setError("最小值不能大于最大值，请调整数值范围。");
      return;
    }

    const validationError = validateAttributeFields([...otherFields, cleaned]);
    if (validationError) {
      setError(validationError);
      if (!cleaned.key) keyRef.current?.focus();
      return;
    }

    onSubmit(cleaned);
  };

  return (
    <Modal
      open
      width={600}
      onClose={onClose}
      title={
        mode === "create" ? "新增对象属性" : `编辑属性「${initialField.label || initialField.key}」`
      }
      initialFocusRef={labelRef}
      returnFocusRef={returnFocusRef}
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button type="button" size="sm" variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button type="button" size="sm" onClick={handleSave}>
            {mode === "create" ? "添加属性" : "保存属性"}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor={`${idPrefix}-label`} className={FORM_LABEL_CLASS}>
              显示名称
            </label>
            <Input
              ref={labelRef}
              id={`${idPrefix}-label`}
              value={draft.label}
              placeholder="例如：是否遮挡"
              onChange={(e) => patch({ label: e.target.value })}
            />
          </div>

          <div>
            <label htmlFor={`${idPrefix}-key`} className={FORM_LABEL_CLASS}>
              字段标识
            </label>
            <Input
              ref={keyRef}
              id={`${idPrefix}-key`}
              aria-describedby={`${idPrefix}-key-hint`}
              aria-invalid={error && !draft.key.trim() ? true : undefined}
              value={draft.key}
              placeholder="例如：occluded"
              onChange={(e) => patch({ key: e.target.value })}
              className="font-mono"
            />
            <p id={`${idPrefix}-key-hint`} className={FORM_HINT_CLASS}>
              导出数据与 API 使用的唯一键名，同一工具下不可重复。
            </p>
          </div>
        </div>

        <div>
          <label htmlFor={`${idPrefix}-type`} className={FORM_LABEL_CLASS}>
            字段类型
          </label>
          <div className="relative">
            <select
              id={`${idPrefix}-type`}
              value={draft.type}
              onChange={(e) => {
                const nextType = e.target.value as AttributeFieldType;
                patch({
                  type: nextType,
                  style_occluded: nextType === "boolean" ? draft.style_occluded : undefined,
                });
              }}
              className={cn(SELECT_CONTROL_CLASS, "cursor-pointer appearance-none pe-8")}
            >
              {FIELD_TYPES.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
            <ChevronDown
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-muted-foreground"
            />
          </div>
        </div>

        <div className="space-y-3 border-t border-border pt-4">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <label
                htmlFor={`${idPrefix}-required`}
                className="block cursor-pointer text-sm font-medium text-foreground"
              >
                必填属性
              </label>
              <p id={`${idPrefix}-required-hint`} className="mt-0.5 text-xs text-muted-foreground">
                开启后，提交审核前必须为每个适用对象填写此属性。
              </p>
            </div>
            <ShadcnSwitch
              id={`${idPrefix}-required`}
              aria-describedby={`${idPrefix}-required-hint`}
              checked={Boolean(draft.required)}
              onCheckedChange={(required) => patch({ required })}
            />
          </div>

          {draft.type === "boolean" && (
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <label
                  htmlFor={`${idPrefix}-occluded`}
                  className="block cursor-pointer text-sm font-medium text-foreground"
                >
                  画布遮挡样式
                </label>
                <p
                  id={`${idPrefix}-occluded-hint`}
                  className="mt-0.5 text-xs text-muted-foreground"
                >
                  当该属性为真时，标注画布中的目标框将渲染为虚线半透明样式。
                </p>
              </div>
              <ShadcnSwitch
                id={`${idPrefix}-occluded`}
                aria-describedby={`${idPrefix}-occluded-hint`}
                checked={Boolean(draft.style_occluded)}
                onCheckedChange={(style_occluded) => patch({ style_occluded })}
              />
            </div>
          )}
        </div>

        {(draft.type === "select" || draft.type === "multiselect") && (
          <div className="border-t border-border pt-4">
            <AttributeOptionsEditor
              value={draft.options ?? []}
              onChange={(options) => patch({ options })}
            />
          </div>
        )}

        {(draft.type === "number" || draft.type === "range") && (
          <div className="grid grid-cols-1 gap-4 border-t border-border pt-4 sm:grid-cols-2">
            <div>
              <label htmlFor={`${idPrefix}-min`} className={FORM_LABEL_CLASS}>
                最小值
              </label>
              <Input
                id={`${idPrefix}-min`}
                type="number"
                value={draft.min ?? ""}
                placeholder="不限"
                onChange={(e) =>
                  patch({ min: e.target.value === "" ? undefined : Number(e.target.value) })
                }
                className="tabular-nums"
              />
            </div>
            <div>
              <label htmlFor={`${idPrefix}-max`} className={FORM_LABEL_CLASS}>
                最大值
              </label>
              <Input
                id={`${idPrefix}-max`}
                type="number"
                value={draft.max ?? ""}
                placeholder="不限"
                onChange={(e) =>
                  patch({ max: e.target.value === "" ? undefined : Number(e.target.value) })
                }
                className="tabular-nums"
              />
            </div>
          </div>
        )}

        <div className="border-t border-border pt-4">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label
              htmlFor={classRows.length === 0 ? `${idPrefix}-applies` : undefined}
              className="text-xs font-medium text-muted-foreground"
            >
              适用类别
            </label>
            {classRows.length > 0 && selectedClasses.length > 0 && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => patch({ applies_to: undefined })}
              >
                恢复全部类别
              </Button>
            )}
          </div>
          {classRows.length > 0 || extraSelectedClasses.length > 0 ? (
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="适用类别选择">
              {classRows.map((c) => {
                const active = selectedClasses.includes(c.name);
                return (
                  <button
                    key={c.name}
                    type="button"
                    aria-pressed={active}
                    onClick={() => toggleAppliesTo(c.name)}
                    className={cn(
                      "inline-flex h-(--sc-ctrl-h-xs) items-center gap-1.5 rounded-md border px-2 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
                      active
                        ? "border-foreground bg-selected font-medium text-foreground"
                        : "border-border bg-card text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                    )}
                  >
                    <svg aria-hidden="true" className="size-2.5 shrink-0" viewBox="0 0 10 10">
                      <circle cx="5" cy="5" r="5" fill={c.color} />
                    </svg>
                    <span>{c.name}</span>
                    {active && <Check aria-hidden="true" className="size-3" />}
                  </button>
                );
              })}
              {extraSelectedClasses.map((name) => (
                <button
                  key={name}
                  type="button"
                  aria-pressed
                  onClick={() => toggleAppliesTo(name)}
                  className="inline-flex h-(--sc-ctrl-h-xs) items-center gap-1 rounded-md border border-foreground bg-selected px-2 text-xs font-medium text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                >
                  <span>{name}</span>
                  <X aria-hidden="true" className="size-3" />
                </button>
              ))}
            </div>
          ) : (
            <Input
              id={`${idPrefix}-applies`}
              value={manualApplies}
              onChange={(e) => setManualApplies(e.target.value)}
              placeholder="留空表示全部类别；多个请用逗号分隔，如 car, truck"
            />
          )}
          <p className={FORM_HINT_CLASS}>
            未选中任何类别时默认对全部类别生效；勾选后仅在对应类别的对象上显示。
          </p>
        </div>

        {error && (
          <p role="alert" className="text-xs text-status-danger">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

export function validateAttributeFields(fields: AttributeField[]): string | null {
  const seen = new Set<string>();
  for (const f of fields) {
    if (!f.key.trim()) return "属性字段标识不能为空";
    if (seen.has(f.key)) return `属性字段标识重复：${f.key}`;
    seen.add(f.key);
    if (f.type === "select" || f.type === "multiselect") {
      const opts = f.options ?? [];
      if (opts.length === 0) return `${f.label || f.key} 需要至少 1 个选项`;
      const seenValues = new Set<string>();
      for (const o of opts) {
        if (!o.value.trim()) return `${f.label || f.key}：选项值不能为空`;
        if (seenValues.has(o.value)) return `${f.label || f.key}：选项值重复 ${o.value}`;
        seenValues.add(o.value);
      }
    }
    if (f.style_occluded && f.type !== "boolean") {
      return `${f.label || f.key}：遮挡样式仅支持开关（boolean）字段`;
    }
  }
  return null;
}
