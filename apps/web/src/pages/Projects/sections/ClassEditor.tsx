import { useId, useRef, useState } from "react";
import { ArrowDown, ArrowUp, ChevronDown, Link2, Pencil, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/shadcn/ui/button";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Modal } from "@/components/ui/Modal";
import { Switch } from "@/components/ui/Switch";
import { listStyles } from "@/components/ui/listStyles";
import type { ToolUnitId } from "@/constants/toolUnits";
import { cn } from "@/lib/utils";
import { classColorForCanvas } from "@/pages/Workbench/stage/colors";
import { ClassInheritancePicker, type ClassLinkTargetGroup } from "./ClassInheritancePicker";
import { ClassRowViewport } from "./ClassRowViewport";
import type { ClassRefLite } from "./resolveClassVisual";
import { FORM_HINT_CLASS, FORM_LABEL_CLASS } from "./settingsPrimitives";

export interface ClassRow {
  name: string;
  color: string;
  alias?: string;
  aliasTo?: ClassRefLite | null;
}

export interface ClassRowEditPayload {
  name: string;
  color: string;
  alias?: string;
  aliasTo?: ClassRefLite | null;
  syncAllUnits: boolean;
}

export interface ClassEditTargetUnitOption {
  unitId: ToolUnitId;
  label: string;
  existingNames: readonly string[];
  linkTargets?: readonly ClassLinkTargetGroup[];
}

export interface ClassEditModalProps {
  mode: "create" | "edit";
  row: ClassRow;
  existingNames: readonly string[];
  allowRename?: boolean;
  isPersisted?: boolean;
  sharedUnitLabels?: readonly string[];
  linkTargets?: readonly ClassLinkTargetGroup[];
  resolveLinked?: (ref: ClassRefLite) => { color?: string; alias?: string };
  canLink?: boolean;
  persistImmediately?: boolean;
  targetUnits?: readonly ClassEditTargetUnitOption[];
  defaultTargetUnitId?: ToolUnitId;
  backdropBlur?: boolean;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onSubmit: (payload: ClassRowEditPayload, targetUnitId?: ToolUnitId) => Promise<boolean>;
}

const ALIAS_PATTERN = /^[a-zA-Z0-9 ,_-]*$/;

function normalizeAlias(raw: string): string {
  let s = raw.toLowerCase().trim();
  if (!s) return s;
  s = s.replace(/\s*,[\s,]*/g, ",");
  s = s.replace(/\s+/g, " ");
  s = s.replace(/^,+|,+$/g, "").trim();
  return s;
}

interface Props {
  className?: string;
  value: ClassRow[];
  onChange: (next: ClassRow[]) => void;
  max?: number;
  emptyHint?: string;
  onRename?: (oldName: string, newName: string) => void;
  onSaveRow?: (index: number, payload: ClassRowEditPayload) => Promise<boolean>;
  persistedNames?: ReadonlySet<string>;
  renaming?: boolean;
  onConfirmDelete?: (row: ClassRow) => boolean | Promise<boolean>;
  linkTargets?: readonly ClassLinkTargetGroup[];
  resolveLinked?: (ref: ClassRefLite) => { color?: string; alias?: string };
  onLink?: (rowName: string, ref: ClassRefLite | null) => void;
}

export function ClassEditor({
  className,
  value,
  onChange,
  max = 0,
  emptyHint = "尚未配置任何类别",
  onRename,
  onSaveRow,
  persistedNames,
  renaming = false,
  onConfirmDelete,
  linkTargets,
  resolveLinked,
  onLink,
}: Props) {
  const [modalMode, setModalMode] = useState<
    { kind: "create" } | { kind: "edit"; index: number } | null
  >(null);
  const [linkRowName, setLinkRowName] = useState<string | null>(null);
  const linkTriggerRef = useRef<HTMLButtonElement>(null);
  const editTriggerRef = useRef<HTMLButtonElement>(null);

  const linkRow = linkRowName === null ? undefined : value.find((row) => row.name === linkRowName);
  const editingRow = modalMode?.kind === "edit" ? value[modalMode.index] : undefined;
  const reachedMax = max > 0 && value.length >= max;

  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= value.length) return;
    const out = value.slice();
    [out[i], out[j]] = [out[j], out[i]];
    onChange(out);
  };

  const setColor = (i: number, color: string) =>
    onChange(value.map((r, idx) => (idx === i ? { ...r, color } : r)));

  const remove = async (i: number) => {
    const row = value[i];
    if (!row) return;
    if (onConfirmDelete) {
      const ok = await onConfirmDelete(row);
      if (!ok) return;
    }
    onChange(value.filter((_, idx) => idx !== i));
  };

  const handleSaveRow = async (index: number, payload: ClassRowEditPayload): Promise<boolean> => {
    if (onSaveRow) {
      return onSaveRow(index, payload);
    }
    const row = value[index];
    if (!row) return false;
    const nameChanged = payload.name !== row.name;
    if (nameChanged && onRename) {
      onRename(row.name, payload.name);
      return true;
    }
    onChange(
      value.map((r, idx) =>
        idx === index
          ? {
              ...r,
              name: payload.name,
              color: payload.color,
              alias: payload.alias,
              aliasTo: payload.aliasTo,
            }
          : r,
      ),
    );
    return true;
  };

  const handleCreateRow = async (payload: ClassRowEditPayload): Promise<boolean> => {
    if (reachedMax) return false;
    onChange([
      ...value,
      {
        name: payload.name,
        color: payload.color,
        ...(payload.alias ? { alias: payload.alias } : {}),
        ...(payload.aliasTo ? { aliasTo: payload.aliasTo } : {}),
      },
    ]);
    return true;
  };

  return (
    <div className={cn("@container min-w-0", listStyles.surface, className)}>
      {value.length > 0 && (
        <div
          aria-hidden="true"
          className="hidden border-b border-border bg-muted/50 px-3 py-2 text-xs font-medium text-muted-foreground sm:grid sm:grid-cols-[2rem_minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-center sm:gap-3"
        >
          <span className="text-end">#</span>
          <span>类别</span>
          <span>英文别名</span>
          <span>继承来源</span>
          <span className="w-[148px] text-end">操作</span>
        </div>
      )}

      {value.length === 0 ? (
        <div className={listStyles.empty}>
          <p className="text-sm font-medium text-foreground">{emptyHint}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            点击下方「新增类别」配置名称、颜色与英文别名。
          </p>
        </div>
      ) : (
        <ClassRowViewport rows={value} pinnedName={linkRowName ?? undefined}>
          {(r, i) => {
            const source = r.aliasTo ?? null;
            const linked = Boolean(source);
            const linkedVisual = source ? resolveLinked?.(source) : undefined;
            const color = linked ? (linkedVisual?.color ?? classColorForCanvas(r.name)) : r.color;
            const displayAlias = linked ? (linkedVisual?.alias ?? "") : (r.alias ?? "");
            const sourceLabel = source
              ? `${linkTargets?.find((group) => group.unitId === source.tool_unit_id)?.unitLabel ?? source.tool_unit_id} / ${source.class_name}`
              : "不继承";

            return (
              <div className="flex flex-col gap-2 border-b border-border px-3 py-2.5 transition-colors last:border-b-0 hover:bg-muted/40 sm:grid sm:grid-cols-[2rem_minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-center sm:gap-3">
                <span className="hidden text-end text-xs text-muted-foreground tabular-nums sm:inline">
                  {i + 1}
                </span>

                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="w-4 shrink-0 text-xs text-muted-foreground tabular-nums sm:hidden">
                    {i + 1}
                  </span>
                  {linked ? (
                    <span
                      className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm border border-strong"
                      title={`继承颜色：${color}`}
                    >
                      <svg
                        role="img"
                        aria-label={`继承颜色 ${color}`}
                        className="size-full rounded-[3px]"
                        viewBox="0 0 16 16"
                      >
                        <rect width="16" height="16" fill={color} />
                      </svg>
                    </span>
                  ) : (
                    <label
                      className="relative inline-flex size-5 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-sm border border-strong focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-ring"
                      title={`修改「${r.name}」颜色`}
                    >
                      <svg
                        aria-hidden="true"
                        className="pointer-events-none size-full"
                        viewBox="0 0 16 16"
                      >
                        <rect width="16" height="16" fill={color} />
                      </svg>
                      <input
                        type="color"
                        aria-label={`颜色：${r.name}`}
                        value={r.color}
                        onChange={(e) => setColor(i, e.target.value)}
                        className="absolute inset-0 size-full cursor-pointer opacity-0"
                      />
                    </label>
                  )}

                  <button
                    type="button"
                    disabled={renaming}
                    onClick={(e) => {
                      editTriggerRef.current = e.currentTarget;
                      setModalMode({ kind: "edit", index: i });
                    }}
                    className="min-w-0 truncate rounded-sm text-start text-sm font-medium text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  >
                    {r.name}
                  </button>
                </div>

                <div className="min-w-0 ps-6.5 sm:ps-0">
                  {displayAlias ? (
                    <span
                      className={cn(
                        "block truncate font-mono text-xs",
                        linked ? "text-muted-foreground" : "text-foreground",
                      )}
                      title={displayAlias}
                    >
                      {displayAlias}
                    </span>
                  ) : (
                    <span className="text-xs text-muted-foreground">未设置别名</span>
                  )}
                </div>

                <div className="min-w-0 ps-6.5 sm:ps-0">
                  {onLink && linkTargets && (linked || linkTargets.length > 0) ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      aria-haspopup="dialog"
                      aria-label={`继承来源：${r.name}，${sourceLabel}`}
                      onClick={(event) => {
                        linkTriggerRef.current = event.currentTarget;
                        setLinkRowName(r.name);
                      }}
                      className={cn(
                        "max-w-full justify-start px-1.5 font-normal",
                        linked ? "text-foreground" : "text-muted-foreground",
                      )}
                    >
                      {linked && <Link2 aria-hidden="true" className="size-3 shrink-0" />}
                      <span className="truncate">{sourceLabel}</span>
                      <ChevronDown aria-hidden="true" className="size-3 shrink-0 opacity-70" />
                    </Button>
                  ) : (
                    <span className="text-xs text-muted-foreground">不继承</span>
                  )}
                </div>

                <div className="flex items-center justify-end gap-0.5 ps-6.5 sm:ps-0">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={renaming}
                    aria-label={`编辑类别 ${r.name}`}
                    onClick={(e) => {
                      editTriggerRef.current = e.currentTarget;
                      setModalMode({ kind: "edit", index: i });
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
                    aria-label={`上移 ${r.name}`}
                    title="上移"
                    disabled={i === 0}
                    onClick={() => move(i, -1)}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <ArrowUp aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`下移 ${r.name}`}
                    title="下移"
                    disabled={i === value.length - 1}
                    onClick={() => move(i, 1)}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <ArrowDown aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`删除 ${r.name}`}
                    title="删除"
                    onClick={() => void remove(i)}
                    className="text-muted-foreground hover:bg-status-danger-soft hover:text-status-danger"
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                </div>
              </div>
            );
          }}
        </ClassRowViewport>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-3 py-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={reachedMax}
          onClick={(e) => {
            editTriggerRef.current = e.currentTarget;
            setModalMode({ kind: "create" });
          }}
        >
          <Plus aria-hidden="true" />
          新增类别
        </Button>
        {max > 0 && (
          <span className="text-xs text-muted-foreground tabular-nums">
            已配置 {value.length} / {max}
          </span>
        )}
      </div>

      {modalMode && (modalMode.kind === "create" || editingRow) && (
        <ClassEditModal
          mode={modalMode.kind}
          row={
            modalMode.kind === "edit" && editingRow
              ? editingRow
              : { name: "", color: classColorForCanvas("class") }
          }
          existingNames={
            modalMode.kind === "edit"
              ? value.filter((_, idx) => idx !== modalMode.index).map((r) => r.name)
              : value.map((r) => r.name)
          }
          allowRename={
            modalMode.kind === "create" || Boolean(onSaveRow || onRename || !persistedNames)
          }
          isPersisted={
            modalMode.kind === "edit" && editingRow
              ? Boolean(persistedNames?.has(editingRow.name))
              : false
          }
          sharedUnitLabels={
            modalMode.kind === "edit" && editingRow
              ? (linkTargets ?? [])
                  .filter((group) => group.classRows.some((c) => c.name === editingRow.name))
                  .map((group) => group.unitLabel)
              : []
          }
          linkTargets={linkTargets ?? []}
          resolveLinked={resolveLinked}
          canLink={Boolean(onLink)}
          returnFocusRef={editTriggerRef}
          onClose={() => setModalMode(null)}
          onSubmit={(payload) =>
            modalMode.kind === "create"
              ? handleCreateRow(payload)
              : handleSaveRow(modalMode.index, payload)
          }
        />
      )}

      {linkRow && onLink && linkTargets && (
        <ClassInheritancePicker
          rowName={linkRow.name}
          value={linkRow.aliasTo ?? null}
          targets={linkTargets}
          onApply={(ref) => {
            onLink(linkRow.name, ref);
            setLinkRowName(null);
          }}
          onClose={() => setLinkRowName(null)}
          returnFocusRef={linkTriggerRef}
        />
      )}
    </div>
  );
}

