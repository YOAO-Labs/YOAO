import { useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { useToastStore } from "@/components/ui/Toast";
import { classColorForCanvas } from "@/pages/Workbench/stage/colors";
import type { ClassRefLite } from "./resolveClassVisual";
import { ClassInheritancePicker, type ClassLinkTargetGroup } from "./ClassInheritancePicker";
import { ClassRowViewport } from "./ClassRowViewport";
import { cn } from "@/lib/utils";

const CONTROL_CLASS =
  "box-border h-(--sc-ctrl-h-sm) min-w-0 w-full appearance-none rounded-sm border border-border bg-muted px-(--sc-ctrl-px-sm) py-0 text-sm leading-none text-foreground focus-visible:outline-2 focus-visible:outline-ring";

export interface ClassRow {
  name: string;
  color: string;
  alias?: string;
  aliasTo?: ClassRefLite | null;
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

const ALIAS_NORM_HINTED_KEY = "cfg:aliasNormHinted";

interface Props {
  className?: string;
  value: ClassRow[];
  onChange: (next: ClassRow[]) => void;
  max?: number;
  emptyHint?: string;
  onRename?: (oldName: string, newName: string) => void;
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
  renaming = false,
  onConfirmDelete,
  linkTargets,
  resolveLinked,
  onLink,
}: Props) {
  const [classInput, setClassInput] = useState("");
  const [linkRowName, setLinkRowName] = useState<string | null>(null);
  const linkTriggerRef = useRef<HTMLButtonElement>(null);
  const linkRow = linkRowName === null ? undefined : value.find((row) => row.name === linkRowName);
  const pushToast = useToastStore((s) => s.push);

  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= value.length) return;
    const out = value.slice();
    [out[i], out[j]] = [out[j], out[i]];
    onChange(out);
  };

  const setColor = (i: number, color: string) =>
    onChange(value.map((r, idx) => (idx === i ? { ...r, color } : r)));
  const setAlias = (i: number, raw: string) => {
    if (!ALIAS_PATTERN.test(raw)) {
      try {
        if (!sessionStorage.getItem("cfg:aliasAsciiHinted")) {
          sessionStorage.setItem("cfg:aliasAsciiHinted", "1");
          pushToast({
            msg: "alias 仅支持 ASCII",
            sub: "DINO 文本召回仅认英文 / 数字 / 空格 / , _ -",
            kind: "warning",
          });
        }
      } catch {
        // sessionStorage 不可用时静默
      }
      return;
    }
    const alias = raw.trim() === "" ? undefined : raw;
    onChange(value.map((r, idx) => (idx === i ? { ...r, alias } : r)));
  };

  const normalizeAliasOnBlur = (i: number) => {
    const cur = value[i]?.alias ?? "";
    if (!cur) return;
    const next = normalizeAlias(cur);
    if (next === cur) return;
    onChange(value.map((r, idx) => (idx === i ? { ...r, alias: next || undefined } : r)));
    try {
      if (!sessionStorage.getItem(ALIAS_NORM_HINTED_KEY)) {
        sessionStorage.setItem(ALIAS_NORM_HINTED_KEY, "1");
        pushToast({
          msg: "alias 已自动规范化",
          sub: "DINO 推荐全小写英文; 重复空格 / 逗号已折叠",
          kind: "",
        });
      }
    } catch {
      // sessionStorage 不可用时静默
    }
  };
  const remove = async (i: number) => {
    const row = value[i];
    if (!row) return;
    if (onConfirmDelete) {
      const ok = await onConfirmDelete(row);
      if (!ok) return;
    }
    onChange(value.filter((_, idx) => idx !== i));
  };

  const add = () => {
    const v = classInput.trim();
    if (!v || value.some((r) => r.name === v)) {
      setClassInput("");
      return;
    }
    if (max > 0 && value.length >= max) {
      setClassInput("");
      return;
    }
    onChange([...value, { name: v, color: classColorForCanvas(v) }]);
    setClassInput("");
  };

  return (
    <div className={cn("@container flex min-w-0 flex-col gap-2.5", className)}>
      {value.length === 0 && (
        <div className="rounded-md border border-dashed border-border px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-xs text-muted-foreground">
          {emptyHint}
        </div>
      )}

      {value.length > 0 && (
        <ClassRowViewport rows={value} pinnedName={linkRowName ?? undefined}>
          {(r, i) => {
            const source = r.aliasTo;
            const linked = !!source;
            const linkedVisual = source && resolveLinked?.(source);
            const color = linked ? (linkedVisual?.color ?? classColorForCanvas(r.name)) : r.color;
            const sourceLabel = source
              ? `${linkTargets?.find((group) => group.unitId === source.tool_unit_id)?.unitLabel ?? source.tool_unit_id} / ${source.class_name}`
              : "不继承";
            return (
              <div className="grid min-w-0 grid-cols-[1.5rem_minmax(0,1fr)_2rem] items-center gap-x-2 gap-y-1.5 px-1 py-2 @min-[40rem]:grid-cols-[1.5rem_minmax(0,1.2fr)_minmax(0,1fr)_2rem_auto]">
                <span className="col-start-1 row-start-1 text-right text-xs text-muted-foreground tabular-nums">
                  {i + 1}
                </span>
                {onRename ? (
                  <input
                    aria-label={`类别名：${r.name}`}
                    defaultValue={r.name}
                    onBlur={(e) => {
                      const draft = e.currentTarget.value.trim();
                      e.currentTarget.value = r.name;
                      if (!draft || draft === r.name) return;
                      if (value.some((row, idx) => idx !== i && row.name === draft)) {
                        pushToast({
                          msg: "类别名重复",
                          sub: `「${draft}」已存在`,
                          kind: "error",
                        });
                        return;
                      }
                      onRename(r.name, draft);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur();
                      if (e.key === "Escape") {
                        e.currentTarget.value = r.name;
                        e.currentTarget.blur();
                      }
                    }}
                    disabled={renaming}
                    maxLength={30}
                    title="重命名 (回车提交 / Esc 取消) — 会同步迁移已有标注"
                    className={cn(CONTROL_CLASS, "col-start-2 row-start-1")}
                  />
                ) : (
                  <span className="col-start-2 row-start-1 break-words text-sm text-foreground">
                    {r.name}
                  </span>
                )}
                <input
                  aria-label={`英文别名：${r.name}`}
                  value={linked ? (linkedVisual?.alias ?? "") : (r.alias ?? "")}
                  disabled={linked}
                  onChange={(e) => setAlias(i, e.currentTarget.value)}
                  onBlur={() => normalizeAliasOnBlur(i)}
                  placeholder={linked ? "继承自链接" : "英文别名（可空）"}
                  maxLength={50}
                  title={
                    linked
                      ? "英文别名继承自来源类别"
                      : "供 SAM 文本预标使用；离开输入框时自动规范化"
                  }
                  className={cn(
                    CONTROL_CLASS,
                    "col-span-full row-start-2 text-xs disabled:opacity-60 @min-[40rem]:col-span-1 @min-[40rem]:col-start-3 @min-[40rem]:row-start-1",
                  )}
                />
                {linked ? (
                  <svg
                    role="img"
                    aria-label={`继承颜色：${color}`}
                    className="col-start-3 row-start-1 size-6 justify-self-center rounded border border-border @min-[40rem]:col-start-4"
                    viewBox="0 0 18 18"
                  >
                    <rect width="18" height="18" rx="3" fill={color} />
                  </svg>
                ) : (
                  <input
                    type="color"
                    aria-label={`颜色：${r.name}`}
                    value={r.color}
                    onChange={(e) => setColor(i, e.target.value)}
                    className="col-start-3 row-start-1 h-7 w-8 cursor-pointer rounded-sm border border-border bg-transparent @min-[40rem]:col-start-4"
                  />
                )}
                <div className="col-span-full flex min-w-0 flex-wrap items-center gap-1 @min-[40rem]:col-span-1 @min-[40rem]:col-start-5 @min-[40rem]:row-start-1 @min-[40rem]:flex-nowrap">
                  {onLink && linkTargets && (linked || linkTargets.length > 0) && (
                    <Button
                      type="button"
                      size="sm"
                      aria-haspopup="dialog"
                      aria-label={`继承来源：${r.name}，${sourceLabel}`}
                      title={`继承来源：${sourceLabel}`}
                      onClick={(event) => {
                        linkTriggerRef.current = event.currentTarget;
                        setLinkRowName(r.name);
                      }}
                      className="min-w-0 max-w-40"
                    >
                      <span className="truncate">{sourceLabel}</span>
                      <Icon name="chevDown" size={12} />
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    className="size-8 p-0"
                    aria-label={`上移 ${r.name}`}
                    onClick={() => move(i, -1)}
                    disabled={i === 0}
                    title="上移"
                  >
                    <Icon name="chevUp" size={11} />
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="size-8 p-0"
                    aria-label={`下移 ${r.name}`}
                    onClick={() => move(i, 1)}
                    disabled={i === value.length - 1}
                    title="下移"
                  >
                    <Icon name="chevDown" size={11} />
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    className="size-8 p-0"
                    aria-label={`删除 ${r.name}`}
                    onClick={() => remove(i)}
                    title="删除"
                  >
                    <Icon name="trash" size={11} />
                  </Button>
                </div>
              </div>
            );
          }}
        </ClassRowViewport>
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

      <div className="mt-1 flex shrink-0 gap-1.5">
        <input
          aria-label="新增类别名"
          value={classInput}
          onChange={(e) => setClassInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
          placeholder={max > 0 && value.length >= max ? `最多 ${max} 个类别` : "新增类别名（回车）"}
          maxLength={30}
          disabled={max > 0 && value.length >= max}
          className={`${CONTROL_CLASS} flex-1`}
        />
        <Button onClick={add} disabled={!classInput.trim() || (max > 0 && value.length >= max)}>
          <Icon name="plus" size={12} />
          添加
        </Button>
      </div>
    </div>
  );
}