export function ClassEditModal({
  mode,
  row,
  existingNames,
  allowRename = true,
  isPersisted = false,
  sharedUnitLabels = [],
  linkTargets = [],
  resolveLinked,
  canLink = false,
  persistImmediately = false,
  targetUnits,
  defaultTargetUnitId,
  backdropBlur,
  returnFocusRef,
  onClose,
  onSubmit,
}: ClassEditModalProps) {
  const idPrefix = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const pickerTriggerRef = useRef<HTMLButtonElement>(null);
  const submittingRef = useRef(false);
  const [selectedUnitId, setSelectedUnitId] = useState<ToolUnitId | undefined>(
    () => defaultTargetUnitId ?? targetUnits?.[0]?.unitId,
  );
  const [name, setName] = useState(row.name);
  const [color, setColor] = useState(row.color);
  const [customColor, setCustomColor] = useState(mode === "edit");
  const [alias, setAlias] = useState(row.alias ?? "");
  const [aliasTo, setAliasTo] = useState<ClassRefLite | null>(row.aliasTo ?? null);
  const [syncAllUnits, setSyncAllUnits] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const selectedUnit =
    targetUnits && targetUnits.length > 0
      ? (targetUnits.find((unit) => unit.unitId === selectedUnitId) ?? targetUnits[0])
      : undefined;
  const activeExistingNames = selectedUnit ? selectedUnit.existingNames : existingNames;
  const activeLinkTargets = selectedUnit?.linkTargets ?? linkTargets;

  const linked = Boolean(aliasTo);
  const linkedVisual = aliasTo ? resolveLinked?.(aliasTo) : undefined;
  const trimmedName = name.trim();
  const effectiveColor =
    mode === "create" && !customColor && trimmedName ? classColorForCanvas(trimmedName) : color;
  const isRenaming = mode === "edit" && trimmedName.length > 0 && trimmedName !== row.name;
  const sourceLabel = aliasTo
    ? `${activeLinkTargets.find((g) => g.unitId === aliasTo.tool_unit_id)?.unitLabel ?? aliasTo.tool_unit_id} / ${aliasTo.class_name}`
    : "不继承";

  const handleSave = async () => {
    if (submitting || submittingRef.current) return;
    if (!trimmedName) {
      setError("类别名称不能为空。");
      nameRef.current?.focus();
      return;
    }
    if (activeExistingNames.includes(trimmedName)) {
      setError(`当前工具中已存在「${trimmedName}」，请使用其他名称。`);
      nameRef.current?.focus();
      return;
    }
    if (!linked && !ALIAS_PATTERN.test(alias)) {
      setError("英文别名仅支持英文字母、数字、空格与 , _ -。");
      return;
    }
    const normalizedAlias = linked ? undefined : normalizeAlias(alias) || undefined;
    setError("");
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const ok = await onSubmit(
        {
          name: trimmedName,
          color: effectiveColor,
          alias: normalizedAlias,
          aliasTo,
          syncAllUnits,
        },
        selectedUnit?.unitId,
      );
      if (ok) onClose();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "保存类别失败，请稍后重试。");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <>
      <Modal
        open
        onClose={submitting ? () => {} : onClose}
        title={mode === "create" ? "新增类别" : `编辑类别「${row.name}」`}
        backdropBlur={backdropBlur}
        initialFocusRef={nameRef}
        returnFocusRef={returnFocusRef}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={submitting}
              onClick={onClose}
            >
              取消
            </Button>
            <Button type="button" size="sm" disabled={submitting} onClick={() => void handleSave()}>
              {submitting
                ? "保存中…"
                : mode === "create"
                  ? "添加类别"
                  : isRenaming && isPersisted
                    ? "重命名并迁移"
                    : "保存类别"}
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          {targetUnits && targetUnits.length > 0 && selectedUnit && (
            <div>
              {targetUnits.length >= 2 ? (
                <>
                  <label htmlFor={`${idPrefix}-unit`} className={FORM_LABEL_CLASS}>
                    目标工具
                  </label>
                  <Select
                    id={`${idPrefix}-unit`}
                    label="目标工具"
                    aria-describedby={`${idPrefix}-unit-hint`}
                    className="w-full"
                    disabled={submitting}
                    value={selectedUnit.unitId}
                    items={targetUnits.map((unit) => ({
                      value: unit.unitId,
                      label: unit.label,
                    }))}
                    onValueChange={(nextUnitId) => {
                      setSelectedUnitId(nextUnitId);
                      if (aliasTo?.tool_unit_id === nextUnitId) {
                        setAliasTo(null);
                      }
                      if (error) {
                        setError("");
                      }
                    }}
                  />
                </>
              ) : (
                <>
                  <span className={FORM_LABEL_CLASS}>目标工具</span>
                  <div
                    data-testid="class-edit-target-unit-readonly"
                    className="text-sm font-medium text-foreground"
                  >
                    {selectedUnit.label}
                  </div>
                </>
              )}
              <p id={`${idPrefix}-unit-hint`} className={cn(FORM_HINT_CLASS, "wrap-anywhere")}>
                {activeExistingNames.length > 0
                  ? `已有类别（${activeExistingNames.length}）：${activeExistingNames.join("、")}`
                  : "当前工具尚未配置类别。"}
              </p>
            </div>
          )}

          <div>
            <label htmlFor={`${idPrefix}-name`} className={FORM_LABEL_CLASS}>
              类别名称
            </label>
            <Input
              ref={nameRef}
              id={`${idPrefix}-name`}
              aria-describedby={`${idPrefix}-name-hint`}
              aria-invalid={error ? true : undefined}
              value={name}
              disabled={!allowRename || submitting}
              maxLength={30}
              placeholder="例如：tractor"
              onChange={(e) => {
                setName(e.target.value);
                if (error) setError("");
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSave();
                }
              }}
            />
            <p id={`${idPrefix}-name-hint`} className={FORM_HINT_CLASS}>
              {mode === "create"
                ? persistImmediately
                  ? "同一工具下的类别名称不可重复，添加后立即保存到当前项目。"
                  : "同一工具下的类别名称不可重复，添加后点击页面底部「保存更改」生效。"
                : isPersisted
                  ? "修改已生效类别的名称会弹出确认，并立即同步迁移已有标注。"
                  : "尚未保存到服务的新增类别，可直接修改名称。"}
            </p>
          </div>

          {isPersisted && isRenaming && sharedUnitLabels.length > 0 && (
            <div className="rounded-md border border-border bg-muted/40 px-(--sc-pad-box-x) py-(--sc-pad-box-y)">
              <Switch
                checked={syncAllUnits}
                disabled={submitting}
                onChange={setSyncAllUnits}
                label={`同步重命名其他启用工具中的同名类别（${sharedUnitLabels.join("、")}）`}
              />
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-[9rem_minmax(0,1fr)]">
            <div>
              <label htmlFor={`${idPrefix}-color`} className={FORM_LABEL_CLASS}>
                画布颜色
              </label>
              {linked ? (
                <span className="inline-flex h-(--sc-ctrl-h-md) w-full items-center gap-2 rounded-md border border-border bg-muted/50 px-2.5 text-xs text-muted-foreground">
                  <svg
                    aria-hidden="true"
                    className="size-4 shrink-0 rounded-[3px] border border-strong"
                    viewBox="0 0 16 16"
                  >
                    <rect width="16" height="16" fill={linkedVisual?.color ?? effectiveColor} />
                  </svg>
                  <span className="font-mono">{linkedVisual?.color ?? effectiveColor}</span>
                </span>
              ) : (
                <div className="flex h-(--sc-ctrl-h-md) w-full items-center gap-2 rounded-md border border-input bg-card px-2">
                  <input
                    id={`${idPrefix}-color`}
                    type="color"
                    disabled={submitting}
                    value={effectiveColor}
                    onChange={(e) => {
                      setCustomColor(true);
                      setColor(e.target.value);
                    }}
                    className="size-5 shrink-0 cursor-pointer rounded-sm border-0 bg-transparent p-0"
                  />
                  <span className="font-mono text-xs text-foreground">{effectiveColor}</span>
                </div>
              )}
            </div>

            <div>
              <label htmlFor={`${idPrefix}-alias`} className={FORM_LABEL_CLASS}>
                英文别名
              </label>
              <Input
                id={`${idPrefix}-alias`}
                aria-describedby={`${idPrefix}-alias-hint`}
                value={linked ? (linkedVisual?.alias ?? "") : alias}
                disabled={linked || submitting}
                maxLength={50}
                placeholder={linked ? "继承自来源类别" : "例如：tractor, farm truck"}
                onChange={(e) => {
                  setAlias(e.target.value);
                  if (error) setError("");
                }}
                onBlur={() => {
                  if (!linked && alias && ALIAS_PATTERN.test(alias)) {
                    setAlias(normalizeAlias(alias));
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleSave();
                  }
                }}
                className="font-mono"
              />
              <p id={`${idPrefix}-alias-hint`} className={FORM_HINT_CLASS}>
                {linked
                  ? "颜色与英文别名均继承自来源类别，解除继承后可独立编辑。"
                  : "供文本召回预标使用；仅支持英文、数字、空格与 , _ -，保存时自动规范为小写。"}
              </p>
            </div>
          </div>

          {canLink && (
            <div className="border-t border-border pt-4">
              <span className={FORM_LABEL_CLASS}>跨工具视觉继承</span>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-(--sc-pad-box-x) py-(--sc-pad-box-y)">
                <span className="min-w-0 text-sm text-foreground wrap-anywhere">{sourceLabel}</span>
                <div className="flex items-center gap-1.5">
                  {aliasTo && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={submitting}
                      onClick={() => setAliasTo(null)}
                    >
                      解除继承
                    </Button>
                  )}
                  <Button
                    ref={pickerTriggerRef}
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={submitting || (!aliasTo && activeLinkTargets.length === 0)}
                    onClick={() => setPickerOpen(true)}
                  >
                    选择来源
                  </Button>
                </div>
              </div>
            </div>
          )}

          {error && (
            <p role="alert" className="text-xs text-status-danger">
              {error}
            </p>
          )}
        </div>
      </Modal>

      {pickerOpen && (
        <ClassInheritancePicker
          rowName={trimmedName || row.name || "新类别"}
          value={aliasTo}
          targets={activeLinkTargets}
          returnFocusRef={pickerTriggerRef}
          onApply={(nextRef) => {
            setAliasTo(nextRef);
            setPickerOpen(false);
          }}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </>
  );
}
